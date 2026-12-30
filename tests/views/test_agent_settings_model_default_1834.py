"""The per-agent default model over HTTP: one home, one ladder, two browsers.

The client stores this replaces were all browser-local, so a round-trip test
inside one client cannot tell a server-side home from a cache — it would pass
with the field read back out of ``localStorage``. Every test here therefore
either uses two independent clients with no shared storage, or asserts the
*source* the server's resolver names rather than the value alone.
"""

from __future__ import annotations

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from swarm.core import agent_settings as store
from swarm.core import user_preferences as prefs
from swarm.models import UserPreference

User = get_user_model()

SETTINGS_URL = "/v1/agents/worker/settings/"


@pytest.fixture(autouse=True)
def disable_api_auth(settings):
    settings.ENABLE_API_AUTH = False


@pytest.fixture(autouse=True)
def isolate_settings(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    store.reset_agent_settings_cache()


@pytest.fixture(autouse=True)
def no_installation_config(monkeypatch):
    """No ``settings.default_llm_profile`` from the host's real config file.

    Without this the resolution's floor rung answers with whatever the developer's
    ``~/.config/swarm/swarm_config.json`` says and every precedence assertion in
    this file is measuring the wrong thing.
    """
    monkeypatch.setattr(
        "swarm.core.llm_task_routing.load_swarm_config",
        lambda *a, **k: {"settings": {}, "llm": {}},
    )
    monkeypatch.setattr(
        "swarm.core.llm_task_routing.stored_default_profile",
        lambda config=None: None,
    )


@pytest.fixture
def operator():
    return User.objects.create_user(username="model-operator", password="x")


@pytest.fixture
def client_for(operator):
    def _make():
        client = APIClient()
        client.force_authenticate(user=operator)
        return client

    return _make


# --------------------------------------------------------------------------
# The home
# --------------------------------------------------------------------------


@pytest.mark.django_db
def test_get_publishes_both_halves_and_a_resolution(client_for):
    body = client_for().get(SETTINGS_URL).json()
    assert body["default_model"] == ""
    assert body["default_model_provider"] == ""
    # Unset is published as a resolution rather than omitted, so "nobody chose"
    # and "the endpoint said nothing" cannot be confused.
    assert body["default_model_resolution"]["source"] == "unset"
    assert body["default_model_resolution"]["configured"] is False


@pytest.mark.django_db
def test_a_default_written_by_one_browser_is_read_by_another(client_for):
    """The falsifier for "it lives in a browser store".

    Two clients with no shared storage of any kind, acting as the same
    operator. A value written through one must be visible on GET through the
    other. This cannot pass while the default lives in ``localStorage``: the
    second client has no second copy of anything to read.
    """
    first = client_for()
    saved = first.patch(
        SETTINGS_URL,
        {"default_model_provider": "vendor-a", "default_model": "chosen"},
        format="json",
    ).json()
    assert saved["default_model"] == "chosen"

    second = client_for()
    body = second.get(SETTINGS_URL).json()
    assert body["default_model"] == "chosen"
    assert body["default_model_provider"] == "vendor-a"
    assert body["default_model_resolution"]["source"] == "agent"
    assert body["default_model_resolution"]["explicit"] is True


@pytest.mark.django_db
def test_the_nested_pair_form_is_accepted(client_for):
    """`{"default_model": {"provider": …, "model": …}}` is the pair; a bare
    string is the model with no provider (the CLI seat's shape)."""
    client = client_for()
    body = client.patch(
        SETTINGS_URL,
        {"default_model": {"default_model_provider": "vendor-a", "default_model": "chosen"}},
        format="json",
    ).json()
    assert (body["default_model_provider"], body["default_model"]) == ("vendor-a", "chosen")

    cli_seat = client.patch(
        "/v1/agents/cli_agent/settings/", {"default_model": "cli-model-id"}, format="json"
    ).json()
    assert cli_seat["default_model"] == "cli-model-id"
    assert cli_seat["default_model_provider"] == ""


@pytest.mark.django_db
def test_a_provider_with_no_model_is_a_400(client_for):
    response = client_for().patch(SETTINGS_URL, {"default_model_provider": "vendor-a"}, format="json")
    assert response.status_code == 400
    assert "default_model" in response.json()["error"]


@pytest.mark.django_db
def test_a_patch_of_another_field_leaves_the_default_alone(client_for):
    """PATCH is a per-field merge, stated in the resource docstring. A save
    carrying the folder must not take the model with it."""
    client = client_for()
    client.patch(SETTINGS_URL, {"default_model": "chosen"}, format="json")
    body = client.patch(SETTINGS_URL, {"folder": "/tmp/ws"}, format="json").json()
    assert body["folder"] == "/tmp/ws"
    assert body["default_model"] == "chosen"


@pytest.mark.django_db
def test_two_concurrent_writers_of_different_halves_both_survive(client_for):
    """Neither half is a full replace of the pair: each is validated against
    the merged row, so a provider write completes a stored model instead of
    erasing it."""
    first = client_for()
    second = client_for()
    first.patch(SETTINGS_URL, {"default_model": "chosen"}, format="json")
    body = second.patch(SETTINGS_URL, {"default_model_provider": "vendor-a"}, format="json").json()
    assert (body["default_model_provider"], body["default_model"]) == ("vendor-a", "chosen")


# --------------------------------------------------------------------------
# The ladder, over HTTP
# --------------------------------------------------------------------------


@pytest.mark.django_db
def test_an_explicit_default_outranks_the_installation_default(client_for, monkeypatch):
    """The OWUI ``Interface.svelte`` regression, pinned: a deployment default
    must never overwrite a per-agent default the operator already chose."""
    monkeypatch.setattr(
        "swarm.views.agent_settings_api._installation_default",
        lambda: "installation-pick",
    )
    client = client_for()
    client.patch(SETTINGS_URL, {"default_model": "chosen"}, format="json")
    body = client.get(SETTINGS_URL).json()
    assert body["default_model_resolution"]["default_model"] == "chosen"
    assert body["default_model_resolution"]["source"] == "agent"


@pytest.mark.django_db
def test_the_installation_default_answers_only_when_nothing_else_does(client_for, monkeypatch):
    monkeypatch.setattr(
        "swarm.views.agent_settings_api._installation_default",
        lambda: "installation-pick",
    )
    body = client_for().get(SETTINGS_URL).json()
    assert body["default_model"] == ""
    assert body["default_model_resolution"]["source"] == "installation"
    assert body["default_model_resolution"]["inherited"] is True
    assert body["default_model_resolution"]["explicit"] is False


@pytest.mark.django_db
def test_the_legacy_preferences_row_is_readable_and_reported_as_such(operator, client_for):
    """The migration case, server-side.

    A per-agent model written before ``default_model`` existed lives in the
    ``agent_dropdowns`` preferences bag. It must still answer, and it must say
    it came from there — an inherited value presented as a choice is the lie
    this whole change is about.
    """
    UserPreference.objects.create(
        principal=f"user:{operator.get_username()}",
        values={prefs.AGENT_DROPDOWNS_KEY: {"worker": {"api": "legacy-pick"}}},
    )
    body = client_for().get(SETTINGS_URL).json()
    assert body["default_model"] == ""
    assert body["default_model_resolution"]["source"] == "preferences"
    assert body["default_model_resolution"]["default_model"] == "legacy-pick"
    assert body["default_model_resolution"]["explicit"] is False


@pytest.mark.django_db
def test_an_explicit_default_outranks_the_legacy_row(operator, client_for):
    UserPreference.objects.create(
        principal=f"user:{operator.get_username()}",
        values={prefs.AGENT_DROPDOWNS_KEY: {"worker": {"api": "legacy-pick"}}},
    )
    client = client_for()
    client.patch(SETTINGS_URL, {"default_model": "chosen"}, format="json")
    body = client.get(SETTINGS_URL).json()
    assert body["default_model_resolution"]["source"] == "agent"
    assert body["default_model_resolution"]["default_model"] == "chosen"


@pytest.mark.django_db
def test_a_deleted_profile_leaves_a_dangling_default_not_a_silent_reset(client_for, monkeypatch):
    """Specificity is not validity: the rung holds and the damage is reported,
    exactly as ``speech_endpoints`` does for a TTS endpoint whose slot was
    named and cannot answer."""
    monkeypatch.setattr(
        "swarm.views.agent_settings_api._installation_default",
        lambda: "installation-pick",
    )
    monkeypatch.setattr("swarm.views.agent_settings_api._known_models", lambda: {"still-here"})
    client = client_for()
    client.patch(SETTINGS_URL, {"default_model": "deleted-profile"}, format="json")
    body = client.get(SETTINGS_URL).json()
    resolution = body["default_model_resolution"]
    assert resolution["source"] == "agent"
    assert resolution["default_model"] == "deleted-profile"
    assert resolution["dangling"] is True
    assert any("deleted-profile" in problem for problem in resolution["problems"])


@pytest.mark.django_db
def test_an_unreadable_catalogue_does_not_make_every_default_dangle(client_for, monkeypatch):
    monkeypatch.setattr("swarm.views.agent_settings_api._known_models", lambda: None)
    client = client_for()
    client.patch(SETTINGS_URL, {"default_model": "anything"}, format="json")
    body = client.get(SETTINGS_URL).json()
    assert body["default_model_resolution"]["dangling"] is False
    assert body["default_model_resolution"]["problems"] == []


# --------------------------------------------------------------------------
# The legacy bag is not edited by this change, only preserved.
# --------------------------------------------------------------------------


@pytest.mark.django_db
def test_the_effort_field_survives_the_preferences_round_trip(operator):
    """``effort`` existed only in the browser bag: the SPA has carried it since
    REQ-200 while the server normalizer listed five fields and silently dropped
    it on every save. A field this normalizer omits is a value the server
    deletes, so the list is asserted, not assumed."""
    assert "effort" in prefs.AGENT_DROPDOWN_FIELDS
    cleaned = prefs.normalize_agent_dropdowns({"worker": {"effort": "high", "api": "p"}})
    assert cleaned == {"worker": {"effort": "high", "api": "p"}}


@pytest.mark.django_db
def test_a_secret_field_is_still_dropped_from_the_bag():
    """Adding a field to the list must not widen it to secrets."""
    cleaned = prefs.normalize_agent_dropdowns({"worker": {"api_key": "sk-nope", "effort": "high"}})
    assert cleaned == {"worker": {"effort": "high"}}
