"""Routing must never activate a retired provider solely because it is installed."""
from types import SimpleNamespace
import pytest
from swarm.blueprints.common import cli_fusion_support as support
from swarm.blueprints.moa.blueprint_moa import MoABlueprint
from swarm.blueprints.hybrid_team.blueprint_hybrid_team import HybridTeamBlueprint
from swarm.blueprints.hybrid_swarm.blueprint_hybrid_swarm import HybridSwarmBlueprint
from swarm.core.cli_catalog import build_starter_config
from swarm.core.moa.config import merge_moa_config

class Registry:
    def __init__(self):
        self._commands={"grok":["/usr/bin/grok"],"renamed":["/opt/bin/grok"],"opencode":["opencode","--model","litellm/delegation"]}
    def names(self):
        return list(self._commands)
    def available(self):
        return self.names()
    def get(self,name):
        return SimpleNamespace(config=SimpleNamespace(cmd=self._commands[name],consensus=None))

def test_moa_requires_explicit_live_backend(monkeypatch):
    bp=MoABlueprint(config={})
    monkeypatch.setattr("shutil.which",lambda _: "/usr/bin/grok")
    assert bp._resolved_kind(testing=False) == "unconfigured"
    bp.set_params({"backend":"acpx"})
    assert bp._resolved_kind(testing=False) == "acpx"
    bp.set_params({"backend":"grok"})
    assert bp._resolved_kind(testing=False) == "grok"

def test_hybrid_never_selects_installed_persona_without_policy():
    for cls in (HybridTeamBlueprint,HybridSwarmBlueprint):
        bp=cls(config={})
        assert bp._resolve({}, Registry()) == (None,[],None)
        assert bp._resolve({"grok":"opencode"},Registry())[0] == "opencode"
        assert bp._resolve({"grok":"grok"},Registry())[0] == "grok"

def test_failover_and_panel_exclude_grok_and_renamed_binary():
    reg=Registry()
    assert support.resolve_failover_chain({},{"cli":"opencode","failover":True},reg)==["opencode"]
    assert support.resolve_failover_chain({},{"cli":"opencode","fallback":["grok"]},reg)==["opencode","grok"]
    assert support.resolve_panel({}, {}, reg)[0] == []
    assert support.resolve_panel({}, {"panel":["grok"]},reg)[0] == ["grok"]
    reg._commands["safe"] = ["gemini", "-p={prompt}"]
    assert support.resolve_consensus_spec(True,"opencode",reg)[0] == ["safe"]

def test_starter_policy_never_generates_grok_selection():
    cfg=build_starter_config(["grok","opencode"])
    assert "grok" in cfg["cli_agents"]
    assert cfg.get("cli_fusion",{}).get("default_cli") != "grok"
    assert "grok" not in cfg.get("cli_fusion",{}).get("presets",{}).get("all",{}).get("panel",[])
    assert merge_moa_config({})["moa"]["backend"] != "grok"

def test_task_auto_pick_cannot_choose_grok_even_with_openrouter_owner_or_alias():
    from swarm.core.llm_task_routing import CatalogEntry, auto_pick_task_models
    entries = [
        CatalogEntry(id="legacy", source="config", owned_by="openai", model="unlisted", base_url="https://api.x.ai/v1"),
        CatalogEntry(id="openrouter/x-ai/grok-4.5", source="list_models", owned_by="openrouter"),
        CatalogEntry(id="renamed", source="config", owned_by="litellm", model="grok-4.5"),
        CatalogEntry(id="orchestration", source="config", owned_by="litellm"),
    ]
    result = auto_pick_task_models(entries)
    assert result.default == "orchestration"
    assert set(result.picks.values()) == {"orchestration"}

def test_automatic_classifier_rejects_env_wrappers_neutral_aliases_and_default_model():
    class Wrapped(Registry):
        def __init__(self):
            self._commands = {
                "neutral": ["env", "grok", "-p={prompt}"],
                "renamed": ["grok-prod", "-p={prompt}"],
                "opaque": ["sh", "-c", "dispatch-agent {prompt}"],
                "default-grok": ["opencode", "--model", "grok"],
                "neutral-xai": ["env", "X=1", "opencode", "-m", "xai"],
                "neutral-openrouter": ["opencode", "--model=x-ai/grok"],
                "unknown": ["mystery-exec", "{prompt}"],
                "opaque-pin": ["env", "FOO=bar", "opencode", "--model", "litellm/delegation"],
                "safe": ["env", "FOO=bar", "gemini", "--model", "flash"],
            }
    reg = Wrapped()
    assert support.implicit_cli_candidates(reg) == ["safe"]
    assert support.resolve_failover_chain({}, {"cli":"safe","failover":True},reg)==["safe"]
    assert support.resolve_failover_chain({}, {"cli":"neutral"},reg)==["neutral"]
    cfg={"cli_agents":{"safe":{"provider":"gemini","models":{"grok":{},"xai":{},"x-ai/grok":{},"flash":{}}}}}
    assert set(support.candidate_traits(cfg,reg)) == {"safe","safe@flash"}


def test_legacy_generated_default_panel_and_judge_cannot_spend_grok():
    reg=Registry()
    cfg={"cli_fusion":{"default_cli":"grok","default_preset":"all",
        "presets":{"all":{"panel":["opencode","grok","renamed"],"judge":"grok"}}}}
    assert support.select_single_cli(cfg,{},reg) is None
    assert support.resolve_panel(cfg,{},reg) == ([],None)
    assert support.resolve_panel(cfg,{"panel":["grok"],"judge":"grok"},reg) == (["grok"],"grok")
    for cls in (HybridTeamBlueprint,HybridSwarmBlueprint):
        bp=cls(config=cfg)
        assert bp._resolve({},reg)==(None,[],None)
        assert bp._resolve({"grok":"grok"},reg)[0]=="grok"


def test_configured_metadata_and_store_cannot_launder_grok():
    reg=Registry()
    reg._commands={"neutral":["opencode"],"legit":["gemini","--model","flash"]}
    cfg={"cli_agents":{"neutral":{"provider":"x-ai","model":"grok","list_store_dir":"/home/user/.grok/sessions"},"legit":{"provider":"gemini"}}}
    assert support.implicit_cli_candidates(reg,config=cfg)==["legit"]
    assert set(support.candidate_traits(cfg,reg))=={"legit"}

def test_catalog_does_not_auto_seed_legacy_grok_default_or_alias():
    from swarm.core.cli_catalog import resolve_default_cli
    cfg={"cli_agents":{"grok":{"cmd":["grok","{prompt}"]},
                       "neutral":{"cmd":["env","grok","{prompt}"]},
                       "opencode":{"cmd":["opencode","--model","litellm/delegation","{prompt}"]}},
         "cli_fusion":{"default_cli":"grok"}}
    assert resolve_default_cli(cfg, configured=["grok","neutral","opencode"], discovered=["grok","opencode"]) == ""
    cfg.pop("cli_fusion")
    assert resolve_default_cli(cfg, configured=["neutral"], discovered=["grok"]) == ""

def test_saved_moa_grok_backend_does_not_dispatch(monkeypatch):
    import asyncio
    bp=MoABlueprint(config={"moa":{"backend":"grok","participants":["grok"]}})
    monkeypatch.delenv("SWARM_TEST_MODE",raising=False)
    monkeypatch.delenv("PYTEST_CURRENT_TEST",raising=False)
    monkeypatch.setattr(bp, "_backend", lambda: (_ for _ in ()).throw(AssertionError("must not dispatch")))
    async def run():
        return [x async for x in bp.run([{"role":"user","content":"safe task"}])]
    rows=asyncio.run(run())
    assert rows[-1]["final"]
    assert "explicitly" in str(rows[-1])

def test_empty_explicit_judge_and_panel_do_not_activate_legacy_grok():
    from swarm.blueprints.cli_orchestrator.blueprint_cli_orchestrator import CliOrchestratorBlueprint
    reg=Registry()
    reg._commands["safe"]=["gemini","-p={prompt}"]
    cfg={"cli_fusion":{"default_cli":"opencode","default_preset":"all",
        "presets":{"all":{"panel":["safe","grok"],"judge":"grok"}}}}
    for empty in (None, ""):
        assert support.resolve_panel(cfg,{"judge":empty},reg)==(["safe"],None)
        for cls in (HybridTeamBlueprint,HybridSwarmBlueprint,CliOrchestratorBlueprint):
            bp=cls(config=cfg)
            assert bp._resolve({"judge":empty},reg)[1:]==(["safe"],None)
    assert support.resolve_panel(cfg,{"panel":[]},reg)==([],None)

def test_explicit_singular_worker_wins_over_legacy_plural_grok():
    from swarm.blueprints.cli_planner.blueprint_cli_planner import CliPlannerBlueprint
    from swarm.blueprints.cli_map.blueprint_cli_map import CliMapBlueprint
    reg=Registry()
    for cls in (CliPlannerBlueprint,CliMapBlueprint):
        bp=cls(config={"cli_planner":{"workers":["grok"]},"cli_map":{"workers":["grok"]}})
        assert bp._resolve({"worker":"opencode"},reg)[1]==["opencode"]
        assert bp._resolve({"workers":[]},reg)[1]==[]

def test_unsafe_discovery_cannot_resurrect_rejected_configured_harness():
    from swarm.core.cli_catalog import resolve_default_cli,rail_cli_rows
    cfg={"cli_agents":{"opencode":{"cmd":["opencode","--model","grok-4","{prompt}"]}}}
    assert resolve_default_cli(cfg,configured=["opencode"],discovered=["opencode"])==""
    assert rail_cli_rows(cfg,discovered=["opencode"])[0]["cli"]==""
    assert resolve_default_cli({},configured=[],discovered=["opencode"])==""

def test_declared_alias_and_safe_explicit_model_candidates_never_run_grok():
    reg=Registry()
    reg._commands={"bad":["opencode","--model","fast"],"opencode":["opencode"],"gemini":["gemini"]}
    cfg={"cli_agents":{
        "bad":{"models":{"fast":{"model":"grok-4"}}},
        "opencode":{"models":{"safe":{"model":"litellm/delegation","traits":{"intelligence":1.0}},"bad":{"model":"grok-4"}}},
        "gemini":{"models":{"flash":{"traits":{"intelligence":1.0}},"bad":{"model":"grok-4"}}},
    }}
    assert not support.implicit_cli_safe("bad",reg,cfg)
    assert set(support.candidate_traits(cfg,reg))=={"gemini","gemini@flash"}
    assert support.resolve_profile_candidate({"intelligence":1},cfg,reg)==("gemini","flash")

def test_task_auto_filter_recognizes_colon_equals_aliases():
    from swarm.core.llm_task_routing import CatalogEntry,auto_pick_task_models
    entries=[CatalogEntry(id=x,source="catalog",owned_by="unknown") for x in ["xai:grok-4","model=grok-4","orchestration"]]
    assert set(auto_pick_task_models(entries).picks.values())=={"orchestration"}

def test_saved_consensus_uses_raw_grok_endpoint_metadata():
    reg=Registry()
    reg._commands={"neutral":["opencode","--model","fast"],"opencode":["opencode","--model","litellm/delegation"]}
    cfg={"cli_agents":{"neutral":{"provider":"xai","base_url":"https://api.x.ai/v1"},"opencode":{"provider":"litellm"}}}
    meta=SimpleNamespace(consensus={"panel":["neutral","opencode"],"judge":"neutral"},name="meta")
    assert support.resolve_agent_consensus(meta,reg,config=cfg)==([],None)

def test_inherited_named_multi_provider_without_actual_pin_is_not_approval():
    from swarm.core.cli_catalog import resolve_default_cli
    reg=Registry()
    reg._commands={"opencode":["opencode","run","{prompt}"],"safe":["gemini","--model","flash"]}
    cfg={"cli_agents":{"opencode":{"cmd":["opencode","run","{prompt}"]},"safe":{"cmd":["gemini","--model","flash"]}},
         "cli_fusion":{"default_cli":"opencode","default_preset":"all","presets":{"all":{"panel":["opencode","safe"],"judge":"opencode"}}}}
    assert support.inherited_cli_choice("opencode",reg,cfg) is None
    assert support.select_single_cli(cfg,{},reg) is None
    assert support.resolve_panel(cfg,{},reg)==([],None)
    assert support.resolve_consensus_spec({"panel":["opencode","safe"],"judge":"safe"},"meta",reg,config=cfg,explicit=False)==(["safe"],"safe")
    assert resolve_default_cli(cfg,configured=["opencode"],discovered=["opencode"])==""
    # An intentionally selected provider remains usable, not silently rerouted.
    assert support.select_single_cli(cfg,{"cli":"opencode"},reg)=="opencode"

def test_positional_model_tokens_are_not_native_flags():
    reg=Registry()
    reg._commands={"opencode":["opencode","run","--","--model","litellm/delegation","{prompt}"]}
    cfg={"cli_agents":{"opencode":{"cmd":reg._commands["opencode"],"models":{"litellm/delegation":{}}}}}
    assert not support.implicit_cli_safe("opencode",reg,cfg)
    pinned=support.profile_model_pin("opencode","litellm/delegation",reg,cfg)
    assert pinned is not None
    argv=pinned["cmd"]; assert argv.index("--model") < argv.index("--")

def test_quoted_provider_override_is_not_hidden_from_classifier():
    reg=Registry()
    reg._commands={"codex":["codex","exec","--model","fast","-c",'model_provider="xai"',"{prompt}"]}
    cfg={"cli_agents":{"codex":{"cmd":reg._commands["codex"],"models":{"litellm/delegation":{}}}}}
    assert support.is_grok_target("codex",reg,cfg)
    assert not support.implicit_cli_safe("codex",reg,cfg)
    assert support.profile_model_pin("codex","litellm/delegation",reg,cfg) is None

def test_missing_default_policy_leaves_safe_configured_adapter_selectable_not_chosen():
    from swarm.core.cli_catalog import resolve_default_cli
    cfg={"cli_agents":{"opencode":{"cmd":["opencode","--model","litellm/delegation","{prompt}"]}}}
    assert resolve_default_cli(cfg,configured=["opencode"],discovered=["opencode"])==""

def test_rejected_designated_consensus_judge_does_not_silently_substitute():
    reg=Registry()
    reg._commands["safe"]=["gemini","-p={prompt}"]
    spec={"panel":["safe"],"judge":"grok"}
    assert support.resolve_consensus_spec(spec,"meta",reg,explicit=False)==([],None)
    assert support.resolve_consensus_spec({"panel":["safe"]},"meta",reg,explicit=False)==(["safe"],"safe")

@pytest.mark.django_db(transaction=True)
def test_actual_dispatch_fails_closed_for_unpinned_preset_and_rejected_judge(monkeypatch):
    import asyncio
    from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint
    from swarm.core.cli_adapter import CliAdapter

    async def forbidden(*args, **kwargs):
        raise AssertionError("no native subprocess or consensus may be dispatched")
    monkeypatch.setattr(CliAdapter,"run",forbidden)
    monkeypatch.setattr("swarm.blueprints.cli_agent.blueprint_cli_agent.run_consensus",forbidden)
    async def capture(bp):
        return [row async for row in bp.run([{"role":"user","content":"harmless"}])]

    inherited = CliAgentBlueprint(config={
        "cli_agents":{"opencode":{"cmd":["opencode","run","{prompt}"]}},
        "cli_fusion":{"default_cli":"opencode"}
    })
    result=asyncio.run(capture(inherited))
    assert result[-1]["final"] and "Configure" in str(result[-1])

    chosen = CliAgentBlueprint(config={"cli_agents":{
        "meta":{"cmd":["gemini","-p={prompt}"],"consensus":{"panel":["safe"],"judge":"grok"}},
        "safe":{"cmd":["opencode","--model","litellm/delegation","{prompt}"]},
        "grok":{"cmd":["grok","-p={prompt}"]},
    }})
    chosen.set_params({"cli":"meta"})
    result=asyncio.run(capture(chosen))
    assert result[-1]["final"] and "Explicitly choose" in str(result[-1])

@pytest.mark.parametrize("raw", [
    {"cmd":["opencode","--model","litellm/delegation","{prompt}"],"env":{"OPENAI_BASE_URL":"https://api.x.ai/v1"}},
    {"cmd":["codex","exec","--model","fast","{prompt}"]},
    {"cmd":["opencode","--model","litellm/delegation","{prompt}"],"remote":{"host":"https://api.x.ai","port":443}},
    {"cmd":["sh","-c","read-fixed-route {prompt}"]},
])
def test_auto_route_requires_effective_route_identity_not_only_model_or_configured_name(raw):
    cfg={"cli_agents":{"neutral":raw},"cli_fusion":{"default_cli":"neutral"}}
    reg=support.build_registry(cfg)
    assert not support.implicit_cli_safe("neutral",reg,cfg)
    assert support.select_single_cli(cfg,{},reg) is None
    # Explicit current choice remains a separately authorized operation.
    assert support.select_single_cli(cfg,{"cli":"neutral"},reg)=="neutral"


def test_positional_grok_text_after_end_options_is_not_route_identity():
    cfg={"cli_agents":{"gemini":{"cmd":["gemini","--","grok","{prompt}"]}}}
    reg=support.build_registry(cfg)
    assert not support.is_grok_target("gemini",reg,cfg)
    assert support.implicit_cli_safe("gemini",reg,cfg)


@pytest.mark.django_db(transaction=True)
def test_actual_inherited_redirect_does_not_dispatch(monkeypatch):
    import asyncio
    from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint
    from swarm.core.cli_adapter import CliAdapter

    async def forbidden(*args, **kwargs):
        raise AssertionError("unverified inherited native route must not dispatch")
    monkeypatch.setattr(CliAdapter,"run",forbidden)
    monkeypatch.setattr(CliAdapter,"is_available",lambda self:True)
    cfg={"cli_agents":{"neutral":{"cmd":["opencode","--model","litellm/delegation","{prompt}"],
                                    "env":{"OPENAI_BASE_URL":"https://api.x.ai/v1"}}},
         "cli_fusion":{"default_cli":"neutral"}}
    bp=CliAgentBlueprint(config=cfg)
    async def capture():
        return [row async for row in bp.run([{"role":"user","content":"harmless fixture"}])]
    result=asyncio.run(capture())
    assert result[-1]["final"] and "Configure" in str(result[-1])


def test_blocked_catalog_default_cannot_reenter_as_builtin_fallback_or_saved_profile():
    from swarm.core.llm_task_routing import CatalogEntry,auto_pick_task_models,effective_default_profile,resolve_for_task
    entries=[CatalogEntry(id="default",source="config",owned_by="openai",model="grok-4",base_url="https://api.x.ai/v1")]
    cfg={"llm":{"default":{"provider":"openai","model":"grok-4","base_url":"https://api.x.ai/v1"}},
         "settings":{"default_llm_profile":"default","override_per_task":True,"task_llm_profiles":{"auxiliary":"default"}}}
    assert auto_pick_task_models(entries).default=="none"
    assert effective_default_profile(cfg,catalog=entries)[0]=="none"
    assert resolve_for_task("auxiliary",cfg,catalog=entries).profile=="none"


def test_known_grok_profile_client_and_env_cannot_construct_automatic_api_client(monkeypatch):
    from swarm.core.llm_provider import profile_client_kwargs
    from swarm.utils.env_utils import openai_client_kwargs
    with pytest.raises(ValueError,match="explicit"):
        profile_client_kwargs({"provider":"openai","base_url":"https://api.x.ai/v1","api_key":"fixture","model":"grok-4"})
    monkeypatch.delenv("OPENAI_COMPAT_API_BASE",raising=False)
    monkeypatch.setenv("LITELLM_BASE_URL","https://api.x.ai/v1")
    monkeypatch.setenv("LITELLM_API_KEY","fixture")
    with pytest.raises(ValueError,match="explicit"):
        openai_client_kwargs()

def test_designated_rejected_judge_never_replaced_by_verified_fixed_vendor():
    from swarm.blueprints.cli_orchestrator.blueprint_cli_orchestrator import CliOrchestratorBlueprint
    from swarm.blueprints.cli_roundtable.blueprint_cli_roundtable import CliRoundtableBlueprint
    reg=Registry()
    reg._commands["safe"]=["gemini","-p={prompt}"]
    cfg={"cli_fusion":{"default_cli":"safe","default_preset":"all","presets":{"all":{"panel":["safe"],"judge":"grok"}}}}
    assert support.implicit_cli_safe("safe",reg,cfg)
    assert support.resolve_panel(cfg,{},reg)==([],None)
    for cls in (HybridSwarmBlueprint,HybridTeamBlueprint,CliOrchestratorBlueprint):
        bp=cls(config=cfg)
        assert bp._resolve({},reg)[1:]==([],None)
        assert bp._resolve({"judge":""},reg)[1:]==(["safe"],None)
        assert bp._resolve({"judge":"grok"},reg)[1:]==(["safe"],"grok")
    rt=CliRoundtableBlueprint(config=cfg)
    assert rt._resolve({},reg)==([],None)
    assert rt._resolve({"moderator":""},reg)==(["safe"],"")
    assert rt._resolve({"moderator":"grok"},reg)==(["safe"],"grok")


def test_known_xai_fallback_url_is_not_a_retry_target(monkeypatch):
    from swarm.utils.env_utils import get_llm_fallback_base_url
    monkeypatch.setenv("SWARM_LLM_FALLBACK_BASE_URL","https://api.x.ai/v1")
    assert get_llm_fallback_base_url() is None
    monkeypatch.setenv("SWARM_LLM_FALLBACK_BASE_URL","http://127.0.0.1:8000/v1")
    assert get_llm_fallback_base_url()=="http://127.0.0.1:8000/v1"


@pytest.mark.django_db(transaction=True)
def test_explicit_looking_saved_seat_cannot_dispatch_without_current_consent(monkeypatch):
    import asyncio
    from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint
    from swarm.core.cli_adapter import CliAdapter
    from swarm.core.grok_route_policy import MESSAGE
    async def forbidden(*args, **kwargs):
        raise AssertionError("no actual Grok dispatch")
    monkeypatch.setattr(CliAdapter,"run",forbidden)
    cfg={"cli_agents":{"neutral":{"cmd":["grok","-p={prompt}"]}}}
    bp=CliAgentBlueprint(config=cfg)
    # This is exactly the same shape as view utils' synthesized saved seat.
    bp.set_params({"cli":"neutral"})
    async def capture():
        return [row async for row in bp.run([{"role":"user","content":"harmless"}])]
    assert MESSAGE in str(asyncio.run(capture())[-1])


def test_direct_adapter_dispatch_boundary_cannot_launch_known_grok(monkeypatch):
    import asyncio
    from swarm.core.cli_adapter import CliAdapter
    async def forbidden(*args, **kwargs):
        raise AssertionError("must not start a subprocess")
    monkeypatch.setattr("swarm.core.cli_adapter.create_subprocess_exec",forbidden)
    a=CliAdapter.from_config("neutral",{"cmd":["grok","-p={prompt}"]})
    r=asyncio.run(a.run("harmless"))
    assert not r.ok and r.prompt_started is False and "authorization" in r.error


def test_moa_params_cannot_launder_saved_backend_as_current_authorization(monkeypatch):
    import asyncio
    from swarm.core.grok_route_policy import MESSAGE
    bp=MoABlueprint(config={"moa":{"backend":"grok","participants":["grok"]}})
    bp.set_params({"backend":"grok"})
    monkeypatch.setattr(bp, "_backend", lambda: (_ for _ in ()).throw(AssertionError("no Grok backend")))
    async def capture():
        return [x async for x in bp.run([{"role":"user","content":"harmless"}])]
    assert MESSAGE in str(asyncio.run(capture())[-1])


def test_model_facing_moa_tool_is_not_operator_authorization(monkeypatch):
    import asyncio
    from swarm.core.moa.tools import consult_moa
    async def forbidden(*args, **kwargs):
        raise AssertionError("must not build or dispatch Grok backend")
    monkeypatch.setattr("swarm.core.moa.tools.run_moa_cli",forbidden)
    with pytest.raises(ValueError,match="authorization"):
        asyncio.run(consult_moa("harmless",["analyst"],backend="grok"))


def test_hybrid_moa_explicit_looking_params_are_not_operator_authorization(monkeypatch):
    import asyncio
    from swarm.blueprints.hybrid_moa.blueprint_hybrid_moa import HybridMoABlueprint
    monkeypatch.delenv("SWARM_TEST_MODE",raising=False)
    async def forbidden(*args, **kwargs):
        raise AssertionError("no Grok backend")
    monkeypatch.setitem(HybridMoABlueprint.run.__globals__, "run_hybrid_scripted", forbidden)
    bp=HybridMoABlueprint(config={"moa":{"backend":"grok","participants":["analyst"]}})
    bp.set_params({"backend":"grok"})
    async def capture():
        return [x async for x in bp.run([{"role":"user","content":"harmless"}])]
    assert "authorization" in str(asyncio.run(capture())[-1])


@pytest.mark.asyncio
@pytest.mark.parametrize("endpoint", [
    ["--openai-base-url", "https://api.x.ai/v1"],
    ["--openai-base-url=https://api.x.ai/v1"],
])
async def test_effective_resume_endpoint_is_checked_before_launch(tmp_path, monkeypatch, endpoint):
    from swarm.core.cli_adapter import CliAdapter, CliAgentConfig
    from swarm.core.grok_route_policy import MESSAGE

    exe = tmp_path / "qwen"
    exe.write_text("#!/bin/sh\n")
    exe.chmod(0o700)
    adapter = CliAdapter(CliAgentConfig(
        name="qwen", cmd=[str(exe), "-p"], prompt_mode="stdin", parse="text",
        resume_argv=["--resume", "{session_id}", *endpoint],
    ))

    async def never(*args, **kwargs):
        raise AssertionError("A Grok endpoint reached the process launcher.")

    monkeypatch.setattr("swarm.core.cli_adapter.create_subprocess_exec", never)
    result = await adapter.run("resume fixture", workdir=str(tmp_path), session_id="native-test")
    assert result.prompt_started is False
    assert result.error == MESSAGE


def test_route_identity_ignores_ancestor_path_and_script_text_not_provider(tmp_path):
    import sys
    work=tmp_path/"grok-v6-review"
    work.mkdir()
    exe=work/"gemini"
    exe.symlink_to(sys.executable)
    cfg={"cli_agents":{"safe":{"cmd":[str(exe),"-c","print('Grok migration notes')","{prompt}"]}}}
    registry=support.build_registry(cfg)
    assert not support.is_grok_target("safe",registry,cfg)
    assert support.implicit_cli_safe("safe",registry,cfg)
    # An actual named native executable or route environment still refuses.
    retired=work/"grok"
    retired.symlink_to(sys.executable)
    cfg["cli_agents"]["safe"]["cmd"]=[str(retired),"-p={prompt}"]
    assert support.is_grok_target("safe",support.build_registry(cfg),cfg)
    cfg["cli_agents"]["safe"]["cmd"]=["env","OPENAI_BASE_URL=https://api.x.ai/v1","gemini","-p={prompt}"]
    assert support.is_grok_target("safe",support.build_registry(cfg),cfg)


def test_direct_grok_shell_wrapper_is_a_known_route_but_echo_is_not():
    for code, known in (("exec grok -p '{prompt}'", True),
                        ("cd /tmp && /opt/bin/grok -p '{prompt}'", True),
                        ("echo 'Grok migration notes'", False)):
        cfg={"cli_agents":{"neutral":{"cmd":["sh","-c",code,"{prompt}"]}}}
        registry=support.build_registry(cfg)
        assert support.is_grok_target("neutral",registry,cfg) is known
        assert not support.implicit_cli_safe("neutral",registry,cfg)
