"""A blueprint seat must load from the sync view that drives it.

The deployed review instance answered every ``POST /v1/agents/<seat>/send/`` for
a blueprint seat with HTTP 200 and this sentence in the assistant's slot::

    [Fs Introspect] Could not load blueprint `fs_introspect`:
    You cannot submit onto CurrentThreadExecutor from its own thread

Django runs a sync view on asgiref's ``CurrentThreadExecutor``. That view drives
the seat's coroutine through ``run_coro_sync`` → ``asyncio.run``, so the
coroutine runs *on that executor's own thread*; an awaited ``@sync_to_async``
inside it then asks asgiref to schedule work onto the thread it is already on,
and asgiref refuses. Every blueprint seat was unreachable through this route.

These tests drive the shapes that actually failed — the deployed sync-view
bridge and the real HTTP route — rather than importing a private helper, so a
regression is an assertion failure and not an ``ImportError`` at collection.
Nothing here calls a provider: ``fs_introspect`` is documented in-tree as
LLM-free, so the turn is real work with no paid stream.

Measured: with the one production line reverted, the first test fails on
``RuntimeError: You cannot submit onto CurrentThreadExecutor from its own thread``
and the route test fails on the ``Could not load blueprint`` sentence. A third
candidate test — ``async_to_sync(get_blueprint_instance)`` from a sync view, the
shape ``swarm.core.chat_jobs`` uses — was measured **green both before and after**
this repair, because ``AsyncToSync`` runs the coroutine on a different thread. It
was deleted rather than shipped: a test that cannot fail on the change is not
evidence for it, and ``chat_jobs`` is therefore not claimed as repaired here.
"""
from __future__ import annotations

import json

import pytest
from asgiref.sync import sync_to_async
from django.contrib.auth import get_user_model
from django.test import AsyncClient

from swarm.models import ChatConversation

pytestmark = pytest.mark.django_db

SEAT = "fs_introspect"
LOAD_FAILURE_SENTENCE = "Could not load blueprint"


def _sync_view_body(coro_factory):
    """Exactly what the deployed sync view does: drive a coroutine from sync code.

    ``POST /v1/agents/<seat>/send/`` calls ``run_coro_sync`` from a Django sync
    view, and Django runs that view on ``CurrentThreadExecutor``.
    """
    from swarm.core.async_utils import run_coro_sync

    return run_coro_sync(coro_factory())


@pytest.fixture(autouse=True)
def _hermetic_llm_env(monkeypatch):
    """Give the blueprint build a key, without owning the cache that holds it.

    ``swarm.views.agent_router_views.agent_router`` is a process-global lazy
    singleton, and these tests reach the real one through the deployed route, so
    the build has to see a key. Dropping a previously cached blueprint used to
    be this file's job too; it is ``conftest.py``'s
    ``isolate_agent_router_singleton`` now, for every test in the suite rather
    than for the two orderings these two private copies happened to cover. What
    stays here is the file-local half — the key — which ``monkeypatch`` puts
    back afterwards.
    """
    monkeypatch.setenv("OPENAI_API_KEY", "sk-test-hermetic")


async def test_a_coroutine_driven_by_a_sync_view_can_load_a_blueprint():
    """The exact failure, as a unit: the deployed sync-view shape must load."""
    from swarm.views.utils import get_blueprint_instance

    view = sync_to_async(_sync_view_body, thread_sensitive=True)
    instance = await view(lambda: get_blueprint_instance("chatbot"))

    assert instance is not None, "the sync-view shape got no blueprint instance"
    assert type(instance).__name__ == "ChatbotBlueprint"


async def test_a_real_send_to_a_blueprint_seat_loads_the_blueprint():
    """The deployed route end to end: a signed-in turn really loads its seat."""
    user = await sync_to_async(get_user_model().objects.create_user)(
        username="blueprint-load-sender", password="pw-for-test-only"
    )
    client = AsyncClient()
    await sync_to_async(client.force_login)(user)
    body = {}

    try:
        response = await client.post(
            f"/v1/agents/{SEAT}/send/",
            data=json.dumps({"message": "stat /home/demo-user"}),
            content_type="application/json",
        )

        assert response.status_code == 200, response.content[:400]
        body = response.json()
        answer = str(body.get("response") or "")

        assert LOAD_FAILURE_SENTENCE not in answer, (
            "the seat did not load its blueprint: " + answer
        )
        assert body.get("status") == "success", body
        assert body.get("persisted") is True, body
        assert body.get("conversation_id"), body
    finally:
        # This test is here to assert that the route really persists, so it
        # writes canonical rows on purpose. They outlive the per-test
        # transaction (measured: running this file before
        # tests/views/test_chat_jobs_api.py turns 11 of its global
        # `ChatMessage.objects.count()` assertions red), and a test that writes
        # to the canonical store owns removing what it wrote. Messages cascade
        # from the conversation.
        conversation_id = str(body.get("conversation_id") or "")
        if conversation_id:
            await sync_to_async(ChatConversation.objects.filter(
                conversation_id=conversation_id).delete)()
        await sync_to_async(get_user_model().objects.filter(pk=user.pk).delete)()