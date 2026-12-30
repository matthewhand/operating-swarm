"""All web-owned CLI dispatches choose a workspace before launching a child."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from swarm.blueprints.agent_router.engines import RouterEnginesMixin
from swarm.blueprints.common import cli_fusion_support as support
from swarm.core import agent_settings, cli_sessions, team_roster_executor
from swarm.core.cli_adapter import CliAdapterError
from swarm.core.cli_run_registry import bind_run_owner, reset_run_owner


PY = sys.executable


class _Router(RouterEnginesMixin):
    def __init__(self, config, params):
        self._config = config
        self._params = params


@pytest.fixture
def workspace_env(tmp_path, monkeypatch):
    harness = tmp_path / "gemini"
    harness.symlink_to(sys.executable)
    monkeypatch.setitem(globals(), "PY", str(harness))
    root = tmp_path / "workspaces"
    server = tmp_path / "server"
    server.mkdir()
    monkeypatch.chdir(server)
    monkeypatch.setenv("SWARM_WORKSPACES_DIR", str(root))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "settings.json"))
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chats"))
    agent_settings.reset_agent_settings_cache()
    monkeypatch.delenv("ALLOW_UNRESTRICTED_WORKDIR", raising=False)
    monkeypatch.setattr(
        "swarm.views.blueprint_library_views.get_user_blueprint_library",
        lambda: {"custom": []},
    )
    monkeypatch.setattr("swarm.core.cli_remote.resolve_cli_remote", lambda *_a, **_k: None)
    yield root, server
    agent_settings.reset_agent_settings_cache()


def _config():
    return {
        "cli_agents": {
            "gemini": {
                "cmd": [
                    PY,
                    "-c",
                    "import json,pathlib; p=pathlib.Path.cwd(); "
                    "(p/'owned-result.txt').write_text('actual child'); "
                    "print(json.dumps({'cwd':str(p)}))",
                ],
                "prompt_mode": "none",
                "timeout": 10,
            }
        }
    }


async def _dispatch(route, *, params=None):
    config = _config()
    if route == "roster":
        return await team_roster_executor._run_cli_member("gemini", "hello", config=config)
    router = _Router(config, {"agent": "workspace-seat", **(params or {})})
    agent = SimpleNamespace(name="Workspace seat", cli="gemini", instructions="")
    return "".join(
        [
            chunk.get("content", "")
            async for chunk in router._run_cli_agent(agent, "hello")
        ]
    )


@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
@pytest.mark.parametrize("route", ["router", "roster"])
async def test_unset_folder_launches_actual_child_under_workspace_root_and_cleans_up(
    route, workspace_env
):
    root, server = workspace_env

    output = await _dispatch(route)

    cwd = Path(json.loads(output)["cwd"])
    assert cwd.is_relative_to(root)
    assert cwd != server
    assert not cwd.exists(), "only the automatically minted directory is reclaimed"
    assert not (server / "owned-result.txt").exists()


@pytest.mark.asyncio
@pytest.mark.parametrize("route", ["router", "roster"])
async def test_configured_member_folder_preserves_real_child_artifact(route, workspace_env, tmp_path):
    _root, server = workspace_env
    folder = tmp_path / "project"
    folder.mkdir()
    seat = "workspace-seat" if route == "router" else "gemini"
    agent_settings.update_settings(seat, {"folder": str(folder)})

    output = await _dispatch(route)

    assert json.loads(output)["cwd"] == str(folder)
    assert (folder / "owned-result.txt").read_text() == "actual child"
    assert not (server / "owned-result.txt").exists()


@pytest.mark.asyncio
async def test_roster_uses_member_folder_instead_of_outer_conversation_folder(workspace_env, tmp_path):
    root, _server = workspace_env
    member = tmp_path / "member"
    member.mkdir()
    agent_settings.update_settings("member-seat", {"folder": str(member)})
    agent_settings.update_settings("coordinator", {"folder": str(root / "wrong-owner")})
    token = bind_run_owner({"agent_id": "member-seat", "user_key": "u1", "conversation_id": "c1"})
    try:
        output = await _dispatch("roster")
    finally:
        reset_run_owner(token)

    assert json.loads(output)["cwd"] == str(member)
    assert (member / "owned-result.txt").is_file()


@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
async def test_request_workdir_is_confined_and_kept(workspace_env):
    root, _server = workspace_env

    output = await _dispatch("router", params={"workdir": "project"})

    assert json.loads(output)["cwd"] == str(root / "project")
    assert (root / "project" / "owned-result.txt").is_file()


@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
@pytest.mark.parametrize("field", ["workdir", "cwd"])
async def test_escape_refuses_launch_instead_of_falling_back_to_server(field, workspace_env):
    _root, server = workspace_env

    output = await _dispatch("router", params={field: str(server)})

    assert "outside" in output.lower() or "escape" in output.lower()
    assert not (server / "owned-result.txt").exists()


@pytest.mark.asyncio
@pytest.mark.parametrize("route", ["router", "roster"])
async def test_invalid_configured_folder_never_launches(route, workspace_env, tmp_path):
    root, server = workspace_env
    seat = "workspace-seat" if route == "router" else "gemini"
    agent_settings.update_settings(seat, {"folder": str(tmp_path / "missing")})

    if route == "roster":
        with pytest.raises(ValueError, match="does not exist"):
            await _dispatch(route)
    else:
        assert "does not exist" in await _dispatch(route)

    assert not list(root.glob("run-*")), "invalid Folder must not mint a fallback workspace"
    assert not (server / "owned-result.txt").exists()


@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
async def test_catalog_fallback_chooses_workspace_for_actual_child(workspace_env, monkeypatch):
    root, server = workspace_env
    monkeypatch.setattr(RouterEnginesMixin, "_skip_host_cli", staticmethod(lambda: False))
    monkeypatch.setattr("swarm.core.cli_catalog.installed_catalog_clis", lambda: ["gemini"])
    monkeypatch.setattr("swarm.core.cli_catalog.catalog_entry", lambda _name: _config()["cli_agents"]["gemini"])
    router = _Router({}, {"agent": "fallback-seat"})
    chunks = [chunk async for chunk in router._run_cli_fallback(SimpleNamespace(name="Fallback"), "hello")]

    cwd = Path(json.loads(chunks[0]["content"])["cwd"])
    assert cwd.is_relative_to(root)
    assert not cwd.exists()
    assert not (server / "owned-result.txt").exists()


@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
@pytest.mark.parametrize("route", ["router", "roster"])
@pytest.mark.parametrize("outcome", ["failure", "cancel"])
async def test_auto_workspace_cleaned_after_dispatch_failure_or_cancellation(
    route, outcome, workspace_env, monkeypatch
):
    root, _server = workspace_env
    seen = []

    async def fail(_self, _prompt, **kwargs):
        cwd = Path(kwargs["workdir"])
        assert cwd.is_relative_to(root)
        assert cwd.is_dir()
        seen.append(cwd)
        if outcome == "cancel":
            raise asyncio.CancelledError()
        raise CliAdapterError("controlled dispatch failure")

    monkeypatch.setattr("swarm.core.cli_adapter.CliAdapter.run", fail)
    if outcome == "cancel":
        with pytest.raises(asyncio.CancelledError):
            await _dispatch(route)
    elif route == "roster":
        with pytest.raises(CliAdapterError, match="controlled dispatch failure"):
            await _dispatch(route)
    else:
        assert "controlled dispatch failure" in await _dispatch(route)
    assert len(seen) == 1
    assert not seen[0].exists()


def test_shared_workspace_scope_never_deletes_explicit_folder_on_error(workspace_env, tmp_path):
    _root, server = workspace_env
    folder = tmp_path / "persistent"
    folder.mkdir()
    with pytest.raises(RuntimeError, match="controlled"), support.cli_turn_workdir("seat", {"folder": str(folder)}) as cwd:
        assert Path(cwd) != server
        Path(cwd, "keep.txt").write_text("kept")
        raise RuntimeError("controlled")
    assert (folder / "keep.txt").read_text() == "kept"


@pytest.mark.parametrize("scoped,same_folder,expected", [(True, False, None), (True, True, "stored"), (False, False, "stored")])
def test_delegated_resume_respects_the_harness_workspace_scope(
    scoped, same_folder, expected, workspace_env, tmp_path
):
    _root, server = workspace_env
    selected = server if same_folder else tmp_path
    owner = {"user_key": "u1", "agent_id": "coordinator", "conversation_id": "thread"}
    cli_sessions.put_cli_session("u1", "coordinator", "gemini", "stored", conversation_id="thread", workdir=str(server))
    adapter = SimpleNamespace(can_resume=lambda: True, session_policy=lambda: {"session_workspace_scoped": scoped})

    resume = team_roster_executor._delegated_resume_id("gemini", adapter, owner, workdir=str(selected))

    assert resume == expected
    assert cli_sessions.get_cli_session("u1", "coordinator", "gemini", conversation_id="thread") == "stored"
    assert server.is_dir(), "refusing to replay must not delete another project's files"
