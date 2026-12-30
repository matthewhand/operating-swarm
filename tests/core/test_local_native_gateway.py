import asyncio
import copy
import json

import pytest

from swarm.blueprints.common import cli_fusion_support as support
from swarm.core import local_native_gateway as gate
from swarm.core.cli_adapter import CliAdapter, CliAgentConfig

MODEL = "local-orchestration"
PIN = "litellm-local/" + MODEL
BACKENDS = [{"model": "custom_openai/muse-local", "api_base": "http://127.0.0.1:18290/v1"}]
ROUTER = {"fallbacks": [{"other": ["cloud"]}], "context_window_fallbacks": None,
          "content_policy_fallbacks": None, "routing_groups": [],
          "model_group_alias": {}, "default_litellm_params": {"timeout": 30}}
ROWS = [{"model_name": MODEL, "litellm_params": b} for b in BACKENDS]


@pytest.fixture
def setup(tmp_path, monkeypatch):
    profile = tmp_path / "profile"
    profile.mkdir()
    workspace = tmp_path / "work"
    workspace.mkdir()
    (profile / "settings.json").write_text(json.dumps({"defaultProvider": "litellm-local", "defaultModel": MODEL}))
    native = {"providers": {"litellm-local": {"baseUrl": "http://127.0.0.1:8000/v1",
              "api": "openai-completions", "models": [{"id": MODEL}]}}}
    (profile / "models.json").write_text(json.dumps(native))
    mounted = tmp_path / "gateway.yaml"
    mounted.write_text(json.dumps({"model_list": ROWS, "router_settings": ROUTER}))
    policy = tmp_path / "policy.json"
    policy.write_text(json.dumps({"gateway": "http://127.0.0.1:8000/v1",
             "provider": "litellm-local", "model": MODEL, "mounted_config": str(mounted),
             "backends": BACKENDS}))
    policy.chmod(0o600)
    monkeypatch.setenv(gate.POLICY_ENV, str(policy))
    env = {"PI_CODING_AGENT_DIR": str(profile), "HOME": str(tmp_path), "PATH": "/usr/bin"}
    return policy, mounted, profile, workspace, env


def metadata(rows=None, router=None):
    def read(url):
        assert url.startswith("http://127.0.0.1:8000/")
        if url.endswith("/model/info"):
            return {"data": copy.deepcopy(ROWS if rows is None else rows)}
        assert url.endswith("/router/settings")
        return {"current_values": copy.deepcopy(ROUTER if router is None else router)}
    return read


def test_policy_and_live_router_metadata_agree(setup,monkeypatch):
    policy,mounted,profile,workspace,env=setup
    assert gate.candidate_configured()
    gate._verify_gateway(PIN,env,str(workspace),read_metadata=metadata())
    # Raw mode and native default are required; no automatic ACP switch.
    raw={"cmd":["pi","-p","--mode","text"],"prompt_mode":"stdin","model_source":"provider_default","acp_mode":"raw"}
    cfg={"cli_agents":{"pi":raw},"cli_fusion":{"default_cli":"pi"}}
    registry=support.build_registry(cfg)
    assert support.implicit_cli_safe("pi",registry,cfg)
    cfg["cli_agents"]["pi"]["acp_mode"]="auto"
    assert not support.implicit_cli_safe("pi",support.build_registry(cfg),cfg)
    cfg["cli_agents"]["pi"]["acp_mode"]="raw"
    monkeypatch.delenv(gate.POLICY_ENV)
    assert not support.implicit_cli_safe("pi",support.build_registry(cfg),cfg)


@pytest.mark.parametrize("change",[
    {"fallbacks":[{MODEL:["cloud"]}]}, {"fallbacks":[{"*":["cloud"]}]},
    {"context_window_fallbacks":[{MODEL:["cloud"]}]},
    {"content_policy_fallbacks":[{MODEL:["cloud"]}]},
    {"model_group_alias":{MODEL:"cloud"}}, {"default_fallbacks":["cloud"]},
    {"default_litellm_params":{"api_base":"http://remote.invalid/v1"}},
    {"routing_groups":[{"name": MODEL}]},
])
def test_changed_effective_router_refuses_even_with_static_safe_file(setup,change):
    _,_,_,workspace,env=setup
    assert gate.candidate_configured()
    with pytest.raises(ValueError,match="verified local"):
        gate._verify_gateway(PIN,env,str(workspace),read_metadata=metadata(router={**ROUTER,**change}))


def test_live_model_change_or_missing_router_metadata_refuses(setup):
    _,_,_,workspace,env=setup
    changed=copy.deepcopy(ROWS);changed[0]["litellm_params"]["api_base"]="http://127.0.0.1:11111/v1"
    for r in (metadata(rows=changed),metadata(router={})):
        with pytest.raises(ValueError,match="verified local"):
            gate._verify_gateway(PIN,env,str(workspace),read_metadata=r)


def test_native_endpoint_and_project_identity_mismatch_refuse(setup):
    _,_,profile,workspace,env=setup
    p=profile/"models.json"; d=json.loads(p.read_text());d["providers"]["litellm-local"]["baseUrl"]="http://127.0.0.1:9999/v1";p.write_text(json.dumps(d))
    with pytest.raises(ValueError,match="verified local"):
        gate._verify_gateway(PIN,env,str(workspace),read_metadata=metadata())


def test_policy_change_and_untrusted_policy_refuse(setup):
    policy,mounted,_,workspace,env=setup
    def change(url):
        if url.endswith("/router/settings"):
            mounted.write_text(mounted.read_text()+"\n")
        return metadata()(url)
    with pytest.raises(ValueError,match="verified local"):
        gate._verify_gateway(PIN,env,str(workspace),read_metadata=change)
    policy.chmod(0o666)
    assert not gate.candidate_configured()


@pytest.mark.asyncio
async def test_gateway_failure_prevents_actual_native_process(setup,monkeypatch,tmp_path):
    _,_,_,workspace,env=setup
    exe=tmp_path/"pi"
    exe.write_text("#!/bin/sh\n")
    exe.chmod(0o700)
    adapter=CliAdapter(CliAgentConfig(name="pi",cmd=[str(exe),"-p","--mode","text"],prompt_mode="stdin",provider_default_model=True))
    async def pinned(argv,*args):
        return [*argv,"--model",PIN]
    async def refusal(*args):
        raise ValueError(gate.ERROR)
    async def forbidden(*args,**kwargs):
        raise AssertionError("no actual native process")
    monkeypatch.setattr("swarm.core.pi_native_default.pin_native_pi_default",pinned)
    monkeypatch.setattr("swarm.core.local_native_gateway.require_gateway",refusal)
    monkeypatch.setattr("swarm.core.cli_adapter.create_subprocess_exec",forbidden)
    result=await adapter.run("harmless",workdir=str(workspace),extra_env=env)
    assert not result.ok and result.prompt_started is False and result.error==gate.ERROR


@pytest.mark.parametrize("override",[
    {"custom_llm_provider":"xai"}, {"use_xai_oauth":True},
    {"use_litellm_proxy":True}, {"fallbacks":["grok"]},
    {"extra_body":{"model":"grok-4"}},
])
def test_live_backend_route_override_refuses(setup,override):
    _,_,_,workspace,env=setup
    rows=copy.deepcopy(ROWS)
    rows[0]["litellm_params"].update(override)
    with pytest.raises(ValueError,match="verified local"):
        gate._verify_gateway(PIN,env,str(workspace),read_metadata=metadata(rows=rows))


@pytest.mark.asyncio
@pytest.mark.parametrize("tail", [[], ["--", "literal-positional"]])
async def test_actual_local_fixture_subprocess_gets_exact_pin_after_gateway_proof(setup,monkeypatch,tmp_path,tail):
    import sys
    _,_,_,workspace,env=setup
    exe=tmp_path/"pi"
    exe.write_text(f"#!{sys.executable}\n"
                   "import sys\n"
                   "if '--list-models' in sys.argv:\n"
                   " print('provider model context max-out thinking images')\n"
                   " print('litellm-local local-orchestration 128K 16K no no')\n"
                   "else:\n"
                   " sys.stdin.read()\n"
                   " print('PIN=' + sys.argv[sys.argv.index('--model')+1])\n")
    exe.chmod(0o700)
    adapter=CliAdapter(CliAgentConfig(name="pi",cmd=[str(exe),"-p","--mode","text",*tail],prompt_mode="stdin",provider_default_model=True))
    calls=[]
    async def proof(pin,actual_env,workdir):
        gate._verify_gateway(pin,actual_env,workdir,read_metadata=metadata())
        calls.append(pin)
    monkeypatch.setattr("swarm.core.local_native_gateway.require_gateway",proof)
    result=await adapter.run("harmless fixture",workdir=str(workspace),extra_env=env)
    assert result.ok and result.text=="PIN="+PIN and calls==[PIN]


@pytest.mark.asyncio
async def test_native_pi_alias_to_grok_is_refused_before_catalogue(setup,tmp_path):
    from swarm.core.pi_native_default import pin_native_pi_default
    _,_,profile,workspace,env=setup
    exe=tmp_path/"pi";exe.write_text("#!/bin/sh\n");exe.chmod(0o700)
    p=profile/"models.json";d=json.loads(p.read_text());d["providers"]["litellm-local"]["baseUrl"]="https://api.x.ai/v1";p.write_text(json.dumps(d))
    async def forbidden(*args):raise AssertionError("no catalogue process")
    with pytest.raises(ValueError,match="authorization"):
        await pin_native_pi_default([str(exe),"-p"],env,str(workspace),probe=forbidden)


@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
@pytest.mark.parametrize("mode",["raw","acp","pin-failure"])
async def test_cli_turn_never_substitutes_after_local_or_transport_proof_failure(setup,monkeypatch,tmp_path,mode):
    from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint
    _,_,_,workspace,env=setup
    exe=tmp_path/"pi";exe.write_text("#!/bin/sh\n");exe.chmod(0o700)
    backup=tmp_path/"gemini";backup.write_text("#!/bin/sh\n");backup.chmod(0o700)
    raw={"cmd":[str(exe),"-p","--mode","text"],"prompt_mode":"stdin","model_source":"provider_default","acp_mode":"raw","env":env}
    cfg={"cli_agents":{"pi":raw,"backup":{"cmd":[str(backup),"-p={prompt}"]}},"cli_fusion":{"default_cli":"pi"}}
    bp=CliAgentBlueprint(config=cfg)
    bp.set_params({"failover":True,"acp_mode":"raw" if mode == "pin-failure" else mode})
    async def pinned(argv,*args):
        if mode == "pin-failure":
            raise ValueError("Pi native project mismatch.")
        return [*argv,"--model",PIN]
    async def fail_proof(*args):raise ValueError(gate.ERROR)
    async def forbidden(*args,**kwargs):raise AssertionError("neither inference nor a fallback subprocess may launch")
    monkeypatch.setattr("swarm.core.pi_native_default.pin_native_pi_default",pinned)
    monkeypatch.setattr("swarm.core.local_native_gateway.require_gateway",fail_proof)
    monkeypatch.setattr("swarm.core.cli_adapter.create_subprocess_exec",forbidden)
    rows=[row async for row in bp.run([{"role":"user","content":"harmless fixture"}])]
    assert (gate.ERROR if mode != "pin-failure" else "Pi native project mismatch.") in str(rows[-1])
    assert "Running CLI agent `backup`" not in str(rows)


@pytest.mark.asyncio
async def test_resume_override_does_not_bypass_inherited_proof(setup, monkeypatch, tmp_path):
    _, _, _, workspace, env = setup
    exe = tmp_path / "pi"
    exe.write_text("#!/bin/sh\n")
    exe.chmod(0o700)
    adapter = CliAdapter(CliAgentConfig(
        name="pi", cmd=[str(exe), "-p"], prompt_mode="stdin", provider_default_model=True,
        resume_argv=["--resume", "{session_id}", "--provider", "other-provider"],
    ))

    async def forbidden(*args, **kwargs):
        raise AssertionError("an inherited route with altered argv cannot run")

    monkeypatch.setattr("swarm.core.cli_adapter.create_subprocess_exec", forbidden)
    result = await adapter.run("harmless fixture", workdir=str(workspace), session_id="fixture", extra_env=env)
    assert not result.ok and result.prompt_started is False and result.error == gate.ERROR


@pytest.mark.asyncio
async def test_explicit_namespaced_pi_pin_checks_native_vendor_endpoint(setup, monkeypatch, tmp_path):
    _, _, profile, workspace, env = setup
    exe = tmp_path / "pi"
    exe.write_text("#!/bin/sh\n")
    exe.chmod(0o700)
    path = profile / "models.json"
    data = json.loads(path.read_text())
    data["providers"]["litellm-local"]["baseUrl"] = "https://api.x.ai/v1"
    path.write_text(json.dumps(data))

    async def forbidden(*args, **kwargs):
        raise AssertionError("a known xAI endpoint must not launch")

    monkeypatch.setattr("swarm.core.cli_adapter.create_subprocess_exec", forbidden)
    adapter = CliAdapter(CliAgentConfig(
        name="pi", cmd=[str(exe), "-p", "--model", PIN], prompt_mode="stdin",
    ))
    result = await adapter.run("harmless fixture", workdir=str(workspace), extra_env=env)
    assert not result.ok and result.routing_refused and "authorization" in result.error


@pytest.mark.asyncio
async def test_conflicting_pi_resume_pins_do_not_launch(setup, monkeypatch, tmp_path):
    _, _, _, workspace, env = setup
    exe = tmp_path / "pi"
    exe.write_text("#!/bin/sh\n")
    exe.chmod(0o700)
    adapter = CliAdapter(CliAgentConfig(
        name="pi", cmd=[str(exe), "-p", "--model", PIN], prompt_mode="stdin",
        resume_argv=["--resume", "{session_id}", "--model", "other/model"],
    ))

    async def forbidden(*args, **kwargs):
        raise AssertionError("conflicting effective model choices must not launch")

    monkeypatch.setattr("swarm.core.cli_adapter.create_subprocess_exec", forbidden)
    result = await adapter.run("fixture", workdir=str(workspace), session_id="fixture", extra_env=env)
    assert not result.ok and result.routing_refused
