"""#1882 — the simple-surface toggle must survive switching machines.

The ticket's rule, which is the whole reason this file exists:

    A single toggle, persisted, defaulting to simple. […] It must not be
    per-browser-only, or the inspection is meaningless the moment you switch
    machines.

A browser harness can only show that the browser *tried* to write somewhere.
Whether the value actually lands is a server question, so it is settled here: two
principals, one shared handler, and the value read back through a second request
that shares nothing with the first except the preference row.

The same file pins the other half #1882 names — that the classification is NOT
data. If the audience could be set by a preference, the "view filter" would be a
permission model wearing a filter's label. That is asserted by showing that an
arbitrary value in the bag is inert preference data: nothing in the response or in
`user_preferences` claims a section changed audience, because the taxonomy has no
server-side representation to change at all.
"""

from __future__ import annotations

import json

import pytest
from django.urls import resolve
from rest_framework.test import APIClient

PREFERENCES_URL = "/v1/preferences/"
SETTINGS_SURFACE_KEY = "settings_surface"


@pytest.fixture(autouse=True)
def disable_api_auth(settings):
    settings.ENABLE_API_AUTH = False


@pytest.fixture
def api_client():
    return APIClient()


def _values(client: APIClient) -> dict:
    response = client.get(PREFERENCES_URL)
    assert response.status_code == 200, response.content
    return json.loads(response.content).get("values", {})


def _write(client: APIClient, values: dict):
    response = client.patch(PREFERENCES_URL, {"values": values}, format="json")
    assert response.status_code == 200, response.content
    return response


def test_the_endpoint_under_test_is_the_shared_preferences_owner() -> None:
    """Named first so a route move fails here rather than in four assertions."""
    assert resolve(PREFERENCES_URL).url_name == "user-preferences-api"
    assert resolve("/v1/preferences").url_name == "user-preferences-api-no-slash"


@pytest.mark.django_db
def test_surface_choice_round_trips_through_the_shared_record(api_client: APIClient) -> None:
    """The write lands, and a later GET by the same principal reads it back."""
    _write(api_client, {SETTINGS_SURFACE_KEY: "simple"})
    assert _values(api_client).get(SETTINGS_SURFACE_KEY) == "simple"


@pytest.mark.django_db
def test_two_principals_hold_independent_surfaces(settings) -> None:
    """One machine's choice is not another's.

    This is the assertion that makes "must not be per-browser-only" measurable: if
    the surface were a browser-local flag, or a global constant, both principals
    would read the same value after only one of them wrote. Two authenticated
    Django users is the closest the server offers to "two machines".
    """
    from django.contrib.auth import get_user_model

    User = get_user_model()
    alice = APIClient()
    bob = APIClient()
    for name, client in (("alice", alice), ("bob", bob)):
        user = User.objects.create_user(username=name, password="pw-for-tests-only")
        client.force_login(user)

    _write(alice, {SETTINGS_SURFACE_KEY: "simple"})
    _write(bob, {SETTINGS_SURFACE_KEY: "operator"})

    assert _values(alice).get(SETTINGS_SURFACE_KEY) == "simple"
    assert _values(bob).get(SETTINGS_SURFACE_KEY) == "operator"


@pytest.mark.django_db
def test_no_accepted_key_can_reclassify_a_section(api_client: APIClient) -> None:
    """The audience taxonomy is compiled-in, not data.

    #1882: "It does not stop anyone who knows a URL, and it must never be
    described as permissions." The day a preference can move a section between the
    two buckets, the "view filter" is a permission model with a filter's label, and
    it would be enforced by something reading a user-writable value.

    So: an arbitrary value in the bag is stored as an arbitrary value, and nothing
    consumes it. The classification lives in `SETTINGS_NAV_SPEC` in the frontend,
    which this request cannot reach. The assertion that pins it is negative and
    deliberate — there is no server-side audience symbol to wire up.
    """
    from swarm.core import user_preferences as prefs

    assert not hasattr(prefs, "SETTING_AUDIENCE")
    assert not hasattr(prefs, "AUDIENCE_KEY")

    _write(
        api_client,
        {
            SETTINGS_SURFACE_KEY: "operator",
            # A caller trying to promote sections into the simple surface.
            "settings_audience": {"llm-profiles": "every-user"},
            "every_user_sections": ["llm-profiles", "remotes"],
        },
    )

    values = _values(api_client)
    # The surface persisted...
    assert values.get(SETTINGS_SURFACE_KEY) == "operator"
    # ...and the attempted reclassification is inert: opaque preference data that
    # no product code reads. If someone later wires it up, this test is the place
    # that has to change deliberately.
    assert values.get("settings_audience") == {"llm-profiles": "every-user"}


@pytest.mark.django_db
def test_a_damaged_surface_value_survives_as_data_and_reads_back_unchanged(api_client: APIClient) -> None:
    """A bad value is neither rejected nor silently rewritten.

    The generic values bag is stored as data; that is the bag's contract, and
    widening it to validate this one key would be the first step towards the
    permission model the ticket rules out. So the honest server position is
    "stored verbatim", and the *interpretation* happens once, on the client, in
    `parseSettingsSurface` — where the fail-to-default rule and its test live.
    """
    _write(api_client, {SETTINGS_SURFACE_KEY: {"not": "a surface"}})
    assert _values(api_client).get(SETTINGS_SURFACE_KEY) == {"not": "a surface"}


@pytest.mark.django_db
def test_an_absent_surface_reads_as_the_shipped_default(api_client: APIClient) -> None:
    """A record with no surface in it is the same as no record at all.

    The default is a client constant (`DEFAULT_SETTINGS_SURFACE` in
    `components/settings/surfaceMode.ts`), precisely so a server that has never
    heard of the toggle still yields today's rail. What this pins is the other
    half: the server must not invent a default of its own, because a server-side
    default is one more place the two halves can drift.
    """
    body = json.loads(api_client.get(PREFERENCES_URL).content)
    assert SETTINGS_SURFACE_KEY not in body.get("values", {})
    assert body["empty"] is True
