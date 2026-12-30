"""Issue #303 — Hermes send polls the job; ACK is not the chat reply."""
from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from types import SimpleNamespace
from urllib.parse import urlsplit

import pytest

from swarm.blueprints.remote_harness.blueprint_remote_harness import _render_operate
from swarm.core import remotes as remotes_core
from swarm.core.remote_impls import hermes
from functools import partial


def _cfg(host: str, port: int) -> dict:
    return {
        "llm": {},
        "remotes": {"hermes": {"base_url": f"http://{host}:{port}", "api_key": "hermes-secret"}},
    }


class _Router(BaseHTTPRequestHandler):
    routes: dict = {}

    def _handle(self, method: str) -> None:
        key = (method, self.path.split("?", 1)[0])
        status_body = type(self).routes.get(key, (404, {"error": "no route"}))
        if callable(status_body):
            status_body = status_body()
        status, body = status_body
        payload = json.dumps(body).encode("utf-8") if not isinstance(body, str) else body.encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self) -> None:  # noqa: N802
        self._handle("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._handle("POST")

    def log_message(self, *args) -> None:
        pass

# NOTE: `serve_forever`'s default poll_interval is 0.5s. It parks in
# `selector.select(0.5)`, and `shutdown()` blocks on `__is_shut_down`, which
# the serve loop can only set on its next wake -- so each fixture teardown
# below paid a flat 500ms parked in a selector. Measured on this box:
# 500.6ms at the default, 50.2ms at 0.05, 10.1ms at 0.01. pytest
# --durations=0 attributes 106s of suite teardown to this pattern across 36
# files -- 28% of the suite's wall clock. A test-fixture cost, not a
# behaviour change: the thread still runs the same serve loop.

@pytest.fixture
def hermes_http():
    _Router.routes = {}
    server = HTTPServer(("127.0.0.1", 0), _Router)
    threading.Thread(target=partial(server.serve_forever, poll_interval=0.02), daemon=True).start()
    yield "127.0.0.1", server.server_address[1], _Router
    server.shutdown()
    server.server_close()
    _Router.routes = {}


def test_hermes_send_polls_job_output(hermes_http, monkeypatch):
    host, port, router = hermes_http
    monkeypatch.setattr(remotes_core, "_HERMES_POLL_INTERVAL_S", 0.01)
    state = {"n": 0}

    def jobs():
        state["n"] += 1
        if state["n"] < 3:
            return 200, [{"id": "run_1", "status": "running"}]
        return 200, [{"id": "run_1", "status": "completed", "output": "job text from hermes"}]

    router.routes = {
        ("POST", "/v1/runs"): (202, {"run_id": "run_1", "status": "started"}),
        ("GET", "/api/jobs"): jobs,
        ("GET", "/api/jobs/run_1"): jobs,
        ("GET", "/v1/runs/run_1"): (404, {"error": "nope"}),
        ("GET", "/api/sessions"): (200, {"sessions": []}),
    }
    sent = remotes_core.operate(
        "hermes", "send", prompt="hello", config=_cfg(host, port), timeout=2.0
    )
    assert sent.ok is True
    assert sent.data["text"] == "job text from hermes"
    assert sent.data["run_id"] == "run_1"
    assert "started Hermes run" not in sent.detail
    assert _render_operate(sent) == "job text from hermes"


def test_hermes_send_timeout_is_named_not_ack(hermes_http, monkeypatch):
    host, port, router = hermes_http
    monkeypatch.setattr(remotes_core, "_HERMES_POLL_INTERVAL_S", 0.01)
    router.routes = {
        ("POST", "/v1/runs"): (200, {"run_id": "run_9", "status": "started"}),
        ("GET", "/api/jobs"): (200, [{"id": "run_9", "status": "running"}]),
        ("GET", "/api/jobs/run_9"): (200, {"id": "run_9", "status": "running"}),
        ("GET", "/v1/runs/run_9"): (200, {"run_id": "run_9", "status": "started"}),
        ("GET", "/api/sessions"): (200, {"sessions": []}),
    }
    sent = remotes_core.operate(
        "hermes", "send", prompt="hello", config=_cfg(host, port), timeout=0.25
    )
    assert sent.ok is False
    assert "timed out" in sent.detail
    assert "started Hermes run" not in sent.detail
    rendered = _render_operate(sent)
    assert "timed out" in rendered
    assert "started Hermes run" not in rendered
    assert sent.gap == "hermes_reply_timeout"


@pytest.fixture
def hermes_clock(monkeypatch):
    now = 0.0
    sleeps = []

    def advance(seconds):
        nonlocal now
        now += seconds

    def sleep(seconds):
        sleeps.append(seconds)
        advance(seconds)

    monkeypatch.setattr(hermes, "time", SimpleNamespace(monotonic=lambda: now))
    monkeypatch.setattr(remotes_core, "interruptible_sleep", sleep)
    return advance, sleeps


@pytest.mark.parametrize(
    ("start_elapsed", "expected_polls"),
    [
        (0.75, [("/v1/runs/run_budget", 0.25), ("/api/jobs/run_budget", 0.125)]),
        (1.0, []),
    ],
    ids=["remaining-budget-shrinks", "start-uses-entire-budget"],
)
def test_hermes_send_shares_budget_with_fallback_requests(
    monkeypatch, hermes_clock, start_elapsed, expected_polls
):
    advance, sleeps = hermes_clock
    calls = []

    def request(method, url, *, timeout, **kwargs):
        calls.append((urlsplit(url).path, timeout))
        if method == "POST":
            advance(start_elapsed)
            return remotes_core.HttpResult(202, {"run_id": "run_budget", "status": "started"})
        advance(min(timeout, 0.125))
        return remotes_core.HttpResult(404)

    monkeypatch.setattr(remotes_core, "http_json", request)

    sent = remotes_core.operate("hermes", "send", prompt="hello", config=_cfg("127.0.0.1", 1), timeout=1.0)

    assert sent.gap == "hermes_reply_timeout"
    assert sent.data["run_id"] == "run_budget"
    assert calls == [("/v1/runs", 1.0), *expected_polls]
    assert sleeps == []


@pytest.mark.parametrize("reply_phase", ["start", "poll"])
@pytest.mark.parametrize("elapsed", [0.875, 1.125], ids=["on-time", "late"])
def test_hermes_send_accepts_only_replies_within_deadline(monkeypatch, hermes_clock, reply_phase, elapsed):
    advance, _ = hermes_clock
    calls = []

    def request(method, url, *, timeout, **kwargs):
        calls.append(method)
        if reply_phase == "poll" and method == "POST":
            advance(0.75)
            return remotes_core.HttpResult(202, {"run_id": "run_reply", "status": "started"})
        advance(elapsed - (0.75 if reply_phase == "poll" else 0.0))
        return remotes_core.HttpResult(200, {"run_id": "run_reply", "status": "completed", "output": "fixture reply"})

    monkeypatch.setattr(remotes_core, "http_json", request)

    sent = remotes_core.operate("hermes", "send", prompt="hello", config=_cfg("127.0.0.1", 1), timeout=1.0)

    assert calls == (["POST", "GET"] if reply_phase == "poll" else ["POST"])
    assert sent.ok is (elapsed < 1.0)
    if sent.ok:
        assert sent.data["text"] == "fixture reply"
    else:
        assert sent.gap == "hermes_reply_timeout"
        assert sent.data["run_id"] == "run_reply"


def test_hermes_send_limits_poll_sleep_to_remaining_budget(monkeypatch, hermes_clock):
    advance, sleeps = hermes_clock
    calls = []

    def request(method, url, *, timeout, **kwargs):
        calls.append(method)
        if method == "POST":
            advance(0.75)
            return remotes_core.HttpResult(202, {"run_id": "run_wait", "status": "started"})
        advance(0.03125)
        return remotes_core.HttpResult(404)

    monkeypatch.setattr(remotes_core, "http_json", request)
    monkeypatch.setattr(remotes_core, "_HERMES_POLL_INTERVAL_S", 0.25)

    sent = remotes_core.operate("hermes", "send", prompt="hello", config=_cfg("127.0.0.1", 1), timeout=1.0)

    assert sent.gap == "hermes_reply_timeout"
    assert calls == ["POST", "GET", "GET", "GET", "GET"]
    assert sleeps == [0.125]



@pytest.mark.parametrize("status, poll_status", [("running", 200), ("", 202), ("", 200)])
def test_progress_message_is_not_a_hermes_reply(monkeypatch, hermes_clock, status, poll_status):
    calls = []

    def request(method, url, **kwargs):
        calls.append(method)
        if method == "POST":
            return remotes_core.HttpResult(202, {"run_id": "exact", "status": status, "message": "queued"})
        if calls.count("GET") == 1:
            return remotes_core.HttpResult(poll_status, {"run_id": "exact", "status": status, "message": "working"})
        return remotes_core.HttpResult(200, {"run_id": "exact", "status": "completed", "output": "Ready"})

    monkeypatch.setattr(remotes_core, "http_json", request)
    sent = remotes_core.operate("hermes", "send", prompt="hello", config=_cfg("127.0.0.1", 1), timeout=5.0)
    assert sent.ok and sent.data["text"] == "Ready"
    assert calls.count("POST") == 1


@pytest.mark.parametrize("mismatch", ["POST", "GET"])
def test_hermes_refuses_echo_from_other_session(monkeypatch, hermes_clock, mismatch):
    def request(method, url, **kwargs):
        if method == "POST" and method != mismatch:
            return remotes_core.HttpResult(202, {"run_id": "exact", "status": "started"})
        return remotes_core.HttpResult(200, {
            "run_id": "exact", "status": "completed", "session_id": "other", "output": "unrelated"
        })
    monkeypatch.setattr(remotes_core, "http_json", request)
    sent = remotes_core.operate(
        "hermes", "send", prompt="hello", session_id="selected", config=_cfg("127.0.0.1", 1), timeout=5.0
    )
    assert not sent.ok and "unrelated" not in str(sent.data)



def test_intermediate_model_conflict_cannot_be_hidden_by_final_poll(monkeypatch):
    import time

    spec = remotes_core.load_remote("hermes", {"remotes": {"hermes": {"base_url": "https://example.invalid"}}})
    responses = [
        {"id": "selected", "status": "running", "model": "other"},
        {"id": "selected", "status": "completed", "text": "wrong model"},
    ]

    def poll(*args, **kwargs):
        return remotes_core.HttpResult(200, responses.pop(0))

    monkeypatch.setattr(remotes_core, "http_json", poll)
    text, error, _ = hermes._hermes_poll_run(
        spec, run_id="selected", deadline=time.monotonic() + 2, remote_model="chosen",
    )
    assert not text and "different model" in error and len(responses) == 1
