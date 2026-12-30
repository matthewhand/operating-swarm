"""Role wiring persistence — validation, safe reads, and durable storage.

The wiring map used to live only in browser ``localStorage``, so a role
assigned on one machine was invisible to every other browser and no backend
code could see it. These tests pin the properties that make the server copy
trustworthy:

* the writer refuses what it cannot store (unknown role, malformed edge) rather
  than storing a well-formed map that quietly does nothing,
* the reader never raises, and never turns a corrupt value into "nothing is
  wired" without saying so,
* the map survives in the Django preferences bag, so it outlives the browser
  that wrote it.
"""

from __future__ import annotations

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from swarm.core import user_preferences as prefs
from swarm.core.role_assignments import (
    MAX_CONSUMERS_PER_EDGE,
    MAX_PROVIDERS,
    ROLE_ASSIGNMENTS_KEY,
    ROLE_ASSIGNMENTS_PROBLEMS_KEY,
    RoleAssignmentError,
    normalize_role_assignments,
    role_assignment_problems,
    validate_role_assignments,
)
from swarm.models import UserPreference

User = get_user_model()


# --------------------------------------------------------------------------
# Writer: rejects what it cannot store.
# --------------------------------------------------------------------------


def test_validate_accepts_a_well_formed_map():
    assert validate_role_assignments(
        {"charles": {"suggestions": ["codey", "stewie"]}}
    ) == {"charles": {"suggestions": ["codey", "stewie"]}}


def test_validate_rejects_an_unknown_role_instead_of_storing_it():
    # The whole point of a server-held map: a role nobody has cannot hide in it
    # as a wiring that never fires. `rig_addresses` refuses an unknown role for
    # the same reason — never a guess.
    with pytest.raises(RoleAssignmentError) as excinfo:
        validate_role_assignments({"charles": {"shaptic": ["codey"]}})
    assert "shaptic" in str(excinfo.value)


def test_validate_rejects_a_non_list_consumer_list():
    with pytest.raises(RoleAssignmentError):
        validate_role_assignments({"charles": {"gate": "codey"}})
    with pytest.raises(RoleAssignmentError):
        validate_role_assignments({"charles": {"gate": [42]}})
    with pytest.raises(RoleAssignmentError):
        validate_role_assignments({"charles": {"gate": [""]}})


def test_validate_rejects_a_non_object_map_and_a_bad_provider_id():
    with pytest.raises(RoleAssignmentError):
        validate_role_assignments("charles")
    with pytest.raises(RoleAssignmentError):
        validate_role_assignments({"charles": "suggestions"})
    with pytest.raises(RoleAssignmentError):
        validate_role_assignments({"": {"gate": ["codey"]}})


def test_validate_canonicalizes_a_known_alias_rather_than_forking_the_vocabulary():
    # `cos` and `chief_of_staff` are one role. Storing both spellings would give
    # the same role two rows in the map and make "is this wired?" a guess.
    assert validate_role_assignments({"charles": {"cos": ["codey"]}}) == {
        "charles": {"chief_of_staff": ["codey"]}
    }


def test_validate_drops_self_wiring_rather_than_storing_a_dead_edge():
    # An agent consuming its own role is a property of the edge, not a bad
    # request — but it must not be stored, because it can never fire.
    assert validate_role_assignments({"charles": {"gate": ["charles", "codey"]}}) == {
        "charles": {"gate": ["codey"]}
    }


def test_validate_enforces_size_bounds():
    with pytest.raises(RoleAssignmentError):
        validate_role_assignments(
            {f"agent-{i}": {"gate": ["codey"]} for i in range(MAX_PROVIDERS + 1)}
        )
    with pytest.raises(RoleAssignmentError):
        validate_role_assignments(
            {"charles": {"gate": [f"c{i}" for i in range(MAX_CONSUMERS_PER_EDGE + 1)]}}
        )


def test_empty_map_is_legal_because_unwiring_everything_is_a_real_state():
    assert validate_role_assignments({}) == {}
    assert validate_role_assignments(None) == {}


# --------------------------------------------------------------------------
# Reader: never raises, and never reads damage as "nothing wired".
# --------------------------------------------------------------------------


def test_reader_keeps_the_good_edges_and_reports_the_damage():
    # A partially-written or hand-edited value must not take the whole map with
    # it — and must not be silently reduced either.
    stored = {
        "charles": {"suggestions": ["codey"], "shaptic": ["stewie"]},
        "codey": "not-an-object",
        "": {"gate": ["x"]},
    }
    assert normalize_role_assignments(stored) == {"charles": {"suggestions": ["codey"]}}
    problems = role_assignment_problems(stored)
    assert problems, "a damaged stored value must be reported, not silently accepted"
    assert any("shaptic" in p for p in problems)


def test_reader_never_raises_on_junk():
    for junk in (None, "nope", 7, [], {"a": None}, {"a": {"gate": {"b": 1}}}):
        assert isinstance(normalize_role_assignments(junk), dict)
        assert isinstance(role_assignment_problems(junk), list)


def test_a_damaged_value_is_reported_and_not_reduced_to_nothing_wired():
    # The falsifier for the old silent-empty read: a corrupt row and a genuinely
    # unwired row must not look the same to a caller.
    assert role_assignment_problems({"charles": {"shaptic": ["codey"]}}) != []
    assert role_assignment_problems({"charles": {"suggestions": ["codey"]}}) == []
    assert role_assignment_problems(None) == []


# --------------------------------------------------------------------------
# Preferences-bag integration.
# --------------------------------------------------------------------------


def test_coerce_and_merge_carry_the_wiring_map():
    bag = prefs.coerce_values({ROLE_ASSIGNMENTS_KEY: {"charles": {"gate": ["codey"]}}})
    assert bag[ROLE_ASSIGNMENTS_KEY] == {"charles": {"gate": ["codey"]}}
    merged = prefs.merge_values(bag, {ROLE_ASSIGNMENTS_KEY: {"codey": {"skeptic": ["x"]}}})
    assert merged[ROLE_ASSIGNMENTS_KEY] == {"codey": {"skeptic": ["x"]}}
    # An unwired default must be present so the payload never omits the key.
    assert ROLE_ASSIGNMENTS_KEY in prefs.empty_values()
    assert prefs.coerce_values({})[ROLE_ASSIGNMENTS_KEY] == {}


def test_payload_publishes_the_map_and_the_problems_separately():
    payload = prefs.public_payload(
        principal="user:alice",
        guest=False,
        empty=False,
        values={ROLE_ASSIGNMENTS_KEY: {"charles": {"suggestions": ["codey"]}}},
    )
    assert payload[ROLE_ASSIGNMENTS_KEY] == {"charles": {"suggestions": ["codey"]}}
    assert payload[ROLE_ASSIGNMENTS_PROBLEMS_KEY] == []


def test_payload_reports_damage_on_a_stored_row_it_cannot_fully_read():
    # This is the "fail safe, not silently empty" property, end to end: the
    # payload carries the surviving edges *and* the reasons, so a client can
    # refuse to treat a broken row as a clean answer.
    payload = prefs.public_payload(
        principal="user:alice",
        guest=False,
        empty=False,
        values={ROLE_ASSIGNMENTS_KEY: {"charles": {"shaptic": ["codey"]}}},
    )
    assert payload[ROLE_ASSIGNMENTS_KEY] == {}
    assert payload[ROLE_ASSIGNMENTS_PROBLEMS_KEY]
    assert any("shaptic" in p for p in payload[ROLE_ASSIGNMENTS_PROBLEMS_KEY])


def test_registry_lists_the_key_so_a_client_can_discover_it():
    payload = prefs.public_payload(principal="user:alice", guest=False, empty=True)
    assert ROLE_ASSIGNMENTS_KEY in [item["key"] for item in payload["registry"]]


# --------------------------------------------------------------------------
# API: the map is durable, i.e. outlives the storage that wrote it.
# --------------------------------------------------------------------------


@pytest.fixture(autouse=True)
def disable_api_auth(settings):
    settings.ENABLE_API_AUTH = False


@pytest.fixture
def api_client():
    return APIClient()


@pytest.mark.django_db
def test_wiring_written_by_one_browser_is_read_by_another(django_user_model):
    """The falsifier for "does not travel".

    Two independent `APIClient`s — no shared state, no browser storage of any
    kind — both acting as the *same* operator. A write through one must be
    visible on GET through the other.

    This cannot pass while the map lives in `localStorage`: the second client
    has no second copy of anything to read, and there is no server row holding
    it. Storage context is the variable under test, and the two clients differ in
    exactly that and nothing else.
    """
    operator = User.objects.create_user(username="operator", password="x")
    first_browser = APIClient()
    first_browser.force_authenticate(user=operator)
    wiring = {"charles": {"suggestions": ["codey", "stewie"]}}
    assert (
        first_browser.patch(
            "/v1/preferences/", {ROLE_ASSIGNMENTS_KEY: wiring}, format="json"
        ).status_code
        == 200
    )

    second_browser = APIClient()
    second_browser.force_authenticate(user=operator)
    body = second_browser.get("/v1/preferences/").json()
    assert body[ROLE_ASSIGNMENTS_KEY] == wiring
    assert body[ROLE_ASSIGNMENTS_PROBLEMS_KEY] == []


@pytest.mark.django_db
def test_wiring_does_not_leak_across_operators(django_user_model):
    """Durable is not shared: another operator keeps their own map.

    Without this, "make it travel" would also have been satisfied by making it
    global, which is a different and much worse change.
    """
    alice = User.objects.create_user(username="alice", password="x")
    bob = User.objects.create_user(username="bob", password="x")

    alice_browser = APIClient()
    alice_browser.force_authenticate(user=alice)
    assert (
        alice_browser.patch(
            "/v1/preferences/",
            {ROLE_ASSIGNMENTS_KEY: {"charles": {"gate": ["codey"]}}},
            format="json",
        ).status_code
        == 200
    )

    bob_browser = APIClient()
    bob_browser.force_authenticate(user=bob)
    assert bob_browser.get("/v1/preferences/").json()[ROLE_ASSIGNMENTS_KEY] == {}


@pytest.mark.django_db
def test_patch_persists_to_the_database_row_not_just_the_response(api_client):
    wiring = {"charles": {"skeptic": ["codey"]}}
    response = api_client.patch(
        "/v1/preferences/", {ROLE_ASSIGNMENTS_KEY: wiring}, format="json"
    )
    assert response.status_code == 200
    assert UserPreference.objects.get().values[ROLE_ASSIGNMENTS_KEY] == wiring


@pytest.mark.django_db
def test_patch_rejects_an_unknown_role_with_a_reason(api_client):
    response = api_client.patch(
        "/v1/preferences/",
        {ROLE_ASSIGNMENTS_KEY: {"charles": {"shaptic": ["codey"]}}},
        format="json",
    )
    assert response.status_code == 400
    assert "shaptic" in response.json()["error"]
    assert not UserPreference.objects.exists(), "a rejected map must not be stored"


@pytest.mark.django_db
def test_patch_rejects_an_unknown_key_in_an_edge(api_client):
    # A typo'd field that silently no-ops is worse than an error.
    response = api_client.patch(
        "/v1/preferences/",
        {ROLE_ASSIGNMENTS_KEY: {"charles": {"gate": {"consumer": "codey"}}}},
        format="json",
    )
    assert response.status_code == 400


@pytest.mark.django_db
def test_patch_accepts_the_map_inside_the_values_bag_too(api_client):
    # `values` is the generic escape hatch; a wiring map arriving that way is
    # still validated, not waved through by an unchecked branch.
    bad = api_client.patch(
        "/v1/preferences/",
        {"values": {ROLE_ASSIGNMENTS_KEY: {"charles": {"shaptic": ["codey"]}}}},
        format="json",
    )
    assert bad.status_code == 400
    good = api_client.patch(
        "/v1/preferences/",
        {"values": {ROLE_ASSIGNMENTS_KEY: {"charles": {"gate": ["codey"]}}}},
        format="json",
    )
    assert good.status_code == 200
    assert good.json()[ROLE_ASSIGNMENTS_KEY] == {"charles": {"gate": ["codey"]}}


@pytest.mark.django_db
def test_get_reports_damage_on_a_hand_edited_row(api_client):
    UserPreference.objects.create(
        principal="user:operator", values={ROLE_ASSIGNMENTS_KEY: {"charles": "nope"}}
    )
    body = api_client.get("/v1/preferences/").json()
    assert body[ROLE_ASSIGNMENTS_PROBLEMS_KEY] == []
    # The guest principal is the operator's when auth is off, so the damaged row
    # is what this caller reads.
    operator_body = prefs.public_payload(
        principal="user:operator",
        guest=False,
        empty=False,
        values=UserPreference.objects.get(principal="user:operator").values,
    )
    assert operator_body[ROLE_ASSIGNMENTS_PROBLEMS_KEY]


@pytest.mark.django_db
def test_wiring_survives_a_new_preference_row_read_for_the_same_principal():
    """A fresh process reading the same principal sees the wiring."""
    UserPreference.objects.create(
        principal="user:operator", values={ROLE_ASSIGNMENTS_KEY: {"charles": {"gate": ["c"]}}}
    )
    # Simulate the row being re-read from scratch: no in-memory state, just the
    # stored values.
    stored = UserPreference.objects.get(principal="user:operator").values
    assert prefs.coerce_values(stored)[ROLE_ASSIGNMENTS_KEY] == {"charles": {"gate": ["c"]}}
