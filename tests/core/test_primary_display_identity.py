"""Role wording and a legacy default name upgrade preserve the existing seat."""

from __future__ import annotations

import json

import pytest

from swarm.core import agent_settings
from swarm.core.agent_profile import public_profile
from swarm.core.agent_roles import role_badge_label
from swarm.core.support_agent import SUPPORT_AGENT_ID, support_agent_spec


def test_primary_role_and_default_seat_have_distinct_names():
    assert role_badge_label("primary") == "Primary"
    assert role_badge_label("OS Bot") == "Primary"
    assert support_agent_spec()["name"] == "OS Bot"
    assert support_agent_spec()["agent_id"] == SUPPORT_AGENT_ID
    assert support_agent_spec()["role"] == "primary"


@pytest.mark.parametrize("role", ["primary", "os_bot", "OS Bot"])
def test_legacy_primary_name_is_upgraded_in_public_profile(role):
    raw = {"display_name": "Support", "role": role, "description": "Keep me"}
    profile = public_profile(raw)
    assert profile["display_name"] == "OS Bot"
    assert profile["role"] == "primary"
    assert profile["description"] == "Keep me"
    assert raw["display_name"] == "Support"


@pytest.mark.parametrize(
    ("name", "role"),
    [("My hub", "primary"), ("Primary", "primary"), ("Support", "support"), ("Support", "engineer")],
)
def test_custom_names_and_other_roles_are_preserved(name, role):
    assert public_profile({"display_name": name, "role": role})["display_name"] == name


def test_existing_primary_is_upgraded_without_get_writes_or_another_assignment(tmp_path, monkeypatch):
    path = tmp_path / "agent_settings.json"
    monkeypatch.setenv(agent_settings.ENV_SETTINGS_PATH, str(path))
    monkeypatch.setattr("swarm.core.activity_log.emit_activity", lambda **_kw: None)
    monkeypatch.setattr(
        "swarm.views.blueprint_library_views.get_user_blueprint_library",
        lambda: {"installed": [], "custom": []},
    )
    original = {
        "schema": agent_settings.SCHEMA,
        "agents": {
            "existing-hub": {"profile": {"display_name": "Support", "role": "primary"}},
            "other-seat": {"profile": {"display_name": "Keep me", "role": "engineer"}},
        },
    }
    path.write_text(json.dumps(original))
    agent_settings.reset_agent_settings_cache()
    try:
        before = path.read_bytes()
        assert agent_settings.get_settings("existing-hub")["profile"]["display_name"] == "OS Bot"
        assert path.read_bytes() == before
        # The ordinary settings writer commits the upgrade, including a role
        # patch under the existing cardinality lock. No nested migration lock.
        result = agent_settings.update_settings(
            "existing-hub", {"profile": {"role": "primary"}, "use_suggestions": False}
        )
        assert result["profile"]["display_name"] == "OS Bot"
        persisted = json.loads(path.read_text())
        assert set(persisted["agents"]) == set(original["agents"])
        assert persisted["agents"]["existing-hub"]["profile"]["display_name"] == "OS Bot"
        assert persisted["agents"]["other-seat"] == original["agents"]["other-seat"]
        assert sum(row["profile"]["role"] == "primary" for row in persisted["agents"].values()) == 1
    finally:
        agent_settings.reset_agent_settings_cache()
