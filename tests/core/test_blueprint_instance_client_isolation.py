"""A profile name cannot lend a cached connection to another blueprint instance."""

import importlib

import pytest

BLUEPRINTS = [
    ("chatbot", "ChatbotBlueprint"),
    ("stewie", "StewieBlueprint"),
    ("suggestion", "SuggestionBlueprint"),
]


def _config(key, model):
    return {"llm": {"default": {
        "provider": "openai_compat",
        "model": model,
        "base_url": "https://example.invalid/v1",
        "api_key": key,
    }}}


@pytest.mark.asyncio
@pytest.mark.parametrize(("module", "class_name"), BLUEPRINTS)
@pytest.mark.parametrize("second_key", ["test-only-second-key", "test-only-first-key", None])
async def test_model_caches_belong_to_the_configured_instance(monkeypatch, module, class_name, second_key):
    imported = importlib.import_module(f"swarm.blueprints.{module}.blueprint_{module}")
    blueprint_type = getattr(imported, class_name)
    # Isolate legacy class attributes so the regression cannot depend on test order.
    monkeypatch.setattr(blueprint_type, "_model_instance_cache", {}, raising=False)
    monkeypatch.setattr(blueprint_type, "_openai_client_cache", {}, raising=False)
    first = blueprint_type(blueprint_id=module, config=_config("test-only-first-key", "test-first-model"))
    second = blueprint_type(blueprint_id=module, config=_config(second_key, "test-second-model"))
    try:
        first_model = first._get_model_instance("default")
        assert first._get_model_instance("default") is first_model
        if second_key is None:
            with pytest.raises(ValueError, match="api_key"):
                second._get_model_instance("default")
        else:
            second_model = second._get_model_instance("default")
            assert second_model is not first_model
            assert second_model.model == "test-second-model"
            assert second_model._client.api_key == second_key
            assert second_model._client is not first_model._client
            assert second._get_model_instance("default") is second_model
        assert first._model_instance_cache is not second._model_instance_cache
        assert first._openai_client_cache is not second._openai_client_cache
    finally:
        clients = {
            id(client): client
            for blueprint in (first, second)
            for client in getattr(blueprint, "_openai_client_cache", {}).values()
        }
        for client in clients.values():
            await client.close()
