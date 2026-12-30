"""Workspace selection for locally executed, raw CLI seats."""
from pathlib import Path
from socket import gethostname
from typing import NamedTuple

from swarm.core.agent_folder import AgentFolderError, INVALID_FOLDER_CHARS_RE
from swarm.core.fs_browse import FsBrowseError, resolve_browse_path

SUPPORTED = frozenset({"agy", "grok"})


def raw_workspace_mode(cli, entry, override=None):
    """Auto is safe only for a statically raw-only provider."""
    from swarm.core.acp_launch import RAW_ONLY_CLIS
    mode = override or entry.get("acp_mode") or entry.get("cli_mode") or "auto"
    return mode == "raw" or (mode == "auto" and cli in RAW_ONLY_CLIS)


def local_workspace_supported(config, agent, cli, *, mode_override=None, handoff=False):
    """Fail closed when the actual execution route is not a local raw CLI."""
    if not handoff and agent not in ("cli_agent", cli, f"{cli}_agent"):
        return False
    entry = ((config or {}).get("cli_agents") or {}).get(cli)
    if cli not in (SUPPORTED | {"codex", "opencode"} if handoff else SUPPORTED) or not isinstance(entry, dict):
        return False
    if not raw_workspace_mode(cli, entry, mode_override):
        return False
    cmd = entry.get("cmd")
    if not isinstance(cmd, list) or not cmd or Path(str(cmd[0])).name != cli:
        return False
    if entry.get("list_store_dir") or entry.get("list_store") is not None or entry.get("list_argv") is not None:
        return False
    if entry.get("remote") or entry.get("cwd") not in (None, "", "{workdir}") or entry.get("consensus"):
        return False
    cwd_flags = {"--cwd", "--workdir", "--workspace", "--project", "--directory", "--cd", "-C"}
    if any(str(flag).split("=", 1)[0] in cwd_flags for flag in cmd[1:]):
        return False
    from swarm.views.blueprint_library_views import get_user_blueprint_library

    for row in get_user_blueprint_library().get("custom") or []:
        if isinstance(row, dict) and row.get("id") == agent and row.get("remote"):
            return False
    return True


def host_workspace_key():
    from hashlib import sha256

    return "quick_workspace_" + sha256(gethostname().encode()).hexdigest()[:16]


def validate_workspace(path):
    if not isinstance(path, str) or not path.strip() or len(path) > 4096:
        raise AgentFolderError("Enter an absolute working folder.")
    try:
        raw = path.strip()
        if INVALID_FOLDER_CHARS_RE.search(raw) or (raw.startswith("~") and raw != "~" and not raw.startswith(("~/", "~\\"))):
            raise ValueError
        expanded = Path(raw).expanduser()
        if not expanded.is_absolute():
            raise ValueError
        return str(resolve_browse_path(str(expanded)))
    except (AgentFolderError, FsBrowseError, OSError, RuntimeError, ValueError):
        pass
    raise AgentFolderError("That folder is unavailable or outside the permitted roots.")


def owned_record(user_key, agent, conversation):
    if not user_key or not conversation:
        return None
    from swarm.core import chat_store

    row = chat_store.load(user_key, agent, conversation_id=conversation, allow_shared_webhook=False)
    if not row or row.get("conversation_id") != conversation:
        return None
    return row


class QuickWorkspaceBinding(NamedTuple):
    folder: str | None
    host_folder: str | None
    cli: str
    cli_folder: str | None
    native_selection: bool
    session_id: str | None


def quick_workspace_binding(user_key, agent, conversation):
    """Read one owned record so the route, folder and native ID agree."""
    from swarm.core import chat_store

    row = owned_record(user_key, agent, conversation) or {}
    pins = chat_store.normalize_cli_session_workspaces(row.get("cli_session_workspaces"))
    if not any(key == "quick_workspace" or key.startswith("quick_workspace_") or key == "quick_native_selection"
               for key in pins):
        return None
    cli = row.get("active_cli") or ""
    return QuickWorkspaceBinding(
        pins.get("quick_workspace"),
        pins.get(host_workspace_key()),
        cli,
        pins.get(cli),
        "quick_native_selection" in pins,
        chat_store.normalize_cli_sessions(row.get("cli_sessions")).get(cli),
    )


def workspace_state(path, *, exact=True):
    if not path:
        return {"state": "unknown"}
    try:
        canonical = validate_workspace(path)
        if not exact or canonical == path:
            return {"state": "ready", "path": canonical}
    except AgentFolderError:
        pass
    return {"state": "unavailable"}


def current_workspace(user_key, agent, cli, conversation, config):
    """Read only the selected conversation's actual workspace."""
    from swarm.core import chat_store
    from swarm.core.cli_catalog import list_sessions_store_dir
    from swarm.core.cli_session_stores import provider_store_dir
    row = owned_record(user_key, agent, conversation) or {}
    workspaces = chat_store.normalize_cli_session_workspaces(row.get("cli_session_workspaces"))
    pinned = workspaces.get("quick_workspace")
    if pinned:
        return workspace_state(pinned) if workspaces.get(host_workspace_key()) == pinned else {"state": "unavailable"}
    sid = chat_store.normalize_cli_sessions(row.get("cli_sessions")).get(cli)
    if not sid:
        return {"state": "unknown"}
    root = list_sessions_store_dir(cli, config) or provider_store_dir(cli)
    return workspace_state(provider_workspace(cli, sid, root))


def provider_workspace(cli, sid, root):
    """Read path metadata for a single provider ID without reading its transcript."""
    from urllib.parse import unquote

    from swarm.core.cli_session_stores import _agy_cwd_from_summary, _grok_session_file, _symlinked_component
    from swarm.core.cli_sessions import sanitize_cli_session_id

    if not root or not sanitize_cli_session_id(sid):
        return None
    if cli == "agy":
        file = Path(root) / f"{sid}.db"
        summary = file.parent.parent / "conversation_summaries.db"
        if not file.is_file() or _symlinked_component(file) or _symlinked_component(summary):
            return None
        return _agy_cwd_from_summary(file, sid, exact=True)
    if cli == "opencode":
        import sqlite3
        from contextlib import closing
        from swarm.core.cli_session_stores import _opencode_db_path

        db = _opencode_db_path(root)
        if db is None or _symlinked_component(db):
            return None
        try:
            with closing(sqlite3.connect(db.absolute().as_uri() + "?mode=ro", uri=True)) as connection:
                try:
                    row = connection.execute("SELECT directory FROM session WHERE id = ?", (sid,)).fetchone()
                except sqlite3.OperationalError:
                    row = connection.execute("SELECT directory FROM session_v2 WHERE id = ?", (sid,)).fetchone()
                return row[0] if row and isinstance(row[0], str) else None
        except sqlite3.Error:
            return None
    if cli == "codex":
        from swarm.core.codex_native import _cwd_for_thread
        return _cwd_for_thread(Path(root), sid) or None
    if cli == "grok":
        file = _grok_session_file(root, sid, exact=True)
        if file:
            return unquote(file.parent.parent.name)
    return None


def history_workspaces(rows, cli, config):
    """Resolve path-only metadata for returned rows, without reading transcripts."""
    from time import monotonic

    from swarm.core.cli_catalog import list_sessions_store_dir
    from swarm.core.cli_session_stores import provider_store_dir

    root = list_sessions_store_dir(cli, config) or provider_store_dir(cli)
    deadline = monotonic() + 0.25
    for row in rows:
        if monotonic() >= deadline:
            break
        row["workspace"] = workspace_state(provider_workspace(cli, row.get("id"), root))
