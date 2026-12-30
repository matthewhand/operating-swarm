"""Tests for Primary superpower: session review and peer interrogation (#2294).

Pins:
1. Permission gating: Primary allowed, non-Primary denied.
2. Session listing with metadata and group read-only marking.
3. Transcript paging, turn extraction (no hidden reasoning), and secret redaction.
4. Interrogation round trip and two-turn codeword recall bar.
5. Group posting refusal for non-member group rooms.
6. Rig-wide status summary table.
7. Host process activity hint (stretch).
8. Runtime blueprint tool attachment.
"""

from __future__ import annotations

from pathlib import Path
from unittest.mock import MagicMock

import pytest
from django.utils import timezone

from swarm.core.agent_roles import can_review_agent_sessions
from swarm.core.primary_superpower import (
    ERROR_GROUP_READ_ONLY,
    ERROR_ROLE,
    INTERROGATE_TOOL,
    LIST_SESSIONS_TOOL,
    PROCESS_STATUS_TOOL,
    READ_TRANSCRIPT_TOOL,
    STATUS_SUMMARY_TOOL,
    PrimarySuperpowerContext,
    PrimarySuperpowerError,
    attach_to_agent,
    install_primary_superpower_on_blueprint,
)
from swarm.models import ChatConversation, ChatMessage


@pytest.fixture(autouse=True)
def _isolate_settings_and_db(tmp_path, monkeypatch):
    from swarm.core import agent_settings
    from swarm.core.agent_mailbox_acl import reset_mailbox_acl_cache
    from swarm.core.agent_sections import reset_sections_cache

    monkeypatch.setenv(agent_settings.ENV_SETTINGS_PATH, str(tmp_path / "agent_settings.json"))
    monkeypatch.setenv("SWARM_AGENT_SECTIONS_PATH", str(tmp_path / "agent_sections.json"))
    monkeypatch.setenv("SWARM_MAILBOX_ACL_PATH", str(tmp_path / "agent_mailbox_acl.json"))
    reset_sections_cache()
    reset_mailbox_acl_cache()
    yield
    reset_sections_cache()
    reset_mailbox_acl_cache()


def test_permission_gating_primary_allowed_non_primary_denied():
    assert can_review_agent_sessions("primary")
    assert can_review_agent_sessions("os_bot")
    assert can_review_agent_sessions("osbot")
    assert not can_review_agent_sessions("engineer")
    assert not can_review_agent_sessions("skeptic")
    assert not can_review_agent_sessions("gate")
    assert not can_review_agent_sessions("default")
    assert not can_review_agent_sessions("support")
    assert not can_review_agent_sessions("chief_of_staff")

    # Explicit override allows non-primary
    assert can_review_agent_sessions("engineer", explicit_allow=True)

    # Context tool objects
    primary_ctx = PrimarySuperpowerContext(caller_id="primary", caller_role="primary")
    tools = primary_ctx.tool_objects()
    names = {getattr(t, "name", getattr(t, "__name__", "")) for t in tools}
    assert names == {
        LIST_SESSIONS_TOOL,
        READ_TRANSCRIPT_TOOL,
        INTERROGATE_TOOL,
        STATUS_SUMMARY_TOOL,
        PROCESS_STATUS_TOOL,
    }

    # Denied role gets empty tool list
    eng_ctx = PrimarySuperpowerContext(caller_id="codey", caller_role="engineer")
    assert eng_ctx.tool_objects() == []

    # Direct calls on non-primary raise PrimarySuperpowerError
    with pytest.raises(PrimarySuperpowerError) as exc_info:
        eng_ctx.list_agent_sessions("skeptic_a")
    assert exc_info.value.reason == ERROR_ROLE


@pytest.mark.django_db
def test_list_agent_sessions_and_group_read_only_marking():
    ctx = PrimarySuperpowerContext(caller_id="primary", caller_role="primary")

    # Create 1:1 conversation for agent "eng"
    c1 = ChatConversation.objects.create(
        conversation_id="conv-eng-1",
        agent_id="eng",
        title="Refactor auth",
        snippet="Refactoring token validation",
    )
    # Create group conversation where primary is not a member
    c2 = ChatConversation.objects.create(
        conversation_id="conv-group-secret",
        agent_id="eng",
        title="Secret Team Room",
        snippet="Private strategy",
        labels=["group"],
    )
    # Create retired conversation
    c3 = ChatConversation.objects.create(
        conversation_id="conv-retired",
        agent_id="eng",
        title="Deleted session",
        purged_at=timezone.now(),
    )

    res = ctx.list_agent_sessions("eng")
    assert res["ok"]
    assert res["agent_id"] == "eng"
    cids = {s["conversation_id"]: s for s in res["sessions"]}
    assert "conv-eng-1" in cids
    assert not cids["conv-eng-1"]["is_group"]
    assert not cids["conv-eng-1"]["read_only"]

    assert "conv-group-secret" in cids
    assert cids["conv-group-secret"]["is_group"]
    assert cids["conv-group-secret"]["read_only"]  # Primary is not a member -> read-only

    # Purged conversation is omitted
    assert "conv-retired" not in cids


@pytest.mark.django_db
def test_read_session_transcript_paging_and_redaction():
    ctx = PrimarySuperpowerContext(caller_id="primary", caller_role="primary")

    conv = ChatConversation.objects.create(
        conversation_id="conv-paging-test",
        agent_id="codey",
        title="Paging Test",
    )
    # Create 4 sequenced messages
    m1 = ChatMessage.objects.create(
        conversation=conv,
        sender="user",
        content="Task 1: Set key sk-secret-1234567890abcdef",
        extra={"seq": 10},
    )
    m2 = ChatMessage.objects.create(
        conversation=conv,
        sender="assistant",
        content="Understood, setting the key now.",
        extra={"seq": 20},
    )
    m3 = ChatMessage.objects.create(
        conversation=conv,
        sender="assistant",
        content="Done with step 1.",
        extra={"seq": 30},
        tool_call_id="call-42",
    )
    m4 = ChatMessage.objects.create(
        conversation=conv,
        sender="user",
        content="Task 2: Proceed with tests.",
        extra={"seq": 40},
    )

    # Page 1: newest 2 messages
    res_page1 = ctx.read_session_transcript("conv-paging-test", limit=2)
    assert res_page1["ok"]
    assert len(res_page1["turns"]) == 2
    assert res_page1["turns"][0]["seq"] == 30
    assert res_page1["turns"][1]["seq"] == 40
    assert res_page1["has_more"]
    cursor = res_page1["next_cursor"]
    assert cursor == "30"

    # Page 2: older messages before cursor
    res_page2 = ctx.read_session_transcript("conv-paging-test", limit=2, before=cursor)
    assert res_page2["ok"]
    assert len(res_page2["turns"]) == 2
    assert res_page2["turns"][0]["seq"] == 10
    assert res_page2["turns"][1]["seq"] == 20
    # Verify secret redaction on turn 1
    assert "sk-secret-1234567890abcdef" not in res_page2["turns"][0]["content"]
    assert "[REDACTED]" in res_page2["turns"][0]["content"] or "***REDACTED***" in res_page2["turns"][0]["content"]


@pytest.mark.django_db
def test_interrogate_agent_and_two_turn_codeword_round_trip(tmp_path):
    ctx = PrimarySuperpowerContext(
        caller_id="primary",
        caller_role="primary",
        user_key="u1",
        chat_base_dir=tmp_path / "chats",
    )

    codeword = "PHOENIX-992"

    # Turn 1: Primary interrogates agent B ("codey")
    interrogate_res = ctx.interrogate_agent(
        agent_id="codey",
        message=f"Please remember the secret codeword: {codeword}",
    )
    assert interrogate_res["ok"]
    assert interrogate_res["delivered"]
    conv_id = interrogate_res["conversation_id"]
    assert conv_id

    # Primary reads B's session transcript and confirms the codeword appears
    t_res1 = ctx.read_session_transcript(conv_id)
    assert t_res1["ok"]
    contents = [t["content"] for t in t_res1["turns"]]
    assert any(codeword in c for c in contents)

    # Turn 2: Agent B logs an assistant acknowledgment in that session
    conv = ChatConversation.objects.get(conversation_id=conv_id)
    ChatMessage.objects.create(
        conversation=conv,
        sender="assistant",
        content=f"Understood. The codeword is {codeword}.",
        extra={"seq": 100},
    )

    # Primary reads B's transcript again and confirms B recalls the codeword
    t_res2 = ctx.read_session_transcript(conv_id)
    assert t_res2["ok"]
    assistant_turns = [t for t in t_res2["turns"] if t["role"] == "assistant"]
    assert len(assistant_turns) >= 1
    assert any(codeword in t["content"] for t in assistant_turns)


@pytest.mark.django_db
def test_interrogate_refuses_posting_into_non_member_group(monkeypatch):
    ctx = PrimarySuperpowerContext(caller_id="primary", caller_role="primary")

    # Mock team rosters with an isolated team "exec_council" that Primary is not in
    mock_roster = {
        "exec_council": {
            "id": "exec_council",
            "name": "Exec Council",
            "members": [
                {"id": "board_a", "role": "advisor"},
                {"id": "board_b", "role": "advisor"},
            ],
        }
    }
    monkeypatch.setattr("swarm.core.team_rosters.iter_normalized_rosters", lambda: mock_roster)

    res = ctx.interrogate_agent("exec_council", "Status update request")
    assert not res["ok"]
    assert res["error"] == ERROR_GROUP_READ_ONLY


@pytest.mark.django_db
def test_get_agents_status_summary():
    ctx = PrimarySuperpowerContext(caller_id="primary", caller_role="primary")

    # Set up two agents with conversations
    c_eng = ChatConversation.objects.create(
        conversation_id="conv-eng-prod",
        agent_id="codey",
        title="Engine refactor",
        snippet="Implementing streaming parser",
    )
    c_skeptic = ChatConversation.objects.create(
        conversation_id="conv-skep-rev",
        agent_id="skeptic_a",
        title="Reviewing PR",
        snippet="Testing failure cases",
    )

    summary = ctx.get_agents_status_summary()
    assert summary["ok"]
    agents = summary["agents"]
    agent_map = {a["agent_id"]: a for a in agents}
    assert "codey" in agent_map
    assert agent_map["codey"]["latest_session_title"] == "Engine refactor"
    assert agent_map["codey"]["current_task"] == "Implementing streaming parser"

    assert "skeptic_a" in agent_map
    assert agent_map["skeptic_a"]["latest_session_title"] == "Reviewing PR"

    # Status table markdown structure
    table = summary["status_table"]
    assert "| Agent | Role | Latest Session | Last Activity | Current Task | Process Status |" in table
    assert "Engine refactor" in table
    assert "Reviewing PR" in table


def test_runtime_blueprint_attachment():
    primary_ctx = PrimarySuperpowerContext(caller_id="primary", caller_role="primary")
    eng_ctx = PrimarySuperpowerContext(caller_id="codey", caller_role="engineer")

    class FakeAgent:
        def __init__(self, name="bot"):
            self.name = name
            self.tools = []

    class FakeBlueprint:
        def __init__(self):
            self.agent = FakeAgent()
            self.agents = [self.agent]

        def create_starting_agent(self):
            return self.agent

    bp1 = FakeBlueprint()
    attached1 = install_primary_superpower_on_blueprint(bp1, primary_ctx)
    assert len(attached1) == 5
    assert LIST_SESSIONS_TOOL in attached1

    bp2 = FakeBlueprint()
    attached2 = install_primary_superpower_on_blueprint(bp2, eng_ctx)
    assert attached2 == []
    assert len(bp2.agent.tools) == 0
