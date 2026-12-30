"""Read-only Chief of Staff activity projected from owned delegation records.

Only an explicitly addressed Chief may create a scope. Only a delegated worker
may report its own display state. Activity expires after 90 seconds without
evidence. Expiry is not failure, a stall, or permission to run anything.
"""

from __future__ import annotations

import hashlib
import json
import logging
import math
import re
import time
from contextlib import contextmanager
from contextvars import ContextVar

from swarm.core import team_rosters

logger = logging.getLogger(__name__)
_ACTIVITY_TTL = 90
_STATES = {"working", "idle", "blocked", "stalled", "failed", "unknown"}
_assignment = ContextVar("chief_assignment", default=None)
_direct = ContextVar("direct_assignment", default=None)
_reporter = ContextVar("delegation_reporter", default=None)


def _scope(owner, team, chief):
    from swarm.core.chat_store import OWNERLESS_USER_KEY
    from swarm.core.team_cos import resolve_chief_of_staff

    cid = f"team-{team}"
    key = owner.get("user_key")
    if (
        not key or key == OWNERLESS_USER_KEY or not team or not chief
        or owner.get("conversation_id") != cid or owner.get("agent_id") != cid
    ):
        return None
    roster = team_rosters.resolve_roster(team)
    leader = resolve_chief_of_staff(roster)
    if not leader or leader.get("id") != chief or roster.get("id") != team:
        return None
    source = team_rosters.blueprint_id_from_source(leader.get("source"))
    if not source:
        return None
    digest = hashlib.sha256(json.dumps([key, cid, team, chief, source]).encode()).hexdigest()
    # Only exact, unambiguous blueprint identities are genuine consults.
    # A matching display name, project, or roster position proves nothing.
    members: dict[str, list[str]] = {}
    for row in roster["members"]:
        target = team_rosters.blueprint_id_from_source(row.get("source"))
        if target and row.get("id"):
            members.setdefault(target, []).append(row["id"])
    workers = {k: v[0] for k, v in members.items() if len(v) == 1 and v[0] != chief}
    return digest, source, workers


@contextmanager
def chief_turn(owner, team, target, blueprint):
    """Called from the authenticated team dispatch, never from a frame field alone."""
    scope = None
    try:
        chief = team_rosters.single_addressed_member(target)
        if chief:
            scope = _scope(owner, team, chief)
    except Exception:
        logger.warning("Chief activity unavailable for this turn", exc_info=True)
    holder = [scope if scope and scope[1] == blueprint else None]
    token = _assignment.set(holder)
    try:
        yield
    finally:
        # Nested tasks can outlive the caller. Retire their inherited scope.
        holder[0] = None
        _assignment.reset(token)


def direct_scope(user_key, agent, conversation):
    return hashlib.sha256(json.dumps(["direct", user_key, agent, conversation]).encode()).hexdigest()


@contextmanager
def direct_turn(user_key, agent, conversation):
    """Bind only admitted non-room work. Never infer identity from prompt parameters."""
    from swarm.core.chat_store import OWNERLESS_USER_KEY

    trusted = user_key and user_key != OWNERLESS_USER_KEY and agent and conversation
    holder = [direct_scope(user_key, agent, conversation) if trusted else None,
              (str(user_key), str(agent), str(conversation)) if trusted else None]
    token = _direct.set(holder)
    try:
        yield
    finally:
        holder[:] = [None, None]
        _direct.reset(token)


def active_direct_scope():
    holder = _direct.get()
    return holder[0] if holder else None


def active_direct_identity():
    """Identity admitted by the direct-turn dispatcher, not tool arguments."""
    holder = _direct.get()
    return holder[1] if holder else None


def submission(agent_id: str, now: float) -> dict:
    holder = _assignment.get()
    if holder is None:
        direct = _direct.get()
        if direct and direct[0] and agent_id:
            return {"direct": direct[0], "worker": agent_id, "state": "idle", "at": now}
    if not holder or not holder[0]:
        return {}
    digest, _, workers = holder[0]
    if agent_id not in workers:
        return {}
    return {"scope": digest, "worker": workers[agent_id], "state": "idle", "at": now}


@contextmanager
def reporting(callback):
    token = _reporter.set(callback)
    try:
        yield
    finally:
        _reporter.reset(token)


def report_activity(state: str, *, title: str = "", reason: str = "") -> None:
    """Worker hook for operator-facing labels only. Omit private prompts and errors."""
    callback = _reporter.get()
    if callback and state in _STATES | {"handed_off"}:
        callback(state, _label(title), _label(reason))


def _label(value):
    return " ".join(value.split())[:160] if isinstance(value, str) else ""


def index_record(store, leg):
    """Index only handles. The original record always decides current ownership."""
    data = leg.coordination
    if not data or not re.fullmatch(r"[0-9a-f]{64}", str(data.get("scope"))):
        return
    root = store.base_dir / "assigned" / data["scope"]
    marker = root / leg.handle
    try:
        if leg.terminal or data.get("state") == "handed_off":
            marker.unlink(missing_ok=True)
        elif not marker.exists():
            root.mkdir(mode=0o700, parents=True, exist_ok=True)
            marker.touch(mode=0o600)
    except OSError:
        logger.warning("Could not update the current assignment index")


def snapshot(owner, team, chief, *, registry, now=None):
    """Return None for an invalid scope, or rows from the read-only index."""
    scope = _scope(owner, team, chief)
    if not scope:
        return None
    digest, _, workers = scope
    now = time.time() if now is None else now
    index = registry.store.base_dir / "assigned" / digest
    try:
        markers = list(index.iterdir())
    except FileNotFoundError:
        return []
    result = []
    for marker in markers:
        if not marker.name.startswith("dleg_"):
            continue
        try:
            leg = registry.store.load(marker.name)
        except (ValueError, TypeError, OverflowError):
            continue
        if not leg or leg.handle != marker.name or leg.terminal or not leg.coordination:
            continue
        data = leg.coordination
        worker = workers.get(leg.agent_id)
        state = data.get("state")
        if not worker or data.get("worker") != worker or data.get("scope") != digest or state == "handed_off":
            continue
        at = data.get("at")
        if isinstance(at, bool) or not isinstance(at, (int, float)) or not math.isfinite(at) or not 0 < at <= now:
            at = None
        if not at or now - at > _ACTIVITY_TTL or not isinstance(state, str) or state not in _STATES:
            state = "unknown"
        result.append({
            "worker": worker, "id": leg.handle, "state": state, "at": at,
            "title": _label(data.get("title")) or "Delegated consult",
            "reason": _label(data.get("reason")) if state in {"failed", "blocked", "stalled"} else "",
        })
    return sorted(result, key=lambda row: (row["worker"], row["id"]))
