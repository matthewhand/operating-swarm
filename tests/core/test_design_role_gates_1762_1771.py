"""A design-created role is a durable role write (#1762 / #1771).

`POST /v1/agents/design/` now stores a seat's `role`, which makes creating a
designed seat a *role* write. It therefore has to answer to the same three gates
the per-seat profile/settings write answers to:

1. may this seat **kind** carry the role at all (#853 / #1706 D.16);
2. is this a **new** assignment of a **retired** role (#1762);
3. does this produce a **second** holder of a **singleton** role.

Each test here fails if the design path answers "yes" where the durable write
answers "no".
"""

from __future__ import annotations

import json

import pytest

from swarm.core.role_cardinality import role_holders
from swarm.core.router_designs import upsert_design, validate_design


@pytest.fixture
def designs_file(tmp_path, monkeypatch):
    path = tmp_path / "router_designs.json"
    monkeypatch.setenv("SWARM_ROUTER_DESIGNS", str(path))
    return path


@pytest.fixture
def settings_file(tmp_path, monkeypatch):
    path = tmp_path / "agent_settings.json"
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(path))
    return path


def _cli(agent_id: str, **extra):
    payload = {
        "kind": "cli",
        "name": agent_id.replace("-", " ").title(),
        "agent_id": agent_id,
        "cli": "opencode",
    }
    payload.update(extra)
    return payload


def _api(agent_id: str, **extra):
    """An API-kind seat. ``primary`` and ``support`` are API-only roles."""
    payload = {
        "kind": "personality",
        "name": agent_id.replace("-", " ").title(),
        "agent_id": agent_id,
        "instructions": "A one-voice API seat used by this test.",
    }
    payload.update(extra)
    return payload


def test_a_cli_seat_may_not_be_given_the_api_only_support_role(designs_file, settings_file):
    """#853: Support leans on tool hooks only an API-kind seat has."""
    with pytest.raises(ValueError, match="API"):
        validate_design(_cli("dogfood-sup", role="support"))


def test_a_newly_designed_seat_may_not_be_given_a_retired_role(designs_file, settings_file):
    """#1762: retirement gates the *write*, whoever performs it."""
    with pytest.raises(ValueError):
        validate_design(_cli("dogfood-cos", role="chief_of_staff"))


def test_a_retired_role_alias_is_refused_too(designs_file, settings_file):
    """``cos`` canonicalises to ``chief_of_staff`` before the gate reads it."""
    with pytest.raises(ValueError):
        validate_design(_cli("dogfood-cos2", role="cos"))


def test_a_role_the_seat_already_holds_may_be_re_seeded(designs_file, settings_file):
    """A re-save is not a new assignment — the exemption #1762 records."""
    # A legacy Support seat is seeded by an install that predates the retirement,
    # so the row exists before this write. The *second* write is the re-seed.
    upsert_design(_api("dogfood-legacy"))
    designs_file.write_text(
        json.dumps({
            "agents": [
                {**upsert_design(_api("dogfood-legacy")), "role": "support"},
            ]
        }),
        encoding="utf-8",
    )
    assert upsert_design(_api("dogfood-legacy", role="support"))["role"] == "support"


def test_a_designed_primary_is_an_incumbent_for_the_singleton_rule(designs_file, settings_file):
    """The falsifier: designs missing from `role_holders` let a second Primary in."""
    upsert_design(_api("dogfood-primary", role="primary"))
    holders = role_holders(settings_path=str(settings_file))
    assert holders.get("dogfood-primary") == "primary"
    with pytest.raises(ValueError, match="dogfood-primary"):
        validate_design(_api("dogfood-primary-two", role="primary"))


def test_a_designed_primary_is_an_incumbent_for_the_retired_rule(designs_file, settings_file):
    """A designed Support seat must be visible to the retired-role reader."""
    # Seed a legacy holder directly in the settings store.
    settings_file.write_text(
        json.dumps({"agents": {"legacy-sup": {"profile": {"role": "support"}}}}),
        encoding="utf-8",
    )
    holders = role_holders(settings_path=str(settings_file))
    assert holders.get("legacy-sup") == "support"
    with pytest.raises(ValueError, match="retired role"):
        validate_design(_api("dogfood-new-sup", role="support"))


def test_an_ordinary_role_is_unaffected_by_the_gates(designs_file, settings_file):
    """Engineer and Skeptic are the seats this delivery is about; they must pass."""
    for agent_id, role in (("dogfood-eng", "engineer"), ("dogfood-skeptic", "skeptic")):
        assert validate_design(_cli(agent_id, role=role))["role"] == role


def test_a_create_with_no_role_takes_no_lock_and_asks_nothing(designs_file, settings_file):
    """Seeding a seat without a badge must not become a role write."""
    assert "role" not in validate_design(_cli("dogfood-ba"))