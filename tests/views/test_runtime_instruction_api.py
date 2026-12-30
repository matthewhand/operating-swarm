"""The dock edits only the persistent instruction used by the API root agent."""

from types import SimpleNamespace

import pytest

from swarm.core import agent_settings
from swarm.core.runtime_instruction import apply_runtime_instruction, instruction_seat

BASE = "/v1/agents/{seat}/runtime-instruction/"


@pytest.fixture
def operator_client(db, test_user):
    from rest_framework.test import APIClient

    test_user.is_staff = True
    test_user.save(update_fields=["is_staff"])
    client = APIClient()
    client.force_authenticate(user=test_user)
    return client


@pytest.fixture(autouse=True)
def isolate_settings(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    monkeypatch.setattr("swarm.views.utils.get_available_blueprints_sync", lambda: {
        recipe: {"class_type": SimpleNamespace(runtime_instruction_hook=True)}
        for recipe in ("chatbot", "support")
    })
    agent_settings.reset_agent_settings_cache()
    yield
    agent_settings.reset_agent_settings_cache()


def test_persisted_instruction_is_seat_scoped_and_absent_from_profile(operator_client):
    path = BASE.format(seat="api_agent")
    assert operator_client.get(path).json()["instruction"] == ""
    assert operator_client.patch("/v1/agents/api_agent/profile/", {"description": "Public bio"}, format="json").status_code == 200
    custom = "Use compact sentences.\nReport uncertainty."
    response = operator_client.patch(path, {"instruction": custom}, format="json")
    assert response.status_code == 200
    assert operator_client.get(path).json()["instruction"] == custom
    assert operator_client.get(BASE.format(seat="chatbot")).json()["instruction"] == ""
    assert custom not in operator_client.get("/v1/agents/api_agent/profile/").content.decode()
    assert custom not in operator_client.get("/v1/agents/api_agent/settings/").content.decode()

    agent = SimpleNamespace(instructions="Base instruction.")
    apply_runtime_instruction(SimpleNamespace(_runtime_instruction_seat=instruction_seat("api_agent", "chatbot")), agent)
    assert agent.instructions.startswith("Base instruction.")
    assert agent.instructions.endswith(custom)
    assert "Public bio" not in agent.instructions

    fresh = SimpleNamespace(instructions="Base instruction.")
    assert operator_client.patch(path, {"instruction": ""}, format="json").status_code == 200
    apply_runtime_instruction(SimpleNamespace(_runtime_instruction_seat="api_agent"), fresh)
    assert fresh.instructions == "Base instruction."


@pytest.mark.parametrize("seat", ("cli_agent", "remote:herdr", "unknown", "blank%20"))
def test_unsupported_routes_are_never_writable(operator_client, seat):
    path = BASE.format(seat=seat)
    assert operator_client.get(path).json() == {"supported": False}
    assert operator_client.patch(path, {"instruction": "Do some work."}, format="json").status_code == 404


def test_unrelated_settings_save_preserves_private_instruction(operator_client):
    seat = "support"
    path = BASE.format(seat=seat)
    assert operator_client.patch(path, {"instruction": "Fixture instruction"}, format="json").status_code == 200
    updated = agent_settings.update_settings(seat, {agent_settings.KEY_USE_SUGGESTIONS: False})
    assert agent_settings.KEY_RUNTIME_INSTRUCTION not in updated
    assert agent_settings.KEY_RUNTIME_INSTRUCTION not in agent_settings.get_settings(seat)
    assert operator_client.get(path).json()["instruction"] == "Fixture instruction"


def test_validation_and_dedicated_write_surface(operator_client):
    path = BASE.format(seat="support")
    for invalid in (None, 1, "x" * 8001, "bad\0input"):
        assert operator_client.patch(path, {"instruction": invalid}, format="json").status_code == 400
    response = operator_client.patch(
        "/v1/agents/support/settings/", {"runtime_instruction": "wrong endpoint"}, format="json"
    )
    assert response.status_code == 400
    assert operator_client.get(path).json()["instruction"] == ""


def test_api_auth_applies_to_instruction_reads_and_writes(authenticated_client, test_user, settings):
    from rest_framework.test import APIClient

    anonymous = APIClient()
    settings.ENABLE_API_AUTH = True
    path = BASE.format(seat="support")
    assert anonymous.get(path).status_code in (401, 403)
    assert anonymous.patch(path, {"instruction": "No."}, format="json").status_code in (401, 403)
    assert authenticated_client.patch(path, {"instruction": "No."}, format="json").status_code == 403
    test_user.is_staff = True
    test_user.save(update_fields=["is_staff"])
    assert authenticated_client.patch(path, {"instruction": "Yes."}, format="json").status_code == 200


@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
@pytest.mark.parametrize("seat, recipe", [("api_agent", "chatbot"), ("support", "support")])
async def test_recipe_passes_saved_instruction_to_sdk(monkeypatch, seat, recipe):
    from importlib import import_module

    from agents import Runner
    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
    from swarm.blueprints.support.blueprint_support import SupportBlueprint
    from swarm.views import utils

    blueprint_class = {"chatbot": ChatbotBlueprint, "support": SupportBlueprint}[recipe]
    monkeypatch.setattr(utils, "get_available_blueprints_sync", lambda: {recipe: {"class_type": blueprint_class}})
    monkeypatch.setattr(utils, "apply_seat_model_default", lambda *args: None)
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    agent_settings.update_settings(seat, {agent_settings.KEY_RUNTIME_INSTRUCTION: "Use the saved custom instruction."})
    instance = await utils.get_blueprint_instance(recipe, seat_id=seat)
    assert instance is not None
    graph_member = await utils.get_blueprint_instance(recipe)
    assert getattr(graph_member, "_runtime_instruction_seat", None) is None
    fake_agent = SimpleNamespace(instructions="Baseline instructions.")
    monkeypatch.setattr(instance, "create_starting_agent", lambda *args, **kwargs: fake_agent)
    monkeypatch.setattr(
        import_module("swarm.blueprints.support.blueprint_support"),
        "apply_agent_model_defaults", lambda agent: None,
    )

    calls = []

    async def run(agent, instruction, **kwargs):
        calls.append((agent.instructions, instruction))
        return SimpleNamespace(final_output="Fixture response")

    monkeypatch.setattr(Runner, "run", run)
    chunks = [item async for item in instance.run([{"role": "user", "content": "Fixture message"}])]
    assert chunks[-1]["messages"][0]["content"] == "Fixture response"
    assert len(calls) == 1
    assert "Baseline instructions." in calls[0][0]
    assert calls[0][0].endswith("Use the saved custom instruction.")
    assert "Fixture message" in str(calls[0][1])


def test_recipe_name_without_runtime_hook_is_not_supported(operator_client, monkeypatch):
    monkeypatch.setattr("swarm.views.utils.get_available_blueprints_sync", lambda: {"chatbot": {"class_type": object}})
    response = operator_client.get(BASE.format(seat="api_agent"))
    assert response.json() == {"supported": False}
