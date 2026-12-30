"""REQ-138 — cross-tool session hop (quota hop; no copy-paste).

Every CLI/API dropdown switch starts a **new** backend session and seeds it
with condensed prior context from the swarm thread. Switching back is also a
new session — never resume or patch the earlier native session.

Manual switch only. No automated quota failover. Secrets and tool noise are
omitted from the injected blob. Provider list/resume stays the
way to *attach* a native session; hop is the way to *leave* one.
"""

from __future__ import annotations

import json
import logging
import re
from contextlib import contextmanager
from contextvars import ContextVar
from hashlib import sha256
from typing import Any, Callable
from uuid import uuid4

from filelock import FileLock

from swarm.core import chat_store, cli_catalog
from swarm.core.cli_sessions import (
    clear_cli_session,
    sanitize_cli_session_id,
    session_notice_text,
)

logger = logging.getLogger(__name__)

HOP_KIND = "context_carried"
HOP_OBJECT = "cli_session_hop"
HOP_MODES = frozenset({"summary", "full"})
DEFAULT_HOP_MODE = "summary"
DEFAULT_TOKEN_BUDGET = 4000
FULL_TOKEN_BUDGET = 16_000
MAX_TOKEN_BUDGET = 128_000
MIN_TOKEN_BUDGET = 64
CONTEXT_KIND = "context_carried"

RunExport = Callable[[list[str], float], tuple[int | None, str, str]]

_SECRET_PATTERNS = (
    re.compile(r"\bsk-[A-Za-z0-9_-]{8,}\b"),
    re.compile(r"\bgsk_[A-Za-z0-9_-]{8,}\b"),
    re.compile(r"\bxai-[A-Za-z0-9_-]{8,}\b"),
    re.compile(r"\bAIza[0-9A-Za-z_-]{8,}\b"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b"),
    re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b"),
    re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b"),
    re.compile(r"\bBearer\s+[A-Za-z0-9._\-]+\b", re.IGNORECASE),
    re.compile(
        r"(?i)\b(api[_-]?key|access[_-]?token|secret|password)\s*[:=]\s*\S+"
    ),
)
_TOOL_ROLES = frozenset({"tool", "function"})
_TOOL_KINDS = frozenset(
    {"tool", "tool_call", "tool_result", "function_call", "tool_output"}
)
_OMITTED = ("secrets", "tool_noise")


def normalize_hop_mode(raw: Any) -> str:
    text = str(raw or "").strip().lower()
    if text in ("condensed", "compact"):
        return DEFAULT_HOP_MODE
    if text in HOP_MODES:
        return text
    return DEFAULT_HOP_MODE


def resolve_token_budget(mode: str, token_budget: Any = None) -> int:
    if token_budget is not None and str(token_budget).strip() != "":
        try:
            value = int(token_budget)
        except (TypeError, ValueError):
            value = DEFAULT_TOKEN_BUDGET if mode != "full" else FULL_TOKEN_BUDGET
    else:
        value = FULL_TOKEN_BUDGET if mode == "full" else DEFAULT_TOKEN_BUDGET
    return max(MIN_TOKEN_BUDGET, min(value, MAX_TOKEN_BUDGET))


def redact_injection_text(text: str) -> str:
    """Strip secret-shaped tokens from an injection blob. Never store raw secrets."""
    blob = text or ""
    for pattern in _SECRET_PATTERNS:
        blob = pattern.sub("[REDACTED]", blob)
    try:
        from swarm.utils.redact import redact_uri_credentials

        blob = redact_uri_credentials(blob)
    except Exception:
        pass
    return blob


def is_tool_noise(row: Any) -> bool:
    """True for tool/progress chrome that must not seed the next CLI."""
    if not isinstance(row, dict):
        return True
    role = str(row.get("role") or row.get("sender") or "").strip().lower()
    if role in _TOOL_ROLES:
        return True
    if row.get("tool_calls") or row.get("tool_call_id"):
        return True
    kind = str(row.get("kind") or row.get("source_kind") or "").strip().lower()
    if kind in _TOOL_KINDS:
        return True
    if role in ("status", "info"):
        return True
    if kind in {"prior_history", CONTEXT_KIND, "hop"}:
        return True
    return False


def turns_for_injection(
    messages: list[dict[str, Any]] | None, *, include_sequence: bool = False
) -> list[dict[str, Any]]:
    """User/assistant/system turns only. Chrome, tools, and empty rows dropped."""
    from swarm.core.transcript_roles import is_chrome_message, is_ui_only_item

    out: list[dict[str, Any]] = []
    for row in messages or []:
        if not isinstance(row, dict):
            continue
        if is_tool_noise(row) or is_chrome_message(row) or is_ui_only_item(row):
            continue
        role = str(row.get("role") or "user").strip().lower()
        if role not in ("user", "assistant", "system", "developer"):
            continue
        content = redact_injection_text(str(row.get("content") or "")).strip()
        if not content:
            continue
        turn = {"role": role, "content": content}
        seq = row.get("seq")
        if include_sequence and isinstance(seq, int) and not isinstance(seq, bool):
            turn["seq"] = seq
        out.append(turn)
    return out


def estimate_tokens(text: str, model: str = "gpt-4") -> int:
    """tiktoken when available; word-count fallback. Never raises."""
    blob = text or ""
    if not blob:
        return 0
    try:
        from swarm.utils.context_utils import get_token_count

        return max(0, int(get_token_count(blob, model)))
    except Exception:
        return max(1, len(blob.split()) + 5)


def _header(from_cli: str, to_cli: str, mode: str) -> str:
    return (
        f"[Carried context from {from_cli} → {to_cli} — {mode}. "
        "Secrets and tool noise omitted.]"
    )


def _render_turns(turns: list[dict[str, Any]]) -> str:
    if not turns:
        return ""
    if len(turns) == 1:
        return turns[0]["content"]
    lines = [f"{row['role'].upper()}: {row['content']}" for row in turns]
    return "\n\n".join(lines)


def build_injection_payload(
    messages: list[dict[str, Any]] | None,
    *,
    from_cli: str,
    to_cli: str,
    mode: str = DEFAULT_HOP_MODE,
    token_budget: Any = None,
) -> dict[str, Any]:
    """Condense a swarm transcript into a redacted injection blob."""
    hop_mode = normalize_hop_mode(mode)
    budget = resolve_token_budget(hop_mode, token_budget)
    source = str(from_cli or "").strip() or "prior"
    target = str(to_cli or "").strip() or "next"
    header = redact_injection_text(_header(source, target, hop_mode))

    def fits(text: str) -> bool:
        # The byte limit also bounds unbroken text when token counting falls
        # back to words or the destination uses a different tokenizer.
        return (
            len(text.encode("utf-8", errors="replace")) <= budget * 4
            and estimate_tokens(text) <= budget
        )

    if not fits(header):
        header = _header("prior", "next", hop_mode)
    turns = turns_for_injection(messages, include_sequence=True)
    kept: list[dict[str, Any]] = []
    clipped_sequence = None
    clipped = False
    text = header
    # Newest turns first so a budget cut keeps the end of the task.
    for row in reversed(turns):
        candidate = [row, *kept]
        rendered = f"{header}\n\n{_render_turns(candidate)}"
        if fits(rendered):
            kept, text = candidate, rendered
        elif not kept:
            # Redaction already ran on the full turn, so clipping halfway
            # through a credential cannot leave a fragment in the seed.
            content = row["content"]
            low, high = 1, min(len(content), budget * 4)
            while low <= high:
                end = (low + high) // 2
                clipped = content[:end].rstrip()
                if fits(rendered := f"{header}\n\n{clipped} […]"):
                    kept, text = [{**row, "content": f"{clipped} […]"}], rendered
                    clipped_sequence = row.get("seq")
                    clipped = True
                    low = end + 1
                else:
                    high = end - 1
    tokens = estimate_tokens(text)
    return {
        "text": text,
        "mode": hop_mode,
        "tokens": tokens,
        "token_budget": budget,
        "turn_count": len(kept),
        "source_sequences": [turn["seq"] for turn in kept if "seq" in turn],
        "clipped_sequence": clipped_sequence,
        "clipped": clipped,
        "omitted_turn_count": len(turns) - len(kept),
        "omitted": list(_OMITTED),
        "from_cli": source,
        "to_cli": target,
        "empty": not bool(kept),
    }


def hop_notice_text(
    from_cli: str,
    to_cli: str,
    *,
    mode: str,
    tokens: int,
    empty: bool = False,
    export_warning: str | None = None,
) -> str:
    """Single CLI-toggle status line (REQ-866). Includes ``(from → to)``."""
    head = (
        f"{session_notice_text(to_cli, resumed=False).rstrip('.')} "
        f"({from_cli} → {to_cli})."
    )
    if empty and export_warning:
        return f"{head} {export_warning} Nothing to carry."
    if empty:
        return f"{head} No prior context to carry from {from_cli}."
    line = f"{head} Carried {mode} context ({tokens} tokens)."
    if export_warning:
        return f"{line} {export_warning}"
    return line


def carried_summary_record(
    payload: dict[str, Any] | None,
    *,
    from_cli: str,
    to_cli: str,
) -> dict[str, Any] | None:
    """The inspectable body of a hop, or ``None`` when nothing was carried.

    This is the half of the boundary marker that used to be missing: the
    notice says *that* context was carried, this says *what*. It is recorded on
    the ``context_carried`` ui event rather than on a model turn, because it is
    a boundary marker — it must never be re-sent to the model, and
    ``messages_for_model`` drops the whole ``status``/``info`` side channel.

    ``None`` for an empty payload is load-bearing, not a convenience: the
    transcript must not show a summary the new session was not actually
    seeded with. The provenance fields are what let a reader tell a carried
    summary from a compaction (``ConversationSummary``) — different tables,
    different lifetimes, and only one of them is this.
    """
    if not isinstance(payload, dict) or payload.get("empty"):
        return None
    text = payload.get("text")
    if not isinstance(text, str) or not text.strip():
        return None
    tokens = payload.get("tokens")
    return {
        "text": text,
        "from_cli": str(from_cli or "").strip(),
        "to_cli": str(to_cli or "").strip(),
        "mode": str(payload.get("mode") or DEFAULT_HOP_MODE),
        "tokens": max(0, int(tokens)) if isinstance(tokens, int) and not isinstance(tokens, bool) else 0,
        "turn_count": max(0, int(payload.get("turn_count") or 0)),
        "omitted": [str(item) for item in (payload.get("omitted") or _OMITTED)],
    }


def is_context_carried_notice(text: str | None) -> bool:
    blob = (text or "").strip()
    if " → " not in blob or "Carried " not in blob:
        return False
    return " context (" in blob or " context from " in blob


def hop_capability_row(name: str, config: dict[str, Any] | None = None) -> dict[str, Any]:
    """One CLI's list / resume / export / hop row (ids + capability only)."""
    policy = cli_catalog.session_policy(name) or {}
    export = cli_catalog.export_capability(name, config)
    return {
        "cli": chat_store.normalize_agent_id(name),
        "list": cli_catalog.list_capability(name, config),
        "resume": bool(policy.get("resume_argv")),
        "export": export,
        "hop": "new_session_plus_inject",
        "export_argv": cli_catalog.export_sessions_argv(name, config),
        "notes": (
            "Native transcript export, then seed the new CLI."
            if export == cli_catalog.EXPORT_CAPABILITY_TRANSCRIPT
            else "Summary inject from the swarm thread. No verified native export."
        ),
    }


def hop_capability_matrix(config: dict[str, Any] | None = None) -> dict[str, dict[str, Any]]:
    """Per-CLI hop table for docs / GET /v1/cli-sessions/hop/."""
    return {name: hop_capability_row(name, config) for name in cli_catalog.catalog_names()}


def normalize_cli_hop(raw: Any) -> dict[str, Any] | None:
    """Storeable pending-hop record, or None. Never keeps secret-shaped text."""
    if not isinstance(raw, dict):
        return None
    text = redact_injection_text(str(raw.get("text") or raw.get("payload") or ""))
    from_cli = chat_store.normalize_agent_id(str(raw.get("from_cli") or ""))
    to_cli = chat_store.normalize_agent_id(str(raw.get("to_cli") or ""))
    mode = normalize_hop_mode(raw.get("mode"))
    if not to_cli:
        return None
    pending = bool(raw.get("pending", True)) and bool(text)
    try:
        tokens = int(raw.get("tokens") or 0)
    except (TypeError, ValueError):
        tokens = estimate_tokens(text)
    raw_warning = raw.get("capability_warning")
    warning = (
        redact_injection_text(raw_warning).strip()
        if isinstance(raw_warning, str)
        else ""
    )
    hop_id = sanitize_cli_session_id(raw.get("hop_id"))
    nonce = str(raw.get("nonce") or "").strip()
    return {
        **({"hop_id": hop_id} if hop_id else {}),
        "from_cli": from_cli,
        "to_cli": to_cli,
        "mode": mode,
        "text": text,
        "tokens": max(0, tokens),
        "pending": pending,
        "announced": bool(raw.get("announced")),
        "kind": str(raw.get("kind") or "cli"),
        "omitted": list(raw.get("omitted") or _OMITTED),
        "capability_warning": warning or None,
        **({"nonce": nonce} if nonce else {}),
        **({"consumed": True} if raw.get("consumed") else {}),
        **({"approved_route": raw["approved_route"]} if isinstance(raw.get("approved_route"), dict) else {}),
    }


def parse_exported_messages(stdout: str) -> list[dict[str, Any]]:
    """Best-effort transcript from fixture/CLI export stdout. No secrets kept."""
    text = (stdout or "").strip()
    if not text:
        return []
    blobs: list[Any] = []
    try:
        blobs.append(json.loads(text))
    except json.JSONDecodeError:
        for line in text.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                blobs.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    rows: list[dict[str, Any]] = []
    for blob in blobs:
        items: list[Any]
        if isinstance(blob, list):
            items = blob
        elif isinstance(blob, dict):
            inner = blob.get("messages") or blob.get("turns") or blob.get("transcript")
            if isinstance(inner, list):
                items = inner
            elif blob.get("role") and blob.get("content") is not None:
                items = [blob]
            else:
                items = []
        else:
            items = []
        for item in items:
            if not isinstance(item, dict):
                continue
            role = str(item.get("role") or "").strip().lower()
            content = redact_injection_text(str(item.get("content") or "")).strip()
            if not content or role not in ("user", "assistant", "system", "developer"):
                continue
            rows.append({"role": role, "content": content})
    return rows


def export_provider_transcript(
    cli_name: str,
    session_id: str,
    *,
    config: dict[str, Any] | None = None,
    run_export: RunExport | None = None,
    timeout: float = cli_catalog.LIST_SESSIONS_TIMEOUT,
) -> tuple[list[dict[str, Any]] | None, str | None]:
    """Native transcript when export_argv exists; else (None, honest warning)."""
    sid = sanitize_cli_session_id(session_id)
    if not sid:
        return None, "session_id is not a storeable CLI session id"
    argv = cli_catalog.export_sessions_argv(cli_name, config)
    if not argv:
        return None, (
            f"{cli_name} cannot export a native transcript; used the swarm thread."
        )
    command = [part.replace("{session_id}", sid) for part in argv]
    runner = run_export or _default_run_export
    code, stdout, stderr = runner(command, float(timeout))
    if code is None:
        return None, f"{cli_name} transcript export timed out; used the swarm thread."
    if code != 0:
        detail = (stderr or stdout or "export failed").strip().splitlines()
        hint = detail[0][:160] if detail else "export failed"
        return None, f"{cli_name} cannot export that session ({hint}); used the swarm thread."
    rows = parse_exported_messages(stdout)
    if not rows:
        return None, (
            f"{cli_name} export returned no turns; used the swarm thread."
        )
    return rows, None


def _default_run_export(command: list[str], timeout: float) -> tuple[int | None, str, str]:
    import subprocess

    try:
        proc = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except FileNotFoundError:
        return 127, "", f"{command[0]}: not found"
    except subprocess.TimeoutExpired:
        return None, "", "timed out"
    except OSError as exc:
        return 1, "", str(exc)
    return proc.returncode, proc.stdout or "", proc.stderr or ""


def apply_injection_to_prompt(payload_text: str, user_prompt: str) -> str:
    """Prefix the first new-session turn with the carried blob."""
    seed = (payload_text or "").strip()
    latest = (user_prompt or "").strip()
    if not seed:
        return latest
    if not latest:
        return seed
    if latest in seed and seed.endswith(latest):
        return seed
    return f"{seed}\n\nUSER: {latest}"


def _load_thread(
    user_key: str,
    agent_id: str,
    *,
    conversation_id: str = "",
    base_dir=None,
) -> dict[str, Any]:
    # A hop owns an exact cache record. The webhook read-through can return
    # (and refresh) an installation-global file under a different owner.
    record = chat_store._load_record(
        user_key, agent_id, conversation_id=conversation_id, base_dir=base_dir
    )
    if not record or record.get("user_key", user_key) != user_key:
        return {}
    if conversation_id and record.get("conversation_id") != conversation_id:
        return {}
    return record


def conversation_cli(user_key: str, agent_id: str, conversation_id: str) -> str | None:
    """Read the CLI route for an already authorized, exact conversation."""
    if not user_key or not conversation_id:
        return None
    record = _load_thread(user_key, agent_id, conversation_id=conversation_id)
    hop = _routed_hop(record)
    if hop:
        return str(hop["to_cli"]) if hop["kind"] == "cli" else None
    return str(record.get("active_cli") or "").strip() or None


def _owned_db_thread(user: Any, cid: str, seat: str, record: dict[str, Any]):
    """Prove ownership of the exact DB thread before reading its turns or summaries."""
    if user is None or not getattr(user, "is_authenticated", False) or not cid:
        return None
    from swarm.core.chat_db import conversation_agent_mismatch, is_retired
    from swarm.models import ChatConversation

    chat = ChatConversation.objects.filter(conversation_id=cid).first()
    if chat is not None and (
        chat.student_id != user.pk
        or is_retired(chat)
        or conversation_agent_mismatch(chat, seat)
        or (not chat.agent_id and not record)
    ):
        raise ValueError("Conversation is unavailable for this seat.")
    return chat


def _hop_lock(user_key: str, seat: str, cid: str, base_dir) -> FileLock:
    scope = f"conversation:{cid}" if cid else f"seat:{seat}"
    key = sha256(f"{user_key}\n{scope}".encode()).hexdigest()
    directory = chat_store.store_dir(base_dir=base_dir) / "hop-locks"
    directory.mkdir(parents=True, exist_ok=True)
    return FileLock(str(directory / f"{key}.lock"), timeout=5)


class PendingCliHopChanged(Exception):
    """A turn's selected CLI no longer matches the conversation route."""


def _routed_hop(record: dict[str, Any]) -> dict[str, Any] | None:
    hop = normalize_cli_hop(record.get("cli_hop"))
    if hop and (hop["pending"] or hop.get("consumed")):
        return hop
    return None


_preference_claim: ContextVar[list[tuple[str, str]] | None] = ContextVar("cli_preference_claim", default=None)


@contextmanager
def claim_preference_route(user_key: str, cid: str):
    """Serialize preference commits with explicit CLI invocations across workers."""
    from filelock import Timeout

    claim = _preference_claim.get()
    if not cid or (claim is not None and (user_key, cid) in claim):
        yield True
        return
    key = sha256(f"{user_key}\n{cid}".encode()).hexdigest()
    directory = chat_store.store_dir() / "hop-locks"
    directory.mkdir(parents=True, exist_ok=True)
    lock = FileLock(str(directory / f"dispatch-{key}.lock"), timeout=0)
    try:
        lock.acquire()
    except Timeout:
        yield False
        return
    claim = [(user_key, cid)]
    token = _preference_claim.set(claim)
    try:
        yield True
    finally:
        # A generator can be finalized from another context. Revoke the
        # inherited claim there too, and never leave the file lock held.
        claim.clear()
        try:
            _preference_claim.reset(token)
        except ValueError:
            logger.debug("CLI preference claim finalized in another context")
        finally:
            lock.release()


def approved_cli_route(user_key: str, agent: str, cid: str) -> dict[str, Any] | None:
    hop = _routed_hop(_load_thread(user_key, agent, conversation_id=cid)) if cid else None
    if hop and hop.get("approved_route"):
        return {**hop["approved_route"], "target": hop["to_cli"], "id": hop.get("hop_id")}
    return None


def hop_digest(value: Any) -> str:
    return sha256(json.dumps(value, sort_keys=True, default=str).encode()).hexdigest()


def approved_adapter_digest(adapter) -> str:
    from dataclasses import asdict

    return hop_digest(asdict(adapter.config))


def record_preference_outcome(user_key: str, cid: str, event_id: str, *, state: str, native_id: str | None) -> None:
    from django.db import transaction
    from swarm.core.chat_db import user_from_key
    from swarm.models import ChatConversation

    owner = user_from_key(user_key)
    if owner is None:
        return
    with transaction.atomic():
        chat = ChatConversation.objects.select_for_update().filter(pk=cid, student=owner).first()
        if chat is None:
            return
        for event in chat.ui_events or []:
            receipt = event.get("provider_switch") if isinstance(event, dict) else None
            if isinstance(receipt, dict) and receipt.get("id") == event_id:
                receipt["state"] = state
                from django.utils import timezone

                receipt["outcome_at"] = timezone.now().isoformat()
                if native_id := sanitize_cli_session_id(native_id):
                    receipt["destination_native_session"] = native_id
                chat.save(update_fields=["ui_events"])
                return


def restore_preference_cache(user, user_key: str, agent: str, cid: str) -> bool:
    """Rebuild a missing derived route from a canonical switch receipt."""
    from swarm.core.quick_workspace import host_workspace_key

    existing = _load_thread(user_key, agent, conversation_id=cid)
    if existing:
        route = (_routed_hop(existing) or {}).get("approved_route")
        if route and route.get("host_workspace") != host_workspace_key():
            raise ValueError("The saved provider route belongs to a different execution host.")
        return True
    chat = _owned_db_thread(user, cid, agent, {})
    if chat is None:
        return False

    for event in reversed(chat.ui_events or []):
        if not isinstance(event, dict) or event.get("kind") != "provider_switch":
            continue
        receipt = event.get("provider_switch") or {}
        route = receipt.get("route_binding") or {}
        source = receipt.get("from_cli")
        target = receipt.get("to_cli")
        if not route or not source or not target:
            return False
        if route.get("host_workspace") != host_workspace_key():
            raise ValueError("The saved provider route belongs to a different execution host.")
        workspace = route["workspace"]
        seed = receipt.get("seed") or ""
        state = receipt.get("state")
        if state == "awaiting_turn" and hop_digest(seed) != receipt.get("seed_digest"):
            return False
        pending = bool(seed and state == "awaiting_turn")
        sessions = {}
        if receipt.get("source_native_session"):
            sessions[source] = receipt["source_native_session"]
        if state == "completed" and receipt.get("destination_native_session"):
            sessions[target] = receipt["destination_native_session"]
        hop = {
            "hop_id": receipt["id"], "from_cli": source, "to_cli": target,
            "mode": "summary" if receipt.get("strategy") in {"configured", "previous"} else "full",
            "kind": "cli", "text": seed if pending else "",
            "tokens": receipt.get("tokens", 0), "pending": pending, "announced": True,
            "consumed": not pending, "approved_route": route,
        }
        if not pending and target not in sessions:
            hop["nonce"] = "recovery-required"
        return chat_store.save(
            user_key, agent, None, conversation_id=cid, session_id=cid, active_cli=target,
            cli_sessions=sessions, cli_hop=hop, ui_events=chat.ui_events,
            cli_session_workspaces={
                source: receipt.get("source_workspace") or workspace,
                target: workspace, "quick_workspace": workspace,
                host_workspace_key(): workspace,
            },
        ) is not None
    return False


def preference_destination(config, agent: str, target: str, model: str):
    """Resolve an installed exact workspace-capable route without inference."""
    from swarm.blueprints.common.cli_fusion_support import _configured_cli_model, build_registry
    from swarm.core.quick_workspace import local_workspace_supported
    from swarm.core.context_compress_policy import resolve_model_context_max

    registry = build_registry(config)
    if target not in registry.names() or not local_workspace_supported(
        config, agent, target, mode_override="raw", handoff=True
    ):
        raise ValueError("The destination has no verified local workspace route.")
    adapter = registry.get(target)
    configured_model = _configured_cli_model(target, adapter.config.cmd)
    if not configured_model:
        raise ValueError("The destination has no explicitly configured model.")
    if model and model != configured_model:
        raise ValueError("The configured destination model changed. Retry the switch.")
    if target == "codex":
        from dataclasses import replace
        from swarm.core.cli_adapter import CliAdapter

        argv = list(adapter.config.cmd)
        if len(argv) < 2 or argv[1] != "exec":
            raise ValueError("Codex must use its native exec command.")
        if "--json" not in argv:
            argv.insert(2, "--json")
        if "{prompt}" in argv:
            argv[argv.index("{prompt}")] = "-"
        elif adapter.config.prompt_mode != "stdin":
            raise ValueError("The Codex command does not support a verified stdin prompt.")
        adapter = CliAdapter(replace(adapter.config, cmd=argv, prompt_mode="stdin", parse="jsonl:codex.final"))
    if target == "opencode":
        from dataclasses import replace
        from swarm.core.cli_adapter import CliAdapter

        argv = list(adapter.config.cmd)
        if len(argv) < 2 or argv[1] != "run":
            raise ValueError("OpenCode must use its native run command.")
        if "--format" in argv and argv[argv.index("--format") + 1:argv.index("--format") + 2] != ["json"]:
            raise ValueError("OpenCode must report structured native session receipts.")
        if "--format" not in argv and "--format=json" not in argv:
            argv[2:2] = ["--format", "json"]
        if argv[-2:] == ["--", "{prompt}"]:
            del argv[-2:]
        elif argv[-1:] == ["{prompt}"]:
            argv.pop()
        elif adapter.config.prompt_mode != "stdin" or any("{prompt}" in arg for arg in argv):
            raise ValueError("OpenCode must accept the handoff prompt on stdin.")
        adapter = CliAdapter(replace(adapter.config, cmd=argv, parse="jsonl:opencode.final", prompt_mode="stdin"))
    if not adapter.is_available() or not adapter.can_resume():
        raise ValueError("The selected CLI cannot start and resume a native session.")
    entry = ((config or {}).get("cli_agents") or {}).get(target) or {}
    model = model or _configured_cli_model(target, adapter.config.cmd)
    window = resolve_model_context_max(
        inference_entry=(entry.get("model_contexts") or {}).get(model),
        profile=entry, model_id=model, config=config,
    )
    reserve = min(16000, max(1024, window // 4)) if window else None
    return adapter, min(MAX_TOKEN_BUDGET, window - reserve) if window else DEFAULT_TOKEN_BUDGET


def require_project_cli_route(
    user_key: str,
    agent_id: str,
    cli_name: str,
    *,
    conversation_id: str = "",
    allow_pending: bool = True,
) -> None:
    """Check an explicit Project send against the exact saved route."""
    record = _load_thread(user_key, agent_id, conversation_id=conversation_id)
    hop = _routed_hop(record)
    current = hop["to_cli"] if hop else record.get("active_cli")
    if current and current != chat_store.normalize_agent_id(cli_name):
        raise PendingCliHopChanged
    if hop and (
        (not allow_pending and hop["pending"])
        or (hop.get("approved_route") and hop.get("consumed") and hop.get("nonce"))
    ):
        raise PendingCliHopChanged


def stamp_project_cli_if_unset(
    user_key: str, agent_id: str, cli_name: str, *, conversation_id: str = ""
) -> None:
    """Stamp a Project's first route without undoing a concurrent switch."""
    agent = chat_store.normalize_agent_id(agent_id)
    if not conversation_id:
        record = _load_thread(user_key, agent, base_dir=None)
        conversation_id = str(record.get("conversation_id") or "")
    with _hop_lock(user_key, agent, conversation_id, None):
        record = _load_thread(user_key, agent, conversation_id=conversation_id)
        if record.get("active_cli") or _routed_hop(record):
            return
        chat_store.save(
            user_key,
            agent,
            None,
            conversation_id=conversation_id,
            session_id=chat_store.session_stem_for_conversation(user_key, agent, conversation_id),
            active_cli=cli_name,
        )


def hop_backend(
    user_key: str,
    agent_id: str,
    *,
    from_cli: str,
    to_cli: str,
    conversation_id: str = "",
    mode: str = DEFAULT_HOP_MODE,
    token_budget: Any = None,
    import_session_id: str | None = None,
    imported_messages: list[dict[str, Any]] | None = None,
    strict_transcript_import: bool = False,
    kind: str = "cli",
    to_kind: str | None = None,
    to_label: str | None = None,
    from_label: str | None = None,
    from_agent: str | None = None,
    config: dict[str, Any] | None = None,
    run_export: RunExport | None = None,
    announced: bool = True,
    base_dir=None,
    user: Any = None,
    preference_phase: str = "",
    proof: str = "",
    destination_model: str = "",
    preference_strategy: str = "direct",
) -> dict[str, Any]:
    """Switch backends on the same swarm conversation: new session + seed.

    Never mints a new Django conversation (that is Select session / design A).
    Never resumes ``to_cli``'s prior native id — including a hop back.
    For an authenticated caller, prefer the owned canonical transcript and
    its saved summaries. An explicitly imported transcript supplies seed
    context without replacing the conversation's stored turns.
    ``to_kind`` generalizes the destination beyond CLIs — ``api`` and
    ``remote`` destinations consume the pending seed through
    :func:`apply_cross_kind_hop_messages` at their turn-assembly sites.
    ``from_agent`` reads the source thread from another seat's record
    (cross-kind hops store the pending seed under the *destination* seat,
    but the context lives with the *source*). ``to_label`` is the human
    backend name used in the status banner while ``to_cli`` stays the
    destination record id the consumer matches against.
    """
    agent = chat_store.normalize_agent_id(agent_id)
    source = chat_store.normalize_agent_id(from_cli)
    target = chat_store.normalize_agent_id(to_cli)
    from swarm.core.seat_kind import resolve_hop_kind

    kind_raw = str(to_kind if to_kind is not None else kind or "").strip().lower()
    # a hardcoded ``api`` (or a ``blueprint`` tag) follows the
    # destination seat. Remote and CLI targets stay remote and CLI.
    hop_kind = resolve_hop_kind(kind_raw, target)
    if not source or not target:
        raise ValueError("from_cli and to_cli are required")
    if source == target and not import_session_id and not imported_messages:
        raise ValueError("from_cli and to_cli must differ")

    source_agent = chat_store.normalize_agent_id(from_agent) if from_agent else agent
    record = _load_thread(
        user_key, source_agent, conversation_id=conversation_id, base_dir=base_dir
    )
    cid = conversation_id or str(record.get("conversation_id") or "")
    db_chat = _owned_db_thread(user, cid, source_agent, record)
    if conversation_id and not (record or db_chat is not None):
        raise ValueError("Conversation is unavailable for this seat.")

    from swarm.core.chat_db import _thread_turns

    record_messages = list(record.get("messages") or [])
    db_turns = _thread_turns(db_chat) if db_chat is not None else []
    source_messages = db_turns or record_messages
    guarded = preference_phase in {"preview", "confirm"}
    if not guarded and (_routed_hop(record) or {}).get("approved_route"):
        raise ValueError("Use Preferences to switch this conversation's CLI.")
    approved_route = None
    binding = None
    if guarded:
        from swarm.core.quick_workspace import host_workspace_key, provider_workspace, validate_workspace
        from swarm.core.cli_session_stores import provider_store_dir
        from swarm.core.agent_folder import AgentFolderError

        if (
            db_chat is None or agent != source_agent or not conversation_id or not record
            or hop_kind != "cli" or source == target or import_session_id or imported_messages is not None
        ):
            raise ValueError("An owned conversation and a different CLI destination are required.")
        sessions = chat_store.normalize_cli_sessions(record.get("cli_sessions"))
        workspaces = chat_store.normalize_cli_session_workspaces(record.get("cli_session_workspaces"))
        current_hop = _routed_hop(record) or {}
        if current_hop.get("pending") or current_hop.get("consumed") and current_hop.get("nonce"):
            raise ValueError("The current handoff must finish before switching again.")
        if record.get("active_cli") not in (None, "", source) or not sessions.get(source):
            raise ValueError("The source native session or route could not be verified.")
        root = cli_catalog.list_sessions_store_dir(source, config) or provider_store_dir(source)
        native_folder = provider_workspace(source, sessions[source], root)
        try:
            folder = validate_workspace(workspaces.get(source) or native_folder)
        except AgentFolderError:
            raise ValueError("The source working folder is unavailable.") from None
        if folder != native_folder:
            raise ValueError("The source native session belongs to a different working folder.")
        from swarm.blueprints.common.cli_fusion_support import _configured_cli_model

        source_adapter, _ = preference_destination(config, agent, source, "")
        adapter, budget = preference_destination(config, agent, target, destination_model)
        destination_model = destination_model or _configured_cli_model(target, adapter.config.cmd) or ""
        if budget < MIN_TOKEN_BUDGET:
            raise ValueError("The destination has insufficient context capacity.")
        mode, token_budget = "full", budget
        approved_route = {
            "source": source, "source_id": sessions[source], "workspace": folder,
            "model": destination_model, "execution": approved_adapter_digest(adapter),
            "token_budget": budget, "host_workspace": host_workspace_key(),
            "source_execution": approved_adapter_digest(source_adapter),
        }
        binding = {
            "owner": str(user.pk), "user_key": user_key, "agent": agent, "cid": cid,
            "source": source, "target": target, "route": approved_route,
            "revision": hop_digest([record, source_messages, db_chat.updated_at]),
        }
    export_warning = None
    import_source = "db_mirror" if db_turns and not record_messages else "swarm"
    imported: list[dict[str, Any]] | None = None
    if imported_messages is not None and (strict_transcript_import or imported_messages):
        if strict_transcript_import and import_session_id:
            raise ValueError("Choose a single transcript source.")
        imported = turns_for_injection(imported_messages)
        if strict_transcript_import and not imported:
            raise ValueError("The supplied transcript contains no usable turns.")
    elif import_session_id and source == "agy":
        from swarm.core.cli_session_stores import read_provider_transcript

        sid = sanitize_cli_session_id(import_session_id)
        if not sid:
            raise ValueError("session_id is not a storeable CLI session id")
        if not (record or db_chat is not None):
            raise ValueError("Conversation is unavailable for this seat.")
        provider = read_provider_transcript(
            source, sid, cli_catalog.list_sessions_store_dir(source, config)
        )
        imported = turns_for_injection((provider or {}).get("turns"))
        if not imported:
            export_warning = "The AGY transcript could not be read; used the swarm thread."
    elif import_session_id:
        imported, export_warning = export_provider_transcript(
            source,
            import_session_id,
            config=config,
            run_export=run_export,
        )
    if strict_transcript_import and import_session_id and not imported:
        provider = "AGY" if source == "agy" else "provider"
        raise ValueError(f"No usable {provider} transcript is available for the selected session.")
    if imported:
        import_source = "transcript"
        source_messages = imported
    elif db_chat is not None and normalize_hop_mode(mode) == "summary":
        from swarm.core.chat_compact import context_for_conversation

        # Keep offsets aligned to saved summaries while suppressing tool
        # rows whose provider-specific kind would be lost by the projection.
        summary_input = [
            {**row, "content": ""} if is_tool_noise(row) else row
            for row in source_messages
        ]
        source_messages = context_for_conversation(cid, summary_input)

    payload = build_injection_payload(
        source_messages,
        from_cli=source,
        to_cli=target,
        mode=mode,
        token_budget=token_budget,
    )
    if guarded:
        from django.core.signing import BadSignature, TimestampSigner

        if payload["empty"]:
            raise ValueError("No usable context fits the destination budget.")
        from swarm.core.context_compress_policy import context_length_from_mapping
        from swarm.core.provider_handoff_summary import configured_handoff_summarizer, summarize_handoff

        from swarm.core.provider_handoff_previous import previous_route, summarize_previous

        summarizer = configured_handoff_summarizer(config)
        previous = previous_route(config, agent, source, sessions[source], folder, root, source_messages, db_chat)
        binding["previous"] = previous.binding
        binding["payload"] = hop_digest(payload)
        binding["summarizer"] = hop_digest(summarizer) if summarizer else None
        signer = TimestampSigner(salt="swarm.cli-hop.preference.v1")
        if preference_phase == "preview":
            from swarm.core.transcript_roles import message_timestamp

            activity = next((
                message_timestamp(row) for row in reversed(source_messages)
                if row.get("role") in {"user", "assistant"} and row.get("rail_time_unknown") is not True
                and message_timestamp(row)
            ), None)
            return {
                "proof": signer.sign_object({**binding, "preview_id": uuid4().hex}), "token_budget": payload["token_budget"],
                "tokens": payload["tokens"],
                "source_tokens": estimate_tokens(_render_turns(turns_for_injection(source_messages))),
                "last_activity": activity,
                "previous": previous.public,
                "destination_model": destination_model or None,
                "summarizer": (
                    {"profile": summarizer[0], "model": summarizer[1]["model"]}
                    if summarizer else None
                ),
            }
        try:
            approved = signer.unsign_object(proof, max_age=300)
        except (BadSignature, ValueError):
            raise ValueError("The handoff preview is invalid or expired.") from None
        preview_id = approved.pop("preview_id", None) if isinstance(approved, dict) else None
        if approved != binding or not preview_id:
            raise ValueError("The source, destination or context changed. Retry the switch.")
        if preference_strategy == "previous":
            from swarm.core.provider_handoff_summary import reserve_summary_attempt

            if not previous.binding:
                raise ValueError(previous.public["reason"])
            reserve_summary_attempt(db_chat, preview_id)
            summary, receipt = summarize_previous(previous, db_chat, sessions[source], folder)
            summary = redact_injection_text(summary).strip()
            carried_turns = turns_for_injection(source_messages, include_sequence=True)
            payload = build_injection_payload(
                [{"role": "system", "content": (
                    "Summary from the previous provider, OpenCode. "
                    f"The original conversation is retained in Swarm.\n\n{summary}"
                )}],
                from_cli=source, to_cli=target, mode="summary", token_budget=token_budget,
            )
            if not summary or payload["empty"] or payload["clipped"]:
                raise ValueError("The native summary is empty or does not fit the destination.")
            payload.update(
                source_sequences=[row["seq"] for row in carried_turns if "seq" in row],
                summarizer=receipt,
            )
        elif preference_strategy == "configured":
            if summarizer is None:
                raise ValueError("No exact Compaction profile is configured for this handoff.")
            from swarm.core.provider_handoff_summary import reserve_summary_attempt

            summary_profile, summary_route = summarizer
            reserve_summary_attempt(db_chat, preview_id)
            summary_window = context_length_from_mapping(summary_route)
            input_budget = min(MAX_TOKEN_BUDGET, summary_window - 1536) if summary_window else DEFAULT_TOKEN_BUDGET
            if input_budget < MIN_TOKEN_BUDGET:
                raise ValueError("The Compaction model has insufficient context capacity.")
            summary_input = build_injection_payload(
                source_messages, from_cli=source, to_cli=target, mode="full", token_budget=input_budget,
            )
            summary = redact_injection_text(summarize_handoff(summary_route, summary_input["text"])).strip()
            payload = build_injection_payload(
                [{"role": "system", "content": (
                    f"Compaction summary from the configured profile {summary_profile}. "
                    f"The original conversation is retained in Swarm.\n\n{summary}"
                )}],
                from_cli=source, to_cli=target, mode="summary", token_budget=token_budget,
            )
            if payload["empty"] or payload["clipped"]:
                raise ValueError("The handoff summary does not fit the destination. Choose a different strategy.")
            payload.update(
                source_sequences=summary_input["source_sequences"],
                clipped_sequence=summary_input["clipped_sequence"],
                omitted_turn_count=summary_input["omitted_turn_count"],
                summarizer={"profile": summary_profile, "model": summary_route["model"],
                            "input_estimate": summary_input["tokens"], "input_budget": input_budget},
            )
        elif preference_strategy != "direct":
            raise ValueError("Unknown provider switch strategy.")
    if payload["empty"]:
        if strict_transcript_import and (import_session_id or imported_messages is not None):
            raise ValueError("The selected transcript has no context that can be carried.")
        if import_session_id and source == "agy":
            raise ValueError("No usable AGY transcript or conversation context to carry.")
    notice = hop_notice_text(
        (from_label or "").strip() or source,
        (to_label or "").strip() or target,
        mode=payload["mode"],
        tokens=int(payload["tokens"]),
        empty=bool(payload["empty"]),
        export_warning=export_warning,
    )
    # warn when the destination engine drops declared capabilities.
    # Never blocks the hop. CLI hop-row compare is CLI→CLI only.
    from swarm.core.engine_switch_capabilities import engine_switch_capability_warning

    source_kind = str(kind or "cli").strip().lower()
    if source_kind not in ("cli", "api", "remote"):
        source_kind = "cli"
    source_cap = hop_capability_row(source, config)
    target_cap = hop_capability_row(target, config)
    capability_warning = engine_switch_capability_warning(
        from_kind=source_kind,
        to_kind=hop_kind,
        from_row=source_cap,
        to_row=target_cap,
        from_label=(from_label or "").strip() or source,
        to_label=(to_label or "").strip() or target,
    )
    if capability_warning:
        capability_warning = redact_injection_text(capability_warning)
        notice = f"{notice} {capability_warning}"

    hop_id = uuid4().hex
    if guarded:
        labels = {"agy": "AGY", "codex": "Codex", "opencode": "OpenCode", "grok": "Grok"}
        notice = f"Switched from {labels.get(source, source)} to {labels.get(target, target)}"
    hop = None if payload["empty"] else {
        "hop_id": hop_id,
        "nonce": uuid4().hex,
        "from_cli": source,
        "to_cli": target,
        "mode": payload["mode"],
        "text": payload["text"],
        "tokens": payload["tokens"],
        "pending": True,
        "announced": bool(announced),
        "kind": hop_kind,
        "omitted": payload["omitted"],
        # Kept so an unannounced hop can rebuild the live notice with the
        # same loss sentence. normalize_cli_hop redacts it on save.
        "capability_warning": capability_warning,
        **({"approved_route": approved_route} if guarded else {}),
    }

    from swarm.core.transcript_roles import append_event

    with _hop_lock(user_key, agent, cid, base_dir):
        # Seed construction can read and redact a long transcript, so it
        # stays outside the lock. Allocate the history event from the latest
        # owned state once earlier hops finish writing their event.
        record = _load_thread(user_key, source_agent, conversation_id=cid, base_dir=base_dir)
        db_chat = _owned_db_thread(user, cid, source_agent, record)
        if cid and not (record or db_chat is not None):
            raise ValueError("Conversation is unavailable for this seat.")
        turns = (_thread_turns(db_chat) if db_chat is not None else []) or list(
            record.get("messages") or []
        )
        db_events = list(db_chat.ui_events or []) if db_chat is not None else []
        events = db_events or list(record.get("ui_events") or [])
        sessions = chat_store.normalize_cli_sessions(record.get("cli_sessions"))
        workspaces = chat_store.normalize_cli_session_workspaces(record.get("cli_session_workspaces"))
        if not guarded and (
            (_routed_hop(record) or {}).get("approved_route")
            or any(item.get("kind") == "provider_switch" for item in events if isinstance(item, dict))
        ):
            raise ValueError("Use Preferences to switch this conversation's CLI.")
        if guarded:
            if db_chat is None or hop_digest([record, turns, db_chat.updated_at]) != binding["revision"]:
                raise ValueError("The conversation changed. Retry the switch.")
            from swarm.core.quick_workspace import host_workspace_key

            prior_target_workspace = workspaces.get(target)
            workspaces[target] = approved_route["workspace"]
            workspaces["quick_workspace"] = approved_route["workspace"]
            workspaces[host_workspace_key()] = approved_route["workspace"]
            source_refs = [row["seq"] for row in turns if isinstance(row.get("seq"), int)]
            receipt = {
                "id": hop_id, "from_cli": source, "to_cli": target,
                "source_native_session": approved_route["source_id"],
                "previous_target_native_session": sessions.get(target),
                "previous_target_workspace": prior_target_workspace,
                "destination_model": destination_model or None,
                "strategy": preference_strategy, "token_budget": payload["token_budget"],
                **({"summarizer": payload["summarizer"]} if "summarizer" in payload else {}),
                "tokens": payload["tokens"],
                "source_seq": [min(source_refs), max(source_refs)] if source_refs else None,
                "carried_sequences": payload["source_sequences"],
                "clipped_sequence": payload["clipped_sequence"],
                "omitted_turn_count": payload["omitted_turn_count"],
                "payload_digest": hop_digest(payload), "state": "awaiting_turn",
                "route_binding": approved_route,
                "seed": payload["text"], "seed_digest": hop_digest(payload["text"]),
            }
        sessions.pop(target, None)
        # The pending hop is consumed on the next turn. Keep its redacted
        # context on the durable event so the transcript can show the source
        # of the new session's prompt even after the pending record is gone.
        append_event(
            turns,
            events,
            "status",
            notice,
            kind="provider_switch" if guarded else CONTEXT_KIND,
            provider_switch=receipt if guarded else None,
            carried_summary=None if guarded else carried_summary_record(
                payload,
                from_cli=(from_label or "").strip() or source,
                to_cli=(to_label or "").strip() or target,
            ),
        )
        saved = chat_store.save(
            user_key,
            agent,
            turns,
            conversation_id=cid,
            session_id=chat_store.session_stem_for_conversation(
                user_key, agent, cid, base_dir=base_dir
            ),
            cli_sessions=sessions,
            cli_session_workspaces=workspaces,
            ui_events=events,
            cli_hop=hop,
            active_cli=target,
            base_dir=base_dir,
        )
        if saved is None:
            raise OSError("Could not persist hop in the conversation.")
        if guarded:
            return {
                "object": HOP_OBJECT, "agent_id": agent, "conversation_id": cid,
                "from_cli": source, "to_cli": target, "kind": "cli", "cli_session_id": None,
                "mode": payload["mode"], "tokens": payload["tokens"],
                "token_budget": payload["token_budget"], "omitted": payload["omitted"],
                "empty": payload["empty"], "status": notice, "event_id": hop_id,
                "destination_model": destination_model or None,
            }
        clear_cli_session(
            user_key,
            agent,
            target,
            conversation_id=cid,
            base_dir=base_dir,
        )
    try:
        from swarm.core.agent_settings import set_cli_session_id, stored_cli_session_id

        # Settings store is one id per agent — drop it so a hop-back cannot resume.
        if stored_cli_session_id(agent):
            set_cli_session_id(agent, None)
    except Exception:
        logger.debug("Could not clear settings cli_session_id after hop", exc_info=True)

    return {
        "object": HOP_OBJECT,
        "agent_id": agent,
        "conversation_id": cid,
        "from_cli": source,
        "to_cli": target,
        "kind": hop_kind,
        "cli_session_id": None,
        "mode": payload["mode"],
        "tokens": payload["tokens"],
        "token_budget": payload["token_budget"],
        "omitted": payload["omitted"],
        "empty": payload["empty"],
        "status": notice,
        "export_warning": export_warning,
        "import": import_source,
        "capability": source_cap,
        "target_capability": target_cap,
        "capability_warning": capability_warning,
        "injection": {
            "text": payload["text"],
            "mode": payload["mode"],
            "tokens": payload["tokens"],
            "empty": payload["empty"],
        },
    }


def pending_hop(
    user_key: str,
    agent_id: str,
    cli_name: str,
    *,
    conversation_id: str = "",
    base_dir=None,
) -> dict[str, Any] | None:
    """Pending hop for ``cli_name``, or None."""
    record = _load_thread(
        user_key, agent_id, conversation_id=conversation_id, base_dir=base_dir
    )
    hop = normalize_cli_hop(record.get("cli_hop"))
    if not hop or not hop.get("pending"):
        return None
    target = chat_store.normalize_agent_id(cli_name)
    if hop.get("to_cli") != target:
        return None
    return hop


def _consume_pending_hop(
    user_key: str,
    agent_id: str,
    cli_name: str,
    *,
    conversation_id: str = "",
    base_dir=None,
    expected_hop: dict[str, Any] | None = None,
    keep_receipt: bool = False,
) -> dict[str, Any] | None:
    """Claim a matching hop under the lock, optionally leaving a receipt."""
    if pending_hop(
        user_key, agent_id, cli_name, conversation_id=conversation_id, base_dir=base_dir
    ) is None:
        return None
    if not conversation_id:
        record = _load_thread(user_key, agent_id, base_dir=base_dir)
        conversation_id = str(record.get("conversation_id") or "")
    agent = chat_store.normalize_agent_id(agent_id)
    target = chat_store.normalize_agent_id(cli_name)
    with _hop_lock(user_key, agent, conversation_id, base_dir):
        hop = pending_hop(
            user_key, agent_id, cli_name, conversation_id=conversation_id, base_dir=base_dir
        )
        if hop is None or (expected_hop is not None and hop != expected_hop):
            return None
        receipt = None
        if keep_receipt:
            # Each attempt gets its own nonce. Keep the seed only in memory
            # while dispatch is in flight.
            hop = {**hop, "nonce": uuid4().hex}
            receipt = {**hop, "text": "", "pending": False, "consumed": True}
        saved = chat_store.save(
            user_key,
            agent_id,
            None,
            conversation_id=conversation_id,
            session_id=chat_store.session_stem_for_conversation(
                user_key, agent_id, conversation_id, base_dir=base_dir
            ),
            cli_hop=receipt,
            active_cli=target,
            base_dir=base_dir,
        )
        if saved is None:
            raise OSError("Could not consume hop in the conversation.")
        return hop


def consume_pending_hop(
    user_key: str,
    agent_id: str,
    cli_name: str,
    *,
    conversation_id: str = "",
    base_dir=None,
    expected_hop: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Return and clear the matching hop, optionally only the one observed earlier."""
    return _consume_pending_hop(
        user_key,
        agent_id,
        cli_name,
        conversation_id=conversation_id,
        base_dir=base_dir,
        expected_hop=expected_hop,
    )


def claim_pending_hop(
    user_key: str,
    agent_id: str,
    cli_name: str,
    *,
    conversation_id: str = "",
    base_dir=None,
    expected_hop: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Claim a hop for a blueprint turn, leaving a nonce receipt behind."""
    return _consume_pending_hop(
        user_key,
        agent_id,
        cli_name,
        conversation_id=conversation_id,
        base_dir=base_dir,
        expected_hop=expected_hop,
        keep_receipt=True,
    )


def settle_claimed_hop(
    user_key: str,
    agent_id: str,
    cli_name: str,
    hop: dict[str, Any],
    *,
    retry: bool,
    conversation_id: str = "",
    base_dir=None,
) -> None:
    """Clear this claim, or rearm it if the prompt was proven unsent."""
    nonce = hop.get("nonce")
    target = chat_store.normalize_agent_id(cli_name)
    if not nonce or hop.get("to_cli") != target:
        return
    if not conversation_id:
        record = _load_thread(user_key, agent_id, base_dir=base_dir)
        conversation_id = str(record.get("conversation_id") or "")
    agent = chat_store.normalize_agent_id(agent_id)
    with _hop_lock(user_key, agent, conversation_id, base_dir):
        record = _load_thread(
            user_key, agent_id, conversation_id=conversation_id, base_dir=base_dir
        )
        current = normalize_cli_hop(record.get("cli_hop"))
        if (
            not current
            or not current.get("consumed")
            or current.get("nonce") != nonce
            or current.get("to_cli") != target
        ):
            return
        saved = chat_store.save(
            user_key,
            agent_id,
            None,
            conversation_id=conversation_id,
            session_id=chat_store.session_stem_for_conversation(
                user_key, agent_id, conversation_id, base_dir=base_dir
            ),
            cli_hop=(
                {**hop, "pending": True}
                if retry and record.get("active_cli") == target
                else {**current, "nonce": ""} if current.get("approved_route") else None
            ),
            base_dir=base_dir,
        )
        if saved is None:
            raise OSError("Could not settle hop in the conversation.")


def maybe_implicit_hop(
    user_key: str,
    agent_id: str,
    cli_name: str,
    messages: list[dict[str, Any]] | None,
    *,
    conversation_id: str = "",
    mode: str = DEFAULT_HOP_MODE,
    token_budget: Any = None,
    kind: str = "cli",
    config: dict[str, Any] | None = None,
    base_dir=None,
) -> dict[str, Any] | None:
    """If ``active_cli`` differs from this turn's CLI, hop then return the record."""
    record = _load_thread(
        user_key, agent_id, conversation_id=conversation_id, base_dir=base_dir
    )
    # An unstamped thread has never run a CLI, so there is nothing to hop from.
    # ``chat_store.normalize_agent_id("")`` is ``_default``: normalising before
    # the empty check would read the record as a switch *away from* ``_default``
    # and fire a phantom hop, which forces ``resume_id=None`` (a fresh host
    # session on every turn) and replaces the user's prompt with a summary
    # injection.
    raw_previous = str(record.get("active_cli") or "").strip()
    previous = chat_store.normalize_agent_id(raw_previous) if raw_previous else ""
    target = chat_store.normalize_agent_id(cli_name)
    if not previous or not target or previous == target:
        return None
    if pending_hop(
        user_key, agent_id, target, conversation_id=conversation_id, base_dir=base_dir
    ):
        return None
    return hop_backend(
        user_key,
        agent_id,
        from_cli=previous,
        to_cli=target,
        conversation_id=conversation_id or str(record.get("conversation_id") or ""),
        mode=mode,
        token_budget=token_budget,
        kind=kind,
        config=config,
        announced=False,
        base_dir=base_dir,
    )


def prepare_cli_turn(
    user_key: str,
    agent_id: str,
    cli_name: str,
    messages: list[dict[str, Any]] | None,
    full_prompt: str,
    latest_user: str,
    *,
    conversation_id: str = "",
    stored_session_id: str | None,
    can_resume: bool,
    mode: str = DEFAULT_HOP_MODE,
    token_budget: Any = None,
    config: dict[str, Any] | None = None,
    base_dir=None,
    consume_hop: bool = True,
    allow_implicit_hop: bool = True,
) -> dict[str, Any]:
    """Force a new session and seed the prompt when a hop is pending or implied."""
    # A caller that yields before dispatch can defer the claim until it resumes.
    if allow_implicit_hop:
        maybe_implicit_hop(
            user_key,
            agent_id,
            cli_name,
            messages,
            conversation_id=conversation_id,
            mode=mode,
            token_budget=token_budget,
            config=config,
            base_dir=base_dir,
        )
    read_hop = consume_pending_hop if consume_hop else pending_hop
    hop = read_hop(
        user_key,
        agent_id,
        cli_name,
        conversation_id=conversation_id,
        base_dir=base_dir,
    )
    if hop is None:
        return {
            "resume_id": stored_session_id if can_resume else None,
            "prompt": full_prompt if not can_resume else (latest_user or full_prompt),
            "hop": None,
            "notice": None,
        }
    seed = str(hop.get("text") or "")
    prompt = apply_injection_to_prompt(seed, latest_user or full_prompt)
    notice = None
    if not hop.get("announced"):
        notice = hop_notice_text(
            str(hop.get("from_cli") or ""),
            cli_name,
            mode=str(hop.get("mode") or DEFAULT_HOP_MODE),
            tokens=int(hop.get("tokens") or 0),
            empty=not bool(seed),
        )
        warning = str(hop.get("capability_warning") or "").strip()
        if warning and warning not in notice:
            notice = f"{notice} {warning}"
    return {
        "resume_id": None,
        "prompt": prompt,
        "hop": hop,
        "notice": notice,
        "injection": seed,
    }


def apply_api_hop_messages(
    user_key: str,
    agent_id: str,
    messages: list[dict[str, Any]] | None,
    *,
    conversation_id: str = "",
    to_cli: str = "api",
    base_dir=None,
) -> list[dict[str, Any]]:
    """Prepend a system seed after an API backend hop. Same conversation."""
    hop = consume_pending_hop(
        user_key,
        agent_id,
        to_cli,
        conversation_id=conversation_id,
        base_dir=base_dir,
    )
    if hop is None:
        return list(messages or [])
    seed = str(hop.get("text") or "").strip()
    if not seed:
        return list(messages or [])
    out = list(messages or [])
    out.insert(0, {"role": "system", "content": seed})
    return out


def hop_defaults() -> dict[str, Any]:
    return {
        "object": "cli_session_hop_capabilities",
        "modes": sorted(HOP_MODES),
        "kinds": ["cli", "api", "remote"],
        "default_mode": DEFAULT_HOP_MODE,
        "default_token_budget": DEFAULT_TOKEN_BUDGET,
        "full_token_budget": FULL_TOKEN_BUDGET,
        "omitted": list(_OMITTED),
        "automated_failover": False,
        "same_conversation": True,
        "always_new_session": True,
        "clis": hop_capability_matrix(),
    }


def apply_cross_kind_hop_messages(
    user_key: str,
    agent_id: str,
    messages: list[dict[str, Any]] | None,
    *,
    to_kind: str,
    to_id: str = "",
    conversation_id: str = "",
    base_dir=None,
) -> list[dict[str, Any]]:
    """Consume a pending hop for a cross-kind destination.

    API and remote turn-assembly sites call this instead of the CLI-specific
    prompt injection: the carried seed rides in as a ``system`` turn ahead of
    the model payload. ``to_id`` defaults to ``agent_id`` (remote harness
    seats store the hop under the seat id, not the framework name).
    """
    kind = str(to_kind or "").strip().lower()
    if kind not in ("api", "remote"):
        return list(messages or [])
    agent = chat_store.normalize_agent_id(agent_id)
    consume_id = chat_store.normalize_agent_id(to_id or agent)
    hop = consume_pending_hop(
        user_key,
        agent,
        consume_id,
        conversation_id=conversation_id,
        base_dir=base_dir,
    )
    if hop is None:
        return list(messages or [])
    seed = str(hop.get("text") or "").strip()
    if not seed:
        return list(messages or [])
    out = list(messages or [])
    if kind == "remote":
        # Server-managed remotes receive only the latest user turn — merge the
        # seed into it (remote analogue of ``apply_injection_to_prompt``).
        for i in range(len(out) - 1, -1, -1):
            row = out[i]
            if isinstance(row, dict) and row.get("role") == "user":
                out[i] = {**row, "content": f"{seed}\n\n{row.get('content', '')}"}
                return out
    out.insert(0, {"role": "system", "content": seed})
    return out


def restore_preference_source(user, user_key: str, agent: str, cid: str, event_id: str, config: dict) -> dict:
    """Explicitly restore the original native binding after a failed delivery."""
    from swarm.core.quick_workspace import host_workspace_key, provider_workspace, validate_workspace
    from swarm.core.cli_session_stores import provider_store_dir
    from swarm.core.agent_folder import AgentFolderError
    from swarm.core.chat_db import _thread_turns
    from swarm.core.transcript_roles import append_event
    from swarm.blueprints.common.cli_fusion_support import _configured_cli_model

    if not cid or not event_id or not getattr(user, "is_authenticated", False):
        raise ValueError("An owned handoff receipt is required.")
    with _hop_lock(user_key, agent, cid, None):
        record = _load_thread(user_key, agent, conversation_id=cid)
        chat = _owned_db_thread(user, cid, agent, record)
        if chat is None:
            raise ValueError("Conversation unavailable.")
        events = list(chat.ui_events or [])
        event = next((row for row in reversed(events) if isinstance(row, dict) and row.get("kind") == "provider_switch"), None)
        receipt = (event or {}).get("provider_switch") or {}
        original = receipt.get("from_cli")
        current = receipt.get("to_cli")
        if (
            receipt.get("id") != event_id or receipt.get("state") not in {"failed", "dispatching"}
            or not original or not current or record.get("active_cli") != current
            or (receipt.get("route_binding") or {}).get("host_workspace") != host_workspace_key()
        ):
            raise ValueError("This failed handoff is no longer the current route.")
        sessions = chat_store.normalize_cli_sessions(record.get("cli_sessions"))
        source_id = sessions.get(original)
        path = provider_workspace(
            original, source_id,
            cli_catalog.list_sessions_store_dir(original, config) or provider_store_dir(original),
        )
        try:
            folder = validate_workspace(path)
        except AgentFolderError:
            raise ValueError("The original native working folder is unavailable.") from None
        if not source_id or source_id != receipt.get("source_native_session") or folder != (receipt.get("route_binding") or {}).get("workspace"):
            raise ValueError("The original native session binding changed.")
        adapter, budget = preference_destination(config, agent, original, "")
        if approved_adapter_digest(adapter) != (receipt.get("route_binding") or {}).get("source_execution"):
            raise ValueError("The original provider command changed after this handoff.")
        previous_target = sanitize_cli_session_id(receipt.get("previous_target_native_session"))
        previous_folder = receipt.get("previous_target_workspace")
        if previous_target and previous_folder == provider_workspace(
            current, previous_target,
            cli_catalog.list_sessions_store_dir(current, config) or provider_store_dir(current),
        ):
            try:
                previous_folder = validate_workspace(previous_folder)
            except AgentFolderError:
                previous_target = None
        else:
            previous_target = None
        model = _configured_cli_model(original, adapter.config.cmd) or ""
        new_id = uuid4().hex
        route = {
            "source": current, "source_id": source_id, "workspace": folder, "model": model,
            "execution": approved_adapter_digest(adapter), "token_budget": budget,
            "host_workspace": host_workspace_key(),
        }
        notice = f"Restored the original {original} session"
        turns = _thread_turns(chat)
        append_event(
            turns, events, "status", notice, kind="provider_switch",
            provider_switch={
                "id": new_id, "from_cli": current, "to_cli": original, "state": "completed",
                "strategy": "restore_source", "restores_event": event_id,
                "destination_native_session": source_id, "destination_model": model or None,
                "source_native_session": previous_target,
                "source_workspace": previous_folder if previous_target else None,
                "route_binding": route,
            },
        )
        workspaces = chat_store.normalize_cli_session_workspaces(record.get("cli_session_workspaces"))
        workspaces.update({original: folder, "quick_workspace": folder, host_workspace_key(): folder})
        if previous_target:
            sessions[current] = previous_target
            workspaces[current] = previous_folder
        else:
            sessions.pop(current, None)
            workspaces.pop(current, None)
        saved = chat_store.save(
            user_key, agent, turns, conversation_id=cid, ui_events=events,
            session_id=chat_store.session_stem_for_conversation(user_key, agent, cid),
            cli_sessions=sessions, cli_session_workspaces=workspaces, active_cli=original,
            cli_hop={"hop_id": new_id, "from_cli": current, "to_cli": original, "kind": "cli",
                     "pending": False, "consumed": True, "announced": True, "approved_route": route},
        )
        if saved is None:
            raise OSError("Could not persist the original native route.")
        return {"event_id": new_id, "status": notice, "to_cli": original, "conversation_id": cid,
                "destination_model": model or None}
