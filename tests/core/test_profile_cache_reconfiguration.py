"""Cached models must reflect a profile's current validated connection."""

import importlib

import pytest

BLUEPRINTS = [
    ("chatbot", "ChatbotBlueprint"),
    ("stewie", "StewieBlueprint"),
    ("suggestion", "SuggestionBlueprint"),
    ("jeeves", "JeevesBlueprint"),
    ("poets", "PoetsBlueprint"),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("module", "class_name"), BLUEPRINTS)
@pytest.mark.parametrize(("field", "value", "invalid"), [
    ("model", "test-revised-model", False),
    ("base_url", "https://example.invalid/other/v1", False),
    ("api_key", "test-only-rotated-key", False),
    ("api_key", None, True),
    ("api_key", 123, True),
    ("model", "", True),
    ("provider", "unsupported-test-provider", True),
])
async def test_profile_edits_are_not_hidden_by_model_cache(module, class_name, field, value, invalid):
    imported = importlib.import_module(f"swarm.blueprints.{module}.blueprint_{module}")
    blueprint_type = getattr(imported, class_name)
    config = {"llm": {"default": {
        "provider": "openai_compat",
        "model": "test-original-model",
        "base_url": "https://example.invalid/v1",
        "api_key": "test-only-original-key",
    }}}
    if field == "api_key" and isinstance(value, int):
        config["llm"]["default"]["api_key"] = str(value)
    blueprint = blueprint_type(blueprint_id=module, config=config)
    try:
        original = blueprint._get_model_instance("default")
        assert blueprint._get_model_instance("default") is original
        blueprint.config["llm"]["default"][field] = value
        if invalid:
            with pytest.raises(ValueError):
                blueprint._get_model_instance("default")
        else:
            revised = blueprint._get_model_instance("default")
            assert revised is not original
            profile = blueprint.config["llm"]["default"]
            assert revised.model == profile["model"]
            assert revised._client.api_key == profile["api_key"]
            assert str(revised._client.base_url).rstrip("/") == profile["base_url"]
            assert blueprint._get_model_instance("default") is revised
            assert "test-only-rotated-key" not in repr(blueprint._model_instance_cache.keys())
    finally:
        for client in blueprint._openai_client_cache.values():
            await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(("module", "class_name"), BLUEPRINTS)
async def test_implicit_environment_key_rotation_refreshes_model(monkeypatch, module, class_name):
    monkeypatch.setenv("OPENAI_COMPAT_MODEL", "test-model")
    monkeypatch.setenv("OPENAI_COMPAT_API_BASE", "https://example.invalid/v1")
    monkeypatch.setenv("OPENAI_COMPAT_API_KEY", "test-only-before-key")
    imported = importlib.import_module(f"swarm.blueprints.{module}.blueprint_{module}")
    blueprint = getattr(imported, class_name)(blueprint_id=module, config={
        "llm": {"default": {"provider": "openai_compat", "model": "test-model"}},
    })
    try:
        before = blueprint._get_model_instance("default")
        monkeypatch.setenv("OPENAI_COMPAT_API_KEY", "test-only-after-key")
        after = blueprint._get_model_instance("default")
        assert after is not before
        assert after._client.api_key == "test-only-after-key"
        assert before._client.api_key == "test-only-before-key"
    finally:
        for client in blueprint._openai_client_cache.values():
            await client.close()


@pytest.mark.asyncio
async def test_api_mode_edit_refreshes_base_model(monkeypatch):
    monkeypatch.delenv("SWARM_LLM_API_MODE", raising=False)
    from agents.models.openai_chatcompletions import OpenAIChatCompletionsModel
    from agents.models.openai_responses import OpenAIResponsesModel

    from swarm.blueprints.suggestion.blueprint_suggestion import SuggestionBlueprint

    blueprint = SuggestionBlueprint(config={"llm": {"default": {
        "provider": "openai_compat",
        "model": "test-model",
        "base_url": "https://example.invalid/v1",
        "api_key": "test-only-key",
    }}})
    try:
        before = blueprint._get_model_instance("default")
        blueprint.config["llm"]["default"]["api_mode"] = "responses"
        after = blueprint._get_model_instance("default")
        assert isinstance(before, OpenAIChatCompletionsModel)
        assert isinstance(after, OpenAIResponsesModel)
        assert after is not before
        assert blueprint._get_model_instance("default") is after
    finally:
        for client in blueprint._openai_client_cache.values():
            await client.close()
