"""Suggestions retains initialized configuration and works as an imported module."""

import asyncio
import json
from unittest.mock import AsyncMock

import pytest
from django.apps import apps

from swarm.blueprints.suggestion import blueprint_suggestion as suggestion


@pytest.mark.parametrize("source", ["explicit", "path", "application"])
def test_suggestion_preserves_loaded_configuration(source, monkeypatch, tmp_path):
    monkeypatch.setenv("SUGGESTION_TEST_KEY", "test-only-key")
    config = {
        "llm_profile": "suggestions",
        "llm": {
            "suggestions": {
                "provider": "openai",
                "model": "test-model",
                "base_url": "https://example.invalid/v1",
                "api_key": "${SUGGESTION_TEST_KEY}",
            }
        },
        "settings": {"default_markdown_output": False},
    }
    if source == "application":
        monkeypatch.setattr(apps.get_app_config("swarm"), "config", config)
        blueprint = suggestion.SuggestionBlueprint()
    elif source == "path":
        monkeypatch.setattr(apps.get_app_config("swarm"), "config", {})
        path = tmp_path / "config.json"
        path.write_text(json.dumps(config))
        blueprint = suggestion.SuggestionBlueprint(config_path=path)
    else:
        blueprint = suggestion.SuggestionBlueprint(config=config)

    assert blueprint.config["llm"]["suggestions"]["api_key"] == "test-only-key"
    assert blueprint._llm_profile_name == "suggestions"
    assert blueprint._llm_profile_data == blueprint.config["llm"]["suggestions"]
    assert blueprint.llm_profile_name == "suggestions"
    assert blueprint._markdown_output is False


@pytest.mark.asyncio
async def test_imported_suggestion_spinner_can_start_and_stop(monkeypatch):
    spinner = suggestion.SuggestionSpinner()

    async def stop_after_frame(delay):
        assert delay == 0.6
        spinner.add_suggestion()
        spinner.stop()

    sleep = AsyncMock(side_effect=stop_after_frame)
    monkeypatch.setattr(asyncio, "sleep", sleep)
    await spinner.start()

    sleep.assert_awaited_once_with(0.6)
    assert spinner.running is False
    assert spinner.current_state == 1
    assert spinner.suggestion_count == 1
