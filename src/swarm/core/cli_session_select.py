"""REQ-104 — list and switch CLI-provider sessions (design A).

Selecting a provider session **mints a new Django/chat-store conversation**
bound to that CLI id. The previous swarm thread is not deleted (orphan +
optional prior-history pill). Compressions stay on the old conversation.

Listing prefers each CLI's own list argv or session store (Grok / agy /
OpenCode first). Django Select/New is not the SoT for CLI resume. CLIs
without a verified list degrade to paste-id + swarm-touch recents. Never
invent rows. Ids are scrubbed like REQ-52 (no secrets).
"""

from __future__ import annotations

import json
import logging
import os
import re
import subprocess
import uuid
from datetime import UTC, datetime, timezone
from pathlib import Path
from typing import Any, Callable

from filelock import FileLock

from swarm.core import chat_store, cli_catalog
from swarm.core.cli_session_stores import list_store_sessions
from swarm.core.cli_sessions import (
    get_cli_session,
    put_cli_session,
    sanitize_cli_session_id,
    session_notice_text,
)
from swarm.core.git_identity import GitIdentity, read_git_identity
from swarm.core.model_text import strip_terminal_sequences

logger = logging.getLogger(__name__)

PRIOR_HISTORY_KIND = "prior_history"
PRIOR_HISTORY_LABEL = "Prior history"
RECENT_LIMIT = cli_catalog.RECENT_SESSION_LIMIT
LIST_TIMEOUT = cli_catalog.LIST_SESSIONS_TIMEOUT
INDEX_SCHEMA = 1

RunList = Callable[[list[str], float], tuple[int | None, str, str]]


def switch_notice_text(cli_name: str, session_id: str | None, *, start_new: bool) -> str:
    """Honest status. Never claims restore."""
    if start_new or not session_id:
        return session_notice_text(cli_name, resumed=False)
    return f"Switched to {cli_name} session {session_id}."


def mint_cli_conversation_id(agent_id: str) -> str:
    """Filesystem-safe conversation id for a newly bound CLI session."""
    agent = chat_store.normalize_agent_id(agent_id)
    suffix = uuid.uuid4().hex[:16]
    return f"cli-{agent}-{suffix}"[:128]


def _iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _index_path(user_key: str, *, base_dir: Path | None = None) -> Path | None:
    uk = chat_store.normalize_agent_id(user_key) if user_key else ""
    if not uk:
        return None
    return chat_store.store_dir(base_dir=base_dir) / "cli_session_index" / f"{uk}.json"


def _read_index(user_key: str, *, base_dir: Path | None = None) -> dict[str, Any]:
    path = _index_path(user_key, base_dir=base_dir)
    if path is None or not path.is_file():
        return {"schema": INDEX_SCHEMA, "by_agent": {}}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {"schema": INDEX_SCHEMA, "by_agent": {}}
    if not isinstance(data, dict):
        return {"schema": INDEX_SCHEMA, "by_agent": {}}
    agents = data.get("by_agent")
    if not isinstance(agents, dict):
        agents = {}
    selected = data.get("selected_conversations")
    return {
        "schema": INDEX_SCHEMA,
        "by_agent": agents,
        "selected_conversations": selected if isinstance(selected, dict) else {},
    }


def _write_index(user_key: str, data: dict[str, Any], *, base_dir: Path | None = None) -> None:
    path = _index_path(user_key, base_dir=base_dir)
    if path is None:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    tmp.replace(path)


def selected_cli_conversation_id(
    user_key: str, agent_id: str, *, base_dir: Path | None = None
) -> str:
    """Return this project's explicit native-session selection, when recorded."""
    selected = _read_index(user_key, base_dir=base_dir).get("selected_conversations")
    if not isinstance(selected, dict):
        return ""
    cid = selected.get(chat_store.normalize_agent_id(agent_id))
    return cid if isinstance(cid, str) else ""


def remember_recent_session(
    user_key: str,
    agent_id: str,
    cli_name: str,
    session_id: str,
    *,
    title: str = "",
    snippet: str = "",
    updated_at: str = "",
    conversation_id: str = "",
    base_dir: Path | None = None,
) -> None:
    """Record recency and an explicit project selection when supplied."""
    sid = sanitize_cli_session_id(session_id)
    path = _index_path(user_key, base_dir=base_dir)
    if not sid or path is None:
        return
    agent = chat_store.normalize_agent_id(agent_id)
    cli = chat_store.normalize_agent_id(cli_name)
    path.parent.mkdir(parents=True, exist_ok=True)
    with FileLock(str(path.with_suffix(".lock")), timeout=5):
        data = _read_index(user_key, base_dir=base_dir)
        by_agent = data.setdefault("by_agent", {})
        by_cli = by_agent.setdefault(agent, {})
        rows = [r for r in (by_cli.get(cli) or []) if isinstance(r, dict) and r.get("id") != sid]
        rows.insert(
            0,
            {
                "id": sid,
                "title": (title or sid)[:200],
                "snippet": (snippet or "")[:240],
                "updated_at": updated_at or _iso(),
                "source": "swarm",
            },
        )
        by_cli[cli] = rows[: RECENT_LIMIT * 2]
        if conversation_id:
            selected = data.get("selected_conversations")
            if not isinstance(selected, dict):
                selected = data["selected_conversations"] = {}
            selected[agent] = conversation_id
        _write_index(user_key, data, base_dir=base_dir)


def swarm_recent_sessions(
    user_key: str,
    agent_id: str,
    cli_name: str,
    *,
    limit: int = RECENT_LIMIT,
    base_dir: Path | None = None,
) -> list[dict[str, Any]]:
    """Last swarm-touch sessions for this CLI agent (SoT when the CLI cannot list)."""
    if not user_key:
        return []
    agent = chat_store.normalize_agent_id(agent_id)
    cli = chat_store.normalize_agent_id(cli_name)
    data = _read_index(user_key, base_dir=base_dir)
    rows = (data.get("by_agent") or {}).get(agent, {}).get(cli) or []
    out: list[dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        sid = sanitize_cli_session_id(row.get("id"))
        if not sid:
            continue
        out.append(
            {
                "id": sid,
                "title": str(row.get("title") or sid)[:200],
                "snippet": str(row.get("snippet") or "")[:240],
                "updated_at": str(row.get("updated_at") or ""),
                "source": "swarm",
            }
        )
        if len(out) >= limit:
            break
    return out


def _default_run_list(
    argv: list[str],
    timeout: float,
    *,
    cwd: str | None = None,
) -> tuple[int | None, str, str]:
    env = os.environ.copy()
    env["PATH"] = cli_catalog.host_cli_path()
    try:
        proc = subprocess.run(
            argv,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
            cwd=cwd or None,
            env=env,
        )
    except FileNotFoundError as exc:
        return 127, "", str(exc)
    except subprocess.TimeoutExpired:
        return None, "", "timed out"
    except OSError as exc:
        return 127, "", str(exc)
    return proc.returncode, proc.stdout or "", proc.stderr or ""


def _iter_json_blobs(stdout: str):
    text = (stdout or "").strip()
    if not text:
        return
    try:
        yield json.loads(text)
        return
    except json.JSONDecodeError:
        pass
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            yield json.loads(line)
        except json.JSONDecodeError:
            continue


def _stamp_from_unix(value: Any) -> str:
    """Unix seconds or milliseconds → UTC ISO, or empty."""
    if isinstance(value, bool):
        return ""
    if isinstance(value, (int, float)):
        seconds = float(value)
        if seconds > 1e12:  # milliseconds
            seconds /= 1000.0
        if seconds <= 0:
            return ""
        try:
            return datetime.fromtimestamp(seconds, tz=timezone.utc).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            )
        except (OSError, OverflowError, ValueError):
            return ""
    return ""


def _normalize_updated_at(raw: Any) -> str:
    if raw is None or isinstance(raw, bool):
        return ""
    if isinstance(raw, (int, float)):
        return _stamp_from_unix(raw)
    text = str(raw).strip()
    if not text:
        return ""
    if text.isdigit():
        return _stamp_from_unix(int(text))
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        return f"{text}T00:00:00Z"
    return text[:64]


def _row_from_blob(blob: Any) -> dict[str, Any] | None:
    if isinstance(blob, str):
        sid = sanitize_cli_session_id(blob)
        if not sid:
            return None
        return {"id": sid, "title": sid, "snippet": "", "updated_at": "", "source": "provider"}
    if not isinstance(blob, dict):
        return None
    sid = sanitize_cli_session_id(
        blob.get("id")
        or blob.get("session_id")
        or blob.get("sessionId")
        or blob.get("thread_id")
        or blob.get("conversation_id")
        or blob.get("conversationId")
    )
    if not sid:
        return None
    title = str(blob.get("title") or blob.get("name") or sid)[:200]
    snippet = str(
        blob.get("snippet")
        or blob.get("preview")
        or blob.get("summary")
        or blob.get("first_prompt")
        or ""
    )[:240]
    updated = _normalize_updated_at(
        blob.get("updated_at")
        or blob.get("updatedAt")
        or blob.get("updated")
        or blob.get("mtime")
        or blob.get("last_activity")
        or blob.get("last_active")
    )
    return {
        "id": sid,
        "title": title,
        "snippet": snippet,
        "updated_at": updated,
        "source": "provider",
    }


# grok sessions list: "{id} {created:10} {updated:10} {status} {summary}"
_GROK_ROW_RE = re.compile(
    r"^(?P<id>[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-"
    r"[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\s+"
    r"(?P<created>\S+)\s+(?P<updated>\S+)\s+(?P<status>\S+)\s+(?P<summary>.*)$"
)
_GROK_SKIP_PREFIXES = ("session id", "label:", "(no label)", "no sessions found")


def parse_grok_sessions_table(stdout: str) -> list[dict[str, Any]]:
    """Parse ``grok sessions list`` grouped text table. No fake rows."""
    rows: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in (stdout or "").splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.lower().startswith(_GROK_SKIP_PREFIXES):
            continue
        match = _GROK_ROW_RE.match(line)
        if not match:
            continue
        sid = sanitize_cli_session_id(match.group("id"))
        if not sid or sid in seen:
            continue
        seen.add(sid)
        summary = (match.group("summary") or "").strip()
        if summary in {"(no summary)", "(untitled)"}:
            summary = ""
        rows.append(
            {
                "id": sid,
                "title": (summary or sid)[:200],
                "snippet": summary[:240],
                "updated_at": _normalize_updated_at(match.group("updated")),
                "source": "provider",
            }
        )
    return rows


def parse_provider_sessions(stdout: str, *, cli_name: str = "") -> list[dict[str, Any]]:
    """Parse a CLI list command's stdout into sanitized session rows."""
    rows: list[dict[str, Any]] = []
    seen: set[str] = set()
    for blob in _iter_json_blobs(stdout):
        items: list[Any]
        if isinstance(blob, list):
            items = blob
        elif isinstance(blob, dict):
            nested = blob.get("sessions") or blob.get("data") or blob.get("items")
            if isinstance(nested, list):
                items = nested
            else:
                items = [blob]
        else:
            continue
        for item in items:
            row = _row_from_blob(item)
            if row is None or row["id"] in seen:
                continue
            seen.add(row["id"])
            rows.append(row)
    if rows:
        return rows
    # Grok's official list is a text table (no --json on `sessions list`).
    if not cli_name or cli_name == "grok":
        return parse_grok_sessions_table(stdout)
    return []


def _list_cwd(cli_name: str, config: dict[str, Any] | None) -> str | None:
    entry = (config or {}).get("cli_agents") or {}
    if isinstance(entry, dict):
        block = entry.get(cli_name)
        if isinstance(block, dict):
            raw = block.get("list_cwd") or block.get("workdir")
            if isinstance(raw, str) and raw.strip():
                return os.path.expanduser(raw.strip())
    return None


def _normalize_folder_hint(cli_name: str, folder: str | None) -> str | None:
    """Folder to validate/forward, dropping provider hints we cannot use.

    A real path passes through untouched (the caller still validates it). A
    provider escaped-project hint — qwen hands back ``-home-me-proj``, the
    *name* of its per-project dir, not a path — is resolved against that
    provider's store root. When it cannot be resolved we drop the hint instead
    of raising ``AgentFolderError``: the session's own transcript supplies the
    real cwd on select, and listing must still work.
    """
    text = str(folder or "").strip()
    if not text:
        return None
    if text.startswith(("/", "~", ".")) or os.path.isabs(text):
        return text
    from swarm.core.cli_session_stores import (
        provider_store_dir,
        resolve_escaped_project_dir,
    )

    return resolve_escaped_project_dir(text, provider_store_dir(cli_name))


def _resolve_session_cwd(
    agent_id: str | None,
    raw: str | None,
    principal: str | None = None,
) -> str | None:
    """Call `resolve_session_cwd`, passing `principal` only when it is set.

    The import stays inside this function so the object called is whatever is
    currently installed on ``swarm.core.agent_folder``. A module-level binding
    would keep the function captured at import, and a wrapper installed later
    would never run. The #2364 tenant-guard keyword is omitted entirely when
    there is no trusted principal, so a wrapper with the pre-#2364 signature
    (``agent_id``/``raw`` only) keeps working. When a principal IS supplied the
    keyword is always forwarded — the tenant guard is never silently dropped
    to keep a wrapper happy.
    """
    from swarm.core.agent_folder import resolve_session_cwd

    if principal:
        return resolve_session_cwd(
            agent_id=agent_id, raw=raw, principal=principal
        )
    return resolve_session_cwd(agent_id=agent_id, raw=raw)


def _session_list_cwd(
    cli_name: str,
    config: dict[str, Any] | None,
    *,
    agent_id: str | None = None,
    folder: str | None = None,
    principal: str | None = None,
) -> str | None:
    """REQ-167: agent Folder wins; otherwise the existing catalog list cwd.

    ``principal`` is the trusted owner of the #2364 section defaults, threaded
    down from the request that resolved it — never a client-supplied string.
    """
    folder_cwd = _resolve_session_cwd(agent_id, folder, principal)
    if folder_cwd:
        return folder_cwd
    return _list_cwd(cli_name, config)


def _parse_warning(stdout: str, rows: list[dict[str, Any]]) -> str | None:
    text = (stdout or "").strip()
    if rows or not text:
        return None
    if "no sessions found" in text.lower():
        return None
    return "Session list had no parseable ids"


def _parse_provider_stamp(raw: str) -> datetime | None:
    """Best-effort UTC parse of one provider ``updated_at``.

    Store walkers emit ``%Y-%m-%dT%H:%M:%SZ``; an argv lister can emit an
    offset or a bare date, already normalised by ``_normalize_updated_at``.
    Anything else stays unparsed rather than guessed at.
    """
    text = raw.strip()
    if not text:
        return None
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def provider_store_freshness(
    rows: list[dict[str, Any]], *, now: datetime | None = None
) -> dict[str, Any]:
    """What the provider's own store says about its newest thread.

    Observation only: nothing here filters, reorders, re-reads the store, or
    invents a row. An operator reading a session list has to tell three cases
    apart, and the row list cannot: a provider that never had sessions, a
    provider whose store stopped persisting, and a provider with recent work.
    ``provider_listed_sessions`` counts the rows the provider path returned,
    which is not ``len(sessions)`` — the payload merges swarm-touch recents and
    caps at 50, so the count is what makes "the store itself is empty"
    distinguishable from "the store has rows that are all old".

    No staleness threshold is invented. The age is a measurement against
    ``now`` (request time); deciding what counts as stale is the caller's and
    the operator's, and baking a number here would make a measurement read as
    a verdict.
    """
    stamps = [str(row.get("updated_at") or "").strip() for row in rows]
    dated = [(raw, when) for raw in stamps if raw and (when := _parse_provider_stamp(raw))]
    if dated:
        newest_at, newest = max(dated, key=lambda pair: pair[1])
        reference = now or datetime.now(tz=UTC)
        age = int((reference - newest).total_seconds())
    elif stamps:
        # A provider stamped rows it cannot date. Report which stamp is newest
        # and admit the age is unknown, rather than reporting a fake number.
        newest_at, age = max(stamps), None
    else:
        newest_at, age = "", None
    return {
        "provider_listed_sessions": len(rows),
        "provider_newest_at": newest_at or None,
        "provider_newest_age_seconds": age,
    }


def _exact_pi(cli_name: str, config: dict[str, Any] | None) -> bool:
    """Explicit text profiles retain their existing cross-folder discovery."""
    agents = (config or {}).get("cli_agents")
    profile = agents.get("pi") if isinstance(agents, dict) else None
    return cli_name == "pi" and isinstance(profile, dict) and profile.get("parse") == "json:pi.final"


def list_provider_sessions(
    cli_name: str,
    *,
    config: dict[str, Any] | None = None,
    run_list: RunList | None = None,
    timeout: float | None = None,
    folder: str | None = None,
    agent_id: str | None = None,
    with_titles: bool = True,
    principal: str | None = None,
) -> tuple[bool, list[dict[str, Any]], str | None]:
    """Run the CLI list command or enumerate the provider store.

    Returns ``(can_list, rows, warning)``. ``can_list`` is False when there is
    no argv and no store — callers must not invent provider rows.

    ``with_titles=False`` asks the store lister for ordering metadata only.
    It reaches the store walkers (qwen) and is ignored by the argv path and by
    the listers that never open a file, so it is safe on any CLI.
    """
    argv = cli_catalog.list_sessions_argv(cli_name, config)
    if argv:
        resolved_exe = cli_catalog.which_cli(argv[0])
        if resolved_exe is None and run_list is None:
            return True, [], f"{cli_name}: CLI not installed (no {argv[0]!r} on PATH)"
        resolved = [resolved_exe or argv[0], *argv[1:]]
        list_cwd = _session_list_cwd(
            cli_name, config, agent_id=agent_id, folder=folder, principal=principal
        )
        runner = run_list or (
            lambda command, limit: _default_run_list(
                command, limit, cwd=list_cwd
            )
        )
        code, stdout, stderr = runner(list(resolved), float(timeout or LIST_TIMEOUT))
        if code is None:
            return True, [], "Session list timed out"
        if code != 0:
            if code == 127:
                return True, [], f"{cli_name}: CLI not installed (no {argv[0]!r} on PATH)"
            detail = (stderr or stdout or "list failed").strip().splitlines()
            warning = detail[0][:200] if detail else "list failed"
            return True, [], warning
        rows = parse_provider_sessions(stdout, cli_name=cli_name)
        return True, rows, _parse_warning(stdout, rows)

    store = cli_catalog.list_sessions_store(cli_name, config)
    if not store:
        return False, [], "This CLI can't list sessions"
    store_dir = cli_catalog.list_sessions_store_dir(cli_name, config)
    if store == cli_catalog.GEMINI_SESSIONS_STORE or (
        store == cli_catalog.PI_SESSIONS_STORE and _exact_pi(cli_name, config)
    ):
        # The picker must resolve the same project as selection. A missing
        # Folder must not make other workspaces appear selectable.
        project_cwd = _session_list_cwd(
            cli_name, config, agent_id=agent_id, folder=folder, principal=principal
        )
        # The CLI-configured workdir fallback bypasses resolve_session_cwd;
        # canonicalise and validate it before hashing or returning it to WebUI.
        if project_cwd:
            from swarm.core.agent_folder import AgentFolderError, resolve_agent_folder

            try:
                project_cwd = resolve_agent_folder(project_cwd)
            except AgentFolderError:
                return True, [], f"{cli_name}: configured project Folder is unavailable"
        if not project_cwd:
            return True, [], (
                f"{cli_name}: set this agent's Folder (or the CLI workdir) to list "
                f"its sessions — {cli_name} stores them per project"
            )
        return (
            True,
            list_store_sessions(
                store, store_dir, with_titles=with_titles, project_cwd=project_cwd
            ),
            None,
        )
    return True, list_store_sessions(store, store_dir, with_titles=with_titles), None


def merge_session_rows(
    provider: list[dict[str, Any]],
    swarm: list[dict[str, Any]],
    *,
    limit: int = 50,
) -> list[dict[str, Any]]:
    """Provider activity wins; swarm-touch fills gaps. Newest first when stamped."""
    by_id: dict[str, dict[str, Any]] = {}
    for row in swarm + provider:
        sid = row.get("id")
        if not sid:
            continue
        existing = by_id.get(sid)
        if existing is None or row.get("source") == "provider":
            merged = dict(row)
            if existing and not merged.get("updated_at"):
                merged["updated_at"] = existing.get("updated_at") or ""
            if existing and not merged.get("snippet"):
                merged["snippet"] = existing.get("snippet") or ""
            by_id[sid] = merged
    rows = list(by_id.values())

    def sort_key(row: dict[str, Any]) -> tuple[int, str]:
        stamp = str(row.get("updated_at") or "")
        return (0 if stamp else 1, stamp)

    rows.sort(key=sort_key, reverse=True)
    return rows[:limit]


def list_cli_sessions(
    user_key: str,
    agent_id: str,
    cli_name: str,
    *,
    config: dict[str, Any] | None = None,
    run_list: RunList | None = None,
    base_dir: Path | None = None,
    folder: str | None = None,
    with_titles: bool = True,
    principal: str | None = None,
) -> dict[str, Any]:
    """
    Picker payload: provider list (if any) + recent swarm-touch rows.

    ``with_titles`` defaults to on because this payload is the picker. A
    caller that renders only activity (``updated_at``) passes ``False`` and
    gets the same rows with the session id in place of the prompt.

    The payload also carries ``provider_store_freshness`` — an additive
    observation of the provider store's own newest thread and its age — so a
    caller can tell a stale provider from an empty one without re-reading the
    provider's files.

    :raises AgentFolderError: if the effective folder path cannot be resolved or is invalid.
    """
    # a provider escaped-project hint is not a path — resolve it against
    # the provider store (or drop it) before validating.
    folder = _normalize_folder_hint(cli_name, folder)
    # Validate Folder before listing so a bad path never silently uses another cwd.
    _resolve_session_cwd(agent_id, folder, principal)
    can_list, provider, warning = list_provider_sessions(
        cli_name,
        config=config,
        run_list=run_list,
        folder=folder,
        agent_id=agent_id,
        with_titles=with_titles,
        principal=principal,
    )
    recents = swarm_recent_sessions(user_key, agent_id, cli_name, base_dir=base_dir)
    if (
        cli_catalog.list_sessions_store(cli_name, config) == cli_catalog.GEMINI_SESSIONS_STORE
        or _exact_pi(cli_name, config)
    ):
        # A stored Swarm touch does not prove that the native session exists
        # in this project's provider bucket. Never put cross-project recents back
        # into an otherwise correctly scoped provider picker.
        discovered_ids = {row["id"] for row in provider}
        recents = [row for row in recents if row.get("id") in discovered_ids]
    sessions = merge_session_rows(provider, recents, limit=50)
    empty_reason = None
    if not sessions:
        if not can_list:
            empty_reason = "This CLI can't list sessions"
        else:
            empty_reason = "No sessions found"
    return {
        "object": "cli_session_list",
        "agent_id": chat_store.normalize_agent_id(agent_id),
        "cli": chat_store.normalize_agent_id(cli_name),
        "can_list": can_list,
        "list_capability": cli_catalog.list_capability(cli_name, config),
        "sessions": sessions,
        "recent": recents[:RECENT_LIMIT],
        "empty_reason": empty_reason,
        "warning": warning if can_list else None,
        "activity_sot": "provider" if can_list else "swarm",
        **provider_store_freshness(provider),
    }


def _visible_turns(messages: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    from swarm.core.transcript_roles import is_chrome_message

    out: list[dict[str, Any]] = []
    for row in messages or []:
        if not isinstance(row, dict):
            continue
        if is_chrome_message(row):
            continue
        content = str(row.get("content") or "").strip()
        if not content:
            continue
        out.append(row)
    return out


def format_prior_history(messages: list[dict[str, Any]] | None) -> str:
    """Markdown archive for the expandable pill. Not sent as CLI turns."""
    from swarm.core.transcript_roles import is_chrome_message

    lines: list[str] = []
    for row in messages or []:
        if not isinstance(row, dict):
            continue
        content = str(row.get("content") or "").strip()
        if not content:
            continue
        if row.get("kind") == PRIOR_HISTORY_KIND:
            lines.append(f"**{PRIOR_HISTORY_LABEL}**\n{content}")
            continue
        if is_chrome_message(row):
            continue
        role = str(row.get("role") or "user").capitalize()
        lines.append(f"**{role}:** {content}")
    return "\n\n".join(lines).strip()


def _transcript_payload(
    turns: list[dict[str, Any]],
    events: list[dict[str, Any]],
) -> dict[str, list[dict[str, Any]]]:
    """Reconstructed display plus the split store (REQ-70)."""
    from swarm.core.transcript_roles import reconstruct_display

    return {
        "messages": reconstruct_display(turns, events),
        "turns": turns,
        "ui_events": events,
    }


def _same_bound_session(
    *,
    start_new: bool,
    session_id: str | None,
    stored: str | None,
    prior_visible: list[dict[str, Any]],
    imported: list[dict[str, Any]] | None,
) -> bool:
    if start_new:
        return not stored and not prior_visible
    if not session_id or session_id != stored:
        return False
    if imported:
        return False
    # empty / notice-only chat must re-read provider transcript
    # (explicit session_id + imported=None must not yield import=none).
    if not prior_visible:
        return False
    return True


def _git_identity_for(
    provider_cwd: str | None,
    agent: str,
    folder: str | None,
    principal: str | None = None,
) -> GitIdentity:
    """The VCS identity of the folder this session is about to work in.

    `provider_cwd` is the session's own reported directory and outranks the
    agent's configured Folder: a session that escaped into a worktree is working
    THERE, and labelling it with the agent's Folder would name a checkout it is
    not in.

    Every failure mode is a blank identity rather than an exception. This runs on
    the path that binds a session, and a repository that cannot be read is no
    reason to fail a switch — the badge falls back to the folder.

    `read_git_identity` sanitizes, so a remote carrying an operator token cannot
    reach the response body from here.
    """
    cwd = provider_cwd
    if not cwd:
        try:
            cwd = _resolve_session_cwd(agent, folder, principal)
        except Exception:
            logger.debug("Could not resolve a cwd for the git identity", exc_info=True)
            cwd = None
    if not cwd:
        return GitIdentity()
    try:
        return read_git_identity(cwd) or GitIdentity()
    except Exception:
        logger.debug("git identity read failed for %s", cwd, exc_info=True)
        return GitIdentity()


def _owned_native_binding(
    user, key: str, agent: str, sid: str, workspace: str | None, *, provider: str, repair_empty=False
) -> dict | None:
    """Use the same ownership, ambiguity and handoff rules as native jobs."""
    from rest_framework.exceptions import NotFound, ValidationError

    from swarm.core.cli_sessions import thread_session_id
    from swarm.core.native_task import resolve_native_task

    if not getattr(user, "is_authenticated", False) or not user.is_active or chat_store.user_key_for(user) != key:
        raise ValueError("Select a native session from your own workspace.")
    try:
        if provider == "omp" and repair_empty:
            # Raw OMP history is a separate binding from the ACP process pool.
            # Never teach the native-task resolver to treat raw files as live ACP.
            from swarm.core.native_task import checked_target, owned_conversations, owned_records
            matches = [(cid, record) for cid, record in owned_records(
                key, agent, owned_conversations(user, agent)
            ) if record.get("cli_sessions", {}).get("omp") == sid]
            if not matches:
                return None
            if len(matches) != 1:
                raise ValidationError("Native session binding is ambiguous for this seat.")
            cid, owned = matches[0]
            target = checked_target(cid, owned, "omp", sid, for_history=True)
        else:
            target = resolve_native_task(user, agent, provider, sid, for_history=True)
    except NotFound:
        return None
    except ValidationError as exc:
        raise ValueError("Cannot uniquely resume that native session.") from exc
    cid = target.conversation_id
    record = chat_store.load(
        key, agent, conversation_id=cid, session_id=thread_session_id(key, agent, cid),
        allow_shared_webhook=False,
    )
    missing_pin = repair_empty and not target.workspace and record and not record.get("messages")
    if (
        not record or record.get("conversation_id") != cid
        or record.get("cli_sessions", {}).get(provider) != sid
        or (not missing_pin and target.workspace != workspace and (provider == "pi" or target.workspace))
        or record.get("cli_session_workspaces", {}).get(provider) != target.workspace
    ):
        raise ValueError("Native session or workspace changed. Refresh the session list.")
    return record


def select_cli_session(
    user_key: str,
    agent_id: str,
    cli_name: str,
    *,
    session_id: str | None = None,
    start_new: bool = False,
    new_live_omp: bool = False,
    from_conversation_id: str = "",
    imported_messages: list[dict[str, Any]] | None = None,
    verified_history: dict[str, Any] | None = None,
    user: Any = None,
    base_dir: Path | None = None,
    title: str = "",
    snippet: str = "",
    folder: str | None = None,
    validated_workspace: str | None = None,
    quick_workspace: bool = False,
    quick_store_dir: str | None = None,
    principal: str | None = None,
) -> dict[str, Any]:
    """Design A: bind a new swarm conversation to a CLI session (or start fresh).

    Old thread is left on disk. Differing prior content becomes a prior-history
    pill on the new conversation. Old compressions are not copied.
    """
    agent = chat_store.normalize_agent_id(agent_id)
    cli = chat_store.normalize_agent_id(cli_name)
    # resolve (or drop) a provider escaped-project hint before validating,
    # so selecting a qwen session no longer 400s on a hint that is not a path.
    folder = _normalize_folder_hint(cli, folder)
    # Fail before minting a conversation when Folder is set but unusable.
    if not quick_workspace:
        _resolve_session_cwd(agent, folder, principal)
    sid = None if start_new else sanitize_cli_session_id(session_id)
    if not start_new and session_id and sid is None:
        raise ValueError("session_id is not a storeable CLI session id")

    is_project_seat = agent.endswith("-agy")
    is_project_binding = bool(
        sid and cli == "agy" and is_project_seat
        and getattr(user, "is_authenticated", False)
        and chat_store.user_key_for(user) == user_key
    )
    selected_cid = (
        selected_cli_conversation_id(user_key, agent, base_dir=base_dir) if is_project_binding else ""
    )
    prior = None
    if from_conversation_id or selected_cid:
        prior = chat_store.load(
            user_key, agent, conversation_id=from_conversation_id or selected_cid, base_dir=base_dir
        )
    if quick_workspace and from_conversation_id and prior and prior.get("conversation_id") != from_conversation_id:
        prior = None
    if prior is None and not quick_workspace:
        prior = chat_store.load(user_key, agent, base_dir=base_dir)
    prior_messages = list((prior or {}).get("messages") or [])
    prior_events = list((prior or {}).get("ui_events") or [])
    prior_visible = _visible_turns(prior_messages)
    stored = get_cli_session(
        user_key, agent, cli, conversation_id=(prior or {}).get("conversation_id") or from_conversation_id,
        base_dir=base_dir,
    )
    prior_cid = (prior or {}).get("conversation_id") or from_conversation_id or ""

    repair = None
    native_folder = validated_workspace or (verified_history or {}).get("cwd")
    if sid and ((cli == "pi" and validated_workspace) or verified_history):
        # Never substitute the default for an explicitly selected provider session.
        # Only the exact owner/seat binding can identify a conversation to reopen.
        match = _owned_native_binding(
            user, user_key, agent, sid, native_folder, provider=cli, repair_empty=bool(verified_history)
        )
        if verified_history:
            imported_messages = verified_history["turns"]
            prior_visible = []
            if match and not match.get("messages") and imported_messages:
                from swarm.models import ChatConversation, ChatMessage

                cid = match["conversation_id"]
                chat = ChatConversation.objects.get(conversation_id=cid, student=user, agent_id=agent)
                if not (chat.context_meta or {}).get("native_history_cleared") and not ChatMessage.objects.filter(
                    conversation_id=cid
                ).exists():
                    repair = match
        if match and not repair:
            return {
                "object": "cli_session_select",
                "agent_id": agent,
                "cli": cli,
                "conversation_id": match["conversation_id"],
                "cli_session_id": sid,
                "folder": native_folder,
                **_transcript_payload(match.get("messages") or [], match.get("ui_events") or []),
                "status": session_notice_text(cli, resumed=True),
                "collapsed_prior": False,
                "import": "none",
                "same_session": match["conversation_id"] == prior_cid,
            }
        stored = None

    # A project New Chat needs an exact conversation with the chosen CLI,
    # even when there are no prior turns or native session to leave.
    # A live ACP conversation can already own a process even with no
    # visible turns or raw resume ID. Starting fresh must leave it intact.
    if not quick_workspace and not ((is_project_seat or new_live_omp) and start_new) and _same_bound_session(
        start_new=start_new,
        session_id=sid,
        stored=stored,
        prior_visible=prior_visible,
        imported=imported_messages,
    ):
        # A reselect of the same native session still needs to persist a newly
        # verified workspace, not return early with the old unset mapping.
        if sid and validated_workspace and prior_cid:
            put_cli_session(
                user_key, agent, cli, sid, conversation_id=prior_cid,
                workdir=validated_workspace, base_dir=base_dir,
            )
        if sid and is_project_binding and prior_cid:
            remember_recent_session(
                user_key, agent, cli, sid, title=title, snippet=snippet,
                conversation_id=prior_cid, base_dir=base_dir,
            )
        return {
            "object": "cli_session_select",
            "agent_id": agent,
            "cli": cli,
            "conversation_id": prior_cid,
            "cli_session_id": stored,
            "folder": validated_workspace,
            **_transcript_payload(prior_messages, prior_events),
            "status": (
                session_notice_text(cli, resumed=True)
                if stored
                else session_notice_text(cli, resumed=False)
            ),
            "collapsed_prior": False,
            "import": "none",
            "same_session": True,
        }

    from swarm.core.transcript_roles import append_event, append_turn, is_chrome_message, message_timestamp

    provider_cwd: str | None = (verified_history or {}).get("cwd")
    provider_branch: str | None = None
    read_failed = False
    pinned_workspaces = {}
    if quick_workspace:
        from swarm.core.quick_workspace import host_workspace_key
    if quick_workspace and sid:
        from swarm.core.cli_session_stores import provider_store_dir
        from swarm.core.quick_workspace import provider_workspace, validate_workspace

        quick_store_dir = quick_store_dir or provider_store_dir(cli)
        original_workspace = provider_workspace(cli, sid, quick_store_dir)
        validated_workspace = validate_workspace(original_workspace)
        if validated_workspace != original_workspace:
            raise ValueError("The session’s original working folder changed.")
        # Re-picking the already pinned session must not mint a duplicate.
        if prior_cid and prior and prior.get("conversation_id") == prior_cid:
            pins = chat_store.normalize_cli_session_workspaces(prior.get("cli_session_workspaces"))
            bound = chat_store.normalize_cli_sessions(prior.get("cli_sessions"))
            if (bound.get(cli) == sid and pins.get(cli) == validated_workspace
                    and pins.get("quick_workspace") == validated_workspace
                    and pins.get(host_workspace_key()) == validated_workspace):
                return {
                    "object": "cli_session_select", "agent_id": agent, "cli": cli,
                    "conversation_id": prior_cid, "cli_session_id": sid,
                    "folder": validated_workspace,
                    **_transcript_payload(prior_messages, prior_events),
                    "status": session_notice_text(cli, resumed=True),
                    "collapsed_prior": False, "import": "none", "same_session": True,
                }
    native_transcript = False
    if not start_new and sid and imported_messages is None:
        try:
            from swarm.core.cli_session_stores import read_provider_transcript
            provider = read_provider_transcript(cli, sid, quick_store_dir) if quick_workspace else read_provider_transcript(cli, sid)
        except Exception:
            read_failed = True
            logger.exception("Provider transcript import failed for %s/%s", cli, sid)
            provider = None
        if quick_workspace and provider is None:
            raise ValueError("The selected session's history could not be verified. No conversation was created.")
        if provider:
            if quick_workspace and provider.get("cwd") != validated_workspace:
                raise ValueError("The selected session’s working folder could not be verified.")
            imported = provider.get("turns") or []
            if imported:
                native_transcript = True
                imported_messages = [
                    {
                        "role": row.get("role"),
                        "content": row.get("content"),
                        "ts": message_timestamp(row),
                        "rail_time_unknown": row.get("rail_time_unknown"),
                        **({"kind": row["kind"]} if "kind" in row else {}),
                        **({"question": row["question"]} if "question" in row else {}),
                    }
                    for row in imported
                    if isinstance(row, dict)
                ]
            provider_cwd = provider.get("cwd")
            provider_branch = provider.get("git_branch")
    # #1900: the provider transcript reports `git_branch` for qwen only and
    # `None` for opencode / grok / agy outright, so the transcript is not a source
    # a badge can rely on. Read the checkout itself, from the session's own cwd
    # when it reported one and the agent's resolved Folder otherwise.
    identity = _git_identity_for(validated_workspace if quick_workspace else provider_cwd, agent, folder, principal)

    new_cid = repair["conversation_id"] if repair else mint_cli_conversation_id(agent)
    session_stem = new_cid
    if repair:
        from swarm.core.cli_sessions import thread_session_id

        session_stem = thread_session_id(user_key, agent, new_cid, base_dir=base_dir)
    turns: list[dict[str, Any]] = []
    events: list[dict[str, Any]] = []
    collapsed = False
    if prior_visible:
        archive = format_prior_history(prior_messages)
        if archive:
            append_event(
                turns,
                events,
                "system",
                archive,
                kind=PRIOR_HISTORY_KIND,
                from_conversation_id=prior_cid,
            )
            collapsed = True

    import_kind = "none"
    if imported_messages:
        imported_turns = False
        for row in imported_messages:
            if not isinstance(row, dict):
                continue
            role = str(row.get("role") or "assistant")
            # Every coding CLI is a terminal program, and its transcript is
            # whatever its TUI printed: colour SGR, cursor moves, and OSC window
            # titles included. None of that is content, and all of it renders as
            # literal garbage in a chat bubble. Strip it on the way in, here —
            # the one boundary where provider bytes become Swarm turns — rather
            # than in each provider reader.
            #
            # Some sequences arrive with the introducer already stripped upstream
            # and survive in the store as their body (`[13;28;13;1;0;1_`). Those
            # cannot be recovered: the byte is gone before Swarm ever reads the
            # row, so transcripts already imported stay damaged. What is
            # recoverable is that the orphaned body stops being displayed as text.
            content = strip_terminal_sequences(str(row.get("content") or ""))
            if not content.strip():
                continue
            if row.get("kind") == "agent_question" or role == "agent_question":
                append_event(
                    turns,
                    events,
                    "status",
                    content,
                    kind="agent_question",
                    **({"question": row["question"]} if row.get("question") is not None else {}),
                )
                continue
            if is_chrome_message(row) or role in ("status", "info"):
                append_event(turns, events, "status", content)
                continue
            if role not in ("user", "assistant"):
                continue
            # A session's modification time does not date an individual turn.
            # Keep the display timestamp fallback separate from rail activity.
            timestamp = message_timestamp(row)
            event_time = None
            if row.get("rail_time_unknown") is not True and "T" in timestamp:
                try:
                    parsed = datetime.fromisoformat(timestamp)
                    if parsed.utcoffset() is not None:
                        event_time = timestamp
                except ValueError:
                    pass
            append_turn(
                turns, events, role, content,
                ts=event_time, rail_time_unknown=True if event_time is None else None,
                cli_provenance=(
                    {"provider": cli, "native_session_id": sid, "origin": "import"}
                    if role == "assistant" and sid and native_transcript
                    else None
                ),
            )
            imported_turns = True
        if imported_turns:
            import_kind = "full"

    display_name = {"qwen": "Qwen", "gemini": "Gemini", "omp": "OMP"}.get(cli)
    readonly_history = bool(verified_history and display_name)
    if readonly_history:
        notice = f"{display_name} native history restored. Continuation is not verified; start a new session to send."
    elif verified_history and verified_history.get("failed"):
        provider_name = "Pi" if cli == "pi" else "OpenCode"
        notice = f"The last {provider_name} request ended without a completed reply."
    elif read_failed:
        notice = f"Could not read the {cli} transcript. History is unavailable."
    elif sid and not start_new and import_kind == "none":
        notice = f"No conversation history was loaded for this {cli} session."
    else:
        notice = switch_notice_text(cli, sid, start_new=start_new)
    append_event(turns, events, "status", notice, kind="native_history_readonly" if readonly_history else None)

    if quick_workspace and validated_workspace:
        pinned_workspaces = {"quick_workspace": validated_workspace, host_workspace_key(): validated_workspace}
        if sid:
            pinned_workspaces["quick_native_selection"] = validated_workspace
    if validated_workspace and (sid or quick_workspace):
        pinned_workspaces[cli] = validated_workspace
    if verified_history and native_folder:
        pinned_workspaces[cli] = native_folder
    if repair:
        pinned_workspaces = {**repair.get("cli_session_workspaces", {}), **pinned_workspaces}
    saved = chat_store.save(
        user_key,
        agent,
        turns,
        conversation_id=new_cid,
        session_id=session_stem,
        cli_sessions=repair["cli_sessions"] if repair else ({cli: sid} if sid else {}),
        cli_session_workspaces=pinned_workspaces,
        ui_events=events,
        active_cli=cli if is_project_seat or quick_workspace or verified_history else None,
        base_dir=base_dir,
    )
    if verified_history:
        from swarm.core.agent_sessions import DEFAULT_TITLE, NEW_TITLE
        from swarm.models import ChatConversation

        if saved is None:
            raise OSError("Could not save the native conversation.")
        owned = ChatConversation.objects.filter(
            student=user, agent_id=agent, conversation_id=new_cid, trashed_at=None, purged_at=None,
        )
        if not owned.exists():
            raise OSError("Could not verify the native conversation owner.")
        if title and title != sid:
            owned.filter(title__in=["", sid, DEFAULT_TITLE, NEW_TITLE]).update(title=title[:80])
        if repair:
            # Retire only the superseded import failure, retaining other UI events.
            old = owned.values_list("ui_events", flat=True).first() or []
            stale = f"No conversation history was loaded for this {cli} session."
            current = [event for event in old if not (
                isinstance(event, dict) and event.get("role") == "status" and event.get("content") == stale
            )]
            if len(current) < len(old):
                owned.filter(ui_events=old).update(ui_events=current)
    if saved is None and quick_workspace:
        raise OSError("Could not persist the working folder.")
    if saved is None and new_live_omp:
        raise OSError("Could not persist the OMP conversation.")
    if saved is None and is_project_seat:
        raise OSError("Could not persist the project conversation.")
    # ACP never owns the raw CLI defaults, even when starting fresh.
    if not new_live_omp and not quick_workspace and not verified_history:
        # REQ-52 resume reads the default agent file + settings — bind the id
        # there too. The new conversation file already stores cli_sessions.
        put_cli_session(
            user_key,
            agent,
            cli,
            sid,
            conversation_id=new_cid if validated_workspace else "",
            workdir=validated_workspace,
            base_dir=base_dir,
        )
        try:
            from swarm.core.agent_settings import set_cli_session_id

            set_cli_session_id(agent, sid)
        except Exception:
            logger.exception("Could not persist settings cli_session_id for %s", agent)

    if sid:
        remember_recent_session(
            user_key,
            agent,
            cli,
            sid,
            title=title or sid,
            snippet=snippet,
            conversation_id=new_cid if is_project_binding else "",
            base_dir=base_dir,
        )

    return {
        "object": "cli_session_select",
        "agent_id": agent,
        "cli": cli,
        "conversation_id": new_cid,
        "cli_session_id": sid,
        "folder": validated_workspace or provider_cwd,
        # The live checkout's branch outranks the transcript's: the transcript is
        # written when the session was created, so it is stale the moment anyone
        # runs `git checkout`. Detached HEAD reports `branch=''` and a sha, which
        # is why this falls back rather than preferring the transcript.
        "git_branch": identity.branch or provider_branch,
        "git_remote": identity.remote,
        "git_repo": identity.repo,
        "git_detached_sha": identity.detached_sha,
        **_transcript_payload(turns, events),
        "status": notice,
        "collapsed_prior": collapsed,
        "import": import_kind,
        "same_session": bool(repair and prior_cid == new_cid),
        "from_conversation_id": prior_cid,
    }
