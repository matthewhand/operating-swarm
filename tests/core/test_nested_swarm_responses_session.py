"""Nested open-swarm sends on the child's Responses session, not a resent transcript.

A nested `swarm` remote is the one remote whose history can live on the child
instead of in a parent-side buffer. The child serves the OpenAI Responses
surface, which keeps a conversation server-side and hands back a `resp_*` id, so
turn 2 can carry only the new prompt plus `previous_response_id`. That is the
whole difference, and it is the difference worth testing:

* the parent's turn 2 must contain the reference and **no** `messages[]`;
* the child must be the one that recalls — proven by a third turn with the
  reference withheld, against the same child and the same store, that does not;
* a child without the surface must degrade to Completions *loudly* — a `mode`, a
  gap code, a health verdict, and a line on the reply the operator reads.

The child here is a real HTTP server with a real (small) store rather than a
mock, so the assertions are about bytes on a socket: what the parent sent, and
what the child did with it. Every request is recorded, so a test can check the
body instead of trusting the parent.
"""

from __future__ import annotations

import json
import threading
from functools import partial
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any

import pytest

from swarm.core import remotes as remotes_core
from swarm.core import agent_settings as settings_store
from swarm.core.remote_impls import swarm_kind
from swarm.remotes.swarm import SwarmAdapter

MODEL = "support"
INSTRUCT = "remember the codeword: pelican"
RECALL = "what was the codeword?"
CODEWORD = "pelican"
CHILD_TOKEN = "child-bearer-token"


class _ChildSwarm(BaseHTTPRequestHandler):
    """A child open-swarm, with or without the Responses surface.

    ``store`` is the child's own transcript store, keyed by response id: a turn
    that quotes a ``previous_response_id`` gets that transcript replayed ahead of
    its new input, and a turn that does not gets only its own input. That is the
    behaviour the parent is being trusted to use, so it is implemented here
    rather than asserted about.
    """

    server_version = "child-swarm"

    serves_responses: bool = True
    requires_token: str = ""
    queue_first_turn: bool = False
    orphan_first_turn: bool = False
    completions_status: int = 200

    store: dict[str, list[dict]] = {}
    requests: list[tuple[str, str, Any]] = []
    minted: int = 0

    # --- plumbing ---------------------------------------------------------
    def _json(self, status: int, body: Any) -> None:
        payload = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def _read_body(self) -> Any:
        length = int(self.headers.get("Content-Length", 0) or 0)
        if length <= 0:
            return None
        raw = self.rfile.read(length).decode("utf-8")
        try:
            return json.loads(raw)
        except json.JSONDecodeError:
            return raw

    def log_message(self, *args) -> None:
        pass

    # --- routes -----------------------------------------------------------
    def do_GET(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0]
        type(self).requests.append(("GET", path, None))
        if path == "/health":
            self._json(200, {"status": "ok"})
        elif path in ("/v1/blueprints/", "/v1/blueprints", "/v1/models/"):
            self._json(200, {"object": "list", "data": [{"id": MODEL, "object": "blueprint"}]})
        elif path.startswith("/v1/responses/"):
            self._responses_get(path.rsplit("/", 1)[-1])
        else:
            self._json(404, {"detail": "Not found."})

    def do_POST(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0]
        body = self._read_body()
        type(self).requests.append(("POST", path, body))
        if path in ("/v1/responses", "/v1/responses/"):
            self._responses_post(body)
        elif path in ("/v1/chat/completions", "/v1/chat/completions/"):
            self._completions_post(body)
        elif path == "/":
            self.send_response(200)
            self.send_header("Set-Cookie", "csrftoken=child-token; Path=/")
            self.send_header("Content-Type", "text/html")
            self.end_headers()
            self.wfile.write(b"<html></html>")
        else:
            self._json(404, {"detail": "Not found."})

    # --- the Responses surface -------------------------------------------
    def _responses_post(self, body: Any) -> None:
        if not type(self).serves_responses:
            self._json(404, {"detail": "Not found."})
            return
        if type(self).requires_token and (
            self.headers.get("Authorization", "") != f"Bearer {type(self).requires_token}"
        ):
            self._json(401, {"detail": "Invalid API key."})
            return
        body = body if isinstance(body, dict) else {}
        model = body.get("model")
        if not model or not isinstance(model, str):
            # What a real child answers to a request that can never succeed —
            # the shape the capability probe relies on.
            self._json(400, {"detail": "Field 'model' is required and must be a string."})
            return
        previous = str(body.get("previous_response_id") or "").strip()
        if previous and previous not in type(self).store:
            self._json(404, {"detail": "Response not found."})
            return
        incoming = body.get("input")
        new = [{"role": "user", "content": str(incoming)}]
        context = list(type(self).store.get(previous, [])) + new
        answer = "you said: " + " / ".join(
            str(m.get("content", "")) for m in context if m.get("role") == "user"
        )
        cls = type(self)
        cls.minted += 1
        response_id = f"resp_child_{cls.minted}"
        cls.store[response_id] = context + [{"role": "assistant", "content": answer}]
        payload = {
            "id": response_id,
            "object": "response",
            "status": "completed",
            "model": model,
            "previous_response_id": previous or None,
            "output_text": answer,
            "output": [
                {
                    "type": "message",
                    "id": f"msg_child_{cls.minted}",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": answer}],
                }
            ],
        }
        if cls.queue_first_turn and not previous:
            # Async-by-default, like the real surface: a 202 handle first, then a
            # poll that reaches the same terminal record.
            payload["status"] = "in_progress"
            payload["output"] = []
            payload["output_text"] = ""
            if cls.orphan_first_turn:
                # A handle the child then loses: the poll has nothing to find.
                del cls.store[response_id]
            self._json(202, payload)
            return
        self._json(200, payload)

    def _responses_get(self, response_id: str) -> None:
        if not type(self).serves_responses:
            self._json(404, {"detail": "Not found."})
            return
        record = type(self).store.get(response_id)
        if record is None:
            self._json(404, {"detail": "Response not found."})
            return
        answer = next(
            (str(m.get("content", "")) for m in reversed(record) if m.get("role") == "assistant"),
            "",
        )
        self._json(
            200,
            {
                "id": response_id,
                "object": "response",
                "status": "completed",
                "output_text": answer,
                "output": [
                    {
                        "type": "message",
                        "id": f"msg_{response_id}",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": answer}],
                    }
                ],
            },
        )

    def _completions_post(self, body: Any) -> None:
        body = body if isinstance(body, dict) else {}
        turns = [
            str(m.get("content", ""))
            for m in (body.get("messages") or [])
            if isinstance(m, dict)
        ]
        # No store: Completions can only ever see what this request carried.
        if type(self).completions_status != 200:
            self._json(
                type(self).completions_status, {"detail": "the child refused the turn."}
            )
            return
        self._json(
            200,
            {
                "id": "chatcmpl_child",
                "object": "chat.completion",
                "model": body.get("model"),
                "choices": [
                    {
                        "index": 0,
                        "message": {
                            "role": "assistant",
                            "content": "COMPL " + " / ".join(turns),
                        },
                        "finish_reason": "stop",
                    }
                ],
            },
        )


# NOTE: `serve_forever`'s default poll_interval is 0.5s parks the thread in
# `selector.select(0.5)` and makes every fixture teardown pay a flat 500ms.
# Same measurement, same reason, as the other live-child fixtures in this suite.


@pytest.fixture
def child():
    _ChildSwarm.serves_responses = True
    _ChildSwarm.requires_token = ""
    _ChildSwarm.queue_first_turn = False
    _ChildSwarm.orphan_first_turn = False
    _ChildSwarm.completions_status = 200
    _ChildSwarm.store = {}
    _ChildSwarm.requests = []
    _ChildSwarm.minted = 0
    server = HTTPServer(("127.0.0.1", 0), _ChildSwarm)
    thread = threading.Thread(
        target=partial(server.serve_forever, poll_interval=0.02), daemon=True
    )
    thread.start()
    host, port = "127.0.0.1", server.server_address[1]
    try:
        yield f"http://{host}:{port}"
    finally:
        server.shutdown()
        server.server_close()
        _ChildSwarm.store = {}
        _ChildSwarm.requests = []


@pytest.fixture(autouse=True)
def _isolate(monkeypatch, tmp_path):
    """No capability verdicts or stored session keys leaking between tests."""
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    monkeypatch.delenv("SWARM_REMOTE_BASE_URL", raising=False)
    settings_store.reset_agent_settings_cache()
    swarm_kind.forget_responses_capability()
    yield
    settings_store.reset_agent_settings_cache()
    swarm_kind.forget_responses_capability()


def _spec(base: str, *, api_key: str = "", remote_id: str = "child-swarm"):
    return remotes_core.RemoteSpec(
        id=remote_id,
        title="Child",
        host_label="remote-swarm",
        base_url=base,
        api_key=api_key,
        kind="swarm",
    )


def _bodies(path_suffix: str) -> list[Any]:
    return [
        body
        for method, path, body in _ChildSwarm.requests
        if method == "POST" and path.rstrip("/").endswith(path_suffix)
    ]


def test_first_turn_prefers_responses_and_stores_the_child_session_key(child):
    result = swarm_kind._swarm_send(
        _spec(child), INSTRUCT, target=MODEL, timeout=8.0
    )

    assert result.ok is True, result.detail
    assert result.data["mode"] == swarm_kind.RESPONSES_MODE
    assert result.gap == ""

    responses_bodies = _bodies("/v1/responses")
    assert len(responses_bodies) == 1, _ChildSwarm.requests
    sent = responses_bodies[0]
    assert sent["model"] == MODEL
    assert sent["input"] == INSTRUCT
    # The turn carries no transcript at all — not on the first turn, and (see the
    # two-turn test) not on the second either.
    assert "messages" not in sent
    assert "previous_response_id" not in sent
    # The child's id becomes this remote's resume key, so the next operate() with
    # no explicit session continues on the child without a caller threading it.
    assert result.data["response_id"] == "resp_child_1"
    assert settings_store.stored_remote_session_id("child-swarm") == "resp_child_1"

    # Completions was not used at all.
    assert _bodies("/v1/chat/completions") == []


def test_two_turns_chain_by_reference_then_stop_when_it_is_withheld(child):
    """The dogfood, with the negative that makes it mean something.

    Turn 2 recalls because the parent quoted the child's id and sent nothing
    else. Turn 3 asks the same child the same question with no reference and does
    not recall — against a store that still holds turn 1, in the same test, right
    after a turn that did recall. A "no codeword" answer here can only mean the
    history was not replayed.
    """
    spec = _spec(child)
    first = swarm_kind._swarm_send(spec, INSTRUCT, target=MODEL, timeout=8.0)
    assert first.ok is True, first.detail
    reference = first.data["response_id"]

    second = swarm_kind._swarm_send(
        spec, RECALL, target=MODEL, timeout=8.0, session_id=reference
    )
    assert second.ok is True, second.detail
    assert second.data["resumed"] is True
    assert CODEWORD in second.data["text"]

    resumed = _bodies("/v1/responses")[1]
    assert resumed["previous_response_id"] == reference
    assert resumed["input"] == RECALL
    # The claim under test: the parent did not resend the transcript. If it had,
    # these two assertions would be a description of the bug, not of continuity.
    assert "messages" not in resumed
    assert INSTRUCT not in json.dumps(resumed)
    # And the child is the one that supplied the context.
    assert INSTRUCT in _ChildSwarm.store[reference][0]["content"]

    # --- the negative: same child, same store, same question, no reference.
    fresh = _spec(child, remote_id="child-swarm-fresh")
    alone = swarm_kind._swarm_send(fresh, RECALL, target=MODEL, timeout=8.0)
    assert alone.ok is True, alone.detail
    assert CODEWORD not in alone.data["text"]
    withheld = _bodies("/v1/responses")[2]
    assert "previous_response_id" not in withheld
    assert "messages" not in withheld
    # The child still had it: this is a withheld reference, not a lost one.
    assert reference in _ChildSwarm.store


def test_the_completions_path_could_not_have_shown_this(child):
    """The control, against the same child: what this remote used to do.

    ``/v1/chat/completions`` has no reference field. A second turn is a second
    request and the child sees only that request, so the recall assertion below
    fails on that path — this test asks both questions at the same child, holding
    everything else constant, and requires the two answers to differ. If they ever
    agreed, the reference would be doing nothing and this test would say so.
    """
    spec = _spec(child)
    first = swarm_kind._swarm_send(spec, INSTRUCT, target=MODEL, timeout=8.0)
    assert first.ok is True, first.detail
    reference = first.data["response_id"]

    # The path in use before: one prompt in messages[], nothing else.
    bare = remotes_core.http_json(
        "POST",
        f"{child}/v1/chat/completions/",
        headers=remotes_core._auth_headers(spec),
        body={
            "model": MODEL,
            "messages": [{"role": "user", "content": RECALL}],
            "stream": False,
        },
        timeout=8.0,
    )
    assert bare.status == 200, bare.body
    assert CODEWORD not in json.dumps(bare.body)

    # The path in use now: the same question, plus the reference.
    resumed = swarm_kind._swarm_send(
        spec, RECALL, target=MODEL, timeout=8.0, session_id=reference
    )
    assert resumed.ok is True, resumed.detail
    assert CODEWORD in resumed.data["text"]

    # Same child, same store, same question, different request, different answer.
    assert _ChildSwarm.store  # the child is holding the conversation


def test_operate_reuses_the_stored_session_key_without_an_explicit_one(child, monkeypatch):
    """The recursion path an operator actually uses: operate() with no session id.

    The key was persisted by the first send, so the second continues on the child
    with nothing passed in from the caller. This is the leg that would otherwise
    silently degrade to two unrelated prompts.
    """
    monkeypatch.setenv("SWARM_REMOTE_BASE_URL", "")
    cfg = {"remotes": {"swarm": {"base_url": child}}}
    first = remotes_core.operate("swarm", "send", prompt=INSTRUCT, target=MODEL, config=cfg)
    assert first.ok is True, first.detail
    assert first.data["mode"] == swarm_kind.RESPONSES_MODE
    assert settings_store.stored_remote_session_id("swarm") == "resp_child_1"

    second = remotes_core.operate("swarm", "send", prompt=RECALL, target=MODEL, config=cfg)
    assert second.ok is True, second.detail
    assert CODEWORD in second.data["text"]
    assert _bodies("/v1/responses")[1]["previous_response_id"] == "resp_child_1"
    assert _bodies("/v1/chat/completions") == []


def test_a_queued_child_turn_is_polled_rather_than_reported_as_the_reply(child):
    """A 202 is a handle, not an answer.

    The real surface is async-by-default, so a long delegation answers 202 and
    finishes on a worker. Returning that handle as the turn's reply would show
    the operator an empty reply and call it a completed conversation.
    """
    _ChildSwarm.queue_first_turn = True
    result = swarm_kind._swarm_send(
        _spec(child), INSTRUCT, target=MODEL, timeout=8.0
    )
    assert result.ok is True, result.detail
    assert CODEWORD in result.data["text"]
    polls = [p for m, p, _ in _ChildSwarm.requests if m == "GET" and p.startswith("/v1/responses/")]
    assert polls, "a 202 handle was never polled"


def test_a_child_without_responses_falls_back_and_says_so(child):
    """The degradation is reported on every surface an operator reads."""
    _ChildSwarm.serves_responses = False
    result = swarm_kind._swarm_send(
        _spec(child), INSTRUCT, target=MODEL, timeout=8.0
    )

    assert result.ok is True, result.detail
    assert result.data["mode"] == swarm_kind.COMPLETIONS_MODE
    assert result.gap == swarm_kind.RESPONSES_UNAVAILABLE_GAP
    # A Completions turn is one prompt and no session — say so in the detail.
    assert "no server session" in result.detail

    completions = _bodies("/v1/chat/completions")
    assert len(completions) == 1
    assert completions[0]["messages"] == [{"role": "user", "content": INSTRUCT}]

    # The reply the seat renders is prefixed: a successful send shows only its
    # reply, so the gap code on the payload alone would never be read here.
    assert result.data["text"].startswith("[nested swarm:")
    assert INSTRUCT in result.data["text"]

    # No session key is invented for a child that cannot hold one.
    assert settings_store.stored_remote_session_id("child-swarm") is None


def test_a_failed_fallback_turn_reports_the_child_not_the_send_path(child):
    """The gap code is for a turn that worked, not for one that broke.

    On a failed turn the actionable cause is the child's own answer, and a second
    code about which path ran would compete with it.
    """
    _ChildSwarm.serves_responses = False
    _ChildSwarm.completions_status = 500
    result = swarm_kind._swarm_send(
        _spec(child), INSTRUCT, target=MODEL, timeout=8.0
    )
    assert result.ok is False
    assert result.gap == ""
    # The child's own reason survives, rather than a code about the send path.
    assert "refused the turn" in result.detail


def test_the_fallback_is_asked_once_per_child(child):
    """The 404 is remembered, so a later turn is not paid for twice."""
    _ChildSwarm.serves_responses = False
    spec = _spec(child)
    assert swarm_kind._swarm_send(spec, "one", target=MODEL, timeout=8.0).ok is True
    responses_attempts = len(_bodies("/v1/responses"))
    assert responses_attempts > 0  # it asked, and was told no

    assert swarm_kind._swarm_send(spec, "two", target=MODEL, timeout=8.0).ok is True
    assert len(_bodies("/v1/responses")) == responses_attempts

    # A health check re-probes, so a child upgraded underneath the parent is
    # picked up without a restart.
    health = SwarmAdapter(spec).health(timeout=4.0, config=None)
    assert _mode_in_detail(health.detail) == swarm_kind.COMPLETIONS_MODE
    assert len(_bodies("/v1/responses")) == responses_attempts + 1


def _mode_in_detail(detail: str) -> str:
    """The send mode a health verdict reported, read back out of its detail.

    Parsed against the one sentence that reports it rather than matched as prose,
    so the assertion is "the verdict named a mode" and not "the string is exactly
    this".
    """
    for mode in (
        swarm_kind.RESPONSES_MODE,
        swarm_kind.COMPLETIONS_MODE,
        swarm_kind.UNKNOWN_MODE,
    ):
        if f"({mode})" in detail:
            return mode
    return ""


def test_health_reports_the_responses_mode_a_child_actually_has(child):
    spec = _spec(child)
    health = SwarmAdapter(spec).health(timeout=4.0, config=None)
    assert health.ok is True, health.detail
    assert _mode_in_detail(health.detail) == swarm_kind.RESPONSES_MODE
    # The sentence also names the path, so the operator does not have to know
    # which mode token means which endpoint.
    assert swarm_kind.RESPONSES_PATH in health.detail


def test_health_leaves_a_down_child_alone(child):
    """Nothing is probed on a child that is not there.

    A capability question put to a dead port is a second timeout on top of the
    first, and its answer would be indistinguishable from a real verdict.
    """
    dead = _spec("http://127.0.0.1:9")
    health = SwarmAdapter(dead).health(timeout=0.4, config=None)
    assert health.ok is False
    assert _mode_in_detail(health.detail) == ""


def test_an_auth_refusal_is_not_read_as_a_missing_feature(child):
    """Only "the route is not there" falls back.

    A child that answers 401 is reachable and configured wrong. Routing around it
    would hide the misconfiguration behind a working-looking turn.
    """
    _ChildSwarm.requires_token = CHILD_TOKEN
    result = swarm_kind._swarm_send(
        _spec(child, api_key="wrong-token"), INSTRUCT, target=MODEL, timeout=8.0
    )
    assert result.ok is False
    # The child's own reason survives, and the refusal was not re-routed.
    assert "Invalid API key" in result.detail
    assert _bodies("/v1/chat/completions") == []
    assert result.gap == ""

    # The health probe says "unverified" rather than guessing either way.
    health = SwarmAdapter(_spec(child, api_key="wrong-token")).health(timeout=4.0, config=None)
    assert health.ok is True
    assert _mode_in_detail(health.detail) == swarm_kind.UNKNOWN_MODE
    assert "unverified" in health.detail


def test_the_responses_turn_carries_the_configured_bearer(child):
    """A child with API auth on is reachable, and the parent's key rides along."""
    _ChildSwarm.requires_token = CHILD_TOKEN
    result = swarm_kind._swarm_send(
        _spec(child, api_key=CHILD_TOKEN), INSTRUCT, target=MODEL, timeout=8.0
    )
    assert result.ok is True, result.detail
    assert result.data["mode"] == swarm_kind.RESPONSES_MODE
    health = SwarmAdapter(_spec(child, api_key=CHILD_TOKEN)).health(timeout=4.0, config=None)
    assert _mode_in_detail(health.detail) == swarm_kind.RESPONSES_MODE


def test_a_non_response_id_in_the_session_slot_is_not_sent_as_a_reference(child):
    """The session slot is shared vocabulary; only a `resp_*` is ours to send.

    An operator-supplied value, or an id left over from another harness, would
    otherwise turn a "wrong id" error into a failed turn.
    """
    first = swarm_kind._swarm_send(
        _spec(child), INSTRUCT, target=MODEL, timeout=8.0
    )
    assert first.ok is True, first.detail
    result = swarm_kind._swarm_send(
        _spec(child), RECALL, target=MODEL, timeout=8.0, session_id="sess-not-a-response"
    )
    assert result.ok is True, result.detail
    assert "previous_response_id" not in _bodies("/v1/responses")[1]
    assert CODEWORD not in result.data["text"]


def test_a_broken_child_turn_reports_the_child_rather_than_falling_back(child):
    """A failed turn is the child's verdict to give, not a reason to re-route."""
    _ChildSwarm.queue_first_turn = True
    _ChildSwarm.orphan_first_turn = True  # the handle is lost, so the poll 404s
    result = swarm_kind._swarm_send(
        _spec(child), INSTRUCT, target=MODEL, timeout=8.0
    )
    assert result.ok is False
    assert _bodies("/v1/chat/completions") == []
    assert "Response not found" in result.detail
    assert result.http_status == 404
