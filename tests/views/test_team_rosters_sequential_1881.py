"""The sequential-run flag round-trips through /v1/team-rosters/.

A toggle that resets on refresh is a defect, so this file asserts the wire
contract rather than the control: POST stores the flag, GET reads it back, a
PUT without the field keeps it (an older client editing an unrelated field must
not silently reset it), and a roster created without it is concurrent.
"""

import pytest
from rest_framework.test import APIClient

from swarm.core.team_rosters import reset_team_rosters


@pytest.fixture
def api_client():
    return APIClient()


@pytest.fixture(autouse=True)
def _isolate_rosters(tmp_path, monkeypatch):
    from swarm.core import team_rosters as store

    cfg = tmp_path / "cfg"
    cfg.mkdir()
    monkeypatch.setattr(store, "get_user_config_dir_for_swarm", lambda: cfg)
    monkeypatch.setattr(store, "ensure_swarm_directories_exist", lambda: None)
    reset_team_rosters()
    yield
    reset_team_rosters()


MEMBERS = [
    {"id": "alpha", "name": "Alpha", "kind": "api", "role": "default", "source": "blueprint:alpha"},
    {"id": "bravo", "name": "Bravo", "kind": "api", "role": "default", "source": "blueprint:bravo"},
]


def test_a_roster_created_without_the_flag_is_concurrent(api_client):
    response = api_client.post(
        "/v1/team-rosters/", {"name": "Squad", "members": MEMBERS}, format="json"
    )
    assert response.status_code == 201
    assert response.json()["sequential"] is False

    listed = api_client.get("/v1/team-rosters/")
    assert listed.json()["data"][0]["sequential"] is False


def test_the_flag_is_stored_and_read_back_after_a_reload(api_client):
    created = api_client.post(
        "/v1/team-rosters/",
        {"name": "Squad", "members": MEMBERS, "sequential": True},
        format="json",
    )
    assert created.status_code == 201
    assert created.json()["sequential"] is True

    detail = api_client.get("/v1/team-rosters/squad/")
    assert detail.status_code == 200
    assert detail.json()["sequential"] is True

    listed = api_client.get("/v1/team-rosters/")
    assert listed.json()["data"][0]["sequential"] is True


def test_turning_the_flag_off_persists_too(api_client):
    api_client.post(
        "/v1/team-rosters/",
        {"name": "Squad", "members": MEMBERS, "sequential": True},
        format="json",
    )
    updated = api_client.put(
        "/v1/team-rosters/squad/",
        {"name": "Squad", "members": MEMBERS, "sequential": False},
        format="json",
    )
    assert updated.status_code == 200
    assert updated.json()["sequential"] is False
    assert api_client.get("/v1/team-rosters/squad/").json()["sequential"] is False


def test_a_put_that_omits_the_flag_keeps_the_stored_value(api_client):
    """An older client editing the name must not reset the run mode."""
    api_client.post(
        "/v1/team-rosters/",
        {"name": "Squad", "members": MEMBERS, "sequential": True},
        format="json",
    )
    updated = api_client.put(
        "/v1/team-rosters/squad/",
        {"name": "Renamed", "members": MEMBERS},
        format="json",
    )
    assert updated.status_code == 200
    assert updated.json()["name"] == "Renamed"
    assert updated.json()["sequential"] is True


def test_the_stored_json_on_disk_carries_the_flag(api_client):
    """Persistence is the file the executor reads, not a request-scoped value."""
    from swarm.core.team_rosters import load_team_rosters

    api_client.post(
        "/v1/team-rosters/",
        {"name": "Squad", "members": MEMBERS, "sequential": True},
        format="json",
    )
    assert load_team_rosters()["squad"]["sequential"] is True
