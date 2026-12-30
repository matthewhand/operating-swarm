"""Issue #1224 — qualified role addresses (`role@rig`).

Sections are dynamic rigs; team rosters / Team Blueprints are static rigs.
Hermetic: no disk, injected catalogs and in-memory stores.
"""

from __future__ import annotations

import json

import pytest

from swarm.core import agent_sections
from swarm.core.agent_mailbox import ERROR_NOT_DISCOVERABLE, MailboxContext, Peer
from swarm.core.rig_addresses import (
    ERROR_AMBIGUOUS_ROLE,
    ERROR_INVALID,
    ERROR_UNKNOWN_RIG,
    ERROR_UNKNOWN_ROLE,
    RIG_KIND_DYNAMIC,
    RIG_KIND_STATIC,
    UNASSIGNED_RIG,
    build_rig_catalog,
    format_rig_address,
    parse_rig_address,
    qualified_rig_address,
    resolve_rig_address,
    rig_for_agent,
)

FACTORY = {
    "factory": {
        "id": "factory",
        "name": "Factory",
        "blueprint_id": "factory-rsi",
        "members": [
            {"id": "skeptic", "kind": "api", "role": "skeptic", "source": "blueprint:skeptic"},
            {"id": "impl", "kind": "api", "role": "engineer", "source": "blueprint:impl"},
            {"id": "pat", "kind": "api", "role": "default", "source": "blueprint:pat"},
        ],
        "wires": {"handoff": True, "as_tool": True},
    },
    "ops": {
        "id": "ops",
        "name": "Ops",
        "members": [
            {"id": "skeptic_two", "kind": "api", "role": "skeptic", "source": "blueprint:skeptic_two"},
            {"id": "kim", "kind": "api", "role": "default", "source": "blueprint:kim"},
        ],
        "wires": {"handoff": True, "as_tool": True},
    },
}

SECTIONS = {
    "schema": 1,
    "sections": [{"id": "sec_local", "name": "local"}],
    "membership": {"pat": "sec_local", "scout": "sec_local"},
}


def test_parse_and_format_roundtrip():
    parsed = parse_rig_address("skeptic@local")
    assert parsed is not None
    assert parsed.role == "skeptic"
    assert parsed.rig == "local"
    bare = parse_rig_address("skeptic")
    assert bare is not None and bare.role == "skeptic" and bare.rig is None
    assert parse_rig_address("") is None
    assert parse_rig_address("a@b@c") is None
    assert parse_rig_address("@local") is None
    assert format_rig_address("skeptic", "local") == "skeptic@local"
    assert format_rig_address("skeptic") == "skeptic"


def test_catalog_assigns_static_and_dynamic_rigs():
    catalog = build_rig_catalog(rosters=FACTORY, sections=SECTIONS)
    static = catalog.find_rig("factory")
    assert static is not None and static.kind == RIG_KIND_STATIC
    dynamic = catalog.find_rig("local")
    assert dynamic is not None and dynamic.kind == RIG_KIND_DYNAMIC
    assert {a.id for a in catalog.agents_in_rig(static)} >= {"skeptic", "impl", "pat"}
    assert {a.id for a in catalog.agents_in_rig(dynamic)} == {"pat", "scout"}


def test_qualified_hits_the_right_rig():
    # Same role "skeptic" exists in two static rigs; the suffix disambiguates.
    hit = resolve_rig_address("skeptic@ops", rosters=FACTORY)
    assert hit.ok is True
    assert hit.agent_id == "skeptic_two"
    assert hit.rig == "ops"
    assert hit.rig_kind == RIG_KIND_STATIC

    hit_factory = resolve_rig_address("skeptic@factory", rosters=FACTORY)
    assert hit_factory.ok is True
    assert hit_factory.agent_id == "skeptic"

    hit_member = resolve_rig_address("impl@factory", rosters=FACTORY)
    assert hit_member.ok is True and hit_member.agent_id == "impl"

    dynamic = resolve_rig_address("pat@local", rosters=FACTORY, sections=SECTIONS)
    assert dynamic.ok is True
    assert dynamic.agent_id == "pat"
    assert dynamic.rig_kind == RIG_KIND_DYNAMIC


def test_bare_role_resolves_in_active_rig():
    resolved = resolve_rig_address("skeptic", active_rig="ops", rosters=FACTORY)
    assert resolved.ok is True and resolved.agent_id == "skeptic_two"
    assert resolved.rig == "ops"


def test_bare_role_without_active_rig_is_ambiguous_when_repeated():
    resolved = resolve_rig_address("skeptic", rosters=FACTORY)
    assert resolved.ok is False
    assert resolved.error == ERROR_AMBIGUOUS_ROLE


def test_bare_role_without_active_rig_resolves_unique_seat():
    resolved = resolve_rig_address("engineer", rosters=FACTORY)
    assert resolved.ok is True and resolved.agent_id == "impl"


def test_unknown_rig_is_honest_error():
    resolved = resolve_rig_address("skeptic@nowhere", rosters=FACTORY)
    assert resolved.ok is False
    assert resolved.error == ERROR_UNKNOWN_RIG


def test_unknown_role_is_honest_error():
    resolved = resolve_rig_address("ghost@factory", rosters=FACTORY)
    assert resolved.ok is False
    assert resolved.error == ERROR_UNKNOWN_ROLE


def test_active_rig_unknown_is_honest_error():
    resolved = resolve_rig_address("skeptic", active_rig="ghost", rosters=FACTORY)
    assert resolved.ok is False
    assert resolved.error == ERROR_UNKNOWN_RIG


def test_malformed_address_is_honest_error():
    assert resolve_rig_address("skeptic@a@b").error == ERROR_INVALID


def test_rig_for_agent_prefers_team_blueprint_then_section():
    roster_rig = rig_for_agent("skeptic", rosters=FACTORY)
    assert roster_rig is not None and roster_rig.kind == RIG_KIND_STATIC
    # pat is on Factory AND in section local — the team blueprint wins.
    pat_rig = rig_for_agent("pat", rosters=FACTORY, sections=SECTIONS)
    assert pat_rig is not None and pat_rig.id == "factory"
    section_rig = rig_for_agent("scout", rosters=FACTORY, sections=SECTIONS)
    assert section_rig is not None and section_rig.kind == RIG_KIND_DYNAMIC


def test_qualified_rig_address_display():
    assert qualified_rig_address("skeptic", rosters=FACTORY) == "skeptic@Factory"
    assert qualified_rig_address("scout", rosters=FACTORY, sections=SECTIONS) == "default@local"
    assert qualified_rig_address("ghost") == "default"
    assert (
        qualified_rig_address("ghost", show_unassigned=True) == f"default@{UNASSIGNED_RIG}"
    )
    catalog = build_rig_catalog(agents={"ghost": "default"})
    assert catalog.find_rig("factory") is None


@pytest.fixture()
def _sections(tmp_path, monkeypatch):
    path = tmp_path / "agent_sections.json"
    monkeypatch.setenv("SWARM_AGENT_SECTIONS_PATH", str(path))
    path.write_text(json.dumps(SECTIONS), encoding="utf-8")
    agent_sections.reset_sections_cache()
    yield
    agent_sections.reset_sections_cache()


def test_mailbox_send_accepts_qualified_address(_sections):
    ctx = MailboxContext(caller_id="pat", rosters=FACTORY, relationships=[])
    result = ctx.send("skeptic@Factory", "review this", priority=True)
    assert result["ok"] is True
    assert result["target_id"] == "skeptic"

    dynamic = ctx.send("pat@local", "self ping", priority=True)
    assert dynamic["ok"] is True
    assert dynamic["target_id"] == "pat"


def test_mailbox_send_unknown_rig_is_honest_error(_sections):
    ctx = MailboxContext(caller_id="pat", rosters=FACTORY, relationships=[])
    result = ctx.send("skeptic@nowhere", "hi", priority=True)
    assert result["ok"] is False
    assert result["error"] == ERROR_UNKNOWN_RIG


def test_mailbox_send_unknown_role_is_honest_error(_sections):
    ctx = MailboxContext(caller_id="pat", rosters=FACTORY, relationships=[])
    result = ctx.send("ghost@Factory", "hi", priority=True)
    assert result["ok"] is False
    assert result["error"] == ERROR_UNKNOWN_ROLE


# --------------------------------------------------------------------------
# #1742 Success 2 — the home rig id `swarm`.
#
# THE CLAIM UNDER TEST: `swarm` is not a constant anywhere in this codebase. It
# is a rig *name*, and rig names already have two owners (Sections and team
# rosters), so this deployment's home rig is created the way every other rig is
# created: as data. Nothing here needs a resolver change, which is the point —
# `AGENTS.md` forbids editing `rig_addresses.py`, and these tests pass without
# touching it.
#
# WHY THE ASSERTIONS ARE BEHAVIOURAL: "the literal `swarm` does not appear in
# src/" would be a source-text guard, and a source-text guard passes on a
# comment. The property that actually matters is that the ANSWER FOLLOWS THE
# DATA: rename the rig and the address moves with it; drop the rig and the
# address becomes an honest `unknown_rig`. If someone hard-coded a home rig
# default, `test_renaming_the_home_rig_moves_the_address` goes red.
HOME_SECTIONS = {
    "schema": 1,
    "sections": [{"id": "sec_home", "name": "swarm"}],
    "membership": {"swarm-suggest": "sec_home", "swarm-eng": "sec_home"},
}
HOME_AGENTS = {
    "swarm-suggest": {"role": "suggest", "name": "Suggestions"},
    "swarm-eng": {"role": "engineer", "name": "Engineer"},
}


def test_the_home_rig_id_resolves_its_suggestions_seat():
    catalog = build_rig_catalog(
        agents=HOME_AGENTS, rosters=FACTORY, sections=HOME_SECTIONS
    )
    resolved = resolve_rig_address("suggest@swarm", catalog=catalog)
    assert resolved.ok is True
    assert resolved.agent_id == "swarm-suggest"
    # The alias is canonicalized by the same normalizer every other reader uses,
    # so the address a peer types is not the string the roster stores.
    assert resolved.role == "suggestions"
    assert resolved.rig == "sec_home"
    assert resolved.rig_kind == RIG_KIND_DYNAMIC
    # Exactly one seat: a second engineer in the same rig is untouched by the
    # suggestions address.
    assert resolve_rig_address("engineer@swarm", catalog=catalog).agent_id == "swarm-eng"


def test_a_foreign_rig_id_is_not_this_installs_home_rig():
    catalog = build_rig_catalog(
        agents=HOME_AGENTS, rosters=FACTORY, sections=HOME_SECTIONS
    )
    resolved = resolve_rig_address("suggest@elsewhere", catalog=catalog)
    assert resolved.ok is False
    assert resolved.error == ERROR_UNKNOWN_RIG


def test_renaming_the_home_rig_moves_the_address():
    """The falsifier for "the home rig is a constant in code"."""
    renamed = {**HOME_SECTIONS, "sections": [{"id": "sec_home", "name": "hive"}]}
    catalog = build_rig_catalog(agents=HOME_AGENTS, rosters=FACTORY, sections=renamed)
    assert resolve_rig_address("suggest@hive", catalog=catalog).ok is True
    stale = resolve_rig_address("suggest@swarm", catalog=catalog)
    assert stale.ok is False
    assert stale.error == ERROR_UNKNOWN_RIG


def test_an_install_without_the_home_rig_says_so_instead_of_guessing():
    """No section named `swarm`: the address is an honest error, not a default."""
    catalog = build_rig_catalog(agents=HOME_AGENTS, rosters=FACTORY, sections=SECTIONS)
    resolved = resolve_rig_address("suggest@swarm", catalog=catalog)
    assert resolved.ok is False
    assert resolved.error == ERROR_UNKNOWN_RIG


def test_two_suggestion_seats_in_the_home_rig_stay_ambiguous():
    doubled = {**HOME_AGENTS, "swarm-suggest-2": {"role": "suggestions"}}
    sections = {
        **HOME_SECTIONS,
        "membership": {**HOME_SECTIONS["membership"], "swarm-suggest-2": "sec_home"},
    }
    catalog = build_rig_catalog(agents=doubled, rosters=FACTORY, sections=sections)
    resolved = resolve_rig_address("suggest@swarm", catalog=catalog)
    assert resolved.ok is False
    assert resolved.error == ERROR_AMBIGUOUS_ROLE


def test_the_home_rig_address_display_round_trips():
    catalog = build_rig_catalog(
        agents=HOME_AGENTS, rosters=FACTORY, sections=HOME_SECTIONS
    )
    rig = catalog.find_rig("swarm")
    assert rig is not None and rig.name == "swarm"
    assert format_rig_address("suggest", rig.name) == "suggest@swarm"
    # The role is an argument here, not something the helper can read: the
    # Sections store holds MEMBERSHIP, and a seat's role lives in its own
    # profile/design owners. Called without a role the helper is honest rather
    # than wrong — it renders `default@swarm`, which is all it knows.
    assert (
        qualified_rig_address("swarm-suggest", rosters=FACTORY, sections=HOME_SECTIONS)
        == "default@swarm"
    )
    assert (
        qualified_rig_address(
            "swarm-suggest", role="suggest", rosters=FACTORY, sections=HOME_SECTIONS
        )
        == "suggestions@swarm"
    )


def test_mailbox_send_accepts_the_home_rig_address(tmp_path, monkeypatch):
    """The production path, not the resolver in isolation.

    `MailboxContext.resolve_rig_target` is what a seat's `send_to` actually
    calls, and it reads the sections store from disk. So this test writes the rig
    as the operator would — a Section row plus membership — and asserts the
    delivered target id.

    The caller is a **Support** seat on purpose. `discoverable_ids` scopes an
    ordinary seat to its team-mates and relationships, and a Section is a dynamic
    rig rather than a team, so an Engineer in the same Section is honestly *not*
    reachable and `send` refuses with `not_discoverable`. That is the mailbox
    graph working, not a failure of addressing, so this test pins the reachable
    caller and then pins the refusal too, rather than loosening the rule.
    """
    path = tmp_path / "agent_sections.json"
    monkeypatch.setenv("SWARM_AGENT_SECTIONS_PATH", str(path))
    path.write_text(json.dumps(HOME_SECTIONS), encoding="utf-8")
    agent_sections.reset_sections_cache()
    try:
        peers = (
            Peer(id="swarm-suggest", kind="api", role="suggestions"),
            Peer(id="swarm-eng", kind="api", role="engineer"),
            Peer(id="swarm-support", kind="api", role="support"),
        )
        support = MailboxContext(
            caller_id="swarm-support",
            caller_role="support",
            rosters=FACTORY,
            extra_peers=peers,
            relationships=[],
        )
        result = support.send("suggest@swarm", "what next?", priority=True)
        assert result["ok"] is True
        assert result["target_id"] == "swarm-suggest"

        # The same address from a seat the mailbox graph does not reach is
        # refused by the graph, not by the resolver: the rig still resolves, and
        # the address is still correct — the seat simply may not message it.
        engineer = MailboxContext(
            caller_id="swarm-eng",
            caller_role="engineer",
            rosters=FACTORY,
            extra_peers=peers,
            relationships=[],
        )
        unreachable = engineer.send("suggest@swarm", "what next?", priority=True)
        assert unreachable["ok"] is False
        assert unreachable["error"] == ERROR_NOT_DISCOVERABLE

        path.write_text(
            json.dumps(
                {**HOME_SECTIONS, "sections": [{"id": "sec_home", "name": "hive"}]}
            ),
            encoding="utf-8",
        )
        agent_sections.reset_sections_cache()
        stale = support.send("suggest@swarm", "what next?", priority=True)
        assert stale["ok"] is False
        assert stale["error"] == ERROR_UNKNOWN_RIG
    finally:
        agent_sections.reset_sections_cache()
