"""Save-only corrections and explicit, idempotent regeneration."""
import hashlib
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from asgiref.sync import async_to_sync

from swarm.core.chat_db import turn_from_row
from swarm.core.reply_threads import row_link
from swarm.models import ChatConversation


API = "api_agent"
URL = "/chat/thread/?agent=api_agent"


def patch_prompt(client, chat, prompt, *, content="EDIT-UPDATED", expected="EDIT-ORIGINAL"):
    return client.patch(URL, data=json.dumps({
        "conversation_id": chat.pk, "index": 123, "message_id": row_link(prompt)["id"],
        "content": content, "expected_content": expected,
    }), content_type="application/json")


@pytest.fixture
def transcript(django_user_model, client):
    owner = django_user_model.objects.create_user("edit-owner")
    client.force_login(owner)
    chat = ChatConversation.objects.create(student=owner, conversation_id="edit-lan-fixture", agent_id=API)
    prompt = chat.chat_messages.create(sender="user", content="EDIT-ORIGINAL")
    answer = chat.chat_messages.create(sender="assistant", content="EDIT-ORIGINAL", produced_by=API)
    chat.chat_messages.create(sender="user", content="Unrelated later prompt")
    other = chat.chat_messages.create(sender="assistant", content="Unrelated later reply", produced_by=API)
    return chat, prompt, answer, other


@pytest.mark.django_db
def test_save_only_keeps_original_revision_and_answer_on_reload(client, transcript, django_user_model, monkeypatch):
    chat, prompt, answer, other = transcript
    monkeypatch.setattr("swarm.core.agent_sessions.schedule_session_retitle", lambda *_a, **_k: pytest.fail("Save invoked inference"))
    saved = patch_prompt(client, chat, prompt)
    assert saved.status_code == 200, saved.content
    assert not saved.json().get("cli_session_reset")
    reloaded = client.get(URL + "&conversation_id=" + chat.pk).json()
    assert [(row["content"], bool(row.get("stale_after_edit"))) for row in reloaded["messages"]] == [
        ("EDIT-UPDATED", False), ("EDIT-ORIGINAL", True),
        ("Unrelated later prompt", False), ("Unrelated later reply", False),
    ]
    assert reloaded["messages"][1]["produced_by"] == API
    assert "edit_history" not in reloaded["messages"][0]
    from swarm.chat.conversations_mixin import _publish_saved_conversation

    turns = [turn_from_row(row) for row in chat.chat_messages.order_by("id")]
    _publish_saved_conversation(SimpleNamespace(user=chat.student), chat, chat.pk, API, turns, [], ("edit-test", chat.pk))
    prompt.refresh_from_db()
    assert [revision["content"] for revision in prompt.extra["edit_history"]] == ["EDIT-ORIGINAL"]
    assert answer.content == "EDIT-ORIGINAL" and other.content == "Unrelated later reply"
    assert answer.pk == chat.chat_messages.get(sender="assistant", content="EDIT-ORIGINAL").pk
    assert patch_prompt(client, chat, prompt).status_code == 409
    assert patch_prompt(client, chat, prompt, expected="EDIT-UPDATED").status_code == 200
    prompt.refresh_from_db()
    assert len(prompt.extra["edit_history"]) == 1

    outsider = django_user_model.objects.create_user("edit-outsider")
    client.force_login(outsider)
    assert patch_prompt(client, chat, prompt, expected="EDIT-UPDATED").status_code == 403
    prompt.refresh_from_db()
    assert prompt.content == "EDIT-UPDATED"
    assert chat.chat_messages.count() == 4


@pytest.mark.django_db(transaction=True)
def test_edit_regeneration_uses_revised_prompt_and_cancels_without_duplicate(client, transcript, monkeypatch):
    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
    from swarm.consumers import DjangoChatConsumer, TurnState
    from swarm.core import time_awareness, turn_seam, usage_guardrails
    from swarm.core.reply_threads import thread_view

    chat, prompt, answer, _ = transcript
    # This socket deliberately loaded the old revision before the HTTP edit.
    socket = DjangoChatConsumer()
    socket.user = chat.student
    socket.conversation_id = chat.pk
    socket.active_agent = API
    socket.messages = [turn_from_row(row) for row in chat.chat_messages.order_by("id")]
    socket.ui_events = []
    socket.send = AsyncMock()
    socket._emit_context_usage = AsyncMock()
    assert patch_prompt(client, chat, prompt).status_code == 200
    assert chat.chat_messages.count() == 4

    bp = object.__new__(ChatbotBlueprint)
    bp._config = {}
    bp.blueprint_id = API
    bp.create_starting_agent = lambda **_: SimpleNamespace(instructions="", tools=[], mcp_servers=[])
    monkeypatch.setattr("swarm.views.utils.get_blueprint_instance", AsyncMock(return_value=bp))
    monkeypatch.setattr(usage_guardrails, "shared_ledger", lambda: None)
    monkeypatch.setattr(time_awareness, "is_time_awareness_enabled", lambda *_: False)
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    monkeypatch.delenv("SWARM_DEBUG", raising=False)

    prompt.refresh_from_db()
    target = {
        "conversation": chat.pk, "parent": row_link(prompt)["id"],
        "version": hashlib.sha256(prompt.content.encode()).hexdigest(),
    }
    calls = []
    cancel = False
    state = TurnState("edit-regenerate", API)
    socket._current_turn = lambda: state
    socket._cancel_event = lambda: state.cancel_event
    socket.active_turns[state.turn_id] = state

    async def runner(_agent, messages, **_kwargs):
        calls.append(messages)
        if cancel:
            await socket._cancel_current_turn(agent_id=API, turn_id=state.turn_id)
            return None
        return SimpleNamespace(final_output="EDIT-UPDATED")

    monkeypatch.setattr(turn_seam, "run_with_turn_seam", runner)
    regenerate = async_to_sync(socket._run_chat_turn_body)
    instruction = "Answer the revised original message above."
    frame = {"client_send_id": "edit-regeneration-proof"}
    regenerate(frame, instruction, API, {"reply_to": target})
    regenerate(frame, instruction, API, {"reply_to": target})
    assert calls == [[
        {"role": "user", "content": "EDIT-UPDATED"},
        {"role": "user", "content": "> EDIT-UPDATED\n\n" + instruction},
    ]]
    thread = thread_view(chat.student, chat.pk, API, row_link(prompt)["id"])
    assert [(row["role"], row["text"]) for row in thread["messages"]] == [
        ("user", "EDIT-UPDATED"), ("user", instruction), ("assistant", "EDIT-UPDATED"),
    ]
    assert chat.chat_messages.get(sender="assistant", content="EDIT-UPDATED").produced_by == API
    answer.refresh_from_db()
    assert answer.content == "EDIT-ORIGINAL" and answer.extra["stale_after_edit"] is True

    cancel = True
    state = TurnState("edit-regenerate-cancelled", API)
    socket.active_turns[state.turn_id] = state
    frame = {"client_send_id": "edit-regeneration-cancelled"}
    regenerate(frame, instruction, API, {"reply_to": target})
    assert state.cancel_event.is_set()
    regenerate(frame, instruction, API, {"reply_to": target})
    assert len(calls) == 2
    assert chat.chat_messages.filter(sender="assistant", content="EDIT-UPDATED").count() == 1
    assert chat.chat_messages.filter(sender="user", content=instruction).count() == 2
    assert any("Interrupted." in call.kwargs["text_data"] for call in socket.send.call_args_list)


@pytest.mark.django_db
def test_existing_edit_from_an_older_client_is_labelled_without_reconstructing_text(client, transcript):
    chat, prompt, answer, _ = transcript
    prompt.content = "Edited before this release"
    prompt.extra = {"edited": True}
    prompt.save(update_fields=["content", "extra"])
    rows = client.get(URL + "&conversation_id=" + chat.pk).json()["messages"]
    assert rows[1]["stale_after_edit"] is True
    assert rows[1]["content"] == answer.content
    assert "stale_after_edit" not in rows[3]
    prompt.refresh_from_db()
    assert prompt.extra == {"edited": True}


@pytest.mark.django_db
def test_editing_prompt_replaces_pending_question_in_same_thread(client, transcript):
    from swarm.core.decision_attention import KEY, decision_status, pending_agents, pending_decision, settle_locked

    chat, prompt, answer, _ = transcript
    from swarm.core.decision_question import format_decision_question

    answer.content = format_decision_question(ask="Which option?", choices=["One", "Two"])
    attention = pending_decision(answer.content)
    assert attention is not None
    answer.extra = {KEY: attention, "reply_link": {"id": "fixture-question"}}
    answer.save(update_fields=["content", "extra"])
    assert pending_agents(chat.student) == [API]
    assert patch_prompt(client, chat, prompt).status_code == 200
    answer.refresh_from_db()
    assert decision_status(answer.content, answer.extra)["state"] == "replaced"
    assert pending_agents(chat.student) == []
    with pytest.raises(PermissionError):
        settle_locked(chat, {"message": "fixture-question", "version": attention["version"]}, "answered")


@pytest.mark.django_db
def test_provider_switched_history_is_kept_on_edit(client, transcript):
    chat, prompt, _, _ = transcript
    events = [{"role":"status", "kind":"provider_switch", "provider_switch":{"id":"existing-switch"}}]
    chat.ui_events = events
    chat.save(update_fields=["ui_events"])
    assert patch_prompt(client, chat, prompt).status_code == 409
    prompt.refresh_from_db()
    chat.refresh_from_db()
    assert prompt.content == "EDIT-ORIGINAL"
    assert chat.ui_events == events
