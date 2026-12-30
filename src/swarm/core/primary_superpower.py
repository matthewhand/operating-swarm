"""Primary role (Chief of Staff) superpower — session review & peer interrogation.

Gives the singleton Primary role (OS Bot) a chief-of-staff superpower:
1. Read sessions: list other agents' sessions (`list_agent_sessions`) and read
   a chosen session's transcript with paging (`read_session_transcript`).
   Messages, tool calls, and results are returned; in-flight hidden reasoning is excluded.
2. Interrogate: send a message to another agent's 1:1 session (`interrogate_agent`)
   via the existing A2A / role@rig mailbox path.
3. Status summary: answer "what is every agent working on?" with a structured
   table built from actual session reads (`get_agents_status_summary`).
4. Live activity hint: check if a host CLI process is running and inspect log tail
   (`get_agent_process_status`).

Permissions & Scope:
- Granted to the Primary role only by default; other roles don't get it unless
  explicitly configured.
- Group sessions Primary is not a member of are clearly marked read-only, and
  Primary cannot post into them.
- Live hidden reasoning / in-flight thinking is out of scope; only persisted
  transcript content is readable.
- Sensitive credentials / keys are redacted using `redact_sensitive_data`.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

from swarm.core.agent_kind import AgentKind, classify_agent_kind
from swarm.core.agent_roles import (
    can_review_agent_sessions,
    normalize_agent_role,
    seat_role_for_wiring,
)
from swarm.core.chat_store import normalize_agent_id
from swarm.tool_executor import redact_sensitive_data

logger = logging.getLogger(__name__)

LIST_SESSIONS_TOOL = "list_agent_sessions"
READ_TRANSCRIPT_TOOL = "read_session_transcript"
INTERROGATE_TOOL = "interrogate_agent"
STATUS_SUMMARY_TOOL = "get_agents_status_summary"
PROCESS_STATUS_TOOL = "get_agent_process_status"

ERROR_ROLE = "role_forbidden"
ERROR_UNKNOWN_AGENT = "unknown_agent"
ERROR_UNKNOWN_CONVERSATION = "unknown_conversation"
ERROR_CONVERSATION_RETIRED = "conversation_retired"
ERROR_GROUP_READ_ONLY = "group_session_read_only"
ERROR_EMPTY_MESSAGE = "empty_message"
ERROR_CALLER_KIND = "caller_kind_unsupported"

V1_KIND: AgentKind = "api"


class PrimarySuperpowerError(Exception):
    """Tool-safe Primary superpower failure with a stable error code."""

    def __init__(self, reason: str, message: str):
        super().__init__(message)
        self.reason = reason
        self.message = message

    def as_dict(self) -> dict[str, Any]:
        return {"ok": False, "error": self.reason, "message": self.message}


def _iso(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if getattr(value, "tzinfo", None) is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


@dataclass
class PrimarySuperpowerContext:
    """Runtime context and tool executor for Primary session review & interrogation."""

    caller_id: str
    caller_kind: AgentKind = V1_KIND
    caller_role: str = "default"
    user: Any = None
    user_key: str = ""
    chat_base_dir: Path | None = None
    explicit_allow: bool = False

    def is_eligible(self) -> bool:
        """True when this caller holds Primary superpower authority."""
        return can_review_agent_sessions(self.caller_role, explicit_allow=self.explicit_allow)

    def eligible(self) -> None:
        """Raise PrimarySuperpowerError if the caller is not authorized."""
        if not self.is_eligible():
            raise PrimarySuperpowerError(
                ERROR_ROLE,
                f"Role {self.caller_role!r} does not have Primary session review permission",
            )

    def _is_group_session(self, row: Any) -> bool:
        """Check if a ChatConversation row represents a group or team room."""
        labels = getattr(row, "labels", None)
        if isinstance(labels, list) and ("group" in labels or "team" in labels):
            return True
        ctx_meta = getattr(row, "context_meta", None)
        if isinstance(ctx_meta, dict) and (ctx_meta.get("is_group") or ctx_meta.get("team_id")):
            return True
        agent_id = str(getattr(row, "agent_id", "") or "").strip()
        try:
            from swarm.core.team_rosters import iter_normalized_rosters

            rosters = iter_normalized_rosters()
            if agent_id in rosters:
                return True
        except Exception:
            pass
        return False

    def _is_member_of_group(self, row: Any) -> bool:
        """Check if Primary (or the caller) is a member of the group room."""
        agent_id = str(getattr(row, "agent_id", "") or "").strip()
        try:
            from swarm.core.team_rosters import iter_normalized_rosters

            rosters = iter_normalized_rosters()
            roster = rosters.get(agent_id)
            if not roster:
                ctx_meta = getattr(row, "context_meta", None)
                if isinstance(ctx_meta, dict) and ctx_meta.get("team_id"):
                    roster = rosters.get(ctx_meta.get("team_id"))
            if roster:
                member_ids = {
                    str(m.get("id") or "")
                    for m in (roster.get("members") or [])
                    if isinstance(m, dict)
                }
                if (
                    self.caller_id in member_ids
                    or "primary" in member_ids
                    or "starter-support" in member_ids
                ):
                    return True
        except Exception:
            pass
        return False

    def list_agent_sessions(self, agent_id: str, limit: int = 50) -> dict[str, Any]:
        """List sessions for a chosen agent with metadata and read-only marking."""
        self.eligible()
        agent = normalize_agent_id(agent_id)
        if not agent:
            raise PrimarySuperpowerError(ERROR_UNKNOWN_AGENT, "agent_id is required")

        from swarm.core.agent_sessions import list_agent_sessions as _list_sessions
        from swarm.core.chat_db import is_retired

        try:
            rows = _list_sessions(self.user, agent, include_default=True)
        except Exception as exc:
            logger.exception("Failed to list agent sessions for %s", agent)
            return {
                "ok": False,
                "error": "list_failed",
                "message": str(exc),
                "agent_id": agent,
                "sessions": [],
            }

        sessions_data: list[dict[str, Any]] = []
        for row in rows[:limit]:
            if is_retired(row):
                continue
            is_group = self._is_group_session(row)
            read_only = is_group and not self._is_member_of_group(row)
            sessions_data.append(
                {
                    "conversation_id": row.conversation_id,
                    "title": row.title or "Session",
                    "snippet": row.snippet or "",
                    "created_at": _iso(row.created_at),
                    "updated_at": _iso(row.updated_at or row.created_at),
                    "is_group": is_group,
                    "read_only": read_only,
                    "cli_session_id": row.cli_session_id or None,
                }
            )

        return {
            "ok": True,
            "agent_id": agent,
            "sessions": sessions_data,
            "total": len(sessions_data),
        }

    def _resolve_user(self, row: Any = None) -> Any:
        if self.user is not None:
            return self.user
        if self.user_key:
            from swarm.core.chat_db import user_from_key

            u = user_from_key(self.user_key)
            if u is not None:
                return u
        if row is not None and getattr(row, "student", None) is not None:
            return row.student
        from django.contrib.auth import get_user_model

        try:
            UserModel = get_user_model()
            u = UserModel.objects.first()
            if u is not None:
                return u
            u, _ = UserModel.objects.get_or_create(
                username="operator", defaults={"is_superuser": True}
            )
            return u
        except Exception:
            return None

    def read_session_transcript(
        self,
        conversation_id: str,
        limit: int = 50,
        before: int | str | None = None,
    ) -> dict[str, Any]:
        """Read a chosen session transcript with paging and secret redaction."""
        self.eligible()
        cid = str(conversation_id or "").strip()
        if not cid:
            raise PrimarySuperpowerError(ERROR_UNKNOWN_CONVERSATION, "conversation_id is required")

        from swarm.core.chat_db import DbThreadPage, _thread_turns, is_retired, load_db_thread_page
        from swarm.models import ChatConversation

        row = ChatConversation.objects.filter(conversation_id=cid).first()
        if row is None:
            return {
                "ok": False,
                "error": ERROR_UNKNOWN_CONVERSATION,
                "message": f"Conversation {cid} not found",
            }
        if is_retired(row):
            return {
                "ok": False,
                "error": ERROR_CONVERSATION_RETIRED,
                "message": f"Conversation {cid} is retired",
            }

        is_group = self._is_group_session(row)
        read_only = is_group and not self._is_member_of_group(row)

        user = self._resolve_user(row)
        page = load_db_thread_page(user, cid, limit=limit, before=before)
        if page is None:
            turns = _thread_turns(row)
            events = list(row.ui_events or []) if isinstance(row.ui_events, list) else []
            if limit and len(turns) > limit:
                turns = turns[-limit:]
            page = DbThreadPage(turns=turns, events=events, has_more=False, next_cursor="", bounded=False)

        turns_out: list[dict[str, Any]] = []
        for turn in page.turns:
            content = turn.get("content") or ""
            role = turn.get("role") or turn.get("sender") or "user"
            cleaned_turn: dict[str, Any] = {
                "role": role,
                "content": redact_sensitive_data(content),
                "timestamp": _iso(turn.get("timestamp")),
            }
            if turn.get("sender"):
                cleaned_turn["sender"] = turn["sender"]
            if turn.get("name"):
                cleaned_turn["name"] = turn["name"]
            if turn.get("tool_calls"):
                cleaned_turn["tool_calls"] = redact_sensitive_data(turn["tool_calls"])
            if turn.get("tool_call_id"):
                cleaned_turn["tool_call_id"] = turn["tool_call_id"]
            if turn.get("extra") and isinstance(turn["extra"], dict) and "seq" in turn["extra"]:
                cleaned_turn["seq"] = turn["extra"]["seq"]
            elif "seq" in turn:
                cleaned_turn["seq"] = turn["seq"]
            turns_out.append(cleaned_turn)

        return {
            "ok": True,
            "conversation_id": cid,
            "agent_id": row.agent_id,
            "title": row.title or "Session",
            "is_group": is_group,
            "read_only": read_only,
            "turns": turns_out,
            "has_more": page.has_more,
            "next_cursor": page.next_cursor,
            "events_count": len(page.events),
        }

    def interrogate_agent(
        self,
        agent_id: str,
        message: str,
        wait_for_reply: bool = False,
        timeout_seconds: float = 10.0,
    ) -> dict[str, Any]:
        """Send a message to another agent's 1:1 session via the A2A mailbox."""
        self.eligible()
        target = normalize_agent_id(agent_id)
        if not target:
            raise PrimarySuperpowerError(ERROR_UNKNOWN_AGENT, "agent_id is required")
        text = str(message or "").strip()
        if not text:
            raise PrimarySuperpowerError(ERROR_EMPTY_MESSAGE, "message content cannot be empty")

        # Refuse posting into group rooms Primary does not belong to
        try:
            from swarm.core.team_rosters import iter_normalized_rosters

            rosters = iter_normalized_rosters()
            if target in rosters:
                roster = rosters[target]
                member_ids = {
                    str(m.get("id") or "")
                    for m in (roster.get("members") or [])
                    if isinstance(m, dict)
                }
                if (
                    self.caller_id not in member_ids
                    and "primary" not in member_ids
                    and "starter-support" not in member_ids
                ):
                    return {
                        "ok": False,
                        "error": ERROR_GROUP_READ_ONLY,
                        "message": f"Primary is not a member of group {target} and cannot post into it",
                    }
        except Exception:
            pass

        user = self._resolve_user()
        user_key = self.user_key
        if not user_key:
            try:
                from swarm.core import chat_store

                user_key = chat_store.user_key_for(user) if user else "u0"
            except Exception:
                user_key = "u0"

        from swarm.core.agent_mailbox import deliver_to_transcript

        delivered = deliver_to_transcript(
            user_key=user_key,
            chat_base_dir=self.chat_base_dir,
            sender_id=self.caller_id,
            target_id=target,
            content=text,
        )
        if not delivered:
            return {
                "ok": False,
                "error": "delivery_failed",
                "message": f"Could not deliver message to agent {target}",
            }

        from swarm.core.agent_sessions import ensure_default_session
        from swarm.models import ChatMessage

        conv_row = ensure_default_session(user, target)
        conversation_id = conv_row.conversation_id if conv_row else ""
        if conv_row:
            already_has = conv_row.chat_messages.filter(content=text).exists()
            if not already_has:
                ChatMessage.objects.create(
                    conversation=conv_row,
                    sender="user",
                    content=text,
                    produced_by=self.caller_id,
                    speaker_agent_id=self.caller_id,
                )
                conv_row.snippet = " ".join(text.split())[:160]
                conv_row.save(update_fields=["snippet", "updated_at"])

        return {
            "ok": True,
            "target_id": target,
            "conversation_id": conversation_id,
            "delivered": True,
            "message": text,
        }

    def get_agents_status_summary(self) -> dict[str, Any]:
        """Inspect all rig agents and generate a status table of current tasks."""
        self.eligible()
        from swarm.core.agent_roles import normalize_agent_role
        from swarm.core.chat_db import is_retired
        from swarm.models import ChatConversation

        discovered_agents: dict[str, dict[str, Any]] = {}

        for aid in ChatConversation.objects.exclude(agent_id="").values_list("agent_id", flat=True).distinct():
            if aid and aid not in discovered_agents:
                discovered_agents[aid] = {
                    "id": aid,
                    "name": aid.replace("_", " ").title(),
                    "role": "default",
                }

        try:
            from swarm.core.rail_seats import load_custom_rail_seats

            for seat in load_custom_rail_seats():
                sid = seat.get("id") or seat.get("agent_id")
                if sid:
                    discovered_agents[sid] = {
                        "id": sid,
                        "name": seat.get("name") or sid,
                        "role": normalize_agent_role(seat.get("role")),
                    }
        except Exception:
            pass

        try:
            from swarm.core.team_rosters import iter_normalized_rosters

            for rid, roster in iter_normalized_rosters().items():
                for m in roster.get("members") or []:
                    mid = m.get("id")
                    if mid and mid not in discovered_agents:
                        discovered_agents[mid] = {
                            "id": mid,
                            "name": m.get("name") or mid,
                            "role": normalize_agent_role(m.get("role")),
                        }
        except Exception:
            pass

        rows_data: list[dict[str, Any]] = []
        table_lines = [
            "| Agent | Role | Latest Session | Last Activity | Current Task | Process Status |",
            "|---|---|---|---|---|---|",
        ]

        for aid in sorted(discovered_agents.keys()):
            agent_meta = discovered_agents[aid]
            role = agent_meta.get("role") or "default"
            latest_conv = (
                ChatConversation.objects.filter(agent_id=aid, purged_at__isnull=True)
                .order_by("-updated_at")
                .first()
            )
            if latest_conv is not None and not is_retired(latest_conv):
                sess_id = latest_conv.conversation_id
                sess_title = latest_conv.title or "Session"
                last_act = _iso(latest_conv.updated_at or latest_conv.created_at)
                task_desc = latest_conv.snippet
                if not task_desc:
                    last_msg = latest_conv.chat_messages.order_by("-timestamp", "-id").first()
                    if last_msg and last_msg.content:
                        task_desc = " ".join(last_msg.content.split())[:80]
                    else:
                        task_desc = "Idle / Waiting"
            else:
                sess_id = "—"
                sess_title = "None"
                last_act = "—"
                task_desc = "No sessions"

            proc_status = "idle"
            try:
                from swarm.core.cli_run_registry import list_cli_runs

                runs = list_cli_runs(self.user_key, aid)
                if runs:
                    proc_status = f"running (pid {runs[0].pid})"
            except Exception:
                pass

            rows_data.append(
                {
                    "agent_id": aid,
                    "name": agent_meta["name"],
                    "role": role,
                    "latest_session_id": sess_id,
                    "latest_session_title": sess_title,
                    "last_activity": last_act,
                    "current_task": task_desc,
                    "process_status": proc_status,
                }
            )
            table_lines.append(
                f"| {agent_meta['name']} (`{aid}`) | {role} | {sess_title} (`{sess_id}`) | {last_act} | {task_desc} | {proc_status} |"
            )

        return {
            "ok": True,
            "agents": rows_data,
            "status_table": "\n".join(table_lines),
        }

    def get_agent_process_status(self, agent_id: str, tail_lines: int = 20) -> dict[str, Any]:
        """Check live host CLI process status and tail logs (stretch capability)."""
        self.eligible()
        aid = normalize_agent_id(agent_id)
        if not aid:
            raise PrimarySuperpowerError(ERROR_UNKNOWN_AGENT, "agent_id is required")

        from swarm.core.cli_run_registry import list_cli_runs

        runs = list_cli_runs(self.user_key, aid)
        if not runs:
            return {
                "ok": True,
                "agent_id": aid,
                "running": False,
                "pid": None,
                "started_at": None,
                "log_tail": "",
            }

        run = runs[0]
        log_content = ""
        try:
            from swarm.core.paths import get_user_config_dir_for_swarm

            log_dir = get_user_config_dir_for_swarm() / "logs"
            agent_log = log_dir / f"{aid}.log"
            if agent_log.is_file():
                lines = agent_log.read_text(encoding="utf-8", errors="replace").splitlines()
                log_content = "\n".join(lines[-tail_lines:])
        except Exception:
            pass

        return {
            "ok": True,
            "agent_id": aid,
            "running": True,
            "pid": run.pid,
            "started_at": run.started_at,
            "log_tail": log_content,
        }

    def as_callables(self) -> list[Any]:
        """Return callables with names and docstrings."""
        def list_agent_sessions(agent_id: str, limit: int = 50) -> dict[str, Any]:
            """List sessions for another agent with metadata and read-only marking."""
            return self.list_agent_sessions(agent_id, limit=limit)

        def read_session_transcript(
            conversation_id: str,
            limit: int = 50,
            before: int | str | None = None,
        ) -> dict[str, Any]:
            """Read transcript of another agent's session with paging (messages, tool calls/results)."""
            return self.read_session_transcript(conversation_id, limit=limit, before=before)

        def interrogate_agent(
            agent_id: str,
            message: str,
            wait_for_reply: bool = False,
            timeout_seconds: float = 10.0,
        ) -> dict[str, Any]:
            """Send a question or task to another agent's 1:1 session via the A2A mailbox."""
            return self.interrogate_agent(
                agent_id, message, wait_for_reply=wait_for_reply, timeout_seconds=timeout_seconds
            )

        def get_agents_status_summary() -> dict[str, Any]:
            """Produce a cross-agent status table answering what every agent is working on."""
            return self.get_agents_status_summary()

        def get_agent_process_status(agent_id: str, tail_lines: int = 20) -> dict[str, Any]:
            """Check if a CLI agent host process is running and fetch its log tail."""
            return self.get_agent_process_status(agent_id, tail_lines=tail_lines)

        list_agent_sessions.name = LIST_SESSIONS_TOOL
        list_agent_sessions.description = (
            "List sessions for another agent. Returns session IDs, titles, last activity times, "
            "and marks group rooms Primary is not a member of as read-only."
        )
        read_session_transcript.name = READ_TRANSCRIPT_TOOL
        read_session_transcript.description = (
            "Read the transcript of an agent session. Returns messages, tool calls, and results. "
            "Long sessions can be paged with limit and before."
        )
        interrogate_agent.name = INTERROGATE_TOOL
        interrogate_agent.description = (
            "Send an inquiry or task to another agent's 1:1 session via the A2A mailbox. "
            "Rejects posting into non-member group rooms."
        )
        get_agents_status_summary.name = STATUS_SUMMARY_TOOL
        get_agents_status_summary.description = (
            "Build an audit table of what every agent on the rig is working on, based on actual session reads."
        )
        get_agent_process_status.name = PROCESS_STATUS_TOOL
        get_agent_process_status.description = (
            "Check whether a CLI agent's host subprocess is currently alive and fetch recent log lines."
        )

        return [
            list_agent_sessions,
            read_session_transcript,
            interrogate_agent,
            get_agents_status_summary,
            get_agent_process_status,
        ]

    def as_function_tools(self) -> list[Any]:
        """Wrap as openai-agents function_tool objects if the SDK is installed."""
        try:
            from agents import function_tool
        except Exception:
            return []

        callables = self.as_callables()
        return [function_tool(fn) for fn in callables]

    def as_swarm_tools(self) -> list[Any]:
        """Wrap as swarm Tool objects."""
        from swarm.types import Tool

        tools: list[Any] = []
        for fn in self.as_callables():
            tools.append(
                Tool(
                    name=getattr(fn, "name", fn.__name__),
                    func=fn,
                    description=getattr(fn, "description", "") or "",
                )
            )
        return tools

    def tool_objects(self) -> list[Any]:
        """Return tool objects if eligible, or empty list if denied."""
        if not self.is_eligible():
            return []
        return self.as_function_tools() or self.as_swarm_tools()


def attach_to_agent(agent: Any, ctx: PrimarySuperpowerContext) -> list[str]:
    """Attach Primary superpower tools to a single agent object."""
    extras = ctx.tool_objects()
    if not extras:
        return []
    attached: list[str] = []
    target_attrs = []
    if hasattr(agent, "tools"):
        target_attrs.append("tools")
    elif hasattr(agent, "functions"):
        target_attrs.append("functions")
    else:
        target_attrs = ["tools"]

    for attr in target_attrs:
        current = getattr(agent, attr, None)
        if current is None:
            try:
                setattr(agent, attr, [])
                current = getattr(agent, attr)
            except Exception:
                continue
        if not isinstance(current, list):
            continue
        have = {
            str(getattr(t, "name", None) or getattr(t, "__name__", "") or "")
            for t in current
        }
        for tool in extras:
            name = str(getattr(tool, "name", None) or getattr(tool, "__name__", "") or "")
            if not name or name in have:
                continue
            current.append(tool)
            have.add(name)
            if name not in attached:
                attached.append(name)
    return attached


def attach_primary_superpower_tools(blueprint: Any, ctx: PrimarySuperpowerContext) -> list[str]:
    """Attach Primary superpower tools to all agents on a blueprint."""
    attached: list[str] = []
    from swarm.core.agent_lifecycle import _iter_agents

    for agent in _iter_agents(blueprint):
        attached.extend(attach_to_agent(agent, ctx))
    return attached


def install_primary_superpower_on_blueprint(
    blueprint: Any, ctx: PrimarySuperpowerContext
) -> list[str]:
    """Stamp context and wire Primary superpower tools onto blueprint."""
    blueprint._primary_superpower_context = ctx
    if not ctx.is_eligible():
        return []

    original = getattr(blueprint, "create_starting_agent", None)
    if callable(original) and not getattr(blueprint, "_primary_superpower_wrapped", False):

        def wrapped(*args: Any, **kwargs: Any) -> Any:
            agent = original(*args, **kwargs)
            attach_to_agent(agent, ctx)
            return agent

        blueprint.create_starting_agent = wrapped
        blueprint._primary_superpower_wrapped = True

    return attach_primary_superpower_tools(blueprint, ctx)


def context_from_runtime(
    *,
    caller_id: str,
    user: Any = None,
    params: dict[str, Any] | None = None,
    blueprint: Any = None,
    chat_base_dir: Path | None = None,
) -> PrimarySuperpowerContext:
    """Build PrimarySuperpowerContext from runtime request attributes."""
    params = params if isinstance(params, dict) else {}
    explicit_kind = params.get("kind") or params.get("agent_type")
    if isinstance(explicit_kind, str):
        explicit_kind = explicit_kind.strip().lower()
    else:
        explicit_kind = None
    kind = classify_agent_kind(
        caller_id,
        explicit=explicit_kind if explicit_kind in ("api", "cli", "remote", "blueprint") else None,
    )
    from swarm.core.team_isolation import role_of_member

    role = role_of_member(caller_id, None, fallback=params.get("role"))
    meta = getattr(blueprint, "metadata", None) if blueprint is not None else None
    if (not role or role == "default") and isinstance(meta, dict) and meta.get("role"):
        role = meta.get("role")
    role = seat_role_for_wiring(caller_id, declared=role)

    user_key = ""
    if user is not None and getattr(user, "is_authenticated", False):
        try:
            from swarm.core import chat_store

            user_key = chat_store.user_key_for(user)
        except Exception:
            pass

    explicit_allow = bool(params.get("allow_session_review"))

    return PrimarySuperpowerContext(
        caller_id=str(caller_id or "").strip(),
        caller_kind=kind,
        caller_role=normalize_agent_role(role),
        user=user,
        user_key=user_key,
        chat_base_dir=chat_base_dir,
        explicit_allow=explicit_allow,
    )


def install_primary_superpower_for_runtime(
    blueprint: Any,
    *,
    caller_id: str,
    user: Any = None,
    params: dict[str, Any] | None = None,
) -> PrimarySuperpowerContext:
    """Entry point for runtime wireup in chat views and consumers."""
    ctx = context_from_runtime(
        caller_id=caller_id,
        user=user,
        params=params,
        blueprint=blueprint,
    )
    install_primary_superpower_on_blueprint(blueprint, ctx)
    return ctx


__all__ = [
    "ERROR_CALLER_KIND",
    "ERROR_CONVERSATION_RETIRED",
    "ERROR_EMPTY_MESSAGE",
    "ERROR_GROUP_READ_ONLY",
    "ERROR_ROLE",
    "ERROR_UNKNOWN_AGENT",
    "ERROR_UNKNOWN_CONVERSATION",
    "INTERROGATE_TOOL",
    "LIST_SESSIONS_TOOL",
    "PROCESS_STATUS_TOOL",
    "PrimarySuperpowerContext",
    "PrimarySuperpowerError",
    "READ_TRANSCRIPT_TOOL",
    "STATUS_SUMMARY_TOOL",
    "attach_primary_superpower_tools",
    "attach_to_agent",
    "context_from_runtime",
    "install_primary_superpower_for_runtime",
    "install_primary_superpower_on_blueprint",
]
