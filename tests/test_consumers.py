"""
Unit tests for src/swarm/consumers.py

Covers:
- connect: authenticated vs unauthenticated, ?blueprint= query param default
- disconnect: cleanup, save, delete empty conversations
- receive: valid JSON, missing keys, invalid JSON, empty messages,
  overlapping frames serialised (REQ-171A-3 / #603)
- blueprint selection: message field, connection default, override,
  unknown-blueprint error partial
- fetch_conversation: cache hit, JSON-first + DB backfill, DoesNotExist
- save_conversation: create/update, idempotent replace on repeat save
- delete_conversation: existing, missing

Marker policy for the async tests
---------------------------------
Async websocket tests that cross Channels' database wrapper carry
``django_db(transaction=True)`` even when their own bodies do not query the
database. The wrapper still needs the marker:

* ``fetch_conversation`` is wrapped in channels' ``database_sync_to_async``,
  whose thread handler calls ``close_old_connections()`` *before* the wrapped
  function runs. The in-memory cache hit never gets the chance to answer without
  the connection being opened, so an unmarked test is refused with "Database
  access not allowed" at the call itself -- on the two cache tests, whose entire
  subject is a cache hit.
* ``communicator.disconnect()`` runs the application to completion, and channels
  closes old connections on every consumer dispatch, so the two anonymous-socket
  tests reach the connection on the way out.

That tier depends on the shared thread's connection state: a test can pass
alone unmarked, then fail after another test opened a connection. Reaction
palette lookups cross the same wrapper before their helper can handle a missing
user. ``transaction=True`` also ensures an async write cannot outlive rollback
on the main test thread.

The one user minted here is asserted absent by
``test_no_user_minted_by_this_file_survived`` at the foot of this file: a
converted test is green whether or not its leak is fixed, so only a later query
over the table can see the difference. The per-test classification is
regenerable with ``python scripts/audit_async_django_db.py --verbose``.
"""

import asyncio
import json
import re
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from channels.testing import WebsocketCommunicator
from django.contrib.auth import get_user_model
from django.contrib.auth.models import AnonymousUser

from swarm.consumers import (
    IN_MEMORY_CONVERSATIONS,
    IN_MEMORY_UI_EVENTS,
    SPA_HELLO_TYPE,
    DjangoChatConsumer,
    _conversation_cache_key,
)
from swarm.core.team_roster_executor import RosterRun

# =============================================================================
# Fixtures
# =============================================================================


@pytest.fixture
def mock_user():
    """Create a mock authenticated user."""
    user = MagicMock()
    user.is_authenticated = True
    user.pk = 1
    return user


@pytest.fixture
def mock_unauthenticated_user():
    """Create a mock unauthenticated user."""
    user = MagicMock()
    user.is_authenticated = False
    return user


@pytest.fixture
def mock_scope(mock_user):
    """Create a mock scope for the consumer."""
    return {
        "user": mock_user,
        "url_route": {
            "kwargs": {
                "conversation_id": "test-conv-123"
            }
        }
    }


@pytest.fixture
def mock_scope_unauthenticated(mock_unauthenticated_user):
    """Create a mock scope with unauthenticated user."""
    return {
        "user": mock_unauthenticated_user,
        "url_route": {
            "kwargs": {
                "conversation_id": "test-conv-123"
            }
        }
    }


@pytest.fixture
def consumer(mock_scope, mock_user):
    """Create a consumer instance for testing."""
    consumer = DjangoChatConsumer()
    consumer.scope = mock_scope
    consumer.user = mock_user  # Set user attribute directly (normally set in connect)
    consumer.messages = []
    consumer.ui_events = []
    return consumer


@pytest.fixture(autouse=True)
def isolated_memory_cache():
    """Provide isolated in-memory conversation cache for each test.
    
    This fixture saves and restores the global IN_MEMORY_CONVERSATIONS
    to ensure test isolation when running with xdist.
    """
    # Save original state
    original = IN_MEMORY_CONVERSATIONS.copy()
    original_events = IN_MEMORY_UI_EVENTS.copy()
    IN_MEMORY_CONVERSATIONS.clear()
    IN_MEMORY_UI_EVENTS.clear()

    yield IN_MEMORY_CONVERSATIONS

    # Restore original state
    IN_MEMORY_CONVERSATIONS.clear()
    IN_MEMORY_CONVERSATIONS.update(original)
    IN_MEMORY_UI_EVENTS.clear()
    IN_MEMORY_UI_EVENTS.update(original_events)


# =============================================================================
# Connect Tests
# =============================================================================


class TestConnect:
    """Tests for DjangoChatConsumer.connect method."""

    @pytest.mark.asyncio
    async def test_connect_authenticated_accepts(self, consumer, mock_scope):
        """Authenticated user should have connection accepted."""
        with patch.object(consumer, 'fetch_conversation', new_callable=AsyncMock) as mock_fetch:
            mock_fetch.return_value = []

            with patch.object(consumer, 'accept', new_callable=AsyncMock) as mock_accept:
                order = []
                mock_accept.side_effect = lambda *a, **k: order.append("accept")
                mock_fetch.side_effect = lambda *a, **k: order.append("fetch") or []
                await consumer.connect()

                mock_accept.assert_called_once()
                mock_fetch.assert_called_once_with("test-conv-123")
                assert order == ["accept", "fetch"]

    @pytest.mark.asyncio
    async def test_connect_authenticated_sends_spa_hello(self, consumer):
        """REQ-78: authenticated connect advertises expected SPA version."""
        with patch.object(consumer, "fetch_conversation", new_callable=AsyncMock) as mock_fetch:
            mock_fetch.return_value = []
            with patch.object(consumer, "accept", new_callable=AsyncMock):
                with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
                    with patch(
                        "swarm.core.app_version.get_app_version",
                        return_value="0.5.4",
                    ):
                        await consumer.connect()

        mock_send.assert_awaited()
        payload = json.loads(mock_send.await_args.kwargs["text_data"])
        assert payload == {"type": SPA_HELLO_TYPE, "spa_version": "0.5.4"}

    @pytest.mark.asyncio
    async def test_connect_unauthenticated_does_not_send_spa_hello(
        self, mock_scope_unauthenticated
    ):
        """Anonymous close must not emit spa_hello (no false update)."""
        from swarm.consumers import WS_AUTH_REQUIRED_CODE

        consumer = DjangoChatConsumer()
        consumer.scope = mock_scope_unauthenticated
        with patch("swarm.consumers.swarm_allow_anonymous", return_value=False):
            with patch.object(consumer, "accept", new_callable=AsyncMock):
                with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
                    with patch.object(consumer, "close", new_callable=AsyncMock) as mock_close:
                        await consumer.connect()

        mock_send.assert_not_called()
        mock_close.assert_called_once_with(
            code=WS_AUTH_REQUIRED_CODE,
            reason="authentication required",
        )

    @pytest.mark.asyncio
    async def test_connect_accepts_even_if_fetch_raises(self, consumer):
        """DB/thread-pool failure must not leave the handshake hanging."""
        with patch.object(consumer, 'fetch_conversation', new_callable=AsyncMock) as mock_fetch:
            mock_fetch.side_effect = RuntimeError("CurrentThreadExecutor already quit or is broken")
            with patch.object(consumer, 'accept', new_callable=AsyncMock) as mock_accept:
                with patch.object(consumer, 'close', new_callable=AsyncMock) as mock_close:
                    await consumer.connect()
                    mock_accept.assert_called_once()
                    mock_close.assert_not_called()
                    assert consumer.messages == []

    @pytest.mark.asyncio
    async def test_connect_authenticated_fetches_conversation(self, consumer):
        """Authenticated user should have their conversation fetched."""
        existing_messages = [{"role": "user", "content": "Hello"}]

        with patch.object(consumer, 'fetch_conversation', new_callable=AsyncMock) as mock_fetch:
            mock_fetch.return_value = existing_messages

            with patch.object(consumer, 'accept', new_callable=AsyncMock):
                await consumer.connect()

                assert consumer.messages == existing_messages

    @pytest.mark.asyncio
    async def test_connect_unauthenticated_closes(self, mock_scope_unauthenticated):
        """Unauthenticated user is accept-then-closed with WS_AUTH_REQUIRED_CODE."""
        from swarm.consumers import WS_AUTH_REQUIRED_CODE

        consumer = DjangoChatConsumer()
        consumer.scope = mock_scope_unauthenticated

        with patch.object(consumer, 'accept', new_callable=AsyncMock) as mock_accept:
            with patch.object(consumer, 'close', new_callable=AsyncMock) as mock_close:
                await consumer.connect()

                mock_accept.assert_called_once()
                mock_close.assert_called_once_with(
                    code=WS_AUTH_REQUIRED_CODE,
                    reason="authentication required",
                )

    @pytest.mark.asyncio
    async def test_connect_passes_client_ip_to_anonymous_gate(
        self, mock_scope_unauthenticated
    ):
        mock_scope_unauthenticated["client"] = ("172.16.0.199", 51234)
        consumer = DjangoChatConsumer()
        consumer.scope = mock_scope_unauthenticated
        preview = MagicMock()
        preview.is_authenticated = True
        preview.pk = 7

        with patch("swarm.consumers.swarm_allow_anonymous", return_value=True) as allow:
            with patch(
                "swarm.consumers.database_sync_to_async",
                side_effect=lambda fn: AsyncMock(return_value=preview),
            ):
                with patch.object(
                    consumer, "fetch_conversation", new_callable=AsyncMock, return_value=[]
                ):
                    with patch.object(consumer, "accept", new_callable=AsyncMock):
                        with patch.object(consumer, "close", new_callable=AsyncMock) as mock_close:
                            await consumer.connect()
        allow.assert_called_with("172.16.0.199")
        mock_close.assert_not_called()

    @pytest.mark.asyncio
    async def test_connect_anonymous_preview_does_not_close_4401(
        self, mock_scope_unauthenticated
    ):
        """SWARM_ALLOW_ANONYMOUS preview user: accept and keep the socket."""
        preview = MagicMock()
        preview.is_authenticated = True
        preview.pk = 99

        consumer = DjangoChatConsumer()
        consumer.scope = mock_scope_unauthenticated

        with patch("swarm.consumers.swarm_allow_anonymous", return_value=True):
            with patch(
                "swarm.consumers.database_sync_to_async",
                side_effect=lambda fn: AsyncMock(return_value=preview),
            ):
                with patch.object(
                    consumer, "fetch_conversation", new_callable=AsyncMock
                ) as mock_fetch:
                    mock_fetch.return_value = []
                    with patch.object(consumer, "accept", new_callable=AsyncMock) as mock_accept:
                        with patch.object(consumer, "close", new_callable=AsyncMock) as mock_close:
                            await consumer.connect()

        mock_accept.assert_called_once()
        mock_close.assert_not_called()
        mock_fetch.assert_called_once()
        assert consumer.user is preview

    @pytest.mark.asyncio
    async def test_connect_anonymous_preview_mint_failure_keeps_socket(
        self, mock_scope_unauthenticated
    ):
        """If the preview user cannot be minted, do not 4401 — socket stays open."""
        consumer = DjangoChatConsumer()
        consumer.scope = mock_scope_unauthenticated

        with patch("swarm.consumers.swarm_allow_anonymous", return_value=True):
            with patch(
                "swarm.consumers.database_sync_to_async",
                side_effect=lambda fn: AsyncMock(
                    side_effect=RuntimeError("CurrentThreadExecutor already quit")
                ),
            ):
                with patch.object(consumer, "accept", new_callable=AsyncMock) as mock_accept:
                    with patch.object(consumer, "close", new_callable=AsyncMock) as mock_close:
                        await consumer.connect()

        mock_accept.assert_called_once()
        mock_close.assert_not_called()
        assert consumer.messages == []

    @pytest.mark.asyncio
    async def test_connect_sets_conversation_id(self, consumer, mock_scope):
        """Connect should set conversation_id from URL route."""
        with patch.object(consumer, 'fetch_conversation', new_callable=AsyncMock) as mock_fetch:
            mock_fetch.return_value = []

            with patch.object(consumer, 'accept', new_callable=AsyncMock):
                await consumer.connect()

                assert consumer.conversation_id == "test-conv-123"

    @pytest.mark.asyncio
    async def test_connect_without_query_string_has_no_default_blueprint(self, consumer):
        """No ?blueprint= query param -> no connection-level default."""
        with patch.object(consumer, 'fetch_conversation', new_callable=AsyncMock) as mock_fetch:
            mock_fetch.return_value = []

            with patch.object(consumer, 'accept', new_callable=AsyncMock):
                await consumer.connect()

                assert consumer.default_blueprint is None

    @pytest.mark.asyncio
    async def test_connect_query_param_sets_default_blueprint(self, consumer):
        """?blueprint=<id> on the ws URL becomes the connection default."""
        consumer.scope["query_string"] = b"blueprint=jeeves"

        with patch.object(consumer, 'fetch_conversation', new_callable=AsyncMock) as mock_fetch:
            mock_fetch.return_value = []

            with patch.object(consumer, 'accept', new_callable=AsyncMock):
                await consumer.connect()

                assert consumer.default_blueprint == "jeeves"


# =============================================================================
# Disconnect Tests
# =============================================================================


class TestDisconnect:
    """Tests for DjangoChatConsumer.disconnect method."""

    @pytest.mark.asyncio
    async def test_disconnect_authenticated_saves_conversation(self, consumer):
        """Authenticated user should have conversation saved on disconnect."""
        consumer.messages = [{"role": "user", "content": "Hello"}]
        consumer.conversation_id = "test-conv-123"

        with patch.object(consumer, 'save_conversation', new_callable=AsyncMock) as mock_save:
            with patch.object(consumer, 'delete_conversation', new_callable=AsyncMock) as mock_delete:
                await consumer.disconnect(close_code=1000)

                mock_save.assert_called_once_with("test-conv-123", consumer.messages)
                mock_delete.assert_not_called()

    @pytest.mark.asyncio
    async def test_disconnect_does_not_mutate_an_idle_thread(self, consumer):
        """An idle socket has no authority to remove another client's history."""
        consumer.messages = []
        consumer.ui_events = []
        consumer.conversation_id = "test-conv-123"

        with patch.object(consumer, 'save_conversation', new_callable=AsyncMock) as mock_save:
            with patch.object(consumer, 'delete_conversation', new_callable=AsyncMock) as mock_delete:
                await consumer.disconnect(close_code=1000)

                mock_delete.assert_not_called()
                mock_save.assert_not_called()

    @pytest.mark.asyncio
    async def test_disconnect_clears_memory_cache(self, consumer):
        """Disconnect should clear the in-memory cache for the conversation."""
        consumer.messages = []
        consumer.conversation_id = "test-conv-123"
        cache_key = _conversation_cache_key(consumer.user, "test-conv-123")
        IN_MEMORY_CONVERSATIONS[cache_key] = []

        with patch.object(consumer, 'save_conversation', new_callable=AsyncMock):
            with patch.object(consumer, 'delete_conversation', new_callable=AsyncMock):
                await consumer.disconnect(close_code=1000)

                assert cache_key not in IN_MEMORY_CONVERSATIONS

    @pytest.mark.asyncio
    async def test_disconnect_unauthenticated_does_not_save(self, mock_scope_unauthenticated, mock_unauthenticated_user):
        """Unauthenticated user should not trigger save on disconnect."""
        consumer = DjangoChatConsumer()
        consumer.scope = mock_scope_unauthenticated
        consumer.user = mock_unauthenticated_user
        consumer.messages = []

        with patch.object(consumer, 'save_conversation', new_callable=AsyncMock) as mock_save:
            await consumer.disconnect(close_code=1000)

            mock_save.assert_not_called()


# =============================================================================
# Receive Tests
# =============================================================================


@pytest.fixture
def unit_direct_admission(monkeypatch):
    # Transport doubles have no persisted conversation or durable plan.
    from unittest.mock import AsyncMock
    from swarm.core import direct_turn_gate
    from swarm.core.role_pipeline import RoleTurn

    monkeypatch.setattr(direct_turn_gate, "queue_socket", lambda *_: None)
    monkeypatch.setattr(RoleTurn, "open_direct", AsyncMock(return_value=None))


@pytest.mark.usefixtures("unit_direct_admission")
class TestReceive:
    """Tests for DjangoChatConsumer.receive method."""

    @pytest.mark.asyncio
    async def test_receive_valid_json_adds_user_message(self, consumer, monkeypatch):
        """Valid JSON message should be added to messages list."""
        consumer.messages = []
        text_data = json.dumps({"message": "Hello, world!"})

        # Create a proper async iterator for the stream
        async def mock_stream():
            mock_chunk = MagicMock()
            mock_chunk.choices = [MagicMock()]
            mock_chunk.choices[0].delta.content = "Response"
            yield mock_chunk
            # End with None content to stop
            mock_chunk2 = MagicMock()
            mock_chunk2.choices = [MagicMock()]
            mock_chunk2.choices[0].delta.content = None
            yield mock_chunk2

        # Mock all the external dependencies
        with patch('swarm.consumers.render_to_string', return_value="<div>user message</div>"):
            with patch('swarm.consumers.AsyncOpenAI') as mock_openai:
                mock_client = MagicMock()
                # Hermetic: host .env sets LITELLM_BASE_URL, which turns on the
                # _enforce_litellm_only guard; an empty base_url would trip it.
                mock_client.base_url = "http://198.51.100.30:8000/v1"
                mock_client.chat.completions.create = AsyncMock(return_value=mock_stream())
                mock_client.close = AsyncMock()
                mock_openai.return_value = mock_client

                monkeypatch.setenv("OPENAI_API_KEY", "test-key")
                monkeypatch.setenv("OPENAI_MODEL", "test-model")
                monkeypatch.setenv("DEFAULT_LLM", "test-legacy-default-model")
                monkeypatch.delenv("LITELLM_MODEL", raising=False)
                with patch.object(consumer, 'send', new_callable=AsyncMock):
                    await consumer.receive(text_data)

                assert len(consumer.messages) == 2
                assert consumer.messages[0]["role"] == "user"
                assert consumer.messages[0]["content"] == "Hello, world!"
                assert mock_client.chat.completions.create.await_args.kwargs["model"] == "test-model"

    @pytest.mark.asyncio
    async def test_receive_new_session_clears_prior_transcript(self, consumer):
        """REQ-65: params.new_session starts an empty task session."""
        consumer.messages = [{"role": "user", "content": "old"}, {"role": "assistant", "content": "prior"}]
        text_data = json.dumps({"message": "fresh task", "params": {"new_session": True}})

        with patch('swarm.consumers.render_to_string', return_value="<div>user message</div>"):
            with patch.object(consumer, 'respond_with_default_model', new_callable=AsyncMock):
                with patch.object(consumer, 'send', new_callable=AsyncMock):
                    await consumer.receive(text_data)

        assert consumer.messages[0]["content"] == "fresh task"
        assert all(m.get("content") != "old" for m in consumer.messages)

    @pytest.mark.asyncio
    async def test_receive_empty_message_returns_early(self, consumer):
        """Empty message should be ignored."""
        consumer.messages = []
        text_data = json.dumps({"message": "   "})

        await consumer.receive(text_data)

        assert len(consumer.messages) == 0

    @pytest.mark.asyncio
    async def test_receive_empty_message_with_attachments_runs(self, consumer):
        """REQ-811: image-only paste still starts a turn."""
        consumer.messages = []
        aid = str(uuid.uuid4())
        text_data = json.dumps({"message": "  ", "attachments": [aid]})

        with patch("swarm.consumers.render_to_string", return_value="<div></div>"):
            with patch.object(consumer, "send", new_callable=AsyncMock):
                with patch.object(
                    consumer, "respond_with_default_model", new_callable=AsyncMock
                ) as mock_default:
                    await consumer.receive(text_data)

        mock_default.assert_awaited_once()
        assert consumer.messages[0]["role"] == "user"
        assert consumer.messages[0]["attachments"] == [aid]
        assert consumer.messages[0]["content"] == "Attached file"

    @pytest.mark.asyncio
    async def test_default_model_messages_include_image_url_parts(self, consumer, monkeypatch):
        """REQ-811: consumer expands image attachments to image_url parts."""
        consumer.messages = []
        aid = str(uuid.uuid4())

        def fake_expand(_user, messages, **_kwargs):
            out = []
            for msg in messages:
                row = dict(msg)
                if row.get("role") == "user":
                    row["content"] = [
                        {"type": "text", "text": row.get("content") or ""},
                        {
                            "type": "image_url",
                            "image_url": {"url": "data:image/png;base64,abc"},
                        },
                    ]
                    row.pop("attachments", None)
                out.append(row)
            return out

        async def mock_stream():
            mock_chunk = MagicMock()
            mock_chunk.choices = [MagicMock()]
            mock_chunk.choices[0].delta.content = "a red square"
            yield mock_chunk
            mock_chunk2 = MagicMock()
            mock_chunk2.choices = [MagicMock()]
            mock_chunk2.choices[0].delta.content = None
            yield mock_chunk2

        with patch(
            "swarm.consumers._expand_model_messages",
            new_callable=AsyncMock,
            side_effect=lambda _consumer, messages: fake_expand(None, messages),
        ):
            with patch("swarm.consumers.render_to_string", return_value="<div></div>"):
                with patch("swarm.consumers.AsyncOpenAI") as mock_openai:
                    mock_client = MagicMock()
                    mock_client.base_url = "http://198.51.100.30:8000/v1"
                    mock_client.chat.completions.create = AsyncMock(
                        return_value=mock_stream()
                    )
                    mock_client.close = AsyncMock()
                    mock_openai.return_value = mock_client
                    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
                    monkeypatch.setenv("OPENAI_MODEL", "auxiliary")
                    monkeypatch.delenv("LITELLM_MODEL", raising=False)
                    with patch.object(consumer, "send", new_callable=AsyncMock):
                        await consumer.receive(
                            json.dumps({"message": "what is this", "attachments": [aid]})
                        )

        kwargs = mock_client.chat.completions.create.await_args.kwargs
        model_messages = kwargs["messages"]
        user_messages = [message for message in model_messages if message["role"] == "user"]
        assert len(user_messages) == 1
        user_content = user_messages[0]["content"]
        assert isinstance(user_content, list)
        assert {"type": "image_url", "image_url": {"url": "data:image/png;base64,abc"}} in user_content
        assert any(part.get("type") == "text" and "what is this" in part["text"]
                   for part in user_content)
        assert "attachments" not in user_messages[0]
        assert "Attached" not in json.dumps(user_content)

    @pytest.mark.asyncio
    async def test_receive_missing_message_key_is_ignored(self, consumer):
        """JSON without 'message' key is logged and dropped, socket survives."""
        text_data = json.dumps({"content": "Hello"})

        await consumer.receive(text_data)

        assert len(consumer.messages) == 0

    @pytest.mark.asyncio
    async def test_receive_invalid_json_is_ignored(self, consumer):
        """Invalid JSON is logged and dropped instead of killing the socket."""
        text_data = "not valid json"

        await consumer.receive(text_data)

        assert len(consumer.messages) == 0

    @pytest.mark.asyncio
    async def test_receive_non_string_message_is_ignored(self, consumer):
        """A non-string 'message' value is dropped without raising."""
        text_data = json.dumps({"message": 12345})

        await consumer.receive(text_data)

        assert len(consumer.messages) == 0

    @pytest.mark.asyncio
    async def test_overlapping_receives_serialise_turns_before_run_completes(
        self, consumer, monkeypatch
    ):
        """REQ-171A-3 / #603: two frames before first run() stay ordered.

        Consumer queues the second ``respond_with_*`` (does not interleave
        ``self.messages`` or mix ``message-response-*`` ids). Full #447
        queue-pane chrome is not required here.
        """
        monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
        consumer.messages = []
        consumer.conversation_id = "test-conv-123"
        consumer.default_blueprint = "jeeves"

        first_run_entered = asyncio.Event()
        release_first_run = asyncio.Event()
        run_started = 0
        concurrent_run = False

        async def fake_run(messages, **kwargs):
            nonlocal run_started, concurrent_run
            idx = run_started
            run_started += 1
            if idx == 0:
                first_run_entered.set()
                await release_first_run.wait()
            elif not release_first_run.is_set():
                concurrent_run = True
            users = [m.get("content") for m in messages if m.get("role") == "user"]
            yield {"messages": [{"role": "assistant", "content": f"reply:{users[-1]}"}]}

        instance = MagicMock()
        instance.run = fake_run
        instance._params = {}
        sent = []

        async def capture_send(*, text_data=None, **_kwargs):
            sent.append(text_data or "")

        def fake_render(template, context):
            name = str(template)
            if "user_message" in name:
                return f'<div class="user-message">{context.get("message_text", "")}</div>'
            cid = context.get("contents_div_id", "")
            if "final_system" in name:
                return f'<div id="{cid}" class="assistant-final">{context.get("message", "")}</div>'
            return f'<div id="{cid}" class="assistant-start"></div>'

        with patch("swarm.consumers.render_to_string", side_effect=fake_render):
            with patch.object(consumer, "send", new_callable=AsyncMock, side_effect=capture_send):
                with patch(
                    "swarm.views.utils.get_blueprint_instance",
                    new_callable=AsyncMock,
                    return_value=instance,
                ):
                    first = asyncio.create_task(
                        consumer.receive(
                            json.dumps({"message": "alpha", "blueprint": "jeeves"})
                        )
                    )
                    await asyncio.wait_for(first_run_entered.wait(), timeout=2)
                    second = asyncio.create_task(
                        consumer.receive(
                            json.dumps({"message": "beta", "blueprint": "jeeves"})
                        )
                    )
                    await asyncio.sleep(0.05)
                    assert [m.get("content") for m in consumer.messages] == ["alpha"]
                    assert [m.get("role") for m in consumer.messages] == ["user"]
                    assert run_started == 1
                    assert not concurrent_run
                    release_first_run.set()
                    await asyncio.gather(first, second)

        contents = [m.get("content") for m in consumer.messages]
        roles = [m.get("role") for m in consumer.messages]
        assert roles == ["user", "assistant", "user", "assistant"]
        assert contents == ["alpha", "reply:alpha", "beta", "reply:beta"]
        assert run_started == 2
        assert not concurrent_run

        ids = []
        for frame in sent:
            ids.extend(re.findall(r"message-response-[0-9a-f]+", frame))
        unique = []
        for mid in ids:
            if mid not in unique:
                unique.append(mid)
        assert len(unique) == 2
        first_id, second_id = unique
        first_last = max(i for i, mid in enumerate(ids) if mid == first_id)
        second_first = min(i for i, mid in enumerate(ids) if mid == second_id)
        assert first_last < second_first
        joined = "".join(sent)
        assert joined.index("reply:alpha") < joined.index("reply:beta")
        assert first_id in joined and second_id in joined

    @pytest.mark.asyncio
    async def test_tool_decision_is_not_blocked_by_in_flight_turn(self, consumer):
        """Tool approval must resolve while the turn lock is held."""
        hold = asyncio.Event()
        entered = asyncio.Event()

        async def fake_respond(*_args, **_kwargs):
            entered.set()
            await hold.wait()

        consumer.messages = []
        consumer.default_blueprint = "jeeves"
        future = asyncio.get_running_loop().create_future()
        consumer._pending_tool_decisions = {"appr-1": future}

        with patch("swarm.consumers.render_to_string", return_value="<div/>"):
            with patch.object(consumer, "send", new_callable=AsyncMock):
                with patch.object(
                    consumer, "respond_with_blueprint", side_effect=fake_respond
                ):
                    turn = asyncio.create_task(
                        consumer.receive(
                            json.dumps({"message": "hello", "blueprint": "jeeves"})
                        )
                    )
                    await asyncio.wait_for(entered.wait(), timeout=2)
                    await consumer.receive(
                        json.dumps(
                            {
                                "type": "tool_decision",
                                "id": "appr-1",
                                "decision": "allow",
                            }
                        )
                    )
                    assert future.result() == "allow"
                    hold.set()
                    await turn

    @pytest.mark.asyncio
    async def test_receive_tool_decision_resolves_pending_and_skips_chat(self, consumer):
        """Safety Allow/Deny frames are not treated as chat messages."""
        import asyncio

        future = asyncio.get_running_loop().create_future()
        consumer.messages = []
        consumer._pending_tool_decisions = {"appr-1": future}
        await consumer.receive(
            json.dumps({"type": "tool_decision", "id": "appr-1", "decision": "allow"})
        )
        assert future.result() == "allow"
        assert consumer.messages == []

    @pytest.mark.asyncio
    async def test_question_answer_is_not_blocked_by_in_flight_turn(self, consumer):
        """ask_user answers must resolve while the turn lock is held."""
        hold = asyncio.Event()
        entered = asyncio.Event()

        async def fake_respond(*_args, **_kwargs):
            entered.set()
            await hold.wait()

        consumer.messages = []
        consumer.default_blueprint = "chatbot"
        future = asyncio.get_running_loop().create_future()
        consumer._pending_question_answers = {"q-1": future}

        with patch("swarm.consumers.render_to_string", return_value="<div/>"):
            with patch.object(consumer, "send", new_callable=AsyncMock):
                with patch.object(
                    consumer, "respond_with_blueprint", side_effect=fake_respond
                ):
                    turn = asyncio.create_task(
                        consumer.receive(
                            json.dumps({"message": "hello", "blueprint": "chatbot"})
                        )
                    )
                    await asyncio.wait_for(entered.wait(), timeout=2)
                    await consumer.receive(
                        json.dumps(
                            {
                                "type": "question_answer",
                                "id": "q-1",
                                "answer": "staging",
                            }
                        )
                    )
                    assert future.result() == "staging"
                    hold.set()
                    await turn

    @pytest.mark.asyncio
    async def test_receive_question_answer_resolves_pending_and_skips_chat(self, consumer):
        future = asyncio.get_running_loop().create_future()
        consumer.messages = []
        consumer._pending_question_answers = {"q-1": future}
        await consumer.receive(
            json.dumps({"type": "question_answer", "id": "q-1", "answer": "canary"})
        )
        assert future.result() == "canary"
        assert consumer.messages == []

    @pytest.mark.asyncio
    async def test_elicit_user_question_emits_event_and_resumes(self, consumer):
        from swarm.core.ask_user import demo_profile_question

        sent = []

        async def fake_send(*, text_data=None, **_kwargs):
            sent.append(text_data)

        consumer.send = fake_send
        consumer.active_agent = "chatbot"
        consumer._pending_question_answers = {}
        question = demo_profile_question()
        task = asyncio.create_task(consumer.elicit_user_question(question))
        await asyncio.sleep(0)
        frames = [json.loads(raw) for raw in sent if raw and raw.strip().startswith("{")]
        event = next(frame for frame in frames if frame.get("type") == "user_question")
        assert event["ask"] == question["ask"]
        assert event["choices"] == question["choices"]
        assert event["other"] == question["other"]
        await consumer.resolve_question_answer({"id": event["id"], "answer": "prod"})
        assert await asyncio.wait_for(task, timeout=2) == "prod"

    @pytest.mark.asyncio
    @pytest.mark.django_db(transaction=True)
    async def test_edit_frame_updates_transcript_used_by_next_turn(self, consumer, django_user_model):
        """REQ-49: saved edit is what the next send includes."""
        consumer.messages = [
            {"role": "user", "content": "old question"},
            {"role": "assistant", "content": "old answer"},
        ]
        consumer.conversation_id = "test-conv-123"
        consumer.default_blueprint = "jeeves"
        consumer.active_agent = "jeeves"

        from channels.db import database_sync_to_async
        from swarm.models import ChatConversation

        consumer.user = await database_sync_to_async(django_user_model.objects.create_user)("ws-edit-owner")
        chat = await ChatConversation.objects.acreate(
            student=consumer.user, conversation_id=consumer.conversation_id, agent_id="jeeves",
        )
        for row in consumer.messages:
            await chat.chat_messages.acreate(sender=row["role"], content=row["content"])
        await consumer.receive(json.dumps({"edit": {"index": 0, "content": "engineered question"}}))
        edited = await chat.chat_messages.aget(sender="user")
        assert edited.content == "engineered question"
        assert consumer.messages[0]["content"] == "engineered question"
        assert consumer.messages[0]["edited"] is True

        captured = {}

        async def fake_respond(blueprint_id, contents_div_id, params=None):
            captured["messages"] = [dict(m) for m in consumer.messages]
            captured["blueprint"] = blueprint_id
            captured["params"] = params

        with patch("swarm.consumers.render_to_string", return_value="<div/>"):
            with patch.object(consumer, "send", new_callable=AsyncMock):
                with patch.object(consumer, "respond_with_blueprint", side_effect=fake_respond):
                    await consumer.receive(
                        json.dumps({"message": "follow up", "blueprint": "jeeves"})
                    )

        assert captured["blueprint"] == "jeeves"
        assert captured["messages"][0]["content"] == "engineered question"
        assert captured["messages"][-1]["content"] == "follow up"

    @pytest.mark.asyncio
    @pytest.mark.django_db(transaction=True)
    async def test_edit_frame_api_cli_persist_remote_ignored(self, consumer, django_user_model):
        """REQ-49 + 8831baf9: CLI edits persist (the edit restarts the provider
        session, surfaced by cli_session_reset); remote stays read-only."""
        consumer.messages = [{"role": "user", "content": "stay"}]
        consumer.conversation_id = "test-conv-123"

        consumer.default_blueprint = "cli:grok"
        consumer.active_agent = "cli:grok"
        from channels.db import database_sync_to_async
        from swarm.models import ChatConversation

        consumer.user = await database_sync_to_async(django_user_model.objects.create_user)("ws-cli-edit-owner")
        chat = await ChatConversation.objects.acreate(
            student=consumer.user, conversation_id=consumer.conversation_id, agent_id="cli:grok",
        )
        await chat.chat_messages.acreate(sender="user", content="stay")
        await consumer.receive(json.dumps({"edit": {"index": 0, "content": "cli edit"}}))
        edited = await chat.chat_messages.aget(sender="user")
        assert edited.content == "cli edit"
        assert consumer.messages[0]["content"] == "cli edit"
        assert consumer.messages[0]["edited"] is True

        consumer.default_blueprint = "remote:acp"
        consumer.active_agent = "remote:acp"
        with patch.object(consumer, "save_conversation", new_callable=AsyncMock) as mock_save:
            await consumer.receive(json.dumps({"edit": {"index": 0, "content": "nope"}}))
            mock_save.assert_not_called()
        await edited.arefresh_from_db()
        assert edited.content == "cli edit"
        assert consumer.messages[0]["content"] == "cli edit"

    @pytest.mark.asyncio
    @pytest.mark.django_db(transaction=True)
    async def test_reaction_frame_toggles_and_emits(self, consumer):
        """#2276: client reaction frame toggles user reaction, persists and emits."""
        consumer.messages = [{"role": "assistant", "content": "nice"}]
        consumer.conversation_id = "test-conv-react"
        consumer.default_blueprint = "jeeves"
        consumer.active_agent = "jeeves"
        sent = []

        async def fake_send(*, text_data=None, **_kwargs):
            sent.append(text_data)

        consumer.send = fake_send
        with patch.object(consumer, "save_conversation", new_callable=AsyncMock) as mock_save:
            await consumer.receive(json.dumps({"reaction": {"index": 0, "emoji": "👍"}}))
            mock_save.assert_called_once()
        assert consumer.messages[0]["reactions"] == [{"emoji": "👍", "actors": ["user"]}]
        assert len(sent) == 1
        payload = json.loads(sent[0])
        assert payload["type"] == "reaction"
        assert payload["emoji"] == "👍"
        assert payload["index"] == 0

    @pytest.mark.asyncio
    async def test_reaction_frame_is_refused_when_disabled_and_changes_nothing(
        self, consumer, monkeypatch
    ):
        """When reactions are disabled by environment flag, reaction frames are ignored."""
        monkeypatch.setenv("SWARM_DISABLE_REACTIONS", "true")
        consumer.messages = [{"role": "assistant", "content": "nice"}]
        consumer.conversation_id = "test-conv-react"
        consumer.default_blueprint = "jeeves"
        consumer.active_agent = "jeeves"
        sent = []

        async def fake_send(*, text_data=None, **_kwargs):
            sent.append(text_data)

        consumer.send = fake_send
        with patch.object(consumer, "save_conversation", new_callable=AsyncMock) as mock_save:
            await consumer.receive(json.dumps({"reaction": {"index": 0, "emoji": "👍"}}))
            mock_save.assert_not_called()
        assert "reactions" not in consumer.messages[0]
        assert sent == []

    @pytest.mark.asyncio
    @pytest.mark.django_db(transaction=True)
    async def test_reaction_frame_uses_the_persisted_custom_palette(self, consumer, monkeypatch):
        from channels.db import database_sync_to_async
        from swarm.models import UserPreference
        from swarm.core.user_preferences import USER_REACTION_EMOJIS_KEY

        monkeypatch.delenv("DJANGO_ALLOW_ASYNC_UNSAFE", raising=False)

        @database_sync_to_async
        def create_user():
            user = get_user_model().objects.create_user(username="reaction-custom-palette")
            UserPreference.objects.update_or_create(
                user=user, defaults={"values": {USER_REACTION_EMOJIS_KEY: ["🎉"]}}
            )
            return user

        consumer.user = await create_user()
        consumer.messages = [{"role": "assistant", "content": "done"}]
        consumer.conversation_id = "reaction-custom-palette"
        with patch.object(consumer, "save_conversation", new_callable=AsyncMock) as save:
            with patch.object(consumer, "send", new_callable=AsyncMock) as send:
                await consumer.receive(json.dumps({"reaction": {"index": 0, "emoji": "🎉"}}))
                save.assert_awaited_once_with(consumer.conversation_id, consumer.messages)
                assert json.loads(send.await_args.kwargs["text_data"])["emoji"] == "🎉"
                assert consumer.messages[0]["reactions"] == [{"emoji": "🎉", "actors": ["user"]}]
                save.reset_mock()
                send.reset_mock()
                await consumer.receive(json.dumps({"reaction": {"index": 0, "emoji": "👍"}}))
                save.assert_not_awaited()
                send.assert_not_awaited()
                assert consumer.messages[0]["reactions"] == [{"emoji": "🎉", "actors": ["user"]}]

    @pytest.mark.asyncio
    async def test_a_stored_operator_reaction_is_never_rewritten(self, consumer):
        """#1927: history is not rewritten. A refused frame leaves a `user` row alone."""
        consumer.messages = [
            {"role": "user", "content": "nice", "reactions": [{"emoji": "👍", "actors": ["user"]}]}
        ]
        consumer.conversation_id = "test-conv-react"
        consumer.default_blueprint = "jeeves"
        consumer.active_agent = "jeeves"

        async def fake_send(*, text_data=None, **_kwargs):
            return None

        consumer.send = fake_send
        with patch.object(consumer, "save_conversation", new_callable=AsyncMock) as mock_save:
            await consumer.receive(json.dumps({"reaction": {"index": 0, "emoji": "🎉"}}))
            mock_save.assert_not_called()
        assert consumer.messages[0]["reactions"] == [{"emoji": "👍", "actors": ["user"]}]


# =============================================================================
# Blueprint Selection Tests
# =============================================================================


@pytest.mark.usefixtures("unit_direct_admission")
class TestBlueprintSelection:
    """Tests for blueprint-aware reply routing in receive()."""

    @pytest.mark.asyncio
    async def test_receive_blueprint_field_routes_to_blueprint(self, consumer):
        """{"message", "blueprint"} should dispatch to the blueprint path."""
        consumer.messages = []
        text_data = json.dumps({"message": "Hello", "blueprint": "jeeves"})

        with patch('swarm.consumers.render_to_string', return_value="<div></div>"):
            with patch.object(consumer, 'send', new_callable=AsyncMock):
                with patch.object(consumer, 'respond_with_blueprint', new_callable=AsyncMock) as mock_bp:
                    with patch.object(consumer, 'respond_with_default_model', new_callable=AsyncMock) as mock_default:
                        await consumer.receive(text_data)

                        mock_bp.assert_awaited_once()
                        assert mock_bp.await_args.args[0] == "jeeves"
                        mock_default.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_receive_without_blueprint_uses_default_model(self, consumer):
        """Plain {"message"} frames keep the legacy default-model path."""
        consumer.messages = []
        text_data = json.dumps({"message": "Hello"})

        with patch('swarm.consumers.render_to_string', return_value="<div></div>"):
            with patch.object(consumer, 'send', new_callable=AsyncMock):
                with patch.object(consumer, 'respond_with_blueprint', new_callable=AsyncMock) as mock_bp:
                    with patch.object(consumer, 'respond_with_default_model', new_callable=AsyncMock) as mock_default:
                        await consumer.receive(text_data)

                        mock_default.assert_awaited_once()
                        mock_bp.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_receive_uses_connection_default_blueprint(self, consumer):
        """The ?blueprint= connection default applies to plain frames."""
        consumer.messages = []
        consumer.default_blueprint = "jeeves"
        text_data = json.dumps({"message": "Hello"})

        with patch('swarm.consumers.render_to_string', return_value="<div></div>"):
            with patch.object(consumer, 'send', new_callable=AsyncMock):
                with patch.object(consumer, 'respond_with_blueprint', new_callable=AsyncMock) as mock_bp:
                    await consumer.receive(text_data)

                    assert mock_bp.await_args.args[0] == "jeeves"

    @pytest.mark.asyncio
    async def test_receive_message_field_overrides_connection_default(self, consumer):
        """A per-message blueprint field wins over the connection default."""
        consumer.messages = []
        consumer.default_blueprint = "jeeves"
        text_data = json.dumps({"message": "Hello", "blueprint": "zeus"})

        with patch('swarm.consumers.render_to_string', return_value="<div></div>"):
            with patch.object(consumer, 'send', new_callable=AsyncMock):
                with patch.object(consumer, 'respond_with_blueprint', new_callable=AsyncMock) as mock_bp:
                    await consumer.receive(text_data)

                    assert mock_bp.await_args.args[0] == "zeus"

    @pytest.mark.asyncio
    async def test_receive_team_params_uses_stub_runtime(self, consumer):
        """REQ-23 / #1291: a roster yielding nothing keeps the stub runtime."""
        consumer.messages = []
        consumer.default_blueprint = 'demo-team'
        consumer.conversation_id = "test-conv-123"
        text_data = json.dumps({
            "message": "hello roster",
            "params": {"team": "demo-team", "target": "all"},
        })

        empty_run = RosterRun(roster_id="demo-team", target="all")
        with patch("swarm.consumers.render_to_string", return_value="<div></div>"):
            with patch.object(consumer, "send", new_callable=AsyncMock):
                with patch(
                    "swarm.core.team_roster_executor.execute_roster",
                    new_callable=AsyncMock,
                ) as mock_exec:
                    mock_exec.return_value = empty_run
                    with patch.object(consumer, "respond_with_team_stub", new_callable=AsyncMock) as mock_team:
                        with patch.object(consumer, "respond_with_blueprint", new_callable=AsyncMock) as mock_bp:
                            with patch.object(consumer, "respond_with_default_model", new_callable=AsyncMock) as mock_default:
                                await consumer.receive(text_data)

                                mock_exec.assert_awaited_once()
                                mock_team.assert_awaited_once()
                                assert mock_team.await_args.args[0]["team"] == "demo-team"
                                assert mock_team.await_args.args[0]["target"] == "all"
                                mock_bp.assert_not_awaited()
                                mock_default.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_receive_cli_member_routes_to_roster_executor(self, consumer):
        """#1291: a cli-backed member send runs the real roster executor."""
        consumer.messages = []
        consumer.default_blueprint = 'demo-harness-kinds'
        consumer.conversation_id = "test-conv-123"
        text_data = json.dumps({
            "message": "ping the CLI",
            "params": {"team": "demo-harness-kinds", "target": "grok-cli"},
        })

        real_run = RosterRun(
            roster_id="demo-harness-kinds",
            target="grok-cli",
            combined="Grok CLI:\nreal reply from executor",
        )
        with patch("swarm.consumers.render_to_string", return_value="<div></div>"):
            with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
                with patch(
                    "swarm.core.team_roster_executor.execute_roster",
                    new_callable=AsyncMock,
                ) as mock_exec:
                    mock_exec.return_value = real_run
                    with patch.object(consumer, "respond_with_team_stub", new_callable=AsyncMock) as mock_team:
                        with patch.object(consumer, "respond_with_blueprint", new_callable=AsyncMock) as mock_bp:
                            await consumer.receive(text_data)

        mock_exec.assert_awaited_once()
        assert mock_exec.await_args.args[0] == "demo-harness-kinds"
        assert mock_exec.await_args.args[1] == "grok-cli"
        mock_team.assert_not_awaited()
        mock_bp.assert_not_awaited()
        sent = "".join(
            call.kwargs.get("text_data") or (call.args[0] if call.args else "")
            for call in mock_send.await_args_list
        )
        assert "real reply from executor" in sent

    # -- optional decision routing (roster `decision` block) -----------------
    #
    # The routing decision itself is pinned in
    # tests/core/test_decision_routed_roster_send.py. What only the socket can
    # show is what the turn does with the outcome: a selection narrows the
    # dispatch to that one member and says so on the wire before it answers,
    # and a refusal dispatches nothing and states its reason.

    @staticmethod
    def _decision_roster():
        return {
            "id": "support",
            "name": "Support",
            "decision": {"signal": "service", "endpoint": "https://decision.invalid"},
            "members": [
                {
                    "id": "order-desk",
                    "name": "Order Desk",
                    "kind": "blueprint",
                    "role": "default",
                    "source": "blueprint:order-desk",
                    "description": "Order status and shipping",
                },
                {
                    "id": "billing-desk",
                    "name": "Billing Desk",
                    "kind": "blueprint",
                    "role": "default",
                    "source": "blueprint:billing-desk",
                    "description": "Refunds and payment failures",
                },
            ],
        }

    @staticmethod
    def _service_answer(choice):
        async def fake_post(payload, endpoint, timeout_s):
            fake_post.seen = {"payload": payload, "endpoint": endpoint, "timeout_s": timeout_s}
            return {
                "answers": {
                    "responder": {
                        "type": "choice",
                        "choice": choice,
                        "probabilities": {"order-desk": 0.04, "billing-desk": 0.94},
                    }
                }
            }

        fake_post.seen = {}
        return fake_post

    @pytest.mark.asyncio
    async def test_decision_routing_narrows_a_roster_send_to_the_selected_member(
        self, consumer, monkeypatch
    ):
        """A configured roster send runs ONE member, and names it first."""
        consumer.messages = []
        consumer.default_blueprint = 'support'
        consumer.conversation_id = "test-conv-123"
        roster = self._decision_roster()
        monkeypatch.setattr(
            "swarm.core.team_roster_executor.resolve_roster",
            lambda rid: roster if rid == "support" else None,
        )
        monkeypatch.setattr(
            "swarm.core.team_rosters.resolve_roster",
            lambda rid: roster if rid == "support" else None,
        )
        fake_post = self._service_answer("billing-desk")
        monkeypatch.setattr("swarm.core.decision_routing.post_decision_request", fake_post)
        text_data = json.dumps({
            "message": "I was charged twice",
            "params": {"team": "support", "target": "all"},
        })

        with patch('swarm.consumers.render_to_string', return_value="<div></div>"):
            with patch.object(consumer, 'send', new_callable=AsyncMock) as mock_send:
                with patch.object(consumer, 'respond_with_blueprint', new_callable=AsyncMock) as mock_bp:
                    with patch.object(consumer, 'respond_with_team_stub', new_callable=AsyncMock) as mock_team:
                        await consumer.receive(text_data)

        # The real seam asked the service for the finite set of snapshot ids...
        assert set(fake_post.seen["payload"]["questions"]["responder"]["criteria"]) == {
            "order-desk",
            "billing-desk",
        }
        # ...and the send ran that member, not the roster.
        mock_bp.assert_awaited_once()
        assert mock_bp.await_args.args[0] == "billing-desk"
        mock_team.assert_not_awaited()
        sent = "".join(
            call.kwargs.get("text_data") or (call.args[0] if call.args else "")
            for call in mock_send.await_args_list
        )
        assert "Decision routing selected Billing Desk" in sent
        # The visible routing line carries no configured address.
        assert "decision.invalid" not in sent

    @pytest.mark.asyncio
    async def test_a_refused_decision_route_dispatches_nothing_and_says_why(
        self, consumer, monkeypatch
    ):
        """A decision that names an off-roster member sends nobody an answer."""
        consumer.messages = []
        consumer.default_blueprint = 'support'
        consumer.conversation_id = "test-conv-123"
        roster = self._decision_roster()
        monkeypatch.setattr(
            "swarm.core.team_roster_executor.resolve_roster",
            lambda rid: roster if rid == "support" else None,
        )
        monkeypatch.setattr(
            "swarm.core.team_rosters.resolve_roster",
            lambda rid: roster if rid == "support" else None,
        )
        monkeypatch.setattr(
            "swarm.core.decision_routing.post_decision_request",
            self._service_answer("c9"),
        )
        text_data = json.dumps({
            "message": "hello",
            "params": {"team": "support", "target": "all"},
        })

        with patch('swarm.consumers.render_to_string', return_value="<div></div>"):
            with patch.object(consumer, 'send', new_callable=AsyncMock):
                with patch.object(consumer, 'respond_with_blueprint', new_callable=AsyncMock) as mock_bp:
                    with patch.object(consumer, 'respond_with_team_stub', new_callable=AsyncMock) as mock_team:
                        with patch.object(consumer, 'send_error_message', new_callable=AsyncMock) as mock_error:
                            with patch(
                                "swarm.core.team_roster_executor.execute_roster",
                                new_callable=AsyncMock,
                            ) as mock_exec:
                                await consumer.receive(text_data)

        mock_exec.assert_not_awaited()
        mock_bp.assert_not_awaited()
        mock_team.assert_not_awaited()
        # The operator is told what happened, in the existing error partial.
        mock_error.assert_awaited_once()
        shown = mock_error.await_args.args[1]
        assert shown.startswith("Decision routing refused this send: ")
        assert "not in this turn" in shown
        assert "decision.invalid" not in shown

    @pytest.mark.asyncio
    async def test_a_roster_without_decision_config_is_untouched(self, consumer, monkeypatch):
        """A roster with no `decision` block fans out exactly as it did before."""
        consumer.messages = []
        consumer.default_blueprint = 'support'
        consumer.conversation_id = "test-conv-123"
        roster = self._decision_roster()
        roster.pop("decision")
        monkeypatch.setattr(
            "swarm.core.team_roster_executor.resolve_roster",
            lambda rid: roster if rid == "support" else None,
        )
        monkeypatch.setattr(
            "swarm.core.team_rosters.resolve_roster",
            lambda rid: roster if rid == "support" else None,
        )

        async def never_called(*args, **kwargs):
            raise AssertionError("an unconfigured roster must not consult a decision")

        monkeypatch.setattr("swarm.core.decision_routing.post_decision_request", never_called)
        text_data = json.dumps({
            "message": "everyone answers",
            "params": {"team": "support", "target": "all"},
        })
        run = RosterRun(roster_id="support", target="all", combined="two answers")

        with patch('swarm.consumers.render_to_string', return_value="<div></div>"):
            with patch.object(consumer, 'send', new_callable=AsyncMock):
                with patch(
                    "swarm.core.team_roster_executor.execute_roster",
                    new_callable=AsyncMock,
                ) as mock_exec:
                    mock_exec.return_value = run
                    with patch.object(consumer, 'respond_with_blueprint', new_callable=AsyncMock):
                        await consumer.receive(text_data)

        mock_exec.assert_awaited_once()
        assert mock_exec.await_args.args[1] == "all"

    @pytest.mark.asyncio
    async def test_turn_cancel_stops_roster_fanout_without_stub(self, consumer, monkeypatch):
        """Composer Stop during a roster fan-out cancels every leg.

        The placeholder closes as Interrupted. It does not persist the
        aggregate and it does not fall through to the team stub echo.
        """
        consumer.messages = []
        consumer.default_blueprint = 'demo-team'
        consumer.conversation_id = "test-conv-123"

        async def hang(blueprint_id, prompt, *, brief=None, **_kwargs):
            del blueprint_id, prompt, brief
            await asyncio.sleep(30)
            return "ok:should-not-finish"

        roster = {
            "id": "demo-team",
            "name": "Fan",
            "members": [
                {
                    "id": "alpha",
                    "name": "Alpha",
                    "kind": "blueprint",
                    "role": "default",
                    "source": "blueprint:alpha",
                },
                {
                    "id": "bravo",
                    "name": "Bravo",
                    "kind": "blueprint",
                    "role": "default",
                    "source": "blueprint:bravo",
                },
                {
                    "id": "charlie",
                    "name": "Charlie",
                    "kind": "blueprint",
                    "role": "default",
                    "source": "blueprint:charlie",
                },
            ],
        }
        monkeypatch.setattr("swarm.core.team_roster_executor._run_blueprint_member", hang)
        monkeypatch.setattr(
            "swarm.core.team_roster_executor.resolve_roster",
            lambda rid: roster if rid == "demo-team" else None,
        )
        sent: list[str] = []

        async def capture_send(*, text_data=None, **_kwargs):
            sent.append(text_data or "")

        def fake_render(template, context):
            message = context.get("message", "")
            contents_id = context.get("contents_div_id", "")
            if "final_system" in str(template):
                return f'<div id="{contents_id}" class="assistant-final">{message}</div>'
            return f'<div id="{contents_id}" class="assistant-start"></div>'

        def _frames():
            for frame in sent:
                try:
                    yield json.loads(frame)
                except json.JSONDecodeError:
                    continue

        with patch("swarm.consumers.render_to_string", side_effect=fake_render):
            with patch.object(consumer, "send", new_callable=AsyncMock, side_effect=capture_send):
                with patch(
                    "swarm.core.team_rosters.blueprint_id_for_team_target",
                    return_value=None,
                ):
                    running = asyncio.create_task(
                        consumer.receive(
                            json.dumps(
                                {
                                    "message": "fan out",
                                    "params": {"team": "demo-team", "target": "all"},
                                }
                            )
                        )
                    )
                    turn_id = ""
                    saw_running = False
                    for _ in range(100):
                        await asyncio.sleep(0.02)
                        for payload in _frames():
                            if payload.get("type") == "turn_started" and payload.get("turn_id"):
                                turn_id = str(payload["turn_id"])
                            if (
                                payload.get("type") == "fan_out_leg"
                                and payload.get("status") == "running"
                            ):
                                saw_running = True
                        if turn_id and saw_running:
                            break
                    assert turn_id, "turn_started never arrived"
                    assert saw_running, "fan-out leg never reached running"
                    await consumer.receive(
                        json.dumps({"type": "cancel_turn", "turn_id": turn_id})
                    )
                    await asyncio.wait_for(running, timeout=5)

        joined = "\n".join(sent)
        assert "Interrupted." in joined
        assert "[team:" not in joined
        assert "ok:should-not-finish" not in joined
        assert not any(row.get("role") == "assistant" for row in consumer.messages)

    @pytest.mark.asyncio
    async def test_turn_cancel_leaves_another_teams_fanout_running(self, consumer):
        """A stop aimed at team A does not cancel team B's legs."""
        from swarm.core.team_roster_executor import FanOutCancel

        async def hang():
            await asyncio.sleep(30)

        with patch.object(consumer, "send", new_callable=AsyncMock):
            turn_a = await consumer._begin_turn(agent_id="team-a")
            turn_b = await consumer._begin_turn(agent_id="team-b")
            handle_a = FanOutCancel()
            handle_b = FanOutCancel()
            task_a = asyncio.create_task(hang())
            task_b = asyncio.create_task(hang())
            handle_a.track("alpha")
            handle_a.bind("alpha", task_a)
            handle_b.track("bravo")
            handle_b.bind("bravo", task_b)
            consumer._fan_out_handles()[turn_a.turn_id] = handle_a
            consumer._fan_out_handles()[turn_b.turn_id] = handle_b
            try:
                await consumer._cancel_current_turn(turn_id=turn_a.turn_id)
                assert handle_a.is_requested("alpha")
                assert handle_b.is_requested("bravo") is False
                await consumer._cancel_current_turn(leg_id="bravo")
                assert handle_b.is_requested("bravo")
            finally:
                task_a.cancel()
                task_b.cancel()
                await asyncio.gather(task_a, task_b, return_exceptions=True)
                consumer._fan_out_handles().pop(turn_a.turn_id, None)
                consumer._fan_out_handles().pop(turn_b.turn_id, None)
                consumer.active_turns.pop(turn_a.turn_id, None)
                if turn_b.turn_id in consumer.active_turns:
                    await consumer._end_turn(turn_b)


    @pytest.mark.asyncio
    async def test_receive_demo_sdlc_ba_uses_blueprint_not_stub(self, consumer):
        """#113: BA on demo SDLC must run sdlc_handoff, not the team echo stub."""
        consumer.messages = []
        consumer.default_blueprint = 'demo-sdlc-pipeline'
        consumer.conversation_id = "test-conv-123"
        text_data = json.dumps({
            "message": "Write a story for login",
            "params": {"team": "demo-sdlc-pipeline", "target": "ba"},
        })

        with patch("swarm.consumers.render_to_string", return_value="<div></div>"):
            with patch.object(consumer, "send", new_callable=AsyncMock):
                with patch.object(consumer, "respond_with_team_stub", new_callable=AsyncMock) as mock_team:
                    with patch.object(consumer, "respond_with_blueprint", new_callable=AsyncMock) as mock_bp:
                        with patch.object(consumer, "respond_with_default_model", new_callable=AsyncMock) as mock_default:
                            await consumer.receive(text_data)

                            mock_bp.assert_awaited_once()
                            assert mock_bp.await_args.args[0] == "sdlc_handoff"
                            mock_team.assert_not_awaited()
                            mock_default.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_receive_status_frame_appends_without_llm(self, consumer):
        """REQ-46: type=status persists a transcript line and skips the model."""
        consumer.messages = []
        consumer.conversation_id = "conv-status"
        text_data = json.dumps({
            "type": "status",
            "text": "CLI: antigravity → grok",
            "agent": "cli_agent",
        })

        with patch.object(consumer, "save_conversation", new_callable=AsyncMock) as mock_save:
            with patch.object(consumer, "respond_with_blueprint", new_callable=AsyncMock) as mock_bp:
                with patch.object(consumer, "respond_with_default_model", new_callable=AsyncMock) as mock_default:
                    await consumer.receive(text_data)

        assert consumer.messages == []
        assert consumer.ui_events[0]["role"] == "status"
        assert consumer.ui_events[0]["content"] == "CLI: antigravity → grok"
        assert consumer.ui_events[0]["ts"]
        assert consumer.active_agent == "cli_agent"
        mock_save.assert_awaited_once()
        mock_bp.assert_not_awaited()
        mock_default.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_team_stub_echoes_team_and_target(self, consumer):
        consumer.messages = [{"role": "user", "content": "ping"}]
        with patch("swarm.consumers.render_to_string", return_value="<div></div>"):
            with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
                await consumer.respond_with_team_stub(
                    {"team": "demo-team", "target": "codey"},
                    "ping",
                    "message-response-team",
                )
        sent = "".join(
            call.kwargs.get("text_data") or call.args[0]
            for call in mock_send.await_args_list
        )
        assert "team:demo-team" in sent
        assert "target:codey" in sent
        assert consumer.messages[-1]["role"] == "assistant"

    @pytest.mark.asyncio
    async def test_team_stub_echoes_remote_member_target(self, consumer):
        """PR #318 / REQ-23: target may be a kind=remote member id (no live LAN)."""
        consumer.messages = [{"role": "user", "content": "ping hermes"}]
        with patch("swarm.consumers.render_to_string", return_value="<div></div>"):
            with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
                await consumer.respond_with_team_stub(
                    {"team": "harness-team", "target": "hermes"},
                    "ping hermes",
                    "message-response-remote",
                )
        sent = "".join(
            call.kwargs.get("text_data") or call.args[0]
            for call in mock_send.await_args_list
        )
        assert "team:harness-team" in sent
        assert "target:hermes" in sent

    @pytest.mark.asyncio
    async def test_team_stub_emits_open_in_hermes_task_card(self, consumer):
        """REQ-84: team tasking a stub Hermes remote emits Open in Hermes chrome."""
        payload = {
            "type": "teammate_task",
            "team_id": "harness-team",
            "worker_id": "hermes",
            "worker_kind": "hermes",
            "title": "ping hermes",
            "status": "Running",
            "href": "http://127.0.0.1:9119/stub-hermes",
            "open_in_label": "Open in Hermes",
        }
        consumer.messages = [{"role": "user", "content": "ping hermes"}]
        consumer.ui_events = []
        with patch("swarm.consumers.render_to_string", return_value="<div></div>"):
            with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
                with patch(
                    "swarm.core.teammate_task.teammate_tasks_for_team_send",
                    return_value=[payload],
                ):
                    await consumer.respond_with_team_stub(
                        {"team": "harness-team", "target": "hermes"},
                        "ping hermes",
                        "message-response-remote",
                    )
        sent = "".join(
            call.kwargs.get("text_data") or call.args[0]
            for call in mock_send.await_args_list
        )
        assert "teammate_task" in sent
        assert "Open in Hermes" in sent
        assert "http://127.0.0.1:9119/stub-hermes" in sent
        assert "OMB" not in sent
        assert consumer.ui_events
        assert consumer.ui_events[0]["kind"] == "teammate_task"

    @pytest.mark.asyncio
    async def test_team_stub_without_remote_emits_no_open_in_card(self, consumer):
        consumer.messages = [{"role": "user", "content": "ping"}]
        consumer.ui_events = []
        with patch("swarm.consumers.render_to_string", return_value="<div></div>"):
            with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
                with patch(
                    "swarm.core.teammate_task.teammate_tasks_for_team_send",
                    return_value=[],
                ):
                    await consumer.respond_with_team_stub(
                        {"team": "local-team", "target": "codey"},
                        "ping",
                        "message-response-local",
                    )
        sent = "".join(
            call.kwargs.get("text_data") or call.args[0]
            for call in mock_send.await_args_list
        )
        assert "teammate_task" not in sent
        assert "Open in Hermes" not in sent
        assert consumer.ui_events == []

    @pytest.mark.asyncio
    async def test_unknown_blueprint_sends_error_partial(self, consumer):
        """Unknown blueprint -> error partial; no assistant message recorded."""
        consumer.messages = [{"role": "user", "content": "Hello"}]

        with patch('swarm.views.utils.get_blueprint_instance', new_callable=AsyncMock) as mock_get:
            mock_get.return_value = None
            with patch.object(consumer, 'send', new_callable=AsyncMock) as mock_send:
                await consumer.respond_with_blueprint("nope", "message-response-abc")

                sent = "".join(
                    call.kwargs.get("text_data") or call.args[0]
                    for call in mock_send.await_args_list
                )
                assert "nope" in sent
                assert "not found" in sent
                # The error is transport-level: not appended to history.
                assert all(m["role"] != "assistant" for m in consumer.messages)

    @pytest.mark.asyncio
    async def test_blueprint_reply_streams_chunk_and_final(self, consumer, monkeypatch):
        """A blueprint reply emits an OOB chunk + final partial and is
        appended to the conversation history (last message wins, spinner
        side-channel chunks skipped — same semantics as chat_views)."""
        # SWARM_TEST_MODE short-circuits respond_with_blueprint before the mock.
        monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
        consumer.messages = [{"role": "user", "content": "Hello"}]

        async def fake_run(messages, **kwargs):
            yield {"type": "spinner_update", "spinner": "Generating."}
            yield {"messages": [{"role": "assistant", "content": "BP reply"}]}

        instance = MagicMock()
        instance.run = fake_run

        with patch('swarm.views.utils.get_blueprint_instance', new_callable=AsyncMock) as mock_get:
            mock_get.return_value = instance
            with patch.object(consumer, 'send', new_callable=AsyncMock) as mock_send:
                await consumer.respond_with_blueprint("jeeves", "message-response-abc")

                frames = [
                    call.kwargs.get("text_data") or call.args[0]
                    for call in mock_send.await_args_list
                ]
                assert len(frames) == 2  # OOB chunk + final partial
                assert 'hx-swap-oob="beforeend:#message-response-abc"' in frames[0]
                assert "BP reply" in frames[0]
                assert "BP reply" in frames[1]
                assert consumer.messages[-1]["role"] == "assistant"
                assert consumer.messages[-1]["content"] == "BP reply"
                assert consumer.messages[-1]["ts"]

    @pytest.mark.asyncio
    async def test_blueprint_error_body_reply_is_meaningful_error(self, consumer, monkeypatch):
        """#133: a gateway JSON error body (or its head) must surface as a
        meaningful error naming the LLM profile — never as a successful
        assistant reply appended to the conversation."""
        monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
        consumer.messages = [{"role": "user", "content": "Hello"}]

        async def fake_run(messages, **kwargs):
            yield {"messages": [{"role": "assistant", "content": "{"}]}

        instance = MagicMock()
        instance.run = fake_run
        instance._params = {}

        with patch("swarm.views.utils.get_blueprint_instance", new_callable=AsyncMock) as mock_get:
            mock_get.return_value = instance
            with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
                await consumer.respond_with_blueprint(
                    "api_agent", "message-response-err", params={"model": "auxiliary"}
                )

                frames = [
                    call.kwargs.get("text_data") or call.args[0]
                    for call in mock_send.await_args_list
                ]
                error_html = "".join(frames)
                assert "Error:" in error_html
                assert "JSON error body" in error_html
                assert "auxiliary" in error_html
                # Never persisted as an assistant turn.
                assert all(m.get("role") != "assistant" for m in consumer.messages)

    @pytest.mark.asyncio
    async def test_blueprint_error_body_extracts_gateway_message(self, consumer, monkeypatch):
        """#133: a full {"error": {...}} body surfaces the gateway message."""
        monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
        consumer.messages = [{"role": "user", "content": "Hello"}]

        async def fake_run(messages, **kwargs):
            yield {
                "messages": [
                    {
                        "role": "assistant",
                        "content": '{"error": {"message": "Invalid model name passed in model=test-probe."}}',
                    }
                ]
            }

        instance = MagicMock()
        instance.run = fake_run
        instance._params = {}

        with patch("swarm.views.utils.get_blueprint_instance", new_callable=AsyncMock) as mock_get:
            mock_get.return_value = instance
            with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
                await consumer.respond_with_blueprint("api_agent", "message-response-err")

                frames = [
                    call.kwargs.get("text_data") or call.args[0]
                    for call in mock_send.await_args_list
                ]
                assert "Invalid model name passed in model=test-probe." in "".join(frames)
                assert all(m.get("role") != "assistant" for m in consumer.messages)

    @pytest.mark.asyncio
    async def test_blueprint_session_notice_is_bubbleless_status(self, consumer, monkeypatch):
        """REQ-52: CLI session notice is a status line, not an assistant bubble."""
        monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
        consumer.messages = [{"role": "user", "content": "Hello"}]

        async def fake_run(messages, **kwargs):
            yield {
                "type": "cli_session_notice",
                "content": "Started a new echo session.",
                "resumed": False,
            }
            yield {"messages": [{"role": "assistant", "content": "ok"}]}

        instance = MagicMock()
        instance.run = fake_run
        instance._params = {}

        with patch("swarm.views.utils.get_blueprint_instance", new_callable=AsyncMock) as mock_get:
            mock_get.return_value = instance
            with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
                await consumer.respond_with_blueprint("cli_agent", "message-response-cli")

                frames = [
                    call.kwargs.get("text_data") or call.args[0]
                    for call in mock_send.await_args_list
                ]
                assert any("chat-status-line" in frame for frame in frames)
                assert any("Started a new echo session." in frame for frame in frames)
                assert "Restored" not in "".join(frames)
                from swarm.core.transcript_roles import reconstruct_display

                status_rows = [m for m in consumer.ui_events if m.get("role") == "status"]
                assert status_rows
                assert status_rows[0]["content"] == "Started a new echo session."
                assert status_rows[0].get("ts")
                assert all(m.get("role") != "status" for m in consumer.messages)
                display = reconstruct_display(consumer.messages, consumer.ui_events)
                roles = [m["role"] for m in display]
                assert roles.index("status") < roles.index("assistant")
                status_i = next(i for i, frame in enumerate(frames) if "Started a new echo session." in frame)
                assistant_i = next(i for i, frame in enumerate(frames) if "ok" in frame)
                assert status_i < assistant_i
                instance.set_params.assert_called()
                passed = instance.set_params.call_args[0][0]
                assert passed.get("agent") == "cli_agent"

    @pytest.mark.asyncio
    async def test_blueprint_progress_is_bubbleless_status(self, consumer, monkeypatch):
        """CLI/orchestration progress renders as status, never as the reply."""
        monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
        consumer.messages = [{"role": "user", "content": "Hello"}]

        async def fake_run(messages, **kwargs):
            yield {
                "type": "fusion_progress",
                "content": "_Running CLI agent `echo`..._",
            }
            yield {"type": "fusion_progress", "content": "[tool] ls", "transient": True}
            yield {"messages": [{"role": "assistant", "content": "done"}]}

        instance = MagicMock()
        instance.run = fake_run
        instance._params = {}

        with patch("swarm.views.utils.get_blueprint_instance", new_callable=AsyncMock) as mock_get:
            mock_get.return_value = instance
            with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
                await consumer.respond_with_blueprint("cli_agent", "message-response-prog")

                frames = [
                    call.kwargs.get("text_data") or call.args[0]
                    for call in mock_send.await_args_list
                ]

        assert any(
            "chat-status-line" in frame and "Running CLI agent" in frame for frame in frames
        )
        assert any("chat-status-line" in frame and "[tool] ls" in frame for frame in frames)
        # Neither progress line leaks into the persisted assistant reply.
        assistant_text = "".join(
            str(m.get("content") or "")
            for m in consumer.messages
            if m.get("role") == "assistant"
        )
        assert "tool" not in assistant_text
        assert "Running CLI agent" not in assistant_text
        # Orchestration progress is durable status; a transient tool trace is not.
        status_contents = [
            e["content"] for e in consumer.ui_events if e.get("role") == "status"
        ]
        assert any("Running CLI agent" in c for c in status_contents)
        assert "[tool] ls" not in status_contents

    @pytest.mark.asyncio
    async def test_cli_stdout_github_pr_emits_view_pr_card(self, consumer, monkeypatch):
        """REQ-79: a real GitHub PR URL in CLI stdout becomes REQ-71 chrome."""
        monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
        consumer.messages = [{"role": "user", "content": "open a pr"}]
        consumer.active_agent = "cli_agent"
        consumer.conversation_id = "conv-self-update"
        url = "https://github.com/matthewhand/open-swarm/pull/416"

        async def fake_run(messages, **kwargs):
            yield {"messages": [{"role": "assistant", "content": f"Opened {url}"}]}

        instance = MagicMock()
        instance.run = fake_run
        instance._params = {}

        with patch("swarm.views.utils.get_blueprint_instance", new_callable=AsyncMock) as mock_get:
            mock_get.return_value = instance
            with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
                await consumer.respond_with_blueprint("cli_agent", "message-response-pr")

        frames = [
            call.kwargs.get("text_data") or call.args[0]
            for call in mock_send.await_args_list
        ]
        assert any(url in frame for frame in frames)
        pr_json = [f for f in frames if '"type": "pr_opened"' in f or '"type":"pr_opened"' in f]
        assert pr_json
        assert url in pr_json[0]
        events = [row for row in consumer.ui_events if row.get("kind") == "pr_opened"]
        assert events
        assert url in events[0]["content"]
        assert all(row.get("kind") != "pr_opened" for row in consumer.messages)

    @pytest.mark.asyncio
    async def test_cli_stdout_without_pr_url_does_not_invent_card(self, consumer, monkeypatch):
        monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
        consumer.messages = [{"role": "user", "content": "hello"}]

        async def fake_run(messages, **kwargs):
            yield {"messages": [{"role": "assistant", "content": "Opened a PR (no url)"}]}

        instance = MagicMock()
        instance.run = fake_run
        instance._params = {}

        with patch("swarm.views.utils.get_blueprint_instance", new_callable=AsyncMock) as mock_get:
            mock_get.return_value = instance
            with patch.object(consumer, "send", new_callable=AsyncMock):
                await consumer.respond_with_blueprint("cli_agent", "message-response-nopr")

        assert not any(row.get("kind") == "pr_opened" for row in consumer.ui_events)

    @pytest.mark.django_db(transaction=True)
    @pytest.mark.asyncio
    async def test_receive_new_cli_session_notice_before_assistant_start(
        self, consumer, tmp_path, monkeypatch
    ):
        """REQ-92: first CLI turn sends the status line before assistant_start."""
        monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
        consumer.messages = []
        consumer.conversation_id = "conv-cli-new"

        def fake_render(template, context=None):
            if "user_message" in template:
                return "<div class='user-message'>hi</div>"
            if "system_message" in template:
                div_id = (context or {}).get("contents_div_id", "message-response-x")
                return (
                    '<div id="message-list" hx-swap-oob="beforeend">'
                    f'<div id="{div_id}" class="assistant-message"></div></div>'
                )
            return "<div></div>"

        frames = []

        async def capture_send(**kwargs):
            frames.append(kwargs.get("text_data") or "")

        with patch("swarm.consumers.render_to_string", side_effect=fake_render):
            with patch.object(consumer, "respond_with_blueprint", new_callable=AsyncMock):
                with patch.object(consumer, "send", new_callable=AsyncMock, side_effect=capture_send):
                    await consumer.receive(
                        json.dumps(
                            {
                                "message": "hello",
                                "blueprint": "cli_agent",
                                "params": {"cli": "grok"},
                            }
                        )
                    )

        assert any("Started a new grok session." in frame for frame in frames)
        status_i = next(i for i, frame in enumerate(frames) if "Started a new grok session." in frame)
        start_i = next(i for i, frame in enumerate(frames) if "assistant-message" in frame)
        assert status_i < start_i
        from swarm.core.transcript_roles import reconstruct_display

        assert [m["role"] for m in consumer.messages] == ["user"]
        display = reconstruct_display(consumer.messages, consumer.ui_events)
        assert [m["role"] for m in display[:2]] == ["user", "status"]
        assert display[1]["content"] == "Started a new grok session."

    @pytest.mark.django_db(transaction=True)
    @pytest.mark.asyncio
    async def test_receive_resume_does_not_emit_spurious_new_session(
        self, consumer, tmp_path, monkeypatch
    ):
        """REQ-92 / REQ-52: same-session turns do not print Started a new …"""
        monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
        from swarm.core.cli_sessions import put_cli_session

        put_cli_session("u1", "cli_agent", "grok", "sid-1")
        consumer.messages = []
        consumer.conversation_id = "conv-cli-resume"

        with patch("swarm.consumers.render_to_string", return_value="<div></div>"):
            with patch.object(consumer, "respond_with_blueprint", new_callable=AsyncMock):
                with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
                    await consumer.receive(
                        json.dumps(
                            {
                                "message": "again",
                                "blueprint": "cli_agent",
                                "params": {"cli": "grok"},
                            }
                        )
                    )
                    frames = [
                        call.kwargs.get("text_data") or call.args[0]
                        for call in mock_send.await_args_list
                    ]

        assert all("Started a new" not in str(frame) for frame in frames)
        assert all(m.get("content") != "Started a new grok session." for m in consumer.messages)
        assert all(
            m.get("content") != "Started a new grok session."
            for m in getattr(consumer, "ui_events", [])
        )

    @pytest.mark.django_db(transaction=True)
    @pytest.mark.asyncio
    async def test_receive_skips_new_session_notice_when_hop_already_recorded(
        self, consumer, tmp_path, monkeypatch
    ):
        """REQ-866: hop notice already in the transcript suppresses the short line."""
        monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
        hop = (
            "Started a new grok session (qwen → grok). "
            "No prior context to carry from qwen."
        )
        consumer.messages = []
        consumer.ui_events = [{"role": "status", "content": hop, "seq": 0}]
        consumer.conversation_id = "conv-cli-hop"

        with patch("swarm.consumers.render_to_string", return_value="<div></div>"):
            with patch.object(consumer, "respond_with_blueprint", new_callable=AsyncMock):
                with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
                    await consumer.receive(
                        json.dumps(
                            {
                                "message": "hello",
                                "blueprint": "cli_agent",
                                "params": {"cli": "grok"},
                            }
                        )
                    )
                    frames = [
                        call.kwargs.get("text_data") or call.args[0]
                        for call in mock_send.await_args_list
                    ]

        assert all("Started a new grok session." not in str(frame) for frame in frames)
        assert all(
            m.get("content") != "Started a new grok session."
            for m in getattr(consumer, "ui_events", [])
        )

    @pytest.mark.django_db(transaction=True)
    @pytest.mark.asyncio
    async def test_receive_skips_new_session_notice_when_hop_persisted(
        self, consumer, tmp_path, monkeypatch
    ):
        """REQ-866: REST hop on disk suppresses the prompt-time line on a stale socket."""
        monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
        hop = (
            "Started a new grok session (qwen → grok). "
            "No prior context to carry from qwen."
        )
        consumer.messages = []
        consumer.ui_events = []
        consumer.conversation_id = "conv-cli-hop-disk"
        persisted = {
            "messages": [],
            "ui_events": [{"role": "status", "content": hop}],
        }

        with patch("swarm.consumers._load_agent_record", return_value=persisted):
            with patch("swarm.consumers.render_to_string", return_value="<div></div>"):
                with patch.object(consumer, "respond_with_blueprint", new_callable=AsyncMock):
                    with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
                        await consumer.receive(
                            json.dumps(
                                {
                                    "message": "hello",
                                    "blueprint": "cli_agent",
                                    "params": {"cli": "grok"},
                                }
                            )
                        )
                        frames = [
                            call.kwargs.get("text_data") or call.args[0]
                            for call in mock_send.await_args_list
                        ]

        assert all("Started a new grok session." not in str(frame) for frame in frames)
        assert all(
            m.get("content") != "Started a new grok session."
            for m in getattr(consumer, "ui_events", [])
        )

    @pytest.mark.asyncio
    async def test_blueprint_run_uses_compacted_context(self, consumer, monkeypatch):
        """REQ-37: blueprint.run sees the summary tree, not covered raw turns."""
        monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
        consumer.conversation_id = "ws-compact-conv"
        consumer.messages = [
            {"role": "user", "content": "secret raw turn"},
            {"role": "assistant", "content": "secret raw reply"},
        ]
        seen = {}

        async def fake_run(messages, **kwargs):
            seen["messages"] = messages
            yield {"messages": [{"role": "assistant", "content": "ok"}]}

        instance = MagicMock()
        instance.run = fake_run

        async def fake_context(consumer, conversation_id, messages):
            assert conversation_id == "ws-compact-conv"
            assert messages[0]["content"] == "secret raw turn"
            return [{"role": "system", "content": "[Conversation summary]\ndigest only"}]

        with patch("swarm.consumers._compacted_context", side_effect=fake_context):
            with patch("swarm.views.utils.get_blueprint_instance", new_callable=AsyncMock) as mock_get:
                mock_get.return_value = instance
                with patch.object(consumer, "send", new_callable=AsyncMock):
                    await consumer.respond_with_blueprint("jeeves", "message-response-compact")

        contents = " ".join(m["content"] for m in seen["messages"])
        assert "[Conversation summary]" in contents
        assert "digest only" in contents
        assert "secret raw turn" not in contents
        assert consumer.messages[0]["content"] == "secret raw turn"

    @pytest.mark.asyncio
    async def test_blueprint_reply_escapes_html_in_oob_chunk(self, consumer, monkeypatch):
        """Streaming OOB chunks must HTML-escape model text (DOM XSS)."""
        monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
        payload = '<img src=x onerror="alert(1)">'
        consumer.messages = [{"role": "user", "content": "Hello"}]

        async def fake_run(messages, **kwargs):
            yield {"messages": [{"role": "assistant", "content": payload}]}

        instance = MagicMock()
        instance.run = fake_run

        with patch("swarm.views.utils.get_blueprint_instance", new_callable=AsyncMock) as mock_get:
            mock_get.return_value = instance
            with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
                await consumer.respond_with_blueprint("jeeves", "message-response-xss")

                frames = [
                    call.kwargs.get("text_data") or call.args[0]
                    for call in mock_send.await_args_list
                ]
                assert len(frames) == 2
                assert "<img" not in frames[0]
                assert "&lt;img src=x onerror=" in frames[0]
                assert "&quot;alert(1)&quot;" in frames[0]
                # History keeps the raw model text; only the HTML wire format escapes.
                assert consumer.messages[-1]["content"] == payload

    @pytest.mark.asyncio
    async def test_test_mode_reflects_user_text_escaped(self, consumer, monkeypatch):
        """TEST-MODE canned replies echo the user message and must escape it."""
        monkeypatch.setenv("SWARM_TEST_MODE", "1")
        payload = '<script>alert(1)</script>'
        consumer.messages = [{"role": "user", "content": payload}]

        with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
            await consumer.respond_with_blueprint("jeeves", "message-response-xss")

            frames = [
                call.kwargs.get("text_data") or call.args[0]
                for call in mock_send.await_args_list
            ]
            oob = frames[0]
            assert "<script>" not in oob
            assert "&lt;script&gt;" in oob
            assert consumer.messages[-1]["content"].startswith("[TEST-MODE]")

    @pytest.mark.asyncio
    async def test_suggestions_chips_emit_after_test_mode_turn(self, consumer, monkeypatch, tmp_path):
        """REQ-85: after a finished generation, emit chips — never into messages."""
        monkeypatch.setenv("SWARM_TEST_MODE", "1")
        monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
        from swarm.core import agent_settings as store

        store.reset_agent_settings_cache()
        store.update_settings("jeeves", {"use_suggestions": True})
        consumer.messages = [{"role": "user", "content": "Hello"}]
        consumer.active_agent = "jeeves"

        with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
            await consumer.respond_with_blueprint("jeeves", "message-response-sug")
            frames = [
                call.kwargs.get("text_data") or call.args[0]
                for call in mock_send.await_args_list
            ]
        json_frames = [frame for frame in frames if str(frame).startswith("{")]
        assert json_frames, frames
        payload = json.loads(json_frames[-1])
        assert payload["type"] == "suggestions"
        # The wire contract is 3 or 4 chips; a shorter list is not emitted.
        assert 3 <= len(payload["suggestions"]) <= 4
        assert all(m.get("role") != "suggestions" for m in consumer.messages)
        store.reset_agent_settings_cache()

    @pytest.mark.asyncio
    async def test_suggestions_prod_path_passes_wired_agent(self, consumer, monkeypatch, tmp_path):
        """Outside TEST_MODE the WS emit must pass the suggestions-role agent + turn."""
        monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
        monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
        from swarm.core import agent_settings as store
        from swarm.core.agent_roles import ROLE_SUGGESTIONS, find_role_agent
        import swarm.core.suggestions as sug

        store.reset_agent_settings_cache()
        store.update_settings("cli_agent", {"use_suggestions": True})
        consumer.messages = [{"role": "user", "content": "Hello there"}]
        consumer.active_agent = "cli_agent"

        class Stub:
            role = "suggestions"
            name = "suggester"

            def suggest(self, prompt):
                assert "Hello there" in prompt
                return ["Wired chip", "Another chip", "A third chip"]

        instance = MagicMock()

        async def fake_run(messages, **kwargs):
            yield {"messages": [{"role": "assistant", "content": "done"}]}

        instance.run = fake_run
        instance._agents = {"suggester": Stub()}
        instance.metadata = {}
        instance.agents = None

        seen: dict = {}
        real = sug.run_suggestions

        def wrap(*, mode, messages=None, agents=None, suggest_fn=None, consumer_id=None, count=None):
            seen["mode"] = mode
            seen["messages"] = messages
            seen["agents"] = agents
            seen["consumer_id"] = consumer_id
            return real(
                mode=mode,
                messages=messages,
                agents=agents,
                suggest_fn=suggest_fn,
                consumer_id=consumer_id,
                count=count,
            )

        monkeypatch.setattr(sug, "run_suggestions", wrap)

        with patch("swarm.views.utils.get_blueprint_instance", new_callable=AsyncMock) as mock_get:
            mock_get.return_value = instance
            with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
                await consumer.respond_with_blueprint("cli_agent", "message-response-prod-sug")
                frames = [
                    call.kwargs.get("text_data") or call.args[0]
                    for call in mock_send.await_args_list
                ]
        json_frames = [frame for frame in frames if str(frame).startswith("{")]
        assert json_frames, frames
        payload = json.loads(json_frames[-1])
        assert payload["type"] == "suggestions"
        assert payload["suggestions"] == ["Wired chip", "Another chip", "A third chip"]
        assert seen.get("agents") is not None
        assert find_role_agent(seen["agents"], ROLE_SUGGESTIONS) is not None
        assert any(
            isinstance(row, dict) and row.get("content") == "Hello there"
            for row in (seen.get("messages") or [])
        )
        assert all(m.get("role") != "suggestions" for m in consumer.messages)
        store.reset_agent_settings_cache()

    @pytest.mark.asyncio
    async def test_blueprint_run_failure_sends_error_partial(self, consumer, monkeypatch):
        """Exceptions from blueprint.run() surface as an error partial."""
        monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
        consumer.messages = [{"role": "user", "content": "Hello"}]

        async def failing_run(messages, **kwargs):
            raise RuntimeError("boom")
            yield  # pragma: no cover - makes this an async generator

        instance = MagicMock()
        instance.run = failing_run

        with patch('swarm.views.utils.get_blueprint_instance', new_callable=AsyncMock) as mock_get:
            mock_get.return_value = instance
            with patch.object(consumer, 'send', new_callable=AsyncMock) as mock_send:
                await consumer.respond_with_blueprint("jeeves", "message-response-abc")

                sent = "".join(
                    call.kwargs.get("text_data") or call.args[0]
                    for call in mock_send.await_args_list
                )
                assert "failed while generating" in sent
                assert all(m["role"] != "assistant" for m in consumer.messages)


# =============================================================================
# Fetch Conversation Tests
# =============================================================================


class TestFetchConversation:
    """Tests for DjangoChatConsumer.fetch_conversation method."""

    # Marked, and the marker is load-bearing even though this test reads and
    # writes nothing itself. `fetch_conversation` is wrapped in channels'
    # `database_sync_to_async`, whose thread handler calls
    # `close_old_connections()` *before* the wrapped function runs -- so the
    # in-memory cache hit never gets the chance to answer without the connection
    # being opened, and an unmarked test is refused with "Database access not
    # allowed" at the call itself.
    @pytest.mark.django_db(transaction=True)
    @pytest.mark.asyncio
    async def test_fetch_from_memory_cache(self, consumer):
        """Should return cached conversation from memory."""
        # Use unique key to avoid conflicts with parallel tests
        import uuid
        unique_id = f"cached-conv-{uuid.uuid4().hex[:8]}"
        cached_messages = [{"role": "user", "content": "Cached"}]
        cache_key = _conversation_cache_key(consumer.user, unique_id)
        IN_MEMORY_CONVERSATIONS[cache_key] = cached_messages

        result = await consumer.fetch_conversation(unique_id)

        assert result == cached_messages

    def test_cache_hit_does_not_leak_across_users(self):
        """A composite cache key AND row ownership both refuse a cross-user read.

        Two layers, both asserted:

        1. the in-memory cache is keyed by ``(user_id, conversation_id)``, so
           the attacker's key misses the owner's entry and the pre-fix bare
           ``conversation_id`` key is never consulted;
        2. the canonical Django row is consulted and is **owned by somebody
           else** — the load must still refuse it.

        The old patch target, ``swarm.core.thread_load.ChatConversation``, no
        longer exists: ``thread_load`` delegates to
        ``swarm.core.chat_db.load_db_thread``, which reads
        ``ChatConversation.objects.filter(cid).first()``.  The old mock also
        removed the row entirely, so it could only ever prove "no row -> no
        leak".  Handing the attacker a *real, readable* row owned by the other
        user is the stronger test: it fails loudly if the ``student_id``
        check in ``load_db_thread`` regresses, and it lets the fetch return a
        genuine transcript if that check is ever dropped.
        """
        from swarm.models import ChatConversation

        owner = MagicMock()
        owner.pk = 101
        attacker = MagicMock()
        attacker.pk = 202

        conv_id = "shared-looking-conv-id"
        secret = [{"role": "user", "content": "owner secret transcript"}]
        IN_MEMORY_CONVERSATIONS[_conversation_cache_key(owner, conv_id)] = secret
        # Pre-fix bug: bare conversation_id key. Must not be returned to attacker.
        IN_MEMORY_CONVERSATIONS[conv_id] = secret

        # A readable row owned by the *other* user: exactly what the attacker
        # would be served if the ownership check regressed.
        leaked = SimpleNamespace(
            sender="user",
            content="owner secret transcript",
            extra={},
            id=1,
            timestamp=None,
        )
        foreign_row = SimpleNamespace(
            student_id=owner.pk,
            trashed_at=None,
            ui_events=[],
            chat_messages=MagicMock(),
        )
        foreign_row.chat_messages.order_by.return_value = [leaked]

        # A queryset double that survives the chained lookups on this path:
        # chat_repository._owned() does objects.filter(student=user) and then
        # .filter(conversation_id=...), and chat_db.load_db_thread does
        # objects.filter(conversation_id=...).first().  Patching the manager's
        # ``filter`` therefore has to return a queryset whose ``filter`` is
        # itself, or the first lookup swallows the second.
        qs = MagicMock()
        qs.filter.return_value = qs
        qs.first.return_value = foreign_row

        attacker_consumer = DjangoChatConsumer()
        attacker_consumer.user = attacker
        fetch_sync = next(c for c in DjangoChatConsumer.__mro__ if "fetch_conversation" in c.__dict__).__dict__["fetch_conversation"].func

        with patch.object(ChatConversation.objects, "filter", return_value=qs) as mock_filter:
            result = fetch_sync(attacker_consumer, conv_id)

        # 1. nothing served — neither from the cache nor from the foreign row.
        assert result == []
        assert not any("owner secret" in str(row.get("content")) for row in result)

        # 2. the canonical row really was consulted, so this is not a
        #    cache-only answer that happens to be empty: both the
        #    ownership-scoped trash check and the load queried it.
        assert mock_filter.called, "the Django row was never consulted"
        assert qs.filter.called, "the trash check did not scope by student"
        assert qs.first.called, "the row was fetched but never read"
        assert foreign_row.chat_messages.order_by.call_count == 0, (
            "the attacker reached another user's ChatMessage rows — the "
            "student_id ownership check in load_db_thread regressed"
        )

        # 3. the attacker's key was never created ...
        assert _conversation_cache_key(attacker, conv_id) not in IN_MEMORY_CONVERSATIONS
        # ... and the owner's entry plus the pre-fix bare key are untouched.
        assert IN_MEMORY_CONVERSATIONS[_conversation_cache_key(owner, conv_id)] == secret
        assert IN_MEMORY_CONVERSATIONS[conv_id] == secret

        IN_MEMORY_CONVERSATIONS.pop(conv_id, None)
        IN_MEMORY_CONVERSATIONS.pop(_conversation_cache_key(owner, conv_id), None)

    @pytest.mark.django_db
    def test_fetch_from_database_sync(self, test_user, tmp_path, monkeypatch):
        """DB backfill via fetch_conversation when JSON is missing."""
        from swarm.models import ChatConversation, ChatMessage

        monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chats"))
        chat = ChatConversation.objects.create(
            conversation_id="db-conv-123",
            student=test_user,
        )
        ChatMessage.objects.create(
            conversation=chat,
            sender="user",
            content="DB message",
        )

        consumer = DjangoChatConsumer()
        consumer.user = test_user
        consumer.default_blueprint = None
        consumer.active_agent = None
        fetch_sync = next(c for c in DjangoChatConsumer.__mro__ if "fetch_conversation" in c.__dict__).__dict__["fetch_conversation"].func
        result = fetch_sync(consumer, "db-conv-123")

        assert len(result) == 1
        assert result[0]["role"] == "user"
        assert result[0]["content"] == "DB message"
        assert result[0].get("ts")

    @pytest.mark.django_db
    def test_fetch_nonexistent_returns_empty_sync(self, test_user):
        """Should return empty list for nonexistent conversation (sync check)."""
        from swarm.models import ChatConversation

        # Verify no conversation exists
        assert not ChatConversation.objects.filter(conversation_id="nonexistent-conv").exists()


# =============================================================================
# Save Conversation Tests
# =============================================================================


class TestSaveConversation:
    """Tests for DjangoChatConsumer.save_conversation method."""

    @pytest.mark.django_db
    def test_save_creates_new_conversation_sync(self, test_user):
        """Should create a new conversation if it doesn't exist (sync version)."""
        from swarm.models import ChatConversation, ChatMessage

        # Create conversation directly to test the model behavior
        chat, created = ChatConversation.objects.get_or_create(
            conversation_id="new-conv-123",
            defaults={"student": test_user}
        )

        messages = [
            {"role": "user", "content": "Hello"},
            {"role": "assistant", "content": "Hi there!"}
        ]

        for message in messages:
            ChatMessage.objects.create(
                conversation=chat,
                sender=message["role"],
                content=message["content"]
            )

        assert ChatConversation.objects.filter(conversation_id="new-conv-123").exists()
        assert ChatMessage.objects.filter(conversation=chat).count() == 2

    @pytest.mark.django_db
    def test_save_updates_existing_conversation_sync(self, test_user):
        """Should add messages to existing conversation (sync version)."""
        from swarm.models import ChatConversation, ChatMessage

        # Create existing conversation
        chat = ChatConversation.objects.create(
            conversation_id="existing-conv",
            student=test_user
        )

        messages = [{"role": "user", "content": "New message"}]

        for message in messages:
            ChatMessage.objects.create(
                conversation=chat,
                sender=message["role"],
                content=message["content"]
            )

        # Should have the new message
        assert ChatMessage.objects.filter(conversation=chat).count() == 1

    @pytest.mark.django_db
    def test_save_conversation_bulk_creates_messages(self, test_user):
        """save_conversation writes only the tail — no delete-all, no rewrite.

        The old assertion was ``len(ctx.captured_queries) < num_messages`` on a
        first save, with a comment describing "get_or_create + delete +
        bulk_create".  #1440 replaced that implementation on purpose:
        ``sync_transcript`` now inserts only new tail rows and updates rows
        whose content changed, so primary keys stay put across a disconnect
        re-save, and a composer send costs exactly one INSERT (the hot path is
        one turn, not twenty).  A first save of 20 therefore legitimately
        issues 20 INSERTs, and the old threshold could only be met by the
        implementation #1440 deleted.

        A raw query count is also the wrong measurement: it conflates the
        unavoidable per-row inserts with the part that actually regresses.
        These assertions state the real invariant — the write is incremental
        in the *tail*, and its non-message overhead is constant in the number
        of turns already stored:

        * a first save of 20 inserts exactly 20 message rows, 0 updates, 0 deletes;
        * re-saving the same transcript writes nothing at all;
        * growing the transcript by 20 writes only those 20;
        * the re-save's non-message query count does not grow with N.
        """
        from django.db import connection
        from django.test.utils import CaptureQueriesContext

        from swarm.models import ChatMessage

        consumer = DjangoChatConsumer()
        consumer.user = test_user

        def message_writes(ctx):
            """(inserts, updates, deletes) against swarm_chatmessage only."""
            counts = {"INSERT": 0, "UPDATE": 0, "DELETE": 0}
            other = 0
            for query in ctx.captured_queries:
                sql = query["sql"].strip().upper()
                if sql.startswith("INSERT INTO \"SWARM_CHATMESSAGE\""):
                    counts["INSERT"] += 1
                elif sql.startswith("UPDATE \"SWARM_CHATMESSAGE\""):
                    counts["UPDATE"] += 1
                elif sql.startswith("DELETE FROM \"SWARM_CHATMESSAGE\""):
                    counts["DELETE"] += 1
                else:
                    other += 1
            return counts, other

        def capture(conv_id, messages):
            save_sync = next(
                c for c in DjangoChatConsumer.__mro__ if "save_conversation" in c.__dict__
            ).__dict__["save_conversation"].func
            with CaptureQueriesContext(connection) as ctx:
                save_sync(consumer, conv_id, messages)
            return message_writes(ctx)

        num_messages = 20
        messages = [
            {"role": "user" if i % 2 == 0 else "assistant", "content": f"Message {i}"}
            for i in range(num_messages)
        ]

        first, _ = capture("bulk-conv-123", messages)
        assert (
            ChatMessage.objects.filter(
                conversation__conversation_id="bulk-conv-123"
            ).count()
            == num_messages
        )
        # One INSERT per new turn, and nothing else touched.
        assert first == {"INSERT": num_messages, "UPDATE": 0, "DELETE": 0}

        # Re-saving the same transcript is a no-op against the rows (#1440:
        # disconnect persists the same transcript without duplicating it).
        again, again_other = capture("bulk-conv-123", messages)
        assert again == {"INSERT": 0, "UPDATE": 0, "DELETE": 0}
        assert (
            ChatMessage.objects.filter(
                conversation__conversation_id="bulk-conv-123"
            ).count()
            == num_messages
        )

        # Growing the transcript writes only the new tail, and the overhead
        # around the write does not scale with the turns already stored.
        grown = messages + [
            {"role": "user" if i % 2 == 0 else "assistant", "content": f"Grown {i}"}
            for i in range(num_messages)
        ]
        tail, _ = capture("bulk-conv-123", grown)
        assert tail == {"INSERT": num_messages, "UPDATE": 0, "DELETE": 0}

        recheck, recheck_other = capture("bulk-conv-123", grown)
        assert recheck == {"INSERT": 0, "UPDATE": 0, "DELETE": 0}
        # Constant in N: doubling the stored turns must not double the work.
        assert recheck_other <= again_other + 2, (
            f"re-save overhead grew with the transcript: {again_other} queries at "
            f"{num_messages} turns, {recheck_other} at {2 * num_messages}"
        )
        assert again_other < num_messages, (
            f"re-save issued {again_other} queries for {num_messages} stored turns "
            "— that is one query per message, i.e. an N+1 read"
        )

        assert ChatMessage.objects.filter(
            conversation__conversation_id="bulk-conv-123"
        ).count() == len(grown)

        IN_MEMORY_CONVERSATIONS.pop(_conversation_cache_key(test_user, "bulk-conv-123"), None)

    @pytest.mark.django_db
    def test_save_conversation_idempotent_on_repeat(self, test_user):
        """Saving the same transcript twice must keep count at N, not 2N."""
        from swarm.models import ChatMessage

        consumer = DjangoChatConsumer()
        consumer.user = test_user
        conv_id = "idempotent-conv-123"
        cache_key = _conversation_cache_key(test_user, conv_id)
        messages = [
            {"role": "user", "content": "Hello"},
            {"role": "assistant", "content": "Hi there!"},
            {"role": "user", "content": "How are you?"},
        ]

        save_sync = next(c for c in DjangoChatConsumer.__mro__ if "save_conversation" in c.__dict__).__dict__["save_conversation"].func
        save_sync(consumer, conv_id, messages)
        assert (
            ChatMessage.objects.filter(
                conversation__conversation_id=conv_id
            ).count()
            == len(messages)
        )
        assert IN_MEMORY_CONVERSATIONS[cache_key] == messages

        # Simulate reconnect → disconnect with the same in-memory transcript.
        save_sync(consumer, conv_id, messages)
        assert (
            ChatMessage.objects.filter(
                conversation__conversation_id=conv_id
            ).count()
            == len(messages)
        )
        assert IN_MEMORY_CONVERSATIONS[cache_key] == messages

        # Growing transcript replaces prior rows rather than appending.
        messages_grown = messages + [
            {"role": "assistant", "content": "Doing well."},
        ]
        save_sync(consumer, conv_id, messages_grown)
        qs = ChatMessage.objects.filter(
            conversation__conversation_id=conv_id
        ).order_by("timestamp")
        assert qs.count() == len(messages_grown)
        assert [m.content for m in qs] == [m["content"] for m in messages_grown]
        assert IN_MEMORY_CONVERSATIONS[cache_key] == messages_grown

        IN_MEMORY_CONVERSATIONS.pop(cache_key, None)

    @pytest.mark.django_db
    def test_save_refuses_other_users_conversation(self, test_user):
        """get_or_create by PK must not overwrite or IntegrityError on foreign ownership."""
        from django.contrib.auth import get_user_model

        from swarm.models import ChatConversation, ChatMessage

        User = get_user_model()
        owner = test_user
        attacker = User.objects.create_user(username="save-idor-attacker", password="x")

        conv_id = "owned-by-someone-else"
        chat = ChatConversation.objects.create(conversation_id=conv_id, student=owner)
        ChatMessage.objects.create(conversation=chat, sender="user", content="owner only")

        attacker_consumer = DjangoChatConsumer()
        attacker_consumer.user = attacker
        save_sync = next(c for c in DjangoChatConsumer.__mro__ if "save_conversation" in c.__dict__).__dict__["save_conversation"].func
        save_sync(
            attacker_consumer,
            conv_id,
            [{"role": "user", "content": "attacker overwrite attempt"}],
        )

        chat.refresh_from_db()
        assert chat.student_id == owner.pk
        assert list(
            ChatMessage.objects.filter(conversation=chat).values_list("content", flat=True)
        ) == ["owner only"]
        assert _conversation_cache_key(attacker, conv_id) not in IN_MEMORY_CONVERSATIONS


# =============================================================================
# Delete Conversation Tests
# =============================================================================


class TestDeleteConversation:
    """Tests for DjangoChatConsumer.delete_conversation method."""

    @pytest.mark.django_db
    def test_delete_existing_conversation_sync(self, test_user):
        """Should delete existing empty conversation (sync version)."""
        from swarm.models import ChatConversation

        chat = ChatConversation.objects.create(
            conversation_id="to-delete",
            student=test_user
        )

        # Simulate the delete logic
        if not chat.chat_messages.exists():
            chat.delete()

        assert not ChatConversation.objects.filter(conversation_id="to-delete").exists()

    @pytest.mark.django_db
    def test_delete_nonexistent_does_not_raise_sync(self, test_user):
        """Should not raise error for nonexistent conversation (sync version)."""
        from swarm.models import ChatConversation

        # Should not raise
        try:
            chat = ChatConversation.objects.get(conversation_id="nonexistent-conv", student=test_user)
            chat.delete()
        except ChatConversation.DoesNotExist:
            pass  # Expected behavior

    @pytest.mark.django_db
    def test_delete_clears_memory_cache_sync(self, test_user):
        """Should clear memory cache when deleting (sync version)."""
        from swarm.models import ChatConversation

        ChatConversation.objects.create(
            conversation_id="cache-delete",
            student=test_user
        )
        cache_key = _conversation_cache_key(test_user, "cache-delete")
        IN_MEMORY_CONVERSATIONS[cache_key] = []

        consumer = DjangoChatConsumer()
        consumer.user = test_user
        delete_sync = next(c for c in DjangoChatConsumer.__mro__ if "delete_conversation" in c.__dict__).__dict__["delete_conversation"].func
        delete_sync(consumer, "cache-delete")

        assert cache_key not in IN_MEMORY_CONVERSATIONS
        assert not ChatConversation.objects.filter(conversation_id="cache-delete").exists()

    @pytest.mark.django_db
    def test_delete_does_not_delete_if_messages_exist_sync(self, test_user):
        """Should not delete conversation if it has messages (sync version)."""
        from swarm.models import ChatConversation, ChatMessage

        chat = ChatConversation.objects.create(
            conversation_id="with-messages",
            student=test_user
        )
        ChatMessage.objects.create(
            conversation=chat,
            sender="user",
            content="A message"
        )

        # Simulate the delete logic
        if not chat.chat_messages.exists():
            chat.delete()

        # Conversation should still exist
        assert ChatConversation.objects.filter(conversation_id="with-messages").exists()


# =============================================================================
# Integration-style Tests with WebsocketCommunicator
# =============================================================================


class TestWebsocketIntegration:
    """Integration tests using WebsocketCommunicator."""

    # Marked for the reason given on test_fetch_from_memory_cache: the
    # close-4401 branch itself touches no row, but `communicator.disconnect()`
    # runs channels' connection housekeeping on the way out.
    @pytest.mark.django_db(transaction=True)
    @pytest.mark.asyncio
    async def test_unauthenticated_connection_rejected(self):
        """Unauthenticated WebSocket is accepted then closed with 4401."""
        from swarm.consumers import WS_AUTH_REQUIRED_CODE

        communicator = WebsocketCommunicator(
            DjangoChatConsumer.as_asgi(),
            "/ws/chat/test-conv/",
        )
        # Override scope with unauthenticated user
        communicator.scope["user"] = AnonymousUser()
        communicator.scope["url_route"] = {
            "kwargs": {"conversation_id": "test-conv"}
        }

        connected, _ = await communicator.connect()
        assert connected
        close_event = await communicator.receive_output(timeout=1)
        assert close_event["type"] == "websocket.close"
        assert close_event["code"] == WS_AUTH_REQUIRED_CODE

        await communicator.disconnect()

    # Marked for the reason given on test_fetch_from_memory_cache: the frame is
    # refused by the auth check without reading a transcript, but the
    # disconnect that follows still reaches channels' connection housekeeping.
    @pytest.mark.django_db(transaction=True)
    @pytest.mark.asyncio
    async def test_unauthenticated_receive_race_does_not_crash(self):
        """Anonymous frame after accept must not AttributeError or hit LLM path.

        connect() accept-then-closes with 4401; a concurrent client frame can
        still reach receive() before the close is applied. Guard must refuse
        without requiring ``self.messages`` from the authenticated branch.
        """
        from swarm.consumers import WS_AUTH_REQUIRED_CODE

        communicator = WebsocketCommunicator(
            DjangoChatConsumer.as_asgi(),
            "/ws/chat/race-conv/",
        )
        communicator.scope["user"] = AnonymousUser()
        communicator.scope["url_route"] = {
            "kwargs": {"conversation_id": "race-conv"}
        }

        connected, _ = await communicator.connect()
        assert connected
        await communicator.send_to(text_data=json.dumps({"message": "pwned?"}))

        saw_close = False
        for _ in range(8):
            try:
                event = await communicator.receive_output(timeout=0.5)
            except Exception:
                break
            if event.get("type") == "websocket.close":
                assert event["code"] == WS_AUTH_REQUIRED_CODE
                saw_close = True
                break
            # Must never emit chat HTML partials for anonymous frames.
            assert event.get("type") != "websocket.send"

        assert saw_close
        await communicator.disconnect()

    @pytest.mark.asyncio
    async def test_receive_unauthenticated_closes_without_append(self):
        """Unit: receive() for AnonymousUser closes 4401 and skips transcript."""
        from swarm.consumers import WS_AUTH_REQUIRED_CODE

        consumer = DjangoChatConsumer()
        consumer.user = AnonymousUser()
        consumer.messages = []
        consumer.conversation_id = "anon-recv"
        consumer.default_blueprint = None

        with patch.object(consumer, "close", new_callable=AsyncMock) as mock_close:
            with patch.object(
                consumer, "respond_with_default_model", new_callable=AsyncMock
            ) as mock_llm:
                await consumer.receive(text_data=json.dumps({"message": "nope"}))

        mock_close.assert_called_once_with(
            code=WS_AUTH_REQUIRED_CODE,
            reason="authentication required",
        )
        mock_llm.assert_not_called()
        assert consumer.messages == []

    @pytest.mark.django_db(transaction=True)
    @pytest.mark.asyncio
    async def test_authenticated_connection_accepted(self):
        """Authenticated WebSocket connection should be accepted.

        The only async test here that reaches the database, and it does so
        twice over: it mints a user, and the consumer's authenticated branch
        reads that user's transcript on connect. The mint uses a fixed username
        because the row has to exist before the socket is built, which is exactly
        why this needs ``transaction=True`` -- a plain marker on an ``async
        def`` commits for real, and the row then outlives the test.

        The username is file-specific on purpose. It used to be the generic
        ``testuser``, which three unrelated places also create (the API conftest
        fixture, the root conftest, and the autologin view), so a leak of it
        could not be attributed to this file and the guard at the foot of this
        file could not assert it without also failing on someone else's row.
        """
        User = get_user_model()
        user, _ = await User.objects.aget_or_create(username="consumer-ws-auth")

        communicator = WebsocketCommunicator(
            DjangoChatConsumer.as_asgi(),
            "/ws/chat/test-conv/",
        )
        communicator.scope["user"] = user
        communicator.scope["url_route"] = {
            "kwargs": {"conversation_id": "test-conv-int"}
        }

        connected, _ = await communicator.connect()

        assert connected

        await communicator.disconnect()


# =============================================================================
# Edge Cases and Error Handling
# =============================================================================


class TestEdgeCases:
    """Tests for edge cases and error handling."""

    @pytest.mark.asyncio
    async def test_receive_whitespace_only_message_returns_early(self, consumer):
        """Whitespace-only message should be ignored."""
        consumer.messages = []
        text_data = json.dumps({"message": "\n\t  \n"})

        await consumer.receive(text_data)

        assert len(consumer.messages) == 0

    @pytest.mark.asyncio
    async def test_disconnect_preserves_event_only_history(self, consumer):
        """An idle socket has no authority to remove another client's history."""
        consumer.messages = []
        consumer.ui_events = [{"type": "activity"}]
        consumer.conversation_id = "empty-conv"

        with patch.object(consumer, 'save_conversation', new_callable=AsyncMock) as mock_save:
            with patch.object(consumer, 'delete_conversation', new_callable=AsyncMock) as mock_delete:
                await consumer.disconnect(close_code=1000)

                mock_delete.assert_not_called()
                mock_save.assert_awaited_once_with("empty-conv", [])

    # Marked for the reason given on test_fetch_from_memory_cache: the
    # assertion is about the composite cache key and never about a row, but
    # `fetch_conversation` is a `database_sync_to_async` call and its wrapper
    # opens the connection before the cache is consulted.
    @pytest.mark.django_db(transaction=True)
    @pytest.mark.asyncio
    async def test_memory_cache_isolation(self, consumer):
        """Each conversation should have isolated cache."""
        import uuid
        # Use unique keys to avoid conflicts with parallel tests
        key1 = f"conv-1-{uuid.uuid4().hex[:8]}"
        key2 = f"conv-2-{uuid.uuid4().hex[:8]}"

        IN_MEMORY_CONVERSATIONS[_conversation_cache_key(consumer.user, key1)] = [
            {"role": "user", "content": "Msg 1"}
        ]
        IN_MEMORY_CONVERSATIONS[_conversation_cache_key(consumer.user, key2)] = [
            {"role": "user", "content": "Msg 2"}
        ]

        result1 = await consumer.fetch_conversation(key1)
        result2 = await consumer.fetch_conversation(key2)

        assert result1 != result2
        assert result1[0]["content"] == "Msg 1"
        assert result2[0]["content"] == "Msg 2"


# =============================================================================
# Default-model LiteLLM wiring
# =============================================================================


class TestRespondWithDefaultModelLiteLLM:
    """respond_with_default_model must honor LITELLM_* like blueprint_base."""

    @pytest.mark.asyncio
    async def test_uses_litellm_base_url_and_api_key(self, consumer, monkeypatch):
        monkeypatch.setenv("LITELLM_BASE_URL", "http://127.0.0.1:4000/v1")
        monkeypatch.setenv("LITELLM_API_KEY", "sk-litellm-test")
        monkeypatch.setenv("LITELLM_MODEL", "orchestration")
        monkeypatch.delenv("OPENAI_API_KEY", raising=False)
        monkeypatch.delenv("OPENAI_BASE_URL", raising=False)
        monkeypatch.delenv("OPENAI_MODEL", raising=False)

        consumer.messages = [{"role": "user", "content": "hi"}]

        async def stream():
            chunk = MagicMock()
            chunk.choices = [MagicMock()]
            chunk.choices[0].delta.content = "ok"
            yield chunk

        mock_client = MagicMock()
        mock_client.base_url = "http://127.0.0.1:4000/v1"
        mock_client.chat.completions.create = AsyncMock(return_value=stream())
        mock_client.close = AsyncMock()

        with patch("swarm.consumers.AsyncOpenAI", return_value=mock_client) as mock_cls:
            with patch.object(consumer, "send", new_callable=AsyncMock):
                await consumer.respond_with_default_model("message-response-litellm")

        # #1156: the client carries the per-phase read deadline (connect=10s,
        # read=45s default) so a stalled stream fails honestly; assert those
        # fields plus the LiteLLM wiring rather than an exact-kwargs snapshot.
        mock_cls.assert_called_once()
        client_kwargs = mock_cls.call_args.kwargs
        assert client_kwargs["api_key"] == "sk-litellm-test"
        assert client_kwargs["base_url"] == "http://127.0.0.1:4000/v1"
        assert client_kwargs["timeout"].connect == 10.0
        assert client_kwargs["timeout"].read == 45.0
        create_kwargs = mock_client.chat.completions.create.await_args.kwargs
        assert create_kwargs["model"] == "orchestration"

    @pytest.mark.asyncio
    async def test_uses_settings_default_when_env_unset(self, consumer, monkeypatch):
        for key in ("LITELLM_MODEL", "OPENAI_MODEL", "DEFAULT_LLM"):
            monkeypatch.delenv(key, raising=False)
        monkeypatch.setenv("LITELLM_BASE_URL", "http://127.0.0.1:4000/v1")
        monkeypatch.setenv("LITELLM_API_KEY", "sk-litellm-test")

        consumer.messages = [{"role": "user", "content": "hi"}]

        async def stream():
            chunk = MagicMock()
            chunk.choices = [MagicMock()]
            chunk.choices[0].delta.content = "ok"
            yield chunk

        mock_client = MagicMock()
        mock_client.base_url = "http://127.0.0.1:4000/v1"
        mock_client.chat.completions.create = AsyncMock(return_value=stream())
        mock_client.close = AsyncMock()

        route = MagicMock()
        route.profile = "gpt-5.6-terra"
        route.warning = None
        with patch("swarm.consumers.AsyncOpenAI", return_value=mock_client):
            with patch("swarm.core.llm_task_routing.resolve_chat_model", return_value=route):
                with patch(
                    "swarm.core.llm_task_routing.model_id_for_profile",
                    return_value="gpt-5.6-terra",
                ):
                    with patch.object(consumer, "send", new_callable=AsyncMock):
                        await consumer.respond_with_default_model("message-response-settings")

        create_kwargs = mock_client.chat.completions.create.await_args.kwargs
        assert create_kwargs["model"] == "gpt-5.6-terra"

    @pytest.mark.asyncio
    async def test_rejects_openai_com_when_litellm_configured(self, consumer, monkeypatch):
        monkeypatch.setenv("LITELLM_BASE_URL", "http://127.0.0.1:4000/v1")
        monkeypatch.setenv("LITELLM_API_KEY", "sk-litellm-test")
        monkeypatch.setenv("LITELLM_MODEL", "orchestration")

        consumer.messages = [{"role": "user", "content": "hi"}]

        mock_client = MagicMock()
        # Simulate accidental default OpenAI endpoint on the constructed client.
        mock_client.base_url = "https://api.openai.com/v1"
        mock_client.close = AsyncMock()

        with patch("swarm.consumers.AsyncOpenAI", return_value=mock_client):
            with patch.object(consumer, "send", new_callable=AsyncMock):
                with pytest.raises(RuntimeError, match="Attempted fallback to OpenAI API"):
                    await consumer.respond_with_default_model("message-response-bad")


class TestRespondWithDefaultModelOpenAICompatible:
    @pytest.fixture
    def generic_connection(self, monkeypatch):
        base = (
            "https://gateway.example.invalid/openai.com/v1?token=synthetic-token"
        )
        monkeypatch.setenv("OPENAI_COMPAT_API_BASE", base)
        monkeypatch.setenv("OPENAI_COMPAT_API_KEY", "synthetic-generic-key")
        monkeypatch.setenv("OPENAI_COMPAT_MODEL", "synthetic-generic-model")
        monkeypatch.setenv("OPENAI_BASE_URL", "https://api.openai.com/v1")
        monkeypatch.setenv("OPENAI_API_KEY", "synthetic-legacy-key")
        monkeypatch.setenv("LITELLM_BASE_URL", "https://legacy.example.invalid/v1")
        monkeypatch.setenv("LITELLM_API_KEY", "synthetic-legacy-key")
        return base

    @pytest.mark.asyncio
    async def test_explicit_generic_endpoint_is_used(self, consumer, generic_connection):
        from openai import AsyncOpenAI

        healthy_client = AsyncOpenAI(api_key="synthetic-generic-key", base_url=generic_connection)
        consumer.messages = [{"role": "user", "content": "hi"}]
        stream = AsyncMock(return_value="synthetic reply")

        async with healthy_client:
            with (
                patch("swarm.consumers.AsyncOpenAI", return_value=healthy_client) as create_client,
                patch("swarm.utils.llm_stream.stream_with_fallback", stream),
                patch.object(consumer, "send", new_callable=AsyncMock),
            ):
                await consumer.respond_with_default_model("message-response-generic")

        assert create_client.call_args.kwargs["base_url"] == generic_connection
        assert create_client.call_args.kwargs["api_key"] == "synthetic-generic-key"
        stream.assert_awaited_once()
        assert stream.await_args.kwargs["model"] == "synthetic-generic-model"

    @pytest.mark.asyncio
    @pytest.mark.parametrize("generic", [True, False], ids=["generic", "legacy"])
    async def test_default_stream_failover_keeps_generic_credentials_on_primary(
        self, consumer, monkeypatch, generic
    ):
        primary_base = "https://primary.example.invalid/v1"
        fallback_base = "https://fallback.example.invalid/v1"
        key = "synthetic-primary-key"
        for name in ("OPENAI_COMPAT_MODEL", "OPENAI_COMPAT_API_BASE", "OPENAI_COMPAT_API_KEY"):
            monkeypatch.delenv(name, raising=False)
        prefix = "OPENAI_COMPAT" if generic else "LITELLM"
        base_name = "OPENAI_COMPAT_API_BASE" if generic else "LITELLM_BASE_URL"
        monkeypatch.setenv(base_name, primary_base)
        monkeypatch.setenv(f"{prefix}_API_KEY", key)
        monkeypatch.setenv(f"{prefix}_MODEL", "synthetic-model")
        monkeypatch.setenv("SWARM_LLM_FALLBACK_BASE_URL", fallback_base)

        async def primary_completion(*, stream, **_kwargs):
            if stream:
                raise TimeoutError("synthetic header timeout")
            return SimpleNamespace(
                model="synthetic-primary-model",
                usage={"prompt_tokens_details": {"cached_tokens": 0}},
                choices=[SimpleNamespace(message=SimpleNamespace(content="primary reply"))],
            )

        async def chunks():
            yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="fallback reply"))])
            yield SimpleNamespace(
                model="synthetic-fallback-model",
                usage={"prompt_tokens_details": {"cached_tokens": 377}},
                choices=[],
            )

        async def fallback_completion(*, stream, **_kwargs):
            assert stream
            return chunks()

        primary_create = AsyncMock(side_effect=primary_completion)
        fallback_create = AsyncMock(side_effect=fallback_completion)
        primary = SimpleNamespace(
            base_url=primary_base,
            api_key=key,
            close=AsyncMock(),
            chat=SimpleNamespace(completions=SimpleNamespace(create=primary_create)),
        )
        fallback = SimpleNamespace(
            chat=SimpleNamespace(completions=SimpleNamespace(create=fallback_create))
        )
        consumer.conversation_id = "synthetic-cache-thread"
        consumer.messages = [{"role": "user", "content": "hi"}]
        with (
            patch("swarm.consumers.AsyncOpenAI", return_value=primary),
            patch("swarm.utils.llm_stream.openai.AsyncOpenAI", return_value=fallback) as make_fallback,
            patch.object(consumer, "send", new_callable=AsyncMock),
            patch.object(consumer, "_emit_suggestions_if_enabled", new_callable=AsyncMock),
            patch.object(consumer, "_persist_completed_turn", new_callable=AsyncMock),
        ):
            await consumer.respond_with_default_model("message-response-fallback")

        calls = [call.kwargs["stream"] for call in primary_create.await_args_list]
        if generic:
            assert calls == [True, False]
            make_fallback.assert_not_called()
            fallback_create.assert_not_awaited()
            assert consumer.messages[-1]["content"] == "primary reply"
        else:
            assert calls == [True]
            assert make_fallback.call_args.kwargs["base_url"] == fallback_base
            assert make_fallback.call_args.kwargs["api_key"] == key
            fallback_create.assert_awaited_once()
            assert consumer.messages[-1]["content"] == "fallback reply"

        assert consumer.messages[-1]["chat_cache_usage"] == {
            "cached_input_tokens": 0 if generic else 377,
            "model": "synthetic-primary-model" if generic else "synthetic-fallback-model",
            "reported_model": "synthetic-primary-model" if generic else "synthetic-fallback-model",
            "requested_model": "synthetic-model",
            "gateway": "primary" if generic else "fallback",
            "conversation_id": consumer.conversation_id,
        }

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "actual",
        [
            "https://api.openai.com/v1",
            "https://unrelated.example.invalid/v1",
        ],
    )
    async def test_wrong_generic_endpoint_is_rejected_privately(
        self, consumer, generic_connection, actual
    ):
        client = MagicMock(base_url=actual)
        consumer.messages = [{"role": "user", "content": "hi"}]
        stream = AsyncMock()

        with (
            patch("swarm.consumers.AsyncOpenAI", return_value=client),
            patch("swarm.utils.llm_stream.stream_with_fallback", stream),
            patch.object(consumer, "send", new_callable=AsyncMock),
            pytest.raises(RuntimeError, match="client did not use the configured API base") as caught,
        ):
            await consumer.respond_with_default_model("message-response-generic")

        assert "synthetic-token" not in str(caught.value)
        assert generic_connection not in str(caught.value)
        assert actual not in str(caught.value)
        stream.assert_not_awaited()


# =============================================================================
# #198 — enter-to-interrupt (cancel_turn / turn_cancelled)
# =============================================================================


class TestCancelTurn:
    """#198: cooperative turn cancel for queued-send promotion."""

    @pytest.mark.asyncio
    async def test_cancel_turn_sets_event_and_acks(self, consumer):
        with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
            await consumer.receive(json.dumps({"type": "cancel_turn"}))
        assert consumer._turn_cancel_event.is_set()
        ack = mock_send.call_args.kwargs["text_data"]
        assert json.loads(ack) == {"type": "turn_cancelled"}

    @pytest.mark.asyncio
    async def test_cancel_frame_during_stream_interrupts_blueprint_turn(
        self, consumer, monkeypatch
    ):
        """A cancel requested mid-run stops the stream; partial text is not
        recorded and the placeholder closes with an Interrupted note."""
        monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
        consumer.messages = []
        consumer.conversation_id = "test-conv-123"
        consumer.default_blueprint = "jeeves"

        chunks_seen = 0

        async def fake_run(messages, **kwargs):
            nonlocal chunks_seen
            for i in range(50):
                if consumer._turn_cancel_event.is_set():
                    return
                chunks_seen += 1
                yield {
                    "messages": [
                        {"role": "assistant", "content": f"part {i}"},
                        "delta",
                    ]
                }
                await asyncio.sleep(0.01)

        instance = MagicMock()
        instance.run = fake_run
        instance._params = {}
        sent = []

        async def capture_send(*, text_data=None, **_kwargs):
            sent.append(text_data or "")

        def fake_render(template, context):
            name = str(template)
            cid = context.get("contents_div_id", "")
            if "final_system" in name:
                return f'<div id="{cid}" class="assistant-final"></div>'
            return f'<div id="{cid}" class="assistant-start"></div>'

        with patch("swarm.consumers.render_to_string", side_effect=fake_render):
            with patch.object(consumer, "send", new_callable=AsyncMock, side_effect=capture_send):
                with patch(
                    "swarm.views.utils.get_blueprint_instance",
                    new_callable=AsyncMock,
                    return_value=instance,
                ):
                    turn = asyncio.create_task(
                        consumer.receive(
                            json.dumps({"message": "hello", "blueprint": "jeeves"})
                        )
                    )
                    await asyncio.sleep(0.05)
                    await consumer.receive(json.dumps({"type": "cancel_turn"}))
                    await asyncio.wait_for(turn, timeout=5)

        assert chunks_seen < 50  # stream stopped early, not exhausted
        joined = "\n".join(sent)
        # #198: the turn closes with a final partial (so the SPA clears its
        # streaming state) and the partial reply is never persisted.
        assert 'class="assistant-final"' in joined
        assert "part 49" not in joined
        # The user turn is recorded; no assistant turn is appended after cancel.
        assert [m["role"] for m in consumer.messages if m["role"] == "user"] == ["user"]
        assert [m["content"] for m in consumer.messages if m["role"] == "user"] == [
            "hello"
        ]
        assert not any(
            m["role"] == "assistant" and "part" in str(m.get("content", ""))
            for m in consumer.messages
        )

    @pytest.mark.asyncio
    async def test_cancelled_default_model_stream_persists_nothing(self, consumer):
        """#198: default-model path also honours the cancel flag and skips
        _persist_completed_turn after an interrupt."""
        consumer.messages = []
        consumer.conversation_id = "test-conv-123"
        consumer.default_blueprint = None
        consumer._cancel_event().set()  # cancel already requested

        deltas = [SimpleNamespace(delta=SimpleNamespace(content="partial hello "))]
        stream = MagicMock()
        stream.__aiter__ = MagicMock(return_value=iter(deltas))

        client = MagicMock()
        client.close = AsyncMock()
        client.chat.completions.create = MagicMock(return_value=stream)

        persisted = []
        with patch("swarm.consumers.AsyncOpenAI", return_value=client):
            with patch.object(consumer, "send", new_callable=AsyncMock):
                with patch.object(
                    consumer, "_persist_completed_turn", new_callable=AsyncMock
                ) as mock_persist:
                    mock_persist.side_effect = lambda: persisted.append(True)
                    await consumer.respond_with_default_model("message-response-x")

        mock_persist.assert_not_awaited()
        assert persisted == []


# =============================================================================
# #2076 — a user turn that arrives mid-generation, and the server-owned
#          queue that hands the seat over at the run's tool-call seam.
# =============================================================================


@pytest.mark.usefixtures("unit_direct_admission")
class TestWaitingChatTurnSeam:
    """#2076: an API seat takes a concurrent send, so the queue is server-side.

    The blueprint stand-in below performs exactly what the real seam does
    (``core/turn_seam._SeamRunHooks.on_llm_start``): when the turn it is
    driving has a user turn parked behind it, it asks for the interrupt and
    yields nothing. The SDK half of that contract is measured separately in
    ``tests/core/test_turn_seam.py``; this class is about the queue, the
    handover, and the ordering.
    """

    @staticmethod
    def _render(template, context):
        name = str(template)
        if "user_message" in name:
            return f'<div class="user-message">{context.get("message_text", "")}</div>'
        cid = context.get("contents_div_id", "")
        if "final_system" in name:
            return f'<div id="{cid}" class="assistant-final">{context.get("message", "")}</div>'
        return f'<div id="{cid}" class="assistant-start"></div>'

    def _blueprint(self, *, held_for_waiting: bool = False,
                   entered: asyncio.Event | None = None,
                   hold: asyncio.Event | None = None):
        """A fake seat whose first turn blocks until it has somewhere to hand over.

        ``held_for_waiting`` makes turn 1 wait for a queued turn the way a real
        API run waits for its first tool call; without it turn 1 runs straight
        through, which is the "generation ended first" case.
        """
        state = {"run_started": 0, "replies": []}

        async def run(messages, **kwargs):
            idx = state["run_started"]
            state["run_started"] += 1
            if entered is not None and idx == 0:
                entered.set()
            if hold is not None and idx == 0:
                # The seat is genuinely in flight and has not yielded its
                # single chunk yet -- the shape an API seat is in while it
                # awaits Runner.run. A turn arriving here is mid-turn.
                await hold.wait()
            users = [m.get("content") for m in messages if m.get("role") == "user"]
            if idx == 0 and held_for_waiting:
                from swarm.core.turn_seam import current_turn_seam

                for _ in range(200):
                    seam = current_turn_seam()
                    if seam is not None and seam.waiting_turns() > 0:
                        # the seam: request the interrupt, answer nothing
                        seam.request_interrupt()
                        return
                    await asyncio.sleep(0.01)
            reply = f"reply:{users[-1]}"
            state["replies"].append(reply)
            yield {"messages": [{"role": "assistant", "content": reply}]}

        instance = MagicMock()
        instance.run = run
        instance._params = {}
        return instance, state

    @pytest.mark.asyncio
    async def test_a_send_arriving_mid_turn_is_recorded_as_waiting(
        self, consumer, monkeypatch
    ):
        monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
        consumer.messages = []
        consumer.conversation_id = "test-conv-2076"
        consumer.default_blueprint = "jeeves"

        first_entered = asyncio.Event()
        release = asyncio.Event()
        # the seat's own run holds inside its single chunk: `entered` marks the
        # run genuinely in flight, `release` ends the hold. Deliberately no
        # wrapper around `instance.run` -- one that called `instance.run` from
        # inside would recurse into itself and never start the seat at all.
        instance, state = self._blueprint(entered=first_entered, hold=release)


        sent: list[str] = []

        async def capture_send(*, text_data=None, **_kwargs):
            sent.append(text_data or "")

        with patch("swarm.consumers.render_to_string", side_effect=self._render):
            with patch.object(
                consumer, "send", new_callable=AsyncMock, side_effect=capture_send
            ):
                with patch(
                    "swarm.views.utils.get_blueprint_instance",
                    new_callable=AsyncMock,
                    return_value=instance,
                ):
                    first = asyncio.create_task(
                        consumer.receive(
                            json.dumps({"message": "alpha", "blueprint": "jeeves"})
                        )
                    )
                    await asyncio.wait_for(first_entered.wait(), timeout=2)
                    second = asyncio.create_task(
                        consumer.receive(
                            json.dumps({"message": "beta", "blueprint": "jeeves"})
                        )
                    )
                    for _ in range(200):
                        if consumer._waiting_chat_turns.get("jeeves"):
                            break
                        await asyncio.sleep(0.01)

                    # the queue is the server's, and it is per lock key
                    assert consumer._waiting_chat_turns.get("jeeves") == [1]
                    # the parked turn has not been recorded or run yet
                    assert [m.get("content") for m in consumer.messages] == ["alpha"]
                    assert state["run_started"] == 1

                    release.set()
                    await asyncio.gather(first, second)

        # both ran, in the order they were typed
        assert state["replies"] == ["reply:alpha", "reply:beta"]
        assert consumer._waiting_chat_turns == {}

    @pytest.mark.asyncio
    async def test_a_waiting_turn_interrupts_the_run_and_is_admitted_next(
        self, consumer, monkeypatch
    ):
        """Criterion 1: the queued turn takes the seat at the seam."""
        monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
        consumer.messages = []
        consumer.conversation_id = "test-conv-2076"
        consumer.default_blueprint = "jeeves"

        instance, state = self._blueprint(held_for_waiting=True)
        sent: list[str] = []

        async def capture_send(*, text_data=None, **_kwargs):
            sent.append(text_data or "")

        with patch("swarm.consumers.render_to_string", side_effect=self._render):
            with patch.object(
                consumer, "send", new_callable=AsyncMock, side_effect=capture_send
            ):
                with patch(
                    "swarm.views.utils.get_blueprint_instance",
                    new_callable=AsyncMock,
                    return_value=instance,
                ):
                    first = asyncio.create_task(
                        consumer.receive(
                            json.dumps({"message": "alpha", "blueprint": "jeeves"})
                        )
                    )
                    await asyncio.sleep(0.05)
                    second = asyncio.create_task(
                        consumer.receive(
                            json.dumps({"message": "beta", "blueprint": "jeeves"})
                        )
                    )
                    await asyncio.wait_for(asyncio.gather(first, second), timeout=10)

        # turn 1 was interrupted at the seam: it never answered, and nothing it
        # would have said is in the transcript.
        assert state["replies"] == ["reply:beta"]
        assert "Interrupted." in "\n".join(sent)
        assert not any(
            m.get("role") == "assistant" and "alpha" in str(m.get("content", ""))
            for m in consumer.messages
        )
        # ...and the queued message became a turn of its own, exactly once.
        assert [
            m.get("content") for m in consumer.messages if m.get("role") == "user"
        ] == ["alpha", "beta"]
        assert consumer._waiting_chat_turns == {}

    @pytest.mark.asyncio
    async def test_two_queued_turns_run_in_the_order_they_were_typed(
        self, consumer, monkeypatch
    ):
        monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
        consumer.messages = []
        consumer.conversation_id = "test-conv-2076"
        consumer.default_blueprint = "jeeves"

        instance, state = self._blueprint(held_for_waiting=True)

        async def capture_send(*, text_data=None, **_kwargs):
            return None

        with patch("swarm.consumers.render_to_string", side_effect=self._render):
            with patch.object(
                consumer, "send", new_callable=AsyncMock, side_effect=capture_send
            ):
                with patch(
                    "swarm.views.utils.get_blueprint_instance",
                    new_callable=AsyncMock,
                    return_value=instance,
                ):
                    turns = [
                        asyncio.create_task(
                            consumer.receive(
                                json.dumps({"message": text, "blueprint": "jeeves"})
                            )
                        )
                        for text in ("alpha", "beta", "gamma")
                    ]
                    await asyncio.wait_for(asyncio.gather(*turns), timeout=15)

        assert state["run_started"] == 3, "each queued message gets its own turn"
        assert state["replies"] == ["reply:beta", "reply:gamma"]
        assert [
            m.get("content") for m in consumer.messages if m.get("role") == "user"
        ] == ["alpha", "beta", "gamma"]
        assert consumer._waiting_chat_turns == {}

    @pytest.mark.asyncio
    async def test_a_turn_cancelled_while_waiting_leaves_no_phantom_entry(
        self, consumer, monkeypatch
    ):
        """The abandoned-wait path: a cancelled task must give its place back.

        A phantom entry would keep interrupting every later run on that key —
        the seat would hand over to nobody, forever.
        """
        monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
        consumer.messages = []
        consumer.conversation_id = "test-conv-2076"
        consumer.default_blueprint = "jeeves"

        first_entered = asyncio.Event()
        release = asyncio.Event()
        # the seat's own run holds inside its single chunk: `entered` marks the
        # run genuinely in flight, `release` ends the hold. Deliberately no
        # wrapper around `instance.run` -- one that called `instance.run` from
        # inside would recurse into itself and never start the seat at all.
        instance, state = self._blueprint(entered=first_entered, hold=release)



        async def capture_send(*, text_data=None, **_kwargs):
            return None

        with patch("swarm.consumers.render_to_string", side_effect=self._render):
            with patch.object(
                consumer, "send", new_callable=AsyncMock, side_effect=capture_send
            ):
                with patch(
                    "swarm.views.utils.get_blueprint_instance",
                    new_callable=AsyncMock,
                    return_value=instance,
                ):
                    first = asyncio.create_task(
                        consumer.receive(
                            json.dumps({"message": "alpha", "blueprint": "jeeves"})
                        )
                    )
                    await asyncio.wait_for(first_entered.wait(), timeout=2)
                    abandoned = asyncio.create_task(
                        consumer.receive(
                            json.dumps({"message": "beta", "blueprint": "jeeves"})
                        )
                    )
                    for _ in range(200):
                        if consumer._waiting_chat_turns.get("jeeves"):
                            break
                        await asyncio.sleep(0.01)
                    assert consumer._waiting_chat_turns.get("jeeves") == [1]

                    abandoned.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await abandoned
                    assert consumer._waiting_chat_turns == {}

                    release.set()
                    await asyncio.wait_for(first, timeout=10)

        # the live turn was never interrupted, and nothing was queued behind it
        assert state["replies"] == ["reply:alpha"]
        assert consumer._waiting_chat_turns == {}

    @pytest.mark.asyncio
    async def test_a_turn_with_nothing_waiting_is_not_interrupted(
        self, consumer, monkeypatch
    ):
        """The regression guard: an ordinary send is untouched by the seam."""
        monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
        consumer.messages = []
        consumer.conversation_id = "test-conv-2076"
        consumer.default_blueprint = "jeeves"

        instance, state = self._blueprint(held_for_waiting=True)

        async def capture_send(*, text_data=None, **_kwargs):
            return None

        with patch("swarm.consumers.render_to_string", side_effect=self._render):
            with patch.object(
                consumer, "send", new_callable=AsyncMock, side_effect=capture_send
            ):
                with patch(
                    "swarm.views.utils.get_blueprint_instance",
                    new_callable=AsyncMock,
                    return_value=instance,
                ):
                    await asyncio.wait_for(
                        consumer.receive(
                            json.dumps({"message": "alpha", "blueprint": "jeeves"})
                        ),
                        timeout=10,
                    )

        assert state["replies"] == ["reply:alpha"]
        assert consumer._waiting_chat_turns == {}


# =============================================================================
# The leak guard -- last in the file on purpose, see tests/dbleak_guard.py
# =============================================================================


@pytest.mark.django_db
def test_no_user_minted_by_this_file_survived():
    """The one user this file mints is gone once the test that mints it has run.

    A converted test is green whether or not its leak is fixed -- it commits, it
    is torn down, it passes either way -- so this later query is the only
    assertion that can tell the two apart. It lives in this module because
    within a module collection order is definition order, and it is not stable:
    as a separate file this guard ran at position 836 while this one was at
    1446, so it observed a clean database and passed.
    """
    from dbleak_guard import assert_no_minted_user_survived

    assert_no_minted_user_survived("tests/test_consumers.py")


@pytest.mark.django_db(transaction=True)
class TestWaitingTurnOwnership:
    """Each parked turn owns its registration through admission and cancellation."""

    @pytest.fixture(autouse=True)
    def real_owner(self, consumer, django_user_model):
        owner = django_user_model.objects.create_user(username="queued-owner")
        consumer.user = owner
        consumer.scope["user"] = owner

    @pytest.mark.asyncio
    async def test_admitting_a_waiter_preserves_the_next_waiters_interrupt_signal(
        self, consumer, monkeypatch
    ):
        monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
        consumer.messages = []
        consumer.conversation_id = "queued-conversation"
        consumer.default_blueprint = "jeeves"
        first_entered = asyncio.Event()
        second_entered = asyncio.Event()
        release_first = asyncio.Event()
        release_second = asyncio.Event()
        observed = []
        run_count = 0

        async def run(messages, **kwargs):
            nonlocal run_count
            index = run_count
            run_count += 1
            if index == 0:
                first_entered.set()
                await release_first.wait()
            elif index == 1:
                from swarm.core.turn_seam import current_turn_seam

                observed.append(current_turn_seam().waiting_turns())
                second_entered.set()
                await release_second.wait()
            user = next(m["content"] for m in reversed(messages) if m["role"] == "user")
            yield {"messages": [{"role": "assistant", "content": "reply:" + user}]}

        instance = MagicMock()
        instance.run = run
        instance._params = {}
        turns = []
        with patch("swarm.consumers.render_to_string", side_effect=TestWaitingChatTurnSeam._render), patch.object(
            consumer, "send", new_callable=AsyncMock
        ), patch("swarm.views.utils.get_blueprint_instance", new_callable=AsyncMock, return_value=instance):
            try:
                turns.append(asyncio.create_task(consumer.receive(json.dumps({"message": "alpha", "blueprint": "jeeves"}))))
                await asyncio.wait_for(first_entered.wait(), timeout=2)
                for text, count in (("beta", 1), ("gamma", 2)):
                    turns.append(asyncio.create_task(consumer.receive(json.dumps({"message": text, "blueprint": "jeeves"}))))
                    async def queued():
                        while len(consumer._waiting_chat_turns.get("jeeves", ())) < count:
                            await asyncio.sleep(0)
                    await asyncio.wait_for(queued(), timeout=2)
                release_first.set()
                await asyncio.wait_for(second_entered.wait(), timeout=2)
                assert observed == [1], "gamma must still be visible to beta's safe-seam interrupt"
            finally:
                release_first.set()
                release_second.set()
                await asyncio.wait_for(asyncio.gather(*turns), timeout=5)
        assert consumer._waiting_chat_turns == {}

    @pytest.mark.asyncio
    async def test_cancelling_a_later_waiter_removes_only_its_own_registration(
        self, consumer, monkeypatch
    ):
        monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
        consumer.messages = []
        consumer.conversation_id = "queued-conversation"
        consumer.default_blueprint = "jeeves"
        entered = asyncio.Event()
        release = asyncio.Event()
        instance, state = TestWaitingChatTurnSeam()._blueprint(entered=entered, hold=release)
        turns = []
        with patch("swarm.consumers.render_to_string", side_effect=TestWaitingChatTurnSeam._render), patch.object(
            consumer, "send", new_callable=AsyncMock
        ), patch("swarm.views.utils.get_blueprint_instance", new_callable=AsyncMock, return_value=instance):
            try:
                turns.append(asyncio.create_task(consumer.receive(json.dumps({"message": "alpha", "blueprint": "jeeves"}))))
                await asyncio.wait_for(entered.wait(), timeout=2)
                for text, count in (("beta", 1), ("gamma", 2)):
                    turns.append(asyncio.create_task(consumer.receive(json.dumps({"message": text, "blueprint": "jeeves"}))))
                    async def queued():
                        while len(consumer._waiting_chat_turns.get("jeeves", ())) < count:
                            await asyncio.sleep(0)
                    await asyncio.wait_for(queued(), timeout=2)
                turns[-1].cancel()
                with pytest.raises(asyncio.CancelledError):
                    await turns[-1]
                assert consumer._waiting_chat_turns["jeeves"] == [1], "beta owns the surviving registration"
            finally:
                release.set()
                await asyncio.wait_for(asyncio.gather(*turns, return_exceptions=True), timeout=5)
        assert state["replies"] == ["reply:alpha", "reply:beta"]
        assert consumer._waiting_chat_turns == {}
