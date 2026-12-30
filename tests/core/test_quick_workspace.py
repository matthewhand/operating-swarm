import pytest

from swarm.core.agent_folder import AgentFolderError
from swarm.core.quick_workspace import local_workspace_supported, validate_workspace, workspace_state


def test_validation_is_confined_to_browser_roots(tmp_path, monkeypatch):
    root = tmp_path / "allowed"
    root.mkdir()
    inside = root / "project"
    inside.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    escape = root / "escape"
    escape.symlink_to(outside, target_is_directory=True)
    monkeypatch.setenv("SWARM_FS_BROWSE_ROOTS", str(root))
    monkeypatch.delenv("ALLOW_UNRESTRICTED_WORKDIR", raising=False)

    assert validate_workspace(str(inside)) == str(inside.resolve())
    assert workspace_state(str(inside.resolve())) == {"state": "ready", "path": str(inside.resolve())}
    assert workspace_state(None) == {"state": "unknown"}
    assert workspace_state(str(root / "missing")) == {"state": "unavailable"}
    for path in ("project", "~another-user", str(outside), str(escape)):
        with pytest.raises(AgentFolderError):
            validate_workspace(path)


def test_only_matching_local_raw_routes_may_browse(monkeypatch):
    from swarm.views import blueprint_library_views

    monkeypatch.setattr(blueprint_library_views, "get_user_blueprint_library", lambda: {})
    raw = {"cmd": ["grok", "-p"], "acp_mode": "raw"}
    assert local_workspace_supported({"cli_agents": {"grok": raw}}, "grok_agent", "grok")
    assert not local_workspace_supported({"cli_agents": {"grok": raw}}, "agy_agent", "grok")
    for override in (
        {"acp_mode": "auto"},
        {"remote": {"host": "synthetic"}},
        {"cmd": ["ssh", "synthetic-host", "grok"]},
        {"cwd": "/different"},
        {"list_store_dir": "/different-store"},
    ):
        config = {"cli_agents": {"grok": {**raw, **override}}}
        assert not local_workspace_supported(config, "grok_agent", "grok")

def test_auto_is_only_safe_for_static_raw_only_seat(monkeypatch):
    from swarm.views import blueprint_library_views
    monkeypatch.setattr(blueprint_library_views, "get_user_blueprint_library", lambda: {})
    a = {"cli_agents": {"agy": {"cmd": ["agy", "-p"]}, "grok": {"cmd": ["grok", "-p"]}}}
    assert local_workspace_supported(a, "cli_agent", "agy")
    assert not local_workspace_supported(a, "custom-agy", "agy")
    assert not local_workspace_supported(a, "cli_agent", "grok")
    assert not local_workspace_supported(a, "cli_agent", "agy", mode_override="acp")
    a["cli_agents"]["agy"]["cmd"].append("--cwd=/different")
    assert not local_workspace_supported(a, "cli_agent", "agy")
