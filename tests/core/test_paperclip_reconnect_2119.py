"""#2119 acceptance box 6, the ``reconnect`` case: re-observing must not duplicate work.

The other six categories box 6 names have tests in
``tests/core/test_paperclip_remote.py`` -- company isolation, auth errors, invalid
targets, duplicate retry, remote failure, cancellation. ``reconnect`` had none,
and the issue's own implementation direction names the property twice:

    "Reconnect/re-observation must not duplicate work."
    "Wakeup idempotency does not prove issue creation is idempotent"

The distinction these cases draw is the one that matters and is easy to get
backwards. A **read** may legitimately re-issue GETs: a client that dropped its
connection re-reads the issue, the runs and the comments, and every one of those
GETs is a fresh correct observation of the same fact. What must never happen is a
**write**. Re-observing a task that is already running, already finished, or
already cancelled is an observation, and if it produces a POST then every reconnect
in the operator's session becomes another external task -- exactly the duplication
the branch's ``_delegation_key`` exists to prevent.

So each case asserts on the router's own call log: the *set of methods used*, not
the verdict. A green verdict with a POST in the log is a failure here, which is
the property that cannot be asserted by checking ``result.ok``.

The stub is the existing ``_Router`` from ``test_paperclip_remote``: it records
every ``(method, path, body)``, which is what makes "this re-read wrote nothing"
checkable rather than asserted.
"""

from __future__ import annotations

import sys
from pathlib import Path

# The ``router`` fixture is imported from ``test_paperclip_remote`` and then
# shadowed by each test's own ``router`` parameter -- that shadowing *is* the
# reuse, not a redefinition, and it is what keeps one stub server the single
# source of truth for what a Paperclip board answers. Same pattern as
# ``tests/core/test_task_session_liveness.py``.
# ruff: noqa: F811
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from swarm.core.remote_impls.paperclip import (  # noqa: E402
    _paperclip_cancel_task,
    _paperclip_task,
)
from tests.core.test_paperclip_remote import (  # noqa: E402, F401
    RUN,
    TASK,
    _ok,
    _Router,
    _spec,
    router,
)


def _posts() -> list[tuple[str, object]]:
    """Every write the router received, as ``(path, body)``."""
    return [(path, body) for method, path, body in _Router.calls if method == "POST"]


def _finished_task(**over: object) -> dict:
    # ``resultSummary`` is the field the real board carries: the live capture
    # recorded a terminal issue row with no result column at all, which is why
    # the module also reads the agent comment and the run's own summary.
    task = {
        "id": TASK,
        "identifier": "OSI-21",
        "status": "done",
        "title": "write the thing",
        "resultSummary": "the recorded answer",
    }
    task.update(over)
    return task


def _running_task(**over: object) -> dict:
    task = {
        "id": TASK,
        "identifier": "OSI-22",
        "status": "in_progress",
        "title": "write the thing",
    }
    task.update(over)
    return task


# --- a re-read of settled work writes nothing ---------------------------


@pytest.mark.parametrize(
    ("label", "task", "runs", "expected_state"),
    [
        (
            "a task a worker already finished",
            _finished_task(),
            [{"id": RUN, "status": "succeeded", "summary": "done"}],
            "result",
        ),
        (
            "a task still executing",
            _running_task(),
            [{"id": RUN, "status": "running"}],
            "running",
        ),
        (
            "a task whose run was cancelled",
            _running_task(),
            [{"id": RUN, "status": "cancelled"}],
            "cancelled",
        ),
        (
            "a task that failed",
            _running_task(),
            [{"id": RUN, "status": "failed"}],
            "failed",
        ),
    ],
)
def test_reobserving_a_task_never_writes_upstream(
    router: object, label: str, task: dict, runs: list, expected_state: str
) -> None:
    """The core of box 6's reconnect clause, across every execution state.

    Each parameter is a state a reconnect can land in. The verdict must still be
    the right one, and the call log must contain no POST at all.
    """
    _ok(task=task, runs=runs)
    spec = _spec(router)

    result = _paperclip_task(spec, f"paperclip:issue:{TASK}", 10.0)

    assert result.ok, f"{label}: read failed: {result.detail}"
    assert result.data["state"] == expected_state, f"{label}: wrong state projection"
    assert _posts() == [], (
        f"{label}: re-observing a task issued {len(_posts())} write(s) upstream "
        f"{_posts()}. A reconnect must be an observation; each write is another "
        "external task the operator did not ask for."
    )


def test_reobserving_the_same_task_three_times_writes_nothing_and_agrees(
    router: object,
) -> None:
    """What a reconnect actually looks like: the same read, repeated.

    Three reads of one reference must agree on the state -- a re-observation that
    changed its mind would be its own kind of lie -- and must produce writes at no
    point. Also pins that the reads are genuinely repeated rather than cached, so
    "no POST" cannot be satisfied by not talking to the service at all.
    """
    _ok(task=_finished_task(), runs=[{"id": RUN, "status": "succeeded", "summary": "done"}])
    spec = _spec(router)

    states = []
    for _ in range(3):
        result = _paperclip_task(spec, f"paperclip:issue:{TASK}", 10.0)
        assert result.ok, result.detail
        states.append(result.data["state"])

    assert states == ["result", "result", "result"], (
        f"three re-reads disagreed: {states}. A re-observation must be stable."
    )
    reads = [path for method, path, _ in _Router.calls if method == "GET"]
    assert len(reads) >= 3, (
        f"expected the issue to be re-read on each pass, saw {len(reads)} GET(s); "
        "a cached answer cannot prove a reconnect wrote nothing."
    )
    assert _posts() == [], f"three re-reads issued writes: {_posts()}"


def test_a_reconnect_after_a_dropped_response_writes_nothing_either(
    router: object,
) -> None:
    """The realistic sequence: a read is interrupted, then re-issued.

    ``hangs`` makes the router receive the request and then never answer, which is
    what a dropped connection looks like from the client's side. The retry is the
    reconnect. Neither attempt may write.
    """
    _ok(task=_finished_task(), runs=[{"id": RUN, "status": "succeeded", "summary": "done"}])
    _Router.hangs.add(("GET", f"/api/issues/{TASK}"))
    spec = _spec(router)

    dropped = _paperclip_task(spec, f"paperclip:issue:{TASK}", 0.4)
    assert not dropped.ok, "a request that never got an answer must not read as ok"

    _Router.hangs.clear()
    reconnected = _paperclip_task(spec, f"paperclip:issue:{TASK}", 10.0)
    assert reconnected.ok, reconnected.detail
    assert reconnected.data["state"] == "result"

    assert _posts() == [], (
        f"a reconnect after a dropped read issued writes: {_posts()}. Retrying a "
        "read is safe; retrying it as a write is the duplicate this branch exists "
        "to prevent."
    )


def test_cancelling_is_the_one_write_this_bridge_may_perform(router: object) -> None:
    """Guards the boundary of this file's claim.

    ``cancel-task`` *is* a write, and it is legitimate -- so the no-POST property
    above must come from the read op never escalating, not from the router or the
    adapter refusing writes generally. Read first, then cancel, and the log must
    show exactly one POST: the cancellation.
    """
    _ok(task=_running_task(), runs=[{"id": RUN, "status": "running"}])
    _Router.routes[("GET", f"/api/issues/{TASK}/active-run")] = (
        200,
        {"id": RUN, "status": "running"},
    )
    spec = _spec(router)

    assert _paperclip_task(spec, f"paperclip:issue:{TASK}", 10.0).ok
    assert _posts() == [], "the read already wrote; the next assertion would be vacuous"

    cancelled = _paperclip_cancel_task(spec, f"paperclip:issue:{TASK}", 10.0)
    assert cancelled.ok, cancelled.detail

    posts = _posts()
    assert len(posts) == 1, f"expected exactly the cancellation write, got {posts}"
    assert posts[0][0] == f"/api/heartbeat-runs/{RUN}/cancel", (
        f"the only write allowed here is the run cancellation, got {posts[0][0]}"
    )


def test_a_reconnect_cannot_resurrect_a_cancelled_task(router: object) -> None:
    """Cancellation is durable across a re-read, not a transient projection.

    The live capture in the bridge proof recorded the issue row still reading
    ``in_progress`` after its run was cancelled. A re-read that trusted the issue
    row would report ``running`` forever; one that trusts the run row reports
    ``cancelled`` every time. Both reads must agree.
    """
    _ok(
        task=_running_task(),
        runs=[{"id": RUN, "status": "cancelled"}],
        comments=[
            {"id": "c1", "authorType": "agent", "body": "partial work", "deletedAt": None}
        ],
    )
    spec = _spec(router)

    states = [
        _paperclip_task(spec, f"paperclip:issue:{TASK}", 10.0).data["state"] for _ in range(2)
    ]
    assert states == ["cancelled", "cancelled"], (
        f"a cancelled task read back as {states}. Reconnecting must not make "
        "cancelled work look live again."
    )
    assert _posts() == [], f"re-reading a cancelled task issued writes: {_posts()}"


def test_the_company_scope_is_still_enforced_on_every_reconnect(router: object) -> None:
    """Re-observation must not become a scope bypass.

    The scoping preflight runs per call, so a reconnect that skipped it would read
    another company's task. Read with no company scope: refused, and no request of
    any kind reaches the board.
    """
    _ok(task=_finished_task(), runs=[{"id": RUN, "status": "succeeded"}])
    spec = _spec(router, company_id="")

    result = _paperclip_task(spec, f"paperclip:issue:{TASK}", 10.0)

    assert not result.ok, "an unscoped read must be refused"
    assert result.gap, "the refusal must name why, not just fail"
    assert _Router.calls == [], (
        f"an unscoped reconnect still reached the board: {_Router.calls}"
    )
