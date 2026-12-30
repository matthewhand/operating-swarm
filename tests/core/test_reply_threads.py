"""Identity, scope and lifecycle checks for reply navigation."""

import hashlib

import pytest

from swarm.core import chat_repository as repo
from swarm.core.chat_db import extra_from_turn, turn_from_row
from swarm.core.thread_load import public_message
from swarm.models import ChatConversation, ChatMessage

pytestmark = pytest.mark.django_db
VERSION = hashlib.sha256(b"One same line").hexdigest()


@pytest.fixture
def owner(django_user_model, client):
    user = django_user_model.objects.create_user("owner")
    client.force_login(user)
    chat = ChatConversation.objects.create(student=user, conversation_id="desk", agent_id="lead")
    for _ in range(2):
        ChatMessage.objects.create(conversation=chat, sender="assistant", content="One same line")
    return chat


def read(client, **params):
    return client.get("/chat/replies/", {"conversation_id": "desk", "agent_id": "lead", **params})


def test_historical_transport_failure_cannot_be_a_reply_root(owner, client):
    from swarm.core.reply_threads import prepare_reply, row_link

    failed = ChatMessage.objects.create(
        conversation=owner, sender="assistant", content="Previous provider failure",
        extra={"dispatch_failed": True},
    )
    request = {
        "conversation": "desk",
        "parent": row_link(failed)["id"],
        "version": hashlib.sha256(failed.content.encode()).hexdigest(),
    }
    assert read(client, message_id=request["parent"]).status_code == 404
    with pytest.raises(PermissionError):
        prepare_reply(owner.student, "desk", "lead", request)

    # Unmarked historical prose stays a genuine candidate for Reply.
    genuine = owner.chat_messages.first()
    request.update(parent=row_link(genuine)["id"], version=VERSION)
    assert prepare_reply(owner.student, "desk", "lead", request)["root"] == request["parent"]


def test_duplicate_text_nested_selection_and_removal(owner, client):
    from swarm.core.reply_threads import prepare_reply, row_link

    first, second = owner.chat_messages.order_by("id")
    a, b = row_link(first)["id"], row_link(second)["id"]
    assert a != b
    link = prepare_reply(owner.student, "desk", "lead", {"conversation": "desk", "version": VERSION, "parent": b, "selection": "same"})
    row = ChatMessage.objects.create(conversation=owner, sender="user", content="Follow", extra={"reply_link": link})
    nested = prepare_reply(owner.student, "desk", "lead", {"conversation": "desk", "version": hashlib.sha256(b"Follow").hexdigest(), "parent": link["id"]})
    ChatMessage.objects.create(conversation=owner, sender="user", content="Again", extra={"reply_link": nested})
    assert nested["root"] == b
    assert extra_from_turn(turn_from_row(row))["reply_link"] == link
    assert public_message(turn_from_row(row))["reply_link"]["parent"] == b
    overview = read(client).json()
    assert overview["quotes"][link["id"]] == "same"
    assert overview["reply_counts"] == {b: 2}
    response = read(client, message_id=link["id"]).json()
    assert [m["id"] for m in response["messages"]] == [b, link["id"], nested["id"]]
    assert [m.get("parent") for m in response["messages"]] == [None, b, link["id"]]
    assert [m["id"] for m in read(client, message_id=a).json()["messages"]] == [a]

    second.content = "Revised source"
    second.save(update_fields=["content"])
    edited = read(client, message_id=b).json()
    assert edited["reply_counts"] == {b: 2}
    assert edited["quotes"] == {}
    assert [(m["text"], m.get("replyable", True)) for m in edited["messages"]] == [
        ("Revised source", True), ("Follow", False), ("Again", False),
    ]
    assert read(client, message_id=link["id"]).status_code == 404
    with pytest.raises(PermissionError):
        prepare_reply(owner.student, "desk", "lead", {
            "conversation": "desk", "parent": link["id"], "version": hashlib.sha256(b"Follow").hexdigest(),
        })
    assert prepare_reply(owner.student, "desk", "lead", {
        "conversation": "desk", "parent": b, "version": hashlib.sha256(b"Revised source").hexdigest(),
    })["root"] == b

    second.delete()
    assert read(client, message_id=link["id"]).status_code == 404
    assert read(client).json()["quotes"] == {}


def test_ownership_retirement_and_changed_selection(owner, client, django_user_model):
    from swarm.core.reply_threads import prepare_reply, row_link

    msg = owner.chat_messages.first()
    target = {"conversation": "desk", "version": VERSION, "parent": row_link(msg)["id"]}
    outsider = django_user_model.objects.create_user("other")
    for user, cid, seat, data in [
        (outsider, "desk", "lead", target),
        (owner.student, "desk", "wrong", target),
        (owner.student, "else", "lead", target),
        (owner.student, "desk", "lead", {**target, "conversation": "else"}),
        (owner.student, "desk", "lead", {**target, "selection": "not present"}),
        (owner.student, "desk", "lead", {**target, "parent": []}),
    ]:
        with pytest.raises(PermissionError):
            prepare_reply(user, cid, seat, data)
    assert read(client, agent_id="wrong").status_code == 404
    client.force_login(outsider)
    assert read(client).status_code == 404
    client.force_login(owner.student)
    from django.utils.timezone import now
    owner.trashed_at = now()
    owner.save()
    assert read(client).status_code == 404


def test_link_survives_stale_metadata_and_changed_parent_blocks_commit(owner):
    from swarm.core.reply_threads import prepare_reply, row_link

    first, second = owner.chat_messages.order_by("id")
    rows = [turn_from_row(first), turn_from_row(second)]
    link = prepare_reply(owner.student, "desk", "lead", {"conversation": "desk", "version": VERSION, "parent": row_link(second)["id"]})
    turns = [*rows, {"role": "user", "content": "Answer", "reply_link": link}]
    repo.sync_transcript(owner.student, "desk", turns, agent_id="lead", refresh=False)
    assert owner.chat_messages.count() == 3
    repo.sync_transcript(owner.student, "desk", [*rows, {"role": "user", "content": "Answer"}],
                         agent_id="lead", refresh=False)
    assert owner.chat_messages.get(sender="user").extra["reply_link"] == link
    pending = prepare_reply(owner.student, "desk", "lead", {"conversation": "desk", "version": VERSION, "parent": row_link(second)["id"]})
    second.delete()
    with pytest.raises(PermissionError):
        repo.sync_transcript(owner.student, "desk", [*turns, {"role": "user", "content": "Late", "reply_link": pending}],
                             agent_id="lead", refresh=False)
    assert owner.chat_messages.count() == 2


def test_stale_socket_cannot_restore_a_deleted_original_or_unwind_an_edit(owner, client):
    from swarm.core.reply_threads import prepare_reply, row_link

    a, b = owner.chat_messages.order_by("id")
    rows = [turn_from_row(a), turn_from_row(b)]
    target = {"conversation": "desk", "version": VERSION, "parent": row_link(b)["id"]}
    link = prepare_reply(owner.student, "desk", "lead", target)
    child = ChatMessage.objects.create(conversation=owner, sender="user", content="Yes", extra={"reply_link": link})
    rows.append(turn_from_row(child))
    assert read(client, message_id=row_link(a)["id"]).json()["quotes"] == {}
    b.content = "Updated"
    b.save()
    with pytest.raises(PermissionError):
        repo.sync_transcript(owner.student, "desk", rows, agent_id="lead", refresh=False)
    b.refresh_from_db()
    assert b.content == "Updated"
    with pytest.raises(PermissionError):
        prepare_reply(owner.student, "desk", "lead", {**target, "version": link["digest"]})
    b.delete()
    with pytest.raises(PermissionError):
        repo.sync_transcript(owner.student, "desk", rows, agent_id="lead", refresh=False)
    assert owner.chat_messages.count() == 2


def test_duplicate_new_id_refused_before_write(owner):
    row = {"role": "user", "content": "Body", "reply_link": {"id": "a" * 32}}
    with pytest.raises(PermissionError):
        repo.sync_transcript(owner.student, "desk", [row, row], agent_id="lead", refresh=False)
    assert owner.chat_messages.count() == 2


def test_quote_context_uses_only_a_present_unchanged_parent(owner):
    from swarm.core.reply_threads import prepare_reply, row_link
    from swarm.core.transcript_roles import messages_for_model

    source = owner.chat_messages.first()
    link = prepare_reply(owner.student, "desk", "lead", {
        "conversation": "desk", "version": VERSION, "parent": row_link(source)["id"], "selection": "same",
    })
    turn = {"role": "user", "content": "Question", "reply_link": link}
    assert messages_for_model([turn_from_row(source), turn])[-1]["content"] == "> same\n\nQuestion"
    assert messages_for_model([turn])[-1]["content"] == "Question"
    assert turn["content"] == "Question"
    from swarm.core.chat_compact import build_model_context
    from swarm.core.reply_threads import dispatch_text

    messages = [turn_from_row(source), turn]
    assert build_model_context(messages, [])[-1]["content"] == "> same\n\nQuestion"
    assert dispatch_text("desk", messages, link["id"], "Question") == "> same\n\nQuestion"
    from types import SimpleNamespace

    archived = SimpleNamespace(id=1, parent_summary_id=None, span={"start": 0, "end": 0}, include_in_context=False)
    assert build_model_context(messages, [archived])[-1]["content"] == "Question"


def test_tool_call_cannot_consume_the_visible_response_id():
    from types import SimpleNamespace

    from swarm.chat.helpers import _record_turn

    turn = SimpleNamespace(response_link={"id": "a" * 32})
    consumer = SimpleNamespace(messages=[], ui_events=[], _current_turn=lambda: turn)
    _record_turn(consumer, "assistant", "", tool_calls=[{"name": "sample"}])
    _record_turn(consumer, "assistant", "Visible")
    assert "reply_link" not in consumer.messages[0]
    assert consumer.messages[1]["reply_link"]["id"] == "a" * 32


def _saved_reply(chat, parent, text, *, selection=None):
    from swarm.core.reply_threads import prepare_reply, row_link

    req = {"conversation": chat.pk, "parent": row_link(parent)["id"],
           "version": hashlib.sha256(parent.content.encode()).hexdigest()}
    if selection:
        req["selection"] = selection
    link = prepare_reply(chat.student, chat.pk, chat.agent_id, req)
    row = chat.chat_messages.create(sender="user", content=text, extra={"reply_link": link})
    return row, link


def test_focused_job_only_uses_the_selected_parent_path(owner, monkeypatch):
    from types import SimpleNamespace

    from swarm.core import chat_compact
    from swarm.core.chat_jobs import JOB_REPLY
    from swarm.core.reply_threads import answer_link, focused_messages, job_messages, row_link

    root, another_root = owner.chat_messages.order_by("id")
    _saved_reply(owner, another_root, "OTHER_ROOT")
    owner.chat_messages.create(sender="user", content="CHANNEL_ROW")
    owner.chat_messages.create(sender="system", content="STORED_SYSTEM_SEED")
    early, early_link = _saved_reply(owner, root, "First reply", selection="same")
    answer = owner.chat_messages.create(sender="assistant", content="Thread answer", extra={
        "reply_link": answer_link(early_link, early.content),
    })
    sibling, sibling_link = _saved_reply(owner, root, "SIBLING")
    owner.chat_messages.create(sender="assistant", content="SIBLING_ANSWER", extra={
        "reply_link": answer_link(sibling_link, sibling.content),
    })
    child, link = _saved_reply(owner, answer, "Nested reply")
    _saved_reply(owner, root, "LATER_SAME_ROOT")
    monkeypatch.setattr(chat_compact, "list_summaries", lambda *_: pytest.fail("Read channel summaries"))
    job = SimpleNamespace(owner=owner.student, conversation_id=owner.pk, conversation=owner,
                          params={JOB_REPLY: link}, messages=[
                              {"role": "system", "content": "JOB_SNAPSHOT_SEED"},
                              {"role": "user", "content": child.content},
                          ])
    expected = [
        {"role": "assistant", "content": root.content},
        {"role": "user", "content": "> same\n\nFirst reply"},
        {"role": "assistant", "content": answer.content},
        {"role": "user", "content": "> Thread answer\n\nNested reply"},
    ]
    assert job_messages(job) == expected
    assert focused_messages(owner.student, owner.pk, owner.agent_id, link, child.content) == expected
    assert owner.chat_messages.count() == 11
    assert row_link(child) == link
    root.content = "Edited root"
    root.save(update_fields=["content"])
    with pytest.raises(PermissionError):
        job_messages(job)


def test_focus_replay_fence_recognizes_only_exact_committed_turn(owner):
    from swarm.core.reply_threads import reply_already_committed

    child, link = _saved_reply(owner, owner.chat_messages.first(), "Committed reply")
    with pytest.raises(PermissionError, match="already committed"):
        repo.sync_transcript(owner.student, owner.pk, [{
            "role": "user", "content": child.content, "reply_link": link, "_new_receipted_submission": True,
        }], agent_id=owner.agent_id, require_existing=True)
    assert owner.chat_messages.count() == 3
    args = (owner.student, owner.pk, owner.agent_id, link)
    assert reply_already_committed(*args, child.content, [])
    assert not reply_already_committed(*args, "Changed draft", [])
    assert not reply_already_committed(*args, child.content, ["changed-attachment"])
    with pytest.raises(PermissionError):
        repo.sync_transcript(owner.student, "missing-focused-session", [], agent_id=owner.agent_id,
                             require_existing=True)
    assert not ChatConversation.objects.filter(pk="missing-focused-session").exists()


@pytest.mark.asyncio
@pytest.mark.parametrize("stream", [False, True])
async def test_focused_chatbot_sends_full_selected_context_to_runner(monkeypatch, stream):
    from types import SimpleNamespace

    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
    from swarm.core import turn_seam

    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    monkeypatch.delenv("SWARM_DEBUG", raising=False)
    agent = SimpleNamespace(instructions="Configured system instructions",
                            tools=["ambient memory tool"], mcp_servers=["ambient session"])
    bp = SimpleNamespace(config={}, blueprint_id="api_agent", create_starting_agent=lambda **_: agent,
                         prepare_turn_messages=lambda *_a, **_k: pytest.fail("Ran ambient memory hooks"))
    bp._run_non_interactive = ChatbotBlueprint._run_non_interactive.__get__(bp)
    messages = [
        {"role": "system", "content": "Explicit allowed context"},
        {"role": "assistant", "content": "Original message"},
        {"role": "user", "content": "First reply"},
        {"role": "assistant", "content": "Thread answer"},
        {"role": "user", "content": "Latest reply"},
    ]
    calls = []

    async def capture(seat, inputs, **kwargs):
        assert "Configured system instructions" in seat.instructions
        assert seat.tools == seat.mcp_servers == []
        assert kwargs["stream"] is stream
        calls.append(inputs)
        return SimpleNamespace(final_output="Answer")

    monkeypatch.setattr(turn_seam, "run_with_turn_seam", capture)
    results = [chunk async for chunk in ChatbotBlueprint.run(
        bp, messages, focused_reply=True, stream=stream,
    )]
    assert calls == [messages]
    assert results[-1]["messages"] == [{"role": "assistant", "content": "Answer"}]


@pytest.mark.django_db(transaction=True)
def test_focused_socket_replay_acks_same_commit_once_per_attempt(owner, monkeypatch):
    import json
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from asgiref.sync import async_to_sync
    from channels.db import database_sync_to_async

    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
    from swarm.consumers import DjangoChatConsumer, TurnState
    from swarm.core import time_awareness, turn_seam, usage_guardrails
    from swarm.core.reply_threads import answer_link, row_link

    owner.agent_id = "api_agent"
    owner.save(update_fields=["agent_id"])
    root, unrelated = owner.chat_messages.order_by("id")
    root.content = "BLUE-ANCHOR"
    root.save(update_fields=["content"])
    unrelated.content = "RED-DISTRACTOR"
    unrelated.save(update_fields=["content"])
    ancestor, ancestor_link = _saved_reply(owner, root, "Selected reply")
    answer = owner.chat_messages.create(sender="assistant", content="Selected answer", extra={
        "reply_link": answer_link(ancestor_link, ancestor.content),
    })
    sibling, sibling_link = _saved_reply(owner, root, "SIBLING_BRANCH")
    sibling_answer = owner.chat_messages.create(sender="assistant", content="SIBLING_ANSWER", extra={
        "reply_link": answer_link(sibling_link, sibling.content),
    })
    state = TurnState("test-turn", "api_agent")
    socket = DjangoChatConsumer()
    socket.user = owner.student
    socket.conversation_id = owner.pk
    socket.active_agent = "api_agent"
    socket.messages = [turn_from_row(row) for row in (root, unrelated, ancestor, answer, sibling, sibling_answer)]
    socket.ui_events = []
    async def send(*, text_data):
        if "Controlled answer" in text_data and 'hx-swap-oob="true"' in text_data:
            assert await database_sync_to_async(
                owner.chat_messages.filter(sender="assistant", content="Controlled answer").exists,
            )()

    socket.send = AsyncMock(side_effect=send)
    socket._current_turn = lambda: state
    socket._emit_context_usage = AsyncMock()
    payloads = []

    async def capture(_seat, inputs, **_kwargs):
        payloads.append(inputs)
        return SimpleNamespace(final_output="Controlled answer")

    socket.respond_with_blueprint = AsyncMock(wraps=socket.respond_with_blueprint)
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    monkeypatch.delenv("SWARM_DEBUG", raising=False)
    monkeypatch.setattr(turn_seam, "run_with_turn_seam", capture)
    monkeypatch.setattr(usage_guardrails, "shared_ledger", lambda: None)
    monkeypatch.setattr(time_awareness, "is_time_awareness_enabled", lambda *_: False)
    target = {"conversation": owner.pk, "parent": row_link(answer)["id"],
              "version": hashlib.sha256(answer.content.encode()).hexdigest()}
    frame = {"client_send_id": "synthetic-live-replay"}

    run = async_to_sync(socket._run_chat_turn_body)
    monkeypatch.setattr("swarm.views.utils.get_blueprint_instance", AsyncMock(return_value=None))
    run(frame, "New reply", "api_agent", {"reply_to": target})
    assert owner.chat_messages.filter(sender="user").count() == 2
    assert socket.respond_with_blueprint.await_count == 0
    socket.send.reset_mock()

    bp = object.__new__(ChatbotBlueprint)
    bp._config = {}
    bp.blueprint_id = "api_agent"
    bp.create_starting_agent = lambda **_: SimpleNamespace(instructions="", tools=[], mcp_servers=[])
    monkeypatch.setattr("swarm.views.utils.get_blueprint_instance", AsyncMock(return_value=bp))
    run(frame, "New reply", "api_agent", {"reply_to": target})
    expected = [
        {"role": "assistant", "content": "BLUE-ANCHOR"},
        {"role": "user", "content": "> BLUE-ANCHOR\n\nSelected reply"},
        {"role": "assistant", "content": "Selected answer"},
        {"role": "user", "content": "> Selected answer\n\nNew reply"},
    ]
    assert state.focused_messages == expected
    assert payloads == [expected]
    saved_reply = owner.chat_messages.get(sender="user", content="New reply")
    saved_answer = owner.chat_messages.get(sender="assistant", content="Controlled answer")
    assert row_link(saved_reply)["parent"] == row_link(answer)["id"]
    assert row_link(saved_answer)["parent"] == row_link(saved_reply)["id"]
    assert row_link(saved_answer)["root"] == row_link(root)["id"]
    assert any(
        'data-parent-id="' + row_link(saved_reply)["id"] + '"' in call.kwargs["text_data"]
        and 'data-root-id="' + row_link(root)["id"] + '"' in call.kwargs["text_data"]
        and 'hx-swap-oob="beforeend"' in call.kwargs["text_data"]
        for call in socket.send.call_args_list
    )
    state = TurnState("replayed-turn", "api_agent")
    run(frame, "New reply", "api_agent", {"reply_to": target})
    assert socket.respond_with_blueprint.await_count == 1
    assert owner.chat_messages.filter(sender="user").count() == 3
    assert payloads == [expected]
    frames = [json.loads(call.kwargs["text_data"]) for call in socket.send.call_args_list
              if call.kwargs["text_data"].startswith("{")]
    assert [f["type"] for f in frames] == ["remote_history_committed", "remote_history_committed"]
    assert owner.chat_messages.filter(content="RED-DISTRACTOR").exists()


def test_unsaved_focused_answer_leaves_error_reporting_to_its_thread(owner):
    from unittest.mock import AsyncMock

    from asgiref.sync import async_to_sync

    from swarm.consumers import DjangoChatConsumer, TurnState
    from swarm.core.reply_threads import answer_link

    parent, link = _saved_reply(owner, owner.chat_messages.first(), "Accepted reply")
    socket = DjangoChatConsumer()
    socket.user = owner.student
    socket.conversation_id = owner.pk
    socket.messages = [turn_from_row(parent), {
        "role": "assistant", "content": "Unsaved answer", "reply_link": answer_link(link, parent.content),
    }]
    socket.save_conversation = AsyncMock(return_value=False)
    socket.send = AsyncMock()
    socket._emit_context_usage = AsyncMock()
    state = TurnState("focus-save", owner.agent_id, focused_reply=True)
    socket._current_turn = lambda: state

    assert async_to_sync(socket._persist_completed_turn)() is False
    socket.send.assert_not_awaited()

    state.focused_reply = False
    assert async_to_sync(socket._persist_completed_turn)() is False
    assert "The response could not be saved" in socket.send.call_args.kwargs["text_data"]
