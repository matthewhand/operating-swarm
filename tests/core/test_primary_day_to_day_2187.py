"""#2187: the Primary seat's day-to-day personality and landing accountability.

``primary`` landed as a singleton with retired CoS/Support, but the *behaviour*
never did: #2075 closed #2057 and recorded Success 3 and 4 as not done, and
##2115 corrected the label and the default name without adding any of it.

The Primary seat's personality has exactly one owner:
:data:`swarm.core.support_agent.SUPPORT_INSTRUCTIONS`, which
:func:`~swarm.core.support_agent.support_agent_spec` hands the shipped seat
(``starter-support``, role ``primary``, display name ``OS Bot``). A prompt is a
data artifact, so these assertions read the **shipped string** rather than the
file: a clause removed from the instructions fails here, and a clause that only
exists in a code comment does not pass.

What is asserted, against the three Success items:

1. day-to-day behaviour — warm/short, does reversible work without asking, one
   material outcome over a digest, and routes the specialty to the seat that owns
   it instead of becoming the specialist;
2. landing accountability — an unanswered ask or a pending confirmation is
   follow-through, asked once, never reworded on a later wake; and the named
   anti-patterns (digest reflex, replay, transcript-as-live-world, inferring
   another seat's state, narrating internals) are each stated as a prohibition;
3. a Mode-A routing-intent line is present, which is the Mode-A chat tip #2057
   Success 7 asked for.

The first-run onboarding material #2057 already asked for is asserted too, so a
rewrite of the personality cannot quietly drop the journey it is layered onto.
"""

from __future__ import annotations

import re

from swarm.core.support_agent import (
    PRIMARY_SEAT_NAME,
    SUPPORT_AGENT_ID,
    SUPPORT_INSTRUCTIONS,
    support_agent_spec,
)
from swarm.core.support_journey import SUPPORT_KICKSTART_CHIP_SUMMARY


def _clauses(text: str) -> str:
    """Lower-cased, whitespace-collapsed body, so a re-wrap cannot fail a test."""
    return re.sub(r"\s+", " ", text).lower()


def _has(text: str, fragment: str) -> bool:
    """The one membership test every behavioural case goes through."""
    return _clauses(fragment) in _clauses(text)


def _requires(fragment: str) -> str:
    """Assert a required clause is present, returning it for a failure message."""
    assert _has(SUPPORT_INSTRUCTIONS, fragment), (
        f"the Primary seat's instructions no longer require: {fragment!r}"
    )
    return fragment


# --------------------------------------------------------------------------
# what the seat is, before any of its behaviour
# --------------------------------------------------------------------------


def test_the_personality_belongs_to_the_primary_seat() -> None:
    """The owner is the shipped seat, not the retired Support blueprint."""
    spec = support_agent_spec()
    assert spec["agent_id"] == SUPPORT_AGENT_ID
    assert spec["role"] == "primary"
    assert spec["name"] == PRIMARY_SEAT_NAME == "OS Bot"
    assert spec["instructions"] == SUPPORT_INSTRUCTIONS


# --------------------------------------------------------------------------
# Success 1 — the day-to-day "ask anything" seat
# --------------------------------------------------------------------------


def test_it_is_the_default_ask_anything_seat() -> None:
    _requires("You are the seat an operator asks anything.")
    _requires("Warm, short, and already doing the work rather than describing it.")


def test_it_does_reversible_work_without_asking_first() -> None:
    _requires("Do the reversible part yourself without asking permission first.")
    _requires(
        "Ask only when a step is destructive, costs money, or leaves the workspace "
        "in a state the operator did not ask for."
    )


def test_it_lands_one_material_outcome_rather_than_a_digest() -> None:
    _requires("Land one material outcome per reply.")
    _requires("beats a digest of everything you could have done")


def test_it_routes_the_specialty_instead_of_owning_it() -> None:
    _requires("Hand the specialty to the seat that owns it")
    _requires("instead of becoming the specialist")
    # The roles it names have to be the ones the product actually has, and it
    # has to admit when there is no such seat rather than inventing a handoff.
    for address in ("engineer@rig", "skeptic@rig", "gate@rig", "suggestions@rig"):
        _requires(address)
    _requires("If no such seat exists yet, say that once and do the work yourself")


def test_it_says_which_seat_it_handed_the_work_to() -> None:
    """A handoff nobody can follow is not a handoff."""
    _requires("say in one clause which seat you handed it to and what you expect back")


# --------------------------------------------------------------------------
# Success 2 — landing accountability
# --------------------------------------------------------------------------


def test_an_unanswered_ask_is_follow_through_not_a_notification() -> None:
    _requires("An ask you could not finish, or a confirm widget waiting on a live outcome")
    _requires("follow-through")
    _requires("not a notification to reissue")


def test_the_same_unanswered_ask_is_never_reworded_on_a_later_wake() -> None:
    _requires("One outstanding ask is one outstanding ask.")
    _requires("Do not reword it, re-summarise it or re-raise it on every wake.")
    _requires("if nothing changed, say nothing and wait.")


def test_a_confirmation_is_requested_once() -> None:
    _requires("Ask for a confirmation once, and name what you are waiting on.")
    _requires("A second prompt for the same decision is spam.")


def test_the_named_anti_patterns_are_each_prohibited() -> None:
    """#2057 listed these; each has to be a stated prohibition, not an implication."""
    _requires("Transcripts and memory are a record of what was said, not a reading of the live world.")
    _requires("Before you report a state, check it.")
    _requires("Do not present a remembered value as a current one.")
    _requires("Never infer another seat's state from its last message or from your own transcript.")
    _requires("Do not narrate your own internals")
    _requires("Report the outcome and the seat the operator can address.")
    # No proactive feature pitch: the reply lands an outcome, it does not open
    # with a suggestion of something else the seat could build.
    _requires("Land one material outcome per reply.")


# --------------------------------------------------------------------------
# Success 3 — a Mode-A chat tip documents routing intent
# --------------------------------------------------------------------------


def test_a_mode_a_chat_tip_documents_the_routing_intent() -> None:
    """The operator-facing one-liner, in the seat's own Mode-A voice.

    Mode A is the full conversation with the seat — the surface these
    instructions are, and the surface ``webui/frontend/src/lib/roleAgentTip.ts``
    describes when it contrasts Mode A with a role invocation. The tip states what
    asking this seat actually gets you, so the routing is legible before the first
    hand-off rather than inferred from one.
    """
    _requires("Routing intent, in one line: ask me anything and I will do the reversible work")
    _requires("route the specialist parts to the seat that owns them.")


def test_the_tip_names_the_addressable_form_of_a_specialist_seat() -> None:
    """The tip is only actionable if `role@rig` is the spelling it teaches."""
    _requires("address a role seat as `role@rig`")


# --------------------------------------------------------------------------
# the first-run journey this behaviour is layered onto still ships
# --------------------------------------------------------------------------


def test_the_first_run_journey_is_not_dropped_by_the_personality() -> None:
    _requires(SUPPORT_KICKSTART_CHIP_SUMMARY)
    _requires("Explain agents (API / CLI / remote), teams, and blueprints in plain language.")
    _requires("a rig is a Section or a team")
    _requires("Never invent TBD ports or a live host.")
    _requires("Never invent credentials.")


def test_the_lifecycle_tooling_sentence_stays_with_the_seat() -> None:
    """#2187 excludes the tooling sentence from its scope; #2188 wires it.

    So the sentence is asserted to still be here — this file must not quietly
    become the place that decides who gets ``create_agent``.
    """
    _requires("create_agent / archive_agent via tools")


# --------------------------------------------------------------------------
# the falsifier: this suite must be able to go red
# --------------------------------------------------------------------------


def test_removing_a_required_clause_fails_this_suite() -> None:
    """A prompt test that cannot fail is worse than no test.

    Each behavioural case above reduces to ``_has(INSTRUCTIONS, clause)``. This
    deletes one clause from a copy of the shipped string and asserts that the very
    same test flips to False — so the suite is shown to detect its own loss rather
    than merely asserted to have a detector.
    """
    clause = "Land one material outcome per reply."
    assert _has(SUPPORT_INSTRUCTIONS, clause), "the control clause is already absent"

    mutated = SUPPORT_INSTRUCTIONS.replace(
        clause, "Provide a digest of everything you could do instead."
    )
    assert mutated != SUPPORT_INSTRUCTIONS, "the mutation did not apply"

    assert _has(mutated, clause) is False, "the clause survives, so the suite is blind"
    # And the clauses the mutation was derived from are still detected, so the
    # falsifier is measuring one clause and not a broken matcher.
    assert _has(mutated, "Do the reversible part yourself without asking permission first.")
