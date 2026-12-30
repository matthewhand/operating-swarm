"""Tests for the harness_fleet blueprint grammar, classification, and config overrides."""
from __future__ import annotations

import socket
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from swarm.blueprints.harness_fleet.blueprint_harness_fleet import HarnessFleetBlueprint
from functools import partial


async def _collect(gen):
    return [c async for c in gen]


def _final(chunks):
    for c in chunks:
        msgs = c.get("messages") if isinstance(c, dict) else None
        if msgs and msgs[0].get("content"):
            return msgs[0]["content"]
    return None


@pytest.fixture
def bp():
    # builtins: false keeps tests hermetic — no live LAN probes.
    config = {
        "llm": {},
        "harness_fleet": {"builtins": False, "entries": {}},
    }
    return HarnessFleetBlueprint(config=config)


async def _ask(bp, content, params=None):
    bp.set_params(params or {})
    return _final(await _collect(bp.run([{"role": "user", "content": content}])))


class _Handler(BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok")

    def log_message(self, *args):  # silence
        pass


@pytest.fixture
def http_server():
    server = HTTPServer(("127.0.0.1", 0), _Handler)
    t = threading.Thread(target=partial(server.serve_forever, poll_interval=0.02), daemon=True)
    t.start()
    yield "127.0.0.1", server.server_address[1]
    server.shutdown()
    server.server_close()


@pytest.mark.asyncio
async def test_swarm_test_mode_skips_builtin_lan_probes(monkeypatch):
    monkeypatch.setenv("SWARM_TEST_MODE", "1")

    def _boom(*_a, **_k):
        raise AssertionError("SWARM_TEST_MODE must not open sockets to the builtin fleet")

    monkeypatch.setattr(socket, "create_connection", _boom)
    b = HarnessFleetBlueprint(config={"llm": {}})
    out = await _ask(b, "ping")
    assert out and out.strip()
    assert "nemohermes-36" not in out
    assert "198.51.100." not in out


@pytest.mark.asyncio
async def test_default_inventory_never_invents_or_probes_endpoints(monkeypatch):
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    calls = []
    monkeypatch.setattr(socket, "create_connection", lambda *args, **kwargs: calls.append(args))
    b = HarnessFleetBlueprint(config={"llm": {}, "remotes": {}})
    out = await _ask(b, "list")
    assert "No configured harnesses" in out
    out = await _ask(b, "status")
    assert "No configured harnesses" in out
    assert not calls


@pytest.mark.asyncio
async def test_inventory_reads_only_explicit_remote_registration(monkeypatch, http_server):
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    host, port = http_server
    b = HarnessFleetBlueprint(config={"llm": {}, "remotes": {
        "hermes-test": {"kind": "hermes", "base_url": f"http://{host}:{port}", "health_path": "/"},
        "hermes-half-configured": {"kind": "hermes", "title": "Missing endpoint"},
        "flowise-test": {"kind": "flowise", "base_url": "http://192.0.2.1:3000"},
        "retired": {"kind": "hermes", "base_url": "http://example.invalid:8888", "archived": True},
    }})
    out = await _ask(b, "list")
    assert "hermes-test" in out and f"{host}:{port}" in out
    assert "retired" not in out
    assert "nemohermes-36" not in out
    assert "hermes-half-configured" in out and "endpoint TBD" in out
    assert "flowise-test" in out
    calls = []
    actual_probe = b._tcp_probe
    def probe(host, port, timeout):
        calls.append((host, port))
        return actual_probe(host, port, timeout)
    monkeypatch.setattr(b, "_tcp_probe", probe)
    out = await _ask(b, "status")
    assert calls == [(host, port)]
    assert "✓ hermes-test" in out and "UP" in out
    assert "UNKNOWN" in out


@pytest.mark.asyncio
async def test_legacy_builtins_true_cannot_reactivate_static_hosts(monkeypatch):
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    b = HarnessFleetBlueprint(config={"llm": {}, "harness_fleet": {"builtins": True}})
    assert await _ask(b, "list") == "Harness fleet inventory:\n\nNo configured harnesses. Add an explicit remote or fleet entry."


@pytest.mark.asyncio
async def test_list_empty_inventory(bp):
    out = await _ask(bp, "list")
    assert "inventory" in out
    assert "10.0.0" not in out  # builtins excluded


@pytest.mark.asyncio
async def test_status_reports_down_for_closed_port(bp):
    bp._config["harness_fleet"] = {
        "builtins": False,
        "entries": {"ghost": {"host": "127.0.0.1", "port": 1, "kind": "test"}},
    }
    out = await _ask(bp, "status")
    assert "✗ ghost" in out and "DOWN" in out
    assert "refused/timed out" in out


@pytest.mark.asyncio
async def test_check_single_up_service(bp, http_server):
    host, port = http_server
    bp._config["harness_fleet"] = {
        "builtins": False,
        "entries": {"tiny": {"host": host, "port": port, "kind": "test"}}
    }
    out = await _ask(bp, f"check tiny")
    assert "✓ tiny" in out
    assert "UP" in out


@pytest.mark.asyncio
async def test_auth_expected_401_counts_as_up(bp, http_server):
    class AuthHandler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            self.send_response(401)
            self.end_headers()

        def log_message(self, *args):
            pass

    host, port = http_server

    server = HTTPServer(("127.0.0.1", 0), AuthHandler)
    threading.Thread(target=partial(server.serve_forever, poll_interval=0.02), daemon=True).start()
    try:
        bp._config["harness_fleet"] = {
            "builtins": False,
            "entries": {
                "gated": {
                    "host": "127.0.0.1",
                    "port": server.server_address[1],
                    "kind": "test",
                    "health_path": "/api/",
                    "auth_expected": True,
                }
            }
        }
        out = await _ask(bp, "status")
        assert "auth required, expected" in out
    finally:
        server.shutdown()
        server.server_close()


@pytest.mark.asyncio
async def test_endpoint_tbd_is_unknown_not_down(bp):
    bp._config["harness_fleet"] = {
        "builtins": False,
        "entries": {"mystery": {"host": "10.9.9.9", "endpoint_tbd": True}},
    }
    out = await _ask(bp, "check mystery")
    assert "?" in out and "UNKNOWN" in out
    assert "not configured" in out


@pytest.mark.asyncio
async def test_check_unknown_name_lists_choices(bp):
    out = await _ask(bp, "check nope")
    assert "nope" in out.lower()
    assert "Known:" in out


@pytest.mark.asyncio
async def test_config_entries_override_builtins(bp, http_server):
    host, port = http_server
    bp._config["harness_fleet"] = {
        "builtins": False,
        "entries": {"ollama-30": {"host": host, "port": port}},
    }
    out = await _ask(bp, "check ollama-30")
    # override wins: probes the local server (UP), not the real .30 box
    assert "✓ ollama-30" in out


@pytest.mark.asyncio
async def test_params_op_and_name(bp, http_server):
    host, port = http_server
    bp._config["harness_fleet"] = {
        "builtins": False,
        "entries": {"svc": {"host": host, "port": port, "kind": "test"}}
    }
    out = await _ask(bp, "", params={"op": "check", "name": "svc"})
    assert "✓ svc" in out


@pytest.mark.asyncio
async def test_tcp_only_entry_up_when_port_open(http_server):
    host, port = http_server
    config = {"llm": {}, "harness_fleet": {"entries": {}}}
    b = HarnessFleetBlueprint(config=config)
    b.set_params({})
    state, detail = b._classify({"host": host, "port": port}, timeout=2.0)
    assert state == "UP"
    assert "tcp" in detail


@pytest.mark.asyncio
async def test_registered_https_uses_configured_scheme_and_path(monkeypatch):
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    b = HarnessFleetBlueprint(config={"llm": {}, "remotes": {
        "test-remote": {"kind": "flowise", "base_url": "https://telemetry.example.invalid/prefix", "health_path": "/health"},
    }})
    calls = []
    monkeypatch.setattr(b, "_tcp_probe", lambda host, port, timeout: 1)
    def fake_http(host, port, path, timeout, *, scheme):
        calls.append((host, port, path, scheme))
        return 200
    monkeypatch.setattr(b, "_http_status", fake_http)
    out = await _ask(b, "status")
    assert "UP" in out
    assert calls == [("telemetry.example.invalid", 443, "/prefix/health", "https")]


@pytest.mark.asyncio
async def test_probe_does_not_follow_redirect_off_registered_endpoint(bp):
    class RedirectHandler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            self.send_response(302)
            self.send_header("Location", "http://example.invalid:8000/")
            self.end_headers()
        def log_message(self, *_args):
            pass
    server = HTTPServer(("127.0.0.1", 0), RedirectHandler)
    t = threading.Thread(target=partial(server.serve_forever, poll_interval=0.02), daemon=True)
    t.start()
    try:
        assert bp._http_status("127.0.0.1", server.server_address[1], "/", 1) == 302
    finally:
        server.shutdown()
        server.server_close()


@pytest.mark.asyncio
async def test_explicit_fleet_override_can_supply_missing_remote_endpoint(http_server):
    host, port = http_server
    b = HarnessFleetBlueprint(config={"llm": {}, "remotes": {
        "unwired": {"kind": "hermes"},
    }, "harness_fleet": {"entries": {"unwired": {"host": host, "port": port}}}})
    assert "✓ unwired" in await _ask(b, "check unwired")


@pytest.mark.asyncio
async def test_explicit_documentation_host_is_unknown_without_tcp_probe(bp, monkeypatch):
    bp._config["harness_fleet"]["entries"] = {
        "doc": {"host": "203.0.113.77", "port": 8000},
    }
    calls = []
    monkeypatch.setattr(bp, "_tcp_probe", lambda *args: calls.append(args))
    assert "UNKNOWN" in await _ask(bp, "check doc")
    assert not calls
