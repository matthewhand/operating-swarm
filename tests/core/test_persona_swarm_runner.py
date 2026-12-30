"""Model B Runner path: prove live hook invokes Runner when available."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

from swarm.core.persona_swarm import run_persona_swarm_with_runner


@pytest.mark.asyncio
async def test_runner_path_invokes_agents_runner(tmp_path: Path, monkeypatch):
    """When Runner.run succeeds, we use the live path (not only scripted fallback)."""
    monkeypatch.setenv("OPENAI_COMPAT_API_BASE", "http://127.0.0.1:32199/v1")
    monkeypatch.setenv("OPENAI_COMPAT_API_KEY", "test-persona-key")
    monkeypatch.setenv("OPENAI_COMPAT_MODEL", "test-persona-slug")
    from swarm.core import persona_swarm
    original = persona_swarm.build_persona_agents
    captured = {}
    def build(tools):
        result = original(tools)
        captured.update(result)
        return result
    monkeypatch.setattr(persona_swarm, "build_persona_agents", build)
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "notes.txt").write_text("payload", encoding="utf-8")

    fake_result = SimpleNamespace(final_output="Runner produced this answer")

    with patch("agents.Runner.run", new=AsyncMock(return_value=fake_result)) as mock_run:
        result = await run_persona_swarm_with_runner(
            ws,
            "Coordinate researcher and implementer on notes.txt",
            seed_files=None,
        )
        mock_run.assert_awaited()
        for name, agent in captured.items():
            if not name.startswith("_"):
                assert agent.model.model == "test-persona-slug"
                assert agent.model._client.api_key == "test-persona-key"
        assert result.steps
        assert result.steps[0].persona == "coordinator"
        assert "Runner produced" in result.final
        assert result.steps[0].ok
        assert any("path=runner" in t for t in result.steps[0].tool_trace)


@pytest.mark.asyncio
async def test_runner_path_fallback_on_runner_error(tmp_path: Path):
    """Runner failure falls back to scripted R/W persona switch."""
    with patch(
        "agents.Runner.run",
        new=AsyncMock(side_effect=RuntimeError("no API key")),
    ):
        result = await run_persona_swarm_with_runner(
            tmp_path / "fb",
            "Summarize and write summary.md",
            seed_files={"notes.txt": "edge rate limit\n"},
        )
    assert (tmp_path / "fb" / "summary.md").is_file() or result.writes
    assert result.agents.get("implementer") == "Implementer"



@pytest.mark.asyncio
async def test_unconfigured_persona_never_dispatches_ambient_sdk(tmp_path, monkeypatch):
    from swarm.core import llm_task_routing

    for name in (
        "OPENAI_COMPAT_API_BASE", "OPENAI_COMPAT_API_KEY", "OPENAI_COMPAT_MODEL",
        "LITELLM_MODEL", "LITELLM_BASE_URL", "LITELLM_API_KEY", "LITELLM_MASTER_KEY",
        "OPENAI_BASE_URL", "OPENAI_MODEL", "OPENAI_API_KEY", "DEFAULT_LLM",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(llm_task_routing, "load_swarm_config", lambda: {})
    with patch("agents.Runner.run", new=AsyncMock()) as runner:
        result = await run_persona_swarm_with_runner(
            tmp_path / "unconfigured", "Summarize", seed_files={"notes.txt": "offline"},
        )
    runner.assert_not_awaited()
    assert result.final.startswith("Scripted offline demonstration")
    assert all("path=scripted-offline" in step.tool_trace for step in result.steps)
