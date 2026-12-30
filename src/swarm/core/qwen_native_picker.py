"""Read-only Qwen native session catalogue and exact local transcript binding."""
from __future__ import annotations

import json
import os
import subprocess
import tempfile
from collections import Counter
from pathlib import Path
from uuid import UUID

from swarm.core.cli_catalog import which_cli
from swarm.core.cli_session_stores import _symlinked_component, read_qwen_transcript
from swarm.utils.cli_path import host_cli_path

MAX_ROWS = 2000
MAX_BYTES = 8 * 1024 * 1024


def local_route(cli: str, config: dict) -> tuple[str, Path] | None:
    """Only use the native default profile, never reinterpret a remote/custom store."""
    if cli != "qwen":
        return None
    profile = (config.get("cli_agents") or {}).get(cli) or {}
    cmd = profile.get("cmd") or ["qwen"]
    if (profile.get("remote") or set(profile.get("env") or {}) - {"OPENAI_API_KEY", "OPENAI_BASE_URL"} or "list_argv" in profile
            or "list_store" in profile or "list_store_dir" in profile
            or os.environ.get("SWARM_QWEN_PROJECTS_DIR")
            or os.environ.get("QWEN_CODE_HOME")
            or not isinstance(cmd, list) or not cmd or Path(str(cmd[0])).name != "qwen"):
        return None
    binary = which_cli(str(cmd[0]))
    if not binary:
        return None
    return binary, Path.home() / ".qwen/projects"


def native_output(route: tuple[str, Path], cwd: str) -> str:
    binary, _ = route
    # A bounded result, no shell, no prompt or model invocation.
    env = dict(os.environ, PATH=host_cli_path())
    with tempfile.TemporaryFile() as handle:
        process = subprocess.run(
            [binary, "sessions", "list", "--json", "--limit", str(MAX_ROWS), "--safe-mode", "--telemetry=false"],
            cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=handle,
            stderr=subprocess.DEVNULL, timeout=12, check=False,
        )
        if process.returncode or handle.tell() > MAX_BYTES:
            raise ValueError("Qwen native catalogue unavailable.")
        handle.seek(0)
        return handle.read(MAX_BYTES).decode("utf-8")


def _records(raw: str, root: Path, folder=None):
    root = root.absolute()
    if _symlinked_component(root) or len(raw.encode()) > MAX_BYTES:
        raise ValueError("Invalid Qwen native store.")
    entries = []
    for line in raw.splitlines()[:MAX_ROWS + 1]:
        try:
            record = json.loads(line)
            sid = record["sessionId"]
            if str(UUID(sid)) != sid:
                continue
            cwd = Path(record["cwd"])
            path = Path(record["filePath"])
            if not cwd.is_absolute() or not str(cwd).isprintable() or ".." in cwd.parts:
                continue
            if not path.is_absolute() or ".." in path.parts or not path.is_relative_to(root):
                continue
            relative = path.relative_to(root)
            if len(relative.parts) != 3 or relative.parts[1:] != ("chats", sid + ".jsonl"):
                continue
            if _symlinked_component(path) or not path.is_file():
                continue
            entries.append((record, sid, cwd, path))
        except (KeyError, TypeError, ValueError, OSError):
            continue
    counts = Counter(item[1] for item in entries)
    return [entry for entry in entries if counts[entry[1]] == 1
            and (not folder or str(entry[2]) == str(folder))]


def _row(record, sid, cwd, *, titles):
    from swarm.core.cli_session_select import _normalize_updated_at
    from swarm.core.codex_native import redact_text

    label = str(record.get("customTitle") or "").strip() if titles else ""
    source = "native_custom" if label else "id"
    if titles and not label and isinstance(record.get("prompt"), str):
        label = record["prompt"].strip()
        source = "native_prompt" if label else "id"
    return {
        "id": sid, "title": redact_text(label, limit=120) if label else sid,
        "title_source": source, "snippet": "", "source": "provider",
        "cwd": str(cwd), "folder": str(cwd),
        "updated_at": _normalize_updated_at(record.get("mtime")),
    }


def parse_catalogue(raw: str, root: Path, *, titles=True, folder=None):
    return [_row(record, sid, cwd, titles=titles)
            for record, sid, cwd, _ in _records(raw, root, folder)]


def selected_history(root: Path, raw: str, sid: str, *, folder=None):
    matches = [item for item in _records(raw, root, folder) if item[1] == sid]
    if len(matches) != 1:
        raise ValueError("Qwen session unavailable. Refresh the session list.")
    record, sid, cwd, path = matches[0]
    result = read_qwen_transcript(root, sid, exact_path=path)
    if not result or not result["turns"] or result["cwd"] != str(cwd):
        raise ValueError("Qwen session history unavailable. Refresh the session list.")
    return {**result, "title": _row(record, sid, cwd, titles=True)["title"]}
