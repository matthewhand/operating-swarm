"""Exact API model override is distinct from the connection and never falls back."""
from types import SimpleNamespace
import copy
import pytest
from swarm.core import custom_api_model as custom

class Bp:
    def __init__(self, cfg):
        self._config=cfg
        self.llm_profile_name="original"
        self.agent_model_resolution={}

@pytest.fixture
def operator():
    return SimpleNamespace(pk=1,is_active=True,is_authenticated=True,is_staff=True,
        get_username=lambda:"owner",username="owner")

@pytest.fixture(autouse=True)
def no_companies(monkeypatch):
    monkeypatch.setattr(custom,"validate_company_scope",lambda *args:None)

def config():
    return {"llm":{
      "primary":{"provider":"litellm","base_url":"http://127.0.0.1:18290/v1",
        "api_key":"fixture-key","model":"orchestration","model_ids":["orchestration","hidden-precise"],"hidden_model_ids":["hidden-precise"]},
      "other":{"provider":"litellm","base_url":"http://127.0.0.1:18291/v1","api_key":"other-key","model":"delegation"}}}

def apply(bp,user,model="hidden-precise",profile="primary",**extra):
    return custom.bind_custom_api_model(bp,"api_agent","chatbot",{"model":profile,"custom_model_id":model,**extra},user)

def test_hidden_allowed_exact_reuses_same_connection_and_not_mutate_original(operator):
    original=config()
    bp=Bp(original); prior=copy.deepcopy(original)
    result=apply(bp,operator)
    assert result.model_id=="hidden-precise" and result.profile_id=="primary"
    assert bp.llm_profile_name=="primary"
    from swarm.core.config_loader import get_resolved_llm_profile
    actual=get_resolved_llm_profile(bp._config,"primary")
    assert actual["model"]=="hidden-precise"
    assert actual["base_url"]=="http://127.0.0.1:18290/v1"
    assert actual["api_key"]=="fixture-key"
    assert original==prior
    assert bp._config["llm"]["other"]==prior["llm"]["other"]

@pytest.mark.parametrize("model",["unknown","primary/hidden-precise","grok-4.7","sk-secret"," hidden-precise","hidden-precise\n",""])
def test_unknown_denied_secret_or_malformed_never_falls_back(operator,model):
    bp=Bp(config()); prior=copy.deepcopy(bp._config)
    with pytest.raises(custom.CustomApiModelError):apply(bp,operator,model)
    assert bp._config==prior and bp.llm_profile_name=="original"

def test_disabled_or_other_provider_is_refused(operator):
    cfg=config();cfg["llm"]["primary"]["enabled"]=False
    bp=Bp(cfg)
    with pytest.raises(custom.CustomApiModelError):apply(bp,operator)
    assert bp.llm_profile_name=="original"
    with pytest.raises(custom.CustomApiModelError): apply(Bp(config()),operator,profile="missing")

def test_custom_unrestricted_connection_exact_slug_and_reset(operator):
    cfg=config(); cfg["llm"]["primary"].pop("model_ids")
    bp=Bp(cfg);apply(bp,operator,"custom-hidden-slug")
    assert bp._config["llm"]["primary"]["model"]=="custom-hidden-slug"
    fresh=Bp(cfg)
    assert custom.bind_custom_api_model(fresh,"api_agent","chatbot",{"model":"primary"},operator) is None
    assert fresh._config["llm"]["primary"]["model"]=="orchestration"

def test_not_available_for_nonoperator_or_foreign_route(operator):
    operator.is_staff=False
    with pytest.raises(custom.CustomApiModelError): apply(Bp(config()),operator)
    operator.is_staff=True
    with pytest.raises(custom.CustomApiModelError): apply(Bp(config()),operator,remote="wrong")
    with pytest.raises(custom.CustomApiModelError):
        custom.bind_custom_api_model(Bp(config()),"agy_agent","cli_agent",{"model":"primary","custom_model_id":"hidden-precise"},operator)

def test_real_chatbot_builds_exact_sdk_model(operator):
    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
    bp = ChatbotBlueprint(blueprint_id="chatbot", config=config())
    apply(bp, operator)
    instance = bp._get_model_instance(bp.llm_profile_name)
    assert instance.model == "hidden-precise"
    assert bp.llm_profile_name == "primary"


def test_operator_cannot_route_a_namespaced_grok_model_even_if_allowlisted(operator):
    cfg = config()
    cfg["llm"]["primary"]["model_ids"].append("proxy/grok-4")
    with pytest.raises(custom.CustomApiModelError, match="Grok/xAI"):
        apply(Bp(cfg), operator, "proxy/grok-4")
