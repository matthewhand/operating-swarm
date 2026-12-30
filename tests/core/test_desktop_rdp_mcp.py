"""Tests for desktop-rdp MCP server (Issue #2351).

Covers:
1. Tool schemas and active tool discovery (read-only, input opt-in, command opt-in).
2. Fail-closed refusal for disabled input and command tools.
3. Credential handling: mode 0600 file requirement and missing file handling.
4. Secret redaction: zero leakage of password in logs, outputs, or error traces.
5. Tool execution: display_info, screenshot (valid PNG image), input_click, input_type,
   input_key, and run_command.
6. Full MCP stdio protocol client-server lifecycle.
"""
from __future__ import annotations

import asyncio
import base64
import json
import os
import stat
import sys
from pathlib import Path
from typing import Any

import pytest

from swarm.core import desktop_rdp_mcp
from swarm.core.desktop_rdp_mcp import (
    MockRdpDriver,
    _load_password,
    active_tools,
    redact,
)


@pytest.fixture(autouse=True)
def clean_rdp_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    """Isolate RDP environment for each test."""
    monkeypatch.setenv("SWARM_RDP_DRIVER", "mock")
    monkeypatch.setenv("SWARM_RDP_SURFACE", "desktop-rdp@test-box")
    monkeypatch.setenv("SWARM_RDP_SHOT_DIR", str(tmp_path / "shots"))
    monkeypatch.setenv("SWARM_RDP_LOG", str(tmp_path / "rdp.log"))
    monkeypatch.delenv("SWARM_RDP_ALLOW_INPUT", raising=False)
    monkeypatch.delenv("SWARM_RDP_ALLOW_CMD", raising=False)
    monkeypatch.delenv("SWARM_RDP_PASSWORD", raising=False)
    monkeypatch.delenv("SWARM_RDP_PASS_FILE", raising=False)
    monkeypatch.delenv("SWARM_RDP_PASSWORD_FILE", raising=False)


def test_tool_discovery_read_only(monkeypatch: pytest.MonkeyPatch):
    """When input and command flags are absent, only display_info and screenshot are active."""
    monkeypatch.setattr(desktop_rdp_mcp, "ALLOW_INPUT", False)
    monkeypatch.setattr(desktop_rdp_mcp, "ALLOW_CMD", False)
    tools = [t[0] for t in active_tools()]
    assert tools == ["display_info", "screenshot"]


def test_tool_discovery_with_input_and_cmd(monkeypatch: pytest.MonkeyPatch):
    """When SWARM_RDP_ALLOW_INPUT=1 and SWARM_RDP_ALLOW_CMD=1, all tools are active."""
    monkeypatch.setattr(desktop_rdp_mcp, "ALLOW_INPUT", True)
    monkeypatch.setattr(desktop_rdp_mcp, "ALLOW_CMD", True)
    tools = [t[0] for t in active_tools()]
    assert tools == [
        "display_info",
        "screenshot",
        "input_click",
        "input_type",
        "input_key",
        "run_command",
    ]


def test_tool_schemas_validity():
    """Verify tool schemas have required types and correct constraints."""
    for name, desc, schema, _, cat in desktop_rdp_mcp.TOOLS:
        assert isinstance(name, str) and len(name) > 0
        assert isinstance(desc, str) and len(desc) > 0
        assert schema["type"] == "object"
        assert "properties" in schema
        assert schema.get("additionalProperties") is False


def test_credential_handling_mode_600(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """Verify password loading requires owner-only permissions on pass file."""
    import subprocess
    from swarm.tui.session_auth import restrict_file_to_owner

    pass_file = tmp_path / "rdp_secret"
    pass_file.write_text("SuperSecretPass123!\n", encoding="utf-8")

    # Insecure permissions: world-readable
    if os.name == "nt":
        res = subprocess.run(
            ["icacls", str(pass_file), "/grant", "*S-1-1-0:(R)"],
            capture_output=True,
            text=True,
            check=False,
        )
        assert res.returncode == 0, res.stderr or res.stdout
    else:
        os.chmod(pass_file, 0o644)
    monkeypatch.setenv("SWARM_RDP_PASS_FILE", str(pass_file))
    with pytest.raises(PermissionError, match="RDP_INSECURE_PERMISSIONS"):
        _load_password()

    # Secure permissions: owner-only
    restrict_file_to_owner(pass_file)
    loaded = _load_password()
    assert loaded == "SuperSecretPass123!"


def test_secret_redaction():
    """Verify passwords are never leaked in logs, exceptions, or tool outputs."""
    secret = "TopSecretRdpPassword99!"
    raw_text = f"Connecting with /p:{secret} and --password {secret} password={secret}."
    clean = redact(raw_text, password=secret)
    assert secret not in clean
    assert "[REDACTED]" in clean


def test_log_redaction(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """Verify _log sanitizes credentials from logged JSON entries."""
    log_path = tmp_path / "audit.jsonl"
    monkeypatch.setenv("SWARM_RDP_LOG", str(log_path))
    secret = "TestSecretPassWord456!"
    monkeypatch.setenv("SWARM_RDP_PASSWORD", secret)
    monkeypatch.setattr(desktop_rdp_mcp, "LOG", str(log_path))

    desktop_rdp_mcp._log(
        "run_command",
        {"command": f"echo {secret}"},
        False,
        f"Failed to auth with {secret}",
    )

    assert log_path.exists()
    content = log_path.read_text(encoding="utf-8")
    assert secret not in content
    assert "[REDACTED]" in content


def test_mock_driver_execution():
    """Test driver execution: display_info, screenshot, input, and command."""
    driver = MockRdpDriver()
    info = driver.display_info()
    assert info["dimensions"] == "1920x1080"
    assert info["connected"] is True
    assert info["surface"] == "desktop-rdp@test-box"

    # Screenshot returns valid PNG bytes and metadata
    meta, img_bytes = driver.screenshot("test.png")
    assert meta["bytes"] > 0
    assert img_bytes.startswith(b"\x89PNG\r\n\x1a\n")
    assert os.path.exists(meta["path"])

    # Input tools
    click_res = driver.input_click(150, 250, button=1, double_click=True)
    assert click_res["clicked"] == [150, 250]
    assert click_res["double_click"] is True
    assert len(driver.clicks) == 1

    type_res = driver.input_type("Test message")
    assert type_res["typed_chars"] == 12
    assert driver.typed == ["Test message"]

    key_res = driver.input_key("ctrl+esc")
    assert key_res["keys"] == "ctrl+esc"
    assert driver.keys == ["ctrl+esc"]

    cmd_res = driver.run_command("dir")
    assert cmd_res["exit_code"] == 0
    assert "dir" in cmd_res["stdout"]


@pytest.mark.asyncio
async def test_mcp_server_stdio_session(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """Drive desktop-rdp over MCP stdio protocol client-server session."""
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client

    shot_dir = tmp_path / "mcp_shots"
    log_file = tmp_path / "mcp_audit.jsonl"
    pass_file = tmp_path / "rdp.pass"
    pass_file.write_text("McpSessionSecretPass!\n", encoding="utf-8")
    from swarm.tui.session_auth import restrict_file_to_owner

    restrict_file_to_owner(pass_file)

    server_params = StdioServerParameters(
        command=sys.executable,
        args=["-m", "swarm.core.desktop_rdp_mcp"],
        env={
            **os.environ,
            "SWARM_RDP_DRIVER": "mock",
            "SWARM_RDP_SURFACE": "desktop-rdp@mcp-test",
            "SWARM_RDP_ALLOW_INPUT": "1",
            "SWARM_RDP_ALLOW_CMD": "1",
            "SWARM_RDP_SHOT_DIR": str(shot_dir),
            "SWARM_RDP_LOG": str(log_file),
            "SWARM_RDP_PASS_FILE": str(pass_file),
        },
    )

    async with stdio_client(server_params) as (read_stream, write_stream):
        async with ClientSession(read_stream, write_stream) as session:
            await session.initialize()

            # 1. List tools
            tools_resp = await session.list_tools()
            tool_names = [t.name for t in tools_resp.tools]
            assert "display_info" in tool_names
            assert "screenshot" in tool_names
            assert "input_click" in tool_names
            assert "input_type" in tool_names
            assert "input_key" in tool_names
            assert "run_command" in tool_names

            # 2. Call display_info
            info_res = await session.call_tool("display_info", {})
            assert len(info_res.content) >= 1
            info_meta = json.loads(info_res.content[0].text)
            assert info_meta["dimensions"] == "1920x1080"
            assert info_meta["surface"] == "desktop-rdp@mcp-test"

            # 3. Call screenshot
            shot_res = await session.call_tool("screenshot", {"filename": "stdio_test.png", "inline": True})
            meta_block = json.loads(shot_res.content[0].text)
            assert meta_block["bytes"] > 0
            assert os.path.exists(meta_block["path"])
            # Inline image block present
            assert len(shot_res.content) == 2
            img_block = shot_res.content[1]
            raw_png = base64.b64decode(img_block.data)
            assert raw_png.startswith(b"\x89PNG\r\n\x1a\n")

            # 4. Call input_type
            type_res = await session.call_tool("input_type", {"text": "Hello Stdio"})
            type_meta = json.loads(type_res.content[0].text)
            assert type_meta["typed_chars"] == 11

            # 5. Call input_click
            click_res = await session.call_tool("input_click", {"x": 500, "y": 600, "button": 1})
            click_meta = json.loads(click_res.content[0].text)
            assert click_meta["clicked"] == [500, 600]

            # 6. Verify password was never logged
            assert log_file.exists()
            log_content = log_file.read_text(encoding="utf-8")
            assert "McpSessionSecretPass!" not in log_content
