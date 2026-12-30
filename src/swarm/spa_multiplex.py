"""ADR-017 PR-3 — the SPA multiplex websocket (REQ-925).

Today the SPA opens **one websocket per mounted chat**
(``/ws/ai-demo/<conversation_id>/``). Switching agents tears the old socket
down, so an in-flight turn on agent A stops streaming the moment the user
looks at agent B — and the ADR-017 turn bookends die with it.
That is the root cause of and the wall in front of concurrent
per-agent turns (ADR-017).

This module adds a **single multiplexed socket** for the whole SPA:

    ws(s)://<host>/ws/spa/

Client -> server frames (JSON):

    {"kind": "subscribe",   "conversationId": "<id>"}
    {"kind": "unsubscribe", "conversationId": "<id>"}
    {"kind": "chat.send",   "conversationId": "<id>", ...legacy frame fields}

Server -> client frames are the legacy consumer's frames **tagged** with the
conversation they belong to:

    {"kind": "spa.frame", "conversationId": "<id>", "data": <legacy frame>}

Lifecycle:

- ``subscribe`` binds the conversation to a **sticky session** — a headless
  :class:`~swarm.consumers.DjangoChatConsumer` whose ``base_send`` is
  redirected into the multiplex socket. The session outlives its
  subscriptions, so background turn output (including turn bookends) keeps
  flowing after an ``unsubscribe``; sessions are disposed when their socket
  closes. Cross-tab session adoption is ADR-017 PR-4 territory.
- ``chat.send`` drives the session's real ``websocket_receive`` handler, so
  per-conversation turn locks, transcripts, bookends and elicitations keep
  working unchanged — the worker *is* the real consumer.
- The legacy endpoint stays untouched — it is the per-socket escape hatch
  and keeps the Django-template HTMx UI working.

Herdr agent status deliberately does **not** ride this socket. It is a
strict per-conversation transport whose contract is that every frame is a reply
to something the client asked for; unsolicited seat status would interleave
frames nobody requested, and arming a *chat* socket on a page with no chat is
its own kind of lie. It has its own push-only socket instead —
see :mod:`swarm.herdr_status_ws` (``/ws/herdr-status/``).

Auth mirrors the legacy consumer: session cookie via ``AuthMiddlewareStack``;
anonymous sockets are allowed only when ``swarm_allow_anonymous`` says so,
and the mux closes them with 4401 otherwise.
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any, Dict, Optional
from urllib.parse import urlencode

from channels.generic.websocket import AsyncWebsocketConsumer

from swarm.consumers import DjangoChatConsumer, WS_AUTH_REQUIRED_CODE
from swarm.middleware import client_ip_from_scope, swarm_allow_anonymous

logger = logging.getLogger(__name__)

SPA_FRAME_TAG = "spa.frame"
MAX_SESSIONS_PER_SOCKET = 8
#: how long a disposed session waits for its turns to observe the
#: cooperative cancel before cancelling them outright. One scheduling pass is
#: enough for a turn to unwind through ``_end_turn``; this is a ceiling for the
#: wedged case, not a wait that normally elapses.
DISPOSE_GRACE_S = 1.0


class SpaSession:
    """One sticky per-conversation worker inside a multiplex socket."""

    def __init__(
        self,
        mux: "SpaMultiplexConsumer",
        conversation_id: str,
        blueprint: Optional[str] = None,
        extra_query: Optional[Dict[str, str]] = None,
    ) -> None:
        self.mux = mux
        self.conversation_id = conversation_id
        self.blueprint = blueprint
        self.extra_query: Dict[str, str] = dict(extra_query or {})
        self.subscriptions = 0
        self.worker: Optional[DjangoChatConsumer] = None
        self.lock = asyncio.Lock()
        # recency stamp for the mux's LRU reclaim. A plain int, bumped by
        # the mux on every frame that touches this conversation, so eviction
        # order never depends on wall-clock skew between sessions.
        self.last_used = 0
        # Turn dispatches run off the mux receive loop so control frames
        # (question_answer / tool_decision / cancel_turn) stay readable while
        # a turn awaits its own elicit future. See ``spawn``.
        self._dispatch_tasks: "set[asyncio.Task]" = set()
        # Set by the collector when the worker's connect() ends the
        # headless lifecycle (e.g. 4401 auth rejection).
        self.rejected_code: Optional[int] = None

    @property
    def idle(self) -> bool:
        """True when no turn is in flight on this session.

        a session with live dispatch tasks is streaming a turn the client
        is still watching, so it is never eviction-eligible — reclaiming it would
        kill that turn and break the sticky-session guarantee.
        """
        return not self._dispatch_tasks

    def _make_collector(self):
        """Return a ``base_send`` replacement that tags worker output.

        Every generic-consumer reply (``accept`` / ``send`` / ``close``)
        funnels through ``base_send`` — capturing it intercepts the whole
        outbound side of the legacy consumer without touching its code.
        """

        async def collector(event: Dict[str, Any]) -> None:
            kind = event.get("type")
            if kind == "websocket.send":
                text = event.get("text")
                try:
                    inner = json.loads(text) if isinstance(text, str) else {}
                except ValueError:
                    inner = {"text": text}
                await self.mux.tagged_send(self.conversation_id, inner)
            elif kind == "websocket.close":
                self.rejected_code = int(event.get("code") or 1000)
            # websocket.accept is meaningless headless — swallow it.

        return collector

    async def ensure_worker(self) -> DjangoChatConsumer:
        async with self.lock:
            if self.worker is not None:
                return self.worker
            worker = DjangoChatConsumer({})
            worker.channel_name = f"spa-mux:{id(self)}"
            worker.channel_layer = None
            worker.scope = dict(self.mux.scope)
            worker.scope["url_route"] = {"kwargs": {"conversation_id": self.conversation_id}}
            worker.scope["spa_headless"] = True
            query_params: Dict[str, str] = {}
            if self.blueprint:
                query_params["blueprint"] = str(self.blueprint)
            for key, val in self.extra_query.items():
                if val is not None and str(val).strip():
                    query_params[key] = str(val).strip()
            if query_params:
                worker.scope["query_string"] = urlencode(query_params).encode("ascii")
            worker.base_send = self._make_collector()  # type: ignore[method-assign]
            self.worker = worker
            try:
                await worker.connect()
            except Exception:
                logger.exception(
                    "spa session %s worker connect failed", self.conversation_id
                )
                self.worker = None
                raise
            if self.rejected_code is not None:
                # Worker refused (auth). Surface as an error frame; caller
                # drops the session.
                await self.mux.send(
                    json.dumps(
                        {
                            "kind": "spa.error",
                            "conversationId": self.conversation_id,
                            "error": "session rejected",
                            "code": self.rejected_code,
                        }
                    )
                )
            return worker

    async def dispatch(self, text: str) -> None:
        worker = self.worker
        if worker is None:
            worker = await self.ensure_worker()
            if worker is None or self.rejected_code is not None:
                await self.mux._send_error("session is unavailable", self.conversation_id)
                return
        try:
            await worker.websocket_receive({"type": "websocket.receive", "text": text})
        except Exception:
            logger.exception(
                "spa session %s failed to handle frame; disposing", self.conversation_id
            )
            await self.mux._send_error("session failed to handle frame", self.conversation_id)
            await self.dispose()

    def spawn(self, text: str) -> None:
        """Dispatch a chat turn without blocking the mux receive loop.

        ``DjangoChatConsumer.receive`` awaits the whole turn, and a turn
        pauses on its own elicit future (``ask_user`` / tool approval) until
        the client answers. Awaiting that inline here serialised every later
        frame behind the turn, so the ``question_answer`` was only read after
        the elicitation had already timed out — the answer never resumed the
        run (TrueForge ask-user). Running the turn as a task lets the
        mux keep reading; the worker still serialises real turns on its own
        per-agent lock, and the answering frame is handled inline (it returns
        immediately).
        """
        task = asyncio.ensure_future(self.dispatch(text))
        self._dispatch_tasks.add(task)
        task.add_done_callback(self._dispatch_tasks.discard)

    async def dispose(self) -> None:
        # unregister first, so a disposed session can never hold a slot
        # in the mux's registry. ``pop`` is identity-checked: an eviction and a
        # re-subscribe for the same id may race, and only the instance that is
        # actually in the registry may remove itself.
        if self.mux.sessions.get(self.conversation_id) is self:
            self.mux.sessions.pop(self.conversation_id, None)
        async with self.lock:
            worker, self.worker = self.worker, None
            tasks, self._dispatch_tasks = self._dispatch_tasks, set()
        current = asyncio.current_task()
        others = [t for t in tasks if t is not current]

        # cooperative cancel FIRST, hard cancel as the backstop.
        #
        # The worker's ``disconnect`` is the real cancellation path: it sets each
        # running turn's cancel event and resolves the futures the turn is
        # parked on (a gated tool approval would otherwise wait out its full 300s
        # timeout while holding the per-agent lock). Cancelling the dispatch
        # tasks first tore the turn down mid-``await`` instead, so nothing
        # resolved those futures, the turn bookend never closed, and the seat's
        # state afterwards was whatever ``CancelledError`` happened to leave.
        if worker is not None:
            try:
                await worker.disconnect(1001)
            except Exception:
                logger.exception("spa session %s dispose failed", self.conversation_id)

        # A turn that observes the cancel unwinds through ``_end_turn`` and
        # releases its lock on its next scheduling pass, so give it one. Anything
        # still running afterwards is wedged in something non-interruptible (a
        # live HTTP read, say) and is not coming back on its own.
        if others:
            _, still_running = await asyncio.wait(others, timeout=DISPOSE_GRACE_S)
            for task in still_running:
                task.cancel()
            if still_running:
                await asyncio.gather(*still_running, return_exceptions=True)


class SpaMultiplexConsumer(AsyncWebsocketConsumer):
    """Whole-SPA socket; every frame tagged with its conversation."""

    async def connect(self) -> None:
        self.user = self.scope.get("user")
        self.sessions: Dict[str, SpaSession] = {}
        self._recency = 0
        self._auth_rejected = False
        await self.accept()

        authenticated = bool(getattr(self.user, "is_authenticated", False))
        if not authenticated:
            if swarm_allow_anonymous(client_ip_from_scope(self.scope)):
                from channels.db import database_sync_to_async

                from swarm.consumers import get_or_create_preview_user

                try:
                    self.user = await database_sync_to_async(get_or_create_preview_user)()
                    self.scope["user"] = self.user
                except Exception:
                    logger.exception("mux preview user mint failed; closing with 4401")
                    self._auth_rejected = True
                    await self.close(code=WS_AUTH_REQUIRED_CODE, reason="authentication required")
            else:
                self._auth_rejected = True
                await self.close(code=WS_AUTH_REQUIRED_CODE, reason="authentication required")

    async def disconnect(self, close_code: int) -> None:
        for session in list(getattr(self, "sessions", {}).values()):
            await session.dispose()
        self.sessions = {}

    async def receive(self, text_data: Optional[str] = None, bytes_data=None) -> None:
        if getattr(self, "_auth_rejected", False):
            return
        try:
            frame = json.loads(text_data or "{}")
        except (TypeError, ValueError):
            await self._send_error("frame is not valid JSON")
            return
        if not isinstance(frame, dict):
            await self._send_error("frame must be a JSON object")
            return
        kind = frame.get("kind")
        conversation_id = str(frame.get("conversationId") or "").strip()
        if not conversation_id:
            await self._send_error("frame missing conversationId")
            return

        extra_query: Dict[str, str] = {}
        for qkey in ("session", "target"):
            qval = frame.get(qkey)
            if isinstance(qval, str) and qval.strip():
                extra_query[qkey] = qval.strip()

        if kind == "subscribe":
            await self._subscribe(conversation_id, frame.get("blueprint"), extra_query or None)
        elif kind == "unsubscribe":
            session = self.sessions.get(conversation_id)
            if session is not None:
                # Sticky: keep the worker alive at zero subscriptions so
                # background turns keep streaming. It stays reclaimable
                # — ``last_used`` is not bumped, so the LRU passes over it first
                # once the cap is reached. Disposal happens when the socket
                # closes or the session is evicted.
                session.subscriptions = max(0, session.subscriptions - 1)
        elif kind == "chat.send":
            session = self.sessions.get(conversation_id)
            if session is None:
                # Implicit sticky subscribe — a turn addressed to an unknown
                # conversation spins its session up rather than erroring.
                session = await self._create_session(
                    conversation_id, frame.get("blueprint"), extra_query or None
                )
                if session is None:
                    return
            else:
                self._touch(session)
                if hasattr(session, "ensure_worker"):
                    await session.ensure_worker()
            text = json.dumps(frame)
            if isinstance(frame.get("message"), str):
                # A chat turn may await its own elicit future (ask_user / tool
                # approval) until the client answers. Never await it inline:
                # that blocked this socket's frame loop, so the answer frame
                # behind it was not read until the elicit had timed out and
                # the remote was never resumed (TrueForge ask-user).
                session.spawn(text)
            else:
                await session.dispatch(text)
        else:
            await self._send_error(f"unknown frame kind: {kind!r}", conversation_id)

    def _touch(self, session: SpaSession) -> None:
        """Stamp ``session`` as the most recently used one on this socket."""
        # ``getattr`` default: tests (and any headless construction that skips
        # ``connect``) set ``sessions`` directly, matching how ``disconnect``
        # already reads them defensively.
        self._recency = int(getattr(self, "_recency", 0)) + 1
        session.last_used = self._recency

    def _reclaimable(self) -> Optional[SpaSession]:
        """The least-recently-used session safe to evict, or ``None``.

        a session with a live dispatch task is mid-turn, and the client
        is watching it, so it is off limits. Everything else is ranked by
        ``last_used`` — the SPA client never sends ``unsubscribe``
        (``lib/spaSocket.ts``), so ``subscriptions`` never falls to zero and
        cannot be the reclaim signal.
        """
        idle = [s for s in self.sessions.values() if s.idle]
        if not idle:
            return None
        return min(idle, key=lambda s: s.last_used)

    async def _make_room(self, conversation_id: str) -> bool:
        """Ensure a slot exists for ``conversation_id``. True when it does.

        Evicts the least-recently-used idle session (full ``dispose``: worker
        disconnected, turn tasks cancelled, registry entry dropped). When every
        session is mid-turn there is nothing safe to take and the caller must
        refuse — the cap bounds real resources, so it is never simply raised.
        """
        if conversation_id in self.sessions:
            return True
        if len(self.sessions) < MAX_SESSIONS_PER_SOCKET:
            return True
        victim = self._reclaimable()
        if victim is None:
            return False
        logger.info(
            "spa mux at session cap (%d); reclaiming idle conversation %s for %s",
            MAX_SESSIONS_PER_SOCKET,
            victim.conversation_id,
            conversation_id,
        )
        await victim.dispose()
        return len(self.sessions) < MAX_SESSIONS_PER_SOCKET

    async def _subscribe(
        self,
        conversation_id: str,
        blueprint: Optional[str] = None,
        extra_query: Optional[Dict[str, str]] = None,
    ) -> None:
        if not await self._make_room(conversation_id):
            await self._send_error("too many concurrent subscriptions", conversation_id)
            return
        session = self.sessions.get(conversation_id)
        if session is None:
            session = await self._create_session(conversation_id, blueprint, extra_query)
            if session is None:
                return
        else:
            self._touch(session)
            if hasattr(session, "ensure_worker"):
                await session.ensure_worker()
        session.subscriptions += 1
        await self.send(
            json.dumps({"kind": "spa.subscribed", "conversationId": conversation_id})
        )

    async def _create_session(
        self,
        conversation_id: str,
        blueprint: Optional[str] = None,
        extra_query: Optional[Dict[str, str]] = None,
    ) -> Optional[SpaSession]:
        if not await self._make_room(conversation_id):
            await self._send_error("too many concurrent subscriptions", conversation_id)
            return None
        existing = self.sessions.get(conversation_id)
        if existing is not None:
            self._touch(existing)
            if hasattr(existing, "ensure_worker"):
                await existing.ensure_worker()
            return existing
        session = SpaSession(self, conversation_id, blueprint)
        if extra_query:
            session.extra_query = dict(extra_query)
        self.sessions[conversation_id] = session
        self._touch(session)
        try:
            await session.ensure_worker()
        except Exception:
            if self.sessions.get(conversation_id) is session:
                self.sessions.pop(conversation_id, None)
            await self._send_error("session failed to start", conversation_id)
            return None
        if session.rejected_code is not None:
            if self.sessions.get(conversation_id) is session:
                self.sessions.pop(conversation_id, None)
            await session.dispose()
            return None
        return session

    async def tagged_send(self, conversation_id: str, inner: Dict[str, Any]) -> None:
        await self.send(
            json.dumps({"kind": SPA_FRAME_TAG, "conversationId": conversation_id, "data": inner})
        )

    async def _send_error(self, message: str, conversation_id: str = "") -> None:
        await self.send(
            json.dumps({"kind": "spa.error", "error": message, "conversationId": conversation_id})
        )
