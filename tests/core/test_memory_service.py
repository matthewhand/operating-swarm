from unittest.mock import MagicMock, patch

import pytest
from django.contrib.auth import get_user_model

from swarm.core.memory_service import (
    MemoryService,
    ZepMemoryClient,
    account_memory_principal,
)
from swarm.models.memory import GlobalMemory, ProjectMemory

pytestmark = pytest.mark.django_db


def test_zep_client_headers_and_config():
    client_unconfigured = ZepMemoryClient(api_url="", api_key="")
    assert not client_unconfigured.is_configured
    assert client_unconfigured.add_memory("session1", "hello") is None
    assert client_unconfigured.search_memory("session1", "query") == []
    assert not client_unconfigured.delete_memory("session1")

    client_configured = ZepMemoryClient(api_url="http://test-zep:8000", api_key="secret-key")
    assert client_configured.is_configured
    headers = client_configured._headers()
    assert headers["Authorization"] == "Api-Key secret-key"
    assert headers["Content-Type"] == "application/json"


def test_zep_client_network_calls():
    client = ZepMemoryClient(api_url="http://test-zep:8000", api_key="key")

    with patch("httpx.Client.post") as mock_post:
        mock_resp = MagicMock()
        mock_resp.status_code = 200
        mock_resp.json.return_value = {"message": "ok"}
        mock_post.return_value = mock_resp

        res = client.add_memory("sess_1", "User preferences noted")
        assert res == {"message": "ok"}
        assert mock_post.called

    with patch("httpx.Client.post") as mock_search:
        mock_resp = MagicMock()
        mock_resp.status_code = 200
        mock_resp.json.return_value = {"results": [{"content": "found"}]}
        mock_search.return_value = mock_resp

        results = client.search_memory("sess_1", "preferences")
        assert len(results) == 1
        assert results[0]["content"] == "found"

    with patch("httpx.Client.delete") as mock_del:
        mock_resp = MagicMock()
        mock_resp.status_code = 200
        mock_del.return_value = mock_resp

        assert client.delete_memory("sess_1") is True


def test_memory_service_provider_constraint():
    svc = MemoryService()
    global_count = GlobalMemory.objects.count()
    project_count = ProjectMemory.objects.count()

    # CLI seat should be refused without changing either memory table. Compare
    # against the starting state rather than assuming unrelated tests left both
    # tables empty.
    result_cli = svc.ingest_turn(
        user_or_principal="user:alice",
        content="This should not ingest for CLI",
        agent_id="codex",  # CLI seat
        is_api_seat=False,
    )
    assert result_cli is None
    assert GlobalMemory.objects.count() == global_count
    assert ProjectMemory.objects.count() == project_count


def test_memory_service_global_and_project_ingest_and_retrieve():
    svc = MemoryService()

    # Ingest global memory for user:operator
    res_glob = svc.ingest_turn(
        user_or_principal="user:operator",
        content="Operator prefers dark mode and concise summaries",
        agent_id="chat",  # API seat
        is_api_seat=True,
    )
    assert res_glob is not None
    assert "global_memory" in res_glob
    assert GlobalMemory.objects.filter(principal="user:operator").count() == 1

    # Ingest project memory
    res_proj = svc.ingest_turn(
        user_or_principal="user:operator",
        content="Project alpha uses Postgres and Redis",
        agent_id="chat",
        project_id="alpha-workspace",
        is_api_seat=True,
    )
    assert res_proj is not None
    assert "project_memory" in res_proj
    assert ProjectMemory.objects.filter(principal="user:operator", project_id="alpha-workspace").count() == 1

    # Ingest for different principal (tenant isolation)
    svc.ingest_turn(
        user_or_principal="user:other_tenant",
        content="Other tenant secret info",
        agent_id="chat",
        project_id="alpha-workspace",
        is_api_seat=True,
    )

    # Retrieval should be scoped to principal
    glob_entries = svc.retrieve_global("user:operator")
    assert len(glob_entries) == 1
    assert "dark mode" in glob_entries[0]["content"]

    other_glob = svc.retrieve_global("user:other_tenant")
    assert len(other_glob) == 0

    proj_entries = svc.retrieve_project("user:operator", "alpha-workspace")
    assert len(proj_entries) == 1
    assert "Postgres" in proj_entries[0]["content"]

    other_proj = svc.retrieve_project("user:other_tenant", "alpha-workspace")
    assert len(other_proj) == 1
    assert "Other tenant" in other_proj[0]["content"]


def test_memory_service_delete_entry():
    svc = MemoryService()
    res = svc.ingest_turn(
        user_or_principal="user:bob",
        content="Temporary note",
        agent_id="chat",
        is_api_seat=True,
    )
    entry_id = res["global_memory"]["id"]

    # Other user cannot delete
    assert not svc.delete_entry("user:alice", entry_id)
    assert GlobalMemory.objects.filter(id=entry_id).exists()

    # Owner can delete
    assert svc.delete_entry("user:bob", entry_id)
    assert not GlobalMemory.objects.filter(id=entry_id).exists()


def test_retrieve_context_for_prompt():
    svc = MemoryService()
    svc.ingest_turn(
        user_or_principal="user:charlie",
        content="System instruction preference: be terse",
        agent_id="chat",
        is_api_seat=True,
    )
    svc.ingest_turn(
        user_or_principal="user:charlie",
        content="Tech stack: TypeScript and Python",
        agent_id="chat",
        project_id="my-proj",
        is_api_seat=True,
    )

    context = svc.retrieve_context_for_prompt(
        user_or_principal="user:charlie",
        agent_id="chat",
        project_id="my-proj",
    )
    assert "[Durable Memory Context]" in context
    assert "Global Memories:" in context
    assert "be terse" in context
    assert "Project Memories:" in context
    assert "TypeScript and Python" in context


def test_append_message_does_not_authorize_automatic_memory():
    from swarm.core.chat_repository import append_message
    from swarm.models import ChatConversation

    User = get_user_model()
    user, _ = User.objects.get_or_create(username="mem_user")
    conv, _ = ChatConversation.objects.get_or_create(
        conversation_id="conv_mem_test_1",
        student=user,
        agent_id="chat",
    )

    # A generic append is not an authenticated completed API turn.
    append_message(
        user=user,
        agent_id="chat",
        conversation_id="conv_mem_test_1",
        turn={"role": "user", "content": "Durable API turn message content"},
    )
    assert not GlobalMemory.objects.filter(principal=f"user:{user.username}", content__contains="Durable API turn").exists()

    # CLI seat -> should NOT ingest
    conv_cli, _ = ChatConversation.objects.get_or_create(
        conversation_id="conv_cli_test_1",
        student=user,
        agent_id="cli_agent",
    )
    append_message(
        user=user,
        agent_id="cli_agent",
        conversation_id="conv_cli_test_1",
        turn={"role": "user", "content": "CLI message should never be in durable memory"},
    )
    assert not GlobalMemory.objects.filter(content__contains="CLI message").exists()


@pytest.mark.django_db(transaction=True)
def test_runner_context_uses_server_owned_scope():
    from asgiref.sync import async_to_sync

    from swarm.core.durable_turn_memory import (
        attach_memory_to_runner,
        resolve_turn_scope,
    )
    from swarm.models import ChatConversation

    resolve = async_to_sync(resolve_turn_scope)
    owner = get_user_model().objects.create_user(username="kind_user")
    other = get_user_model().objects.create_user(username="other")
    principal = account_memory_principal(owner.pk)
    GlobalMemory.objects.create(principal=principal, content="Eligible synthetic memory")
    GlobalMemory.objects.create(principal="user:kind_user", content="Unattributed legacy memory")
    GlobalMemory.objects.create(principal=account_memory_principal(other.pk), content="Foreign synthetic memory")
    GlobalMemory.objects.create(principal=principal, content="api_key=sk-notarealkeyABCDEFGH")
    chat = ChatConversation.objects.create(conversation_id="private-memory-thread", student=owner, agent_id="api_agent")
    scope = resolve("user:kind_user", "api_agent", account_id=owner.pk, conversation_id=chat.pk)
    assert scope is not None
    assert resolve("user:other", "api_agent", account_id=other.pk, conversation_id=chat.pk) is None
    assert resolve("user:kind_user", "chatbot", account_id=owner.pk, conversation_id=chat.pk) is None
    result = async_to_sync(attach_memory_to_runner)("Hello", scope)
    assert result[-1] == {"role": "user", "content": "Hello"}
    assert "Eligible synthetic memory" in result[0]["content"]
    assert "Foreign synthetic memory" not in result[0]["content"]
    assert "Unattributed legacy memory" not in result[0]["content"]
    assert "sk-notarealkeyABCDEFGH" not in result[0]["content"]
    assert resolve("user:kind_user", "api_agent") is None
    assert resolve("user:kind_user", "cli_agent", account_id=owner.pk) is None
    assert async_to_sync(attach_memory_to_runner)("Hello", None) == "Hello"


@pytest.mark.django_db(transaction=True)
def test_completed_turn_ingestion_is_idempotent_and_requires_saved_reply(monkeypatch):
    from asgiref.sync import async_to_sync

    from swarm.core.chat_db import timestamp_for_turn
    from swarm.core.durable_turn_memory import DurableMemoryScope, ingest_completed_turn
    from swarm.models import ChatConversation, ChatMessage

    monkeypatch.delenv("SWARM_DURABLE_MEMORY_SUMMARY_PROFILE", raising=False)
    user = get_user_model().objects.create_user(username="completed-memory-owner")
    chat = ChatConversation.objects.create(conversation_id="test-completed-memory", student=user, agent_id="api_agent")
    scope = DurableMemoryScope(account_memory_principal(user.pk), "api_agent", "workspace:synthetic", user.pk)
    request = {"content": "A synthetic question", "ts": "2026-01-15T00:00:00Z"}
    reply = {"content": "A synthetic reply", "ts": "2026-01-15T00:00:01Z"}
    ChatMessage.objects.create(conversation=chat, sender="user", content=request["content"], timestamp=timestamp_for_turn(request))
    save = async_to_sync(ingest_completed_turn)
    save(scope, chat.pk, request, reply)
    assert not ProjectMemory.objects.filter(principal=scope.principal).exists()
    ChatMessage.objects.create(conversation=chat, sender="assistant", content=reply["content"], timestamp=timestamp_for_turn(reply))
    save(scope, chat.pk, request, reply)
    save(scope, chat.pk, request, reply)
    row = ProjectMemory.objects.get(principal=scope.principal)
    assert row.metadata["summary_status"] == "disabled"
    assert row.project_id == scope.project_id
    assert row.content == "User: A synthetic question\nAssistant: A synthetic reply"


@pytest.mark.django_db
def test_purge_removes_only_automatic_memories_from_the_owned_thread(tmp_path):
    from django.utils import timezone

    from swarm.core.chat_repository import empty_trash
    from swarm.models import ChatConversation

    account = get_user_model().objects.create_user(username="purged-memory-owner")
    chat = ChatConversation.objects.create(
        conversation_id="test-purged-memory", student=account, agent_id="api_agent", trashed_at=timezone.now(),
    )
    principal = account_memory_principal(account.pk)
    source = {"source": "completed_api_turn", "conversation_id": chat.pk}
    owned = [
        GlobalMemory.objects.create(principal=principal, content="Automatic global", metadata=source),
        ProjectMemory.objects.create(principal=principal, project_id="workspace:one", content="Automatic project", metadata=source),
    ]
    foreign = GlobalMemory.objects.create(principal="user:other", content="Other account", metadata=source)
    manual = GlobalMemory.objects.create(
        principal=principal, content="Manual memory", metadata={"conversation_id": chat.pk},
    )
    assert empty_trash(account, base_dir=tmp_path) == 1
    assert all(not type(row).objects.filter(pk=row.pk).exists() for row in owned)
    assert GlobalMemory.objects.filter(pk=foreign.pk).exists()
    assert GlobalMemory.objects.filter(pk=manual.pk).exists()
