import json

import pytest

from swarm.core.cli_adapter import CliAdapter, CliAgentConfig
from swarm.core import cli_catalog
from swarm.core.pi_native_default import GENERATED_PI_CMD, normalize_pi_default_profile, pin_native_pi_default


def test_retire_only_identified_generated_pi_pin_and_keep_explicit_choices():
    raw={"cmd":list(GENERATED_PI_CMD),"parse":"text","mode":"write","prompt_mode":"stdin",
         "note":"argv resolved by the repo's host_cli_path(), which scans nvm newest-first. Legacy generated note"}
    normalized=normalize_pi_default_profile(raw)
    assert normalized["cmd"]==["pi","-p","--mode","text"]
    assert normalized["model_source"]=="provider_default"
    assert raw["cmd"]==list(GENERATED_PI_CMD)
    adapter=CliAdapter.from_config("pi",raw)
    assert adapter.config.provider_default_model
    assert "--model" not in adapter.config.cmd
    for entry in ({**raw,"model_source":"explicit"}, {k:v for k,v in raw.items() if k!="note"},
                  {**raw,"cmd":["pi","-p","--mode","text","--model","litellm-local/custom"]}):
        assert normalize_pi_default_profile(entry)["cmd"]==entry["cmd"]
        assert not CliAdapter.from_config("pi",entry).config.provider_default_model
    new=cli_catalog.catalog_entry("pi")
    assert "--model" not in new["cmd"]
    assert new["model_source"]=="provider_default"
    explicit=cli_catalog.apply_model(new,"pi","litellm-fly/orchestration")
    assert explicit["model_source"]=="explicit"
    configured=CliAdapter.from_config("pi",explicit).config
    assert configured.cmd[configured.cmd.index("--model")+1]=="litellm-fly/orchestration" and not configured.provider_default_model


@pytest.mark.asyncio
async def test_pin_exact_native_provider_model_never_first_match_or_fallback(tmp_path):
    agent=tmp_path/"profile";agent.mkdir();work=tmp_path/"work";work.mkdir()
    (agent/"settings.json").write_text(json.dumps({"defaultProvider":"litellm-local","defaultModel":"local-orchestration"}))
    exe=tmp_path/"pi";exe.write_text("#!/bin/sh\n");exe.chmod(0o700)
    env={"HOME":str(tmp_path),"PI_CODING_AGENT_DIR":str(agent),"PATH":"/usr/bin"}
    calls=[]
    async def probe(argv, actual_env, cwd):
        calls.append((argv,actual_env,cwd))
        return 0,"provider model context max-out thinking images\ncloud local-orchestration 128K 16K no no\nlitellm-local local-orchestration 128K 16K no no\n"
    argv=[str(exe),"-p","--mode","text"]
    pinned=await pin_native_pi_default(argv,env,str(work),probe=probe)
    assert pinned==[*argv,"--model","litellm-local/local-orchestration"]
    assert calls==[([str(exe),"--list-models","local-orchestration"],env,str(work))]
    async def only_cloud(*args):
        return 0,"provider model context max-out thinking images\ncloud local-orchestration 128K 16K no no\n"
    with pytest.raises(ValueError,match="not available"):
        await pin_native_pi_default(argv,env,str(work),probe=only_cloud)
    # A project may override global settings only when its own trust policy
    # says so. Swarm must not guess that policy, or silently switch provider.
    (work/".pi").mkdir();(work/".pi/settings.json").write_text(json.dumps({"defaultProvider":"cloud"}))
    with pytest.raises(ValueError,match="project"):
        await pin_native_pi_default(argv,env,str(work),probe=probe)


@pytest.mark.asyncio
async def test_missing_native_default_stops_before_model_process(tmp_path,monkeypatch):
    exe=tmp_path/"pi";exe.write_text("#!/bin/sh\n");exe.chmod(0o700)
    adapter=CliAdapter(CliAgentConfig(name="pi",cmd=[str(exe),"-p","--mode","text"],prompt_mode="stdin",provider_default_model=True))
    async def refusal(*args,**kwargs):
        raise ValueError("Pi native default is not available.")
    async def never(*args,**kwargs):
        raise AssertionError("An inference subprocess was launched despite failed native preflight.")
    monkeypatch.setattr("swarm.core.pi_native_default.pin_native_pi_default",refusal)
    monkeypatch.setattr("swarm.core.cli_adapter.create_subprocess_exec",never)
    result=await adapter.run("disposable no-inference test",workdir=str(tmp_path))
    assert not result.ok and result.prompt_started is False and result.error=="Pi native default is not available."


@pytest.mark.asyncio
async def test_invalid_explicit_pi_choice_never_defaults_before_dispatch(tmp_path,monkeypatch):
    from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint
    from swarm.blueprints.common import cli_fusion_support
    bp=CliAgentBlueprint(config={"cli_agents":{"pi":cli_catalog.catalog_entry("pi")}})
    monkeypatch.setattr(bp,"_seat_remote",lambda *_:None)
    monkeypatch.setattr("swarm.blueprints.cli_agent.blueprint_cli_agent.approved_cli_route",lambda *_:None)
    # Model-namespace validation rejected this exact explicit choice. Its
    # fallback may not become a silent native/default inference.
    monkeypatch.setattr(cli_fusion_support,"apply_overrides",lambda registry,*a,**k:registry)
    monkeypatch.setattr(cli_fusion_support,"resolve_failover_chain",lambda *a,**k:["pi"])
    def never(*a,**k): raise AssertionError("Explicit invalid Pi model reached dispatch")
    monkeypatch.setattr(bp,"_invoke_cli",never)
    messages=[{"role":"user","content":"fixture"}]
    chunks=[row async for row in bp._run_cli_turn_in_workdir(messages,{"cli":"pi","model":"foreign/unavailable"},"fixture",str(tmp_path))]
    assert "No substitute was used" in str(chunks)


@pytest.mark.asyncio
async def test_reject_known_grok_in_pi_native_default_before_probe(tmp_path):
    profile = tmp_path / "profile"
    profile.mkdir()
    (profile / "settings.json").write_text(
        json.dumps({"defaultProvider": "xai", "defaultModel": "grok-4"})
    )
    exe = tmp_path / "pi"
    exe.write_text("#!/bin/sh\n")
    exe.chmod(0o700)

    async def never(*args, **kwargs):
        raise AssertionError("A known Grok default reached the provider probe.")

    with pytest.raises(ValueError, match="Grok/xAI execution is disabled"):
        await pin_native_pi_default(
            [str(exe), "-p"], {"PI_CODING_AGENT_DIR": str(profile)}, str(tmp_path), probe=never,
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("configured_model", [[], ["--model", "litellm-local/harmless"]])
@pytest.mark.parametrize("resume_model", [["--model", "xai/grok-4"], ["--model=xai/grok-4"]])
async def test_resume_model_rewrite_is_checked_before_pi_launch(tmp_path, monkeypatch, configured_model, resume_model):
    from swarm.core.grok_route_policy import MESSAGE

    exe = tmp_path / "pi"
    exe.write_text("#!/bin/sh\n")
    exe.chmod(0o700)
    adapter = CliAdapter(CliAgentConfig(
        name="pi", cmd=[str(exe), "-p", "--mode", "text", *configured_model],
        prompt_mode="stdin", provider_default_model=True, parse="text",
        resume_argv=["--session", "{session_id}", *resume_model],
    ))

    async def never(*args, **kwargs):
        raise AssertionError("A Grok resume model reached the process launcher.")

    monkeypatch.setattr("swarm.core.cli_adapter.create_subprocess_exec", never)
    result = await adapter.run("resume fixture", workdir=str(tmp_path), session_id="native-test")
    assert result.prompt_started is False
    assert result.error == MESSAGE


@pytest.mark.parametrize("existing", [[], ["--model", "local/old"]])
def test_explicit_pi_pin_and_readback_ignore_positional_model_flags(existing):
    from swarm.blueprints.common.cli_fusion_support import _configured_cli_model

    original = ["pi", "-p", "--mode", "text", *existing, "--", "--model", "positional/fake"]
    assert _configured_cli_model("pi", original) == ("local/old" if existing else None)
    selected = cli_catalog.apply_model({"cmd": original, "prompt_mode": "stdin"}, "pi", "local/selected")
    assert selected["cmd"] == [
        "pi", "-p", "--mode", "text", "--model", "local/selected", "--", "--model", "positional/fake",
    ]
    assert _configured_cli_model("pi", selected["cmd"]) == "local/selected"
