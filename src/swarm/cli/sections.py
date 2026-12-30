"""Non-interactive section-folder bindings over the WebUI's preferences endpoint.

A rail section's layout is one key (``rail_sections``) of the caller's
server-owned preferences, so this binds ``GET``/``PATCH /v1/preferences/``
rather than a second store. Only ``folder`` is writable here: every other field
of every section is sent back exactly as the server returned it.
"""
from __future__ import annotations

import json
from typing import Any

import typer

from swarm.cli.agent_settings import _call, _usage
from swarm.core.agent_folder import INVALID_FOLDER_CHARS_RE
from swarm.core.agent_sections import is_unassigned_section
from swarm.tui.client import request_preferences

app = typer.Typer(
    help="List sections and assign the workspace folder their member agents inherit.",
    add_completion=False,
)

_BASE_URL = typer.Option("", "--base-url", help="Server origin; otherwise SWARM_API_BASE.")
_TIMEOUT = typer.Option(15.0, "--timeout", min=0.001)
_JSON = typer.Option(False, "--json", help="Emit JSON instead of a table.")


def _layout(base_url: str, timeout: float) -> dict[str, Any]:
    payload = _call(request_preferences, base_url=base_url or None, timeout=timeout)
    layout = payload.get("rail_sections")
    return layout if isinstance(layout, dict) else {"sections": [], "membership": {}}


def _write_folder(section_id: str, folder: str, base_url: str, timeout: float) -> dict[str, Any]:
    sid = str(section_id or "").strip()
    if not sid:
        _usage("SECTION_ID is required.")
    if is_unassigned_section(sid):
        _usage("Unassigned cannot have an assigned folder.")
    layout = _layout(base_url, timeout)
    sections = [dict(row) for row in layout.get("sections") or [] if isinstance(row, dict)]
    target = next((row for row in sections if row.get("id") == sid), None)
    if target is None:
        _usage(f"unknown section {sid!r}; run `sections list` for the ids.")
    if folder:
        target["folder"] = folder
    else:
        target.pop("folder", None)
    body = {"rail_sections": {**layout, "sections": sections}}
    stored = _call(request_preferences, body, base_url=base_url or None, timeout=timeout)
    return next(
        (r for r in (stored.get("rail_sections") or {}).get("sections") or [] if r.get("id") == sid),
        target,
    )


@app.command("list")
def list_sections(
    base_url: str = _BASE_URL, timeout: float = _TIMEOUT, as_json: bool = _JSON
) -> None:
    """Show each section, its members and its assigned folder."""
    layout = _layout(base_url, timeout)
    membership = layout.get("membership") or {}
    rows = []
    for row in layout.get("sections") or []:
        members = sorted(a for a, sid in membership.items() if sid == row.get("id"))
        folder = str(row.get("folder") or "")
        rows.append({"id": row.get("id"), "name": row.get("name", ""),
                     "folder": folder, "members": members})
    if as_json:
        typer.echo(json.dumps({"object": "list", "data": rows}, indent=2))
        return
    for row in rows:
        typer.echo(f"{row['id']}\t{row['name']}\t{row['folder'] or '-'}\t{','.join(row['members'])}")


@app.command("set-folder")
def set_folder(
    section_id: str = typer.Argument(..., metavar="SECTION_ID"),
    folder: str = typer.Argument(..., metavar="FOLDER", help="Directory path members inherit."),
    base_url: str = _BASE_URL,
    timeout: float = _TIMEOUT,
) -> None:
    """Assign FOLDER to a section; agents with their own Folder keep it."""
    sid = str(section_id or "").strip()
    if not sid:
        _usage("SECTION_ID is required.")
    path = folder.strip()
    if not path:
        _usage("FOLDER is blank; use `sections clear-folder` to remove one.")
    if INVALID_FOLDER_CHARS_RE.search(path):
        _usage(f"{path!r} is not a valid directory path.")
    typer.echo(json.dumps(_write_folder(sid, path, base_url, timeout), indent=2))


@app.command("clear-folder")
def clear_folder(
    section_id: str = typer.Argument(..., metavar="SECTION_ID"),
    base_url: str = _BASE_URL,
    timeout: float = _TIMEOUT,
) -> None:
    """Remove a section's assigned folder."""
    sid = str(section_id or "").strip()
    if not sid:
        _usage("SECTION_ID is required.")
    typer.echo(json.dumps(_write_folder(sid, "", base_url, timeout), indent=2))
