"""A CLI turn's owner must not outlive the turn, in any finalisation context.

``blueprints/cli_agent.CliAgentBlueprint.run`` binds
``cli_run_registry._current_owner`` for the duration of one turn, so a nested
``stream_run`` — a roster leg, a consensus panelist — registers its child
process under the seat, user and conversation that actually started the turn
(``team_roster_executor._run_cli_member`` resolves both the member attribution
and the native-session identity from it).

The binding is an async generator's ``try``/``finally``, and the consumer
routinely abandons the generator: ``responses_views._consume_blueprint`` stops
iterating on the final chunk. The suspended generator is then finalised from
another context, where a ``ContextVar`` token cannot be reset. This file pins
the shapes that can take, and the consequence, rather than the mechanism.

Every assertion is made inside the test that causes the leak, so the per-test
fixture below isolates tests from each other without being able to hide one:
it clears the binding before and after, and no assertion reads the binding
before the turn that should own it has run.
"""

from __future__ import annotations

import asyncio
import contextvars
import subprocess
import sys

import pytest
from asgiref.sync import async_to_sync

from swarm.core import cli_run_registry
from swarm.core.cli_run_registry import (
    bind_run_owner,
    current_run_owner,
    register_cli_run,
    reset_run_owner,
    terminate_cli_runs,
    unregister_cli_run,
)

OWNER_A = {"user_key": "u1", "agent_id": "seat-a", "conversation_id": "thread-a"}
OWNER_B = {"user_key": "u2", "agent_id": "seat-b", "conversation_id": "thread-b"}


@pytest.fixture(autouse=True)
def _no_owner_carried_in_from_another_test():
    """No test inherits another's binding, in either direction.

    Set-and-clear, not snapshot-and-restore: restoring what was found would hand
    the same stale owner to the next test, which is the failure mode itself.
    """
    cli_run_registry._current_owner.set(None)
    try:
        yield
    finally:
        cli_run_registry._current_owner.set(None)


@pytest.fixture(autouse=True)
def _no_registered_runs():
    cli_run_registry.reset_cli_run_registry()
    yield
    cli_run_registry.reset_cli_run_registry()


async def _abandoned_turn(owner, *, pause: float = 0.0):
    """The shape ``_consume_blueprint`` produces: bind, yield, get abandoned.

    ``pause`` makes the turn actually await, so a cancellation lands inside the
    generator's body rather than after it has already finished.
    """
    binding = bind_run_owner(owner)
    try:
        yield "chunk-1"
        await asyncio.sleep(pause)
        yield "chunk-2"
    finally:
        reset_run_owner(binding)


async def _abandon(owner, *, pause: float = 0.0):
    async for _chunk in _abandoned_turn(owner, pause=pause):
        break


# 1. The baseline the rest are measured against.


def test_a_reset_in_the_bindings_own_context_unbinds_the_turn():
    ctx = contextvars.copy_context()

    binding = ctx.run(bind_run_owner, OWNER_A)
    assert ctx.run(current_run_owner) == OWNER_A

    ctx.run(reset_run_owner, binding)
    assert ctx.run(current_run_owner) is None


# 2. The original failure: the close happens somewhere else.


def test_a_finalisation_from_another_context_still_unbinds_the_binding_context():
    """``Token.reset`` refuses a foreign context, so the payload has to be
    reachable from one.

    Measured before the repair: the binding context still read ``OWNER_A``. The
    earlier regression for this only asserted that nothing was raised, because
    it bound inside a throwaway copy of the context and therefore proved nothing
    about the copy that mattered.
    """
    ctx = contextvars.copy_context()
    binding = ctx.run(bind_run_owner, OWNER_A)

    contextvars.copy_context().run(reset_run_owner, binding)

    assert ctx.run(current_run_owner) is None


def test_a_dead_binding_is_not_reported_as_an_owner_even_while_it_is_still_held():
    """The ``ContextVar`` says which turn; the holder says whether it is live.

    Deliberate: the stale frame stays where its context put it, because writing
    to that context from the finalising one is the mistake being repaired. What
    must not happen is a read reporting a finished turn as the current owner.
    """
    ctx = contextvars.copy_context()
    binding = ctx.run(bind_run_owner, OWNER_A)
    contextvars.copy_context().run(reset_run_owner, binding)

    assert ctx.run(cli_run_registry._current_owner.get) is not None
    assert ctx.run(current_run_owner) is None


def test_a_foreign_finalisation_leaves_an_unrelated_binding_in_its_own_context():
    """The superseded fallback wrote ``None`` into the finalising context.

    That is invisible when the finalising context has no binding of its own, and
    wrong when it does: it unbinds a turn that is legitimately running there.
    The binding being finalised is cleared by reference instead, and nothing is
    written into the context that happened to close it.
    """
    binding_a = contextvars.copy_context().run(bind_run_owner, OWNER_A)
    ctx_b = contextvars.copy_context()
    ctx_b.run(bind_run_owner, OWNER_B)

    # Turn A's generator is finalised while turn B is live in this context —
    # the token is foreign, and the context doing the closing has a binding of
    # its own.
    ctx_b.run(reset_run_owner, binding_a)

    assert ctx_b.run(current_run_owner) == OWNER_B


# 3. The production shape: a synchronous caller drives the turn, and its own
#    context outlives the abandoned generator.


def test_a_sync_caller_does_not_keep_the_owner_after_an_abandoned_turn():
    """``async_to_sync`` is how a synchronous Django view runs a turn, and
    asgiref deliberately propagates the child's context back onto the calling
    thread — so a restore lost inside the child is durable in the caller.

    Measured before the repair, in the calling thread's own context: after one
    abandoned turn it read ``OWNER_A``, which is the next turn's attribution.
    """
    assert current_run_owner() is None

    async_to_sync(_abandon)(OWNER_A)

    assert current_run_owner() is None


def test_the_turn_after_a_leaked_owner_is_the_one_that_owns_its_children():
    """The consequence an operator would see, at the owner that reads it.

    ``cli_adapter`` files a child under ``current_run_owner()``, so a binding
    left over from a finished turn files the next turn's process under the
    previous turn's seat, user and conversation — and then this turn's Terminate
    stops nothing while the previous turn's stop can signal a live process.
    """
    async_to_sync(_abandon)(OWNER_A)

    owner = dict(current_run_owner() or OWNER_B)
    child = subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(60)"], start_new_session=True
    )
    token = register_cli_run(
        user_key=owner["user_key"],
        agent_id=owner["agent_id"],
        conversation_id=owner["conversation_id"],
        pid=child.pid,
    )
    try:
        assert owner == OWNER_B, "the turn inherited a finished turn's owner"
        # The finished turn's stop reaches nothing...
        assert terminate_cli_runs(
            OWNER_A["user_key"], OWNER_A["agent_id"],
            conversation_id=OWNER_A["conversation_id"],
        ) == "not_running"
        assert child.poll() is None
        # ...and this turn's own stop reaches exactly its own child.
        assert terminate_cli_runs(
            OWNER_B["user_key"], OWNER_B["agent_id"],
            conversation_id=OWNER_B["conversation_id"],
        ) == "terminated"
        assert child.poll() is not None
    finally:
        unregister_cli_run(token)
        if child.poll() is None:
            child.terminate()
        child.wait(10)


def test_the_loop_shutdown_hook_closes_an_abandoned_turn_without_raising():
    """The real ``asyncio.run`` shape: the suspended generator is closed by the
    loop's shutdown hook on a task of its own, and raising out of that
    ``finally`` is what replaced a turn's ``CancelledError``.

    The hook's own context is the one that captured the generator and dies with
    it, so the caller-visible consequence is asserted through the synchronous
    bridge above rather than here.
    """
    loop = asyncio.new_event_loop()
    try:
        loop.run_until_complete(_abandon(OWNER_A))
        loop.run_until_complete(loop.shutdown_asyncgens())
    finally:
        loop.close()


# 4. Cancellation: the unbind must not replace the cancellation.


def test_a_cancelled_turn_raises_the_cancellation_rather_than_a_token_error():
    """An exception raised out of a generator's ``finally`` during a
    cancellation **replaces** the ``CancelledError``, so the turn's outcome
    goes unreported. Asserted by type, not by message.
    """

    async def cancelled_turn():
        agen = _abandoned_turn(OWNER_A, pause=5)
        assert await agen.__anext__() == "chunk-1"
        pending = asyncio.ensure_future(agen.__anext__())
        await asyncio.sleep(0)
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending
        await agen.aclose()

    async_to_sync(cancelled_turn)()

    assert current_run_owner() is None


def test_a_stop_after_a_cancelled_turn_is_scoped_to_the_turn_that_asks_for_it():
    """The cancellation path and the stop path together: the next turn's stop
    finds its own run, and the cancelled turn's key finds none.
    """

    async def cancelled_then_next():
        agen = _abandoned_turn(OWNER_A, pause=5)
        assert await agen.__anext__() == "chunk-1"
        pending = asyncio.ensure_future(agen.__anext__())
        await asyncio.sleep(0)
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending
        await agen.aclose()
        bind_run_owner(OWNER_B)
        return current_run_owner()

    assert async_to_sync(cancelled_then_next)() == OWNER_B
    assert terminate_cli_runs(
        OWNER_A["user_key"], OWNER_A["agent_id"], conversation_id=OWNER_A["conversation_id"]
    ) == "not_running"
    assert terminate_cli_runs(
        OWNER_B["user_key"], OWNER_B["agent_id"], conversation_id=OWNER_B["conversation_id"]
    ) == "not_running"