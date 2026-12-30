"""ADR-017 PR-3 — the SPA multiplex websocket contracts (REQ-925 / #1118).

Hermetic: WebsocketCommunicator drives the real mux against real headless
``DjangoChatConsumer`` workers. The reply boundary is stubbed at the same
seams ``tests/test_consumers.py`` uses (``render_to_string``, demo-mode
responder), so no test touches the network while the auth path (4401 /
preview user) and the frame-tagging transport are exercised for real.

Harness warning: asgiref's ``receive_output`` **cancels the application
task when its timeout expires** (it assumes a quiet app means a finished
one). Never drain with retry-until-timeout loops — read exactly the frames
the protocol owes you, or use ``receive_nothing()`` for quiet assertions.
"""

from __future__ import annotations

import asyncio
import json
import uuid
from types import SimpleNamespace
from unittest import mock

import pytest
from channels.db import database_sync_to_async
from channels.testing import WebsocketCommunicator
from django.contrib.auth.models import User

from swarm.consumers import SPA_HELLO_TYPE, WS_AUTH_REQUIRED_CODE, DjangoChatConsumer
from swarm.models import ChatConversation, ChatMessage
from swarm.spa_multiplex import (
    MAX_SESSIONS_PER_SOCKET,
    SpaMultiplexConsumer,
    SpaSession,
)


def _mux_communicator(user=None):
    communicator = WebsocketCommunicator(SpaMultiplexConsumer.as_asgi(), "/ws/spa/")
    communicator.scope["user"] = user
    communicator.scope["url_route"] = {"kwargs": {}}
    return communicator


async def _authorized_mux():
    # Unique username: database_sync_to_async runs on a separate connection,
    # so rows commit outside pytest-django's per-test transaction rollback.
    user = await database_sync_to_async(User.objects.create_user)(
        username=f"spa-mux-{uuid.uuid4().hex[:10]}", email="s@fixture-domain-1.test", password="pw"
    )
    return _mux_communicator(user)


async def _read(communicator, n, timeout=3.0):
    """Read exactly n socket events — never a drain-to-timeout loop."""
    out = []
    for _ in range(n):
        out.append(await communicator.receive_output(timeout=timeout))
    return out


async def _read_ack(communicator, conversation_id, max_events=3, timeout=3.0):
    """Read until the mux ack for ``conversation_id`` arrives (bounded).

    The worker's best-effort ``spa_hello`` may precede or follow the ack (or
    fail silently), so the ack's position isn't fixed; early-exit on the ack
    guarantees we never read past what the protocol owes us.
    """
    seen = []
    for _ in range(max_events):
        event = await communicator.receive_output(timeout=timeout)
        seen.extend(_parse([event]))
        if any(
            f.get("kind") == "spa.subscribed" and f.get("conversationId") == conversation_id
            for f in seen
        ):
            return seen
    raise AssertionError(f"no spa.subscribed ack for {conversation_id} within {seen}")


def _parse(events):
    frames = []
    for event in events:
        if event.get("type") != "websocket.send":
            continue
        try:
            frames.append(json.loads(event.get("text") or "{}"))
        except ValueError:
            continue
    return frames


def _spa_frames(events):
    return [f for f in _parse(events) if f.get("kind") == "spa.frame"]


def _tagged_types(events, conversation_id):
    return [
        (f.get("data") or {}).get("type")
        for f in _spa_frames(events)
        if f.get("conversationId") == conversation_id
    ]


async def _read_until_finished(communicator, conversation_ids, limit=48, timeout=5.0):
    """Collect events until every conversation's turn_finished arrived."""
    events, finished = [], set()
    while len(events) < limit and finished != set(conversation_ids):
        event = await communicator.receive_output(timeout=timeout)
        events.append(event)
        for frame in _parse([event]):
            if (
                frame.get("kind") == "spa.frame"
                and frame.get("conversationId") in conversation_ids
                and (frame.get("data") or {}).get("type") == "turn_finished"
            ):
                finished.add(frame["conversationId"])
    return events


@pytest.mark.django_db
class TestSpaMultiplexAuth:
    @pytest.mark.asyncio
    async def test_unauthenticated_socket_closed_4401(self, settings):
        settings.SWARM_ALLOW_ANONYMOUS = False
        communicator = _mux_communicator()
        connected, _ = await communicator.connect()
        assert connected
        event = await communicator.receive_output(timeout=1)
        assert event["type"] == "websocket.close"
        assert event["code"] == WS_AUTH_REQUIRED_CODE
        await communicator.disconnect()

    @pytest.mark.asyncio
    async def test_anonymous_allowed_gets_preview_session(self):
        communicator = _mux_communicator()
        with mock.patch("swarm.spa_multiplex.swarm_allow_anonymous", return_value=True):
            connected, _ = await communicator.connect()
            assert connected
            await communicator.send_to(
                json.dumps({"kind": "subscribe", "conversationId": "conv-anon"})
            )
            seen = await _read_ack(communicator, "conv-anon")
        # the session actually started: the mux acknowledged the subscription
        assert any(f.get("kind") == "spa.subscribed" for f in seen), seen
        await communicator.disconnect()


@pytest.mark.django_db
class TestSpaMultiplexProtocol:
    @pytest.mark.asyncio
    async def test_subscribe_ack_and_tagged_hello(self):
        communicator = await _authorized_mux()
        await communicator.connect()
        await communicator.send_to(
            json.dumps({"kind": "subscribe", "conversationId": "conv-1"})
        )
        seen = await _read_ack(communicator, "conv-1")
        assert any(
            f.get("kind") == "spa.subscribed" and f.get("conversationId") == "conv-1"
            for f in seen
        )
        await communicator.disconnect()

    @pytest.mark.asyncio
    async def test_missing_conversation_id_yields_spa_error(self):
        communicator = await _authorized_mux()
        await communicator.connect()
        await communicator.send_to(json.dumps({"kind": "subscribe"}))
        frames = _parse(await _read(communicator, 1))
        assert frames[0]["kind"] == "spa.error"
        await communicator.disconnect()

    @pytest.mark.asyncio
    async def test_unknown_kind_yields_spa_error(self):
        communicator = await _authorized_mux()
        await communicator.connect()
        await communicator.send_to(json.dumps({"kind": "wat", "conversationId": "conv-1"}))
        frames = _parse(await _read(communicator, 1))
        assert frames[0]["kind"] == "spa.error"
        assert "wat" in frames[0]["error"]
        await communicator.disconnect()

    @pytest.mark.asyncio
    async def test_subscription_cap_bounds_the_registry(self):
        """The cap stays a bound; it is enforced by reclaiming, not by refusing.

        #1786 changed *how* the cap is enforced, not *whether* it holds. This
        used to assert the (buggy) refusal of the 9th idle conversation; it now
        asserts the bound that refusal was standing in for — the registry never
        exceeds ``MAX_SESSIONS_PER_SOCKET`` — plus the reclaim that keeps the
        socket usable. ``test_cap_refused_gracefully_when_every_session_is_mid_turn``
        covers the other half: the cap still refuses when nothing is reclaimable.
        """
        communicator = await _authorized_mux()
        await communicator.connect()
        with _SessionSpy() as spy:
            for i in range(MAX_SESSIONS_PER_SOCKET):
                await communicator.send_to(
                    json.dumps({"kind": "subscribe", "conversationId": f"conv-{i}"})
                )
            # each subscribe owes exactly one mux ack (see _read_ack re: the
            # best-effort hello's unstable position)
            acks = []
            for i in range(MAX_SESSIONS_PER_SOCKET):
                seen = await _read_ack(communicator, f"conv-{i}")
                acks.extend(f for f in seen if f.get("kind") == "spa.subscribed")
            assert len(acks) == MAX_SESSIONS_PER_SOCKET
            assert spy.live == MAX_SESSIONS_PER_SOCKET

            await communicator.send_to(
                json.dumps({"kind": "subscribe", "conversationId": "conv-overflow"})
            )
            verdict = await _subscribe_outcome(communicator, "conv-overflow")
            assert verdict["kind"] == "spa.subscribed"
            assert verdict["conversationId"] == "conv-overflow"
            # the bound held across the overflow
            assert spy.live == MAX_SESSIONS_PER_SOCKET
            assert spy.created[0] in spy.disposed
        await communicator.disconnect()


async def _echo_responder(self, contents_div_id, message_text, params=None):
    """Stand-in for the demo responder: one HTML partial + REQ-171A-2 persist.

    The real ``respond_with_demo`` ends by calling
    ``_persist_completed_turn``; the stand-in must honour that contract or
    the store assertion below would be testing a responder that never
    existed.
    """
    await self.send(text_data=f"<div id='{contents_div_id}'>echo {message_text}</div>")
    await self._persist_completed_turn()


def _turn_patches():
    return (
        mock.patch("swarm.consumers.render_to_string", return_value="<div>partial</div>"),
        mock.patch("swarm.demo.is_demo_mode", return_value=True),
        mock.patch.object(DjangoChatConsumer, "respond_with_demo", _echo_responder),
    )


# `transaction=True` is REQUIRED here, not a style choice. This is an ASYNC
# class whose database work runs through channels' `database_sync_to_async`,
# which is a *separate connection* from the one pytest-django's plain
# `django_db` atomic block wraps -- `_authorized_mux` says so in its own
# comment. So the writes COMMIT FOR REAL and are never rolled back.
#
# The casualties are the transcript. Both tests in this class drive a real
# consumer turn through the real mux, so their `ChatMessage` rows were the
# durable ones, and they broke six tests in `tests/views/test_chat_jobs_api.py`
# that assert over an unfiltered `ChatMessage` table they create rows in and
# never clear:
#   test_lost_start_receipt_and_retry_have_one_canonical_input
#   test_reusing_key_with_changed_input_conflicts
#   test_wrong_conversation_or_seat_has_no_write[agent_id]
#   test_wrong_conversation_or_seat_has_no_write[conversation_id]
#   test_unsupported_work_is_rejected_before_canonical_write[approval]
#   test_unsupported_work_is_rejected_before_canonical_write[kind]
# Those six pass in isolation, so from there it read as an order-dependent
# flake in a file with no socket in it.
#
# `transaction=True` is the same remedy `tests/test_consumers.py` applies to
# its five async websocket tests, for the same reason, and it is preferred over
# the alternative -- narrowing the six victims' queries to their own
# conversation -- because that would leave the leak in place for the next
# unfiltered reader, which is how those tests were broken in the first place.
# It selects pytest-django's `TransactionTestCase` semantics: real commits plus
# a `flush`, so the rows are actually removed and the next test starts clean.
# The write stays visible to these tests, which is what the `acount()`
# assertion in the first one needs.
#
# `test_turns_leave_no_durable_transcript_behind` below is what keeps this
# marker load-bearing: a converted test is green either way, so only a later
# query over the table can tell containment from luck.
@pytest.mark.django_db(transaction=True)
class TestSpaMultiplexTurns:
    @pytest.mark.asyncio
    async def test_turn_streams_tagged_and_persists_conversation(self):
        communicator = await _authorized_mux()
        await communicator.connect()
        await communicator.send_to(
            json.dumps({"kind": "subscribe", "conversationId": "conv-turn"})
        )
        await _read_ack(communicator, "conv-turn")

        patches = _turn_patches()
        with patches[0], patches[1], patches[2]:
            await communicator.send_to(
                json.dumps(
                    {"kind": "chat.send", "conversationId": "conv-turn", "message": "hi"}
                )
            )
            events = await _read_until_finished(communicator, {"conv-turn"})

        tagged = _spa_frames(events)
        assert tagged, "expected tagged frames from the turn"
        for frame in tagged:
            assert frame["conversationId"] == "conv-turn"
        types = _tagged_types(events, "conv-turn")
        assert "turn_started" in types
        assert "turn_finished" in types
        # the responder's HTML partial rode through as a tagged text frame
        assert any(
            isinstance(f.get("data"), dict) and f["data"].get("text") and "hi" in f["data"]["text"]
            for f in tagged
        )
        # the worker is the real consumer: the turn landed in the store
        count = await ChatMessage.objects.filter(
            conversation__conversation_id="conv-turn"
        ).acount()
        assert count > 0
        await communicator.disconnect()

    @pytest.mark.asyncio
    async def test_two_conversations_interleave_on_one_socket(self):
        communicator = await _authorized_mux()
        await communicator.connect()
        for cid in ("conv-A", "conv-B"):
            await communicator.send_to(
                json.dumps({"kind": "subscribe", "conversationId": cid})
            )
        await _read(communicator, 4)  # 2× (hello frame + ack)

        patches = _turn_patches()
        with patches[0], patches[1], patches[2]:
            for cid, text in (("conv-A", "aa"), ("conv-B", "bb")):
                await communicator.send_to(
                    json.dumps({"kind": "chat.send", "conversationId": cid, "message": text})
                )
            events = await _read_until_finished(communicator, {"conv-A", "conv-B"})

        for cid, text in (("conv-A", "aa"), ("conv-B", "bb")):
            frames = [f for f in _spa_frames(events) if f["conversationId"] == cid]
            assert frames, f"no tagged frames for {cid}"
            types = _tagged_types(events, cid)
            assert "turn_started" in types and "turn_finished" in types
            assert any(
                (f.get("data") or {}).get("text") and text in str(f["data"].get("text"))
                for f in frames
            ), f"{cid} missing its own reply payload"
        await communicator.disconnect()


# The conversation ids are this class's own literals, so this is specific: it is
# not satisfied by a tree where the consumer stopped persisting, which is the
# other way an isolation guard can be vacuous.
# `test_turn_streams_tagged_and_persists_conversation` asserts its own rows with
# `acount()`, which closes that end.
@pytest.mark.django_db
def test_turns_leave_no_durable_transcript_behind():
    """A real behavioural assertion, not a marker check.

    Runs AFTER `TestSpaMultiplexTurns` in the same session and asks whether
    anything that class wrote is still in the database. Revert the marker to a
    plain `django_db` and these rows reappear and THIS fails -- the defect is
    named at its actual boundary rather than at a decorator. A converted test is
    green either way, so only a later query over the table can tell the
    difference; the same reason `tests/test_consumers.py` keeps
    `test_no_user_minted_by_this_file_survived` at its foot.
    """
    survived = list(
        ChatMessage.objects.filter(
            conversation__conversation_id__in=["conv-turn", "conv-A", "conv-B"]
        ).values_list("conversation__conversation_id", "sender")
    )
    assert survived == [], (
        "TestSpaMultiplexTurns committed ChatMessage rows that outlived it, and "
        f"they broke six tests in tests/views/test_chat_jobs_api.py: {survived!r}"
    )
    conversations = list(
        ChatConversation.objects.filter(
            conversation_id__in=["conv-turn", "conv-A", "conv-B"]
        ).values_list("conversation_id", flat=True)
    )
    assert conversations == [], (
        f"TestSpaMultiplexTurns committed ChatConversation rows that outlived "
        f"it: {conversations!r}"
    )


class TestSpaMultiplexElicitation:
    """A turn that pauses on an ask-user elicit must stay answerable.

    Regression: ``DjangoChatConsumer.receive`` awaits the whole turn, and an
    ask-user turn blocks on its elicit future until the client answers. When
    the mux awaited that turn inline, the ``question_answer`` frame was
    serialised behind it and only read after the elicit timed out, so the
    answer never landed and the remote/seat was never resumed (#221 /
    TrueForge ask-user).
    """

    class _BlockingTurnSession:
        """Fake session: a turn waits for an answer frame to release it."""

        def __init__(self):
            self.answer = None
            self.spawned: list[str] = []
            self.finished = asyncio.Event()
            self._answered = asyncio.Event()

        def spawn(self, text: str) -> None:
            self.spawned.append(text)
            task = asyncio.ensure_future(self.dispatch(text))
            task.add_done_callback(lambda _task: self.finished.set())

        async def dispatch(self, text: str) -> None:
            payload = json.loads(text)
            if payload.get("message"):
                await asyncio.wait_for(self._answered.wait(), timeout=2)
            elif payload.get("type") == "question_answer":
                self.answer = payload.get("answer")
                self._answered.set()

        async def dispose(self) -> None:
            pass

    @pytest.mark.asyncio
    async def test_answer_is_processed_while_turn_awaits_the_elicit(self):
        consumer = SpaMultiplexConsumer()
        consumer.scope = {"user": None}
        session = self._BlockingTurnSession()
        consumer.sessions = {"conv-ask": session}

        # The turn frame must return promptly (spawned), not block here on the
        # elicit future. Before the fix this call awaited the turn and timed
        # out, so the answer frame behind it was never read.
        await asyncio.wait_for(
            consumer.receive(
                json.dumps(
                    {
                        "kind": "chat.send",
                        "conversationId": "conv-ask",
                        "message": "hi",
                        "blueprint": "chatbot",
                    }
                )
            ),
            timeout=1,
        )
        assert session.spawned, "chat turn frame was not spawned"

        # The answer frame arrives while the turn is still awaiting it.
        await consumer.receive(
            json.dumps(
                {
                    "kind": "chat.send",
                    "conversationId": "conv-ask",
                    "type": "question_answer",
                    "id": "q-1",
                    "answer": "canary",
                }
            )
        )
        assert session.answer == "canary"
        # The spawned turn observed the answer and completed.
        await asyncio.wait_for(session.finished.wait(), timeout=2)


async def _subscribe_outcome(communicator, conversation_id, max_events=6, timeout=3.0):
    """Subscribe and return the mux's verdict for ``conversation_id``.

    Bounded read: the mux owes exactly one verdict frame per ``subscribe``
    (``spa.subscribed`` or ``spa.error``), but a worker's best-effort
    ``spa_hello`` may ride in front of it, so read until the verdict appears
    rather than a fixed number of events. Returns the verdict frame.
    """
    seen = []
    for _ in range(max_events):
        event = await communicator.receive_output(timeout=timeout)
        seen.extend(_parse([event]))
        for frame in seen:
            if frame.get("conversationId") != conversation_id:
                continue
            if frame.get("kind") in {"spa.subscribed", "spa.error"}:
                return frame
    raise AssertionError(f"no mux verdict for {conversation_id} within {seen}")


class _BusySession:
    """Stand-in :class:`SpaSession`.

    Same constructor signature and the attributes the mux reads
    (``idle`` / ``last_used`` / ``rejected_code``), so the mux's real
    ``_subscribe`` → ``_make_room`` → ``_create_session`` path runs against it
    without minting a real headless consumer. ``_dispatch_tasks`` non-empty
    stands for "a turn is in flight".
    """

    def __init__(self, mux, conversation_id, blueprint=None):
        self.mux = mux
        self.conversation_id = conversation_id
        self.blueprint = blueprint
        self.subscriptions = 0
        self.worker = object()
        self.rejected_code = None
        self.disposed = False
        self.last_used = 0
        self._release = asyncio.Event()
        self._dispatch_tasks = {asyncio.ensure_future(self._release.wait())}

    @property
    def idle(self) -> bool:
        return not self._dispatch_tasks

    async def ensure_worker(self):
        return self.worker

    async def dispose(self) -> None:
        self.disposed = True
        if self.mux is not None and self.mux.sessions.get(self.conversation_id) is self:
            self.mux.sessions.pop(self.conversation_id, None)
        for task in self._dispatch_tasks:
            task.cancel()

    def go_idle(self) -> None:
        self._dispatch_tasks = set()


class _SessionSpy:
    """Records every real :class:`SpaSession` the mux builds, and its disposal.

    A ``WebsocketCommunicator`` exposes no handle on the consumer instance, so
    the registry is observed from the outside: the sessions the mux actually
    created, and the ones it actually tore down. ``live`` is therefore the
    mux's real occupancy, not a re-derivation of it.
    """

    def __init__(self):
        self.created: list[SpaSession] = []
        self.disposed: list[SpaSession] = []
        self.peak_live = 0

    def __enter__(self):
        real_init = SpaSession.__init__
        real_dispose = SpaSession.dispose
        spy = self

        def init(self, *args, **kwargs):
            real_init(self, *args, **kwargs)
            spy.created.append(self)
            spy.peak_live = max(spy.peak_live, len(spy.created) - len(spy.disposed))

        async def dispose(self):
            if self not in spy.disposed:
                spy.disposed.append(self)
                spy.peak_live = max(spy.peak_live, len(spy.created) - len(spy.disposed))
            return await real_dispose(self)

        self._patches = [
            mock.patch.object(SpaSession, "__init__", init),
            mock.patch.object(SpaSession, "dispose", dispose),
        ]
        for patch in self._patches:
            patch.start()
        return self

    def __exit__(self, *exc):
        for patch in reversed(self._patches):
            patch.stop()
        return False

    @property
    def live(self) -> int:
        return len(self.created) - len(self.disposed)


@pytest.mark.django_db
class TestSpaMultiplexSessionCap:
    """#1786 — the per-socket session cap must bound the registry, not lock it.

    ``SpaMultiplexConsumer.sessions`` was a plain dict that only ever shrank on
    socket close, while ``MAX_SESSIONS_PER_SOCKET`` refused anything new once it
    was full. The SPA client deliberately never sends ``unsubscribe`` (sticky
    sessions, #1118), so after 8 distinct conversations the socket refused every
    later conversation for the life of the connection — a hard lockout only a
    full browser refresh cleared. The cap stays (each session is a whole
    headless ``DjangoChatConsumer``); what was missing is reclamation, so the
    bound is a rolling window rather than a one-way ratchet.
    """

    @pytest.mark.asyncio
    async def test_far_more_than_the_cap_keeps_registry_bounded_and_never_locks_out(self):
        communicator = await _authorized_mux()
        await communicator.connect()

        total = MAX_SESSIONS_PER_SOCKET * 4
        subscribed: list[str] = []
        refused: list[str] = []
        with _SessionSpy() as spy:
            for i in range(total):
                cid = f"conv-{i}"
                await communicator.send_to(
                    json.dumps({"kind": "subscribe", "conversationId": cid})
                )
                verdict = await _subscribe_outcome(communicator, cid)
                if verdict.get("kind") == "spa.subscribed":
                    subscribed.append(cid)
                else:
                    refused.append(f"{cid}: {verdict.get('error')}")
                # The bound holds after *every* subscribe, not just at the end.
                assert spy.live <= MAX_SESSIONS_PER_SOCKET, (
                    f"session registry leaked past the cap after {cid}: "
                    f"{spy.live} live"
                )

            assert not refused, f"the cap locked the socket out: {refused}"
            assert len(subscribed) == total
            # Reclamation really ran: sessions aged out instead of accumulating.
            assert len(spy.created) == total
            assert spy.disposed, "no session was ever reclaimed"
            # A rolling window: the oldest conversation aged out first.
            assert spy.created[0] in spy.disposed
        await communicator.disconnect()

    @pytest.mark.asyncio
    async def test_evicted_session_is_actually_disposed_not_just_dropped(self):
        """Eviction must release the headless worker, not leak it.

        Popping the dict entry while leaving the ``DjangoChatConsumer`` (and its
        turn tasks) alive is the same leak one level down.
        """
        consumer = SpaMultiplexConsumer()
        consumer.scope = {"user": None}
        original = {}
        for i in range(MAX_SESSIONS_PER_SOCKET):
            session = _BusySession(consumer, f"conv-{i}")
            session.go_idle()
            original[f"conv-{i}"] = session
        consumer.sessions = dict(original)

        # One more conversation than the cap, with every existing session idle.
        with mock.patch("swarm.spa_multiplex.SpaSession", _BusySession), mock.patch.object(
            consumer, "send", new=mock.AsyncMock()
        ) as send:
            await consumer._subscribe("conv-new")
        assert len(consumer.sessions) <= MAX_SESSIONS_PER_SOCKET
        assert "conv-new" in consumer.sessions
        evicted = [s for s in original.values() if s.disposed]
        assert len(evicted) == 1, "exactly the overflow one session must be disposed"
        assert send.await_count == 1  # only the subscribe ack rode out

    @pytest.mark.asyncio
    async def test_a_session_mid_turn_is_never_the_one_evicted(self):
        """Sticky background streaming (#1118) outranks recency.

        A session with a live dispatch task is streaming a turn for a
        conversation the client is still watching; reclaiming it would kill that
        turn. The least-recently-used *idle* session is taken instead.
        """
        consumer = SpaMultiplexConsumer()
        consumer.scope = {"user": None}
        busy = _BusySession(consumer, "conv-busy")  # a live turn
        idle = {}
        for i in range(MAX_SESSIONS_PER_SOCKET - 1):
            session = _BusySession(consumer, f"conv-{i}")
            session.go_idle()
            idle[f"conv-{i}"] = session
        consumer.sessions = {"conv-busy": busy, **idle}

        with mock.patch("swarm.spa_multiplex.SpaSession", _BusySession), mock.patch.object(
            consumer, "send", new=mock.AsyncMock()
        ):
            await consumer._subscribe("conv-new")

        assert "conv-busy" in consumer.sessions, "a mid-turn session was evicted"
        assert not busy.disposed
        assert "conv-new" in consumer.sessions
        assert len(consumer.sessions) <= MAX_SESSIONS_PER_SOCKET
        busy._release.set()

    @pytest.mark.asyncio
    async def test_cap_refused_gracefully_when_every_session_is_mid_turn(self):
        """The cap is a resource bound, not a suggestion.

        When nothing is reclaimable the mux still refuses — it must not evict a
        live turn to make room, and it must not grow past the bound either.
        """
        consumer = SpaMultiplexConsumer()
        consumer.scope = {"user": None}
        busy = {
            f"conv-{i}": _BusySession(consumer, f"conv-{i}")
            for i in range(MAX_SESSIONS_PER_SOCKET)
        }
        consumer.sessions = busy

        with mock.patch("swarm.spa_multiplex.SpaSession", _BusySession), mock.patch.object(
            consumer, "send", new=mock.AsyncMock()
        ) as send:
            await consumer._subscribe("conv-overflow")

        assert "conv-overflow" not in consumer.sessions
        assert len(consumer.sessions) == MAX_SESSIONS_PER_SOCKET
        assert not any(s.disposed for s in busy.values()), "a live turn was killed to make room"
        assert send.await_count == 1
        payload = json.loads(send.await_args.args[0])
        assert payload["kind"] == "spa.error"
        assert payload["conversationId"] == "conv-overflow"
        assert "too many" in payload["error"]
        for session in busy.values():
            session._release.set()

    @pytest.mark.asyncio
    async def test_disposed_session_leaves_the_registry(self):
        """``dispose`` unregisters, so a dropped session cannot hold a slot."""
        consumer = SpaMultiplexConsumer()
        consumer.scope = {"user": None}
        session = SpaSession(consumer, "conv-1")
        consumer.sessions = {"conv-1": session}

        # no worker was ever started, so dispose has nothing to tear down
        await session.dispose()
        assert consumer.sessions == {}


@pytest.mark.django_db
class TestSpaSessionDisposeCancels:
    """#1791 — disposing a session must cancel the worker's turn, not orphan it.

    ``SpaSession.dispose`` used to hard-``cancel()`` the turn tasks and only
    *then* call ``DjangoChatConsumer.disconnect``. Cancelling the task out from
    under the turn is the blunt instrument: nothing resolves the turn's parked
    futures, nothing closes the turn bookend, and the seat's state afterwards is
    whatever ``CancelledError`` happened to leave behind. The worker's own
    ``disconnect`` is the cooperative path (#1791) and it has to run *first* so
    the turn unwinds through ``_end_turn`` and releases the per-agent lock.
    """

    @staticmethod
    def _worker(conversation_id):
        user = mock.MagicMock()
        user.is_authenticated = True
        user.pk = 1
        worker = DjangoChatConsumer()
        worker.scope = {"user": user, "url_route": {"kwargs": {}}}
        # ``connect()`` is what sets these in production; this stand-in skips it.
        worker.user = user
        worker.channel_name = "spa-mux:test"
        worker.channel_layer = None
        worker.conversation_id = conversation_id
        worker.messages = []
        worker.ui_events = []
        worker.send = mock.AsyncMock()
        return worker

    @pytest.mark.asyncio
    async def test_dispose_stops_the_worker_turn_and_frees_the_seat(self):
        worker = self._worker("conv-d1")
        entered = asyncio.Event()
        cancelled_at = []

        async def responder(self, contents_div_id, message_text, params=None):
            entered.set()
            while not self._cancel_event().is_set():
                await asyncio.sleep(0.01)
            cancelled_at.append(self._cancel_event().is_set())

        mux = SimpleNamespace(sessions={})
        session = SpaSession(mux, "conv-d1")
        session.worker = worker
        mux.sessions["conv-d1"] = session

        with mock.patch("swarm.consumers.render_to_string", return_value="<div/>"), mock.patch(
            "swarm.demo.is_demo_mode", return_value=True
        ), mock.patch.object(DjangoChatConsumer, "respond_with_demo", responder), mock.patch.object(
            worker, "save_conversation", new=mock.AsyncMock()
        ), mock.patch.object(
            worker, "delete_conversation", new=mock.AsyncMock()
        ):
            turn = asyncio.ensure_future(
                worker.receive(json.dumps({"message": "hi", "blueprint": "jeeves"}))
            )
            session._dispatch_tasks.add(turn)
            await asyncio.wait_for(entered.wait(), timeout=2)
            assert worker.active_turns, "the worker turn never registered"

            await asyncio.wait_for(session.dispose(), timeout=2)

        # The turn stopped *because* the cancel reached it, and it unwound
        # normally rather than being torn down mid-await.
        assert cancelled_at == [True]
        assert not turn.cancelled(), "the turn was hard-cancelled instead of cancelled"
        assert worker.active_turns == {}, "a phantom turn survived the dispose"
        assert not worker._agent_lock("jeeves").locked(), (
            "the worker seat stayed locked after dispose; the next turn would queue"
        )
        assert session.worker is None
        assert not session._dispatch_tasks

    @pytest.mark.asyncio
    async def test_dispose_resolves_a_pending_tool_approval_on_the_worker(self):
        """The 300s approval must be resolved, not abandoned mid-await."""
        worker = self._worker("conv-d2")
        emitted = asyncio.Event()
        decisions: list[str] = []

        async def emit(payload):
            emitted.set()
            await worker.send(text_data=json.dumps(payload))

        async def run_turn():
            decisions.append(
                await worker.elicit_tool_approval("run_shell", {"cmd": "rm -rf /"})
            )

        mux = SimpleNamespace(sessions={})
        session = SpaSession(mux, "conv-d2")
        session.worker = worker
        mux.sessions["conv-d2"] = session

        with mock.patch.object(worker, "emit_tool_event", new=emit), mock.patch.object(
            worker, "save_conversation", new=mock.AsyncMock()
        ), mock.patch.object(worker, "delete_conversation", new=mock.AsyncMock()):
            approval = asyncio.ensure_future(run_turn())
            session._dispatch_tasks.add(approval)
            await asyncio.wait_for(emitted.wait(), timeout=2)
            assert worker._pending_tool_decisions

            await asyncio.wait_for(session.dispose(), timeout=2)

        assert not approval.cancelled(), "the approval was abandoned, not resolved"
        assert decisions == ["deny"], (
            f"a dead client must not hand the agent an allow; got {decisions!r}"
        )
        assert worker._pending_tool_decisions == {}



