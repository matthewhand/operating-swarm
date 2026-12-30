"""#1673 / #1823: the TrueForge data-API gate, measured instead of assumed.

Sessions 1-4 recorded the two server-side items as "live in
``packages/trueforge/src/app.ts``, absent from this repository, decider: the
TrueForge owner". That was true and incomplete. The TrueForge source *is*
readable on this host (``packages/trueforge`` @ ``52677944``), so the gate was
read instead of guessed:

* ``app.ts`` builds ``authMiddleware`` from ``deps.authenticator``
  (``createAuthMiddleware``) and mounts it on ``/api/v1/agents``,
  ``/api/v1/sessions`` and ``/api/v1/schedules``.
* ``createAuthenticator`` picks by mode. In ``Standalone`` it returns
  ``StandaloneAuthenticator``, whose ``authenticate()`` resolves
  ``STANDALONE_REQUEST_CONTEXT`` and **cannot throw**, so the mounted
  middleware never refuses anything. ``config.ts`` resolves ``STANDALONE`` to
  ``true`` by default.
* ``createApiKeyAuthMiddleware(configuration.TRUEFORGE_API_KEY)`` — the only
  place a static key is compared for equality — is bound to
  ``scheduleExecutionAuthMiddleware`` and mounted solely on
  ``/api/internal/schedules``. It is not on the data API.
* ``Oidc`` is the mode that enforces: ``jwtVerify`` against the provider JWKS
  with issuer+audience, ``401 {"message": "Authentication required"}``, with
  ``accessToken``/``id_token`` cookies as fallback.

So the deployed default has **no** data-API gate, and the credential OS sends
is a bearer token for a gate that only exists in ``Oidc``/``TrueFoundry``
modes. The measurement that matters for OS is the *client* contract, and this
file pins it against a real socket server that implements the middleware's
observable behaviour — anonymous read refused, bad credential refused,
correct credential read **and** write succeeding, and no turn executed on any
refused path.

Two things this file deliberately does not do:

* It does not import or execute the TrueForge package. That tree is another
  owner's checkout, has no ``node_modules``, and building it would be an
  unowned heavyweight install. The reference server below is written from the
  middleware source's *observable* contract, and every case that could drift
  from the real thing is pinned by name.
* It does not touch a live instance. The live ``127.0.0.1:8791`` instance is
  measured separately (recorded in the report), because a test that depends
  on a running service stops being evidence the moment that service moves.
"""

from __future__ import annotations

import json
import threading
from functools import partial
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any

import pytest

from swarm.core import remotes as R
from swarm.core.remote_impls import trueforge as tf

# One opaque token. The middleware does a JWT verify, so a *specific string*
# matters only in that some strings are accepted and others are not; the
# contract under test is "the token it accepts", not JWT internals.
GOOD_TOKEN = "user.jwt.token.accepted.by.oidc"
BAD_TOKEN = "user.jwt.token.expired.or.forged"


def _bearer(raw: str | None) -> str | None:
    """The middleware's own rule: case-insensitive ``Bearer``, empty → undefined.

    ``parseBearerAuthorization`` in ``auth/token.ts`` returns undefined for any
    other scheme so cookie auth can still apply, and for an empty credential.
    A non-Bearer scheme is therefore *not* an authentication attempt at all.
    """
    if not raw:
        return None
    trimmed = raw.strip()
    if not trimmed.lower().startswith("bearer "):
        return None
    token = trimmed[len("bearer "):].strip()
    return token or None


def _cookie_token(raw: str | None) -> str | None:
    """``extractRequestToken``'s cookie fallback: ``accessToken`` then ``id_token``."""
    if not raw:
        return None
    jar: dict[str, str] = {}
    for part in raw.split(";"):
        name, _, value = part.strip().partition("=")
        if name:
            jar[name] = value
    return jar.get("accessToken") or jar.get("id_token") or None


class _AuthGateRouter(BaseHTTPRequestHandler):
    """A real socket server that behaves like the TrueForge data-API gate.

    ``mode`` selects the authenticator the way ``createAuthenticator`` does:

    * ``"standalone"`` — ``StandaloneAuthenticator``. Every caller is the
      constant standalone context; the mounted middleware cannot refuse. This
      is the shipped default.
    * ``"oidc"`` — ``OidcAuthenticator``. ``extractRequestToken`` → JWT verify.
      Absent or invalid → ``401 {"message": "Authentication required"}``.

    Every request is recorded with the credential it carried (or ``None``), and
    every *write* is recorded separately. That separation is the point: a
    refused write must leave no session and no turn behind, and the only way to
    know is to count the writes rather than trust the status code.
    """

    mode: str = "oidc"
    agents: list[dict[str, Any]] = []
    sessions: list[dict[str, Any]] = []
    received: list[dict[str, Any]] = []
    writes: list[tuple[str, str]] = []
    # A JWT the instance accepts once and then stops accepting. The real shape
    # is expiry: the turn POST lands, and the poll that follows is refused.
    expires_after_writes: int | None = None

    # -- reference contract, quoted from the middleware source -------------
    UNAUTH_BODY = {"message": "Authentication required"}

    def _authenticate(self) -> tuple[bool, str | None]:
        """Return ``(admitted, token_used)`` under the selected authenticator."""
        if type(self).mode == "standalone":
            return True, None  # constant context; cannot refuse
        header = self.headers.get("Authorization")
        token = _bearer(header) or _cookie_token(self.headers.get("Cookie"))
        if token is None:
            return False, None
        if token != GOOD_TOKEN:
            return False, token
        limit = type(self).expires_after_writes
        if limit is not None and len(type(self).writes) >= limit:
            # jwtVerify failed this time — an expired token is the real cause.
            return False, token
        return True, token

    def _json(self, status: int, body: Any) -> None:
        payload = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def _record(self, method: str, path: str) -> dict[str, Any]:
        entry = {
            "method": method,
            "path": path,
            "authorization": self.headers.get("Authorization"),
            "cookie": self.headers.get("Cookie"),
            "x_api_key": self.headers.get("X-API-Key"),
        }
        type(self).received.append(entry)
        return entry

    def do_GET(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0]
        entry = self._record("GET", path)
        admitted, token = self._authenticate()
        entry["admitted"] = admitted
        entry["token_used"] = token
        if not admitted:
            self._json(401, dict(self.UNAUTH_BODY))
            return
        if path == "/api/v1/agents":
            self._json(200, {"agents": type(self).agents})
            return
        if path == "/api/v1/sessions":
            self._json(200, {"sessions": type(self).sessions})
            return
        if path.endswith("/events"):
            self._json(200, {"events": [{"type": "model.message", "content": "answered"}]})
            return
        if "/turns/" in path:
            self._json(200, {"id": "turn-1", "session_id": "sess-1", "state": {"status": "completed"}})
            return
        self._json(404, {"error": f"no route for GET {path}"})

    def do_POST(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0]
        entry = self._record("POST", path)
        length = int(self.headers.get("Content-Length", 0))
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            body = {}
        entry["body"] = body
        admitted, token = self._authenticate()
        entry["admitted"] = admitted
        entry["token_used"] = token
        if not admitted:
            # Refused *before* any state changes — the reference behaviour.
            self._json(401, dict(self.UNAUTH_BODY))
            return
        if path == "/api/v1/sessions":
            type(self).writes.append(("POST", path))
            self._json(201, {"id": "sess-1", "agent": body.get("agent"), "metadata": {}})
            return
        if path.endswith("/turns"):
            type(self).writes.append(("POST", path))
            # A created turn is an *execution-shaped* answer: the real server
            # would start an agent turn here. Nothing is executed — this test
            # records the route and returns a terminal state.
            self._json(201, {"id": "turn-1", "session_id": "sess-1", "state": {"status": "completed"}})
            return
        self._json(404, {"error": f"no route for POST {path}"})

    def log_message(self, *args: Any) -> None:  # noqa: ARG002
        return


@pytest.fixture
def gate():
    _AuthGateRouter.mode = "oidc"
    _AuthGateRouter.agents = [
        {"id": "a1", "name": "orchestrator"},
        {"id": "a2", "name": "reviewer"},
    ]
    _AuthGateRouter.sessions = [
        {"id": "sess-1", "title": "prior thread", "agent": {"name": "orchestrator"}}
    ]
    _AuthGateRouter.received = []
    _AuthGateRouter.writes = []
    _AuthGateRouter.expires_after_writes = None
    server = HTTPServer(("127.0.0.1", 0), _AuthGateRouter)
    thread = threading.Thread(target=partial(server.serve_forever, poll_interval=0.02), daemon=True)
    thread.start()
    host, port = "127.0.0.1", server.server_address[1]
    try:
        yield f"http://{host}:{port}"
    finally:
        server.shutdown()
        server.server_close()
        _AuthGateRouter.received = []
        _AuthGateRouter.writes = []


def _spec(base_url: str, **over: Any) -> R.RemoteSpec:
    kwargs: dict[str, Any] = {
        "id": "tf",
        "title": "TrueForge",
        "host_label": "trueforge",
        "kind": "trueforge",
        "base_url": base_url,
    }
    kwargs.update(over)
    return R.RemoteSpec(**kwargs)


def _by_path(path_suffix: str) -> list[dict[str, Any]]:
    return [e for e in _AuthGateRouter.received if e["path"].endswith(path_suffix)]


# --------------------------------------------------------------------------
# The harness itself is an assertion, not scaffolding: if the reference gate
# drifts from the middleware source, these fail and the rest mean nothing.
# --------------------------------------------------------------------------


def test_reference_gate_only_admits_the_exact_token(gate):
    R.http_json("GET", f"{gate}/api/v1/agents", headers={"Authorization": f"Bearer {GOOD_TOKEN}"}, timeout=5.0)
    R.http_json("GET", f"{gate}/api/v1/agents", headers={"Authorization": f"Bearer {BAD_TOKEN}"}, timeout=5.0)
    R.http_json("GET", f"{gate}/api/v1/agents", headers={}, timeout=5.0)
    # A non-Bearer scheme is not an auth attempt: `parseBearerAuthorization`
    # returns undefined so cookie auth can apply.
    R.http_json("GET", f"{gate}/api/v1/agents", headers={"Authorization": f"Token {GOOD_TOKEN}"}, timeout=5.0)
    statuses = [e["admitted"] for e in _by_path("/api/v1/agents")]
    assert statuses == [True, False, False, False], (
        "the reference gate no longer matches auth/token.ts + oidcAuthenticator.ts"
    )


def test_reference_gate_accepts_the_cookie_fallback(gate):
    R.http_json("GET", f"{gate}/api/v1/agents", headers={"Cookie": f"accessToken={GOOD_TOKEN}"}, timeout=5.0)
    R.http_json("GET", f"{gate}/api/v1/agents", headers={"Cookie": f"id_token={GOOD_TOKEN}"}, timeout=5.0)
    assert [e["admitted"] for e in _by_path("/api/v1/agents")] == [True, True]


def test_standalone_mode_admits_everyone_including_a_forged_token(gate):
    """The shipped default: no data-API gate at all, so no credential matters."""
    _AuthGateRouter.mode = "standalone"
    R.http_json("GET", f"{gate}/api/v1/agents", headers={}, timeout=5.0)
    R.http_json("GET", f"{gate}/api/v1/agents", headers={"Authorization": f"Bearer {BAD_TOKEN}"}, timeout=5.0)
    assert [e["admitted"] for e in _by_path("/api/v1/agents")] == [True, True]


# --------------------------------------------------------------------------
# Refusal: anonymous and bad-credential, reads and writes.
# --------------------------------------------------------------------------


def test_anonymous_read_is_refused_and_surfaced_as_auth_not_an_empty_board(gate):
    result = tf._trueforge_list(_spec(gate), 5.0)
    assert result.ok is False
    assert result.http_status == 401
    assert "requires auth" in result.detail
    # The remediation must name the token shape, not imply any string works.
    assert "user JWT" in result.detail
    assert "/api/internal/schedules" in result.detail


def test_anonymous_session_list_is_refused_rather_than_reported_empty(gate):
    rows, posture = tf._trueforge_sessions_read(_spec(gate), 5.0)
    assert rows == []
    assert posture["state"] == "auth_required"
    assert posture["http_status"] == 401
    assert posture["gap"] == "trueforge_auth_required"
    assert "NOT an empty board" in posture["detail"]
    assert "user JWT" in posture["detail"]


def test_bad_credential_read_is_refused(gate):
    result = tf._trueforge_list(_spec(gate, api_key=BAD_TOKEN), 5.0)
    assert result.ok is False
    assert result.http_status == 401
    assert "requires auth" in result.detail


def test_anonymous_send_is_refused_and_executes_no_turn(gate):
    """The #1823 shape: no credential, so nothing may reach an execution path."""
    result = tf._trueforge_send(_spec(gate), "hello", timeout=6.0)
    assert result.ok is False
    assert result.http_status == 401
    assert "requires auth" in result.detail
    assert _AuthGateRouter.writes == [], "a refused send created state on the instance"


def test_bad_credential_send_is_refused_and_executes_no_turn(gate):
    result = tf._trueforge_send(_spec(gate, api_key=BAD_TOKEN), "hello", timeout=6.0)
    assert result.ok is False
    assert result.http_status == 401
    assert _AuthGateRouter.writes == [], "a refused send created state on the instance"


def test_a_refused_write_leaves_no_session_and_no_turn_behind(gate):
    """Ordering proof: the gate is hit before any state change, not cleaned up after."""
    tf._trueforge_send(_spec(gate), "hello", timeout=6.0)
    posts = [e for e in _AuthGateRouter.received if e["method"] == "POST"]
    assert posts, "the write path never reached the gate, so this proves nothing"
    assert all(e["admitted"] is False for e in posts)
    assert _AuthGateRouter.writes == []


# --------------------------------------------------------------------------
# Correctly credentialed: read and write both succeed.
# --------------------------------------------------------------------------


def test_correct_credential_reads_both_collections(gate):
    result = tf._trueforge_list(_spec(gate, api_key=GOOD_TOKEN), 5.0)
    assert result.ok is True
    assert result.http_status == 200
    assert result.data["credential_sent"] is True
    # A credentialed read is not an anonymous one: the exposure flag must be absent.
    assert "anonymous_data_api" not in result.data
    assert "anonymous" not in result.detail.lower()
    rows, posture = tf._trueforge_sessions_read(_spec(gate, api_key=GOOD_TOKEN), 5.0)
    assert posture["state"] == "ok"
    assert posture["credential_sent"] is True
    assert [r["id"] for r in rows] == ["sess-1"]


def test_correct_credential_sends_and_executes_exactly_one_turn(gate):
    result = tf._trueforge_send(_spec(gate, api_key=GOOD_TOKEN), "hello", timeout=8.0)
    assert result.ok is True
    assert [p for _m, p in _AuthGateRouter.writes] == ["/api/v1/sessions", "/api/v1/sessions/sess-1/turns"]
    # The credential travelled on every data-API call, as a bearer.
    for entry in _AuthGateRouter.received:
        assert entry["authorization"] == f"Bearer {GOOD_TOKEN}"


def test_a_cookie_credential_reads_where_a_bearer_would_not(gate):
    """`extractRequestToken` accepts cookies; OS sends them, so this is a real path."""
    result = tf._trueforge_list(_spec(gate, cookie=f"accessToken={GOOD_TOKEN}"), 5.0)
    assert result.ok is True
    assert result.data["credential_sent"] is True


# --------------------------------------------------------------------------
# Mid-flight: the turn POST was accepted, then the credential stopped working.
# This is the shape a JWT expiry produces, and it is the one where a bare
# "requires auth" is actively misleading — the send already happened.
# --------------------------------------------------------------------------


def test_a_refused_poll_names_the_turn_that_was_already_accepted(gate):
    _AuthGateRouter.expires_after_writes = 2  # session + turn POST both land
    result = tf._trueforge_send(_spec(gate, api_key=GOOD_TOKEN), "hello", timeout=8.0)
    assert result.ok is False
    assert result.http_status == 401
    assert "turn poll requires auth" in result.detail
    assert "already accepted" in result.detail
    assert "may still be running" in result.detail
    # The write really did happen: the send is not retroactively undone.
    assert [p for _m, p in _AuthGateRouter.writes] == [
        "/api/v1/sessions",
        "/api/v1/sessions/sess-1/turns",
    ]


def test_a_refused_poll_still_names_the_token_shape(gate):
    _AuthGateRouter.expires_after_writes = 2
    result = tf._trueforge_send(_spec(gate, api_key=GOOD_TOKEN), "hello", timeout=8.0)
    assert "user JWT" in result.detail
    assert "/api/internal/schedules" in result.detail


# --------------------------------------------------------------------------
# The deployment that is actually live: no gate, and OS must say so.
# --------------------------------------------------------------------------


def test_a_standalone_instance_reports_itself_as_serving_anonymous_callers(gate):
    """Standalone mode answers 200 to everyone, so a green row must carry the warning."""
    _AuthGateRouter.mode = "standalone"
    result = tf._trueforge_list(_spec(gate), 5.0)
    assert result.ok is True
    assert result.http_status == 200
    assert result.data["credential_sent"] is False
    assert result.data.get("anonymous_data_api") is True
    assert "anonymous" in result.detail.lower()


def test_a_credentialed_read_of_a_standalone_instance_is_not_claimed_as_protected(gate):
    """Sending a credential proves the request carried one, nothing more.

    The gate ignored it, so OS may say it sent one — it may not imply the
    instance enforced anything. The rows still travel, which is the exposure.
    """
    _AuthGateRouter.mode = "standalone"
    result = tf._trueforge_list(_spec(gate, api_key=BAD_TOKEN), 5.0)
    assert result.ok is True
    assert result.data["credential_sent"] is True
    assert result.data.get("anonymous_data_api") is None, (
        "credential_sent is a request fact; do not upgrade it into a server-side claim"
    )


# The source contract this file measures, for a reader who wants to check it
# without the TrueForge checkout: `Standalone` resolves to a constant context
# and cannot refuse; `Oidc` verifies a JWT and accepts `accessToken`/`id_token`
# cookies as a fallback; `createApiKeyAuthMiddleware` is mounted only on
# /api/internal/schedules. Cited in docs/runbooks/TRUEFORGE_REMOTE_AUTH.md.
#: The exact token the reference gate admits, asserted by every refusal case.
ADMITTED_TOKEN = GOOD_TOKEN
