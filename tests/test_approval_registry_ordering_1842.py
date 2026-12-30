"""#1842/#1791 — the tool-approval registry write must precede the emit.

Two closures rest on this ordering and neither pins it.

``#1842``'s closing comment states the ordering as the reason its whole
"0 CONFIRMED RACE" result is trustworthy, and re-derives it:

    ``src/swarm/consumers.py:1325`` — ``pending[approval_id] = future``
    ``src/swarm/consumers.py:1326`` — ``await self.emit_tool_event(...)``
    "The registry write precedes the emit, so a test awaiting the
    tool_approval frame is guaranteed to observe the registry populated."

and then, of ``tests/test_disconnect_cancels_turns_1791.py``:

    "I confirmed independently that reverting the source makes all seven fail."

Re-derived on current ``main`` (``0f62f0b49``; the write is at ``:1579`` and the
emit at ``:1580`` after other work moved it):

- **Delete** the registry write -> ``4 failed, 4 passed``. So the tests do
  depend on the registry write. The dependency is real.
- **Reorder** it to run after the emit -> ``8 passed``. So the *ordering* is not
  pinned by any of them.

Both are true together, and the second is easy to mistake for a decorative test.
It is not one: the tests' barrier is ``await asyncio.wait_for(emitted.wait())``,
which resumes on the next event-loop turn, by which point the reordered write has
already run. The ordering is unpinned, not load-bearing-by-accident.

That gap matters because the ordering is the stated basis for reading every
await-then-assert in the file as a real happens-before edge. These tests pin it,
so a future refactor that publishes the frame before registering the future
cannot pass. The assertion is deliberately taken *inside* the emit, while
``elicit_tool_approval`` is still suspended in ``await``, which is the only
moment the two orderings are distinguishable from a test at all.
"""

from __future__ import annotations

import asyncio
import json
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from swarm.consumers import DjangoChatConsumer


def _consumer() -> DjangoChatConsumer:
    user = MagicMock()
    user.is_authenticated = True
    user.pk = 1
    c = DjangoChatConsumer()
    c.scope = {"user": user, "url_route": {"kwargs": {"conversation_id": "conv-order"}}}
    c.user = user
    c.messages = []
    c.ui_events = []
    c.conversation_id = "conv-order"
    return c


@pytest.mark.asyncio
async def test_cancelling_while_publishing_releases_the_approval():
    consumer = _consumer()
    publishing = asyncio.Event()

    frames = []

    async def blocked_emit(frame):
        frames.append(frame)
        if frame["type"] == "tool_approval":
            publishing.set()
            await asyncio.Future()

    consumer.emit_tool_event = blocked_emit
    approval = asyncio.create_task(consumer.elicit_tool_approval("browser_fixture", {}))
    await asyncio.wait_for(publishing.wait(), 1)
    approval.cancel()
    with pytest.raises(asyncio.CancelledError):
        await approval
    assert consumer._pending_tool_decisions == {}
    assert [frame["type"] for frame in frames] == ["tool_approval", "tool_status"]
    assert frames[1]["id"] == frames[0]["id"]
    assert frames[1]["agent_id"] == frames[0]["agent_id"]
    assert frames[1]["status"] == "denied"


@pytest.mark.asyncio
async def test_the_approval_future_is_registered_before_the_frame_is_published():
    """The registry must already hold the future when the frame leaves.

    Observed from inside the emit, because that is the only vantage point from
    which "before" and "after" differ: by the time an ``emitted.wait()``
    barrier returns, both orderings have already executed both statements.
    """
    consumer = _consumer()
    seen: dict[str, object] = {}

    async def emit(payload: dict) -> None:
        # The consumer is suspended at this await, mid-elicit. Whatever
        # `_pending_tool_decisions` holds right now is the ordering.
        seen["registered_at_emit"] = dict(consumer._pending_tool_decisions)
        seen["frame"] = payload
        # Let the elicitation finish without waiting 300s for a decision.
        seen["future"] = next(iter(seen["registered_at_emit"].values()), None)
        if seen["future"] is not None:
            seen["future"].set_result("deny")

    with (
        patch.object(consumer, "emit_tool_event", new=emit),
        patch.object(consumer, "send", new=AsyncMock()),
        patch.object(consumer, "save_conversation", new=AsyncMock()),
        patch.object(consumer, "delete_conversation", new=AsyncMock()),
    ):
        decision = await asyncio.wait_for(
            consumer.elicit_tool_approval("Bash", {"cmd": "ls"}),
            timeout=2.0,
        )

    assert decision == "deny"
    registered = seen["registered_at_emit"]
    assert registered, (
        "the tool_approval frame was published with nothing in "
        "_pending_tool_decisions: a client that answers Allow/Deny right now "
        "has nothing to resolve, and disconnect cannot cancel what was never "
        "registered"
    )
    assert seen["frame"]["type"] == "tool_approval"
    # The registered future is the one the decision arrived on.
    assert seen["future"] is not None
    # And it is cleaned up afterwards, so a long-lived socket does not grow a
    # registry of settled futures.
    assert consumer._pending_tool_decisions == {}


@pytest.mark.asyncio
async def test_a_disconnect_during_the_emit_window_resolves_the_parked_approval():
    """The ordering is what makes the cancel path reachable at all.

    A disconnect arriving while the frame is in flight must resolve the parked
    future rather than leave the turn holding the agent lock until the 300s
    timeout. This exercises the window the ordering guarantees exists.
    """
    consumer = _consumer()
    parked: list = []
    released = asyncio.Event()

    async def emit(payload: dict) -> None:
        # The operator closes the tab here: the frame is out, the decision is
        # not, which is exactly the window #1791 is about. Snapshot what is
        # parked *now*, then run the real disconnect path against it.
        parked.extend(consumer._pending_tool_decisions.values())
        released.set()
        # Back to the elicitation, which is suspended at this await, so the
        # disconnect sees the same registry the frame was published against.
        for _ in range(100):
            if not consumer._pending_tool_decisions:
                break
            await asyncio.sleep(0.01)
        released.clear()

    with (
        patch.object(consumer, "emit_tool_event", new=emit),
        patch.object(consumer, "send", new=AsyncMock()),
        patch.object(consumer, "save_conversation", new=AsyncMock()),
        patch.object(consumer, "delete_conversation", new=AsyncMock()),
    ):
        approval = asyncio.create_task(
            consumer.elicit_tool_approval("Bash", {"cmd": "rm -rf /"})
        )
        await asyncio.wait_for(released.wait(), timeout=2.0)
        # The real path, not a hand-rolled stand-in: this is what a dropped
        # websocket runs, and it is what resolves _pending_tool_decisions.
        await asyncio.wait_for(consumer.disconnect(1000), timeout=2.0)
        decision = await asyncio.wait_for(approval, timeout=2.0)

    assert parked, "nothing was parked, so the cancel path had nothing to resolve"
    assert decision == "deny", f"a cancelled approval must not proceed: {decision!r}"
    assert consumer._pending_tool_decisions == {}
