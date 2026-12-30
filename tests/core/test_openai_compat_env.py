"""Routing and credential isolation for OpenAI-compatible endpoints.

All credentials, endpoints, and models below are synthetic test fixtures. SDK
clients are constructed and inspected only; no inference or HTTP calls occur.
"""

import copy
import json
import os
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from openai import OpenAI

from swarm.core import config_loader, llm_provider
from swarm.utils import env_utils

COMPAT_ENV = {
    "OPENAI_COMPAT_MODEL": "test-compat-model",
    "OPENAI_COMPAT_API_BASE": "https://example.invalid/compat/v1",
    "OPENAI_COMPAT_API_KEY": "test-only-compat-key",
}
LEGACY_ENV = {
    "OPENAI_MODEL": "test-openai-model",
    "OPENAI_BASE_URL": "https://example.invalid/openai-env/v1",
    "OPENAI_API_KEY": "test-only-openai-key",
    "LITELLM_MODEL": "test-litellm-model",
    "LITELLM_BASE_URL": "https://example.invalid/litellm/v1",
    "LITELLM_API_KEY": "test-only-litellm-key",
    "LITELLM_MASTER_KEY": "test-only-master-key",
    "DEFAULT_LLM": "test-default-model",
}
MISSING_REFERENCE = "UNSET_TEST_PROFILE_VALUE"


@pytest.fixture(autouse=True)
def isolate_provider_environment(monkeypatch):
    for name in (*COMPAT_ENV, *LEGACY_ENV, MISSING_REFERENCE):
        monkeypatch.delenv(name, raising=False)


def _set_env(monkeypatch, values):
    for name, value in values.items():
        monkeypatch.setenv(name, value)


@pytest.fixture
def all_provider_environments(monkeypatch):
    _set_env(monkeypatch, LEGACY_ENV)
    _set_env(monkeypatch, COMPAT_ENV)


def _assert_client_target(kwargs, *, base_url, api_key):
    """Exercise SDK environment fallback without sending a request."""
    with OpenAI(**kwargs) as client:
        assert str(client.base_url).rstrip("/") == base_url.rstrip("/")
        assert client.api_key == api_key


@pytest.mark.usefixtures("all_provider_environments")
def test_complete_compat_namespace_wins_as_one_bundle():
    assert env_utils.get_llm_model() == COMPAT_ENV["OPENAI_COMPAT_MODEL"]
    assert env_utils.get_llm_base_url() == COMPAT_ENV["OPENAI_COMPAT_API_BASE"]
    assert env_utils.get_llm_api_key() == COMPAT_ENV["OPENAI_COMPAT_API_KEY"]
    _assert_client_target(
        env_utils.openai_client_kwargs(),
        base_url=COMPAT_ENV["OPENAI_COMPAT_API_BASE"],
        api_key=COMPAT_ENV["OPENAI_COMPAT_API_KEY"],
    )


@pytest.mark.asyncio
@pytest.mark.usefixtures("all_provider_environments")
@pytest.mark.parametrize("connection", ["generic-env", "generic-profile", "openai-profile", "legacy-env"])
async def test_sdk_requests_keep_account_headers_in_the_original_provider(
    monkeypatch, connection
):
    import httpx
    from openai import AsyncOpenAI

    organization = "synthetic-openai-organization"
    project = "synthetic-openai-project"
    monkeypatch.setenv("OPENAI_ORG_ID", organization)
    monkeypatch.setenv("OPENAI_PROJECT_ID", project)

    if connection == "generic-env":
        kwargs = env_utils.openai_client_kwargs()
        expected = {"base_url": COMPAT_ENV["OPENAI_COMPAT_API_BASE"], "api_key": COMPAT_ENV["OPENAI_COMPAT_API_KEY"]}
    elif connection == "generic-profile":
        expected = _explicit_profiles()["custom-a"]
        kwargs = llm_provider.profile_client_kwargs(expected)
    elif connection == "openai-profile":
        expected = _explicit_profiles()["custom-b"]
        kwargs = llm_provider.profile_client_kwargs(expected)
    else:
        for name in COMPAT_ENV:
            monkeypatch.delenv(name)
        kwargs = env_utils.openai_client_kwargs()
        expected = {"base_url": LEGACY_ENV["LITELLM_BASE_URL"], "api_key": LEGACY_ENV["LITELLM_API_KEY"]}

    is_generic = connection.startswith("generic")
    requests = []

    def inspect_request(request):
        requests.append(request)
        assert str(request.url).startswith(expected["base_url"].rstrip("/") + "/")
        assert request.headers["authorization"] == "Bearer " + expected["api_key"]
        if is_generic:
            assert "openai-organization" not in request.headers
            assert "openai-project" not in request.headers
        else:
            assert request.headers["openai-organization"] == organization
            assert request.headers["openai-project"] == project
        return httpx.Response(200, json={"choices": []})

    with OpenAI(**kwargs, http_client=httpx.Client(transport=httpx.MockTransport(inspect_request))) as client:
        client.chat.completions.create(model="synthetic", messages=[])
    async with AsyncOpenAI(
        **kwargs, http_client=httpx.AsyncClient(transport=httpx.MockTransport(inspect_request))
    ) as client:
        await client.chat.completions.create(model="synthetic", messages=[])

    assert len(requests) == 2


@pytest.mark.parametrize("entry", ["resolver", "loader", "django", "blueprint", "cli"])
@pytest.mark.usefixtures("all_provider_environments")
def test_legacy_cli_generated_openai_profile_uses_canonical_api(tmp_path, monkeypatch, entry):
    from swarm.apps import SwarmConfig
    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint

    profile = {
        "provider": "openai",
        "model": "gpt-4o",
        "api_key": "${OPENAI_API_KEY}",
        "base_url": None,
    }
    config = {"llm": {"default": profile}, "settings": {"default_markdown_output": True}, "remotes": {}}
    path = tmp_path / "swarm_config.json"
    path.write_text(json.dumps(config))
    monkeypatch.setenv("SWARM_CONFIG_PATH", str(path))
    if entry == "loader":
        config = config_loader.load_config(path)
    elif entry == "django":
        config = SwarmConfig._load_swarm_config()
    elif entry == "blueprint":
        config = ChatbotBlueprint(blueprint_id="synthetic", config=config).config
    elif entry == "cli":
        config = config_loader.load_full_configuration("ChatbotBlueprint", path)

    resolved = config_loader.get_resolved_llm_profile(config)
    assert resolved["model"] == "gpt-4o"
    _assert_client_target(
        llm_provider.profile_client_kwargs(resolved),
        base_url="https://api.openai.com/v1",
        api_key=LEGACY_ENV["OPENAI_API_KEY"],
    )
    assert json.loads(path.read_text())["llm"]["default"]["base_url"] is None


@pytest.mark.usefixtures("all_provider_environments")
@pytest.mark.parametrize("provider,model", [("openai", "changed"), ("openai_compat", "gpt-4o"), ("litellm", "gpt-4o")])
def test_non_stock_explicit_null_base_stays_invalid(provider, model):
    profile = {"provider": provider, "model": model, "api_key": "${OPENAI_API_KEY}", "base_url": None}
    cfg = {"llm": {"default": profile}}
    resolved = config_loader.get_resolved_llm_profile(cfg)
    with pytest.raises(ValueError, match="base_url"):
        llm_provider.profile_client_kwargs(resolved)


@pytest.mark.usefixtures("all_provider_environments")
@pytest.mark.parametrize("form", ["omitted", "optional-ref", "optional-set", "explicit-null", "other-ref"])
def test_ollama_preserves_keyless_preset_without_inheriting_gateway_credentials(monkeypatch, form):
    monkeypatch.delenv("OLLAMA_API_KEY", raising=False)
    profile = {"provider": "ollama", "model": "synthetic", "base_url": "http://ollama.example.invalid/v1"}
    if form in {"optional-ref", "optional-set"}:
        profile["api_key"] = "${OLLAMA_API_KEY}"
    if form == "optional-set":
        monkeypatch.setenv("OLLAMA_API_KEY", "synthetic-ollama-key")
    if form == "explicit-null":
        profile["api_key"] = None
    if form == "other-ref":
        profile["api_key"] = "${UNSET_TEST_PROFILE_VALUE}"

    resolved = config_loader.get_resolved_llm_profile({"llm": {"default": profile}})
    if form in {"explicit-null", "other-ref"}:
        with pytest.raises(ValueError, match="api_key"):
            llm_provider.profile_client_kwargs(resolved)
        return
    _assert_client_target(
        llm_provider.profile_client_kwargs(resolved),
        base_url=profile["base_url"],
        api_key="synthetic-ollama-key" if form == "optional-set" else "ollama",
    )


@pytest.mark.asyncio
async def test_stewie_uses_distinct_generic_client_policy_for_matching_connections(monkeypatch):
    import httpx
    from openai import AsyncOpenAI

    from swarm.blueprints.stewie import blueprint_stewie

    monkeypatch.setenv("OPENAI_ORG_ID", "synthetic-openai-organization")
    monkeypatch.setenv("OPENAI_PROJECT_ID", "synthetic-openai-project")
    common = {"model": "synthetic-model", "base_url": "https://named.example.invalid/v1", "api_key": "synthetic-key"}
    blueprint = object.__new__(blueprint_stewie.StewieBlueprint)
    blueprint._config = {"llm": {
        "openai": {**common, "provider": "openai"},
        "generic": {**common, "provider": "openai_compat"},
    }}
    blueprint._openai_client_cache = {}
    blueprint._model_instance_cache = {}
    requests = []

    def reply(request):
        requests.append(request)
        return httpx.Response(200, json={"choices": []})

    def client(**kwargs):
        return AsyncOpenAI(
            **kwargs, http_client=httpx.AsyncClient(transport=httpx.MockTransport(reply))
        )

    monkeypatch.setattr(blueprint_stewie, "AsyncOpenAI", client)
    try:
        for name in ("openai", "generic"):
            model = blueprint._get_model_instance(name)
            await model._client.chat.completions.create(model="synthetic-model", messages=[])
        assert requests[0].headers["openai-organization"] == "synthetic-openai-organization"
        assert requests[0].headers["openai-project"] == "synthetic-openai-project"
        assert "openai-organization" not in requests[1].headers
        assert "openai-project" not in requests[1].headers
        assert all(request.headers["authorization"] == "Bearer synthetic-key" for request in requests)
        assert len(blueprint._openai_client_cache) == 2
    finally:
        for client_instance in blueprint._openai_client_cache.values():
            await client_instance.close()


@pytest.mark.parametrize(
    ("field", "invalid"),
    [
        ("api_key", "synthetic-first\nsynthetic-second"),
        ("api_key", "synthetic-😀"),
        ("base_url", "https://synthetic-user:synthetic-key@named.example.invalid/v1"),
        ("base_url", "https://synthetic-😀.invalid/v1"),
    ],
)
def test_generic_named_transport_refuses_malformed_credentials_without_echo(field, invalid):
    profile = {**_explicit_profiles()["custom-a"], field: invalid}
    with pytest.raises(ValueError) as caught:
        llm_provider.profile_client_kwargs(profile)
    assert "synthetic-" not in str(caught.value)


@pytest.mark.parametrize("variable", COMPAT_ENV)
@pytest.mark.parametrize("invalid", [None, "", "  ", "${UNSET_TEST_PROFILE_VALUE}"])
def test_incomplete_compat_bundle_fails_before_sdk(monkeypatch, variable, invalid):
    _set_env(monkeypatch, LEGACY_ENV)
    _set_env(monkeypatch, COMPAT_ENV)
    if invalid is None:
        monkeypatch.delenv(variable)
    else:
        monkeypatch.setenv(variable, invalid)
    constructor = Mock()

    with pytest.raises(ValueError):
        constructor(**env_utils.openai_client_kwargs())

    constructor.assert_not_called()


@pytest.mark.parametrize("variable", COMPAT_ENV)
@pytest.mark.parametrize("value", ["", "test-only-value"])
def test_any_defined_compat_variable_selects_namespace(monkeypatch, variable, value):
    _set_env(monkeypatch, LEGACY_ENV)
    monkeypatch.setenv(variable, value)

    with pytest.raises(ValueError):
        env_utils.openai_client_kwargs()


@pytest.mark.parametrize(
    ("variable", "getter"),
    [
        ("OPENAI_COMPAT_MODEL", "get_llm_model"),
        ("OPENAI_COMPAT_API_BASE", "get_llm_base_url"),
        ("OPENAI_COMPAT_API_KEY", "get_llm_api_key"),
    ],
)
def test_compat_getters_never_fill_missing_values_from_legacy(monkeypatch, variable, getter):
    _set_env(monkeypatch, LEGACY_ENV)
    _set_env(monkeypatch, COMPAT_ENV)
    monkeypatch.delenv(variable)

    assert getattr(env_utils, getter)() is None


@pytest.mark.parametrize(
    ("values", "model", "base_url", "api_key"),
    [
        (
            LEGACY_ENV,
            LEGACY_ENV["LITELLM_MODEL"],
            LEGACY_ENV["LITELLM_BASE_URL"],
            LEGACY_ENV["LITELLM_API_KEY"],
        ),
        (
            {
                "LITELLM_BASE_URL": LEGACY_ENV["LITELLM_BASE_URL"],
                "LITELLM_MASTER_KEY": LEGACY_ENV["LITELLM_MASTER_KEY"],
                "OPENAI_API_KEY": LEGACY_ENV["OPENAI_API_KEY"],
                "DEFAULT_LLM": LEGACY_ENV["DEFAULT_LLM"],
            },
            LEGACY_ENV["DEFAULT_LLM"],
            LEGACY_ENV["LITELLM_BASE_URL"],
            LEGACY_ENV["LITELLM_MASTER_KEY"],
        ),
        (
            {name: value for name, value in LEGACY_ENV.items() if name.startswith("OPENAI_")},
            LEGACY_ENV["OPENAI_MODEL"],
            LEGACY_ENV["OPENAI_BASE_URL"],
            LEGACY_ENV["OPENAI_API_KEY"],
        ),
    ],
    ids=["litellm", "master-key", "openai"],
)
def test_legacy_env_only_clients_remain_compatible(monkeypatch, values, model, base_url, api_key):
    _set_env(monkeypatch, values)

    assert env_utils.get_llm_model() == model
    assert env_utils.get_llm_base_url() == base_url
    assert env_utils.get_llm_api_key() == api_key
    _assert_client_target(env_utils.openai_client_kwargs(), base_url=base_url, api_key=api_key)


def test_legacy_openai_uses_sdk_official_endpoint_when_no_base_is_configured(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "test-only-official-key")

    _assert_client_target(
        env_utils.openai_client_kwargs(),
        base_url="https://api.openai.com/v1",
        api_key="test-only-official-key",
    )


@pytest.mark.parametrize("alias", ["openai_compat", "openai_compatible", "openai-compatible", " OPENAI_COMPAT "])
def test_compat_provider_is_distinct_but_uses_openai_transport(alias):
    assert llm_provider.normalize_chat_provider(alias) == "openai_compat"
    assert llm_provider.normalize_chat_provider("litellm") == "litellm"
    assert llm_provider.is_openai_chat_provider(alias)
    assert llm_provider.openai_sdk_provider(alias) == "openai_compat"


def _explicit_profiles():
    return {
        "official": {
            "provider": "openai",
            "model": "test-official-model",
            "base_url": "https://api.openai.com/v1",
            "api_key": "test-only-official-profile-key",
        },
        "custom-a": {
            "provider": "openai_compat",
            "model": "test-custom-a-model",
            "base_url": "https://example.invalid/custom-a/v1",
            "api_key": "test-only-custom-a-key",
        },
        "custom-b": {
            "provider": "openai",
            "model": "test-custom-b-model",
            "base_url": "https://example.invalid/custom-b/v1",
            "api_key": "test-only-custom-b-key",
        },
        "gateway": {
            "provider": "litellm",
            "model": "test-gateway-model",
            "base_url": "https://example.invalid/profile-gateway/v1",
            "api_key": "test-only-gateway-profile-key",
        },
    }


@pytest.mark.usefixtures("all_provider_environments")
@pytest.mark.parametrize("nested", [False, True], ids=["direct", "legacy-profiles-map"])
def test_named_profiles_coexist_without_model_endpoint_or_key_overrides(nested):
    profiles = _explicit_profiles()
    profiles["default"] = {**profiles["custom-a"], "temperature": 0.25}
    config = {"llm": {"profiles": profiles} if nested else profiles}
    original = copy.deepcopy(config)

    for name, expected in profiles.items():
        resolved = config_loader.get_resolved_llm_profile(config, name)
        for field, value in expected.items():
            assert resolved[field] == value, (name, field)
        _assert_client_target(
            llm_provider.profile_client_kwargs(resolved),
            base_url=expected["base_url"],
            api_key=expected["api_key"],
        )

    assert config == original
    assert config_loader.get_resolved_llm_profile(config)["model"] == profiles["default"]["model"]


@pytest.mark.usefixtures("all_provider_environments")
@pytest.mark.parametrize(
    ("provider", "model_var", "base_var", "key_var"),
    [
        ("openai", "OPENAI_MODEL", "OPENAI_BASE_URL", "OPENAI_API_KEY"),
        ("litellm", "LITELLM_MODEL", "LITELLM_BASE_URL", "LITELLM_API_KEY"),
        ("openai_compat", "OPENAI_COMPAT_MODEL", "OPENAI_COMPAT_API_BASE", "OPENAI_COMPAT_API_KEY"),
        ("openai-compatible", "OPENAI_COMPAT_MODEL", "OPENAI_COMPAT_API_BASE", "OPENAI_COMPAT_API_KEY"),
    ],
)
def test_only_matching_provider_environment_fills_omitted_fields(provider, model_var, base_var, key_var):
    config = {"llm": {"default": {"provider": provider}}}
    expected = {**LEGACY_ENV, **COMPAT_ENV}

    resolved = config_loader.get_resolved_llm_profile(config)

    assert resolved["model"] == expected[model_var]
    _assert_client_target(
        llm_provider.profile_client_kwargs(resolved),
        base_url=expected[base_var],
        api_key=expected[key_var],
    )


@pytest.mark.usefixtures("all_provider_environments")
@pytest.mark.parametrize("provider", ["openai", "litellm", "openai_compat"])
def test_custom_endpoint_cannot_inherit_primary_endpoint_key_or_model(provider):
    profile = {
        "provider": provider,
        "base_url": "https://example.invalid/independent-service/v1",
    }
    config = {"llm": {"independent": profile}}

    resolved = config_loader.get_resolved_llm_profile(config, "independent")

    assert not resolved.get("api_key")
    assert not resolved.get("model")
    with pytest.raises(ValueError):
        llm_provider.profile_client_kwargs(resolved)


@pytest.mark.usefixtures("all_provider_environments")
@pytest.mark.parametrize(
    ("provider", "model_var", "base_var", "key_var"),
    [
        ("openai", "OPENAI_MODEL", "OPENAI_BASE_URL", "OPENAI_API_KEY"),
        ("litellm", "LITELLM_MODEL", "LITELLM_BASE_URL", "LITELLM_API_KEY"),
        ("openai_compat", "OPENAI_COMPAT_MODEL", "OPENAI_COMPAT_API_BASE", "OPENAI_COMPAT_API_KEY"),
    ],
)
def test_explicit_matching_endpoint_may_inherit_its_own_key_and_model(provider, model_var, base_var, key_var):
    expected = {**LEGACY_ENV, **COMPAT_ENV}
    config = {"llm": {"selected": {"provider": provider, "base_url": expected[base_var]}}}

    resolved = config_loader.get_resolved_llm_profile(config, "selected")

    assert resolved["model"] == expected[model_var]
    _assert_client_target(
        llm_provider.profile_client_kwargs(resolved),
        base_url=expected[base_var],
        api_key=expected[key_var],
    )


@pytest.mark.usefixtures("all_provider_environments")
@pytest.mark.parametrize("provider", ["openai", "litellm", "openai_compat"])
@pytest.mark.parametrize("field", ["base_url", "api_key"])
@pytest.mark.parametrize("invalid", [None, "", "  ", "${UNSET_TEST_PROFILE_VALUE}"])
def test_explicit_invalid_profile_field_cannot_borrow_environment(provider, field, invalid):
    profile = {**_explicit_profiles()["custom-a"], "provider": provider, field: invalid}
    config = {"llm": {"default": profile}}
    constructor = Mock()

    with pytest.raises(ValueError):
        resolved = config_loader.get_resolved_llm_profile(config)
        constructor(**llm_provider.profile_client_kwargs(resolved))

    constructor.assert_not_called()


@pytest.mark.usefixtures("all_provider_environments")
@pytest.mark.parametrize("field", ["base_url", "api_key"])
@pytest.mark.parametrize("invalid", [None, "", "  ", "${UNSET_TEST_PROFILE_VALUE}"])
def test_profile_client_kwargs_rejects_invalid_fields_without_sdk_fallback(field, invalid):
    profile = {**_explicit_profiles()["custom-a"], field: invalid}
    constructor = Mock()

    with pytest.raises(ValueError):
        constructor(**llm_provider.profile_client_kwargs(profile))

    constructor.assert_not_called()


@pytest.mark.usefixtures("all_provider_environments")
@pytest.mark.parametrize("field", ["base_url", "api_key"])
def test_profile_client_kwargs_rejects_missing_fields_without_sdk_fallback(field):
    profile = _explicit_profiles()["custom-a"]
    del profile[field]
    constructor = Mock()

    with pytest.raises(ValueError):
        constructor(**llm_provider.profile_client_kwargs(profile))

    constructor.assert_not_called()


@pytest.mark.usefixtures("all_provider_environments")
def test_explicit_dummy_key_is_supported_for_intentionally_keyless_endpoint():
    profile = {**_explicit_profiles()["custom-a"], "api_key": "unused"}

    _assert_client_target(
        llm_provider.profile_client_kwargs(profile),
        base_url=profile["base_url"],
        api_key="unused",
    )


@pytest.mark.usefixtures("all_provider_environments")
@pytest.mark.parametrize("provider", ["openai", "litellm", "openai_compat"])
def test_missing_explicit_key_reference_is_not_replaced_by_provider_default(provider, monkeypatch):
    monkeypatch.setenv("TEST_DEFINED_PROFILE_KEY", "test-only-selected-key")
    profile = {
        **_explicit_profiles()["custom-a"],
        "provider": provider,
        "api_key": "${TEST_DEFINED_PROFILE_KEY}",
    }
    config = {"llm": {"selected": profile}}
    resolved = config_loader.get_resolved_llm_profile(config, "selected")
    _assert_client_target(
        llm_provider.profile_client_kwargs(resolved),
        base_url=profile["base_url"],
        api_key="test-only-selected-key",
    )

    monkeypatch.delenv("TEST_DEFINED_PROFILE_KEY")
    with pytest.raises(ValueError):
        resolved = config_loader.get_resolved_llm_profile(config, "selected")
        llm_provider.profile_client_kwargs(resolved)


@pytest.mark.usefixtures("all_provider_environments")
@pytest.mark.parametrize("factory", ["chatbot", "base"])
def test_factory_cache_preserves_profile_targets_and_separates_credentials(monkeypatch, factory):
    import openai
    from agents.models import openai_chatcompletions

    from swarm.blueprints.chatbot import blueprint_chatbot as chatbot
    from swarm.core.blueprint_base import BlueprintBase

    profiles = _explicit_profiles()
    profiles["same-endpoint-other-key"] = {
        **profiles["custom-a"],
        "api_key": "test-only-other-account-key",
    }
    profiles["same-client-other-model"] = {
        **profiles["custom-a"],
        "model": "test-other-model",
    }
    profiles["same-connection-openai"] = {
        **profiles["custom-a"],
        "provider": "openai",
    }
    config = {"llm": profiles}
    clients = []

    class EnvironmentAwareClient:
        def __init__(self, **kwargs):
            # Model the SDK's otherwise-dangerous ambient fallback behavior.
            self.api_key = kwargs.get("api_key") or os.getenv("OPENAI_API_KEY")
            self.base_url = kwargs.get("base_url") or os.getenv("OPENAI_BASE_URL")
            clients.append(self)

    class Model:
        def __init__(self, model, openai_client):
            self.model = model
            self.client = openai_client

    monkeypatch.setattr(chatbot, "AsyncOpenAI", EnvironmentAwareClient)
    monkeypatch.setattr(chatbot, "OpenAIChatCompletionsModel", Model)
    monkeypatch.setattr(openai, "AsyncOpenAI", EnvironmentAwareClient)
    monkeypatch.setattr(openai_chatcompletions, "OpenAIChatCompletionsModel", Model)
    get_model = (
        chatbot.ChatbotBlueprint._get_model_instance
        if factory == "chatbot"
        else BlueprintBase._get_model_instance
    )
    blueprint = SimpleNamespace(
        config=config,
        get_llm_profile=lambda name: config_loader.get_resolved_llm_profile(config, name),
        _openai_client_cache={},
        _model_instance_cache={},
    )

    models = {}
    for name, profile in profiles.items():
        model = get_model(blueprint, name)
        models[name] = model
        assert model.model == profile["model"]
        assert model.client.base_url == profile["base_url"]
        assert model.client.api_key == profile["api_key"]
        assert get_model(blueprint, name) is model

    assert models["custom-a"].client is not models["same-endpoint-other-key"].client
    assert models["custom-a"].client is models["same-client-other-model"].client
    assert models["custom-a"].client is not models["same-connection-openai"].client
    assert len(clients) == len(profiles) - 1
    for cache_key in blueprint._openai_client_cache:
        assert all(profile["api_key"] not in cache_key for profile in profiles.values())


@pytest.mark.usefixtures("all_provider_environments")
@pytest.mark.parametrize("factory", ["chatbot", "base"])
@pytest.mark.parametrize("field", ["base_url", "api_key"])
@pytest.mark.parametrize("invalid", [None, "", "${UNSET_TEST_PROFILE_VALUE}"])
def test_factories_fail_before_sdk_when_profile_is_incomplete(monkeypatch, factory, field, invalid):
    import openai

    from swarm.blueprints.chatbot import blueprint_chatbot as chatbot
    from swarm.core.blueprint_base import BlueprintBase

    profile = {**_explicit_profiles()["custom-a"], field: invalid}
    constructor = Mock()
    monkeypatch.setattr(chatbot, "AsyncOpenAI", constructor)
    monkeypatch.setattr(openai, "AsyncOpenAI", constructor)
    get_model = (
        chatbot.ChatbotBlueprint._get_model_instance
        if factory == "chatbot"
        else BlueprintBase._get_model_instance
    )
    blueprint = SimpleNamespace(
        config={"llm": {"selected": profile}},
        get_llm_profile=lambda _name: dict(profile),
        _openai_client_cache={},
        _model_instance_cache={},
    )

    with pytest.raises(ValueError):
        get_model(blueprint, "selected")

    constructor.assert_not_called()


@pytest.mark.parametrize("variable", COMPAT_ENV)
@pytest.mark.parametrize("invalid", [None, "", "${UNSET_TEST_PROFILE_VALUE}"])
def test_framework_setup_rejects_partial_compat_before_constructor_or_setter(monkeypatch, variable, invalid):
    from swarm.core import blueprint_base

    _set_env(monkeypatch, LEGACY_ENV)
    _set_env(monkeypatch, COMPAT_ENV)
    if invalid is None:
        monkeypatch.delenv(variable)
    else:
        monkeypatch.setenv(variable, invalid)
    constructor = Mock()
    setter = Mock()
    monkeypatch.setattr(blueprint_base, "AsyncOpenAI", constructor)
    monkeypatch.setattr(blueprint_base, "set_default_openai_client", setter)

    with pytest.raises(ValueError):
        blueprint_base.configure_openai_client_from_env()

    constructor.assert_not_called()
    setter.assert_not_called()


@pytest.mark.parametrize("variable", COMPAT_ENV)
@pytest.mark.parametrize("model_shape", ["missing", "none", "empty", "string"])
def test_agent_defaults_reject_partial_compat_for_ambient_client_models(monkeypatch, variable, model_shape):
    from swarm.core import blueprint_base

    _set_env(monkeypatch, LEGACY_ENV)
    _set_env(monkeypatch, COMPAT_ENV)
    monkeypatch.delenv(variable)
    values = {"none": None, "empty": "", "string": "test-explicit-string-model"}
    agent = SimpleNamespace() if model_shape == "missing" else SimpleNamespace(model=values[model_shape])
    resolver = Mock(return_value="test-unsafe-fallback")
    monkeypatch.setattr(blueprint_base, "_resolve_framework_chat_model", resolver)

    with pytest.raises(ValueError):
        blueprint_base.apply_agent_model_defaults(agent)

    resolver.assert_not_called()


@pytest.mark.parametrize("variable", COMPAT_ENV)
def test_agent_defaults_preserve_explicit_model_object_despite_partial_compat(monkeypatch, variable):
    from agents.models.openai_chatcompletions import OpenAIChatCompletionsModel

    from swarm.core import blueprint_base

    _set_env(monkeypatch, LEGACY_ENV)
    _set_env(monkeypatch, COMPAT_ENV)
    monkeypatch.delenv(variable)
    client = Mock()
    explicit_model = OpenAIChatCompletionsModel(model="test-explicit-object-model", openai_client=client)
    agent = SimpleNamespace(model=explicit_model)
    resolver = Mock(return_value="test-unsafe-fallback")
    monkeypatch.setattr(blueprint_base, "_resolve_framework_chat_model", resolver)

    assert blueprint_base.apply_agent_model_defaults(agent) is agent
    assert agent.model is explicit_model
    assert agent.model._client is client
    resolver.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.usefixtures("all_provider_environments")
async def test_suggestion_profile_constructs_its_own_client_without_ambient_override():
    from swarm.blueprints.suggestion.blueprint_suggestion import SuggestionBlueprint

    profiles = _explicit_profiles()
    blueprint = object.__new__(SuggestionBlueprint)
    blueprint._config = {"llm": profiles}
    blueprint._openai_client_cache = {}
    blueprint._model_instance_cache = {}

    try:
        for name, expected in profiles.items():
            model = blueprint._get_model_instance(name)
            assert model.model == expected["model"]
            assert model._client.api_key == expected["api_key"]
            assert str(model._client.base_url).rstrip("/") == expected["base_url"]
        assert len(blueprint._openai_client_cache) == len(profiles)
    finally:
        for client in blueprint._openai_client_cache.values():
            await client.close()


def test_legacy_default_llm_precedes_openai_model(monkeypatch):
    monkeypatch.setenv("DEFAULT_LLM", "test-legacy-default-model")
    monkeypatch.setenv("OPENAI_MODEL", "test-openai-model")

    assert env_utils.get_llm_model() == "test-legacy-default-model"


def test_generated_default_config_resolves_official_endpoint_without_explicit_null(monkeypatch, tmp_path):
    monkeypatch.setenv("OPENAI_API_KEY", "test-only-generated-config-key")
    config_path = tmp_path / "swarm_config.json"

    config_loader.create_default_config(config_path)
    config = json.loads(config_path.read_text())
    resolved = config_loader.get_resolved_llm_profile(config)

    _assert_client_target(
        llm_provider.profile_client_kwargs(resolved),
        base_url="https://api.openai.com/v1",
        api_key="test-only-generated-config-key",
    )


@pytest.mark.parametrize("family", ["compat", "litellm", "master-key", "openai"])
def test_environment_only_blueprint_bootstrap_keeps_selected_connection(monkeypatch, family):
    from django.apps import apps

    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint

    _set_env(monkeypatch, LEGACY_ENV)
    if family == "compat":
        _set_env(monkeypatch, COMPAT_ENV)
        expected_provider = "openai_compat"
    elif family == "openai":
        for variable in LEGACY_ENV:
            if variable.startswith("LITELLM_"):
                monkeypatch.delenv(variable)
        expected_provider = "openai"
    else:
        if family == "master-key":
            monkeypatch.delenv("LITELLM_API_KEY")
        expected_provider = "litellm"
    monkeypatch.setattr(apps.get_app_config("swarm"), "config", None, raising=False)
    monkeypatch.setattr(config_loader, "find_config_file", lambda: None)

    blueprint = ChatbotBlueprint(blueprint_id="test-env-bootstrap")
    profile = blueprint.get_llm_profile("default")

    assert profile["provider"] == expected_provider
    assert profile["model"] == env_utils.get_llm_model()
    _assert_client_target(
        llm_provider.profile_client_kwargs(profile),
        base_url=env_utils.get_llm_base_url(),
        api_key=env_utils.get_llm_api_key(),
    )


@pytest.mark.parametrize("values", [
    {"LITELLM_BASE_URL": "https://gateway.example.invalid/v1", "LITELLM_API_KEY": "test-only-key"},
    {"OPENAI_API_KEY": "test-only-key"},
    {"LITELLM_API_KEY": "test-only-key", "LITELLM_MODEL": "selected-model"},
    {"LITELLM_BASE_URL": "https://gateway.example.invalid/v1", "LITELLM_MODEL": "selected-model", "OPENAI_API_KEY": "unrelated-test-key", "OPENAI_MODEL": "other-model"},
    {"LITELLM_BASE_URL": "https://gateway.example.invalid/v1", "LITELLM_API_KEY": "test-only-key", "OPENAI_MODEL": "other-model"},
])
def test_environment_blueprint_never_invents_model_or_borrows_other_provider_tuple(monkeypatch, values):
    from django.apps import apps
    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
    _set_env(monkeypatch, values)
    monkeypatch.setattr(apps.get_app_config("swarm"), "config", None, raising=False)
    monkeypatch.setattr(config_loader, "find_config_file", lambda: None)
    blueprint = ChatbotBlueprint(blueprint_id="test-partial-env-bootstrap")
    assert blueprint.get_llm_profile("default") == {}
    with pytest.raises(ValueError, match="Missing (or unresolved )?'model'"):
        blueprint._get_model_instance("default")


def test_environment_blueprint_accepts_explicit_openai_model_and_official_endpoint(monkeypatch):
    from django.apps import apps
    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
    _set_env(monkeypatch, {"OPENAI_API_KEY": "test-only-key", "OPENAI_MODEL": "known-explicit-model"})
    monkeypatch.setattr(apps.get_app_config("swarm"), "config", None, raising=False)
    monkeypatch.setattr(config_loader, "find_config_file", lambda: None)
    blueprint = ChatbotBlueprint(blueprint_id="test-explicit-env-bootstrap")
    profile = blueprint.get_llm_profile("default")
    assert profile["model"] == "known-explicit-model"
    assert profile["provider"] == "openai"
    assert profile["base_url"] == "https://api.openai.com/v1"


def test_environment_blueprint_honors_operator_config_even_with_partial_legacy_env(monkeypatch):
    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
    _set_env(monkeypatch, {"LITELLM_API_KEY": "test-only-partial-key"})
    config = {"llm": {"default": {"provider": "openai_compat", "model": "operator-model",
                                  "base_url": "https://operator.example.invalid/v1", "api_key": "operator-test-key"}}}
    blueprint = ChatbotBlueprint(config=config, blueprint_id="test-explicit-config")
    profile = blueprint.get_llm_profile("default")
    assert profile["model"] == "operator-model"
    assert profile["base_url"] == "https://operator.example.invalid/v1"


@pytest.mark.usefixtures("all_provider_environments")
def test_geese_environment_agents_share_the_selected_compat_model_and_client(monkeypatch):
    from swarm.blueprints.geese import blueprint_geese

    class Client:
        def __init__(self, **kwargs):
            self.api_key = kwargs.get("api_key") or os.getenv("OPENAI_API_KEY")
            self.base_url = kwargs.get("base_url") or os.getenv("OPENAI_BASE_URL")

    monkeypatch.setattr(blueprint_geese, "AsyncOpenAI", Client)
    blueprint = blueprint_geese.GeeseBlueprint(blueprint_id="test-geese", config={})

    models = [agent.model for agent in blueprint.agents.values()]
    assert models
    for model in models:
        assert model is models[0]
        assert model.model == COMPAT_ENV["OPENAI_COMPAT_MODEL"]
        assert model._client.api_key == COMPAT_ENV["OPENAI_COMPAT_API_KEY"]
        assert model._client.base_url == COMPAT_ENV["OPENAI_COMPAT_API_BASE"]


@pytest.mark.asyncio
@pytest.mark.usefixtures("all_provider_environments")
async def test_zeus_coordinator_and_delegates_share_selected_named_profile(monkeypatch):
    import agents

    from swarm.blueprints.zeus.blueprint_zeus import ZeusCoordinatorBlueprint

    profile = _explicit_profiles()["custom-a"]
    blueprint = object.__new__(ZeusCoordinatorBlueprint)
    blueprint._config = {"llm": {"selected": profile}}
    blueprint._openai_client_cache = {}
    blueprint._model_instance_cache = {}
    monkeypatch.setattr(blueprint, "_resolve_llm_profile", lambda: "selected")
    created = []

    class CapturedAgent:
        def __init__(self, **kwargs):
            self.name = kwargs["name"]
            self.model = kwargs["model"]
            created.append(self)

        def as_tool(self, **_kwargs):
            return object()

    monkeypatch.setattr(agents, "Agent", CapturedAgent)
    try:
        coordinator = blueprint.create_starting_agent()
        assert len(created) > 1
        for agent in created:
            assert agent.model is coordinator.model
            assert agent.model.model == profile["model"]
            assert agent.model._client.api_key == profile["api_key"]
            assert str(agent.model._client.base_url).rstrip("/") == profile["base_url"]
    finally:
        for client in blueprint._openai_client_cache.values():
            await client.close()


@pytest.mark.parametrize("compat", [False, True])
def test_default_chat_status_keeps_legacy_openai_model_precedence(monkeypatch, compat):
    from swarm.core.definition_explain import default_llm_status

    monkeypatch.setenv("OPENAI_MODEL", "test-openai-model")
    monkeypatch.setenv("DEFAULT_LLM", "test-legacy-default-model")
    if compat:
        _set_env(monkeypatch, COMPAT_ENV)
    expected = COMPAT_ENV["OPENAI_COMPAT_MODEL"] if compat else "test-openai-model"
    assert default_llm_status() == {"configured": True, "model": expected}


@pytest.mark.parametrize("litellm", ["", "  "])
def test_compaction_keeps_legacy_model_order_and_skips_blank_values(monkeypatch, litellm):
    from swarm.core import chat_compact, llm_task_routing

    monkeypatch.setenv("LITELLM_MODEL", litellm)
    monkeypatch.setenv("OPENAI_MODEL", " test-openai-model ")
    monkeypatch.setenv("DEFAULT_LLM", "test-legacy-default-model")
    monkeypatch.delenv("SWARM_COMPACTION_MODEL", raising=False)
    monkeypatch.delenv("AUXILIARY_LLM_MODEL", raising=False)
    monkeypatch.setattr(llm_task_routing, "load_swarm_config", lambda: {})
    monkeypatch.setattr(chat_compact, "validate_compaction_context_window", Mock())

    assert chat_compact.resolve_compact_model() == "test-openai-model"


def test_bare_framework_chat_retains_configured_route_without_legacy_override(monkeypatch):
    from swarm.core import blueprint_base, llm_task_routing
    monkeypatch.setenv("OPENAI_MODEL", "test-openai-model")
    config = {"llm": {"stored": {
        "provider": "openai_compat", "model": "test-stored-model",
        "base_url": "http://127.0.0.1:32199/v1", "api_key": "test-stored-key",
    }}, "settings": {"default_llm_profile": "stored"}}
    monkeypatch.setattr(llm_task_routing, "load_swarm_config", lambda: config)
    monkeypatch.setattr(
        llm_task_routing, "resolve_chat_model", lambda config: SimpleNamespace(profile="stored", used_fallback=False)
    )
    assert blueprint_base._resolve_framework_chat_model() == "test-stored-model"


@pytest.mark.parametrize("compat", [False, True])
def test_assist_keeps_legacy_local_placeholder_without_cross_family_key(monkeypatch, compat):
    from swarm.core.llm_assist import default_chat

    monkeypatch.setenv("LITELLM_MASTER_KEY", "test-only-unrelated-master-key")
    monkeypatch.setenv("OPENAI_BASE_URL", LEGACY_ENV["OPENAI_BASE_URL"])
    monkeypatch.setenv("DEFAULT_LLM", "test-legacy-default-model")
    monkeypatch.setenv("OPENAI_MODEL", "test-openai-model")
    if compat:
        _set_env(monkeypatch, COMPAT_ENV)
    create = Mock(return_value=SimpleNamespace(choices=[]))
    constructor = Mock(return_value=SimpleNamespace(chat=SimpleNamespace(
        completions=SimpleNamespace(create=create)
    )))
    monkeypatch.setattr("openai.OpenAI", constructor)

    default_chat([{"role": "user", "content": "fictional input"}])

    key = COMPAT_ENV["OPENAI_COMPAT_API_KEY"] if compat else "ollama"
    model = COMPAT_ENV["OPENAI_COMPAT_MODEL"] if compat else "test-legacy-default-model"
    assert constructor.call_args.kwargs["api_key"] == key
    base = COMPAT_ENV["OPENAI_COMPAT_API_BASE"] if compat else LEGACY_ENV["OPENAI_BASE_URL"]
    assert constructor.call_args.kwargs["base_url"] == base
    assert create.call_args.kwargs["model"] == model
