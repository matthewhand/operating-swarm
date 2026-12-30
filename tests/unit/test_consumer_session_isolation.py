"""Session isolation, server side: a socket writes to the conversation it is for.

The reported symptom was that a reply sent in a NEW session of an agent showed
up on the ORIGINAL agent's chat. Two things have to hold for that not to
happen, and they are independent:

1. the client has to name the new conversation, and
2. the server has to write the row under the conversation the SOCKET is scoped
   to, whatever the frame says.

This pins (2). The socket's conversation comes from the URL route the mux
opened it on (``spa_multiplex.SpaSession.ensure_worker``), and every write in
the send path reads ``self.conversation_id``. A frame is therefore never
authority over which conversation a row lands in — if it were, one stale id in
one frame would silently file a turn into a different session's transcript,
which is the failure this whole change is about.

The other half — that the client does name the session — is asserted in
``webui/frontend/src/pages/__tests__/ChatPage.sessionIsolation.test.tsx``,
against the frame the mux actually puts on the wire.
"""

from __future__ import annotations

import json
from unittest.mock import AsyncMock, MagicMock

import pytest

from swarm.consumers import DjangoChatConsumer

SEAT = "codey"
FIRST_CONVERSATION = "sessioniso-first-conversation"
SECOND_CONVERSATION = "sessioniso-second-conversation"


def _consumer(conversation_id: str) -> DjangoChatConsumer:
    consumer = DjangoChatConsumer()
    consumer.messages = []
    consumer.ui_events = []
    consumer.user = MagicMock()
    consumer.user.is_authenticated = True
    consumer.conversation_id = conversation_id
    consumer.default_blueprint = SEAT
    consumer.active_agent = None
    consumer.send = AsyncMock()
    consumer.send_error_message = AsyncMock()
    consumer.save_conversation = AsyncMock()
    consumer.respond_with_default_model = AsyncMock()
    return consumer


def _persisted_conversations(consumer: DjangoChatConsumer) -> list[str]:
    return [call.args[0] for call in consumer.save_conversation.await_args_list if call.args]


@pytest.mark.asyncio
async def test_a_turn_is_persisted_under_the_conversation_its_socket_is_for(monkeypatch):
    import swarm.demo as demo

    monkeypatch.setattr(demo, "is_demo_mode", lambda: False)
    consumer = _consumer(SECOND_CONVERSATION)

    await consumer.receive(json.dumps({"message": "asked in the new session"}))

    user_rows = [m for m in consumer.messages if m.get("role") == "user"]
    assert user_rows, "the turn must be recorded"
    persisted = _persisted_conversations(consumer)
    assert persisted, "the user row must be persisted"
    assert set(persisted) == {SECOND_CONVERSATION}


@pytest.mark.asyncio
async def test_a_frame_naming_another_conversation_cannot_redirect_the_write(monkeypatch):
    """The frame is not authority over the conversation.

    ``conversation_id`` on a frame is advisory. Honouring it would let any
    client — or one stale id left in a payload — file a turn into a different
    session of the same seat, and that is precisely the misfiling this suite
    exists to prevent.
    """
    import swarm.demo as demo

    monkeypatch.setattr(demo, "is_demo_mode", lambda: False)
    consumer = _consumer(SECOND_CONVERSATION)

    await consumer.receive(
        json.dumps(
            {
                "message": "asked in the new session",
                "conversation_id": FIRST_CONVERSATION,
            }
        )
    )

    persisted = _persisted_conversations(consumer)
    assert persisted, "the user row must still be persisted"
    assert FIRST_CONVERSATION not in persisted, (
        "a frame must not redirect the write into another session's transcript"
    )
    assert set(persisted) == {SECOND_CONVERSATION}


@pytest.mark.asyncio
async def test_two_sockets_for_one_seat_keep_separate_transcripts(monkeypatch):
    """Same seat, two conversations, two sockets — two independent rows.

    The reported defect was a seat whose sessions shared one pane. The seat is
    the only thing these two sockets share, and it must not be enough to make
    one socket's turn appear on the other's.
    """
    import swarm.demo as demo

    monkeypatch.setattr(demo, "is_demo_mode", lambda: False)

    first = _consumer(FIRST_CONVERSATION)
    await first.receive(json.dumps({"message": "asked in the first session"}))

    second = _consumer(SECOND_CONVERSATION)
    await second.receive(json.dumps({"message": "asked in the new session"}))

    assert set(_persisted_conversations(first)) == {FIRST_CONVERSATION}
    assert set(_persisted_conversations(second)) == {SECOND_CONVERSATION}
    assert FIRST_CONVERSATION not in _persisted_conversations(second)

    first_texts = [m.get("content") for m in first.messages if m.get("role") == "user"]
    second_texts = [m.get("content") for m in second.messages if m.get("role") == "user"]
    assert first_texts == ["asked in the first session"]
    assert second_texts == ["asked in the new session"]