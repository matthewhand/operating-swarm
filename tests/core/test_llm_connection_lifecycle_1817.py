"""#1817 — the connection lifecycle for a stored ``llm.<id>`` record.

What these pin, and the failure each one was written against
-----------------------------------------------------------
The requirement this module serves is one sentence: **a stored LLM profile is a
connection, and a connection has a lifecycle.** Four properties carry it, and each
was a real hole:

1. **Disabled is not deleted.** A connection the operator switched off is still a
   stored record — still editable, still listed, still deletable — and it is out
   of the pickable catalog and out of dispatch. Silently keeping it in the catalog
   is how a turn goes to a host the operator took out of service; silently dropping
   the record is how they lose the configuration they took out of service.
2. **An existing binding is surfaced, never substituted.** A stored default or
   per-task pick naming an unavailable connection falls back, *loudly*, naming the
   pick that was set. Answering with some other connection is the exact failure
   the issue calls out.
3. **A display prefix is not an identity.** Two connections behind one gateway
   model both publish ``gpt-4o``; the prefix is the operator's way out, so the
   write path refuses a *new* collision and names the sibling — and refuses only a
   *new* one, because refusing an existing one would make the collision
   unfixable through the only surface that can fix it.
4. **A failed verification never withholds a save.** The refusals here are about
   the record contradicting itself, never about whether the host answered.

Everything below asserts on behaviour of the real code path. Nothing asserts on
source text and nothing asserts on a class name.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from swarm.core import llm_connection_policy as policy
from swarm.core import llm_profile_credentials as credentials
from swarm.core import llm_task_routing as routing
from swarm.core.config_ownership import ConfigOwnershipError


def cfg_with(**profiles: dict) -> dict:
    return {"llm": {name: dict(spec) for name, spec in profiles.items()}}


ON = {"provider": "openai", "model": "gpt-4o", "base_url": "https://api.example.test/v1"}
OFF = {**ON, "enabled": False}


# ---------------------------------------------------------------------------
# 1. the enable switch
# ---------------------------------------------------------------------------


def test_absent_enabled_means_on():
    """Every record written before the field existed predates "turned off"."""
    assert policy.connection_enabled({}) is True
    assert policy.connection_enabled({"enabled": True}) is True
    assert policy.connection_enabled({"enabled": False}) is False
    assert policy.unavailable_reason({}) == ""
    assert policy.unavailable_reason(OFF) == policy.UNAVAILABLE_DISABLED


def test_the_string_spellings_of_false_are_false():
    """`bool("false")` is True, and a value that reached a config by way of a
    form is a string more often than a bool. Getting this wrong means a
    connection the operator switched off stays in the catalog."""
    for raw in ("false", "False", "0", "no", "off", "OFF", ""):
        assert policy.connection_enabled({"enabled": raw}) is False, raw
    for raw in ("true", "True", "1", "yes", "on"):
        assert policy.connection_enabled({"enabled": raw}) is True, raw


def test_a_disabled_connection_is_out_of_the_pickable_catalog():
    """Not a row, not an auto-pick candidate, not somewhere dispatch lands.

    The mutation this defeats: putting `if not enabled: continue` after the row is
    built, or after `seen` is updated, so the id is still collected.
    """
    catalog = routing.collect_catalog(cfg_with(live=ON, off=OFF))
    assert {entry.id for entry in catalog} == {"live", "gpt-4o"}
    assert "off" not in {entry.id for entry in catalog}
    # And not an auto-pick candidate either: the pick has to come from the same
    # set. Which live id wins is auto-pick's business — `live` or `gpt-4o`, its
    # two rows — and pinning it here would assert the ranking, not the exclusion.
    auto = routing.effective_auto_picks(cfg_with(live=ON, off=OFF), catalog=catalog)
    assert auto.default in {"live", "gpt-4o"}


def test_a_disabled_connection_is_still_listed_for_editing():
    """Off is a decision, and a decision taken on a form has to be reversible from
    that form. The row carries its own state so a surface can say why."""
    rows = routing.disabled_connections(cfg_with(live=ON, off=OFF))
    assert [entry.id for entry in rows] == ["off"]
    assert rows[0].enabled is False
    assert rows[0].unavailable_reason == policy.UNAVAILABLE_DISABLED
    payload = rows[0].public_dict()
    assert payload["enabled"] is False
    assert payload["unavailable_reason"] == policy.UNAVAILABLE_DISABLED


def test_a_disabled_connection_publishes_no_model_row():
    """Only the identity row. Re-asserting its model ids here would manufacture a
    collision against a sibling that *is* switched on — the one thing the prefix
    exists to prevent, manufactured by our own listing code."""
    rows = routing.disabled_connections(cfg_with(off=OFF))
    assert [entry.id for entry in rows] == ["off"]
    assert all(row != "gpt-4o" for row in [entry.id for entry in rows])


def test_a_disabled_connection_is_not_usable():
    """REQ-853's "is this default usable" must agree with dispatch. Off is not
    usable, and saying otherwise lights the readiness tip for an endpoint no turn
    will reach."""
    assert routing.profile_is_usable(ON) is True
    assert routing.profile_is_usable(OFF) is False


def test_the_switched_off_half_does_not_join_the_pickable_key():
    """`profiles` is read by Default, the per-task map, the composer and the agent
    editor — every one of them a picker. Appending unavailable rows there means
    every one has to learn a new filter, and the one that forgets does not fail:
    it offers a connection nothing dispatches to."""
    payload = routing.settings_public_payload(cfg_with(live=ON, off=OFF))
    assert {row["id"] for row in payload["profiles"]} == {"live", "gpt-4o"}
    assert {row["id"] for row in payload["disabled_profiles"]} == {"off"}


# ---------------------------------------------------------------------------
# 2. an existing binding is surfaced, never substituted
# ---------------------------------------------------------------------------


def test_a_stored_default_naming_a_disabled_connection_falls_back_loudly():
    """The failure to avoid: a stored pick naming an off connection silently
    answering with a different one. The operator would be sending their turn to a
    host they did not choose, with no way to see it."""
    cfg = cfg_with(live=ON, off=OFF)
    cfg["settings"] = {"default_llm_profile": "off"}
    default, warnings = routing.effective_default_profile(cfg)
    assert default != "off"
    assert default in {"live", "gpt-4o"}
    assert any("off" in warning for warning in warnings)
    assert any("switched off" in warning for warning in warnings)


def test_a_stored_task_pick_naming_a_disabled_connection_falls_back_loudly():
    cfg = cfg_with(live=ON, off=OFF)
    cfg["settings"] = {
        "override_per_task": True,
        "task_llm_profiles": {"tiny": "off"},
    }
    route = routing.resolve_for_task("tiny", cfg)
    assert route.profile != "off"
    assert route.profile in {"live", "gpt-4o"}
    assert route.used_fallback is True
    assert "off" in (route.warning or "")
    assert "switched off" in (route.warning or "")


def test_a_binding_outside_a_connections_allowlist_is_its_own_verdict():
    """"Disabled" and "not allowed to serve this model" are different facts and
    the operator is told which one applies."""
    restricted = {**ON, "model_ids": ["gpt-4o-mini"]}
    # One candidate only. With a second, unrestricted connection alongside it,
    # "which one serves gpt-4o?" has an honest answer and this is not the test
    # for it — that is the ambiguity case below.
    cfg = cfg_with(gated=restricted)
    assert routing.resolve_binding("gpt-4o", cfg) == ("gated", routing.BINDING_NOT_ALLOWED)
    assert routing.resolve_binding("gpt-4o-mini", cfg) == ("gated", routing.BINDING_OK)
    cfg = cfg_with(live=ON, gated=restricted)
    assert routing.resolve_binding("gpt-4o", cfg) == ("live", routing.BINDING_OK)


def test_a_bare_model_behind_two_connections_is_ambiguous_not_arbitrary():
    """Two enabled connections serving one upstream model has no honest default
    answer. Answering with the first is silent substitution."""
    cfg = cfg_with(a=ON, b={**ON, "base_url": "https://other.example.test/v1"})
    assert routing.resolve_binding("gpt-4o", cfg) == (None, routing.BINDING_AMBIGUOUS)
    warnings = routing.settings_public_payload(cfg)["warnings"]
    assert any("more than one connection" in warning for warning in warnings)


def test_a_disabled_connection_resolves_to_its_own_id_with_a_reason():
    """So the caller can say *which* connection is off, rather than that the name
    is unknown."""
    cfg = cfg_with(off=OFF)
    assert routing.resolve_binding("off", cfg) == ("off", routing.BINDING_DISABLED)


def test_a_cli_or_remote_row_still_resolves():
    """The resolver must not become the place where a stored default naming a CLI
    model stops working. `known_ids` is the catalogue the caller already had, and
    those rows are not this module's business."""
    cfg = cfg_with(live=ON)
    catalog = routing.collect_catalog(cfg, discovery_payloads=[{"cli": "codex", "models": ["gpt-5"]}])
    assert "gpt-5" in {entry.id for entry in catalog}
    default, warnings = routing.effective_default_profile(
        {**cfg, "settings": {"default_llm_profile": "gpt-5"}}, catalog=catalog
    )
    assert default == "gpt-5"
    assert warnings == []


def test_an_unknown_name_is_still_reported_as_missing():
    cfg = cfg_with(live=ON)
    assert routing.resolve_binding("nope", cfg) == (None, routing.BINDING_MISSING)
    payload = routing.settings_public_payload({**cfg, "settings": {"default_llm_profile": "nope"}})
    assert any("Missing profile" in warning for warning in payload["warnings"])


# ---------------------------------------------------------------------------
# 3. display prefix vs. identity, and collisions
# ---------------------------------------------------------------------------


def test_a_prefix_labels_the_catalog_row_and_never_the_upstream_model():
    """The gateway is asked for the unprefixed id. A row whose `model` carried the
    prefix would send `acme/gpt-4o` upstream and 404."""
    cfg = cfg_with(acme={**ON, "prefix_id": "acme"})
    catalog = routing.collect_catalog(cfg)
    row = next(entry for entry in catalog if entry.id == "acme/gpt-4o")
    assert row.model == "gpt-4o"
    assert row.prefix == "acme/"


def test_the_connection_identity_survives_a_prefix_rename():
    """A prefix is a label. Renaming it must not change what a stored row *is*."""
    before = policy.connection_identity("acme", "gpt-4o")
    after = policy.connection_identity("acme", "gpt-4o")
    assert before == after == "acme::gpt-4o"
    # Two connections serving one upstream model never share an identity.
    assert policy.connection_identity("a", "gpt-4o") != policy.connection_identity("b", "gpt-4o")
    # And it is not an upstream id, nor a catalog row id.
    assert "gpt-4o" != policy.connection_identity("acme", "gpt-4o")
    assert "acme/gpt-4o" != policy.connection_identity("acme", "gpt-4o")


def test_a_renamed_prefix_changes_the_row_id_and_nothing_else():
    cfg = cfg_with(acme={**ON, "prefix_id": "acme"})

    def model_row(config: dict) -> object:
        # The identity row comes first for a connection, so match on the row that
        # carries the upstream model rather than on `connection_id` alone.
        return next(
            e
            for e in routing.collect_catalog(config)
            if e.connection_id == "acme" and e.id != "acme"
        )

    first = model_row(cfg)
    cfg["llm"]["acme"]["prefix_id"] = "prod"
    second = model_row(cfg)
    assert first.id == "acme/gpt-4o"
    assert second.id == "prod/gpt-4o"
    assert first.model == second.model == "gpt-4o"
    assert policy.connection_identity(second.connection_id, second.model or "") == "acme::gpt-4o"


def test_the_prefix_is_normalised_once_and_stays_concatenable():
    # Surrounding whitespace and slashes are normalised away rather than refused:
    # an operator pasting `"acme/"` means `acme`, and a 400 for it would be the
    # form being pedantic about something it can normalise unambiguously.
    assert policy.normalize_prefix("acme") == "acme/"
    assert policy.normalize_prefix("  acme/  ") == "acme/"
    assert policy.normalize_prefix("/acme") == "acme/"
    assert policy.normalize_prefix("///") == ""
    assert policy.normalize_prefix("") == ""
    assert policy.normalize_prefix(None) == ""
    assert policy.qualified_model_id(policy.normalize_prefix("acme"), "gpt-4o") == "acme/gpt-4o"


@pytest.mark.parametrize(
    "bad",
    ["${ACME}", "@acme", "acme/prod", "a" * (policy.MAX_PREFIX_LEN + 1), 7, True],
)
def test_a_prefix_that_is_not_a_label_is_refused(bad):
    """A prefix is a literal label. `${ACME}` is an environment variable, which
    resolves per process and so is not an identity at all; an embedded `/` would
    make `<prefix><model>` ambiguous to split apart again; a leading symbol would
    merge into the model id rather than separate from it."""
    with pytest.raises(policy.ConnectionPolicyError) as excinfo:
        policy.normalize_prefix(bad)
    assert excinfo.value.code == "bad_prefix"


def test_two_connections_without_a_prefix_collide_and_are_reported():
    """The collision exists before any guard: both publish `gpt-4o`, and the
    catalogue keeps whichever it saw first, which comes from dict ordering."""
    cfg = cfg_with(a=ON, b={**ON, "base_url": "https://other.example.test/v1"})
    conflicts = routing.catalog_conflicts(cfg)
    assert [row["catalog_id"] for row in conflicts] == ["gpt-4o"]
    assert conflicts[0]["profiles"] == ["a", "b"]
    assert any("prefix" in warning for warning in routing.settings_public_payload(cfg)["warnings"])


def test_switching_one_side_off_clears_the_collision():
    """The guard must not make a pre-existing collision unfixable. Two routes
    exist: give one a prefix, or switch one off. Both are saves."""
    cfg = cfg_with(a=ON, b=OFF)
    assert routing.catalog_conflicts(cfg) == []
    assert policy.find_conflicts("b", {**ON}, [("a", ON)]) != []


def test_a_disabled_connection_claims_only_its_own_name():
    """So switching one of two colliding connections off is a valid fix rather
    than something the guard itself forbids."""
    assert policy.claimed_catalog_ids("off", OFF) == ("off",)
    assert policy.claimed_catalog_ids("a", ON) == ("a", "gpt-4o")


# ---------------------------------------------------------------------------
# 4. the write path: non-destructive merges, and only two refusals
# ---------------------------------------------------------------------------


def test_omitting_the_connection_fields_keeps_what_is_stored(tmp_path: Path):
    """The record is replaced wholesale, so an omitted key would otherwise drop
    it — and a form whose Advanced disclosure was closed must not switch a
    connection off, empty its allowlist or strip its prefix by omission."""
    path = tmp_path / "swarm_config.json"
    routing.persist_named_llm_profile(
        profile_id="acme",
        spec={
            **ON,
            "prefix_id": "acme",
            "model_ids": ["gpt-4o", "gpt-4o-mini"],
            "api_key": "${ACME_API_KEY}",
            "temperature": 0.2,
        },
        config_path=path,
    )
    routing.persist_named_llm_profile(
        profile_id="acme",
        spec={"provider": "openai", "model": "gpt-4o", "base_url": "https://moved.example.test/v1"},
        config_path=path,
    )
    cfg, _ = routing.load_swarm_config(path), None
    stored = cfg["llm"]["acme"]
    assert stored["prefix_id"] == "acme/"
    assert stored["model_ids"] == ["gpt-4o", "gpt-4o-mini"]
    assert "enabled" not in stored
    assert stored["api_key"] == "${ACME_API_KEY}"
    # And the unrelated knob the spec never mentioned, which used to be dropped
    # for exactly the same reason.
    assert stored["temperature"] == 0.2
    assert stored["base_url"] == "https://moved.example.test/v1"


def test_an_unrelated_edit_stamps_nothing_onto_a_fresh_profile(tmp_path: Path):
    """Same no-op rule as the credential: a profile that never had a prefix must
    not acquire one because something else was edited."""
    path = tmp_path / "swarm_config.json"
    routing.persist_named_llm_profile(
        profile_id="plain", spec={"provider": "openai", "model": "gpt-4o"}, config_path=path
    )
    stored = routing.get_profile_dict("plain", routing.load_swarm_config(path))
    assert stored is not None
    assert set(stored) <= {"provider", "model", "model_type"}


def test_an_empty_connection_field_is_a_clear_not_an_omission(tmp_path: Path):
    """Otherwise there would be no way to remove a prefix or an allowlist at all,
    and "keep what is stored" would be permanent."""
    path = tmp_path / "swarm_config.json"
    routing.persist_named_llm_profile(
        profile_id="acme",
        spec={**ON, "prefix_id": "acme", "model_ids": ["gpt-4o"]},
        config_path=path,
    )
    routing.persist_named_llm_profile(
        profile_id="acme",
        spec={**ON, "prefix_id": "", "model_ids": []},
        config_path=path,
    )
    stored = routing.get_profile_dict("acme", routing.load_swarm_config(path))
    assert stored is not None
    assert "prefix_id" not in stored
    assert "model_ids" not in stored


def test_a_new_catalog_collision_is_refused_409(tmp_path: Path):
    """409, not 400: nothing about the payload is malformed, it collides with what
    is already stored. The message names the sibling, because the operator's next
    move is to give one of the two a prefix."""
    path = tmp_path / "swarm_config.json"
    routing.persist_named_llm_profile(profile_id="a", spec=dict(ON), config_path=path)
    with pytest.raises(ConfigOwnershipError) as excinfo:
        routing.persist_named_llm_profile(profile_id="b", spec=dict(ON), config_path=path)
    assert excinfo.value.status == 409
    assert excinfo.value.code == "model_id_collision"
    assert "'a'" in str(excinfo.value)
    assert "prefix" in str(excinfo.value)


def test_a_prefix_is_the_fix_and_the_save_that_keeps_a_legacy_collision_is_allowed(
    tmp_path: Path,
):
    """A save that *keeps* a collision already in the config must land, or the only
    way to resolve one is through a save — the same involuntary prohibition,
    wearing a different hat."""
    path = tmp_path / "swarm_config.json"
    # Seed the legacy shape by hand: two profiles, one model, no prefix.
    path.write_text(
        '{"llm": {'
        '"a": {"provider": "openai", "model": "gpt-4o"},'
        '"b": {"provider": "openai", "model": "gpt-4o"}'
        "}}"
    )
    # Re-saving `a` unchanged: allowed, and still reported.
    routing.persist_named_llm_profile(
        profile_id="a", spec={"provider": "openai", "model": "gpt-4o"}, config_path=path
    )
    assert routing.catalog_conflicts(routing.load_swarm_config(path))
    # Giving `b` a prefix resolves it, and that save creates nothing new.
    routing.persist_named_llm_profile(
        profile_id="b",
        spec={"provider": "openai", "model": "gpt-4o", "prefix_id": "b"},
        config_path=path,
    )
    assert routing.catalog_conflicts(routing.load_swarm_config(path)) == []


def test_an_allowlist_that_excludes_the_record_s_own_model_is_refused(tmp_path: Path):
    """`model: gpt-4o` with `model_ids: [claude-3]` is a record that says two
    contradictory things. The allowlist is the narrower claim, so the model would
    be published as an id and then refused at dispatch."""
    path = tmp_path / "swarm_config.json"
    with pytest.raises(ConfigOwnershipError) as excinfo:
        routing.persist_named_llm_profile(
            profile_id="odd",
            spec={**ON, "model_ids": ["claude-3"]},
            config_path=path,
        )
    assert excinfo.value.status == 400
    assert excinfo.value.code == "model_not_allowed"
    assert "'gpt-4o'" in str(excinfo.value)


def test_an_allowlist_that_covers_the_model_saves(tmp_path: Path):
    path = tmp_path / "swarm_config.json"
    routing.persist_named_llm_profile(
        profile_id="ok", spec={**ON, "model_ids": ["gpt-4o", "gpt-4o-mini"]}, config_path=path
    )
    stored = routing.get_profile_dict("ok", routing.load_swarm_config(path))
    assert stored is not None
    assert stored["model_ids"] == ["gpt-4o", "gpt-4o-mini"]


def test_the_allowlist_is_enforced_in_discovery_not_only_on_write(tmp_path: Path):
    """A hand-edited config, or one from an older release, still obeys the
    allowlist. The guard on the write path is for the operator; this is for the
    catalogue."""
    path = tmp_path / "swarm_config.json"
    path.write_text(
        '{"llm": {"a": {"provider": "openai", "model": "gpt-4o",'
        ' "model_ids": ["gpt-4o-mini"]}}}'
    )
    catalog = routing.collect_catalog(routing.load_swarm_config(path))
    assert {entry.id for entry in catalog} == {"a", "gpt-4o-mini"}
    assert "gpt-4o" not in {entry.id for entry in catalog}


def test_a_failed_verification_never_blocks_a_save(tmp_path: Path):
    """The requirement stated as a test, because it is the one that is easy to
    invert: the refusals above are about the record contradicting itself. Nothing
    here reaches for a network, and a save must succeed with no host in reach."""
    path = tmp_path / "swarm_config.json"
    routing.persist_named_llm_profile(
        profile_id="down",
        # A host that does not resolve. If any refusal path consulted the network,
        # this would raise rather than save.
        spec={"provider": "openai", "model": "gpt-4o", "base_url": "https://nowhere.invalid/v1"},
        config_path=path,
    )
    stored = routing.get_profile_dict("down", routing.load_swarm_config(path))
    assert stored is not None
    assert stored["model"] == "gpt-4o"


# ---------------------------------------------------------------------------
# credential and connection fields agree about one record
# ---------------------------------------------------------------------------


def test_presence_and_availability_come_from_the_same_row(tmp_path: Path):
    """Two builders for one record is how a disabled row ends up disagreeing with
    an enabled one about its own credential."""
    path = tmp_path / "swarm_config.json"
    routing.persist_named_llm_profile(
        profile_id="acme",
        spec={**ON, "api_key": "${ACME_API_KEY}", "prefix_id": "acme", "enabled": False},
        config_path=path,
    )
    cfg = routing.load_swarm_config(path)
    row = routing.get_profile_dict("acme", cfg)
    assert row is not None
    presence = credentials.credential_presence(row)
    published = routing.disabled_connections(cfg)[0]
    assert published.api_key_env == presence["api_key_env"] == "ACME_API_KEY"
    assert published.api_key_set == presence["api_key_set"]
    payload = published.public_dict()
    assert payload["api_key_env"] == "ACME_API_KEY"
    assert payload["enabled"] is False
    assert payload["connection_id"] == "acme"
    assert payload["connection_identity"] == "acme::gpt-4o"
    assert payload["prefix"] == "acme/"


def test_the_section_write_path_merges_the_connection_fields_too():
    """`PATCH /v1/config/sections/llm/` still exists for other clients, and it
    replaces each profile dict wholesale. "Nobody in our own UI calls this" is not
    a reason to let it lose data."""
    merged = policy.merge_section_fields(
        {"acme": {"prefix_id": "acme/", "model_ids": ["gpt-4o"], "enabled": False}},
        {"acme": {"provider": "openai", "model": "gpt-4o"}},
    )
    assert merged["acme"]["prefix_id"] == "acme/"
    assert merged["acme"]["model_ids"] == ["gpt-4o"]
    assert merged["acme"]["enabled"] is False


def test_a_model_template_is_not_a_catalog_id():
    """`${DEFAULT_MODEL}` resolves per process: it cannot be labelled, allowlisted
    or prefixed, so it is not an id. This is what collect_catalog has always done
    with one, and an allowlist must not change it."""
    templated = {"provider": "openai", "model": "${DEFAULT_MODEL}"}
    assert policy.upstream_model(templated) == ""
    assert policy.served_models(templated) == ()
    catalog = routing.collect_catalog(cfg_with(t= templated))
    assert [entry.id for entry in catalog] == ["t"]


def test_an_allowlist_rejects_a_shape_that_would_never_match():
    """A dict or a number in the list cannot name a model, and storing it would
    produce an allowlist that silently forbids everything."""
    with pytest.raises(policy.ConnectionPolicyError) as excinfo:
        policy.normalize_allowlist({"gpt-4o": True})
    assert excinfo.value.code == "bad_allowlist"
    assert policy.normalize_allowlist("a\nb") == ("a", "b")
    assert policy.normalize_allowlist(["a", "a", " b "]) == ("a", "b")
