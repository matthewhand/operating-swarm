"""The grouping taxonomy — one name per distinct grouping behaviour (#1904).

Why this module exists
----------------------
``team`` meant at least nine different things in this codebase
(``team_agents``, ``team_consult``, ``team_cos``, ``team_isolation``,
``team_rosters``, ``team_roster_executor``, ``teammate_task``,
``remote_teams``, plus ``team_isolation``'s teams-of-teams) and rendered as
the single word "Group" in the operator UI. Most of those uses are coherent
*internally*. They only collide at a seam, where "a group" could have meant
three unrelated things and nothing on screen could say which.

The decision this module records is deliberately narrow:

    Every distinct grouping behaviour gets its own name. Do not reuse
    "team" for more than one of them. Collapse later, once everything works
    and the true overlaps are visible -- not now.

So nothing here is renamed wholesale. ``team_rosters.py`` still stores
``team_rosters.json``, ``/v1/team-rosters/`` still answers to that path, and
the 255 frontend files that contain the word "team" are left alone. What is
new is the *declaration*: every grouping behaviour has exactly one name here,
the relation between its members is stated in one sentence, and the existing
name that name takes over is recorded next to it. Renaming a surface becomes a
lookup instead of a guess.

What decides a grouping is the **relation between its members**, never the
label and never a type switch the operator flips. So the relation is what this
module stores, and :func:`relation_for_roster` derives it from the same stored
flag the executor reads.

Two families, three relations
-----------------------------
``src/swarm/core/rig_addresses.py`` resolves ``role@rig`` against two rig
families — dynamic rigs (Sections) and static rigs (stored rosters) — and
refuses to guess. **A group chat is not a third family.** It is a stored roster
with ``sequential`` off: ``execute_roster`` gathers one task per member, and the
combined result is recorded as one assistant turn. There is no ``agent_ids``
column to hold per-conversation membership, which is why a transient third
family would have nothing to resolve against. A group chat is therefore the
``concurrent`` relation below, and the middle and last rows of the taxonomy are
one object in two modes, told apart by stored data.

The relation is load-bearing, and it is the tree's own vocabulary
-----------------------------------------------------------------
``team_rosters.py`` already says what ``sequential`` does: off "fans them out
concurrently", on "runs them one at a time in roster order and relays each reply
into the next member's prompt". Fan-out and relay are opposites in the way that
matters, and a single name covering both would hide the only thing that differs.
Only ``sequential`` reads member order; a fan-out group draws its members from
``asyncio.gather`` and never consults array position. See
:func:`relation_orders_members`.

The framework collision constraint, checked rather than remembered
------------------------------------------------------------------
``team_rosters.py`` is explicitly modelling the OpenAI Agents SDK's model, so a
name that contradicts that framework's own vocabulary would surface in every
bug report that crosses the boundary. Measured against the installed
``openai-agents`` package: it contains **no** occurrence of ``team``, ``relay``,
``fan-out``, ``fan out``, ``roster``, ``crew``, ``panel``, ``ensemble`` or
``orchestrat``. What it does own is ``handoff`` (18 modules), ``guardrail``
(11) and ``agent``. Every name below therefore sits *inside* the framework's
model rather than beside it: ``Section``, ``Concurrent group`` and
``Sequential group`` describe how *we* schedule members, and the framework's own
words for the same machinery — handoff, agents-as-tools — are used unchanged.

Why a word can still be contested
---------------------------------
``absorbs`` records the existing name a grouping takes over, and the invariant
is **one owner per name**. ``contested`` records the names that more than one
grouping used to claim, which is the actual finding: the word "group" was
rendered by the profile-alias sheet *and* by both roster relations, so an
operator could not tell from the screen whether a "Group" was something that
answered in a thread or a named model profile. Both facts are data here, not
prose in a comment, and
``tests/unit/test_grouping_taxonomy.py`` asserts each contested name really is
claimed by at least two groupings.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Literal

from swarm.core.team_rosters import normalize_sequential

__all__ = [
    "EXTERNAL_NAME_MODULES",
    "GROUPINGS",
    "GROUPING_IDS",
    "GROUPING_RELATIONS",
    "LEGACY_TEAM_BLUEPRINTS",
    "LEGACY_TEAM_MODULES",
    "RELATION_NAMES",
    "SHARED_GROUP_DISPLAY_WORD",
    "Grouping",
    "GroupingRelation",
    "Lifetime",
    "grouping",
    "groupings_with_relation",
    "is_sequential",
    "relation_for_roster",
    "relation_has_edges",
    "relation_orders_members",
]

#: The relation between members. This -- not the label, and not a stored
#: "type" -- is the discriminator, so it is what the taxonomy is keyed on.
GROUPING_RELATIONS: tuple[GroupingRelation, ...] = ("none", "concurrent", "sequential")

GroupingRelation = Literal["none", "concurrent", "sequential"]

#: Whether the grouping object outlives the thread it appears in. ``none`` marks
#: a declared non-grouping, whose lifetime question does not arise.
Lifetime = Literal["durable", "none"]

#: The operator-facing name per relation. One relation, one name: a Section is
#: the only ``none`` grouping, and the two roster relations are opposites, so
#: neither can borrow the other's word. The frontend renders the same three
#: names from ``webui/frontend/src/lib/groupingTaxonomy.ts``; both sides pin
#: the same three strings so a rename on one side alone fails the other.
RELATION_NAMES: Mapping[GroupingRelation, str] = {
    "none": "Section",
    "concurrent": "Concurrent group",
    "sequential": "Sequential group",
}


#: The operator-facing word three different surfaces were sharing, recorded as
#: the finding it is. ``rigLabels`` exported it as ``RIG = 'Group'`` for a
#: profile alias, and the two roster relations render "… group" as well, so a
#: "Group" in the UI could be a thread several seats answer at once, a relay, or
#: a named model profile with exactly one seat behind it. This string is claimed
#: by all three claimants in ``Grouping.contested`` so the overlap is data rather
#: than a claim in a comment, and so a fourth claimant has to be declared.
SHARED_GROUP_DISPLAY_WORD = (
    "the bare word 'group'/'groups', which rigLabels exported as one shared "
    "display term for a profile alias and for both roster relations"
)


@dataclass(frozen=True)
class Grouping:
    """One distinct grouping behaviour, and only one name for it.

    ``relation is None`` means *this is not a grouping at all* -- stated
    explicitly rather than left out, because six of the ten behaviours declared
    below are not groupings, and pretending otherwise is how one word ended up
    naming three unrelated things.
    """

    id: str
    name: str
    relation: GroupingRelation | None
    relation_sentence: str
    absorbs: tuple[str, ...]
    contested: tuple[str, ...]
    surfaces: tuple[str, ...]
    legacy_modules: tuple[str, ...]
    lifetime: Lifetime


#: ``swarm.core`` modules whose own basename carries the reused word and which
#: implement one of the behaviours above. Each is claimed by exactly one
#: grouping's ``legacy_modules``; the union of both sides is asserted against the
#: filesystem by ``tests/unit/test_grouping_taxonomy.py``, so a new ``team_*.py``
#: has to be classified rather than slip past the taxonomy.
#:
#: Both roster relations share definitions, execution and saved receipts.
#: A receipt records an outcome without creating a new grouping or live task.
LEGACY_TEAM_MODULES: tuple[str, ...] = (
    "remote_teams",
    "team_agents",
    "team_consult",
    "team_cos",
    "team_isolation",
    "team_roster_executor",
    "team_rosters",
    "team_run_receipt",
    "teammate_task",
)

#: ``swarm.core`` modules that match the ``team`` search but are named after an
#: **external** product, so the reused word is theirs and not ours.
#: ``teamai_import`` translates the TeamAI packaging layout; it groups nothing
#: and no rename here would be ours to make.
EXTERNAL_NAME_MODULES: tuple[str, ...] = ("teamai_import",)

#: Blueprint directories matching ``*team*``. These are product names under the
#: operator's control, not grouping mechanisms. ``dynamic_team`` backs the
#: Profile alias (see :func:`grouping`). ``channel_team`` keeps members on the
#: instance and adds or removes them there; that list is not a stored roster
#: and not a grouping. ``roster_team`` reads one stored roster and reports its
#: strategy; concurrent and sequential execution stay in ``team_rosters`` and
#: ``team_roster_executor``. ``hybrid_team`` is the mixed REST/CLI recipe.
#: ``example_team_orchestrator`` is the teaching example. Asserted so a new
#: match forces a decision instead of passing unnoticed.
LEGACY_TEAM_BLUEPRINTS: tuple[str, ...] = (
    "channel_team",
    "dynamic_team",
    "example_team_orchestrator",
    "hybrid_team",
    "roster_team",
)


GROUPINGS: tuple[Grouping, ...] = (
    Grouping(
        id="section",
        name="Section",
        relation="none",
        relation_sentence=(
            "Members of a Section relate by nothing: a Section says where a seat "
            "lives, and no member can hand off to, precede, or be scheduled with "
            "another. It is a view over seats, and drawing an arrow inside one "
            "would assert a wiring the store does not carry."
        ),
        absorbs=(
            "the operator-side Section surface (rail sections, and the section "
            "tools attached to a chief_of_staff seat)",
            "the short label 'Grouping' used for a Section with no edges",
        ),
        contested=(),
        surfaces=(
            "swarm.core.cos_topology:SectionStore",
            "swarm.core.cos_topology:section_id_for_agent",
            "swarm.core.cos_topology:attach_topology_tools",
        ),
        legacy_modules=("cos_topology",),
        lifetime="durable",
    ),
    Grouping(
        id="concurrent_group",
        name="Concurrent group",
        relation="concurrent",
        relation_sentence=(
            "Members relate by simultaneity: every member answers the same send at "
            "once and all of the replies land in one transcript as one turn. "
            "Member order means nothing, because execute_roster gathers the "
            "members rather than walking them."
        ),
        absorbs=(
            "'Group chat' -- the pre-#1881 name for a thread several seats answer "
            "at once",
            "the roster stored with sequential off, which fans its members out",
        ),
        contested=(SHARED_GROUP_DISPLAY_WORD,),
        surfaces=(
            "swarm.core.team_rosters:normalize_sequential",
            "swarm.core.team_roster_executor:execute_roster",
            "swarm.core.team_roster_executor:team_send_fans_out",
        ),
        legacy_modules=("team_rosters", "team_roster_executor", "team_run_receipt"),
        lifetime="durable",
    ),
    Grouping(
        id="sequential_group",
        name="Sequential group",
        relation="sequential",
        relation_sentence=(
            "Members relate by direction and order: one member hands off to the "
            "next and each reply is carried into the next member's prompt, in "
            "roster order. The order decides the result, so it is stored data "
            "rather than array position."
        ),
        absorbs=(
            "the glossary's 'Team (handoff members)' -- the roster named after "
            "the handoff channel that this relation is the whole of",
            "the roster stored with sequential on, which relays its members",
        ),
        contested=(SHARED_GROUP_DISPLAY_WORD,),
        surfaces=(
            "swarm.core.team_rosters:iter_normalized_rosters",
            "swarm.core.team_roster_executor:RosterRun",
        ),
        legacy_modules=("team_rosters", "team_roster_executor", "team_run_receipt"),
        lifetime="durable",
    ),
    Grouping(
        id="nested_group",
        name="Nested group",
        relation="none",
        relation_sentence=(
            "A member of a Nested group is itself a group: the parent addresses "
            "the child as one member -- send-to-all on the child's direct "
            "members -- and grandchildren are not automatic targets. Membership "
            "is containment, so the relation between the parent's members is "
            "still none; what exists is a parent-to-child edge."
        ),
        absorbs=(
            "teams-of-teams -- the 'child team' / 'parent team' wording in "
            "team_isolation.py and docs/TEAM_ISOLATION.md",
            "the roster member slot stored as kind=team plus a team_id",
        ),
        contested=(),
        surfaces=(
            "swarm.core.team_isolation:teams_containing",
            "swarm.core.team_isolation:IsolationDecision",
        ),
        legacy_modules=("team_isolation",),
        lifetime="durable",
    ),
    Grouping(
        id="remote_host",
        name="Remote host",
        relation=None,
        relation_sentence=(
            "A remote host is where one seat runs, not a set of seats: there is "
            "no relation between its members because there are no members to "
            "relate. It is a property carried on a grouping's member row "
            "(kind=remote), not a category beside a grouping."
        ),
        absorbs=(
            "remote_teams' 'Remote {framework} agent team' display copy, which "
            "named a host as a group of agents",
            "the module name, config block key and error strings that spell "
            "'remote_teams', which are imported and stored and stay put",
        ),
        contested=(),
        surfaces=(
            "swarm.core.remote_teams:FRAMEWORKS",
            "swarm.core.remote_teams:normalize_framework",
        ),
        legacy_modules=("remote_teams",),
        lifetime="none",
    ),
    Grouping(
        id="profile_alias",
        name="Profile",
        relation=None,
        relation_sentence=(
            "A profile alias is one seat's model profile under a second name: "
            "it has exactly one member, so no relation between members exists "
            "and no scheduling, ordering or isolation question can arise. The "
            "glossary already resolved this surface to 'Profile'; the operator "
            "UI was still rendering it as a Group."
        ),
        absorbs=(
            "the Django /teams/ + /v1/teams/ LLM-profile alias registry, whose "
            "route names stay for compatibility",
            "rigLabels' RIG / RIGS display term, which the alias sheet used and "
            "which named nothing that groups",
        ),
        contested=(SHARED_GROUP_DISPLAY_WORD,),
        surfaces=(
            "swarm.blueprints.dynamic_team.blueprint_dynamic_team:DynamicTeamBlueprint",
        ),
        legacy_modules=(),
        lifetime="none",
    ),
    Grouping(
        id="member_palette",
        name="Member palette",
        relation=None,
        relation_sentence=(
            "The palette is the list of seats that *could* join a grouping: "
            "listing a seat establishes no membership and no relation, so it is "
            "a catalog rather than a grouping. It is the source a grouping is "
            "built from, not a grouping."
        ),
        absorbs=(
            "'team agents' as a palette -- team_agents.list_team_agents and the "
            "/v1/team-agents/ route, which keep their names",
        ),
        contested=(),
        surfaces=(
            "swarm.core.team_agents:list_team_agents",
            "swarm.core.team_agents:list_blueprint_ids",
        ),
        legacy_modules=("team_agents",),
        lifetime="none",
    ),
    Grouping(
        id="delegated_task",
        name="Delegated task",
        relation=None,
        relation_sentence=(
            "A delegated task is one unit of work handed to one seat, with a "
            "completion card and an open-in-host action: it groups nothing, and "
            "the word 'teammate' implied a grouping the task does not carry."
        ),
        absorbs=(
            "'teammate task' -- teammate_task.py's card type and title, whose "
            "persisted type string stays 'teammate_task'",
        ),
        contested=(),
        surfaces=(
            "swarm.core.teammate_task:build_teammate_task",
            "swarm.core.teammate_task:persist_teammate_task_message",
        ),
        legacy_modules=("teammate_task",),
        lifetime="none",
    ),
    Grouping(
        id="delegation_brief",
        name="Delegation brief",
        relation=None,
        relation_sentence=(
            "A delegation brief is written guidance scoped to one grouping and "
            "delivered to one member of it: the same seat id can hold a "
            "different brief per grouping, which is scoping, not grouping."
        ),
        absorbs=(
            "the 'team-scoped Chief of Staff brief' in team_cos.py, which reads "
            "as a team rather than as one member's instructions",
        ),
        contested=(),
        surfaces=(
            "swarm.core.team_cos:cos_brief_for_member",
            "swarm.core.team_cos:resolve_chief_of_staff",
        ),
        legacy_modules=("team_cos",),
        lifetime="none",
    ),
    Grouping(
        id="cross_group_consult",
        name="Cross-group consult",
        relation=None,
        relation_sentence=(
            "Consulting addresses another grouping as a single respondent, which "
            "creates no membership: the consulted grouping's members are not "
            "the caller's, and isolation is re-checked at invoke time rather "
            "than being a relation between the two sets."
        ),
        absorbs=(
            "'cross-team consult' in team_consult.py -- a channel between two "
            "groupings, not a third kind of grouping",
        ),
        contested=(),
        surfaces=(
            "swarm.core.team_consult:build_cross_team_tools",
            "swarm.core.team_consult:consultable_team_ids",
        ),
        legacy_modules=("team_consult",),
        lifetime="none",
    ),
)

#: Every declared id, in taxonomy order. A closed list on purpose: adding a
#: grouping is a reviewed edit to this module, not an incidental extra key.
GROUPING_IDS: tuple[str, ...] = tuple(g.id for g in GROUPINGS)

_BY_ID: Mapping[str, Grouping] = {g.id: g for g in GROUPINGS}


def grouping(grouping_id: str) -> Grouping:
    """The grouping with this id.

    Raises ``KeyError`` rather than returning a default. A caller that guessed
    an id would otherwise get a plausible grouping that answers for a different
    one, which is the ambiguity this module exists to remove.
    """
    return _BY_ID[grouping_id]


def groupings_with_relation(relation: GroupingRelation) -> tuple[Grouping, ...]:
    """Every grouping whose members relate by ``relation``, in taxonomy order."""
    return tuple(g for g in GROUPINGS if g.relation == relation)


def relation_for_roster(roster: Mapping[str, Any] | None) -> GroupingRelation:
    """The relation a stored roster will actually be executed with.

    Reads the same ``sequential`` flag, with the same coercion, as
    ``team_rosters.py`` and ``team_roster_executor.execute_roster``. Absent,
    empty, ``None``, ``"false"`` and ``0`` all mean off, so a roster written
    before the flag existed keeps fanning out -- naming it anything else would
    relabel a working grouping.

    This is the anti-type-switch: the caller hands over the data and gets the
    behaviour's name back. Nothing here can be overridden by a label.
    """
    if not isinstance(roster, Mapping):
        return "concurrent"
    return (
        "sequential" if normalize_sequential(roster.get("sequential")) else "concurrent"
    )


def relation_orders_members(relation: GroupingRelation) -> bool:
    """Whether member order changes the result for this relation.

    True only for ``sequential``. A Section has no members to order, and a
    concurrent group's members are gathered, so their array position is never
    read -- offering an order control there would be a lie about the thing.
    """
    return relation == "sequential"


def relation_has_edges(relation: GroupingRelation) -> bool:
    """Whether this relation draws arrows between members.

    Only ``sequential``. ``handoff`` and ``as_tool`` map to
    ``delegates_to`` / ``collaborates_with`` in ``rig_topology.py``, and both
    only exist on a relay.
    """
    return relation == "sequential"


def is_sequential(roster: Mapping[str, Any] | None) -> bool:
    """Whether ``roster`` runs one member at a time and relays each reply."""
    return relation_for_roster(roster) == "sequential"
