"""Bind an existing PR-created routine to the configured skeptic seat.

Review-only is the default. ``open_pull_request`` is kept only when
``write_authority`` is explicitly true. Nothing in this module grants merge.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable

REVIEW_EVENT = "pull_request.opened"
REVIEW_ROLES = frozenset({"skeptic", "reviewer"})
REVIEW_SLUGS = frozenset({"github_pr_reviewer", "ocr_code_review"})
SKEPTIC_ROLE = "skeptic"
OPEN_PR_TOOL = "open_pull_request"

AssignmentLoader = Callable[[], dict[str, dict[str, list[str]]]]
_loader: AssignmentLoader | None = None


@dataclass(frozen=True)
class ReviewGate:
    """``proceed`` is false when a PR-review routine must not dispatch."""

    proceed: bool
    error: str = ""


def set_role_assignment_loader(loader: AssignmentLoader | None) -> None:
    """Test hook. Production leaves this unset and reads UserPreference."""
    global _loader
    _loader = loader


def is_pr_review_routine(routine: dict[str, Any] | None) -> bool:
    data = routine if isinstance(routine, dict) else {}
    trigger = data.get("trigger") if isinstance(data.get("trigger"), dict) else {}
    if str(trigger.get("kind") or "") != "github_event":
        return False
    if str(trigger.get("event_type") or "") != REVIEW_EVENT:
        return False
    role = str(data.get("role") or "").strip().lower()
    slug = str(data.get("slug") or data.get("key") or "").strip().lower()
    return role in REVIEW_ROLES or slug in REVIEW_SLUGS


def review_tools(tools: list[str] | None, *, write_authority: bool) -> list[str]:
    """Drop the write tool unless write authority was explicitly configured."""
    kept = [str(tool) for tool in (tools or []) if str(tool)]
    if write_authority is True:
        return kept
    return [tool for tool in kept if tool != OPEN_PR_TOOL]


def skeptic_providers(assignments: dict[str, Any] | None) -> list[str]:
    found: list[str] = []
    if not isinstance(assignments, dict):
        return found
    for provider, roles in assignments.items():
        if not isinstance(roles, dict):
            continue
        consumers = roles.get(SKEPTIC_ROLE)
        if isinstance(consumers, list) and consumers:
            found.append(str(provider))
    return sorted(set(found))


def resolve_skeptic_seat(assignments: dict[str, Any] | None) -> str:
    """The one provider assigned the skeptic role. Zero or many fail closed."""
    found = skeptic_providers(assignments)
    if len(found) != 1:
        raise ValueError(
            "skeptic role assignment must name exactly one seat; "
            f"found {len(found)}"
        )
    return found[0]


def load_role_assignments() -> dict[str, dict[str, list[str]]]:
    """Load role assignments. Disagreeing preference rows fail closed."""
    if _loader is not None:
        try:
            loaded = _loader()
        except Exception as exc:
            # A store that cannot be read is a refusal, not an empty assignment.
            raise ValueError("role assignments are unavailable") from exc
        if not isinstance(loaded, dict):
            raise ValueError("role assignments are unavailable")
        return loaded
    try:
        from django.apps import apps

        if not apps.ready:
            raise RuntimeError("django is not ready")
        from swarm.core.role_assignments import (
            ROLE_ASSIGNMENTS_KEY,
            normalize_role_assignments,
        )
        from swarm.models.preferences import UserPreference
    except Exception as exc:
        raise ValueError("role assignments are unavailable") from exc
    maps: list[dict[str, dict[str, list[str]]]] = []
    try:
        rows = UserPreference.objects.all().only("values")
        for row in rows:
            values = row.values if isinstance(row.values, dict) else {}
            normalized = normalize_role_assignments(values.get(ROLE_ASSIGNMENTS_KEY))
            if normalized:
                maps.append(normalized)
    except Exception as exc:
        raise ValueError("role assignments are unavailable") from exc
    if not maps:
        return {}
    first = maps[0]
    for other in maps[1:]:
        if other != first:
            raise ValueError("role assignments are ambiguous across preference rows")
    return first


def review_delivery_gate(
    agent_id: str,
    routine: dict[str, Any],
    event: dict[str, Any],
    *,
    assignments: dict[str, Any] | None = None,
) -> ReviewGate | None:
    """Gate one webhook delivery. ``None`` means this routine is not a PR review.

    Fail closed on a missing or ambiguous skeptic seat, an invalid repo or PR
    number, a routine that is not that seat, cancellation, or missing
    credentials. Duplicate delivery is claimed before this runs.
    """
    if not is_pr_review_routine(routine):
        return None
    if routine.get("cancel_requested") or routine.get("cancelled") or event.get("cancelled"):
        return ReviewGate(False, "PR review cancelled before dispatch")
    owner_repo = str(event.get("owner_repo") or "").strip()
    number = event.get("number")
    if not owner_repo or number in (None, "", 0):
        return ReviewGate(False, "PR review target is missing owner_repo or number")
    try:
        loaded = assignments if assignments is not None else load_role_assignments()
        seat = resolve_skeptic_seat(loaded)
    except ValueError as exc:
        return ReviewGate(False, str(exc))
    from swarm.core.chat_store import normalize_agent_id

    if normalize_agent_id(agent_id) != normalize_agent_id(seat):
        return ReviewGate(False, "PR review routine is not owned by the skeptic seat")
    try:
        from swarm.core.routine_tools import open_pr_capability

        capability = open_pr_capability()
    except Exception:
        return ReviewGate(False, "PR review credentials could not be checked")
    if not capability.get("token_env_set"):
        return ReviewGate(False, "PR review credentials are missing")
    if capability.get("auto_merge"):
        return ReviewGate(False, "PR review must not receive merge privilege")
    return ReviewGate(True, "")
