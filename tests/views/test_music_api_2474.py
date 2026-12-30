"""Django/DRF #2474 isolated mock music acceptance. No real inference."""
from datetime import timedelta

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from swarm.models.music_jobs import MusicJob


def provider():
    return {"id": "local", "name": "HeartMuLa mock", "kind": "heartmula",
            "base_url": "http://127.0.0.1:54321", "model": "", "credential_ref": ""}


@pytest.mark.django_db
def test_music_crud_and_version_conflict():
    user = get_user_model().objects.create_user(username="music_mock_2474")
    client = APIClient()
    client.force_authenticate(user=user)
    default = client.get("/v1/music/settings/")
    assert default.status_code == 200
    assert default.data["transport"] == "mock-only"
    assert default.data["version"] == 0
    first = client.patch("/v1/music/settings/", data={
        "version": 0, "providers": [provider()],
        "genres": [{"id": "custom", "name": "Future funk", "tags": "swung drums"}]
    }, format="json")
    assert first.status_code == 200, first.data
    assert first.data["version"] == 1
    assert client.get("/v1/music/settings/").data["providers"] == [provider()]
    stale = client.patch("/v1/music/settings/", data={
        "version": 0, "providers": [provider()], "genres": first.data["genres"]
    }, format="json")
    assert stale.status_code == 409
    forbidden = client.patch("/v1/music/settings/", data={
        "version": 1, "providers": [provider()], "genres": first.data["genres"],
        "api_key": "fictional-forbidden",
    }, format="json")
    assert forbidden.status_code == 400
    assert client.get("/v1/music/settings/").data["version"] == 1


@pytest.mark.django_db
def test_private_jobs_audio_and_revocation():
    model = get_user_model()
    a = APIClient()
    b = APIClient()
    guest = APIClient()
    a.force_authenticate(user=model.objects.create_user(username="music_user_a"))
    b.force_authenticate(user=model.objects.create_user(username="music_user_b"))
    assert guest.get("/v1/music/settings/").status_code in (401, 403)
    initial = a.get("/v1/music/settings/").data
    saved = a.patch("/v1/music/settings/", data={
        "version": initial["version"], "providers": [provider()], "genres": initial["genres"],
    }, format="json")
    assert saved.status_code == 200
    job = a.post("/v1/music/jobs/", data={
        "provider_id": "local", "genre_id": initial["genres"][0]["id"],
        "text": "A fictional robot wandering through a library.",
    }, format="json")
    assert job.status_code == 202, job.data
    ident = job.data["id"]
    assert b.get("/v1/music/jobs/" + ident + "/").status_code == 404
    assert b.get("/v1/music/jobs/" + ident + "/audio/").status_code == 404
    assert guest.get("/v1/music/jobs/" + ident + "/").status_code in (401, 403)
    assert a.get("/v1/music/jobs/" + ident + "/audio/").status_code in (200, 409)
    saved_again = a.patch("/v1/music/settings/", data={
        "version": saved.data["version"], "providers": [],
        "genres": initial["genres"],
    }, format="json")
    assert saved_again.status_code == 200
    assert a.get("/v1/music/jobs/" + ident + "/").status_code == 404
    assert a.get("/v1/music/jobs/" + ident + "/audio/").status_code == 404


@pytest.mark.django_db
def test_media_fixture_and_cancel():
    u = get_user_model().objects.create_user(username="music_ready")
    c = APIClient()
    c.force_authenticate(user=u)
    initial = c.get("/v1/music/settings/").data
    c.patch("/v1/music/settings/", data={
        "version": 0, "providers": [provider()], "genres": initial["genres"],
    }, format="json")
    job = c.post("/v1/music/jobs/", data={
        "provider_id": "local", "genre_id": "rnb", "text": "Fictional sky whales.",
    }, format="json")
    ident = job.data["id"]
    assert "-" not in ident
    # Durable time progression; no sleeps or per-process queue state.
    MusicJob.objects.filter(pk=ident).update(created_at=timezone.now() - timedelta(seconds=2))
    ready = c.get("/v1/music/jobs/" + ident + "/")
    assert ready.data["status"] == "ready"
    assert ready.data["audio_url"] == "/v1/music/jobs/" + ident + "/audio/"
    response = c.get("/v1/music/jobs/" + ident + "/audio/")
    assert response.status_code == 200
    assert response["Content-Type"].startswith("audio/wav")
    assert response["Cache-Control"] == "private, no-store"
    assert response.content[:4] == b"RIFF"
    assert c.delete("/v1/music/jobs/" + ident + "/").data["status"] == "ready"


@pytest.mark.django_db
def test_session_cookie_mutation_requires_csrf():
    user = get_user_model().objects.create_user(username="music_csrf_guard")
    client = APIClient(enforce_csrf_checks=True)
    client.force_login(user)
    settings = client.get("/v1/music/settings/")
    assert settings.status_code == 200
    mutation = client.patch("/v1/music/settings/", data={
        "version": settings.data["version"],
        "providers": [provider()],
        "genres": settings.data["genres"],
    }, format="json")
    assert mutation.status_code == 403
    assert client.get("/v1/music/settings/").data["version"] == settings.data["version"]


@pytest.mark.django_db
def test_losing_settings_insert_is_a_conflict(monkeypatch):
    """A database collision must roll back and answer 409, not commit a broken transaction."""
    from swarm.models.music_jobs import MusicSettingsRecord

    user = get_user_model().objects.create_user(username="music_integrity_2474")
    client = APIClient()
    client.force_authenticate(user=user)
    initial = client.get("/v1/music/settings/").data
    original = MusicSettingsRecord.save

    def collide(self, *args, **kwargs):
        # Two inserts of one primary key abort the open savepoint. A handler
        # that catches that inside atomic() answers 500 once the database
        # refuses the rest of the transaction.
        from django.db import connection

        table = MusicSettingsRecord._meta.db_table
        quoted = connection.ops.quote_name(table)
        with connection.cursor() as cursor:
            cursor.execute(
                f"INSERT INTO {quoted} (principal, data, version, updated_at) VALUES (%s, %s, %s, %s)",
                [self.principal, "{}", 3, "2026-01-01 00:00:00"],
            )
            cursor.execute(
                f"INSERT INTO {quoted} (principal, data, version, updated_at) VALUES (%s, %s, %s, %s)",
                [self.principal, "{}", 3, "2026-01-01 00:00:00"],
            )
        return original(self, *args, **kwargs)

    monkeypatch.setattr(MusicSettingsRecord, "save", collide)
    response = client.patch("/v1/music/settings/", data={
        "version": initial["version"], "providers": [provider()], "genres": initial["genres"],
    }, format="json")
    assert response.status_code == 409, getattr(response, "content", response)
    assert client.get("/v1/music/settings/").data["version"] == 0
    assert not MusicSettingsRecord.objects.filter(principal="user:music_integrity_2474").exists()
