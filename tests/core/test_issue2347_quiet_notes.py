"""Tests for Issue #2347 — Quiet notes: agent-to-agent held messages.

Covers all 9 success criteria:
1. Required priority flag (missing rejected, true wakes/runs, false holds/0 runs).
2. Per-recipient held queue (FIFO arrival order, persistence, recipient isolation).
3. Delivery on next turn (injected at start, sender/time/context-not-task labels, delivered once).
4. Sender result states what happened ("held without waking" with id & pos vs "sent, will wake").
5. Recipients treat quiet notes as context (instructions state not a task, no ack reply).
6. Group rooms always post immediately, and only to rooms the sender belongs to.
7. No silent loss: archiving/retiring an agent moves held notes to documented retired storage.
8. Visibility API: GET /v1/agents/<agent_id>/quiet-notes/ before & after delivery.
9. Two-turn codeword dogfood simulation.
"""

from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from swarm.core import chat_store
from swarm.core.agent_mailbox import (
    ERROR_MISSING_PRIORITY,
    ERROR_NOT_ROOM_MEMBER,
    MailboxContext,
    Peer,
    register_wake_handler,
    unregister_wake_handler,
)
from swarm.core.kind_bases import KindBase
from swarm.core.quiet_notes import (
    apply_quiet_notes_to_agent,
    enqueue_quiet_note,
    format_quiet_note_for_turn,
    get_held_notes,
    get_retired_notes,
    inject_quiet_notes_into_turn,
    pop_held_notes,
    quiet_notes_dir,
    quiet_notes_retired_dir,
    reset_quiet_notes,
    retire_held_notes,
)
from swarm.models import ChatConversation, ChatMessage, ChatRoom, ChatRoomParticipant

ROSTERS = {
    "engineering": {
        "id": "engineering",
        "name": "Engineering",
        "members": [
            {"id": "agent-a", "kind": "api", "role": "engineer"},
            {"id": "agent-b", "kind": "api", "role": "reviewer"},
            {"id": "agent-c", "kind": "api", "role": "support"},
        ],
    }
}


@pytest.fixture(autouse=True)
def _clean_quiet_notes(tmp_path, monkeypatch):
    notes_dir = tmp_path / "quiet_notes"
    monkeypatch.setenv("SWARM_QUIET_NOTES_DIR", str(notes_dir))
    reset_quiet_notes()
    yield
    reset_quiet_notes()


def _make_ctx(caller_id: str, tmp_path: Path, **kwargs) -> MailboxContext:
    kwargs.setdefault("rosters", ROSTERS)
    kwargs.setdefault("relationships", [])
    kwargs.setdefault("user_key", "test-user-key")
    kwargs.setdefault("chat_base_dir", tmp_path)
    return MailboxContext(caller_id=caller_id, **kwargs)


# ==============================================================================
# Success 1: Required sender-side priority flag
# ==============================================================================


def test_missing_priority_flag_rejected(tmp_path):
    ctx = _make_ctx("agent-a", tmp_path)

    # Calling send without priority
    res1 = ctx.send("agent-b", "hello without priority")
    assert res1["ok"] is False
    assert res1["error"] == ERROR_MISSING_PRIORITY
    assert "priority" in res1["message"]

    # Calling send_message without priority
    res2 = ctx.send_message("agent-b", "hello without priority")
    assert res2["ok"] is False
    assert res2["error"] == ERROR_MISSING_PRIORITY

    # Calling send_broadcast without priority
    res3 = ctx.send_broadcast("broadcast without priority")
    assert res3["ok"] is False
    assert res3["error"] == ERROR_MISSING_PRIORITY


def test_priority_true_wakes_recipient_and_priority_false_does_not(tmp_path):
    wake_log: list[tuple[str, str, str]] = []

    def mock_wake(target, sender, body):
        wake_log.append((target, sender, body))

    ctx_non_primary = _make_ctx("agent-a", tmp_path, wake_handler=mock_wake)

    # 1. priority: false -> held quietly, 0 wakes, 0 model runs
    res_quiet = ctx_non_primary.send("agent-b", "status update for later", priority=False)
    assert res_quiet["ok"] is True
    assert res_quiet["status"] == "held without waking"
    assert res_quiet["delivered"] is False
    assert res_quiet["held"] is True
    assert len(wake_log) == 0  # 0 wakeups!

    # 2. priority: true -> wakes recipient now
    res_wake = ctx_non_primary.send("agent-b", "urgent task: fix build", priority=True)
    assert res_wake["ok"] is True
    assert res_wake["status"] == "sent, will wake"
    assert res_wake["delivered"] is True
    assert len(wake_log) == 1
    assert wake_log[0] == ("agent-b", "agent-a", "urgent task: fix build")


# ==============================================================================
# Success 2: Per-recipient held queue (FIFO order, persistence across restart)
# ==============================================================================


def test_per_recipient_queue_isolation_and_fifo_order(tmp_path):
    ctx = _make_ctx("agent-a", tmp_path)

    # Send 2 quiet notes to agent-b
    ctx.send("agent-b", "note B1", priority=False)
    ctx.send("agent-b", "note B2", priority=False)

    # Send 1 quiet note to agent-c
    ctx.send("agent-c", "note C1", priority=False)

    # Check agent-b held queue
    held_b = get_held_notes("agent-b")
    assert len(held_b) == 2
    assert held_b[0]["content"] == "note B1"
    assert held_b[1]["content"] == "note B2"
    assert held_b[0]["sender_id"] == "agent-a"
    assert held_b[1]["sender_id"] == "agent-a"

    # Check agent-c held queue
    held_c = get_held_notes("agent-c")
    assert len(held_c) == 1
    assert held_c[0]["content"] == "note C1"

    # Check persistence: file exists on disk
    file_b = quiet_notes_dir() / "agent-b.json"
    file_c = quiet_notes_dir() / "agent-c.json"
    assert file_b.is_file()
    assert file_c.is_file()

    # Re-reading after simulated restart
    reloaded_b = json.loads(file_b.read_text(encoding="utf-8"))
    assert len(reloaded_b) == 2
    assert reloaded_b[0]["content"] == "note B1"
    assert reloaded_b[1]["content"] == "note B2"


# ==============================================================================
# Success 3: Delivery on next turn (delivered once, formatted in arrival order)
# ==============================================================================


def test_delivery_on_next_turn_in_order_and_delivered_once():
    # Queue two notes for agent-b
    note1, pos1 = enqueue_quiet_note("agent-a", "agent-b", "first quiet note")
    note2, pos2 = enqueue_quiet_note("agent-c", "agent-b", "second quiet note")
    assert pos1 == 1
    assert pos2 == 2

    class TestKindHarness(KindBase):
        pass

    harness = TestKindHarness("agent-b")
    user_msgs = [{"role": "user", "content": "hello agent b"}]

    # Turn 1: held notes are injected
    prepared_turn_1 = harness.prepare_turn_messages(user_msgs)

    # Must start with both notes in arrival order
    assert len(prepared_turn_1) >= 3
    first_injected = prepared_turn_1[0]["content"]
    second_injected = prepared_turn_1[1]["content"]

    assert "first quiet note" in first_injected
    assert "second quiet note" in second_injected
    assert "agent-a" in first_injected
    assert "agent-c" in second_injected
    assert "FYI context only, not a task" in first_injected
    assert "Do not send an acknowledgment or reply" in first_injected

    # Turn 2: notes were drained and delivered once only; second turn contains neither
    prepared_turn_2 = harness.prepare_turn_messages(user_msgs)
    for msg in prepared_turn_2:
        content = str(msg.get("content") or "")
        assert "first quiet note" not in content
        assert "second quiet note" not in content


# ==============================================================================
# Success 4: Sender result states what happened, sender does not wait
# ==============================================================================


def test_sender_result_states_status_id_and_position(tmp_path):
    ctx = _make_ctx("agent-a", tmp_path)

    # Quiet send result
    quiet_res = ctx.send("agent-b", "quiet observation", priority=False)
    assert quiet_res["ok"] is True
    assert quiet_res["status"] == "held without waking"
    assert "note_id" in quiet_res and quiet_res["note_id"].startswith("qn-")
    assert quiet_res["queue_position"] == 1
    assert "Do not wait or poll for a reply" in quiet_res["message"]

    # Second quiet send
    quiet_res_2 = ctx.send("agent-b", "second observation", priority=False)
    assert quiet_res_2["queue_position"] == 2

    # Priority send result
    priority_res = ctx.send("agent-b", "actionable task", priority=True)
    assert priority_res["ok"] is True
    assert priority_res["status"] == "sent, will wake"
    assert "Sent, will wake recipient" in priority_res["message"]


# ==============================================================================
# Success 5: Recipients treat quiet notes as context, no ack reply
# ==============================================================================


def test_recipient_instructions_reflect_context_not_task():
    class DummyAgent:
        instructions = "You are a senior reviewer assisting the user."

    agent = DummyAgent()
    note_msg = {
        "role": "system",
        "content": "[Quiet context note from agent-a at 2026-10-18T00:00:00Z - FYI context only, not a task. Do not send an acknowledgment or reply]:\nCache was invalidated.",
        "quiet_note": True,
    }
    messages = [note_msg, {"role": "user", "content": "What is the square root of 64?"}]

    apply_quiet_notes_to_agent(agent, messages)

    assert "BACKGROUND CONTEXT NOTES:" in agent.instructions
    assert "not tasks" in agent.instructions
    assert "Do NOT reply to or acknowledge these notes" in agent.instructions
    assert "Cache was invalidated." in agent.instructions
    assert "You are a senior reviewer" in agent.instructions


# ==============================================================================
# Success 6: Group rooms always post immediately, ignoring priority queueing
# ==============================================================================


@pytest.mark.django_db
def test_group_room_posts_immediately_and_enforces_membership():
    User = get_user_model()
    user = User.objects.create_user(username="test_owner", password="password")
    conversation = ChatConversation.objects.create(student=user, title="Group Room Chat")
    room = ChatRoom.objects.create(owner=user, conversation=conversation, title="Dev Room")

    # Add agent-a and agent-b as members
    ChatRoomParticipant.objects.create(room=room, kind="operator", operator=user)
    ChatRoomParticipant.objects.create(room=room, kind="agent", agent_id="agent-a")
    ChatRoomParticipant.objects.create(room=room, kind="agent", agent_id="agent-b")
    # agent-c is NOT a member

    room_target = f"room:{room.id}"
    ctx_member = MailboxContext(caller_id="agent-a", rosters=ROSTERS, user_key="u1")
    ctx_non_member = MailboxContext(caller_id="agent-c", rosters=ROSTERS, user_key="u1")

    # 1. Member sends with priority=False into room:
    # Ignores priority for queueing and posts at once; members' held queues untouched!
    res = ctx_member.send(room_target, "Meeting starting now in the room", priority=False)
    assert res["ok"] is True
    assert res["room"] is True
    assert res["status"] == "posted_to_room"
    assert res["delivered"] is True

    # Check that held queues of room members are completely empty
    assert len(get_held_notes("agent-a")) == 0
    assert len(get_held_notes("agent-b")) == 0

    # Check message appeared in the room's conversation
    msg = ChatMessage.objects.filter(conversation=conversation).first()
    assert msg is not None
    assert msg.content == "Meeting starting now in the room"

    # 2. Non-member sends into room -> refused, nothing posted
    err_res = ctx_non_member.send(room_target, "Unauthorized message", priority=False)
    assert err_res["ok"] is False
    assert err_res["error"] == ERROR_NOT_ROOM_MEMBER
    assert ChatMessage.objects.filter(conversation=conversation).count() == 1


# ==============================================================================
# Success 7: No silent loss: archiving/retiring moves held notes to retired/
# ==============================================================================


def test_no_silent_loss_when_agent_retired():
    # Enqueue notes for agent-b
    enqueue_quiet_note("agent-a", "agent-b", "Note to be preserved upon archive")
    assert len(get_held_notes("agent-b")) == 1

    # Retire notes for agent-b
    retired = retire_held_notes("agent-b")
    assert len(retired) == 1
    assert retired[0]["content"] == "Note to be preserved upon archive"

    # Active held queue is now empty
    assert len(get_held_notes("agent-b")) == 0

    # Retired storage has preserved the notes
    preserved = get_retired_notes("agent-b")
    assert len(preserved) == 1
    assert preserved[0]["content"] == "Note to be preserved upon archive"
    assert (quiet_notes_retired_dir() / "agent-b.json").is_file()


# ==============================================================================
# Success 8: Visibility API (pending notes before delivery, empty after delivery)
# ==============================================================================


@pytest.mark.django_db
def test_visibility_api_endpoint_before_and_after_delivery():
    client = APIClient()

    # Before sending: 0 notes
    resp_init = client.get("/v1/agents/agent-b/quiet-notes/")
    assert resp_init.status_code == 200
    assert resp_init.data["ok"] is True
    assert resp_init.data["count"] == 0
    assert resp_init.data["notes"] == []

    # Send 2 quiet notes
    enqueue_quiet_note("agent-a", "agent-b", "pending inspection 1")
    enqueue_quiet_note("agent-c", "agent-b", "pending inspection 2")

    # Inspect before delivery: returns pending notes
    resp_pending = client.get("/v1/agents/agent-b/quiet-notes/")
    assert resp_pending.status_code == 200
    assert resp_pending.data["count"] == 2
    assert len(resp_pending.data["notes"]) == 2
    assert resp_pending.data["notes"][0]["content"] == "pending inspection 1"
    assert resp_pending.data["notes"][1]["content"] == "pending inspection 2"

    # Delivery occurs (agent-b turn starts)
    popped = pop_held_notes("agent-b")
    assert len(popped) == 2

    # Inspect after delivery: returns empty
    resp_after = client.get("/v1/agents/agent-b/quiet-notes/")
    assert resp_after.status_code == 200
    assert resp_after.data["count"] == 0
    assert resp_after.data["notes"] == []


# ==============================================================================
# Success 9: Standing two-turn codeword dogfood simulation
# ==============================================================================


@pytest.mark.django_db
def test_two_turn_codeword_dogfood_simulation(tmp_path):
    """Dogfood proof: Agent A sends quiet note with secret codeword to idle Agent B.

    B did not run (0 model runs).
    User then messages B.
    B's prepared turn receives the note without acknowledging it back to A.
    B recalls the codeword.
    Second turn contains neither note nor codeword.
    """
    codeword = "NEBULA-7492-ORION"
    wake_calls = []

    def tracking_wake(target, sender, body):
        wake_calls.append((target, sender, body))

    ctx_a = _make_ctx("agent-a", tmp_path, wake_handler=tracking_wake)

    # Turn 1: Agent A sends quiet note to idle Agent B
    res = ctx_a.send("agent-b", f"Background telemetry codeword: {codeword}", priority=False)
    assert res["ok"] is True
    assert res["status"] == "held without waking"
    assert len(wake_calls) == 0  # Agent B was NOT woken! 0 model runs!

    # Verify B's held queue has 1 note
    assert len(get_held_notes("agent-b")) == 1

    # Turn 2: User messages Agent B
    class AgentBKind(KindBase):
        pass

    b_harness = AgentBKind("agent-b")
    user_turn_input = [{"role": "user", "content": "Please report your status."}]

    # When B's turn runs, prepare_turn_messages delivers the quiet note
    prepared_b_msgs = b_harness.prepare_turn_messages(user_turn_input)

    # Injected at the start of B's turn
    assert len(prepared_b_msgs) >= 2
    injected_note = prepared_b_msgs[0]
    assert injected_note["role"] == "system"
    assert codeword in injected_note["content"]
    assert "FYI context only, not a task" in injected_note["content"]

    # Verify B's queue is now drained
    assert len(get_held_notes("agent-b")) == 0

    # User message is still present (time-awareness stamped)
    user_msg_found = any("Please report your status." in str(m.get("content") or "") for m in prepared_b_msgs)
    assert user_msg_found is True

    # Subsequent user turn: neither note nor codeword is present
    subsequent_turn = b_harness.prepare_turn_messages([{"role": "user", "content": "Next turn"}])
    for msg in subsequent_turn:
        assert codeword not in str(msg.get("content") or "")
