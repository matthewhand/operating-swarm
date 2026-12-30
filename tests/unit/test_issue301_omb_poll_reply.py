"""Issue #301 — OpenMousBot send polls for the real reply after HTTP 202."""
from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from swarm.blueprints.remote_harness.blueprint_remote_harness import _render_operate
from swarm.core import remotes as remotes_core
from functools import partial

WAVESHARE_ID = "79b5852c-9ae8-4972-a662-80054be9ea5f"
_ACK = "accepted the turn"


def _fast_poll(monkeypatch) -> None:
    monkeypatch.setattr(remotes_core, "_OMB_REPLY_TIMEOUT_S", 0.35)
    monkeypatch.setattr(remotes_core, "_OMB_POLL_INTERVAL_S", 0.01)


def _cfg(host: str, port: int) -> dict:
    return {
        "llm": {},
        "remotes": {"omb": {"base_url": f"http://{host}:{port}", "api_key": "omb-secret"}},
    }


class _Router(BaseHTTPRequestHandler):
    routes: dict = {}
    posted: list = []

    def _handle(self, method: str) -> None:
        key = (method, self.path.split("?", 1)[0])
        if method == "POST":
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                length = 0
            raw = self.rfile.read(length) if length else b""
            type(self).posted.append((key[1], raw.decode("utf-8", "replace")))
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
def omb_http():
    _Router.routes = {}
    _Router.posted = []
    server = HTTPServer(("127.0.0.1", 0), _Router)
    threading.Thread(target=partial(server.serve_forever, poll_interval=0.02), daemon=True).start()
    yield "127.0.0.1", server.server_address[1], _Router
    server.shutdown()
    server.server_close()
    _Router.routes = {}
    _Router.posted = []


def test_req301_202_then_assistant_text_is_the_chat_reply(omb_http, monkeypatch):
    host, port, router = omb_http
    _fast_poll(monkeypatch)
    user = {"id": "u1", "role": "user", "kind": "text", "text": "hello"}
    reply = {
        "id": "a1",
        "role": "bot",
        "kind": "text",
        "text": "waveshare first reply",
        "turnTerminal": True,
    }
    bot = {
        "id": WAVESHARE_ID,
        "name": "waveshare",
        "threadId": "th-1",
        "busy": False,
        "activity": "waiting-on-you",
        "messages": [user, reply],
    }
    router.routes = {
        ("GET", "/api/bots"): (200, {"bots": [bot]}),
        ("POST", f"/api/bots/{WAVESHARE_ID}/messages"): (
            202,
            {"ok": True, "threadId": "th-1", "message": {"id": "u1", "role": "user", "text": "hello"}},
        ),
        ("GET", "/api/threads/th-1/messages"): (200, {"messages": [user, reply]}),
        ("POST", "/api/bots"): (500, {"error": "do not mint"}),
    }
    sent = remotes_core.operate(
        "omb", "send", prompt="hello", target=WAVESHARE_ID, config=_cfg(host, port)
    )
    assert sent.ok is True
    assert sent.http_status == 202
    assert sent.data["text"] == "waveshare first reply"
    assert sent.data["bot_id"] == WAVESHARE_ID
    blob = json.dumps(sent.as_dict())
    assert _ACK not in blob
    rendered = _render_operate(sent)
    assert rendered == "waveshare first reply"
    assert WAVESHARE_ID not in rendered
    assert _ACK not in rendered


def test_req301_delayed_reply_is_waited_for(omb_http, monkeypatch):
    host, port, router = omb_http
    _fast_poll(monkeypatch)
    user = {"id": "u1", "role": "user", "kind": "text", "text": "hello"}
    reply = {
        "id": "a1",
        "role": "bot",
        "kind": "text",
        "text": "arrived after poll",
        "turnTerminal": True,
    }
    state = {"n": 0}

    def thread_msgs():
        state["n"] += 1
        if state["n"] < 3:
            return 200, {"messages": [user]}
        return 200, {"messages": [user, reply]}

    def bots():
        messages = [user, reply] if state["n"] >= 3 else [user]
        return 200, {
            "bots": [
                {
                    "id": WAVESHARE_ID,
                    "name": "waveshare",
                    "threadId": "th-1",
                    "busy": state["n"] < 3,
                    "activity": "working" if state["n"] < 3 else "waiting-on-you",
                    "messages": messages,
                }
            ]
        }

    router.routes = {
        ("GET", "/api/bots"): bots,
        ("GET", "/api/threads/th-1/messages"): thread_msgs,
        ("POST", f"/api/bots/{WAVESHARE_ID}/messages"): (
            202,
            {"ok": True, "threadId": "th-1", "message": {"id": "u1"}},
        ),
        ("POST", "/api/bots"): (500, {"error": "do not mint"}),
    }
    sent = remotes_core.operate(
        "omb", "send", prompt="hello", target=WAVESHARE_ID, config=_cfg(host, port)
    )
    assert sent.ok is True
    assert sent.data["text"] == "arrived after poll"
    assert _render_operate(sent) == "arrived after poll"


def test_req301_timeout_is_named_error_not_uuid_ack(omb_http, monkeypatch):
    host, port, router = omb_http
    _fast_poll(monkeypatch)
    router.routes = {
        ("GET", "/api/bots"): (
            200,
            {
                "bots": [
                    {
                        "id": WAVESHARE_ID,
                        "name": "waveshare",
                        "threadId": "th-1",
                        "busy": True,
                        "activity": "working",
                        "messages": [{"id": "u1", "role": "user", "kind": "text", "text": "hello"}],
                    }
                ]
            },
        ),
        ("GET", "/api/threads/th-1/messages"): (
            200,
            {"messages": [{"id": "u1", "role": "user", "kind": "text", "text": "hello"}]},
        ),
        ("POST", f"/api/bots/{WAVESHARE_ID}/messages"): (
            202,
            {"ok": True, "threadId": "th-1", "message": {"id": "u1"}},
        ),
        ("POST", "/api/bots"): (500, {"error": "do not mint"}),
    }
    sent = remotes_core.operate(
        "omb", "send", prompt="hello", target=WAVESHARE_ID, config=_cfg(host, port)
    )
    assert sent.ok is False
    assert "timed out" in sent.detail
    assert _ACK not in sent.detail
    blob = json.dumps(sent.as_dict())
    assert _ACK not in blob
    rendered = _render_operate(sent)
    assert "timed out" in rendered
    assert _ACK not in rendered
    assert WAVESHARE_ID not in rendered


def test_req301_waveshare_target_id_is_not_replaced_by_minted_bot(omb_http, monkeypatch):
    host, port, router = omb_http
    _fast_poll(monkeypatch)
    user = {"id": "u1", "role": "user", "kind": "text", "text": "hello"}
    reply = {
        "id": "a1",
        "role": "bot",
        "kind": "text",
        "text": "stay on waveshare",
        "turnTerminal": True,
    }
    router.routes = {
        ("GET", "/api/bots"): (
            200,
            {
                "bots": [
                    {
                        "id": WAVESHARE_ID,
                        "name": "waveshare",
                        "threadId": "th-1",
                        "busy": False,
                        "activity": "waiting-on-you",
                        "messages": [user, reply],
                    }
                ]
            },
        ),
        ("POST", f"/api/bots/{WAVESHARE_ID}/messages"): (
            202,
            {"ok": True, "threadId": "th-1", "message": {"id": "u1"}},
        ),
        ("GET", "/api/threads/th-1/messages"): (200, {"messages": [user, reply]}),
        ("POST", "/api/bots"): (201, {"bot": {"id": "open-swarm", "name": "open-swarm"}}),
    }
    sent = remotes_core.operate(
        "omb", "send", prompt="hello", target=WAVESHARE_ID, config=_cfg(host, port)
    )
    assert sent.ok is True
    assert sent.data["bot_id"] == WAVESHARE_ID
    assert sent.data["bot_id"] != "open-swarm"
    create_posts = [path for path, _ in router.posted if path.rstrip("/") == "/api/bots"]
    assert create_posts == []
    message_posts = [path for path, _ in router.posted if path == f"/api/bots/{WAVESHARE_ID}/messages"]
    assert message_posts
    assert "open-swarm" not in json.dumps(sent.as_dict())


def test_native_threads_keep_ownership_and_route_exact_send(omb_http, monkeypatch):
    host, port, router = omb_http
    monkeypatch.setattr(remotes_core, "_OMB_POLL_INTERVAL_S", 0.01)
    bot = {"id": WAVESHARE_ID, "threadId": "active", "tasks": [
        {"threadId": "active", "title": "Active"},
        {"threadId": "wanted", "title": "Wanted"},
    ]}
    user = {"id": "u-accepted", "role": "user", "kind": "text", "text": "hello", "sendId": "request-1", "turnId": "turn-1"}
    stale = {"id": "old", "role": "bot", "text": "earlier", "turnTerminal": True}
    unrelated = {"id": "other", "role": "bot", "text": "wrong turn", "turnTerminal": True, "turnId": "turn-2"}
    reply = {"id": "done", "role": "bot", "text": "verified", "turnTerminal": True, "turnId": "turn-1"}
    complete = [stale, user, unrelated, reply]
    pages = iter([[stale], complete, complete, complete, [{**user, "turnId": None}, unrelated]])
    router.routes = {
        ("GET", "/api/bots"): (200, {"bots": [bot, {"id": "other-bot", "tasks": [{"threadId": "foreign"}]}]}),
        ("POST", f"/api/bots/{WAVESHARE_ID}/tasks/wanted"): (200, {"bot": {**bot, "threadId": "wanted"}}),
        ("POST", f"/api/bots/{WAVESHARE_ID}/messages"): (202, {"threadId": "wanted", "message": user}),
        ("GET", "/api/threads/wanted/messages"): lambda: (200, {"messages": next(pages)}),
    }
    request = dict(target=WAVESHARE_ID, config=_cfg(host, port))
    catalog = remotes_core.operate("omb", "list-threads", **request)
    assert catalog.ok and catalog.data["active_thread_id"] == "active"
    wrong = remotes_core.operate("omb", "activate-thread", thread_id="foreign", **request)
    assert not wrong.ok and not router.posted
    activated = remotes_core.operate("omb", "activate-thread", thread_id="wanted", **request)
    assert activated.ok and activated.data["active_thread_id"] == "wanted"
    sent = remotes_core.operate(
        "omb", "send-thread", thread_id="wanted", send_id="request-1", prompt="hello", **request
    )
    assert sent.ok and sent.http_status == 202
    assert sent.data["user_message_id"] == "u-accepted"
    assert sent.data["message_id"] == "done"
    reopened = remotes_core.operate("omb", "open-thread", thread_id="wanted", **request)
    assert reopened.ok and reopened.data["thread_id"] == "wanted"
    opened = remotes_core.operate("omb", "open-thread", thread_id="wanted", send_id="request-1", **request)
    assert opened.data["confirmed_send_id"] == "request-1"
    assert opened.data["message_id"] == "done"
    assert opened.data["turn_id"] == "turn-1"
    ambiguous = remotes_core.operate("omb", "open-thread", thread_id="wanted", send_id="request-1", **request)
    assert ambiguous.ok and "confirmed_send_id" not in ambiguous.data
    assert [row["id"] for row in reopened.data["messages"]][-1] == "done"
    assert [(path, json.loads(body)) for path, body in router.posted] == [
        (f"/api/bots/{WAVESHARE_ID}/tasks/wanted", {}),
        (f"/api/bots/{WAVESHARE_ID}/messages", {"text": "hello", "threadId": "wanted", "sendId": "request-1"}),
    ]


@pytest.mark.parametrize("receipt_status,body,gap", [
    (409, {}, "omb_thread_conflict"),
    (202, {"threadId": "active", "message": {"id": "u", "role": "user", "sendId": "request-1"}}, "omb_thread_receipt_unconfirmed"),
    (202, {"threadId": "wanted", "queued": True}, "omb_thread_receipt_unconfirmed"),
])
def test_native_thread_uncertain_or_refused_sends_are_one_shot(omb_http, receipt_status, body, gap):
    host, port, router = omb_http
    router.routes = {
        ("GET", "/api/bots"): (200, {"bots": [{"id": "bot", "threadId": "active", "tasks": [{"threadId": "wanted"}]}]}),
        ("POST", "/api/bots/bot/messages"): (receipt_status, body),
    }
    result = remotes_core.operate(
        "omb", "send-thread", target="bot", thread_id="wanted", send_id="request-1", prompt="hello", config=_cfg(host, port),
    )
    assert not result.ok and result.gap == gap
    assert len(router.posted) == 1


def test_thread_reply_must_agree_with_admission_turn():
    from swarm.remotes.omb_threads import _confirmed_reply

    rows = [
        {"id": "u", "role": "user"},
        {"id": "other", "role": "bot", "text": "unrelated", "turnTerminal": True, "turnId": "B"},
    ]
    assert _confirmed_reply(rows, "u", "A") is None
    rows[0]["turnId"] = "B"
    assert _confirmed_reply(rows, "u", "A") is None


def _named_config(host, port):
    spec = _cfg(host, port)["remotes"]["omb"]
    return {"llm": {}, "remotes": {"desk-west": {**spec, "kind": "omb"}}}


def test_named_omb_preserves_instance_on_list_and_reply(omb_http, monkeypatch):
    host, port, router = omb_http
    _fast_poll(monkeypatch)
    config = _named_config(host, port)
    router.routes = {
        ("GET", "/api/bots"): (200, {"bots": [{"id": "desk-1", "name": "West"}]}),
        ("POST", "/api/bots/desk-1/messages"): (
            202, {"threadId": "west-1", "message": {"id": "u1"}},
        ),
        ("GET", "/api/threads/west-1/messages"): (200, {"messages": [
            {"id": "u1", "role": "user", "text": "hello"},
            {"id": "a1", "role": "bot", "text": "west", "turnTerminal": True},
        ]}),
    }
    listed = remotes_core.operate("desk-west", "list", config=config)
    assert listed.ok and listed.remote == "desk-west", listed.detail
    sent = remotes_core.operate("desk-west", "send", config=config, target="desk-1", prompt="hello")
    assert sent.ok and sent.remote == "desk-west", sent.detail
    assert sent.data["bot_id"] == "desk-1"
    assert [path for path, _ in router.posted] == ["/api/bots/desk-1/messages"]


@pytest.mark.parametrize("target", ["", "desk-west", "omb", "stale-id"])
def test_named_omb_requires_current_explicit_bot(omb_http, target):
    host, port, router = omb_http
    router.routes = {
        ("GET", "/api/bots"): (200, {"bots": [{"id": "chief-1", "name": "Chief of Staff"}]}),
    }
    sent = remotes_core.operate(
        "desk-west", "send", target=target, prompt="hold", config=_named_config(host, port)
    )
    assert router.posted == []
    assert not sent.ok and sent.remote == "desk-west"
    assert sent.gap == remotes_core.OMB_BOT_REQUIRED_GAP


def test_named_omb_non_bot_word_is_not_the_default_instance(omb_http):
    host, port, router = omb_http
    router.routes = {("GET", "/api/bots"): (200, {"bots": []})}
    config = _named_config(host, port)
    config["remotes"]["openmous"] = config["remotes"].pop("desk-west")
    result = remotes_core.operate("openmous", "send", prompt="hold", config=config)
    assert not result.ok and result.remote == "openmous"
    assert router.posted == []


@pytest.mark.parametrize("late_binding", [False, True])
def test_thread_waits_for_native_turn_before_confirming(omb_http, monkeypatch, late_binding):
    host, port, router = omb_http
    _fast_poll(monkeypatch)
    user = {"id": "u", "role": "user", "sendId": "one"}
    other = {"id": "other", "role": "bot", "text": "unrelated", "turnTerminal": True, "turnId": "B"}
    reply = {**other, "id": "correct", "text": "confirmed", "turnId": "A"}
    reads = 0

    def history():
        nonlocal reads
        reads += 1
        if late_binding and reads >= 2:
            return 200, {"messages": [{**user, "turnId": "A"}, other, reply]}
        return 200, {"messages": [user, other]}

    router.routes = {
        ("GET", "/api/bots"): (200, {"bots": [
            {"id": "bot", "threadId": "current", "tasks": [{"threadId": "current"}]},
        ]}),
        ("POST", "/api/bots/bot/messages"): (202, {"threadId": "current", "message": user}),
        ("GET", "/api/threads/current/messages"): history,
    }
    result = remotes_core.operate(
        "omb", "send-thread", target="bot", thread_id="current", send_id="one",
        prompt="hello", timeout=0.3, config=_cfg(host, port),
    )
    assert len(router.posted) == 1
    if late_binding:
        assert result.ok and result.data["message_id"] == "correct"
        assert result.data["text"] == "confirmed"
    else:
        assert not result.ok and result.gap == "omb_thread_reply_pending"
        assert "text" not in result.data
    assert reads > 1


def test_direct_child_receipt_confirms_send_and_reopen(omb_http, monkeypatch):
    host, port, router = omb_http
    _fast_poll(monkeypatch)
    user = {"id": "user-1", "role": "user", "sendId": "one"}
    reply = {
        "id": "answer", "role": "bot", "parentId": "user-1",
        "turnId": "native-turn", "turnTerminal": True, "text": "confirmed",
    }
    router.routes = {
        ("GET", "/api/bots"): (200, {"bots": [
            {"id": "bot", "threadId": "current", "tasks": [{"threadId": "current"}]},
        ]}),
        ("POST", "/api/bots/bot/messages"): (202, {"threadId": "current", "message": user}),
        ("GET", "/api/threads/current/messages"): (200, {"messages": [user, reply]}),
    }
    params = dict(target="bot", thread_id="current", send_id="one", timeout=0.3, config=_cfg(host, port))
    sent = remotes_core.operate("omb", "send-thread", prompt="hello", **params)
    opened = remotes_core.operate("omb", "open-thread", **params)
    assert len(router.posted) == 1
    assert sent.ok and sent.data["user_message_id"] == "user-1"
    assert opened.ok and opened.data["confirmed_send_id"] == "one"
    for result in (sent, opened):
        assert result.data["message_id"] == "answer"
        assert result.data["turn_id"] == "native-turn"


def test_direct_child_receipt_never_guesses_across_turns():
    from swarm.remotes.omb_threads import _confirmed_reply

    user = {"id": "u", "role": "user", "sendId": "one"}
    reply = {
        "id": "a", "role": "bot", "text": "answer", "parentId": "u",
        "turnId": "A", "turnTerminal": True,
    }
    wrong = {**reply, "id": "b", "turnId": "B"}
    for rows in (
        [user, {**reply, "parentId": "foreign"}],
        [user, {**reply, "turnId": ""}],
        [user, {**reply, "turnTerminal": False}],
        [user, wrong, reply],
        [user, {**user, "id": "second"}, reply],
        [user, {**user, "id": "second", "sendId": "two"}, reply],
        [{**user, "sendId": "other"}, reply],
        [{**user, "turnId": "B"}, reply],
    ):
        assert _confirmed_reply(rows, "u", send_id="one") is None
    assert _confirmed_reply([user, reply], "u", "B", send_id="one") is None


@pytest.mark.parametrize("conflict", ["send", "parent", "duplicate"])
def test_confirmed_turn_rejects_contradictory_owner(conflict):
    from swarm.remotes.omb_threads import _confirmed_reply

    user = {"role": "user", "id": "u", "sendId": "one", "turnId": "A"}
    reply = {
        "id": "a", "role": "bot", "text": "answer", "parentId": "u",
        "turnId": "A", "turnTerminal": True,
    }
    rows = [user, reply]
    if conflict == "send":
        user["sendId"] = "other"
    elif conflict == "parent":
        reply["parentId"] = "other"
    else:
        rows.append({**user, "id": "other"})
    assert _confirmed_reply(rows, "u", "A", send_id="one") is None
