"""#1791 — a dropped websocket must cancel its turn, not orphan it.

The reproduction: the user closes the tab (or navigates away) while an LLM turn
or a gated tool approval is in flight. Two things used to keep running.

1. ``DjangoChatConsumer.disconnect`` cancelled the *watch* tasks and then went
   straight to persistence. It never signalled a cancel, so the turn polled
   ``_cancel_event()`` forever, kept streaming tokens to a dead socket, and
   never released the per-agent lock. On the SPA mux that is a compute leak:
   real inference billed to a connection nobody is reading.

2. Neither ``disconnect`` nor the per-agent Stop resolved the futures parked in
   ``_pending_tool_decisions``. ``elicit_tool_approval`` awaits
   ``asyncio.wait_for(future, timeout=300)``, so a turn interrupted while
   holding a tool approval stayed parked for the full 300s *while holding
   ``_agent_lock``* — the 5-minute agent lockout, and the reason the cancel was
   not merely slow but total.

The fix reuses the one cancellation path that already existed
(``_cancel_current_turn``, the #198 / ADR-017 PR-1 machinery) and extends it to
the tool-approval futures, so Stop and disconnect cannot drift apart again.

These tests assert observable end state, not flag-setting: the turn actually
returns, the elicitation actually resolves, the pending-future registries
actually drain, and the per-agent lock is actually free so the *next* turn does
not queue behind a phantom.
"""

from __future__ import annotations

import asyncio
import json
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from swarm.consumers import DjangoChatConsumer, TurnState, _TURN_STATE_CTX

#: Generous next to "prompt" and miles under ``elicit_tool_approval``'s 300s.
#: A cancel that takes longer than this is the bug, not a slow machine.
PROMPT = 2.0


@pytest.fixture
def user():
    fake = MagicMock()
    fake.is_authenticated = True
    fake.pk = 1
    return fake


@pytest.fixture
def consumer(user):
    c = DjangoChatConsumer()
    c.scope = {"user": user, "url_route": {"kwargs": {"conversation_id": "conv-1791"}}}
    c.user = user
    c.messages = []
    c.ui_events = []
    c.conversation_id = "conv-1791"
    return c


def _patches():
    """Stub the reply boundary so a turn is deterministic and offline."""
    return (
        patch("swarm.consumers.render_to_string", return_value="<div>partial</div>"),
        patch("swarm.demo.is_demo_mode", return_value=True),
    )


def _cancel_polling_responder(entered: asyncio.Event):
    """A turn that keeps working until the consumer's cancel event is set.

    This is what makes the assertions load-bearing: the turn can only end
    because the cancel signal reached it. A test that merely checked the flag
    would pass against a cancel that nothing acts on.
    """

    async def responder(self, contents_div_id, message_text, params=None):
        entered.set()
        while not self._cancel_event().is_set():
            await asyncio.sleep(0.01)
        await self.send(text_data="<div id='x'>Interrupted.</div>")

    return responder


class TestDisconnectStopsTheTurn:
    @pytest.mark.asyncio
    async def test_disconnect_stops_an_active_turn(self, consumer):
        entered = asyncio.Event()
        p_render, p_demo = _patches()
        with p_render, p_demo, patch.object(
            DjangoChatConsumer, "respond_with_demo", _cancel_polling_responder(entered)
        ), patch.object(consumer, "send", new=AsyncMock()), patch.object(
            consumer, "save_conversation", new=AsyncMock()
        ), patch.object(
            consumer, "delete_conversation", new=AsyncMock()
        ):
            turn = asyncio.create_task(
                consumer.receive(json.dumps({"message": "hello", "blueprint": "jeeves"}))
            )
            await asyncio.wait_for(entered.wait(), timeout=PROMPT)
            assert consumer.active_turns, "the turn never registered"

            await asyncio.wait_for(consumer.disconnect(1000), timeout=PROMPT)

            # The turn is not merely flagged — it finished, and fast.
            await asyncio.wait_for(turn, timeout=PROMPT)
        assert turn.done() and turn.exception() is None

    @pytest.mark.asyncio
    async def test_disconnect_drains_active_turns_and_releases_the_seat(self, consumer):
        """No phantom turn, no phantom lock: the next turn must not queue."""
        entered = asyncio.Event()
        p_render, p_demo = _patches()
        with p_render, p_demo, patch.object(
            DjangoChatConsumer, "respond_with_demo", _cancel_polling_responder(entered)
        ), patch.object(consumer, "send", new=AsyncMock()), patch.object(
            consumer, "save_conversation", new=AsyncMock()
        ), patch.object(
            consumer, "delete_conversation", new=AsyncMock()
        ):
            turn = asyncio.create_task(
                consumer.receive(json.dumps({"message": "hello", "blueprint": "jeeves"}))
            )
            await asyncio.wait_for(entered.wait(), timeout=PROMPT)
            agent_id = "jeeves"
            assert consumer._agent_lock(agent_id).locked(), "the turn should hold its seat"

            await asyncio.wait_for(consumer.disconnect(1000), timeout=PROMPT)
            await asyncio.wait_for(turn, timeout=PROMPT)

            # The turn registry is empty — nothing is left claiming the seat.
            assert consumer.active_turns == {}, "a phantom turn survived the disconnect"
            # The per-agent lock is released, so the next turn is not queued
            # behind a phantom hold.
            assert not consumer._agent_lock(agent_id).locked(), (
                "the agent lock outlived the disconnect; the next turn would queue"
            )
            pending_keys = getattr(consumer, "_pending_turn_lock_keys", set())
            assert pending_keys == set(), (
                f"a stale pending lock key survived the disconnect: {pending_keys}"
            )
            # And the next turn really can take the seat immediately.
            async with consumer._hold_turn_lock(agent_id):
                pass

    @pytest.mark.asyncio
    async def test_disconnect_signals_the_legacy_per_socket_cancel_event(self, consumer):
        """Work begun outside a turn (no task-local binding) must stop too."""
        p_render, p_demo = _patches()
        with p_render, p_demo, patch.object(consumer, "send", new=AsyncMock()), patch.object(
            consumer, "save_conversation", new=AsyncMock()
        ), patch.object(consumer, "delete_conversation", new=AsyncMock()):
            await asyncio.wait_for(consumer.disconnect(1000), timeout=PROMPT)
        assert consumer._cancel_event().is_set(), (
            "disconnect left unscoped work on the socket running"
        )


class TestDisconnectResolvesElicitations:
    """The 300s lockout: an interrupted approval must be *resolved*, not timed out."""

    @pytest.mark.asyncio
    async def test_disconnect_resolves_a_pending_tool_approval(self, consumer):
        emitted = asyncio.Event()
        p_render, p_demo = _patches()
        with p_render, p_demo, patch.object(consumer, "send", new=AsyncMock()), patch.object(
            consumer, "save_conversation", new=AsyncMock()
        ), patch.object(consumer, "delete_conversation", new=AsyncMock()), patch.object(
            consumer, "emit_tool_event", new=_emitter(consumer, emitted)
        ):
            approval = asyncio.create_task(
                consumer.elicit_tool_approval("run_shell", {"cmd": "rm -rf /"})
            )
            await asyncio.wait_for(emitted.wait(), timeout=PROMPT)
            assert consumer._pending_tool_decisions, "the approval never registered"

            await asyncio.wait_for(consumer.disconnect(1000), timeout=PROMPT)

            # Resolved, not abandoned and not left to the 300s timeout.
            decision = await asyncio.wait_for(approval, timeout=PROMPT)
        assert decision in {"deny", "interrupted"}, (
            f"a dead client must not hand the agent an allow; got {decision!r}"
        )
        assert consumer._pending_tool_decisions == {}, (
            "the approval future was leaked into the next turn"
        )

    @pytest.mark.asyncio
    async def test_stop_button_also_resolves_a_pending_tool_approval(self, consumer):
        """The Stop button and disconnect share one cancellation path (#1791).

        Before the fix, only the *question* futures were resolved on cancel, so
        the per-agent Stop left a tool approval parked for 300s too.
        """
        emitted = asyncio.Event()
        p_render, p_demo = _patches()
        with p_render, p_demo, patch.object(consumer, "send", new=AsyncMock()), patch.object(
            consumer, "save_conversation", new=AsyncMock()
        ), patch.object(consumer, "delete_conversation", new=AsyncMock()), patch.object(
            consumer, "emit_tool_event", new=_emitter(consumer, emitted)
        ):
            turn = _fake_turn(consumer)
            token = _TURN_STATE_CTX.set(turn)
            try:
                approval = asyncio.create_task(
                    consumer.elicit_tool_approval("write_file", {"path": "a.txt"})
                )
            finally:
                _TURN_STATE_CTX.reset(token)
            await asyncio.wait_for(emitted.wait(), timeout=PROMPT)

            await asyncio.wait_for(
                consumer.receive(
                    json.dumps(
                        {"type": "cancel_turn", "turn_id": turn.turn_id, "agent": "jeeves"}
                    )
                ),
                timeout=PROMPT,
            )
            decision = await asyncio.wait_for(approval, timeout=PROMPT)
        assert decision in {"deny", "interrupted"}
        assert consumer._pending_tool_decisions == {}

    @pytest.mark.asyncio
    async def test_disconnect_resolves_a_pending_ask_user_question(self, consumer):
        emitted = asyncio.Event()
        p_render, p_demo = _patches()
        with p_render, p_demo, patch.object(consumer, "send", new=AsyncMock()), patch.object(
            consumer, "save_conversation", new=AsyncMock()
        ), patch.object(consumer, "delete_conversation", new=AsyncMock()), patch.object(
            consumer, "emit_tool_event", new=_emitter(consumer, emitted)
        ):
            question = asyncio.create_task(
                consumer.elicit_user_question(
                    {"id": "q-1", "ask": "which branch?", "choices": ["main", "dev"]}
                )
            )
            await asyncio.wait_for(emitted.wait(), timeout=PROMPT)
            assert consumer._pending_question_answers

            await asyncio.wait_for(consumer.disconnect(1000), timeout=PROMPT)
            answer = await asyncio.wait_for(question, timeout=PROMPT)
        assert answer == "interrupted"
        assert consumer._pending_question_answers == {}

    @pytest.mark.asyncio
    async def test_a_cancelled_approval_reaches_the_safety_gate_as_not_approved(
        self, consumer
    ):
        """The resolution has to mean something downstream, not just return.

        This is the mechanism behind the stuck ``tool_status`` badge: the
        ``run`` tool badge opened by ``turn_phase.ToolPhaseHooks.on_tool_start``
        only closes at ``on_tool_end``, and the tool only ever reaches that when
        the gate returns. A cancel that resolves the future but lets the run
        proceed on an unapproved call would still hang the badge — and would run
        the tool. Drives the real safety gate with the consumer's own elicit fn.
        """
        from unittest.mock import patch

        from swarm.core.safety import approve_pending_tool_call_async

        emitted = asyncio.Event()
        p_render, p_demo = _patches()
        classified: list[tuple[str, dict]] = []

        def classify(tool_name, arguments):
            classified.append((tool_name, arguments))
            return True  # concerning → the gate must prompt

        with p_render, p_demo, patch.object(consumer, "send", new=AsyncMock()), patch.object(
            consumer, "save_conversation", new=AsyncMock()
        ), patch.object(consumer, "delete_conversation", new=AsyncMock()), patch.object(
            consumer, "emit_tool_event", new=_emitter(consumer, emitted)
        ):
            gate = asyncio.create_task(
                approve_pending_tool_call_async(
                    channel="api",
                    tool_name="run_shell",
                    arguments={"cmd": "rm -rf /"},
                    agent_id="jeeves",
                    classify_fn=classify,
                    elicit_fn=consumer.elicit_tool_approval,
                    safety_assigned=True,
                )
            )
            await asyncio.wait_for(emitted.wait(), timeout=PROMPT)
            await asyncio.wait_for(consumer.disconnect(1000), timeout=PROMPT)
            verdict = await asyncio.wait_for(gate, timeout=PROMPT)

        # the classifier really ran, so the verdict below is the gate's own
        assert classified == [("run_shell", {"cmd": "rm -rf /"})]
        assert verdict.concerned is True
        assert verdict.prompted is True
        assert verdict.approved is False, (
            "a cancelled tool approval came back approved; the tool would have run"
        )

    @pytest.mark.asyncio
    async def test_an_approval_survives_a_disconnect_that_cancels_nothing(self, consumer):
        """Guard the guard: an ordinary approval must still wait for its answer.

        Cancelling everything on every disconnect is only correct because
        disconnect really is terminal for the socket. This keeps the resolution
        path from being mistaken for "approvals are auto-denied".
        """
        emitted = asyncio.Event()
        p_render, p_demo = _patches()
        with p_render, p_demo, patch.object(consumer, "send", new=AsyncMock()), patch.object(
            consumer, "emit_tool_event", new=_emitter(consumer, emitted)
        ):
            approval = asyncio.create_task(
                consumer.elicit_tool_approval("read_file", {"path": "a.txt"})
            )
            await asyncio.wait_for(emitted.wait(), timeout=PROMPT)
            # The socket is still up: a real decision lands and the run resumes.
            await consumer.receive(
                json.dumps({"type": "tool_decision", "id": _only(consumer), "decision": "allow"})
            )
            assert await asyncio.wait_for(approval, timeout=PROMPT) == "allow"


def _emitter(consumer, event: asyncio.Event):
    """An ``emit_tool_event`` replacement that records the frame and signals.

    Bound to ``consumer`` explicitly: patching an *instance* attribute with a
    plain function would leave it unbound, so the call would miss ``self``.
    """

    async def emit(payload):
        event.set()
        await consumer.send(text_data=json.dumps(payload))

    return emit


def _only(consumer) -> str:
    return next(iter(consumer._pending_tool_decisions))


def _fake_turn(consumer):
    """Register a turn so a ``cancel_turn`` frame has something to target."""
    turn = TurnState(turn_id="turn-1791", agent_id="jeeves")
    consumer.active_turns[turn.turn_id] = turn
    return turn
