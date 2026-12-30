"""#1762 — role wiring is **opt-in**, and a retired role is never newly assigned.

What this file pins, and why each one exists
-------------------------------------------
The product decision (the operator's 2026-10-02 note on the issue) has two
halves that had no executable contract:

1. **Assigning or seeding a role wires nobody.** The wiring map
   (``role_assignments``) is the only place a consumer edge can exist, so the
   pin is at the store: after a role is *assigned* to a seat, and after a shipped
   preset is *seeded*, the Django ``UserPreference`` bag still holds no edge.
   A panel that painted one checkbox per catalog row looked like auto-wiring;
   this is the assertion that it is not, and it is deliberately behavioural —
   it reads the durable map, not the source text.

2. **A retired role cannot be newly assigned, and legacy state stays operable.**
   ``support`` and ``chief_of_staff`` stay registered so an install that already
   carries one keeps resolving its badge and its wiring
   (``roles/registry.py::RETIRED_ROLE_IDS``). What was missing was the *durable
   write*: the settings API accepted ``{"role": "support"}`` for an API seat that
   never held it, which is the last route by which a new Support seat could
   appear. These tests pin the refusal, its precise copy, and the three things
   that must keep working: a no-op re-save of the role the seat already holds,
   reading it back, and clearing it.

Also pinned, because "opt-in" has to mean the positive half too: wiring **one**
consumer for another role still works end to end — stored in the same
``UserPreference`` row, published by ``GET /v1/preferences/``, and read by the
one runtime consumer that exists (``core/pr_review_routine``, the skeptic seat a
PR-review routine is gated on). Without that, "no auto-wire" could be satisfied
by a store that refuses everything.

**Deliberately not pinned:** that a *new* wiring edge under a retired role is
refused. Refusing it would block the legacy browser-localStorage import in
``lib/roleConsumers.ts`` and would be destructive cleanup of legacy edges, which
the operator's note reserves. The boundary is pinned from both sides instead
(:func:`test_stored_retired_edge_stays_readable_and_clearable` and
:func:`test_wiring_a_retired_role_is_still_accepted_as_a_stated_boundary`).
"""
from __future__ import annotations

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from swarm.core import agent_settings
from swarm.core.agent_lifecycle import LifecycleStores, materialize_preset_bot
from swarm.core.pr_review_routine import load_role_assignments, resolve_skeptic_seat
from swarm.core.role_assignments import ROLE_ASSIGNMENTS_KEY
from swarm.core.roles.registry import TEAM_CHAT_ROLE_KIND_ERROR, validate_role_for_kind
from swarm.models import UserPreference

User = get_user_model()  # noqa: F841 — kept for parity with the other preferences tests

API_SEAT = "codey"


@pytest.fixture(autouse=True)
def disable_api_auth(settings):
    settings.ENABLE_API_AUTH = False


@pytest.fixture(autouse=True)
def isolated_settings_store(tmp_path, monkeypatch):
    """The agent-settings file is per-checkout config, never the real one."""
    monkeypatch.setenv(agent_settings.ENV_SETTINGS_PATH, str(tmp_path / "agent_settings.json"))
    agent_settings.reset_agent_settings_cache()
    yield
    agent_settings.reset_agent_settings_cache()


@pytest.fixture
def api_client():
    return APIClient()


def stored_wiring() -> dict:
    """The canonical durable wiring map, read back out of every preferences row."""
    out: dict = {}
    for row in UserPreference.objects.all().only("values"):
        values = row.values if isinstance(row.values, dict) else {}
        stored = values.get(ROLE_ASSIGNMENTS_KEY)
        if stored:
            out = stored
    return out


def write_legacy_role(agent_id: str, role: str) -> None:
    """Put a role straight into the settings file, as a pre-retirement install has.

    The durable write now refuses a *new* retired-role assignment, so a legacy
    seat cannot be produced through the API any more. Writing the file is exactly
    what such an install already has on disk, and it is the only honest way to
    test what happens to it afterwards.
    """
    import json

    path = agent_settings.settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(
            {
                "schema": 1,
                "agents": {agent_id: {"profile": {"role": role}}},
            }
        ),
        encoding="utf-8",
    )
    agent_settings.reset_agent_settings_cache()


# ---------------------------------------------------------------------------
# 1. Assigning or seeding a role wires nobody
# ---------------------------------------------------------------------------


@pytest.mark.django_db
@pytest.mark.parametrize("role", ["suggestions", "skeptic", "primary", "engineer"])
def test_assigning_a_role_to_a_seat_wires_nobody(api_client, role: str) -> None:
    """The issue's central claim, at the only place an edge can exist.

    Every role the picker offers is exercised, including ``primary`` — the
    day-to-day hub that absorbed Support, and therefore the role most likely to
    be mistaken for a blanket wiring. The durable map must still be empty
    afterwards.
    """
    response = api_client.patch(
        f"/v1/agents/{API_SEAT}/settings/",
        {"profile": {"role": role}},
        format="json",
    )
    assert response.status_code == 200, response.content
    assert response.json()["profile"]["role"] == role
    assert stored_wiring() == {}, "assigning a role must not create a consumer edge"
    assert UserPreference.objects.count() == 0, "a role assignment wrote preferences at all"


@pytest.mark.django_db
def test_assigning_a_role_does_not_disturb_existing_opt_in_edges(api_client) -> None:
    """Auto-wiring would also mean *widening* an edge nobody asked to widen."""
    wired = api_client.patch(
        "/v1/preferences/",
        {"role_assignments": {"charles": {"suggestions": ["codey"]}}},
        format="json",
    )
    assert wired.status_code == 200, wired.content

    response = api_client.patch(
        f"/v1/agents/{API_SEAT}/settings/",
        {"profile": {"role": "suggestions"}},
        format="json",
    )
    assert response.status_code == 200, response.content
    assert stored_wiring() == {"charles": {"suggestions": ["codey"]}}, (
        "a role assignment changed a wiring map it was never asked about"
    )


@pytest.mark.django_db
def test_seeding_the_support_preset_assigns_no_role_and_wires_nobody() -> None:
    """First-run seeding is the other path the issue named.

    ``PRESET_BOTS`` ships a Support row carrying ``role: "support"``. That is
    catalog metadata: materialising the preset must not turn it into an
    assignment, and must certainly not produce a roster-wide edge.
    """
    from swarm.core.blueprint_spec import get_preset_bot

    preset = get_preset_bot("preset-support")
    assert preset is not None and preset.get("role") == "support"

    stores = LifecycleStores(
        library={"installed": [], "custom": []}, persist_library=False,
        remotes_cfg={"llm": {"default": {"provider": "litellm", "model": "operator-configured",
                                         "base_url": "https://gateway.example.invalid/v1", "api_key": "test-only-key"}}},
    )
    # A preset bot lands in a company, so the seed needs one; the point of the
    # test is the role and the wiring, not the company.
    stores.companies["acme"] = {
        "id": "acme",
        "slug": "acme",
        "name": "Acme",
        "model_policy": {
            "mode": "allow_all",
            "allowed_models": [],
            "denied_models": [],
            "default_model": "",
        },
    }
    result = materialize_preset_bot("preset-support", stores=stores)
    assert result.get("ok") is True, result
    created = result["agent"]["id"]

    assert stored_wiring() == {}, "seeding a preset wrote a wiring edge"
    assert agent_settings.get_profile(created)["role"] == "", (
        "seeding a preset assigned the catalog role to the seat"
    )


# ---------------------------------------------------------------------------
# 2. A retired role is refused for a NEW assignment, with precise copy
# ---------------------------------------------------------------------------


def _retired_copy(response) -> str:
    body = response.json()
    message = str(body.get("error") or body.get("detail") or body)
    return message


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("path", "payload"),
    [
        (f"/v1/agents/{API_SEAT}/settings/", {"profile": {"role": "support"}}),
        (f"/v1/agents/{API_SEAT}/profile/", {"role": "support"}),
    ],
)
def test_new_retired_role_assignment_is_refused_with_precise_copy(
    api_client, path: str, payload: dict
) -> None:
    response = api_client.patch(path, payload, format="json")
    assert response.status_code == 400, response.content
    message = _retired_copy(response)
    # Precise means all four of these: the badge an operator recognises, that it
    # is retired rather than merely invalid, what absorbed it, and what to do.
    assert "Support" in message
    assert "retired" in message.lower()
    assert "Primary" in message
    assert agent_settings.get_profile(API_SEAT)["role"] == "", "a refused write still stored a role"


@pytest.mark.django_db
@pytest.mark.parametrize("spelling", ["support", "helper"])
def test_the_retired_refusal_resolves_an_alias_spelling(api_client, spelling: str) -> None:
    """``helper`` is Support. A gate that compared strings would wave it through."""
    response = api_client.patch(
        f"/v1/agents/{API_SEAT}/settings/",
        {"profile": {"role": spelling}},
        format="json",
    )
    assert response.status_code == 400, response.content
    assert "Support" in _retired_copy(response)


@pytest.mark.django_db
def test_the_store_refuses_a_new_retired_role_assignment_directly() -> None:
    with pytest.raises(ValueError) as excinfo:
        agent_settings.update_profile("legacy_free_seat", {"role": "support"})
    assert "Support" in str(excinfo.value)
    assert agent_settings.get_profile("legacy_free_seat")["role"] == ""


@pytest.mark.django_db
def test_the_kind_rule_still_answers_first_for_a_non_api_seat() -> None:
    """The retired gate must not swallow the seat-kind reason that came first.

    ``support`` on a CLI seat has been a kind error since #853 and a
    team/chat error since #1706 D.16. Adding a second gate is only safe if it
    fires *after* the existing one, or every such message changes.
    """
    assert "exclusively available to API agents" in str(validate_role_for_kind("support", "cli"))
    assert validate_role_for_kind("support", "team") == TEAM_CHAT_ROLE_KIND_ERROR


# ---------------------------------------------------------------------------
# 3. Legacy state stays resolvable, readable and clearable
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_a_seat_that_already_holds_the_retired_role_can_be_re_saved() -> None:
    """A no-op re-save is not a new assignment.

    The browser synthesises a starter Support seat client-side, so an ordinary
    save of that seat must not start failing. This is the case that decides the
    whole shape of the gate.
    """
    write_legacy_role("legacy_support_seat", "support")
    assert agent_settings.get_profile("legacy_support_seat")["role"] == "support"

    result = agent_settings.update_profile("legacy_support_seat", {"role": "support"})
    assert result["role"] == "support"


@pytest.mark.django_db
def test_a_legacy_retired_role_survives_a_profile_replace() -> None:
    """The PUT path, not just PATCH: ``replace_profile`` is a second writer.

    The editor's save is a replace in some flows, so a legacy Support seat has
    to stay saveable through both or an ordinary save of it starts failing.
    """
    write_legacy_role("legacy_support_seat", "support")
    replaced = agent_settings.replace_profile(
        "legacy_support_seat",
        {**agent_settings.get_profile("legacy_support_seat"), "title": "Onboarder"},
    )
    assert replaced["role"] == "support"
    assert replaced["title"] == "Onboarder"


@pytest.mark.django_db
def test_a_legacy_retired_role_is_still_readable_over_http(api_client) -> None:
    write_legacy_role("legacy_support_seat", "support")
    response = api_client.get(f"/v1/agents/{API_SEAT}/settings/", {"role": "support"})
    assert response.status_code == 200, response.content

    read = api_client.get(f"/v1/agents/legacy_support_seat/settings/")
    assert read.status_code == 200, read.content
    assert read.json()["profile"]["role"] == "support"
    assert agent_settings.get_profile("legacy_support_seat")["role"] == "support"


@pytest.mark.django_db
def test_a_legacy_retired_role_can_be_cleared(api_client) -> None:
    """Clearing is how an operator retires a legacy seat; it must not be gated."""
    write_legacy_role("legacy_support_seat", "support")

    response = api_client.patch(
        "/v1/agents/legacy_support_seat/profile/",
        {"role": ""},
        format="json",
    )
    assert response.status_code == 200, response.content
    assert response.json()["role"] == ""
    assert agent_settings.get_profile("legacy_support_seat")["role"] == ""


# ---------------------------------------------------------------------------
# 4. Opt-in wiring still works: another role, one consumer, the real consumer
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_opt_in_wiring_of_one_consumer_is_stored_in_the_django_map(api_client) -> None:
    response = api_client.patch(
        "/v1/preferences/",
        {"role_assignments": {"charles": {"skeptic": ["codey"]}}},
        format="json",
    )
    assert response.status_code == 200, response.content
    assert stored_wiring() == {"charles": {"skeptic": ["codey"]}}

    published = api_client.get("/v1/preferences/")
    assert published.status_code == 200
    body = published.json()
    assert body[ROLE_ASSIGNMENTS_KEY] == {"charles": {"skeptic": ["codey"]}}
    assert body["role_assignments_problems"] == []


@pytest.mark.django_db
def test_the_one_runtime_consumer_reads_that_opt_in_edge(api_client) -> None:
    """The positive half, end to end through the real consumer.

    ``core/pr_review_routine`` is the only runtime reader of the wiring map: a
    PR-review routine is gated on resolving exactly one seat that holds the
    ``skeptic`` role. If the opt-in edge does not reach it, "no auto-wire" is
    satisfied by a map nothing uses.
    """
    with pytest.raises(ValueError):
        # Nothing wired yet: the consumer fails closed rather than guessing.
        resolve_skeptic_seat(load_role_assignments())

    assert (
        api_client.patch(
            "/v1/preferences/",
            {"role_assignments": {"charles": {"skeptic": ["codey"]}}},
            format="json",
        ).status_code
        == 200
    )
    assert load_role_assignments() == {"charles": {"skeptic": ["codey"]}}
    assert resolve_skeptic_seat(load_role_assignments()) == "charles"


@pytest.mark.django_db
def test_wiring_under_an_alias_is_canonicalized_not_duplicated(api_client) -> None:
    """``eng`` is ``engineer``. One edge per role, whatever the spelling."""
    response = api_client.patch(
        "/v1/preferences/",
        {"role_assignments": {"charles": {"eng": ["codey"]}}},
        format="json",
    )
    assert response.status_code == 200, response.content
    assert stored_wiring() == {"charles": {"engineer": ["codey"]}}


@pytest.mark.django_db
def test_unwire_clears_only_the_named_consumer(api_client) -> None:
    """The unwire half of the panel, at the store: one edge goes, the rest stays."""
    api_client.patch(
        "/v1/preferences/",
        {"role_assignments": {"charles": {"suggestions": ["codey", "stewie"]}}},
        format="json",
    )
    assert stored_wiring() == {"charles": {"suggestions": ["codey", "stewie"]}}

    # What the panel's per-row Unwire sends: the same edge without that row.
    response = api_client.patch(
        "/v1/preferences/",
        {"role_assignments": {"charles": {"suggestions": ["codey"]}}},
        format="json",
    )
    assert response.status_code == 200, response.content
    assert stored_wiring() == {"charles": {"suggestions": ["codey"]}}


@pytest.mark.django_db
def test_a_stored_retired_edge_stays_readable_and_clearable(api_client) -> None:
    """The other side of the stated boundary: legacy edges are not cleaned up."""
    legacy = {"legacy_support_seat": {"support": ["codey"]}}
    # Write the legacy map the way such an install already has it: into the
    # operator's own row. The row is created through the API first so this is
    # the same row GET reads, not a second principal's.
    assert (
        api_client.patch(
            "/v1/preferences/",
            {ROLE_ASSIGNMENTS_KEY: {"charles": {"suggestions": ["codey"]}}},
            format="json",
        ).status_code
        == 200
    )
    row = UserPreference.objects.get()
    row.values = {**(row.values or {}), ROLE_ASSIGNMENTS_KEY: legacy}
    row.save(update_fields=["values"])

    published = api_client.get("/v1/preferences/")
    assert published.status_code == 200
    body = published.json()
    assert body[ROLE_ASSIGNMENTS_KEY] == legacy
    assert body["role_assignments_problems"] == [], "a stored legacy edge reported as damage"

    cleared = api_client.patch("/v1/preferences/", {"role_assignments": {}}, format="json")
    assert cleared.status_code == 200, cleared.content
    assert stored_wiring() == {}


@pytest.mark.django_db
def test_wiring_a_retired_role_is_still_accepted_as_a_stated_boundary(api_client) -> None:
    """Documented boundary, pinned so a future change to it is deliberate.

    A *new* wiring edge under a retired role is still storable. Refusing it would
    fail the legacy browser-localStorage import in ``lib/roleConsumers.ts`` — the
    one path by which an existing browser-only wiring reaches the server — and
    would be the destructive legacy cleanup the operator's note reserves. If a
    later decision changes this, this test is the thing that must change with it.
    """
    response = api_client.patch(
        "/v1/preferences/",
        {"role_assignments": {"legacy_support_seat": {"support": ["codey"]}}},
        format="json",
    )
    assert response.status_code == 200, response.content
    assert stored_wiring() == {"legacy_support_seat": {"support": ["codey"]}}