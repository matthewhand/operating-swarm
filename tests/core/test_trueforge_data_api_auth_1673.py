"""#1673 / #1823 — TrueForge's **data** API has to be answerable for what it is.

#1673 found both TrueForge instances serving ``/api/v1/agents`` and
``/api/v1/sessions`` to an anonymous caller on ``0.0.0.0``, and ranked as its
second remediation: *"Require authentication for the LAN instance … verify with a
negative test: an unauthenticated ``GET /api/v1/agents`` must return ``401``, and
it should become a regression test."* #1823 then confirmed the write path with
the same discriminator — a ``400``/``404`` is a *handler* answer, not an auth
refusal.

So the two things pinned here are the halves OS could get wrong:

* **refusal must be refusal.** With no credential, and with a *wrong*
  credential, the data API answers 401 and OS has to say so — never degrade a
  locked instance into an empty agents list or an empty History picker.
* **acceptance must be attributed.** With the right credential, OS actually
  carries it on the wire, reads, and writes; and when an instance answers 200
  *without* a credential, that answer is the exposure, and has to be named
  rather than rendered as a healthy green row.

Hermetic and inert by construction. Everything runs against a loopback router in
this process. **No agent is ever executed**: the only execution-shaped route is
``POST /api/v1/sessions/<id>/turns``, and the tests assert its hit count, so the
anonymous case proves refusal *before* any turn exists and the credentialed case
proves a write went out to a loopback stub and nowhere else. No model, no
network, no wakeup, no heartbeat, no paid call.
"""

from __future__ import annotations

import json
import threading
from functools import partial
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest

from swarm.core import remotes as remotes_core

TOKEN = "tf-contract-token-not-a-real-secret"
ENV = "TRUEFORGE_CONTRACT_KEY"
AGENT_ROWS = [{"id": "agent-1", "name": "orchestrator"}]
SESSION_ROWS = [{"id": "sess-1", "agent": "orchestrator", "title": "ship the parser"}]


class _LockingTrueForge(BaseHTTPRequestHandler):
    """An instance that actually enforces a credential, plus knobs.

    ``public_agents`` / ``public_sessions`` model the two realistic postures:
    a liveness-only public surface (``/healthz`` is always public here, as it is
    on the real instances), a public agents list in front of a protected
    conversations read, and a fully locked API. ``turn_hits`` is the assertion
    hook that lets a test prove no agent work started.
    """

    routes: dict[tuple[str, str], Any] = {}
    public_agents: bool = False
    public_sessions: bool = False
    drop_sessions: bool = False
    token: str = TOKEN
    auth_headers: list[tuple[str, str, str]] = []
    turn_hits: list[str] = []

    def _authorized(self) -> bool:
        bearer = (self.headers.get("Authorization") or "").strip()
        xkey = (self.headers.get("X-API-Key") or "").strip()
        expected = f"Bearer {self.token}"
        return bearer == expected or xkey == self.token

    def _public(self, method: str, path: str) -> bool:
        """GET-only data routes this instance happens to leave open."""
        if method != "GET":
            return False
        if path == "/api/v1/agents":
            return self.public_agents
        if path == "/api/v1/sessions":
            return self.public_sessions
        return False

    def _handle(self, method: str) -> None:
        path = self.path.split("?", 1)[0]
        self.auth_headers.append((method, path, self.headers.get("Authorization") or ""))
        length = int(self.headers.get("Content-Length") or 0)
        if length > 0:
            self.rfile.read(length)
        # Liveness is public on the real instances, and stays public here: a
        # 401 on /healthz means "alive, unauthenticated", not "locked".
        if path == "/healthz":
            return self._send(200, {"status": "ok", "version": "0.2.0-rc.10"})
        # A route that accepts the request and then says nothing: the
        # "acceptance is unknown" shape, modelled without a second port.
        if self.drop_sessions and method == "GET" and path == "/api/v1/sessions":
            self.close_connection = True
            return
        if not self._authorized() and not self._public(method, path):
            return self._send(401, {"error": "unauthorized"})
        if method == "POST" and path.endswith("/turns"):
            self.turn_hits.append(path)
        entry = self.routes.get((method, path))
        if entry is None:
            return self._send(404, {"error": f"no route for {method} {path}"})
        status, body = entry
        self._send(status, body)

    def _send(self, status: int, body: Any) -> None:
        blob = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(blob)))
        self.end_headers()
        self.wfile.write(blob)

    def do_GET(self) -> None:  # noqa: N802
        self._handle("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._handle("POST")

    def log_message(self, *args: Any) -> None:  # noqa: ARG002 — silence the router
        return


@pytest.fixture
def tf():
    """``(base_url, router)`` for an instance that enforces the credential."""
    _LockingTrueForge.routes = {
        ("GET", "/api/v1/agents"): (200, {"data": AGENT_ROWS}),
        ("GET", "/api/v1/sessions"): (200, {"data": SESSION_ROWS}),
        ("POST", "/api/v1/sessions"): (201, {"data": {"id": "sess-1"}}),
        ("POST", "/api/v1/sessions/sess-1/turns"): (201, {"data": {"id": "turn-1", "state": "RUNNING"}}),
        ("GET", "/api/v1/sessions/sess-1/turns/turn-1"): (200, {"data": {"id": "turn-1", "state": "done"}}),
        (
            "GET",
            "/api/v1/sessions/sess-1/turns/turn-1/events",
        ): (200, {"data": [{"type": "model.message", "content": "done."}]}),
    }
    _LockingTrueForge.public_agents = False
    _LockingTrueForge.public_sessions = False
    _LockingTrueForge.drop_sessions = False
    _LockingTrueForge.token = TOKEN
    _LockingTrueForge.auth_headers = []
    _LockingTrueForge.turn_hits = []
    server = ThreadingHTTPServer(("127.0.0.1", 0), _LockingTrueForge)
    thread = threading.Thread(target=partial(server.serve_forever, poll_interval=0.02), daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        yield base, _LockingTrueForge
    finally:
        server.shutdown()
        server.server_close()


def _cfg(base: str, *, with_key: bool) -> dict[str, Any]:
    remote: dict[str, Any] = {"base_url": base, "api_key_env": ENV}
    if with_key:
        remote["api_key"] = "${" + ENV + "}"
    else:
        # No key at all — the shape of the shipped trueforge default.
        remote["api_key"] = ""
    return {"remotes": {"trueforge": remote}}


# --- refusal ---------------------------------------------------------------


def test_an_anonymous_data_api_read_is_refused_and_named(tf, monkeypatch) -> None:
    """#1673's own negative test, as a regression: no credential -> 401, not rows."""
    base, router = tf
    monkeypatch.delenv(ENV, raising=False)
    listed = remotes_core.operate("trueforge", "list", config=_cfg(base, with_key=False))
    # The request really was attempted, and really was anonymous.
    agent_calls = [c for c in router.auth_headers if c[1] == "/api/v1/agents"]
    assert agent_calls, "OS never attempted the read"
    assert all(auth == "" for _m, _p, auth in agent_calls)
    assert listed.ok is False
    assert listed.http_status == 401
    # The operator's next action is named, and it is the *credential*, not the host.
    assert ENV in listed.detail
    assert "requires auth" in listed.detail


def test_a_bad_credential_is_refused_rather_than_downgraded_to_an_empty_list(
    tf, monkeypatch
) -> None:
    """A wrong key and no key produce the same honest answer, and neither is "0 agents"."""
    base, router = tf
    monkeypatch.setenv(ENV, "not-the-token")
    listed = remotes_core.operate("trueforge", "list", config=_cfg(base, with_key=True))
    assert listed.ok is False
    assert listed.http_status == 401
    assert ENV in listed.detail
    # The refusal did carry the credential — it was refused, not omitted.
    sent = {auth for _m, path, auth in router.auth_headers if path == "/api/v1/agents"}
    assert sent == {"Bearer not-the-token"}


def test_an_anonymous_write_is_refused_before_any_agent_work_exists(tf, monkeypatch) -> None:
    """The Critical trigger from #1823, closed on our side of the wire.

    #1823's discriminator: a ``400``/``404`` is a *handler* answer, so an
    unauthenticated ``POST .../turns`` would mean unauthenticated agent
    execution. Here OS must refuse at the session create, and the assertion is
    the turn counter — zero, because no turn was ever created.
    """
    base, router = tf
    monkeypatch.delenv(ENV, raising=False)
    sent = remotes_core.operate(
        "trueforge",
        "send",
        prompt="reply with exactly OK",
        target="orchestrator",
        config=_cfg(base, with_key=False),
    )
    assert sent.ok is False
    assert sent.http_status == 401
    assert router.turn_hits == [], "a turn was created on a refused submission"
    assert all(auth == "" for _m, _p, auth in router.auth_headers)


# --- acceptance, and its attribution ---------------------------------------


def test_a_credentialed_read_carries_the_credential_and_makes_no_exposure_claim(
    tf, monkeypatch
) -> None:
    base, router = tf
    monkeypatch.setenv(ENV, TOKEN)
    listed = remotes_core.operate("trueforge", "list", config=_cfg(base, with_key=True))
    assert listed.ok is True
    assert listed.data["rows_are"] == "agents"
    assert [row["name"] for row in listed.data["data"]] == ["orchestrator"]
    assert [row["id"] for row in listed.data["sessions"]] == ["sess-1"]
    # It was a *credentialed* read, so nothing on the receipt implies exposure.
    assert listed.data["credential_sent"] is True
    assert "anonymous_data_api" not in listed.data
    assert "no credential" not in listed.detail
    assert "Bearer " + TOKEN in {auth for _m, _p, auth in router.auth_headers}


def test_a_credentialed_write_reaches_the_stub_and_only_the_stub(tf, monkeypatch) -> None:
    """Correctly credentialed read/write, proved without a real agent anywhere."""
    base, router = tf
    monkeypatch.setenv(ENV, TOKEN)
    sent = remotes_core.operate(
        "trueforge",
        "send",
        prompt="reply with exactly OK",
        target="orchestrator",
        config=_cfg(base, with_key=True),
    )
    assert sent.ok is True, sent.detail
    assert router.turn_hits == ["/api/v1/sessions/sess-1/turns"]


def test_an_anonymous_two_hundred_is_reported_as_the_exposure_it_is(tf, monkeypatch) -> None:
    """#1673 remediation (4), on the data API rather than only ``/healthz``.

    This is the posture both real instances are in as of 2026-10-05, and the one
    Settings used to render as a healthy green row.
    """
    base, router = tf
    _LockingTrueForge.public_agents = True
    _LockingTrueForge.public_sessions = True
    monkeypatch.delenv(ENV, raising=False)
    listed = remotes_core.operate("trueforge", "list", config=_cfg(base, with_key=False))
    assert listed.ok is True
    assert listed.data["anonymous_data_api"] is True
    assert listed.data["credential_sent"] is False
    assert "no credential" in listed.detail
    assert "anyone who can reach" in listed.detail
    # Bounded wording: it is an observation about *this* request, not a claim
    # that a stranger on another path is also admitted.
    assert "is unauthenticated" not in listed.detail


# --- the silence this leaf removes -----------------------------------------


def test_a_locked_conversations_read_is_not_reported_as_an_empty_board(
    tf, monkeypatch
) -> None:
    """The real defect: a public agents list in front of a protected sessions read.

    ``_trueforge_sessions`` returned ``[]`` for *any* failure, so this instance —
    whose agents are readable and whose conversations are not — rendered in the
    navbar History picker as a server that simply has no conversations. Same
    empty list, opposite truth.
    """
    base, router = tf
    _LockingTrueForge.public_agents = True
    monkeypatch.delenv(ENV, raising=False)
    listed = remotes_core.operate("trueforge", "list", config=_cfg(base, with_key=False))
    assert listed.ok is True
    assert listed.data["sessions"] == []
    posture = listed.data["sessions_posture"]
    assert posture["state"] == "auth_required"
    assert posture["http_status"] == 401
    assert posture["gap"] == "trueforge_auth_required"
    assert ENV in posture["detail"]
    assert "NOT an empty board" in posture["detail"]
    assert posture["action"]["field"] == "api_key_env"


def test_an_unreachable_conversations_read_says_unreachable_rather_than_empty(
    tf, monkeypatch
) -> None:
    """No status at all is a transport failure, and must not read as an empty board."""
    base, router = tf
    _LockingTrueForge.public_agents = True
    _LockingTrueForge.public_sessions = True
    _LockingTrueForge.drop_sessions = True
    monkeypatch.delenv(ENV, raising=False)
    listed = remotes_core.operate("trueforge", "list", config=_cfg(base, with_key=False))
    assert listed.ok is True
    assert listed.data["sessions"] == []
    posture = listed.data["sessions_posture"]
    assert posture["state"] == "unreachable"
    assert posture["http_status"] is None
    assert "did not answer" in posture["detail"]


def test_a_refused_conversations_read_keeps_the_status_it_observed(tf, monkeypatch) -> None:
    """A 500 on sessions is neither empty nor unreachable, and says which it was."""
    base, router = tf
    _LockingTrueForge.public_agents = True
    _LockingTrueForge.public_sessions = True
    router.routes[("GET", "/api/v1/sessions")] = (500, {"error": "boom"})
    monkeypatch.delenv(ENV, raising=False)
    listed = remotes_core.operate("trueforge", "list", config=_cfg(base, with_key=False))
    assert listed.ok is True
    assert listed.data["sessions"] == []
    posture = listed.data["sessions_posture"]
    assert posture["state"] == "refused"
    assert posture["http_status"] == 500
    # No body is echoed: these are conversation listings.
    assert "boom" not in str(posture)


def test_the_rows_only_sessions_view_keeps_its_empty_on_failure_contract(
    tf, monkeypatch
) -> None:
    """The one remaining caller (send auto-resume) still wants candidates only."""
    base, router = tf
    _LockingTrueForge.public_agents = True
    monkeypatch.delenv(ENV, raising=False)
    spec = remotes_core.load_remote("trueforge", config=_cfg(base, with_key=False))
    assert remotes_core._trueforge_sessions(spec, 2.0) == []
    rows, posture = remotes_core._trueforge_sessions_read(spec, 2.0)
    assert rows == []
    assert posture["state"] == "auth_required"


def test_the_new_gap_code_has_a_human_hint_that_does_not_leak_its_name() -> None:
    from swarm.blueprints.remote_harness.blueprint_remote_harness import (
        _GAP_HINTS,
        _render_operate,
    )
    from swarm.core.remote_harness import capabilities_for  # noqa: F401  (import guard)

    hint = _GAP_HINTS["trueforge_auth_required"]
    assert "trueforge_auth_required" not in hint
    assert "api_key_env" in hint
    rendered = _render_operate(
        remotes_core.OperateResult(
            remote="trueforge",
            op="list",
            ok=False,
            detail="TrueForge refused the read.",
            gap="trueforge_auth_required",
        )
    )
    assert "api_key_env" in rendered
    assert "trueforge_auth_required" not in rendered


def test_health_still_reports_a_locked_instance_as_alive(tf, monkeypatch) -> None:
    """A 401 on ``/healthz`` is "up, unauthenticated", not "locked" and not "down"."""
    base, router = tf
    monkeypatch.delenv(ENV, raising=False)
    health = remotes_core.check_health("trueforge", config=_cfg(base, with_key=False), timeout=2.0)
    assert health.ok is True
    assert health.state == "UP"
    assert health.http_status == 200
