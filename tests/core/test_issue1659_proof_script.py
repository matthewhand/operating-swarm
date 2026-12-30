"""The #1659 proof tool must not reproduce the bug it exists to disprove.

`scripts/measure_openmuse_browser_capability_1659.py` is what an operator re-runs
when they want to see whether the browser-capability fact is still reachable. Its
"raw GET /api/health" section called `_openmuse_call`, which mints a session first
— the exact ordering A-127 removed from `_openmuse_health`. So the script printed a
correct `check_health` row and, immediately underneath, an *"OpenMuse POST
/api/session requires an access key"* error, on a seat with no access key. The
evidence tool contradicted the fix it was written to show.

These tests run the script's own source, against a real loopback router and a real
configuration, and assert what an operator would see. They do not assert the source
contains a string; they assert the observed request order and the printed output,
which is the thing that was wrong.
"""

from __future__ import annotations

import json
import runpy
import sys
import threading
from functools import partial
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any
from unittest import mock

import pytest

from swarm.core import remotes as remotes_core

SCRIPT = (
    Path(__file__).resolve().parents[2]
    / "scripts"
    / "measure_openmuse_browser_capability_1659.py"
)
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


@pytest.fixture(autouse=True)
def _no_live_leak(monkeypatch):
    for name in (
        "OPENMUSE_BASE_URL",
        "OPENMUSE_ACCESS_KEY",
        "OPENMUSE2_BASE_URL",
        "OPENMUSE2_ACCESS_KEY",
    ):
        monkeypatch.delenv(name, raising=False)


def _config_for(host: str, port: int) -> dict[str, Any]:
    """A seat with NO access key — the public seat's state on this host."""
    return {
        "llm": {},
        "remotes": {"openmuse": {"base_url": f"http://{host}:{port}", "kind": "openmuse"}},
    }


def _run_script(host: str, port: int, capsys) -> str:
    """Run the shipped script end to end against the loopback router.

    The one seam patched is `load_raw_config`, which is the single function both
    `check_health` and `load_remote` read their configuration through. Everything
    downstream of it -- the spec, the probe order, the HTTP requests -- is the
    shipping code, so what these tests assert is the request order the operator
    would cause, not a reimplementation of it.
    """
    argv = ["measure_openmuse_browser_capability_1659.py", "openmuse"]
    config = _config_for(host, port)
    with (
        mock.patch.object(
            remotes_core,
            "load_raw_config",
            return_value=(config, Path("/nonexistent/swarm_config.json")),
        ),
        mock.patch.object(sys, "argv", argv),
    ):
        runpy.run_path(str(SCRIPT), run_name="__main__")
    return capsys.readouterr().out


def test_the_script_reaches_the_health_route_without_minting_a_session(server, capsys):
    """The regression: a seat with no access key must not produce a mint error.

    The route is unauthenticated, so the script's first attempt has to be a plain
    GET. Before the fix the script minted first, the mint was refused, and the
    operator saw only the auth error.
    """
    host, port = server
    _Router.routes[("GET", "/api/health")] = (200, dict(NO_WORKER_SNAPSHOT))
    _Router.routes[("POST", "/api/session")] = (401, {"detail": "access key required"})

    _run_script(host, port, capsys)

    methods = [(method, path) for method, path, _ in _Router.seen]
    assert ("POST", "/api/session") not in methods, (
        "the proof script minted a session before reading the unauthenticated "
        f"health route: {methods}"
    )
    assert ("GET", "/api/health") in methods


def test_the_scripts_first_attempt_carries_no_credential(server, capsys):
    host, port = server
    _Router.routes[("GET", "/api/health")] = (200, dict(NO_WORKER_SNAPSHOT))

    _run_script(host, port, capsys)

    health_hits = [auth for method, path, auth in _Router.seen if path == "/api/health"]
    assert health_hits, "the script never read the health route"
    assert all(auth is None for auth in health_hits), (
        f"the unauthenticated probe sent a credential: {health_hits}"
    )


def test_the_printed_body_is_the_instance_snapshot(server, capsys):
    """An operator must see `browserConfigured: false` in the raw body, not a
    scrubbed shape with the field removed and no explanation."""
    host, port = server
    _Router.routes[("GET", "/api/health")] = (200, dict(NO_WORKER_SNAPSHOT))

    output = _run_script(host, port, capsys)

    assert '"browserConfigured": false' in output
    assert "attempt 1: unauthenticated" in output


def test_a_gated_instance_still_falls_through_to_the_authenticated_path(server, capsys):
    """An instance that DOES protect the route must still be read, not reported as
    a probe failure. That is the property that stops this change from downgrading a
    correctly-locked-down instance."""
    host, port = server
    _Router.routes[("GET", "/api/health")] = (401, {"detail": "unauthorized"})
    _Router.routes[("POST", "/api/session")] = (200, {"token": "mint-ok"})
    _Router.routes[("GET", "/api/session")] = (200, dict(NO_WORKER_SNAPSHOT))

    output = _run_script(host, port, capsys)

    methods = [(method, path) for method, path, _ in _Router.seen]
    assert ("POST", "/api/session") in methods, (
        f"a gated health route was never retried through a session: {methods}"
    )
    assert "attempt 2: mint-then-call" in output


def test_the_script_is_the_one_on_disk_and_not_a_fixture():
    """The script under test is the tracked file, so a passing test cannot be
    evidence about a copy that drifted."""
    assert SCRIPT.is_file()
    with SCRIPT.open(encoding="utf-8") as fh:
        source = fh.read()
    assert "attempt 1: unauthenticated" in source
    assert "measure_openmuse_browser_capability" in str(SCRIPT)
