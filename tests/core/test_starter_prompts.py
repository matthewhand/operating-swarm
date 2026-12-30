from __future__ import annotations

import json
import pytest

from swarm.core import agent_settings
from swarm.core.starter_prompts import (
    DEFAULT_API_STARTER_PROMPTS,
    KEY,
    KEY_SET,
    effective_starter_prompts,
    normalize_starter_prompts,
)


@pytest.fixture(autouse=True)
def isolated_settings(tmp_path, monkeypatch):
    path = tmp_path / "agent_settings.json"
    monkeypatch.setenv(agent_settings.ENV_SETTINGS_PATH, str(path))
    agent_settings.reset_agent_settings_cache()
    yield path
    agent_settings.reset_agent_settings_cache()


def test_defaults_and_legacy_row_migration(isolated_settings):
    # Legacy row created before starter_prompts existed.
    isolated_settings.write_text(
        json.dumps({"schema": 1, "agents": {"alpha": {"new_chat_per_task": True}}}),
        encoding="utf-8",
    )
    agent_settings.reset_agent_settings_cache()
    row = agent_settings.get_settings("alpha")
    assert row["new_chat_per_task"] is True
    assert row[KEY] == []
    assert row[KEY_SET] is False
    effective = effective_starter_prompts(row)
    assert len(effective) == 3
    assert effective == list(DEFAULT_API_STARTER_PROMPTS)


def test_unlimited_add_edit_reorder_delete_and_reload():
    many = [f"Prompt {i}" for i in range(1, 12)]
    saved = agent_settings.update_settings("alpha", {KEY: many})
    assert saved[KEY_SET] is True
    assert saved[KEY] == many

    # Reorder & edit
    reordered = [many[1], "Edited first prompt", *many[2:]]
    agent_settings.update_settings("alpha", {KEY: reordered})

    # Force reload from disk
    agent_settings.reset_agent_settings_cache()
    reloaded = agent_settings.get_settings("alpha")
    assert reloaded[KEY_SET] is True
    assert reloaded[KEY] == reordered
    assert effective_starter_prompts(reloaded) == reordered


def test_deliberately_empty_custom_list_never_resets_to_defaults():
    agent_settings.update_settings("alpha", {KEY: ["One"]})
    cleared = agent_settings.update_settings("alpha", {KEY: []})
    assert cleared[KEY] == []
    assert cleared[KEY_SET] is True
    assert effective_starter_prompts(cleared) == []

    # Survives disk reload without resetting to defaults
    agent_settings.reset_agent_settings_cache()
    reloaded = agent_settings.get_settings("alpha")
    assert reloaded[KEY] == []
    assert reloaded[KEY_SET] is True
    assert effective_starter_prompts(reloaded) == []


def test_explicit_null_resets_to_defaults():
    agent_settings.update_settings("alpha", {KEY: ["Custom"]})
    reset = agent_settings.update_settings("alpha", {KEY: None})
    assert reset[KEY] == []
    assert reset[KEY_SET] is False
    assert effective_starter_prompts(reset) == list(DEFAULT_API_STARTER_PROMPTS)


def test_isolation_across_different_api_agents():
    agent_settings.update_settings("agent-a", {KEY: ["Alpha task"]})
    agent_settings.update_settings("agent-b", {KEY: []})

    a = agent_settings.get_settings("agent-a")
    b = agent_settings.get_settings("agent-b")
    c = agent_settings.get_settings("agent-c")

    assert effective_starter_prompts(a) == ["Alpha task"]
    assert effective_starter_prompts(b) == []
    assert effective_starter_prompts(c) == list(DEFAULT_API_STARTER_PROMPTS)


def test_cannot_spoof_starter_prompts_set_standalone():
    updated = agent_settings.update_settings("alpha", {KEY_SET: True})
    assert updated[KEY_SET] is False
    assert effective_starter_prompts(updated) == list(DEFAULT_API_STARTER_PROMPTS)


@pytest.mark.parametrize("bad", ["not-a-list", 123, ["  "], [42]])
def test_validation_rejects_malformed_entries(bad):
    with pytest.raises(ValueError):
        normalize_starter_prompts(bad)
    with pytest.raises(ValueError):
        agent_settings.update_settings("alpha", {KEY: bad})
