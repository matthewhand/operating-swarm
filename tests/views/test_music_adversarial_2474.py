"""Additional offline adversarial checks for #2474."""
from datetime import timedelta

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from swarm.core import music_jobs, music_provider
from swarm.models.music_jobs import MusicJob, MusicWorkerLease


def provider():
    return {"id": "local", "name": "Local", "kind": "heartmula",
            "base_url": "http://127.0.0.1:8011", "model": "", "credential_ref": ""}

@pytest.mark.django_db
def test_owner_quota_and_exact_boundary():
    client=APIClient()
    client.force_authenticate(user=get_user_model().objects.create_user(username="music_quota_2474"))
    genres=client.get("/v1/music/settings/").data["genres"]
    assert client.patch("/v1/music/settings/", {"version":0,"providers":[provider()],
                 "genres":genres},format="json").status_code==200
    for i in range(music_jobs.MAX_JOBS_PER_OWNER):
        response=client.post("/v1/music/jobs/", {"provider_id":"local","genre_id":"rnb",
                            "text":f"Fictional scene {i}"},format="json")
        assert response.status_code==202, response.data
    more=client.post("/v1/music/jobs/", {"provider_id":"local","genre_id":"rnb",
                         "text":"Fictional scene over quota"},format="json")
    assert more.status_code==429, more.data
    assert MusicJob.objects.filter(owner="user:music_quota_2474").count()==music_jobs.MAX_JOBS_PER_OWNER

@pytest.mark.django_db
def test_single_global_lease_and_expiry_failure(monkeypatch):
    client=APIClient()
    client.force_authenticate(user=get_user_model().objects.create_user(username="music_lease_2474"))
    genres=client.get("/v1/music/settings/").data["genres"]
    client.patch("/v1/music/settings/",{"version":0,"providers":[provider()],
                  "genres":genres},format="json")
    monkeypatch.setenv("OSWARM_MUSIC_REAL_ENABLED","1")
    monkeypatch.setenv("OSWARM_MUSIC_ALLOWED_ENDPOINTS","http://127.0.0.1:8011")
    first=client.post("/v1/music/jobs/",{"provider_id":"local","genre_id":"rnb",
                   "text":"Fictional moon","mode":"real"},format="json")
    assert first.status_code==202
    claimed=music_jobs.claim_next()
    assert claimed is not None
    assert music_jobs.claim_next() is None
    MusicWorkerLease.objects.filter(key=1).update(expires_at=timezone.now()-timedelta(seconds=1))
    MusicJob.objects.filter(pk=first.data["id"]).update(lease_expires_at=timezone.now()-timedelta(seconds=1))
    assert music_jobs.claim_next() is None
    assert MusicJob.objects.get(pk=first.data["id"]).status=="failed"
    assert MusicJob.objects.get(pk=first.data["id"]).error_code=="lease_expired"

def test_adapter_rejects_redirect_http_error_and_oversize(tmp_path):
    env={"OSWARM_MUSIC_REAL_ENABLED":"1",
         "OSWARM_MUSIC_WORKER_APPROVED":"1",
         "OSWARM_MUSIC_ALLOWED_ENDPOINTS":"http://127.0.0.1:8011",
         "OSWARM_MUSIC_SHARED_OUTPUT_DIR":str(tmp_path)}
    class Response:
        def __init__(self,status=302,data=b""):
            self.status_code=status; self.data=data
        def iter_content(self,chunk_size=1024):
            yield self.data
        def close(self): pass
    class Session:
        trust_env=True
        def __init__(self,response):
            self.response=response; self.closed=False
        def post(self,*args,**kwargs):
            assert kwargs["allow_redirects"] is False
            return self.response
        def close(self): self.closed=True
    for resp in (Response(302),Response(503),Response(200,b"X"*5000)):
        session=Session(resp)
        with pytest.raises(music_jobs.MusicJobError):
            music_provider.generate(provider(),"fiction",environ=env,session_factory=lambda bound=session: bound)
        assert session.closed

def test_adapter_timeout_and_secret_not_exposed(tmp_path):
    env={"OSWARM_MUSIC_REAL_ENABLED":"1",
         "OSWARM_MUSIC_WORKER_APPROVED":"1",
         "OSWARM_MUSIC_ALLOWED_ENDPOINTS":"http://127.0.0.1:8011",
         "OSWARM_MUSIC_SHARED_OUTPUT_DIR":str(tmp_path),
         "OSWARM_MUSIC_CRED_TEST_ALIAS":"mock-secret-not-for-logs"}
    profile={**provider(),"credential_ref":"TEST_ALIAS"}
    class Session:
        trust_env=True
        closed=False
        def post(self,*args,**kwargs):
            assert kwargs["headers"]["Authorization"]=="Bearer mock-secret-not-for-logs"
            assert self.trust_env is False
            assert kwargs["allow_redirects"] is False
            assert kwargs["timeout"][1]<=1200
            raise TimeoutError("fictional 1200s timeout")
        def close(self): self.closed=True
    s=Session()
    with pytest.raises(TimeoutError):
        music_provider.generate(profile,"fiction",environ=env,session_factory=lambda:s)
    assert s.closed


@pytest.mark.django_db
def test_general_preferences_cannot_modify_private_music_settings():
    """#2474 alternate preference bag must not bypass settings version / revocation."""
    c = APIClient()
    c.force_authenticate(user=get_user_model().objects.create_user(username="music_pref_bypass_2474"))
    genre = [{"id":"rnb","name":"R&B / Soul","tags":"fictional vibes"}]
    first = c.patch("/v1/music/settings/", {"version":0,"providers":[provider()],
                    "genres":genre},format="json")
    assert first.status_code==200
    # This older general preferences API may accept extra arbitrary UI keys,
    # but must NEVER be used as the music settings authority.
    c.patch("/v1/preferences/", {"values":{"music_mvp_2474":{
        "version":10000,"providers":[],"genres":[]}}},format="json")
    current=c.get("/v1/music/settings/")
    assert current.status_code==200
    assert current.data["version"]==1
    assert current.data["providers"]==[provider()]
    assert current.data["genres"]==genre
