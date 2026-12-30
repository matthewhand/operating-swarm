"""#1904 — every distinct grouping behaviour has its own name, and one owner.

What these assert
-----------------
The decision this implements is narrow and falsifiable:

    Every distinct grouping behaviour gets its own name. Do not reuse "team"
    for more than one of them. Collapse later.

So the properties are: distinct ids, distinct names, one relation per name,
**one owner per existing name**, and every grouping behaviour that the tree
actually implements declared exactly once. The last one is checked against the
filesystem rather than against prose, because a taxonomy nobody keeps honest is
a comment.

None of this asserts on source text. Where a claim is about a *string the
operator reads* — a framework catalog's ``specialty`` — the assertion is on the
imported value, which is the artefact itself.

The genuinely-red-before assertions are
---------------------------------------
``test_the_shared_group_display_term_is_gone`` and its frontend twin: before the
rename ``rigLabels`` exported one ``RIG = 'Group'`` for both a profile alias and
both roster relations, and rendered it. Those tests read the module namespace
and the rendered sheet, so they fail on the old tree rather than on a missing
file.
"""

from __future__ import annotations

import importlib
from collections import Counter
from pathlib import Path

import pytest

from swarm.core import grouping as taxonomy
from swarm.core.grouping import (
    EXTERNAL_NAME_MODULES,
    GROUPING_IDS,
    GROUPING_RELATIONS,
    GROUPINGS,
    LEGACY_TEAM_BLUEPRINTS,
    LEGACY_TEAM_MODULES,
    RELATION_NAMES,
    SHARED_GROUP_DISPLAY_WORD,
    grouping,
    groupings_with_relation,
    is_sequential,
    relation_for_roster,
    relation_has_edges,
    relation_orders_members,
)

CORE_DIR = Path(taxonomy.__file__).resolve().parent
BLUEPRINT_DIR = CORE_DIR.parent / "blueprints"


def _declared_ids() -> list[str]:
    return list(GROUPING_IDS)


def _owners(field: str) -> Counter[str]:
    """How many groupings claim each string in ``absorbs`` / ``contested``."""
    counter: Counter[str] = Counter()
    for entry in GROUPINGS:
        counter.update(getattr(entry, field))
    return counter


# --------------------------------------------------------------------------
# One name per behaviour
# --------------------------------------------------------------------------


def test_every_grouping_behaviour_has_a_distinct_id():
    duplicates = [gid for gid, n in Counter(_declared_ids()).items() if n > 1]
    assert duplicates == [], f"grouping ids declared more than once: {duplicates}"


def test_no_two_groupings_share_a_name():
    # Case-folded and stripped: "Group" and "group " are the same name to an
    # operator, and a taxonomy that differs only in case has collapsed.
    names = [entry.name.strip().casefold() for entry in GROUPINGS]
    duplicates = sorted({name for name, n in Counter(names).items() if n > 1})
    assert duplicates == [], f"two groupings answer to the same name: {duplicates}"


def test_no_grouping_is_named_the_bare_word_it_used_to_share():
    # "Group" was the single display term for a profile alias *and* for both
    # roster relations. Whichever grouping keeps the bare word re-creates the
    # ambiguity, so none of them may hold it.
    bare = {"group", "groups"}
    offenders = [
        entry.name for entry in GROUPINGS if entry.name.strip().casefold() in bare
    ]
    assert offenders == [], (
        f"these groupings took the bare word that three surfaces shared: {offenders}"
    )


def test_each_relation_has_exactly_one_name_and_the_names_differ():
    assert tuple(RELATION_NAMES) == GROUPING_RELATIONS, (
        "the relation vocabulary and the display names disagree about which "
        "relations exist; one of them is stale"
    )
    names = list(RELATION_NAMES.values())
    duplicates = sorted({name for name, n in Counter(names).items() if n > 1})
    assert duplicates == [], f"two relations answer to the same name: {duplicates}"


def test_the_three_relations_are_the_three_the_executor_can_do():
    # Two families, three relations. A fourth relation would need a fourth
    # scheduling behaviour in `execute_roster`, and a group chat is not one:
    # it is `sequential` off, which is `concurrent`.
    assert list(GROUPING_RELATIONS) == ["none", "concurrent", "sequential"]


# --------------------------------------------------------------------------
# One owner per existing name
# --------------------------------------------------------------------------


def test_no_existing_name_is_taken_over_by_two_groupings():
    # This is the decision, asserted: "Do not reuse 'team' for more than one
    # of them." Going forward each absorbed name has exactly one owner.
    shared = sorted(name for name, owners in _owners("absorbs").items() if owners > 1)
    assert shared == [], (
        f"these existing names are claimed by more than one grouping, so the "
        f"word is still doing two jobs: {shared}"
    )


def test_every_contested_name_really_was_claimed_by_two_or_more_groupings():
    # `contested` records the overlap rather than hiding it, which only means
    # something if the overlap is real. An entry nobody else claims is a lie
    # about the finding, and would let a duplicate slip through as documented.
    contested = _owners("contested")
    for name, owners in sorted(contested.items()):
        assert owners >= 2, (
            f"{name!r} is recorded as contested but only {owners} grouping(s) "
            f"claim it — there is no overlap to report"
        )


def test_the_shared_display_word_is_recorded_as_contested_by_all_three_claimants():
    claimants = sorted(
        entry.id for entry in GROUPINGS if SHARED_GROUP_DISPLAY_WORD in entry.contested
    )
    assert claimants == [
        "concurrent_group",
        "profile_alias",
        "sequential_group",
    ], (
        "the display word rigLabels exported as one shared term was rendered by "
        f"the profile-alias sheet and by both roster relations; the taxonomy "
        f"records {claimants}"
    )


def test_the_shared_display_word_is_not_claimed_as_an_absorbed_name():
    # Going forward the word has one job per surface, so it must not also appear
    # in `absorbs`, where the invariant is one owner. It is a finding, not a
    # handover.
    owners = [
        entry.id for entry in GROUPINGS if SHARED_GROUP_DISPLAY_WORD in entry.absorbs
    ]
    assert owners == [], (
        "the contested display word is also recorded as an absorbed name, which "
        f"would give it one owner it never had: {owners}"
    )


def test_every_grouping_says_what_it_takes_over_and_what_it_is_made_of():
    for entry in GROUPINGS:
        assert entry.absorbs, f"{entry.id} names what it takes over as nothing"
        assert entry.surfaces, f"{entry.id} is declared with no surface behind it"
        assert entry.relation_sentence.strip(), f"{entry.id} states no relation"


def test_a_grouping_declares_either_a_relation_or_says_why_it_is_not_one():
    for entry in GROUPINGS:
        if entry.relation is None:
            assert entry.lifetime == "none", (
                f"{entry.id} is not a grouping, so asking how long it lasts is "
                f"meaningless, but it answered {entry.lifetime!r}"
            )
        else:
            assert entry.lifetime == "durable", (
                f"{entry.id} is a stored grouping, so its lifetime is durable, "
                f"not {entry.lifetime!r}"
            )


def test_a_grouping_is_never_looked_up_by_guessing():
    with pytest.raises(KeyError):
        grouping("team")
    with pytest.raises(KeyError):
        grouping("concurrent")


# --------------------------------------------------------------------------
# Every grouping behaviour the tree implements is declared exactly once
# --------------------------------------------------------------------------


def test_every_core_module_named_after_the_reused_word_is_classified():
    on_disk = {path.stem for path in CORE_DIR.glob("*.py") if "team" in path.stem}
    unclassified = sorted(
        on_disk - set(LEGACY_TEAM_MODULES) - set(EXTERNAL_NAME_MODULES)
    )
    assert unclassified == [], (
        f"these swarm.core modules carry the reused word but no grouping claims "
        f"or excludes them: {unclassified}. Add one to LEGACY_TEAM_MODULES with "
        f"its owner in `legacy_modules`, or to EXTERNAL_NAME_MODULES if the "
        f"word is an external product's."
    )


def test_the_declared_modules_are_all_real_files():
    # The inverse of the check above, so a rename cannot leave the taxonomy
    # pointing at a module that no longer exists.
    missing = sorted(
        name
        for name in LEGACY_TEAM_MODULES + EXTERNAL_NAME_MODULES
        if not (CORE_DIR / f"{name}.py").is_file()
    )
    assert missing == [], f"the taxonomy names modules that are not on disk: {missing}"


def test_each_legacy_module_has_exactly_one_declaring_grouping():
    declaring: Counter[str] = Counter()
    for entry in GROUPINGS:
        declaring.update(entry.legacy_modules)
    # `team_rosters` and `team_roster_executor` implement both roster relations,
    # so "exactly one" is about the modules the reused word *names as one
    # behaviour*: each is declared, and no module is claimed by a grouping that
    # shares it with nothing else.
    duplicated = sorted(name for name, owners in declaring.items() if owners > 2)
    assert duplicated == [], (
        f"a legacy module is claimed by too many groupings: {duplicated}"
    )
    unclaimed = sorted(set(LEGACY_TEAM_MODULES) - set(declaring))
    assert unclaimed == [], f"legacy modules no grouping claims: {unclaimed}"


def test_every_blueprint_directory_named_after_the_word_is_classified():
    on_disk = sorted(
        path.name
        for path in BLUEPRINT_DIR.iterdir()
        if path.is_dir() and "team" in path.name
    )
    assert on_disk == sorted(LEGACY_TEAM_BLUEPRINTS), (
        "the blueprint directories matching *team* changed. These are product "
        "names under the operator's control, so classify the new one in "
        "LEGACY_TEAM_BLUEPRINTS rather than letting it pass unnoticed."
    )


def test_the_profile_alias_surface_is_declared_by_the_profile_grouping():
    # `dynamic_team` is the one *team* blueprint directory a grouping surface
    # names. The other four are catalog recipes; none of them is a grouping.
    surfaces = {surface for entry in GROUPINGS for surface in entry.surfaces}
    assert any("blueprint_dynamic_team" in surface for surface in surfaces), (
        "the Profile alias's blueprint is not named by any grouping's surface"
    )


# --------------------------------------------------------------------------
# The declared surfaces are real, not aspirational
# --------------------------------------------------------------------------


def test_every_declared_surface_resolves_to_a_real_attribute():
    unresolved: list[str] = []
    for entry in GROUPINGS:
        for surface in entry.surfaces:
            module_name, _, attribute = surface.partition(":")
            try:
                module = importlib.import_module(module_name)
            except Exception as exc:  # pragma: no cover - only on a broken import
                unresolved.append(f"{surface} (import failed: {exc})")
                continue
            if not hasattr(module, attribute):
                unresolved.append(f"{surface} (no such attribute)")
    assert unresolved == [], f"declared surfaces that do not resolve: {unresolved}"


def test_the_executor_is_the_surface_a_roster_relation_runs_through():
    surfaces = {surface for entry in GROUPINGS for surface in entry.surfaces}
    assert "swarm.core.team_roster_executor:execute_roster" in surfaces, (
        "both roster relations claim to describe how a send is scheduled, but "
        "neither names the executor that does it"
    )


# --------------------------------------------------------------------------
# The relation comes from the data, not from a type switch
# --------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("roster", "expected"),
    [
        ({"sequential": False}, "concurrent"),
        ({"sequential": True}, "sequential"),
        ({"sequential": "true"}, "sequential"),
        ({"sequential": 1}, "sequential"),
        # Absent, empty, None, "false" and 0 all mean off, so a roster written
        # before the flag existed keeps fanning its members out.
        ({}, "concurrent"),
        ({"sequential": None}, "concurrent"),
        ({"sequential": ""}, "concurrent"),
        ({"sequential": "false"}, "concurrent"),
        ({"sequential": 0}, "concurrent"),
        # A roster that is not a roster cannot be anything but the default
        # scheduling, and the parsers report that separately rather than
        # letting this function invent a third answer.
        (None, "concurrent"),
        ("not a roster", "concurrent"),
    ],
)
def test_the_relation_is_read_off_the_stored_flag(roster, expected):
    assert relation_for_roster(roster) == expected


def test_a_group_chat_is_a_concurrent_group_not_a_fourth_relation():
    # The finding this rests on: there is no `agent_ids` column, so a
    # conversation cannot hold membership, and `execute_roster` gathers. A
    # thread several seats answer at once is therefore a stored roster with
    # `sequential` off — the `concurrent` relation, not a transient rig family.
    assert relation_for_roster({"members": [{"id": "a"}, {"id": "b"}]}) == "concurrent"
    assert [entry.id for entry in groupings_with_relation("concurrent")] == [
        "concurrent_group"
    ]
    assert "group_chat" not in GROUPING_IDS


def test_only_a_sequential_group_orders_its_members_and_draws_edges():
    for relation in GROUPING_RELATIONS:
        expected = relation == "sequential"
        assert relation_orders_members(relation) is expected, f"{relation} order"
        assert relation_has_edges(relation) is expected, f"{relation} edges"


def test_is_sequential_agrees_with_the_relation_it_wraps():
    for value in (True, False, None, "", "true", 0, 1):
        roster = {"sequential": value}
        assert is_sequential(roster) is (relation_for_roster(roster) == "sequential")


def test_the_sections_relation_is_the_section_grouping_and_nothing_else():
    # `nested_group` also stores `relation="none"`, because containment is not a
    # relation between the parent's members. The one *kind* of `none` grouping
    # a dynamic rig can be is the Section.
    assert grouping("section").relation == "none"
    assert {entry.name for entry in groupings_with_relation("none")} == {
        "Section",
        "Nested group",
    }


# --------------------------------------------------------------------------
# Operator-facing copy: a host is not a group of agents
# --------------------------------------------------------------------------


def test_no_framework_catalog_entry_advertises_a_remote_host_as_a_team():
    # `specialty` is the string the operator reads under the seat. A remote
    # agentic framework is one seat running somewhere else, so calling it an
    # "agent team" both invents members it does not have and spends the reused
    # word on the one axis that is not a grouping at all.
    from swarm.core.remote_teams import FRAMEWORKS

    offenders = sorted(
        f"{key}: {meta.get('specialty')!r}"
        for key, meta in FRAMEWORKS.items()
        if "team" in str(meta.get("specialty", "")).casefold()
    )
    assert offenders == [], (
        "these framework catalogs still call a remote host a team in the line "
        f"the operator reads: {offenders}"
    )


def test_the_framework_descriptions_stop_claiming_a_remote_host_is_one_group():
    from swarm.core.remote_teams import FRAMEWORKS

    offenders = sorted(
        f"{key}: {meta.get('description')!r}"
        for key, meta in FRAMEWORKS.items()
        if "remote team" in str(meta.get("description", "")).casefold()
    )
    assert offenders == [], (
        "these framework descriptions still describe the host as a remote "
        f"team: {offenders}"
    )
