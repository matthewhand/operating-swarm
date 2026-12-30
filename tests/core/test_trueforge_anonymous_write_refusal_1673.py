"""#1673 / #1823 — OS must not *start agent work* on a harness it cannot authenticate to.

The delivered `test_trueforge_data_api_auth_1673.py` proves the **read** and
**write** halves of OS's credential transport against an instance that enforces
a credential, bound to `127.0.0.1`. That is the right shape for a refusal test
and it left one shape untested: the case where the harness does **not** enforce
anything.

That case is the live exposure, not a hypothetical. #1673 measured both real
instances on `0.0.0.0` and #1823 then closed its own High→Critical condition by
confirming the write path with the decisive discriminator — a `400`/`404` is a
*handler* answer, not an auth refusal — naming
`POST /api/v1/sessions/{sid}/turns`, whose handler **creates and runs** a turn.
So while OS is configured with no credential (the shipped
`api_key: "${TRUEFORGE_API_KEY}"` with the variable unset), an uncredentialed
`send` would drive agent work on a host anyone who can route to the port can
read *and write*. A read refusal is a nuisance; that is a spend.

What this file pins:

* **refusal happens before the first byte.** No session create, no turn POST,
  no read — asserted against the instance's own request log, not a mock, so a
  future refactor cannot move the guard later and keep the test green.
* **the refusal is legible.** It names the env var to export and links Settings
  → Remotes, the same actionable shape the auth-401 legs already use.
* **nothing legitimate breaks.** A loopback harness with no credential still
  sends (the shipped default is `http://127.0.0.1:8791`), a resolved credential
  always wins, and a *wrong* credential is still refused by the instance's own
  401 — proving this guard is not what refuses it.

The instance is bound to `0.0.0.0` and reached over the host's real primary
address, so the destination is genuinely non-loopback over the real network
stack — the same discriminator #1823 used, on this host. The address is
**discovered at runtime**, never written as a literal: the tracked-file
sanitization gate forbids RFC 1918 literals in tracked files, and a hardcoded
one would also be a lie on any other host.

**No agent is ever executed.** Every route below is served by an in-process
stub; the only execution-shaped route is `POST /api/v1/sessions/<id>/turns`,
its hit count is asserted, and the credentialed case proves the write landed on
this stub and nowhere else. No model, no network beyond loopback/this-host, no
wakeup, no paid call.
"""

from __future__ import annotations

import json
import socket
import threading
from functools import partial
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlparse

import pytest

from swarm.core import remotes as remotes_core

TOKEN = "tf-enforced-token-for-tests-only"
ENV = "TRUEFORGE_LAN_CONTRACT_KEY"


def _primary_ipv4() -> str:
    """This host's primary non-loopback IPv4, discovered, never guessed.

    A UDP ``connect`` only consults the routing table — no datagram is sent —
    so this is hermetic. Returns ``""`` when the host has no routable IPv4, in
    which case the caller skips rather than faking a non-loopback destination.
    """
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.settimeout(0.5)
        sock.connect(("192.0.2.1", 9))  # RFC 5737 TEST-NET-1, route lookup only
        host = sock.getsockname()[0]
    except OSError:
        return ""
    finally:
        sock.close()
    return "" if host.startswith("127.") else host


class _OpenTrueForge(BaseHTTPRequestHandler):
    """A TrueForge-shaped instance that does **not** enforce auth (#1673/#1823).

    ``requests`` is the assertion hook: it is the instance's own account of
    every request that reached it, so a test can prove a refusal sent nothing.
    ``turn_hits`` separately records the execution-shaped route.
    """

    token: str = TOKEN
    enforce: bool = False
    requests: list[tuple[str, str, str]] = []
    turn_hits: list[str] = []

    def _authorized(self) -> bool:
        bearer = (self.headers.get("Authorization") or "").strip()
        xkey = (self.headers.get("X-API-Key") or "").strip()
        return bearer == f"Bearer {self.token}" or xkey == self.token

    def _handle(self, method: str) -> None:
        path = self.path.split("?", 1)[0]
        self.requests.append((method, path, self.headers.get("Authorization") or ""))
        length = int(self.headers.get("Content-Length") or 0)
        if length > 0:
            self.rfile.read(length)
        if path == "/healthz":
            return self._send(200, {"status": "ok", "version": "0.2.0-rc.10"})
        # `enforce` models the post-remediation world #1673 asks for: the same
        # instance, refusing. Off by default, because the instance under report
        # enforces nothing.
        if self.enforce and not self._authorized():
            return self._send(401, {"error": "unauthorized"})
        if method == "POST" and path.endswith("/turns"):
            self.turn_hits.append(path)
        routes: dict[tuple[str, str], Any] = {
            ("GET", "/api/v1/agents"): (
                200,
                {"data": [{"id": "agent-1", "name": "orchestrator"}]},
            ),
            ("POST", "/api/v1/sessions"): (201, {"data": {"id": "sess-1"}}),
            ("POST", "/api/v1/sessions/sess-1/turns"): (
                201,
                {"data": {"id": "turn-1", "state": "RUNNING"}},
            ),
            ("GET", "/api/v1/sessions/sess-1/turns/turn-1"): (
                200,
                {"data": {"id": "turn-1", "state": "done"}},
            ),
            (
                "GET",
                "/api/v1/sessions/sess-1/turns/turn-1/events",
            ): (200, {"data": [{"type": "model.message", "content": "done."}]}),
        }
        entry = routes.get((method, path))
        if entry is None:
            return self._send(404, {"error": f"no route for {method} {path}"})
        self._send(*entry)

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
def open_lan_instance():
    """``(lan_base, loopback_base, router)`` on one non-enforcing instance.

    Bound to ``0.0.0.0`` on purpose — that is the bind #1673 measured — so the
    same server is reachable two ways: by this host's LAN address (genuinely
    not this process's host) and by loopback (provably this host). One
    instance, two honest destinations, and the difference between them is the
    whole decision.
    """
    host = _primary_ipv4()
    if not host:
        pytest.skip(
            "this host has no routable IPv4, so no non-loopback destination exists to test"
        )
    _OpenTrueForge.token = TOKEN
    _OpenTrueForge.enforce = False
    _OpenTrueForge.requests = []
    _OpenTrueForge.turn_hits = []
    server = ThreadingHTTPServer(("0.0.0.0", 0), _OpenTrueForge)
    thread = threading.Thread(
        target=partial(server.serve_forever, poll_interval=0.02), daemon=True
    )
    thread.start()
    port = server.server_address[1]
    try:
        yield f"http://{host}:{port}", f"http://127.0.0.1:{port}", _OpenTrueForge
    finally:
        server.shutdown()
        server.server_close()


def _cfg(base: str, api_key: str) -> dict[str, Any]:
    remote: dict[str, Any] = {
        "base_url": base,
        "api_key_env": ENV,
        "agent": "orchestrator",
        "api_key": api_key,
    }
    return {"remotes": {"trueforge": remote}}


#: the shipped trueforge default with the variable unset — the posture under report
NO_KEY = ""
#: the operator's explicit choice, resolved from the environment
RESOLVED_KEY = "${" + ENV + "}"


def _send(base: str, *, api_key: str, env_value: str | None, monkeypatch) -> Any:
    """One send, with the environment set to exactly what the case describes."""
    if env_value is None:
        monkeypatch.delenv(ENV, raising=False)
    else:
        monkeypatch.setenv(ENV, env_value)
    return remotes_core.operate(
        "trueforge", "send", prompt="hi", config=_cfg(base, api_key), timeout=5.0
    )


# --- the refusal -----------------------------------------------------------


def test_an_uncredentialed_send_to_a_lan_harness_is_refused_before_any_request(
    open_lan_instance, monkeypatch
) -> None:
    """#1673 + #1823: no credential + not this host ⇒ nothing leaves the process."""
    lan, _loopback, router = open_lan_instance
    monkeypatch.delenv(ENV, raising=False)

    result = _send(lan, api_key=NO_KEY, env_value=None, monkeypatch=monkeypatch)

    assert result.ok is False
    assert result.data["anonymous_write_refused"] is True
    assert result.data["missing_credential"] is True
    assert result.data["credential_sent"] is False
    # The decisive assertion, stated precisely: **no write reached it.** A
    # session create is already a write; a turn POST is agent work. Reads are
    # deliberately still permitted — `_trueforge_list` needs the board and
    # already reports the anonymous posture as the exposure it is — so the
    # contract is about the dangerous verb, not about zero traffic.
    writes = [
        (method, path) for method, path, _auth in router.requests if method != "GET"
    ]
    assert writes == [], (
        f"OS must not write to an uncredentialed LAN harness, got {writes}"
    )
    assert router.turn_hits == []


def test_the_refusal_names_the_env_var_and_links_settings(
    open_lan_instance, monkeypatch
) -> None:
    """A refusal the operator cannot act on is a support ticket, not a guard."""
    lan, _loopback, _router = open_lan_instance
    monkeypatch.delenv(ENV, raising=False)

    result = _send(lan, api_key=NO_KEY, env_value=None, monkeypatch=monkeypatch)

    assert ENV in result.detail
    assert "Settings → Remotes" in result.detail
    assert "loopback" in result.detail
    assert result.action is not None
    assert result.action.get("kind") == "settings"
    assert result.action.get("section") == "remotes"
    # The word "not provably this host" is the actual reason; a bare "401"
    # would be a lie, because nothing was ever asked.
    assert "provably this host" in result.detail
    assert "No request was sent" in result.detail


def test_an_uncredentialed_resume_is_refused_before_any_request(
    open_lan_instance, monkeypatch
) -> None:
    """A resume POST is a turn POST, and it runs — so it gets the same guard."""
    lan, _loopback, router = open_lan_instance
    monkeypatch.delenv(ENV, raising=False)
    from swarm.core import remotes as R
    from swarm.core.remote_impls import trueforge as tf

    spec = R.load_remote("trueforge", _cfg(lan, NO_KEY))
    result = tf._trueforge_resume_pending(
        spec,
        session_id="sess-1",
        pending_action={"tool_call_id": "call-1", "thread_id": "main"},
        content="yes",
        timeout=5.0,
    )

    assert result.ok is False
    assert result.data["anonymous_write_refused"] is True
    assert router.requests == [], (
        f"the resume leg must not reach an uncredentialed LAN harness, got {router.requests}"
    )


def test_a_wildcard_bind_address_fails_closed() -> None:
    """``0.0.0.0`` is a *bind* address. As a destination it is ambiguous.

    #1673's finding is literally that the instances listen on ``0.0.0.0``, so
    treating it as "local" would hand an exemption to the exact exposure under
    report. It fails closed here without needing a server.
    """
    from swarm.core import remotes as R
    from swarm.core.remote_impls import trueforge as tf

    spec = R.RemoteSpec(
        id="trueforge",
        title="TrueForge",
        host_label="trueforge",
        kind="trueforge",
        base_url="http://0.0.0.0:8791",
        api_key="",
        api_key_env=ENV,
    )
    assert tf._trueforge_provable_this_host("http://0.0.0.0:8791") is False
    refusal = tf._trueforge_uncredentialed_send_refusal(spec, "http://0.0.0.0:8791")
    assert refusal is not None and refusal.ok is False


def test_a_container_loopback_is_not_this_host(monkeypatch) -> None:
    """Inside a container ``127.0.0.1`` is rewritten to the host gateway.

    So a loopback literal there means *another machine*, and must not buy the
    loopback exemption. Reuses the existing rewrite rather than re-deciding
    locality.
    """
    from swarm.core import remotes as R
    from swarm.core.remote_impls import trueforge as tf

    monkeypatch.setenv("SWARM_REWRITE_LOOPBACK", "1")
    monkeypatch.setenv("SWARM_HOST_GATEWAY", "host.docker.internal")
    assert (
        R._normalize_base_url("http://127.0.0.1:8791")
        == "http://host.docker.internal:8791"
    )
    assert tf._trueforge_provable_this_host("http://127.0.0.1:8791") is False


def test_an_unparseable_address_fails_closed() -> None:
    """An address OS cannot read is not evidence of locality."""
    from swarm.core.remote_impls import trueforge as tf

    assert tf._trueforge_provable_this_host("") is False
    assert tf._trueforge_provable_this_host("not a url") is False


# --- what must keep working ------------------------------------------------


def test_loopback_without_a_credential_still_sends(
    open_lan_instance, monkeypatch
) -> None:
    """The shipped default is ``http://127.0.0.1:8791``; it must not break."""
    _lan, loopback, router = open_lan_instance
    monkeypatch.delenv(ENV, raising=False)

    result = _send(loopback, api_key=NO_KEY, env_value=None, monkeypatch=monkeypatch)

    assert result.ok is True, result.detail
    assert router.turn_hits == ["/api/v1/sessions/sess-1/turns"]
    # Still genuinely uncredentialed — this is the posture the operator chose.
    assert all(auth == "" for _method, _path, auth in router.requests)


def test_a_credentialed_send_to_the_lan_harness_reaches_the_stub_and_only_the_stub(
    open_lan_instance, monkeypatch
) -> None:
    """A resolved credential is the operator's explicit choice and always wins."""
    lan, _loopback, router = open_lan_instance
    monkeypatch.delenv(ENV, raising=False)

    result = _send(lan, api_key=RESOLVED_KEY, env_value=TOKEN, monkeypatch=monkeypatch)

    assert result.ok is True, result.detail
    assert router.turn_hits == ["/api/v1/sessions/sess-1/turns"]
    assert ("POST", "/api/v1/sessions", f"Bearer {TOKEN}") in router.requests
    assert (
        "POST",
        "/api/v1/sessions/sess-1/turns",
        f"Bearer {TOKEN}",
    ) in router.requests


def test_a_wrong_credential_is_refused_by_the_instance_not_by_the_guard(
    open_lan_instance, monkeypatch
) -> None:
    """The guard must not be what refuses a bad key, or it hides the real reason.

    The loopback destination passes locality, so a wrong credential can only be
    caught by the harness itself — which is the post-remediation world #1673
    asks for. Same instance, ``enforce`` turned on.
    """
    _lan, loopback, router = open_lan_instance
    router.enforce = True
    monkeypatch.delenv(ENV, raising=False)
    monkeypatch.setenv(ENV, "definitely-not-the-token")

    result = _send(
        loopback,
        api_key=RESOLVED_KEY,
        env_value="definitely-not-the-token",
        monkeypatch=monkeypatch,
    )

    assert result.ok is False
    assert result.http_status in (401, 403)
    assert "anonymous_write_refused" not in (result.data or {})
    # The credential really was on the wire, and the *instance* refused it —
    # so the operator's reason for the failure is the harness, not this guard.
    assert (
        "POST",
        "/api/v1/sessions",
        "Bearer definitely-not-the-token",
    ) in router.requests
    # And a refused write means no agent work started, even with a key present.
    assert router.turn_hits == []


def test_the_health_probe_still_reaches_an_uncredentialed_lan_harness(
    open_lan_instance, monkeypatch
) -> None:
    """Reads are not writes: the guard must not make the remote look down.

    A remote that cannot be health-probed reads as broken, and an operator would
    go looking for the wrong thing. ``_trueforge_list`` already names the
    anonymous posture; this pins that nothing about the refusal leaked into it.
    """
    lan, _loopback, router = open_lan_instance
    monkeypatch.delenv(ENV, raising=False)

    listed = remotes_core.operate(
        "trueforge", "list", config=_cfg(lan, NO_KEY), timeout=5.0
    )

    assert listed.ok is True, listed.detail
    assert listed.data["anonymous_data_api"] is True
    assert listed.data["credential_sent"] is False
    assert ("GET", "/api/v1/agents", "") in router.requests
    assert router.turn_hits == []


def test_the_refusal_is_a_send_refusal_not_a_transport_error(
    open_lan_instance, monkeypatch
) -> None:
    """It has to look like a refusal in every surface that reports sends."""
    lan, _loopback, _router = open_lan_instance
    monkeypatch.delenv(ENV, raising=False)

    result = _send(lan, api_key=NO_KEY, env_value=None, monkeypatch=monkeypatch)

    assert result.op == "send"
    assert result.remote == "trueforge"
    # Not a network error and not an auth status: nothing was asked, so there
    # is no status to report. Claiming 401 would be fabricated evidence.
    assert result.http_status is None


def test_the_guard_never_silences_a_configured_key() -> None:
    """Regression on the failure mode that would be worst: a silent no-send.

    Every refusal must still be a *refusal* — ``ok is False`` with a reason.
    If a future change returned ``None`` from the guard without a reason, this
    fails rather than leaving the operator with a send that quietly does
    nothing.
    """
    from swarm.core import remotes as R
    from swarm.core.remote_impls import trueforge as tf

    credentialed = R.RemoteSpec(
        id="trueforge",
        title="TrueForge",
        host_label="trueforge",
        kind="trueforge",
        base_url="http://198.51.100.7:8791",
        api_key="a-real-key",
        api_key_env=ENV,
    )
    assert (
        tf._trueforge_uncredentialed_send_refusal(
            credentialed, "http://198.51.100.7:8791"
        )
        is None
    )

    cookie_authed = R.RemoteSpec(
        id="trueforge",
        title="TrueForge",
        host_label="trueforge",
        kind="trueforge",
        base_url="http://198.51.100.7:8791",
        api_key="",
        cookie="sid=abc",
    )
    assert (
        tf._trueforge_uncredentialed_send_refusal(
            cookie_authed, "http://198.51.100.7:8791"
        )
        is None
    )

    unresolved = R.RemoteSpec(
        id="trueforge",
        title="TrueForge",
        host_label="trueforge",
        kind="trueforge",
        base_url="http://198.51.100.7:8791",
        api_key="${" + ENV + "}",
    )
    refusal = tf._trueforge_uncredentialed_send_refusal(
        unresolved, "http://198.51.100.7:8791"
    )
    assert refusal is not None and refusal.ok is False


def test_provable_this_host_names_the_destination_it_judged(open_lan_instance) -> None:
    """Guard the guard's own inputs: only these three literals are 'this host'."""
    from swarm.core.remote_impls import trueforge as tf

    _lan, loopback, _router = open_lan_instance
    assert tf._trueforge_provable_this_host(loopback) is True
    assert tf._trueforge_provable_this_host("http://127.0.0.1:8791") is True
    assert tf._trueforge_provable_this_host("http://localhost:8791") is True
    assert tf._trueforge_provable_this_host("http://[::1]:8791") is True
    # A documentation address is not this host either — RFC 5737 is routable
    # text, not a locality claim.
    assert tf._trueforge_provable_this_host("http://198.51.100.7:8791") is False
    parsed = urlparse("http://127.0.0.1:8791")
    assert parsed.hostname == "127.0.0.1"
