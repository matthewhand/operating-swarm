"""Hermes sessions: nested list envelope, resume send, and transcript hydration.

Live probe (2026-09-26): ``GET /api/sessions`` returns
``{"object":"list","data":[…]}` under the list slice (nested one level deeper
than TrueForge's flat ``data.sessions``), and ``POST /v1/runs`` with
``session_id`` continues the *same* gateway session while minting a fresh
run wrapper. ``GET /api/sessions/{sid}/messages`` returns the turn transcript
that backs chat hydration.
"""
from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from swarm.core import remotes as remotes_core
from functools import partial

SID = "run_1"


def _cfg(host: str, port: int) -> dict:
    return {
        "llm": {},
        "remotes": {"hermes": {"base_url": f"http://{host}:{port}", "api_key": "hermes-secret"}},
    }


class _Router(BaseHTTPRequestHandler):
    routes: dict = {}
    posts: list = []

    def _handle(self, method: str) -> None:
        key = (method, self.path.split("?", 1)[0])
        if self.headers.get("Authorization") == "Bearer hermes-secret":
            status_body = type(self).routes.get(key, (404, {"error": "no route"}))
        else:
            status_body = (401, {"error": "authorization required"})
        if callable(status_body):
            status_body = status_body()
        status, body = status_body
        payload = json.dumps(body).encode("utf-8") if not isinstance(body, str) else body.encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(payload)

    def _read_body(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        try:
            parsed = json.loads(raw.decode() or "{}")
        except Exception:
            parsed = {}
        type(self).posts.append(parsed)
        return parsed

    def do_GET(self) -> None:  # noqa: N802
        self._handle("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._read_body()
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
    _Router.posts = []
    server = HTTPServer(("127.0.0.1", 0), _Router)
    threading.Thread(target=partial(server.serve_forever, poll_interval=0.02), daemon=True).start()
    yield "127.0.0.1", server.server_address[1], _Router
    server.shutdown()
    server.server_close()
    _Router.routes = {}
    _Router.posts = []


def _routes() -> dict:
    return {
        ("GET", "/v1/models"): (200, {"object": "list", "data": [{"id": "hermes-agent"}]}),
        ("GET", "/api/jobs"): (200, {"jobs": []}),
        ("GET", "/api/sessions"): (
            200,
            {"object": "list", "data": [{"id": SID, "title": "Reply with OK"}]},
        ),
        ("GET", f"/api/sessions/{SID}/messages"): (
            200,
            {
                "object": "list",
                "session_id": SID,
                "data": [
                    {"role": "user", "content": "Remember ZEBRA-42"},
                    {"role": "assistant", "content": "STORED"},
                    {"role": "tool", "tool_name": "terminal", "content": '{"ok": true}'},
                ],
            },
        ),
        ("POST", "/v1/runs"): (200, {"run_id": SID, "status": "completed", "output": "reply"}),
    }


def test_hermes_list_exposes_nested_sessions(hermes_http):
    host, port, router = hermes_http
    router.routes = _routes()
    res = remotes_core.operate("hermes", "list", config=_cfg(host, port), timeout=2.0)
    assert res.ok is True
    sessions = res.data["sessions"]
    assert sessions["data"][0]["id"] == SID
    # The frontend parser reads the same nested slice.
    from swarm.core.remote_harness import sessions_from_operate

    rows = sessions_from_operate(res)
    assert [row.id for row in rows] == [SID]


def test_hermes_send_carries_session_id_and_resumes_same_session(hermes_http):
    host, port, router = hermes_http
    router.routes = _routes()
    first = remotes_core.operate(
        "hermes", "send", prompt="Remember ZEBRA-42", config=_cfg(host, port), timeout=2.0
    )
    second = remotes_core.operate(
        "hermes",
        "send",
        prompt="What codeword?",
        session_id=SID,
        config=_cfg(host, port),
        timeout=2.0,
    )
    assert first.ok is True and second.ok is True
    assert first.data["text"] == "reply"
    assert router.posts[0].get("session_id") is None
    # The follow-up continues the SAME gateway session — never a new one.
    assert router.posts[1].get("session_id") == SID


@pytest.mark.parametrize("base_path", ["", "/v1"])
def test_read_hermes_recent_turns_maps_user_and_assistant_only(hermes_http, base_path):
    host, port, router = hermes_http
    router.routes = _routes()
    from swarm.core.remote_impls.hermes import read_hermes_recent_turns

    cfg = _cfg(host, port)
    cfg["remotes"]["hermes"]["base_url"] += base_path
    turns = read_hermes_recent_turns("hermes", SID, config=cfg, timeout=2.0)
    assert turns == [
        {"role": "user", "content": "Remember ZEBRA-42"},
        {"role": "assistant", "content": "STORED"},
    ]


def test_read_hermes_recent_turns_is_honest_when_unreachable(hermes_http):
    host, port, router = hermes_http
    router.routes = {("GET", f"/api/sessions/{SID}/messages"): (500, {"error": "boom"})}
    from swarm.core.remote_impls.hermes import read_hermes_recent_turns

    assert read_hermes_recent_turns("hermes", SID, config=_cfg(host, port), timeout=2.0) == []


def test_named_profile_and_explicit_session_are_independent(hermes_http):
    host, port, router = hermes_http
    spec = _cfg(host, port)["remotes"]["hermes"]
    spec.update(kind="hermes", base_url=spec["base_url"] + "/p/worker")
    conf = {"remotes": {"hermes-worker": spec}}
    router.routes = {("POST", "/p/worker/v1/runs"): _routes()[("POST", "/v1/runs")]}
    refused = remotes_core.operate(
        "hermes-worker",
        "send",
        prompt="check",
        target="other",
        session_id=SID,
        config=conf,
    )
    assert not refused.ok and refused.gap == "hermes_target_mismatch"
    assert not router.posts
    result = remotes_core.operate(
        "hermes-worker", "send", prompt="check", target=SID, session_id=SID, config=conf
    )
    assert result.ok and result.remote == "hermes-worker"
    assert router.posts == [{"input": "check", "session_id": SID}]


def test_mirrored_target_cannot_restore_session_in_fresh_task_mode(
    hermes_http, monkeypatch
):
    host, port, router = hermes_http
    router.routes = _routes()
    monkeypatch.setattr(
        "swarm.core.session_policy.should_resume_external_session", lambda _: False
    )
    result = remotes_core.operate(
        "hermes",
        "send",
        prompt="fresh",
        target=SID,
        session_id=SID,
        config=_cfg(host, port),
    )
    assert result.ok
    assert router.posts == [{"input": "fresh"}]


def test_named_hermes_model_is_independent_and_revalidated(hermes_http):
    host, port, router = hermes_http
    router.routes = _routes()
    cfg = {"remotes": {"studio": {**_cfg(host, port)["remotes"]["hermes"], "kind": "hermes"}}}
    router.routes[("GET", "/v1/models")] = (200, {"data": [{"id": "a"}, {"id": "b"}, {"name": "hidden"}]})
    cfg["remotes"]["studio"]["models"] = ["b"]
    assert remotes_core.operate("studio", "models", config=cfg).data == {"models": ["b"], "required": True}
    params = dict(prompt="hello", session_id=SID, target=SID, config=cfg)
    assert not remotes_core.operate("studio", "send", **params).ok
    assert not remotes_core.operate("studio", "send", remote_model="a", **params).ok
    assert remotes_core.operate("studio", "send", remote_model="b", **params).ok
    router.routes[("GET", "/v1/models")] = (200, {"data": [{"id": "a"}]})
    assert not remotes_core.operate("studio", "send", remote_model="b", **params).ok
    assert router.posts == [{"input": "hello", "session_id": SID, "model": "b"}]


def test_hermes_list_does_not_mask_inaccessible_sessions(hermes_http):
    host, port, router = hermes_http
    router.routes = _routes()
    router.routes[("GET", "/api/sessions")] = (403, {"detail": "denied"})
    result = remotes_core.operate("hermes", "list", config=_cfg(host, port))
    assert not result.ok and result.gap == "hermes_sessions_unavailable"


@pytest.mark.parametrize("location", ["session_id", "sessionId", "message"])
def test_hermes_history_rejects_conflicting_ids(hermes_http, location):
    from swarm.core.remote_impls.hermes import read_hermes_recent_turns

    host, port, router = hermes_http
    body = {"data": [{"role": "user", "content": "unrelated"}]}
    if location == "message":
        body["data"][0]["session_id"] = "other"
    else:
        body[location] = "other"
    router.routes = {("GET", f"/api/sessions/{SID}/messages"): (200, body)}
    assert read_hermes_recent_turns("hermes", SID, config=_cfg(host, port)) == []


def test_hermes_refuses_foreign_session_without_replaying(hermes_http):
    host, port, router = hermes_http
    router.routes = {("POST", "/v1/runs"): (409, {"error": {"code": "permission_denied"}})}
    result = remotes_core.operate("hermes", "send", prompt="check", session_id=SID, config=_cfg(host, port))
    assert not result.ok and result.http_status == 409
    assert "original client" in result.detail and host not in result.detail
    assert router.posts == [{"input": "check", "session_id": SID}]


@pytest.mark.parametrize("status", [201, 404, 503])
def test_hermes_creates_on_exact_named_profile_without_fallback(hermes_http, status):
    host, port, router = hermes_http
    spec = _cfg(host, port)["remotes"]["hermes"]
    spec.update(kind="hermes", base_url=spec["base_url"] + "/p/worker")
    conf = {"remotes": {"nemohermes": spec}}
    router.routes = {("POST", "/p/worker/api/sessions"): lambda: (
        status, {"session": {"id": router.posts[-1]["id"]}}
    )}
    result = remotes_core.operate("nemohermes", "create-session", config=conf)
    assert result.remote == "nemohermes" and len(router.posts) == 1
    assert result.ok is (status == 201)
    if result.ok:
        assert result.data["session_id"] == router.posts[0]["id"]


def test_exact_hermes_composer_does_not_mint_in_fresh_task_mode(hermes_http, monkeypatch):
    host, port, router = hermes_http
    router.routes = _routes()
    monkeypatch.setattr("swarm.core.session_policy.should_resume_external_session", lambda _: False)
    result = remotes_core.operate(
        "hermes", "send", prompt="check", target=SID, session_id=SID,
        config=_cfg(host, port), exact_hermes_session=True,
    )
    assert result.ok
    assert router.posts == [{"input": "check", "session_id": SID}]


@pytest.mark.parametrize("mode", ["exact", "mismatch", "missing", "fabric", "expired", "vanished"])
def test_hermes_diagnostic_only_sends_to_existing_api_session(hermes_http, mode):
    host, port, router = hermes_http
    spec = _cfg(host, port)["remotes"]["hermes"]
    spec.update(kind="hermes", base_url=spec["base_url"] + "/p/worker")
    conf = {"remotes": {"nemohermes": spec}}
    path = "/p/worker/api/sessions/" + SID
    router.routes = {
        ("GET", path): (404 if mode == "missing" else 200, {"session": {
            "id": "different" if mode == "mismatch" else SID,
            "source": "fabric" if mode == "fabric" else "api_server",
            "ended_at": 123 if mode == "expired" else None,
        }}),
        ("POST", path + "/chat"): (404 if mode == "vanished" else 200, {
            "session_id": SID, "status": "completed",
        }),
    }
    result = remotes_core.operate("nemohermes", "diagnostic-send", prompt="harmless test",
                                 session_id=SID, target=SID, config=conf)
    assert result.ok is (mode == "exact")
    assert router.posts == ([{"message": "harmless test"}] if mode in ("exact", "vanished") else [])
