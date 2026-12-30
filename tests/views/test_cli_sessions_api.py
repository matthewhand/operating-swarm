"""API tests for /v1/cli-sessions/ (REQ-104)."""

from __future__ import annotations

import json
import re

import pytest
from rest_framework.test import APIClient

from swarm.core import agent_settings as store
from swarm.core import chat_store
from swarm.core.cli_sessions import get_cli_session

# Folder resolution consults the canonical preferences row. Tests that
# exercise it must use pytest-django's isolated test database rather than
# misclassify the test harness's blocked ORM access as an absent row.
pytestmark = pytest.mark.django_db


_UUID_RE = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.IGNORECASE
)


def _no_session_id_in(payload: str) -> bool:
    """No session id and no sessions array in a denied response body.

    Structural, not a substring hunt: error prose may legitimately say
    "sessions" ("Not permitted to list provider sessions."), so the check is on
    the ``"sessions":`` JSON key and on any uuid-shaped id — a substring test
    for a word in the message passes for the wrong reason.
    """
    return not _UUID_RE.search(payload) and '"sessions"' not in payload


@pytest.fixture
def api_client():
    return APIClient()


@pytest.fixture(autouse=True)
def _isolate(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    monkeypatch.setenv("SWARM_AGY_CONVERSATIONS_DIR", str(tmp_path / "agy-conversations"))
    store.reset_agent_settings_cache()
    yield
    store.reset_agent_settings_cache()


def test_list_non_listable_is_honest(api_client):
    response = api_client.get("/v1/cli-sessions/?agent=cli_agent&cli=kilocode")
    assert response.status_code == 200
    body = response.json()
    assert body["object"] == "cli_session_list"
    assert body["can_list"] is False
    assert body["list_capability"] == "paste-only"
    assert body["sessions"] == []
    assert body["empty_reason"] == "This CLI can't list sessions"


@pytest.fixture
def claude_store(tmp_path, monkeypatch):
    """A synthetic claude store: one resumable uuid, one subagent side-file."""
    project = tmp_path / "claude" / "-home-dev-proj"
    project.mkdir(parents=True)
    sid = "50bb4796-c937-41b0-9ce7-d2c8b71065c0"
    (project / f"{sid}.jsonl").write_text(
        json.dumps({"type": "user", "message": {"content": "my secret prompt"}}) + "\n",
        encoding="utf-8",
    )
    (project / "agent-af33cfa.jsonl").write_text("{}\n", encoding="utf-8")
    monkeypatch.setenv("SWARM_CLAUDE_PROJECTS_DIR", str(tmp_path / "claude"))
    return sid


def _staff_client(*, username):
    from django.contrib.auth import get_user_model

    operator = get_user_model().objects.create_user(
        username, password="not-a-real-secret", is_staff=True
    )
    client = APIClient()
    client.force_authenticate(user=operator)
    return client


@pytest.mark.django_db
def test_claude_lists_from_its_store_as_staff(claude_store, settings, monkeypatch):
    """claude has no non-interactive list argv but owns a readable store."""
    settings.ENABLE_API_AUTH = True
    monkeypatch.setattr("swarm.auth.configured_token_principals", lambda: frozenset())
    settings.SWARM_API_KEYS = []
    client = _staff_client(username="operator-store")

    body = client.get("/v1/cli-sessions/?agent=cli_agent&cli=claude").json()
    assert body["can_list"] is True
    assert body["list_capability"] == "works"
    assert [row["id"] for row in body["sessions"]] == [claude_store]
    # metadata only: no provider content crosses the boundary.
    assert body["sessions"][0]["title"] == claude_store
    assert body["sessions"][0]["snippet"] == ""
    assert "secret prompt" not in json.dumps(body)
    assert body["sessions"][0]["folder"] == "-home-dev-proj"


@pytest.mark.usefixtures("claude_store")
def test_store_listing_is_denied_when_api_auth_is_off(settings):
    """ENABLE_API_AUTH=False is AllowAny — it fails closed, not open.

    The store belongs to the OS account running the process; with no credential
    to judge, an unauthenticated caller reads nothing. An operator who wants the
    listing in that deployment opts in explicitly (see the other test).
    """
    settings.ENABLE_API_AUTH = False
    response = APIClient().get("/v1/cli-sessions/?agent=cli_agent&cli=claude")
    assert response.status_code == 403
    assert _no_session_id_in(response.content.decode())


@pytest.mark.django_db
@pytest.mark.usefixtures("claude_store")
def test_store_listing_is_denied_to_unprivileged_users(settings, monkeypatch):
    """A non-staff tenant of an authenticated deployment reads no host store."""
    from django.contrib.auth import get_user_model

    settings.ENABLE_API_AUTH = True
    monkeypatch.setattr("swarm.auth.configured_token_principals", lambda: frozenset())
    settings.SWARM_API_KEYS = []
    user = get_user_model().objects.create_user("tenant", password="x")
    client = APIClient()
    client.force_authenticate(user=user)
    response = client.get("/v1/cli-sessions/?agent=cli_agent&cli=claude")
    assert response.status_code == 403
    assert _no_session_id_in(response.content.decode())


@pytest.mark.django_db
def test_store_listing_allows_staff(settings, monkeypatch):
    settings.ENABLE_API_AUTH = True
    monkeypatch.setattr("swarm.auth.configured_token_principals", lambda: frozenset())
    settings.SWARM_API_KEYS = []
    client = _staff_client(username="operator")
    assert client.get("/v1/cli-sessions/?agent=cli_agent&cli=claude").status_code == 200


@pytest.mark.django_db
def test_store_listing_allows_configured_api_token(claude_store, settings, monkeypatch):
    """A configured static token is an operator credential when auth is on."""
    from swarm.auth import token_principal

    token = "test-only-token-value"
    settings.ENABLE_API_AUTH = True
    settings.SWARM_API_KEYS = [token]
    monkeypatch.setattr("swarm.auth.configured_token_principals", lambda: frozenset({token_principal(token)}))

    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {token}")
    response = client.get("/v1/cli-sessions/?agent=cli_agent&cli=claude")
    assert response.status_code == 200
    assert [row["id"] for row in response.json()["sessions"]] == [claude_store]


@pytest.mark.django_db
def test_operator_may_opt_out_of_the_gate(settings, claude_store, monkeypatch):
    """The single-operator deployment has an explicit, documented way back."""
    settings.ENABLE_API_AUTH = False
    settings.SWARM_CLI_SESSION_STORE_OPERATOR_ONLY = False
    monkeypatch.setattr("swarm.auth.configured_token_principals", lambda: frozenset())
    response = APIClient().get("/v1/cli-sessions/?agent=cli_agent&cli=claude")
    assert response.status_code == 200
    assert [row["id"] for row in response.json()["sessions"]] == [claude_store]


def test_list_grok_without_binary_does_not_invent_rows(api_client, monkeypatch):
    from swarm.core import cli_catalog

    monkeypatch.setattr(cli_catalog, "which_cli", lambda _exe: None)
    response = api_client.get("/v1/cli-sessions/?agent=cli_agent&cli=grok")
    assert response.status_code == 200
    body = response.json()
    assert body["can_list"] is True
    assert body["list_capability"] == "works"
    assert body["sessions"] == []
    assert body["activity_sot"] == "provider"
    assert "not installed" in (body.get("warning") or "").lower()


def test_select_paste_id_mints_conversation_and_stores_id(api_client, tmp_path):
    chat_store.save(
        "u0",
        "cli_agent",
        [{"role": "user", "content": "prior"}, {"role": "assistant", "content": "old"}],
        conversation_id="agt-guest-cli_agent",
        base_dir=tmp_path,
    )
    response = api_client.post(
        "/v1/cli-sessions/select/",
        {
            "agent": "cli_agent",
            "cli": "echo",
            "session_id": "sid-pasted",
            "from_conversation_id": "agt-guest-cli_agent",
        },
        format="json",
    )
    assert response.status_code == 200
    body = response.json()
    assert body["cli_session_id"] == "sid-pasted"
    assert body["conversation_id"] != "agt-guest-cli_agent"
    assert body["collapsed_prior"] is True
    assert get_cli_session("u0", "cli_agent", "echo") == "sid-pasted"
    assert any(m.get("kind") == "prior_history" for m in body["messages"])
    assert not any(m.get("role") in ("status", "info") for m in body["turns"])
    assert any(e.get("kind") == "prior_history" for e in body["ui_events"])
    assert any(e.get("content") == body["status"] for e in body["ui_events"])


def test_select_start_new(api_client):
    response = api_client.post(
        "/v1/cli-sessions/select/",
        {"agent": "cli_agent", "cli": "echo", "start_new": True},
        format="json",
    )
    assert response.status_code == 200
    body = response.json()
    assert body["cli_session_id"] is None
    assert body["status"] == "Started a new echo session."


def test_select_rejects_secret(api_client):
    response = api_client.post(
        "/v1/cli-sessions/select/",
        {"agent": "cli_agent", "cli": "echo", "session_id": "sk-live-secret-key"},
        format="json",
    )
    assert response.status_code == 400


def test_select_requires_id_or_start_new(api_client):
    response = api_client.post(
        "/v1/cli-sessions/select/",
        {"agent": "cli_agent", "cli": "echo"},
        format="json",
    )
    assert response.status_code == 400


def test_select_bad_folder_is_400(api_client, tmp_path):
    response = api_client.post(
        "/v1/cli-sessions/select/",
        {
            "agent": "cli_agent",
            "cli": "echo",
            "start_new": True,
            "folder": str(tmp_path / "missing"),
        },
        format="json",
    )
    assert response.status_code == 400
    assert "does not exist" in response.json()["error"]


def test_list_bad_folder_is_400(api_client, tmp_path):
    response = api_client.get(
        "/v1/cli-sessions/",
        {"agent": "cli_agent", "cli": "echo", "folder": str(tmp_path / "missing")},
    )
    assert response.status_code == 400
    assert "does not exist" in response.json()["error"]


def test_select_relative_folder_is_400(api_client):
    response = api_client.post(
        "/v1/cli-sessions/select/",
        {
            "agent": "cli_agent",
            "cli": "echo",
            "start_new": True,
            "folder": "../../etc",
        },
        format="json",
    )
    assert response.status_code == 400
    assert "must be an absolute path" in response.json()["error"]


def test_list_relative_folder_is_400(api_client):
    response = api_client.get(
        "/v1/cli-sessions/",
        {"agent": "cli_agent", "cli": "echo", "folder": "../relative"},
    )
    assert response.status_code == 400
    assert "must be an absolute path" in response.json()["error"]



def test_select_good_folder_starts(api_client, tmp_path):
    folder = tmp_path / "project"
    folder.mkdir()
    response = api_client.post(
        "/v1/cli-sessions/select/",
        {
            "agent": "cli_agent",
            "cli": "echo",
            "start_new": True,
            "folder": str(folder),
        },
        format="json",
    )
    assert response.status_code == 200
    assert response.json()["status"] == "Started a new echo session."


@pytest.fixture
def gemini_native_store(tmp_path, monkeypatch):
    """Two entirely synthetic native Gemini project stores and a valid UUID."""
    from swarm.core.cli_session_stores import gemini_project_bucket

    project = tmp_path / 'project-alpha'
    foreign = tmp_path / 'project-beta'
    project.mkdir()
    foreign.mkdir()
    root = tmp_path / 'gemini-tmp'
    sid = '987e4567-e89b-42d3-a456-426614174000'
    foreign_sid = '987e4567-e89b-42d3-a456-426614174001'
    for cwd, uuid in ((project, sid), (foreign, foreign_sid)):
        bucket = gemini_project_bucket(str(cwd))
        chats = root / bucket / 'chats'
        chats.mkdir(parents=True)
        (chats / f'session-2026-10-16-{uuid[:8]}.json').write_text(
            json.dumps({'sessionId': uuid, 'projectHash': bucket, 'kind': 'main',
                        'messages': [{'type': 'user', 'content': 'SYNTHETIC_PRIVATE_SENTINEL'}]}, indent=2),
            encoding='utf-8',
        )
    monkeypatch.setenv('SWARM_GEMINI_SESSIONS_DIR', str(root))
    return project, foreign, sid, foreign_sid


@pytest.mark.django_db
def test_gemini_authorized_api_discovery_and_select_use_same_cwd(gemini_native_store, settings):
    project, foreign, sid, foreign_sid = gemini_native_store
    settings.ENABLE_API_AUTH = True
    settings.SWARM_API_KEYS = []
    client = _staff_client(username='gemini-owner')
    from urllib.parse import urlencode

    list_response = client.get('/v1/cli-sessions/?' + urlencode({
        'agent': 'cli_agent', 'cli': 'gemini', 'folder': str(project),
    }))
    assert list_response.status_code == 200
    rows = list_response.json()['sessions']
    assert [r['id'] for r in rows] == [sid]
    assert rows[0]['folder'] == str(project)
    assert 'SYNTHETIC_PRIVATE_SENTINEL' not in json.dumps(list_response.json())
    selected = client.post('/v1/cli-sessions/select/', {
        'agent': 'cli_agent', 'cli': 'gemini', 'session_id': sid,
        'folder': str(project),
    }, format='json')
    assert selected.status_code == 200, selected.content[:250]
    assert selected.json()['cli_session_id'] == sid
    assert any(row.get('content') == 'SYNTHETIC_PRIVATE_SENTINEL' for row in selected.json()['turns'])
    assert any(row.get('kind') == 'native_history_readonly' for row in selected.json()['ui_events'])
    from django.contrib.auth import get_user_model

    from swarm.core.chat_store import user_key_for

    operator = get_user_model().objects.get(username='gemini-owner')
    from swarm.core.cli_sessions import get_cli_session_workspace

    cid = selected.json()['conversation_id']
    assert get_cli_session(user_key_for(operator), 'cli_agent', 'gemini', conversation_id=cid) == sid
    assert get_cli_session_workspace(
        user_key_for(operator), 'cli_agent', 'gemini', conversation_id=cid,
    ) == str(project)
    assert selected.json()['folder'] == str(project)
    # Deliberately selecting a session in another project's bucket fails.
    wrong = client.post('/v1/cli-sessions/select/', {
        'agent': 'cli_agent', 'cli': 'gemini', 'session_id': foreign_sid,
        'folder': str(project),
    }, format='json')
    assert wrong.status_code == 400
    assert foreign_sid not in wrong.content.decode()


@pytest.mark.django_db
def test_gemini_listing_and_selection_are_project_scoped(gemini_native_store, settings):
    project, foreign, sid, foreign_sid = gemini_native_store
    settings.ENABLE_API_AUTH = True
    client = _staff_client(username='gemini-scoped')
    from urllib.parse import urlencode

    for cwd, expected in ((project, sid), (foreign, foreign_sid)):
        response = client.get('/v1/cli-sessions/?' + urlencode({
            'cli': 'gemini', 'folder': str(cwd),
        }))
        assert response.status_code == 200
        assert [r['id'] for r in response.json()['sessions']] == [expected]
    without_folder = client.get('/v1/cli-sessions/?cli=gemini')
    assert without_folder.status_code == 200
    assert without_folder.json()['sessions'] == []
    assert 'Folder' in (without_folder.json().get('warning') or '')


@pytest.mark.django_db
def test_provider_host_store_post_is_denied_without_operator_and_no_mutation(
    gemini_native_store, settings, monkeypatch, tmp_path
):
    project, _foreign, sid, _foreign_sid = gemini_native_store
    from django.contrib.auth import get_user_model

    import swarm.core.cli_session_select as selector

    called = []
    def unreachable(*_args, **_kwargs):
        called.append(True)
        raise AssertionError('denied POST must not mutate a conversation')
    monkeypatch.setattr(selector, 'select_cli_session', unreachable)
    payload = {'agent': 'cli_agent', 'cli': 'gemini', 'session_id': sid, 'folder': str(project)}
    settings.ENABLE_API_AUTH = False
    response = APIClient().post('/v1/cli-sessions/select/', payload, format='json')
    assert response.status_code == 403
    assert sid not in response.content.decode()
    settings.ENABLE_API_AUTH = True
    tenant = get_user_model().objects.create_user('gemini-tenant', password='synthetic')
    client = APIClient()
    client.force_authenticate(user=tenant)
    response = client.post('/v1/cli-sessions/select/', payload, format='json')
    assert response.status_code == 403
    assert not called
    assert not list(tmp_path.glob('cli_session_index/*.json'))


@pytest.mark.django_db
def test_protected_post_token_and_alias_gate(gemini_native_store, settings, monkeypatch):
    from swarm.core.cli_catalog import GEMINI_SESSIONS_STORE
    project, _foreign, sid, _foreign_sid = gemini_native_store
    root = str(project.parent / 'gemini-tmp')
    settings.ENABLE_API_AUTH = False
    import swarm.views.cli_sessions_api as endpoint
    monkeypatch.setattr(endpoint, '_swarm_config', lambda: {
        'cli_agents': {'kilocode': {'list_store': GEMINI_SESSIONS_STORE,
                                   'list_store_dir': root}}
    })
    payload = {'agent': 'cli_agent', 'cli': 'kilocode', 'session_id': sid, 'folder': str(project)}
    denied = APIClient().post('/v1/cli-sessions/select/', payload, format='json')
    assert denied.status_code == 403
    settings.ENABLE_API_AUTH = True
    token = 'test-only-safe-token'
    settings.SWARM_API_KEYS = [token]
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f'Bearer {token}')
    allowed = client.post('/v1/cli-sessions/select/', payload, format='json')
    assert allowed.status_code == 200, allowed.content[:300]
    assert allowed.json()['cli_session_id'] == sid

    # The same verified native-store alias must recover its bound cwd on the
    # next turn, not merely pass POST authorization and then lose the folder.
    from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint

    alias_config = {'cli_agents': {'kilocode': {
        'list_store': GEMINI_SESSIONS_STORE, 'list_store_dir': root,
    }}}
    blueprint = CliAgentBlueprint(blueprint_id='cli_agent', config=alias_config)
    alias_params = {'user_key': 'u0', 'agent': 'cli_agent', 'cli': 'kilocode',
                    'conversation_id': allowed.json()['conversation_id']}
    assert blueprint._gemini_bound_workspace(alias_params) == (str(project), None)
    assert blueprint._gemini_resume_guard(alias_params, str(project), 'kilocode') is None


@pytest.mark.parametrize('provider', ['claude', 'gemini', 'pi'])
def test_provider_host_owned_post_denied_in_no_auth_mode(provider, settings):
    settings.ENABLE_API_AUTH = False
    response = APIClient().post('/v1/cli-sessions/select/', {
        'agent': 'cli_agent', 'cli': provider,
        'session_id': '123e4567-e89b-42d3-a456-426614174000',
    }, format='json')
    assert response.status_code == 403
    assert '123e4567' not in response.content.decode()


def test_gemini_start_new_does_not_adopt_existing_session_without_auth(settings):
    settings.ENABLE_API_AUTH = False
    response = APIClient().post('/v1/cli-sessions/select/', {
        'agent': 'cli_agent', 'cli': 'gemini', 'start_new': True,
    }, format='json')
    assert response.status_code == 200
    assert response.json()['cli_session_id'] is None


@pytest.mark.django_db
def test_gemini_verified_project_survives_second_client_and_reload(
    gemini_native_store, settings,
):
    """No browser Folder required after select; fail before any live inference."""
    import asyncio
    import types

    from django.contrib.auth import get_user_model

    from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint
    from swarm.core.chat_store import user_key_for

    project, other, sid, _ = gemini_native_store
    settings.ENABLE_API_AUTH = True
    first = _staff_client(username='gemini-next-client')
    selected = first.post('/v1/cli-sessions/select/', {
        'agent': 'cli_agent', 'cli': 'gemini', 'session_id': sid, 'folder': str(project),
    }, format='json')
    assert selected.status_code == 200
    cid = selected.json()['conversation_id']
    operator = get_user_model().objects.get(username='gemini-next-client')
    user_key = user_key_for(operator)

    # A separate API client can recover the thread, independent of the first
    # client's browser storage. No real CLI child is created.
    second = APIClient()
    second.force_authenticate(user=operator)
    listed = second.get('/v1/cli-sessions/', {'agent': 'cli_agent', 'cli': 'gemini',
                                               'folder': str(project)})
    assert listed.status_code == 200
    assert [row['id'] for row in listed.json()['sessions']] == [sid]

    blueprint = CliAgentBlueprint(blueprint_id='cli_agent')
    params = {'user_key': user_key, 'agent': 'cli_agent',
              'conversation_id': cid, 'cli': 'gemini'}
    observed = []

    async def capture(_self, _messages, _params, _prompt, workdir, **_kwargs):
        observed.append(workdir)
        yield {'synthetic': True}

    blueprint._run_cli_turn_in_workdir = types.MethodType(capture, blueprint)

    async def run_once(p):
        chunks = []
        async for chunk in blueprint._run_cli_turn(
            [{'role': 'user', 'content': 'synthetic resume check'}], dict(p),
        ):
            chunks.append(chunk)
        return chunks

    # Reload equivalent: fresh server-side blueprint, no Folder supplied in
    # the WebSocket params. The thread's own durable record chooses the cwd.
    result = asyncio.run(run_once(params))
    assert observed == [str(project)]
    assert result == [{'synthetic': True}]
    assert blueprint._gemini_resume_guard(params, str(project)) is None
    assert 'mismatch' in blueprint._gemini_resume_guard(params, str(other)).lower()

    # Another client's stale Folder must fail rather than move the old native
    # session into a different project and invoke a model.
    observed.clear()
    error = asyncio.run(run_once({**params, 'folder': str(other)}))
    assert not observed
    assert error and 'mismatch' in str(error[0]).lower()

    # The second client can still list the original project; no client-local
    # state was changed by server-side binding verification.
    assert second.get('/v1/cli-sessions/', {
        'cli': 'gemini', 'folder': str(project),
    }).status_code == 200


@pytest.mark.django_db
def test_gemini_next_turn_rechecks_native_file_before_dispatch(
    gemini_native_store, settings,
):
    from django.contrib.auth import get_user_model

    from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint
    from swarm.core.chat_store import user_key_for
    from swarm.core.cli_session_stores import gemini_project_bucket

    project, _other, sid, _ = gemini_native_store
    settings.ENABLE_API_AUTH = True
    client = _staff_client(username='gemini-native-gate')
    response = client.post('/v1/cli-sessions/select/', {
        'cli': 'gemini', 'session_id': sid, 'folder': str(project),
    }, format='json')
    assert response.status_code == 200
    cid = response.json()['conversation_id']
    user = get_user_model().objects.get(username='gemini-native-gate')
    params = {'user_key': user_key_for(user), 'agent': 'cli_agent',
              'cli': 'gemini', 'conversation_id': cid}
    blueprint = CliAgentBlueprint(blueprint_id='cli_agent')
    assert blueprint._gemini_resume_guard(params, str(project)) is None
    native_dir = project.parent / 'gemini-tmp' / gemini_project_bucket(str(project)) / 'chats'
    for candidate in native_dir.iterdir():
        candidate.unlink()  # exclusively synthetic pytest fixture
    assert 'absent or invalid' in blueprint._gemini_resume_guard(params, str(project))


@pytest.mark.django_db
def test_gemini_default_thread_resume_without_conversation_id_is_project_bound(
    settings, tmp_path, monkeypatch,
):
    """No-cid clients cannot escape the same native project guard as a cid client."""
    import asyncio
    import types

    from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint
    from swarm.core.cli_session_stores import gemini_project_bucket
    from swarm.core.cli_sessions import (
        get_cli_session_workspace,
        put_cli_session,
    )

    settings.ENABLE_API_AUTH = True
    sid = '123e4567-e89b-42d3-a456-426614174000'
    project = tmp_path / 'native-project'
    other = tmp_path / 'unrelated-project'
    project.mkdir()
    other.mkdir()
    root = tmp_path / 'provider-store'
    chats = root / gemini_project_bucket(project) / 'chats'
    chats.mkdir(parents=True)
    session = chats / 'session-synthetic.json'
    session.write_text(json.dumps({
        'sessionId': sid, 'projectHash': gemini_project_bucket(project), 'messages': [],
    }), encoding='utf-8')
    monkeypatch.setenv('SWARM_GEMINI_SESSIONS_DIR', str(root))
    params = {'user_key': 'synthetic-no-cid', 'agent': 'cli_agent', 'cli': 'gemini'}
    blueprint = CliAgentBlueprint(blueprint_id='cli_agent')
    observed = []

    async def capture(_self, _messages, _params, _prompt, workdir, **_kwargs):
        observed.append(workdir)
        yield {'synthetic': True}

    blueprint._run_cli_turn_in_workdir = types.MethodType(capture, blueprint)

    async def run(p):
        return [chunk async for chunk in blueprint._run_cli_turn(
            [{'role': 'user', 'content': 'synthetic only'}], dict(p))]

    # Legacy/default record has an ID without a verified workspace.
    put_cli_session('synthetic-no-cid', 'cli_agent', 'gemini', sid)
    assert get_cli_session_workspace('synthetic-no-cid', 'cli_agent', 'gemini') is None
    assert 'verified' in blueprint._gemini_bound_workspace(params)[1].lower()
    assert 'missing' in blueprint._gemini_resume_guard(params, str(project)).lower()
    result = asyncio.run(run(params))
    assert result and 'verified' in str(result[0]).lower()
    assert observed == []  # no inference/adapter dispatch

    # Once ID and cwd are bound together on the default thread, it is safe.
    put_cli_session('synthetic-no-cid', 'cli_agent', 'gemini', sid, workdir=str(project))
    assert blueprint._gemini_bound_workspace(params) == (str(project), None)
    assert blueprint._gemini_resume_guard(params, str(project)) is None
    assert 'mismatch' in blueprint._gemini_resume_guard(params, str(other)).lower()
    assert asyncio.run(run(params)) == [{'synthetic': True}]
    assert observed == [str(project)]

    observed.clear()
    denied = asyncio.run(run({**params, 'folder': str(other)}))
    assert not observed
    assert 'mismatch' in str(denied[0]).lower()

    session.unlink()
    assert 'absent or invalid' in blueprint._gemini_resume_guard(params, str(project))
    # Exercise the actual pre-adapter dispatch guard (not the mocked capture).
    async def dispatch_missing_native():
        return [chunk async for chunk in CliAgentBlueprint(
            blueprint_id='cli_agent',
        )._run_cli_turn_in_workdir(
            [{'role': 'user', 'content': 'synthetic only'}],
            dict(params), 'synthetic prompt', str(project), stream=True,
        )]

    # Synthetic route only: the test environment has no configured CLI seats.
    # Return a Gemini candidate but let the real pre-adapter guard run first.
    from swarm.blueprints.common import cli_fusion_support as support
    with monkeypatch.context() as scoped:
        scoped.setattr(support, 'resolve_failover_chain', lambda *_a, **_kw: ['gemini'])
        result = asyncio.run(dispatch_missing_native())
    assert result and 'absent or invalid' in str(result[0]).lower()


@pytest.mark.django_db
def test_list_binds_the_callers_principal_for_section_folders_and_releases_it(
    api_client, monkeypatch
):
    """Inherited section folders resolve against the caller's layout, only for the request."""
    from django.contrib.auth import get_user_model

    from swarm.core import agent_folder
    from swarm.core.user_preferences import preference_identity  # noqa: F401

    seen = {}

    def fake_list(*_a, **_k):
        seen["principal"] = agent_folder._SECTION_PRINCIPAL.get()
        return {"object": "cli_session_list", "sessions": []}

    monkeypatch.setattr("swarm.core.cli_session_select.list_cli_sessions", fake_list)
    user = get_user_model().objects.create_user("alice", password="x")
    api_client.force_authenticate(user=user)
    response = api_client.get("/v1/cli-sessions/?agent=cli_agent&cli=kilocode")
    assert response.status_code == 200
    assert seen["principal"] == "user:alice"
    assert agent_folder._SECTION_PRINCIPAL.get() is None


@pytest.mark.django_db
def test_principal_binding_does_not_leak_on_unhandled_view_exception(
    api_client, monkeypatch
):
    """An unhandled error in a view handler must still release _SECTION_PRINCIPAL."""
    from django.contrib.auth import get_user_model

    from swarm.core import agent_folder

    def boom(*_a, **_k):
        raise RuntimeError("simulated crash inside handler")

    monkeypatch.setattr("swarm.core.cli_session_select.list_cli_sessions", boom)
    user = get_user_model().objects.create_user("bob", password="x")
    api_client.force_authenticate(user=user)

    with pytest.raises(RuntimeError, match="simulated crash"):
        api_client.get("/v1/cli-sessions/?agent=cli_agent&cli=kilocode")

    assert agent_folder._SECTION_PRINCIPAL.get() is None


def test_unentered_section_binding_is_not_exited(monkeypatch):
    """A failed enter must not be exited. That raises 'generator didn't yield'."""
    from swarm.views.cli_sessions_api import _SectionPrincipalMixin

    exits: list[object] = []

    class _Binding:
        def __enter__(self):
            raise RuntimeError("enter failed")

        def __exit__(self, *_args):
            exits.append(True)
            return False

    class _Base:
        def dispatch(self, request, *args, **kwargs):
            self.initial(request, *args, **kwargs)
            return "ok"

        def initial(self, request, *args, **kwargs):
            return None

        def finalize_response(self, request, response, *args, **kwargs):
            return response

    class _Host(_SectionPrincipalMixin, _Base):
        pass

    monkeypatch.setattr(
        "swarm.core.agent_folder.bind_section_principal",
        lambda _principal: _Binding(),
    )
    monkeypatch.setattr(
        "swarm.core.user_preferences.preference_identity",
        lambda _request: (None, "user:alice", False),
    )
    with pytest.raises(RuntimeError, match="enter failed"):
        _Host().dispatch(object())
    assert exits == []

def test_quick_workspace_operator_scope_path_history_and_idempotent_selection(tmp_path, monkeypatch, settings):
    from urllib.parse import quote
    from swarm.core.quick_workspace import host_workspace_key
    from swarm.views import blueprint_library_views

    settings.ENABLE_API_AUTH = True
    settings.SWARM_CLI_SESSION_STORE_OPERATOR_ONLY = True
    settings.SWARM_API_KEYS = []
    monkeypatch.setattr("swarm.auth.configured_token_principals", lambda: frozenset())
    monkeypatch.setattr("swarm.views.cli_sessions_api._swarm_config", lambda: {
        "cli_agents": {"grok": {"cmd": ["grok", "-p"], "acp_mode": "raw"}}
    })
    monkeypatch.setattr(blueprint_library_views, "get_user_blueprint_library", lambda: {})
    allowed = tmp_path / "allowed"
    original = allowed / "original"
    other = allowed / "other"
    outside = tmp_path / "outside"
    for d in [original, other, outside]:
        d.mkdir(parents=True)
    monkeypatch.setenv("SWARM_FS_BROWSE_ROOTS", str(allowed))
    monkeypatch.delenv("ALLOW_UNRESTRICTED_WORKDIR", raising=False)
    native_store = tmp_path / "grok-sessions"
    monkeypatch.setenv("SWARM_GROK_SESSIONS_DIR", str(native_store))
    sid = "fixture-native-session"
    history = native_store / quote(str(original), safe="") / sid / "chat_history.jsonl"
    history.parent.mkdir(parents=True)
    data = [ {"type": "user", "content": "fixture question"}, {"type": "assistant", "content": "fixture answer"} ]
    history.write_text("\n".join(json.dumps(row) for row in data) + "\n")
    # Discovery is a fixture list; native metadata/selection/transcript reader is real.
    monkeypatch.setattr("swarm.core.cli_session_select.list_cli_sessions", lambda *a, **k: {
        "object": "cli_session_list", "sessions": [{"id": sid}, {"id": "unknown-session"}], "recent": []
    })
    client = _staff_client(username="folder-operator")
    actor = client.handler._force_user
    user_key = chat_store.user_key_for(actor)
    qs = {"agent": "grok_agent", "cli": "grok", "workspace": "1"}
    host = host_workspace_key()
    assert APIClient().get("/v1/cli-sessions/", qs).status_code in (401, 403)
    assert client.get("/v1/cli-sessions/", qs).json()["available"] is True
    assert client.get("/v1/cli-sessions/", {**qs, "path": str(outside), "host": host}).status_code == 400
    assert client.get("/v1/cli-sessions/", {**qs, "path": str(other), "host": "wrong"}).status_code == 409
    assert client.get("/v1/cli-sessions/", {**qs, "path": str(other), "host": host}).json()["path"] == str(other)
    assert client.get("/v1/fs/directories/", {"path": str(other), "host": host}).status_code == 200
    assert client.get("/v1/fs/directories/", {"path": str(other), "host": "wrong"}).status_code == 409
    list_result = client.get("/v1/cli-sessions/", {"agent": "grok_agent", "cli": "grok", "workspace_history": "1"}).json()
    assert list_result["sessions"][0]["workspace"] == {"state": "ready", "path": str(original)}
    assert list_result["sessions"][1]["workspace"] == {"state": "unknown"}
    select_url = "/v1/cli-sessions/select/"
    req = {"agent": "grok_agent", "cli": "grok", "quick_workspace": True, "workspace_host": host,
           "session_id": sid, "folder": str(other)}
    assert client.post(select_url, {**req, "workspace_host": "wrong"}, format="json").status_code == 409
    before = list(tmp_path.glob("**/*.json"))
    assert client.post(select_url, {**req, "session_id": "unknown-session"}, format="json").status_code == 400
    for invalid_new in ("true", "false", 1, None):
        refused = client.post(
            select_url, {**req, "session_id": None, "start_new": invalid_new}, format="json"
        )
        assert refused.status_code == 400
        assert "start_new must be a boolean" in refused.json()["error"]

    assert list(tmp_path.glob("**/*.json")) == before
    result = client.post(select_url, req, format="json")
    assert result.status_code == 200, result.content
    row = result.json()
    assert row["folder"] == str(original) and row["import"] == "full"
    assert row["cli_session_id"] == sid
    cid = row["conversation_id"]
    rec = chat_store.load(user_key, "grok_agent", conversation_id=cid)
    pins = rec["cli_session_workspaces"]
    assert pins["grok"] == pins["quick_workspace"] == pins[host] == str(original)
    assert client.get("/v1/cli-sessions/", {**qs, "conversation_id": cid}).json()["current"]["path"] == str(original)
    again = client.post(select_url, {**req, "from_conversation_id": cid}, format="json").json()
    assert again["same_session"] is True and again["conversation_id"] == cid
    # A folder change alone is read-only; an explicit New creates a new Swarm
    # conversation with no provider id, preserving the selected native one.
    assert client.get("/v1/cli-sessions/", {**qs, "path": str(other), "host": host}).status_code == 200
    fresh = client.post(select_url, {**req, "start_new": True, "from_conversation_id": cid}, format="json").json()
    assert fresh["conversation_id"] != cid and fresh["folder"] == str(other)
    assert fresh["cli_session_id"] is None
    assert chat_store.load(user_key, "grok_agent", conversation_id=cid)["cli_sessions"]["grok"] == sid
    assert history.read_text() == "\n".join(json.dumps(row) for row in data) + "\n"


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize(("cli", "flag"), [("agy", "--conversation"), ("grok", "--resume")])
def test_quick_workspace_dispatch_uses_only_confirmed_native_binding(tmp_path, monkeypatch, settings, cli, flag):
    """Run the real select/reopen/argv path up to a strictly local fixture runner."""
    import asyncio
    from contextlib import closing
    import sqlite3
    from urllib.parse import quote

    from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint
    from swarm.core.cli_adapter import EXACT_RESUME_MODE, CliAdapter, CliResult, CliStreamChunk
    from swarm.core.cli_sessions import put_cli_session
    from swarm.core.quick_workspace import host_workspace_key
    from swarm.views import blueprint_library_views

    settings.ENABLE_API_AUTH = True
    settings.SWARM_CLI_SESSION_STORE_OPERATOR_ONLY = True
    config = {"cli_agents": {cli: {"cmd": [cli, "-p", "{prompt}"], "acp_mode": "raw"}},
              "cli_fusion": {"default_cli": cli}}
    monkeypatch.setattr("swarm.views.cli_sessions_api._swarm_config", lambda: config)
    monkeypatch.setattr(blueprint_library_views, "get_user_blueprint_library", lambda: {})
    allowed = tmp_path / "allowed"
    project = allowed / "selected"
    other = allowed / "different"
    for folder in (project, other):
        folder.mkdir(parents=True)
    monkeypatch.setenv("SWARM_FS_BROWSE_ROOTS", str(allowed))
    monkeypatch.delenv("ALLOW_UNRESTRICTED_WORKDIR", raising=False)
    sid = "a960100c-b1a8-4520-8cfb-fafea20cf206"
    if cli == "agy":
        # Model the actual AGY executable home/store contract; no process is
        # invoked, because stream_run is recorded by the fixture below.
        home = tmp_path / "agy-home"
        home.mkdir()
        monkeypatch.setenv("HOME", str(home))
        root = home / ".gemini" / "antigravity-cli" / "conversations"
        root.mkdir(parents=True)
        exe = home / "agy"
        exe.touch()
        monkeypatch.setattr("swarm.core.cli_catalog.which_cli", lambda name: str(exe) if name == "agy" else None)
        monkeypatch.setenv("SWARM_AGY_CONVERSATIONS_DIR", str(root))
        native = root / f"{sid}.db"
        with closing(sqlite3.connect(native)) as db:
            db.execute("CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB, step_format INTEGER)")
            text = b"Verify the exact selected fixture conversation."
            db.execute("INSERT INTO steps VALUES (0, 14, ?, 0)", (text + b"\0" + text,))
            db.commit()
        with closing(sqlite3.connect(root.parent / "conversation_summaries.db")) as db:
            db.execute("CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT)")
            db.execute("INSERT INTO conversation_summaries VALUES (?, ?)", (sid, json.dumps([project.as_uri()])))
            db.commit()
    else:
        root = tmp_path / "grok"
        monkeypatch.setenv("SWARM_GROK_SESSIONS_DIR", str(root))
        native = root / quote(str(project), safe="") / sid / "chat_history.jsonl"
        native.parent.mkdir(parents=True)
        native.write_text(json.dumps({"type": "user", "content": "Verify the selected fixture conversation."}) + "\n")

    client = _staff_client(username=f"resume-{cli}")
    user_key = chat_store.user_key_for(client.handler._force_user)
    seat = f"{cli}_agent"
    response = client.post("/v1/cli-sessions/select/", {
        "agent": seat, "cli": cli, "quick_workspace": True, "workspace_host": host_workspace_key(),
        "session_id": sid, "folder": str(other),
    }, format="json")
    assert response.status_code == 200, response.content
    selected = response.json()
    cid = selected["conversation_id"]
    assert selected["folder"] == str(project)
    assert selected["cli_session_id"] == sid
    stored_before = chat_store.load(user_key, seat, conversation_id=cid)
    provider_before = native.read_bytes()
    calls = []
    provider_reply = sid
    provider_started_fresh = False

    async def synthetic_run(adapter, prompt, *, workdir, session_id, session_mode, **kwargs):
        argv, _ = adapter._build_invocation(prompt, workdir, session_id, session_mode=session_mode)
        calls.append((argv, workdir, session_id, session_mode))
        yield CliStreamChunk(final=True, result=CliResult(adapter.name, ok=True, text="Synthetic confirmed answer",
                                                        session_id=provider_reply, fresh_session=provider_started_fresh))

    monkeypatch.setattr(CliAdapter, "is_available", lambda *_: True)
    monkeypatch.setattr(CliAdapter, "stream_run", synthetic_run)

    async def collect():
        blueprint = CliAgentBlueprint(config=config)
        blueprint.set_params({"user_key": user_key, "agent": seat, "cli": cli, "conversation_id": cid,
                              "folder": str(other)})
        return [chunk async for chunk in blueprint.run(
            [{"role": "user", "content": "Synthetic continuation only."}], stream=True,
        )]

    accepted = asyncio.run(collect())
    if cli == "grok":
        assert calls == []
        assert "authorization" in str(accepted)
        assert chat_store.load(user_key, seat, conversation_id=cid)["cli_sessions"][cli] == sid
        assert native.read_bytes() == provider_before
        return
    assert len(calls) == 1
    argv, workdir, invoked_sid, mode = calls.pop()
    assert argv[argv.index(flag) + 1] == invoked_sid == sid
    assert workdir == str(project)
    assert mode == EXACT_RESUME_MODE
    assert "Synthetic confirmed answer" in str(accepted)

    other_sid = "a960100c-b1a8-4520-8cfb-fafea20cf207"
    for provider_reply, provider_started_fresh in ((None, False), (other_sid, False), (sid, True)):
        refused = asyncio.run(collect())
        assert len(calls) == 1  # no retry or new provider session
        calls.clear()
        assert "did not confirm" in str(refused)
        assert "Synthetic confirmed answer" not in str(refused)
        assert "Resumed" not in str(refused) and "Started a new" not in str(refused)

    original_prepare = CliAgentBlueprint._prepare_cli_turn

    def change_binding_during_preparation(blueprint, *args, **kwargs):
        prepared = original_prepare(blueprint, *args, **kwargs)
        put_cli_session(user_key, seat, cli, other_sid, conversation_id=cid, workdir=str(project))
        return prepared

    with monkeypatch.context() as scoped:
        scoped.setattr(CliAgentBlueprint, "_prepare_cli_turn", change_binding_during_preparation)
        refused = asyncio.run(collect())
    assert calls == []
    assert "selected native route changed" in str(refused)
    assert chat_store.load(user_key, seat, conversation_id=cid)["cli_sessions"][cli] == other_sid
    put_cli_session(user_key, seat, cli, sid, conversation_id=cid, workdir=str(project))

    displaced = allowed / "displaced"

    def move_folder_during_preparation(blueprint, *args, **kwargs):
        prepared = original_prepare(blueprint, *args, **kwargs)
        project.rename(displaced)
        return prepared

    try:
        with monkeypatch.context() as scoped:
            scoped.setattr(CliAgentBlueprint, "_prepare_cli_turn", move_folder_during_preparation)
            refused = asyncio.run(collect())
        assert calls == []
        assert "original working folder is unavailable" in str(refused)
    finally:
        if displaced.exists():
            displaced.rename(project)

    if cli == "agy":
        with closing(sqlite3.connect(root.parent / "conversation_summaries.db")) as db:
            db.execute("UPDATE conversation_summaries SET workspace_uris = ?", (json.dumps([other.as_uri()]),))
            db.commit()
    else:
        moved = root / quote(str(other), safe="") / sid / native.name
        moved.parent.mkdir(parents=True)
        native.rename(moved)
        native = moved
    refused = asyncio.run(collect())
    assert calls == []
    assert "original working folder could not be verified" in str(refused)
    assert chat_store.load(user_key, seat, conversation_id=cid)["cli_sessions"][cli] == sid

    put_cli_session(user_key, seat, cli, None, conversation_id=cid)
    refused = asyncio.run(collect())
    assert calls == []
    assert "has no verified native session" in str(refused)
    assert "Started a new" not in str(refused)
    assert chat_store.load(user_key, seat, conversation_id=cid)["messages"] == stored_before["messages"]
    assert native.read_bytes() == provider_before


def test_agy_titles_only_reach_operator(tmp_path, settings, monkeypatch):
    import sqlite3
    from contextlib import closing

    from django.contrib.auth import get_user_model

    settings.ENABLE_API_AUTH = True
    monkeypatch.setattr("swarm.views.cli_sessions_api._swarm_config", lambda: {})
    root = tmp_path / "agy-conversations"
    root.mkdir()
    sid = "a960100c-b1a8-4520-8cfb-fafea20cf206"
    (root / f"{sid}.db").touch()
    with closing(sqlite3.connect(tmp_path / "conversation_summaries.db")) as db:
        db.execute("CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT)")
        db.execute("INSERT INTO conversation_summaries VALUES (?, ?)", (sid, "Private project"))
        db.commit()
    url = "/v1/cli-sessions/?agent=agy_agent&cli=agy"
    operator = _staff_client(username="operator-agy")
    assert operator.get(url).json()["sessions"][0]["title"] == "Private project"
    assert operator.get(url + "&titles=0").json()["sessions"][0]["title"] == sid
    tenant = APIClient()
    tenant.force_authenticate(user=get_user_model().objects.create_user("other-tenant"))
    denied = tenant.get(url)
    assert denied.status_code == 403
    assert b"Private project" not in denied.content and sid.encode() not in denied.content



def test_qwen_native_picker_restore_and_stale_rejection(tmp_path, settings, monkeypatch):
    from swarm.core import qwen_native_picker
    from swarm.models import ChatConversation

    settings.ENABLE_API_AUTH = True
    monkeypatch.setattr("swarm.auth.configured_token_principals", lambda: frozenset())
    settings.SWARM_API_KEYS = []
    sid = "11111111-2222-4333-8444-555555555555"
    root = tmp_path / "projects"
    cwd = tmp_path / "real-folder"
    cwd.mkdir()
    path = root / "escaped" / "chats" / (sid + ".jsonl")
    path.parent.mkdir(parents=True)
    path.write_text("\n".join(json.dumps({
        "sessionId": sid, "cwd": str(cwd), "type": kind,
        "message": {"role": role, "parts": [{"text": message}]}
    }) for kind, role, message in (
        ("user", "user", "fixture question"),
        ("assistant", "model", "fixture answer"),
    )) + "\n")
    raw = json.dumps({"sessionId": sid, "cwd": str(cwd), "filePath": str(path),
                      "customTitle": "Qwen native title", "mtime": 1798547439410})
    monkeypatch.setattr(qwen_native_picker, "local_route", lambda cli, config: ("qwen", root) if cli == "qwen" else None)
    monkeypatch.setattr(qwen_native_picker, "native_output", lambda route, scope: raw if scope == str(cwd) else "")
    url = "/v1/cli-sessions/?agent=qwen_agent&cli=qwen&folder=" + str(cwd)
    denied = APIClient().get(url)
    assert denied.status_code in (401, 403)
    client = _staff_client(username="operator-qwen-native")
    listed = client.get(url)
    assert listed.status_code == 200, listed.json()
    assert listed.json()["sessions"][0]["folder"] == str(cwd)
    assert listed.json()["sessions"][0]["title"] == "Qwen native title"
    assert listed.json()["recent"] == []
    body = {"agent": "qwen_agent", "cli": "qwen", "session_id": sid, "folder": str(cwd)}
    selected = client.post("/v1/cli-sessions/select/", body, format="json")
    assert selected.status_code == 200, selected.json()
    cid = selected.json()["conversation_id"]
    record = ChatConversation.objects.get(conversation_id=cid, agent_id="qwen_agent")
    assert any(event.get("kind") == "native_history_readonly" for event in record.ui_events)
    again = client.post("/v1/cli-sessions/select/", body, format="json")
    assert again.status_code == 200 and again.json()["conversation_id"] == cid


def test_raw_omp_exact_native_context_requires_operator_and_reuses_binding(tmp_path, settings, monkeypatch):
    from swarm.models import ChatConversation
    from swarm.views import cli_sessions_api

    settings.ENABLE_API_AUTH = True
    settings.SWARM_API_KEYS = []
    monkeypatch.setattr("swarm.auth.configured_token_principals", lambda: frozenset())
    root = tmp_path / "omp-sessions"
    cwd = tmp_path / "workspace"
    cwd.mkdir()
    directory = root / ("--" + str(cwd).lstrip("/").replace("/", "-") + "--")
    directory.mkdir(parents=True)
    sid = "11111111-2222-4333-8444-555555555555"
    path = directory / ("2026-12-29_" + sid + ".jsonl")
    rows = [
        {"type": "title", "v": 1, "title": "Native OMP fixture title"},
        {"type": "session", "version": 3, "id": sid, "cwd": str(cwd)},
        {"type": "message", "id": "u", "parentId": None, "message": {"role": "user", "content": "OMP fixture question"}},
        {"type": "message", "id": "a", "parentId": "u", "message": {"role": "assistant", "content": "OMP fixture reply"}},
    ]
    path.write_text("".join(json.dumps(row) + "\n" for row in rows))
    monkeypatch.setattr(cli_sessions_api, "_raw_omp_store", lambda _config: root)
    url = "/v1/cli-sessions/?agent=omp_agent&cli=omp&folder=" + str(cwd)
    assert APIClient().get(url).status_code in (401, 403)
    client = _staff_client(username="omp-native-operator")
    listed = client.get(url)
    assert listed.status_code == 200
    assert listed.json()["sessions"][0]["title"] == "Native OMP fixture title"
    body = {"agent": "omp_agent", "cli": "omp", "session_id": sid, "folder": str(cwd)}
    selected = client.post("/v1/cli-sessions/select/", body, format="json")
    assert selected.status_code == 200, selected.json()
    assert [r["content"] for r in selected.json()["turns"]] == ["OMP fixture question", "OMP fixture reply"]
    assert selected.json()["folder"] == str(cwd)
    assert any(r.get("kind") == "native_history_readonly" for r in selected.json()["ui_events"])
    again = client.post("/v1/cli-sessions/select/", body, format="json")
    assert again.status_code == 200 and again.json()["conversation_id"] == selected.json()["conversation_id"]
    from swarm.core.native_gemini_omp_history import is_readonly_binding
    from swarm.core.native_task import resolve_native_task
    from rest_framework.exceptions import NotFound
    record = ChatConversation.objects.get(conversation_id=selected.json()["conversation_id"])
    assert is_readonly_binding(chat_store.user_key_for(record.student), "omp_agent",
                               record.conversation_id, "omp", sid)
    with pytest.raises(NotFound):
        resolve_native_task(record.student, "omp_agent", "omp", sid)
    before = ChatConversation.objects.count()
    path.unlink()
    assert client.post("/v1/cli-sessions/select/", body, format="json").status_code == 409
    assert ChatConversation.objects.count() == before
