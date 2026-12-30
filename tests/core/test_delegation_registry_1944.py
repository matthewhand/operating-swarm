"""The two policy numbers behind background delegation, and the registry.

The blueprint-surface contract lives in ``test_durable_delegation_1944.py``:
a delegation past the wait is reachable by its handle, after its turn. This
file covers the machinery underneath, and the two numbers that had to be
*decisions* rather than implementation details:

1. **The per-parent concurrency cap.** Unattended model-spawning with no cap
   is unbounded spend, so the cap is named configuration with a stated
   default and both resolution orders an operator can see.
2. **The resume ceiling.** Across a worker restart, a leg is re-queued — but
   a bounded number of times, and a cap rather than a loop.

Both are asserted as *behaviour* (what runs, what is refused, what is left
queued and addressable), not as "a semaphore exists".
"""

from __future__ import annotations

import threading
import time

import pytest

from swarm.core import delegation_registry as dr
from swarm.core.delegation_registry import (
    DEFAULT_MAX_CHILDREN,
    DEFAULT_RESUME_ATTEMPTS,
    DelegationLeg,
    DelegationRegistry,
    DelegationStore,
)
from swarm.core.team_roster_executor import FanOutEvent


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.setenv(dr.ENV_DELEGATIONS_DIR, str(tmp_path / "delegations"))
    for var in (
        dr.ENV_MAX_CHILDREN,
        dr.ENV_RESUME_ATTEMPTS,
        dr.ENV_INLINE_WAIT_S,
        dr.ENV_MAX_AGE_DAYS,
    ):
        monkeypatch.delenv(var, raising=False)
    dr._reset_registry()
    yield tmp_path
    dr._reset_registry()


def _registry(tmp_path, name: str = "d") -> DelegationRegistry:
    return DelegationRegistry(store=DelegationStore(tmp_path / name))


def _orphan(handle: str, *, attempts: int = 1, status: str = "running") -> DelegationLeg:
    """A faithful persisted record: it carries the liveness a real one has."""
    now = time.time()
    leg = DelegationLeg(
        handle=handle,
        parent="p1",
        agent_id="researcher",
        label="Researcher",
        query="what survived the restart?",
        status=status,
        created_at=now - 60,
        started_at=now - 55,
        attempts=attempts,
    )
    leg.events.append(
        FanOutEvent(
            leg_id=handle, status="queued", label="Researcher", kind="delegation",
            open_id="researcher",
        )
    )
    if status == "running":
        leg.events.append(
            FanOutEvent(
                leg_id=handle, status="running", label="Researcher",
                kind="delegation", open_id="researcher",
            )
        )
    return leg


# --------------------------------------------------------------------------
# Decision 1: the per-parent concurrency cap
# --------------------------------------------------------------------------


def test_the_cap_is_a_named_setting_with_a_stated_default(monkeypatch):
    """The operator has to be able to see and change the number.

    Both decisions this change rests on are security questions, so neither may
    be a literal in a call site. This pins the name, the default, and every
    resolution order.
    """
    assert DEFAULT_MAX_CHILDREN == 2, (
        "the default is a decision the operator confirms; moving it silently "
        "is not allowed"
    )
    assert DEFAULT_RESUME_ATTEMPTS == 1, (
        "the resume ceiling must stay a small cap, not a loop"
    )
    # Nothing set: the stated default.
    assert dr.max_background_children() == DEFAULT_MAX_CHILDREN
    assert dr.resume_attempts() == DEFAULT_RESUME_ATTEMPTS
    # Environment wins.
    monkeypatch.setenv(dr.ENV_MAX_CHILDREN, "5")
    assert dr.max_background_children() == 5
    # Then swarm_config.json.
    monkeypatch.delenv(dr.ENV_MAX_CHILDREN)
    assert dr.max_background_children({"settings": {"background_delegation_max_children": 3}}) == 3
    # And a nonsense value falls back rather than disabling the cap.
    monkeypatch.setenv(dr.ENV_MAX_CHILDREN, "not-a-number")
    assert dr.max_background_children() == DEFAULT_MAX_CHILDREN
    monkeypatch.setenv(dr.ENV_MAX_CHILDREN, "0")
    assert dr.max_background_children() == DEFAULT_MAX_CHILDREN


def test_the_cap_queues_excess_legs_instead_of_refusing_them(monkeypatch, tmp_path):
    """The cap bounds spend; refusing would reintroduce work loss."""
    monkeypatch.setenv(dr.ENV_MAX_CHILDREN, "1")
    registry = _registry(tmp_path)
    gate = threading.Event()
    order: list[str] = []
    handles = []

    for name in ("a", "b", "c"):
        handles.append(
            registry.submit(
                parent="p1", agent_id=name, label=name.upper(), query=name,
                work=(lambda n=name: (gate.wait(15), order.append(n), n)[2]),
            )
        )

    states = [registry.resolve(h).status for h in handles]
    assert states.count("running") == 1, f"the cap was not enforced; states {states!r}"
    assert states.count("queued") == 2, (
        f"legs over the cap must wait as visible queued records, not vanish: {states!r}"
    )
    for handle in handles:
        assert registry.resolve(handle) is not None, (
            "a queued leg that cannot be read back is indistinguishable from a "
            "refused one"
        )

    gate.set()
    for handle in handles:
        leg = registry.resolve(handle, wait=15)
        assert leg.status == "done", f"{handle} never ran: {leg.status!r}"
    assert sorted(order) == ["a", "b", "c"], f"queued legs did not all run: {order!r}"


def test_the_cap_is_per_parent_not_global(monkeypatch, tmp_path):
    """Two parents are two budgets; a busy one must not starve the other."""
    monkeypatch.setenv(dr.ENV_MAX_CHILDREN, "1")
    registry = _registry(tmp_path)
    gate = threading.Event()
    started: list[str] = []

    def _work(tag):
        started.append(tag)
        gate.wait(15)
        return tag

    a1 = registry.submit(parent="p1", agent_id="a", label="A", query="a1", work=lambda: _work("a1"))
    b1 = registry.submit(parent="p2", agent_id="b", label="B", query="b1", work=lambda: _work("b1"))
    c1 = registry.submit(parent="p1", agent_id="c", label="C", query="c1", work=lambda: _work("c1"))

    assert sorted(started) == ["a1", "b1"], f"p2's leg was blocked by p1's cap: {started!r}"
    assert registry.resolve(c1).status == "queued"
    gate.set()
    for handle in (a1, b1, c1):
        assert registry.resolve(handle, wait=15).status == "done"


def test_the_default_cap_admits_the_two_consults_a_turn_actually_makes(
    monkeypatch, tmp_path
):
    """The default has to be usable, not merely bounded.

    A cap of 1 would serialise the fan-out and make a two-specialist turn pay
    the sum of two slow children instead of the max — reintroducing the stall
    the fix removed, one layer up.
    """
    monkeypatch.delenv(dr.ENV_MAX_CHILDREN, raising=False)
    registry = _registry(tmp_path)
    gate = threading.Event()
    started: list[str] = []

    def _work(tag):
        started.append(tag)
        gate.wait(15)
        return tag

    handles = [
        registry.submit(
            parent="p1", agent_id=n, label=n, query=n, work=(lambda t=n: _work(t))
        )
        for n in ("a", "b")
    ]
    assert sorted(started) == ["a", "b"], (
        f"the default cap of {DEFAULT_MAX_CHILDREN} must run two consults "
        f"together, got {started!r}"
    )
    gate.set()
    for handle in handles:
        assert registry.resolve(handle, wait=15).status == "done"


# --------------------------------------------------------------------------
# Decision 2: the resume ceiling across a worker restart
# --------------------------------------------------------------------------


def test_a_restarted_worker_requeues_an_outstanding_leg_once(tmp_path):
    """A restart must not silently drop work that was mid-flight."""
    store = DelegationStore(tmp_path / "d")
    store.save(_orphan("dleg_orphanleg1"))

    registry = DelegationRegistry(store=store)
    reissued: list[str] = []
    registry.register_resolver(
        lambda leg: (lambda: reissued.append(leg.handle) or f"re-ran {leg.query}")
    )
    assert registry.recover() == 1

    leg = registry.resolve("dleg_orphanleg1", wait=15)
    assert leg.status == "done", f"an in-flight leg was dropped by the restart: {leg.status!r}"
    assert leg.result == "re-ran what survived the restart?"
    assert reissued == ["dleg_orphanleg1"]
    assert leg.attempts == 2, "the re-queue must be counted against the ceiling"


def test_resume_stops_at_the_ceiling_instead_of_looping(tmp_path):
    """A cap, not a loop — and the ceiling has to survive further restarts."""
    store = DelegationStore(tmp_path / "d")
    store.save(_orphan("dleg_orphanleg2", attempts=2))
    reissued: list[str] = []

    def _resolver(leg):
        return lambda: reissued.append(leg.handle) or "nope"

    for _ in range(3):
        registry = DelegationRegistry(store=store)
        registry.register_resolver(_resolver)
        assert registry.recover() == 0

    assert reissued == [], f"a leg past its resume ceiling was re-run: {reissued!r}"
    leg = store.load("dleg_orphanleg2")
    assert leg.status == "error", f"expected a settled error, got {leg.status!r}"
    assert "ceiling" in leg.error, f"the refusal must name the ceiling: {leg.error!r}"
    assert store.load("dleg_orphanleg2") is not None, (
        "a leg that gave up must still be reachable by its handle"
    )


def test_a_leg_whose_target_is_gone_settles_honestly_instead_of_hanging(tmp_path):
    """No resolver means no re-run. Saying so beats a permanent 'running'."""
    store = DelegationStore(tmp_path / "d")
    store.save(_orphan("dleg_orphanleg3"))

    registry = DelegationRegistry(store=store)
    registry.register_resolver(lambda leg: None)
    assert registry.recover() == 0

    leg = registry.resolve("dleg_orphanleg3", wait=15)
    assert leg.status == "error", f"an unresumable leg is stuck at {leg.status!r}"
    assert "cannot re-issue" in leg.error


def test_a_queued_leg_left_by_a_restart_is_recovered_too(tmp_path):
    """Restart recovery covers the queue, not just the running set."""
    store = DelegationStore(tmp_path / "d")
    store.save(_orphan("dleg_orphanleg4", status="queued", attempts=1))

    registry = DelegationRegistry(store=store)
    registry.register_resolver(lambda leg: (lambda: f"finished {leg.handle}"))
    assert registry.recover() == 1

    leg = registry.resolve("dleg_orphanleg4", wait=15)
    assert leg.status == "done", f"a queued leg was not recovered: {leg.status!r}"
    assert leg.liveness() == ["queued", "queued", "running", "done"], (
        "the re-queue is a second attempt and must be visible as one: "
        f"{leg.liveness()!r}"
    )


def test_recovery_leaves_settled_records_alone(tmp_path):
    """Recovery must not re-run work that already finished."""
    store = DelegationStore(tmp_path / "d")
    done = _orphan("dleg_settledleg1", status="done")
    done.events.append(
        FanOutEvent(leg_id=done.handle, status="done", label="R", kind="delegation", open_id="x")
    )
    done.result = "already answered"
    done.ended_at = time.time()
    store.save(done)

    registry = DelegationRegistry(store=store)
    reissued: list[str] = []
    registry.register_resolver(lambda leg: (lambda: reissued.append(leg.handle) or "no"))
    assert registry.recover() == 0

    assert reissued == [], f"a finished leg was re-run: {reissued!r}"
    assert registry.resolve("dleg_settledleg1").result == "already answered"


# --------------------------------------------------------------------------
# Per-leg liveness and cancellation mechanics
# --------------------------------------------------------------------------


def test_per_leg_liveness_keeps_the_queued_running_done_trail(tmp_path):
    """Fire-and-forget has no liveness. This must stay strictly richer."""
    registry = _registry(tmp_path)
    handle = registry.submit(
        parent="p1", agent_id="a", label="A", query="trace me", work=lambda: "traced"
    )
    leg = registry.resolve(handle, wait=15)
    assert leg.liveness() == ["queued", "running", "done"], leg.liveness()
    assert [e.leg_id for e in leg.events] == [handle] * 3, (
        "every transition belongs to the leg whose handle it is"
    )
    assert [e.kind for e in leg.events] == ["delegation"] * 3, (
        "the kind marks these as delegation legs, so a stream can tell them "
        "apart from roster legs"
    )


def test_cancelling_a_queued_leg_means_its_work_never_runs(monkeypatch, tmp_path):
    """A cancelled leg must not be a leg that runs anyway."""
    monkeypatch.setenv(dr.ENV_MAX_CHILDREN, "1")
    registry = _registry(tmp_path)
    ran: list[str] = []
    blocker = threading.Event()

    registry.submit(
        parent="p1", agent_id="a", label="A", query="hold the slot",
        work=lambda: (blocker.wait(15), "A")[1],
    )
    second = registry.submit(
        parent="p1", agent_id="b", label="B", query="never run",
        work=lambda: (ran.append("b"), "B")[1],
    )
    assert registry.resolve(second).status == "queued"

    assert registry.cancel(second) is True
    assert ran == [], "a cancelled leg still ran its work"

    leg = registry.resolve(second)
    assert leg.status == "cancelled", f"cancelled leg is {leg.status!r}"
    assert leg.liveness() == ["queued", "cancelled"], leg.liveness()
    blocker.set()


def test_cancelling_a_running_leg_discards_its_result_and_orphans_nothing(tmp_path):
    """Cancel means stop: the answer is not delivered, and the leg settles."""
    registry = _registry(tmp_path)
    started = threading.Event()
    gate = threading.Event()

    def _work():
        started.set()
        gate.wait(15)
        return "should not be delivered"

    handle = registry.submit(
        parent="p1", agent_id="a", label="A", query="slow", work=_work
    )
    assert started.wait(10), "the child never started"

    assert registry.cancel(handle) is True
    gate.set()

    leg = registry.resolve(handle, wait=15)
    assert leg.status == "cancelled", f"expected cancelled, got {leg.status!r}"
    assert leg.result == "", "a cancelled leg must not deliver its answer"
    assert handle not in {leg.handle for leg in registry.active()}, (
        "a cancelled leg was left outstanding — that is the orphan"
    )
    assert registry.cancel(handle) is False, "cancelling a settled leg must report no"


def test_a_child_that_raises_settles_as_error_and_frees_its_slot(monkeypatch, tmp_path):
    """One broken child must not wedge its parent's concurrency budget."""
    monkeypatch.setenv(dr.ENV_MAX_CHILDREN, "1")
    registry = _registry(tmp_path)

    def _boom():
        raise RuntimeError("the model refused")

    bad = registry.submit(parent="p1", agent_id="a", label="A", query="boom", work=_boom)
    leg = registry.resolve(bad, wait=15)
    assert leg.status == "error" and "the model refused" in leg.error

    good = registry.submit(parent="p1", agent_id="b", label="B", query="ok", work=lambda: "fine")
    assert registry.resolve(good, wait=15).status == "done", (
        "a crashed child held its parent's only slot"
    )


def test_cancelling_one_leg_leaves_its_siblings_running(monkeypatch, tmp_path):
    """Per-leg cancel, not a nuke. And each leg runs *its own* work."""
    monkeypatch.setenv(dr.ENV_MAX_CHILDREN, "2")
    registry = _registry(tmp_path)
    gate = threading.Event()
    handles = [
        registry.submit(
            parent="p1", agent_id=n, label=n, query=n,
            # Bind n: a comprehension shares one cell, so an unbound lambda
            # would hand every leg the last name.
            work=(lambda n=n: (gate.wait(15), n)[1]),
        )
        for n in ("a", "b")
    ]

    assert registry.cancel(handles[0]) is True
    gate.set()

    first = registry.resolve(handles[0], wait=15)
    second = registry.resolve(handles[1], wait=15)
    assert first.status == "cancelled" and first.result == ""
    assert second.status == "done" and second.result == "b", (
        f"cancelling one leg took its sibling with it, or ran the wrong work: "
        f"{second.status!r}/{second.result!r}"
    )


# --------------------------------------------------------------------------
# The durable record itself
# --------------------------------------------------------------------------


def test_the_store_refuses_a_handle_that_could_leave_its_directory(tmp_path):
    """A caller-supplied id must never traverse out of the store dir."""
    store = DelegationStore(tmp_path / "d")
    for hostile in ("../escape", "dleg_../../etc/passwd", "/etc/passwd", "nope", ""):
        assert store.path_for(hostile) is None, f"{hostile!r} was accepted as a path"
    assert store.load("../escape") is None
    assert store.save(DelegationLeg(handle="../escape")) is False


def test_a_settled_record_is_pruned_and_a_live_one_is_not(tmp_path, monkeypatch):
    """A durable store that only grows is a slow leak."""
    store_dir = tmp_path / "d"
    store = DelegationStore(store_dir)
    old = time.time() - 40 * 86400

    settled = DelegationLeg(handle="dleg_oldsettled1", status="done", ended_at=old)
    store.save(settled)
    live = DelegationLeg(handle="dleg_liveone0001", status="running", created_at=old)
    store.save(live)
    recent = DelegationLeg(handle="dleg_recentone01", status="done", ended_at=time.time())
    store.save(recent)

    assert store.prune(7) == 1
    assert store.load("dleg_oldsettled1") is None
    assert store.load("dleg_liveone0001") is not None, "a live leg was pruned"
    assert store.load("dleg_recentone01") is not None, "a fresh record was pruned"


def test_the_record_carries_everything_needed_to_re_issue_it(tmp_path):
    """Re-issue after a restart is only possible if the record is complete."""
    registry = _registry(tmp_path)
    handle = registry.submit(
        parent="p1", agent_id="researcher", label="Researcher",
        query="what is the retry policy?", work=lambda: "ok",
    )
    registry.resolve(handle, wait=15)
    raw = DelegationStore(tmp_path / "d").load(handle)
    assert raw.parent == "p1"
    assert raw.agent_id == "researcher"
    assert raw.label == "Researcher"
    assert raw.query == "what is the retry policy?"
    assert raw.status == "done" and raw.result == "ok"
    assert raw.attempts == 1


# --------------------------------------------------------------------------
# Neither the cancel registry nor the in-memory cache may grow without bound
# --------------------------------------------------------------------------


def test_a_settled_leg_releases_its_cancel_bookkeeping(tmp_path):
    """A cancel registry that only grows is a slow leak in a long-lived worker."""
    registry = _registry(tmp_path)
    handle = registry.submit(
        parent="p1", agent_id="a", label="A", query="q", work=lambda: "done"
    )
    assert registry.resolve(handle, wait=15).status == "done"
    assert registry._cancel.tracked() == 0, (
        "a settled leg still holds cancel state; a worker that delegates all "
        "day would accumulate it forever"
    )
    # And the handle is still perfectly resolvable without that state.
    assert registry.resolve(handle).result == "done"


def test_the_in_memory_cache_stays_bounded_and_still_resolves(tmp_path, monkeypatch):
    """Many delegations must not become many resident records.

    The store is the record; the cache is a freshness fast path. Evicting a
    settled leg therefore has to be invisible to a caller holding its handle.
    """
    monkeypatch.setattr(dr, "_LIVE_CACHE_MAX", 4)
    registry = _registry(tmp_path)
    handles = []
    for i in range(20):
        handle = registry.submit(
            parent="p1", agent_id=f"a{i}", label=f"A{i}", query=f"q{i}",
            work=(lambda i=i: f"answer {i}"),
        )
        registry.resolve(handle, wait=15)
        handles.append(handle)

    assert len(registry._live) <= 4, (
        f"the cache grew to {len(registry._live)} settled legs"
    )
    for i, handle in enumerate(handles):
        leg = registry.resolve(handle)
        assert leg is not None, f"{handle} stopped resolving once evicted"
        assert leg.status == "done" and leg.result == f"answer {i}"


def test_forgetting_a_leg_never_untracks_a_live_one(tmp_path):
    """``forget`` is bookkeeping, not cancellation — a live leg must survive it."""
    from swarm.core.team_roster_executor import FanOutCancel

    cancel = FanOutCancel()
    cancel.track("dleg_live000001")
    assert cancel.tracked() == 1
    # A stop event bound for a leg that is still running must not be dropped
    # by an unrelated forget of a different leg.
    stop = threading.Event()
    cancel.bind_stop("dleg_live000001", stop)
    cancel.forget("dleg_other00001")
    assert cancel.tracked() == 1
    assert cancel.forget("dleg_live000001") is True
    assert cancel.forget("dleg_live000001") is False, "forget must be idempotent"
    assert cancel.forget("") is False
    assert cancel.forget("../../etc/passwd") is False
