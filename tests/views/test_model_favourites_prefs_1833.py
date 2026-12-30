"""#1833 — the model catalog's pin list is durable and per operator.

The defect these are written against: `lib/modelFavourites.ts` kept pins in
`localStorage` and its own module docstring justified that by claiming "there is
nowhere on the server to put it: the wire types carry no user identity for the
browser to key on". That justification is false against code already in the tree
— `GET /v1/preferences/` resolves the request identity through
`preference_identity(request)` and publishes `principal` — and the cost was real:
a pin did not follow the operator to another browser and did not survive a
cleared profile.

So the assertions here are the three properties a per-user store has to have, and
each is checked through the real endpoint rather than through the normalizer:

1. **It persists** — a PATCH followed by a GET reads back the same order.
2. **It is per caller** — a second client, same user, sees it; another user does
   not. This is the property `localStorage` could never have.
3. **It is not a routing input** — writing it changes no agent default. That is
   asserted in `tests/core/test_model_catalog_truth_1833.py`, which owns the
   backend half; this file owns the wire.
"""

from __future__ import annotations

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from swarm.models import UserPreference

User = get_user_model()


@pytest.fixture(autouse=True)
def disable_api_auth(settings):
    settings.ENABLE_API_AUTH = False


@pytest.mark.django_db
def test_a_pin_persists_and_reloads_in_order():
    user = User.objects.create_user("alice", password="pw")
    client = APIClient()
    client.force_login(user)

    written = client.patch(
        "/v1/preferences/",
        {"values": {"model_favourites": ["claude-sonnet-5", "gpt-4o", "claude-sonnet-5"]}},
        format="json",
    )
    assert written.status_code == 200, written.content
    assert written.json()["model_favourites"] == ["claude-sonnet-5", "gpt-4o"]

    # A reload is a fresh read of the stored row, not the PATCH response.
    assert client.get("/v1/preferences/").json()["model_favourites"] == [
        "claude-sonnet-5",
        "gpt-4o",
    ]
    assert UserPreference.objects.get(user=user).values["model_favourites"] == [
        "claude-sonnet-5",
        "gpt-4o",
    ]


@pytest.mark.django_db
def test_a_second_client_of_the_same_operator_sees_the_pin():
    user = User.objects.create_user("alice", password="pw")
    writer = APIClient()
    writer.force_login(user)
    other_browser = APIClient()
    other_browser.force_login(user)

    writer.patch(
        "/v1/preferences/",
        {"values": {"model_favourites": ["gpt-4o"]}},
        format="json",
    )
    seen = other_browser.get("/v1/preferences/").json()
    assert seen["model_favourites"] == ["gpt-4o"]
    assert seen["principal"] == "user:alice"
    assert UserPreference.objects.filter(user=user).count() == 1


@pytest.mark.django_db
def test_pins_do_not_leak_to_another_operator():
    alice = User.objects.create_user("alice", password="pw")
    bob = User.objects.create_user("bob", password="pw")
    alice_client = APIClient()
    alice_client.force_login(alice)
    bob_client = APIClient()
    bob_client.force_login(bob)

    alice_client.patch(
        "/v1/preferences/",
        {"values": {"model_favourites": ["gpt-4o"]}},
        format="json",
    )
    assert bob_client.get("/v1/preferences/").json()["model_favourites"] == []


@pytest.mark.django_db
def test_unpinning_is_a_write_to_the_same_row():
    user = User.objects.create_user("alice", password="pw")
    client = APIClient()
    client.force_login(user)

    client.patch(
        "/v1/preferences/",
        {"values": {"model_favourites": ["gpt-4o", "claude-sonnet-5"]}},
        format="json",
    )
    client.patch(
        "/v1/preferences/",
        {"values": {"model_favourites": ["claude-sonnet-5"]}},
        format="json",
    )
    assert client.get("/v1/preferences/").json()["model_favourites"] == ["claude-sonnet-5"]


@pytest.mark.django_db
def test_a_pin_writes_no_agent_default_and_no_agent_setting():
    """A pin is a preference. Nothing here may become a routing input."""
    from swarm.core import agent_model_default

    user = User.objects.create_user("alice", password="pw")
    client = APIClient()
    client.force_login(user)
    agent_id = user.username
    before = agent_model_default.resolve_agent_model_default(
        agent_id=agent_id,
        legacy_dropdowns=None,
    ).public_dict()

    client.patch(
        "/v1/preferences/",
        {"values": {"model_favourites": ["gpt-4o"]}},
        format="json",
    )
    after = agent_model_default.resolve_agent_model_default(
        agent_id=agent_id,
        legacy_dropdowns=None,
    ).public_dict()
    assert after == before
    # And the preferences bag holds the pin and nothing that looks like a default.
    values = client.get("/v1/preferences/").json()["values"]
    assert "model_favourites" not in values, (
        "the pin is a registered key, published beside the others, not a free "
        "entry in the extras bag"
    )
    assert all("default_model" not in key for key in values)


@pytest.mark.django_db
def test_the_registry_travels_with_the_row_so_a_client_can_discover_it():
    client = APIClient()
    body = client.get("/v1/preferences/").json()
    keys = [item["key"] for item in body["registry"]]
    assert "model_favourites" in keys
    entry = next(i for i in body["registry"] if i["key"] == "model_favourites")
    assert entry["type"] == "model_id_list"
    assert "pin" in entry["description"].lower()
