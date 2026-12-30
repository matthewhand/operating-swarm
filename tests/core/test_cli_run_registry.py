"""REQ-114 — registry tracks swarm-spawned CLI groups and terminates only those."""

from __future__ import annotations

import asyncio
import subprocess
import sys

import pytest

from swarm.core import cli_run_registry as registry
from swarm.core.cli_adapter import CliAdapter
from swarm.core.cli_run_registry import (
    is_cli_run_running,
    list_cli_runs,
    register_cli_run,
    reset_cli_run_registry,
    terminate_cli_runs,
    terminate_process_group,
)
from swarm.core.proc import spawn_kwargs
from swarm.core.process_group import get_pgid

PY = sys.executable


@pytest.fixture(autouse=True)
def _clean_registry():
    reset_cli_run_registry()
    yield
    reset_cli_run_registry()


def _looping_child() -> subprocess.Popen:
    return subprocess.Popen(
        [PY, "-c", "import time; time.sleep(60)"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        **spawn_kwargs(),
    )


def test_idle_is_not_running():
    assert is_cli_run_running("u0", "cli_agent") is False
    assert terminate_cli_runs("u0", "cli_agent") == "not_running"


def test_terminate_looping_fixture_kills_group_only():
    child = _looping_child()
    pgid = get_pgid(child.pid)
    token = register_cli_run(
        user_key="u0",
        agent_id="cli_agent",
        conversation_id="conv-1",
        pid=child.pid,
        pgid=pgid,
    )
    assert token
    assert is_cli_run_running("u0", "cli_agent") is True
    try:
        assert child.poll() is None
        assert terminate_cli_runs("u0", "cli_agent") == "terminated"
        child.wait(timeout=5)
        assert child.poll() is not None
        assert is_cli_run_running("u0", "cli_agent") is False
        assert list_cli_runs("u0", "cli_agent") == []
    finally:
        if child.poll() is None:
            child.kill()
            child.wait(timeout=5)


def test_terminate_does_not_signal_unrelated_pid(monkeypatch):
    """Refuse to kill a process whose pgid no longer matches the registration."""
    child = _looping_child()
    try:
        register_cli_run(
            user_key="u0",
            agent_id="cli_agent",
            pid=child.pid,
            pgid=child.pid,
        )
        sent = []

        monkeypatch.setattr(registry, "get_pgid", lambda _pid: child.pid + 1)
        monkeypatch.setattr(registry, "kill_pg", lambda pid, sig: sent.append((pid, sig)))
        assert terminate_process_group(child.pid, child.pid) is False
        assert sent == []
        assert child.poll() is None
    finally:
        child.terminate()
        child.wait(timeout=5)


@pytest.mark.asyncio
async def test_stream_run_registers_and_user_terminate_sets_flag(monkeypatch):
    process: asyncio.subprocess.Process | None = None
    spawn = asyncio.create_subprocess_exec

    async def record_spawn(*args, **kwargs):
        nonlocal process
        process = await spawn(*args, **kwargs)
        return process

    monkeypatch.setattr(asyncio, "create_subprocess_exec", record_spawn)
    code = "import time; print('ping', flush=True); time.sleep(60)"
    adapter = CliAdapter.from_config(
        "loop", {"cmd": [PY, "-c", code, "{prompt}"], "timeout": 30.0}
    )
    owner = {"user_key": "u0", "agent_id": "cli_agent", "conversation_id": "c1"}
    gen = adapter.stream_run("hi", run_owner=owner)
    try:
        first = await asyncio.wait_for(gen.__anext__(), timeout=10)
        assert first.delta and "ping" in first.delta
        assert process is not None and process.returncode is None
        assert is_cli_run_running("u0", "cli_agent")
        assert list_cli_runs("u0", "cli_agent")[0].pid == process.pid

        assert terminate_cli_runs("u0", "cli_agent") == "terminated"
        chunks = [chunk async for chunk in gen]
        await asyncio.wait_for(process.wait(), timeout=5)
        finals = [chunk for chunk in chunks if chunk.final]
        assert finals and finals[-1].result is not None and finals[-1].result.terminated
    finally:
        await gen.aclose()
        if process is not None and process.returncode is None:
            try:
                process.kill()
            except ProcessLookupError:
                pass
            await asyncio.wait_for(process.wait(), timeout=5)


def test_terminate_already_dead_process_returns_not_running():
    child = _looping_child()
    pgid = get_pgid(child.pid)
    token = register_cli_run(
        user_key="u0",
        agent_id="cli_agent",
        conversation_id="conv-1",
        pid=child.pid,
        pgid=pgid,
    )
    assert token
    child.terminate()
    child.wait(timeout=5)
    assert terminate_cli_runs("u0", "cli_agent") == "not_running"

