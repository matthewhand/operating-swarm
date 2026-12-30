"""The Django write-through must never block the event loop that asked for it.

A routine reply is persisted from inside a coroutine. Django's ORM refuses
synchronous access on an event-loop thread, so ``save`` cannot do its own
write-through inline and the fallback — importing the JSON record into an
empty Django thread — has to run somewhere else. It was run in a private
thread pool whose future was then joined with a synchronous ``.result()``,
which parked the loop for the whole database round trip: every concurrent
socket, stream and request on that worker stalled with it.

What is asserted here:

- a slow mirror leaves the loop free to keep scheduling other work;
- the dispatched write is still performed, and is joined by the loop's own
  shutdown rather than abandoned;
- an off-loop caller (a request thread, a background worker) still gets the
  canonical row committed by the time ``save`` returns;
- the routine runner persists from a thread where the ORM is legal.

The first two force the fallback the way production does: the suite runs with
``DJANGO_ALLOW_ASYNC_UNSAFE`` set, so ``save`` would otherwise take its own
inline write path and the mirror would never be reached.

Tests marked *non-regression guard* pass with and without the fix; they are
here to keep both worlds (loop and no loop) working.
"""

from __future__ import annotations

import asyncio
import threading
import time

import pytest
from django.contrib.auth import get_user_model
from django.core.exceptions import SynchronousOnlyOperation

from swarm.core import chat_store
from swarm.core import routines as store

#: Enough ticks at 5ms to prove a 500ms window was not a stall, with room
#: for a loaded CI box.
TICKS_WHILE_MIRRORING = 20
SLOW_MIRROR_SECONDS = 0.5
#: A wait for a worker that never reports is a hang, not a slow test.
WORKER_DEADLINE = 15.0


@pytest.fixture
def operator(db):
    return get_user_model().objects.create_superuser(
        username="operator", password="pw", email="op@example.com"
    )


@pytest.fixture
def isolate(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chats"))
    monkeypatch.setenv(
        "SWARM_AGENT_ROUTINES_PATH", str(tmp_path / "agent_routines.json")
    )
    monkeypatch.setenv("GITHUB_WEBHOOK_SECRET", "test-github-webhook-secret")
    store.reset_routines_cache()
    store.set_instruction_runner(None)
    store.set_live_instruction_runner(None)
    chat_store.reset_operator_key_cache()


def _force_mirror_path(monkeypatch):
    """Make ``save``'s own write-through unavailable, as it is on a live loop.

    ``persist_from_cache_record`` is the ORM write that runs first. On a real
    event-loop thread Django refuses it, and that refusal is what routes the
    record to the mirror. The suite sets ``DJANGO_ALLOW_ASYNC_UNSAFE`` so the
    inline path succeeds here; raising the same exception the ORM raises is
    what puts the test on the path that production takes.
    """
    import swarm.core.chat_repository as chat_repository

    def _refused(*args, **kwargs):
        del args, kwargs
        raise SynchronousOnlyOperation(
            "You cannot call this from an async context."
        )

    monkeypatch.setattr(chat_repository, "persist_from_cache_record", _refused)


def _save(user_key, agent_id, messages, cid):
    return chat_store.save(
        user_key,
        agent_id,
        messages,
        conversation_id=cid,
        session_id=cid,
    )


def _thread_contents(user, agent_id, cid):
    from swarm.core.thread_load import load_thread

    loaded = load_thread(user, agent_id, requested_cid=cid, session_id=cid)
    return [row.get("content") for row in loaded.turns]


async def _await_event(event, what):
    deadline = time.monotonic() + WORKER_DEADLINE
    while not event.is_set():
        assert time.monotonic() < deadline, f"{what} never reported"
        await asyncio.sleep(0.005)


@pytest.mark.django_db(transaction=True)
def test_a_slow_mirror_leaves_the_event_loop_scheduling(
    operator, isolate, monkeypatch
):
    """The loop keeps running for the whole duration of the database write.

    ``save`` on a loop thread cannot do its ORM work inline, so it hands the
    write to a worker. The tick count is read *after* the write finishes, so a
    loop that was blocked for the write scores ~1 and a loop that stayed free
    scores ~100.
    """
    import swarm.core.chat_db as chat_db

    _force_mirror_path(monkeypatch)
    started = threading.Event()
    finished = threading.Event()

    def _slow_mirror(user_key, agent_id, record, **kwargs):
        del user_key, agent_id, record, kwargs
        started.set()
        time.sleep(SLOW_MIRROR_SECONDS)
        finished.set()
        return True

    monkeypatch.setattr(chat_db, "mirror_json_record_to_django", _slow_mirror)

    ticks = 0
    stop = False

    async def _ticker():
        nonlocal ticks
        while not stop:
            ticks += 1
            await asyncio.sleep(0.005)

    async def _drive():
        nonlocal stop
        task = asyncio.create_task(_ticker())
        await asyncio.sleep(0)
        path = _save(
            chat_store.user_key_for(operator),
            "codey",
            [{"role": "user", "content": "first"}],
            "conv-loop-stall",
        )
        assert path is not None
        await _await_event(finished, "the Django mirror")
        stop = True
        await task

    asyncio.run(_drive())

    assert started.is_set(), "the write never ran — a pass here would be vacuous"
    assert finished.is_set()
    assert ticks > TICKS_WHILE_MIRRORING, (
        f"the loop made {ticks} ticks during a {SLOW_MIRROR_SECONDS}s write: "
        "it was blocked, not free"
    )


@pytest.mark.django_db(transaction=True)
def test_the_dispatched_mirror_is_not_abandoned(operator, isolate, monkeypatch):
    """Non-regression guard: off the loop means un-awaited, not dropped.

    The write runs on the loop's executor, and a loop's shutdown joins that
    executor, so the canonical row is committed by the time ``asyncio.run``
    returns. The JSON file is a derived cache; a write that never lands leaves
    the turn in the cache alone.
    """
    _force_mirror_path(monkeypatch)
    cid = "conv-loop-join"
    turns = [
        {"role": "user", "content": "Investigate and fix."},
        {"role": "assistant", "content": "opened pull request"},
    ]

    async def _reply():
        assert _save(chat_store.user_key_for(operator), "codey", turns, cid) is not None

    asyncio.run(_reply())

    assert _thread_contents(operator, "codey", cid) == [
        "Investigate and fix.",
        "opened pull request",
    ]


@pytest.mark.django_db(transaction=True)
def test_an_off_loop_caller_still_gets_a_committed_row(operator, isolate):
    """Non-regression guard: the fix must not make request threads racy.

    No running loop, so the write stays inline and synchronous — a request
    thread is entitled to have the row there when ``save`` returns.
    """
    cid = "conv-loop-offthread"
    turns = [
        {"role": "user", "content": "no loop here"},
        {"role": "assistant", "content": "written inline"},
    ]

    assert _save(chat_store.user_key_for(operator), "codey", turns, cid) is not None

    assert _thread_contents(operator, "codey", cid) == [
        "no loop here",
        "written inline",
    ]


@pytest.mark.django_db
def test_the_routine_reply_is_persisted_off_the_event_loop(tmp_path, monkeypatch):
    """The call site, not the wrapper, is where the freeze was started.

    ``_persist_turn`` is a synchronous Django write called from a coroutine.
    Whatever the wrapper does about that, running it on the loop thread means
    the ORM write is illegal there, and the only way to complete it is to block
    the loop. So the runner must offload the call.
    """
    monkeypatch.setenv(
        "SWARM_AGENT_ROUTINES_PATH", str(tmp_path / "agent_routines.json")
    )
    monkeypatch.setenv("GITHUB_WEBHOOK_SECRET", "test-github-webhook-secret")
    store.reset_routines_cache()
    store.set_instruction_runner(None)
    store.set_live_instruction_runner(None)

    import swarm.core.routine_jobs as jobs

    seen: dict[str, object] = {}
    real_persist = jobs._persist_turn

    def _spy(*args, **kwargs):
        try:
            asyncio.get_running_loop()
            seen["on_loop"] = True
        except RuntimeError:
            seen["on_loop"] = False
        seen["thread"] = threading.current_thread()
        return real_persist(*args, **kwargs)

    class _FakeBlueprint:
        async def run(self, messages, **kwargs):
            del messages, kwargs
            yield "done"

    async def _blueprint(agent_id, params=None):
        del agent_id, params
        return _FakeBlueprint()

    monkeypatch.setattr(jobs, "_persist_turn", _spy)
    monkeypatch.setattr(jobs, "get_blueprint_instance", _blueprint)

    cid = "conv-github-issue-loop"
    asyncio.run(
        store.run_routine_agent_job("codey", "Investigate and fix.", conversation_id=cid)
    )

    assert seen.get("on_loop") is False, (
        "the save still ran on the event-loop thread, where the ORM is illegal "
        "and completing it means blocking the loop"
    )
    assert seen.get("thread") is not threading.current_thread()
    record = store.load_github_event_thread("codey", cid)
    assert record is not None
    assert record["messages"][-1]["content"] == "done"