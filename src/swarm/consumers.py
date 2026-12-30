import asyncio
import json
import logging
import sqlite3
import time
import uuid
from contextlib import asynccontextmanager, suppress
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, Optional
from datetime import datetime, timezone
from urllib.parse import parse_qs

from channels.db import database_sync_to_async
from channels.generic.websocket import AsyncWebsocketConsumer
from django.template.loader import render_to_string
from django.utils.html import escape

from swarm.models import ChatConversation, ChatMessage
from swarm.middleware import (
    client_ip_from_scope,
    get_or_create_preview_user,
    swarm_allow_anonymous,
)
from swarm.core.dispatch_usage import Dispatch, DispatchRefused, previously_admitted, turn_receipt
from swarm.core.speaker_attribution import current_presenter, normalize_id
from swarm.core.session_policy import register_active_session, release_active_session
from swarm.core.turn_seam import TurnSeam, install_turn_seam, reset_turn_seam

logger = logging.getLogger(__name__)


def _task_session_owner(user) -> str:
    """The ``user_key`` a running turn's registration is filed under, or "".

    ``core.session_policy`` reads it back on every session-list request, so the
    turn has to file the registration under the same key the reader uses. An
    unauthenticated socket has no owner and therefore claims nothing: a
    registration nobody can read would be a row nobody can clear.
    """
    if getattr(user, "is_authenticated", False) is not True:
        return ""
    try:
        from swarm.core.chat_store import user_key_for

        return str(user_key_for(user) or "")
    except Exception:
        logger.debug("turn task-session owner unresolved", exc_info=True)
        return ""


# Lazy sentinel — replaced on first use so the module-level name is patchable in tests.
AsyncOpenAI = None

# In-memory conversation storage (populated lazily).
# Keys are (user_id, conversation_id) to prevent cross-user cache IDOR.
IN_MEMORY_CONVERSATIONS = {}
# Side-channel UI chrome keyed the same way as IN_MEMORY_CONVERSATIONS.
IN_MEMORY_UI_EVENTS = {}

# Custom close code for anonymous connects (HTTP 401 analogue). Accept-then-close
# so browsers receive a CloseEvent with this code instead of opaque 1006.
WS_AUTH_REQUIRED_CODE = 4401

# client -> server turn-cancel request ({"type": "cancel_turn"});
# server -> client acknowledgement {"type": "turn_cancelled"}. The ack is
# consumed by the WS parser as a status line, not a new event kind.
TURN_CANCELLED_TYPE = "turn_cancelled"

# ADR-017 PR-1: task local turn identity. ``_cancel_event()`` resolves
# through this so every mixin call site (which only ever does
# ``self._cancel_event().is_set()``) becomes per-turn scoped without any mixin
# change. Bare (identity-less) work falls back to the legacy per-socket event.
_TURN_STATE_CTX: ContextVar["Optional[TurnState]"] = ContextVar(
    "swarm_chat_turn_state", default=None
)


@dataclass
class TurnState:
    """One running chat turn on a socket (ADR-017 PR-1).

    ``turn_id`` rides on ``turn_started`` / ``turn_finished`` frames so the
    SPA can attribute stop requests; ``cancel_event`` is what the turn's
    ``self._cancel_event()`` call sites resolve to while it runs.
    """

    turn_id: str
    agent_id: str
    response_link: dict = field(default_factory=dict)
    answer_prompt: str = ""
    focused_messages: list | None = None
    focused_reply: bool = False
    protected_composer: bool = False
    worker_request: dict[str, str] | None = None
    decision_answer: bool = False
    focused_blueprint: object | None = None
    cancel_event: asyncio.Event = field(default_factory=asyncio.Event)
    pending_questions: set[asyncio.Future] = field(default_factory=set, repr=False)
    pending_approvals: set[asyncio.Future] = field(default_factory=set, repr=False)
    started_at: float = field(default_factory=time.time)
    finished_at: Optional[float] = None
    _ctx_token: object = field(default=None, repr=False, compare=False)
# auxiliary/background LLM inference visibility.
AUX_START_TYPE = "aux_task_started"
AUX_UPDATE_TYPE = "aux_task_update"
AUX_CANCEL_TYPE = "cancel_auxiliary"

# REQ-78 — advertise the backend's expected SPA bake on connect.
SPA_HELLO_TYPE = "spa_hello"

#: How long a gated tool approval waits for an Allow/Always/Deny before it
#: fails closed. This is the worst-case cost of a cancel that does not
#: reach the parked future — 5 minutes of an agent lock held for an answer
#: nobody will send. Named so the bound is greppable rather than a bare literal.
TOOL_APPROVAL_TIMEOUT_S = 300


from .chat.advice_mixin import AdviceMixin  # noqa: E402
from .chat.conversations_mixin import ConversationsMixin  # noqa: E402
from .chat.stubs_mixin import StubsMixin  # noqa: E402


class DjangoChatConsumer(AdviceMixin, ConversationsMixin, StubsMixin, AsyncWebsocketConsumer):
    """Websocket chat consumer.

    Client -> server frames are JSON: ``{"message": "<text>"}`` with an
    optional ``"blueprint": "<id>"`` field selecting which discovered
    blueprint generates the reply. A connection-level default can also be
    set via the ws URL query string (``?blueprint=<id>``); a per-message
    ``blueprint`` field overrides it. When neither is given, the legacy
    behaviour (server-configured OpenAI model) is preserved.

    Team compose (REQ-23) sends ``params: {team, target: "all"|memberId}``.
    Runtime for that path is stubbed until a real roster executor exists.

    Auth is Django **session** only (``AuthMiddlewareStack`` cookie). A
    Settings-page API bearer token does not authenticate this socket.

    Chat turns (``{"message": ...}``) are serialised per connection
    (REQ-171A-3). Overlapping frames queue on ``_chat_turn_lock``
    so ``self.messages`` and HTML frames cannot interleave. SPA composer
    queue chrome is REQ-90 — this lock is the transcript-correctness
    boundary. ``tool_decision``, ``question_answer``, ``status``, and
    ``edit`` frames stay off that lock so an in-flight ``respond_with_*``
    can still elicit tool approval or an ``ask_user`` question.
    """

    def _ensure_chat_turn_lock(self):
        lock = getattr(self, "_chat_turn_lock", None)
        if lock is None:
            lock = asyncio.Lock()
            self._chat_turn_lock = lock
        return lock

    async def connect(self):
        self._ensure_chat_turn_lock()
        self.user = self.scope["user"]
        self.conversation_id = self.scope['url_route']['kwargs']['conversation_id']
        # Optional connection-level default blueprint (?blueprint=<id>).
        query_params = parse_qs(self.scope.get("query_string", b"").decode())
        self.default_blueprint = (query_params.get("blueprint") or [None])[0]
        self.messages = []
        self.ui_events = []
        # Accept before any DB/thread work. A wedged CurrentThreadExecutor
        # used to hang handshake (HANDSHAKING, never CONNECT) and loop /chat.
        await self.accept()

        try:
            if (not getattr(self.user, "is_authenticated", False)) and swarm_allow_anonymous(
                client_ip_from_scope(self.scope)
            ):
                try:
                    self.user = await database_sync_to_async(get_or_create_preview_user)()
                except Exception:
                    logger.exception(
                        "Preview user mint failed for conversation %s; keeping socket open",
                        self.conversation_id,
                    )
                    return
            if getattr(self.user, "is_authenticated", False):
                await self._send_spa_hello()
                self.active_agent = self.default_blueprint
                self._pending_tool_decisions = {}
                self._pending_question_answers = {}
                try:
                    self.messages = await self.fetch_conversation(self.conversation_id)
                    if getattr(self, "ui_events", None) is None:
                        self.ui_events = []
                except Exception:
                    logger.exception(
                        "fetch_conversation failed after accept; continuing with empty transcript"
                    )
                    self.messages = []
                    self.ui_events = []
                # The SPA gets empty-thread suggestions from its kickstart GET.
                # Reconnects must not run the specialist again for an old reply.
                if not self.scope.get("spa_headless"):
                    await self._emit_suggestions_if_enabled(self.default_blueprint)
                self._start_omb_session_watch()
                self._maybe_start_herdr_session_watch(query_params)
            else:
                # Close after accept so the client sees 4401 (not 1006).
                # receive() re-checks auth so anonymous clients cannot hit the LLM.
                await self.close(
                    code=WS_AUTH_REQUIRED_CODE,
                    reason="authentication required",
                )
        except Exception:
            logger.exception("post-accept websocket setup failed; socket stays open")

    async def _send_spa_hello(self):
        """Tell the tab which SPA bake this backend expects (REQ-78)."""
        try:
            from swarm.core.app_version import get_app_version

            await self.send(
                text_data=json.dumps(
                    {
                        "type": SPA_HELLO_TYPE,
                        "spa_version": get_app_version(),
                    }
                )
            )
        except Exception:
            logger.debug("spa_hello advertise failed", exc_info=True)

    def _start_omb_session_watch(self):
        """Register this socket for OpenMousBot follow-up assistant turns."""
        try:
            from swarm.core import chat_store, omb_session_watch

            self._omb_watch_queue = asyncio.Queue(maxsize=200)
            user_key = chat_store.user_key_for(self.user)
            omb_session_watch.register_consumer(
                user_key,
                self._omb_watch_queue,
                loop=asyncio.get_running_loop(),
            )
            self._omb_watch_drain_task = asyncio.ensure_future(self._drain_omb_followups())
        except Exception:
            logger.debug("omb session watch registration failed", exc_info=True)

    async def _drain_omb_followups(self):
        queue = getattr(self, "_omb_watch_queue", None)
        if queue is None:
            return
        while True:
            payload = await queue.get()
            try:
                await self._emit_omb_followup(payload)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.debug("omb follow-up emit failed", exc_info=True)

    async def _emit_omb_followup(self, payload):
        """Append a later OpenMousBot bot text as its own assistant bubble."""
        if not isinstance(payload, dict):
            return
        cid = str(payload.get("conversation_id") or "")
        if cid and cid != str(getattr(self, "conversation_id", "") or ""):
            return
        text = str(payload.get("text") or "").strip()
        if not text:
            events = payload.get("events") or []
            if events and isinstance(events[0], dict):
                text = str(events[0].get("text") or "").strip()
        if not text:
            return
        for row in self.messages or []:
            if row.get("role") == "assistant" and str(row.get("content") or "").strip() == text:
                return
        message_id = uuid.uuid4().hex
        contents_div_id = f"message-response-{message_id}"
        start_html = render_to_string(
            "websocket_partials/system_message.html",
            {"contents_div_id": contents_div_id},
        )
        await self.send(text_data=start_html)
        await self.send(text_data=_oob_append_html(contents_div_id, text))
        final_html = render_to_string(
            "websocket_partials/final_system_message.html",
            {"contents_div_id": contents_div_id, "message": text},
        )
        await self.send(text_data=final_html)
        _record_turn(self, "assistant", text, ts=_message_ts())
        await self._persist_completed_turn()

    def _maybe_start_herdr_session_watch(self, query_params):
        """Watch the focused Herdr pane for externally started turns.

        Registers this socket for pane frames and arms a track for the
        ``?session=<target>`` pane. Only Herdr seats watch — the query
        blueprint must be ``herdr`` (the remote_harness rewrite in receive()
        keeps ``self.default_blueprint`` as the original seat).
        """
        try:
            from swarm.core import chat_store, herdr_session_watch

            if str(getattr(self, "default_blueprint", None) or "").strip().lower() != "herdr":
                return
            params = query_params or {}
            target = str(
                (params.get("session") or params.get("target") or [""])[0]
            ).strip()
            if not target:
                return

            self._herdr_watch_queue = asyncio.Queue(maxsize=200)
            user_key = chat_store.user_key_for(self.user)
            herdr_session_watch.register_consumer(
                user_key,
                self._herdr_watch_queue,
                loop=asyncio.get_running_loop(),
            )
            herdr_session_watch.watch_session(
                user_key=user_key,
                agent_id="herdr",
                conversation_id=str(getattr(self, "conversation_id", "") or ""),
                target=target,
            )
            self._herdr_watch_drain_task = asyncio.ensure_future(
                self._drain_herdr_frames()
            )
        except Exception:
            logger.debug("herdr session watch registration failed", exc_info=True)

    async def _drain_herdr_frames(self):
        queue = getattr(self, "_herdr_watch_queue", None)
        if queue is None:
            return
        # partial deltas coalesce — the harness mirrors the *turn*
        # (prompt immediately, final assistant text once), not every poll
        # delta, which would render one bubble per snapshot tick.
        pending_stream = None
        while True:
            payload = await queue.get()
            try:
                if isinstance(payload, dict) and payload.get("type") == "herdr_stream":
                    if payload.get("final"):
                        payload["text"] = str(payload.get("text") or "")
                        await self._emit_herdr_frame(payload)
                        pending_stream = None
                    else:
                        pending_stream = payload
                    continue
                await self._emit_herdr_frame(payload)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.debug("herdr frame emit failed", exc_info=True)

    async def _emit_herdr_frame(self, payload):
        """Render an external Herdr turn as chat bubbles.

        ``herdr_external_turn`` mirrors the user's typed prompt as a user
        bubble; ``herdr_stream`` appends assistant output (the final frame
        replaces intermediate deltas via dedup on identical content).
        """
        if not isinstance(payload, dict):
            return
        cid = str(payload.get("conversation_id") or "")
        if cid and cid != str(getattr(self, "conversation_id", "") or ""):
            return
        from swarm.core.model_text import sanitize_model_text

        if payload.get("type") == "herdr_external_turn":
            text = sanitize_model_text(str(payload.get("text") or "")).strip()
            if not text:
                return
            for row in self.messages or []:
                if row.get("role") == "user" and str(row.get("content") or "").strip() == text:
                    return
            user_message_html = render_to_string(
                "websocket_partials/user_message.html",
                {"message_text": text},
            )
            await self.send(text_data=user_message_html)
            _record_turn(self, "user", text, ts=_message_ts())
            await self._persist_completed_turn()
            return
        if payload.get("type") != "herdr_stream":
            return
        text = sanitize_model_text(str(payload.get("text") or "")).strip()
        if not text:
            return
        if not payload.get("final"):
            for row in self.messages or []:
                if row.get("role") == "assistant" and str(row.get("content") or "").strip() == text:
                    return
        message_id = uuid.uuid4().hex
        contents_div_id = f"message-response-{message_id}"
        start_html = render_to_string(
            "websocket_partials/system_message.html",
            {"contents_div_id": contents_div_id},
        )
        await self.send(text_data=start_html)
        await self.send(text_data=_oob_append_html(contents_div_id, text))
        final_html = render_to_string(
            "websocket_partials/final_system_message.html",
            {"contents_div_id": contents_div_id, "message": text},
        )
        await self.send(text_data=final_html)
        _record_turn(self, "assistant", text, ts=_message_ts())
        await self._persist_completed_turn()

    async def disconnect(self, close_code):
        # a dropped socket is terminal for every turn on it. Cancel
        # *first*, before persistence, so a live turn stops generating tokens to
        # a connection nobody is reading, and so a turn parked on an elicit
        # future is resolved rather than left to its timeout while holding the
        # per-agent lock.
        #
        # This delegates to ``_cancel_current_turn`` — the same path the
        # cancel and the ADR-017 per-agent Stop already use — rather than
        # growing a second, divergent one. Bare (no identity) because a
        # disconnect is not attributable to one agent: every turn on this
        # socket is orphaned. It sets each turn's own ``cancel_event`` (the
        # socket task has no task-local turn binding, so the bare
        # ``_cancel_event().set()`` inside it is what reaches unscoped work),
        # cancels live fan-out legs, and resolves the parked elicit futures.
        # The ``turn_cancelled`` ack it tries to send is a no-op on a dead
        # socket and is already swallowed there.
        with suppress(Exception):
            await self._cancel_current_turn()
        task = getattr(self, "_omb_watch_drain_task", None)
        if task is not None:
            task.cancel()
        herdr_task = getattr(self, "_herdr_watch_drain_task", None)
        if herdr_task is not None:
            herdr_task.cancel()
        try:
            from swarm.core import chat_store, omb_session_watch

            if getattr(self, "_herdr_watch_queue", None) is not None:
                from swarm.core import herdr_session_watch

                herdr_session_watch.unregister_consumer(self._herdr_watch_queue)
                if getattr(self.user, "is_authenticated", False):
                    herdr_session_watch.unwatch_conversation(
                        chat_store.user_key_for(self.user),
                        getattr(self, "conversation_id", "") or "",
                    )
            if getattr(self, "_omb_watch_queue", None) is not None:
                omb_session_watch.unregister_consumer(self._omb_watch_queue)
                if getattr(self.user, "is_authenticated", False):
                    omb_session_watch.unwatch_conversation(
                        chat_store.user_key_for(self.user),
                        getattr(self, "conversation_id", "") or "",
                    )
        except Exception:
            logger.debug("omb session watch cleanup failed", exc_info=True)
        if self.user.is_authenticated:
            from swarm.core.cli_session_error import is_uncontinued_fatal_init

            # A reconnect may have observed nothing, even for an explicitly
            # created or independently updated thread. Leave storage alone.
            if (self.messages or getattr(self, "ui_events", None)) and not is_uncontinued_fatal_init(self.messages):
                await self.save_conversation(self.conversation_id, self.messages)

            # Clean up in-memory cache to avoid leaks
            cache_key = _conversation_cache_key(self.user, self.conversation_id)
            if cache_key in IN_MEMORY_CONVERSATIONS:
                del IN_MEMORY_CONVERSATIONS[cache_key]
            if cache_key in IN_MEMORY_UI_EVENTS:
                del IN_MEMORY_UI_EVENTS[cache_key]

    async def receive(self, text_data):
        # Auth gate: accept-then-close 4401 leaves a race where a frame can
        # land before the close is applied. Refuse unauthenticated receives
        # (do not append to transcript or invoke blueprints / LLM).
        if not getattr(self.user, "is_authenticated", False):
            if swarm_allow_anonymous(client_ip_from_scope(getattr(self, "scope", None))):
                self.user = await database_sync_to_async(get_or_create_preview_user)()
            else:
                await self.close(
                    code=WS_AUTH_REQUIRED_CODE,
                    reason="authentication required",
                )
                return
            if not getattr(self.user, "is_authenticated", False):
                await self.close(
                    code=WS_AUTH_REQUIRED_CODE,
                    reason="authentication required",
                )
                return

        # Tolerate malformed frames without killing the socket: log and drop.
        try:
            text_data_json = json.loads(text_data)
            if not isinstance(text_data_json, dict):
                raise ValueError("frame must be a JSON object")
        except (json.JSONDecodeError, TypeError, ValueError) as exc:
            logger.warning("Ignoring malformed chat frame (%s)", exc)
            return

        if text_data_json.get("type") == "tool_decision":
            await self.resolve_tool_decision(text_data_json)
            return

        if text_data_json.get("type") in ("detach_tool", "background_tool"):
            await self.resolve_detach_tool(text_data_json)
            return

        if text_data_json.get("type") == "question_answer":
            await self.resolve_question_answer(text_data_json)
            return

        if text_data_json.get("type") == "question_cancel":
            await self.resolve_question_answer(text_data_json, cancel=True)
            return

        # enter-to-interrupt — a queued-send promote cancels the turn
        # in flight before the new message runs.
        if text_data_json.get("type") == "cancel_turn":
            await self._cancel_current_turn(
                agent_id=str(text_data_json.get("agent") or ""),
                turn_id=str(text_data_json.get("turn_id") or ""),
                leg_id=str(text_data_json.get("leg_id") or ""),
            )
            return

        # kill one background task from the activity dialog.
        if text_data_json.get("type") == AUX_CANCEL_TYPE:
            task_id = text_data_json.get("task_id")
            if isinstance(task_id, str) and task_id:
                cancelled = self.auxiliary_tasks.cancel(task_id)
                await self.send(
                    text_data=json.dumps(
                        {"type": AUX_UPDATE_TYPE, "task_id": task_id, "cancelled": cancelled}
                    )
                )
            return

        if text_data_json.get("type") == "status":
            status_text = text_data_json.get("text")
            if not isinstance(status_text, str) or not status_text.strip():
                return
            agent = text_data_json.get("agent")
            if isinstance(agent, str) and agent.strip():
                self.active_agent = agent.strip()
            _record_status(self, status_text, ts=_message_ts())
            conversation_id = getattr(self, "conversation_id", None)
            if conversation_id:
                await self.save_conversation(conversation_id, self.messages)
            return

        if "edit" in text_data_json:
            await self.apply_message_edit(text_data_json.get("edit"))
            return

        if "reaction" in text_data_json:
            await self.apply_message_reaction(text_data_json.get("reaction"))
            return

        try:
            message_text = text_data_json["message"]
            if not isinstance(message_text, str):
                raise ValueError("'message' must be a string")
        except (KeyError, TypeError, ValueError) as exc:
            logger.warning("Ignoring malformed chat frame (%s)", exc)
            return

        from swarm.core import chat_attachments

        attachment_ids = chat_attachments.parse_attachment_ids(
            text_data_json.get("attachments")
        )
        if not message_text.strip() and not attachment_ids:
            return

        await self._run_serialised_chat_turn(text_data_json, message_text)

    def _cancel_event(self) -> asyncio.Event:
        """Resolve the cancel event for *this* task's turn (ADR-017 PR-1).

        Mixins (and this kernel) all poll through here. When the running turn
        registered itself via ``_begin_turn``, the event is task local to that
        turn, so a cancel aimed at another agent never lands here. Work begun
        outside a turn (legacy tests, background drains) falls back to the
        per-socket event — the semantics for anything unscoped.
        """
        turn = _TURN_STATE_CTX.get()
        if turn is not None:
            return turn.cancel_event
        event = getattr(self, "_turn_cancel_event", None)
        if event is None:
            event = asyncio.Event()
            self._turn_cancel_event = event
        return event

    # ------------------------------------------------------------------
    # ADR-017 PR-1: per-turn identity, registry, per-agent locks.
    # ------------------------------------------------------------------

    @property
    def active_turns(self) -> dict:
        """turn_id -> TurnState for every turn running on this socket."""
        turns = getattr(self, "_active_turns", None)
        if turns is None:
            turns = {}
            self._active_turns = turns
        return turns

    async def _begin_turn(self, agent_id: str = "", *, focused_submission: str = "") -> TurnState:
        """Register a turn, bind it to this task's context, open the bookend.

        The ``turn_started`` frame carries ``turn_id`` + ``agent_id``; the
        SPA's per-agent Stop sends that identity back on
        ``cancel_turn``.
        """
        turn = TurnState(
            turn_id=uuid.uuid4().hex,
            agent_id=str(agent_id or ""),
        )
        self.active_turns[turn.turn_id] = turn
        turn._ctx_token = _TURN_STATE_CTX.set(turn)
        try:
            await self.send(
                text_data=json.dumps(
                    {
                        "type": "turn_started",
                        "turn_id": turn.turn_id,
                        "agent_id": turn.agent_id,
                        **({"focused_submission": focused_submission} if focused_submission else {}),
                    }
                )
            )
        except Exception:
            logger.debug("turn_started send failed; socket likely gone", exc_info=True)
        return turn

    async def _end_turn(self, turn: TurnState) -> None:
        """Unregister, reset the task local binding, close the bookend."""
        token = getattr(turn, "_ctx_token", None)
        if token is not None:
            _TURN_STATE_CTX.reset(token)
            turn._ctx_token = None
        self.active_turns.pop(turn.turn_id, None)
        turn.finished_at = time.time()
        try:
            await self.send(
                text_data=json.dumps(
                    {
                        "type": "turn_finished",
                        "turn_id": turn.turn_id,
                        "agent_id": turn.agent_id,
                    }
                )
            )
        except Exception:
            logger.debug("turn_finished send failed; socket likely gone", exc_info=True)

    def _agent_lock(self, agent_id: str) -> asyncio.Lock:
        """One lock per agent id (REQ-171A-3 preserved *per agent*).

        Same agent ⇒ same lock ⇒ serialised, exactly as the old single
        ``_chat_turn_lock`` did for everything. Different agents get
        different locks ⇒ concurrent turns (ADR-017 §3.3).
        """
        key = str(agent_id or "")
        locks = getattr(self, "_agent_locks", None)
        if locks is None:
            locks = {}
            self._agent_locks = locks
        lock = locks.get(key)
        if lock is None:
            lock = asyncio.Lock()
            locks[key] = lock
        return lock

    # ------------------------------------------------------------------
    # #2076 — the server-owned queue of user turns waiting behind a turn.
    @property
    def _waiting_chat_turns(self) -> dict[str, list[int]]:
        """lock key -> arrival order of the turns parked behind that key.

        This is the *server* queue, and it is the only one. The browser's
        queue still exists for the seats it was built for (#561 scoped
        mid-generation queueing to non-API seats, which run serially and must
        keep a typed message); an API seat takes a concurrent send on purpose,
        so the frame arrives here, is read by the mux, and waits on
        ``_agent_lock``. Recording that wait is what lets the running turn
        notice it and hand the seat over at the SDK's post-tool seam
        (``core/turn_seam``) instead of after the whole run.

        Entries are arrival sequence numbers rather than turn objects on
        purpose: the order the lock admits them in is the order they were
        typed, and a number is enough to assert that without holding a
        reference to a frame nobody owns.
        """
        waiting = getattr(self, "_waiting_chat_turn_queue", None)
        if waiting is None:
            waiting = {}
            self._waiting_chat_turn_queue = waiting
        return waiting

    def _turn_live_for(self, lock_key: str) -> bool:
        """Is a turn running right now on ``lock_key``?"""
        key = str(lock_key or "")
        return any(
            str(getattr(turn, "agent_id", "") or "") == key
            for turn in self.active_turns.values()
        )

    def _note_waiting_chat_turn(self, lock_key: str) -> int | None:
        """Record a user turn that arrived while another turn held the key."""
        if not self._turn_live_for(lock_key):
            # Nothing to wait behind: this turn owns no queue registration.
            return None
        seq = getattr(self, "_waiting_chat_turn_seq", 0) + 1
        self._waiting_chat_turn_seq = seq
        self._waiting_chat_turns.setdefault(str(lock_key or ""), []).append(seq)
        logger.info(
            "chat turn %d waiting behind a running turn on %s", seq, lock_key or "-"
        )
        return seq

    def _forget_waiting_chat_turn(
        self, lock_key: str, registration: int | None
    ) -> None:
        """Release only this turn's registration, once admitted or abandoned.

        The lock admits live waiters in order, but cancellation can remove any
        waiter. A running turn has no registration and must not remove the
        next waiter when it finishes. Cleanup is deliberately idempotent:
        admission and the outer finally may both release the same token.
        """
        if registration is None:
            return
        key = str(lock_key or "")
        queue = self._waiting_chat_turns.get(key)
        if not queue:
            return
        try:
            queue.remove(registration)
        except ValueError:
            return
        if not queue:
            self._waiting_chat_turns.pop(key, None)

    def _transcript_lock_ids(self) -> tuple[str, ...]:
        """Lock keys a reaction must hold so it cannot race an in-flight turn.

        Mux chat turns run as tasks. A reaction frame is dispatched on the
        same consumer while a turn may be saving the transcript, so the
        toggle waits for every turn that is about to take, or already holds,
        a turn lock.
        """
        ids: set[str] = set()
        turns = getattr(self, "_active_turns", None)
        if isinstance(turns, dict):
            for turn in turns.values():
                ids.add(str(getattr(turn, "agent_id", "") or ""))
        pending = getattr(self, "_pending_turn_lock_keys", None)
        if isinstance(pending, (set, frozenset)):
            ids.update(str(key) for key in pending)
        ids.add(
            str(
                getattr(self, "active_agent", None)
                or getattr(self, "default_blueprint", None)
                or ""
            )
        )
        return tuple(sorted(ids))

    @asynccontextmanager
    async def _hold_turn_lock(self, lock_key: str):
        """Publish ``lock_key`` before acquiring it so reactions can wait."""
        pending = getattr(self, "_pending_turn_lock_keys", None)
        if not isinstance(pending, set):
            pending = set()
            self._pending_turn_lock_keys = pending
        pending.add(lock_key)
        try:
            async with self._agent_lock(lock_key):
                yield
        finally:
            pending.discard(lock_key)

    def _current_turn(self) -> Optional[TurnState]:
        turn = _TURN_STATE_CTX.get()
        if turn is not None and turn.turn_id in self.active_turns:
            return turn
        return None

    def _fan_out_handles(self) -> dict:
        """turn_id -> live :class:`FanOutCancel` for roster sends on this socket.

        A single attribute was overwritten when two team turns overlapped,
        and the ``finally`` of the later turn cleared the earlier handle.
        """
        handles = getattr(self, "_fan_out_by_turn", None)
        if handles is None:
            handles = {}
            self._fan_out_by_turn = handles
        return handles

    def _ensure_chat_turn_lock(self) -> asyncio.Lock:
        """Legacy whole-socket lock (REQ-171A-3).

        Kept as the fallback for callers that do not run under a turn
        identity; the turn path now serialises via ``_agent_lock`` instead.
        """
        lock = getattr(self, "_chat_turn_lock", None)
        if lock is None:
            lock = asyncio.Lock()
            self._chat_turn_lock = lock
        return lock

    @property
    def auxiliary_tasks(self):
        """per-connection registry of background LLM tasks."""
        reg = getattr(self, "_auxiliary_tasks", None)
        if reg is None:
            from swarm.core.auxiliary_tasks import AuxiliaryTaskRegistry

            reg = AuxiliaryTaskRegistry()
            self._auxiliary_tasks = reg
        return reg

    async def _cancel_current_turn(
        self, agent_id: str = "", turn_id: str = "", leg_id: str = ""
    ):
        """Cooperative cancel — legacy, ADR-017 PR-1 scoping.

        With ``agent_id``/``turn_id`` (the per-agent Stop), only that
        turn's event is set. Bare (no identity) keeps the behaviour:
        every running turn on the socket is cancelled, and the legacy
        per-socket event is set so unscoped work stops too.

        ``leg_id`` cancels one roster fan-out leg and returns. It
        never falls through to the whole-turn cancel. A turn-scoped or
        bare cancel also ``cancel_all`` on that turn's fan-out, so composer
        Stop does not leave the other legs running.
        """
        leg = str(leg_id or "").strip()
        if leg:
            # One socket may have two team turns in flight (ADR-017). The
            # leg id is only unique inside a roster, so stop the first live
            # match and leave every other handle alone.
            for handle in list(self._fan_out_handles().values()):
                if handle.cancel(leg):
                    return
            return
        targets = []
        if turn_id:
            turn = self.active_turns.get(str(turn_id))
            if turn is None:
                return
            targets.append(turn)
        elif agent_id:
            targets = [
                t
                for t in self.active_turns.values()
                if t.agent_id and t.agent_id == str(agent_id)
            ]
        else:
            targets = list(self.active_turns.values())
            # Legacy: also stop unscoped work on this socket.
            self._cancel_event().set()
        # Resolve parked elicitations before any await. A scoped cancel must
        # not answer a question or deny a tool in another turn on this session.
        if turn_id or agent_id:
            pending_questions = [future for turn in targets for future in turn.pending_questions]
            pending_tools = [future for turn in targets for future in turn.pending_approvals]
        else:
            pending_questions = list(getattr(self, "_pending_question_answers", {}).values())
            pending_tools = list(getattr(self, "_pending_tool_decisions", {}).values())
        for future in pending_questions:
            if not future.done():
                future.set_result("interrupted")
        for future in pending_tools:
            if not future.done():
                future.set_result("deny")
        for turn in targets:
            turn.cancel_event.set()
        for turn in targets:
            handle = self._fan_out_handles().get(turn.turn_id)
            if handle is not None:
                handle.cancel_all()
            # The seat id is shared by every chat on that seat. Children are
            # filed under this turn's id so Stop does not cancel the other chat.
            turn_key = str(getattr(turn, "turn_id", "") or "").strip()
            if turn_key:
                try:
                    from swarm.core.spawn_subagents import cancel_children_for_turn

                    await cancel_children_for_turn(turn_key)
                except Exception:
                    logger.debug("spawn child cancel skipped", exc_info=True)
        try:
            await self.send(text_data=json.dumps({"type": TURN_CANCELLED_TYPE}))
        except Exception:
            logger.debug("turn_cancelled ack send failed", exc_info=True)

    async def _apply_company_route(self, blueprint_id, params):
        """Default this turn to the Company model.

        Routing params only. ``blueprint_id`` is returned unchanged. An
        explicit model pick, or a CLI/remote/team seat, is left alone.
        """
        kept = blueprint_id
        try:
            user = getattr(self, "user", None)
            principal = None
            if user is not None and getattr(user, "is_authenticated", False):
                principal = f"user:{user.get_username()}"

            def _apply():
                from swarm.core.agent_lifecycle import default_session_company_route
                from swarm.core.org_policy import current_available_models

                _blueprint, merged = default_session_company_route(
                    principal,
                    str(kept or ""),
                    current_available_models(),
                    params if isinstance(params, dict) else None,
                )
                return merged

            merged = await database_sync_to_async(_apply)()
            if isinstance(merged, dict):
                params = merged
        except Exception:
            logger.debug("company route apply skipped", exc_info=True)
        return kept, params

    async def _run_serialised_chat_turn(self, text_data_json, message_text):
        """One ``respond_with_*`` at a time per agent (REQ-171A-3).

        ADR-017 PR-1: serialisation is keyed by the resolved agent, so two
        sends for the same agent queue exactly as the old whole-socket lock
        did, while different agents' turns may interleave. The turn is
        registered for the body — ``turn_started`` / ``turn_finished``
        bookend the wire, and ``_cancel_event()`` resolves task locally.
        """
        # A queued turn retains only the generation attached when it was sent.
        browser_lease = text_data_json.pop("browser_lease", None)
        # Per-message blueprint selection wins over the connection default.
        blueprint_id = text_data_json.get("blueprint") or getattr(
            self, "default_blueprint", None
        )
        params = text_data_json.get("params")
        if not isinstance(params, dict):
            params = None

        if params and params.get("remote") and not blueprint_id:
            blueprint_id = "remote_harness"
            params.setdefault("name", str(params["remote"]))
            params.setdefault("op", "send")
        elif blueprint_id:
            # kind dispatch follows the catalog (aliases + named
            # instances), not a second copy of the impl list. Octop
            # is registered in that catalog, so it is not listed here.
            from swarm.core.remote_harness import remote_chat_dispatch_name

            remote_name = remote_chat_dispatch_name(blueprint_id)
            if remote_name:
                blueprint_id = "remote_harness"
                if params is None:
                    params = {}
                params.setdefault("name", remote_name)
                params.setdefault("remote", remote_name)
                params.setdefault("op", "send")

        blueprint_id, params = await self._apply_company_route(blueprint_id, params)
        # The SPA subscribes to team-<roster> without a blueprint. Its
        # transcript belongs to that exact route, never to an earlier turn's
        # active seat. Keep missing or inconsistent routes unbound.
        if not blueprint_id and params and params.get("team"):
            team = params["team"]
            conversation = getattr(self, "conversation_id", "")
            self.active_agent = (
                conversation
                if isinstance(team, str) and team.strip() == team
                and conversation == f"team-{team}"
                else None
            )
        else:
            self.active_agent = blueprint_id or getattr(self, "active_agent", None)
        agent_id = str(blueprint_id or getattr(self, "active_agent", "") or "")

        # ADR-017 PR-5: inside a team conversation a member-targeted send
        # (params.target = memberId) serialises on the MEMBER, not the whole
        # team — two members' turns interleave, while an "all" compose keeps
        # the team-wide lock (one graph, one transcript writer). A
        # comma-separated subset is also one transcript, so it takes that
        # same team-wide lock rather than a lock named after the joined ids.
        member_key = ""
        if params and str(params.get("team") or ""):
            from swarm.core.team_roster_executor import team_turn_lock_member

            member = team_turn_lock_member(params.get("target"))
            if member:
                member_key = f"{agent_id}#{member}"
        elif agent_id == "cli_agent" and params and str(params.get("cli") or "").strip():
            member_key = f"{str(params['cli']).strip()}_agent"

        lock_key = member_key or agent_id
        # A user turn that arrives while this seat is mid-turn is
        # parked by the lock below, not queued by the browser — an API seat
        # sends mid-generation immediately on purpose. Record the
        # arrival so the running turn's seam can see it and hand the seat over
        # at the next tool-call return instead of after the whole run.
        waiting_registration = self._note_waiting_chat_turn(lock_key)
        # A direct API user arrival is visible to every transport before this
        # connection's lock. It may preempt only an unstarted completion wake.
        from swarm.core.background_idle_wake import SUPPORTED_SEATS
        from swarm.core import direct_turn_gate
        owner_key = _task_session_owner(self.user)
        gate_identity = (owner_key, agent_id, str(getattr(self, "conversation_id", "") or ""))
        gate_ticket = None
        gate_heartbeat = None
        gate_lost = asyncio.Event()

        async def keep_gate():
            try:
                while True:
                    await asyncio.sleep(30)
                    if not await database_sync_to_async(direct_turn_gate.renew_socket)(gate_identity, gate_ticket):
                        gate_lost.set()
                        return
            except asyncio.CancelledError:
                raise
            except Exception:
                gate_lost.set()
                logger.exception("Could not renew direct socket admission")

        try:
            if (owner_key and gate_identity[2] and agent_id in SUPPORTED_SEATS
                    and not any((params or {}).get(k) for k in ("team", "cli", "remote"))):
                try:
                    gate_ticket = await database_sync_to_async(direct_turn_gate.queue_socket)(gate_identity)
                except Exception:
                    logger.exception("Could not reserve direct socket admission")
                    return await self._refuse_remote_send(text_data_json, "Draft kept. Conversation admission is unavailable.")
                if gate_ticket is not None:
                    gate_heartbeat = asyncio.create_task(keep_gate())
            async with self._hold_turn_lock(lock_key):
                if gate_ticket is not None:
                    while not gate_lost.is_set():
                        result = await database_sync_to_async(direct_turn_gate.try_start_socket)(gate_identity, gate_ticket)
                        if result == "admitted":
                            break
                        if result != "wait":
                            gate_lost.set()
                            break
                        await asyncio.sleep(0.15)
                    if gate_lost.is_set():
                        return await self._refuse_remote_send(text_data_json, "Draft kept. Conversation admission expired.")
                # admitted: this turn is no longer waiting behind another.
                self._forget_waiting_chat_turn(lock_key, waiting_registration)
                # a fresh turn always starts un-cancelled. Before the turn
                # binds the task local context, this still resolves to the legacy
                # per-socket event — a bare cancel between turns must not leak in.
                self._cancel_event().clear()
                # PR-5: bookends/cancels attribute to the member key so the SPA's
                # per-row stop targets exactly this member's turn.
                submission = text_data_json.get("client_send_id")
                reply = (params or {}).get("reply_to")
                if (isinstance(reply, dict) and isinstance(submission, str) and
                    0 < len(submission) <= 160 and reply.get("submission") == submission):
                    turn = await self._begin_turn(agent_id=lock_key, focused_submission=submission)
                else:
                    turn = await self._begin_turn(agent_id=lock_key)
                # publish the seam for the run this turn is about to drive.
                # Same event object `_cancel_event()` resolves to below, so
                # Stop and a waiting turn take one path, not two.
                seam_token = install_turn_seam(
                    TurnSeam(
                        cancel_event=turn.cancel_event,
                        persist_tools=self._persist_completed_api_tools,
                        waiting_turns=lambda: len(
                            self._waiting_chat_turns.get(lock_key, ())
                        ),
                    )
                )
                # bind the persistent per-bot VM identity for this turn so
                # local sandboxes get a stable work dir and sandbox_attach_file can
                # register files with the chat. Reset in the finally (no leak).
                sandbox_token = None
                try:
                    from swarm.core import chat_store as _chat_store
                    from swarm.core.sandbox.vm_registry import bind_bot_context

                    owner_key = ""
                    if getattr(self.user, "is_authenticated", False):
                        owner_key = _chat_store.user_key_for(self.user)
                    sandbox_token = bind_bot_context(
                        owner_key=owner_key,
                        bot_id=lock_key or "default",
                        conversation_id=str(getattr(self, "conversation_id", "") or ""),
                        user=getattr(self, "user", None),
                        browser_lease=browser_lease if isinstance(browser_lease, str) else "",
                        browser_seat=agent_id if not (
                            member_key or any((params or {}).get(k) for k in ("team", "cli", "remote"))
                        ) else "",
                    )
                except Exception:
                    logger.debug("sandbox bot-context bind skipped", exc_info=True)
                    sandbox_token = None
                # A turn is the only evidence that may make a session row read
                # ``status="running"``, and it has to give that evidence back:
                # `session_policy._ACTIVE` had no deregistration seam, so an
                # on-mode task allocated by the mint claimed running until the
                # process restarted (A-052). Registered under the resolved seat
                # id, not `lock_key` — a member-targeted team send takes a
                # per-member lock, and `views/agent_settings_api.py` looks the
                # row up by the seat the SPA asked for. The release is in this
                # finally so a turn that raises is not a live turn either.
                task_owner = _task_session_owner(self.user)
                task_conversation = str(
                    getattr(self, "conversation_id", "") or ""
                ).strip()
                live = bool(task_owner and task_conversation)
                if live:
                    register_active_session(task_owner, agent_id, task_conversation)
                team_owner_binding = None
                try:
                    if params and params.get("team"):
                        from swarm.core.chat_store import OWNERLESS_USER_KEY
                        from swarm.core.cli_run_registry import (
                            bind_run_owner,
                            reset_run_owner,
                        )

                        # Capture the admitted seat, not the socket's mutable
                        # active_agent or the member-specific lock key. A
                        # refused team send must shadow any ambient owner.
                        owner = {
                            "user_key": task_owner.strip(),
                            "agent_id": agent_id.strip(),
                            "conversation_id": task_conversation,
                        }
                        trusted = all(owner.values()) and (
                            owner["user_key"] != OWNERLESS_USER_KEY
                        )
                        team_owner_binding = bind_run_owner(
                            owner if trusted else None
                        )
                    from swarm.core.coordination import direct_turn

                    with direct_turn(task_owner if not team_owner_binding else "", agent_id, task_conversation):
                        await self._run_chat_turn_body(
                            text_data_json, message_text, blueprint_id, params
                        )
                finally:
                    if team_owner_binding is not None:
                        reset_run_owner(team_owner_binding)
                    if live:
                        idle = release_active_session(
                            task_owner, agent_id, task_conversation
                        )
                        if idle:
                            try:
                                from swarm.core.tool_job_store import drain_idle_outbox
                                await database_sync_to_async(drain_idle_outbox)((task_owner, agent_id, task_conversation))
                            except Exception:
                                logger.exception("Could not stamp idle background completion receipts")
                    if sandbox_token is not None:
                        from swarm.core.sandbox.vm_registry import reset_bot_context

                        reset_bot_context(sandbox_token)
                    reset_turn_seam(seam_token)
                    await self._end_turn(turn)
        finally:
            # a turn cancelled while it waited must still give its place back,
            # or a phantom entry would keep interrupting every later run.
            self._forget_waiting_chat_turn(lock_key, waiting_registration)
            if gate_heartbeat is not None:
                gate_heartbeat.cancel()
                await asyncio.gather(gate_heartbeat, return_exceptions=True)
            if gate_ticket is not None:
                try:
                    await database_sync_to_async(direct_turn_gate.release_socket)(gate_identity, gate_ticket)
                except Exception:
                    logger.exception("Could not release direct socket admission")
            if owner_key and gate_identity[2] and agent_id in SUPPORTED_SEATS:
                from swarm.core.background_idle_wake import maybe_queue
                await database_sync_to_async(maybe_queue)(gate_identity)

    async def _run_chat_turn_body(self, text_data_json, message_text, blueprint_id, params):
        cid = str(getattr(self, "conversation_id", "") or "")
        if cid and params and params.get("cli") and getattr(self.user, "is_authenticated", False):
            from swarm.core.chat_store import user_key_for
            from swarm.core.cli_session_hop import (
                approved_cli_route, claim_preference_route, restore_preference_cache,
            )

            key = user_key_for(self.user)
            with claim_preference_route(key, cid) as admitted:
                if not admitted:
                    return await self._refuse_remote_send(text_data_json, "Draft kept while the CLI route is changing.")
                try:
                    await database_sync_to_async(restore_preference_cache)(self.user, key, blueprint_id, cid)
                except ValueError:
                    return await self._refuse_remote_send(text_data_json, "Draft kept. This CLI conversation could not be verified.")
                route = approved_cli_route(key, blueprint_id, cid)
                if route is None and params.get("cli_switch"):
                    return await self._refuse_remote_send(text_data_json, "Draft kept. The switched native route could not be restored.")
                if route and (
                    (params.get("cli"), params.get("cli_switch")) != (route["target"], route["id"])
                    or (params.get("model") or "") != route["model"]
                ):
                    return await self._refuse_remote_send(text_data_json, "Draft kept. Reload this conversation to use its current CLI route.")
                return await self._run_admitted_chat_turn_body(text_data_json, message_text, blueprint_id, params)
        return await self._run_admitted_chat_turn_body(text_data_json, message_text, blueprint_id, params)

    async def _run_admitted_chat_turn_body(
        self, text_data_json, message_text, blueprint_id, params
    ):
        """The per-turn work: record, render, dispatch (moved verbatim)."""

        from swarm.core.reply_threads import answer_link, prepare_reply

        # Strip transport metadata before invoking any provider. Resolve against
        # the authenticated conversation, never the URL of the previous page.
        from swarm.core.message_edits import edited_transcript_address, refresh_edited_transcript

        address = edited_transcript_address(self)
        if address is not None:
            refreshed = await database_sync_to_async(refresh_edited_transcript)(*address)
            if refreshed is not None:
                self.messages, self.ui_events = refreshed
        requested = params is not None and "reply_to" in params
        target = params.pop("reply_to", None) if requested else None
        link = {"id": uuid.uuid4().hex}
        cid = getattr(self, "conversation_id", "")
        from swarm.core.usage_guardrails import shared_ledger
        from swarm.demo import is_demo_mode

        # A demo reply never dispatches a provider or depends on the journal.
        demo_mode = is_demo_mode()
        submission = text_data_json.get("client_send_id")
        receipt = turn_receipt(self.user, cid, submission)
        decision_requested = params is not None and "decision_answer" in params
        decision = params.pop("decision_answer") if decision_requested else None
        protected = "draft_owner" in text_data_json
        if decision_requested:
            from swarm.core.agent_kind import classify_agent_kind
            from swarm.core.reply_threads import supports_focused_params
            from swarm.views.composer_receipts import socket_owner_is_current

            turn = self._current_turn()
            if (not isinstance(decision, dict) or not decision or protected or requested or demo_mode
                    or not turn or not cid or not self.user.is_authenticated or not blueprint_id
                    or blueprint_id != self.active_agent or classify_agent_kind(blueprint_id) != "api"
                    or not supports_focused_params(params or {}) or _is_bootstrap_turn(blueprint_id, params)
                    or text_data_json.get("attachments") or not isinstance(submission, str)
                    or not 0 < len(submission) <= 160
                    or not await database_sync_to_async(socket_owner_is_current)(self.scope, self.user)):
                return await self._refuse_remote_send(text_data_json, "Question unavailable.")
            turn.decision_answer = True
        if protected:
            from swarm.core.reply_threads import supports_focused_params
            from swarm.views.composer_receipts import (
                SOCKET_COMPOSER_SEATS,
                committed_message,
                composer_link_id,
                draft_owner,
                socket_owner_is_current,
            )

            try:
                valid_id = isinstance(submission, str) and str(uuid.UUID(submission)) == submission
            except ValueError:
                valid_id = False
            if (demo_mode or not valid_id or not cid or (requested and text_data_json.get("attachments"))
                    or not getattr(self.user, "is_authenticated", False) or self._current_turn() is None
                    or text_data_json["draft_owner"] != draft_owner(self.user)
                    or text_data_json.get("draft_conversation") != cid
                    or blueprint_id not in SOCKET_COMPOSER_SEATS
                    or blueprint_id != getattr(self, "active_agent", None)
                    or not supports_focused_params(params or {})):
                return await self._refuse_remote_send(text_data_json, "Draft kept. This route cannot confirm the send.")
            if not await database_sync_to_async(socket_owner_is_current)(self.scope, self.user):
                return await self._refuse_remote_send(text_data_json, "Reconnect under the draft account before sending.")
            turn = self._current_turn()
            turn.protected_composer = True
            if (blueprint_id in {"support", "starter-support"} and not requested
                    and text_data_json.get("draft_source") == "authored"
                    and not text_data_json.get("attachments")):
                from swarm.blueprints.support.blueprint_support import _worker_request
                from swarm.middleware import is_shared_preview_user

                if not is_shared_preview_user(self.user):
                    turn.worker_request = _worker_request([{"role": "user", "content": message_text}])
            if await database_sync_to_async(committed_message)(self.user, cid, blueprint_id, submission):
                return await self._refuse_remote_send(text_data_json, "This draft was already saved. Check its receipt.")
        if not demo_mode and not requested and not decision_requested and isinstance(submission, str) and 0 < len(submission) <= 160:
            try:
                store = shared_ledger()
                replay = store and await asyncio.to_thread(previously_admitted, store, receipt)
            except (OSError, ValueError, sqlite3.Error):
                return await self._refuse_remote_send(text_data_json, "Usage accounting is unavailable. Retry later.")
            if replay:
                return await self._refuse_remote_send(
                    text_data_json, "This send was already admitted. Check the conversation before retrying.",
                )
        if requested:
            try:
                from swarm.core.reply_threads import supports_focused_blueprint, supports_focused_params

                if (demo_mode or blueprint_id not in ("api_agent", "chatbot")
                        or self._current_turn() is None
                        or not supports_focused_params(params)
                        or _is_bootstrap_turn(blueprint_id, params)):
                    raise PermissionError
                link = await database_sync_to_async(prepare_reply)(
                    self.user, cid, getattr(self, "active_agent", None), target,
                )
                from swarm.core.agent_kind import resolve_chat_blueprint_id
                from swarm.views.utils import get_blueprint_instance

                try:
                    instance = await get_blueprint_instance(
                        resolve_chat_blueprint_id(blueprint_id), seat_id=blueprint_id,
                    )
                except Exception:
                    logger.debug("Unable to resolve focused API seat", exc_info=True)
                    instance = None
                if not supports_focused_blueprint(instance):
                    raise PermissionError
                turn = self._current_turn()
                turn.focused_reply = True
                turn.focused_blueprint = instance
            except PermissionError:
                return await self._refuse_reply(text_data_json, target)

        # a send toward a Herdr pane arms the "this turn is ours"
        # attribution so the session watch will not mirror our own prompt
        # back as an external user turn.
        if str((params or {}).get("remote") or "").strip().lower() == "herdr":
            try:
                from swarm.core import chat_store, herdr_session_watch

                herdr_session_watch.note_swarm_send(
                    user_key=chat_store.user_key_for(self.user),
                    conversation_id=str(getattr(self, "conversation_id", "") or ""),
                    target=str((params or {}).get("session") or ""),
                )
            except Exception:
                logger.debug("herdr swarm-send attribution failed", exc_info=True)

        # Remote seats whose impl can pause on an operator question: expose the
        # chat ask-user bridge to this turn's blueprint. Cleared on every other
        # turn so a stale bridge never leaks between turns.
        self._ask_user_bridge = self._remote_ask_user_bridge(params)

        native_route = None
        snapshot = None
        if blueprint_id == "remote_harness":
            # The turn is provisional until the canonical transcript commits.
            # Refusal must leave disconnect and manual retry the original rows.
            snapshot = (list(self.messages or []), list(getattr(self, "ui_events", None) or []))
        if params and params.get("new_session"):
            # REQ-65: CoS/user task asked for an empty session on this socket.
            self.messages = []
            self.ui_events = []

        from swarm.core import chat_attachments

        attachment_ids = chat_attachments.parse_attachment_ids(
            text_data_json.get("attachments")
        )
        if protected and text_data_json.get("attachments"):
            from swarm.models import ChatAttachment

            raw = text_data_json["attachments"]
            if (not isinstance(raw, list) or len(raw) != len(attachment_ids)
                    or await ChatAttachment.objects.filter(owner=self.user, id__in=attachment_ids).acount() != len(attachment_ids)):
                return await self._refuse_remote_send(text_data_json, "An attachment is unavailable. The draft was kept.")
        # user text is a paste boundary — terminal transcripts carry
        # mangled CSI leftovers (``[13;28;13;1;0;1_``) that would otherwise
        # be persisted, rendered, and re-copied forever. Same sanitizer the
        # model-output path uses; plain text is untouched.
        from swarm.core.model_text import sanitize_model_text

        # The HTTP thread view can display a native prefix that has no local rows
        # yet. Carry it into the first persisted turn so a reload keeps that prefix.
        if snapshot is not None:
            params = dict(params or {})
            from swarm.core.native_session_history import (
                NativeHistoryUnavailable, check_native_binding, first_turn_history,
            )

            cid = getattr(self, "conversation_id", "")
            try:
                native_route = check_native_binding(cid, params, user=self.user)
                history = []
                if not self.messages:
                    history = await database_sync_to_async(first_turn_history, thread_sensitive=False)(
                        self.user, cid, params
                    )
            except NativeHistoryUnavailable:
                self.messages, self.ui_events = snapshot
                return await self._refuse_remote_send(text_data_json)
            if cid != getattr(self, "conversation_id", ""):
                return await self._refuse_remote_send(text_data_json)
            if history and not self.messages:
                for row in history:
                    _record_turn(
                        self, row["role"], row["content"], ts=row["ts"], native_prefix=True,
                        rail_time_unknown=True if row.get("rail_time_unknown") is True else None,
                        received_at=row.get("received_at"),
                    )
        # Retain Markdown indentation from the wire through intent checks.
        display_text = sanitize_model_text(message_text, preserve_leading_whitespace=True)
        if not display_text and attachment_ids:
            display_text = chat_attachments.caption([])
        if decision is not None:
            from swarm.core.decision_attention import decision_receipt

            if await database_sync_to_async(decision_receipt)(
                self.user, cid, blueprint_id, decision, submission, display_text,
            ):
                await self.send(text_data=json.dumps({
                    "type": "remote_history_committed", "client_send_id": submission,
                }))
                return
        cli_receipt = bool(params and params.get("cli") and isinstance(submission, str) and 0 < len(submission) <= 160)
        prior = (list(self.messages or []), list(getattr(self, "ui_events", None) or [])) if requested or protected or cli_receipt or decision is not None else None
        replay_key = (requested or protected) and isinstance(submission, str) and 0 < len(submission) <= 160
        if protected:
            link["id"] = composer_link_id(self.user, cid, submission)
        elif replay_key:
            link["id"] = receipt[:32]
        _record_turn(
            self,
            "user",
            display_text,
            reply_link=link,
            _new_receipted_submission=True if replay_key else None,
            _decision_answer=decision,
            _decision_submission=submission if decision is not None else None,
            ts=_message_ts(),
            attachments=attachment_ids or None,
        )
        if native_route:
            from swarm.core.native_session_history import composer_route

            token = composer_route.set(native_route)
            try:
                persisted = await self._persist_composer_send()
            finally:
                composer_route.reset(token)
        else:
            persisted = await self._persist_composer_send()
        if replay_key:
            for row in self.messages:
                row.pop("_new_receipted_submission", None)
        if protected:
            committed = persisted is True and await database_sync_to_async(committed_message)(
                self.user, cid, blueprint_id, submission,
            )
            if not committed or cid != getattr(self, "conversation_id", ""):
                if cid == getattr(self, "conversation_id", ""):
                    self.messages, self.ui_events = prior
                return await self._refuse_remote_send(text_data_json, "Draft kept. Its saved message could not be confirmed.")
            await self.send(text_data=json.dumps({
                "type": "remote_history_committed", "client_send_id": submission,
            }))
            if cid != getattr(self, "conversation_id", ""):
                return
        if decision is not None:
            if persisted is not True or cid != getattr(self, "conversation_id", ""):
                if cid == getattr(self, "conversation_id", ""):
                    self.messages, self.ui_events = prior
                    if await database_sync_to_async(decision_receipt)(
                        self.user, cid, blueprint_id, decision, submission, display_text,
                    ):
                        await self.send(text_data=json.dumps({
                            "type": "remote_history_committed", "client_send_id": submission,
                        }))
                        return
                return await self._refuse_remote_send(text_data_json, "Question unavailable. Refresh the conversation.")
            for row in self.messages:
                row.pop("_decision_answer", None)
                row.pop("_decision_submission", None)
            await self.send(text_data=json.dumps({
                "type": "remote_history_committed", "client_send_id": submission,
            }))
        if requested and not protected and (persisted is not True or cid != getattr(self, "conversation_id", "")):
            if cid == getattr(self, "conversation_id", ""):
                self.messages, self.ui_events = prior
            if replay_key and cid == getattr(self, "conversation_id", ""):
                from swarm.core.reply_threads import reply_already_committed

                exact = await database_sync_to_async(reply_already_committed)(
                    self.user, cid, blueprint_id, link, display_text, attachment_ids,
                )
                if exact:
                    await self.send(text_data=json.dumps({
                        "type": "remote_history_committed", "client_send_id": submission,
                    }))
                    return
            return await self._refuse_reply(text_data_json, target)
        if snapshot is not None and persisted is not True and (
            persisted is False or getattr(self, "conversation_id", None)
            or (params and params.get("session_id"))
        ):
            self.messages, self.ui_events = snapshot
            return await self._refuse_remote_send(text_data_json)
        if cli_receipt and (persisted is not True or cid != getattr(self, "conversation_id", "")):
            if cid == getattr(self, "conversation_id", ""):
                self.messages, self.ui_events = prior
            return await self._refuse_remote_send(text_data_json, "Draft kept. Its saved message could not be confirmed.")
        if not protected and (snapshot is not None or requested or cli_receipt) and persisted is True:
            # This acknowledges only the local transcript commit. It is not
            # a claim that the remote provider accepted or answered the turn.
            submission = text_data_json.get("client_send_id")
            if isinstance(submission, str) and 0 < len(submission) <= 160:
                await self.send(text_data=json.dumps({
                    "type": "remote_history_committed", "client_send_id": submission,
                }))

        user_message_html = render_to_string(
            "websocket_partials/user_message.html",
            {"message_text": display_text, "link": link,
             "submission": (target or {}).get("submission", "") if requested else ""},
        )
        await self.send(text_data=user_message_html)

        # REQ-92: new-session status must precede the assistant bubble on the wire.
        await self._emit_new_cli_session_notice(blueprint_id, params)

        response_link = answer_link(link, display_text)
        current = self._current_turn()
        if current is not None:
            current.response_link = response_link
            current.answer_prompt = link["id"]
        contents_div_id = f"message-response-{response_link['id']}"
        system_message_html = render_to_string(
            "websocket_partials/system_message.html",
            {"contents_div_id": contents_div_id, "link": response_link},
        )
        await self.send(text_data=system_message_html)

        async def send_metered(provider, kind, blueprint):
            context = self.messages
            if requested:
                from swarm.core.reply_threads import focused_messages

                if kind != "api":
                    await self.send_error_message(contents_div_id, "This route does not support focused replies.")
                    return
                try:
                    context = await database_sync_to_async(focused_messages)(
                        self.user, cid, blueprint, link, display_text,
                    )
                except PermissionError:
                    await self.send_error_message(contents_div_id, "Original message unavailable.")
                    return
                current.focused_messages = context
            dispatch = Dispatch(cid, receipt, [("turn", provider, kind)], context)
            async with dispatch.admitted() as legs:
                leg = legs.get("turn")
                if leg:
                    if self._cancel_event().is_set():
                        await self.send_error_message(contents_div_id, "Interrupted.")
                        return
                    leg.start(context)
                    before = len(self.messages)
                if blueprint:
                    await self.respond_with_blueprint(blueprint, contents_div_id, params=params)
                else:
                    await self.respond_with_default_model(contents_div_id)
                if leg:
                    replies = [item.get("content", "") for item in self.messages[before:]
                               if isinstance(item, dict) and item.get("role") == "assistant"]
                    if replies:
                        leg.complete(replies)

        # Guard the dispatch itself. The respond_* paths handle their own
        # generation failures, but anything raised before/around them —
        # e.g. constructing the model client when OPENAI_API_KEY is unset
        # or a config ${VAR} never expanded — used to escape
        # websocket_receive. Uvicorn then aborted the socket with no close
        # frame, leaving the SPA to report "ASGI is not serving /ws/ or
        # Origin does not match ALLOWED_HOSTS": a credential/config fault
        # presented as a connection fault. Surface it as an error partial.
        try:
            if demo_mode:
                await self.respond_with_demo(
                    contents_div_id, message_text, params=params
                )
            elif params and params.get("team"):
                from swarm.core import team_roster_executor as _roster_exec
                from swarm.core.team_rosters import blueprint_id_for_team_target
                from swarm.core.chat_store import OWNERLESS_USER_KEY
                from swarm.core.cli_run_registry import current_run_owner

                owner = current_run_owner()
                if not owner or not all(
                    str(owner.get(key) or "").strip()
                    for key in ("user_key", "agent_id", "conversation_id")
                ) or owner.get("user_key") == OWNERLESS_USER_KEY:
                    await self.send_error_message(
                        contents_div_id,
                        "Cannot run team roster: authenticated session, "
                        "conversation or seat unavailable.",
                    )
                    return

                # Optional decision routing, resolved before anything runs. A
                # roster that stores a `decision` block names ONE eligible
                # member for a whole-roster send; a refusal dispatches nobody
                # and says why. Everything below is the existing dispatch path
                # with `params["target"]` narrowed to that member, so fan-out,
                # relay, streaming, cancellation and provenance are unchanged.
                route = await _roster_exec.resolve_routed_target(
                    str(params.get("team") or ""),
                    str(params.get("target") or "all"),
                    message_text,
                )
                if route.refused:
                    await self.send_error_message(
                        contents_div_id,
                        f"Decision routing refused this send: {route.reason}",
                    )
                    return
                if route.selected:
                    params = dict(params)
                    params["target"] = route.target
                    notice = route.event_text()
                    if notice:
                        await self.send(text_data=_status_line_html(notice))
                        _record_status(self, notice, ts=_message_ts())

                # target=all on a multi-member roster still names the
                # chief of staff. That must not collapse the send onto one
                # blueprint. The roster stays awaited inside this turn, so
                # turn_finished and composer Stop wait for the legs. The SPA
                # mux reads a later cancel_turn while this receive is in flight.
                team_fans_out = _roster_exec.team_send_fans_out(
                    params.get("team"), params.get("target")
                )
                if team_fans_out:
                    team_blueprint = None
                else:
                    team_blueprint = blueprint_id_for_team_target(
                        params.get("team"), params.get("target")
                    )
                if team_blueprint:
                    from swarm.core.coordination import chief_turn
                    from swarm.core import usage_guardrails as _ug

                    # A single addressed member does not take the fan-out path,
                    # so it used to skip the cap entirely.
                    _pf_pid, _pf_kind = _resolve_usage_preflight_target(team_blueprint, params)
                    _pf_decision = _ug.evaluate_preflight(
                        provider_id=_pf_pid,
                        kind=_pf_kind,
                        operation="chat_turn",
                        session_id=str(cid or ""),
                    )
                    if not _pf_decision.allowed:
                        await self.send_error_message(contents_div_id, _pf_decision.reason)
                        return
                    if _pf_decision.warning:
                        await self.send(text_data=_status_line_html(_pf_decision.warning))
                        _record_status(self, _pf_decision.warning, ts=_message_ts())

                    addressed = None if route.selected else params.get("target")
                    with chief_turn(owner, params.get("team"), addressed, team_blueprint):
                        await send_metered(_pf_pid, _pf_kind, team_blueprint)
                else:
                    # one CLI or remote member, an empty roster,
                    # or every runnable member of a multi-member send.
                    fanout = _roster_exec.FanOutCancel()
                    batch_id = uuid.uuid4().hex
                    team_id = str(params.get("team") or "")
                    turn = self._current_turn()
                    turn_key = turn.turn_id if turn is not None else batch_id
                    handles = self._fan_out_handles()
                    handles[turn_key] = fanout

                    async def _on_leg(event, _batch=batch_id, _team=team_id):
                        await self._emit_fan_out_leg(
                            event, batch_id=_batch, team_id=_team
                        )

                    async def _on_leg_text(
                        fragment, _result, _div=contents_div_id
                    ):
                        # Each leg's own content, as that leg finishes. The
                        # fragment is the same text ``run.combined`` ends up
                        # holding, so the final OOB replacement is a
                        # re-render of what is already on screen and not a
                        # second copy.
                        #
                        # A leg that is cancelled or raises publishes nothing
                        # (see ``_leg_block``), so there is no partial row to
                        # leave behind here. Delivery failure is swallowed:
                        # a client that went away mid-fan-out must not abort
                        # the legs still running.
                        await self.send(
                            text_data=_oob_append_html(_div, fragment)
                        )

                    try:
                        # Stop that landed before any leg was tracked.
                        if self._cancel_event().is_set():
                            roster_run = _roster_exec.RosterRun(
                                roster_id=team_id,
                                target=str(params.get("target") or "all"),
                            )
                        else:
                            routed_text = message_text
                            if requested:
                                from swarm.core.reply_threads import dispatch_text

                                routed_text = await database_sync_to_async(dispatch_text)(
                                    cid, list(self.messages), link["id"], message_text,
                                )
                            from swarm.core import usage_guardrails as _ug

                            _pf_pid, _pf_kind = _resolve_usage_preflight_target(blueprint_id, params)
                            _pf_decision = _ug.evaluate_preflight(
                                provider_id=_pf_pid,
                                kind=_pf_kind,
                                operation="team_fanout" if team_fans_out else "chat_turn",
                                session_id=str(cid or ""),
                            )
                            if not _pf_decision.allowed:
                                await self.send_error_message(contents_div_id, _pf_decision.reason)
                                return
                            if _pf_decision.warning:
                                await self.send(text_data=_status_line_html(_pf_decision.warning))
                                _record_status(self, _pf_decision.warning, ts=_message_ts())

                            async def _on_quota_warning(warning):
                                if warning != _pf_decision.warning:
                                    await self.send(text_data=_status_line_html(warning))
                                    _record_status(self, warning, ts=_message_ts())

                            roster_run = await _roster_exec.execute_roster(
                                team_id,
                                str(params.get("target") or "all"),
                                routed_text,
                                on_status=_on_leg,
                                on_leg_text=_on_leg_text,
                                on_quota_warning=_on_quota_warning,
                                usage_session=str(owner["conversation_id"]),
                                usage_receipt=receipt,
                                cancel=fanout,
                            )
                    finally:
                        if handles.get(turn_key) is fanout:
                            handles.pop(turn_key, None)

                    # composer Stop cancels the turn. Do not persist a
                    # partial roster reply, and do not fall through to the
                    # stub echo when every leg was stopped.
                    if self._cancel_event().is_set():
                        await self.send_error_message(contents_div_id, "Interrupted.")
                    elif getattr(roster_run, "quota_error", ""):
                        await self.send_error_message(contents_div_id, roster_run.quota_error)
                    elif str(getattr(roster_run, "combined", "") or "").strip():
                        roster_run.batch_id = batch_id
                        await self.respond_with_roster_run(
                            params, message_text, contents_div_id, roster_run
                        )
                    elif getattr(roster_run, "results", None):
                        await self.send_error_message(contents_div_id, "Interrupted.")
                    elif str(params.get("target") or "all").strip() not in {"all", "*"}:
                        # The roster can change while dispatch is being prepared.
                        await self.send_error_message(
                            contents_div_id, "That recipient is unavailable. Choose a current team member."
                        )
                    else:
                        await self.respond_with_team_stub(
                            params, message_text, contents_div_id
                        )
            elif blueprint_id and _is_bootstrap_turn(blueprint_id, params):
                await self.respond_with_bootstrap(
                    blueprint_id, contents_div_id, message_text, params=params
                )
            else:
                from swarm.core import usage_guardrails as _ug

                _pf_pid, _pf_kind = _resolve_usage_preflight_target(blueprint_id, params)
                _pf_decision = _ug.evaluate_preflight(
                    provider_id=_pf_pid,
                    kind=_pf_kind,
                    operation="chat_turn",
                    session_id=str(cid or ""),
                )
                if not _pf_decision.allowed:
                    await self.send_error_message(contents_div_id, _pf_decision.reason)
                    return
                if _pf_decision.warning:
                    await self.send(text_data=_status_line_html(_pf_decision.warning))
                    _record_status(self, _pf_decision.warning, ts=_message_ts())
                await send_metered(_pf_pid, _pf_kind, blueprint_id)
        except DispatchRefused as exc:
            await self.send_error_message(contents_div_id, str(exc))
        except Exception as e:
            logger.exception("Chat turn raised outside the respond_* handlers")
            from swarm.utils.env_utils import client_safe_error_message

            public = (
                "Error: the reply could not be started — the server's "
                "model provider is unusable (missing or invalid "
                "credentials?)."
            )
            hint = _credential_hint()
            if hint:
                public = f"{public} {hint}"

            try:
                await self.send_error_message(
                    contents_div_id,
                    client_safe_error_message(e, public=public),
                )
            except Exception:
                logger.debug(
                    "turn error partial send failed; socket likely gone",
                    exc_info=True,
                )


    async def _emit_fan_out_leg(self, event, *, batch_id: str = "", team_id: str = "") -> None:
        """stream one roster leg's status to the SPA card stack."""
        payload = {
            "type": "fan_out_leg",
            "leg_id": getattr(event, "leg_id", "") or "",
            "label": getattr(event, "label", "") or "",
            "status": getattr(event, "status", "") or "",
            "kind": getattr(event, "kind", "") or "",
            "open_id": getattr(event, "open_id", "") or "",
            "batch_id": batch_id or "",
        }
        if payload["kind"] == "remote" and payload["leg_id"]:
            try:
                from swarm.core.teammate_task import build_teammate_task

                card = build_teammate_task(
                    team_id=str(team_id or ""),
                    worker_id=str(payload["leg_id"]),
                    title=str(payload["label"] or ""),
                    status=str(payload["status"] or ""),
                )
                if isinstance(card, dict) and card.get("href"):
                    payload["href"] = card["href"]
            except Exception:
                logger.debug("fan-out remote href skipped", exc_info=True)
        try:
            await self.send(text_data=json.dumps(payload))
        except Exception:
            logger.debug("fan-out leg send failed", exc_info=True)

    async def _emit_teammate_task_cards(self, params, message_text):
        """REQ-84: Open-in-{remote} chrome when a team tasks a remote member."""
        try:
            from swarm.core.teammate_task import teammate_tasks_for_team_send

            team = str((params or {}).get("team") or "")
            target = str((params or {}).get("target") or "all")
            op = str((params or {}).get("op") or "")
            for payload in teammate_tasks_for_team_send(
                team_id=team,
                target=target,
                title=str(message_text or ""),
                op=op,
            ):
                await self.emit_tool_event(payload)
        except Exception:
            logger.debug("teammate_task emit skipped", exc_info=True)










    async def _emit_pr_opened_from_text(self, text):
        """REQ-79: CLI/API stdout with a real GitHub PR URL → REQ-71 View PR card.

        Never invents a URL. Markdown-only chatter without a pull link is ignored.
        """
        try:
            from swarm.core.self_update import parse_cli_pr_opened

            payload = parse_cli_pr_opened(
                text,
                agent_id=str(
                    getattr(self, "active_agent", None)
                    or getattr(self, "default_blueprint", None)
                    or ""
                ),
                conversation_id=str(getattr(self, "conversation_id", "") or ""),
            )
            if payload:
                await self.emit_tool_event(payload)
        except Exception:
            logger.debug("CLI PR-opened parse skipped", exc_info=True)

    async def _persist_completed_api_tools(self, turns):
        """Save applied API tool results before admitting the next user turn.

        Completed tool actions survive interruption. Partial assistant text
        still follows the existing cancelled-turn rule and is never saved.
        """
        conversation_id = self.conversation_id
        first = len(self.messages or [])
        for turn in turns:
            metadata = {key: value for key, value in turn.items()
                        if key not in {"role", "content"}}
            _record_turn(self, turn["role"], turn["content"], ts=_message_ts(), **metadata)
        if turns and getattr(self.user, "is_authenticated", False) and conversation_id:
            messages = self.messages
            if not await self.save_conversation(conversation_id, messages):
                if self.messages is messages and self.conversation_id == conversation_id:
                    del messages[first:first + len(turns)]
                raise RuntimeError("Could not persist the completed tool checkpoint")

    async def _refuse_reply(self, frame, target):
        send_id = frame.get("client_send_id")
        if isinstance(send_id, str) and 0 < len(send_id) <= 160:
            await self.send(text_data=json.dumps({
                "type": "remote_history_refused", "client_send_id": send_id,
            }))
        key = target.get("submission") if isinstance(target, dict) else None
        await self.send(text_data=json.dumps({
            "type": "reply_refused", "submission": key[:160] if isinstance(key, str) else "",
        }))

    async def _refuse_remote_send(self, text_data_json, reason=None):
        # No user echo or provider call occurred. Return only the client
        # correlation key so this socket can restore its own held draft.
        submission = text_data_json.get("client_send_id")
        if isinstance(submission, str) and 0 < len(submission) <= 160:
            await self.send(text_data=json.dumps({
                "type": "remote_history_refused", "client_send_id": submission,
            }))
        placeholder = f"message-response-{uuid.uuid4().hex}"
        await self.send(text_data=render_to_string(
            "websocket_partials/system_message.html", {"contents_div_id": placeholder}
        ))
        await self.send_error_message(
            placeholder, reason or "Could not verify native history. Reopen the session before sending again."
        )
        return

    async def _persist_composer_send(self):
        """Insert the user message just recorded. One new ChatMessage row."""
        if not getattr(self.user, "is_authenticated", False):
            return
        conversation_id = getattr(self, "conversation_id", None)
        if not conversation_id:
            return
        try:
            return await self.save_conversation(conversation_id, self.messages)
        except Exception:
            logger.exception("Failed to persist composer send %s", conversation_id)
            return False

    async def _discard_uncontinued_fatal_init(self):
        """Drop the user row saved before a first-turn fatal CLI/config failure."""
        conversation_id = getattr(self, "conversation_id", None)
        if not conversation_id or not getattr(self.user, "is_authenticated", False):
            return
        agent_id = str(
            getattr(self, "active_agent", None)
            or getattr(self, "default_blueprint", None)
            or ""
        )

        def _clear():
            from swarm.core.chat_repository import clear_thread

            clear_thread(self.user, conversation_id, agent_id=agent_id)

        try:
            await database_sync_to_async(_clear)()
        except Exception:
            logger.exception("Failed to discard fatal init %s", conversation_id)

    async def _persist_completed_turn(self):
        """REQ-171A-2: insert the assistant row after a finished turn.

        The user row was inserted when the send was recorded. Disconnect
        saves again without duplicating those rows. Status and edit keep
        their own immediate save. Load order is unchanged (H5).
        A first-turn fatal CLI/config failure is not persisted as history
        unless the user continues.
        """
        if not getattr(self.user, "is_authenticated", False):
            return
        conversation_id = getattr(self, "conversation_id", None)
        if not conversation_id:
            return
        from swarm.core.cli_session_error import is_uncontinued_fatal_init

        if is_uncontinued_fatal_init(self.messages):
            await self._discard_uncontinued_fatal_init()
            return
        try:
            saved = await self.save_conversation(conversation_id, self.messages)
        except Exception:
            logger.exception("Failed to persist completed chat turn %s", conversation_id)
            saved = False
        if (saved is False and not getattr(self._current_turn(), "focused_reply", False)
                and any((m.get("reply_link") or {}).get("parent") for m in self.messages or [])):
            await self.send(text_data=_status_line_html("The response could not be saved. Reopen the conversation."))
        await self._emit_context_usage()
        return saved

    async def _emit_context_usage(self):
        """JSON context_usage frame after a finished turn (read-only)."""
        try:
            from swarm.core.context_usage import usage_snapshot

            conversation_id = getattr(self, "conversation_id", None) or ""
            agent_id = str(
                getattr(self, "active_agent", None)
                or getattr(self, "default_blueprint", None)
                or ""
            )
            params = getattr(self, "_last_chat_params", None)
            model_id = None
            if isinstance(params, dict):
                raw = params.get("model") or params.get("llm_profile")
                if isinstance(raw, str) and raw.strip():
                    model_id = raw.strip()
            payload = await database_sync_to_async(usage_snapshot)(
                conversation_id=str(conversation_id),
                agent_id=agent_id,
                turns=list(getattr(self, "messages", None) or []),
                model_id=model_id,
                blueprint=getattr(self, "_blueprint_instance", None),
            )
            await self.send(text_data=json.dumps(payload))
        except Exception:
            logger.debug("context usage emit skipped", exc_info=True)

    def _suggestions_wiring(self):
        """This operator's stored role wiring, for the chip source decision.

        Same principal spelling the company-route default uses, so the socket
        emit and the REST query resolve the same durable row rather than two
        opinions about who is wired. Runs inside ``database_sync_to_async`` at
        the call site; never raises, so an unreadable row leaves the wiring
        unset and the roster decides.
        """
        try:
            from swarm.core.user_preferences import stored_role_assignments

            user = getattr(self, "user", None)
            principal = ""
            if user is not None and getattr(user, "is_authenticated", False):
                principal = f"user:{user.get_username()}"
            return stored_role_assignments(principal)
        except Exception:
            logger.debug("suggestions wiring omitted", exc_info=True)
            return {}

    async def _stored_suggestions_wiring(self):
        """The operator's stored wiring, or ``{}`` when the read cannot happen.

        ``database_sync_to_async`` runs ``close_old_connections()`` in asgiref's
        own thread handler *before* it calls the wrapped callable, so that
        failure happens outside :meth:`_suggestions_wiring`'s ``except`` and
        escapes to the emit's handler -- which removes the chips entirely. A
        transient database condition would then silently delete a user-visible
        feature, and the blast radius is the whole frame, not just the wiring.

        ``{}`` is the documented answer for "this principal has wired nothing"
        (:func:`swarm.core.user_preferences.stored_role_assignments` never
        raises for the same reason), and it degrades to the roster: the
        behaviour every install had before the wiring was durable. Measured: the
        whole-tree suite failed here twice before this guard existed, both times
        through a connection-hygiene call, never through the read itself.
        """
        try:
            return await database_sync_to_async(self._suggestions_wiring)()
        except Exception:
            logger.debug("suggestions wiring read failed", exc_info=True)
            return {}

    def _configured_seat_catalog(self):
        """The installed seat catalog for this process, or ``None``.

        The stored wiring names a seat id. Without a catalog the emit could only
        answer from this target's own roster, so a Suggestions seat configured
        anywhere else on the rig was unreachable and a connected target silently
        got no chips. One shared reader, so this emit and the REST query can never
        disagree about which seats exist.
        """
        from swarm.core.suggestions import configured_seat_catalog

        return configured_seat_catalog()

    async def _emit_suggestions_if_enabled(
        self, agent_id, blueprint=None, *, reply_id="", params=None
    ):
        """Send suggestions for the completed reply in this conversation."""
        try:
            from swarm.core.suggestions import (
                suggestions_enabled,
                suggestions_payload_for_turn,
            )

            params = params if isinstance(params, dict) else {}
            turn = _TURN_STATE_CTX.get()
            target = (
                agent_id
                or (turn.agent_id if turn else None)
                or getattr(self, "active_agent", None)
                or getattr(self, "default_blueprint", None)
            )
            if params.get("team"):
                target = f"team:{params['team']}"
            elif target == "cli_agent" and params.get("cli"):
                target = f"{params['cli']}_agent"
            elif target == "remote_harness" and (params.get("remote") or params.get("name")):
                target = f"remote:{params.get('remote') or params.get('name')}"
            conversation_id = str(getattr(self, "conversation_id", "") or "")
            messages = [dict(row) for row in (getattr(self, "messages", None) or []) if isinstance(row, dict)]
            instance = blueprint if blueprint is not None else getattr(self, "_blueprint_instance", None)
            wiring = await self._stored_suggestions_wiring()
            if not suggestions_enabled(target, wiring):
                return
            payload = await asyncio.to_thread(
                suggestions_payload_for_turn,
                target,
                messages,
                blueprint=instance,
                catalog=self._configured_seat_catalog(),
                wiring=wiring,
                rich=bool(reply_id and getattr(self, "scope", {}).get("spa_headless")),
            )
            if not payload:
                return
            if conversation_id != str(getattr(self, "conversation_id", "") or ""):
                return
            if reply_id:
                if self._cancel_event().is_set():
                    return
                payload.update(reply_id=reply_id, conversation_id=conversation_id, agent_id=target)
            await self.emit_tool_event(payload)
        except Exception:
            logger.debug("suggestions emit skipped", exc_info=True)

    async def emit_tool_event(self, payload: dict, *, group_origin: str = "") -> None:
        """JSON tool-status / handoff / approval / question / PR-opened / teammate-task frames."""
        try:
            from swarm.core.handoff_notice import group_handoff_provenance, persist_handoff_message
            from swarm.core.pr_opened import persist_pr_opened_message
            from swarm.core.subagent_lifecycle import persist_subagent_lifecycle_message
            from swarm.core.teammate_task import persist_teammate_task_message

            if isinstance(payload, dict) and payload.get("type") == "handoff":
                # Persisted here, on the same side channel as PR-opened and
                # teammate-task chrome, rather than from the SPA: `_persist_completed_turn`
                # saves `self.messages` wholesale, so a row the client appended
                # out-of-band would be written over at the end of the turn.
                if getattr(self, "ui_events", None) is None:
                    self.ui_events = []
                payload = dict(payload)
                payload.pop("team_id", None)
                team_id = group_handoff_provenance(
                    payload, group_origin, getattr(self, "conversation_id", "") or ""
                )
                if team_id:
                    payload["team_id"] = team_id
                persist_handoff_message(self.messages, payload, events=self.ui_events)
            if isinstance(payload, dict) and payload.get("type") == "pr_opened":
                opener = payload.get("opener")
                if not isinstance(opener, dict):
                    opener = {}
                    payload["opener"] = opener
                agent_id = (
                    opener.get("agent_id")
                    or getattr(self, "active_agent", None)
                    or getattr(self, "default_blueprint", None)
                    or ""
                )
                if agent_id and not opener.get("agent_id"):
                    opener["agent_id"] = str(agent_id)
                conversation_id = getattr(self, "conversation_id", None) or ""
                if conversation_id and not opener.get("conversation_id"):
                    opener["conversation_id"] = str(conversation_id)
                if getattr(self, "ui_events", None) is None:
                    self.ui_events = []
                persist_pr_opened_message(self.messages, payload, events=self.ui_events)
            if isinstance(payload, dict) and payload.get("type") == "teammate_task":
                if getattr(self, "ui_events", None) is None:
                    self.ui_events = []
                persist_teammate_task_message(self.messages, payload, events=self.ui_events)
            if isinstance(payload, dict) and payload.get("type") == "subagent_lifecycle":
                if getattr(self, "ui_events", None) is None:
                    self.ui_events = []
                persist_subagent_lifecycle_message(self.messages, payload, events=self.ui_events)
                if getattr(self.user, "is_authenticated", False) and self.conversation_id:
                    try:
                        await self.save_conversation(self.conversation_id, self.messages)
                    except Exception:
                        logger.exception("Could not persist worker lifecycle for %s", self.conversation_id)
            await self.send(text_data=json.dumps(payload))
        except Exception:
            logger.debug("tool event send failed", exc_info=True)

    async def elicit_tool_approval(self, tool_name: str, arguments: dict) -> str:
        """Pause the API-agent run until the chat sends Allow / Always / Deny.

        a cancel resolves the parked future with ``"deny"``
        (``_cancel_current_turn``), so the await below returns immediately
        instead of burning the full 300s timeout. Mirrors
        ``elicit_user_question``, which already returns ``INTERRUPTED_RESULT``
        on a set cancel event.
        """
        approval_id = uuid.uuid4().hex
        loop = asyncio.get_running_loop()
        future: asyncio.Future = loop.create_future()
        pending = getattr(self, "_pending_tool_decisions", None)
        if pending is None:
            pending = {}
            self._pending_tool_decisions = pending
        pending[approval_id] = future
        turn = _TURN_STATE_CTX.get()
        if turn is not None:
            turn.pending_approvals.add(future)
        agent_id = getattr(self, "active_agent", None) or ""
        decision = None
        try:
            await self.emit_tool_event(
                {
                    "type": "tool_approval",
                    "id": approval_id,
                    "name": tool_name,
                    "agent_id": agent_id,
                    "arguments": arguments or {},
                }
            )
            decision = await asyncio.wait_for(future, timeout=TOOL_APPROVAL_TIMEOUT_S)
        except TimeoutError:
            pass
        finally:
            pending.pop(approval_id, None)
            if turn is not None:
                turn.pending_approvals.discard(future)
            if decision is None:
                # The approval card has its own ID, separate from the SDK tool
                # phase. Retire that card even if the publish was interrupted.
                with suppress(TimeoutError, OSError):
                    async with asyncio.timeout(0.25):
                        await self.emit_tool_event({
                            "type": "tool_status", "id": approval_id, "name": tool_name,
                            "agent_id": agent_id, "status": "denied",
                        })
        if self._cancel_event().is_set():
            # Fail closed: a cancelled turn must never proceed on a decision.
            return "deny"
        return str(decision or "deny")

    async def elicit_api_question(self, question: dict) -> str:
        return await self.elicit_user_question(question, managed=True)

    async def elicit_user_question(self, question: dict, *, managed: bool = False) -> str:
        """Pause the API-agent run until the chat sends a ``question_answer``."""
        from swarm.core.ask_user import (
            CANCELLED_BY_USER,
            INTERRUPTED_RESULT,
            TIMEOUT_RESULT,
            TIMEOUT_SEC,
            normalize_answer,
            question_event,
        )

        # ask_user's q1 is local to a run. Only the wire identity must
        # be unique across simultaneously parked turns on this socket.
        question_id = ("ask-" + uuid.uuid4().hex) if managed else str(question.get("id") or uuid.uuid4().hex)
        loop = asyncio.get_running_loop()
        future: asyncio.Future = loop.create_future()
        pending = getattr(self, "_pending_question_answers", None)
        if pending is None:
            pending = {}
            self._pending_question_answers = pending
        pending[question_id] = future
        managed_ids = getattr(self, "_managed_question_ids", None)
        if managed_ids is None:
            managed_ids = self._managed_question_ids = set()
        if managed:
            managed_ids.add(question_id)
        turn = _TURN_STATE_CTX.get()
        if turn is not None:
            turn.pending_questions.add(future)
        agent_id = turn.agent_id if turn is not None else getattr(self, "active_agent", None) or ""
        event = question_event(question, agent_id=agent_id)
        event["id"] = question_id
        if managed:
            event.update(managed=True, turn_id=turn.turn_id if turn else "")
        state = "cancelled"
        try:
            await self.emit_tool_event(event)
            answer = await asyncio.wait_for(future, timeout=TIMEOUT_SEC)
            if self._cancel_event().is_set():
                answer = INTERRUPTED_RESULT
            elif managed and answer is None:
                answer = CANCELLED_BY_USER
            else:
                state = "answered"
        except TimeoutError:
            answer = TIMEOUT_RESULT
            state = "timed_out"
        finally:
            pending.pop(question_id, None)
            managed_ids.discard(question_id)
            if turn is not None:
                turn.pending_questions.discard(future)
            if managed:
                await self.emit_tool_event({
                    "type": "question_settled", "id": question_id,
                    "state": state, "agent_id": agent_id,
                    "resume": not self._cancel_event().is_set(),
                    "turn_id": turn.turn_id if turn else "",
                })
        return normalize_answer(answer) or TIMEOUT_RESULT

    def _remote_ask_user_bridge(self, params: dict | None) -> Any:
        """The chat ask-user callback for a capable remote turn, else None."""
        if not isinstance(params, dict):
            return None
        remote_id = str(params.get("remote") or params.get("name") or "").strip()
        if not remote_id:
            return None
        from swarm.core.remote_harness import remote_ask_user_enabled

        if not remote_ask_user_enabled(remote_id):
            return None
        return self.elicit_user_question

    async def resolve_question_answer(self, payload: dict, *, cancel: bool = False) -> None:
        from swarm.core.ask_user import normalize_answer

        question_id = str(payload.get("id") or "")
        answer = normalize_answer(payload.get("answer"))
        pending = getattr(self, "_pending_question_answers", {}) or {}
        future = pending.get(question_id)
        if future is None or future.done():
            return
        managed = question_id in getattr(self, "_managed_question_ids", set())
        if cancel:
            if managed:
                future.set_result(None)
            return
        if managed and (not isinstance(payload.get("answer"), str) or not answer):
            return
        future.set_result(answer)

    async def resolve_tool_decision(self, payload: dict) -> None:
        approval_id = str(payload.get("id") or "")
        decision = str(payload.get("decision") or "deny")
        pending = getattr(self, "_pending_tool_decisions", {}) or {}
        future = pending.get(approval_id)
        if future is None or future.done():
            return
        future.set_result(decision)

    async def resolve_detach_tool(self, payload: dict) -> None:
        from swarm.core.background_jobs import get_job_manager
        from swarm.core.safety import channel_for_runtime

        seat_id = str(getattr(self, "active_agent", None) or getattr(self, "blueprint_id", None) or "")
        params = getattr(self, "params", None)
        channel = channel_for_runtime(blueprint_id=seat_id, params=params)
        if channel != "api":
            await self.send_system_message("Backgrounding tool calls is only supported for API provider agents.")
            return

        call_id = payload.get("id") or payload.get("tool_call_id")
        conv_id = str(getattr(self, "conversation_id", "") or "")
        manager = get_job_manager()
        from swarm.core.coordination import direct_scope
        from swarm.core.chat_store import OWNERLESS_USER_KEY

        owner = _task_session_owner(getattr(self, "user", None))
        if not owner or owner == OWNERLESS_USER_KEY or not conv_id or not seat_id:
            await self.send_system_message("This tool cannot be backgrounded in the current conversation.")
            return
        job = manager.detach(call_id_or_job_id=call_id, session_id=conv_id,
                             scope=direct_scope(owner, seat_id, conv_id))
        if job is None:
            await self.send_system_message("No eligible active tool could be backgrounded in this conversation.")
            return
        logger.info("Detached tool %s (job %s) to background", job.tool_name, job.job_id)

    async def send_error_message(self, contents_div_id, error_text):
        """Replace the streaming placeholder with an error partial.

        Transport-level errors (unknown blueprint, execution failure) are
        shown to the user but deliberately NOT appended to ``self.messages``
        so they never pollute the model context of later turns.
        """
        from swarm.core.cli_session_hop import redact_injection_text
        from swarm.core.reply_threads import clean_link
        from swarm.core.transcript_roles import append_event, utc_now_iso

        text = redact_injection_text(str(error_text))
        current = self._current_turn()
        link = clean_link(getattr(current, "response_link", {}))
        ts = utc_now_iso()
        # Rejected preflight sends have no accepted response identity. Show
        # them immediately without creating a phantom recorded conversation.
        if link.get("id") and contents_div_id == f"message-response-{link['id']}":
            events = getattr(self, "ui_events", None)
            if events is None:
                events = self.ui_events = []
            existing = next((event for event in events
                             if event.get("kind") == "transport_error"
                             and event.get("transport_event_id") == contents_div_id), None)
            if existing is None:
                append_event(self.messages, events, "status", text, kind="transport_error",
                             transport_event_id=contents_div_id, reply_link=link, ts=ts)
                await self._persist_completed_turn()
            else:
                text, ts = existing["content"], existing["ts"]
        error_html = render_to_string(
            "websocket_partials/final_system_message.html",
            {
                "contents_div_id": contents_div_id,
                "message": text,
                "response_error": True,
                "ts": ts,
                "link": link,
            },
        )
        await self.send(text_data=error_html)

    async def _maybe_run_default_sandbox_agent(
        self, client, model, model_messages, contents_div_id
    ):
        """REQ-863: when a sandbox provider is enabled, run the default chat
        turn through openai-agents so ``sandbox_run_*`` tools are callable.
        Returns the assistant text, or None to keep the completions stream.
        """
        try:
            from swarm.core.sandbox import sandbox_function_tools

            tools = sandbox_function_tools()
        except Exception:
            logger.debug("sandbox tools lookup failed", exc_info=True)
            return None
        if not tools:
            return None
        try:
            from agents import Agent, Runner
            from agents.models.openai_chatcompletions import OpenAIChatCompletionsModel
        except Exception:
            logger.debug("openai-agents unavailable for sandbox default chat", exc_info=True)
            return None
        user_text = ""
        for message in reversed(model_messages or []):
            if isinstance(message, dict) and message.get("role") == "user":
                user_text = str(message.get("content") or "")
                break
        if not user_text:
            return None
        try:
            model_instance = OpenAIChatCompletionsModel(model=model, openai_client=client)
            agent = Agent(
                name="Chat",
                model=model_instance,
                instructions=(
                    "You are a helpful assistant. Use sandbox tools when the user "
                    "asks you to run code, a shell command, or read/write files."
                ),
                tools=tools,
            )
            from swarm.core.operator_profile import apply_operator_profile_to_agent

            apply_operator_profile_to_agent(agent, model_messages)
            result = await Runner.run(agent, user_text)
            text = str(getattr(result, "final_output", result) or "")
        except Exception:
            logger.warning("sandbox-enabled default chat failed; falling back", exc_info=True)
            return None
        if not text:
            return None
        await self.send(text_data=_oob_append_html(contents_div_id, text))
        return text

    async def respond_with_default_model(self, contents_div_id):
        """Legacy reply path: server-configured model via LiteLLM/OpenAI env."""
        import swarm.consumers as _self_mod
        _cls = _self_mod.AsyncOpenAI
        if _cls is None:
            from openai import AsyncOpenAI as _cls
            _self_mod.AsyncOpenAI = _cls

        from swarm.core.llm_environment import openai_compat_env_configured
        from swarm.utils.env_utils import (
            get_chat_llm_model,
            get_llm_base_url,
            openai_client_kwargs,
        )

        generic_connection = openai_compat_env_configured()
        base_url = get_llm_base_url()
        client_kwargs = openai_client_kwargs()
        model = get_chat_llm_model()
        if not model:
            from swarm.core.llm_task_routing import (
                load_swarm_config,
                model_id_for_profile,
                resolve_chat_model,
            )

            config = load_swarm_config()
            route = resolve_chat_model(config)
            model = model_id_for_profile(route.profile, config)
            if route.warning:
                logger.warning("Default chat model: %s", route.warning)
        client = _cls(**client_kwargs)

        if base_url:
            logging.getLogger("openai.agents").setLevel(logging.CRITICAL)
            try:
                import openai.agents.tracing
                openai.agents.tracing.TracingClient = lambda *a, **kw: None
            except Exception:
                pass

        def _enforce_litellm_only(client):
            """Reject openai.com fallback when a custom LiteLLM gateway is configured."""
            expected = get_llm_base_url()
            if not expected:
                return
            actual = str(getattr(client, "base_url", "") or "")
            if not actual or "openai.com" in actual:
                import traceback
                raise RuntimeError(
                    "Attempted fallback to OpenAI API when custom base_url is set! "
                    f"base_url={actual!r} expected={expected!r}\n{traceback.format_stack()}"
                )

        if generic_connection:
            from httpx import URL

            # Match the API base after the SDK adds its trailing slash.
            expected = URL(client_kwargs["base_url"])
            sdk_base = expected
            if not expected.raw_path.endswith(b"/"):
                sdk_base = expected.copy_with(raw_path=expected.raw_path + b"/")
            actual = str(getattr(client, "base_url", "") or "")
            if actual not in (str(expected), str(sdk_base)):
                raise RuntimeError("The OpenAI-compatible client did not use the configured API base.")
        else:
            _enforce_litellm_only(client)

        from swarm.core.chat_cache_usage import CacheObservation

        full_message = ""
        cache_usage: CacheObservation | None = None

        def capture_cache_usage(observation: CacheObservation) -> None:
            nonlocal cache_usage
            conversation_id = getattr(self, "conversation_id", None)
            if conversation_id:
                cache_usage = {**observation, "conversation_id": conversation_id}

        try:
            compact_result = await _auto_compress_before_send(self, model_id=model)
            if compact_result is not None and compact_result.context and (
                compact_result.acted or getattr(compact_result, "strategy", "") == "cull"
            ):
                model_messages = compact_result.context
            else:
                model_messages = await _compacted_context(
                    self,
                    getattr(self, "conversation_id", ""),
                    self.messages,
                )
            model_messages = await _expand_model_messages(self, model_messages)
            model_messages = await _attach_operator_profile(self, model_messages)
            model_messages = await _attach_time_awareness(self, model_messages)
            sandbox_reply = await self._maybe_run_default_sandbox_agent(
                client, model, model_messages, contents_div_id
            )
            if sandbox_reply is not None:
                full_message = sandbox_reply
            else:
                # the stall-prone gateway route intermittently
                # never sends stream headers; degrade to non-stream (which
                # answers in <1s) instead of dying at the read deadline.
                from swarm.utils.llm_stream import stream_with_fallback

                async def _emit_chunk(text: str) -> None:
                    # same cooperative cancel as the blueprint path.
                    if self._cancel_event().is_set():
                        return
                    await self.send(text_data=_oob_append_html(contents_div_id, text))

                full_message = await stream_with_fallback(
                    client,
                    model=model,
                    messages=model_messages,
                    on_chunk=_emit_chunk,
                    allow_gateway_fallback=not generic_connection,
                    on_cache_usage=capture_cache_usage,
                    request_stream_usage=not base_url and not generic_connection,
                )
        except Exception as e:
            logger.error("Default-model chat stream failed: %s", e, exc_info=True)
            await self.send_error_message(
                contents_div_id,
                "Error: the default model failed while generating a reply. "
                "Check the server's LLM configuration (LITELLM_* / OPENAI_*).",
            )
            return

        from swarm.core.model_text import sanitize_model_text

        # default-model interrupt — no partial reply, no persistence.
        if self._cancel_event().is_set():
            await self.send_error_message(contents_div_id, "Interrupted.")
            return

        full_message = sanitize_model_text(full_message)
        if not full_message:
            await self.send_error_message(
                contents_div_id,
                "Error: the model returned no usable text (empty or tokenizer leftovers).",
            )
            return

        produced_by = normalize_id(
            getattr(self, "default_blueprint", None) or getattr(self, "active_agent", None)
        )
        # Producer and presenter are the same seat here -- this path answers from
        # the seat's own configured model and nothing hands off inside it -- but
        # they are resolved through their own helpers and the presenter is read
        # once, so the frame and the row cannot drift.
        presenter = current_presenter(produced_by)
        _record_turn(
            self,
            "assistant",
            full_message,
            ts=_message_ts(),
            produced_by=produced_by,
            speaker_agent_id=presenter,
            chat_cache_usage=cache_usage,
        )

        final_message = render_to_string(
            "websocket_partials/final_system_message.html",
            {
                "contents_div_id": contents_div_id,
                "message": full_message,
                "produced_by": produced_by,
                "speaker_agent_id": presenter,
            },
        )
        await client.close()
        await self.send(text_data=final_message)
        await self._persist_completed_turn()
        await self._emit_suggestions_if_enabled(None, reply_id=contents_div_id)






# slice 1 — module-level helpers moved verbatim to swarm.chat.helpers
# (patch-safe: the moved bodies resolve names through a late-bound
# swarm.consumers handle, so monkeypatch targets on this module keep
# landing; the binding defers to first use, avoiding a circular import).
from .chat import helpers as _chat_helpers  # noqa: E402

_apply_pending_api_hop = _chat_helpers._apply_pending_api_hop
_auto_compress_before_send = _chat_helpers._auto_compress_before_send
_compacted_context = _chat_helpers._compacted_context
_conversation_cache_key = _chat_helpers._conversation_cache_key
_credential_hint = _chat_helpers._credential_hint
_display_rows = _chat_helpers._display_rows
_expand_model_messages = _chat_helpers._expand_model_messages
_attach_operator_profile = _chat_helpers._attach_operator_profile
_attach_time_awareness = _chat_helpers._attach_time_awareness
def _resolve_usage_preflight_target(blueprint_id: str | None, params: dict | None) -> tuple[str, str]:
    """Derive ``(provider_id, kind)`` for #2769 usage pre-flight checks."""
    p = params if isinstance(params, dict) else {}
    for key, kind in (("provider", "api"), ("cli", "cli"), ("remote", "remote")):
        val = p.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip(), kind
    if isinstance(blueprint_id, str) and blueprint_id.strip():
        return blueprint_id.strip(), "api"
    return "default", "api"


_gate_provider_rate_limit = _chat_helpers._gate_provider_rate_limit
ProviderGateTimeout = _chat_helpers.ProviderGateTimeout
_chat_gate_wait_cap_s = _chat_helpers._chat_gate_wait_cap_s
_PROVIDER_GATE_CAP_ENV = _chat_helpers._PROVIDER_GATE_CAP_ENV
_DEFAULT_GATE_CAP_S = _chat_helpers._DEFAULT_GATE_CAP_S
_is_bootstrap_turn = _chat_helpers._is_bootstrap_turn
_load_agent_json = _chat_helpers._load_agent_json
_load_agent_record = _chat_helpers._load_agent_record
_message_ts = _chat_helpers._message_ts
_oob_append_html = _chat_helpers._oob_append_html
_rate_limit_status_html = _chat_helpers._rate_limit_status_html
_record_status = _chat_helpers._record_status
_record_turn = _chat_helpers._record_turn
# The turn-scoped presenter pointer. Re-exported beside ``_record_turn`` because
# ``stubs_mixin`` reaches the chat helpers through the late-bound ``R`` handle onto
# this module, and a helper only one of the two can see is a helper that silently
# does not exist.
_filter_no_action_line = _chat_helpers._filter_no_action_line
_install_speaker_pointer = _chat_helpers._install_speaker_pointer
_reset_speaker_pointer = _chat_helpers._reset_speaker_pointer
_save_agent_json = _chat_helpers._save_agent_json
_status_line_html = _chat_helpers._status_line_html
_user_key_for_hop = _chat_helpers._user_key_for_hop
