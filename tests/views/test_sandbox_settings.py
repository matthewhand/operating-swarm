"""REQ-860 / #227 — Sandboxes settings: providers, honesty, persistence."""

import pytest
from django.urls import reverse
from rest_framework.test import APIClient

from swarm.core.sandbox import SandboxManager
from swarm.core.sandbox.disabled_sandbox import DisabledSandbox
from swarm.core.sandbox.local_sandbox import LocalSubprocessSandbox

pytestmark = pytest.mark.django_db


@pytest.fixture(autouse=True)
def _restore_app_config():
    """persist_sandbox_settings() refreshes the global AppConfig.config.

    Snapshot and restore it around every test so these view tests (which
    point the persist path at tmp configs) cannot poison later suites.
    """
    try:
        from django.apps import apps

        app = apps.get_app_config("swarm") if apps.ready else None
    except Exception:
        app = None
    saved = getattr(app, "config", None)
    yield
    if app is not None:
        app.config = saved


# --- provider → backend selection ------------------------------------------


@pytest.mark.parametrize(
    ("raw", "expected_cls"),
    [
        ({"backend_type": "none"}, DisabledSandbox),
        ({"provider": "none"}, DisabledSandbox),
        ({"backend_type": "mock"}, __import__("swarm.core.sandbox", fromlist=["MockSandbox"]).MockSandbox),
        ({"backend_type": "local"}, LocalSubprocessSandbox),
        ({"backend_type": "bare_metal"}, LocalSubprocessSandbox),  # alias
        ({"provider": "bare_metal"}, LocalSubprocessSandbox),
        # A retired / unknown provider degrades to disabled, never to the host.
        ({"backend_type": "retired_cloud"}, DisabledSandbox),
        ({"provider": "retired_cloud"}, DisabledSandbox),
        ({}, LocalSubprocessSandbox),  # legacy default
    ],
)
def test_provider_selection(raw, expected_cls):
    manager = SandboxManager.from_config(raw)
    assert isinstance(manager.backend, expected_cls)


def test_disabled_backend_is_honest():
    manager = SandboxManager.from_config({"backend_type": "none"})
    result = manager.execute_python("print('hi')")
    assert result.success is False
    assert "disabled" in (result.stderr or "").lower()
    assert result.exit_code != 0


def test_retired_provider_in_settings_disables_tools():
    manager = SandboxManager.from_settings(
        {"settings": {"sandbox": {"provider": "retired_cloud", "enable_sandbox_tools": True}}}
    )
    assert isinstance(manager.backend, DisabledSandbox)
    assert manager.tools_enabled() is False
    result = manager.execute_python("print('hi')")
    assert result.success is False


# --- make_agent attachment gating ------------------------------------------


def _make_agent_config(settings_block):
    return {"llm": {}, "settings": settings_block}


def _bare_blueprint(settings_block, monkeypatch):
    """Bare BlueprintBase whose Agent() constructor is captured hermetically."""
    import agents

    captured = {}

    class FakeAgent:
        def __init__(self, **kwargs):
            captured.update(kwargs)

    # make_agent does `from agents import Agent` at call time — patch the
    # attribute on the source module so the local import sees the fake.
    monkeypatch.setattr(agents, "Agent", FakeAgent)
    import swarm.core.blueprint_base as bb

    class _ConcreteBP(bb.BlueprintBase):
        async def run(self, *a, **k):  # pragma: no cover — never invoked
            yield {}

    bp = _ConcreteBP.__new__(_ConcreteBP)
    bp._config = _make_agent_config(settings_block)
    bp._resolve_llm_profile = lambda *a, **k: "stub-profile"
    bp._get_model_instance = lambda profile=None: object()
    bp._get_memory_instance = lambda *a, **k: None
    return bp, captured


def test_make_agent_none_provider_attaches_no_sandbox_tools(monkeypatch):
    bp, captured = _bare_blueprint(
        {"sandbox": {"provider": "none"}, "enable_sandbox_tools": True}, monkeypatch
    )
    bp.make_agent(name="t", instructions="i", tools=[])
    assert "sandbox_run_python" not in str(captured.get("tools", []))


def test_make_agent_bare_metal_provider_attaches_tools(monkeypatch):
    bp, captured = _bare_blueprint(
        {"sandbox": {"provider": "bare_metal", "enable_sandbox_tools": True, "dangerous_confirmed": True}},
        monkeypatch,
    )
    bp.make_agent(name="t", instructions="i", tools=[])
    assert "sandbox_run_python" in str(captured.get("tools", []))


def test_make_agent_retired_provider_attaches_no_tools(monkeypatch):
    bp, captured = _bare_blueprint(
        {"sandbox": {"provider": "retired_cloud", "enable_sandbox_tools": True}}, monkeypatch
    )
    bp.make_agent(name="t", instructions="i", tools=[])
    assert "sandbox_run_python" not in str(captured.get("tools", []))


# --- settings view ----------------------------------------------------------


def test_settings_get_defaults():
    client = APIClient()
    url = reverse("sandbox-settings")
    response = client.get(url)
    assert response.status_code == 200
    body = response.json()
    assert body["provider"] == "none"
    assert [p["id"] for p in body["providers"]] == ["none", "bare_metal"]
    assert body["providers"][1]["dangerous"] is True


def test_settings_put_bare_metal_requires_confirm(tmp_path, monkeypatch):
    from swarm.views.sandbox_settings_api import persist_sandbox_settings

    cfg = tmp_path / "swarm_config.json"
    cfg.write_text('{"llm": {}, "settings": {}}', encoding="utf-8")
    with pytest.raises(ValueError, match="dangerous"):
        persist_sandbox_settings(provider="bare_metal", config_path=str(cfg))
    block, _ = persist_sandbox_settings(
        provider="bare_metal", confirm_dangerous=True, config_path=str(cfg)
    )
    assert block["provider"] == "bare_metal"
    assert block["dangerous_confirmed"] is True
    assert block["enable_sandbox_tools"] is True
    assert block["inherit_env"] is True
    # Switching away clears the confirmation.
    block2, _ = persist_sandbox_settings(provider="none", config_path=str(cfg))
    assert block2["dangerous_confirmed"] is False


def test_settings_put_rejects_unknown_provider(tmp_path):
    from swarm.views.sandbox_settings_api import persist_sandbox_settings

    cfg = tmp_path / "swarm_config.json"
    cfg.write_text('{"llm": {}, "settings": {}}', encoding="utf-8")
    with pytest.raises(ValueError, match="Unknown sandbox provider"):
        persist_sandbox_settings(provider="chaos", config_path=str(cfg))


def test_settings_put_round_trip(tmp_path):
    import json

    from swarm.views.sandbox_settings_api import persist_sandbox_settings

    cfg = tmp_path / "swarm_config.json"
    cfg.write_text('{"llm": {}, "settings": {}}', encoding="utf-8")
    block, _ = persist_sandbox_settings(
        provider="bare_metal",
        confirm_dangerous=True,
        enable_sandbox_tools=True,
        timeout_seconds=45,
        config_path=str(cfg),
    )
    assert block["provider"] == "bare_metal"
    on_disk = json.loads(cfg.read_text(encoding="utf-8"))
    saved = on_disk["settings"]["sandbox"]
    assert saved["provider"] == "bare_metal"
    assert saved["timeout_seconds"] == 45


def test_persisted_retired_provider_reads_as_none_and_is_dropped_on_save(tmp_path):
    import json

    from swarm.views.sandbox_settings_api import persist_sandbox_settings, sandbox_settings_block

    cfg = tmp_path / "swarm_config.json"
    cfg.write_text(
        json.dumps(
            {
                "llm": {},
                "settings": {
                    "sandbox": {
                        "provider": "retired_cloud",
                        "enable_sandbox_tools": True,
                        "retired_cloud_api_key_env": "RETIRED_KEY",
                        "retired_cloud_api_url": "https://cloud.example.invalid/api",
                        "other_api_url": "preserve-me",
                        "auto_stop_interval": 15,
                        "sync_workspace": True,
                    }
                },
            }
        ),
        encoding="utf-8",
    )
    block = sandbox_settings_block(json.loads(cfg.read_text(encoding="utf-8")))
    assert block["provider"] == "none"
    assert block["enable_sandbox_tools"] is False
    assert not any("retired" in k for k in block)

    saved, _ = persist_sandbox_settings(timeout_seconds=20, config_path=str(cfg))
    assert saved["provider"] == "none"
    on_disk = json.loads(cfg.read_text(encoding="utf-8"))["settings"]["sandbox"]
    assert on_disk["provider"] == "none"
    assert "retired_cloud_api_key_env" not in on_disk
    assert "retired_cloud_api_url" not in on_disk
    assert on_disk["other_api_url"] == "preserve-me"
    assert "auto_stop_interval" not in on_disk
    assert "sync_workspace" not in on_disk


def test_settings_put_retired_provider_is_rejected(tmp_path):
    from swarm.views.sandbox_settings_api import persist_sandbox_settings

    cfg = tmp_path / "swarm_config.json"
    cfg.write_text('{"llm": {}, "settings": {}}', encoding="utf-8")
    with pytest.raises(ValueError, match="Unknown sandbox provider"):
        persist_sandbox_settings(provider="retired_cloud", config_path=str(cfg))


# --- test-probe endpoint -----------------------------------------------------


def test_probe_none_is_disabled_note():
    from swarm.views.sandbox_settings_api import probe_sandbox_provider

    result = probe_sandbox_provider("none")
    assert result["ok"] is True
    assert "disabled" in result["detail"].lower()


def test_probe_bare_metal_executes_python():
    from swarm.views.sandbox_settings_api import probe_sandbox_provider

    result = probe_sandbox_provider("bare_metal")
    assert result["ok"] is True
    assert "ok" in result["detail"]


def test_probe_retired_provider_is_unknown():
    from swarm.views.sandbox_settings_api import probe_sandbox_provider

    result = probe_sandbox_provider("retired_cloud")
    assert result["ok"] is False
    assert "unknown" in result["detail"].lower()


def test_view_put_and_test_round_trip(tmp_path, monkeypatch):
    from django.test import override_settings

    from swarm.core import remotes as remotes_core

    monkeypatch.setattr(remotes_core, "resolve_config_path", lambda explicit=None: tmp_path / "cfg.json")
    client = APIClient()
    url = reverse("sandbox-settings")
    response = client.put(
        url,
        {"provider": "bare_metal", "confirm_dangerous": True, "enable_sandbox_tools": True},
        format="json",
    )
    assert response.status_code == 200, response.content
    assert response.json()["provider"] == "bare_metal"
    probe = client.post(reverse("sandbox-settings-test"), {"provider": "bare_metal"}, format="json")
    assert probe.status_code == 200
    assert probe.json()["ok"] is True


def test_unknown_direct_backend_is_disabled():
    from swarm.core.sandbox import SandboxConfig

    manager = SandboxManager(SandboxConfig(backend_type="retired_cloud"))
    assert isinstance(manager.backend, DisabledSandbox)
    assert not manager.tools_enabled()


@pytest.mark.parametrize("name", ["local", "docker", "e2b", "none"])
def test_disabled_settings_cannot_attach_tools(name, monkeypatch):
    from swarm.core.sandbox.opt_in import effective_sandbox_config
    from swarm.views.sandbox_settings_api import sandbox_settings_block

    settings = {"sandbox": {"provider": name, "enable_sandbox_tools": True}}
    cfg = _make_agent_config(settings)
    assert not sandbox_settings_block(cfg)["enable_sandbox_tools"]
    assert effective_sandbox_config(cfg, {}) is None
    assert not SandboxManager.from_settings(cfg).tools_enabled()
    bp, captured = _bare_blueprint(settings, monkeypatch)
    bp.make_agent(name="t", instructions="i", tools=[])
    assert "sandbox_run_python" not in str(captured.get("tools", []))


def test_save_returns_choices_and_requires_boolean_confirmation(tmp_path, monkeypatch):
    path = tmp_path / "test.json"
    path.write_text("{}")
    monkeypatch.setattr("swarm.core.remotes.load_raw_config", lambda *_: ({}, path))
    client = APIClient()
    url = reverse("sandbox-settings")
    choices = client.get(url).json()["providers"]
    saved = client.put(url, {"provider": "none"}, format="json")
    assert saved.status_code == 200
    assert saved.json()["providers"] == choices
    invalid = client.put(url, {"provider": "bare_metal", "confirm_dangerous": "false"}, format="json")
    assert invalid.status_code == 400


def test_shared_login_cannot_change_or_probe_the_host(django_user_model, monkeypatch):
    from swarm.middleware import PREVIEW_USERNAME
    from swarm.views import sandbox_settings_api as api

    def unexpected(*args, **kwargs):
        pytest.fail("Shared account reached a host operation")

    monkeypatch.setattr(api, "persist_sandbox_settings", unexpected)
    monkeypatch.setattr(api, "probe_sandbox_provider", unexpected)
    client = APIClient()
    client.force_authenticate(user=django_user_model(username=PREVIEW_USERNAME))
    url = reverse("sandbox-settings")
    assert client.get(url).json()["read_only"] is True
    for save in (client.put, client.post):
        assert save(url, {"provider": "none"}, format="json").status_code == 403
    assert client.post(reverse("sandbox-settings-test"), {}, format="json").status_code == 403

@pytest.mark.parametrize("provider", ["docker", "e2b"])
@pytest.mark.parametrize("key", ["provider", "backend_type"])
def test_unimplemented_provider_never_runs_local_even_if_fallback_requested(tmp_path, provider, key):
    manager=SandboxManager.from_config({key:provider,"work_dir":str(tmp_path),
                                        "fallback_to_mock":True,"dangerous_confirmed":True})
    marker=tmp_path/"marker.txt"
    python=manager.execute_python("from pathlib import Path; Path('marker.txt').write_text('unsafe fallback')")
    bash=manager.execute_bash("printf broken > marker.txt")
    assert not python.success and not bash.success
    assert not marker.exists()
    assert python.error=="sandbox_provider_unavailable"
    assert provider.upper() in python.stderr.upper()
    assert not manager.backend.is_available()
    assert not manager.tools_enabled()
    assert manager.as_function_tools()==[]
    marker.write_text("fixture")
    assert manager.read_file("marker.txt").startswith("[Read Error:")
    assert not manager.write_file("marker.txt","overwrite")
    assert marker.read_text()=="fixture"


@pytest.mark.parametrize("provider", ["docker", "e2b"])
def test_explicit_blueprint_named_sandbox_never_substitutes_local(provider, monkeypatch):
    bp,captured=_bare_blueprint({},monkeypatch)
    bp.make_agent(name="t", instructions="i", tools=[], sandbox=provider)
    assert "sandbox_run_python" not in str(captured.get("tools", []))


@pytest.mark.parametrize("provider", ["docker", "e2b"])
def test_unavailable_saved_provider_has_actionable_status_and_probe_never_succeeds(provider, monkeypatch):
    from swarm.views import sandbox_settings_api as api
    conf={"settings":{"sandbox":{"provider":provider,"enable_sandbox_tools":True,"api_key":"fixture-secret"}}}
    monkeypatch.setattr(api,"_loaded_config",lambda:conf)
    block=api.sandbox_settings_block()
    assert block["provider"]=="none" and not block["enable_sandbox_tools"]
    assert block["unavailable_provider"]["id"]==provider
    assert "fixture-secret" not in repr(block)
    manager=SandboxManager.from_settings(conf)
    assert not manager.backend.is_available()
    assert manager.execute_python("print('not run')").error=="sandbox_provider_unavailable"
    probe=api.probe_sandbox_provider()
    assert probe["provider"]==provider and not probe["ok"]
    assert probe["classification"]=="sandbox_provider_unavailable"
    assert api.probe_sandbox_provider("none")["ok"]


def test_explicit_local_and_legacy_true_remain_actual_host_execution_in_disposable_directory(tmp_path):
    from swarm.core.sandbox.manager import SandboxManager
    local=SandboxManager.from_config({"provider":"local","work_dir":str(tmp_path)})
    result=local.execute_python("from pathlib import Path; Path('local.txt').write_text('local applies')")
    assert result.success and (tmp_path/"local.txt").read_text()=="local applies"
    assert SandboxManager.from_option(True).tools_enabled()
    assert not SandboxManager.from_option(["unexpected"]).tools_enabled()
    assert not SandboxManager.from_option("not-a-provider").tools_enabled()


@pytest.mark.parametrize("param", ["docker", {"backend_type":"e2b"}, {"provider":"bare_metal","timeout_seconds":"wrong"}])
def test_invalid_explicit_agent_sandbox_does_not_inherit_global_bare_metal(param,monkeypatch):
    bp,captured=_bare_blueprint({"sandbox":{"provider":"bare_metal","dangerous_confirmed":True}},monkeypatch)
    bp._params={"sandbox":param}
    bp.make_agent(name="t",instructions="i",tools=[])
    assert "sandbox_run_python" not in str(captured.get("tools",[]))


@pytest.mark.parametrize("provider", ["docker", "e2b"])
def test_unavailable_persist_rejects_unrelated_save_until_explicit_supported_choice(tmp_path,provider):
    import json
    from swarm.views.sandbox_settings_api import persist_sandbox_settings
    cfg=tmp_path/"swarm_config.json"
    cfg.write_text(json.dumps({"settings":{"sandbox":{"backend_type":provider,"enable_sandbox_tools":True}}}))
    original=cfg.read_bytes()
    with pytest.raises(ValueError,match="explicitly"):
        persist_sandbox_settings(timeout_seconds=45,config_path=str(cfg))
    with pytest.raises(ValueError,match="not available"):
        persist_sandbox_settings(provider=provider,config_path=str(cfg))
    assert cfg.read_bytes()==original
    saved,_=persist_sandbox_settings(provider="none",config_path=str(cfg))
    assert saved["provider"]=="none" and not saved["enable_sandbox_tools"]
