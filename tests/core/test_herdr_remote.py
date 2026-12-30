"""REQ-64: Herdr is an opt-in remotes kind. No live LAN. No tokens."""

from __future__ import annotations

import json
import subprocess
import threading
from functools import partial
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest
from helpers.private_net import assert_no_private_ip

from swarm.core import remotes as remotes_core
from swarm.herdr import (
    HERDR_NOT_CONFIGURED,
    HerdrClient,
    cli_remote_from_base,
    is_localhost_base,
)
from swarm.herdr.remote import KIND_ID


class _Router(BaseHTTPRequestHandler):
    routes: dict[tuple[str, str], tuple[int, dict | list | str]] = {}

    def _handle(self, method: str) -> None:
        key = (method, self.path.split("?", 1)[0])
        status, body = self.routes.get(key, (404, {"error": "no route"}))
        payload = json.dumps(body).encode("utf-8") if not isinstance(body, str) else body.encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self) -> None:  # noqa: N802
        self._handle("GET")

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
def http_router():
    server = HTTPServer(("127.0.0.1", 0), _Router)
    thread = threading.Thread(target=partial(server.serve_forever, poll_interval=0.02), daemon=True)
    thread.start()
    host, port = "127.0.0.1", server.server_address[1]
    yield host, port, _Router
    server.shutdown()
    server.server_close()
    _Router.routes = {}


def test_kind_id_is_herdr():
    assert KIND_ID == "herdr"
    assert "herdr" in remotes_core.REMOTE_IDS
    assert "herdr" in remotes_core.OPT_IN_REMOTE_IDS
    labels = {item["id"]: item["label"] for item in remotes_core.remote_kind_catalog()}
    assert labels["herdr"] == "Herdr"
    assert labels["omb"] == "OpenMousBot"


def test_unconfigured_herdr_is_absent_and_errors():
    cfg = {"llm": {}, "remotes": {}}
    assert "herdr" not in remotes_core.load_all_remotes(cfg)
    assert remotes_core.load_placed_members(cfg) == ["hermes", "omb", "rakazo"]
    with pytest.raises(remotes_core.RemoteError, match="not configured"):
        remotes_core.load_remote("herdr", cfg)
    health = remotes_core.check_health("herdr", config=cfg, timeout=0.2)
    assert health.ok is False
    assert "not configured" in health.detail
    assert_no_private_ip(health.detail)
    listed = remotes_core.operate("herdr", "list", config=cfg)
    assert listed.ok is False
    assert "not configured" in listed.detail


def test_herdr_default_is_not_a_lan_host():
    spec = remotes_core.default_spec("herdr")
    assert spec.base_url == ""
    assert_no_private_ip(spec.base_url)
    # Was: assert "10.0.0." not in spec.notes or "No baked LAN" in spec.notes
    if "No baked LAN" not in spec.notes:
        assert_no_private_ip(spec.notes)


def test_persist_local_herdr_then_it_appears(tmp_path: Path, monkeypatch):
    cfg = tmp_path / "swarm_config.json"
    cfg.write_text(json.dumps({"llm": {}}), encoding="utf-8")
    monkeypatch.delenv("HERDR_BASE_URL", raising=False)
    spec, path = remotes_core.persist_remote(
        "herdr", herdr_mode="local", config_path=cfg
    )
    assert path == cfg
    assert spec.id == "herdr"
    assert spec.herdr_mode == "local"
    data = json.loads(cfg.read_text(encoding="utf-8"))
    saved = data["remotes"]["herdr"]
    assert saved["herdr_mode"] == "local"
    assert "base_url" not in saved
    assert "api_key" not in saved
    pub = remotes_core.load_all_remotes(data)["herdr"].public_dict()
    assert pub["kind"] == "herdr"
    assert pub["api_key_set"] is False


def test_cli_remote_uses_configured_base_localhost_omits_flag():
    assert is_localhost_base("http://127.0.0.1:9")
    assert cli_remote_from_base("http://127.0.0.1:9") == ""
    assert cli_remote_from_base("http://localhost:9") == ""
    assert cli_remote_from_base("http://herdr.example.test:9") == "http://herdr.example.test:9"
    with pytest.raises(ValueError, match="not configured"):
        cli_remote_from_base("")


def test_from_remote_config_uses_configured_base(monkeypatch):
    calls: list[list[str]] = []

    def runner(argv, timeout=None):
        calls.append(list(argv))
        return __import__("subprocess").CompletedProcess(argv, 0, '{"ok":true}', "")

    cfg = {"remotes": {"herdr": {"base_url": "http://127.0.0.1:9"}}}
    monkeypatch.delenv("HERDR_BASE_URL", raising=False)
    HerdrClient.from_remote_config(cfg, runner=runner).agent_list()
    assert calls[0] == ["herdr", "agent", "list"]
    assert "--remote" not in calls[0]

    calls.clear()
    from swarm.herdr.ssh import SSHNotConfiguredError

    cfg = {"remotes": {"herdr": {"base_url": "http://herdr.example.test:9"}}}
    with pytest.raises(SSHNotConfiguredError, match="SSH-shaped"):
        HerdrClient.from_remote_config(cfg, runner=runner)

    with pytest.raises(remotes_core.RemoteError, match="not configured"):
        HerdrClient.from_remote_config({"remotes": {}}, runner=runner)


def test_herdr_health_and_list_stub_http(http_router, monkeypatch):
    host, port, router = http_router
    router.routes = {
        ("GET", "/health"): (200, {"status": "ok", "app": "herdr"}),
        (
            "GET",
            "/agents",
        ): (
            200,
            {"agents": [{"pane_id": "w3:p1", "state": "idle", "name": "grok"}]},
        ),
    }
    monkeypatch.delenv("HERDR_BASE_URL", raising=False)
    cfg = {
        "llm": {},
        "remotes": {"herdr": {"base_url": f"http://{host}:{port}", "api_key": "${HERDR_API_KEY}"}},
    }
    health = remotes_core.check_health("herdr", config=cfg, timeout=2.0)
    assert health.ok is True
    assert health.state == "UP"
    listed = remotes_core.operate("herdr", "list", config=cfg)
    assert listed.ok is True
    names = [item["name"] for item in listed.data["members"]]
    assert names == ["w3:p1"]
    assert listed.data["members"][0]["kind"] == "herdr"














def test_operate_list_uses_per_spec_client_exact_argv(monkeypatch):
    import subprocess
    from unittest.mock import patch

    calls: list[list[str]] = []

    def runner(argv, timeout=None):
        del timeout
        calls.append(list(argv))
        if argv[-2:] == ["agent", "list"]:
            return subprocess.CompletedProcess(
                argv, 0, '{"agents":[{"pane_id":"w3:p1","state":"idle"}]}', ""
            )
        if argv[-2:] == ["workspace", "list"]:
            return subprocess.CompletedProcess(argv, 0, '{"workspaces":[]}', "")
        return subprocess.CompletedProcess(argv, 0, "{}", "")

    from swarm.herdr.remote import herdr_client_from_spec as real_factory

    def spy(spec=None, **kwargs):
        kwargs.setdefault("runner", runner)
        return real_factory(spec, **kwargs)

    cfg = {"remotes": {"herdr": {"herdr_mode": "local"}}}
    monkeypatch.delenv("HERDR_BASE_URL", raising=False)
    with patch("swarm.herdr.remote.herdr_client_from_spec", side_effect=spy):
        listed = remotes_core.operate("herdr", "list", config=cfg)
    assert listed.ok is True
    # #849: construction is per-spec; argv flows through the injected runner.
    assert calls == [
        ["herdr", "workspace", "list"],
        ["herdr", "agent", "list"],
    ]


def test_herdr_health_and_list_stub_http_sends_configured_auth(http_router, monkeypatch):
    host, port, router = http_router
    captured_auth: list[str] = []
    orig_handle = router._handle

    def _handle(self, method: str) -> None:
        captured_auth.append(self.headers.get("Authorization") or "")
        orig_handle(self, method)

    monkeypatch.setattr(router, "_handle", _handle)
    router.routes = {
        ("GET", "/health"): (200, {"status": "ok", "app": "herdr"}),
        (
            "GET",
            "/agents",
        ): (
            200,
            {"agents": [{"pane_id": "w3:p1", "state": "idle", "name": "grok"}]},
        ),
    }
    monkeypatch.setenv("HERDR_API_KEY", "test-herdr-token")
    monkeypatch.delenv("HERDR_BASE_URL", raising=False)
    cfg = {
        "llm": {},
        "remotes": {"herdr": {"base_url": f"http://{host}:{port}", "api_key": "${HERDR_API_KEY}"}},
    }
    listed = remotes_core.operate("herdr", "list", config=cfg)
    assert listed.ok is True
    assert any(header == "Bearer test-herdr-token" for header in captured_auth)


def test_herdr_not_configured_constant_mentions_settings():
    assert "Settings" in HERDR_NOT_CONFIGURED
    assert "SSH" in HERDR_NOT_CONFIGURED
    assert_no_private_ip(HERDR_NOT_CONFIGURED)
    assert "OpenMousBot" in HERDR_NOT_CONFIGURED


def test_sanitize_herdr_response_strips_box_drawing_and_status_footers():
    """#850: Strip box-drawing status lines and trailing shortcut footers while preserving code and tables."""
    raw = (
        "| | summary of conversation |\n"
        "|---|---|\n"
        "Here is the deployment overview:\n\n"
        "| Service | Status | Version |\n"
        "|---|---|---|\n"
        "| auth | active | v1.0.0 |\n"
        "| api | active | v2.1.0 |\n\n"
        "```python\n"
        "# Inside code block, box and ctrl+p must be preserved\n"
        "┃ ┃ ┃ ┃ Build GLM-5.3-Flash Nvidia ╹▀▀▀▀ 35.3K (4%) ctrl+p commands\n"
        "```\n\n"
        "Deployment finished successfully.\n\n"
        "┃ ┃ ┃ ┃ Build GLM-5.3-Flash Nvidia ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀ 35.3K (4%) ctrl+p commands\n"
        "ctrl+c to exit"
    )
    cleaned = remotes_core.sanitize_herdr_response(raw)
    assert "| | summary of conversation |" not in cleaned
    assert "| Service | Status | Version |" in cleaned
    assert "| auth | active | v1.0.0 |" in cleaned
    assert "```python" in cleaned
    assert "Inside code block, box and ctrl+p must be preserved" in cleaned
    assert "Deployment finished successfully." in cleaned
    assert not cleaned.endswith("ctrl+p commands")
    assert not cleaned.endswith("ctrl+c to exit")
    assert "35.3K (4%)" not in cleaned.splitlines()[-1]






def test_read_herdr_recent_raw_and_sanitized():
    """#850: read_herdr_recent_raw returns unstripped pane text, read_herdr_recent sanitizes."""
    from unittest.mock import patch

    raw_pane = (
        "| | summary of conversation |\n"
        "Recent terminal status\n"
        "┃ ┃ ┃ ┃ Build GLM-5.3-Flash Nvidia ╹▀▀▀▀ 35.3K (4%) ctrl+p commands"
    )

    def runner(argv, timeout=None):
        del timeout
        if "read" in argv:
            return subprocess.CompletedProcess(
                argv, 0, json.dumps({"text": raw_pane}), ""
            )
        return subprocess.CompletedProcess(argv, 0, "{}", "")

    client = HerdrClient(runner=runner)
    with patch("swarm.core.remote_teams.herdr_client_from_settings", return_value=client):
        raw = remotes_core.read_herdr_recent_raw("grok")
        assert raw == raw_pane

        sanitized = remotes_core.read_herdr_recent("grok")
        assert sanitized == "Recent terminal status"
        assert "| | summary of conversation |" not in sanitized
        assert "ctrl+p" not in sanitized
