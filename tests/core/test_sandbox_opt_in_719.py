"""#719 — optional per-agent sandbox tools: opt-in, degrade, tools.

Contracts:
- ``normalize_sandbox_param`` validates the per-agent ``sandbox`` param:
  provider allow-list.
- ``make_agent`` honours the per-agent opt-in from ``self._params``: a
  ``sandbox`` param wins over an absent/``none`` settings block (opt-in),
  and ``{"provider": "none"}`` opts *out* even when settings enable tools.
- The tool surface degrades honestly: a disabled backend (including one
  selected by a retired provider) returns an explicit message, never a
  raised exception, and never runs on the host.
- Toolset completeness: upload/download round-trip through the manager.
"""

import pytest
from django.urls import reverse
from rest_framework.test import APIClient

from swarm.core.sandbox.manager import SandboxManager
from swarm.core.sandbox.opt_in import normalize_sandbox_param

pytestmark = pytest.mark.django_db


# --- param validation --------------------------------------------------------


def test_normalize_accepts_bare_metal_opt_in():
    out = normalize_sandbox_param({"provider": "bare_metal"})
    assert out == {"provider": "bare_metal"}


def test_normalize_accepts_timeout_and_drops_retired_options():
    out = normalize_sandbox_param(
        {"provider": "bare_metal", "timeout_seconds": 45, "retired_cloud_api_url": "https://x.invalid"}
    )
    assert out == {"provider": "bare_metal", "timeout_seconds": 45}


def test_normalize_rejects_unknown_provider():
    with pytest.raises(ValueError, match="provider"):
        normalize_sandbox_param({"provider": "hyperion"})


def test_normalize_rejects_retired_provider():
    with pytest.raises(ValueError, match="provider"):
        normalize_sandbox_param({"provider": "retired_cloud"})


def test_normalize_rejects_non_dict():
    with pytest.raises(ValueError):
        normalize_sandbox_param("bare_metal")  # type: ignore[arg-type]


# --- make_agent per-agent opt-in ---------------------------------------------


def _bare_blueprint(settings_block, monkeypatch):
    from tests.views.test_sandbox_settings import _bare_blueprint as factory

    return factory(settings_block, monkeypatch)


def test_params_opt_in_attaches_tools_when_settings_none(monkeypatch):
    bp, captured = _bare_blueprint({"sandbox": {"provider": "none"}}, monkeypatch)
    bp._params = {"sandbox": {"provider": "bare_metal"}}
    bp.make_agent(name="t", instructions="i", tools=[])
    assert "sandbox_run_python" in str(captured.get("tools", []))


def test_params_opt_out_beats_settings_enabled(monkeypatch):
    bp, captured = _bare_blueprint(
        {"sandbox": {"provider": "bare_metal", "enable_sandbox_tools": True}}, monkeypatch
    )
    bp._params = {"sandbox": {"provider": "none"}}
    bp.make_agent(name="t", instructions="i", tools=[])
    assert "sandbox_run_python" not in str(captured.get("tools", []))


def test_params_retired_provider_disables_tools_even_when_settings_enabled(monkeypatch):
    bp, captured = _bare_blueprint(
        {"sandbox": {"provider": "bare_metal", "enable_sandbox_tools": True}}, monkeypatch
    )
    bp._params = {"sandbox": {"provider": "retired_cloud"}}
    bp.make_agent(name="t", instructions="i", tools=[])
    assert "sandbox_run_python" not in str(captured.get("tools", []))


def test_params_invalid_sandbox_is_ignored_not_fatal(monkeypatch):
    bp, captured = _bare_blueprint({"sandbox": {"provider": "none"}}, monkeypatch)
    bp._params = {"sandbox": {"provider": "sk-live-xyz"}}
    bp.make_agent(name="t", instructions="i", tools=[])
    assert "sandbox_run_python" not in str(captured.get("tools", []))


# --- honest degrade + toolset completeness ------------------------------------


def test_retired_provider_tools_degrade_to_explicit_message():
    from swarm.core.sandbox.disabled_sandbox import DisabledSandbox

    manager = SandboxManager.from_config({"provider": "retired_cloud"})
    assert isinstance(manager.backend, DisabledSandbox)
    tools = manager.get_raw_tools()
    out = tools["sandbox_run_python"]("print('hi')")
    assert isinstance(out, str)
    out2 = tools["sandbox_run_bash"]("echo marker-should-not-run")
    assert isinstance(out2, str)
    assert "marker-should-not-run" not in out2


def test_upload_download_tools_round_trip(tmp_path):
    import base64

    manager = SandboxManager.from_config({"backend_type": "local", "work_dir": str(tmp_path)})
    tools = manager.get_raw_tools()
    assert "sandbox_upload_file" in tools
    assert "sandbox_download_file" in tools
    payload = base64.b64encode(b"hi from swarm").decode("ascii")
    ok = tools["sandbox_upload_file"]("notes/hello.txt", payload)
    assert ok.lower().startswith("uploaded")
    got = tools["sandbox_download_file"]("notes/hello.txt")
    assert "hi from swarm" in base64.b64decode(got).decode("utf-8")
    missing = tools["sandbox_download_file"]("nope/missing.txt")
    assert "error" in missing.lower()


def test_retired_provider_upload_degrades():
    import base64

    manager = SandboxManager.from_config({"provider": "retired_cloud"})
    tools = manager.get_raw_tools()
    up = tools["sandbox_upload_file"]("a.txt", base64.b64encode(b"x").decode())
    assert not up.lower().startswith("uploaded")


# --- persistence surface -------------------------------------------------------


def test_custom_blueprint_patch_persists_sandbox_param():
    from swarm.views.api_views import _custom_blueprints_registry

    if not _custom_blueprints_registry:
        pytest.skip("no custom seats in test registry")
    seat_id = _custom_blueprints_registry[0]["id"]
    client = APIClient()
    url = reverse("custom-blueprint-detail", kwargs={"blueprint_id": seat_id})
    response = client.patch(url, {"sandbox": {"provider": "bare_metal"}}, format="json")
    assert response.status_code == 200
    assert response.json()["sandbox"] == {"provider": "bare_metal"}
    bad = client.patch(url, {"sandbox": {"provider": "retired_cloud"}}, format="json")
    assert bad.status_code == 400


@pytest.mark.parametrize("change", [{"provider": "bare_metal"}, {"_clear": True}])
def test_shared_login_cannot_change_agent_sandbox(change, monkeypatch):
    from django.contrib.auth import get_user_model

    from swarm.middleware import PREVIEW_USERNAME
    from swarm.views import api_views

    item = {"id": "seat", "name": "Original", "sandbox": {"provider": "none"}}
    monkeypatch.setattr(api_views.CustomBlueprintDetailView, "_load", lambda *_: ({}, [item], item))
    monkeypatch.setattr(api_views, "save_user_blueprint_library", lambda *_: pytest.fail("unexpected save"))
    client = APIClient()
    client.force_authenticate(user=get_user_model()(username=PREVIEW_USERNAME))
    url = reverse("custom-blueprint-detail", kwargs={"blueprint_id": "seat"})
    response = client.patch(url, {"name": "Changed", "sandbox": change}, format="json")
    assert response.status_code == 403
    assert item == {"id": "seat", "name": "Original", "sandbox": {"provider": "none"}}
