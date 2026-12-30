"""Handoff is announced; ``as_tool`` is not.

The two peer channels a seat graph can wire have opposite doctrine, and this
file pins both halves of that:

* a **handoff** transfers control, so the transfer is announced in chat
  (:func:`swarm.core.turn_phase.emit_handoff` → ``{"type": "handoff"}``);
* an **as_tool** subtask is silent, and the only frame it produces is
  ``tool_status`` — never a notice.

The client-side contract is pinned by reproduction rather than import, the same
way ``tests/core/test_turn_phase.py`` pins ``CLIENT_TOOL_STATUSES``: the
literal field names ``parseToolJsonFrame`` reads in
``webui/frontend/src/lib/chatWs.ts``. If the SPA's parser changes, this file
must change with it.
"""

from __future__ import annotations

import json
from typing import Any

import pytest
from agents import Agent

from swarm.core.handoff_notice import (
    HANDOFF_ARROW,
    group_handoff_provenance,
    handoff_notice_text,
    persist_handoff_message,
)
from swarm.core.safety import (
    CHANNEL_API,
    CHANNEL_CLI,
    CHANNEL_REMOTE,
    SafetySession,
    install_safety_session,
    reset_safety_session,
)
from swarm.core.transcript_roles import is_chrome_message, messages_for_model
from swarm.core.turn_phase import ToolPhaseHooks, emit_handoff

#: The keys `parseToolJsonFrame` reads off a ``handoff`` frame.
CLIENT_HANDOFF_FIELDS = frozenset({"type", "id", "text", "from_agent", "to_agent", "agent_id"})


class Recorder:
    def __init__(self) -> None:
        self.frames: list[dict[str, Any]] = []

    def __call__(self, payload: dict[str, Any]) -> None:
        self.frames.append(payload)

    def of_type(self, type_: str) -> list[dict[str, Any]]:
        return [f for f in self.frames if f.get("type") == type_]


def make_session(*, agent_id: str = "codey", emit: Any = None) -> SafetySession:
    return SafetySession(agent_id=agent_id, channel=CHANNEL_API, emit_fn=emit)


class TestHandoffNoticeText:
    def test_names_both_seats(self):
        assert handoff_notice_text("CoS", "Engineer") == "handoff: CoS → Engineer"

    def test_matches_the_existing_chrome_grammar(self):
        # `{kind}: {from} → {to}` — the same line `formatDropdownStatus` writes
        # for a routing change, so both kinds of chat chrome render one way.
        assert handoff_notice_text("api", "cli").startswith("handoff: ")
        assert HANDOFF_ARROW in handoff_notice_text("api", "cli")

    def test_unnamed_callee_is_not_a_notice(self):
        # "handed off to nobody" says nothing, and a blank arrow target would
        # render as chrome for a transfer that never happened.
        assert handoff_notice_text("CoS", "") == ""
        assert handoff_notice_text("CoS", None) == ""
        assert handoff_notice_text("CoS", "   ") == ""

    def test_unnamed_caller_still_names_the_callee(self):
        assert handoff_notice_text("", "Engineer") == "handoff → Engineer"

    def test_surrounding_whitespace_is_trimmed(self):
        assert handoff_notice_text(" CoS ", " Engineer ") == "handoff: CoS → Engineer"


class TestEmitHandoff:
    async def test_frame_shape_is_what_the_client_parses(self):
        rec = Recorder()
        token = install_safety_session(make_session(agent_id="software_dev", emit=rec))
        try:
            await emit_handoff("sw:handoff:0", "CoS", "Engineer")
        finally:
            reset_safety_session(token)

        assert len(rec.frames) == 1
        frame = rec.frames[0]
        assert set(frame) == set(CLIENT_HANDOFF_FIELDS)
        assert frame["type"] == "handoff"
        assert frame["id"] == "sw:handoff:0"
        assert frame["text"] == "handoff: CoS → Engineer"
        assert frame["from_agent"] == "CoS"
        assert frame["to_agent"] == "Engineer"
        assert frame["agent_id"] == "software_dev"

    async def test_unnamed_callee_emits_nothing(self):
        rec = Recorder()
        token = install_safety_session(make_session(emit=rec))
        try:
            await emit_handoff("sw:handoff:0", "CoS", "")
        finally:
            reset_safety_session(token)
        assert rec.frames == []

    async def test_no_session_emits_nothing_and_does_not_raise(self):
        from swarm.core.safety import current_safety_session

        assert current_safety_session() is None
        await emit_handoff("sw:handoff:0", "CoS", "Engineer")

    async def test_a_raising_emit_fn_never_breaks_the_turn(self):
        # The builder propagates (as `emit_tool_status` does); swallowing is
        # the hook's job, and the hook is what a turn actually runs through.
        def boom(_payload: dict[str, Any]) -> None:
            raise RuntimeError("socket is gone")

        token = install_safety_session(make_session(emit=boom))
        hooks = ToolPhaseHooks()
        try:
            await hooks.on_handoff(None, Agent(name="engineer"), Agent(name="cos"))
            await hooks.on_tool_start(None, Agent(name="cos"), object())
        finally:
            reset_safety_session(token)


class TestOnHandoffAnnounces:
    """The SDK's call shape, read from ``agents/_run_impl.py:978-982``:

        await agent.hooks.on_handoff(context_wrapper, agent=new_agent, source=agent)

    i.e. the hook fires on the *caller's* hooks, ``source`` is the caller, and
    ``agent`` is the callee about to become the user-facing speaker.
    """

    async def test_announces_the_transfer(self):
        rec = Recorder()
        token = install_safety_session(make_session(agent_id="software_dev", emit=rec))
        source = Agent(name="coding-requirements-gate")
        target = Agent(name="engineer")
        try:
            await ToolPhaseHooks().on_handoff(None, target, source)
        finally:
            reset_safety_session(token)

        assert len(rec.frames) == 1
        frame = rec.frames[0]
        assert frame["type"] == "handoff"
        # Source and callee must not be swapped: the notice reads as
        # "<who gave it up> → <who now speaks>".
        assert frame["from_agent"] == "coding-requirements-gate"
        assert frame["to_agent"] == "engineer"
        assert frame["text"] == "handoff: coding-requirements-gate → engineer"

    async def test_ids_are_unique_per_handoff(self):
        # Two handoffs in one turn must not collapse into one notice row, so
        # the id cannot be derived from the seat names alone.
        rec = Recorder()
        token = install_safety_session(make_session(emit=rec))
        hooks = ToolPhaseHooks()
        source = Agent(name="cos")
        try:
            await hooks.on_handoff(None, Agent(name="engineer"), source)
            await hooks.on_handoff(None, Agent(name="engineer"), source)
        finally:
            reset_safety_session(token)

        ids = [f["id"] for f in rec.of_type("handoff")]
        assert len(ids) == 2
        assert ids[0] != ids[1]

    async def test_a_nameless_party_emits_nothing(self):
        rec = Recorder()
        token = install_safety_session(make_session(emit=rec))
        try:
            await ToolPhaseHooks().on_handoff(None, Agent(name="engineer"), object())
        finally:
            reset_safety_session(token)
        assert rec.frames == []

    async def test_still_chains_a_previous_hook(self):
        seen: list[tuple[str, str]] = []

        class Previous:
            async def on_handoff(self, context: Any, agent: Any, source: Any) -> None:  # noqa: ARG002
                seen.append((getattr(source, "name", ""), getattr(agent, "name", "")))

        rec = Recorder()
        token = install_safety_session(make_session(emit=rec))
        try:
            await ToolPhaseHooks(previous=Previous()).on_handoff(
                None, Agent(name="engineer"), Agent(name="cos")
            )
        finally:
            reset_safety_session(token)

        assert seen == [("cos", "engineer")]
        assert len(rec.of_type("handoff")) == 1

    async def test_a_raising_chained_hook_does_not_suppress_the_notice(self):
        class Previous:
            async def on_handoff(self, context: Any, agent: Any, source: Any) -> None:  # noqa: ARG002
                raise RuntimeError("third-party hook exploded")

        rec = Recorder()
        token = install_safety_session(make_session(emit=rec))
        try:
            await ToolPhaseHooks(previous=Previous()).on_handoff(
                None, Agent(name="engineer"), Agent(name="cos")
            )
        finally:
            reset_safety_session(token)
        assert len(rec.of_type("handoff")) == 1


class TestTheTwoChannelsStayApart:
    """Doctrine, as two properties rather than one behaviour.

    An ``as_tool`` subtask is a ``FunctionTool`` by the time the SDK runs it, so
    the only way it can reach the wire is ``on_tool_start`` / ``on_tool_end``.
    """

    async def test_a_tool_call_never_emits_a_handoff_notice(self):
        from agents.tool import function_tool

        @function_tool
        def consult_engineer(query: str) -> str:  # noqa: ARG001 - SDK reads the schema
            """Ask the engineer seat."""
            return "done"

        rec = Recorder()
        token = install_safety_session(make_session(emit=rec))
        hooks = ToolPhaseHooks()
        agent = Agent(name="coding-requirements-gate")
        context = None
        try:
            await hooks.on_tool_start(context, agent, consult_engineer)
            await hooks.on_tool_end(context, agent, consult_engineer, "done")
        finally:
            reset_safety_session(token)

        assert rec.of_type("handoff") == []
        assert len(rec.of_type("tool_status")) == 2

    async def test_the_tool_frame_never_carries_a_notice(self):
        rec = Recorder()
        token = install_safety_session(make_session(emit=rec))
        hooks = ToolPhaseHooks()
        agent = Agent(name="coding-requirements-gate")
        try:
            await hooks.on_tool_start(None, agent, object())
        finally:
            reset_safety_session(token)

        frame = rec.frames[0]
        assert frame["type"] == "tool_status"
        # A subagent must not be nameable as the speaker through the silent
        # channel, so no notice text rides along on it.
        assert "text" not in frame
        assert "from_agent" not in frame
        assert "to_agent" not in frame


class TestPersistHandoffMessage:
    def test_lands_as_chrome_and_never_a_model_turn(self):
        turns: list[dict[str, Any]] = [{"role": "user", "content": "ship it", "seq": 0}]
        events: list[dict[str, Any]] = []
        payload = {
            "type": "handoff",
            "from_agent": "coding-requirements-gate",
            "to_agent": "engineer",
        }
        persist_handoff_message(turns, payload, events=events)

        assert len(turns) == 1, "the notice must not join the model-turn list"
        assert len(events) == 1
        row = events[0]
        assert row["role"] == "status"
        assert row["content"] == "handoff: coding-requirements-gate → engineer"
        assert is_chrome_message(row)

    def test_stays_out_of_the_model_payload(self):
        turns: list[dict[str, Any]] = [{"role": "user", "content": "ship it", "seq": 0}]
        events: list[dict[str, Any]] = []
        persist_handoff_message(
            turns,
            {"type": "handoff", "from_agent": "cos", "to_agent": "engineer"},
            events=events,
        )
        rendered = messages_for_model(turns)
        assert "handoff" not in " ".join(str(t) for t in rendered)

    def test_repeated_frames_do_not_stack_duplicates(self):
        turns: list[dict[str, Any]] = []
        events: list[dict[str, Any]] = []
        payload = {"type": "handoff", "from_agent": "cos", "to_agent": "engineer"}
        persist_handoff_message(turns, payload, events=events)
        persist_handoff_message(turns, payload, events=events)
        assert len(events) == 1

    def test_a_repeated_transfer_gets_a_second_row(self):
        # A circle that returns to the same seat twice really did hand off
        # twice, so deduping on the text would lose a genuine event.
        turns: list[dict[str, Any]] = []
        events: list[dict[str, Any]] = []
        persist_handoff_message(
            turns,
            {"type": "handoff", "from_agent": "tester", "to_agent": "engineer"},
            events=events,
        )
        persist_handoff_message(
            turns,
            {"type": "handoff", "from_agent": "engineer", "to_agent": "tester"},
            events=events,
        )
        assert len(events) == 2

    def test_without_events_it_is_a_no_op(self):
        turns: list[dict[str, Any]] = []
        persist_handoff_message(
            turns,
            {"type": "handoff", "from_agent": "cos", "to_agent": "engineer"},
        )
        assert turns == []

    def test_an_unnamed_callee_persists_nothing(self):
        turns: list[dict[str, Any]] = []
        events: list[dict[str, Any]] = []
        persist_handoff_message(
            turns, {"type": "handoff", "from_agent": "cos"}, events=events
        )
        assert events == []


class TestFramesReachEveryChannel:
    @pytest.mark.parametrize(
        "channel", [CHANNEL_API, CHANNEL_CLI, CHANNEL_REMOTE], ids=str
    )
    async def test_emits_on_cli_and_remote_too(self, channel: str) -> None:
        # Same reasoning as `tool_status`: the gate is "may we tell the UI
        # what happened", not "may this seat ask a human to approve a tool".
        # A seat that can run an openai-agents graph can announce a handoff.
        rec = Recorder()
        token = install_safety_session(
            SafetySession(agent_id="seat", channel=channel, emit_fn=rec)
        )
        try:
            await emit_handoff("seat:handoff:0", "cos", "engineer")
        finally:
            reset_safety_session(token)
        assert len(rec.of_type("handoff")) == 1


class TestTheConsumerPersistsTheNotice:
    """The notice has to survive a reload, and `_persist_completed_turn` saves
    ``self.messages`` wholesale at the end of every turn — so the row must be
    written *there*. A client that appended it out-of-band would watch it get
    overwritten by the turn's own save.
    """

    @pytest.mark.asyncio
    async def test_lands_in_ui_events_and_still_reaches_the_socket(self) -> None:
        from unittest.mock import AsyncMock, patch

        from swarm.consumers import DjangoChatConsumer

        consumer = DjangoChatConsumer.__new__(DjangoChatConsumer)
        consumer.messages = [{"role": "user", "content": "ship it"}]
        consumer.ui_events = []
        consumer.conversation_id = "conv-1"

        with patch.object(consumer, "send", new_callable=AsyncMock) as send:
            await DjangoChatConsumer.emit_tool_event(
                consumer,
                {
                    "type": "handoff",
                    "id": "sw:handoff:0",
                    "from_agent": "coding-requirements-gate",
                    "to_agent": "engineer",
                    "agent_id": "software_dev",
                },
            )

        assert consumer.ui_events[0]["role"] == "status"
        assert consumer.ui_events[0]["content"] == (
            "handoff: coding-requirements-gate → engineer"
        )
        assert is_chrome_message(consumer.ui_events[0])
        assert len(consumer.messages) == 1, "the notice must stay off the turn list"

        frames = "".join(
            call.kwargs.get("text_data") or call.args[0]
            for call in send.await_args_list
        )
        assert '"type": "handoff"' in frames


def test_group_handoff_provenance_uses_the_running_concurrent_roster(monkeypatch):
    members = [
        {"id": "writer-cli", "name": "Writer"},
        {"id": "reviewer-cli", "name": "Reviewer"},
    ]
    roster = {"members": members, "sequential": False}
    monkeypatch.setattr("swarm.core.team_rosters.get_roster", lambda _: roster)

    def resolve(source, target, group="squad", conversation="team-squad"):
        return group_handoff_provenance(
            {"from_agent": source, "to_agent": target, "team_id": "untrusted"},
            group,
            conversation,
        )

    assert resolve("Writer", "reviewer-cli") == "squad"
    assert resolve("writer-cli", "Reviewer") == "squad"
    assert resolve("Writer", "writer-cli") == ""
    assert resolve("Writer", "unrelated-agent") == ""
    assert resolve("Writer", "Reviewer", group="", conversation="team-squad") == ""
    assert resolve("Writer", "Reviewer", conversation="dm-writer") == ""

    members.append({"id": "another-writer", "name": "Writer"})
    assert resolve("Writer", "Reviewer") == ""
    assert resolve("writer-cli", "Reviewer") == "squad"
    roster["sequential"] = True
    assert resolve("writer-cli", "Reviewer") == ""


def test_group_handoff_persists_the_same_target_without_adding_a_model_turn():
    turns, events = [], []
    persist_handoff_message(
        turns,
        {"from_agent": "Writer", "to_agent": "Reviewer", "team_id": "squad"},
        events=events,
    )

    assert not turns
    assert events[0]["role"] == "status"
    assert json.loads(events[0]["content"]) == {
        "type": "group_handoff",
        "team_id": "squad",
        "text": "handoff: Writer → Reviewer",
    }
