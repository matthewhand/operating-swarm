import hashlib
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from asgiref.sync import async_to_sync
from django.contrib.auth import get_user_model
from django.contrib.sessions.backends.db import SessionStore
from rest_framework.test import APIClient

from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
from swarm.consumers import DjangoChatConsumer, TurnState
from swarm.core import usage_guardrails
from swarm.core.chat_db import turn_from_row
from swarm.core.reply_threads import row_link
from swarm.models import ChatConversation, ChatMessage


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("seat,quoted", [
    ("api_agent", False), ("api_agent", True), ("support", False), ("starter-support", False),
])
def test_ordinary_socket_receipt_survives_worker_loss_without_replay(monkeypatch, seat, quoted):
    user = get_user_model().objects.create_user(username="composer-owner")
    chat = ChatConversation.objects.create(conversation_id="draft-receipt-chat", student=user, agent_id=seat)
    anchor = ChatMessage.objects.create(conversation=chat, sender="assistant", content="Synthetic original")
    client = APIClient()
    client.force_login(user)
    path = "/v1/chat/composer-receipts/"
    owner = client.get(path).data["owner"]
    submission = str(uuid4())
    frame = {"client_send_id": submission, "draft_owner": owner, "draft_conversation": chat.pk}
    scope = {"session": SessionStore(session_key=client.session.session_key)}
    params = {}
    if quoted:
        params = {"reply_to": {
            "conversation": chat.pk, "parent": row_link(anchor)["id"],
            "version": hashlib.sha256(anchor.content.encode()).hexdigest(), "selection": "original",
        }}
    blueprint = object.__new__(ChatbotBlueprint)
    monkeypatch.setattr("swarm.views.utils.get_blueprint_instance", AsyncMock(return_value=blueprint))
    monkeypatch.setattr(usage_guardrails, "shared_ledger", lambda: None)
    monkeypatch.setattr("swarm.core.agent_sessions.schedule_session_retitle", lambda *_args, **_kwargs: None)

    def worker():
        socket = DjangoChatConsumer()
        socket.scope = scope
        socket.user = user
        socket.conversation_id = chat.pk
        socket.active_agent = seat
        socket.messages = [turn_from_row(anchor)]
        socket.ui_events = []
        socket._current_turn = lambda: state
        socket.respond_with_blueprint = AsyncMock()
        socket.send = AsyncMock()
        return socket

    state = TurnState("original-turn", seat)
    socket = worker()
    async_to_sync(socket._run_chat_turn_body)(frame, "Synthetic draft", seat, dict(params))
    message = chat.chat_messages.get(sender="user")
    assert socket.respond_with_blueprint.await_count == 1
    assert row_link(message).get("parent") == (row_link(anchor)["id"] if quoted else None)
    assert client.get(path, {"submission": submission, "conversation": chat.pk, "seat": seat}).data["committed"] == {
        "submission": submission, "conversation": chat.pk, "seat": seat, "message_id": message.pk,
    }

    state = TurnState("lost-receipt-replay", seat)
    replay = worker()
    async_to_sync(replay._run_chat_turn_body)(frame, "Synthetic draft", seat, dict(params))
    assert replay.respond_with_blueprint.await_count == 0
    assert chat.chat_messages.filter(sender="user").count() == 1

    stale = worker()
    client.logout()
    state = TurnState("stale-account", seat)
    async_to_sync(stale._run_chat_turn_body)(
        {**frame, "client_send_id": str(uuid4())}, "Stale draft", seat, dict(params),
    )
    assert stale.respond_with_blueprint.await_count == 0
    assert chat.chat_messages.filter(sender="user").count() == 1


@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
async def test_authenticated_mux_commits_once_and_reconnect_only_reads_receipt(monkeypatch, settings):
    from asgiref.sync import sync_to_async
    from channels.testing import WebsocketCommunicator

    from swarm.asgi import build_application

    settings.ALLOWED_HOSTS = ["testserver"]
    monkeypatch.setattr(usage_guardrails, "shared_ledger", lambda: None)
    monkeypatch.setattr("swarm.core.agent_sessions.schedule_session_retitle", lambda *_args, **_kwargs: None)
    executed = AsyncMock()
    monkeypatch.setattr(DjangoChatConsumer, "respond_with_blueprint", executed)

    def authenticated_client():
        user = get_user_model().objects.create_user(username="mux-draft-owner")
        chat = ChatConversation.objects.create(conversation_id="mux-draft-chat", student=user, agent_id="api_agent")
        client = APIClient()
        client.force_login(user)
        owner = client.get("/v1/chat/composer-receipts/").data["owner"]
        return client, chat.pk, owner

    client, cid, owner = await sync_to_async(authenticated_client)()
    session = client.cookies[settings.SESSION_COOKIE_NAME].value
    headers = [(b"host", b"testserver"), (b"origin", b"http://testserver"),
               (b"cookie", f"{settings.SESSION_COOKIE_NAME}={session}".encode())]

    async def connect():
        mux = WebsocketCommunicator(build_application(), "/ws/spa/", headers=headers)
        assert (await mux.connect())[0]
        await mux.send_json_to({"kind": "subscribe", "conversationId": cid, "blueprint": "api_agent"})
        for _ in range(10):
            if (await mux.receive_json_from(timeout=5))["kind"] == "spa.subscribed":
                return mux
        raise AssertionError("Missing subscription acknowledgment")

    submission = str(uuid4())
    first = await connect()
    await first.send_json_to({
        "kind": "chat.send", "conversationId": cid, "blueprint": "api_agent", "message": "Mux draft",
        "draft_owner": owner, "draft_conversation": cid, "client_send_id": submission,
    })
    # Deliberately ignore receipt data. Wait for the simulated turn to settle.
    committed_event = False
    for _ in range(20):
        frame = await first.receive_json_from(timeout=5)
        data = frame.get("data") or {}
        committed_event |= data.get("type") == "remote_history_committed"
        if data.get("type") == "turn_finished":
            break
    await first.disconnect()
    assert committed_event
    second = await connect()
    lookup = await sync_to_async(client.get)(
        "/v1/chat/composer-receipts/", {"submission": submission, "conversation": cid, "seat": "api_agent"},
    )
    assert lookup.status_code == 200
    message = await ChatMessage.objects.aget(conversation_id=cid, sender="user")
    assert lookup.data["committed"]["message_id"] == message.pk
    await second.disconnect()
    assert executed.await_count == 1
