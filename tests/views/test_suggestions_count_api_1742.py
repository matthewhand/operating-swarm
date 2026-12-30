"""#1742: the chip count is one persisted row, read and written through REST.

Two things are pinned here that the settings endpoint alone cannot show:

* ``GET /v1/agents/<id>/suggestions/`` with **no** ``count`` asks for what this
  seat stored, and with a ``count`` clamps that ask - so the post-turn frame and
  this query cannot answer with different numbers for the same seat;
* ``PATCH`` then ``GET`` on the settings endpoint round-trips the same value,
  which is the REST half of the parity claim the WebUI and the CLI share.

The specialist is a stub with a recorded prompt rather than a canned list,
because the number under test is the one the request asked for, not the one the
stub happened to return.
"""

from __future__ import annotations

import pytest
from rest_framework.test import APIClient

from swarm.core import agent_settings as store
from swarm.core.agent_settings import KEY_SUGGESTIONS_COUNT

AGENT = "worker"


@pytest.fixture
def api_client():
    return APIClient()


@pytest.fixture
def asked_for():
    return []


@pytest.fixture(autouse=True)
def _isolate(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    store.reset_agent_settings_cache()
    yield
    store.reset_agent_settings_cache()


@pytest.fixture(autouse=True)
def _stub_specialist(monkeypatch, asked_for):
    """One suggestions-role seat whose ``suggest`` records its prompt."""

    class Stub:
        role = "suggestions"
        name = "suggester"

        def suggest(self, prompt):
            asked_for.append(prompt)
            return ["From specialist", "Second chip", "Third chip", "Fourth chip"]

    import swarm.core.suggestions as suggestions_module

    monkeypatch.setattr(
        suggestions_module,
        "find_role_agent",
        lambda agents, role: Stub(),
    )


@pytest.fixture(autouse=True)
def _toggle_on():
    store.update_settings(AGENT, {"use_suggestions": True})


def test_a_query_with_no_count_asks_for_the_stored_choice(api_client, asked_for):
    store.update_settings(AGENT, {KEY_SUGGESTIONS_COUNT: 4})
    response = api_client.get(f"/v1/agents/{AGENT}/suggestions/?mode=kickstart")
    assert response.status_code == 200
    assert "exactly 4" in asked_for[0]


def test_a_query_with_no_count_falls_back_to_the_default(api_client, asked_for):
    response = api_client.get(f"/v1/agents/{AGENT}/suggestions/?mode=kickstart")
    assert response.status_code == 200
    assert "exactly 3" in asked_for[0]


def test_a_named_count_wins_over_the_stored_choice(api_client, asked_for):
    """An explicit ask is a request, not a reset of the saved preference."""
    store.update_settings(AGENT, {KEY_SUGGESTIONS_COUNT: 4})
    response = api_client.get(f"/v1/agents/{AGENT}/suggestions/?count=3")
    assert response.status_code == 200
    assert "exactly 3" in asked_for[0]
    # The stored row is untouched by a read that named a count.
    assert store.suggestions_count_for(AGENT) == 4


def test_a_nonsense_count_is_clamped_not_refused(api_client, asked_for):
    store.update_settings(AGENT, {KEY_SUGGESTIONS_COUNT: 4})
    response = api_client.get(f"/v1/agents/{AGENT}/suggestions/?count=lots")
    assert response.status_code == 200
    assert "exactly 3" in asked_for[0]


def test_an_empty_count_parameter_reads_as_no_ask(api_client, asked_for):
    store.update_settings(AGENT, {KEY_SUGGESTIONS_COUNT: 4})
    response = api_client.get(f"/v1/agents/{AGENT}/suggestions/?count=")
    assert response.status_code == 200
    assert "exactly 4" in asked_for[0]


def test_the_settings_payload_publishes_the_same_row(api_client):
    store.update_settings(AGENT, {KEY_SUGGESTIONS_COUNT: 4})
    response = api_client.get(f"/v1/agents/{AGENT}/settings/")
    assert response.status_code == 200
    assert response.json()[KEY_SUGGESTIONS_COUNT] == 4


def test_patch_then_get_is_a_round_trip(api_client):
    patched = api_client.patch(
        f"/v1/agents/{AGENT}/settings/",
        {KEY_SUGGESTIONS_COUNT: 4},
        format="json",
    )
    assert patched.status_code == 200
    assert patched.json()[KEY_SUGGESTIONS_COUNT] == 4
    fetched = api_client.get(f"/v1/agents/{AGENT}/settings/")
    assert fetched.json()[KEY_SUGGESTIONS_COUNT] == 4


def test_a_patch_outside_the_contract_is_clamped_by_the_store(api_client):
    """A 400 here would be defensible; a clamped row is what the contract does."""
    patched = api_client.patch(
        f"/v1/agents/{AGENT}/settings/",
        {KEY_SUGGESTIONS_COUNT: 9},
        format="json",
    )
    assert patched.status_code == 200
    assert patched.json()[KEY_SUGGESTIONS_COUNT] == 4


def test_patching_the_count_leaves_the_toggle_alone(api_client):
    patched = api_client.patch(
        f"/v1/agents/{AGENT}/settings/",
        {KEY_SUGGESTIONS_COUNT: 4},
        format="json",
    )
    assert patched.json()["use_suggestions"] is True