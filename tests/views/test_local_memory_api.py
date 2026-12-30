"""HTTP contract for Django-local API-seat memory."""

from __future__ import annotations

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from swarm.auth import token_principal
from swarm.core.local_memory import set_ingest_probe
from swarm.models import LocalMemory, LocalMemoryGrant, UserPreference

TOKEN = "local-memory-token-aaa"
OTHER = "local-memory-token-bbb"
ROTATED = "local-memory-token-ccc"
PROJECT = "/opt/swarm/workspace/demo"
OTHER_PROJECT = "/opt/swarm/workspace/other"
GLOBAL_LIST = "/v1/memory/local/global/?seat=api_agent"
GLOBAL_INGEST = "/v1/memory/local/global/ingest/"
PROJECT_LIST = "/v1/memory/local/project/"
PROJECT_INGEST = "/v1/memory/local/project/ingest/"


def _bearer(token: str = TOKEN) -> APIClient:
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {token}")
    return client


def _api_key(token: str = TOKEN) -> APIClient:
    client = APIClient()
    client.credentials(HTTP_X_API_KEY=token)
    return client


def _member(principal: str, folder: str) -> None:
    UserPreference.objects.create(
        principal=principal,
        values={
            "rail_sections": {
                "sections": [{"id": "work", "name": "Work", "folder": folder}],
                "membership": {"api_agent": "work"},
            }
        },
    )


def _binding(projects: list[str], *, global_enabled: bool = True) -> dict:
    return {"seat": "api_agent", "global": global_enabled, "projects": projects}


@pytest.fixture
def granted(settings):
    settings.ENABLE_API_AUTH = True
    settings.SWARM_API_KEY = TOKEN
    settings.SWARM_API_KEYS = [TOKEN, OTHER]
    principal = token_principal(TOKEN)
    other = token_principal(OTHER)
    settings.LOCAL_MEMORY_BINDINGS = {
        principal: _binding([PROJECT]),
        other: _binding([OTHER_PROJECT]),
    }
    _member(principal, PROJECT)
    _member(other, OTHER_PROJECT)
    return {"principal": principal, "other": other}


@pytest.fixture
def clear_probe():
    yield
    set_ingest_probe(None)


def test_default_bindings_are_empty():
    from django.conf import settings

    assert settings.LOCAL_MEMORY_BINDINGS == {}


@pytest.mark.django_db
def test_anonymous_is_401_and_not_an_empty_list():
    response = APIClient().get(GLOBAL_LIST)
    assert response.status_code == 401
    body = response.json()
    assert "data" not in body
    assert body["detail"]


@pytest.mark.django_db
def test_bearer_and_api_key_round_trip_global_memory(granted):
    created = _bearer().post(
        GLOBAL_INGEST,
        {"seat": "api_agent", "title": "Note", "content": "Keep the local note."},
        format="json",
    )
    assert created.status_code == 201
    row = created.json()
    assert row["object"] == "global_memory"
    assert row["tier"] == "global"
    assert "getzep_id" not in row
    assert granted["principal"] not in created.content.decode()

    listed = _api_key().get(GLOBAL_LIST)
    assert listed.status_code == 200
    body = listed.json()
    assert body["object"] == "list"
    assert [item["id"] for item in body["data"]] == [row["id"]]

    deleted = _bearer().delete(f"/v1/memory/local/global/{row['id']}/?seat=api_agent")
    assert deleted.status_code == 204
    assert _bearer().get(GLOBAL_LIST).json()["data"] == []


@pytest.mark.django_db
@pytest.mark.usefixtures("granted")
def test_client_supplied_remote_id_is_not_stored():
    created = _bearer().post(
        GLOBAL_INGEST,
        {"seat": "api_agent", "content": "Local only.", "getzep_id": "remote-row"},
        format="json",
    )
    assert created.status_code == 201
    stored = LocalMemory.objects.get(id=created.json()["id"])
    assert stored.getzep_id == ""


@pytest.mark.django_db
def test_remote_owned_row_is_hidden_and_not_deleted(granted):
    remote = LocalMemory.objects.create(
        tier="global",
        owner_principal=granted["principal"],
        project_key="",
        content="provider owned",
        getzep_id="remote-row",
    )
    listed = _bearer().get(GLOBAL_LIST)
    assert listed.status_code == 200
    assert listed.json()["data"] == []
    deleted = _bearer().delete(f"/v1/memory/local/global/{remote.id}/?seat=api_agent")
    assert deleted.status_code == 404
    assert LocalMemory.objects.filter(pk=remote.pk, getzep_id="remote-row").exists()


@pytest.mark.django_db
@pytest.mark.usefixtures("granted")
def test_rotated_token_fails_closed(settings):
    settings.SWARM_API_KEY = ROTATED
    settings.SWARM_API_KEYS = [ROTATED]
    assert _bearer(TOKEN).get(GLOBAL_LIST).status_code == 401
    assert _bearer(ROTATED).get(GLOBAL_LIST).status_code == 403
    assert LocalMemory.objects.count() == 0


@pytest.mark.django_db
def test_inactive_session_fails_closed(settings):
    settings.ENABLE_API_AUTH = True
    settings.SWARM_API_KEY = TOKEN
    settings.SWARM_API_KEYS = [TOKEN]
    user = get_user_model().objects.create_user("mem-inactive", password="pw", is_active=False)
    principal = f"user:{user.username}"
    settings.LOCAL_MEMORY_BINDINGS = {principal: _binding([PROJECT])}
    client = APIClient()
    client.force_authenticate(user=user)
    response = client.get(GLOBAL_LIST)
    assert response.status_code == 403
    assert PROJECT not in response.content.decode()


@pytest.mark.django_db
def test_session_csrf_positive_and_negative(settings):
    settings.ENABLE_API_AUTH = True
    settings.SWARM_API_KEY = TOKEN
    settings.SWARM_API_KEYS = [TOKEN]
    user = get_user_model().objects.create_user("mem-session", password="pw-session")
    principal = f"user:{user.username}"
    settings.LOCAL_MEMORY_BINDINGS = {principal: _binding([PROJECT])}
    _member(principal, PROJECT)
    client = APIClient(enforce_csrf_checks=True)
    client.force_login(user)
    denied = client.post(
        GLOBAL_INGEST,
        {"seat": "api_agent", "content": "should not land"},
        format="json",
    )
    assert denied.status_code == 403
    assert LocalMemory.objects.count() == 0

    client.get("/login/")
    client.defaults["HTTP_X_CSRFTOKEN"] = client.cookies["csrftoken"].value
    allowed = client.post(
        GLOBAL_INGEST,
        {"seat": "api_agent", "content": "session note"},
        format="json",
    )
    assert allowed.status_code == 201
    assert allowed.json()["object"] == "global_memory"
    assert LocalMemory.objects.filter(owner_principal=principal).count() == 1


@pytest.mark.django_db
@pytest.mark.usefixtures("granted")
def test_fabricated_seat_is_forbidden():
    response = _bearer().post(
        GLOBAL_INGEST,
        {"seat": "made-up-seat", "content": "nope"},
        format="json",
    )
    assert response.status_code == 403
    assert LocalMemory.objects.count() == 0
    missing = _bearer().post(GLOBAL_INGEST, {"content": "nope"}, format="json")
    assert missing.status_code == 403


@pytest.mark.django_db
def test_malformed_settings_binding_denies_even_global(settings):
    settings.ENABLE_API_AUTH = True
    settings.SWARM_API_KEY = TOKEN
    settings.SWARM_API_KEYS = [TOKEN]
    principal = token_principal(TOKEN)
    settings.LOCAL_MEMORY_BINDINGS = {
        principal: {
            "seat": "api_agent",
            "global": True,
            "projects": ["//opt/swarm/workspace/demo"],
        }
    }
    response = _bearer().get(GLOBAL_LIST)
    assert response.status_code == 403
    assert "//opt/swarm/workspace/demo" not in response.content.decode()


@pytest.mark.django_db
def test_section_layout_alone_does_not_grant_project_access(settings):
    settings.ENABLE_API_AUTH = True
    settings.SWARM_API_KEY = TOKEN
    settings.SWARM_API_KEYS = [TOKEN]
    settings.LOCAL_MEMORY_BINDINGS = {}
    principal = token_principal(TOKEN)
    _member(principal, PROJECT)
    response = _bearer().get(f"{PROJECT_LIST}?seat=api_agent&project={PROJECT}")
    assert response.status_code == 403
    assert LocalMemoryGrant.objects.count() == 0


@pytest.mark.django_db
def test_grant_without_live_section_denies_project(settings):
    settings.ENABLE_API_AUTH = True
    settings.SWARM_API_KEY = TOKEN
    settings.SWARM_API_KEYS = [TOKEN]
    principal = token_principal(TOKEN)
    settings.LOCAL_MEMORY_BINDINGS = {principal: _binding([PROJECT], global_enabled=False)}
    denied = _bearer().get(f"{PROJECT_LIST}?seat=api_agent&project={PROJECT}")
    assert denied.status_code == 403
    _member(principal, PROJECT)
    allowed = _bearer().get(f"{PROJECT_LIST}?seat=api_agent&project={PROJECT}")
    assert allowed.status_code == 200
    assert allowed.json()["data"] == []


@pytest.mark.django_db
def test_revoked_section_folder_denies_project(granted):
    UserPreference.objects.filter(principal=granted["principal"]).update(
        values={
            "rail_sections": {
                "sections": [
                    {"id": "work", "name": "Work", "folder": OTHER_PROJECT}
                ],
                "membership": {"api_agent": "work"},
            }
        }
    )
    response = _bearer().get(f"{PROJECT_LIST}?seat=api_agent&project={PROJECT}")
    assert response.status_code == 403


@pytest.mark.django_db
@pytest.mark.usefixtures("granted")
def test_conflicting_project_selectors_do_not_write():
    response = _bearer().post(
        f"{PROJECT_INGEST}?seat=api_agent&project={PROJECT}",
        {"seat": "api_agent", "project": OTHER_PROJECT, "content": "conflict"},
        format="json",
    )
    assert response.status_code == 400
    assert LocalMemory.objects.count() == 0


@pytest.mark.django_db
@pytest.mark.usefixtures("granted")
def test_noncanonical_project_is_rejected():
    response = _bearer().post(
        PROJECT_INGEST,
        {
            "seat": "api_agent",
            "project": "//opt/swarm/workspace/demo",
            "content": "nope",
        },
        format="json",
    )
    assert response.status_code == 400
    assert LocalMemory.objects.count() == 0


@pytest.mark.django_db
@pytest.mark.usefixtures("granted")
def test_project_memory_is_scoped_per_principal():
    mine = _bearer().post(
        PROJECT_INGEST,
        {"seat": "api_agent", "project": PROJECT, "content": "mine"},
        format="json",
    )
    assert mine.status_code == 201
    assert mine.json()["object"] == "project_memory"
    theirs = _bearer(OTHER).post(
        PROJECT_INGEST,
        {"seat": "api_agent", "project": OTHER_PROJECT, "content": "theirs"},
        format="json",
    )
    assert theirs.status_code == 201
    listed = _bearer().get(f"{PROJECT_LIST}?seat=api_agent&project={PROJECT}")
    assert [item["content"] for item in listed.json()["data"]] == ["mine"]
    stolen = _bearer().delete(
        f"/v1/memory/local/project/{theirs.json()['id']}/?seat=api_agent&project={PROJECT}"
    )
    assert stolen.status_code == 404
    assert LocalMemory.objects.filter(id=theirs.json()["id"]).exists()

    second = _bearer().post(
        PROJECT_INGEST,
        {"seat": "api_agent", "project": PROJECT, "content": "also mine"},
        format="json",
    )
    removed = _bearer().post(
        "/v1/memory/local/project/delete/",
        {"seat": "api_agent", "project": PROJECT, "id": mine.json()["id"]},
        format="json",
    )
    assert removed.status_code == 204
    remaining = _bearer().get(f"{PROJECT_LIST}?seat=api_agent&project={PROJECT}")
    assert [item["id"] for item in remaining.json()["data"]] == [second.json()["id"]]
    global_delete = _bearer().delete(
        f"/v1/memory/local/global/{second.json()['id']}/?seat=api_agent"
    )
    assert global_delete.status_code == 404
    assert LocalMemory.objects.filter(id=second.json()["id"]).exists()


@pytest.mark.django_db
@pytest.mark.usefixtures("clear_probe")
def test_ingest_rollback_preserves_foreign_rows(granted):
    foreign = LocalMemory.objects.create(
        tier="global",
        owner_principal=granted["other"],
        project_key="",
        content="keep me",
        getzep_id="",
    )

    def boom(_row):
        raise RuntimeError("forced rollback")

    set_ingest_probe(boom)
    with pytest.raises(RuntimeError, match="forced rollback"):
        _bearer().post(
            GLOBAL_INGEST,
            {"seat": "api_agent", "content": "should roll back"},
            format="json",
        )
    assert not LocalMemory.objects.filter(owner_principal=granted["principal"]).exists()
    assert LocalMemory.objects.filter(pk=foreign.pk, content="keep me").exists()


@pytest.mark.django_db
def test_grant_dry_run_is_redacted_and_revocation_fails_closed(settings):
    settings.ENABLE_API_AUTH = True
    settings.SWARM_API_KEY = TOKEN
    settings.SWARM_API_KEYS = [TOKEN]
    settings.LOCAL_MEMORY_BINDINGS = {}
    principal = token_principal(TOKEN)
    staff = get_user_model().objects.create_user(
        "mem-staff", password="pw-staff", is_staff=True
    )
    stranger = get_user_model().objects.create_user("mem-stranger", password="pw")
    proposal = {
        "principal": principal,
        "seat": "api_agent",
        "global": True,
        "projects": [PROJECT],
    }
    staff_client = APIClient()
    staff_client.force_authenticate(user=staff)
    preview = staff_client.post(
        "/v1/memory/local/grants/",
        {**proposal, "dry_run": True},
        format="json",
    )
    raw = preview.content.decode()
    assert preview.status_code == 200
    assert preview.json()["applied"] is False
    assert preview.json()["dry_run"] is True
    assert principal not in raw
    assert PROJECT not in raw
    assert TOKEN not in raw
    assert LocalMemoryGrant.objects.count() == 0

    stranger_client = APIClient()
    stranger_client.force_authenticate(user=stranger)
    refused = stranger_client.post("/v1/memory/local/grants/", proposal, format="json")
    assert refused.status_code == 403
    assert LocalMemoryGrant.objects.count() == 0

    bearer_staff = APIClient()
    bearer_staff.force_authenticate(user=staff, token=TOKEN)
    ridden = bearer_staff.post("/v1/memory/local/grants/", proposal, format="json")
    assert ridden.status_code == 403

    applied = staff_client.post("/v1/memory/local/grants/", proposal, format="json")
    assert applied.status_code == 200
    assert applied.json()["applied"] is True
    assert principal not in applied.content.decode()
    assert PROJECT not in applied.content.decode()
    assert LocalMemoryGrant.objects.filter(principal=principal).count() == 1

    listed = _bearer().get(GLOBAL_LIST)
    assert listed.status_code == 200

    revoked = staff_client.delete(
        "/v1/memory/local/grants/",
        {"principal": principal},
        format="json",
    )
    assert revoked.status_code == 200
    assert revoked.json()["applied"] is True
    assert principal not in revoked.content.decode()
    assert LocalMemoryGrant.objects.count() == 0
    assert _bearer().get(GLOBAL_LIST).status_code == 403


@pytest.mark.django_db
def test_settings_binding_blocks_the_operator_route(settings):
    settings.ENABLE_API_AUTH = True
    settings.SWARM_API_KEY = TOKEN
    settings.SWARM_API_KEYS = [TOKEN]
    principal = token_principal(TOKEN)
    settings.LOCAL_MEMORY_BINDINGS = {
        principal: {"seat": "api_agent", "global": False, "projects": []}
    }
    staff = get_user_model().objects.create_user(
        "mem-staff-block", password="pw", is_staff=True
    )
    client = APIClient()
    client.force_authenticate(user=staff)
    response = client.post(
        "/v1/memory/local/grants/",
        {
            "principal": principal,
            "seat": "api_agent",
            "global": True,
            "projects": [PROJECT],
        },
        format="json",
    )
    assert response.status_code == 409
    assert principal not in response.content.decode()
    assert PROJECT not in response.content.decode()
    assert LocalMemoryGrant.objects.count() == 0
    assert _bearer().get(GLOBAL_LIST).status_code == 403


@pytest.mark.django_db
def test_unauthenticated_grant_preview_does_not_echo_the_proposal():
    principal = token_principal(TOKEN)
    response = APIClient().post(
        "/v1/memory/local/grants/?dry_run=1",
        {
            "principal": principal,
            "seat": "api_agent",
            "global": True,
            "projects": [PROJECT],
            "dry_run": True,
        },
        format="json",
    )
    assert response.status_code == 401
    raw = response.content.decode()
    assert principal not in raw
    assert PROJECT not in raw
    assert TOKEN not in raw
