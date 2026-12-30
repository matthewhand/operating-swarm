"""#1388 — /v1/agents/<id>/profile/ and settings GET identity fields."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from swarm.core import agent_settings as store

FIXTURE = Path(__file__).resolve().parents[1] / "fixtures" / "agent_template_pack.json"
SECRET_NEEDLES = ("sk-", "api_key", "ghp_", "Bearer ", "password")


@pytest.fixture(autouse=True)
def _isolate_settings(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    store.reset_agent_settings_cache()
    yield
    store.reset_agent_settings_cache()


def test_get_defaults_include_rail_header_fields(api_client):
    response = api_client.get("/v1/agents/worker/profile/")
    assert response.status_code == 200
    body = response.json()
    assert body["object"] == "agent_profile"
    assert body["agent_id"] == "worker"
    assert body["display_name"] == ""
    assert body["description"] == ""
    assert body["title"] == ""
    assert body["role"] == ""
    assert body["avatar_shape"] == "circle"
    assert body["avatar_color"] == ""
    assert body["avatar_body_shape"] == ""
    assert body["avatar_path"] is None
    assert body["profile"]["avatar_shape"] == "circle"
    assert body["pack"]["profile"]["avatar_shape"] == "circle"
    assert body["pack"]["kind"] == "agent_template"


def test_settings_get_exposes_the_same_identity_fields(api_client):
    settings = api_client.get("/v1/agents/worker/settings/")
    assert settings.status_code == 200
    body = settings.json()
    for key in (
        "display_name",
        "description",
        "title",
        "role",
        "avatar_shape",
        "avatar_color",
        "avatar_body_shape",
        "avatar_path",
        "profile",
    ):
        assert key in body
    assert body["avatar_shape"] == "circle"


def test_create_update_read_via_profile_api(api_client):
    created = api_client.put(
        "/v1/agents/bee/profile/",
        {
            "display_name": "Bee",
            "description": "Short storefront blurb",
            "title": "Guide",
            # An ASSIGNABLE role: #1762 refuses a new retired-role assignment, and
            # this test is about the create/update/read round trip, not the gate.
            # The refusal itself is pinned by
            # `tests/core/test_role_wiring_optin_1762.py`, and re-pinned at this
            # API boundary by the test just below.
            "role": "advisor",
            "avatar_shape": "hexagon",
            "avatar_color": "#F59E0B",
            "avatar_path": "/avatars/bee/missing.png",
        },
        format="json",
    )
    assert created.status_code == 200
    body = created.json()
    assert body["display_name"] == "Bee"
    assert body["description"] == "Short storefront blurb"
    assert body["title"] == "Guide"
    assert body["role"] == "advisor"
    assert body["avatar_shape"] == "hexagon"
    assert body["avatar_color"] == "#f59e0b"
    assert body["avatar_path"] == "/avatars/bee/missing.png"
    assert body["pack"]["profile"]["display_name"] == "Bee"

    patched = api_client.patch(
        "/v1/agents/bee/profile/",
        {"display_name": "Honey Bee"},
        format="json",
    )
    assert patched.status_code == 200
    assert patched.json()["display_name"] == "Honey Bee"
    assert patched.json()["description"] == "Short storefront blurb"

    read = api_client.get("/v1/agents/bee/profile/")
    assert read.json()["display_name"] == "Honey Bee"
    assert read.json()["avatar_shape"] == "hexagon"

    settings = api_client.get("/v1/agents/bee/settings/")
    assert settings.json()["display_name"] == "Honey Bee"
    assert settings.json()["profile"]["role"] == "advisor"


def test_a_new_seat_cannot_be_given_a_retired_role_here_either(api_client):
    """#1762 at the profile boundary, which is a second door into the same write.

    `PUT /v1/agents/<id>/profile/` funnels into the same settings write, so the
    retired-role refusal has to answer here too — this is the door a storefront
    template arrives through, and it is how the shipped template fixture was
    found broken.
    """
    refused = api_client.put(
        "/v1/agents/bee/profile/",
        {"display_name": "Bee", "role": "support"},
        format="json",
    )
    assert refused.status_code == 400
    message = str(refused.json().get("error") or refused.json().get("detail") or refused.json())
    assert "Support" in message and "retired" in message and "Primary" in message


def test_settings_patch_accepts_flat_and_nested_profile(api_client):
    nested = api_client.patch(
        "/v1/agents/desk/settings/",
        {"profile": {"display_name": "Desk", "avatar_shape": "square"}},
        format="json",
    )
    assert nested.status_code == 200
    assert nested.json()["display_name"] == "Desk"
    assert nested.json()["avatar_shape"] == "square"

    flat = api_client.patch(
        "/v1/agents/desk/settings/",
        {"storefront_description": "Lobby greeter", "avatar_color": "#112233"},
        format="json",
    )
    assert flat.status_code == 200
    assert flat.json()["description"] == "Lobby greeter"
    assert flat.json()["display_name"] == "Desk"
    assert flat.json()["avatar_color"] == "#112233"


def test_avatar_body_shape_round_trips_and_rejects_unknown(api_client):
    patched = api_client.patch(
        "/v1/agents/bee/profile/",
        {"avatar_body_shape": "capsule"},
        format="json",
    )
    assert patched.status_code == 200
    assert patched.json()["avatar_body_shape"] == "capsule"
    assert patched.json()["profile"]["avatar_body_shape"] == "capsule"
    assert patched.json()["pack"]["profile"]["avatar_body_shape"] == "capsule"

    read = api_client.get("/v1/agents/bee/profile/")
    assert read.json()["avatar_body_shape"] == "capsule"

    cleared = api_client.patch(
        "/v1/agents/bee/profile/",
        {"avatar_body_shape": ""},
        format="json",
    )
    assert cleared.status_code == 200
    assert cleared.json()["avatar_body_shape"] == ""

    refused = api_client.patch(
        "/v1/agents/bee/profile/",
        {"avatar_body_shape": "hexagon"},
        format="json",
    )
    assert refused.status_code == 400
    assert "avatar_body_shape" in refused.json()["error"]
    assert api_client.get("/v1/agents/bee/profile/").json()["avatar_body_shape"] == ""


def test_invalid_shape_and_color_are_400(api_client):
    shape = api_client.patch(
        "/v1/agents/worker/profile/",
        {"avatar_shape": "triangle"},
        format="json",
    )
    assert shape.status_code == 400
    assert "avatar_shape" in shape.json()["error"]

    color = api_client.put(
        "/v1/agents/worker/profile/",
        {"display_name": "Worker", "avatar_color": "not-a-color"},
        format="json",
    )
    assert color.status_code == 400
    assert "avatar_color" in color.json()["error"]
    assert api_client.get("/v1/agents/worker/profile/").json()["display_name"] == ""


def test_live_token_rejected_on_profile(api_client):
    response = api_client.patch(
        "/v1/agents/worker/profile/",
        {"display_name": "Bee", "api_key": "sk-live-secret"},
        format="json",
    )
    assert response.status_code == 400
    dumped = ""
    settings_path = store.settings_path()
    if settings_path.is_file():
        dumped = settings_path.read_text(encoding="utf-8")
    assert "sk-live" not in dumped
    assert "sk-live" not in json.dumps(response.json())


def test_pack_section_matches_secret_free_fixture(api_client):
    fixture = json.loads(FIXTURE.read_text(encoding="utf-8"))
    response = api_client.put(
        "/v1/agents/storefront-bee/profile/",
        fixture["profile"],
        format="json",
    )
    assert response.status_code == 200
    pack = response.json()["pack"]
    assert pack["kind"] == "agent_template"
    assert pack["agent_id"] == "storefront-bee"
    assert pack["profile"]["display_name"] == fixture["profile"]["display_name"]
    assert pack["profile"]["avatar_shape"] == "hexagon"
    assert pack["profile"]["avatar_color"] == "#f59e0b"
    blob = json.dumps(pack)
    for needle in SECRET_NEEDLES:
        assert needle not in blob
    for needle in SECRET_NEEDLES:
        assert needle not in FIXTURE.read_text(encoding="utf-8")
