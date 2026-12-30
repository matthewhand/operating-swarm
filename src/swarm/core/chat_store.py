"""File-backed persistence for per-agent SPA chat threads.

Each logged-in user gets one JSON file per agent (blueprint id, or
``_default`` when the server-default model is selected). Retention lives
on the Settings page only: archive moves a file to ``trash/``; auto-age
does the same after ``SWARM_CHAT_MAX_AGE_DAYS`` (default 90). Trash is
never hard-deleted automatically.

Layout (under :func:`store_dir`)::

    active/<user_key>/<agent_id>.json
    trash/<user_key>/<agent_id>__<UTC stamp>.json

This JSON file is a derived cache/export. Django
``ChatConversation`` / ``ChatMessage`` is canonical, written
through ``ChatRepository`` (one ``ChatMessage`` per new message).
Attachment bytes stay on disk.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import re
import shutil
import tempfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from swarm.core.agent_question import AGENT_QUESTION_ROLE, question_payload_from_row
from swarm.core.external_task import EXTERNAL_TASK_KEY, external_task_receipt
from swarm.core.team_run_receipt import team_run_receipt
from swarm.core.paths import get_user_data_dir_for_swarm
from swarm.core.speaker_attribution import PRESENTER_KEY, PRODUCER_KEY, normalize_id

logger = logging.getLogger(__name__)

SCHEMA = 2
DEFAULT_AGENT_ID = "_default"
ENV_CHAT_DIR = "SWARM_CHAT_DIR"
ENV_CHAT_MAX_AGE_DAYS = "SWARM_CHAT_MAX_AGE_DAYS"
DEFAULT_MAX_AGE_DAYS = 90

# webhook / routine sessions are written under an installation-global
# key. The operator chat reads under ``u<pk>``; these helpers surface the
# webhook turns there — a live mirror on write, plus a read-only fallback for
# sessions recorded before the mirror existed.
GITHUB_WEBHOOK_USER_KEY = "github-webhook"
_WEBHOOK_CID_PREFIXES = ("conv-github-",)
# Filled by a sync lookup. Routine replies persist inside ``asyncio.run``,
# where the Django ORM raises SynchronousOnlyOperation; the mirror reuses
# this instead of querying again.
_cached_operator_key: str = ""

# In-flight off-loop Django mirrors, held so their futures are not garbage
# collected mid-write (asyncio only keeps a weak reference to a task; a
# ``run_in_executor`` future is dropped by its own callback otherwise).
_pending_mirror_writes: set[asyncio.Future] = set()
# Last resort for a closing loop, which accepts no executor work.
_mirror_fallback_pool = None

# User keys and agent ids must stay inside the store dir.
_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
_TRASH_STAMP_RE = re.compile(r"^(.+)__(\d{8}T\d{6}Z)$")

# The owner key for a caller with no Django user. Not new — several
# call sites already used this literal by hand. See :func:`user_key_for`.
OWNERLESS_USER_KEY = "u0"


def store_dir(*, base_dir: Path | None = None) -> Path:
    """Root of the chat JSON store.

    ``SWARM_CHAT_DIR`` wins; otherwise ``<SWARM_USER_DATA_DIR or the user data dir>/chats``.
    """
    if base_dir is not None:
        return Path(base_dir)
    env = (os.environ.get(ENV_CHAT_DIR) or "").strip()
    if env:
        return Path(env)
    return get_user_data_dir_for_swarm() / "chats"


def user_key_for(user) -> str:
    """Stable filesystem-safe key for a Django user (pk, not username).

    ``OWNERLESS_USER_KEY`` is the "there is no owner" key, and it is the
    correct answer rather than an error, for two reasons.

    First, the callers *do* hand this an ownerless object.
    ``StaticTokenAuthentication`` (``swarm/auth.py``) authenticates by
    returning ``(AnonymousUser(), provided_token)``, so ``request.user`` is an
    ``AnonymousUser`` whose ``pk`` is ``None``. ``int(None)`` raised
    ``TypeError`` and turned every static-token chat read into a 500.

    Second, the fallback is inert. ``"u0"`` is not a real user pk, so
    :func:`swarm.core.chat_db.user_from_key` resolves it to nobody and every
    key-addressed write funnel refuses it: the one-way JSON import, the
    cache -> Django mirror and the cache refresh all end at an owner lookup.
    Returning a shared-but-writable key would have been a worse bug than the
    500; returning ``"u0"`` is what ``cli_runs_api``, ``cli_sessions_api``,
    ``cli_session_hop_api``, ``remotes_api`` and ``session_policy`` already
    do by hand.

    The result is a path segment, so the last line re-checks it through
    :func:`_safe_id`. A pk that cannot be an id (``object()``, a bool, a
    negative int) lands on the ownerless key instead of naming a directory
    nobody owns.
    """
    # ``getattr(..., True)`` default keeps duck-typed owners (a bare
    # ``class U: pk = 42``) working; only an object that *says* it is not
    # authenticated is ownerless.
    if user is None or not getattr(user, "is_authenticated", True):
        return OWNERLESS_USER_KEY
    pk = getattr(user, "pk", None)
    if pk is None:
        pk = getattr(user, "id", None)
    if isinstance(pk, bool):
        return OWNERLESS_USER_KEY
    try:
        key = f"u{int(pk)}"
    except (TypeError, ValueError):
        return OWNERLESS_USER_KEY
    return key if _safe_id(key) is not None else OWNERLESS_USER_KEY


def normalize_agent_id(raw: str | None) -> str:
    """Map a blueprint id (or empty/default) to a safe agent file stem."""
    text = (raw or "").strip()
    if not text:
        return DEFAULT_AGENT_ID
    if _ID_RE.match(text):
        return text
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", text).strip("-._")[:128]
    return slug if slug and _ID_RE.match(slug) else DEFAULT_AGENT_ID


def conversation_id_for(user, agent_id: str) -> str:
    """Deterministic websocket / Django PK for ``(user, agent)``."""
    pk = getattr(user, "pk", None)
    if pk is None:
        pk = getattr(user, "id", None)
    return f"agt-{pk}-{normalize_agent_id(agent_id)}"


def default_conversation_id_for_key(user_key: str, agent_id: str) -> str:
    """``conversation_id_for`` for a filesystem owner key instead of a user.

    The owner key is ``u<pk>``, so the owner's *default* thread id is derivable
    from the same pair. A key that is not a user key (webhook, ``_api``) has
    no default thread, so every conversation there counts as its own and this
    returns "".
    """
    text = str(user_key or "").strip()
    if len(text) < 2 or text[0] not in "uU" or not text[1:].isdigit():
        return ""
    return f"agt-{int(text[1:])}-{normalize_agent_id(agent_id)}"


def session_stem_for_conversation(
    user_key: str,
    agent_id: str,
    conversation_id: str = "",
    *,
    base_dir: Path | None = None,
) -> str:
    """The one rule for "which file holds this conversation's transcript".

    ``chat_store`` files a conversation that is not the owner's default one
    (and *any* conversation while the agent is in new-chat-per-task mode) under
    ``<agent>__<conversation_id>.json``; the default conversation lives in
    ``<agent>.json``. A CLI session id, a hop stamp, a composer turn, and a
    retention sweep all have to name the same file, or one conversation's
    turns land in another's rows.

    A record that already carries this conversation id wins, so a layout that
    is already on disk is never second-guessed. Only then is the layout
    predicted, which is what a first turn of a conversation has to do.

    This is the single source of that rule. It used to be written down twice —
    here-adjacent in ``chat_repository._session_id_for`` and in
    ``cli_sessions.thread_session_id`` — and the copies had drifted, which is
    how a metadata write ended up reading the agent's default file and saving
    it under the caller's conversation id.
    """
    cid = str(conversation_id or "").strip()
    if not cid:
        return ""
    try:
        for row in list_sessions(user_key, agent_id, base_dir=base_dir):
            if str(row.get("conversation_id") or "") == cid:
                return str(row.get("session_id") or "")
    except Exception:
        logger.debug("chat_store stem lookup missed for %s/%s", user_key, agent_id, exc_info=True)
    try:
        from swarm.core.agent_settings import is_new_chat_per_task

        on_mode = bool(is_new_chat_per_task(agent_id))
    except Exception:
        on_mode = False
    if on_mode or cid != default_conversation_id_for_key(user_key, agent_id):
        return cid
    return ""


def get_max_age_days(*, override: int | None = None) -> int:
    """Days of inactivity before an active thread is moved to trash.

    ``0`` disables auto-archive. Unset / invalid env → ``DEFAULT_MAX_AGE_DAYS`` (90).
    """
    if override is not None:
        return max(0, int(override))
    raw = (os.environ.get(ENV_CHAT_MAX_AGE_DAYS) or "").strip()
    if not raw:
        return DEFAULT_MAX_AGE_DAYS
    try:
        return max(0, int(raw))
    except (TypeError, ValueError):
        return DEFAULT_MAX_AGE_DAYS


def format_bytes(n: int) -> str:
    """Human-readable byte count for the Settings page."""
    value = float(max(0, int(n)))
    for unit, step in (("B", 1024.0), ("KB", 1024.0), ("MB", 1024.0), ("GB", 1024.0)):
        if value < step or unit == "GB":
            if unit == "B":
                return f"{int(value)} B"
            return f"{value:.1f} {unit}"
        value /= step
    return f"{int(n)} B"


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(dt: datetime | None = None) -> str:
    stamp = dt or _utc_now()
    return stamp.strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_iso(value: str | None) -> datetime | None:
    if not value:
        return None
    text = str(value).strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def _safe_id(value: str | None) -> str | None:
    text = (value or "").strip()
    return text if _ID_RE.match(text) else None


def _session_stem(agent_id: str, session_id: str = "") -> str | None:
    """Filesystem stem for one thread.

    Reuse mode (no session_id) stays ``<agent>.json``. Concurrent on-mode
    tasks (REQ-65) write ``<agent>__<session>.json`` so two running chats
    do not clobber each other.
    """
    agent = _safe_id(normalize_agent_id(agent_id))
    if agent is None:
        return None
    sid = _safe_id((session_id or "").strip())
    if not sid:
        return agent
    combined = f"{agent}__{sid}"
    if _ID_RE.match(combined):
        return combined
    trimmed = combined[:128]
    return trimmed if _ID_RE.match(trimmed) else None


def _active_path(
    user_key: str,
    agent_id: str,
    base: Path,
    *,
    session_id: str = "",
) -> Path | None:
    uk = _safe_id(user_key)
    stem = _session_stem(agent_id, session_id)
    if uk is None or stem is None:
        return None
    return base / "active" / uk / f"{stem}.json"


def _trash_dir(user_key: str, base: Path) -> Path | None:
    uk = _safe_id(user_key)
    if uk is None:
        return None
    return base / "trash" / uk


def _atomic_write(path: Path, record: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(record, handle, indent=2, default=str)
            handle.write("\n")
        for attempt in range(5):
            try:
                os.replace(tmp, path)
                break
            except PermissionError:
                if os.name != "nt" or attempt == 4:
                    raise
                time.sleep(0.01 * (attempt + 1))
    except Exception:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


def _read_json(path: Path) -> dict[str, Any] | None:
    try:
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, json.JSONDecodeError):
        return None
    return data if isinstance(data, dict) else None


def _normalize_messages(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    out: list[dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        role = item.get("role") or item.get("sender") or "user"
        content = item.get("content")
        if content is None:
            content = item.get("text") or ""
        if not isinstance(content, str):
            content = str(content)
        role_raw = str(role)
        if role_raw == "assistant":
            role_s = "assistant"
        elif role_raw in ("status", "info"):
            role_s = role_raw
        elif role_raw in ("system", "tool"):
            role_s = role_raw
        elif role_raw == AGENT_QUESTION_ROLE:
            # A prompt the agent is blocked on. Coerced to ``user`` by the
            # fallback above, which would render the operator's own decision
            # as if they had typed it.
            role_s = role_raw
        else:
            role_s = "user"
        msg: dict[str, Any] = {"role": role_s, "content": content}
        from swarm.core.transcript_roles import tool_metadata_from_turn

        msg.update(tool_metadata_from_turn(item))
        if item.get("native_prefix") is True:
            msg["native_prefix"] = True
        if role_s == "assistant":
            from swarm.core.role_provenance import project_provenance
            project_provenance(item,msg)
            from swarm.core.chat_cache_usage import CACHE_USAGE_KEY, cache_observation

            observation = cache_observation(item.get(CACHE_USAGE_KEY))
            if observation is not None:
                msg[CACHE_USAGE_KEY] = observation
        ts = item.get("ts") or item.get("timestamp") or item.get("created_at")
        if isinstance(ts, str) and ts:
            msg["ts"] = ts
        received_at = item.get("received_at")
        if isinstance(received_at, str) and received_at.strip():
            msg["received_at"] = received_at.strip()
        if item.get("rail_time_unknown") is True:
            msg["rail_time_unknown"] = True
        name = item.get("name")
        if isinstance(name, str) and name.strip():
            msg["name"] = name.strip()
        if item.get("edited") is True or item.get("edited") == "true":
            msg["edited"] = True
        kind = item.get("kind")
        if isinstance(kind, str) and kind.strip():
            msg["kind"] = kind.strip()[:64]
        # The payload of an ``agent_question`` turn: what the agent asked, the
        # options it offered, and the decline label. This normalizer is a
        # whitelist *rebuild*, so a key not copied here does not exist in the
        # file — and ``chat_db`` has to carry the same key on both sides.
        if role_s == AGENT_QUESTION_ROLE:
            question = question_payload_from_row(item.get("question"))
            if question is not None:
                msg["question"] = question
        from_cid = item.get("from_conversation_id")
        if isinstance(from_cid, str) and from_cid.strip():
            msg["from_conversation_id"] = from_cid.strip()[:128]
        # An EXTERNAL task receipt (a ``tasks=True`` harness, e.g. Paperclip):
        # the correlated upstream id and the state at submission. A receipt, not
        # a reply — it carries no assistant text, because a task has no
        # transcript to copy. Same three-hop requirement ``attachments``
        # documents: validated by the shared normalizer, so this cache rebuild
        # and the Django row cannot disagree about what was submitted.
        from swarm.core.reply_threads import project

        project(item, msg)
        team_run = team_run_receipt(item)
        if team_run is not None:
            msg["team_run"] = team_run
        receipt = external_task_receipt(item.get(EXTERNAL_TASK_KEY))
        if receipt is not None:
            msg[EXTERNAL_TASK_KEY] = receipt
        seq = item.get("seq")
        if isinstance(seq, int) and not isinstance(seq, bool):
            msg["seq"] = seq
        if item.get("dispatch_failed") is True:
            msg["dispatch_failed"] = True
        if item.get("fatal_config_error") is True:
            msg["fatal_config_error"] = True
            # the classified Settings section survives rehydrate so the
            # recovery banner can deep-link to the fix, not just reshuffle.
            target = item.get("config_target")
            if isinstance(target, dict) and isinstance(target.get("section"), str):
                msg["config_target"] = {"section": target["section"]}
        # ``attachments`` is a list of ChatAttachment ids carried on the
        # turn. This function is a whitelist *rebuild* — anything not copied
        # here does not exist in the file — so the websocket's
        # ``attachments=[aid]`` was dropped on its way to disk here, and again
        # by ``chat_db._TURN_EXTRA_KEYS`` on its way into Django. Bytes stayed
        # on disk the whole time; only the message -> attachment link was
        # lost, so an uploaded file stopped appearing on its message after a
        # restart.
        attachments = item.get("attachments")
        if isinstance(attachments, list):
            ids = [str(aid).strip() for aid in attachments if isinstance(aid, (str, int))]
            ids = [aid for aid in ids if aid][:64]
            if ids:
                msg["attachments"] = ids
        # The producer of the row's text. This is a whitelist *rebuild*, so a
        # key not copied here does not exist in the file — the same three-hop
        # requirement ``attachments`` above documents. Only a non-empty value is
        # copied: an unresolved producer must read back as *absent*, not as a
        # blank the reader might resolve into the seat it already had open.
        producer = normalize_id(item.get(PRODUCER_KEY))
        if producer:
            msg[PRODUCER_KEY] = producer
        presenter = normalize_id(item.get(PRESENTER_KEY))
        if presenter:
            msg[PRESENTER_KEY] = presenter
        from swarm.core.message_reactions import normalize_reactions

        reactions = normalize_reactions(item.get("reactions"))
        if reactions:
            msg["reactions"] = reactions
        # An invalid emoji must not leave a reaction-only shell with no pill.
        if item.get("reaction_only") is True and reactions:
            msg["reaction_only"] = True
        # the body of a session hop's carried summary. Reached only on
        # the ``context_carried`` ui event — a summary is a boundary marker, not
        # a turn. Redacted again here, not just in ``build_injection_payload``:
        # this is a second durable copy, so an unredacted blob reaching it must
        # not become a secret at rest.
        from swarm.core.transcript_roles import cli_provenance

        provenance = cli_provenance(item.get("cli_provenance"))
        if provenance and item.get("role") == "assistant":
            msg["cli_provenance"] = provenance
        if item.get("kind") == "transport_error" and isinstance(item.get("transport_event_id"), str):
            msg["transport_event_id"] = item["transport_event_id"]
        if item.get("kind") == "provider_switch" and isinstance(item.get("provider_switch"), dict):
            msg["provider_switch"] = item["provider_switch"]
        if "carried_summary" in item:
            from swarm.core.cli_session_hop import redact_injection_text
            from swarm.core.transcript_roles import carried_summary_from_row

            raw_carried = item.get("carried_summary")
            if isinstance(raw_carried, dict) and isinstance(raw_carried.get("text"), str):
                raw_carried = {**raw_carried, "text": redact_injection_text(raw_carried["text"])}
            carried = carried_summary_from_row(raw_carried)
            if carried is not None:
                msg["carried_summary"] = carried
        persona = item.get("persona")
        if isinstance(persona, str) and persona.strip():
            msg["persona"] = persona.strip()
            from swarm.core.chat_db import normalize_persona_accessories

            accessories = normalize_persona_accessories(item.get("accessories") or item.get("persona_accessories"))
            if accessories is not None:
                msg["accessories"] = accessories
        as_tool = item.get("as_tool") or item.get("asTool")
        if isinstance(as_tool, dict):
            msg["as_tool"] = as_tool
        out.append(msg)
    return out


def _normalize_events(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    out: list[dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        row = _normalize_messages([item])
        if not row:
            continue
        event = row[0]
        if "kind" not in event:
            content = str(event.get("content") or "")
            role = str(event.get("role") or "status")
            if content.startswith("Messaged ") or content.startswith("Message from "):
                event["kind"] = "hop"
            elif role in ("status", "info"):
                event["kind"] = role
            else:
                event["kind"] = "status"
        if event.get("role") not in ("status", "info"):
            event["role"] = "status"
        out.append(event)
    return out


def _split_record(messages: Any, ui_events: Any = None) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    from swarm.core.transcript_roles import split_store

    return split_store(
        _normalize_messages(messages),
        _normalize_events(ui_events),
        stamp_seq=True,
    )


def empty_record(
    *,
    user_key: str,
    agent_id: str,
    conversation_id: str = "",
) -> dict[str, Any]:
    now = _iso()
    return {
        "schema": SCHEMA,
        "agent_id": normalize_agent_id(agent_id),
        "user_key": user_key,
        "conversation_id": conversation_id,
        "created_at": now,
        "updated_at": now,
        "messages": [],
        "ui_events": [],
        "cli_sessions": {},
        "cli_session_workspaces": {},
        "cli_hop": None,
        "active_cli": "",
    }


def save(
    user_key: str,
    agent_id: str,
    messages: list[dict[str, Any]] | None = None,
    *,
    conversation_id: str = "",
    session_id: str = "",
    cli_sessions: dict[str, Any] | None = None,
    ui_events: list[dict[str, Any]] | None = None,
    cli_hop: Any = ...,
    active_cli: str | None = None,
    cli_session_workspaces: dict[str, Any] | None = None,
    base_dir: Path | None = None,
    mirror_db: bool = True,
) -> Path | None:
    """Write (or replace) the active thread. Returns the path, or None if ids are unsafe.

    **Which file this writes is chosen by ``session_id`` alone.
    ``conversation_id`` is metadata and never picks a path.** The invariant is
    stated here because it is not obvious: the file *is* named after the
    conversation, so a caller that has a conversation in hand naturally
    reaches for ``conversation_id`` and silently lands on the agent's default
    file instead — one file then carries two conversations, and whichever
    wrote last owns it, so the other one's turns read back as gone.

    A caller that has a ``conversation_id`` and means its own file must pass
    the thread's stem as ``session_id``;
    :func:`session_stem_for_conversation` is the one rule for deriving it, and
    :func:`chat_repository._session_id_for` is the already-imported form. An
    empty ``session_id`` means "the agent's default conversation" and is only
    correct when the caller genuinely means that thread. It is not an error —
    several callers legitimately do — so it is a documented contract rather
    than a rejected call.

    ``messages`` is the model-turn list. Status/info/hop chrome is stored in
    ``ui_events``. Mixed schema-1 lists are split on write.
    ``cli_hop`` / ``active_cli`` default to preserving the existing record
    (``cli_hop=None`` clears a pending quota hop).

    This is also the *only* write path into ``active/<user_key>/``, which is
    what makes :func:`rail_activity_summaries` memoisable: the memo is
    invalidated here, on the tree-changing exits, so a turn written in
    another tab is on the rail's next read rather than whenever the TTL
    lapses. ``_atomic_write`` has no other caller in the module, and
    ``chat_repository.persist_from_cache_record`` re-enters through here with
    ``mirror_db=False``, so a writer that did not invalidate does not exist.
    """
    agent = normalize_agent_id(agent_id)
    uk = _safe_id(user_key)
    if uk is None:
        return None
    base = store_dir(base_dir=base_dir)
    path = _active_path(uk, agent, base, session_id=session_id)
    if path is None:
        return None
    existing = _read_json(path) if path.is_file() else None
    # messages=None means "keep the current transcript". A missing file must
    # not become an empty snapshot that write-through then deletes the
    # Django SoT.
    if existing is None and messages is None:
        try:
            from swarm.core.chat_db import django_transcript_record

            hydrated = django_transcript_record(
                uk,
                agent,
                conversation_id=conversation_id,
                session_id=session_id,
            )
        except Exception:
            # A failed read is not an empty thread. Publishing that snapshot
            # would write-through and delete the Django SoT.
            logger.debug(
                "chat_store refused metadata save; Django hydrate failed for %s/%s",
                uk,
                agent,
                exc_info=True,
            )
            return None
        if hydrated:
            existing = hydrated
    created = (existing or {}).get("created_at") or _iso()
    sessions = (
        normalize_cli_sessions(cli_sessions)
        if cli_sessions is not None
        else normalize_cli_sessions((existing or {}).get("cli_sessions"))
    )
    workspaces = (
        normalize_cli_session_workspaces(cli_session_workspaces)
        if cli_session_workspaces is not None
        else normalize_cli_session_workspaces(
            (existing or {}).get("cli_session_workspaces")
        )
    )
    if cli_hop is ...:
        hop = (existing or {}).get("cli_hop")
    else:
        hop = cli_hop
    try:
        from swarm.core.cli_session_hop import normalize_cli_hop

        hop = normalize_cli_hop(hop)
    except Exception:
        hop = hop if isinstance(hop, dict) else None
    if active_cli is None:
        previous_cli = str((existing or {}).get("active_cli") or "")
    else:
        previous_cli = str(active_cli or "")
    previous_cli = normalize_agent_id(previous_cli) if previous_cli else ""
    if messages is not None:
        if ui_events is not None:
            incoming_events = ui_events
        else:
            from swarm.core.transcript_roles import is_chrome_message

            if any(is_chrome_message(item) for item in messages):
                incoming_events = []
            else:
                incoming_events = (existing or {}).get("ui_events") or []
        turns, events = _split_record(messages, incoming_events)
    else:
        prior_turns, prior_events = _split_record(
            (existing or {}).get("messages"),
            (existing or {}).get("ui_events"),
        )
        if ui_events is not None:
            turns, events = prior_turns, _normalize_events(ui_events)
            _, events = _split_record(turns, events)
        else:
            turns, events = prior_turns, prior_events
    record = {
        "schema": SCHEMA,
        "agent_id": agent,
        "user_key": uk,
        "conversation_id": conversation_id or (existing or {}).get("conversation_id") or "",
        "session_id": session_id or (existing or {}).get("session_id") or "",
        "created_at": created,
        "updated_at": _iso(),
        "messages": turns,
        "ui_events": events,
        "cli_sessions": sessions,
        "cli_session_workspaces": workspaces,
        "cli_hop": hop,
        "active_cli": previous_cli,
    }
    # Django is written first, one row per new message. The file
    # below is the cache. Compact passes mirror_db=False so existing
    # ChatMessage primary keys are left to the compactor.
    if mirror_db and messages is not None:
        try:
            from swarm.core.chat_repository import persist_from_cache_record

            if persist_from_cache_record(uk, agent, record, base_dir=base_dir):
                if uk == GITHUB_WEBHOOK_USER_KEY:
                    _mirror_webhook_session(agent, record, base_dir=base_dir)
                _rail_invalidate(base, uk)
                return path
        except Exception:
            logger.debug(
                "chat repository persist skipped for %s/%s", uk, agent, exc_info=True
            )
    _atomic_write(path, record)
    _rail_invalidate(base, uk)
    if uk == GITHUB_WEBHOOK_USER_KEY:
        _mirror_webhook_session(agent, record, base_dir=base_dir)
    # Fallback when persist_from_cache_record could not own the write
    # (webhook key, missing user). Compact/exports pass mirror_db=False.
    #
    # ``messages is not None`` is load-bearing, and it is the whole fix for
    # the metadata-write-back variant of a sync. ``messages=None`` means "keep
    # whatever the file already holds" — a metadata-only write (mark the
    # active CLI, stamp a hop, store a CLI session id). There is no new
    # transcript in it, and the file it just wrote is derived from the
    # canonical rows, so mirroring it back is a pure round trip through
    # ``replace_db_thread``'s delete-and-reinsert. That turned every
    # ``_mark_active_cli`` into "rebuild the canonical rows from the JSON
    # file", and a stale file (a failed write, a second worker, a file
    # written moments before a concurrent append) silently truncated live
    # content: DB ``['q1','a1','q2']`` → ``['q1','a1']``.
    if mirror_db and messages is not None:
        _mirror_record_to_django(uk, agent, record)
    return path


def _load_record(
    user_key: str,
    agent_id: str,
    *,
    conversation_id: str = "",
    session_id: str = "",
    base_dir: Path | None = None,
) -> dict[str, Any] | None:
    """Read the active thread record for one owner key (no webhook fallback).

    ``session_id`` selects a concurrent on-mode file (REQ-65). ``conversation_id``
    without a session id scans that agent's files for a matching id.
    """
    agent = normalize_agent_id(agent_id)
    base = store_dir(base_dir=base_dir)
    if session_id:
        path = _active_path(user_key, agent, base, session_id=session_id)
        if path is None or not path.is_file():
            return None
        record = _read_json(path)
        if record is None:
            return None
        turns, events = _split_record(record.get("messages"), record.get("ui_events"))
        record["schema"] = SCHEMA
        record["messages"] = turns
        record["ui_events"] = events
        record["cli_sessions"] = normalize_cli_sessions(record.get("cli_sessions"))
        record["cli_session_workspaces"] = normalize_cli_session_workspaces(
            record.get("cli_session_workspaces")
        )
        record["cli_hop"] = record.get("cli_hop")
        record["active_cli"] = str(record.get("active_cli") or "")
        return record
    wanted = (conversation_id or "").strip()
    if wanted:
        for row in list_sessions(user_key, agent, base_dir=base_dir):
            if row.get("conversation_id") != wanted:
                continue
            sid = row.get("session_id") or ""
            if sid:
                found = _load_record(user_key, agent, session_id=sid, base_dir=base_dir)
                if found is not None:
                    return found
            path = _active_path(user_key, agent, base)
            if path is None or not path.is_file():
                return None
            record = _read_json(path)
            if record is None:
                return None
            if (record.get("conversation_id") or "") != wanted:
                return None
            record["messages"] = _normalize_messages(record.get("messages"))
            record["cli_sessions"] = normalize_cli_sessions(record.get("cli_sessions"))
            record["cli_session_workspaces"] = normalize_cli_session_workspaces(
                record.get("cli_session_workspaces")
            )
            record["cli_hop"] = record.get("cli_hop")
            record["active_cli"] = str(record.get("active_cli") or "")
            return record
        return None
    path = _active_path(user_key, agent, base)
    if path is None or not path.is_file():
        return None
    record = _read_json(path)
    if record is None:
        return None
    turns, events = _split_record(record.get("messages"), record.get("ui_events"))
    record["schema"] = SCHEMA
    record["messages"] = turns
    record["ui_events"] = events
    record["cli_sessions"] = normalize_cli_sessions(record.get("cli_sessions"))
    record["cli_session_workspaces"] = normalize_cli_session_workspaces(
        record.get("cli_session_workspaces")
    )
    record["cli_hop"] = record.get("cli_hop")
    record["active_cli"] = str(record.get("active_cli") or "")
    return record


def _mirror_webhook_session(
    agent_id: str,
    record: dict[str, Any],
    *,
    base_dir: Path | None = None,
) -> None:
    """Duplicate a webhook session under the operator key. Never raises.

    The routines dispatcher still writes under ``github-webhook``; mirroring
    the same record under the operator's ``u<pk>`` store makes the fired
    routine visible in the operator's bot chat without changing the webhook
    write path. Skipped when no operator is resolvable.
    """
    conversation_id = str(record.get("conversation_id") or "").strip()
    session_id = str(record.get("session_id") or "").strip()
    if not is_webhook_conversation(conversation_id, session_id):
        return
    operator_key = primary_operator_user_key()
    if not operator_key or operator_key == GITHUB_WEBHOOK_USER_KEY:
        return
    try:
        save(
            operator_key,
            agent_id,
            [dict(item) for item in record.get("messages") or []],
            conversation_id=conversation_id,
            session_id=session_id,
            cli_sessions=record.get("cli_sessions"),
            ui_events=[dict(item) for item in record.get("ui_events") or []],
            cli_hop=record.get("cli_hop"),
            active_cli=str(record.get("active_cli") or ""),
            base_dir=base_dir,
        )
    except Exception:
        logger.exception(
            "Could not mirror webhook session %s to operator store", conversation_id
        )


def is_webhook_conversation(conversation_id: str | None, session_id: str | None = None) -> bool:
    """True when an id belongs to the GitHub webhook / routine session family."""
    for raw in (conversation_id, session_id):
        text = (raw or "").strip()
        if text.startswith(_WEBHOOK_CID_PREFIXES):
            return True
    return False


def _in_running_loop() -> bool:
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return False
    return True


def _mirror_write_done(future: "asyncio.Future") -> None:
    """Release a dispatched mirror and log whatever it raised.

    The write no longer runs on the caller's thread, so its exception has
    nowhere to propagate to. Swallowing it here would make a failed canonical
    write invisible, which is how a reply ends up in the cache only.
    """
    _pending_mirror_writes.discard(future)
    if future.cancelled():
        return
    error = future.exception()
    if error is not None:
        logger.debug("chat_store Django write-through failed off-loop", exc_info=error)


def _mirror_fallback_done(future) -> None:
    """Same contract as :func:`_mirror_write_done`, for the shutdown fallback."""
    if not future.cancelled() and future.exception() is not None:
        logger.debug(
            "chat_store Django write-through failed in the fallback pool",
            exc_info=future.exception(),
        )


def _dispatch_mirror_off_loop(job) -> None:
    """Hand the ORM write to a worker thread and return immediately.

    ``loop.run_in_executor`` is the loop's own default pool, which the loop
    shuts down by joining it — so the write is neither abandoned nor waited
    for here. Nothing on the event loop blocks while the database works.
    """
    loop = asyncio.get_running_loop()
    try:
        future = loop.run_in_executor(None, job)
    except RuntimeError:
        # The loop is closing and will not take more work. A process-wide
        # pool is the last resort: the write must not be dropped, because the
        # JSON file is a derived cache and the database is the only copy of
        # the turn that survives a restart.
        global _mirror_fallback_pool
        if _mirror_fallback_pool is None:
            import concurrent.futures

            _mirror_fallback_pool = concurrent.futures.ThreadPoolExecutor(
                max_workers=1, thread_name_prefix="chat-store-mirror"
            )
        pending = _mirror_fallback_pool.submit(job)
        pending.add_done_callback(_mirror_fallback_done)
        return
    _pending_mirror_writes.add(future)
    future.add_done_callback(_mirror_write_done)


def _mirror_record_to_django(
    user_key: str, agent_id: str, record: dict[str, Any]
) -> None:
    """Write one JSON record through to Django. Never raises.

    Django is the canonical store and the JSON file is derived from it, so a
    loop-thread caller still owes this write — it just must not perform it on
    the loop. Blocking the calling thread here froze every concurrent
    connection on the worker: the ORM raises
    ``SynchronousOnlyOperation`` on an event-loop thread, so the write was
    moved to a pool and then joined with ``.result()``, which stalls the whole
    ASGI process for the length of the database round trip (longer when it
    waits on a row lock or the pool).

    The write now runs on a worker thread and is never waited for, so a
    routine reply saved from a coroutine costs the loop nothing. Off the loop
    — request threads, background workers — the write stays inline and
    synchronous, because there is no loop to protect and the caller is
    entitled to have the row committed when ``save`` returns.

    Skip the hop when this thread already holds an atomic block. The worker
    would wait on that same database lock.
    """

    def _run() -> None:
        from django.db import close_old_connections

        close_old_connections()
        try:
            from swarm.core.chat_db import mirror_json_record_to_django

            mirror_json_record_to_django(user_key, agent_id, record)
        finally:
            close_old_connections()

    try:
        if _in_running_loop():
            from django.db import connection

            if connection.in_atomic_block:
                logger.debug(
                    "chat_store Django write-through skipped for %s/%s inside an atomic block",
                    user_key,
                    agent_id,
                )
                return
            _dispatch_mirror_off_loop(_run)
            return
        from swarm.core.chat_db import mirror_json_record_to_django

        mirror_json_record_to_django(user_key, agent_id, record)
    except Exception:
        logger.debug(
            "chat_store Django write-through skipped for %s/%s",
            user_key,
            agent_id,
            exc_info=True,
        )


def reset_operator_key_cache() -> None:
    """Drop the cached operator key (tests)."""
    global _cached_operator_key
    _cached_operator_key = ""


def primary_operator_user_key() -> str:
    """Chat-store key (``u<pk>``) of the primary installation operator.

    Mirrors :func:`swarm.core.user_preferences.primary_operator_principal` but
    in the filesystem key namespace. Empty when no superuser is resolvable
    (headless / no-DB) or the DB is unavailable.

    Inside a running event loop the last sync lookup is reused. Querying
    there raises ``SynchronousOnlyOperation`` and used to skip the mirror,
    so a routine reply stayed on the webhook key while the operator file
    kept the older prompt.
    """
    global _cached_operator_key
    if _in_running_loop():
        return _cached_operator_key
    try:
        from django.contrib.auth import get_user_model

        operator = (
            get_user_model()
            .objects.filter(is_superuser=True, is_active=True)
            .order_by("pk")
            .first()
        )
    except Exception:
        logger.debug("Primary operator lookup failed", exc_info=True)
        return _cached_operator_key
    key = user_key_for(operator) if operator is not None else ""
    _cached_operator_key = key
    return key


def _record_freshness(record: dict[str, Any] | None) -> tuple[str, int]:
    """Sort key: later ``updated_at``, then longer transcript."""
    if not isinstance(record, dict):
        return ("", -1)
    messages = record.get("messages") if isinstance(record.get("messages"), list) else []
    events = record.get("ui_events") if isinstance(record.get("ui_events"), list) else []
    return (str(record.get("updated_at") or ""), len(messages) + len(events))


def _webhook_read_allowed(user_key: str) -> bool:
    """Scope the webhook read-through to the operator (or a headless install)."""
    operator_key = primary_operator_user_key()
    if operator_key:
        return user_key == operator_key
    # No operator row to scope to: the webhook store is installation-global
    # and a headless install has a single reader, so allow the fallback.
    return True


def _webhook_read_through(
    user_key: str,
    agent_id: str,
    *,
    conversation_id: str = "",
    session_id: str = "",
    base_dir: Path | None = None,
) -> dict[str, Any] | None:
    """Read-only fallback to the webhook store for ``conv-github-*`` ids.

    Lets the operator chat hydrate routine sessions recorded before the
    operator mirror (or when the operator row is unavailable) without
    duplicating or migrating the file.
    """
    if user_key == GITHUB_WEBHOOK_USER_KEY:
        return None
    if not is_webhook_conversation(conversation_id, session_id):
        return None
    if not _webhook_read_allowed(user_key):
        return None
    return _load_record(
        GITHUB_WEBHOOK_USER_KEY,
        agent_id,
        conversation_id=conversation_id,
        session_id=session_id,
        base_dir=base_dir,
    )


def load_or_django(
    user_key: str,
    agent_id: str,
    *,
    conversation_id: str = "",
    session_id: str = "",
    base_dir: Path | None = None,
) -> dict[str, Any] | None:
    """File record if present, otherwise the Django transcript.

    :func:`load` stays file-only so archive/trash still looks empty.
    Append paths (mailbox, lifecycle audit, CLI metadata) use this so a
    Django-only thread is not replaced by the one new line.
    """
    record = load(
        user_key,
        agent_id,
        conversation_id=conversation_id,
        session_id=session_id,
        base_dir=base_dir,
    )
    if record is not None:
        return record
    try:
        from swarm.core.chat_db import django_transcript_record

        return django_transcript_record(
            user_key,
            agent_id,
            conversation_id=conversation_id,
            session_id=session_id,
        )
    except Exception:
        logger.debug("chat_store Django hydrate skipped for %s/%s", user_key, agent_id, exc_info=True)
        return None


def load(
    user_key: str,
    agent_id: str,
    *,
    conversation_id: str = "",
    session_id: str = "",
    base_dir: Path | None = None,
    allow_shared_webhook: bool = True,
) -> dict[str, Any] | None:
    """Return the active thread record, or None if missing / unsafe ids.

    ``session_id`` selects a concurrent on-mode file (REQ-65). ``conversation_id``
    without a session id scans that agent's files for a matching id. A
    ``conv-github-*`` id missing under the owner key falls back to the
    installation webhook store read-only. A stale owner copy yields
    to a newer webhook record and is refreshed in place.
    """
    record = _load_record(
        user_key,
        agent_id,
        conversation_id=conversation_id,
        session_id=session_id,
        base_dir=base_dir,
    )
    if not allow_shared_webhook:
        return record
    fallback = _webhook_read_through(
        user_key,
        agent_id,
        conversation_id=conversation_id,
        session_id=session_id,
        base_dir=base_dir,
    )
    if (
        record is not None
        and fallback is not None
        and _record_freshness(fallback) > _record_freshness(record)
    ):
        _mirror_webhook_session(agent_id, fallback, base_dir=base_dir)
        return fallback
    if record is not None:
        return record
    return fallback


def list_sessions(
    user_key: str,
    agent_id: str,
    *,
    base_dir: Path | None = None,
) -> list[dict[str, Any]]:
    """All active files for one agent (reuse file + concurrent task files)."""
    uk = _safe_id(user_key)
    agent = normalize_agent_id(agent_id)
    if uk is None:
        return []
    root = store_dir(base_dir=base_dir) / "active" / uk
    if not root.is_dir():
        return []
    prefix = f"{agent}__"
    items: list[dict[str, Any]] = []
    for path in root.glob("*.json"):
        stem = path.stem
        session = ""
        if stem == agent:
            session = ""
        elif stem.startswith(prefix):
            session = stem[len(prefix) :]
        else:
            continue
        record = _read_json(path) or {}
        turns, events = _split_record(record.get("messages"), record.get("ui_events"))
        items.append(
            {
                "agent_id": agent,
                "session_id": session or record.get("session_id") or "",
                "conversation_id": record.get("conversation_id") or "",
                "updated_at": record.get("updated_at") or "",
                "created_at": record.get("created_at") or "",
                "message_count": len(turns) + len(events),
                "bytes": _file_size(path),
            }
        )
    items.sort(key=lambda row: row.get("updated_at") or "", reverse=True)
    return items


def rail_activity_index(
    *,
    base_dir: Path | None = None,
    user_key: str = "u0",
) -> dict[str, str]:
    """Newest ``updated_at`` per seat id across every persisted thread.

    One directory listing serves the whole rail: keys are the thread ids the
    store already uses (``team:<id>``, ``remote:<id>``, bare agent ids),
    values are the ISO-8601 ``updated_at`` each ``save()`` stamps. Sessions
    of one seat (``<id>__<sid>`` files) collapse into the newest. Honest
    absence — a seat with no persisted thread is simply not in the map;
    callers must not fabricate "now".

    The same sweep as :func:`rail_activity_summaries` over the same memo, so
    the two can never disagree about which session of a seat is newest.
    """
    rows = _rail_activity_rows(base_dir=base_dir, user_key=user_key)
    if rows is None:
        return {}
    return {seat: at for seat, at, _text, _preview, _event_at in rows}


# rail snippets are one short line — bounded at write time so the
# catalog payload cannot balloon with long transcripts.
SNIPPET_MAX_CHARS = 160


def _reaction_only_emoji(turn: dict[str, Any]) -> str:
    """Emoji that stands in for an empty reaction-only turn."""
    if turn.get("reaction_only") is not True:
        return ""
    reactions = turn.get("reactions") or []
    if not isinstance(reactions, list):
        return ""
    for row in reactions:
        if not isinstance(row, dict):
            continue
        emoji = str(row.get("emoji") or "").strip()
        if emoji:
            return emoji
    return ""


def _visible_turn_text(turn: dict[str, Any]) -> str:
    """Snippet text for one turn. A reaction-only reply is its emoji."""
    emoji = _reaction_only_emoji(turn)
    if emoji:
        return emoji
    return str(turn.get("content") or "").strip()


def _latest_visible_turn(turns: Any) -> dict[str, Any] | None:
    """Newest human-visible turn. Chrome never wins the rail snippet."""
    if not isinstance(turns, list):
        return None
    try:
        from swarm.core.transcript_roles import is_chrome_message

        candidates = [t for t in reversed(turns) if not is_chrome_message(t)]
    except Exception:
        candidates = [t for t in reversed(turns) if isinstance(t, dict)]
    for turn in candidates:
        if not isinstance(turn, dict):
            continue
        if _visible_turn_text(turn):
            return turn
    return None


def _flatten_snippet(text: str) -> str:
    flattened = " ".join((text or "").split())
    if len(flattened) > SNIPPET_MAX_CHARS:
        return flattened[: SNIPPET_MAX_CHARS - 1].rstrip() + "…"
    return flattened


def _snippet_from_turns(turns: Any) -> str:
    """Newest human-visible turn text, flattened and capped.

    Chrome (status/system chatter) never becomes the snippet: the rail row
    should read like the conversation, not like telemetry.
    """
    turn = _latest_visible_turn(turns)
    if not isinstance(turn, dict):
        return ""
    return _flatten_snippet(_visible_turn_text(turn))


def _preview_class_for_turn(turn: dict[str, Any] | None) -> str:
    """error vs reply for the turn that became the rail snippet."""
    if turn is None:
        return ""
    from swarm.core.cli_session_error import classify_output_preview

    return classify_output_preview(str(turn.get("content") or ""), meta=turn)


def stamp_rail_activity(
    payload: dict[str, Any], summary: dict[str, Any] | None, *, owner: str | None = None
) -> None:
    """Copy a rail activity summary onto a catalog row.

    ``last_message_class`` is set only for error previews so ordinary rows
    stay unchanged.
    """
    if not summary:
        return
    if owner is not None:
        payload["rail_cache_scope"] = owner
    # Record updated_at is for ranking, not the timestamp of the snippet.
    payload["last_message_at"] = summary.get("event_at") or ""
    text = summary.get("text") or ""
    if text:
        payload["last_message"] = text
    if summary.get("preview_class") == "error":
        payload["last_message_class"] = "error"


# ---------------------------------------------------------------------------
# Rail activity sweep
# ---------------------------------------------------------------------------
#
# The three catalog endpoints the rail loads together (``/v1/blueprints/``,
# ``/v1/remotes/``, ``/v1/team-rosters/``) all ask the same question of the
# same tree, and each one used to read and ``json.loads`` every persisted
# transcript of every seat to keep one summary line per seat. Two changes
# fix that, and the second is what makes the first safe:
#
#   * only the file that *wins* a seat is parsed in full — the losing
#     sessions of a seat are ranked from a bounded head read;
#   * the whole sweep is memoised against a signature of the store that the
#     walk has to compute anyway, so the three endpoints share one walk.
#
# MEMO KEY
#
#     key = (owner dir, dir mtime_ns, file count, newest file mtime_ns,
#            total bytes, write counter)
#
# The four store terms are free: they come out of the ``stat`` calls the
# sweep makes anyway, so recognising an unchanged store costs one ``stat``
# per thread file and *no file reads at all*. The write counter is the part
# that carries the correctness argument, and the two together are why the
# key cannot collide:
#
#   1. Every write this process makes funnels through :func:`save` (the
#      module's only ``_atomic_write`` caller; ``persist_from_cache_record``
#      re-enters through ``save(mirror_db=False)``), and ``save`` calls
#      :meth:`_RailActivityMemo.invalidate` on each tree-changing exit.
#   2. A reader reads the counter *before* it walks and stores its result
#      under that value. So either the walk was pre-write, in which case
#      the next caller reads a strictly larger counter and cannot hit the
#      entry; or the drop landed after the store, which removes it. No
#      interleaving leaves a pre-write summary reachable under a post-write
#      key — and that argument does not mention filesystem timestamp
#      granularity at all, which is what a bare mtime key would depend on.
#   3. A write this process did *not* make changes the file count, or the
#      newest mtime, or the total byte count. All three are
#      nanosecond-resolution, and the total-bytes term also catches a
#      rewrite that lands inside the filesystem's mtime granularity.
#   4. The residue the design admits is therefore exactly one window: a
#   writer outside this process that lands inside the filesystem's mtime
#   granularity *and* leaves the file count and total byte count
#   unchanged. That is a stale rail timestamp for at most
#   ``RAIL_ACTIVITY_CACHE_TTL_SECONDS``, and
#   ``test_the_memo_admits_exactly_one_staleness_window`` pins the bound.
#
# There is no shipped out-of-process writer — ``swarm.cli`` and
# ``swarm_cli`` only read this tree — so the TTL is a bound on the residue,
# not on the ordinary path.

RAIL_ACTIVITY_CACHE_TTL_SECONDS = 5.0
# The head only has to carry ``updated_at``, which ``_atomic_write``
# serialises two keys after ``created_at`` and long before ``messages``, so
# 8 KiB is generous for that and stays a bound for a transcript of any size.
RAIL_ACTIVITY_HEAD_BYTES = 8 * 1024
# Distinct (owner, store state) pairs held at once. A sweep is a few KB, so
# this is a backstop against an unbounded number of owner directories on one
# process, not a sizing decision.
RAIL_ACTIVITY_MEMO_MAX_ENTRIES = 256

# The rail shows the newest human-visible turn, and that turn is at the *end*
# of a transcript. The memo above removes the repeated walk but cannot remove
# this: once per memo miss the sweep still opened the winning transcript of
# every seat and read all of it, so one rail row cost the entire history of
# the seat behind it — permanently, and growing for the life of the install.
#
# So the tail is read instead of the document, and the cost of a seat stops
# being its history:
#
#     one rail row  =  min(transcript size, bounded window)  +  head read
#
# A transcript at or below ``RAIL_ACTIVITY_WHOLE_BYTES`` is still read whole:
# it is bounded already, and a whole parse is exact rather than reconstructed.
# Above that line only the tail window is read, and *any* shape the tail
# cannot answer with confidence falls back to the whole file. Falling back is
# the design, not an escape hatch from it — the rail's summary is never
# reconstructed from a guess.
RAIL_ACTIVITY_TAIL_BYTES = 256 * 1024
RAIL_ACTIVITY_WHOLE_BYTES = 256 * 1024
# How many turns back the tail walks looking for a visible one. A tail of
# chrome is short in practice; a long one is not something to keep paying for
# inside a single sweep, it is a case to hand to the whole file.
RAIL_ACTIVITY_TAIL_MAX_TURNS = 8

# ``save()`` serialises with ``indent=2``, so a top-level key sits at column 2,
# one of its values one level deeper. A ``messages`` array element opens and
# closes at column 4 and its keys sit at column 6; that array closes at
# column 2. A key or a turn's own text cannot imitate one of these —
# ``json.dumps`` escapes newlines inside strings, so a literal newline only
# ever falls between tokens, and the indentation *is* the structure. A file
# written any other way (compact, an older key order, a hand-written record)
# matches none of them and is read whole, which is the authoritative path, so
# every anchor here can only ever cost a whole read.
#
# The array the tail walks is identified by the key that follows it rather
# than the key that opens it. ``save()`` writes ``messages`` and then
# ``ui_events``, and ``ui_events`` is the only array after it that is written
# on every save, so its opening bracket is the one landmark in a transcript
# that says "the array above me ended here". Anchoring on the *opening*
# bracket instead would only work while the whole ``messages`` array fits in
# the window, which is precisely the long conversation this exists for.
#
# What the landmark buys is proof rather than a guess: finding it means the
# window holds that array's own closing bracket, so the turns above it are the
# tail of ``messages`` — the scalars above ``messages`` cannot open a brace at
# column 4 — and the newest of them is the newest turn in the thread. Without
# it the window may have stopped short of the array entirely, and the last
# turn visible would not be the last turn there is.
_TAIL_LANDMARK = b'\n  "ui_events"'
_ARRAY_CLOSE = b'\n  ]'
_TURN_OPEN = b'\n    {'
_TURN_CLOSE = b'\n    }'

# ``save()`` serialises with ``indent=2``, so a top-level key sits at column
# 2 and a turn's own keys sit at column 6. Anchoring the pattern on the
# indentation is what keeps a turn whose *text* contains ``"updated_at"``
# out of the ranking. A file the pattern does not match — a compact write, an
# older key order, a hand-written record — is read in full instead, which is
# the authoritative path, so the anchor can only ever cost a full read.
_UPDATED_AT_HEAD_RE = re.compile(
    rb'^[ \t]{0,4}"updated_at"[ \t]*:[ \t]*"([^"\\]*)"', re.MULTILINE
)

# Indirected so a test can move the memo's clock without patching the
# process-wide ``time`` module, which would move every other timer too.
_rail_clock = time.monotonic


class _RailActivityMemoEntry:
    """One memoised sweep: an immutable row tuple, its own lock, its clock."""

    __slots__ = ("lock", "rows", "stored_at")

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.rows: tuple[tuple[str, str, str, str, str], ...] = ()
        # 0.0 reads as "infinitely old", so a freshly created entry is never
        # mistaken for a filled one.
        self.stored_at = 0.0


class _RailActivityMemo:
    """Process-wide memo of the rail sweep, keyed on the state it saw.

    Two locks, and the split is what makes it safe. The instance lock guards
    the dicts and the counter and is never held across a walk, so one owner's
    walk cannot block another owner's request. The per-entry lock is what
    collapses the three catalog endpoints onto a single walk: the first
    thread in computes and the other two wait and then read the finished
    entry.

    What is stored is a tuple of tuples, so a reader can never observe a
    half-built dict, and a caller that mutates the mapping it was handed
    (``rail_activity_summaries`` builds a fresh one per call) cannot poison
    the next reader.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._entries: dict[tuple, _RailActivityMemoEntry] = {}
        self._write_seq = 0
        self._owner_seq: dict[str, int] = {}

    def invalidate(self, owner: str) -> None:
        """Mark ``owner``'s tree as changed and drop everything derived."""
        with self._lock:
            self._write_seq += 1
            self._owner_seq[owner] = self._write_seq
            for key in [key for key in self._entries if key[0] == owner]:
                del self._entries[key]

    def _counter_for(self, owner: str) -> int:
        """The owner's current write counter.

        An owner with no counter of its own — never written, or evicted —
        reads the global high-water mark, so the value a key carries only
        ever moves forward and a counter is never handed to a second
        generation of entries.
        """
        with self._lock:
            return self._owner_seq.get(owner, self._write_seq)

    def sweep(
        self,
        *,
        owner: str,
        signature: tuple[int, int, int, int],
        walk: Any,
    ) -> tuple[tuple[str, str, str, str, str], ...]:
        """``walk()`` at most once per ``(owner, store state, write counter)``."""
        counter = self._counter_for(owner)
        key = (owner, *signature, counter)
        with self._lock:
            entry = self._entries.get(key)
        if entry is None:
            entry = _RailActivityMemoEntry()
            with self._lock:
                # ``setdefault``, not ``[] =``: a thread that raced here has
                # already published the entry we must wait on.
                entry = self._entries.setdefault(key, entry)
        with entry.lock:
            if (_rail_clock() - entry.stored_at) < RAIL_ACTIVITY_CACHE_TTL_SECONDS:
                return entry.rows
            rows = walk()
            entry.rows = rows
            entry.stored_at = _rail_clock()
            with self._lock:
                # Re-publish: a concurrent ``invalidate`` may have dropped
                # this key while the walk ran. Re-adding it under the
                # counter captured *before* the walk is the whole trick — the
                # next caller reads a larger counter and misses, rather than
                # reading this pre-write snapshot under its own key.
                self._entries[key] = entry
                self._prune_locked()
            return rows

    def _prune_locked(self) -> None:
        now = _rail_clock()
        for key in [
            key
            for key, entry in self._entries.items()
            if (now - entry.stored_at) >= RAIL_ACTIVITY_CACHE_TTL_SECONDS
        ]:
            self._entries.pop(key, None)
        overflow = len(self._entries) - RAIL_ACTIVITY_MEMO_MAX_ENTRIES
        if overflow > 0:
            for key, _entry in sorted(
                self._entries.items(), key=lambda item: item[1].stored_at
            )[:overflow]:
                self._entries.pop(key, None)
        live = {key[0] for key in self._entries}
        for owner in [owner for owner in self._owner_seq if owner not in live]:
            del self._owner_seq[owner]

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()
            self._owner_seq.clear()

    def owner_keys(self) -> set[str]:
        """Owner directories with a live entry (tests)."""
        with self._lock:
            return {key[0] for key in self._entries}


_RAIL_ACTIVITY_MEMO = _RailActivityMemo()


def reset_rail_activity_cache() -> None:
    """Drop every memoised rail sweep (tests; an operator escape hatch)."""
    _RAIL_ACTIVITY_MEMO.clear()


def _rail_owner_root(base_dir: Path | None, user_key: str) -> Path | None:
    uk = _safe_id(user_key)
    if uk is None:
        return None
    return store_dir(base_dir=base_dir) / "active" / uk


def _rail_invalidate(base: Path, user_key: str) -> None:
    """Drop this owner's memoised sweeps after its tree changed.

    Called from :func:`save` — the module's only writer of ``active/`` — and
    from the retention mutators that move files in or out of the tree. The
    store signature already catches those, so this is defence in depth: it is
    what covers a filesystem coarse enough to hide the rewrite.
    """
    uk = _safe_id(user_key)
    if uk is None:
        return
    root = base / "active" / uk
    if not root.is_dir():
        return
    _RAIL_ACTIVITY_MEMO.invalidate(str(root.resolve()))


def _rail_store_state(
    root: Path,
) -> tuple[list[tuple[Path, int, int]], tuple[int, int, int, int]]:
    """Per-file ``(path, mtime_ns, size)`` plus the store signature.

    The signature is the store half of the memo key, gathered from the
    ``stat`` calls the sweep already makes — so a memo hit costs one
    ``stat`` per thread file and not one byte of transcript.
    """
    files: list[tuple[Path, int, int]] = []
    newest_mtime = 0
    total_bytes = 0
    for path in root.glob("*.json"):
        try:
            info = path.stat()
        except OSError:
            continue
        files.append((path, info.st_mtime_ns, info.st_size))
        newest_mtime = max(newest_mtime, info.st_mtime_ns)
        total_bytes += info.st_size
    try:
        dir_mtime = root.stat().st_mtime_ns
    except OSError:
        dir_mtime = 0
    return files, (dir_mtime, len(files), newest_mtime, total_bytes)


def _read_updated_at_head(path: Path) -> str | None:
    """``updated_at`` from the head of a thread file, or ``None``.

    A bounded ``read``, not a read-then-slice: a transcript of any size
    costs at most :data:`RAIL_ACTIVITY_HEAD_BYTES`. ``None`` means "cannot
    answer" — no match, or two matches that disagree because a turn's own
    text carried the key — and sends the caller to the authoritative full
    read. Guessing here would rank a seat on the wrong session, which is
    the one thing this sweep must not do.
    """
    try:
        with open(path, "rb") as handle:
            head = handle.read(RAIL_ACTIVITY_HEAD_BYTES)
    except OSError:
        return None
    first: str | None = None
    for match in _UPDATED_AT_HEAD_RE.finditer(head):
        value = match.group(1).decode("utf-8", "replace")
        if first is None:
            first = value
        elif first != value:
            return None
    return first


def _rail_contested_winner(group: list[tuple[Path, int, int]]) -> int | None:
    """Index of the file that wins a multi-file seat, or ``None`` for full reads.

    One full read per *seat* instead of one per *file* is the point of the
    bounded read: the sessions that lose are settled on their head alone.
    ``None`` means "do not guess" — a seat whose head answer is missing or
    blank goes back to reading all of its files.
    """
    if len(group) < 2:
        return None
    heads: list[str] = []
    for path, _mtime_ns, _size in group:
        value = _read_updated_at_head(path)
        if not (isinstance(value, str) and value.strip()):
            return None
        heads.append(value)
    winner = 0
    best = float("-inf")
    for index, value in enumerate(heads):
        instant = _parse_iso(value)
        # Same rank rule as the full path: the record's own instant, with
        # the file's mtime only as the fallback for an unparseable one.
        rank = instant.timestamp() if instant is not None else group[index][1] / 1e9
        if rank >= best:
            winner, best = index, rank
    return winner


def _read_messages_tail(path: Path, size: int) -> list[dict[str, Any]]:
    """The last turns of a thread's ``messages`` array, oldest first.

    Bounded by construction: one ``seek`` to ``size - WINDOW`` and one
    ``read`` of :data:`RAIL_ACTIVITY_TAIL_BYTES`, whatever the file weighs, so
    a two-hundred-megabyte transcript costs the same as a two-hundred-kilobyte
    one. The turns come back in the same order and the same shape as
    ``record["messages"]``, so :func:`_latest_visible_turn` cannot tell which
    end it was handed and the caller needs no separate "is this the newest"
    flag.

    An empty list means "the tail cannot say", and every reason is listed in
    the docstring of :func:`_rail_large_record_summary`. None of them is
    answered by guessing.
    """
    try:
        with open(path, "rb") as handle:
            # The size the caller chose the window from, re-checked against the
            # file now open. A transcript that grew or shrank in between was
            # cut at an offset that no longer describes it, so the window
            # would be reporting on bytes that are not the transcript's.
            if handle.seek(0, os.SEEK_END) != size:
                return []
            handle.seek(max(0, size - RAIL_ACTIVITY_TAIL_BYTES))
            tail = handle.read(RAIL_ACTIVITY_TAIL_BYTES)
    except OSError:
        return []
    landmark = tail.rfind(_TAIL_LANDMARK)
    if landmark < 0:
        return []
    close = tail.rfind(_ARRAY_CLOSE, 0, landmark)
    if close < 0:
        return []
    # Everything from the window's start to ``messages``' own closing bracket
    # is that array, because ``messages`` is the last top-level array before
    # the landmark and nothing above it in the window is written as one.
    region = tail[:close]
    turns: list[dict[str, Any]] = []
    cursor = len(region)
    while len(turns) < RAIL_ACTIVITY_TAIL_MAX_TURNS:
        end = region.rfind(_TURN_CLOSE, 0, cursor)
        if end < 0:
            break
        start = region.rfind(_TURN_OPEN, 0, end)
        if start < 0:
            break
        try:
            turn = json.loads(region[start + 1 : end + len(_TURN_CLOSE)])
        except (json.JSONDecodeError, UnicodeDecodeError):
            # Bytes that claimed to be a turn and were not one. Refusing to
            # interpret them is the whole reason this is safe.
            return []
        if not isinstance(turn, dict):
            return []
        turns.append(turn)
        cursor = start
    turns.reverse()
    return turns


def _rail_turn_instant(turn: dict[str, Any] | None) -> str:
    """Read the instant of the selected turn, never the file's update time.

    A provider timestamp (ts/timestamp/created_at) is retained verbatim;
    older turns without their own time stay unknown. Live Swarm turns are
    already stamped once at append_turn, so that durable receiver-side
    timestamp does not change when the transcript is rewritten.
    """
    if not isinstance(turn, dict):
        return ""
    keys = ("received_at",) if turn.get("rail_time_unknown") is True else (
        "ts", "timestamp", "created_at", "received_at"
    )
    for key in keys:
        value = turn.get(key)
        if (
            isinstance(value, str) and re.search(r"(?:Z|[+-]\d{2}:?\d{2})$", value.strip())
            and _parse_iso(value.strip()) is not None
        ):
            return value.strip()
    return ""


def _rail_record_summary(path: Path) -> tuple[str, str, str, str]:
    """``(at, snippet, preview_class)`` for the one file a seat will show.

    A transcript small enough to be bounded already is read whole, which is
    exact. A larger one is not read at all: its instant comes from the bounded
    head and its newest visible turn from the bounded tail.
    """
    size = _file_size(path)
    if size <= RAIL_ACTIVITY_WHOLE_BYTES:
        record = _read_json(path) or {}
        updated = record.get("updated_at")
        if not (isinstance(updated, str) and updated.strip()):
            return ("", "", "", "")
        turn = _latest_visible_turn(record.get("messages"))
        snippet = _flatten_snippet(_visible_turn_text(turn)) if isinstance(turn, dict) else ""
        return (updated, snippet, _preview_class_for_turn(turn) if snippet else "", _rail_turn_instant(turn))
    return _rail_large_record_summary(path, size)


def _rail_large_record_summary(path: Path, size: int) -> tuple[str, str, str, str]:
    """The same summary, from a large transcript's head and tail.

    Five things can each send this to the whole file, and none of them is a
    reason to guess:

    * the head does not carry the instant (an older key order puts it past
      the window, or the file was not written by this store);
    * the tail window does not reach the landmark that says where the
      ``messages`` array ends, so the turns it can see are not provably the
      last turns — a transcript whose chrome tail alone exceeds the window
      lands here;
    * the newest turns in the window are all chrome and the window runs out
      before a visible one, so "no visible turn" is unproven;
    * a slice that claimed to be a turn did not parse;
    * the file changed size while it was being read, so the window was cut at
      a byte offset that no longer describes it.

    The whole file is the authoritative read, so every one of those is a
    correct answer at the old cost and none of them is a wrong one.
    """
    updated = _read_updated_at_head(path)
    if not (isinstance(updated, str) and updated.strip()):
        record = _read_json(path) or {}
        stored = record.get("updated_at")
        if not (isinstance(stored, str) and stored.strip()):
            return ("", "", "", "")
        updated = stored
    turn = _latest_visible_turn(_read_messages_tail(path, size))
    if turn is None:
        record = _read_json(path) or {}
        turn = _latest_visible_turn(record.get("messages"))
        if not isinstance(turn, dict):
            return (updated, "", "", "")
    snippet = _flatten_snippet(_visible_turn_text(turn))
    return (updated, snippet, _preview_class_for_turn(turn) if snippet else "", _rail_turn_instant(turn))


def _rail_group_summary(group: list[tuple[Path, int, int]]) -> tuple[str, str, str, str]:
    """The authoritative path for one seat: read every file, keep the winner.

    Reached only when a head read could not rank every session of the seat —
    one unreadable instant and all of them are read whole. That is what "never
    guess" costs, and it is the same trade the bounded head read already
    made.
    """
    best_rank: float | None = None
    best = ("", "", "", "")
    for path, mtime_ns, _size in group:
        record = _read_json(path) or {}
        updated = record.get("updated_at")
        if not (isinstance(updated, str) and updated.strip()):
            continue
        instant = _parse_iso(updated)
        rank = instant.timestamp() if instant is not None else mtime_ns / 1e9
        if best_rank is not None and rank < best_rank:
            continue
        best_rank = rank
        turn = _latest_visible_turn(record.get("messages"))
        snippet = _flatten_snippet(_visible_turn_text(turn)) if isinstance(turn, dict) else ""
        best = (updated, snippet, _preview_class_for_turn(turn) if snippet else "", _rail_turn_instant(turn))
    return best


def _rail_seat_summary(group: list[tuple[Path, int, int]]) -> tuple[str, str, str, str]:
    """One seat's summary: rank its sessions on their heads, parse one.

    The three cases, in the order they are tried, and each falls back to a
    *more* authoritative read rather than to an answer of lower confidence:

    * one session — nothing to rank, so it goes straight to its summary and
      never pays for a head read whose result would be thrown away;
    * several sessions — ranked from their heads, and only the winner is
      summarised;
    * any session whose head cannot say — the whole seat is read, because a
      seat ranked on a guess would show the wrong session's turn.
    """
    if len(group) < 2:
        return _rail_record_summary(group[0][0])
    winner = _rail_contested_winner(group)
    if winner is not None:
        return _rail_record_summary(group[winner][0])
    return _rail_group_summary(group)


def _rail_sweep(files: list[tuple[Path, int, int]]) -> tuple[tuple[str, str, str, str, str], ...]:
    """One full pass over the store. Rows are ``(seat, at, text, class, event_at)``."""
    seats: dict[str, list[tuple[Path, int, int]]] = {}
    for item in files:
        # Sessions of one seat (``<id>__<sid>``) collapse into the newest, and
        # the seat's position is where it was first seen, as before.
        seats.setdefault(item[0].stem.split("__", 1)[0], []).append(item)
    rows: list[tuple[str, str, str, str, str]] = []
    for seat, group in seats.items():
        summary = _rail_seat_summary(group)
        # A seat whose only files carry no instant is absent, not blank.
        if summary[0]:
            rows.append((seat, *summary))
    return tuple(rows)


def _rail_activity_rows(
    *,
    base_dir: Path | None = None,
    user_key: str = "u0",
) -> tuple[tuple[str, str, str, str, str], ...] | None:
    """Memoised sweep rows for one owner. ``None`` when it has no directory."""
    root = _rail_owner_root(base_dir, user_key)
    if root is None or not root.is_dir():
        return None
    files, signature = _rail_store_state(root)
    # ``resolve`` rather than ``str`` so ``./chats`` and a symlinked
    # ``SWARM_CHAT_DIR`` are the same owner: two spellings of one directory
    # would leave each other's entries un-invalidatable.
    return _RAIL_ACTIVITY_MEMO.sweep(
        owner=str(root.resolve()),
        signature=signature,
        walk=lambda: _rail_sweep(files),
    )


def rail_activity_summaries(
    *,
    base_dir: Path | None = None,
    user_key: str = "u0",
) -> dict[str, dict[str, str]]:
    """Newest activity rank and matching snippet/event instant per seat.

    Same sweep as :func:`rail_activity_index` but each value carries the
    newest human-visible turn text alongside its own ISO instant:
    ``{seat: {"at": activity_iso, "text": snippet, "event_at": event_iso}}``. Seats with only chrome turns
    still surface (the instant is real) with an empty snippet. Feeds the
    catalog's ``last_message_at`` / ``last_message`` so every rail row can
    hydrate its activity line on first paint, whatever the agent kind.

    Memoised on the store signature and on a counter :func:`save` bumps, so
    the three endpoints a rail mount loads together share one walk, and a
    write is on the next read rather than whenever the TTL lapses. The
    sweep stays complete — every seat is represented, and no thread is
    dropped to make it cheaper.
    """
    rows = _rail_activity_rows(base_dir=base_dir, user_key=user_key)
    if rows is None:
        return {}
    return {
        seat: {"at": at, "text": text, "preview_class": preview_class, "event_at": event_at}
        for seat, at, text, preview_class, event_at in rows
    }


def normalize_cli_sessions(raw: Any) -> dict[str, str]:
    """``{cli_name: session_id}`` with unsafe keys/values dropped (no secrets)."""
    from swarm.core.cli_sessions import sanitize_cli_session_id

    if not isinstance(raw, dict):
        return {}
    out: dict[str, str] = {}
    for key, value in raw.items():
        cli = normalize_agent_id(str(key))
        sid = sanitize_cli_session_id(value)
        if cli and sid:
            out[cli] = sid
    return out


#: Control characters that must never survive into a stored directory path.
#: A workspace is not a secret, but it is operator-visible text that ends up in
#: JSON and in a notice, and a newline in it would forge a second line there.
_WORKSPACE_CONTROL_CHARS = frozenset(chr(c) for c in range(0x20)) | {"\x7f"}


def normalize_cli_session_workspaces(raw: Any) -> dict[str, str]:
    """``{cli_name: workspace_dir}`` — the directory each session id lives in.

    A sibling of :func:`normalize_cli_sessions` on the thread record rather
    than a widening of it: a session id is handed to a CLI on a command line
    and sanitized as an opaque id-shaped token, while a workspace is a
    filesystem path Swarm must read back verbatim in order to ``stat`` it. One
    map per value grammar, side by side, both normalized on every read.
    """
    if not isinstance(raw, dict):
        return {}
    out: dict[str, str] = {}
    for key, value in raw.items():
        name = str(key).strip()
        # Reject a blank key outright rather than letting ``normalize_agent_id``
        # fold it into ``_default``: that name is the real default-model seat, so
        # a stray empty key would write a workspace onto somebody else's thread.
        cli = normalize_agent_id(name) if name else ""
        if not cli or not isinstance(value, str):
            continue
        text = value.strip()
        # Absolute only. A relative workspace would resolve against whatever
        # cwd the reader happens to hold, which is exactly the ambiguity that
        # makes a path unsafe to stat.
        is_abs = (
            text.startswith("/")
            or text.startswith("\\\\")
            or (len(text) >= 3 and text[0].isalpha() and text[1] == ":" and text[2] in ("\\", "/"))
        )
        if not text or not is_abs:
            continue
        if any(ch in _WORKSPACE_CONTROL_CHARS for ch in text):
            continue
        if len(text) > 4096:  # beyond PATH_MAX: unusable, and a cost on read
            continue
        out[cli] = text
    return out


def _agent_stem_files(user_key: str, agent_id: str, base: Path) -> list[Path]:
    """Every active file this seat owns: ``<agent>.json`` and ``<agent>__*.json``."""
    uk = _safe_id(user_key)
    agent = normalize_agent_id(agent_id)
    if uk is None or agent is None:
        return []
    root = base / "active" / uk
    if not root.is_dir():
        return []
    return sorted(
        path
        for path in root.glob("*.json")
        if path.stem == agent or path.stem.startswith(f"{agent}__")
    )


def archive(
    user_key: str,
    agent_id: str,
    *,
    base_dir: Path | None = None,
) -> Path | None:
    """Move the seat's active thread(s) to trash. Returns the first trash path,
    or None if nothing moved.

    Every file the seat owns moves, not just ``<agent>.json``. A per-conversation
    thread lives in ``<agent>__<conversation_id>.json``, and leaving those in
    ``active/`` meant an archived session could still be read back — and, once
    the trash was emptied, re-imported into the database.
    """
    agent = normalize_agent_id(agent_id)
    base = store_dir(base_dir=base_dir)
    trash = _trash_dir(user_key, base)
    sources = _agent_stem_files(user_key, agent, base)
    if trash is None or not sources:
        return None
    trash.mkdir(parents=True, exist_ok=True)
    first: Path | None = None
    for src in sources:
        dest = trash / f"{src.stem}__{_utc_now().strftime('%Y%m%dT%H%M%SZ')}.json"
        # Collision (same-second archive): add a counter suffix.
        if dest.exists():
            for idx in range(2, 50):
                candidate = trash / f"{src.stem}__{_utc_now().strftime('%Y%m%dT%H%M%SZ')}-{idx}.json"
                if not candidate.exists():
                    dest = candidate
                    break
        try:
            shutil.move(str(src), str(dest))
        except OSError:
            logger.debug("chat_store archive move failed for %s", src, exc_info=True)
            continue
        if first is None:
            first = dest
    _rail_invalidate(base, user_key)
    return first


def purge_conversation(
    user_key: str,
    agent_id: str,
    conversation_id: str,
    *,
    base_dir: Path | None = None,
) -> int:
    """Hard-delete the active cache file(s) that hold one conversation.

    the database tombstone (``ChatConversation.purged_at``) is what makes
    the deletion durable — a cache file alone must never be able to bring the
    thread back. Deleting the file too is belt-and-braces for the ordinary
    case and is what stops the bytes from sitting on disk after the user asked
    for them to be gone.

    Matches by predicted stem *and* by the ``conversation_id`` the record
    itself claims, so a file written under a layout the prediction did not
    guess is still removed. Returns the number of files unlinked.
    """
    base = store_dir(base_dir=base_dir)
    agent = normalize_agent_id(agent_id)
    candidates: set[Path] = set()
    stem = session_stem_for_conversation(
        user_key, agent, conversation_id, base_dir=base_dir
    )
    uk = _safe_id(user_key)
    for candidate_stem in {stem, str(conversation_id or "").strip()}:
        if uk is None or not candidate_stem:
            continue
        path = _active_path(uk, agent, base, session_id=candidate_stem)
        if path is not None:
            candidates.add(path)
    if uk is not None:
        for path in _agent_stem_files(user_key, agent, base):
            record = _read_json(path) or {}
            if str(record.get("conversation_id") or "").strip() == str(conversation_id or "").strip():
                candidates.add(path)
    removed = 0
    for path in sorted(candidates):
        try:
            path.unlink()
            removed += 1
        except FileNotFoundError:
            continue
        except OSError:
            logger.debug("chat_store purge unlink failed for %s", path, exc_info=True)
    if removed:
        _rail_invalidate(base, uk)
    return removed


def archive_all(user_key: str, *, base_dir: Path | None = None) -> list[str]:
    """Move every active thread for ``user_key`` to trash. Returns archived agent ids."""
    archived: list[str] = []
    for summary in list_active(user_key, base_dir=base_dir):
        if archive(user_key, summary["agent_id"], base_dir=base_dir) is not None:
            archived.append(summary["agent_id"])
    return archived


def restore(
    user_key: str,
    agent_id: str,
    *,
    base_dir: Path | None = None,
) -> Path | None:
    """Restore the newest trash copy for ``agent_id``.

    If an active file already exists it is archived first (conservative).
    """
    agent = normalize_agent_id(agent_id)
    base = store_dir(base_dir=base_dir)
    trash = _trash_dir(user_key, base)
    if trash is None or not trash.is_dir():
        return None
    candidates = sorted(
        (
            path
            for path in trash.iterdir()
            if path.is_file() and path.suffix == ".json" and _trash_agent(path.stem) == agent
        ),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    if not candidates:
        return None
    active = _active_path(user_key, agent, base)
    if active is not None and active.is_file():
        archive(user_key, agent, base_dir=base)
    dest = _active_path(user_key, agent, base)
    if dest is None:
        return None
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(candidates[0]), str(dest))
    _rail_invalidate(base, user_key)
    return dest


def empty_trash(user_key: str, *, base_dir: Path | None = None) -> int:
    """Hard-delete trash files for ``user_key``. Returns the number removed."""
    trash = _trash_dir(user_key, store_dir(base_dir=base_dir))
    if trash is None or not trash.is_dir():
        return 0
    removed = 0
    for path in list(trash.iterdir()):
        if not path.is_file():
            continue
        try:
            path.unlink()
            removed += 1
        except OSError:
            continue
    return removed


def _trash_agent(stem: str) -> str | None:
    match = _TRASH_STAMP_RE.match(stem)
    if match:
        return match.group(1)
    # Counter suffix: agent__stamp-2
    if "__" in stem:
        return stem.rsplit("__", 1)[0]
    return None


def _file_size(path: Path) -> int:
    try:
        return int(path.stat().st_size)
    except OSError:
        return 0


def list_active(user_key: str, *, base_dir: Path | None = None) -> list[dict[str, Any]]:
    """Summaries of active threads for one user, newest updated first."""
    uk = _safe_id(user_key)
    if uk is None:
        return []
    root = store_dir(base_dir=base_dir) / "active" / uk
    if not root.is_dir():
        return []
    items: list[dict[str, Any]] = []
    for path in root.glob("*.json"):
        agent = path.stem
        if not _ID_RE.match(agent):
            continue
        record = _read_json(path) or {}
        turns, events = _split_record(record.get("messages"), record.get("ui_events"))
        items.append(
            {
                "agent_id": agent,
                "conversation_id": record.get("conversation_id") or "",
                "updated_at": record.get("updated_at") or "",
                "created_at": record.get("created_at") or "",
                "message_count": len(turns) + len(events),
                "bytes": _file_size(path),
            }
        )
    items.sort(key=lambda row: row.get("updated_at") or "", reverse=True)
    return items


def list_trash(user_key: str, *, base_dir: Path | None = None) -> list[dict[str, Any]]:
    """Summaries of trashed copies for one user, newest first."""
    trash = _trash_dir(user_key, store_dir(base_dir=base_dir))
    if trash is None or not trash.is_dir():
        return []
    items: list[dict[str, Any]] = []
    for path in trash.glob("*.json"):
        agent = _trash_agent(path.stem)
        if not agent or not _ID_RE.match(agent):
            continue
        record = _read_json(path) or {}
        turns, events = _split_record(record.get("messages"), record.get("ui_events"))
        items.append(
            {
                "agent_id": agent,
                "filename": path.name,
                "updated_at": record.get("updated_at") or "",
                "message_count": len(turns) + len(events),
                "bytes": _file_size(path),
            }
        )
    items.sort(key=lambda row: row.get("filename") or "", reverse=True)
    return items


def disk_usage(user_key: str, *, base_dir: Path | None = None) -> dict[str, int]:
    """Byte totals for one user's active + trash files."""
    active = sum(row["bytes"] for row in list_active(user_key, base_dir=base_dir))
    trash = sum(row["bytes"] for row in list_trash(user_key, base_dir=base_dir))
    return {"active_bytes": active, "trash_bytes": trash, "total_bytes": active + trash}


def stats(user_key: str, *, base_dir: Path | None = None) -> dict[str, Any]:
    """Settings-page payload: counts, disk, paths, retention, per-chat lists."""
    base = store_dir(base_dir=base_dir)
    usage = disk_usage(user_key, base_dir=base)
    age = get_max_age_days()
    return {
        "store_dir": str(base),
        "format": "json",
        "active_count": len(list_active(user_key, base_dir=base)),
        "trash_count": len(list_trash(user_key, base_dir=base)),
        "bytes_used": usage["total_bytes"],
        "bytes_label": format_bytes(usage["total_bytes"]),
        "active_bytes_label": format_bytes(usage["active_bytes"]),
        "trash_bytes_label": format_bytes(usage["trash_bytes"]),
        "max_age_days": age,
        "auto_archive_enabled": age > 0,
        "chats": list_active(user_key, base_dir=base),
        "trash": list_trash(user_key, base_dir=base),
        "env_dir": ENV_CHAT_DIR,
        "env_max_age": ENV_CHAT_MAX_AGE_DAYS,
    }


def prune_expired(
    user_key: str,
    *,
    max_age_days: int | None = None,
    base_dir: Path | None = None,
    now: datetime | None = None,
) -> list[str]:
    """Move stale active threads to trash. Never hard-deletes.

    Age is ``updated_at`` (ISO) falling back to file mtime. ``max_age_days``
    ``<= 0`` is a no-op. Returns archived agent ids.
    """
    age = int(max_age_days) if max_age_days is not None else get_max_age_days()
    if age <= 0:
        return []
    clock = now or _utc_now()
    cutoff = clock.timestamp() - (age * 86400)
    archived: list[str] = []
    for row in list_active(user_key, base_dir=base_dir):
        parsed = _parse_iso(row.get("updated_at"))
        if parsed is not None:
            ts = parsed.timestamp()
        else:
            path = _active_path(user_key, row["agent_id"], store_dir(base_dir=base_dir))
            if path is None:
                continue
            try:
                ts = path.stat().st_mtime
            except OSError:
                continue
        if ts > cutoff:
            continue
        if archive(user_key, row["agent_id"], base_dir=base_dir) is not None:
            archived.append(row["agent_id"])
    return archived
