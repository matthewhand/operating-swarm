"""``browserConfigured: false`` must reach the operator, not be dropped.

``GET /api/health`` on an OpenMuse instance answers
``{ok, mode, agentConfigured, browserConfigured}``. The health check read
``agentConfigured`` and stopped: ``browserConfigured`` was read by nobody.
The public instance behind nginx is exactly the case -- it answers
``{"ok": true, "mode": "live", "agentConfigured": true,
"browserConfigured": false}`` -- so an operator looking at a green seat had
no way to learn that the browser and computer surfaces that instance
advertises are not running there. Silent absence is the bug: the seat says
UP, and everything the instance *cannot* do stays invisible.

The verdict belongs in the health detail because the capability is
per-instance and discovered at health time -- a kind-base capability
declaration is static and would be a lie about the LAN instance, which
does have the worker. Only an *explicit* ``false`` is reported: a build
that omits the key is a build that does not make the statement, and
inferring "unavailable" from silence is the same error in a new place.

Hermetic: a loopback router stands in for the Hono server. No live
instance, no browser worker, no network.
"""

from __future__ import annotations

import json
import threading
from functools import partial
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any

import pytest

from swarm.core import remotes as remotes_core
from swarm.core.remote_impls.openmuse import (
    openmuse_clear_token_cache,
)

ACCESS_KEY = "om-ak-issue1659-fixture-not-a-real-secret"
TOKEN = "om-tok-issue1659-fixture-not-a-real-secret"


class _Router(BaseHTTPRequestHandler):
    routes: dict[tuple[str, str], Any] = {}

    def _handle(self, method: str) -> None:
        path = self.path.split("?", 1)[0]
        length = int(self.headers.get("Content-Length", 0))
        if length > 0:
            self.rfile.read(length)
        status, payload = self.routes.get((method, path), (404, {"detail": "no route"}))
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

    def log_message(self, *args) -> None:
        pass

    @classmethod
    def reset(cls) -> None:
        cls.routes = {}


@pytest.fixture
def server():
    _Router.reset()
    openmuse_clear_token_cache()
    httpd = HTTPServer(("127.0.0.1", 0), _Router)
    thread = threading.Thread(
        target=partial(httpd.serve_forever, poll_interval=0.02), daemon=True
    )
    thread.start()
    host, port = "127.0.0.1", httpd.server_address[1]
    yield host, port
    httpd.shutdown()
    httpd.server_close()
    _Router.reset()
    openmuse_clear_token_cache()


@pytest.fixture(autouse=True)
def _no_live_leak(monkeypatch):
    """A developer's real OpenMuse env must never reach an assertion."""
    for name in (
        "OPENMUSE_BASE_URL",
        "OPENMUSE_ACCESS_KEY",
        "OPENMUSE2_BASE_URL",
        "OPENMUSE2_ACCESS_KEY",
    ):
        monkeypatch.delenv(name, raising=False)


def _cfg(host: str, port: int) -> dict[str, Any]:
    return {
        "llm": {},
        "remotes": {
            "openmuse": {
                "base_url": f"http://{host}:{port}",
                "api_key": ACCESS_KEY,
                "kind": "openmuse",
            }
        },
    }


def _serve_snapshot(snapshot: dict[str, Any]) -> None:
    _Router.routes[("POST", "/api/session")] = (200, {"token": TOKEN, "mode": "live"})
    _Router.routes[("GET", "/api/health")] = (200, snapshot)


def test_health_names_the_browser_surfaces_when_the_instance_has_no_worker(server):
    """The verbatim public-instance snapshot, and the reported gap."""
    host, port = server
    _serve_snapshot(
        {
            "ok": True,
            "mode": "live",
            "agentConfigured": True,
            "browserConfigured": False,
        }
    )
    health = remotes_core.check_health(
        "openmuse", config=_cfg(host, port), timeout=3.0
    )
    # The agent surface really is fine, so the seat is UP -- claiming the
    # whole seat is broken would be its own kind of lie.
    assert health.ok is True
    assert health.state == "UP"
    # ...and the surface the instance cannot serve is named, in the
    # instance's own field name so it is traceable to /api/health.
    assert "browserConfigured" in health.detail
    assert "browser" in health.detail.lower()


def test_health_stays_quiet_when_the_instance_has_a_browser_worker(server):
    """A worker is running there: reporting a gap would invent a fault."""
    host, port = server
    _serve_snapshot(
        {
            "ok": True,
            "mode": "live",
            "agentConfigured": True,
            "browserConfigured": True,
        }
    )
    health = remotes_core.check_health(
        "openmuse", config=_cfg(host, port), timeout=3.0
    )
    assert health.ok is True
    assert "browser" not in health.detail.lower()


def test_an_absent_browser_key_is_not_read_as_false(server):
    """Silence is not a statement.

    A build whose snapshot omits the key makes no claim either way. Reading
    it as ``false`` would be the same silent-inference bug pointed the other
    way, so the detail must stay as quiet as the instance is.
    """
    host, port = server
    _serve_snapshot({"ok": True, "mode": "live", "agentConfigured": True})
    health = remotes_core.check_health(
        "openmuse", config=_cfg(host, port), timeout=3.0
    )
    assert health.ok is True
    assert "browser" not in health.detail.lower()


def test_a_non_boolean_is_not_translated_into_a_denial(server):
    """``"false"`` is a different claim from ``false``.

    A harness that stringifies its own boolean has told us how it encodes the
    value, not that the worker is down. Guessing the encoding is how a false
    claim gets made about somebody else's instance.
    """
    host, port = server
    _serve_snapshot({"ok": True, "mode": "live", "browserConfigured": "false"})
    health = remotes_core.check_health(
        "openmuse", config=_cfg(host, port), timeout=3.0
    )
    assert health.ok is True
    assert "browserConfigured" not in health.detail


def test_a_snapshot_that_is_not_an_object_does_not_break_the_probe(server):
    """The prober must survive whatever the instance actually sent.

    ``/api/health`` is a route any instance serves, and this one answers on
    every build the issue has ever seen. A crash in the health path would turn
    a readable answer into a seat that cannot be probed at all.
    """
    host, port = server
    _Router.routes[("POST", "/api/session")] = (200, {"token": TOKEN, "mode": "live"})
    _Router.routes[("GET", "/api/health")] = (200, ["not", "an", "object"])
    health = remotes_core.check_health(
        "openmuse", config=_cfg(host, port), timeout=3.0
    )
    assert health.state == "UP"
    assert "browser" not in health.detail.lower()


def test_another_kind_does_not_inherit_openmuses_field(server):
    """The fact belongs to the harness that publishes it.

    Two harnesses could both publish a ``browserConfigured`` key and mean
    different things by it. The note is resolved per kind, so a hermes
    snapshot carrying the same field is not read through OpenMuse's rules.
    """
    host, port = server
    _Router.routes[("GET", "/health")] = (200, {"ok": True, "browserConfigured": False})
    config = {
        "llm": {},
        "remotes": {
            "hermes": {
                "base_url": f"http://{host}:{port}",
                "api_key": "irrelevant",
                "kind": "hermes",
            }
        },
    }
    health = remotes_core.check_health("hermes", config=config, timeout=3.0)
    assert "browserConfigured" not in (health.detail or "")
