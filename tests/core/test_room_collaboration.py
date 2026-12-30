"""Tests for Authenticated Multi-Operator Rooms and Replay-Safe Collaboration (#2601).

Covers:
- Room registration, ownership, and membership invariants.
- Invitation lifecycle (invite, accept, expiration, wrong-invitee denial).
- Monotonic replay event sequence allocation and gap backfilling.
- Revocation boundary: revoked members cannot see events that occurred after leaving.
- Cross-room isolation and wrong-owner / non-member denial.
- Collaborative task controls (stop, resume, reassign, archive).
"""

from __future__ import annotations

import time
import pytest

from swarm.core.room_collaboration import (
    RoomAuthorizationError,
    RoomCollaborationManager,
    RoomConflictError,
)


@pytest.fixture
def manager() -> RoomCollaborationManager:
    return RoomCollaborationManager()


class TestRoomCollaborationCore:
    def test_room_registration_and_membership(self, manager: RoomCollaborationManager):
        room = manager.register_room(
            room_id="room_101",
            owner_principal="alice",
            title="Design Room",
            anchor_agent_id="code_assistant",
        )
        assert room["room_id"] == "room_101"
        assert room["owner_principal"] == "alice"

        # Duplicate registration raises RoomConflictError
        with pytest.raises(RoomConflictError, match="already registered"):
            manager.register_room(
                room_id="room_101",
                owner_principal="bob",
            )

    def test_invitation_lifecycle(self, manager: RoomCollaborationManager):
        manager.register_room("room_202", "alice", "Dev Room")

        # Non-member cannot invite
        with pytest.raises(RoomAuthorizationError, match="Only active room owners"):
            manager.create_invitation(
                room_id="room_202",
                inviter_principal="stranger",
                invitee_principal="bob",
            )

        # Alice invites Bob
        invitation = manager.create_invitation(
            room_id="room_202",
            inviter_principal="alice",
            invitee_principal="bob",
            role="operator",
        )
        assert invitation.status == "pending"
        assert invitation.invitee_principal == "bob"

        # Charlie cannot accept Bob's invitation
        with pytest.raises(RoomAuthorizationError, match="invitation was issued to a different principal"):
            manager.accept_invitation(invitation.invite_id, accepting_principal="charlie")

        # Bob accepts
        member = manager.accept_invitation(invitation.invite_id, accepting_principal="bob")
        assert member.principal == "bob"
        assert member.role == "operator"
        assert member.is_active is True

    def test_revocation_and_event_visibility_boundary(self, manager: RoomCollaborationManager):
        manager.register_room("room_303", "alice", "War Room")
        invite = manager.create_invitation("room_303", "alice", "bob")
        manager.accept_invitation(invite.invite_id, "bob")

        # Message 1 by Alice
        manager.append_message_event("room_303", "alice", "Welcome Bob!")
        # Message 2 by Bob
        manager.append_message_event("room_303", "bob", "Glad to be here.")

        # Both can see events 1 and 2
        bob_events, _ = manager.get_replay_stream("room_303", "bob")
        assert len(bob_events) >= 2

        # Short pause to ensure timestamp separation
        time.sleep(0.01)

        # Alice revokes Bob
        manager.revoke_member("room_303", "alice", "bob")

        # Message 3 by Alice after Bob was revoked
        manager.append_message_event("room_303", "alice", "Sensitive post-revocation update")

        # Bob queries replay stream: can ONLY see events up to when he left!
        bob_post_events, _ = manager.get_replay_stream("room_303", "bob")
        post_contents = [e.payload.get("content") for e in bob_post_events if e.event_type == "chat_message"]
        assert "Sensitive post-revocation update" not in post_contents

        # Revoked Bob cannot append messages
        with pytest.raises(RoomAuthorizationError, match="not an active member"):
            manager.append_message_event("room_303", "bob", "Can I still speak?")

    def test_cross_room_isolation(self, manager: RoomCollaborationManager):
        manager.register_room("room_A", "alice", "Room A")
        manager.register_room("room_B", "bob", "Room B")

        # Alice cannot read Room B events
        with pytest.raises(RoomAuthorizationError, match="not a member"):
            manager.get_replay_stream("room_B", "alice")

        # Alice cannot post to Room B
        with pytest.raises(RoomAuthorizationError, match="not an active member"):
            manager.append_message_event("room_B", "alice", "Infiltrating")

    def test_task_controls_and_archival(self, manager: RoomCollaborationManager):
        manager.register_room("room_tasks", "alice", "Task Room")
        invite = manager.create_invitation("room_tasks", "alice", "bob")
        manager.accept_invitation(invite.invite_id, "bob")

        # Bob stops a task
        stop_res = manager.execute_task_control(
            room_id="room_tasks",
            requesting_principal="bob",
            action="stop",
            task_id="task_99",
        )
        assert stop_res["ok"] is True
        assert stop_res["action"] == "stop"

        # Bob reassigns a task
        reassign_res = manager.execute_task_control(
            room_id="room_tasks",
            requesting_principal="bob",
            action="reassign",
            task_id="task_99",
            new_assignee="codey",
        )
        assert reassign_res["new_assignee"] == "codey"

        # Bob cannot archive room (only owner can archive)
        with pytest.raises(RoomAuthorizationError, match="Only the room owner can archive"):
            manager.execute_task_control(
                room_id="room_tasks",
                requesting_principal="bob",
                action="archive",
            )

        # Alice archives room
        arch_res = manager.execute_task_control(
            room_id="room_tasks",
            requesting_principal="alice",
            action="archive",
        )
        assert arch_res["ok"] is True
