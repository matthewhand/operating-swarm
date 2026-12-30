"""A ``${NAME}`` that never got substituted must not reach a provider client.

``os.path.expandvars`` leaves an unknown reference untouched, so a profile like
``{"base_url": "${LITELLM_BASE_URL}"}`` used to hand a *literal* placeholder to
``AsyncOpenAI``. That literal is a perfectly valid string, so nothing rejected it
until a request was made — where it surfaced as an opaque URL/auth error that
never named the variable. Observed live: a dev stack whose ``swarm_config.json``
used ``${LITELLM_BASE_URL}`` / ``${LITELLM_API_KEY}`` aborted the chat WebSocket
with ``OpenAIError: The api_key client option must be set``.
"""

from __future__ import annotations

import logging
from typing import Any, ClassVar

import pytest

from swarm.core.blueprint_base import BlueprintBase
from swarm.core.config_loader import (
    _apply_litellm_overrides,
    drop_unresolved_env_values,
    get_resolved_llm_profile,
    named_profile_model,
    unresolved_env_placeholders,
)


class _TinyBlueprint(BlueprintBase):
    metadata: ClassVar[dict[str, Any]] = {
        "name": "unresolved_env_stub",
        "title": "Stub",
        "description": "test stub",
        "env_vars": [],
    }

    async def create_agents(self):
        return {}

    async def run(self, messages, **kwargs):
        if False:
            yield {}


def _placeholder_config() -> dict:
    return {
        "llm": {
            "default": {
                "provider": "openai",
                "model": "gpt-4o-mini",
                "base_url": "${LITELLM_BASE_URL}",
                "api_key": "${LITELLM_API_KEY}",
            }
        },
        "settings": {"default_llm_profile": "default"},
    }


# Every variable ``_apply_litellm_overrides`` reads. A dev host's ``.env``
# normally sets several of these, so all of them must be cleared for the suite
# to be hermetic (REQ-892 / #462). ``test_override_fixture_covers_every_env_var_
# the_resolver_reads`` keeps this list in lockstep with the resolver.
_OVERRIDE_ENV_VARS = (
    "LITELLM_BASE_URL",
    "LITELLM_API_KEY",
    "LITELLM_MASTER_KEY",
    "LITELLM_MODEL",
    "DEFAULT_LLM",
    "OPENAI_BASE_URL",
    "OPENAI_API_KEY",
    "OPENAI_API_BASE",
    "OPENAI_MODEL",
    "OPENAI_COMPAT_MODEL",
    "OPENAI_COMPAT_API_BASE",
    "OPENAI_COMPAT_API_KEY",
)


@pytest.fixture(autouse=True)
def unset_litellm_env(monkeypatch):
    """Hermetic: the placeholders under test resolve only if these are set.

    Clears the *whole* override set, not just the URL/key pair — a host with
    ``DEFAULT_LLM=auxiliary`` exported used to flip four assertions in this file.
    """
    for name in _OVERRIDE_ENV_VARS:
        monkeypatch.delenv(name, raising=False)


def test_override_fixture_covers_every_env_var_the_resolver_reads():
    """Future-proofing: a new override var must not silently de-hermeticise us."""
    import inspect
    import re

    source = inspect.getsource(_apply_litellm_overrides)
    read_vars = set(re.findall(r'os\.getenv\("([^"]+)"\)', source))
    assert read_vars, "expected _apply_litellm_overrides to read env vars"
    missing = read_vars - set(_OVERRIDE_ENV_VARS)
    assert not missing, (
        f"_apply_litellm_overrides reads {sorted(missing)}, which unset_litellm_env "
        "does not clear — this suite would stop being env-hermetic"
    )


def test_core_autouse_env_guard_covers_every_env_var_the_resolver_reads():
    """#1735: the guard that actually governs the remote-adapter family.

    ``tests/core/conftest.py`` has an ``autouse`` fixture that deletes the LLM
    override env vars for EVERY test in ``tests/core/`` -- which is where the
    whole remote-adapter family lives. It matters more than the local fixture
    above: a developer who exports ``OPENAI_BASE_URL`` at a gateway, and runs
    the suite, must not have that URL redirect a test that believes it is
    talking to a local ``HTTPServer`` on 127.0.0.1.

    The two lists are coupled only by hand. The lockstep test above enforces
    that THIS file's ``_OVERRIDE_ENV_VARS`` covers the resolver; it says nothing
    about the autouse list. So adding an ``os.getenv`` to the resolver and
    fixing only this file's list would leave ``tests/core/`` de-hermeticised
    with every test still green -- a gate that reports green while checking
    nothing, which is the defect class #1730 is about.
    """
    import importlib.util
    import inspect
    import re
    from pathlib import Path

    source = inspect.getsource(_apply_litellm_overrides)
    read_vars = set(re.findall(r'os\.getenv\("([^"]+)"\)', source))
    assert read_vars, "expected _apply_litellm_overrides to read env vars"

    core_conftest = Path(__file__).resolve().parents[1] / "core" / "conftest.py"
    assert core_conftest.is_file(), f"{core_conftest} is missing"
    spec = importlib.util.spec_from_file_location("_core_conftest_env_guard", core_conftest)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    autouse_vars = set(module._LITELLM_VARS)
    assert autouse_vars, "tests/core/conftest.py declared no vars to clear"
    missing = read_vars - autouse_vars
    assert not missing, (
        f"tests/core/conftest.py's autouse env guard clears {sorted(autouse_vars)} "
        f"but _apply_litellm_overrides also reads {sorted(missing)}. Every test in "
        f"tests/core/ -- including the whole remote-adapter family -- would then "
        f"see the developer's exported value, so a test that believes it is "
        f"talking to a local fake server can be redirected at a real gateway. "
        f"Add {sorted(missing)} to _LITELLM_VARS."
    )


def test_unresolved_env_placeholders_walks_strings_lists_and_dicts():
    value = {
        "api_key": "${A_KEY}",
        "nested": {"base_url": "${B_URL}"},
        "list": ["${C_URL}", "plain", 7],
    }
    assert unresolved_env_placeholders(value) == ["A_KEY", "B_URL", "C_URL"]


def test_unresolved_env_placeholders_ignores_unbraced_dollars_in_secrets():
    """Only the braced form is matched, so a literal key cannot false-positive."""
    assert unresolved_env_placeholders("sk-live$abcDEF") == []
    assert unresolved_env_placeholders("sk-live${NOT_A_VAR") == []


def test_drop_unresolved_env_values_reports_names_and_removes_keys():
    cleaned, missing = drop_unresolved_env_values(
        {"model": "gpt-4o-mini", "api_key": "${K}", "base_url": "https://gw/v1"}
    )
    assert missing == ["K"]
    assert "api_key" not in cleaned
    assert cleaned["base_url"] == "https://gw/v1"
    assert cleaned["model"] == "gpt-4o-mini"


def test_drop_unresolved_env_values_catches_a_placeholder_inside_a_url():
    cleaned, missing = drop_unresolved_env_values({"base_url": "${SWARM_HOST}/v1"})
    assert missing == ["SWARM_HOST"]
    assert "base_url" not in cleaned


def test_resolver_drops_placeholders_and_names_the_variables(unset_litellm_env, monkeypatch):
    # ``swarm.config`` has its own handler with propagate off, so capture the
    # call rather than relying on caplog (same idiom as tests/unit/blueprints).
    warned: list[str] = []
    original = logging.Logger.warning

    def _capture(self, msg, *args, **kwargs):
        warned.append(msg % args if args else str(msg))
        return original(self, msg, *args, **kwargs)

    monkeypatch.setattr(logging.Logger, "warning", _capture)
    resolved = get_resolved_llm_profile(_placeholder_config(), "default")

    assert resolved["model"] == "gpt-4o-mini"
    assert "api_key" not in resolved
    assert "base_url" not in resolved

    warnings = "\n".join(warned)
    assert "LITELLM_BASE_URL" in warnings
    assert "LITELLM_API_KEY" in warnings


def test_resolver_substitutes_the_values_when_the_env_is_set(monkeypatch):
    monkeypatch.setenv("LITELLM_BASE_URL", "http://127.0.0.1:4000/v1")
    monkeypatch.setenv("LITELLM_API_KEY", "sk-master")

    resolved = get_resolved_llm_profile(_placeholder_config(), "default")

    assert resolved["base_url"] == "http://127.0.0.1:4000/v1"
    assert resolved["api_key"] == "sk-master"


def test_resolver_leaves_literal_values_untouched(unset_litellm_env):
    config = {
        "llm": {
            "default": {
                "provider": "openai",
                "model": "gpt-4o-mini",
                "base_url": "https://api.openai.com/v1",
                "api_key": "sk-test",
            }
        }
    }
    resolved = get_resolved_llm_profile(config, "default")
    assert resolved["base_url"] == "https://api.openai.com/v1"
    assert resolved["api_key"] == "sk-test"


def test_resolver_deliberately_keeps_a_placeholder_model(unset_litellm_env):
    """Documented scope: only api_key/base_url are dropped.

    Keep the unresolved model available for diagnostics. Model factories reject
    it before constructing a client instead of guessing another model.
    """
    config = {
        "llm": {
            "default": {
                "provider": "openai",
                "model": "${DEFAULT_LLM}",
                "api_key": "sk-test",
            }
        }
    }
    assert get_resolved_llm_profile(config, "default")["model"] == "${DEFAULT_LLM}"


def test_explicit_model_wins_on_both_resolved_copy_and_named_model(
    unset_litellm_env, monkeypatch
):
    """The resolver and factory agree: an explicit model owns its routing.

    This replaces the old assertion that env could overwrite a resolved model
    while a later helper recovered the original named value.
    """
    config = _placeholder_config()
    monkeypatch.setenv("LITELLM_MODEL", "auxiliary")
    monkeypatch.setenv("DEFAULT_LLM", "auxiliary")

    resolved = get_resolved_llm_profile(config, "default")

    assert resolved["model"] == config["llm"]["default"]["model"]
    assert named_profile_model(config, "default", resolved) == "gpt-4o-mini"
    # Model defaults never resurrect unresolved endpoint/key references.
    assert "api_key" not in resolved
    assert "base_url" not in resolved


@pytest.mark.parametrize("missing_field", ["base_url", "api_key"])
def test_model_instance_rejects_unresolved_connection_before_client(
    unset_litellm_env, monkeypatch, missing_field
):
    """Missing references cannot activate the SDK's ambient OpenAI fallback."""
    captured: dict[str, Any] = {}

    class _Client:
        def __init__(self, **kwargs):
            captured["kwargs"] = kwargs

    class _Model:
        def __init__(self, model, openai_client):
            captured["model"] = model

    import openai

    monkeypatch.setattr(openai, "AsyncOpenAI", _Client)
    monkeypatch.setattr(
        "agents.models.openai_chatcompletions.OpenAIChatCompletionsModel", _Model
    )
    monkeypatch.setenv("OPENAI_API_KEY", "other-provider-key")
    monkeypatch.setenv("OPENAI_BASE_URL", "https://other.invalid/v1")
    config = _placeholder_config()
    profile = config["llm"]["default"]
    profile["provider"] = "openai_compat"
    profile["base_url"] = "https://configured.invalid/v1"
    profile["api_key"] = "configured-key"
    profile[missing_field] = "${UNSET_PROFILE_VALUE}"
    monkeypatch.delenv("UNSET_PROFILE_VALUE", raising=False)

    bp = _TinyBlueprint(blueprint_id="unresolved_env_stub", config=config)
    with pytest.raises(ValueError, match=missing_field):
        bp._get_model_instance("default")

    assert captured == {}


def test_model_instance_rejects_unresolved_model_before_client(monkeypatch):
    import openai

    def unexpected_client(**_kwargs):
        pytest.fail("An unresolved model must fail before SDK construction")

    monkeypatch.setattr(openai, "AsyncOpenAI", unexpected_client)
    monkeypatch.delenv("UNSET_PROFILE_MODEL", raising=False)
    config = _placeholder_config()
    config["llm"]["default"].update(
        model="${UNSET_PROFILE_MODEL}",
        base_url="https://configured.invalid/v1",
        api_key="configured-key",
    )
    bp = _TinyBlueprint(blueprint_id="unresolved_env_stub", config=config)
    with pytest.raises(ValueError, match="model"):
        bp._get_model_instance("default")
