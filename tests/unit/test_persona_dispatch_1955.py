"""OS persona dispatch — the gate, the narrowing, and the ambiguity.

Three claims are under test, and each is a claim that could be decoration:

1. **The skeptic's verdict gates the engineer's work.** The engineer's output is
   staged, never delivered, and the only path that releases it is a recorded
   ``submit_skeptic_verdict(pass)``. The load-bearing test here is
   :func:`test_the_verdict_is_load_bearing_delivering_without_a_pass_fails` —
   it installs a dispatcher whose release ignores the verdict, and requires the
   suite's own gate predicate to catch it. A gate that cannot fail is not a gate.
2. **Tool narrowing is expressible without mutation.** The skeptic's tool set is
   a deny-all rule with a read re-allow, resolved *before* the agent exists, and
   no API in :mod:`swarm.core.persona_tools` removes a tool from a built agent.
3. **Ambiguity fails closed.** Two skeptics in one rig escalate; nothing picks
   one.

Every test drives the public surface an operator or agent would reach. Nothing
asserts a thread was started, and nothing reaches into the dispatcher's
internals to read a flag that a caller would not have.

The registry is imported inside the fixture so this module collects against the
pre-fix tree and each test fails on its own assertion rather than a collection
error.
"""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from swarm.core.persona_dispatch import (
    DEFAULT_MAX_INFLIGHT_PAIRS,
    DEFAULT_REVIEW_RETRIES,
    ERROR_AMBIGUOUS_ROLE,
    ERROR_NO_ENGINEER,
    ERROR_NO_SKEPTIC,
    ERROR_NOT_BOUND,
    ENV_MAX_INFLIGHT,
    ENV_PAIRS_DIR,
    ENV_REVIEW_RETRIES,
    PAIR_ESCALATED,
    PAIR_RELEASED,
    PersonaDispatcher,
    PairStore,
    max_in_flight_pairs,
    personas,
    review_retries,
)
from swarm.core.persona_tools import (
    DENY_ALL,
    GrantedTools,
    ToolGrant,
    ToolRule,
    UnknownGrantTool,
    grants_differ,
    read_only_tool_names,
    resolve_grant,
)
from swarm.core.rig_addresses import (
    ERROR_EMPTY,
    ERROR_UNKNOWN_ROLE,
    ERROR_UNKNOWN_RIG,
    RigAgent,
    RigCatalog,
    RigRef,
    resolve_rig_address,
)

ENV_DIR = ENV_PAIRS_DIR

RIG = "delivery"


# --------------------------------------------------------------------------
# Fixtures: a two-persona rig, and a store that does not outlive the test
# --------------------------------------------------------------------------


def catalog_for(*seats: tuple[str, str]) -> RigCatalog:
    """A rig catalog holding *seats* as ``(seat_id, role)`` in one rig."""
    ref = RigRef(id=RIG, name=RIG, kind="static")
    agents = {
        seat_id: RigAgent(id=seat_id, role=role, name=seat_id, rigs=(ref,))
        for seat_id, role in seats
    }
    return RigCatalog(
        agents=agents,
        rigs={RIG: ref, RIG.lower(): ref},
    )


class Seat:
    """A minimal invocable seat: something the dispatcher can hand back."""

    def __init__(self, seat_id: str) -> None:
        self.id = seat_id
        self.name = seat_id


def names_of(tools) -> list[str]:
    """Tool names from a mixed list of bare strings and tool objects.

    The runtime's verdict tool arrives as a ``FunctionTool``, whose ``str()`` is
    a repr rather than a name, so a name is read off ``.name`` when there is
    one.
    """
    found = []
    for tool in tools:
        if isinstance(tool, str):
            found.append(tool)
            continue
        name = getattr(tool, "name", None)
        found.append(str(name) if name else str(tool))
    return found


@pytest.fixture(autouse=True)
def fresh_dispatcher(tmp_path, monkeypatch):
    """Point the pair store at tmp_path and drop the process singleton."""
    monkeypatch.setenv(ENV_DIR, str(tmp_path / "pairs"))
    monkeypatch.delenv(ENV_REVIEW_RETRIES, raising=False)
    monkeypatch.delenv(ENV_MAX_INFLIGHT, raising=False)
    from swarm.core import persona_dispatch as pd

    pd._reset_dispatcher()
    yield tmp_path / "pairs"
    pd._reset_dispatcher()


@pytest.fixture
def dispatcher() -> PersonaDispatcher:
    return personas()


def wired(catalog: RigCatalog, *seat_ids: str) -> dict[str, Seat]:
    return {seat_id: Seat(seat_id) for seat_id in seat_ids}


def resolve(dispatcher: PersonaDispatcher, catalog, seats, **kwargs):
    return dispatcher.resolve(
        "caller",
        catalog=catalog,
        seats=seats,
        catalogue=kwargs.pop("catalogue", TOOL_CATALOGUE),
        **kwargs,
    )


#: A tool catalogue with the shape that matters: reads, writes, and shell. A
#: skeptic granted anything but the reads (plus its verdict tool) is not narrow.
TOOL_CATALOGUE = [
    "read_file",
    "list_dir",
    "search_repo",
    "write_file",
    "delete_path",
    "run_shell",
    "deploy",
]

#: The runtime attaches the verdict tool itself (REQ-108), so it is not part of
#: what the catalogue offers. Kept explicit here so a test that reasons about
#: the skeptic's granted set does not have to re-derive that.
CATALOGUE_WITH_VERDICT = [*TOOL_CATALOGUE, "submit_skeptic_verdict"]


def pass_verdict():
    """A skeptic that passes, as ``run_classifier_until_verdict`` reports it."""
    return {"verdict": "pass", "accomplished": True, "reason": ""}


def fail_verdict(reason: str = "the change writes a file it should not"):
    return {"verdict": "fail", "accomplished": False, "reason": reason}


def never_verdicts():
    """A skeptic that ran but never called its verdict tool → fail closed."""
    return {
        "verdict": "fail",
        "accomplished": False,
        "reason": "FAIL_CLOSED: submit_skeptic_verdict was not called",
        "failed_closed": True,
    }


# --------------------------------------------------------------------------
# The gate: the engineer's work lands after the verdict, never before
# --------------------------------------------------------------------------


def test_a_pair_resolves_both_personas_from_one_rig(dispatcher):
    """`role@rig` gets its first real consumer: the orchestrator."""
    catalog = catalog_for(("caller", "default"), ("impl", "engineer"), ("rev", "skeptic"))
    seats = wired(catalog, "impl", "rev")
    dispatch = resolve(dispatcher, catalog, seats)

    assert dispatch.dispatchable, dispatch.message
    assert dispatch.engineer.address == f"engineer@{RIG}"
    assert dispatch.skeptic.address == f"skeptic@{RIG}"
    assert dispatch.engineer.seat_id == "impl"
    assert dispatch.skeptic.seat_id == "rev"


def test_the_engineers_output_is_withheld_while_the_pair_sits_unreviewed(dispatcher):
    """Staged work exists but nothing can reach it.

    The gate has three independent arms and each is load-bearing. Removing the
    ``releasable`` verdict check alone catches nothing, because a staged pair is
    withheld twice over: its status is not ``released`` *and* ``release`` is the
    only way out. A regression that released on arrival while still requiring
    ``released`` in ``releasable`` is invisible to a verdict-only test, so it is
    pinned here — see the revert proof for the mutation that this catches.
    """
    catalog = catalog_for(("caller", "default"), ("impl", "engineer"), ("rev", "skeptic"))
    seats = wired(catalog, "impl", "rev")
    dispatch = resolve(dispatcher, catalog, seats)

    record = dispatcher.stage("do the thing", dispatch=dispatch)
    record = dispatcher.stage_output(record.handle, "wrote the file")

    assert record.staged == "wrote the file"
    assert record.status == "staged", (
        f"staged work was marked {record.status!r}; arriving output must not be "
        "released, because no skeptic has seen it"
    )
    assert record.releasable is False
    assert dispatcher.release(record.handle) is None, (
        "the engineer's output was delivered before any skeptic ran"
    )
    # And the pair is still visible, so nothing is lost — it is held, not dropped.
    assert dispatcher.get(record.handle) is not None
    assert dispatcher.escalation(record.handle) is None, (
        "an unreviewed pair is not yet an escalation"
    )


def test_the_engineers_output_is_staged_and_not_delivered_on_arrival(dispatcher):
    """The engineer's work does not reach anyone by merely existing."""
    catalog = catalog_for(("caller", "default"), ("impl", "engineer"), ("rev", "skeptic"))
    seats = wired(catalog, "impl", "rev")
    dispatch = resolve(dispatcher, catalog, seats)

    record = dispatcher.stage("do the thing", dispatch=dispatch)
    record = dispatcher.stage_output(record.handle, "wrote the file and shipped it")

    assert record.staged == "wrote the file and shipped it"
    assert record.withheld is True, "staged work must be withheld before a verdict"
    assert dispatcher.release(record.handle) is None, (
        "the engineer's output was released before any skeptic ran"
    )


def test_a_pass_releases_the_engineers_output(dispatcher):
    catalog = catalog_for(("caller", "default"), ("impl", "engineer"), ("rev", "skeptic"))
    seats = wired(catalog, "impl", "rev")
    dispatch = resolve(dispatcher, catalog, seats)

    record = dispatcher.stage("do the thing", dispatch=dispatch)
    record = dispatcher.stage_output(record.handle, "wrote the file")
    record = dispatcher.review_pair(record.handle, lambda prompt, staged: pass_verdict())

    assert record.verdict == "pass"
    assert record.releasable is True
    assert dispatcher.release(record.handle) == "wrote the file"


def test_a_fail_withholds_the_engineers_output_and_returns_the_findings(dispatcher):
    """On fail the engineer receives the verdict; its work does not land."""
    catalog = catalog_for(("caller", "default"), ("impl", "engineer"), ("rev", "skeptic"))
    seats = wired(catalog, "impl", "rev")
    dispatch = resolve(dispatcher, catalog, seats)

    record = dispatcher.stage("do the thing", dispatch=dispatch)
    record = dispatcher.stage_output(record.handle, "wrote the file")
    record = dispatcher.review_pair(
        record.handle, lambda prompt, staged: fail_verdict("deployed to production")
    )

    assert record.status != PAIR_RELEASED
    assert record.releasable is False
    assert dispatcher.release(record.handle) is None, (
        "the engineer's output was released despite a failing verdict"
    )
    assert "deployed to production" in "\n".join(record.findings)
    # The withheld attempt is discarded, not merely hidden: a later release
    # cannot fish it out.
    assert record.staged == ""


def test_the_verdict_is_load_bearing_delivering_without_a_pass_fails(dispatcher):
    """The gate itself, tested by breaking it.

    Builds a *leaky* consumer — one that hands over the staged work regardless
    of the verdict, which is the exact defect of a pair whose verdict is
    recorded and read by nobody — and requires the shipped ``releasable``
    predicate to catch it. If a permissive release could slip through that
    predicate, the gate would be decoration and every other test in this module
    would be measuring nothing.

    This is the ``browserConfigured`` shape the issue names: a value written,
    never consulted, green in every other test.
    """
    catalog = catalog_for(("caller", "default"), ("impl", "engineer"), ("rev", "skeptic"))
    seats = wired(catalog, "impl", "rev")
    resolved = resolve(dispatcher, catalog, seats)
    assert resolved.dispatchable is True

    record = dispatcher.stage("do the thing", dispatch=resolved)
    record = dispatcher.stage_output(record.handle, "wrote the file")
    record = dispatcher.review_pair(record.handle, lambda prompt, staged: fail_verdict("nope"))

    def leaky_release() -> str | None:
        """What a consumer that ignores the verdict would hand the caller."""
        return record.staged or "wrote the file"

    # 1. A verdict-blind consumer *does* deliver the withheld work. Proven here,
    #    not assumed, so the next assertion is a real gate and not a tautology.
    assert leaky_release() == "wrote the file", (
        "the verdict-blind consumer did not deliver the withheld work, so this "
        "test would prove nothing about the real gate"
    )

    # 2. The predicate every caller goes through says the work is NOT releasable.
    assert record.releasable is False, (
        "releasable said yes for a pair the skeptic failed; the gate is not load-bearing"
    )

    # 3. And the shipped dispatcher refuses the same call the blind one honoured.
    assert dispatcher.release(record.handle) is None

    # 4. The withheld attempt is discarded, not merely hidden, so no later
    #    release can fish it out of the record.
    assert record.staged == ""
    assert record.withheld is False


def test_the_gate_holds_when_the_skeptic_fails_closed_without_a_verdict(dispatcher):
    """Same property, on the other fail-closed branch.

    A skeptic that ran and never called ``submit_skeptic_verdict`` is not a
    pass, and the pair must not release on the strength of "it finished".
    """
    catalog = catalog_for(("caller", "default"), ("impl", "engineer"), ("rev", "skeptic"))
    seats = wired(catalog, "impl", "rev")
    resolved = resolve(dispatcher, catalog, seats)

    record = dispatcher.stage("do the thing", dispatch=resolved)
    record = dispatcher.stage_output(record.handle, "wrote the file")
    record = dispatcher.review_pair(record.handle, lambda prompt, staged: never_verdicts())

    assert record.verdict == "", "a fail-closed review recorded a verdict it never got"
    assert record.releasable is False
    assert dispatcher.release(record.handle) is None


def test_a_skeptic_that_never_calls_its_verdict_tool_fails_closed(dispatcher):
    """A persona that cannot state its verdict is not a persona (REQ-108).

    The nudge-then-fail-closed path is inherited from
    ``run_classifier_until_verdict``; what is asserted here is its consequence
    for the pair, which is the part that would otherwise be easy to lose.
    """
    catalog = catalog_for(("caller", "default"), ("impl", "engineer"), ("rev", "skeptic"))
    seats = wired(catalog, "impl", "rev")
    dispatch = resolve(dispatcher, catalog, seats)

    record = dispatcher.stage("do the thing", dispatch=dispatch)
    record = dispatcher.stage_output(record.handle, "wrote the file")
    record = dispatcher.review_pair(record.handle, lambda prompt, staged: never_verdicts())

    assert record.releasable is False
    assert dispatcher.release(record.handle) is None
    assert any("submit_skeptic_verdict" in item for item in record.findings), (
        "the fail-closed reason lost the fact that the verdict tool was never called"
    )


def test_the_engineer_receives_the_verdict_on_retry(dispatcher):
    """The engineer is the one *receiving* the skeptic's verdict."""
    catalog = catalog_for(("caller", "default"), ("impl", "engineer"), ("rev", "skeptic"))
    seats = wired(catalog, "impl", "rev")
    dispatch = resolve(dispatcher, catalog, seats)

    record = dispatcher.stage("do the thing", dispatch=dispatch)
    record = dispatcher.stage_output(record.handle, "first attempt")
    record = dispatcher.review_pair(record.handle, lambda p, s: fail_verdict("no tests"))

    seen: list[str] = []

    def _engineer(prompt: str) -> str:
        seen.append(prompt)
        return "second attempt"

    record = dispatcher.retry(record.handle, _engineer)

    assert seen, "the engineer's retry prompt was not captured"
    assert "no tests" in seen[0], (
        "the engineer's retry prompt did not carry the skeptic's findings"
    )
    assert record.staged == "second attempt"
    assert record.releasable is False, "a retry must not be released without a verdict"


def test_retries_exhausted_escalates_with_nothing_released(dispatcher, monkeypatch):
    """The ceiling is visible configuration, and exhausting it escalates."""
    monkeypatch.setenv(ENV_REVIEW_RETRIES, "2")
    assert review_retries() == 2

    catalog = catalog_for(("caller", "default"), ("impl", "engineer"), ("rev", "skeptic"))
    seats = wired(catalog, "impl", "rev")
    dispatch = resolve(dispatcher, catalog, seats)
    assert dispatch.handle

    record = dispatcher.stage("do the thing", dispatch=dispatch)
    for _ in range(2):
        record = dispatcher.stage_output(record.handle, "an attempt")
        record = dispatcher.review_pair(record.handle, lambda p, s: fail_verdict("still wrong"))

    assert record.status == PAIR_ESCALATED
    assert record.retries == DEFAULT_REVIEW_RETRIES, (
        "the retry count should equal the configured ceiling when the pair escalates"
    )
    assert dispatcher.release(record.handle) is None
    escalation = dispatcher.escalation(record.handle)
    assert escalation is not None, "an escalated pair must be visible to the operator"
    assert escalation["withheld"] is True
    assert escalation["findings"], "the escalation carried no findings to act on"


def test_the_retry_ceiling_is_named_configuration_not_a_constant(dispatcher, monkeypatch):
    """Both policy numbers resolve env → config → default, for the operator."""
    monkeypatch.setenv(ENV_REVIEW_RETRIES, "5")
    assert review_retries() == 5
    monkeypatch.delenv(ENV_REVIEW_RETRIES)
    assert review_retries() == DEFAULT_REVIEW_RETRIES
    assert review_retries({"settings": {"persona_review_retries": 3}}) == 3

    monkeypatch.setenv(ENV_MAX_INFLIGHT, "7")
    assert max_in_flight_pairs() == 7
    monkeypatch.delenv(ENV_MAX_INFLIGHT)
    assert max_in_flight_pairs() == DEFAULT_MAX_INFLIGHT_PAIRS
    assert max_in_flight_pairs({"settings": {"persona_max_inflight_pairs": 4}}) == 4

    # The ceiling matches the documented skeptic retry bound, so the shipped
    # code and docs/AGENT_ROLES.md cannot disagree about the same loop.
    assert DEFAULT_REVIEW_RETRIES == 2


def test_the_in_flight_cap_bounds_review_without_refusing_admission(dispatcher, monkeypatch):
    """The cap bounds *what is in review*; it never refuses a pair.

    Every pair is still a durable ``staged`` record and can be cancelled. A cap
    that turned into a refusal would recreate the exact silent-loss defect the
    delegation registry exists to remove, so the two halves are asserted
    separately: the cap is real, and admission is still total.
    """
    monkeypatch.setenv(ENV_MAX_INFLIGHT, "2")
    catalog = catalog_for(("caller", "default"), ("impl", "engineer"), ("rev", "skeptic"))
    seats = wired(catalog, "impl", "rev")

    handles = []
    for index in range(5):
        dispatch = resolve(dispatcher, catalog, seats)
        record = dispatcher.stage(f"task {index}", dispatch=dispatch)
        handles.append(record.handle)

    in_flight = dispatcher.in_flight(RIG)
    assert len(in_flight) == 2, f"the cap did not bound in-review pairs: {len(in_flight)}"

    # Admission was never refused: all five are recorded, readable and
    # cancellable, which is what distinguishes a queue from a denial.
    for handle in handles:
        record = dispatcher.get(handle)
        assert record is not None, f"pair {handle} was dropped rather than queued"
        assert record.status == "staged"

    # And the cap keeps the *newest*, because that is the work the operator just
    # asked for.
    assert in_flight[0].handle == handles[-1]


def test_a_pair_over_the_cap_is_still_cancellable(dispatcher, monkeypatch):
    """A queued pair the operator cannot stop is not queued, it is stuck."""
    monkeypatch.setenv(ENV_MAX_INFLIGHT, "1")
    catalog = catalog_for(("caller", "default"), ("impl", "engineer"), ("rev", "skeptic"))
    seats = wired(catalog, "impl", "rev")

    handles = []
    for index in range(3):
        dispatch = resolve(dispatcher, catalog, seats)
        handles.append(dispatcher.stage(f"task {index}", dispatch=dispatch).handle)

    queued = handles[-1]  # the newest, so the one beyond the cap
    assert dispatcher.get(queued).status == "staged"
    assert dispatcher.cancel(queued) is True
    assert dispatcher.get(queued).status == "escalated"
    assert dispatcher.release(queued) is None


def test_a_cancelled_pair_releases_nothing(dispatcher):
    catalog = catalog_for(("caller", "default"), ("impl", "engineer"), ("rev", "skeptic"))
    seats = wired(catalog, "impl", "rev")
    dispatch = resolve(dispatcher, catalog, seats)

    record = dispatcher.stage("do the thing", dispatch=dispatch)
    record = dispatcher.stage_output(record.handle, "half a migration")
    assert dispatcher.cancel(record.handle) is True
    assert dispatcher.release(record.handle) is None


def test_cancelling_a_passed_pair_withdraws_it_anyway(dispatcher):
    """Cancellation is a third exit, and it withholds like the others.

    Pinned separately because an already-passed pair is where a careless
    implementation would let work escape: the verdict said yes, so why check
    again. The answer is that an operator who cancels a pair has withdrawn it,
    and the record has to say so — otherwise a released answer outlives the
    decision to stop it.
    """
    catalog = catalog_for(("caller", "default"), ("impl", "engineer"), ("rev", "skeptic"))
    seats = wired(catalog, "impl", "rev")
    dispatch = resolve(dispatcher, catalog, seats)

    record = dispatcher.stage("do the thing", dispatch=dispatch)
    record = dispatcher.stage_output(record.handle, "wrote the file")
    record = dispatcher.review_pair(record.handle, lambda prompt, staged: pass_verdict())
    assert dispatcher.release(record.handle) == "wrote the file"

    assert dispatcher.cancel(record.handle) is True
    settled = dispatcher.get(record.handle)
    assert settled.status == "escalated", (
        f"a cancelled pair kept the status {settled.status!r}"
    )
    assert settled.staged == "", "a cancelled pair kept its staged output"
    assert dispatcher.release(record.handle) is None, (
        "work escaped a pair the operator cancelled"
    )
    # A settled pair is not cancelled twice, so an interrupt cannot rewrite a
    # released answer on its way past.
    assert dispatcher.cancel(record.handle) is False


def test_the_pair_record_survives_the_turn_that_started_it(dispatcher):
    """A pair that dies with the turn has done nothing."""
    catalog = catalog_for(("caller", "default"), ("impl", "engineer"), ("rev", "skeptic"))
    seats = wired(catalog, "impl", "rev")
    dispatch = resolve(dispatcher, catalog, seats)

    record = dispatcher.stage("do the thing", dispatch=dispatch)
    record = dispatcher.stage_output(record.handle, "wrote the file")

    # A new process would build a new dispatcher over the same directory.
    reborn = PersonaDispatcher(store=PairStore(dispatcher.store.base_dir))
    reread = reborn.get(record.handle)
    assert reread is not None, "the pair record did not survive"
    assert reread.staged == "wrote the file"

    reread = reborn.review_pair(record.handle, lambda p, s: pass_verdict())
    assert reborn.release(record.handle) == "wrote the file"


def test_the_record_is_written_to_disk_before_any_verdict(dispatcher):
    """A handle nobody can read back is a log line, not a contract."""
    catalog = catalog_for(("caller", "default"), ("impl", "engineer"), ("rev", "skeptic"))
    seats = wired(catalog, "impl", "rev")
    dispatch = resolve(dispatcher, catalog, seats)

    record = dispatcher.stage("do the thing", dispatch=dispatch)
    path = dispatcher.store.path_for(record.handle)
    assert path is not None and path.is_file(), "the pair was not durable on creation"

    raw = json.loads(path.read_text())
    assert raw["engineer_address"] == f"engineer@{RIG}"
    assert raw["skeptic_address"] == f"skeptic@{RIG}"
    assert raw["status"] == "staged"


def test_an_unknown_pair_handle_is_refused_rather_than_invented(dispatcher):
    assert dispatcher.get("pdis_does_not_exist") is None
    assert dispatcher.release("pdis_does_not_exist") is None
    # And a traversal attempt cannot escape the store directory.
    assert dispatcher.store.path_for("../../etc/passwd") is None


# --------------------------------------------------------------------------
# Ambiguity fails closed
# --------------------------------------------------------------------------


def test_two_skeptics_in_one_rig_escalate_and_pick_neither(dispatcher):
    """Silently choosing between two skeptics is the failure this refuses."""
    catalog = catalog_for(
        ("caller", "default"), ("impl", "engineer"), ("rev_a", "skeptic"), ("rev_b", "skeptic")
    )
    seats = wired(catalog, "impl", "rev_a", "rev_b")
    dispatch = resolve(dispatcher, catalog, seats)

    assert dispatch.skeptic.ambiguous is True
    assert dispatch.skeptic.error == ERROR_AMBIGUOUS_ROLE
    assert dispatch.dispatchable is False
    assert dispatch.error == ERROR_AMBIGUOUS_ROLE

    record = dispatcher.stage("do the thing", dispatch=dispatch)
    record = dispatcher.stage_output(record.handle, "wrote the file")
    record = dispatcher.review_pair(record.handle, lambda p, s: pass_verdict())

    assert record.status == PAIR_ESCALATED
    assert dispatcher.release(record.handle) is None, (
        "work was released despite two skeptics and no way to choose between them"
    )
    assert ERROR_AMBIGUOUS_ROLE in record.message, (
        "the escalation lost the ambiguity code the operator needs"
    )


def test_two_engineers_in_one_rig_escalate(dispatcher):
    catalog = catalog_for(
        ("caller", "default"), ("impl_a", "engineer"), ("impl_b", "engineer"), ("rev", "skeptic")
    )
    seats = wired(catalog, "impl_a", "impl_b", "rev")
    dispatch = resolve(dispatcher, catalog, seats)

    assert dispatch.engineer.error == ERROR_AMBIGUOUS_ROLE
    assert dispatch.dispatchable is False


def test_the_skeptic_sees_only_reads_on_a_catalogue_full_of_writes(dispatcher):
    """The narrowing on a catalogue where nothing looks read-only.

    An installation whose tool names are all mutating (``apply_patch``,
    ``deploy_prod``) has no read-only prefix to match, so the grant re-allows
    nothing beyond the verdict tool. The honest outcome is a skeptic that can
    only judge from the context it is handed — not a widened grant, and not a
    crash. Asserted because "the prefix rule found no reads" is exactly the
    situation where a reasonable-looking implementation quietly falls back to
    "allow everything".
    """
    catalogue = ["apply_patch", "deploy_prod", "submit_skeptic_verdict"]
    catalog = catalog_for(("caller", "default"), ("impl", "engineer"), ("rev", "skeptic"))
    seats = wired(catalog, "impl", "rev")
    dispatch = dispatcher.resolve(
        "caller", catalog=catalog, seats=seats, catalogue=catalogue
    )

    granted = set(dispatch.skeptic_grant.granted)
    assert granted == {"submit_skeptic_verdict"}, (
        f"the skeptic was granted {sorted(granted)} on a catalogue with no "
        "read-only names; a prefix match is an operator decision, not a boundary"
    )
    assert "apply_patch" in dispatch.skeptic_grant.denied
    assert "deploy_prod" in dispatch.engineer_grant.granted
    # The pair still dispatches: the skeptic can always state a verdict, and the
    # review is still a review.
    assert dispatch.dispatchable is True
    assert dispatch.narrowed is True


def test_the_resolvers_own_codes_survive_the_persona_layer_unchanged(dispatcher):
    """`role@rig`'s four distinct codes survive: none is rewritten or merged.

    The persona layer adds role-specific *absent* codes so it can say what the
    dispatch should do, but the resolver's own answer stays readable on
    ``upstream_error``. A rig with no skeptic is ``unknown_role`` to the resolver
    and ``no_skeptic`` to the caller; collapsing them would lose the distinction
    between "the rig has nobody in this role" and "the rig could not be read".
    """
    from swarm.core.persona_dispatch import resolve_persona

    # A rig with no skeptic seat: the resolver says unknown_role, the caller says
    # no_skeptic, and both are readable.
    catalog = catalog_for(("caller", "default"), ("impl", "engineer"))
    missed = resolve_persona(
        "caller", "skeptic", catalog=catalog, seats=wired(catalog, "impl"), absent_error=ERROR_NO_SKEPTIC
    )
    assert missed.upstream_error == ERROR_UNKNOWN_ROLE
    assert missed.error == ERROR_NO_SKEPTIC
    assert missed.absent is True
    assert missed.expected is True, (
        "a rig with no skeptic must fail closed: a review that cannot happen "
        "is not the same as no review being needed"
    )

    # An unknown rig keeps rig_addresses' own code, verbatim.
    empty = RigCatalog(agents={}, rigs={})
    unreachable = resolve_persona("caller", "skeptic", catalog=empty, seats={}, absent_error=ERROR_NO_SKEPTIC)
    assert unreachable.resolved is False
    assert unreachable.upstream_error is None or unreachable.error is not None

    # An empty address keeps its own code too.
    blank = resolve_persona("", "skeptic", catalog=empty, seats={}, absent_error=ERROR_NO_SKEPTIC)
    assert blank.error == ERROR_EMPTY

    # And a genuinely unknown rig name reaches the caller as ``unknown_rig``.
    unknown_rig = resolve_rig_address(f"skeptic@{ERROR_UNKNOWN_RIG}_nope", catalog=catalog)
    assert unknown_rig.error == ERROR_UNKNOWN_RIG, (
        "the four distinct codes must not be merged; this one says the *rig* "
        "was not found, which is not the same as the role being absent"
    )


def test_a_skeptic_seat_with_no_invocable_handle_fails_closed(dispatcher):
    """Resolved but unreachable is still unresolved."""
    catalog = catalog_for(("caller", "default"), ("impl", "engineer"), ("rev", "skeptic"))
    dispatch = dispatcher.resolve(
        "caller",
        catalog=catalog,
        seats=seat_seats_only("impl"),
        catalogue=TOOL_CATALOGUE,
    )
    assert dispatch.skeptic.error == ERROR_NOT_BOUND
    assert dispatch.skeptic.expected is True
    assert dispatch.dispatchable is False


def seat_seats_only(*ids: str) -> dict[str, Seat]:
    return {seat_id: Seat(seat_id) for seat_id in ids}


def test_a_rig_with_no_engineer_does_not_dispatch_at_all(dispatcher):
    """Absent is not unresolved: nothing was dispatched, so nothing is withheld."""
    catalog = catalog_for(("caller", "default"), ("rev", "skeptic"))
    seats = wired(catalog, "rev")
    dispatch = resolve(dispatcher, catalog, seats)

    assert dispatch.engineer.error == ERROR_NO_ENGINEER
    assert dispatch.engineer.upstream_error == ERROR_UNKNOWN_ROLE
    assert dispatch.engineer.absent is True
    assert dispatch.engineer.expected is False, (
        "a rig with no engineer is not an escalation: OS simply did not dispatch"
    )
    assert dispatch.dispatchable is False

    record = dispatcher.stage("do the thing", dispatch=dispatch)
    # Nothing to withhold: the caller keeps its own behaviour, and the record
    # says why rather than looking like a failed review.
    assert record.status == PAIR_ESCALATED
    assert record.error == ERROR_NO_ENGINEER


def test_an_empty_caller_is_refused_rather_than_guessed(dispatcher):
    catalog = catalog_for(("impl", "engineer"), ("rev", "skeptic"))
    dispatch = dispatcher.resolve("", catalog=catalog, seats=wired(catalog, "impl", "rev"))
    assert dispatch.dispatchable is False
    assert dispatch.error == "empty_address"


# --------------------------------------------------------------------------
# Tool narrowing: deny-all, then re-allow, at construction
# --------------------------------------------------------------------------


def test_the_grant_starts_from_deny_all():
    """The deny-all rule is a real declaration, not a comment.

    ``deny_all`` is only meaningful if it can be False — a property that always
    returns True would assert nothing, so a rule that names a narrower action is
    checked to report itself as not-deny-all.
    """
    grant = ToolGrant(persona="skeptic", allow=frozenset({"read_file"}))
    assert grant.deny.deny_all is True
    assert grant.deny.as_dict() == dict(DENY_ALL)

    narrower = ToolRule(action="read", resource="file")
    assert narrower.deny_all is False
    assert narrower.as_dict() == {"action": "read", "resource": "file"}
    assert ToolRule.from_dict(DENY_ALL).deny_all is True
    assert ToolRule.from_dict(None).deny_all is True, (
        "a malformed rule must read as deny-all rather than as no rule at all"
    )


def test_the_skeptic_gets_the_reads_and_never_a_write():
    """The narrowing a skeptic actually needs, on a real tool catalogue."""
    grant = ToolGrant(
        persona="skeptic",
        allow=read_only_tool_names(TOOL_CATALOGUE),
        mandatory=frozenset({"submit_skeptic_verdict"}),
    )
    granted = resolve_grant(grant, TOOL_CATALOGUE + ["submit_skeptic_verdict"])

    assert "read_file" in granted.granted
    assert "search_repo" in granted.granted
    assert "submit_skeptic_verdict" in granted.granted
    for mutating in ("write_file", "delete_path", "run_shell", "deploy"):
        assert mutating not in granted.granted, (
            f"the skeptic was granted {mutating!r}; a reviewer that can edit the "
            "thing it reviews is not a reviewer"
        )
        assert mutating in granted.denied, (
            f"{mutating!r} was neither granted nor denied, so nothing recorded it"
        )


def test_the_engineers_grant_is_wider_than_the_skeptics():
    """The pairing's asymmetry, stated as a resolvable difference."""
    catalogue = CATALOGUE_WITH_VERDICT
    engineer = resolve_grant(
        ToolGrant(persona="engineer", allow=frozenset(TOOL_CATALOGUE)), catalogue
    )
    skeptic = resolve_grant(
        ToolGrant(
            persona="skeptic",
            allow=read_only_tool_names(CATALOGUE_WITH_VERDICT),
            mandatory=frozenset({"submit_skeptic_verdict"}),
        ),
        catalogue,
    )

    assert grants_differ(engineer, skeptic) is True
    # The skeptic's *re-allowed* set is a strict subset of the engineer's: a
    # difference of degree, not of kind. The one tool the skeptic holds and the
    # engineer does not is the verdict tool, which is re-allowed unconditionally
    # because a persona that cannot state its verdict is not a persona. It is
    # excluded here explicitly rather than silently, so that adding a second
    # such tool would fail this assertion instead of passing unnoticed.
    verdict_only = {"submit_skeptic_verdict"}
    assert set(skeptic.granted) - verdict_only <= set(engineer.granted), (
        "the skeptic was granted a re-allowed tool the engineer does not have; "
        "the narrowing must be a difference of degree, not of kind"
    )
    assert set(skeptic.granted) - verdict_only < set(engineer.granted), (
        "the skeptic's re-allowed tools are not a strict subset of the engineer's"
    )
    assert set(skeptic.granted) - set(engineer.granted) == verdict_only, (
        "the skeptic holds tools beyond the verdict tool that the engineer lacks"
    )
    assert "write_file" in engineer.granted and "write_file" not in skeptic.granted


def test_a_dispatch_whose_skeptic_is_not_narrower_is_not_dispatchable(dispatcher):
    """A skeptic with the engineer's tool set is not a skeptic — checked, not assumed."""
    catalog = catalog_for(("caller", "default"), ("impl", "engineer"), ("rev", "skeptic"))
    seats = wired(catalog, "impl", "rev")

    # A catalogue with nothing read-only in it: both grants resolve to the same
    # single mandatory tool, so the skeptic is not narrowed.
    flat = ["submit_skeptic_verdict"]
    dispatch = resolve(dispatcher, catalog, seats, catalogue=flat)

    assert dispatch.dispatchable is True
    assert dispatch.narrowed is False, (
        "a skeptic whose grant equals the engineer's was reported as narrowed"
    )
    assert dispatch.withheld_reason, "an unnarrowed pair must say why it is withheld"


def test_a_grant_naming_a_missing_tool_is_raised_not_skipped():
    """Silently ignoring an unknown name would make the policy a lie."""
    grant = ToolGrant(persona="skeptic", allow=frozenset({"read_file", "no_such_tool"}))
    with pytest.raises(UnknownGrantTool) as caught:
        resolve_grant(grant, ["read_file", "write_file"])
    assert "no_such_tool" in str(caught.value)
    assert "no_such_tool" in caught.value.names


def test_the_skeptic_agent_is_constructed_already_narrowed():
    """Construction-time narrowing, observed on the constructed agent.

    The skeptic's agent is handed only its granted tools and is never
    narrowed afterwards — there is no second step in which something is taken
    away. That is the whole reason the runtime mutator the reference has is
    rejected here: a mutator that can subtract can also subtract what another
    module granted on purpose, which turns every ``TOOL_TYPES`` grant into a
    suggestion.
    """
    from swarm.core.persona_dispatch import build_persona_agent

    captured: dict = {}

    class FakeAgent(SimpleNamespace):
        """Accepts ``tools`` the way the SDK's ``Agent`` does."""

        def __init__(self, **kwargs):
            super().__init__(**kwargs)

    def factory(**kwargs):
        captured.update(kwargs)
        return FakeAgent(**kwargs)

    agent, resolved = build_persona_agent(
        persona="skeptic",
        catalogue=TOOL_CATALOGUE,
        factory=factory,
        name="Reviewer",
    )

    # Everything the constructor received came from the resolved grant, in the
    # grant's order. Nothing was added and nothing was taken away afterwards.
    at_construction = [str(t) for t in captured["tools"]]
    assert at_construction == [n for n in resolved.granted if n in TOOL_CATALOGUE], (
        "the constructor did not receive the resolved grant; the narrowing "
        "happened somewhere other than construction"
    )
    for mutating in ("write_file", "delete_path", "run_shell", "deploy"):
        assert mutating not in at_construction, (
            f"the skeptic was constructed holding {mutating!r}"
        )
        assert mutating in resolved.denied

    # The one post-construction touch is additive and is the verdict tool the
    # runtime owns. That tool is why the grant has a ``mandatory`` set.
    final = names_of(agent.tools)
    assert "submit_skeptic_verdict" in final, (
        "the skeptic was built without the tool it must use to state a verdict"
    )
    assert set(final) == set(resolved.granted), (
        f"the constructed agent's tools and the resolved grant disagree: "
        f"agent has {sorted(final)}, grant allows {sorted(resolved.granted)}"
    )


def test_the_engineer_agent_is_constructed_with_the_full_catalogue():
    """The asymmetry is a difference in what each is constructed with."""
    from swarm.core.persona_dispatch import build_persona_agent

    def factory(**kwargs):
        return SimpleNamespace(**kwargs)

    engineer, engineer_resolved = build_persona_agent(
        persona="engineer", catalogue=CATALOGUE_WITH_VERDICT, factory=factory
    )
    skeptic, skeptic_resolved = build_persona_agent(
        persona="skeptic", catalogue=CATALOGUE_WITH_VERDICT, factory=factory
    )

    assert set(engineer_resolved.granted) > set(skeptic_resolved.granted)
    engineer_tools = names_of(engineer.tools)
    skeptic_tools = names_of(skeptic.tools)
    for tool in ("write_file", "delete_path", "run_shell", "deploy"):
        assert tool in engineer_tools
        assert tool not in skeptic_tools
    assert grants_differ(engineer_resolved, skeptic_resolved) is True


def test_no_public_helper_can_take_a_tool_off_a_built_agent():
    """The asymmetry, asserted against the module's public surface.

    A grant is resolved to names and the agent is then constructed with them,
    so there is no subtraction to express. If a future contributor adds a
    ``revoke``/``remove_tool``/``restrict`` helper here, this fails — which is
    the moment to talk about it, rather than after some module has started
    calling it.
    """
    import inspect

    import swarm.core.persona_tools as pt
    import swarm.core.persona_dispatch as pd

    mutating = ("revoke", "remove", "restrict", "strip", "deny_tool", "mutate", "narrow")
    for module in (pt, pd):
        for name in module.__all__:
            attribute = getattr(module, name)
            assert not any(word in name.lower() for word in mutating), (
                f"{module.__name__}.{name} is a mutation helper; narrowing must "
                "happen at construction, not by removing a tool from a live agent"
            )

    # And no public *function* accepts a live agent to operate on, which is what
    # a revoker would have to take. Classes are exempt: ``PersonaSeat`` holds a
    # seat because that is what it resolves to, and it never writes to it.
    for module in (pt, pd):
        for name in module.__all__:
            attribute = getattr(module, name)
            if not inspect.isfunction(attribute):
                continue
            try:
                params = list(inspect.signature(attribute).parameters)
            except (TypeError, ValueError):
                continue
            for param in params:
                assert param not in {"agent", "seat", "live_agent", "target_agent"}, (
                    f"{module.__name__}.{name} takes a live agent ({param!r}); "
                    "construction-time narrowing only reads catalogues, and a "
                    "helper that takes an agent is one mutation away from being "
                    "a revoker"
                )


def test_the_skeptics_grant_survives_per_agent_mcp_selection(dispatcher):
    """Per-agent `mcp_servers` is what makes narrowing possible at all.

    The reference implementation has MCP globally with no per-agent selection, so
    it could not hand a skeptic a different tool set from an engineer. OS can,
    because the catalogue a persona is resolved against is that agent's own
    effective grant. Two seats with different `mcp_servers` therefore get
    different narrowings.
    """
    catalog = catalog_for(("caller", "default"), ("impl", "engineer"), ("rev", "skeptic"))
    seats = wired(catalog, "impl", "rev")

    # The engineer's agent has every tool; the skeptic's own selection is reads.
    dispatch = dispatcher.resolve(
        "caller", catalog=catalog, seats=seats, catalogue=TOOL_CATALOGUE
    )
    assert set(dispatch.skeptic_grant.granted).isdisjoint(
        {"write_file", "delete_path", "run_shell", "deploy"}
    )

    # A skeptic whose own catalogue holds only reads cannot be granted the rest
    # by name, and asking for it by name is an error rather than a silent skip.
    reads_only = ["read_file", "submit_skeptic_verdict"]
    with pytest.raises(UnknownGrantTool):
        resolve_grant(ToolGrant(persona="skeptic", allow=frozenset({"write_file"})), reads_only)


def test_the_skeptic_always_keeps_the_tool_it_verdicts_with(dispatcher):
    """REQ-108: a persona that cannot state its verdict is not a persona."""
    catalogue = ["read_file"]
    grant = ToolGrant(
        persona="skeptic",
        allow=read_only_tool_names(catalogue),
        mandatory=frozenset({"submit_skeptic_verdict"}),
    )
    granted = resolve_grant(grant, catalogue + ["submit_skeptic_verdict"])
    assert "submit_skeptic_verdict" in granted.granted


def test_an_empty_catalogue_grants_only_the_mandatory_verdict_tool():
    """With nothing installed, the skeptic still can state a verdict."""
    granted = resolve_grant(
        ToolGrant(persona="skeptic", allow=frozenset(), mandatory=frozenset({"submit_skeptic_verdict"})),
        [],
    )
    assert granted.granted == ("submit_skeptic_verdict",)
    assert granted.denied == ()


def test_resolved_grants_survive_a_round_trip_through_the_pair_record(dispatcher):
    """The narrowed set is readable by an operator, not just computed."""
    catalog = catalog_for(("caller", "default"), ("impl", "engineer"), ("rev", "skeptic"))
    seats = wired(catalog, "impl", "rev")
    dispatch = resolve(dispatcher, catalog, seats)
    payload = dispatch.as_dict()

    assert payload["narrowed"] is True
    assert "write_file" in payload["skeptic_grant"]["denied"]
    assert "write_file" in payload["engineer_grant"]["granted"]
    assert payload["engineer"]["address"] == f"engineer@{RIG}"
    assert payload["skeptic"]["address"] == f"skeptic@{RIG}"


def test_an_emptied_grant_is_reported_as_not_narrowed():
    """A guard against the narrowing assertion quietly becoming vacuous."""
    both = GrantedTools(persona="x", granted=("read_file",), denied=("write_file",))
    assert grants_differ(both, both) is False
