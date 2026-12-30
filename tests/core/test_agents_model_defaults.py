"""#737: bare openai-agents Agents must not inherit gpt-4o via /responses.

Support-generated blueprints (and persona_swarm) construct ``Agent(...)``
without a model; the SDK then defaults to ``gpt-4o`` on the ``/responses``
API — both rejected by LiteLLM/Ollama/other OpenAI-compatible providers.
"""

import pytest


def test_framework_init_forces_chat_completions_default():
    """Importing the framework pins the SDK's default API to chat_completions."""
    import agents.models._openai_shared as shared

    import swarm.core.blueprint_base  # noqa: F401  (framework init side effect)

    assert shared.get_use_responses_by_default() is False


def test_apply_agent_model_defaults_sets_env_model(monkeypatch):
    from agents import Agent

    from swarm.core.blueprint_base import apply_agent_model_defaults

    _clear_model_env(monkeypatch)
    monkeypatch.setenv("LITELLM_BASE_URL", "http://127.0.0.1:32199/v1")
    monkeypatch.setenv("LITELLM_API_KEY", "test-local-key")
    monkeypatch.setenv("LITELLM_MODEL", "orchestration-model")
    agent = Agent(name="A", instructions="i")
    assert agent.model is None  # SDK default state before the fix
    apply_agent_model_defaults(agent)
    assert agent.model.model == "orchestration-model"


def test_apply_agent_model_defaults_uses_chat_route(monkeypatch):
    """Without env override the chat-default route (settings chain) supplies it."""
    from agents import Agent

    from swarm.core.blueprint_base import apply_agent_model_defaults

    _clear_model_env(monkeypatch)
    monkeypatch.setattr(
        "swarm.core.blueprint_base._resolve_framework_chat_profile",
        lambda _: {"provider": "openai_compat", "model": "default-chat-model",
                   "base_url": "http://127.0.0.1:32199/v1", "api_key": "test-key"},
    )
    agent = Agent(name="A", instructions="i")
    apply_agent_model_defaults(agent)
    assert agent.model.model == "default-chat-model"


def test_apply_agent_model_defaults_respects_explicit_model(monkeypatch):
    from agents import Agent

    from swarm.core.blueprint_base import apply_agent_model_defaults

    _clear_model_env(monkeypatch)
    monkeypatch.setenv("LITELLM_BASE_URL", "http://127.0.0.1:32199/v1")
    monkeypatch.setenv("LITELLM_API_KEY", "test-local-key")
    monkeypatch.setenv("LITELLM_MODEL", "orchestration-model")
    agent = Agent(name="A", instructions="i", model="explicit-model")
    apply_agent_model_defaults(agent)
    assert agent.model.model == "explicit-model"


@pytest.mark.asyncio
async def test_api_kind_base_applies_defaults_to_starting_agent(monkeypatch):
    """ApiKindBase.run wires the helper before Runner.run (#737)."""
    from swarm.core import kind_bases

    captured = {}

    class FakeAgent:
        name = "Start"
        model = None

    class FakeRunner:
        @staticmethod
        async def run(agent, instruction):
            captured["model"] = agent.model
            captured["instruction"] = instruction

            class R:
                final_output = "pong"

            return R()

    class Bp(kind_bases.ApiKindBase):
        def __init__(self):
            self.blueprint_id = "bare_agents_737"

        def create_starting_agent(self, mcp_servers):
            return FakeAgent()

    _clear_model_env(monkeypatch)
    monkeypatch.setenv("LITELLM_BASE_URL", "http://127.0.0.1:32199/v1")
    monkeypatch.setenv("LITELLM_API_KEY", "test-local-key")
    monkeypatch.setenv("LITELLM_MODEL", "orchestration-model")
    monkeypatch.setattr("agents.Runner", FakeRunner, raising=False)
    monkeypatch.setattr("swarm.core.kind_bases.Runner", FakeRunner, raising=False)

    bp = Bp()
    chunks = []
    async for chunk in bp.run([{"role": "user", "content": "hi"}]):
        chunks.append(chunk)
    assert chunks and chunks[0]["messages"][0]["content"] == "pong"
    assert captured["model"].model == "orchestration-model"


def _clear_model_env(monkeypatch):
    for key in (
        "OPENAI_COMPAT_API_BASE", "OPENAI_COMPAT_API_KEY", "OPENAI_COMPAT_MODEL",
        "LITELLM_MODEL", "LITELLM_BASE_URL", "LITELLM_API_KEY", "LITELLM_MASTER_KEY",
        "OPENAI_MODEL", "OPENAI_BASE_URL", "OPENAI_API_KEY", "DEFAULT_LLM",
    ):
        monkeypatch.delenv(key, raising=False)


def test_unconfigured_bare_sdk_agent_fails_before_dispatch(monkeypatch):
    from agents import Agent
    from swarm.core import blueprint_base, llm_task_routing

    _clear_model_env(monkeypatch)
    monkeypatch.setattr(llm_task_routing, "load_swarm_config", lambda: {})
    agent = Agent(name="No provider")
    with pytest.raises(ValueError, match="Configure"):
        blueprint_base.apply_agent_model_defaults(agent)
    assert agent.model is None


def test_named_route_constructs_exact_provider_client(monkeypatch):
    from agents import Agent
    from swarm.core import blueprint_base, llm_task_routing
    from types import SimpleNamespace

    _clear_model_env(monkeypatch)
    # Deliberately unrelated ambient API key. The named route has its own tuple.
    monkeypatch.setenv("OPENAI_API_KEY", "test-unrelated-ambient")
    config = {"llm": {"stored": {
        "provider": "openai_compat", "model": "private-selected",
        "base_url": "http://127.0.0.1:32199/v1", "api_key": "test-named-key",
    }}, "settings": {"default_llm_profile": "stored"}}
    monkeypatch.setattr(llm_task_routing, "load_swarm_config", lambda: config)
    monkeypatch.setattr(llm_task_routing, "resolve_chat_model", lambda _: SimpleNamespace(profile="stored", used_fallback=False))
    agent = Agent(name="Named")
    blueprint_base.apply_agent_model_defaults(agent)
    assert agent.model.model == "private-selected"
    assert str(agent.model._client.base_url).rstrip("/") == "http://127.0.0.1:32199/v1"
    assert agent.model._client.api_key == "test-named-key"


def test_incomplete_litellm_cannot_borrow_openai_credentials(monkeypatch):
    from agents import Agent
    from swarm.core import blueprint_base, llm_task_routing

    _clear_model_env(monkeypatch)
    monkeypatch.setattr(llm_task_routing, "load_swarm_config", lambda: {})
    monkeypatch.setenv("OPENAI_API_KEY", "test-unrelated-ambient")
    monkeypatch.setenv("LITELLM_BASE_URL", "http://127.0.0.1:32199/v1")
    monkeypatch.setenv("LITELLM_MODEL", "explicit-local")
    with pytest.raises(ValueError, match="Configure"):
        blueprint_base.apply_agent_model_defaults(Agent(name="Incomplete"))


def test_explicit_named_profile_wins_over_unrelated_generic_connection(monkeypatch):
    from agents import Agent
    from swarm.core import blueprint_base, llm_task_routing

    _clear_model_env(monkeypatch)
    monkeypatch.setenv("OPENAI_COMPAT_API_BASE", "http://127.0.0.1:32198/v1")
    monkeypatch.setenv("OPENAI_COMPAT_API_KEY", "test-unrelated")
    monkeypatch.setenv("OPENAI_COMPAT_MODEL", "ambient-model")
    config = {"llm": {"named": {
        "provider": "openai_compat", "model": "private-selected",
        "base_url": "http://127.0.0.1:32199/v1", "api_key": "test-exact-named",
    }}}
    monkeypatch.setattr(llm_task_routing, "load_swarm_config", lambda: config)
    agent = Agent(name="Named", model="named")
    blueprint_base.apply_agent_model_defaults(agent)
    assert agent.model.model == "private-selected"
    assert agent.model._client.api_key == "test-exact-named"


def test_grok_string_model_never_inherits_environment_client(monkeypatch):
    from agents import Agent
    from swarm.core import blueprint_base, llm_task_routing

    _clear_model_env(monkeypatch)
    monkeypatch.setenv("LITELLM_BASE_URL", "http://127.0.0.1:32199/v1")
    monkeypatch.setenv("LITELLM_API_KEY", "test-local-key")
    monkeypatch.setattr(llm_task_routing, "load_swarm_config", lambda: {})
    with pytest.raises(ValueError, match="Grok"):
        blueprint_base.apply_agent_model_defaults(Agent(name="Blocked", model="grok-4.7"))


@pytest.mark.parametrize("policy", [{"enabled": False}, {"model_ids": ["other-model"]}])
def test_explicit_named_profile_respects_connection_policy(monkeypatch, policy):
    from agents import Agent
    from swarm.core import blueprint_base, llm_task_routing

    _clear_model_env(monkeypatch)
    monkeypatch.setenv("OPENAI_COMPAT_API_BASE", "http://127.0.0.1:32198/v1")
    monkeypatch.setenv("OPENAI_COMPAT_API_KEY", "test-unrelated")
    monkeypatch.setenv("OPENAI_COMPAT_MODEL", "ambient-model")
    config = {"llm": {"named": {
        "provider": "openai_compat", "model": "private-selected",
        "base_url": "http://127.0.0.1:32199/v1", "api_key": "test-exact-named",
        **policy,
    }}}
    monkeypatch.setattr(llm_task_routing, "load_swarm_config", lambda: config)
    with pytest.raises(ValueError, match="enabled LLM"):
        blueprint_base.apply_agent_model_defaults(Agent(name="Named", model="named"))
