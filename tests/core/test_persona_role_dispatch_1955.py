"""Role dispatch, end to end for the other two roles: ``skeptic`` and ``engineer``.

:mod:`swarm.core.gate_dispatch` pins the whole loop for ``gate``. These tests
pin it for the pair, using the same injected-roster shape so the two are
directly comparable and the same properties are asserted of both:

* a caller seat's rig is found, and ``engineer@rig`` / ``skeptic@rig`` resolve to
  one seat each,
* both personas receive the task and the output in their context — ADR-010
  **mode B**, caller context plus the thing being judged, never the persona's
  private configure thread,
* the skeptic finishes via ``submit_skeptic_verdict`` and the payload is
  **applied** to the engineer's work, not merely recorded,
* a rig with no skeptic is a fail-closed escalation, because a review that
  cannot happen is not the same as no review being needed,
* an ambiguous skeptic refuses to guess, and an ambiguous engineer too,
* a skeptic that is consulted but never answers fails closed.

The persona layer is the consumer under test here; ``rig_addresses`` and
``gate_dispatch`` are fixtures and are pinned by their own suites. What is new in
these tests is that a *persona* verdict reaches the engineer's work.

Hermetic: injected rosters/sections and in-memory seat doubles. No disk, no
Django, no live model.
"""

from __future__ import annotations


import pytest

from swarm.core.agent_roles import ROLE_ENGINEER, ROLE_SKEPTIC
from swarm.core.classifier_verdict import parse_skeptic_tool_args, submit_skeptic_verdict
from swarm.core.persona_dispatch import (
    DEFAULT_REVIEW_RETRIES,
    ERROR_AMBIGUOUS_ROLE,
    ERROR_NO_ENGINEER,
    ERROR_NO_RIG,
    ERROR_NO_SKEPTIC,
    PAIR_ESCALATED,
    PAIR_RELEASED,
    personas,
    resolve_persona,
)
from swarm.core.persona_tools import read_only_tool_names
from swarm.core.rig_addresses import ERROR_UNKNOWN_ROLE, RIG_KIND_DYNAMIC

RIG = "factory"

# --- fixtures ---------------------------------------------------------------

#: A rig with exactly one engineer and one skeptic. ``gate`` rides along so the
#: same roster can be used against gate_dispatch and the precedence compared.
ROSTERS = {
    RIG: {
        "id": RIG,
        "name": "Factory",
        "blueprint_id": "factory-rsi",
        "members": [
            {"id": "gate", "kind": "api", "role": "gate"},
            {"id": "impl", "kind": "api", "role": ROLE_ENGINEER},
            {"id": "rev", "kind": "api", "role": ROLE_SKEPTIC},
        ],
        "wires": {"handoff": True, "as_tool": True},
    },
    #: No skeptic in this rig. A review cannot happen here.
    "noskeptic": {
        "id": "noskeptic",
        "name": "NoSkeptic",
        "blueprint_id": "noskeptic-bp",
        "members": [
            {"id": "solo_impl", "kind": "api", "role": ROLE_ENGINEER},
        ],
        "wires": {"handoff": True, "as_tool": True},
    },
    #: Two skeptics in one rig. Picking one is the operator's call.
    "twoskeptics": {
        "id": "twoskeptics",
        "name": "TwoSkeptics",
        "blueprint_id": "twoskeptics-bp",
        "members": [
            {"id": "ed", "kind": "api", "role": ROLE_ENGINEER},
            {"id": "rev_a", "kind": "api", "role": ROLE_SKEPTIC},
            {"id": "rev_b", "kind": "api", "role": "tool_gate"},
        ],
        "wires": {"handoff": True, "as_tool": True},
    },
    #: Two engineers in one rig.
    "twoengineers": {
        "id": "twoengineers",
        "name": "TwoEngineers",
        "blueprint_id": "twoengineers-bp",
        "members": [
            {"id": "ed_a", "kind": "api", "role": ROLE_ENGINEER},
            {"id": "ed_b", "kind": "api", "role": "engineer"},
            {"id": "rev", "kind": "api", "role": ROLE_SKEPTIC},
        ],
        "wires": {"handoff": True, "as_tool": True},
    },
    #: A default-role seat: the caller, with no persona of its own.
    "plain": {
        "id": "plain",
        "name": "Plain",
        "blueprint_id": "plain-bp",
        "members": [
            {"id": "caller", "kind": "api", "role": "default"},
            {"id": "impl", "kind": "api", "role": ROLE_ENGINEER},
            {"id": "rev", "kind": "api", "role": ROLE_SKEPTIC},
        ],
        "wires": {"handoff": True, "as_tool": True},
    },
    #: A rig with nothing in it but a default seat.
    "loner": {
        "id": "loner",
        "name": "Loner",
        "blueprint_id": "loner-bp",
        "members": [{"id": "loner", "kind": "api", "role": "default"}],
        "wires": {"handoff": True, "as_tool": True},
    },
}

#: A Section is the rig; membership says who is in it and the **seat rows** say
#: what role each member has, because the section store records membership but
#: not roles. Both halves are needed, which is why the catalog prefers a
#: seat-row view when it is looking for roles.
SECTIONS = {
    "schema": 1,
    "sections": [{"id": "sec_local", "name": "local"}],
    "membership": {
        "dev_s": "sec_local",
        "impl_s": "sec_local",
        "rev_s": "sec_local",
    },
}

SECTION_SEATS = [
    {"id": "dev_s", "name": "dev_s", "role": "default"},
    {"id": "impl_s", "name": "impl_s", "role": ROLE_ENGINEER},
    {"id": "rev_s", "name": "rev_s", "role": ROLE_SKEPTIC},
]

#: A tool catalogue with reads and writes. A skeptic granted a write is not a
#: skeptic, so the shape here is the point.
CATALOGUE = [
    "read_file",
    "list_dir",
    "search_repo",
    "write_file",
    "delete_path",
    "run_shell",
]


def address(role: str, rig_name: str = "Factory") -> str:
    """The address as ``rig_addresses`` renders it: by the rig's *name*.

    Spelled out rather than built from the roster id so a change in which token
    the address uses shows up here as a failing assertion instead of a silently
    different string.
    """
    return f"{role}@{rig_name}"


class SeatDouble:
    """A persona seat that records what it was asked and answers deliberately.

    Mirrors what :func:`swarm.core.classifier_verdict._default_turn` invokes:
    ``classify(message)``. It goes through the real
    :func:`swarm.core.classifier_verdict.submit_skeptic_verdict` and reports the
    payload the classifier would, so the test is exercising the same
    structured-verdict contract the runtime does rather than a hand-built dict.

    ``verdict=None`` means it never calls the verdict tool — the
    persona-that-cannot-state-its-verdict case.
    """

    def __init__(self, ident: str, *, verdict: str | None = "pass", reason: str = ""):
        self.id = ident
        self.name = ident
        self.verdict = verdict
        self.reason = reason
        self.seen: list[str] = []
        self.tools: list[object] = []

    def classify(self, message: str) -> dict:
        self.seen.append(message)
        if self.verdict is None:
            # Prose only. No verdict tool call, so the runtime's nudge-then-
            # fail-closed path owns the outcome; the pair must inherit it.
            return {"failed_closed": True, "verdict": "fail", "reason": ""}
        submit_skeptic_verdict(verdict=self.verdict, reason=self.reason)
        # What run_classifier_until_verdict hands back after a verdict tool call.
        return parse_skeptic_tool_args(verdict=self.verdict, reason=self.reason)


def seats(*ids: str, **kwargs) -> dict[str, SeatDouble]:
    return {ident: SeatDouble(ident, **kwargs) for ident in ids}


@pytest.fixture(autouse=True)
def fresh_pairs(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_PERSONA_PAIRS_DIR", str(tmp_path / "pairs"))
    from swarm.core import persona_dispatch as pd

    pd._reset_dispatcher()
    yield
    pd._reset_dispatcher()


def pair_for(dispatcher, caller, seat_map, **kwargs):
    """Resolve one pair, stage the engineer's work, and return the review callable.

    The review callable is returned unrun so a test can decide when the skeptic
    speaks — a test that wanted a verdict recorded before the engineer even
    finished would be measuring nothing.
    """
    dispatch = dispatcher.resolve(
        caller, seats=seat_map, rosters=ROSTERS, sections=SECTIONS, catalogue=CATALOGUE, **kwargs
    )
    record = dispatcher.stage("ship the change", dispatch=dispatch)
    record = dispatcher.stage_output(record.handle, "wrote the file and shipped it")
    skeptic = seat_map.get(dispatch.skeptic.seat_id)
    review = (
        (lambda prompt, staged: skeptic.classify(f"{prompt}\n\n{staged}"))
        if skeptic is not None
        else (lambda prompt, staged: None)
    )
    return dispatch, record, review


# --- the loop ----------------------------------------------------------------


def test_both_personas_resolve_from_the_callers_rig():
    """`role@rig` gets its first consumer, and it is the orchestrator."""
    dispatch = resolve_persona(
        "impl", ROLE_ENGINEER, seats=seats("impl", "rev"), rosters=ROSTERS
    )
    assert dispatch.resolved is True
    assert dispatch.address == address(ROLE_ENGINEER)
    assert dispatch.seat_id == "impl"
    assert dispatch.rig_kind == "static"

    skeptic = resolve_persona(
        "impl", ROLE_SKEPTIC, seats=seats("impl", "rev"), rosters=ROSTERS
    )
    assert skeptic.resolved is True
    assert skeptic.address == address(ROLE_SKEPTIC)
    assert skeptic.seat_id == "rev"


def test_a_default_role_caller_dispatches_to_its_rigs_pair():
    """The caller needs no role of its own to dispatch."""
    dispatcher = personas()
    seat_map = seats("impl", "rev")
    dispatch = dispatcher.resolve(
        "caller", seats=seat_map, rosters=ROSTERS, sections=SECTIONS, catalogue=CATALOGUE
    )
    assert dispatch.dispatchable is True
    assert dispatch.engineer.seat_id == "impl"
    assert dispatch.skeptic.seat_id == "rev"


def test_a_section_rig_resolves_both_personas_from_seat_rows():
    """Dynamic rigs carry roles on the seat rows, so the catalog must read them."""
    dispatch = resolve_persona(
        "dev_s", ROLE_ENGINEER, seats=SECTION_SEATS, sections=SECTIONS
    )
    assert dispatch.resolved is True
    assert dispatch.rig_kind == RIG_KIND_DYNAMIC
    skeptic = resolve_persona("dev_s", ROLE_SKEPTIC, seats=SECTION_SEATS, sections=SECTIONS)
    assert skeptic.resolved is True
    assert skeptic.seat_id == "rev_s"


def test_the_skeptic_receives_the_task_and_the_engineers_output():
    """ADR-010 mode B: caller context plus the thing being judged.

    The skeptic sees the original prompt and the staged output in one context,
    which is what makes its verdict about *this* work rather than about a
    configure thread.
    """
    dispatcher = personas()
    seat_map = seats("impl", "rev", verdict="fail", reason="shipped on a Friday")
    _, record, review = pair_for(dispatcher, "impl", seat_map)
    dispatcher.review_pair(record.handle, review)

    assert seat_map["rev"].seen, "the skeptic was never asked anything"
    context = seat_map["rev"].seen[-1]
    assert "ship the change" in context, "the skeptic never saw the original task"
    assert "wrote the file and shipped it" in context, (
        "the skeptic never saw the work it was reviewing"
    )


def test_a_pass_releases_the_engineers_work():
    """The happy path, and the only path that delivers."""
    dispatcher = personas()
    seat_map = seats("impl", "rev", verdict="pass")
    _, record, review = pair_for(dispatcher, "impl", seat_map)
    record = dispatcher.review_pair(record.handle, review)

    assert record.status == PAIR_RELEASED
    assert record.verdict == "pass"
    assert dispatcher.release(record.handle) == "wrote the file and shipped it"


def test_a_fail_withholds_the_engineers_work_and_hands_the_findings_back():
    """The disagreement is the product. It has to cost the engineer something."""
    dispatcher = personas()
    seat_map = seats("impl", "rev", verdict="fail", reason="no tests were added")
    _, record, review = pair_for(dispatcher, "impl", seat_map)
    record = dispatcher.review_pair(record.handle, review)

    assert record.status != PAIR_RELEASED
    assert dispatcher.release(record.handle) is None, (
        "the engineer's work was delivered despite a failing skeptic"
    )
    assert "no tests were added" in "\n".join(record.findings)

    # The engineer is the one receiving it.
    received: list[str] = []
    record = dispatcher.retry(record.handle, lambda prompt: received.append(prompt) or "v2")
    assert "no tests were added" in received[0]
    assert record.staged == "v2"
    assert record.releasable is False


def test_a_skeptic_that_never_answers_fails_closed_and_releases_nothing():
    """A persona that cannot state its verdict is not a persona (REQ-108).

    Driven to the retry ceiling rather than asserted on the first failure: an
    unanswered skeptic fails closed the same way a failing one does, so the pair
    escalates once it has spent its budget. Releasing on any of those rounds
    would be the defect, so each round is checked.
    """
    dispatcher = personas()
    seat_map = seats("impl", "rev", verdict=None)
    _, record, review = pair_for(dispatcher, "impl", seat_map)

    for round_number in range(DEFAULT_REVIEW_RETRIES):
        record = dispatcher.review_pair(record.handle, review)
        assert record.releasable is False, (
            f"round {round_number + 1}: an unanswered skeptic released the work"
        )
        assert dispatcher.release(record.handle) is None
        if record.status != PAIR_ESCALATED:
            dispatcher.stage_output(record.handle, f"attempt {round_number + 2}")

    assert record.status == PAIR_ESCALATED, (
        "an unanswered skeptic should exhaust the retry ceiling and escalate, "
        "not quietly return the work"
    )
    assert record.verdict == "", (
        "a skeptic that never called its verdict tool must not have a verdict "
        "recorded against it — that is a guessed pass, and a guessed pass here "
        "would be a released work order"
    )


def test_a_rig_with_no_skeptic_escalates_and_releases_nothing():
    """A review that cannot happen is not the same as no review being needed."""
    dispatcher = personas()
    seat_map = seats("solo_impl")
    dispatch = dispatcher.resolve(
        "solo_impl", seats=seat_map, rosters=ROSTERS, sections=SECTIONS, catalogue=CATALOGUE
    )

    assert dispatch.engineer.resolved is True
    assert dispatch.skeptic.error == ERROR_NO_SKEPTIC
    assert dispatch.skeptic.absent is True
    assert dispatch.skeptic.expected is True
    assert dispatch.dispatchable is False

    record = dispatcher.stage("ship the change", dispatch=dispatch)
    record = dispatcher.stage_output(record.handle, "wrote the file")
    record = dispatcher.review_pair(record.handle, lambda prompt, staged: None)
    assert record.status == PAIR_ESCALATED
    assert dispatcher.release(record.handle) is None


def test_a_rig_with_no_engineer_does_not_dispatch():
    """Nothing was dispatched, so nothing is withheld. Distinct from the above."""
    dispatcher = personas()
    seat_map = seats("loner")
    dispatch = dispatcher.resolve(
        "loner", seats=seat_map, rosters=ROSTERS, sections=SECTIONS, catalogue=CATALOGUE
    )

    assert dispatch.engineer.error == ERROR_NO_ENGINEER
    assert dispatch.engineer.absent is True
    assert dispatch.engineer.expected is False, (
        "a rig with no engineer is not an escalation; OS simply did not dispatch"
    )
    assert dispatch.dispatchable is False


def test_two_skeptics_in_one_rig_refuse_to_guess():
    """Fixture integrity for the ambiguity case below.

    ``twoskeptics`` carries its second reviewer under the ``tool_gate`` alias,
    which normalises to ``gate`` — so that roster holds **one** skeptic, not two,
    and it must not be used to claim otherwise. Asserted rather than left
    implicit, because a roster that quietly stopped being ambiguous would turn
    the test below into a green test about nothing.
    """
    from swarm.core.agent_roles import normalize_agent_role

    roles = [member["role"] for member in ROSTERS["twoskeptics"]["members"]]
    skeptic_count = sum(1 for role in roles if normalize_agent_role(role) == ROLE_SKEPTIC)
    assert skeptic_count == 1, (
        f"the twoskeptics fixture holds {skeptic_count} skeptic seat(s) "
        f"(roles: {roles}); the ambiguity case builds its own roster instead"
    )

    dispatcher = personas()
    seat_map = seats("ed", "rev_a", "rev_b")
    dispatch = dispatcher.resolve(
        "ed", seats=seat_map, rosters=ROSTERS, sections=SECTIONS, catalogue=CATALOGUE
    )
    assert dispatch.skeptic.resolved is True, (
        "the fixture holds exactly one skeptic, so it must resolve"
    )
    assert dispatch.skeptic.seat_id == "rev_a"
    assert dispatch.skeptic.ambiguous is False
    assert dispatch.dispatchable is True, (
        "one engineer, one skeptic and a caller is dispatchable; if this fails, "
        "the roster fixture is wrong rather than the resolver"
    )


def test_two_skeptics_escalate_rather_than_being_picked_between():
    """The real ambiguity case, built from two genuine skeptic seats."""
    rosters = {
        "pair": {
            "id": "pair",
            "name": "Pair",
            "blueprint_id": "pair-bp",
            "members": [
                {"id": "ed", "kind": "api", "role": ROLE_ENGINEER},
                {"id": "rev_a", "kind": "api", "role": ROLE_SKEPTIC},
                {"id": "rev_b", "kind": "api", "role": "skeptic"},
            ],
            "wires": {"handoff": True, "as_tool": True},
        }
    }
    dispatcher = personas()
    seat_map = seats("ed", "rev_a", "rev_b")
    dispatch = dispatcher.resolve(
        "ed", seats=seat_map, rosters=rosters, sections=SECTIONS, catalogue=CATALOGUE
    )

    assert dispatch.skeptic.ambiguous is True
    assert dispatch.skeptic.error == ERROR_AMBIGUOUS_ROLE
    assert dispatch.dispatchable is False

    record = dispatcher.stage("ship the change", dispatch=dispatch)
    record = dispatcher.stage_output(record.handle, "wrote the file")
    # Even a *pass* from whichever reviewer would have been picked does not
    # release: there was no single reviewer to pass.
    record = dispatcher.review_pair(record.handle, lambda prompt, staged: {"verdict": "pass"})
    assert record.status == PAIR_ESCALATED
    assert dispatcher.release(record.handle) is None


def test_two_engineers_in_one_rig_refuse_to_guess():
    dispatcher = personas()
    seat_map = seats("ed_a", "ed_b", "rev")
    dispatch = dispatcher.resolve(
        "ed_a", seats=seat_map, rosters=ROSTERS, sections=SECTIONS, catalogue=CATALOGUE
    )
    assert dispatch.engineer.error == ERROR_AMBIGUOUS_ROLE
    assert dispatch.engineer.ambiguous is True
    assert dispatch.dispatchable is False


def test_a_skeptic_seat_with_no_invocable_handle_fails_closed():
    """Resolved but unreachable is still unresolved."""
    dispatcher = personas()
    dispatch = dispatcher.resolve(
        "impl", seats=seats("impl"), rosters=ROSTERS, sections=SECTIONS, catalogue=CATALOGUE
    )
    assert dispatch.skeptic.seat_id == "rev", "the skeptic should still have resolved"
    assert dispatch.skeptic.resolved is False, "no handle means no dispatch is possible"
    assert dispatch.skeptic.expected is True
    assert dispatch.dispatchable is False


def test_a_caller_in_no_rig_reports_that_rather_than_a_missing_persona():
    """The caller is not in a rig at all, which is a different answer.

    ``no_engineer`` means "this rig has no engineer, so OS did not dispatch".
    A seat that sits in no rig cannot say that — it has no rig to lack one, and
    claiming otherwise would report a fact about a rig that does not exist. So
    the rig address code is surfaced instead, verbatim.
    """
    seat_map = seats("impl", "rev")
    dispatch = resolve_persona(
        "stranger", ROLE_ENGINEER, seats=seat_map, rosters=ROSTERS, sections=SECTIONS
    )
    assert dispatch.resolved is False
    assert dispatch.rig is None
    assert dispatch.address == "", (
        "no rig was found, so no address should have been invented for one"
    )
    assert dispatch.error == ERROR_NO_RIG, (
        f"a caller in no rig reported {dispatch.error!r}; it has no rig to be "
        "missing an engineer from"
    )
    assert dispatch.expected is False, (
        "a seat that is in no rig is not an escalation — there was nothing to "
        "escalate, because OS never dispatched"
    )


def test_an_empty_caller_is_refused_rather_than_guessed():
    dispatch = resolve_persona("", ROLE_ENGINEER, seats={}, rosters=ROSTERS)
    assert dispatch.error == "empty_address"
    assert dispatch.resolved is False


def test_the_resolvers_unknown_role_code_is_not_rewritten():
    """`role@rig`'s four distinct codes survive this layer.

    The persona layer adds role-specific absent codes so it can say what the
    *dispatch* should do, but the resolver's own answer stays readable on
    ``upstream_error``. Both readings are true and neither replaces the other.
    """
    seat_map = seats("impl", "rev")
    found = resolve_persona("impl", ROLE_ENGINEER, seats=seat_map, rosters=ROSTERS)
    assert found.resolved is True
    assert found.error is None

    # A rig whose only non-default member is the engineer: asking it for a
    # skeptic is ``unknown_role`` to the resolver and ``no_skeptic`` to us.
    rosters = {
        "solo": {
            "id": "solo",
            "name": "Solo",
            "blueprint_id": "solo-bp",
            "members": [{"id": "impl", "kind": "api", "role": ROLE_ENGINEER}],
            "wires": {"handoff": True, "as_tool": True},
        }
    }
    absent = resolve_persona(
        "impl", ROLE_SKEPTIC, seats=seat_map, rosters=rosters, absent_error=ERROR_NO_SKEPTIC
    )
    assert absent.absent is True
    assert absent.upstream_error == ERROR_UNKNOWN_ROLE
    assert absent.error == ERROR_NO_SKEPTIC
    # The distinction the two codes draw: "no skeptic in this rig" is not
    # "no rig could be read".
    assert absent.upstream_error != absent.error


# --- narrowing, over a real roster -----------------------------------------


def test_the_resolved_pair_hands_the_skeptic_reads_only():
    """Over a catalogue with writes in it, the skeptic gets none of them."""
    dispatcher = personas()
    seat_map = seats("impl", "rev")
    dispatch = dispatcher.resolve(
        "impl", seats=seat_map, rosters=ROSTERS, sections=SECTIONS, catalogue=CATALOGUE
    )

    skeptic_tools = set(dispatch.skeptic_grant.granted)
    assert dispatch.narrowed is True
    for mutating in ("write_file", "delete_path", "run_shell"):
        assert mutating not in skeptic_tools, (
            f"the skeptic was granted {mutating!r} — a reviewer that can change "
            "the thing it reviews is not a reviewer"
        )
        assert mutating in dispatch.engineer_grant.granted

    # And the read set is real, not empty.
    assert "read_file" in skeptic_tools
    assert set(read_only_tool_names(CATALOGUE)) <= skeptic_tools


def test_the_pair_record_names_both_addresses_for_the_operator():
    """`role@rig` made it into a durable artifact, not just a log line."""
    dispatcher = personas()
    seat_map = seats("impl", "rev")
    dispatch, record, _ = pair_for(dispatcher, "impl", seat_map)

    assert record.engineer_address == address(ROLE_ENGINEER)
    assert record.skeptic_address == address(ROLE_SKEPTIC)
    assert record.engineer_id == "impl"
    assert record.skeptic_id == "rev"
    assert record.rig == "Factory"

    stored = dispatcher.store.load(record.handle)
    assert stored is not None, "the pair was not durable"
    assert stored.skeptic_address == address(ROLE_SKEPTIC)


def test_a_dispatcher_can_run_the_pair_end_to_end():
    """``dispatch`` wires resolve → stage → engineer → skeptic in one call."""
    dispatcher = personas()
    seat_map = seats("impl", "rev", verdict="fail", reason="reverted the migration")
    ran: list[str] = []

    def _engineer(prompt: str) -> str:
        ran.append(prompt)
        return "applied the migration"

    def _review(prompt: str, staged: str) -> dict:
        return seat_map["rev"].classify(f"{prompt}\n\n{staged}")

    record = dispatcher.dispatch(
        prompt="ship the migration",
        run_engineer=_engineer,
        review=_review,
        caller_seat="impl",
        seats=seat_map,
        rosters=ROSTERS,
        sections=SECTIONS,
        catalogue=CATALOGUE,
    )

    assert ran == ["ship the migration"]
    assert record.engineer_address == address(ROLE_ENGINEER)
    assert dispatcher.release(record.handle) is None, (
        "dispatch() returned a pair whose work it then released on a fail"
    )
    assert "reverted the migration" in "\n".join(record.findings)


def test_an_unknown_pair_handle_is_refused_rather_than_invented():
    dispatcher = personas()
    assert dispatcher.get("pdis_nope_nope_nope") is None
    assert dispatcher.release("pdis_nope_nope_nope") is None


def test_the_store_is_a_process_singleton_so_a_pair_outlives_its_turn():
    """A pair that dies with the turn has done nothing."""
    from swarm.core import persona_dispatch as pd

    first = pd.personas()
    second = pd.personas()
    assert first is second, (
        "a per-turn dispatcher would kill the pair record with the turn, which "
        "is the defect this module exists to remove"
    )
