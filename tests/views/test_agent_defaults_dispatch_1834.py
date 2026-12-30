"""#1834's remaining leg: the persisted per-agent default must reach *execution*.

Everything above the dispatch layer already exists. ``agent_settings`` stores the
pair, ``PATCH /v1/agents/<id>/settings/`` writes it, and
``resolve_agent_model_default`` ranks it — but ``resolve_agent_model_default``
had exactly one production caller (the settings API that *publishes* it), so
turn-time selection kept answering from ``swarm_config`` alone. The default was
reported and never used.

These tests close that gap through the runtime, not through the helper:

* the write is an **authenticated** ``PATCH`` to the real REST resource;
* the reader is the **real canonical resolver**, ``get_blueprint_instance`` —
  the one function every send path goes through: ``/v1/chat/completions``
  (``chat_views``), ``/v1/responses`` (``responses_views``), the background job
  worker (``chat_jobs.run_job``) and the async response worker
  (``responses_views._run_background_response``), websocket chat
  (``stubs_mixin``), roster, routine and router dispatch;
* the execution is a **fake dispatcher** installed on the real seat class, so
  nothing is ever sent to a provider: it records the profile the seat *would*
  dispatch with and yields one canned answer.

The falsifier this file exists for is falsifier **F-1834 step 5** from
``model-defaults-catalog-closure-review-result.md``: with the server home set and
``swarm_config`` untouched, which model id actually reaches the turn.
"""

from __future__ import annotations

import json
import threading
import uuid
from unittest.mock import Mock

import pytest
from asgiref.sync import async_to_sync
from django.apps import apps
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
from swarm.core import agent_settings as store
from swarm.views import responses_views
from swarm.views import utils as view_utils

User = get_user_model()

SETTINGS_URL = "/v1/agents/{seat}/settings/"

#: Three API-namespace profiles. ``installation-default`` is the
#: ``settings.default_llm_profile`` floor, so a seat default and the configured
#: default differ by value and not only by provenance.
INSTALLATION_CONFIG = {
    "llm": {
        "seat-pick": {"provider": "openai", "model": "seat-pick/model", "api_key": "sk-seat"},
        "explicit-pick": {"provider": "openai", "model": "explicit-pick/model", "api_key": "sk-exp"},
        "second-seat-pick": {"provider": "openai", "model": "second-seat/model", "api_key": "sk-2"},
        "installation-default": {"provider": "openai", "model": "install/model", "api_key": "sk-inst"},
    },
    "settings": {"default_llm_profile": "installation-default"},
    "cli_agents": {"pi": {"cmd": ["pi", "-m", "cli-native/model"]}},
    "mcpServers": {},
}


# ---------------------------------------------------------------------------
# Fixtures: a real config, a real settings store, a real authenticated operator,
# and a fake execution dispatcher that records instead of calling out.
# ---------------------------------------------------------------------------


@pytest.fixture(autouse=True)
def disable_api_auth(settings):
    settings.ENABLE_API_AUTH = False


@pytest.fixture(autouse=True)
def installation(tmp_path, monkeypatch):
    """Move every real config reader onto one temp ``swarm_config.json``.

    Two readers have to agree or a precedence assertion measures the wrong
    thing: ``AppConfig.config`` (which ``BlueprintBase._load_configuration``
    prefers, and which ``conftest.isolate_app_config`` snapshots/restores around
    every test) and ``SWARM_CONFIG_PATH`` (which ``load_swarm_config`` and
    ``find_config_file`` read). Both are pointed at the same document, exactly as
    ``SwarmConfig.ready`` does it in production.
    """
    path = tmp_path / "swarm_config.json"
    path.write_text(json.dumps(INSTALLATION_CONFIG), encoding="utf-8")
    monkeypatch.setenv("SWARM_CONFIG_PATH", str(path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    monkeypatch.delenv("DEFAULT_LLM", raising=False)
    monkeypatch.delenv("LITELLM_MODEL", raising=False)
    apps.get_app_config("swarm").config = json.loads(json.dumps(INSTALLATION_CONFIG))
    store.reset_agent_settings_cache()
    view_utils.invalidate_blueprint_meta_cache()
    yield path
    store.reset_agent_settings_cache()
    view_utils.invalidate_blueprint_meta_cache()


@pytest.fixture
def operator():
    return User.objects.create_user(username="dispatch-operator", password="x")


@pytest.fixture
def client_for(operator):
    def _make():
        client = APIClient()
        client.force_authenticate(user=operator)
        return client

    return _make


@pytest.fixture
def run_queued_worker(monkeypatch):
    """Defer only Thread.start, keeping the real slot reservation and worker arguments."""
    pending = []

    class DeferredWorker(threading.Thread):
        def start(self):
            pending.append(self)

    # Scope the replacement to this view, leaving Django's own threads alone.
    thread_api = Mock(wraps=threading)
    thread_api.Thread = DeferredWorker
    monkeypatch.setattr(responses_views, "threading", thread_api)

    def run():
        assert len(pending) == 1
        pending.pop().run()

    return run


@pytest.fixture
def dispatcher(monkeypatch):
    """A fake execution dispatcher on the real seat class.

    Installed on ``ChatbotBlueprint.run`` — the method every send path actually
    calls — so the instance ``get_blueprint_instance`` produced, and every
    resolution step inside it, is genuinely exercised. It records the resolved
    profile name *and* the model that profile carries (the id that would reach
    the provider) and yields one answer. No client is constructed, so no
    provider call can happen.
    """
    seen: list[dict] = []

    async def fake_run(self, messages, **_kwargs):
        name = self.llm_profile_name
        profile = self.get_llm_profile(name) or {}
        seen.append(
            {
                "profile": name,
                "model": profile.get("model"),
                "blueprint_id": getattr(self, "blueprint_id", None),
                "seat_kind": getattr(self, "kind", None),
                "resolution": dict(getattr(self, "agent_model_resolution", None) or {}),
                "messages": messages,
            }
        )
        yield {"messages": [{"role": "assistant", "content": "recorded"}], "final": True}

    monkeypatch.setattr(ChatbotBlueprint, "run", fake_run)
    return seen


@pytest.fixture
def set_default(client_for):
    """The authenticated write. Nothing else in this file persists a default."""

    def _set(seat: str, model: str, provider: str = "openai"):
        response = client_for().patch(
            SETTINGS_URL.format(seat=seat),
            {"default_model_provider": provider, "default_model": model},
            format="json",
        )
        assert response.status_code == 200, response.data
        return response.json()

    return _set


@pytest.fixture
def conversation(operator):
    from swarm.models import ChatConversation

    return ChatConversation.objects.create(
        conversation_id="dispatch-chat",
        student=operator,
        agent_id="api_agent",
    )


async def resolved(seat: str, params: dict | None = None):
    """The real resolver, and the model it would dispatch with."""
    instance = await view_utils.get_blueprint_instance(seat, params=params)
    assert instance is not None, seat
    name = instance.llm_profile_name
    return name, (instance.get_llm_profile(name) or {}).get("model"), instance


def submit_job(client_for, chat, monkeypatch):
    """POST a background job without letting a real worker thread run."""
    from swarm.core import chat_jobs

    monkeypatch.setattr(chat_jobs, "spawn_job", lambda _job_id: None)
    response = client_for().post(
        "/v1/chat/jobs/",
        {
            "request_id": str(uuid.uuid4()),
            "conversation_id": chat.pk,
            "agent_id": chat.agent_id,
            "model": chat.agent_id,
            "input": "do the work",
        },
        format="json",
    )
    assert response.status_code == 202, response.data
    return response.data


# ---------------------------------------------------------------------------
# 1. The gap itself — F-1834 step 5.
# ---------------------------------------------------------------------------


@pytest.mark.django_db
async def test_persisted_seat_default_is_the_profile_a_turn_dispatches_with(set_default):
    """The falsifier. A stored default is used by the turn, not just published."""
    set_default("api_agent", "seat-pick")

    profile, model, instance = await resolved("api_agent")

    assert profile == "seat-pick"
    assert model == "seat-pick/model"
    assert instance.blueprint_id == "chatbot"


@pytest.mark.django_db
async def test_each_seat_keeps_its_own_default(set_default):
    """One home per seat: the stored pair is keyed by agent id, not global."""
    set_default("api_agent", "seat-pick")
    set_default("support", "second-seat-pick")

    assert (await resolved("api_agent"))[:2] == ("seat-pick", "seat-pick/model")
    assert (await resolved("support"))[:2] == ("second-seat-pick", "second-seat/model")


# ---------------------------------------------------------------------------
# 2. The three real send paths.
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_inline_chat_completions_dispatches_the_persisted_seat_default(
    client_for, dispatcher, set_default
):
    set_default("api_agent", "seat-pick")

    response = client_for().post(
        "/v1/chat/completions",
        {"model": "api_agent", "messages": [{"role": "user", "content": "hi"}]},
        format="json",
    )

    assert response.status_code == 200, response.data
    assert [row["profile"] for row in dispatcher] == ["seat-pick"]
    assert [row["model"] for row in dispatcher] == ["seat-pick/model"]


@pytest.mark.django_db
def test_inline_responses_dispatches_the_persisted_seat_default(client_for, dispatcher, set_default):
    set_default("api_agent", "seat-pick")

    response = client_for().post(
        "/v1/responses",
        {"model": "api_agent", "input": "hi", "store": False},
        format="json",
    )

    assert response.status_code in (200, 202), response.data
    assert [row["profile"] for row in dispatcher] == ["seat-pick"]
    assert [row["model"] for row in dispatcher] == ["seat-pick/model"]


@pytest.mark.django_db(transaction=True)
def test_background_job_worker_dispatches_the_persisted_seat_default(
    client_for, dispatcher, set_default, conversation, monkeypatch
):
    """The worker's own resolve, not the submitter's: ``run_job`` re-resolves."""
    from swarm.core import chat_jobs
    from swarm.models import ChatJob

    set_default("api_agent", "seat-pick")
    submit_job(client_for, conversation, monkeypatch)
    assert not dispatcher, "submitting a job must not run the turn"

    chat_jobs.run_job(ChatJob.objects.get().pk)

    assert [row["profile"] for row in dispatcher] == ["seat-pick"]
    assert [row["model"] for row in dispatcher] == ["seat-pick/model"]
    assert ChatJob.objects.get().status == "completed"


@pytest.mark.django_db
def test_async_response_worker_dispatches_the_persisted_seat_default(
    client_for, dispatcher, set_default, run_queued_worker
):
    """``background: true`` runs the *worker's* resolve, in its own thread loop."""
    set_default("api_agent", "seat-pick")

    response = client_for().post(
        "/v1/responses",
        {"model": "api_agent", "input": "hi", "background": True},
        format="json",
    )

    assert response.status_code == 202, response.data
    assert not dispatcher, "spawning the worker must not run the turn"
    run_queued_worker()
    assert [row["profile"] for row in dispatcher] == ["seat-pick"]
    assert [row["model"] for row in dispatcher] == ["seat-pick/model"]


# ---------------------------------------------------------------------------
# 3. Precedence — the ladder, one rung at a time.
# ---------------------------------------------------------------------------


@pytest.mark.django_db
async def test_explicit_valid_request_override_beats_the_stored_default(set_default):
    set_default("api_agent", "seat-pick")

    profile, model, _instance = await resolved("api_agent", params={"model": "explicit-pick"})

    assert (profile, model) == ("explicit-pick", "explicit-pick/model")


@pytest.mark.django_db
def test_an_explicit_request_override_reaches_the_turn_end_to_end(client_for, dispatcher, set_default):
    set_default("api_agent", "seat-pick")

    response = client_for().post(
        "/v1/chat/completions",
        {
            "model": "api_agent",
            "messages": [{"role": "user", "content": "hi"}],
            "params": {"model": "explicit-pick"},
        },
        format="json",
    )

    assert response.status_code == 200, response.data
    assert [row["profile"] for row in dispatcher] == ["explicit-pick"]


@pytest.mark.django_db
async def test_an_explicit_foreign_request_model_does_not_pin_an_api_seat(set_default):
    """A CLI-namespace id is not an API default; the seat's own default stands.

    This is ``model_namespace``'s documented rule, already honoured by the
    websocket path; the API entrypoints must not answer differently.
    """
    set_default("api_agent", "seat-pick")

    profile, model, _instance = await resolved("api_agent", params={"model": "opencode-go/1"})

    assert (profile, model) == ("seat-pick", "seat-pick/model")


@pytest.mark.django_db
async def test_an_explicit_unset_request_model_leaves_the_stored_default(set_default):
    """``default`` is the API "no pin" sentinel, not a profile that names a model."""
    set_default("api_agent", "seat-pick")

    profile, _model, _instance = await resolved("api_agent", params={"model": "default"})

    assert profile == "seat-pick"


@pytest.mark.django_db
async def test_no_stored_default_leaves_the_configured_default_untouched():
    profile, model, _instance = await resolved("api_agent")

    assert (profile, model) == ("installation-default", "install/model")


@pytest.mark.django_db
async def test_a_seat_with_no_settings_row_is_unaffected():
    _profile, model, _instance = await resolved("chatbot")

    assert model == "install/model"


@pytest.mark.django_db
def test_the_stored_row_is_not_rewritten_by_a_turn(client_for, set_default):
    """Dispatch is a read. Running a turn must not persist anything."""
    set_default("api_agent", "seat-pick")
    before = client_for().get(SETTINGS_URL.format(seat="api_agent")).json()

    client_for().post(
        "/v1/chat/completions",
        {"model": "api_agent", "messages": [{"role": "user", "content": "hi"}]},
        format="json",
    )

    after = client_for().get(SETTINGS_URL.format(seat="api_agent")).json()
    assert after["default_model"] == before["default_model"] == "seat-pick"
    assert after["default_model_provider"] == before["default_model_provider"] == "openai"
    assert after["default_model_resolution"] == before["default_model_resolution"]


@pytest.mark.django_db
async def test_a_pin_that_already_existed_is_not_overwritten(monkeypatch, set_default):
    """Rung 1: a team roster's own ``llm_profile`` binding outranks a seat default.

    ``get_blueprint_instance`` applies the dynamic-registry binding before the
    seat default is consulted, so the more specific binding keeps winning exactly
    as it did before this change.
    """
    set_default("dynamic-team", "seat-pick")
    monkeypatch.setattr(
        view_utils,
        "load_dynamic_registry",
        lambda: {"dynamic-team": {"llm_profile": "explicit-pick"}},
    )

    instance = await view_utils.get_blueprint_instance("dynamic-team")

    assert instance._llm_profile_name == "explicit-pick"
    assert instance.llm_profile_name == "explicit-pick"
    resolution = dict(instance.agent_model_resolution)
    assert resolution["dispatch_source"] == "existing-override"
    assert resolution["dispatch_model"] == "explicit-pick"
    # The stored default is still reported truthfully underneath it.
    assert resolution["default_model"] == "seat-pick"
    assert resolution["source"] == "agent"


@pytest.mark.django_db
async def test_a_config_llm_profile_pin_is_not_overwritten(set_default):
    """A top-level ``llm_profile`` in swarm_config is an explicit choice too."""
    config = json.loads(json.dumps(INSTALLATION_CONFIG))
    config["llm_profile"] = "explicit-pick"
    apps.get_app_config("swarm").config = config
    set_default("api_agent", "seat-pick")

    instance = await view_utils.get_blueprint_instance("api_agent")

    assert instance._llm_profile_name == "explicit-pick"
    assert instance.agent_model_resolution["dispatch_source"] == "existing-override"


# ---------------------------------------------------------------------------
# 4. Truthful provenance.
# ---------------------------------------------------------------------------


@pytest.mark.django_db
async def test_the_published_resolution_names_the_rung_the_turn_used(client_for, set_default):
    """One resolver, two readers, one answer.

    The GET payload's ``default_model_resolution`` is the ladder's own output; the
    dispatch site must read the same ladder rather than a second store, so the
    source it publishes is the source that dispatched.
    """
    set_default("api_agent", "seat-pick")

    published = client_for().get(SETTINGS_URL.format(seat="api_agent")).json()
    _profile, _model, instance = await resolved("api_agent")

    resolution = dict(getattr(instance, "agent_model_resolution", None) or {})
    assert published["default_model_resolution"]["source"] == "agent"
    assert resolution["source"] == "agent"
    assert resolution["default_model"] == published["default_model_resolution"]["default_model"]
    assert resolution["explicit"] is True and resolution["inherited"] is False


@pytest.mark.django_db
async def test_no_stored_default_is_never_reported_as_an_explicit_choice():
    _profile, _model, instance = await resolved("api_agent")

    resolution = dict(getattr(instance, "agent_model_resolution", None) or {})
    assert resolution.get("explicit") is not True


@pytest.mark.django_db
async def test_a_dangling_default_is_kept_named_and_reported(client_for, set_default):
    """A deleted profile must not silently re-point the seat.

    Two documented contracts meet here, and both are asserted.
    ``agent_model_default``'s "Specificity is not validity": an explicit
    per-agent default that no longer resolves still *wins its rung* and is
    reported in ``problems`` — the chosen id is preserved verbatim, not replaced
    by something that exists. ``blueprint_base._resolve_llm_profile``: an
    explicitly requested name missing from ``llm`` warns and falls back to
    ``settings.default_llm_profile``. Neither half silently selects a paid route
    or a default CLI.
    """
    set_default("api_agent", "ghost-profile")

    profile, model, instance = await resolved("api_agent")

    published = client_for().get(SETTINGS_URL.format(seat="api_agent")).json()
    assert published["default_model"] == "ghost-profile"
    assert published["default_model_resolution"]["source"] == "agent"
    assert published["default_model_resolution"]["dangling"] is True
    resolution = dict(getattr(instance, "agent_model_resolution", None) or {})
    assert resolution["dangling"] is True
    assert any(problem.startswith("dangling:") for problem in resolution["problems"])
    # The chosen id is preserved verbatim on the seat and in the recorded
    # provenance — not rewritten to something that happens to exist.
    assert instance._llm_profile_name == "ghost-profile"
    assert resolution["default_model"] == "ghost-profile"
    assert resolution["dispatch_model"] == "ghost-profile"
    assert resolution["dispatch_source"] == "agent"
    # ...and the existing documented fallback decides what the turn actually
    # sends: settings.default_llm_profile. Not a paid route, not a default CLI
    # model, and not silently reset either.
    assert (profile, model) == ("installation-default", "install/model")


@pytest.mark.django_db
def test_a_dangling_default_warns_before_falling_back(set_default, caplog):
    """The fallback is announced by name, at WARNING, at resolve time."""
    set_default("api_agent", "ghost-profile")
    instance = view_utils.get_blueprint_instance

    with caplog.at_level("WARNING"):
        resolved_profile = async_to_sync(instance)("api_agent")._resolve_llm_profile()

    assert resolved_profile == "installation-default"
    messages = [record.getMessage() for record in caplog.records]
    assert any("ghost-profile" in message for message in messages), messages


@pytest.mark.django_db
def test_the_writer_refuses_a_half_pair(client_for):
    """A provider with no model names nothing, so it is not a default at all."""
    response = client_for().patch(
        SETTINGS_URL.format(seat="api_agent"),
        {"default_model_provider": "openai"},
        format="json",
    )
    assert response.status_code == 400, response.data
    assert store.get_settings("api_agent")["default_model_provider"] == ""


@pytest.mark.django_db
async def test_a_hand_edited_half_pair_does_not_pin_the_seat():
    """The one way a half pair exists: a hand-edited row.

    ``agent_model_default``'s contract is explicit that this case falls through
    (it names nothing), so a reader must not pin a provider that routes nowhere.
    """
    import os

    store.reset_agent_settings_cache()
    path = os.environ["SWARM_AGENT_SETTINGS_PATH"]
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(
            {"schema": 1, "agents": {"api_agent": {"default_model_provider": "openai"}}},
            handle,
        )
    store.reset_agent_settings_cache()

    _profile, model, _instance = await resolved("api_agent")

    assert model == "install/model"


# ---------------------------------------------------------------------------
# 5. Invariance — CLI and remote seats keep their own identity and resolution.
# ---------------------------------------------------------------------------


@pytest.mark.django_db
async def test_a_cli_seat_is_never_repointed_by_an_api_model_default(client_for, set_default):
    set_default("grok_agent", "seat-pick")

    instance = await view_utils.get_blueprint_instance("grok_agent")

    assert type(instance).__name__ == "CliAgentBlueprint"
    assert instance.blueprint_id == "cli_agent"
    assert instance._llm_profile_name is None
    assert not hasattr(instance, "agent_model_resolution")
    # The stored default is still the seat's own row — not deleted, not applied.
    assert client_for().get(SETTINGS_URL.format(seat="grok_agent")).json()["default_model"] == "seat-pick"


@pytest.mark.django_db
async def test_a_remote_seat_is_never_repointed_by_an_api_model_default(client_for, set_default):
    set_default("remote:herdr-x", "seat-pick")

    instance = await view_utils.get_blueprint_instance("remote:herdr-x")

    assert type(instance).__name__ == "RemoteHarnessBlueprint"
    assert instance.blueprint_id == "remote_harness"
    assert instance._llm_profile_name is None
    assert not hasattr(instance, "agent_model_resolution")
    assert client_for().get(SETTINGS_URL.format(seat="remote:herdr-x")).json()["default_model"] == "seat-pick"


@pytest.mark.django_db
async def test_a_cli_turn_keeps_its_native_identity_even_when_asked_for_an_api_profile(set_default):
    """A stored API default cannot turn a CLI seat into an API seat."""
    set_default("grok_agent", "seat-pick")

    instance = await view_utils.get_blueprint_instance("grok_agent", params={"model": "seat-pick"})

    assert instance._llm_profile_name is None
    assert instance.llm_profile_name != "seat-pick"
    assert (instance.get_llm_profile(instance.llm_profile_name) or {}).get("provider")


# ---------------------------------------------------------------------------
# 6. Permissions and unknown seats.
# ---------------------------------------------------------------------------


@pytest.mark.django_db
async def test_an_unknown_seat_resolves_to_nothing_and_invents_no_default():
    assert await view_utils.get_blueprint_instance("no-such-seat") is None
    assert store.get_settings("no-such-seat")["default_model"] == ""


@pytest.mark.django_db
def test_a_denied_model_dispatches_nothing(client_for, dispatcher, set_default, monkeypatch):
    """Permissions are checked against the seat, not against the model default."""
    set_default("api_agent", "seat-pick")
    monkeypatch.setattr(
        "swarm.views.chat_views.validate_model_access", lambda *_args: False
    )

    response = client_for().post(
        "/v1/chat/completions",
        {"model": "api_agent", "messages": [{"role": "user", "content": "hi"}]},
        format="json",
    )

    assert response.status_code == 403
    assert not dispatcher


@pytest.mark.django_db
def test_an_unauthenticated_turn_dispatches_nothing(dispatcher, set_default, settings):
    set_default("api_agent", "seat-pick")
    settings.ENABLE_API_AUTH = True

    response = APIClient().post(
        "/v1/chat/completions",
        {"model": "api_agent", "messages": [{"role": "user", "content": "hi"}]},
        format="json",
    )

    assert response.status_code in (401, 403)
    assert not dispatcher


# ---------------------------------------------------------------------------
# 7. Cancellation — real runtime, not a helper.
# ---------------------------------------------------------------------------


@pytest.mark.django_db(transaction=True)
def test_a_cancelled_background_job_dispatches_nothing(
    client_for, dispatcher, set_default, conversation, monkeypatch
):
    from swarm.core import chat_jobs
    from swarm.models import ChatJob

    set_default("api_agent", "seat-pick")
    receipt = submit_job(client_for, conversation, monkeypatch)

    cancelled = client_for().post(f"/v1/chat/jobs/{receipt['id']}/cancel/")
    assert cancelled.data["cancel_requested"] is True

    chat_jobs.run_job(ChatJob.objects.get().pk)

    assert not dispatcher, "a cancelled job must not reach the seat"
    assert ChatJob.objects.get().status == "cancelled"


@pytest.mark.django_db
def test_a_cancelled_async_response_dispatches_nothing(
    client_for, dispatcher, set_default, run_queued_worker
):
    """``/v1/responses/{id}/cancel`` observed *before* the worker starts."""
    set_default("api_agent", "seat-pick")

    queued = client_for().post(
        "/v1/responses",
        {"model": "api_agent", "input": "hi", "background": True},
        format="json",
    )
    assert queued.status_code == 202, queued.data
    response_id = queued.data["id"]

    cancelled = client_for().post(f"/v1/responses/{response_id}/cancel")
    assert cancelled.data["status"] == "cancelled"

    run_queued_worker()

    assert not dispatcher, "a cancelled response must not reach the seat"
    record = client_for().get(f"/v1/responses/{response_id}")
    assert record.data["status"] == "cancelled"


@pytest.mark.django_db
async def test_websocket_chat_dispatches_the_persisted_seat_default(dispatcher, set_default, monkeypatch):
    """The WebUI's own send path, driven for real.

    ``respond_with_blueprint`` resolves the rail id to its recipe *before* asking
    for a seat, so the settings row has to be looked up under the rail id
    (``api_agent``) rather than the recipe (``chatbot``). Nothing here patches
    ``get_blueprint_instance``: this is the runtime, not the helper.
    """
    from unittest.mock import AsyncMock, MagicMock

    from swarm.consumers import DjangoChatConsumer

    set_default("api_agent", "seat-pick")

    consumer = DjangoChatConsumer()
    consumer.user = MagicMock(is_authenticated=True, pk=1)
    consumer.scope = {
        "user": consumer.user,
        "url_route": {"kwargs": {"conversation_id": "dispatch-conv"}},
    }
    consumer.messages = [{"role": "user", "content": "hi"}]
    consumer.ui_events = []
    sent: list[str] = []

    async def capture_send(*, text_data=None, **_kwargs):
        sent.append(text_data or "")

    monkeypatch.setattr(consumer, "send", AsyncMock(side_effect=capture_send))
    monkeypatch.setattr(
        "swarm.consumers.render_to_string",
        lambda _template, context: f'<div class="assistant-final">{context.get("message", "")}</div>',
    )
    # The provider gate is a capacity concern, not a model concern.
    monkeypatch.setattr(
        "swarm.chat.helpers._gate_provider_rate_limit", AsyncMock(return_value=None)
    )

    await consumer.respond_with_blueprint("api_agent", "final")

    assert [row["profile"] for row in dispatcher] == ["seat-pick"]
    assert [row["model"] for row in dispatcher] == ["seat-pick/model"]
    assert [row["blueprint_id"] for row in dispatcher] == ["chatbot"]


@pytest.mark.django_db
def test_cancelling_a_finished_response_is_a_no_op(client_for, dispatcher, set_default, run_queued_worker):
    """Idempotence on a terminal record — the documented cancel contract."""
    set_default("api_agent", "seat-pick")

    queued = client_for().post(
        "/v1/responses",
        {"model": "api_agent", "input": "hi", "background": True},
        format="json",
    )
    run_queued_worker()
    assert [row["profile"] for row in dispatcher] == ["seat-pick"]

    again = client_for().post(f"/v1/responses/{queued.data['id']}/cancel")
    assert again.status_code == 200
    assert again.data["status"] == "completed"
    assert len(dispatcher) == 1, "a no-op cancel must not re-run the turn"
