"""Focused verification tests for BaseSessionWatchPoller (#2451)."""

import asyncio
import pytest

from swarm.core.session_watch_base import BaseSessionWatchPoller


@pytest.mark.asyncio
async def test_session_watch_poller_backoff_and_queue_bounds():
    now = [100.0]
    ticks = []

    class TestPoller(BaseSessionWatchPoller):
        async def poll_tick(self):
            ticks.append(len(ticks) + 1)
            if len(ticks) == 2:
                raise RuntimeError("transient failure")

    poller = TestPoller(
        interval_seconds=0.01,
        max_interval_seconds=0.1,
        backoff_factor=2.0,
        max_queue_size=3,
        clock=lambda: now[0],
    )

    q = poller.user_queue("user-1")
    for i in range(5):
        q.append({"msg": i})
    assert len(q) == 3
    assert [x["msg"] for x in q] == [2, 3, 4]

    # Run for a few ticks
    task = asyncio.create_task(poller.run_loop())
    await asyncio.sleep(0.05)
    poller.stop()
    await task
    assert len(ticks) >= 2
