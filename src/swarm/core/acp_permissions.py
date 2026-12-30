"""Permission policy shared by acpx argv and the live stdio client.

Default is approve-reads. Approve-all is used only when the seat is
configured for it (catalog always-approve flag on the seat cmd, or
``approve_all`` / ``acp_approve``). ``acpx_permission_flags`` is the acpx
argv form. ``decide_permission_outcome`` is what ``AcpStdioClient`` uses
for ``session/request_permission`` — that is the live session path.
"""

from __future__ import annotations

from typing import Any

# Catalog flag that means "this seat auto-approves every tool".
ALWAYS_APPROVE_FLAGS: dict[str, str] = {
    "grok": "--always-approve",
    "agy": "--dangerously-skip-permissions",
    "claude": "--dangerously-skip-permissions",
    "gemini": "--yolo",
    "codex": "--dangerously-bypass-approvals-and-sandbox",
    "opencode": "--auto",
    "kilocode": "--auto",
    "omp": "--auto-approve",
    "qwen": "--yolo",
}


def seat_requests_approve_all(
    name: str,
    cmd: list[str] | None = None,
    *,
    approve_all: bool | None = None,
    raw: dict[str, Any] | None = None,
) -> bool:
    """True only when the seat is explicitly configured for full auto-approve."""
    if approve_all is True:
        return True
    if isinstance(raw, dict):
        flag = raw.get("approve_all")
        if flag is True:
            return True
        acp_approve = str(raw.get("acp_approve") or raw.get("acp_permissions") or "").strip()
        if acp_approve in {"all", "approve-all", "approve_all"}:
            return True
    catalog_flag = ALWAYS_APPROVE_FLAGS.get((name or "").strip().lower())
    return bool(catalog_flag and cmd and catalog_flag in cmd)


READ_TOOL_KINDS = frozenset({"read", "search", "fetch", "think", "lookup", "grep"})
WRITE_TOOL_KINDS = frozenset({"edit", "delete", "move", "execute", "write", "create"})


def decide_permission_outcome(
    params: dict[str, Any] | None,
    *,
    approve_all: bool = False,
    approve_reads: bool = True,
) -> dict[str, Any]:
    """Map an ACP ``session/request_permission`` to a selected option.

    Reads are allowed when ``approve_reads`` (the default). Writes are allowed
    only when the seat requested approve-all. The same rule
    ``acpx_permission_flags`` encodes for acpx argv.
    """
    params = params if isinstance(params, dict) else {}
    tool = params.get("toolCall") if isinstance(params.get("toolCall"), dict) else {}
    kind = str(tool.get("kind") or "").strip().lower()
    options = params.get("options") if isinstance(params.get("options"), list) else []
    allow = approve_all or (approve_reads and kind in READ_TOOL_KINDS and kind not in WRITE_TOOL_KINDS)
    if kind in WRITE_TOOL_KINDS and not approve_all:
        allow = False
    wanted_kinds = ("allow_once", "allow_always") if allow else ("reject_once", "reject_always")
    for wanted in wanted_kinds:
        for option in options:
            if not isinstance(option, dict):
                continue
            if str(option.get("kind") or "") == wanted and option.get("optionId"):
                return {"outcome": "selected", "optionId": str(option["optionId"])}
    return {"outcome": "cancelled"}


def acpx_permission_flags(
    name: str,
    cmd: list[str] | None = None,
    *,
    approve_all: bool | None = None,
    raw: dict[str, Any] | None = None,
) -> list[str]:
    """Exactly one acpx permission flag. Never both. Default ``--approve-reads``."""
    if seat_requests_approve_all(name, cmd, approve_all=approve_all, raw=raw):
        return ["--approve-all"]
    return ["--approve-reads"]
