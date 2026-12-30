"""A task session is a conversation; only a turn makes it "running".

``GET /v1/agents/<agent_id>/sessions/`` reports ``status="running"`` for a
conversation that ``core/session_policy.list_active_task_sessions`` holds a
registration for. ``A-052`` narrowed that claim to "every on-mode task
allocated by this process" and named the remaining gap rather than hiding it:

    ``_ACTIVE`` has no deregistration seam anywhere in the tree
    (``register_active_session`` appends; ``clear_active_sessions`` is the
    test helper), so an on-mode allocated task keeps claiming ``running``
    until the process restarts.

This file closes that gap. Three properties, each red against ``42d39a4eb``
before the change:

1. **Allocating is not running.** ``allocate_task_session`` — the single
   chokepoint behind ``POST /v1/agents/<id>/task-session/``, the websocket's
   on-mode mint and every handoff allocation — registered the conversation it
   minted. Nothing ever released it, so merely *opening* an on-mode seat (the
   socket's ``fetch_conversation`` mints on connect) produced a thread that
   claimed to be running until the process restarted, and the picker sorts
   running rows first.

2. **A live turn is the evidence, and it gives the registration back.**
   The websocket chat turn registers the conversation it is about to run on
   and releases it in the same ``finally`` that closes the turn's bookends,
   so the row is ``running`` for exactly the turn's duration — including when
   the turn raises.

3. **Two turns on one conversation cannot release each other.** ADR-017 PR-1
   lets two *different* member turns of the same seat interleave
   (``lock_key`` is ``"<agent>#<member>"``), and both can carry the same
   ``conversation_id``. The bucket therefore counts live turns per
   conversation rather than deduplicating ids, so the first ``release`` only
   drops the count.

``list_active_task_sessions`` keeps its contract — a list of conversation ids
for one ``(user_key, agent_id)``, empty when nothing is live — so the two
readers that union it (``views/agent_settings_api.py``,
``views/chat_persist_views.py``) are unchanged.

``A-062`` adds the second turn this file now covers. A-059 registered the
websocket chat turn and named the condition that would invalidate its single
owner — "a turn that runs without passing through the websocket chat-turn
frame, a durable-job dispatch say". ``core/chat_jobs.run_job`` is exactly that,
so sections 5 and 6 below are the restoration of A-059's lost 14th case and the
durable-job property that closed its own open question.
"""

# ruff: noqa: F811
# ``consumer`` is a pytest fixture imported into this module, and every turn test
# takes it as a parameter of the same name. That is how pytest resolves it; the
# "redefinition" ruff reports is the fixture contract, not a bug. Aliasing the
# import instead makes pytest fail with "fixture 'consumer' not found", which is
# what happened here before this directive replaced the alias.

from __future__ import annotations

import asyncio
import inspect
import threading
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone

from swarm.core import agent_settings as settings_store
from swarm.core import chat_jobs
from swarm.core import chat_store
from swarm.core import session_policy as policy
from swarm.models import ChatConversation, ChatJob, ChatMessage
from tests.test_consumers import consumer, mock_scope, mock_user  # noqa: F401

pytestmark = pytest.mark.django_db


@pytest.fixture(autouse=True)
def _isolate(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chats"))
    monkeypatch.setenv(
        "SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json")
    )
    settings_store.reset_agent_settings_cache()
    policy.clear_active_sessions()
    yield
    settings_store.reset_agent_settings_cache()
    policy.clear_active_sessions()


def _on_mode(agent: str) -> None:
    settings_store.update_settings(agent, {"new_chat_per_task": True})


def _user(db, name="liveness-op"):
    return get_user_model().objects.create_user(username=name, password="pw")


# ---------------------------------------------------------------------------
# 1. Allocating a task session is not a running turn
# ---------------------------------------------------------------------------


def test_allocating_an_on_mode_session_does_not_claim_a_live_turn():
    """The mint must not be the liveness evidence.

    ``allocate_task_session`` is reached by three unrelated callers: the
    operator's "New session" button, the websocket's on-mode mint at connect,
    and every ``as_tool`` / cross-team handoff allocation for a *target* seat
    whose turn has not been dispatched yet. None of them is a turn.
    """
    _on_mode("worker")
    user = SimpleNamespace(pk=7)

    session = policy.allocate_task_session(user, "worker", task_id="one")

    assert session.conversation_id
    assert policy.list_active_task_sessions("u7", "worker") == []


def test_the_read_path_mint_does_not_claim_a_live_turn():
    """Opening an on-mode seat mints a thread; opening is not activity."""
    _on_mode("worker")
    user = SimpleNamespace(pk=7)

    minted = policy.resolve_on_mode_conversation(user, "worker", "")

    assert minted is not None
    assert policy.list_active_task_sessions("u7", "worker") == []


def test_a_second_allocate_does_not_manufacture_a_registration():
    """Two mints in one process still leave the seat with no live turn."""
    _on_mode("worker")
    user = SimpleNamespace(pk=7)

    first = policy.allocate_task_session(user, "worker", task_id="one")
    second = policy.allocate_task_session(user, "worker", task_id="two")

    assert first.conversation_id != second.conversation_id
    assert policy.list_active_task_sessions("u7", "worker") == []


# ---------------------------------------------------------------------------
# 2. The turn is the evidence, and it releases
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_live_turn_registers_its_conversation(consumer, monkeypatch):
    """For the duration of the turn, the seat's thread is ``running``."""
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    consumer.messages = []
    consumer.conversation_id = "test-conv-123"
    consumer.default_blueprint = "jeeves"

    seen: dict[str, list[str]] = {}

    async def fake_body(text_data_json, message_text, blueprint_id, params):
        seen["during"] = policy.list_active_task_sessions("u1", "jeeves")

    with (
        patch.object(consumer, "_run_chat_turn_body", new=fake_body),
        patch.object(consumer, "send", new_callable=AsyncMock),
    ):
            await consumer._run_serialised_chat_turn({"blueprint": "jeeves"}, "hello")

    assert seen["during"] == ["test-conv-123"]


@pytest.mark.asyncio
async def test_a_finished_turn_gives_the_registration_back(consumer, monkeypatch):
    """After the turn, the thread is not running again — that is the defect."""
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    consumer.messages = []
    consumer.conversation_id = "test-conv-123"
    consumer.default_blueprint = "jeeves"

    async def fake_body(text_data_json, message_text, blueprint_id, params):
        return None

    with (
        patch.object(consumer, "_run_chat_turn_body", new=fake_body),
        patch.object(consumer, "send", new_callable=AsyncMock),
    ):
            await consumer._run_serialised_chat_turn({"blueprint": "jeeves"}, "hello")

    assert policy.list_active_task_sessions("u1", "jeeves") == []


@pytest.mark.asyncio
async def test_a_turn_that_raises_still_gives_the_registration_back(
    consumer, monkeypatch
):
    """The release is in a ``finally``: a failed turn is not a live turn."""
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    consumer.messages = []
    consumer.conversation_id = "test-conv-123"
    consumer.default_blueprint = "jeeves"

    async def boom(text_data_json, message_text, blueprint_id, params):
        raise RuntimeError("provider is unusable")

    with (
        patch.object(consumer, "_run_chat_turn_body", new=boom),
        patch.object(consumer, "send", new_callable=AsyncMock),
    ):
            with pytest.raises(RuntimeError):
                await consumer._run_serialised_chat_turn(
                    {"blueprint": "jeeves"}, "hello"
                )

    assert policy.list_active_task_sessions("u1", "jeeves") == []


@pytest.mark.asyncio
async def test_a_turn_registers_under_the_resolved_seat_not_a_member_lock(
    consumer, monkeypatch
):
    """``lock_key`` may be ``"<agent>#<member>"``; the seat id is the reader's key.

    ``views/agent_settings_api.py`` and ``views/chat_persist_views.py`` look the
    registration up by the seat id the SPA asked for. A member-targeted team
    send takes a per-member lock, so registering under that lock key would make
    the running row invisible — the same silent-false defect in the other
    direction.
    """
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    consumer.messages = []
    consumer.conversation_id = "test-conv-123"
    consumer.default_blueprint = "jeeves"

    seen: dict[str, list[str]] = {}

    async def fake_body(text_data_json, message_text, blueprint_id, params):
        seen["seat"] = policy.list_active_task_sessions("u1", "jeeves")
        seen["member_lock"] = policy.list_active_task_sessions("u1", "jeeves#beta")

    with (
        patch.object(consumer, "_run_chat_turn_body", new=fake_body),
        patch.object(consumer, "send", new_callable=AsyncMock),
    ):
            await consumer._run_serialised_chat_turn(
                {"blueprint": "jeeves", "params": {"team": "squad", "target": "beta"}},
                "hello",
            )

    assert seen["seat"] == ["test-conv-123"]
    assert seen["member_lock"] == []


@pytest.mark.asyncio
async def test_a_turn_with_no_conversation_registers_nothing(
    consumer, monkeypatch
):
    """No conversation id means no claim; an empty id is not a row.

    The guard that decides this is ``register_active_session``'s own — the
    consumer's ``live`` check is belt-and-braces on top of it — so both are
    asserted. Dropping either one must be caught here, not in production.
    """
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    consumer.messages = []
    consumer.conversation_id = ""
    consumer.default_blueprint = "jeeves"

    async def fake_body(text_data_json, message_text, blueprint_id, params):
        return None

    with (
        patch.object(consumer, "_run_chat_turn_body", new=fake_body),
        patch.object(consumer, "send", new_callable=AsyncMock),
    ):
            await consumer._run_serialised_chat_turn({"blueprint": "jeeves"}, "hello")

    assert policy.list_active_task_sessions("u1", "jeeves") == []

    # The registry itself refuses an absent or blank conversation id.
    policy.register_active_session("u1", "jeeves", "")
    policy.register_active_session("u1", "jeeves", "   ")
    policy.register_active_session("u1", "jeeves", None)
    assert policy.list_active_task_sessions("u1", "jeeves") == []
    assert list(policy._ACTIVE) == []


# ---------------------------------------------------------------------------
# 3. The release is counted, and it is safe when it has nothing to release
# ---------------------------------------------------------------------------


def test_two_live_turns_on_one_conversation_do_not_release_each_other():
    """Two interleaved member turns share a conversation id; counts, not a set."""
    policy.register_active_session("u1", "jeeves", "conv-a")
    policy.register_active_session("u1", "jeeves", "conv-a")

    assert policy.release_active_session("u1", "jeeves", "conv-a") is False
    assert policy.list_active_task_sessions("u1", "jeeves") == ["conv-a"]

    assert policy.release_active_session("u1", "jeeves", "conv-a") is True
    assert policy.list_active_task_sessions("u1", "jeeves") == []


def test_releasing_a_registration_that_is_not_there_changes_nothing():
    """Release is idempotent and never touches a live turn's registration."""
    policy.register_active_session("u1", "jeeves", "conv-live")

    assert policy.release_active_session("u1", "jeeves", "conv-other") is False
    assert policy.release_active_session("u2", "jeeves", "conv-live") is False
    assert policy.release_active_session("u1", "other-seat", "conv-live") is False
    assert policy.release_active_session("u1", "jeeves", "") is False

    assert policy.list_active_task_sessions("u1", "jeeves") == ["conv-live"]


def test_the_empty_bucket_does_not_survive_a_release():
    """``_ACTIVE`` grows without bound today; an emptied key is dropped."""
    policy.register_active_session("u1", "jeeves", "conv-a")
    policy.release_active_session("u1", "jeeves", "conv-a")

    assert list(policy._ACTIVE) == []
    assert policy.list_active_task_sessions("u1", "jeeves") == []


# ---------------------------------------------------------------------------
# 4. The user-visible property, through the endpoint that shows it
# ---------------------------------------------------------------------------


def test_opening_an_on_mode_seat_does_not_pin_its_thread_running(
    api_client, db
):
    """The picker hides a freshly minted on-mode thread before the first real turn.

    This is the symptom ``A-052`` recorded and could not close: the mint in
    ``resolve_on_mode_conversation`` registered the thread, so a thread with no
    turn behind it sorted above the operator's real history as ``running``.
    """
    user = _user(db, "liveness-api")
    api_client.force_authenticate(user=user)
    _on_mode("codey")
    uk = chat_store.user_key_for(user)

    minted = policy.resolve_on_mode_conversation(user, "codey", "")
    assert minted is not None
    thread_id = minted.conversation_id

    body = api_client.get("/v1/agents/codey/sessions/").json()
    assert body["object"] == "agent_session_list"
    rows = {row["id"]: row["status"] for row in body["sessions"]}
    assert thread_id not in rows
    assert ChatConversation.objects.filter(pk=thread_id, student=user).exists()
    assert all(value == "finished" for value in rows.values())
    assert policy.list_active_task_sessions(uk, "codey") == []


def test_only_a_live_turn_marks_its_own_thread_running(api_client, db):
    """The endpoint still reports ``running`` for the turn that is running."""
    user = _user(db, "liveness-live")
    api_client.force_authenticate(user=user)
    _on_mode("codey")
    uk = chat_store.user_key_for(user)

    minted = policy.resolve_on_mode_conversation(user, "codey", "")
    assert minted is not None
    thread_id = minted.conversation_id

    ChatConversation.objects.get_or_create(pk=thread_id, defaults={"student": user, "agent_id": "codey"})
    ChatMessage.objects.create(conversation_id=thread_id, sender="user", content="Start the work")
    policy.register_active_session(uk, "codey", thread_id)
    body = api_client.get("/v1/agents/codey/sessions/").json()
    rows = {row["id"]: row["status"] for row in body["sessions"]}
    assert rows.get(thread_id) == "running"

    policy.release_active_session(uk, "codey", thread_id)
    body = api_client.get("/v1/agents/codey/sessions/").json()
    rows = {row["id"]: row["status"] for row in body["sessions"]}
    assert rows.get(thread_id) == "finished"


# ---------------------------------------------------------------------------
# 5. The class under test is the production consumer
# ---------------------------------------------------------------------------


def test_the_consumer_class_is_the_one_under_test(consumer):
    """The fixture must be the production consumer class, or section 2 proves nothing.

    Every test in section 2 drives ``consumer._run_serialised_chat_turn``. If the
    fixture stopped building ``swarm.consumers.DjangoChatConsumer`` -- a stub, a
    renamed class, a method moved onto a mixin the fixture no longer mixes in --
    those five tests would keep passing while measuring something that is not in
    this tree. A-059 recorded losing this case; it is restored here.
    """
    from swarm.consumers import DjangoChatConsumer

    assert isinstance(consumer, DjangoChatConsumer)
    assert consumer._run_serialised_chat_turn.__func__ is (
        DjangoChatConsumer._run_serialised_chat_turn
    )
    assert inspect.iscoroutinefunction(DjangoChatConsumer._run_serialised_chat_turn)


# ---------------------------------------------------------------------------
# 6. A durable background job is a turn too, so it registers like one
# ---------------------------------------------------------------------------


def _seed_durable_job(user, agent="api_agent", thread="job-thread", model=None):
    """A queued durable job on a real conversation, the way start_job writes it."""
    chat = ChatConversation.objects.create(
        conversation_id=thread, student=user, agent_id=agent,
    )
    job = ChatJob.objects.create(
        owner=user, conversation=chat, request_id=uuid4(), fingerprint="f" * 64,
        model=model or agent or "api_agent", params={},
        messages=[{"role": "user", "content": "work"}],
        lease_expires_at=timezone.now() + timedelta(seconds=chat_jobs.LEASE_SECONDS),
    )
    return chat, job


def _worker_for(job_id, fail_with, on_enter):
    """Run the real ``run_job`` on a worker thread -- the product's own dispatch.

    ``transaction=True`` on the caller is what makes this honest: the worker's
    ORM writes and the main thread's reads then hit the same committed database
    instead of two isolated transactions that cannot see each other.
    """
    entered, release = threading.Event(), threading.Event()
    seen: dict[str, object] = {}

    async def _consume(*_args, **_kwargs):
        seen["during"] = on_enter()
        entered.set()
        await asyncio.to_thread(release.wait, 5)
        if fail_with is not None:
            raise fail_with("the provider is unusable")
        return "background answer", None

    worker = threading.Thread(
        target=chat_jobs.run_job, args=(job_id,), daemon=True,
    )
    return worker, entered, release, seen, _consume


@pytest.mark.django_db(transaction=True)
def test_a_durable_job_claims_its_thread_only_while_it_generates(db, monkeypatch):
    """``POST /v1/chat/jobs/`` dispatches a turn that registers nothing.

    The background panel is in the product -- ``ChatPage.tsx`` renders
    ``<DurableChatJobs>`` -- and ``run_job`` writes an assistant message into the
    same ``ChatConversation`` row the session list reads. So the job is a turn,
    and A-059's single registration owner was not covering it: the conversation
    reported ``finished`` while the server was still generating into it.
    """
    user = _user(db, "job-live")
    _chat, job = _seed_durable_job(user)
    uk = chat_store.user_key_for(user)

    def during():
        return (
            policy.list_active_task_sessions(uk, "api_agent"),
            policy.list_active_task_sessions(uk, "other_seat"),
        )

    worker, entered, release, seen, consume = _worker_for(job.pk, None, during)
    monkeypatch.setattr("swarm.views.responses_views._consume_blueprint", consume)
    monkeypatch.setattr("swarm.core.concurrency.release", lambda: None)
    worker.start()
    try:
        assert entered.wait(5), "the worker never reached generation"
        assert seen["during"] == (["job-thread"], []), (
            "a durable job must claim its own seat's thread and no other seat's"
        )
    finally:
        release.set()
        worker.join(15)
    assert not worker.is_alive()

    # The registration is given back: a finished job is not a live turn.
    assert policy.list_active_task_sessions(uk, "api_agent") == []
    assert list(policy._ACTIVE) == []
    assert ChatJob.objects.get(pk=job.pk).status == "completed"


@pytest.mark.django_db(transaction=True)
def test_a_durable_job_that_fails_still_gives_the_registration_back(db, monkeypatch):
    """A failed job is not a live turn either, so the release must be a finally."""
    user = _user(db, "job-fail")
    _chat, job = _seed_durable_job(user)
    uk = chat_store.user_key_for(user)

    def during():
        return policy.list_active_task_sessions(uk, "api_agent")

    worker, entered, release, seen, consume = _worker_for(
        job.pk, RuntimeError, during
    )
    monkeypatch.setattr("swarm.views.responses_views._consume_blueprint", consume)
    monkeypatch.setattr("swarm.core.concurrency.release", lambda: None)
    worker.start()
    try:
        assert entered.wait(5), "the worker never reached generation"
        assert seen["during"] == ["job-thread"]
    finally:
        release.set()
        worker.join(15)
    assert not worker.is_alive()

    assert policy.list_active_task_sessions(uk, "api_agent") == []
    assert list(policy._ACTIVE) == []
    assert ChatJob.objects.get(pk=job.pk).status == "failed"


@pytest.mark.django_db(transaction=True)
def test_the_picker_shows_a_generating_background_thread_as_running(
    api_client, db, monkeypatch
):
    """The user-visible property, through the endpoint that decides the row."""
    user = _user(db, "job-api")
    api_client.force_authenticate(user=user)
    chat, job = _seed_durable_job(user, thread="job-picker")
    ChatMessage.objects.create(conversation=chat, sender="user", content="Start the background work")
    uk = chat_store.user_key_for(user)

    def during():
        return policy.list_active_task_sessions(uk, "api_agent")

    worker, entered, release, _seen, consume = _worker_for(job.pk, None, during)
    monkeypatch.setattr("swarm.views.responses_views._consume_blueprint", consume)
    monkeypatch.setattr("swarm.core.concurrency.release", lambda: None)
    worker.start()
    try:
        assert entered.wait(5), "the worker never reached generation"
        body = api_client.get("/v1/agents/api_agent/sessions/").json()
        assert body["object"] == "agent_session_list"
        rows = {row["id"]: row["status"] for row in body["sessions"]}
        assert rows.get("job-picker") == "running"
    finally:
        release.set()
        worker.join(15)
    assert not worker.is_alive()

    body = api_client.get("/v1/agents/api_agent/sessions/").json()
    rows = {row["id"]: row["status"] for row in body["sessions"]}
    assert rows.get("job-picker") == "finished"


@pytest.mark.django_db(transaction=True)
def test_a_job_whose_conversation_names_no_seat_claims_nothing(db, monkeypatch):
    """A liveness row nobody can read back is a row nobody can clear.

    ``ChatConversation.agent_id`` is ``blank=True, default=""``, so a
    conversation with no seat is a real state, not a hypothetical one. Such a job
    has no key the session list would ever look it up under, so it must decline
    the claim rather than file one under an empty id.
    """
    user = _user(db, "job-noseat")
    _chat, job = _seed_durable_job(user, agent="", thread="job-noseat")

    worker, entered, release, seen, consume = _worker_for(
        job.pk, None, lambda: list(policy._ACTIVE)
    )
    monkeypatch.setattr("swarm.views.responses_views._consume_blueprint", consume)
    monkeypatch.setattr("swarm.core.concurrency.release", lambda: None)
    worker.start()
    try:
        assert entered.wait(5), "the worker never reached generation"
        assert seen["during"] == []
    finally:
        release.set()
        worker.join(15)
    assert not worker.is_alive()

    assert list(policy._ACTIVE) == []
    assert ChatJob.objects.get(pk=job.pk).status == "completed"


def test_an_unresolvable_job_owner_claims_nothing():
    """``_job_turn_owner`` is the whole claim, so its refusals are the property.

    A claim needs all three of an owner, a seat and a thread. Each missing piece
    is answered with ``None``, which the caller reads as "claim nothing".
    """
    conversation = SimpleNamespace(agent_id="api_agent", conversation_id="c1")

    assert chat_jobs._job_turn_owner(SimpleNamespace()) is None
    assert chat_jobs._job_turn_owner(
        SimpleNamespace(conversation=None, owner=object())
    ) is None
    assert chat_jobs._job_turn_owner(
        SimpleNamespace(conversation=conversation, owner=None)
    ) is None
    assert chat_jobs._job_turn_owner(
        SimpleNamespace(
            conversation=SimpleNamespace(agent_id="  ", conversation_id="c1"),
            owner=SimpleNamespace(pk=1, username="u"),
        )
    ) is None
    assert chat_jobs._job_turn_owner(
        SimpleNamespace(
            conversation=SimpleNamespace(agent_id="api_agent", conversation_id=""),
            owner=SimpleNamespace(pk=1, username="u"),
        )
    ) is None
