"""Concurrent one-shot subagent fan-out (#2559).

The LLM only decides to fan out and writes each child's short name and
prompt. This module runs the children, emits harness lifecycle events,
feeds results back, and cancels them with the parent. It is a tool on
spawn-capable seats (Primary), not a new grouping — children are
``delegated_task``.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import threading
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Iterable, TypedDict

from swarm.core.agent_roles import can_review_agent_sessions, normalize_agent_role
from swarm.core.subagent_lifecycle import (
    collapse_tool_calls,
    finished_line,
    started_working_line,
)
from swarm.core.subagent_name import resolve_subagent_name

logger = logging.getLogger(__name__)

SPAWN_TOOL = "spawn_subagents"
WAIT_TOOL = "wait_subagents"
DEFAULT_CONCURRENCY = 8
ENV_CONCURRENCY = "SWARM_SUBAGENT_CONCURRENCY"
ENV_STUB = "SWARM_SUBAGENT_STUB"
ENV_STUB_DELAY = "SWARM_SUBAGENT_STUB_DELAY"

_DEFAULT_STUB_ITEMS = (
    ("Research", "Survey the question."),
    ("Critique", "List the risks."),
    ("Summary", "Write a one-paragraph recommendation."),
)


def stub_enabled() -> bool:
    return os.environ.get(ENV_STUB, "").strip().lower() in {"1", "true", "yes"}


def looks_like_fan_out(text: str) -> bool:
    lowered = str(text or "").lower()
    return "fan out" in lowered or "in parallel" in lowered


def parse_fan_out_prompt(text: str) -> list[dict[str, str]]:
    """Best-effort `{name, prompt}` items from a stub/QA fan-out sentence."""
    import re

    raw = str(text or "").strip()
    items: list[dict[str, str]] = []
    for match in re.finditer(
        r"([A-Z][A-Za-z0-9]+(?:\s+[A-Z][A-Za-z0-9]+){0,2})\s*[—–:-]\s*([^;]+)",
        raw,
    ):
        name = resolve_subagent_name(name=match.group(1).strip())
        prompt = match.group(2).strip().rstrip(".")
        if name and prompt:
            items.append({"name": name, "prompt": prompt})
    if len(items) >= 2:
        return items
    return [{"name": name, "prompt": prompt} for name, prompt in _DEFAULT_STUB_ITEMS]

FAN_OUT_INSTRUCTIONS = (
    "When the user says \"fan out\" or \"in parallel\", call spawn_subagents "
    "with one {name, prompt} item per child. Names are short generic 2-3 word "
    "Title-case task labels, never persona names. The harness runs the children "
    "concurrently and emits lifecycle lines. spawn_subagents returns their ids "
    "immediately and does not include final output. Call wait_subagents before "
    "you use their results."
)

EmitFn = Callable[[dict[str, Any]], Any]
RunnerFn = Callable[["SpawnedChild"], Awaitable[dict[str, Any]]]
WakeFn = Callable[[str, list[dict[str, Any]]], Any]


def concurrency_cap(override: int | None = None) -> int:
    if override is not None:
        try:
            value = int(override)
        except (TypeError, ValueError):
            value = DEFAULT_CONCURRENCY
        return max(1, value)
    raw = os.environ.get(ENV_CONCURRENCY, "")
    try:
        return max(1, int(raw)) if raw else DEFAULT_CONCURRENCY
    except ValueError:
        return DEFAULT_CONCURRENCY


def parse_spawn_items(raw: Any) -> list[dict[str, str]]:
    """Accept a list of {name, prompt} or a JSON string of the same."""
    value = raw
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return []
        try:
            value = json.loads(text)
        except json.JSONDecodeError:
            return []
    if isinstance(value, dict):
        value = [value]
    if not isinstance(value, list):
        return []
    items: list[dict[str, str]] = []
    for entry in value:
        if not isinstance(entry, dict):
            continue
        prompt = str(entry.get("prompt") or entry.get("task") or "").strip()
        name = resolve_subagent_name(
            name=entry.get("name"),
            prompt=prompt,
            agent_id=entry.get("id"),
            role=entry.get("role"),
        )
        if not prompt and not name:
            continue
        items.append({"name": name or "Task", "prompt": prompt or name})
    return items


def parse_wait_ids(raw: Any) -> list[str] | None:
    if raw is None or raw == "":
        return None
    if isinstance(raw, (list, tuple)):
        return [str(item).strip() for item in raw if str(item).strip()]
    text = str(raw).strip()
    if not text:
        return None
    if text.startswith("["):
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError:
            parsed = None
        if isinstance(parsed, list):
            return [str(item).strip() for item in parsed if str(item).strip()]
    return [part.strip() for part in text.split(",") if part.strip()]


class SpawnRequest(TypedDict):
    name: str
    prompt: str


@dataclass
class SpawnedChild:
    id: str
    name: str
    prompt: str
    parent_id: str
    status: str = "running"
    result: str = ""
    error: str = ""
    started_at: float = 0.0
    finished_at: float = 0.0
    events: list[dict[str, Any]] = field(default_factory=list)
    task: asyncio.Task[Any] | None = field(default=None, repr=False)
    # Seat id is the history parent. Stop is per turn: two Primary chats
    # share a seat id and must not cancel each other.
    cancel_key: str = ""
    owner: Any = field(default=None, repr=False)
    tools_disabled: bool = False
    work_scope: str | None = None

    def as_public(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "prompt": self.prompt,
            "parent_id": self.parent_id,
            "status": self.status,
            "result": self.result,
            "error": self.error,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "events": list(self.events),
        }


class SpawnRegistry:
    """Process-wide child index so cancel can find them without the tool ctx."""

    def __init__(self) -> None:
        self.children: dict[str, SpawnedChild] = {}
        self.by_parent: dict[str, list[str]] = {}
        self.by_cancel: dict[str, list[str]] = {}
        self._lock = threading.RLock()

    def register(self, child: SpawnedChild) -> None:
        with self._lock:
            self.children[child.id] = child
            self.by_parent.setdefault(child.parent_id, []).append(child.id)
            key = str(child.cancel_key or "").strip()
            if key:
                self.by_cancel.setdefault(key, []).append(child.id)

    def _remove_id(self, child_id: str) -> None:
        cid = str(child_id or "").strip()
        if not cid:
            return
        with self._lock:
            child = self.children.pop(cid, None)
            if child is not None:
                parent_list = self.by_parent.get(child.parent_id)
                if parent_list:
                    self.by_parent[child.parent_id] = [item for item in parent_list if item != cid]
                    if not self.by_parent[child.parent_id]:
                        self.by_parent.pop(child.parent_id, None)
                key = str(child.cancel_key or "").strip()
                if key and key in self.by_cancel:
                    self.by_cancel[key] = [item for item in self.by_cancel[key] if item != cid]
                    if not self.by_cancel[key]:
                        self.by_cancel.pop(key, None)
            else:
                for parent_id, items in list(self.by_parent.items()):
                    if cid in items:
                        kept = [item for item in items if item != cid]
                        if kept:
                            self.by_parent[parent_id] = kept
                        else:
                            self.by_parent.pop(parent_id, None)
                for key, items in list(self.by_cancel.items()):
                    if cid in items:
                        kept = [item for item in items if item != cid]
                        if kept:
                            self.by_cancel[key] = kept
                        else:
                            self.by_cancel.pop(key, None)

    def finish(self, child_id: str) -> None:
        """Remove a finished or cancelled child from the active process registry."""
        with self._lock:
            self._remove_id(child_id)

    def _take_running(self, ids: Iterable[str]) -> list[SpawnedChild]:
        taken: list[SpawnedChild] = []
        with self._lock:
            for cid in list(ids):
                child = self.children.get(cid)
                if child is None or child.status != "running":
                    continue
                child.status = "cancelled"
                child.finished_at = time.time()
                if child.task is not None and not child.task.done():
                    child.task.cancel()
                else:
                    child.task = None
                self._remove_id(cid)
                taken.append(child)
        return taken

    def get(self, child_id: str) -> SpawnedChild | None:
        with self._lock:
            return self.children.get(child_id)

    def for_parent(self, parent_id: str) -> list[SpawnedChild]:
        with self._lock:
            return [self.children[cid] for cid in self.by_parent.get(parent_id, []) if cid in self.children]

    async def cancel_parent(self, parent_id: str) -> int:
        with self._lock:
            ids = list(self.by_parent.get(str(parent_id or "").strip(), []))
        taken = self._take_running(ids)
        await _emit_cancelled(taken)
        return len(taken)

    async def cancel_turn(self, turn_id: str) -> int:
        key = str(turn_id or "").strip()
        if not key:
            return 0
        with self._lock:
            ids = list(self.by_cancel.get(key, []))
        taken = self._take_running(ids)
        await _emit_cancelled(taken)
        return len(taken)


_REGISTRY = SpawnRegistry()


def registry() -> SpawnRegistry:
    return _REGISTRY


def reset_registry() -> None:
    with _REGISTRY._lock:
        _REGISTRY.children.clear()
        _REGISTRY.by_parent.clear()
        _REGISTRY.by_cancel.clear()


async def _emit_cancelled(children: list[SpawnedChild]) -> None:
    """Tell the client a Stop finished these children. One line per owner."""
    fresh = [child for child in children if not getattr(child, "cancel_emitted", False)]
    for child in fresh:
        child.cancel_emitted = True
    groups: dict[int, list[SpawnedChild]] = {}
    for child in fresh:
        owner = getattr(child, "owner", None)
        groups.setdefault(id(owner), []).append(child)
    for group in groups.values():
        owner = getattr(group[0], "owner", None)
        emit = getattr(owner, "_emit_lifecycle", None)
        if emit is None:
            continue
        try:
            await emit("cancelled", group)
        except Exception:
            logger.debug("subagent cancel emit failed", exc_info=True)


async def cancel_children_for_parent(parent_id: str) -> int:
    """Cancel every running child filed under a seat id.

    Two chats on the same seat share that id. Stop uses
    :func:`cancel_children_for_turn` so it does not take this path.
    """
    return await _REGISTRY.cancel_parent(str(parent_id or "").strip())


async def cancel_children_for_turn(turn_id: str) -> int:
    """Cancel the children of one chat turn, and no other turn."""
    return await _REGISTRY.cancel_turn(str(turn_id or "").strip())


def current_turn_cancel_key() -> str:
    """The open socket turn's id, or empty when this task has no turn."""
    try:
        from swarm.consumers import _TURN_STATE_CTX
    except Exception:
        return ""
    turn = _TURN_STATE_CTX.get()
    if turn is None:
        return ""
    return str(getattr(turn, "turn_id", "") or "").strip()


_PARENT_ONLY_TOOLS = frozenset(
    {
        SPAWN_TOOL,
        WAIT_TOOL,
        "ask_user",
        "add_reaction",
        "respond_with_reaction",
        "create_agent",
        "archive_agent",
        "restore_agent",
        "list_archived_agents",
        "create_section",
        "rename_section",
        "archive_section",
        "move_agent_to_section",
        "set_talk_acl",
        "set_section_folder",
        "list_sections",
        "send_message",
        "interrogate_agent",
    }
)


def _child_tool_name(tool: Any) -> str:
    return str(getattr(tool, "name", None) or getattr(tool, "__name__", "") or "").strip()


def build_child_agent(child: SpawnedChild) -> Any:
    """Build a non-interactive child Agent using the parent seat's model, tools, and sandbox."""
    from agents import Agent

    owner = getattr(child, "owner", None)
    blueprint = getattr(owner, "blueprint", None) if owner is not None else None
    owner_params = getattr(owner, "params", None) if owner is not None else None
    params_dict = dict(owner_params) if isinstance(owner_params, dict) else {}
    if getattr(owner, "requires_user_request", False):
        model = getattr(owner, "authorized_worker_model", None)
        if not model or not child.tools_disabled:
            raise ValueError("The requested worker has no verified text-only model.")
        return Agent(name=child.name or "subagent",
                     instructions="Complete the task and return a concise result.",
                     model=model, tools=[], mcp_servers=[])

    model_instance = None
    parent_tools: list[Any] = []
    mcp_servers: list[Any] = []
    seen_tools: set[str] = set()

    if blueprint is not None:
        get_model = getattr(blueprint, "_get_model_instance", None)
        resolve_prof = getattr(blueprint, "_resolve_llm_profile", None)
        if callable(get_model) and callable(resolve_prof):
            try:
                model_instance = get_model(resolve_prof())
            except Exception:
                logger.debug("subagent model resolution from blueprint failed", exc_info=True)

        try:
            from swarm.core.agent_lifecycle import _iter_agents

            for parent_agent in _iter_agents(blueprint):
                if model_instance is None:
                    parent_model = getattr(parent_agent, "model", None)
                    if parent_model is not None:
                        model_instance = parent_model
                for srv in getattr(parent_agent, "mcp_servers", None) or []:
                    if srv not in mcp_servers:
                        mcp_servers.append(srv)
                for tool in getattr(parent_agent, "tools", None) or []:
                    tname = _child_tool_name(tool)
                    if not tname or tname in _PARENT_ONLY_TOOLS or tname in seen_tools:
                        continue
                    seen_tools.add(tname)
                    parent_tools.append(tool)
        except Exception:
            logger.debug("subagent parent agent inspection failed", exc_info=True)

        if getattr(blueprint, "enable_terminal_commands", False):
            try:
                from swarm.core.blueprint_base import _SHELL_TOOL_NAMES, _shell_command_tool

                if not (seen_tools & set(_SHELL_TOOL_NAMES)):
                    shell_tool = _shell_command_tool()
                    if shell_tool is not None:
                        sname = _child_tool_name(shell_tool)
                        if sname and sname not in _PARENT_ONLY_TOOLS:
                            seen_tools.add(sname)
                            parent_tools.append(shell_tool)
            except Exception:
                logger.debug("subagent terminal tool attach failed", exc_info=True)

        try:
            from swarm.core.sandbox import SandboxManager
            from swarm.core.sandbox.opt_in import effective_sandbox_config

            cfg = getattr(blueprint, "_config", None) or getattr(blueprint, "config", None)
            bp_params = getattr(blueprint, "_params", None)
            merged_params = {
                **(bp_params if isinstance(bp_params, dict) else {}),
                **params_dict,
            }
            sandbox_opt = merged_params.get("sandbox")
            if sandbox_opt is None:
                effective = effective_sandbox_config(
                    cfg if isinstance(cfg, dict) else {}, merged_params
                )
                if effective is not None:
                    sandbox_opt = dict(effective)
            if sandbox_opt:
                sb_mgr = SandboxManager.from_option(sandbox_opt)
                if sb_mgr.tools_enabled():
                    for sb_tool in sb_mgr.as_function_tools():
                        tname = _child_tool_name(sb_tool)
                        if not tname or tname in _PARENT_ONLY_TOOLS or tname in seen_tools:
                            continue
                        seen_tools.add(tname)
                        parent_tools.append(sb_tool)
        except Exception:
            logger.debug("subagent sandbox attach failed", exc_info=True)

    instructions = (
        "You are a one-shot helper. Complete the task. Do not ask questions. "
        "Return a concise final result."
    )
    try:
        from swarm.core.operator_profile import instructions_with_about_me

        instructions = instructions_with_about_me(instructions)
    except Exception:
        pass

    agent_kwargs: dict[str, Any] = {
        "name": child.name or "subagent",
        "instructions": instructions,
        "tools": [] if child.tools_disabled else parent_tools,
        "mcp_servers": [] if child.tools_disabled else mcp_servers,
    }
    if model_instance is not None:
        agent_kwargs["model"] = model_instance
    agent = Agent(**agent_kwargs)
    try:
        from swarm.core.agent_roles import attach_role

        attach_role(agent, "default")
    except Exception:
        pass
    return agent


def without_waited_children(ctx: Any, results: Iterable[Any] | None) -> list[Any]:
    """Drop children whose results ``wait_subagents`` already returned.

    The idle follow-up is for batches the model did not wait for. A later
    spawn clears the blanket ``waited`` flag, which used to put an
    already-returned batch back into that follow-up.
    """
    items = list(results or [])
    waited = getattr(ctx, "_waited_ids", None) if ctx is not None else None
    if not waited:
        return items
    waited_ids = {str(item) for item in waited if str(item).strip()}
    if not waited_ids:
        return items
    kept: list[Any] = []
    for item in items:
        if isinstance(item, dict):
            child_id = str(item.get("id") or "").strip()
            if child_id and child_id in waited_ids:
                continue
        kept.append(item)
    return kept


def format_subagent_wake_message(results: Iterable[dict[str, Any]]) -> str:
    """Format completed one-shot child results to wake an idle parent turn."""
    lines = ["Subagent results:"]
    for item in results:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or item.get("id") or "Subagent").strip()
        status = str(item.get("status") or "completed").strip()
        body = str(item.get("result") or item.get("error") or "").strip()
        if body:
            lines.append(f"- {name} ({status}): {body}")
        else:
            lines.append(f"- {name} ({status})")
    return "\n".join(lines)


async def llm_oneshot_runner(child: SpawnedChild) -> dict[str, Any]:
    """Run one child as a non-interactive Agent turn on the existing runtime."""
    try:
        from agents import Runner
    except Exception as exc:
        return {"ok": False, "error": f"agents_sdk_unavailable:{exc}", "output": ""}
    try:
        agent = build_child_agent(child)
        result = await Runner.run(agent, child.prompt)
        output = str(getattr(result, "final_output", None) or "").strip()
        events: list[dict[str, Any]] = []
        new_items = getattr(result, "new_items", None)
        if isinstance(new_items, list):
            for item in new_items:
                name = getattr(item, "name", None) or getattr(getattr(item, "raw_item", None), "name", None)
                if name:
                    events.append({"kind": "tool", "name": str(name)})
        if not output:
            return {"ok": False, "error": "Worker returned no final text.", "output": "", "events": events}
        return {"ok": True, "output": output, "events": events}
    except Exception as exc:
        logger.debug("oneshot subagent run failed", exc_info=True)
        return {"ok": False, "error": str(exc), "output": ""}


async def stub_runner(child: SpawnedChild, delay_s: float | None = None) -> dict[str, Any]:
    """Deterministic one-shot used by tests and the stub model path."""
    delay = delay_s
    if delay is None:
        raw = os.environ.get(ENV_STUB_DELAY, "0.05")
        try:
            delay = float(raw)
        except ValueError:
            delay = 0.05
    await asyncio.sleep(max(0.0, delay))
    events = [
        {"kind": "tool", "name": "write_file", "output": f"{child.name}: notes"},
        {"kind": "tool", "name": "run_command", "output": "ok"},
    ]
    return {
        "ok": True,
        "output": f"{child.name} completed.",
        "events": events,
    }


def delayed_stub_runner(delay_s: float = 3.0) -> RunnerFn:
    async def _run(child: SpawnedChild) -> dict[str, Any]:
        return await stub_runner(child, delay_s=delay_s)

    return _run


async def _maybe_await(value: Any) -> Any:
    if asyncio.iscoroutine(value) or asyncio.isfuture(value):
        return await value
    return value


class SpawnSubagentsContext:
    """Runtime context and tool executor for concurrent one-shot children."""

    def __init__(
        self,
        *,
        parent_id: str,
        caller_role: str = "default",
        conversation_id: str = "",
        explicit_allow: bool = False,
        max_concurrency: int | None = None,
        emit: EmitFn | None = None,
        runner: RunnerFn | None = None,
        wake: WakeFn | None = None,
        cancel_event: asyncio.Event | None = None,
        cancel_key: str = "",
        blueprint: Any = None,
        params: dict[str, Any] | None = None,
    ) -> None:
        self.parent_id = str(parent_id or "").strip()
        self.caller_role = normalize_agent_role(caller_role)
        self.conversation_id = str(conversation_id or "").strip()
        self.explicit_allow = bool(explicit_allow)
        self.max_concurrency = concurrency_cap(max_concurrency)
        self.emit = emit
        self.runner = runner
        self.wake = wake
        self.cancel_event = cancel_event
        self.cancel_key = str(cancel_key or "").strip()
        self.blueprint = blueprint
        self.params = dict(params) if isinstance(params, dict) else {}
        self._semaphore = asyncio.Semaphore(self.max_concurrency)
        self._batch_ids: list[str] = []
        self._wake_batch_ids: list[str] = []
        self._children: dict[str, SpawnedChild] = {}
        self.waited: bool = False
        self.disable_child_tools = False
        self.max_spawn_batch: int | None = None
        self.requires_user_request = False
        self.authorized_spawn: SpawnRequest | None = None
        self.authorized_worker_model: Any | None = None
        # Ids whose results wait_subagents already returned to the model.
        # A later spawn clears `waited`, so the idle wake must not use that
        # flag: it would repeat this batch in the follow-up.
        self._waited_ids: set[str] = set()
        # One entry per batch id tuple that has already been handed to wake.
        # A later spawn must not clear this: that both repeated finished
        # batches and dropped an earlier batch that was still running.
        self._woken_batches: set[tuple[str, ...]] = set()

    def is_eligible(self) -> bool:
        return can_review_agent_sessions(self.caller_role, explicit_allow=self.explicit_allow)

    def _child_id(self, name: str, index: int) -> str:
        slug = "".join(ch.lower() if ch.isalnum() else "-" for ch in name).strip("-")
        slug = slug or "task"
        return f"sub-{slug}-{uuid.uuid4().hex[:8]}-{index}"

    async def _emit(self, payload: dict[str, Any]) -> None:
        if self.emit is None:
            return
        try:
            await _maybe_await(self.emit(payload))
        except Exception:
            logger.debug("subagent lifecycle emit failed", exc_info=True)

    async def _emit_lifecycle(
        self,
        phase: str,
        children: list[SpawnedChild],
        *,
        tool_names: Iterable[str] | None = None,
    ) -> None:
        names = [child.name for child in children]
        ids = [child.id for child in children]
        if phase == "started":
            text = started_working_line(names)
        elif phase == "cancelled":
            text = finished_line(names, cancelled=True)
        else:
            text = finished_line(names, failed=phase == "failed")
        payload: dict[str, Any] = {
            "type": "subagent_lifecycle",
            "phase": phase,
            "names": names,
            "ids": ids,
            "text": text,
            "parent_id": self.parent_id,
        }
        collected = list(tool_names or [])
        if not collected:
            for child in children:
                for event in child.events:
                    if event.get("kind") == "tool" and event.get("name"):
                        collected.append(str(event["name"]))
        summary = collapse_tool_calls(collected)
        if summary:
            payload["tool_summary"] = {
                "text": summary,
                "details": [{"name": name} for name in collected],
            }
        payload["children"] = [
            {
                "id": child.id,
                "name": child.name,
                "prompt": child.prompt,
                "result": child.result,
                "status": child.status,
                "events": list(child.events),
                "started_at": child.started_at,
                "finished_at": child.finished_at,
            }
            for child in children
        ]
        await self._emit(payload)

    async def _run_one(self, child: SpawnedChild) -> None:
        child.started_at = time.time()
        runner = self.runner
        if runner is None:
            if os.environ.get(ENV_STUB, "").strip().lower() in {"1", "true", "yes"}:
                runner = stub_runner
            else:
                runner = llm_oneshot_runner
        try:
            try:
                async with self._semaphore:
                    if self.cancel_event is not None and self.cancel_event.is_set():
                        child.status = "cancelled"
                        child.finished_at = time.time()
                        if not getattr(child, "cancel_emitted", False):
                            child.cancel_emitted = True
                            await self._emit_lifecycle("cancelled", [child])
                        return
                    result = await runner(child)
                    if child.status == "cancelled":
                        return
            except asyncio.CancelledError:
                child.status = "cancelled"
                child.finished_at = time.time()
                raise
            except Exception as exc:
                child.status = "failed"
                child.error = str(exc)
                child.finished_at = time.time()
                await self._emit_lifecycle("failed", [child])
                return
            output = ""
            events: list[dict[str, Any]] = []
            if isinstance(result, dict):
                output = str(result.get("output") or result.get("result") or "")
                raw_events = result.get("events")
                if isinstance(raw_events, list):
                    events = [e for e in raw_events if isinstance(e, dict)]
                if result.get("ok") is False:
                    child.status = "failed"
                    child.error = str(result.get("error") or output or "failed")
            else:
                output = str(result or "")
            child.events.extend(events)
            child.result = output
            child.finished_at = time.time()
            if child.status == "running":
                child.status = "completed"
            phase = "failed" if child.status == "failed" else "finished"
            await self._emit_lifecycle(phase, [child])
        finally:
            child.task = None
            _REGISTRY.finish(child.id)

    async def spawn_subagents(self, items: Any, wait: bool = False) -> dict[str, Any]:
        """Start one-shot children concurrently and return their ids immediately."""
        if not self.is_eligible():
            return {
                "ok": False,
                "error": "role_forbidden",
                "message": f"Role {self.caller_role!r} cannot spawn subagents",
                "ids": [],
                "children": [],
            }
        parsed = parse_spawn_items(items)
        if self.requires_user_request and (
            self.authorized_spawn is None or not self.authorized_worker_model
            or wait or parsed != parse_spawn_items([self.authorized_spawn])
        ):
            return {"ok": False, "error": "worker_request_not_authorized", "ids": [], "children": []}
        if not parsed:
            return {"ok": False, "error": "empty_items", "message": "No {name, prompt} items", "ids": [], "children": []}
        if self.max_spawn_batch is not None and len(parsed) + len(self._batch_ids) > self.max_spawn_batch:
            return {"ok": False, "error": "too_many_workers", "ids": [], "children": []}
        if self.cancel_event is not None and self.cancel_event.is_set():
            return {"ok": False, "error": "cancelled", "message": "Parent turn was cancelled", "ids": [], "children": []}

        self.waited = False
        children: list[SpawnedChild] = []
        current_batch_ids: list[str] = []
        from swarm.core.coordination import active_direct_scope
        for index, item in enumerate(parsed):
            child = SpawnedChild(
                id=self._child_id(item["name"], index),
                name=item["name"],
                prompt=item["prompt"],
                parent_id=self.parent_id,
                started_at=time.time(),
                cancel_key=self.cancel_key,
                owner=self,
                tools_disabled=self.disable_child_tools,
                work_scope=active_direct_scope(),
            )
            _REGISTRY.register(child)
            self._children[child.id] = child
            children.append(child)
            self._batch_ids.append(child.id)
            current_batch_ids.append(child.id)
        self._wake_batch_ids = current_batch_ids

        await self._emit_lifecycle("started", children)
        # Yield so the mux can flush the started frame while children run.
        await asyncio.sleep(0)

        for child in children:
            child.task = asyncio.create_task(self._run_one(child), name=f"subagent:{child.id}")

        if wait:
            await self.wait_subagents([child.id for child in children])
        else:
            batch_ids = list(current_batch_ids)
            for child in children:
                child.task.add_done_callback(
                    lambda _task, ids=batch_ids: self._maybe_wake(ids)
                )

        return {
            "ok": True,
            "ids": [child.id for child in children],
            "children": [child.as_public() for child in children],
            "max_concurrency": self.max_concurrency,
        }

    def spawned_ids(self) -> tuple[str, ...]:
        return tuple(self._batch_ids)

    def _lookup_child(self, child_id: str) -> SpawnedChild | None:
        # The process registry is for cancellation, never for reading results.
        return self._children.get(child_id)

    def _maybe_wake(self, batch_ids: list[str] | None = None) -> None:
        """Wake once for this batch, when every child in it has left ``running``.

        The done callback closes over that spawn's ids. Looking at the latest
        batch instead drops an earlier batch that is still running, and looking
        at every id ever spawned repeats a batch that already woke.
        """
        if batch_ids is None:
            ids = list(self._wake_batch_ids)
        else:
            ids = [str(cid) for cid in batch_ids if str(cid).strip()]
        if not ids:
            return
        key = tuple(ids)
        if key in self._woken_batches:
            return
        children = [self._lookup_child(cid) for cid in ids]
        live = [child for child in children if child is not None]
        if not live or any(child.status == "running" for child in live):
            return
        self._woken_batches.add(key)
        results = [child.as_public() for child in live]
        if self.wake is None:
            return
        try:
            result = self.wake(self.parent_id, results)
            if asyncio.iscoroutine(result) or asyncio.isfuture(result):
                try:
                    loop = asyncio.get_running_loop()
                except RuntimeError:
                    return
                loop.create_task(result)
        except Exception:
            logger.debug("subagent wake failed", exc_info=True)

    async def wait_subagents(self, ids: Any = None) -> dict[str, Any]:
        if not self.is_eligible():
            return {"ok": False, "error": "role_forbidden", "ids": [], "children": []}
        self.waited = True
        wanted = parse_wait_ids(ids)
        if wanted is None:
            wanted = list(self._batch_ids)
        tasks: list[asyncio.Task[Any]] = []
        children: list[SpawnedChild] = []
        for cid in wanted:
            child = self._lookup_child(cid)
            if child is None:
                continue
            children.append(child)
            if child.task is not None and not child.task.done():
                tasks.append(child.task)
        # Record these ids before awaiting. A child that finishes during the
        # wait calls the wake callback, and the callback has to see the id.
        self._waited_ids.update(child.id for child in children)
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        for child in children:
            child.task = None
            _REGISTRY.finish(child.id)
        self._maybe_wake([child.id for child in children])
        return {
            "ok": True,
            "ids": [child.id for child in children],
            "children": [child.as_public() for child in children],
        }

    def as_callables(self) -> list[Any]:
        async def spawn_subagents(items: Any, wait: bool = False) -> dict[str, Any]:
            """Spawn concurrent one-shot subagents. Each item is {name, prompt}."""
            return await self.spawn_subagents(items, wait=wait)

        async def wait_subagents(ids: Any = "") -> dict[str, Any]:
            """Wait for children spawned during this turn (all if ids is empty)."""
            return await self.wait_subagents(ids)

        spawn_subagents.name = SPAWN_TOOL
        spawn_subagents.description = (
            "Fan out concurrent one-shot subagents. Pass a list of {name, prompt} "
            "items. Returns their ids immediately, while the children are still "
            "running and before any final output exists. Call wait_subagents "
            "before using their results. Use when the user says fan out or in "
            "parallel."
        )
        wait_subagents.name = WAIT_TOOL
        wait_subagents.description = (
            "Wait until spawned subagents finish and return their final outputs. "
            "Omit ids to wait on every child spawned during this turn. Call this after "
            "spawn_subagents and before using a child's result."
        )
        return [spawn_subagents, wait_subagents]

    def as_function_tools(self) -> list[Any]:
        try:
            from agents import function_tool
        except Exception:
            return []
        return [
            function_tool(self._typed_spawn, name_override=SPAWN_TOOL),
            function_tool(self._typed_wait, name_override=WAIT_TOOL),
        ]

    async def _typed_spawn(self, items: list[SpawnRequest], wait: bool = False) -> str:
        """Start temporary workers and return their IDs. Wait to receive their results.

        Args:
            items: One name and concrete task prompt per temporary worker.
            wait: Use false when calling the wait tool separately.
        """
        return json.dumps(await self.spawn_subagents(items, wait=wait), ensure_ascii=False)

    async def _typed_wait(self, ids: list[str] | None = None) -> str:
        """Wait for temporary workers from this turn and retrieve their results.

        Args:
            ids: Worker IDs from spawn_subagents, or null for all workers from this turn.
        """
        return json.dumps(await self.wait_subagents(ids), ensure_ascii=False)

    def as_swarm_tools(self) -> list[Any]:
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
        if not self.is_eligible() or self.requires_user_request:
            return []
        return self.as_function_tools() or self.as_swarm_tools()


def attach_to_agent(agent: Any, ctx: SpawnSubagentsContext) -> list[str]:
    extras = ctx.tool_objects()
    if not extras:
        return []
    attached: list[str] = []
    current = getattr(agent, "tools", None)
    if current is None:
        try:
            setattr(agent, "tools", [])
            current = agent.tools
        except Exception:
            return []
    if not isinstance(current, list):
        return []
    have = {
        str(getattr(tool, "name", None) or getattr(tool, "__name__", "") or "")
        for tool in current
    }
    for tool in extras:
        name = str(getattr(tool, "name", None) or getattr(tool, "__name__", "") or "")
        if not name or name in have:
            continue
        current.append(tool)
        have.add(name)
        attached.append(name)
    instructions = getattr(agent, "instructions", None)
    if isinstance(instructions, str) and FAN_OUT_INSTRUCTIONS not in instructions:
        try:
            agent.instructions = f"{instructions.rstrip()}\n\n{FAN_OUT_INSTRUCTIONS}"
        except Exception:
            pass
    return attached


def attach_spawn_subagents_tools(blueprint: Any, ctx: SpawnSubagentsContext) -> list[str]:
    attached: list[str] = []
    from swarm.core.agent_lifecycle import _iter_agents

    for agent in _iter_agents(blueprint):
        attached.extend(attach_to_agent(agent, ctx))
    return attached


def install_spawn_subagents_on_blueprint(blueprint: Any, ctx: SpawnSubagentsContext) -> list[str]:
    if ctx.blueprint is None:
        ctx.blueprint = blueprint
    blueprint._spawn_subagents_context = ctx
    ctx.requires_user_request = getattr(blueprint, "spawn_requires_user_request", False) is True
    if not ctx.is_eligible() or ctx.requires_user_request:
        return []
    original = getattr(blueprint, "create_starting_agent", None)
    if callable(original) and not getattr(blueprint, "_spawn_subagents_wrapped", False):

        def wrapped(*args: Any, **kwargs: Any) -> Any:
            agent = original(*args, **kwargs)
            attach_to_agent(agent, ctx)
            return agent

        blueprint.create_starting_agent = wrapped
        blueprint._spawn_subagents_wrapped = True
    return attach_spawn_subagents_tools(blueprint, ctx)


def context_from_runtime(
    *,
    caller_id: str,
    params: dict[str, Any] | None = None,
    blueprint: Any = None,
    emit: EmitFn | None = None,
    runner: RunnerFn | None = None,
    wake: WakeFn | None = None,
    cancel_event: asyncio.Event | None = None,
    cancel_key: str = "",
) -> SpawnSubagentsContext:
    params = params if isinstance(params, dict) else {}
    from swarm.core.team_isolation import role_of_member
    from swarm.core.agent_roles import seat_role_for_wiring

    role = role_of_member(caller_id, None, fallback=params.get("role"))
    meta = getattr(blueprint, "metadata", None) if blueprint is not None else None
    if (not role or role == "default") and isinstance(meta, dict) and meta.get("role"):
        role = meta.get("role")
    role = seat_role_for_wiring(caller_id, declared=role)
    cap = params.get("subagent_concurrency") or params.get("max_concurrency")
    try:
        cap_int = int(cap) if cap is not None else None
    except (TypeError, ValueError):
        cap_int = None
    return SpawnSubagentsContext(
        parent_id=str(caller_id or "").strip(),
        caller_role=normalize_agent_role(role),
        conversation_id=str(params.get("conversation_id") or ""),
        explicit_allow=bool(params.get("allow_spawn_subagents") or params.get("allow_session_review")),
        max_concurrency=cap_int,
        emit=emit,
        runner=runner,
        wake=wake,
        cancel_event=cancel_event,
        cancel_key=cancel_key,
        blueprint=blueprint,
        params=params,
    )


def install_spawn_subagents_for_runtime(
    blueprint: Any,
    *,
    caller_id: str,
    params: dict[str, Any] | None = None,
    emit: EmitFn | None = None,
    runner: RunnerFn | None = None,
    wake: WakeFn | None = None,
    cancel_event: asyncio.Event | None = None,
    cancel_key: str = "",
) -> SpawnSubagentsContext:
    ctx = context_from_runtime(
        caller_id=caller_id,
        params=params,
        blueprint=blueprint,
        emit=emit,
        runner=runner,
        wake=wake,
        cancel_event=cancel_event,
        cancel_key=cancel_key,
    )
    install_spawn_subagents_on_blueprint(blueprint, ctx)
    return ctx


__all__ = [
    "DEFAULT_CONCURRENCY",
    "ENV_CONCURRENCY",
    "ENV_STUB",
    "FAN_OUT_INSTRUCTIONS",
    "SPAWN_TOOL",
    "WAIT_TOOL",
    "SpawnSubagentsContext",
    "SpawnedChild",
    "attach_spawn_subagents_tools",
    "attach_to_agent",
    "build_child_agent",
    "cancel_children_for_parent",
    "cancel_children_for_turn",
    "current_turn_cancel_key",
    "concurrency_cap",
    "context_from_runtime",
    "delayed_stub_runner",
    "format_subagent_wake_message",
    "without_waited_children",
    "install_spawn_subagents_for_runtime",
    "install_spawn_subagents_on_blueprint",
    "looks_like_fan_out",
    "parse_fan_out_prompt",
    "parse_spawn_items",
    "registry",
    "reset_registry",
    "stub_enabled",
    "stub_runner",
]
