"""Security invariants for #2364; fictional, offline, fail-closed fixtures."""
import asyncio

import pytest


def test_unbound_explicit_principal_cannot_select_another_tenant(monkeypatch):
    from django.conf import settings

    from swarm.core import agent_folder, user_preferences

    monkeypatch.setattr(settings, "ENABLE_API_AUTH", True, raising=False)
    monkeypatch.setattr("swarm.core.agent_settings.get_settings", lambda *_a: {})
    seen = []

    def fake_section(who, _agent):
        seen.append(who)
        return "/fictional/other-tenant"

    monkeypatch.setattr(user_preferences, "strict_section_folder_for_agent", fake_section)
    assert agent_folder.lookup_agent_folder("fictional-seat", principal="user:victim") == ""
    assert seen == []


def test_bound_principal_refuses_conflicting_explicit_principal(monkeypatch):
    from django.conf import settings

    from swarm.core import agent_folder, user_preferences

    monkeypatch.setattr(settings, "ENABLE_API_AUTH", True, raising=False)
    monkeypatch.setattr("swarm.core.agent_settings.get_settings", lambda *_a: {})
    seen = []

    def fake_section(who, _agent):
        seen.append(who)
        return "/fictional/cwd"

    monkeypatch.setattr(user_preferences, "strict_section_folder_for_agent", fake_section)
    with agent_folder.bind_section_principal("user:alice"):
        assert agent_folder.lookup_agent_folder("fictional-seat", principal="user:victim") == ""
        assert agent_folder.lookup_agent_folder("fictional-seat") == "/fictional/cwd"
    assert seen == ["user:alice"]
    assert agent_folder._SECTION_PRINCIPAL.get() is None


def test_database_failure_is_not_a_successful_empty_folder(monkeypatch):
    from django.db import OperationalError

    from swarm.core import agent_folder, user_preferences

    monkeypatch.setattr("swarm.core.agent_settings.get_settings", lambda *_a: {})

    def fail(*_a, **_kw):
        try:
            raise OperationalError("fictional unavailable")
        except OperationalError as cause:
            raise user_preferences.SectionFolderReadError("lookup unavailable") from cause

    monkeypatch.setattr(user_preferences, "strict_section_folder_for_agent", fail)
    with pytest.raises(user_preferences.SectionFolderReadError) as error:
        agent_folder.lookup_agent_folder("fictional-seat")
    assert isinstance(error.value.__cause__, OperationalError)


def test_direct_async_loop_strict_read_never_starts_sync_orm(monkeypatch):
    from swarm.core import user_preferences
    from swarm.models.preferences import UserPreference

    queried = []
    class FakeManager:
        def filter(self, **_kw):
            queried.append(True)
            return self
        def first(self):
            return None
    monkeypatch.setattr(UserPreference, "objects", FakeManager(), raising=True)

    async def within_loop():
        return user_preferences._strict_fetch_user_preference("user:fictional")

    with pytest.raises(user_preferences.SectionFolderReadError):
        asyncio.run(within_loop())
    assert queried == []


@pytest.mark.django_db
def test_http_cli_list_db_failure_is_sanitized_service_error(api_client, monkeypatch):
    from django.contrib.auth import get_user_model

    from swarm.core.user_preferences import SectionFolderReadError

    def fail(*_args, **_kwargs):
        raise SectionFolderReadError("fictional-private-db-identifier")

    monkeypatch.setattr("swarm.core.cli_session_select.list_cli_sessions", fail)
    user = get_user_model().objects.create_user("fictional-reviewer", password="irrelevant")
    api_client.force_authenticate(user=user)
    response = api_client.get("/v1/cli-sessions/?agent=cli_agent&cli=kilocode")
    assert response.status_code == 503
    assert "fictional-private-db-identifier" not in str(response.data)


def test_cli_blueprint_db_failure_reports_safe_error_without_dispatch(monkeypatch):
    from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint
    from swarm.core.user_preferences import SectionFolderReadError

    async def fail(*_args, **_kwargs):
        raise SectionFolderReadError("fictional-private-db-identifier")

    called = []
    async def must_not_dispatch(*_args, **_kwargs):
        called.append(True)
        yield {"content": "never"}

    monkeypatch.setattr("swarm.core.agent_folder.resolve_session_cwd_async", fail)
    bp = CliAgentBlueprint(blueprint_id="cli_agent")
    monkeypatch.setattr(bp, "_run_cli_turn_in_workdir", must_not_dispatch)
    async def go():
        return [row async for row in bp._run_cli_turn(
            [{"role": "user", "content": "fictional"}], {"agent": "cli_agent"}
        )]
    result = asyncio.run(go())
    assert not called
    assert "fictional-private-db-identifier" not in str(result)
    assert "unavailable" in str(result).lower()


def test_async_resolution_deadline_is_caller_bounded(monkeypatch):
    import threading
    import time

    from swarm.core import agent_folder
    from swarm.core.user_preferences import SectionFolderReadError

    gate = threading.Event()
    entered = threading.Event()
    def stalled_lookup(**_kwargs):
        entered.set()
        gate.wait(0.25)
        return None
    monkeypatch.setattr(agent_folder, "resolve_session_cwd", stalled_lookup)

    async def go():
        start = time.monotonic()
        try:
            with pytest.raises(SectionFolderReadError) as exc:
                await agent_folder.resolve_session_cwd_async(
                    agent_id="fictional", deadline=0.02
                )
            assert isinstance(exc.value.__cause__, TimeoutError)
            assert time.monotonic() - start < 0.20
        finally:
            gate.set()
    asyncio.run(go())
    assert entered.wait(0.20)


def test_async_fusion_error_never_allocates_workspace(monkeypatch):
    from swarm.blueprints.common import cli_fusion_support as fusion
    from swarm.core.user_preferences import SectionFolderReadError
    allocated = []

    async def fail(*_a, **_kw):
        raise SectionFolderReadError("fictional outage")

    def allocate(*_a, **_kw):
        allocated.append(True)
        raise AssertionError("workspace unexpectedly created")

    monkeypatch.setattr("swarm.core.agent_folder.resolve_session_cwd_async", fail)
    monkeypatch.setattr(fusion, "resolve_workdir", allocate)
    async def go():
        async with fusion.async_cli_turn_workdir("fictional", {}) as _cwd:
            raise AssertionError("adapter unexpectedly started")
    with pytest.raises(SectionFolderReadError):
        asyncio.run(go())
    assert not allocated


def test_nested_async_principal_bindings_are_isolated(monkeypatch):
    from django.conf import settings

    from swarm.core import agent_folder, user_preferences

    monkeypatch.setattr(settings, "ENABLE_API_AUTH", True, raising=False)
    monkeypatch.setattr("swarm.core.agent_settings.get_settings", lambda *_a: {})
    monkeypatch.setattr(
        user_preferences, "strict_section_folder_for_agent",
        lambda who, _agent: {"user:alice": "/fictional/alice", "user:bob": "/fictional/bob"}.get(who, "")
    )
    async def one(who):
        with agent_folder.bind_section_principal(who):
            await asyncio.sleep(0)
            with agent_folder.bind_section_principal(who):
                assert agent_folder.lookup_agent_folder("fictional") == "/fictional/" + who.split(":")[-1]
            await asyncio.sleep(0)
            return agent_folder.lookup_agent_folder("fictional")
    async def go():
        return await asyncio.gather(one("user:alice"), one("user:bob"))
    assert asyncio.run(go()) == ["/fictional/alice", "/fictional/bob"]
    assert agent_folder._SECTION_PRINCIPAL.get() is None



def test_async_thread_handoff_keeps_bound_tenant_identity(tmp_path, monkeypatch):
    from django.conf import settings

    from swarm.core import agent_folder, user_preferences

    monkeypatch.setattr(settings, "ENABLE_API_AUTH", True, raising=False)
    monkeypatch.setattr("swarm.core.agent_settings.get_settings", lambda *_a: {})
    projects = {key: tmp_path / key for key in ("alice", "bob")}
    for path in projects.values():
        path.mkdir()
    captured = []

    def fake_folder(who, agent):
        captured.append((who, agent))
        return str(projects[who.removeprefix("user:")])

    monkeypatch.setattr(user_preferences, "strict_section_folder_for_agent", fake_folder)

    async def one(user):
        with agent_folder.bind_section_principal("user:" + user):
            await asyncio.sleep(0)
            return await agent_folder.resolve_session_cwd_async(agent_id="fictional")

    async def together():
        return await asyncio.gather(one("alice"), one("bob"))

    assert asyncio.run(together()) == [str(projects["alice"]), str(projects["bob"])]
    assert sorted(captured) == [("user:alice", "fictional"), ("user:bob", "fictional")]
    assert agent_folder._SECTION_PRINCIPAL.get() is None


def test_async_lookup_queue_rejects_ninth_pending_request(monkeypatch):
    import threading

    from swarm.core import agent_folder
    from swarm.core.user_preferences import SectionFolderReadError

    gate = threading.Event()
    started = threading.Event()

    def slow_lookup(**_kwargs):
        started.set()
        gate.wait(timeout=0.20)
        return None

    monkeypatch.setattr(agent_folder, "resolve_session_cwd", slow_lookup)

    async def run_many():
        tasks = [
            asyncio.create_task(
                agent_folder.resolve_session_cwd_async(
                    agent_id="fictional", deadline=0.04
                )
            )
            for _ in range(10)
        ]
        await asyncio.sleep(0)
        try:
            results = await asyncio.gather(*tasks, return_exceptions=True)
        finally:
            gate.set()
        assert all(isinstance(result, SectionFolderReadError) for result in results)
        assert sum("capacity" in str(result) for result in results) >= 2

    asyncio.run(run_many())
    assert started.wait(0.10)




def test_roster_cli_uses_async_workdir_and_not_sync_context(monkeypatch, tmp_path):
    """Never synchronously enter cwd lookup on an event loop."""
    from contextlib import asynccontextmanager
    from types import SimpleNamespace

    from swarm.blueprints.common import cli_fusion_support as support
    from swarm.core import team_roster_executor as roster

    calls = []
    @asynccontextmanager
    async def fake_async(_seat, _params=None):
        calls.append("async_enter")
        yield str(tmp_path)
        calls.append("async_exit")

    def reject_sync(*_a, **_k):
        raise AssertionError("sync cwd lookup on event loop")

    class FakeAdapter:
        async def run(self, _prompt, **kwargs):
            calls.append(("adapter", kwargs["workdir"]))
            return SimpleNamespace(ok=True, text="fictional-ok", session_id=None)

    monkeypatch.setattr(support, "async_cli_turn_workdir", fake_async)
    monkeypatch.setattr(support, "cli_turn_workdir", reject_sync)
    monkeypatch.setattr(roster, "_adapter_for_cli_member", lambda *_a: (FakeAdapter(), "fictional-cli"))

    text = asyncio.run(roster._run_cli_member("fictional-cli", "fictional request"))
    assert text == "fictional-ok"
    assert calls == ["async_enter", ("adapter", str(tmp_path)), "async_exit"]


def test_roster_cwd_failure_never_launches_adapter(monkeypatch):
    from contextlib import asynccontextmanager
    from types import SimpleNamespace

    from swarm.blueprints.common import cli_fusion_support as support
    from swarm.core import team_roster_executor as roster
    from swarm.core.user_preferences import SectionFolderReadError

    calls = []
    @asynccontextmanager
    async def fail_before_adapter(*_a, **_k):
        raise SectionFolderReadError("Section folder lookup timed out")
        yield "never"

    class FakeAdapter:
        async def run(self, _prompt, **_kwargs):
            calls.append("ran")
            return SimpleNamespace(ok=True, text="insecure")

    from contextlib import contextmanager

    @contextmanager
    def old_sync_path(*_a, **_k):
        yield "/fictional/old-sync-workspace"

    monkeypatch.setattr(support, "cli_turn_workdir", old_sync_path)
    monkeypatch.setattr(support, "async_cli_turn_workdir", fail_before_adapter)
    monkeypatch.setattr(roster, "_adapter_for_cli_member", lambda *_a: (FakeAdapter(), "fictional-cli"))
    with pytest.raises(SectionFolderReadError):
        asyncio.run(roster._run_cli_member("fictional-cli", "fictional request"))
    assert not calls


@pytest.mark.django_db
def test_http_cli_select_db_failure_sanitized_without_success(api_client, monkeypatch):
    from django.contrib.auth import get_user_model

    from swarm.core.user_preferences import SectionFolderReadError

    def fail(*_a, **_k):
        raise SectionFolderReadError("fictional-private-db-identifier")

    monkeypatch.setattr("swarm.core.cli_session_select.select_cli_session", fail)
    user = get_user_model().objects.create_user("fictional-select", password="irrelevant")
    api_client.force_authenticate(user=user)
    response = api_client.post(
        "/v1/cli-sessions/select/",
        {"agent": "cli_agent", "cli": "kilocode", "start_new": True},
        format="json",
    )
    assert response.status_code == 503
    assert "fictional-private-db-identifier" not in str(response.data)


@pytest.mark.django_db
def test_http_gemini_prevalidation_error_sanitized_without_select(api_client, monkeypatch):
    from django.contrib.auth import get_user_model

    from swarm.core.user_preferences import SectionFolderReadError

    calls = []
    def fail(*_a, **_k):
        raise SectionFolderReadError("fictional-private-db-identifier")

    monkeypatch.setattr("swarm.views.cli_sessions_api._gemini_project_cwd", fail)
    # Only for this fictional branch test: preserve the production operator
    # permission gate, but let this request reach the workspace prevalidation.
    monkeypatch.setattr("swarm.views.cli_sessions_api._lists_host_store", lambda *_a: False)
    monkeypatch.setattr(
        "swarm.core.cli_session_select.select_cli_session",
        lambda *_a, **_k: calls.append("selected"),
    )
    user = get_user_model().objects.create_user("fictional-gemini", password="irrelevant")
    api_client.force_authenticate(user=user)
    response = api_client.post(
        "/v1/cli-sessions/select/",
        {"agent": "cli_agent", "cli": "gemini", "session_id": "fictional-session"},
        format="json",
    )
    assert response.status_code == 503
    assert "fictional-private-db-identifier" not in str(response.data)
    assert not calls
