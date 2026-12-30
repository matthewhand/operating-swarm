"""Remote target preference belongs to the authenticated owner and connection."""
from types import SimpleNamespace

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

pytestmark = pytest.mark.django_db


@pytest.fixture(autouse=True)
def remotes(settings, monkeypatch):
    settings.ENABLE_API_AUTH = False
    monkeypatch.setattr("swarm.core.remotes.list_configured_remotes", lambda: [
        SimpleNamespace(id="west", kind="rakazo"),
        SimpleNamespace(id="east", kind="omb"),
        SimpleNamespace(id="hermes", kind="hermes"),
    ])


@pytest.fixture
def owner():
    return get_user_model().objects.create_user("owner", password="pw")


def client(user=None):
    c = APIClient()
    if user:
        c.force_login(user)
    return c


def path(remote="west"):
    return "/v1/preferences/remote-bot/" + remote + "/"


def save(c, bot, revision=0, remote="west"):
    return c.patch(path(remote), {"bot_id": bot, "expected_revision": revision}, format="json")


def test_remember_across_clients_and_remotes(owner):
    a, b = client(owner), client(owner)
    assert a.get(path()).json()["revision"] == 0
    assert save(a, "bot-b").status_code == 200
    assert b.get(path()).json()["bot_id"] == "bot-b"
    assert b.get(path("east")).json()["bot_id"] == ""
    assert save(b, "bot-c", 1).json()["revision"] == 2
    assert a.get(path()).json()["bot_id"] == "bot-c"


def test_cas_disallows_stale_offline_overwrite(owner):
    a, b = client(owner), client(owner)
    assert save(a, "b").status_code == 200
    assert save(b, "c", 1).status_code == 200
    stale = save(a, "d", 1)
    assert stale.status_code == 409
    assert stale.json()["bot_id"] == "c"
    assert stale.json()["revision"] == 2
    assert a.get(path()).json()["bot_id"] == "c"


def test_two_confirmed_readers_cannot_both_advance_same_revision(owner):
    a, b = client(owner), client(owner)
    assert save(a, "one").status_code == 200
    snap_a, snap_b = a.get(path()).json(), b.get(path()).json()
    assert snap_a["owner"] == snap_b["owner"]
    assert snap_a["remote_id"] == snap_b["remote_id"] == "west"
    assert snap_a["revision"] == snap_b["revision"] == 1
    assert save(b, "two", snap_b["revision"]).status_code == 200
    assert save(a, "three", snap_a["revision"]).status_code == 409
    assert a.get(path()).json()["bot_id"] == "two"
    assert save(a, "three", 0, remote="east").status_code == 200
    assert b.get(path("east")).json()["bot_id"] == "three"
    assert b.get(path()).json()["bot_id"] == "two"


def test_other_user_isolated(owner):
    a = client(owner)
    b = client(get_user_model().objects.create_user("other", password="pw"))
    assert save(a, "private-target").status_code == 200
    assert b.get(path()).json()["bot_id"] == ""
    assert save(b, "other-target").status_code == 200
    assert a.get(path()).json()["bot_id"] == "private-target"


@pytest.mark.parametrize("remote", ["missing", "hermes"])
def test_unsupported_remote(owner, remote):
    assert client(owner).get(path(remote)).status_code == 404
    assert save(client(owner), "b", remote=remote).status_code == 404


@pytest.mark.parametrize("body", [{"bot_id":" "}, {"bot_id":"x","expected_revision":-1},
    {"bot_id":"x"*513,"expected_revision":0}, {"bot_id":"x","expected_revision":True}])
def test_bad_patch(owner, body):
    assert client(owner).patch(path(), body, format="json").status_code == 400


def test_guest_and_shared_preview_denied(owner):
    assert client().get(path()).status_code == 403
    guest = get_user_model().objects.create_user("swarm-anon-preview", password="pw")
    assert client(guest).get(path()).status_code == 403
    assert save(client(guest), "b").status_code == 403

def test_hermes_profile_preference_only_exact_connection_members(owner, monkeypatch):
    rows = [
        SimpleNamespace(id="hermes-worker",kind="hermes",base_url="http://127.0.0.1:18642/p/worker"),
        SimpleNamespace(id="hermes-os",kind="hermes",base_url="http://127.0.0.1:18642/p/operatingswarm"),
        SimpleNamespace(id="nemo",kind="hermes",base_url="http://127.0.0.1:8642"),
        SimpleNamespace(id="another",kind="hermes",base_url="http://192.0.2.36:18642/p/worker"),
    ]
    monkeypatch.setattr("swarm.core.remotes.list_configured_remotes", lambda: rows)
    a, b = client(owner), client(owner)
    assert a.get(path("hermes-os")).status_code == 200
    assert save(a,"nemo",remote="hermes-os").status_code == 400
    assert save(a,"another",remote="hermes-os").status_code == 400
    assert save(a,"hermes-worker",remote="hermes-os").status_code == 200
    assert b.get(path("hermes-os")).json()["bot_id"] == "hermes-worker"
    assert b.get(path("hermes-worker")).status_code == 404
    assert client().get(path("hermes-os")).status_code == 403
