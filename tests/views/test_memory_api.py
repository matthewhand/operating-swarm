import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from swarm.core.memory_service import account_memory_principal
from swarm.models.memory import GlobalMemory

pytestmark = pytest.mark.django_db


@pytest.fixture
def api_client():
    User = get_user_model()
    user, _ = User.objects.get_or_create(username="test_operator", is_superuser=True)
    client = APIClient()
    client.force_authenticate(user=user)
    return client, user


def test_memory_crud_endpoints(api_client):
    client, user = api_client

    # 1. POST /v1/memory/ingest (global)
    res_glob = client.post(
        "/v1/memory/ingest/",
        {"content": "Remember to use poetry and flake8", "agent_id": "chat"},
        format="json",
    )
    assert res_glob.status_code == 201
    assert "global_memory" in res_glob.json()
    glob_id = res_glob.json()["global_memory"]["id"]

    # 2. POST /v1/memory/ingest (project)
    res_proj = client.post(
        "/v1/memory/ingest/",
        {"content": "Project beta uses SQLite3", "project_id": "beta-project", "agent_id": "chat"},
        format="json",
    )
    assert res_proj.status_code == 201
    assert "project_memory" in res_proj.json()
    proj_id = res_proj.json()["project_memory"]["id"]

    # 3. GET /v1/memory/global
    res_get_glob = client.get("/v1/memory/global/")
    assert res_get_glob.status_code == 200
    glob_list = res_get_glob.json()["memories"]
    assert len(glob_list) == 1
    assert glob_list[0]["id"] == glob_id
    assert "poetry and flake8" in glob_list[0]["content"]

    # 4. GET /v1/memory/project/beta-project
    res_get_proj = client.get("/v1/memory/project/beta-project/")
    assert res_get_proj.status_code == 200
    proj_list = res_get_proj.json()["memories"]
    assert len(proj_list) == 1
    assert proj_list[0]["id"] == proj_id
    assert "SQLite3" in proj_list[0]["content"]

    # 5. Filter with query param
    res_filtered = client.get("/v1/memory/global/?query=flake8")
    assert res_filtered.status_code == 200
    assert len(res_filtered.json()["memories"]) == 1

    res_no_match = client.get("/v1/memory/global/?query=nonexistent")
    assert res_no_match.status_code == 200
    assert len(res_no_match.json()["memories"]) == 0

    # 6. DELETE /v1/memory/<entry_id>
    del_res = client.delete(f"/v1/memory/{glob_id}/")
    assert del_res.status_code == 204
    assert not GlobalMemory.objects.filter(id=glob_id).exists()

    # 7. DELETE non-existent -> 404
    del_404 = client.delete(f"/v1/memory/{glob_id}/")
    assert del_404.status_code == 404


def test_memory_ingest_bad_request(api_client):
    client, _ = api_client

    # Empty content
    res = client.post("/v1/memory/ingest/", {"content": "   "}, format="json")
    assert res.status_code == 400
    assert "content is required" in res.json().get("error", "")


def test_memory_principal_isolation():
    User = get_user_model()
    user_a, _ = User.objects.get_or_create(username="tenant_a")
    user_b, _ = User.objects.get_or_create(username="tenant_b")

    client_a = APIClient()
    client_a.force_authenticate(user=user_a)

    client_b = APIClient()
    client_b.force_authenticate(user=user_b)

    # Tenant A creates memory
    res_a = client_a.post("/v1/memory/ingest/", {"content": "Secret A"}, format="json")
    assert res_a.status_code == 201
    entry_a_id = res_a.json()["global_memory"]["id"]

    # Tenant B cannot see it
    res_b_list = client_b.get("/v1/memory/global/")
    assert len(res_b_list.json()["memories"]) == 0

    # Tenant B cannot delete Tenant A's entry
    del_b = client_b.delete(f"/v1/memory/{entry_a_id}/")
    assert del_b.status_code == 404
    assert GlobalMemory.objects.filter(id=entry_a_id).exists()


def test_scope_endpoint_uses_saved_workspace_and_separates_same_basenames(tmp_path, settings):
    from swarm.models.preferences import UserPreference

    settings.ENABLE_API_AUTH = True
    users = get_user_model()
    api = APIClient()
    owner = users.objects.create_user(username="workspace-owner")
    other = users.objects.create_user(username="workspace-other")
    folders = [tmp_path / side / "workspace" for side in ("left", "right")]
    for user, folder in zip((owner, other), folders, strict=True):
        folder.mkdir(parents=True)
        UserPreference.objects.create(
            user=user, principal=f"user:{user.username}",
            values={"rail_sections": {
                "sections": [{"id": "section-proof", "name": "Proof", "folder": str(folder)}],
                "membership": {"api_agent": "section-proof"},
            }},
        )
    api.force_authenticate(user=owner)
    response = api.get("/v1/memory/scope", {"agent_id": "api_agent", "folder": str(folders[1])})
    assert response.status_code == 200
    first = response.json()["project_id"]
    assert first.startswith("workspace:") and str(folders[0]) not in response.content.decode()
    assert api.get("/v1/memory/scope", {"agent_id": "cli_agent"}).json()["project_id"] == ""
    api.force_authenticate(user=other)
    second = api.get("/v1/memory/scope", {"agent_id": "api_agent"}).json()["project_id"]
    assert second.startswith("workspace:") and first != second


def test_unowned_and_shared_sessions_cannot_access_durable_memory(settings):
    settings.ENABLE_API_AUTH = False
    guest = APIClient()
    shared = APIClient()
    shared_user = get_user_model().objects.create_user(username="configured-shared-alias")
    shared_user.swarm_shared_login = True
    shared.force_authenticate(user=shared_user)
    seeded = GlobalMemory.objects.create(principal=account_memory_principal(shared_user.pk), content="Synthetic private row")
    for client in (guest, shared):
        assert client.get("/v1/memory/global").status_code == 403
        assert client.get("/v1/memory/scope", {"agent_id": "api_agent"}).status_code == 403
        assert client.post("/v1/memory/ingest", {"content": "Synthetic unowned write"}, format="json").status_code == 403
        assert client.delete(f"/v1/memory/{seeded.pk}").status_code == 403
    assert GlobalMemory.objects.filter(pk=seeded.pk).exists()


def test_reused_username_cannot_read_or_delete_prior_or_legacy_durable_memory():
    user = get_user_model().objects.create_user(username="memory-recycled")
    client = APIClient()
    client.force_authenticate(user=user)
    created = client.post("/v1/memory/ingest", {"content": "Former account memory"}, format="json")
    assert created.status_code == 201
    prior = created.json()["global_memory"]["id"]
    legacy = GlobalMemory.objects.create(principal="user:memory-recycled", content="Legacy ownership unverified")
    user.delete()
    new = get_user_model().objects.create_user(username="memory-recycled")
    client.force_authenticate(user=new)
    assert client.get("/v1/memory/global").json()["memories"] == []
    for memory_id in (prior, legacy.pk):
        assert client.delete(f"/v1/memory/{memory_id}").status_code == 404
        assert GlobalMemory.objects.filter(pk=memory_id).exists()
