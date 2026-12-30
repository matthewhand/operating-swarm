"""One-action presets bind only configured API profiles, never a template model."""

from __future__ import annotations

import pytest

from swarm.core.agent_lifecycle import (
    LifecycleContext,
    LifecycleStores,
    materialize_preset_bot,
)
from swarm.core.agent_plugin_pack import list_plugin_rows, reset_agent_plugin_pack_cache
from swarm.core.blueprint_spec import get_preset_bot
from swarm.core import agent_settings
from swarm.core.marketplace_catalog import MarketplaceCatalogError
from swarm.core.rail_seats import custom_library_to_blueprint_rows


@pytest.fixture(autouse=True)
def isolated_plugins(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_AGENT_PLUGINS_PATH", str(tmp_path / "agent_plugins.json"))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    agent_settings.reset_agent_settings_cache()

    def _missing(_plugin_id):
        raise MarketplaceCatalogError("Marketplace item not found.", code="not_found", status=404)

    monkeypatch.setattr("swarm.core.agent_plugin_pack.install_marketplace_plugin", _missing)
    reset_agent_plugin_pack_cache()
    yield
    reset_agent_plugin_pack_cache()
    agent_settings.reset_agent_settings_cache()



def _profile(provider, upstream, host):
    return {"provider": provider, "model": upstream,
            "base_url": f"https://{host}.example.invalid/v1", "api_key": "test-only-key"}


def _configured_store(**kwargs):
    config = {"llm": {
        "orchestration": _profile("litellm", "actual-orchestration-slug", "orchestration"),
        "private-review": _profile("openai_compat", "private/exact-review-slug", "review"),
    }, "settings": {"default_llm_profile": "orchestration"}}
    return LifecycleStores(remotes_cfg=config, **kwargs)

def _support_ctx(stores: LifecycleStores) -> LifecycleContext:
    if not stores.companies:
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
    return LifecycleContext(
        caller_id="support",
        caller_kind="api",
        caller_role="support",
        stores=stores,
    )


def test_create_agent_preset_id_resolves_rail_seat():
    preset = get_preset_bot("preset-researcher")
    assert preset is not None
    stores = _configured_store(library={"installed": [], "custom": []}, persist_library=False)
    result = _support_ctx(stores).create_agent("", "", preset_id="preset-researcher")
    assert result["ok"] is True, result
    agent = result["agent"]
    assert agent["id"] == "preset-researcher"
    assert agent["rail"] is True
    assert agent["provider"] == "litellm"
    assert agent["model"] == "orchestration"
    assert agent["upstream_model"] == "actual-orchestration-slug"
    assert agent["plugins"] == preset["plugins"]
    assert agent["role"] == preset["role"]
    assert result["plugins"]["ok"] is True
    stored = list_plugin_rows(agent["id"])
    assert [row["pluginId"] for row in stored] == preset["plugins"]
    rows = custom_library_to_blueprint_rows(stores.library["custom"])
    assert len(rows) == 1
    assert rows[0]["rail"] is True
    assert rows[0]["provider"] == "litellm"
    assert rows[0]["model"] == "orchestration"
    assert rows[0]["role"] == preset["role"]
    assert rows[0]["required_mcp_servers"] == preset["plugins"]
    assert rows[0]["plugins"] == preset["plugins"]


def test_preset_copy_does_not_mutate_the_catalog():
    preset = get_preset_bot("preset-support")
    assert preset is not None
    preset["plugins"].append("not-a-real-plugin")
    again = get_preset_bot("preset-support")
    assert again is not None
    assert "not-a-real-plugin" not in again["plugins"]
    assert again["plugins"] == ["support-tools"]


def test_materialize_preset_bot_is_one_action():
    stores = _configured_store(library={"installed": [], "custom": []}, persist_library=False)
    _support_ctx(stores)
    result = materialize_preset_bot("preset-reviewer", stores=stores)
    assert result["ok"] is True, result
    assert result["agent"]["preset_id"] == "preset-reviewer"
    assert result["agent"]["role"] == "skeptic"
    assert result["agent"]["plugins"] == ["repo-reader"]
    assert [row["pluginId"] for row in result["plugins"]["plugins"]] == ["repo-reader"]
    seat = custom_library_to_blueprint_rows(stores.library["custom"])[0]
    assert seat["id"] == "preset-reviewer"
    assert seat["role"] == "skeptic"
    assert seat["plugins"] == ["repo-reader"]


def test_support_preset_keeps_support_role():
    stores = _configured_store(library={"installed": [], "custom": []}, persist_library=False)
    _support_ctx(stores)
    result = materialize_preset_bot("preset-support", stores=stores)
    assert result["ok"] is True, result
    assert result["agent"]["role"] == "support"
    assert result["agent"]["provider"] == "litellm"
    assert result["agent"]["model"] == "orchestration"
    assert [row["pluginId"] for row in list_plugin_rows("preset-support")] == ["support-tools"]


def test_explicit_provider_model_resolves_unique_named_profile_and_preserves_actual_dispatch(monkeypatch):
    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
    from swarm.views import utils

    stores = _configured_store(persist_library=True)
    saved = []
    def save(row):
        assert agent_settings.get_settings("preset-reviewer")["default_model"] == "private-review"
        saved.append(row.copy())
        return True
    monkeypatch.setattr("swarm.core.agent_lifecycle._save_library", save)
    result = _support_ctx(stores).create_agent(
        "", "", preset_id="preset-reviewer", provider="openai_compat", model="private/exact-review-slug",
    )
    assert result["ok"], result
    row = result["agent"]
    assert row["provider"] == "openai_compat"
    assert row["model"] == "private-review"
    assert row["upstream_model"] == "private/exact-review-slug"
    assert row["model_source"] == "explicit"
    stored = agent_settings.get_settings("preset-reviewer")
    assert stored["default_model_provider"] == "openai_compat"
    assert stored["default_model"] == "private-review"
    assert saved and stores.library["custom"][0]["model"] == "private-review"
    # Execute the real resolution/client construction, without sending a request.
    bp = ChatbotBlueprint(config=stores.remotes_cfg, blueprint_id="preset-reviewer")
    monkeypatch.setattr(utils, "_installation_default", lambda: "orchestration")
    monkeypatch.setattr(utils, "_known_models", lambda: {"orchestration", "private-review"})
    resolution = utils.apply_seat_model_default(bp, "preset-reviewer", "preset-reviewer", {})
    assert resolution["dispatch_model"] == "private-review"
    model = bp._get_model_instance(bp.llm_profile_name)
    assert model.model == "private/exact-review-slug"
    assert str(model._client.base_url).rstrip("/") == "https://review.example.invalid/v1"


def test_missing_configured_default_refuses_creation_without_gpt_fallback():
    stores = LifecycleStores(remotes_cfg={"llm": {}, "settings": {}}, persist_library=False)
    result = _support_ctx(stores).create_agent("", "", preset_id="preset-support")
    assert not result["ok"]
    assert result["error"] == "model_not_configured"
    assert stores.library["custom"] == []


def test_task_mapping_is_inherited_only_when_actual_configured_profile_exists():
    stores = _configured_store()
    stores.remotes_cfg["settings"].update(override_per_task=True, task_llm_profiles={"orchestration": "private-review"})
    # The setting's real key is checked in the runtime router.
    from swarm.core.llm_task_routing import SETTINGS_OVERRIDE_KEY
    stores.remotes_cfg["settings"][SETTINGS_OVERRIDE_KEY] = True
    result = _support_ctx(stores).create_agent("", "", preset_id="preset-support")
    assert result["ok"], result
    assert result["agent"]["model"] == "private-review"
    assert result["agent"]["model_source"] == "task"


def test_explicit_wrong_provider_does_not_silently_use_other_connection():
    stores = _configured_store()
    result = _support_ctx(stores).create_agent("", "", preset_id="preset-reviewer",
                                               provider="litellm", model="private-review")
    assert not result["ok"]
    assert result["error"] == "model_not_configured"
    assert stores.library["custom"] == []


def test_duplicate_slug_requires_exact_provider_connection():
    stores = _configured_store()
    stores.remotes_cfg["llm"]["second-review"] = _profile("openai_compat", "private/exact-review-slug", "second")
    ctx = _support_ctx(stores)
    refused = ctx.create_agent("", "", preset_id="preset-reviewer", provider="openai_compat",
                               model="private/exact-review-slug")
    assert not refused["ok"]
    assert refused["error"] == "model_ambiguous"
    accepted = ctx.create_agent("", "", preset_id="preset-reviewer", provider="second-review",
                                model="private/exact-review-slug")
    assert accepted["ok"], accepted
    assert accepted["agent"]["model"] == "second-review"


@pytest.mark.parametrize("kind, extra", [
    ("cli", {"command": "agy", "provider": "agy", "model": "native-exact"}),
    ("remote", {"remote_kind": "hermes", "base_url": "https://remote.example.invalid", "provider": "hermes", "model": "remote-exact"}),
])
def test_native_remote_creation_never_inherits_api_recipe(kind, extra):
    stores = _configured_store()
    ctx = _support_ctx(stores)
    outcome = ctx.create_agent("Foreign Seat", kind, preset_id="preset-support", **extra)
    assert not outcome["ok"]
    assert outcome["error"] == "invalid_kind"
    outcome = ctx.create_agent("Foreign Seat", kind, **extra)
    assert outcome["ok"], outcome
    assert outcome["agent"]["model"] == extra["model"]
    assert outcome["agent"]["provider"] == extra["provider"]
    assert agent_settings.get_settings(outcome["agent"]["id"])["default_model"] == ""


def test_existing_explicit_saved_model_never_rewritten_on_preset_create(monkeypatch):
    stores = _configured_store(persist_library=True)
    saved = []
    monkeypatch.setattr("swarm.core.agent_lifecycle._save_library", lambda row: saved.append(row) or True)
    agent_settings.update_settings("preset-reviewer", {"default_model_provider": "openai_compat", "default_model": "previous-model"})
    result = _support_ctx(stores).create_agent("", "", preset_id="preset-reviewer", provider="litellm", model="orchestration")
    assert not result["ok"]
    assert agent_settings.get_settings("preset-reviewer")["default_model"] == "previous-model"
    assert not stores.library["custom"]
    assert not saved


def test_failed_rail_save_rolls_back_only_new_canonical_model_pair(monkeypatch):
    stores = _configured_store(persist_library=True)
    # Existing unrelated setting survives a failed create.
    agent_settings.update_settings("preset-reviewer", {"profile": {"description": "existing draft"}})
    def fail(row):
        assert agent_settings.get_settings("preset-reviewer")["default_model"] == "private-review"
        return False
    monkeypatch.setattr("swarm.core.agent_lifecycle._save_library", fail)
    result = _support_ctx(stores).create_agent("", "", preset_id="preset-reviewer",
                                               provider="openai_compat", model="private-review")
    assert not result["ok"] and result["error"] == "persist_failed"
    assert stores.library["custom"] == []
    settings = agent_settings.get_settings("preset-reviewer")
    assert settings["default_model"] == "" and settings["default_model_provider"] == ""
    assert settings["profile"]["description"] == "existing draft"


def test_matching_legacy_model_setting_is_kept_without_rewrite(monkeypatch):
    stores = _configured_store(persist_library=True)
    monkeypatch.setattr("swarm.core.agent_lifecycle._save_library", lambda _: True)
    agent_settings.update_settings("preset-reviewer", {"default_model": "private-review"})
    result = _support_ctx(stores).create_agent("", "", preset_id="preset-reviewer",
                                               provider="openai_compat", model="private-review")
    assert result["ok"], result
    settings = agent_settings.get_settings("preset-reviewer")
    assert settings["default_model"] == "private-review"
    assert settings["default_model_provider"] == ""


def test_company_policy_authorizes_exact_canonical_profile_not_raw_slug():
    stores = _configured_store()
    ctx = _support_ctx(stores)
    stores.companies["acme"]["model_policy"] = {
        "mode": "allowlist", "allowed_models": ["private-review"],
        "denied_models": [], "default_model": "private-review",
    }
    result = ctx.create_agent("", "", preset_id="preset-reviewer",
                              provider="openai_compat", model="private/exact-review-slug")
    assert result["ok"], result
    assert result["agent"]["model"] == "private-review"
    denied = ctx.create_agent("", "", preset_id="preset-support",
                              provider="litellm", model="orchestration")
    assert not denied["ok"] and denied["error"] == "model_denied"


@pytest.mark.parametrize("row", [
    {"provider": "litellm", "model": "operator-model", "enabled": False},
    {"provider": "litellm", "model": "operator-model", "model_ids": ["different-model"]},
    {"provider": "system1", "model": "categorizer", "model_type": "categorizer"},
    {"provider": "xai", "model": "grok-example"},
    {"provider": "agy", "model": "native-only-model"},
])
def test_preset_rejects_disabled_denied_nonchat_or_grok_profile(row):
    stores = _configured_store()
    stores.remotes_cfg["llm"]["blocked"] = row
    result = _support_ctx(stores).create_agent("", "", preset_id="preset-reviewer", model="blocked")
    assert not result["ok"] and result["error"] == "model_not_configured"
    assert not stores.library["custom"]


def test_inherited_dangling_config_not_replaced_with_different_company_model():
    stores = _configured_store()
    stores.remotes_cfg["settings"]["default_llm_profile"] = "missing-profile"
    outcome = _support_ctx(stores).create_agent("", "", preset_id="preset-support")
    assert not outcome["ok"]
    assert outcome["error"] == "model_not_configured"


def test_unknown_compound_provider_does_not_silently_match_vendor():
    stores = _configured_store()
    result = _support_ctx(stores).create_agent("", "", preset_id="preset-support",
                                               provider="litellm/missing-connection", model="orchestration")
    assert not result["ok"] and result["error"] == "model_not_configured"


def test_upstream_model_template_must_not_leak_credential_shaped_value(monkeypatch):
    stores = _configured_store()
    stores.remotes_cfg["llm"]["invalid"] = {"provider": "litellm", "model": "${TEST_INVALID_MODEL}"}
    monkeypatch.setenv("TEST_INVALID_MODEL", "sk-" + "example-only-secret" * 3)
    result = _support_ctx(stores).create_agent("", "", preset_id="preset-support", model="invalid")
    assert not result["ok"] and result["error"] == "secret_refused"
    assert stores.library["custom"] == []
    assert "example-only-secret" not in str(result)
