"""Tests for AcpAdapter, mode selection, capability probe, and permissions.

A fake ACP agent (stdio JSON-RPC stub) is the only process these tests
spawn. CliAdapter is never modified; existing CliAdapter tests stay the
source of truth for print-mode behaviour.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import sys
import time
from pathlib import Path

import pytest

from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint
from swarm.core.acp_adapter import (
    AcpAdapter,
    close_conversation_session,
    reset_sessions_for_tests,
)
from swarm.core.acp_capability import (
    AcpCapabilities,
    clear_capability_cache,
    probe_acp_capability,
)
from swarm.core.acp_launch import (
    PINNED_ACPX_VERSION,
    RAW_ONLY_CLIS,
    acp_launch_command,
    acpx_missing_message,
    filter_mcp_servers,
)
from swarm.core.acp_mode import ACP_MODES, bind_runtime_adapter, resolve_seat_adapter
from swarm.core.acp_permissions import (
    ALWAYS_APPROVE_FLAGS,
    acpx_permission_flags,
    decide_permission_outcome,
)
from swarm.core.cli_adapter import CliAdapter
from swarm.core.cli_catalog import cli_agents_catalog_payload
from swarm.core.cli_sessions import get_cli_session

PY = sys.executable
FAKE = Path(__file__).resolve().parents[1] / "fixtures" / "fake_acp_agent.py"
FAKE_CMD = [PY, str(FAKE)]

SERVERS = {
    "basic-memory": {
        "command": "uvx",
        "args": ["basic-memory", "mcp"],
        "env": {"API_KEY": "secret-token"},
    },
    "sse-remote": {
        "url": "https://example.invalid/sse",
        "type": "sse",
        "headers": {"Authorization": "Bearer t"},
    },
}


def _log_methods(path: Path) -> list[str]:
    if not path.is_file():
        return []
    methods = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        methods.append(json.loads(line)["method"])
    return methods


def _log_params(path: Path, method: str) -> list[dict]:
    out = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        if row.get("method") == method:
            out.append(row.get("params") or {})
    return out


@pytest.fixture(autouse=True)
def _isolate_acp_state():
    reset_sessions_for_tests()
    clear_capability_cache()
    yield
    reset_sessions_for_tests()
    clear_capability_cache()


def _adapter(tmp_path: Path, name: str = "grok", **env) -> AcpAdapter:
    log = tmp_path / "acp.log"
    extra = {"ACP_FAKE_LOG": str(log), **{k: str(v) for k, v in env.items()}}
    return AcpAdapter.from_config(
        name,
        {
            "cmd": [name, "-p={prompt}"],
            "parse": "text",
            "mcp_servers": SERVERS,
            "timeout": 30.0,
        },
        conversation_id=f"conv-{tmp_path.name}",
        user_key="test-owner",
        seat_id="test-seat",
        agent_cmd=FAKE_CMD,
        acpx_bin=None,
        extra_env=extra,
        idle_timeout=300.0,
    )


# --------------------------------------------------------------------------- #
# Launch table / docs pin
# --------------------------------------------------------------------------- #


def test_launch_commands_point_at_local_binaries_not_npx():
    expected = {
        "grok": ["grok", "agent", "stdio"],
        "gemini": ["gemini", "--acp"],
        "qwen": ["qwen", "--acp"],
        "opencode": ["opencode", "acp"],
        "omp": ["omp", "acp"],
        "goose": ["goose", "acp"],
        "claude": ["claude-agent-acp"],
        "codex": ["codex-acp"],
        "pi": ["pi-acp"],
    }
    for name, argv in expected.items():
        assert acp_launch_command(name) == argv
        assert argv[0] != "npx"
        assert "npx" not in argv
    for name in RAW_ONLY_CLIS:
        assert acp_launch_command(name) is None
    assert frozenset({"agy", "kilocode", "ocr"}) == RAW_ONLY_CLIS
    assert "0.20.0" in PINNED_ACPX_VERSION or PINNED_ACPX_VERSION
    assert "acpx@" in acpx_missing_message()
    assert PINNED_ACPX_VERSION in acpx_missing_message()


def test_catalog_payload_includes_acp_probe(monkeypatch):
    clear_capability_cache()
    monkeypatch.setattr(
        "swarm.core.acp_launch.which_cli",
        lambda exe: None if exe in {"pi-acp", "claude-agent-acp", "codex-acp"} else f"/bin/{exe}",
    )
    payload = cli_agents_catalog_payload({"cli_agents": {}})
    acp = payload["acp"]
    assert acp["agy"]["status"] == "raw"
    assert acp["kilocode"]["status"] == "raw"
    assert acp["ocr"]["status"] == "raw"
    assert acp["pi"]["status"] == "adapter_missing"
    assert "pi-acp" in (acp["pi"].get("warning") or "")
    assert acp["grok"]["status"] in {"acp", "raw"}
    assert acp["grok"]["launch"] == ["grok", "agent", "stdio"]
    assert payload["acpx"]["version"] == PINNED_ACPX_VERSION


# --------------------------------------------------------------------------- #
# Handshake (not --help)
# --------------------------------------------------------------------------- #


async def test_initialize_handshake_reads_capabilities(tmp_path, monkeypatch):
    monkeypatch.delenv("PYTEST_CURRENT_TEST", raising=False)
    log = tmp_path / "hs.log"
    env = {
        "ACP_FAKE_LOG": str(log),
        "ACP_FAKE_LOAD_SESSION": "1",
        "ACP_FAKE_MCP_SSE": "0",
        "ACP_FAKE_MCP_HTTP": "1",
    }
    caps = await probe_acp_capability("grok", agent_cmd=FAKE_CMD, extra_env=env)
    assert caps.ok is True
    assert caps.load_session is True
    assert caps.mcp_capabilities["sse"] is False
    assert caps.mcp_capabilities["http"] is True
    assert "initialize" in _log_methods(log)
    assert all(m != "--help" for m in _log_methods(log))


async def test_handshake_failure_is_not_capable(tmp_path):
    clear_capability_cache()
    env = {"ACP_FAKE_FAIL_INIT": "1", "ACP_FAKE_LOG": str(tmp_path / "fail.log")}
    caps = await probe_acp_capability(
        "grok", agent_cmd=FAKE_CMD, extra_env=env, use_cache=False
    )
    assert caps.ok is False
    assert caps.error


# --------------------------------------------------------------------------- #
# Session reuse, MCP, cancel
# --------------------------------------------------------------------------- #


async def test_session_reuse_across_turns(tmp_path):
    log = tmp_path / "acp.log"
    adapter = _adapter(tmp_path)
    first = await adapter.run("hello")
    second = await adapter.run("again")
    assert first.ok and second.ok
    assert first.session_id == second.session_id
    methods = _log_methods(log)
    assert methods.count("session/new") == 1
    assert methods.count("session/prompt") == 2
    assert first.text.startswith("ACP:")
    await adapter.close()


async def test_mcp_servers_in_session_new_keep_secrets_off_argv(tmp_path):
    log = tmp_path / "acp.log"
    adapter = _adapter(tmp_path)
    result = await adapter.run("hi")
    assert result.ok
    news = _log_params(log, "session/new")
    assert news, "session/new must run"
    servers = news[0].get("mcpServers")
    assert isinstance(servers, list)
    names = {row.get("name") for row in servers if isinstance(row, dict)}
    assert "basic-memory" in names
    argv = adapter.last_agent_argv or []
    assert "secret-token" not in argv
    assert "API_KEY" not in argv
    await adapter.close()


async def test_changing_mcp_servers_reopens_session(tmp_path):
    adapter = _adapter(tmp_path)
    first = await adapter.run("one")
    adapter.set_mcp_servers({"other": {"command": "uvx", "args": ["other"]}})
    second = await adapter.run("two")
    assert first.ok and second.ok
    assert first.session_id != second.session_id
    log = tmp_path / "acp.log"
    assert _log_methods(log).count("session/new") == 2
    await adapter.close()


async def test_cancel_sends_session_cancel(tmp_path):
    adapter = _adapter(tmp_path, ACP_FAKE_PROMPT_SLEEP="2")
    chunks = []

    async def _run():
        async for chunk in adapter.stream_run("slow"):
            chunks.append(chunk)
            if not chunk.final:
                await adapter.cancel()

    await _run()
    log = tmp_path / "acp.log"
    assert "session/cancel" in _log_methods(log)
    final = next(c for c in chunks if c.final)
    assert final.result is not None
    await adapter.close()


async def test_close_on_conversation_end(tmp_path):
    adapter = _adapter(tmp_path)
    await adapter.run("hi")
    await close_conversation_session(adapter.conversation_id, "grok")
    log = tmp_path / "acp.log"
    assert "session/close" in _log_methods(log)


async def test_idle_timeout_closes_session(tmp_path, monkeypatch):
    adapter = _adapter(tmp_path)
    adapter.idle_timeout = 0.01
    await adapter.run("hi")
    monkeypatch.setattr(
        "swarm.core.acp_adapter.time.monotonic",
        lambda: adapter.last_used + 10,
    )
    await adapter.reap_idle()
    log = tmp_path / "acp.log"
    assert "session/close" in _log_methods(log)


# --------------------------------------------------------------------------- #
# goose / opencode transports
# --------------------------------------------------------------------------- #


async def test_goose_no_load_and_no_mcp(tmp_path):
    log = tmp_path / "acp.log"
    adapter = AcpAdapter.from_config(
        "goose",
        {"cmd": ["goose", "run", "{prompt}"], "parse": "text"},
        conversation_id="g1",
        agent_cmd=FAKE_CMD,
        acpx_bin=None,
        extra_env={
            "ACP_FAKE_LOG": str(log),
            "ACP_FAKE_LOAD_SESSION": "0",
            "ACP_FAKE_MCP_HTTP": "0",
            "ACP_FAKE_MCP_SSE": "0",
        },
        mcp_servers=SERVERS,
    )
    first = await adapter.run("a")
    second = await adapter.run("b")
    assert first.session_id == second.session_id
    assert "session/load" not in _log_methods(log)
    news = _log_params(log, "session/new")
    assert news
    servers = news[0].get("mcpServers") or []
    assert servers == []
    await adapter.close()


def test_filter_mcp_drops_sse_when_agent_lacks_it():
    caps = AcpCapabilities(
        ok=True,
        load_session=True,
        mcp_capabilities={"http": True, "sse": False},
    )
    filtered = filter_mcp_servers(SERVERS, caps, cli_name="opencode")
    assert "basic-memory" in filtered
    assert "sse-remote" not in filtered


# --------------------------------------------------------------------------- #
# Mode selection / fallback
# --------------------------------------------------------------------------- #


def test_mode_values_are_auto_acp_raw():
    assert ACP_MODES == ("auto", "acp", "raw")


def test_raw_mode_always_returns_cli_adapter():
    cli = CliAdapter.from_config("grok", {"cmd": ["grok", "-p={prompt}"]})
    chosen, reason = resolve_seat_adapter(
        cli,
        mode="raw",
        conversation_id="c",
        acpx_available=True,
        capable=True,
    )
    assert isinstance(chosen, CliAdapter)
    assert chosen is cli
    assert "raw" in reason


def test_auto_falls_back_when_acpx_missing(caplog):
    cli = CliAdapter.from_config("grok", {"cmd": ["grok", "-p={prompt}"]})
    with caplog.at_level(logging.WARNING):
        chosen, reason = resolve_seat_adapter(
            cli,
            mode="auto",
            conversation_id="c",
            acpx_available=False,
            capable=True,
        )
    assert isinstance(chosen, CliAdapter)
    assert "acpx" in reason.lower()
    assert PINNED_ACPX_VERSION in reason
    assert any("acpx" in r.message.lower() for r in caplog.records)


def test_auto_falls_back_when_handshake_fails(caplog):
    cli = CliAdapter.from_config("grok", {"cmd": ["grok", "-p={prompt}"]})
    with caplog.at_level(logging.INFO):
        chosen, reason = resolve_seat_adapter(
            cli,
            mode="auto",
            conversation_id="c",
            acpx_available=True,
            capable=False,
            capability_error="initialize failed",
            agent_cmd=FAKE_CMD,
        )
    assert isinstance(chosen, CliAdapter)
    assert "initialize" in reason.lower() or "handshake" in reason.lower()


def test_auto_uses_acp_when_capable():
    cli = CliAdapter.from_config("grok", {"cmd": ["grok", "-p={prompt}"]})
    chosen, reason = resolve_seat_adapter(
        cli,
        mode="auto",
        conversation_id="c",
        acpx_available=True,
        capable=True,
        agent_cmd=FAKE_CMD,
    )
    assert isinstance(chosen, AcpAdapter)
    assert "acp" in reason.lower()


def test_bind_runtime_adapter_stays_on_cli_during_pytest():
    cli = CliAdapter.from_config("echo", {"cmd": ["echo", "{prompt}"]})
    chosen = bind_runtime_adapter(
        cli,
        params={},
        config={"cli_agents": {"echo": {"cmd": ["echo", "{prompt}"]}}},
        conversation_id="c",
    )
    assert chosen is cli


def test_forced_acp_without_acpx_does_not_silently_use_raw():
    cli = CliAdapter.from_config("grok", {"cmd": ["grok", "-p={prompt}"]})
    chosen, reason = resolve_seat_adapter(
        cli,
        mode="acp",
        conversation_id="c",
        acpx_available=False,
        capable=True,
        agent_cmd=FAKE_CMD,
    )
    assert not isinstance(chosen, CliAdapter) or chosen is not cli
    assert "acpx" in reason.lower()


# --------------------------------------------------------------------------- #
# Permissions
# --------------------------------------------------------------------------- #


def test_permission_mapping_defaults_to_approve_reads():
    flags = acpx_permission_flags("grok", cmd=["grok", "-p={prompt}"])
    assert flags == ["--approve-reads"]
    assert "--approve-all" not in flags


def test_permission_mapping_approve_all_only_when_configured():
    for name, flag in ALWAYS_APPROVE_FLAGS.items():
        flags = acpx_permission_flags(name, cmd=[name, flag, "-p={prompt}"])
        assert flags == ["--approve-all"], name
    flags = acpx_permission_flags(
        "grok",
        cmd=["grok", "-p={prompt}"],
        approve_all=True,
    )
    assert flags == ["--approve-all"]
    flags = acpx_permission_flags("pi", cmd=["pi", "-p"])
    assert flags == ["--approve-reads"]


def test_acpx_argv_never_includes_secrets():
    argv = AcpAdapter.build_acpx_argv(
        "grok",
        prompt="hi",
        cwd="/tmp/work",
        session_name="conv-1",
        approve_all=False,
        mcp_config_path="/tmp/swarm-mcp/mcp.json",
    )
    assert argv[0] == "acpx"
    assert "--approve-reads" in argv
    assert "--approve-all" not in argv
    joined = " ".join(argv)
    assert "secret" not in joined
    assert "--agent" in argv
    agent = argv[argv.index("--agent") + 1]
    assert agent == "grok agent stdio"


def test_pi_acp_missing_warning_is_user_facing(monkeypatch):
    monkeypatch.setattr(
        "swarm.core.acp_launch.which_cli",
        lambda exe: None if exe == "pi-acp" else f"/bin/{exe}",
    )
    from swarm.core.acp_launch import probe_status_for

    row = probe_status_for("pi")
    assert row["status"] == "adapter_missing"
    assert "pi-acp" in row["warning"]


async def test_closed_session_is_not_reused_across_conversations(tmp_path):
    adapter = _adapter(tmp_path)
    first = await adapter.run("a")
    await adapter.close()
    second = await adapter.run("b")
    assert first.session_id != second.session_id
    log = tmp_path / "acp.log"
    assert _log_methods(log).count("session/new") == 2
    await adapter.close()


# --------------------------------------------------------------------------- #
# Review: raw-only / missing adapter when acpx is present
# --------------------------------------------------------------------------- #


def test_auto_with_acpx_present_raw_only_cli_uses_cli_adapter():
    cli = CliAdapter.from_config("agy", {"cmd": ["agy", "-p={prompt}"]})
    chosen, reason = resolve_seat_adapter(
        cli,
        mode="auto",
        conversation_id="c",
        acpx_available=True,
        capable=True,
    )
    assert chosen is cli
    assert "raw" in reason.lower() or "no acp" in reason.lower()


def test_auto_with_acpx_present_missing_adapter_uses_cli_adapter(monkeypatch):
    monkeypatch.setattr(
        "swarm.core.acp_launch.which_cli",
        lambda exe: None if exe == "claude-agent-acp" else f"/bin/{exe}",
    )
    cli = CliAdapter.from_config("claude", {"cmd": ["claude", "-p={prompt}"]})
    chosen, reason = resolve_seat_adapter(
        cli,
        mode="auto",
        conversation_id="c",
        acpx_available=True,
        capable=True,
    )
    assert chosen is cli
    assert "claude-agent-acp" in reason or "adapter" in reason.lower()


def test_auto_pi_missing_adapter_surfaces_warning(monkeypatch):
    monkeypatch.setattr("swarm.core.acp_mode.acpx_is_available", lambda: True)
    monkeypatch.setattr(
        "swarm.core.acp_launch.which_cli",
        lambda exe: None if exe == "pi-acp" else f"/bin/{exe}",
    )
    cli = CliAdapter.from_config("pi", {"cmd": ["pi", "-p", "{prompt}"]})
    params: dict = {}
    chosen = bind_runtime_adapter(
        cli,
        params=params,
        config={"cli_agents": {"pi": {"cmd": ["pi", "-p", "{prompt}"], "acp_mode": "auto"}}},
        conversation_id="c",
    )
    assert isinstance(chosen, CliAdapter)
    assert chosen is cli
    notice = str(params.get("acp_user_notice") or "")
    assert "pi-acp" in notice


# --------------------------------------------------------------------------- #
# Review: agent→client RPCs
# --------------------------------------------------------------------------- #


def _client_replies(path: Path) -> list[dict]:
    if not path.is_file():
        return []
    rows = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        if row.get("method") == "_client_reply":
            rows.append(row)
    return rows


async def test_permission_request_round_trip_approves_reads(tmp_path):
    adapter = _adapter(tmp_path, ACP_FAKE_ASK_PERMISSION="read")
    result = await adapter.run("need-read")
    assert result.ok, result.error
    replies = _client_replies(tmp_path / "acp.log")
    assert replies, "client must answer session/request_permission"
    outcome = ((replies[0].get("params") or {}).get("result") or {}).get("outcome") or {}
    assert outcome.get("optionId") == "allow-once"
    await adapter.close()


async def test_permission_request_rejects_writes_unless_approve_all(tmp_path):
    adapter = _adapter(tmp_path, ACP_FAKE_ASK_PERMISSION="edit")
    result = await adapter.run("need-write")
    assert result.ok, result.error
    replies = _client_replies(tmp_path / "acp.log")
    assert replies
    outcome = ((replies[0].get("params") or {}).get("result") or {}).get("outcome") or {}
    assert outcome.get("optionId") == "reject-once"
    await adapter.close()


async def test_unknown_agent_method_returns_32601(tmp_path):
    adapter = _adapter(tmp_path, ACP_FAKE_ASK_UNKNOWN="1")
    result = await adapter.run("unknown")
    assert result.ok, result.error
    replies = _client_replies(tmp_path / "acp.log")
    assert any(
        ((row.get("params") or {}).get("error") or {}).get("code") == -32601
        for row in replies
    )
    await adapter.close()


async def test_fs_read_text_file_is_confined_to_workdir(tmp_path):
    work = tmp_path / "work"
    work.mkdir()
    (work / "ok.txt").write_text("inside", encoding="utf-8")
    outside = tmp_path / "secret.txt"
    outside.write_text("nope", encoding="utf-8")
    adapter = _adapter(tmp_path, ACP_FAKE_ASK_FS=str(work / "ok.txt"))
    result = await adapter.run("read-ok", workdir=str(work))
    assert result.ok, result.error
    replies = _client_replies(tmp_path / "acp.log")
    assert any("inside" in json.dumps(row) for row in replies)

    log2 = tmp_path / "acp2.log"
    adapter2 = AcpAdapter.from_config(
        "grok",
        {
            "cmd": ["grok", "-p={prompt}"],
            "parse": "text",
            "mcp_servers": {},
            "timeout": 30.0,
        },
        conversation_id=f"conv-{tmp_path.name}-out",
        agent_cmd=FAKE_CMD,
        acpx_bin=None,
        extra_env={"ACP_FAKE_LOG": str(log2), "ACP_FAKE_ASK_FS": str(outside)},
    )
    result2 = await adapter2.run("read-out", workdir=str(work))
    assert result2.ok, result2.error
    replies2 = _client_replies(log2)
    assert replies2
    err = (replies2[0].get("params") or {}).get("error") or {}
    assert err.get("code")
    assert "inside" not in json.dumps(replies2)
    await adapter.close()
    await adapter2.close()


# --------------------------------------------------------------------------- #
# Review: handshake is actually called
# --------------------------------------------------------------------------- #


def test_bind_runtime_adapter_probes_handshake(monkeypatch):
    called: list[str] = []

    def fake_probe(name, **kwargs):
        called.append(name)
        from swarm.core.acp_capability import AcpCapabilities

        return AcpCapabilities(ok=True, load_session=True)

    monkeypatch.setattr("swarm.core.acp_mode.acpx_is_available", lambda: True)
    monkeypatch.setattr(
        "swarm.core.acp_capability.probe_acp_capability_sync", fake_probe
    )
    monkeypatch.setattr(
        "swarm.core.acp_launch.which_cli",
        lambda exe: f"/bin/{exe}" if exe in {"grok", "acpx"} else None,
    )
    cli = CliAdapter.from_config("grok", {"cmd": ["grok", "-p={prompt}"]})
    bind_runtime_adapter(
        cli,
        params={},
        config={"cli_agents": {"grok": {"cmd": ["grok", "-p={prompt}"], "acp_mode": "auto"}}},
        conversation_id="c",
    )
    assert called == ["grok"]


def test_catalog_payload_records_live_handshake_when_binary_exists(tmp_path, monkeypatch):
    from swarm.core.acp_capability import AcpCapabilities, cache_handshake_for_tests

    monkeypatch.setattr(
        "swarm.core.acp_launch.which_cli",
        lambda exe: None if exe in {"pi-acp", "claude-agent-acp", "codex-acp"} else f"/bin/{exe}",
    )
    cache_handshake_for_tests(
        "grok",
        AcpCapabilities(ok=True, load_session=True, mcp_capabilities={"http": True}),
    )
    payload = cli_agents_catalog_payload({"cli_agents": {}})
    assert payload["acp"]["grok"]["probed"] is True
    assert payload["acp"]["grok"]["loadSession"] is True


# --------------------------------------------------------------------------- #
# Review: session reuse prompt, empty conversation_id, extra_env
# --------------------------------------------------------------------------- #


async def test_multi_turn_prepare_sends_only_new_user_turn(tmp_path):
    adapter = _adapter(tmp_path)
    first = await adapter.run("hello")
    assert first.ok
    assert adapter.has_live_session()
    bp = CliAgentBlueprint(blueprint_id="cli_agent", config={"cli_agents": {}})
    prepared = bp._prepare_cli_turn(
        adapter,
        [
            {"role": "user", "content": "hello"},
            {"role": "assistant", "content": "ACP:hello"},
            {"role": "user", "content": "again"},
        ],
        "SYSTEM: User timezone: UTC\n\nUSER: hello\n\nASSISTANT: ACP:hello\n\nUSER: again",
        {"conversation_id": adapter.conversation_id},
        None,
    )
    assert prepared["prompt"] == "again"
    assert "hello" not in str(prepared["prompt"])
    assert not prepared.get("resume_id")
    await adapter.close()


async def test_empty_conversation_id_is_one_off_session(tmp_path):
    log = tmp_path / "acp.log"
    adapter = AcpAdapter.from_config(
        "grok",
        {"cmd": ["grok", "-p={prompt}"], "parse": "text"},
        conversation_id="",
        agent_cmd=FAKE_CMD,
        acpx_bin=None,
        extra_env={"ACP_FAKE_LOG": str(log)},
    )
    first = await adapter.run("one")
    second = await adapter.run("two")
    assert first.ok and second.ok
    methods = _log_methods(log)
    assert methods.count("session/new") == 2
    assert methods.count("session/close") >= 2
    await adapter.close()


async def test_extra_env_does_not_accumulate_across_turns(tmp_path):
    adapter = _adapter(tmp_path)
    await adapter.run("a", extra_env={"TURN_A": "1"})
    assert "TURN_A" not in adapter.extra_env
    await adapter.run("b", extra_env={"TURN_B": "2"})
    assert "TURN_B" not in adapter.extra_env
    assert "TURN_A" not in adapter.extra_env
    await adapter.close()


# --------------------------------------------------------------------------- #
# Review 2: cancelled permission, stale session full prompt, cheap cases
# --------------------------------------------------------------------------- #


def _allow_only_options() -> list[dict]:
    return [{"optionId": "allow-once", "name": "Allow", "kind": "allow_once"}]


def _allow_always_options() -> list[dict]:
    return [{"optionId": "allow-always", "name": "Always", "kind": "allow_always"}]


def test_write_with_allow_only_options_is_cancelled():
    outcome = decide_permission_outcome(
        {"toolCall": {"kind": "edit"}, "options": _allow_only_options()},
        approve_all=False,
    )
    assert outcome == {"outcome": "cancelled"}


def test_unknown_kind_with_allow_always_is_cancelled():
    outcome = decide_permission_outcome(
        {"toolCall": {"kind": "mystery"}, "options": _allow_always_options()},
        approve_all=False,
    )
    assert outcome == {"outcome": "cancelled"}


def _history_messages() -> tuple[list[dict], str]:
    messages = [
        {"role": "user", "content": "hello"},
        {"role": "assistant", "content": "ACP:hello"},
        {"role": "user", "content": "again"},
    ]
    full = "SYSTEM: User timezone: UTC\n\nUSER: hello\n\nASSISTANT: ACP:hello\n\nUSER: again"
    return messages, full


async def test_idle_expiry_sends_full_prompt(tmp_path):
    adapter = _adapter(tmp_path)
    adapter.idle_timeout = 0.2
    first = await adapter.run("hello")
    assert first.ok
    await asyncio.sleep(0.25)
    assert adapter.has_live_session() is False
    messages, full = _history_messages()
    bp = CliAgentBlueprint(blueprint_id="cli_agent", config={"cli_agents": {}})
    prepared = bp._prepare_cli_turn(
        adapter, messages, full, {"conversation_id": adapter.conversation_id}, None
    )
    assert "hello" in str(prepared["prompt"])
    second = await adapter.run(prepared["prompt"])
    assert second.ok
    assert getattr(second, "fresh_session", False) is True
    log = tmp_path / "acp.log"
    assert _log_methods(log).count("session/new") == 2
    prompts = _log_params(log, "session/prompt")
    assert len(prompts) == 2
    second_text = json.dumps(prompts[1])
    assert "hello" in second_text
    await adapter.close()


async def test_mcp_change_sends_full_prompt(tmp_path):
    adapter = _adapter(tmp_path)
    first = await adapter.run("hello")
    assert first.ok
    adapter.set_mcp_servers({"other": {"command": "uvx", "args": ["other"]}})
    assert adapter.has_live_session() is False
    messages, full = _history_messages()
    bp = CliAgentBlueprint(blueprint_id="cli_agent", config={"cli_agents": {}})
    prepared = bp._prepare_cli_turn(
        adapter, messages, full, {"conversation_id": adapter.conversation_id}, None
    )
    assert "hello" in str(prepared["prompt"])
    second = await adapter.run(prepared["prompt"])
    assert second.ok
    assert getattr(second, "fresh_session", False) is True
    log = tmp_path / "acp.log"
    assert _log_methods(log).count("session/new") == 2
    prompts = _log_params(log, "session/prompt")
    assert "hello" in json.dumps(prompts[-1])
    await adapter.close()


def test_dockerfile_acpx_symlink_points_at_cli_js():
    text = (Path(__file__).resolve().parents[2] / "Dockerfile").read_text(encoding="utf-8")
    assert "ln -sfn ../lib/node_modules/acpx/dist/cli.js /usr/local/bin/acpx" in text
    assert "acpx --help >/dev/null" in text
    assert "../lib/node_modules/.bin/acpx" not in text


async def test_pi_notice_is_yielded_to_stream(tmp_path, monkeypatch):
    monkeypatch.setattr("swarm.core.acp_mode.acpx_is_available", lambda: True)
    monkeypatch.setattr(
        "swarm.core.acp_launch.which_cli",
        lambda exe: None if exe == "pi-acp" else f"/bin/{exe}",
    )
    bp = CliAgentBlueprint(
        blueprint_id="cli_agent",
        config={
            "cli_agents": {
                "pi": {
                    "cmd": [PY, "-c", "print('ok')", "{prompt}"],
                    "parse": "text",
                    "acp_mode": "auto",
                }
            },
            "cli_fusion": {"default_cli": "pi"},
        },
    )
    bp.set_params({"cli": "pi", "acp_mode": "auto", "conversation_id": "c-pi"})
    chunks = []
    async for chunk in bp._run_cli_turn_in_workdir(
        [{"role": "user", "content": "hi"}],
        dict(bp._params),
        "hi",
        str(tmp_path),
    ):
        chunks.append(chunk)
    dumped = json.dumps(chunks)
    assert "pi-acp" in dumped


def test_raw_mode_does_not_set_pi_notice(monkeypatch):
    monkeypatch.setattr("swarm.core.acp_mode.acpx_is_available", lambda: True)
    monkeypatch.setattr(
        "swarm.core.acp_launch.which_cli",
        lambda exe: None if exe == "pi-acp" else f"/bin/{exe}",
    )
    cli = CliAdapter.from_config("pi", {"cmd": ["pi", "-p", "{prompt}"]})
    params: dict = {}
    bind_runtime_adapter(
        cli,
        params=params,
        config={"cli_agents": {"pi": {"cmd": ["pi", "-p", "{prompt}"], "acp_mode": "raw"}}},
        conversation_id="c",
    )
    assert not params.get("acp_user_notice")


async def test_fs_read_rejects_dotdot_and_symlinks(tmp_path):
    work = tmp_path / "work"
    work.mkdir()
    outside = tmp_path / "secret.txt"
    outside.write_text("nope", encoding="utf-8")
    (work / "ok.txt").write_text("inside", encoding="utf-8")
    (work / "link.txt").symlink_to(outside)
    linked = work / "out"
    linked.symlink_to(tmp_path)

    from swarm.core.acp_protocol import AcpStdioClient

    client = AcpStdioClient(["true"], cwd=str(work), workdir=str(work))
    _, err_dot = client._read_text_file_confined({"path": str(work / ".." / "secret.txt")})
    assert err_dot and err_dot.get("code")
    _, err_file = client._read_text_file_confined({"path": str(work / "link.txt")})
    assert err_file and err_file.get("code")
    _, err_dir = client._read_text_file_confined({"path": str(linked / "secret.txt")})
    assert err_dir and err_dir.get("code")
    result, err_ok = client._read_text_file_confined({"path": str(work / "ok.txt")})
    assert err_ok is None
    assert result and "inside" in (result.get("text") or result.get("content") or "")


def test_fs_read_honours_line_limit_and_size_cap(tmp_path, monkeypatch):
    from swarm.core import acp_protocol
    from swarm.core.acp_protocol import AcpStdioClient

    work = tmp_path / "work"
    work.mkdir()
    (work / "lines.txt").write_text("one\ntwo\nthree\nfour\n", encoding="utf-8")
    client = AcpStdioClient(["true"], cwd=str(work), workdir=str(work))
    result, err = client._read_text_file_confined(
        {"path": str(work / "lines.txt"), "line": 2, "limit": 2}
    )
    assert err is None
    text = (result or {}).get("text") or (result or {}).get("content") or ""
    assert "two" in text and "three" in text
    assert "one" not in text and "four" not in text

    monkeypatch.setattr(acp_protocol, "FS_READ_MAX_BYTES", 8)
    (work / "big.txt").write_text("0123456789abcdef", encoding="utf-8")
    result2, err2 = client._read_text_file_confined({"path": str(work / "big.txt")})
    assert err2 and err2.get("code")
    assert result2 is None


async def test_probe_cache_invalidates_on_ttl_and_mtime(tmp_path, monkeypatch):
    from swarm.core import acp_capability

    script = tmp_path / "agent.py"
    script.write_text(FAKE.read_text(encoding="utf-8"), encoding="utf-8")
    cmd = [PY, str(script)]
    log = tmp_path / "hs.log"
    env = {"ACP_FAKE_LOG": str(log)}
    first = await probe_acp_capability("grok", agent_cmd=cmd, extra_env=env)
    assert first.ok
    second = await probe_acp_capability("grok", agent_cmd=cmd, extra_env=env)
    assert second.ok
    assert _log_methods(log).count("initialize") == 1

    os.utime(script, (time.time() + 50, time.time() + 50))
    third = await probe_acp_capability("grok", agent_cmd=cmd, extra_env=env)
    assert third.ok
    assert _log_methods(log).count("initialize") == 2

    for entry in acp_capability._CACHE.values():
        entry.cached_at -= acp_capability.HANDSHAKE_TTL_SEC + 1
    fourth = await probe_acp_capability("grok", agent_cmd=cmd, extra_env=env)
    assert fourth.ok
    assert _log_methods(log).count("initialize") == 3


def test_handshake_fingerprint_skips_subcommand_words(monkeypatch):
    """``agent`` / ``stdio`` are argv words, not binaries to stat via PATH."""
    from swarm.core.acp_capability import binary_fingerprint

    def which(exe: str) -> str | None:
        if exe == "grok":
            return "/usr/bin/grok"
        if exe == "agent":
            return "/usr/bin/unrelated-agent"
        return None

    monkeypatch.setattr("swarm.core.acp_launch.which_cli", which)
    fingerprint = binary_fingerprint("grok", ["grok", "agent", "stdio"])
    assert fingerprint.startswith("/usr/bin/grok:")
    assert "unrelated-agent" not in fingerprint
    assert "stdio" not in fingerprint


def test_fs_read_size_cap_does_not_slurp(tmp_path, monkeypatch):
    """A file over the cap is refused without reading it into memory."""
    from swarm.core import acp_protocol
    from swarm.core.acp_protocol import AcpStdioClient

    work = tmp_path / "work"
    work.mkdir()
    (work / "big.txt").write_text("0123456789abcdef", encoding="utf-8")
    monkeypatch.setattr(acp_protocol, "FS_READ_MAX_BYTES", 8)

    def boom(self, *_args, **_kwargs):
        raise AssertionError(f"read_bytes slurped {self}")

    monkeypatch.setattr(Path, "read_bytes", boom)
    client = AcpStdioClient(["true"], cwd=str(work), workdir=str(work))
    result, err = client._read_text_file_confined({"path": str(work / "big.txt")})
    assert result is None
    assert err and "size cap" in str(err.get("message") or "")


def test_bind_does_not_probe_when_acpx_is_missing(monkeypatch):
    """Missing acpx already selects raw. The handshake must not spawn."""
    called: list[str] = []

    def fake_probe(name, **_kwargs):
        called.append(name)
        return AcpCapabilities(ok=True)

    monkeypatch.setattr("swarm.core.acp_mode.acpx_is_available", lambda: False)
    monkeypatch.setattr(
        "swarm.core.acp_capability.probe_acp_capability_sync", fake_probe
    )
    monkeypatch.setattr(
        "swarm.core.acp_launch.which_cli",
        lambda exe: f"/bin/{exe}",
    )
    cli = CliAdapter.from_config("grok", {"cmd": ["grok", "-p={prompt}"]})
    chosen = bind_runtime_adapter(
        cli,
        params={},
        config={
            "cli_agents": {
                "grok": {"cmd": ["grok", "-p={prompt}"], "acp_mode": "auto"},
            }
        },
        conversation_id="c",
    )
    assert chosen is cli
    assert called == []


async def test_idle_query_does_not_drop_the_pooled_session(tmp_path):
    """Asking whether a session is stale must not kill it.

    ``reap_idle`` closes an expired child when the next turn starts. A
    predicate that already abandoned the process cannot be undone by
    putting the timeout back.
    """
    adapter = _adapter(tmp_path)
    first = await adapter.run("hello")
    assert first.ok
    adapter.idle_timeout = 0
    assert adapter.has_live_session() is False
    adapter.idle_timeout = 300
    assert adapter.has_live_session() is True
    await adapter.close()


async def test_prompt_timeout_cancels_the_session(tmp_path):
    from dataclasses import replace

    log = tmp_path / "acp.log"
    adapter = _adapter(tmp_path, ACP_FAKE_PROMPT_SLEEP="30")
    adapter.config = replace(adapter.config, timeout=0.4)
    result = await adapter.run("slow")
    assert result.ok is False
    assert "timed out" in (result.error or "").lower()
    deadline = time.monotonic() + 2.0
    while "session/cancel" not in _log_methods(log):
        if time.monotonic() > deadline:
            break
        await asyncio.sleep(0.05)
    assert "session/cancel" in _log_methods(log)
    await adapter.close()


async def test_prompt_timeout_does_not_replay_into_the_next_turn(tmp_path):
    """A timed-out prompt is not reusable.

    Updates the agent emits after ``session/cancel`` belong to the
    abandoned turn. The next turn opens a fresh session, and the
    blueprint replays history because that child is no longer live.
    """
    from dataclasses import replace

    log = tmp_path / "acp.log"
    adapter = _adapter(
        tmp_path,
        ACP_FAKE_PROMPT_SLEEP="30",
        ACP_FAKE_CANCEL_NOTE="AFTER",
    )
    adapter.config = replace(adapter.config, timeout=0.4)
    first = await adapter.run("slow")
    assert first.ok is False
    assert "timed out" in (first.error or "").lower()
    deadline = time.monotonic() + 2.0
    while "session/cancel" not in _log_methods(log):
        if time.monotonic() > deadline:
            break
        await asyncio.sleep(0.05)
    assert "session/cancel" in _log_methods(log)
    assert adapter.has_live_session() is False
    messages, _full = _history_messages()
    messages[0]["content"] = "slow"
    messages[2]["content"] = "next"
    full = "USER: slow\n\nASSISTANT: …\n\nUSER: next"
    bp = CliAgentBlueprint(blueprint_id="cli_agent", config={"cli_agents": {}})
    prepared = bp._prepare_cli_turn(
        adapter,
        messages,
        full,
        {"conversation_id": adapter.conversation_id},
        None,
    )
    assert "slow" in str(prepared["prompt"])
    adapter.extra_env.pop("ACP_FAKE_PROMPT_SLEEP", None)
    adapter.extra_env.pop("ACP_FAKE_CANCEL_NOTE", None)
    adapter.config = replace(adapter.config, timeout=5)
    second = await adapter.run("next")
    assert second.ok
    assert "AFTER" not in (second.text or "")
    assert "ACP:next" in (second.text or "")
    assert _log_methods(log).count("session/new") == 2
    await adapter.close()


def _session_notices(chunks: list) -> list[str]:
    return [
        c["content"]
        for c in chunks
        if isinstance(c, dict) and c.get("type") == "cli_session_notice"
    ]


async def _blueprint_turn(bp, messages, params, workdir, **kwargs):
    chunks = []
    async for chunk in bp._run_cli_turn_in_workdir(
        messages,
        params,
        str(messages[-1].get("content") or ""),
        workdir,
        **kwargs,
    ):
        chunks.append(chunk)
    return chunks


async def test_live_acp_turn_says_resumed_not_new(tmp_path, monkeypatch):
    """A reused ACP process is not a new session. Both dispatch paths say so."""
    adapter = _adapter(tmp_path, name="qwen")
    monkeypatch.setattr(
        "swarm.core.acp_mode.bind_runtime_adapter",
        lambda *_args, **_kwargs: adapter,
    )
    bp = CliAgentBlueprint(
        blueprint_id="cli_agent",
        config={
            "cli_agents": {
                "qwen": {
                    "cmd": [PY, "-c", "print('unused')", "{prompt}"],
                    "parse": "text",
                }
            },
            "cli_fusion": {"default_cli": "qwen"},
        },
    )
    params = {
        "cli": "qwen",
        "failover": False,
        "conversation_id": adapter.conversation_id,
    }
    bp.set_params(dict(params))
    work = str(tmp_path)
    first_messages = [{"role": "user", "content": "hello"}]
    follow = [
        {"role": "user", "content": "hello"},
        {"role": "assistant", "content": "ACP:hello"},
        {"role": "user", "content": "again"},
    ]
    first = await _blueprint_turn(bp, first_messages, params, work)
    second = await _blueprint_turn(bp, follow, params, work)
    streamed = await _blueprint_turn(bp, follow, params, work, stream=True)
    assert _session_notices(first) == ["Started a new qwen session."]
    assert _session_notices(second) == ["Resumed qwen session."]
    assert _session_notices(streamed) == ["Resumed qwen session."]
    await adapter.close()


async def test_acp_session_id_is_not_stamped_into_cli_store(tmp_path):
    adapter = _adapter(tmp_path)
    bp = CliAgentBlueprint(blueprint_id="cli_agent", config={"cli_agents": {}})
    params = {
        "user_key": "u1",
        "agent": "cli_agent",
        "conversation_id": adapter.conversation_id,
    }
    result, _resumed, _recovered = await bp._invoke_cli(
        adapter, [{"role": "user", "content": "hello"}], "hello", params, None
    )
    assert result.ok, result.error
    stored = get_cli_session(
        "u1", "cli_agent", adapter.name, conversation_id=adapter.conversation_id
    )
    assert stored is None
    assert result.session_id
    await adapter.close()


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("warm", [False, True])
async def test_acp_dispatch_sends_agy_hop_seed_once(tmp_path, monkeypatch, stream, warm):
    from swarm.core import chat_store
    from swarm.core.cli_session_hop import hop_backend

    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent-settings.json"))
    adapter = _adapter(tmp_path, name="qwen")
    monkeypatch.setattr(
        "swarm.core.acp_mode.bind_runtime_adapter",
        lambda *_args, **_kwargs: adapter,
    )
    user_key = "u0"
    seat = "project-seat"
    cid = adapter.conversation_id
    history = [
        {"role": "user", "content": "Plan the AGY migration."},
        {"role": "assistant", "content": "Keep the staging configuration."},
    ]
    chat_store.save(
        user_key, seat, history, conversation_id=cid, session_id=cid, active_cli="agy",
    )
    if warm:
        warmup = await adapter.run("Previous target conversation", workdir=str(tmp_path))
        assert warmup.ok
    hop = hop_backend(user_key, seat, from_cli="agy", to_cli="qwen", conversation_id=cid)
    assert adapter.has_live_session() is warm

    bp = CliAgentBlueprint(
        blueprint_id="cli_agent",
        config={
            "cli_agents": {"qwen": {
                "cmd": [PY, "-c", "print('unused')", "{prompt}"],
                "parse": "text",
            }},
            "cli_fusion": {"default_cli": "qwen"},
        },
    )
    params = {
        "cli": "qwen",
        "failover": False,
        "user_key": user_key,
        "agent": seat,
        "conversation_id": cid,
    }
    first_user = {"role": "user", "content": "Continue the migration"}
    next_user = {"role": "user", "content": "Run the checks"}
    try:
        first = await _blueprint_turn(
            bp, history + [first_user], params, str(tmp_path), stream=stream,
        )
        second = await _blueprint_turn(
            bp, history + [first_user, next_user], params, str(tmp_path), stream=stream,
        )
    finally:
        await adapter.close()

    log = tmp_path / "acp.log"
    assert _log_methods(log).count("session/new") == (2 if warm else 1)
    all_prompts = _log_params(log, "session/prompt")
    prompts = all_prompts[-2:]
    assert prompts[0]["sessionId"] == prompts[1]["sessionId"]
    if warm:
        assert all_prompts[0]["sessionId"] != prompts[0]["sessionId"]
    assert [row["prompt"][0]["text"] for row in prompts] == [
        f"{hop['injection']['text']}\n\nUSER: Continue the migration",
        "Run the checks",
    ]
    assert _session_notices(first) == ["Started a new qwen session."]
    assert _session_notices(second) == ["Resumed qwen session."]
    record = chat_store.load(user_key, seat, conversation_id=cid)
    assert record["cli_hop"] is None
    carried = [event for event in record["ui_events"] if event["kind"] == "context_carried"]
    assert [event["carried_summary"]["text"] for event in carried] == [hop["injection"]["text"]]


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("failure", ["initialize", "prompt"])
async def test_acp_hop_retries_only_when_prompt_was_unsent(
    tmp_path, monkeypatch, stream, failure
):
    from dataclasses import replace

    from swarm.core import chat_store
    from swarm.core.cli_session_hop import hop_backend, pending_hop

    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent-settings.json"))
    env = (
        {"ACP_FAKE_FAIL_INIT": "1"}
        if failure == "initialize"
        else {"ACP_FAKE_PROMPT_SLEEP": "30"}
    )
    adapter = _adapter(tmp_path, name="qwen", **env)
    if failure == "prompt":
        adapter.config = replace(adapter.config, timeout=0.6)
    fallback_marker = tmp_path / "fallback-ran"
    monkeypatch.setattr(
        "swarm.core.acp_mode.bind_runtime_adapter",
        lambda cli, **_kwargs: adapter if cli.name == "qwen" else cli,
    )
    bp = CliAgentBlueprint(
        blueprint_id="cli_agent",
        config={
            "cli_agents": {
                "qwen": {"cmd": [PY, "-c", "print('unused')", "{prompt}"]},
                "fallback": {
                    "cmd": [
                        PY, "-c", f"open({str(fallback_marker)!r}, 'w').close()", "{prompt}"
                    ],
                },
            },
            "cli_fusion": {"default_cli": "qwen"},
        },
    )
    cid = adapter.conversation_id
    params = {
        "cli": "qwen",
        "fallback": ["fallback"],
        "user_key": "u0",
        "agent": "project-agy",
        "conversation_id": cid,
    }
    history = [{"role": "user", "content": "Plan the migration."}]
    chat_store.save(
        "u0", "project-agy", history, conversation_id=cid, session_id=cid, active_cli="agy",
    )
    hop = hop_backend("u0", "project-agy", from_cli="agy", to_cli="qwen", conversation_id=cid)
    log = tmp_path / "acp.log"
    try:
        await _blueprint_turn(
            bp, history + [{"role": "user", "content": "Continue"}],
            params, str(tmp_path), stream=stream,
        )
        pending = pending_hop("u0", "project-agy", "qwen", conversation_id=cid)
        sent = _log_params(log, "session/prompt")
        if failure == "initialize":
            assert not sent
            assert pending and pending["text"] == hop["injection"]["text"]
        else:
            assert len(sent) == 1
            assert hop["injection"]["text"] in sent[0]["prompt"][0]["text"]
            assert pending is None
        assert not fallback_marker.exists()

        adapter.extra_env.clear()
        adapter.extra_env["ACP_FAKE_LOG"] = str(log)
        adapter.config = replace(adapter.config, timeout=5)
        await _blueprint_turn(
            bp, history + [{"role": "user", "content": "Retry"}],
            params, str(tmp_path), stream=stream,
        )
        sent = _log_params(log, "session/prompt")
        assert sent[-1]["prompt"][0]["text"] == (
            f"{hop['injection']['text']}\n\nUSER: Retry"
            if failure == "initialize"
            else "Retry"
        )
        assert chat_store.load("u0", "project-agy", conversation_id=cid)["cli_hop"] is None
    finally:
        await adapter.close()


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("phase", ["pending", "in_flight", "settled"])
async def test_stale_project_send_preserves_newer_explicit_switch(
    tmp_path, monkeypatch, stream, phase
):
    from swarm.core import chat_store
    from swarm.core.cli_session_hop import (
        claim_pending_hop,
        conversation_cli,
        hop_backend,
        pending_hop,
        settle_claimed_hop,
    )

    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent-settings.json"))
    adapter = _adapter(tmp_path)
    monkeypatch.setattr("swarm.core.acp_mode.bind_runtime_adapter", lambda *_a, **_kw: adapter)
    bp = CliAgentBlueprint(
        blueprint_id="cli_agent",
        config={"cli_agents": {"grok": {"cmd": [PY, "-c", "pass", "{prompt}"]}}},
    )
    user, seat, cid = "u0", "project-agy", adapter.conversation_id
    scope = {"conversation_id": cid}
    history = [{"role": "user", "content": "Plan the migration."}]
    chat_store.save(user, seat, history, session_id=cid, active_cli="grok", **scope)
    hop_backend(user, seat, from_cli="grok", to_cli="codex", **scope)
    if phase != "pending":
        claimed = claim_pending_hop(user, seat, "codex", **scope)
        assert claimed is not None
        if phase == "settled":
            settle_claimed_hop(user, seat, "codex", claimed, retry=False, **scope)
    if phase != "settled":
        # A legacy writer may leave an active stamp that predates the receipt.
        chat_store.save(user, seat, session_id=cid, active_cli="grok", **scope)
    before = chat_store.load(user, seat, **scope)

    params = {"cli": "grok", "agent": seat, "user_key": user, **scope}
    chunks = await _blueprint_turn(
        bp, history + [{"role": "user", "content": "Continue"}],
        params, str(tmp_path), stream=stream,
    )

    assert "Reopen the conversation" in chunks[-1]["messages"][0]["content"]
    assert not (tmp_path / "acp.log").exists()
    after = chat_store.load(user, seat, **scope)
    assert after["cli_hop"] == before["cli_hop"]
    assert after["active_cli"] == before["active_cli"]
    assert conversation_cli(user, seat, cid) == "codex"

    hop_backend(user, seat, from_cli="codex", to_cli="grok", **scope)
    assert pending_hop(user, seat, "grok", **scope) is not None


@pytest.mark.parametrize("stream", [False, True])
async def test_old_project_turn_cannot_stamp_over_completed_switch(tmp_path, monkeypatch, stream):
    from swarm.core import chat_store
    from swarm.core.cli_session_hop import (
        claim_pending_hop,
        conversation_cli,
        hop_backend,
        settle_claimed_hop,
    )

    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent-settings.json"))
    adapter = _adapter(tmp_path, name="qwen")
    monkeypatch.setattr("swarm.core.acp_mode.bind_runtime_adapter", lambda *_a, **_kw: adapter)
    bp = CliAgentBlueprint(
        blueprint_id="cli_agent",
        config={"cli_agents": {"qwen": {"cmd": [PY, "-c", "pass", "{prompt}"]}}},
    )
    user, seat, cid = "u0", "project-agy", adapter.conversation_id
    scope = {"conversation_id": cid}
    history = [{"role": "user", "content": "Plan the migration."}]
    chat_store.save(user, seat, history, session_id=cid, active_cli="qwen", **scope)
    original_stream = adapter.stream_run

    async def switch_before_completion(*args, **kwargs):
        async for chunk in original_stream(*args, **kwargs):
            if chunk.final:
                assert chunk.result and chunk.result.ok
                hop_backend(user, seat, from_cli="qwen", to_cli="codex", **scope)
                claimed = claim_pending_hop(user, seat, "codex", **scope)
                assert claimed is not None
                settle_claimed_hop(user, seat, "codex", claimed, retry=False, **scope)
            yield chunk

    monkeypatch.setattr(adapter, "stream_run", switch_before_completion)
    try:
        await _blueprint_turn(
            bp, history,
            {"cli": "qwen", "agent": seat, "user_key": user, **scope},
            str(tmp_path), stream=stream,
        )
        assert len(_log_params(tmp_path / "acp.log", "session/prompt")) == 1
        assert chat_store.load(user, seat, **scope)["active_cli"] == "codex"
        assert conversation_cli(user, seat, cid) == "codex"
    finally:
        await adapter.close()


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("claimed", [False, True])
async def test_project_prepared_without_hop_rechecks_new_seed(
    tmp_path, monkeypatch, stream, claimed
):
    from swarm.core import chat_store
    from swarm.core.cli_session_hop import claim_pending_hop, hop_backend, pending_hop

    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent-settings.json"))
    adapter = _adapter(tmp_path, name="qwen")
    monkeypatch.setattr("swarm.core.acp_mode.bind_runtime_adapter", lambda *_a, **_kw: adapter)
    bp = CliAgentBlueprint(
        blueprint_id="cli_agent",
        config={"cli_agents": {"qwen": {"cmd": [PY, "-c", "pass", "{prompt}"]}}},
    )
    user, seat, cid = "u0", "project-agy", adapter.conversation_id
    scope = {"conversation_id": cid}
    history = [{"role": "user", "content": "Plan the migration."}]
    chat_store.save(user, seat, history, session_id=cid, active_cli="qwen", **scope)
    params = {"cli": "qwen", "agent": seat, "user_key": user, **scope}
    chunks = []
    switched = False
    try:
        async for chunk in bp._run_cli_turn_in_workdir(
            history, params, history[-1]["content"], str(tmp_path), stream=stream
        ):
            chunks.append(chunk)
            if not switched and chunk.get("type") == "cli_session_notice":
                hop_backend(user, seat, from_cli="qwen", to_cli="codex", **scope)
                hop_backend(user, seat, from_cli="codex", to_cli="qwen", **scope)
                switched = True
                if claimed:
                    assert claim_pending_hop(user, seat, "qwen", **scope) is not None
        assert switched
        log = tmp_path / "acp.log"
        if claimed:
            # A previous worker's no-longer-pending receipt cannot block sends.
            assert len(_log_params(log, "session/prompt")) == 1
        else:
            assert "Reopen the conversation" in chunks[-1]["messages"][0]["content"]
            assert not log.exists()
            assert pending_hop(user, seat, "qwen", **scope) is not None
    finally:
        await adapter.close()


@pytest.mark.parametrize("session_id", [None, "not-live"])
async def test_raw_omp_refuses_explicit_exact_turn(tmp_path, session_id):
    marker = tmp_path / "raw-ran"
    cli = CliAdapter.from_config(
        "omp", {"cmd": [PY, "-c", f"open({str(marker)!r}, 'w').close()", "{prompt}"]},
    )
    result = await cli.run("must not send", session_id=session_id, session_mode="exact")
    assert not result.ok and result.prompt_started is False
    assert not marker.exists()


async def test_omp_interrupted_stream_cannot_be_reused_as_exact(tmp_path):
    a = _adapter(tmp_path, name="omp", ACP_FAKE_PROMPT_SLEEP="30")
    stream = a.stream_run("A")
    log = tmp_path / "acp.log"
    try:
        assert (await asyncio.wait_for(anext(stream), timeout=5)).delta
        [prompt] = _log_params(log, "session/prompt")
        await stream.aclose()
        result = await a.run("must not send", session_id=prompt["sessionId"])
        assert not result.ok and result.prompt_started is False
        assert not a.has_live_session()
        assert _log_params(log, "session/prompt") == [prompt]
        assert _log_methods(log).count("session/new") == 1
    finally:
        await stream.aclose()
        await a.close()


async def test_omp_exact_target_reuses_only_the_selected_live_session(tmp_path):
    a = _adapter(tmp_path, name="omp")
    b = _adapter(tmp_path, name="omp")
    b.conversation_id += "-b"
    try:
        cold = await b.run("must not send", session_id="sid-2")
        missing = await b.run("must not send", session_mode="exact")
        assert not cold.ok and cold.prompt_started is False
        assert not missing.ok and missing.prompt_started is False
        assert not _log_methods(tmp_path / "acp.log")

        first = await a.run("A")
        second = await b.run("B", session_mode="fresh")
        assert first.ok and second.ok and second.session_id
        mismatch = await b.run("must not send", session_id="not-this-session")
        assert not mismatch.ok and mismatch.prompt_started is False
        fresh = await b.run("must not send", session_id=second.session_id, session_mode="fresh")
        assert not fresh.ok and fresh.prompt_started is False
        exact = await b.run("B again", session_id=second.session_id)
        assert exact.ok and exact.session_id == second.session_id and not exact.fresh_session
        assert exact.text == "ACP:B again"
        assert _log_methods(tmp_path / "acp.log").count("session/new") == 2
        prompts = _log_params(tmp_path / "acp.log", "session/prompt")
        assert [row["prompt"][0]["text"] for row in prompts] == ["A", "B", "B again"]
        b.idle_timeout = 0
        expired = await b.run("must not send", session_id=second.session_id)
        assert not expired.ok and expired.prompt_started is False
        assert _log_params(tmp_path / "acp.log", "session/prompt") == prompts
        assert _log_methods(tmp_path / "acp.log").count("session/new") == 2
    finally:
        await a.close()
        await b.close()


async def test_omp_runtime_isolates_same_conversation_across_seats_and_owners(monkeypatch, tmp_path):
    from types import SimpleNamespace

    monkeypatch.setattr("swarm.core.acp_mode.acpx_is_available", lambda: True)
    monkeypatch.setattr("swarm.core.acp_mode.acp_launch_readiness", lambda *_a, **_kw: {"ok": True})
    monkeypatch.setattr("swarm.core.acp_launch.which_cli", lambda _name: PY)
    monkeypatch.setattr("swarm.core.acp_capability.probe_acp_capability_sync", lambda _name: SimpleNamespace(ok=True, error=""))
    cli = CliAdapter.from_config("omp", {"cmd": ["omp", "-p", "{prompt}"]})

    def bind(owner, seat, label):
        adapter = bind_runtime_adapter(cli, params={
            "user_key": owner, "agent": seat, "conversation_id": "shared",
        })
        adapter.agent_cmd = FAKE_CMD
        adapter.extra_env = {"ACP_FAKE_LOG": str(tmp_path / label)}
        return adapter

    a = bind("owner-a", "seat-a", "a")
    b = bind("owner-a", "seat-b", "b")
    c = bind("owner-b", "seat-a", "c")
    try:
        first = await a.run("A")
        assert first.text == "ACP:A" and first.session_id
        wrong_loop = await asyncio.to_thread(
            lambda: asyncio.run(a.run("must not send", session_id=first.session_id))
        )
        assert not wrong_loop.ok and wrong_loop.prompt_started is False
        for adapter, marker in ((b, "B"), (c, "C")):
            wrong_scope = await adapter.run("must not send", session_id=first.session_id)
            assert not wrong_scope.ok and wrong_scope.prompt_started is False
            assert (await adapter.run(marker)).text == f"ACP:{marker}"
        await b.close()
        assert a.has_live_session() and c.has_live_session()
        for label, marker in (("a", "A"), ("b", "B"), ("c", "C")):
            [prompt] = _log_params(tmp_path / label, "session/prompt")
            assert prompt["prompt"][0]["text"] == marker
    finally:
        for adapter in (a, b, c):
            await adapter.close()


async def test_omp_active_session_refuses_busy_exact_turn_and_survives_other_loop(tmp_path):
    a = _adapter(tmp_path, name="omp", ACP_FAKE_PROMPT_SLEEP="30")
    b = _adapter(tmp_path, name="omp", ACP_FAKE_LOG=tmp_path / "b.log")
    b.conversation_id += "-b"

    async def run_b():
        try:
            return await b.run("B")
        finally:
            await b.close()

    stream = a.stream_run("A")
    try:
        assert (await asyncio.wait_for(anext(stream), timeout=5)).delta
        assert len(_log_params(tmp_path / "acp.log", "session/new")) == 1
        [prompt] = _log_params(tmp_path / "acp.log", "session/prompt")
        sid = prompt["sessionId"]
        competing = _adapter(tmp_path, name="omp")
        busy = await asyncio.wait_for(competing.run("must not send", session_id=sid), timeout=2)
        assert not busy.ok and busy.prompt_started is False
        busy_from_worker = await asyncio.wait_for(
            asyncio.to_thread(
                lambda: asyncio.run(
                    competing.run("worker must not send", session_id=sid, session_mode="exact")
                )
            ),
            timeout=2,
        )
        assert not busy_from_worker.ok and busy_from_worker.prompt_started is False
        assert "busy" in busy_from_worker.error
        assert (
            await asyncio.to_thread(
                lambda: asyncio.run(
                    run_b(),
                    loop_factory=asyncio.ProactorEventLoop if sys.platform == "win32" else None,
                )
            )
        ).ok
        assert a._prompt_session.client.is_alive()
        assert _log_params(tmp_path / "acp.log", "session/prompt") == [prompt]
        await a.cancel()
        assert [chunk async for chunk in stream][-1].final
    finally:
        await stream.aclose()
        await a.close()


async def test_omp_explicit_headless_continuation_from_another_loop(tmp_path):
    a_log = tmp_path / "a.log"
    b_log = tmp_path / "b.log"
    a = _adapter(tmp_path, name="omp", ACP_FAKE_LOG=a_log)
    b = _adapter(tmp_path, name="omp", ACP_FAKE_LOG=b_log)
    b.conversation_id += "-b"
    worker = _adapter(tmp_path, name="omp", ACP_FAKE_LOG=b_log)
    worker.conversation_id = b.conversation_id

    async def send_from_worker(prompt, session_id):
        return await asyncio.to_thread(
            lambda: asyncio.run(
                worker.run(prompt, session_id=session_id, session_mode="exact")
            )
        )

    try:
        seeded_a = await a.run("A seed")
        seeded_b = await b.run("B seed")
        assert seeded_a.ok and seeded_b.ok
        assert seeded_a.session_id and seeded_b.session_id
        assert seeded_a.session_id != seeded_b.session_id
        before_a = a_log.read_bytes()
        for marker in ("B worker one", "B worker two"):
            result = await send_from_worker(marker, seeded_b.session_id)
            assert result.ok, result.error
            assert result.session_id == seeded_b.session_id and not result.fresh_session
            assert result.text == f"ACP:{marker}"

        assert a_log.read_bytes() == before_a
        prompts = _log_params(b_log, "session/prompt")
        assert [item["sessionId"] for item in prompts] == [seeded_b.session_id] * 3
        assert [item["prompt"][0]["text"] for item in prompts] == [
            "B seed", "B worker one", "B worker two",
        ]
        assert _log_methods(a_log).count("session/new") == 1
        assert _log_methods(b_log).count("session/new") == 1
        assert "session/load" not in _log_methods(b_log)

        before_refusals = b_log.read_bytes()
        mismatch = await send_from_worker("wrong target", seeded_a.session_id)
        assert not mismatch.ok and mismatch.prompt_started is False
        missing = await send_from_worker("missing target", None)
        assert not missing.ok and missing.prompt_started is False
        assert b_log.read_bytes() == before_refusals
        await b.close()
        closed = b_log.read_bytes()
        unavailable = await send_from_worker("unavailable target", seeded_b.session_id)
        assert not unavailable.ok and unavailable.prompt_started is False
        assert "not live" in unavailable.error
        assert b_log.read_bytes() == closed
        assert a_log.read_bytes() == before_a
    finally:
        await a.close()
        await b.close()


@pytest.mark.parametrize("termination", ["cancel", "timeout"])
async def test_omp_termination_on_worker_loop(tmp_path, monkeypatch, termination):
    """An interrupted worker retires only its exact live fake OMP session."""
    import queue
    import threading
    from dataclasses import replace

    from swarm.core import acp_adapter as state

    a_log = tmp_path / "a.log"
    b_log = tmp_path / "b.log"
    a = _adapter(tmp_path, name="omp", ACP_FAKE_LOG=a_log)
    b = _adapter(tmp_path, name="omp", ACP_FAKE_PROMPT_SLEEP="30", ACP_FAKE_LOG=b_log)
    b.conversation_id += "-b"
    worker = _adapter(tmp_path, name="omp", ACP_FAKE_LOG=b_log)
    worker.conversation_id = b.conversation_id
    captured = queue.Queue()
    abandoned = threading.Event()
    worker_wait = None
    worker_loop = None
    actual_task = None
    b_live = None

    try:
        seeded_a = await a.run("A seed")
        assert seeded_a.ok and seeded_a.session_id
        with state._SESSION_GUARD:
            a_live = state._SESSIONS[a._pool_key()]
        a_snapshot = (
            a_live.session_id, a_live.client, a_live.client._proc,
            a_live.last_used, a_log.read_bytes(),
        )
        b_live = await b._ensure_session(None)
        b_proc = b_live.client._proc
        assert b_proc is not None and b_proc.returncode is None
        b_key = b._pool_key()
        sid = b_live.session_id
        assert _log_methods(b_log).count("session/new") == 1
        assert _log_params(b_log, "session/prompt") == []

        if termination == "timeout":
            # The worker bridge must expire first; the real fake-stdio protocol
            # keeps its longer deadline, so a protocol timeout cannot pass this.
            original_prompt = b_live.client.session_prompt

            async def long_protocol_prompt(session_id, text, *, timeout):
                async for delta in original_prompt(session_id, text, timeout=30.0):
                    yield delta

            monkeypatch.setattr(b_live.client, "session_prompt", long_protocol_prompt)
            worker.config = replace(worker.config, timeout=2.0)

        def run_worker():
            async def run_actual_task():
                if abandoned.is_set():
                    raise asyncio.CancelledError
                task = asyncio.create_task(
                    worker.run("B marker", session_id=sid, session_mode="exact")
                )
                captured.put((asyncio.get_running_loop(), task))
                if abandoned.is_set():
                    task.cancel()
                return await task

            return asyncio.run(run_actual_task())

        worker_wait = asyncio.create_task(asyncio.to_thread(run_worker))
        deadline = time.monotonic() + 5.0
        while captured.empty():
            assert time.monotonic() < deadline, "Worker loop did not start"
            await asyncio.sleep(0.01)
        worker_loop, actual_task = captured.get_nowait()
        assert worker_loop is not asyncio.get_running_loop()

        deadline = time.monotonic() + 5.0
        while not _log_params(b_log, "session/prompt"):
            assert time.monotonic() < deadline, "B prompt was not dispatched"
            await asyncio.sleep(0.01)
        [prompt] = _log_params(b_log, "session/prompt")
        assert prompt["sessionId"] == sid
        assert prompt["prompt"] == [{"type": "text", "text": "B marker"}]
        with state._SESSION_GUARD:
            assert b_key in state._OMP_TURNS

        if termination == "cancel":
            worker_loop.call_soon_threadsafe(actual_task.cancel)
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(asyncio.shield(worker_wait), timeout=5.0)
        else:
            result = await asyncio.wait_for(asyncio.shield(worker_wait), timeout=5.0)
            assert result.ok is False
            assert result.text == ""
            assert result.prompt_started is None
            assert result.error == "Timed out waiting for the selected OMP session loop"

        def cleaned_up():
            with state._SESSION_GUARD:
                absent = b_key not in state._SESSIONS and b_key not in state._OMP_TURNS
            return (
                absent and not b_live.client.is_alive() and b_proc.returncode is not None
                and worker._prompt_session is None and worker._call_env is None
            )

        deadline = time.monotonic() + 5.0
        while not cleaned_up() and time.monotonic() < deadline:
            await asyncio.sleep(0.01)
        assert cleaned_up(), "Owner-loop cleanup must finish before explicit close"

        before_retry = b_log.read_bytes()
        retry = await asyncio.to_thread(
            lambda: asyncio.run(
                worker.run("retry must refuse", session_id=sid, session_mode="exact")
            )
        )
        assert not retry.ok and retry.prompt_started is False
        assert retry.text == "" and "not live" in retry.error
        assert b_log.read_bytes() == before_retry
        assert len(_log_params(b_log, "session/prompt")) == 1
        assert _log_methods(b_log).count("session/new") == 1
        assert "session/load" not in _log_methods(b_log)
        with state._SESSION_GUARD:
            assert state._SESSIONS[a._pool_key()] is a_live
        assert (
            a_live.session_id, a_live.client, a_live.client._proc,
            a_live.last_used, a_log.read_bytes(),
        ) == a_snapshot
        assert a_live.client.is_alive()
    finally:
        abandoned.set()
        if worker_loop is None and not captured.empty():
            worker_loop, actual_task = captured.get_nowait()
        if worker_loop is not None and not worker_loop.is_closed() and not actual_task.done():
            worker_loop.call_soon_threadsafe(actual_task.cancel)
        # Close only this test's resources if an earlier assertion failed.
        # These calls cannot make the already-checked cleanup assertion pass.
        if b_live is not None and b_live.client.is_alive():
            await b_live.client.close()
        await b.close()
        await a.close()
        if worker_wait is not None:
            try:
                await asyncio.wait_for(asyncio.shield(worker_wait), timeout=5.0)
            except asyncio.CancelledError:
                pass


async def test_omp_headless_continuation_respects_owner_idle_timeout(tmp_path):
    owner = _adapter(tmp_path, name="omp")
    owner.idle_timeout = 0
    worker = _adapter(tmp_path, name="omp")
    log = tmp_path / "acp.log"

    try:
        seeded = await owner.run("seed")
        assert seeded.ok and seeded.session_id
        before = log.read_bytes()

        expired = await asyncio.to_thread(
            lambda: asyncio.run(
                worker.run("expired target", session_id=seeded.session_id, session_mode="exact")
            )
        )

        assert not expired.ok and expired.prompt_started is False
        assert "not live" in expired.error
        assert log.read_bytes() == before
    finally:
        await owner.close()


async def test_omp_selected_chat_refuses_a_cold_binding(tmp_path, monkeypatch):
    from swarm.core import chat_store

    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    adapter = _adapter(tmp_path, name="omp")
    bp = CliAgentBlueprint(blueprint_id="cli_agent", config={"cli_agents": {}})
    monkeypatch.setattr(bp, "_thread_ref", lambda _: ("test-owner", "test-seat"))
    cid = adapter.conversation_id
    chat_store.save(
        "test-owner", "test-seat", [], conversation_id=cid,
        cli_sessions={"omp": "bound-session"}, active_cli="omp",
    )
    messages, full = _history_messages()
    turn = bp._prepare_cli_turn(adapter, messages, full, {"conversation_id": cid}, None)
    assert turn["resume_id"] == "bound-session"
    assert turn["session_mode"] == "exact"
    result = await adapter.run(
        turn["prompt"], session_id=turn["resume_id"], session_mode=turn["session_mode"]
    )
    assert not result.ok and result.prompt_started is False
    assert _log_methods(tmp_path / "acp.log") == []


def test_mcp_servers_for_session_emits_acp_name_value_arrays():
    from swarm.core.acp_launch import mcp_servers_for_session

    rows = mcp_servers_for_session(
        {
            "stdio-with-env": {
                "command": "uvx",
                "args": ["demo"],
                "env": {"API_KEY": "secret-val"},
            },
            "stdio-no-env": {
                "command": "uvx",
                "args": ["bare"],
            },
            "http-no-headers": {
                "type": "http",
                "url": "http://127.0.0.1:9/mcp",
            },
            "http-with-headers": {
                "type": "http",
                "url": "http://127.0.0.1:9/mcp",
                "headers": {"X-Test": "1"},
            },
        },
        cli_name="grok",
    )
    by_name = {row["name"]: row for row in rows}
    assert by_name["stdio-with-env"]["env"] == [{"name": "API_KEY", "value": "secret-val"}]
    assert by_name["stdio-no-env"]["env"] == []
    assert by_name["http-no-headers"]["headers"] == []
    assert by_name["http-with-headers"]["headers"] == [{"name": "X-Test", "value": "1"}]


async def test_session_new_always_sends_non_empty_cwd(monkeypatch):
    from swarm.core.acp_protocol import AcpStdioClient

    captured: list[tuple[str, dict]] = []
    client = AcpStdioClient(["echo"], workdir="", cwd="")

    async def _fake_request(method, params=None, *, timeout=30.0):
        captured.append((method, dict(params or {})))
        return {"sessionId": "sess-123"}

    monkeypatch.setattr(client, "request", _fake_request)
    sid = await client.session_new(cwd=None, mcp_servers=[])
    assert sid == "sess-123"
    assert len(captured) == 1
    method, params = captured[0]
    assert method == "session/new"
    assert isinstance(params.get("cwd"), str) and params["cwd"]
    assert params.get("mcpServers") == []
