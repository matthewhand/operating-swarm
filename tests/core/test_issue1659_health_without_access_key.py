"""#1659: the browser-capability fact must survive a seat that has no access key.

The mapping in ``_openmuse_health`` reads ``browserConfigured`` from
``GET /api/health`` and puts the gap in the operator-visible detail. That route
is **unauthenticated** on a stock instance — measured live against the public
one: an anonymous GET and a GET carrying a forged bearer return the same bytes.

The call did not use that. It went through ``_openmuse_call``, which mints a
session *first*, so on a seat whose access key is missing or refused the mint
failed, the route was never read, and the row said only "OpenMuse POST
/api/session requires an access key". The browser/computer surfaces — the whole
reason this route is read — stayed invisible on precisely the seats that need
saying so.

That is not a hypothetical: the public seat on this host is in exactly that
state. ``seat_doctor --kind remote`` reported it as ``auth`` with that sentence
and no mention of a browser, while the instance's own health route said
``browserConfigured: false``.

Four cases, on a real loopback router:

* no access key, the route open → the browser gap is reported, and the seat is
  still ``UP`` (the agent surface is fine; claiming the whole seat is broken
  would be its own lie);
* no access key and the instance *gates* ``/api/health`` → the authenticated
  path is used, unchanged, so an instance that does protect the route is not
  downgraded by this change;
* no access key, route open, ``browserConfigured: true`` → quiet, as before;
* no access key, route open, key absent from the snapshot → quiet, because
  silence is not a statement.

Hermetic: loopback router only, no live instance, no browser worker, no network.
The developer environment's real OpenMuse variables are deleted by an autouse
fixture, so nothing here can be satisfied by a credential on this host.
"""

from __future__ import annotations

import json
import threading
from functools import partial
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any

import pytest

from swarm.core import remotes as remotes_core
from swarm.core.remote_impls.openmuse import openmuse_clear_token_cache

NO_WORKER_SNAPSHOT = {
    "ok": True,
    "mode": "live",
    "agentConfigured": True,
    "browserConfigured": False,
}


class _Router(BaseHTTPRequestHandler):
    routes: dict[tuple[str, str], Any] = {}
    seen: list[tuple[str, str, str | None]] = []

    def _handle(self, method: str) -> None:
        path = self.path.split("?", 1)[0]
        length = int(self.headers.get("Content-Length", 0))
        if length > 0:
            self.rfile.read(length)
        type(self).seen.append((method, path, self.headers.get("Authorization")))
        status, payload = type(self).routes.get((method, path), (404, {"detail": "no route"}))
        data = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:  # noqa: N802
        self._handle("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._handle("POST")

    def log_message(self, *args) -> None:  # noqa: ARG002
        return

    @classmethod
    def reset(cls) -> None:
        cls.routes = {}
        cls.seen = []


@pytest.fixture
def server():
    _Router.reset()
    openmuse_clear_token_cache()
    httpd = HTTPServer(("127.0.0.1", 0), _Router)
    thread = threading.Thread(target=partial(httpd.serve_forever, poll_interval=0.02), daemon=True)
    thread.start()
    host, port = "127.0.0.1", httpd.server_address[1]
    try:
        yield host, port
    finally:
        httpd.shutdown()
        httpd.server_close()
        _Router.reset()
        openmuse_clear_token_cache()


@pytest.fixture(autouse=True)
def _no_live_leak(monkeypatch):
    for name in (
        "OPENMUSE_BASE_URL",
        "OPENMUSE_ACCESS_KEY",
        "OPENMUSE2_BASE_URL",
        "OPENMUSE2_ACCESS_KEY",
    ):
        monkeypatch.delenv(name, raising=False)


def _cfg_without_key(host: str, port: int) -> dict[str, Any]:
    """A configured seat whose access key is **absent** — the public seat's state.

    No ``api_key``, and the env var it would resolve from is deleted by the
    autouse fixture, so ``_access_key`` resolves to ``""`` and the mint is
    refused by any instance that requires one.
    """
    return {
        "llm": {},
        "remotes": {
            "openmuse": {
                "base_url": f"http://{host}:{port}",
                "kind": "openmuse",
            }
        },
    }


def _refuse_the_mint() -> None:
    _Router.routes[("POST", "/api/session")] = (401, {"detail": "access key required"})


def test_no_access_key_still_reports_the_missing_browser_surfaces(server):
    """The regression. The route is open; the credential is not needed to read it."""
    host, port = server
    _Router.routes[("GET", "/api/health")] = (200, dict(NO_WORKER_SNAPSHOT))
    _refuse_the_mint()

    health = remotes_core.check_health(
        "openmuse", config=_cfg_without_key(host, port), timeout=5.0
    )

    # The agent surface is genuinely fine, so the seat is UP — claiming the
    # whole seat is broken would be a different lie.
    assert health.ok is True
    assert health.state == "UP"
    assert health.http_status == 200
    # The instance's own field name, so the claim is traceable to /api/health.
    assert "browserConfigured" in health.detail
    assert "browser" in health.detail.lower()
    # And the auth gap is no longer what the row is about: it now carries a
    # capability fact instead of only "you are missing a key".
    assert "requires an access key" not in health.detail


def test_the_unauthenticated_probe_sends_no_credential(server):
    """A health probe must not leak a token to prove it does not need one."""
    host, port = server
    _Router.routes[("GET", "/api/health")] = (200, dict(NO_WORKER_SNAPSHOT))
    _refuse_the_mint()

    remotes_core.check_health("openmuse", config=_cfg_without_key(host, port), timeout=5.0)

    health_calls = [e for e in _Router.seen if e[1] == "/api/health"]
    assert health_calls, "the health route was never read"
    assert all(auth is None for _m, _p, auth in health_calls), (
        "the pre-mint probe must carry no Authorization header"
    )


def test_an_instance_that_gates_the_health_route_still_uses_the_authenticated_path(server):
    """The fallback, so this change cannot downgrade a protected instance.

    The verdict asserted here is the *pre-existing* one for this shape, not an
    idealised one: a credential is supplied, the mint succeeds, and the route
    still answers 401 after the one permitted re-mint. This lane's change adds
    a pre-mint probe and must leave that outcome untouched — the probe simply
    falls through to the authenticated path when the instance refuses it.
    """
    host, port = server
    _Router.routes[("GET", "/api/health")] = (401, {"detail": "sign in to OpenMuse"})
    _Router.routes[("POST", "/api/session")] = (200, {"token": "t", "mode": "live"})

    health = remotes_core.check_health(
        "openmuse",
        config={
            "llm": {},
            "remotes": {
                "openmuse": {
                    "base_url": f"http://{host}:{port}",
                    "api_key": "a-real-key",
                    "kind": "openmuse",
                }
            },
        },
        timeout=5.0,
    )

    # The authenticated path really was taken: the mint happened.
    assert [e for e in _Router.seen if e[1] == "/api/session"], (
        "the mint was skipped, so the fallback did not run"
    )
    assert health.state == "UNKNOWN"
    assert "still refuses the session after re-auth" in health.detail
    # And the browser claim is not invented from a route that refused us.
    assert "browser" not in health.detail.lower()


def test_a_missing_browser_key_stays_quiet_without_an_access_key(server):
    """Silence is not a statement, with or without a credential."""
    host, port = server
    _Router.routes[("GET", "/api/health")] = (
        200,
        {"ok": True, "mode": "live", "agentConfigured": True},
    )
    _refuse_the_mint()

    health = remotes_core.check_health(
        "openmuse", config=_cfg_without_key(host, port), timeout=5.0
    )
    assert health.ok is True
    assert "browser" not in health.detail.lower()
