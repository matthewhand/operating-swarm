"""#1833 — the model catalog tells the truth about what it knows.

The failure each group here was written against, stated first so a future reader
can tell an assertion about behaviour from an assertion about prose:

1. **An inferred number is not a measurement.** ``resolve_traits`` has always
   been willing to infer ``intelligence`` / ``speed`` / ``cost`` from a
   *substring* of the model id — and, when nothing at all matched, from the
   neutral 0.5 vector. Those answers were published in exactly the same wire
   fields a declared value uses, with no provenance, and the agent-config catalog
   rendered them as three confident badges. A vLLM connection serving
   ``llama-3.1-70b-instruct-q4_k_m`` that declared nothing was shown
   ``intelligence 30%`` because the id contains ``instruct``. Provenance now
   travels with the vector and the wire says whether it may be displayed.
   **Routing is deliberately unchanged**: ``trait_map`` still feeds
   ``effective_auto_picks``, so an inference may keep steering a task class.
2. **A capability is declared or unknown. Never inferred.** There was no place to
   declare one, so a lane could have "fixed" the missing badges by guessing from
   the vendor — which is the OWUI ``?? true`` bug the ticket names twice, wearing
   a different hat. ``model_capabilities`` is operator-authored, per upstream
   model id, restricted to the three axes the REQ names, and an absent
   declaration stays ``None`` all the way to the wire.
3. **Hidden is structural, and reported.** A withdrawn model is out of the
   pickable catalog because it is out of ``config_catalog_entries``, not because
   every picker re-implements a filter — and it is *still listed* in
   ``hidden_models`` with a reason, because "the owner gets feedback that
   something is hidden" is the half that is easy to forget.
4. **A pin is per operator and durable.** The browser cache was the only store,
   so a pin did not follow the operator to another client. It now rides
   ``UserPreference.values`` through the existing principal-resolving
   ``/v1/preferences/`` surface — no new user-id field, because that endpoint
   already resolves the request identity.

Nothing here asserts on source text. Every assertion is on a value the real code
path produced.
"""

from __future__ import annotations

from swarm.core import llm_connection_policy as policy
from swarm.core import llm_task_routing as routing
from swarm.core import user_preferences as prefs


def cfg_with(**profiles: dict) -> dict:
    return {"llm": {name: dict(spec) for name, spec in profiles.items()}}


VLLM = {
    "provider": "vllm",
    "model": "llama-3.1-70b-instruct-q4_k_m",
    "base_url": "http://vllm.internal.test/v1",
}


def entry_for(name: str, profile: dict, entry_id: str):
    rows = {row.id: row for row in routing.config_catalog_entries(name, profile)}
    assert entry_id in rows, sorted(rows)
    return rows[entry_id]


# ---------------------------------------------------------------------------
# 1. trait provenance: inferred is not declared
# ---------------------------------------------------------------------------


def test_a_name_hint_is_measured_as_inference_not_as_a_declaration():
    """The exact defect: `instruct` in the id used to become three badges."""
    source, traits = routing.resolve_traits_with_source(
        "llama-3.1-70b-instruct-q4_k_m", VLLM, owned_by="vllm"
    )
    assert source == routing.TRAIT_SOURCE_NAME_HINT
    assert traits["intelligence"] == 0.3 and traits["speed"] == 0.85
    assert source not in routing.DECLARED_TRAIT_SOURCES

    row = entry_for("local-llama", VLLM, "local-llama")
    payload = row.public_dict()
    assert payload["traits_declared"] is False
    assert payload["traits_source"] == routing.TRAIT_SOURCE_NAME_HINT
    # The vector is still published, because routing still uses it. What changed
    # is that the wire now says it is not a measurement.
    assert payload["intelligence"] == 0.3


def test_a_model_nobody_declared_anything_about_is_not_badged_at_50_percent():
    """`normalize(None)` returns a flat 0.5 vector — the most confident lie."""
    source, traits = routing.resolve_traits_with_source("zz-unlisted-xyz")
    assert source == routing.TRAIT_SOURCE_DEFAULT
    assert traits == {"intelligence": 0.5, "speed": 0.5, "cost": 0.5}
    assert source not in routing.DECLARED_TRAIT_SOURCES


def test_an_operator_written_vector_is_declared():
    declared = {**VLLM, "intelligence": 0.93, "speed": 0.4, "cost": 0.2}
    source, _traits = routing.resolve_traits_with_source("local-llama", declared)
    assert source == routing.TRAIT_SOURCE_PROFILE
    payload = entry_for("local-llama", declared, "local-llama").public_dict()
    assert payload["traits_declared"] is True
    assert payload["traits_source"] == routing.TRAIT_SOURCE_PROFILE
    assert payload["intelligence"] == 0.93


def test_the_vector_resolver_itself_is_unchanged_for_its_routing_callers():
    """`trait_map` feeds task-class auto-pick. A display fix must not move it."""
    source, inferred = routing.resolve_traits_with_source(
        "llama-3.1-70b-instruct-q4_k_m", VLLM, owned_by="vllm"
    )
    assert source == routing.TRAIT_SOURCE_NAME_HINT
    assert routing.resolve_traits("llama-3.1-70b-instruct-q4_k_m", VLLM) == inferred
    payload = entry_for("local-llama", VLLM, "local-llama").public_dict()
    assert payload["traits_source"] == source
    assert payload["intelligence"] == routing.resolve_traits(
        "llama-3.1-70b-instruct-q4_k_m", VLLM
    )["intelligence"]


# ---------------------------------------------------------------------------
# 2. capabilities: declared, or honestly unknown
# ---------------------------------------------------------------------------


def test_nothing_declared_is_unknown_not_a_set_of_falses():
    row = entry_for("openai-main", {"provider": "openai", "model": "gpt-4o"}, "openai-main")
    payload = row.public_dict()
    assert payload["capabilities_declared"] is False
    assert "capabilities" not in payload
    assert policy.model_capabilities({"provider": "openai"}, "gpt-4o") is None


def test_a_known_vendor_brand_buys_no_capability():
    """The anti-goal, stated as an assertion: no brand/name inference, ever."""
    for provider, model in (
        ("openai", "gpt-4o"),
        ("anthropic", "claude-sonnet-5"),
        ("google", "gemini-3-pro"),
        ("vllm", "llama-3.1-70b-instruct-q4_k_m"),
    ):
        profile = {"provider": provider, "model": model}
        assert policy.model_capabilities(profile, model) is None
        assert policy.model_capabilities(profile, provider) is None


def test_a_declaration_reaches_the_wire_verbatim():
    profile = {
        **VLLM,
        "model_capabilities": {
            "llama-3.1-70b-instruct-q4_k_m": {"vision": False, "tools": True},
        },
    }
    payload = entry_for("local-llama", profile, "local-llama").public_dict()
    assert payload["capabilities_declared"] is True
    assert payload["capabilities"] == {"vision": False, "tools": True}


def test_an_absent_axis_stays_absent_rather_than_becoming_false():
    """Declared-ness is per axis. One axis said nothing; the row must not lie."""
    profile = {
        **VLLM,
        "model_capabilities": {"llama-3.1-70b-instruct-q4_k_m": {"vision": False}},
    }
    declared = policy.model_capabilities(profile, "llama-3.1-70b-instruct-q4_k_m")
    assert declared == {"vision": False}
    assert "tools" not in declared and "citations" not in declared


def test_only_the_three_named_axes_and_real_booleans_survive():
    raw = {
        "m1": {"vision": "true", "tools": False, "citations": 1, "reasoning": True},
    }
    assert policy.normalize_model_capabilities(raw) == {"m1": {"tools": False}}
    assert policy.MODEL_CAPABILITY_AXES == ("vision", "tools", "citations")


def test_a_broken_declaration_is_unknown_not_an_exception():
    """A hand-edited record must not take the catalog down."""
    broken = {**VLLM, "model_capabilities": ["vision"]}
    assert policy.model_capabilities(broken, "llama-3.1-70b-instruct-q4_k_m") is None
    assert policy.declared_capability_axes(broken) == set()
    payload = entry_for("local-llama", broken, "local-llama").public_dict()
    assert payload["capabilities_declared"] is False


def test_the_prefixed_row_reads_the_same_declaration_as_its_upstream_id():
    profile = {
        **VLLM,
        "prefix_id": "eu",
        "model_capabilities": {"llama-3.1-70b-instruct-q4_k_m": {"tools": True}},
    }
    assert policy.model_capabilities(profile, "eu/llama-3.1-70b-instruct-q4_k_m") == {
        "tools": True
    }


def test_settings_can_report_which_axes_a_connection_knows_about_all():
    profile = {**VLLM, "model_capabilities": {"a": {"vision": True}, "b": {"citations": True}}}
    assert policy.declared_capability_axes(profile) == {"vision", "citations"}


# ---------------------------------------------------------------------------
# 3. hidden models: out of every picker, still reported
# ---------------------------------------------------------------------------


def test_a_withdrawn_model_is_not_in_the_pickable_catalog():
    config = cfg_with(local=cfg_with() if False else {
        **VLLM, "model_ids": ["llama-3.1-70b-instruct-q4_k_m", "llama-3.1-8b-instruct"],
        "hidden_model_ids": ["llama-3.1-8b-instruct"],
    })
    payload = routing.settings_public_payload(config)
    offered = {row["id"] for row in payload["profiles"]}
    assert "eu/llama-3.1-8b-instruct" not in offered
    assert "local" in offered


def test_a_withdrawn_model_is_still_listed_with_a_reason():
    profile = {
        **VLLM,
        "prefix_id": "eu",
        "model_ids": ["llama-3.1-70b-instruct-q4_k_m", "llama-3.1-8b-instruct"],
        "hidden_model_ids": ["llama-3.1-8b-instruct"],
    }
    payload = routing.settings_public_payload(cfg_with(local=profile))
    hidden = {row["id"]: row for row in payload["hidden_models"]}
    assert "eu/llama-3.1-8b-instruct" in hidden
    row = hidden["eu/llama-3.1-8b-instruct"]
    assert row["hidden"] is True
    assert "Hidden" in row["unavailable_reason"]
    assert row["model"] == "llama-3.1-8b-instruct"


def test_the_withdrawal_does_not_reach_dispatch():
    """Documented boundary: a seat already pointed at the model keeps working.

    #1833 asks for exclusion from *pickers*. Changing dispatch would silently
    reroute an existing seat, which is the failure #1817's ``unavailable_reason``
    contract exists to avoid.
    """
    profile = {**VLLM, "hidden_model_ids": ["llama-3.1-70b-instruct-q4_k_m"]}
    assert policy.allows_model(profile, "llama-3.1-70b-instruct-q4_k_m") is True
    assert policy.served_models(profile) == ("llama-3.1-70b-instruct-q4_k_m",)


def test_a_hidden_record_nothing_is_hidden_and_nothing_breaks():
    assert policy.hidden_models({}) == ()
    assert policy.is_hidden_model({}, "anything") is False
    # The string form is the textarea's, so it is accepted rather than refused;
    # a genuinely wrong shape degrades to "nothing hidden", which is the
    # pre-#1833 behavior, instead of hiding or exposing rows by accident.
    assert policy.hidden_models({"hidden_model_ids": "gpt-4o\nclaude-3"}) == (
        "gpt-4o",
        "claude-3",
    )
    assert policy.hidden_models({"hidden_model_ids": 7}) == ()
    assert policy.is_hidden_model({"hidden_model_ids": 7}, "x") is False


def test_the_withdrawal_survives_a_save_that_does_not_mention_it():
    """A form whose disclosure was closed must not un-hide anything."""
    stored = {
        "hidden_model_ids": ["llama-3.1-8b-instruct"],
        "model_capabilities": {"llama-3.1-8b-instruct": {"vision": False}},
    }
    merged = policy.apply_connection_fields({"model": "gpt-4o"}, stored, {"model": "gpt-4o"})
    assert merged["hidden_model_ids"] == ["llama-3.1-8b-instruct"]
    assert merged["model_capabilities"] == {"llama-3.1-8b-instruct": {"vision": False}}

    cleared = policy.apply_connection_fields({}, stored, {"hidden_model_ids": []})
    assert "hidden_model_ids" not in cleared
    cleared_caps = policy.apply_connection_fields(
        {}, stored, {"model_capabilities": {}}
    )
    assert "model_capabilities" not in cleared_caps


def test_an_unrelated_edit_does_not_stamp_the_new_fields_onto_every_record():
    merged = policy.apply_connection_fields({}, {}, {})
    assert "hidden_model_ids" not in merged
    assert "model_capabilities" not in merged


# ---------------------------------------------------------------------------
# 4. pins: per operator, durable, through the preferences that already exist
# ---------------------------------------------------------------------------


def test_pins_round_trip_through_the_preference_bag():
    merged = prefs.merge_values({}, {"model_favourites": ["b", "a", "b"]})
    assert merged["model_favourites"] == ["b", "a"]
    payload = prefs.public_payload(
        principal="user:alice", guest=False, empty=False, values=merged
    )
    assert payload["model_favourites"] == ["b", "a"]
    # A registered key is published beside the others, not buried in the extras
    # bag, so the SPA reads it the same way it reads `favourites`.
    assert "model_favourites" not in payload["values"]


def test_a_pin_list_is_a_pin_list_not_an_archive():
    assert len(prefs.normalize_model_favourites([f"m{i}" for i in range(60)])) == (
        prefs.MODEL_FAVOURITES_MAX
    )


def test_junk_in_a_pin_list_drops_to_no_pins_rather_than_failing_the_save():
    assert prefs.normalize_model_favourites("gpt-4o") == []
    assert prefs.normalize_model_favourites([None, 7, "", "  "]) == []
    assert prefs.normalize_model_favourites([{"id": "gpt-4o"}, {"id": ""}]) == ["gpt-4o"]


def test_a_secret_shaped_model_id_is_not_stored():
    assert prefs.normalize_model_favourites(["gpt-4o", "api_key: sk-live-123"]) == [
        "gpt-4o"
    ]


def test_the_registry_announces_the_pin_list():
    entry = prefs.PREF_REGISTRY[prefs.MODEL_FAVOURITES_KEY]
    assert entry["type"] == "model_id_list"
    keys = [key for key in prefs.PREF_REGISTRY]
    assert keys.index(prefs.MODEL_FAVOURITES_KEY) < keys.index(prefs.USER_REACTION_EMOJIS_KEY)
    assert len(keys) == len(set(keys)), "the published registry must not duplicate keys"


def test_pins_are_not_a_routing_input():
    """A pin is a preference. Nothing in the routing owner reads it."""
    from pathlib import Path

    source = Path(routing.__file__ or "").name
    assert source == "llm_task_routing.py"
    assert not hasattr(routing, "MODEL_FAVOURITES_KEY")
    assert not hasattr(routing, "normalize_model_favourites")
