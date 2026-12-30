"""A per-agent default model has one home, one ladder, and a named fallback.

Before this, a per-agent default model had **no** server-side field and three
browser stores answered it independently — the chat routing picker's
``swarm_agent_dropdowns`` bag, ``agent-store``'s ``llmProfileByAgent``, and
``agentEdits``' ``llmOverride`` / ``profileOverride``. Two browsers gave two
answers and "the default" was whichever dropdown was picked last.

What these tests pin is *which* store wins, not just that a value round-trips:
a round-trip assertion passes whichever of three stores happens to be written
first, so on its own it cannot tell a fixed hierarchy from a race. Every
precedence test therefore sets **every** rung and asserts the winner by name.
"""

from __future__ import annotations

import pytest

from swarm.core import agent_settings as store
from swarm.core.agent_model_default import (
    DEFAULT_MODEL_KEY,
    DEFAULT_MODEL_PROVIDER_KEY,
    MAX_ID_LEN,
    SOURCE_AGENT,
    SOURCE_INSTALLATION,
    SOURCE_PREFERENCES,
    SOURCE_TASK,
    SOURCE_UNSET,
    AgentModelDefaultError,
    agent_default_pair,
    normalize_default_model,
    preferences_default_pair,
    resolve_agent_model_default,
    validate_agent_default,
)


def _isolate(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    store.reset_agent_settings_cache()


# --------------------------------------------------------------------------
# Precedence. Every rung set, winner named.
# --------------------------------------------------------------------------


def test_the_agent_default_outranks_every_lower_rung():
    """The only rung a caller writes is the only one that can win outright."""
    got = resolve_agent_model_default(
        agent_settings={DEFAULT_MODEL_PROVIDER_KEY: "vendor-a", DEFAULT_MODEL_KEY: "chosen"},
        legacy_dropdowns={"worker": {"api": "from-preferences"}},
        agent_id="worker",
        task_profile="from-task",
        installation_default="from-installation",
    )
    assert (got.source, got.model, got.provider) == (SOURCE_AGENT, "chosen", "vendor-a")
    assert got.explicit is True
    assert got.inherited is False


def test_a_legacy_preferences_pick_outranks_the_task_binding():
    """The migration case: a value that exists only in the old store is read,
    and it outranks the task binding because it is the more specific decision.

    Ranking it *below* the task binding would be the loss this change exists to
    prevent: every operator who had set a per-agent model before this field
    existed would silently be re-pointed at whichever profile their task class
    happened to bind.
    """
    got = resolve_agent_model_default(
        legacy_dropdowns={"worker": {"api": "from-preferences", "model": "cli-model"}},
        agent_id="worker",
        task_profile="from-task",
        installation_default="from-installation",
    )
    assert (got.source, got.model) == (SOURCE_PREFERENCES, "from-preferences")
    assert got.explicit is False
    assert got.inherited is True


def test_a_cli_model_in_the_legacy_bag_is_not_read_as_an_api_default():
    """`model` is a CLI id and `api` is a profile id — different namespaces.

    Reading the CLI one would offer an id that fails at request time.
    """
    got = resolve_agent_model_default(
        legacy_dropdowns={"worker": {"model": "cli-only", "cli": "codex"}},
        agent_id="worker",
        installation_default="from-installation",
    )
    assert (got.source, got.model) == (SOURCE_INSTALLATION, "from-installation")


def test_the_task_binding_outranks_the_installation_default():
    got = resolve_agent_model_default(
        task_profile="from-task",
        installation_default="from-installation",
    )
    assert (got.source, got.model) == (SOURCE_TASK, "from-task")
    assert got.explicit is False


def test_the_installation_default_is_the_floor_and_says_it_was_inherited():
    got = resolve_agent_model_default(installation_default="from-installation")
    assert got.source == SOURCE_INSTALLATION
    assert got.configured is True
    assert got.explicit is False
    assert got.inherited is True


def test_nothing_configured_is_unset_not_an_inherited_value():
    """``unset`` and ``installation`` must not share a value: the first means
    nobody chose, the second means somebody chose and it was not this agent."""
    got = resolve_agent_model_default()
    assert got.source == SOURCE_UNSET
    assert got.configured is False
    assert got.explicit is False
    assert got.inherited is False
    assert got.model == ""


# --------------------------------------------------------------------------
# Specificity is not validity — the `speech_endpoints` rule.
# --------------------------------------------------------------------------


def test_a_dangling_agent_default_still_wins_its_rung_and_is_reported():
    """A profile deleted after the write must not re-point the agent.

    Falling through to the installation default here is the substitution
    `speech_endpoints` exists to refuse for TTS endpoints: the value was
    chosen, and the reason it fails is not a reason to substitute one nobody
    chose. So the rung holds and the damage rides alongside the answer.
    """
    got = resolve_agent_model_default(
        agent_settings={DEFAULT_MODEL_KEY: "deleted-profile"},
        task_profile="from-task",
        installation_default="from-installation",
        known_models={"still-here"},
    )
    assert got.source == SOURCE_AGENT
    assert got.model == "deleted-profile"
    assert got.dangling is True
    assert any("deleted-profile" in problem for problem in got.problems)


def test_a_live_agent_default_reports_no_problem():
    got = resolve_agent_model_default(
        agent_settings={DEFAULT_MODEL_KEY: "still-here"},
        known_models={"still-here"},
    )
    assert got.problems == ()
    assert got.dangling is False


def test_without_a_catalogue_no_dangling_claim_is_made():
    """"I cannot tell" and "it is fine" must not share a value."""
    got = resolve_agent_model_default(
        agent_settings={DEFAULT_MODEL_KEY: "anything"},
        known_models=None,
    )
    assert got.dangling is False
    assert got.problems == ()
    assert got.source == SOURCE_AGENT


def test_a_half_set_pair_is_reported_and_never_becomes_the_answer():
    """Provider with no model is storable in a hand-edited row, so the reader
    has to say something. It must not answer with a provider that routes
    nowhere, and it must not claim it is an explicit default."""
    got = resolve_agent_model_default(
        agent_settings={DEFAULT_MODEL_PROVIDER_KEY: "vendor-a"},
        installation_default="from-installation",
    )
    assert got.source == SOURCE_INSTALLATION
    assert any("half-set" in problem for problem in got.problems)


# --------------------------------------------------------------------------
# Two explicit values, not one opaque profile id.
# --------------------------------------------------------------------------


def test_a_profile_id_with_no_provider_stays_a_profile_id():
    """The provider dimension is representable *and* its absence is honest:
    an empty provider is not inferred from the profile id."""
    got = resolve_agent_model_default(agent_settings={DEFAULT_MODEL_KEY: "some-profile"})
    assert (got.provider, got.model) == ("", "some-profile")


def test_both_halves_survive_a_round_trip_through_every_accepted_shape():
    assert agent_default_pair({DEFAULT_MODEL_PROVIDER_KEY: " v ", DEFAULT_MODEL_KEY: " m "}) == (
        "v",
        "m",
    )
    assert agent_default_pair({DEFAULT_MODEL_KEY: {"default_model_provider": "v", "default_model": "m"}}) == (
        "v",
        "m",
    )
    # The legacy single-id shape is read, not dropped.
    assert agent_default_pair("legacy-id") == ("", "legacy-id")
    assert normalize_default_model("  ", None) == ("", "")


def test_preferences_pair_reads_only_the_api_field():
    assert preferences_default_pair({"worker": {"api": " p ", "effort": "high"}}, "worker") == ("", "p")
    assert preferences_default_pair({"other": {"api": "p"}}, "worker") == ("", "")
    assert preferences_default_pair("not-a-map", "worker") == ("", "")


# --------------------------------------------------------------------------
# The writer.
# --------------------------------------------------------------------------


def test_validate_accepts_an_empty_pair_because_inherit_is_not_a_default():
    assert validate_agent_default("", "") == {
        DEFAULT_MODEL_PROVIDER_KEY: "",
        DEFAULT_MODEL_KEY: "",
    }


def test_validate_rejects_a_provider_with_no_model():
    with pytest.raises(AgentModelDefaultError) as excinfo:
        validate_agent_default("vendor-a", "")
    assert DEFAULT_MODEL_KEY in str(excinfo.value)


def test_validate_rejects_a_non_string_and_an_over_long_id():
    with pytest.raises(AgentModelDefaultError):
        validate_agent_default(7, "m")
    with pytest.raises(AgentModelDefaultError):
        validate_agent_default("", "x" * (MAX_ID_LEN + 1))


def test_validate_does_not_reject_a_model_that_is_not_in_the_catalogue():
    """A profile can be deleted between the write and the read. A 400 at that
    moment would be a lie about why."""
    assert validate_agent_default("vendor-a", "never-configured")["default_model"] == "never-configured"


# --------------------------------------------------------------------------
# Storage: the home, and merge-not-replace.
# --------------------------------------------------------------------------


def test_the_pair_persists_on_the_agent_settings_resource(tmp_path, monkeypatch):
    _isolate(tmp_path, monkeypatch)
    store.update_settings(
        "worker",
        {DEFAULT_MODEL_PROVIDER_KEY: "vendor-a", DEFAULT_MODEL_KEY: "chosen"},
    )
    store.reset_agent_settings_cache()
    stored = store.get_settings("worker")
    assert stored[DEFAULT_MODEL_PROVIDER_KEY] == "vendor-a"
    assert stored[DEFAULT_MODEL_KEY] == "chosen"


def test_an_agent_with_no_default_reports_inherit_not_a_value(tmp_path, monkeypatch):
    """Blank is a state, not a missing field: "inherits" and "the server said
    nothing" are different and must not both arrive as undefined."""
    _isolate(tmp_path, monkeypatch)
    stored = store.get_settings("worker")
    assert stored[DEFAULT_MODEL_KEY] == ""
    assert stored[DEFAULT_MODEL_PROVIDER_KEY] == ""


def test_a_patch_of_another_field_does_not_clear_the_default_model(tmp_path, monkeypatch):
    """PATCH is a per-field merge. A save carrying the folder must not take the
    model with it — the OWUI full-replace failure, pinned here."""
    _isolate(tmp_path, monkeypatch)
    store.update_settings("worker", {DEFAULT_MODEL_KEY: "chosen"})
    store.update_settings("worker", {"folder": "/tmp/ws"})
    assert store.get_settings("worker")[DEFAULT_MODEL_KEY] == "chosen"
    assert store.get_settings("worker")["folder"] == "/tmp/ws"


def test_a_provider_arriving_alone_is_completed_by_the_stored_model(tmp_path, monkeypatch):
    """Two writers of different halves must both survive: each is validated
    against the merged row, not against the request alone."""
    _isolate(tmp_path, monkeypatch)
    store.update_settings("worker", {DEFAULT_MODEL_KEY: "chosen"})
    updated = store.update_settings("worker", {DEFAULT_MODEL_PROVIDER_KEY: "vendor-a"})
    assert updated[DEFAULT_MODEL_PROVIDER_KEY] == "vendor-a"
    assert updated[DEFAULT_MODEL_KEY] == "chosen"


def test_a_provider_with_no_stored_model_is_refused_and_nothing_is_written(tmp_path, monkeypatch):
    _isolate(tmp_path, monkeypatch)
    with pytest.raises(ValueError):
        store.update_settings("worker", {DEFAULT_MODEL_PROVIDER_KEY: "vendor-a"})
    assert store.get_settings("worker")[DEFAULT_MODEL_PROVIDER_KEY] == ""


def test_clearing_the_model_clears_the_provider_too(tmp_path, monkeypatch):
    """`default_model: ""` is "inherit". Leaving the provider behind would leave
    exactly the half-set row the writer refuses to create."""
    _isolate(tmp_path, monkeypatch)
    store.update_settings(
        "worker", {DEFAULT_MODEL_PROVIDER_KEY: "vendor-a", DEFAULT_MODEL_KEY: "chosen"}
    )
    updated = store.update_settings(
        "worker", {DEFAULT_MODEL_PROVIDER_KEY: "", DEFAULT_MODEL_KEY: ""}
    )
    assert (updated[DEFAULT_MODEL_PROVIDER_KEY], updated[DEFAULT_MODEL_KEY]) == ("", "")
