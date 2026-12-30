"""Local-only memory policy for the built-in API seat.

Grants come from ``LOCAL_MEMORY_BINDINGS`` or an operator-written
``LocalMemoryGrant`` row. A section folder is an additional check for project
memory, never a grant by itself. This module does not call a remote memory
service.
"""

from __future__ import annotations

import hashlib
import re
from collections.abc import Callable
from dataclasses import dataclass

from django.conf import settings
from django.core.exceptions import ValidationError
from django.db import transaction

from swarm.auth import configured_token_principals, request_principal
from swarm.core.agent_kind import API_AGENT_RAIL_ID
from swarm.core.seat_kind import seat_kind_for_agent
from swarm.models.local_memory import LocalMemory, LocalMemoryGrant

_MAX_CONTENT = 16_000
_MAX_TITLE = 200
_MAX_PROJECT_LEN = 4096
_MAX_PROJECTS = 32
_MAX_LIST = 100
_TOKEN_PRINCIPAL = re.compile(r"^token:[0-9a-f]{24}$")
_USER_PRINCIPAL = re.compile(r"^user:\S{1,150}$")

_INGEST_PROBE: Callable[[LocalMemory], None] | None = None


class LocalMemoryError(Exception):
    """A local-memory refusal with an HTTP status and a fixed detail."""

    def __init__(self, status: int, detail: str):
        super().__init__(detail)
        self.status = status
        self.detail = detail


@dataclass(frozen=True)
class MemoryGrant:
    seat: str
    global_enabled: bool
    projects: tuple[str, ...]


def set_ingest_probe(probe: Callable[[LocalMemory], None] | None) -> None:
    """Test hook that runs inside the ingest transaction, before commit."""

    global _INGEST_PROBE
    _INGEST_PROBE = probe


def canonical_project_key(raw: object) -> str:
    """Absolute project namespace with no empty, dot, or doubled separators."""

    if not isinstance(raw, str):
        raise ValueError("project namespace must be a string")
    text = raw.strip()
    if not text or "\x00" in text or "\\" in text:
        raise ValueError("project namespace is not canonical")
    if len(text) > _MAX_PROJECT_LEN:
        raise ValueError("project namespace is too long")
    if not text.startswith("/") or text.startswith("//") or "//" in text:
        raise ValueError("project namespace is not canonical")
    if text.endswith("/"):
        raise ValueError("project namespace is not canonical")
    parts = text.split("/")
    if any(part in ("", ".", "..") for part in parts[1:]):
        raise ValueError("project namespace is not canonical")
    return text


def redact_principal(principal: str) -> str:
    kind, _, rest = principal.partition(":")
    if not kind or not rest or len(rest) <= 4:
        return f"{kind or 'owner'}:…"
    return f"{kind}:{rest[:2]}…{rest[-2:]}"


def redact_project(path: str) -> str:
    name = path.rstrip("/").split("/")[-1] or "project"
    digest = hashlib.sha256(path.encode("utf-8")).hexdigest()[:8]
    return f"…/{name} ({digest})"


def validate_grant_principal(raw: object) -> str:
    if not isinstance(raw, str):
        raise LocalMemoryError(400, "Principal is not a recognised owner id.")
    text = raw.strip()
    if _TOKEN_PRINCIPAL.fullmatch(text) or _USER_PRINCIPAL.fullmatch(text):
        return text
    raise LocalMemoryError(400, "Principal is not a recognised owner id.")


def _clean_text(raw: object, *, max_len: int, allow_empty: bool, label: str) -> str:
    if not isinstance(raw, str):
        raise LocalMemoryError(400, f"{label} must be a string.")
    text = raw.strip()
    if not text and not allow_empty:
        raise LocalMemoryError(400, f"{label} is empty.")
    if len(text) > max_len:
        raise LocalMemoryError(400, f"{label} is too long.")
    if any(ord(ch) < 32 and ch not in "\n\t" for ch in text):
        raise LocalMemoryError(400, f"{label} contains unsupported characters.")
    return text


def _parse_binding(raw: object) -> MemoryGrant | None:
    if not isinstance(raw, dict):
        return None
    if raw.get("seat") != API_AGENT_RAIL_ID:
        return None
    if seat_kind_for_agent(API_AGENT_RAIL_ID) != "api":
        return None
    projects_raw = raw.get("projects") or []
    if not isinstance(projects_raw, list) or len(projects_raw) > _MAX_PROJECTS:
        return None
    projects: list[str] = []
    for item in projects_raw:
        try:
            key = canonical_project_key(item)
        except ValueError:
            return None
        if key not in projects:
            projects.append(key)
    return MemoryGrant(
        seat=API_AGENT_RAIL_ID,
        global_enabled=bool(raw.get("global")),
        projects=tuple(projects),
    )


def grant_for(principal: str) -> MemoryGrant | None:
    """Settings win outright, including a malformed entry that denies access."""

    bindings = getattr(settings, "LOCAL_MEMORY_BINDINGS", None) or {}
    if not isinstance(bindings, dict):
        return None
    if principal in bindings:
        return _parse_binding(bindings[principal])
    row = LocalMemoryGrant.objects.filter(principal=principal).first()
    if row is None:
        return None
    return _parse_binding(
        {
            "seat": row.seat,
            "global": row.global_enabled,
            "projects": row.projects,
        }
    )


def settings_bind_principal(principal: str) -> bool:
    bindings = getattr(settings, "LOCAL_MEMORY_BINDINGS", None) or {}
    return isinstance(bindings, dict) and principal in bindings


def _credential_live(request, principal: str) -> bool:
    user = getattr(request, "user", None)
    if user is not None and getattr(user, "is_authenticated", False):
        if not getattr(user, "is_active", True):
            return False
        return principal == f"user:{user.get_username()}"
    auth = getattr(request, "auth", None)
    if auth is None:
        return False
    return (
        principal in configured_token_principals()
        and principal == request_principal(request)
    )


def _section_project_matches(principal: str, project_key: str) -> bool:
    from swarm.core.user_preferences import stored_rail_sections

    bag = stored_rail_sections(principal)
    membership = bag.get("membership") if isinstance(bag, dict) else None
    if not isinstance(membership, dict):
        return False
    section_id = str(membership.get(API_AGENT_RAIL_ID) or "")
    if not section_id or section_id == "unassigned":
        return False
    for section in bag.get("sections") or []:
        if not isinstance(section, dict):
            continue
        if str(section.get("id") or "") != section_id:
            continue
        try:
            return canonical_project_key(section.get("folder")) == project_key
        except ValueError:
            return False
    return False


def _selectors(query, body: dict) -> tuple[str, str | None]:
    def one(name: str) -> tuple[object, object]:
        query_value = query.get(name) if hasattr(query, "get") else None
        body_value = body.get(name) if name in body else None
        if (
            query_value is not None
            and body_value is not None
            and str(query_value) != str(body_value)
        ):
            raise LocalMemoryError(400, f"Conflicting {name} selectors.")
        return query_value, body_value

    seat_q, seat_b = one("seat")
    project_q, project_b = one("project")
    seat = str(seat_q if seat_q is not None else seat_b or "").strip()
    if project_q is None and project_b is None:
        return seat, None
    raw_project = project_q if project_q is not None else project_b
    return seat, "" if raw_project is None else str(raw_project)


def authorize(request, *, tier: str) -> tuple[str, str]:
    """Return ``(principal, project_key)`` or raise ``LocalMemoryError``."""

    principal = request_principal(request)
    if not principal or not _credential_live(request, principal):
        if not principal:
            raise LocalMemoryError(
                401, "Authentication credentials were not provided."
            )
        raise LocalMemoryError(403, "Local memory is not granted for this principal.")
    body = request.data if isinstance(getattr(request, "data", None), dict) else {}
    seat, raw_project = _selectors(request.query_params, body)
    if seat != API_AGENT_RAIL_ID or seat_kind_for_agent(seat) != "api":
        raise LocalMemoryError(403, "Local memory is only available for the API seat.")
    grant = grant_for(principal)
    if grant is None or grant.seat != API_AGENT_RAIL_ID:
        raise LocalMemoryError(403, "Local memory is not granted for this principal.")
    if tier == "global":
        if raw_project not in (None, ""):
            raise LocalMemoryError(400, "Global memory does not take a project.")
        if not grant.global_enabled:
            raise LocalMemoryError(403, "Global memory is not granted.")
        return principal, ""
    if tier != "project":
        raise LocalMemoryError(400, "Unknown memory tier.")
    try:
        project_key = canonical_project_key(raw_project)
    except ValueError as exc:
        raise LocalMemoryError(400, "Project namespace is not canonical.") from exc
    if project_key not in grant.projects:
        raise LocalMemoryError(403, "Project memory is not granted.")
    if not _section_project_matches(principal, project_key):
        raise LocalMemoryError(403, "Project memory is not granted for this section.")
    return principal, project_key


def _serialize(row: LocalMemory) -> dict:
    payload = {
        "object": "global_memory" if row.tier == "global" else "project_memory",
        "id": str(row.id),
        "tier": row.tier,
        "title": row.title,
        "content": row.content,
        "created_at": row.created_at.isoformat(),
    }
    if row.tier == "project":
        payload["project"] = row.project_key
    return payload


def _local_rows(principal: str, tier: str, project_key: str):
    return LocalMemory.objects.filter(
        owner_principal=principal,
        tier=tier,
        project_key=project_key,
        getzep_id="",
    )


def list_memories(request, *, tier: str) -> dict:
    principal, project_key = authorize(request, tier=tier)
    rows = _local_rows(principal, tier, project_key).order_by("-created_at", "id")
    return {"object": "list", "data": [_serialize(row) for row in rows[:_MAX_LIST]]}


def ingest_memory(request, *, tier: str) -> dict:
    principal, project_key = authorize(request, tier=tier)
    body = request.data if isinstance(request.data, dict) else {}
    content = _clean_text(body.get("content"), max_len=_MAX_CONTENT, allow_empty=False, label="Content")
    title = _clean_text(
        body.get("title", ""),
        max_len=_MAX_TITLE,
        allow_empty=True,
        label="Title",
    )
    with transaction.atomic():
        row = LocalMemory.objects.create(
            tier=tier,
            owner_principal=principal,
            project_key=project_key,
            title=title,
            content=content,
            getzep_id="",
        )
        probe = _INGEST_PROBE
        if probe is not None:
            probe(row)
    return _serialize(row)


def delete_memory(request, *, tier: str, memory_id: str | None = None) -> None:
    principal, project_key = authorize(request, tier=tier)
    body = request.data if isinstance(getattr(request, "data", None), dict) else {}
    body_id = body.get("id")
    if memory_id is not None and body_id is not None and str(body_id) != str(memory_id):
        raise LocalMemoryError(400, "Conflicting memory id selectors.")
    chosen = memory_id if memory_id is not None else body_id
    if not chosen:
        raise LocalMemoryError(400, "Memory id is required.")
    try:
        deleted, _ = (
            _local_rows(principal, tier, project_key).filter(id=chosen).delete()
        )
    except (ValidationError, ValueError) as exc:
        raise LocalMemoryError(404, "Memory not found.") from exc
    if not deleted:
        raise LocalMemoryError(404, "Memory not found.")


def _proposal(body: dict) -> tuple[str, MemoryGrant]:
    principal = validate_grant_principal(body.get("principal"))
    if body.get("seat") != API_AGENT_RAIL_ID:
        raise LocalMemoryError(400, "Grants bind only the built-in API seat.")
    projects_raw = body.get("projects", [])
    if not isinstance(projects_raw, list):
        raise LocalMemoryError(400, "Projects must be a list.")
    if len(projects_raw) > _MAX_PROJECTS:
        raise LocalMemoryError(400, "Too many project namespaces.")
    parsed = _parse_binding(
        {
            "seat": API_AGENT_RAIL_ID,
            "global": bool(body.get("global")),
            "projects": projects_raw,
        }
    )
    if parsed is None:
        raise LocalMemoryError(400, "Project namespace is not canonical.")
    return principal, parsed


def _change(action: str, principal: str, grant: MemoryGrant, *, blocked: bool) -> dict:
    return {
        "object": "local_memory_grant_preview",
        "dry_run": True,
        "applied": False,
        "blocked_by_settings": blocked,
        "changes": [
            {
                "action": action,
                "principal": redact_principal(principal),
                "seat": grant.seat,
                "global": grant.global_enabled,
                "projects": [redact_project(path) for path in grant.projects],
            }
        ],
    }


def _wants_dry_run(request) -> bool:
    query = str(request.query_params.get("dry_run") or "").lower()
    body = request.data if isinstance(request.data, dict) else {}
    return query in {"1", "true", "yes"} or body.get("dry_run") is True


def _require_operator(request) -> None:
    user = getattr(request, "user", None)
    if (
        user is None
        or not getattr(user, "is_authenticated", False)
        or not (getattr(user, "is_staff", False) or getattr(user, "is_superuser", False))
        or getattr(request, "auth", None) is not None
    ):
        raise LocalMemoryError(
            403, "Local memory grants require an operator session."
        )


def preview_or_apply_grant(request, *, revoke: bool) -> dict:
    _require_operator(request)
    body = request.data if isinstance(request.data, dict) else {}
    dry_run = _wants_dry_run(request)
    if revoke:
        principal = validate_grant_principal(body.get("principal"))
        existing = LocalMemoryGrant.objects.filter(principal=principal).first()
        grant = MemoryGrant(
            seat=API_AGENT_RAIL_ID,
            global_enabled=bool(existing.global_enabled) if existing else False,
            projects=tuple(existing.projects or []) if existing else (),
        )
        # Re-parse so a corrupt stored list cannot leak a raw path. Fail closed
        # to an empty project list in the preview when the stored value is not
        # canonical; the raw value is never copied into the response.
        parsed = _parse_binding(
            {"seat": grant.seat, "global": grant.global_enabled, "projects": list(grant.projects)}
        )
        safe = parsed or MemoryGrant(API_AGENT_RAIL_ID, False, ())
        action = "revoke" if existing else "absent"
        blocked = settings_bind_principal(principal)
        payload = _change(action, principal, safe, blocked=blocked)
        payload["dry_run"] = dry_run or blocked
        if dry_run or blocked or existing is None:
            if blocked and not dry_run:
                payload["blocked_by_settings"] = True
            if not dry_run and blocked:
                raise LocalMemoryError(409, "Settings binding is authoritative.")
            return payload
        existing.delete()
        payload["dry_run"] = False
        payload["applied"] = True
        return payload

    principal, grant = _proposal(body)
    blocked = settings_bind_principal(principal)
    existed = LocalMemoryGrant.objects.filter(principal=principal).exists()
    payload = _change(
        "replace" if existed else "bind",
        principal,
        grant,
        blocked=blocked,
    )
    if dry_run or blocked:
        if blocked and not dry_run:
            raise LocalMemoryError(409, "Settings binding is authoritative.")
        return payload
    with transaction.atomic():
        LocalMemoryGrant.objects.update_or_create(
            principal=principal,
            defaults={
                "seat": grant.seat,
                "global_enabled": grant.global_enabled,
                "projects": list(grant.projects),
            },
        )
    payload["dry_run"] = False
    payload["applied"] = True
    return payload
