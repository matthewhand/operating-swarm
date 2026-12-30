"""Source-only regression for durable music jobs and guarded adapter (#2474)."""
from datetime import timedelta

import pytest
from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.core.management.base import CommandError
from django.utils import timezone
from rest_framework.test import APIClient

from swarm.core import music_jobs, music_mock, music_provider, music_worker
from swarm.models.music_jobs import MusicJob, MusicWorkerLease


def provider():
    return {"id": "local", "name": "Local music", "kind": "heartmula",
            "base_url": "http://127.0.0.1:8011", "model": "", "credential_ref": ""}


def mock_http(data):
    class Response:
        status_code = 200
        def iter_content(self, chunk_size=1024):
            yield b'{"ok":true,"url":"/files/music/hm_abc.wav","audio_path":"/workspace/music/hm_abc.wav"}'
        def close(self):
            pass
    class Session:
        trust_env = True
        def post(self, url, **kwargs):
            assert url == "http://127.0.0.1:8011/music"
            assert kwargs["allow_redirects"] is False
            assert kwargs["timeout"][0] <= 3
            assert kwargs["stream"] is True
            assert self.trust_env is False
            return Response()
        def close(self):
            pass
    return Session


def test_adapter_never_dials_without_operator_optin(tmp_path, monkeypatch):
    from swarm.core.music_mock import wav_fixture
    target = tmp_path / "hm_abc.wav"
    target.write_bytes(wav_fixture())
    env = {"OSWARM_MUSIC_ALLOWED_ENDPOINTS": "http://127.0.0.1:8011",
           "OSWARM_MUSIC_SHARED_OUTPUT_DIR": str(tmp_path)}
    with pytest.raises(music_jobs.MusicJobError):
        music_provider.generate(provider(), "Only fictional music", environ=env,
                                session_factory=lambda: pytest.fail("network dialed"))
    env["OSWARM_MUSIC_REAL_ENABLED"] = "1"
    env["OSWARM_MUSIC_WORKER_APPROVED"] = "1"
    assert music_provider.generate(provider(), "Only fictional music", environ=env,
                                   session_factory=lambda: mock_http(None)())[:4] == b"RIFF"
    env["OSWARM_MUSIC_ALLOWED_ENDPOINTS"] = "http://127.0.0.1:8013"
    with pytest.raises(music_jobs.MusicJobError):
        music_provider.generate(provider(), "fiction", environ=env,
                                session_factory=lambda: pytest.fail("network dialed"))
    for malformed in ("http://169.254.169.254:8011", "http://localhost:8011",
                      "http://127.0.0.1:8011/redirect", "http://127.0.0.1:8011@fixture-domain-1.test",
                      "http://[::ffff:169.254.169.254]:80"):
        with pytest.raises((music_jobs.MusicJobError, music_mock.MusicInputError)):
            music_provider.validate_provider({**provider(), "base_url": malformed}, environ=env)
    target.unlink()
    target.symlink_to(tmp_path / "elsewhere.wav")
    with pytest.raises((OSError, music_jobs.MusicJobError)):
        music_provider._read_bounded_wav(str(tmp_path), "hm_abc.wav")
    with pytest.raises(music_jobs.MusicJobError):
        music_provider._filename({"ok": True, "url": "http://127.0.0.1/secret"})
    with pytest.raises(music_jobs.MusicJobError):
        music_provider._filename({"ok": True, "url": "/files/music/../../secret.wav"})


@pytest.mark.django_db
def test_durable_job_idor_and_expiry():
    owner = get_user_model().objects.create_user(username="durable_owner_2474")
    other = get_user_model().objects.create_user(username="durable_other_2474")
    a = APIClient(); a.force_authenticate(user=owner)
    b = APIClient(); b.force_authenticate(user=other)
    cfg = a.get("/v1/music/settings/").data
    assert a.patch("/v1/music/settings/", {
        "version": 0, "providers": [provider()], "genres": cfg["genres"],
    }, format="json").status_code == 200
    payload = {"provider_id": "local", "genre_id": "rnb", "text": "A fictional moon garden"}
    first = a.post("/v1/music/jobs/", payload, format="json")
    assert first.status_code == 202
    ident = first.data["id"]
    assert a.post("/v1/music/jobs/", payload, format="json").data["id"] == ident
    assert b.get(f"/v1/music/jobs/{ident}/audio/").status_code == 404
    assert MusicJob.objects.filter(pk=ident).exists()
    MusicJob.objects.filter(pk=ident).update(created_at=timezone.now()-timedelta(seconds=2))
    ready = a.get(f"/v1/music/jobs/{ident}/").data
    assert ready["status"] == "ready"
    assert ready["audio_url"] == f"/v1/music/jobs/{ident}/audio/"
    assert a.get(f"/v1/music/jobs/{ident}/audio/").content[:4] == b"RIFF"
    MusicJob.objects.filter(pk=ident).update(expires_at=timezone.now()-timedelta(seconds=1))
    assert a.get(f"/v1/music/jobs/{ident}/").status_code == 404


@pytest.mark.django_db
def test_disabled_real_request_and_worker_commands(monkeypatch):
    c = APIClient()
    c.force_authenticate(user=get_user_model().objects.create_user(username="real_denied_2474"))
    cfg = c.get("/v1/music/settings/").data
    c.patch("/v1/music/settings/", {"version": 0, "providers": [provider()],
            "genres": cfg["genres"]}, format="json")
    monkeypatch.delenv("OSWARM_MUSIC_REAL_ENABLED", raising=False)
    resp = c.post("/v1/music/jobs/", {"provider_id": "local", "genre_id": "rnb",
            "text": "Fictional clockwork city", "mode": "real"}, format="json")
    assert resp.status_code == 403
    with pytest.raises(CommandError):
        call_command("music_job_worker", once=True, allow_real_http=True)
    assert not MusicJob.objects.filter(mode="real").exists()


@pytest.mark.django_db
def test_mock_cancel_and_settings_revoke():
    c = APIClient(); c.force_authenticate(user=get_user_model().objects.create_user(username="music_revoke_2474"))
    cfg = c.get("/v1/music/settings/").data
    saved = c.patch("/v1/music/settings/", {"version": 0, "providers": [provider()],
             "genres": cfg["genres"]}, format="json")
    ident = c.post("/v1/music/jobs/", {"provider_id": "local",
        "genre_id": "rnb", "text": "Lunar library"}, format="json").data["id"]
    assert c.delete(f"/v1/music/jobs/{ident}/").data["status"] == "cancelled"
    assert c.get(f"/v1/music/jobs/{ident}/audio/").status_code == 409
    assert c.patch("/v1/music/settings/", {"version": saved.data["version"],
        "providers": [], "genres": cfg["genres"]}, format="json").status_code == 200
    assert c.get(f"/v1/music/jobs/{ident}/audio/").status_code == 404


@pytest.mark.django_db
def test_real_worker_fake_dispatch_and_cancel_wins(monkeypatch):
    owner = get_user_model().objects.create_user(username="fake_worker_2474")
    c = APIClient(); c.force_authenticate(user=owner)
    cfg = c.get("/v1/music/settings/").data
    saved = c.patch("/v1/music/settings/", {"version": 0, "providers": [provider()],
             "genres": cfg["genres"]}, format="json")
    monkeypatch.setenv("OSWARM_MUSIC_REAL_ENABLED", "1")
    monkeypatch.setenv("OSWARM_MUSIC_ALLOWED_ENDPOINTS", "http://127.0.0.1:8011")
    body = {"provider_id": "local", "genre_id": "rnb",
            "text": "A fictional brass dragon", "mode": "real"}
    one = c.post("/v1/music/jobs/", body, format="json")
    assert one.status_code == 202, one.data
    def fake_dispatch(_provider, _prompt):
        assert _provider["id"] == "local"
        return music_mock.wav_fixture()
    assert music_worker.run_once(dispatch=fake_dispatch)
    ident = one.data["id"]
    assert c.get(f"/v1/music/jobs/{ident}/").data["status"] == "ready"
    assert c.get(f"/v1/music/jobs/{ident}/audio/").content[:4] == b"RIFF"
    assert not music_worker.run_once(dispatch=lambda *_: pytest.fail("unexpected dispatch"))
    two = c.post("/v1/music/jobs/", {**body, "text": "Another fictional ocean"}, format="json")
    assert two.status_code == 202
    def canceller(_provider, _prompt):
        assert c.delete(f"/v1/music/jobs/{two.data['id']}/").data["status"] == "cancelled"
        return music_mock.wav_fixture()
    assert music_worker.run_once(dispatch=canceller)
    assert c.get(f"/v1/music/jobs/{two.data['id']}/audio/").status_code == 409
    assert MusicWorkerLease.objects.get(key=1).token is None
    assert c.patch("/v1/music/settings/", {"version": saved.data["version"],
        "providers": [], "genres": cfg["genres"]}, format="json").status_code == 200
    assert not MusicJob.objects.filter(owner="user:fake_worker_2474").exists()


@pytest.mark.django_db
def test_ace_adapter_reuses_durable_worker_and_authorized_media(monkeypatch):
    """Exercise settings -> real queue -> adapter -> media with no socket use."""
    import base64
    import json

    cfg_provider = {**provider(), "kind": "ace_step", "model": "configured-music"}
    owner = APIClient()
    owner.force_authenticate(user=get_user_model().objects.create_user(username="ace_music_owner"))
    other = APIClient()
    other.force_authenticate(user=get_user_model().objects.create_user(username="ace_music_other"))
    cfg = owner.get("/v1/music/settings/").data
    saved = owner.patch("/v1/music/settings/", {
        "version": 0, "providers": [cfg_provider], "genres": cfg["genres"],
    }, format="json")
    assert saved.status_code == 200
    for key, value in {
        "OSWARM_MUSIC_REAL_ENABLED": "1", "OSWARM_MUSIC_WORKER_APPROVED": "1",
        "OSWARM_MUSIC_ALLOWED_ENDPOINTS": cfg_provider["base_url"],
        "OSWARM_MUSIC_ALLOWED_AUDIOCPP_MODELS": cfg_provider["model"],
    }.items():
        monkeypatch.setenv(key, value)
    monkeypatch.delenv("OSWARM_MUSIC_SHARED_OUTPUT_DIR", raising=False)
    fixture = music_mock.wav_fixture()
    cancelled_id = None
    calls = []

    class Response:
        status_code = 200
        def iter_content(self, chunk_size=1024):
            yield json.dumps({"audio": base64.b64encode(fixture).decode()}).encode()
        def close(self):
            pass

    class Session:
        trust_env = True
        def post(self, url, **kwargs):
            calls.append(kwargs["json"])
            assert url == cfg_provider["base_url"] + "/v1/tasks/run"
            assert kwargs["allow_redirects"] is False
            if cancelled_id:
                assert owner.delete(f"/v1/music/jobs/{cancelled_id}/").data["status"] == "cancelled"
            return Response()
        def close(self):
            pass

    def dispatch(profile, prompt):
        return music_provider.generate(profile, prompt, session_factory=Session)

    body = {"provider_id": "local", "genre_id": "rnb", "mode": "real", "text": "A fictional moon garden"}
    created = owner.post("/v1/music/jobs/", body, format="json")
    assert created.status_code == 202
    ident = created.data["id"]
    assert music_worker.run_once(dispatch=dispatch)
    ready = owner.get(f"/v1/music/jobs/{ident}/").data
    assert ready["status"] == "ready" and ready["mock"] is False
    assert owner.get(ready["audio_url"]).content == fixture
    assert other.get(ready["audio_url"]).status_code == 404
    assert calls[0]["request"]["text"].endswith(body["text"])
    second = owner.post("/v1/music/jobs/", {**body, "text": "A second fictional garden"}, format="json")
    assert second.status_code == 202
    cancelled_id = second.data["id"]
    assert music_worker.run_once(dispatch=dispatch)
    assert owner.get(f"/v1/music/jobs/{cancelled_id}/audio/").status_code == 409
    assert MusicJob.objects.get(pk=cancelled_id).audio is None
