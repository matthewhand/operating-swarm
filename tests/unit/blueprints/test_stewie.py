"""Stewie blueprint: hermetic SWARM_TEST_MODE coverage."""

from __future__ import annotations

import pytest

from swarm.blueprints.stewie.blueprint_stewie import StewieBlueprint
from swarm.core.blueprint_base import BlueprintBase


async def _collect(gen):
    return [c async for c in gen]


def _final_content(chunks):
    text = None
    for c in chunks:
        msgs = c.get("messages") if isinstance(c, dict) else None
        if msgs and msgs[0].get("content") is not None:
            text = msgs[0]["content"]
    return text


@pytest.fixture(autouse=True)
def _test_mode(monkeypatch):
    monkeypatch.setenv("SWARM_TEST_MODE", "1")


def test_metadata_and_subclass():
    assert issubclass(StewieBlueprint, BlueprintBase)
    assert StewieBlueprint.metadata.get("title")
    assert "wordpress" in (StewieBlueprint.metadata.get("tags") or [])
    # dirname id remains the discoverable model id
    bp = StewieBlueprint(blueprint_id="stewie")
    assert bp.blueprint_id == "stewie"


@pytest.mark.asyncio
async def test_test_mode_echoes_instruction():
    bp = StewieBlueprint(blueprint_id="stewie")
    chunks = await _collect(bp.run([{"role": "user", "content": "ping"}]))
    text = _final_content(chunks)
    assert text is not None
    assert "[TEST-MODE]" in text
    assert "ping" in text
    assert "Stewie" in text or "deuce" in text.lower()


def test_unknown_llm_profile_warns_then_falls_back(monkeypatch):
    """Named miss must warn (not silent {}); default profile still used."""
    import logging
    from unittest.mock import MagicMock, patch

    config = {
        "llm": {
            "default": {
                "provider": "openai",
                "model": "gpt-mock",
                "api_key": "k",
            }
        },
        "llm_profile": "default",
    }
    bp = StewieBlueprint(blueprint_id="stewie", config=config)
    warned: list[str] = []
    original = logging.Logger.warning

    def _capture(self, msg, *args, **kwargs):
        warned.append(msg % args if args else str(msg))
        return original(self, msg, *args, **kwargs)

    monkeypatch.setattr(logging.Logger, "warning", _capture)
    with patch(
        "swarm.blueprints.stewie.blueprint_stewie.OpenAIChatCompletionsModel",
        return_value=MagicMock(name="model"),
    ), patch(
        "swarm.blueprints.stewie.blueprint_stewie.AsyncOpenAI",
        return_value=MagicMock(name="client"),
    ):
        model = bp._get_model_instance("not-a-real-profile")
    assert model is not None
    assert any("not-a-real-profile" in w and "falling back" in w.lower() for w in warned)


@pytest.mark.asyncio
async def test_non_test_mode_refuses_missing_config_without_mock_dispatch(monkeypatch):
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    bp = StewieBlueprint(blueprint_id="stewie", config={})
    async def forbidden(*args, **kwargs):
        raise AssertionError("missing config must not start a task")
        yield {}
    monkeypatch.setattr(bp, "_run_non_interactive", forbidden)
    with pytest.raises(ValueError, match="Configure an LLM profile"):
        await _collect(bp.run([{"role": "user", "content": "hello"}]))
    assert bp.config == {}


@pytest.mark.asyncio
async def test_non_test_mode_preserves_explicit_config_and_dispatches(monkeypatch):
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    config = {"llm": {"default": {"provider": "openai_compat", "model": "operator-explicit",
             "base_url": "https://operator.example.invalid/v1", "api_key": "test-only-key"}}}
    bp = StewieBlueprint(blueprint_id="stewie", config=config)
    async def simulated(*args, **kwargs):
        assert bp.config["llm"]["default"]["model"] == "operator-explicit"
        yield {"messages": [{"role": "assistant", "content": "explicit config respected"}]}
    monkeypatch.setattr(bp, "_run_non_interactive", simulated)
    assert _final_content(await _collect(bp.run([{"role": "user", "content": "hello"}]))) == "explicit config respected"
