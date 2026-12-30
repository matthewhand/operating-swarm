"""REQ-105: Django-backed chat sessions scoped to one agent.

Django ``ChatConversation`` is the source of truth for API (and for our
index/binding of CLI sessions). Provider browse/import is out of scope here.
"""

from __future__ import annotations

import logging
import threading
import uuid
from datetime import datetime, timezone
from typing import Any

from django.db.models import Exists, OuterRef, Q
from django.db.models.functions import Trim
from django.utils.dateparse import parse_datetime

from swarm.core.chat_store import (
    conversation_id_for,
    is_webhook_conversation,
    list_sessions as list_disk_sessions,
    load as load_disk,
    normalize_agent_id,
    primary_operator_user_key,
    save as save_disk,
    user_key_for,
)
from swarm.core.cli_sessions import sanitize_cli_session_id
from swarm.models import ChatAttachment, ChatConversation, ChatJob, ChatMessage, ConversationSummary

logger = logging.getLogger("swarm.agent_sessions")


class RoomRouteRequired(PermissionError):
    """A one-agent writer asked for a conversation that is already a room.

    ``append_message`` and ``append_ui_event`` turn this into ``None``.
    Any other ``PermissionError`` from session lookup, including another
    account's row, must keep propagating. Matching the letters "room" in
    the message would silence that refusal and report the thread as trash.
    """


TITLE_MAX = 80
SNIPPET_MAX = 160
DEFAULT_TITLE = "Session 1"
NEW_TITLE = "New session"


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _clip(text: str, limit: int) -> str:
    compact = " ".join((text or "").split())
    if len(compact) <= limit:
        return compact
    return compact[: limit - 1].rstrip() + "…"


def _iso(value) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if getattr(value, "tzinfo", None) is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_iso_ms(value: str | None) -> int:
    text = (value or "").strip()
    if not text:
        return 0
    parsed = parse_datetime(text)
    if parsed is None:
        try:
            if text.endswith("Z"):
                text = text[:-1] + "+00:00"
            parsed = datetime.fromisoformat(text)
        except ValueError:
            return 0
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return int(parsed.timestamp() * 1000)


def _refuse_foreign_webhook_claim(owner, conversation_id: str) -> None:
    """Webhook threads belong to the installation operator.

    ``GET /chat/thread/`` creates a Django row for any requested id. A
    different account must not own ``conv-github-*`` before the operator
    imports it — that claim makes the operator session list raise.
    """
    if not is_webhook_conversation(conversation_id):
        return
    op_key = primary_operator_user_key()
    if owner is not None and op_key and user_key_for(owner) == op_key:
        return
    raise PermissionError("conversation belongs to another user")


def _user_or_none(user):
    if user is None or not getattr(user, "is_authenticated", False):
        return None
    if getattr(user, "pk", None) is None:
        return None
    return user


def _safe_labels(raw: Any) -> list[str]:
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    for item in raw:
        text = str(item).strip()[:64]
        if text and text not in out:
            out.append(text)
        if len(out) >= 8:
            break
    return out


def infer_agent_id(conversation_id: str) -> str:
    """Best-effort agent id from a deterministic conversation PK."""
    text = (conversation_id or "").strip()
    if text.startswith("agt-"):
        parts = text.split("-", 2)
        return normalize_agent_id(parts[2]) if len(parts) == 3 else ""
    if text.startswith("task-"):
        rest = text[5:]
        if rest and rest[0].isdigit():
            parts = rest.split("-", 1)
            if len(parts) == 2:
                return normalize_agent_id(parts[1].rsplit("-", 1)[0])
        return normalize_agent_id(rest.rsplit("-", 1)[0])
    if text.startswith("sess-"):
        rest = text[5:]
        if rest and rest[0].isdigit():
            parts = rest.split("-", 1)
            if len(parts) == 2:
                return normalize_agent_id(parts[1].rsplit("-", 1)[0])
        return normalize_agent_id(rest.rsplit("-", 1)[0])
    return ""


def title_and_snippet(messages: list[dict[str, Any]] | None) -> tuple[str, str]:
    """First user line → title; last user/assistant line → snippet."""
    title = ""
    snippet = ""
    for item in messages or []:
        role = str(item.get("role") or item.get("sender") or "")
        content = str(item.get("content") or item.get("text") or "")
        if role in {"status", "system", "info"}:
            continue
        if not content.strip():
            continue
        snippet = _clip(content, SNIPPET_MAX)
        if not title and role == "user":
            title = _clip(content, TITLE_MAX)
    return title, snippet


def _schedule_background_task(fn) -> None:
    """Run ``fn`` on a daemon thread — retitling must never block a chat turn."""
    threading.Thread(target=fn, daemon=True, name="swarm-session-retitle").start()


def _needs_generated_title(row: ChatConversation, messages: list[dict[str, Any]] | None = None) -> bool:
    """Only sessions still carrying a placeholder/raw title qualify.

    "Raw" includes the first-line truncation ``touch_session`` stamps — a
    session whose title is exactly the clipped opener has not been curated
    by anyone yet. Anything else (user rename, prior LLM pass) is respected.
    """
    title = (row.title or "").strip()
    if not title or title in {DEFAULT_TITLE, NEW_TITLE}:
        return True
    if messages:
        raw_title, _ = title_and_snippet(messages)
        if raw_title and title == raw_title:
            return True
    return False


def schedule_session_retitle(row: ChatConversation, messages: list[dict[str, Any]] | None = None) -> None:
    """queue a background semantic retitle when the title is still raw.

    Called after a session receives its first turns; ``messages`` is the turn
    snapshot already in hand (avoids racing the transcript write). Curated
    titles (anything the user or an earlier pass set) are never touched.
    """
    try:
        if not _needs_generated_title(row, messages=messages):
            return
        conversation_id = row.conversation_id
        snapshot = list(messages or [])

        def _job() -> None:
            try:
                perform_session_retitle(conversation_id, messages=snapshot)
            except Exception:
                logger.exception("Background session retitle failed for %s", conversation_id)

        _schedule_background_task(_job)
    except Exception:
        logger.exception("Scheduling session retitle failed for %s", getattr(row, "conversation_id", "?"))


def perform_session_retitle(
    conversation_id: str,
    messages: list[dict[str, Any]] | None = None,
) -> None:
    """generate title via the tiny/auxiliary override chain and persist.

    Resolution order (mirrors): ``tiny`` task override, then
    ``auxiliary``, then the API default — ``generate_session_title`` already
    encapsulates the tiny chain with deterministic fallback under pytest.
    Writes back only if the title is still un-curated at completion time.
    """
    from swarm.core.llm_assist import generate_session_title

    row = ChatConversation.objects.filter(conversation_id=conversation_id).first()
    if row is None or not _needs_generated_title(row, messages=messages):
        return

    if messages is None:
        messages = [
            {"role": msg.sender, "content": msg.content}
            for msg in row.chat_messages.all()
            if msg.content
        ]
    else:
        messages = [
            {"role": str(m.get("role") or m.get("sender") or ""), "content": str(m.get("content") or m.get("text") or "")}
            for m in messages
        ]
    messages = [m for m in messages if m["content"].strip() and m["role"] not in {"status", "system", "info"}]
    if not messages:
        return

    title = generate_session_title(messages).strip()
    if not title:
        return
    # Clip to the same bound the truncation path uses so UIs stay consistent.
    title = title[:TITLE_MAX]

    # A curated title may land while the pass was in flight — re-check
    # (without the snapshot; a deliberate rename would differ from raw).
    fresh = ChatConversation.objects.filter(conversation_id=conversation_id).first()
    if fresh is None or not _needs_generated_title(fresh):
        return
    fresh.title = title
    fresh.save(update_fields=["title", "updated_at"])


def conversation_id_is_retired(conversation_id: str, *, purged_only: bool = False) -> bool:
    """True when ``conversation_id`` names a thread that must not be written.

    Retirement is a property of the *id*, not of who is asking, so this is
    keyed on the id alone and answers for every caller. The two
    ownership-scoped checks — ``chat_db.conversation_is_trashed`` and
    ``chat_repository.thread_is_trashed`` — answer "is *my* copy of this id
    retired", which is ``False`` for a row whose ``student`` is unset or has
    drifted even though the row itself is retired. A write path that consults
    only those will write into a hard-deleted thread, so this is the one that
    decides.

    ``purged_only`` narrows it to the hard delete (``empty_trash``), for the
    reuse-mode default, where a soft delete is a product state the operator
    can undo with "Restore" and must not silently renumber the seat.

    Returns a bool and never content, so answering for an id the caller does
    not own leaks nothing.
    """
    cid = str(conversation_id or "").strip()
    if not cid:
        return False
    row = ChatConversation.objects.filter(conversation_id=cid).only("trashed_at", "purged_at").first()
    if row is None:
        return False
    from swarm.core.chat_db import is_retired

    return bool(row.purged_at is not None) if purged_only else is_retired(row)


def _conversation_is_room(conversation_id: str) -> bool:
    from swarm.core.room_routing import conversation_has_room

    return conversation_has_room(conversation_id)


def mint_user_session_id(user, agent_id: str) -> str:
    """Filesystem-safe conversation id for a user-created empty session."""
    agent = normalize_agent_id(agent_id)
    suffix = uuid.uuid4().hex[:12]
    pk = getattr(user, "pk", None)
    if pk is None:
        pk = getattr(user, "id", None)
    prefix = f"sess-{pk}-" if pk is not None else "sess-"
    return f"{prefix}{agent}-{suffix}"[:128]


def _messages_for_row(row: ChatConversation) -> list[dict[str, str]]:
    return [
        {"role": msg.sender, "content": msg.content}
        for msg in row.chat_messages.all()
        if not isinstance(msg.extra, dict)
        or msg.extra.get("kind") not in _HISTORY_STATUS_KINDS
    ]


def touch_session(
    row: ChatConversation,
    messages: list[dict[str, Any]] | None = None,
    *,
    agent_id: str = "",
    cli_session_id: str | None = None,
    labels: list[str] | None = None,
) -> ChatConversation:
    """Stamp title/snippet/agent, and bump ``updated_at`` only on a change.

    ``updated_at`` is ``auto_now``, so it moves on every ``save()``. The
    session picker reaches this from ``list_agent_sessions ->
    import_disk_sessions`` on *every read*, which used to restamp every
    conversation and collapse ``order_by("-updated_at", "-created_at")``,
    so the recency order was rewritten every time the operator opened it.
    Reading is not activity: a refresh that changes nothing must not write.
    """
    fields: list[str] = []
    if agent_id:
        agent = normalize_agent_id(agent_id)
        if row.agent_id != agent:
            row.agent_id = agent
            fields.append("agent_id")
    if messages is not None:
        title, snippet = title_and_snippet(messages)
        if title and (not row.title or row.title in {DEFAULT_TITLE, NEW_TITLE}):
            row.title = title
            fields.append("title")
        if snippet != row.snippet:
            row.snippet = snippet
            fields.append("snippet")
    if cli_session_id is not None:
        sid = sanitize_cli_session_id(cli_session_id) or ""
        if row.cli_session_id != sid:
            row.cli_session_id = sid
            fields.append("cli_session_id")
    if labels is not None:
        cleaned = _safe_labels(labels)
        if list(row.labels or []) != cleaned:
            row.labels = cleaned
            fields.append("labels")
    if not fields:
        return row
    fields.append("updated_at")
    row.save(update_fields=fields)
    return row


def get_or_create_session(
    user,
    conversation_id: str,
    *,
    agent_id: str = "",
    title: str = "",
    student=None,
) -> ChatConversation:
    owner = student if student is not None else _user_or_none(user)
    _refuse_foreign_webhook_claim(owner, conversation_id)
    agent = normalize_agent_id(agent_id) if agent_id else infer_agent_id(conversation_id)
    row, created = ChatConversation.objects.get_or_create(
        conversation_id=conversation_id,
        defaults={
            "student": owner,
            "agent_id": agent,
            "title": title or DEFAULT_TITLE,
        },
    )
    if created:
        return row
    # A retired row is a tombstone and nothing else. Re-claiming it here would
    # hand a hard-deleted thread a new owner and a live-looking title, and the
    # write paths that ask for it refuse anyway (they consult the row, not this
    # getter), so the mutation buys nothing and costs the erasure. Callers that
    # mean to *start* a conversation mint a fresh id instead — see
    # :func:`conversation_id_is_retired`.
    #
    # The ownership refusal runs first and unconditionally: it is a permission
    # decision, and neither retirement nor a linked room is a licence to tell
    # another account which kind of row they missed. Only the writes are skipped.
    retired = conversation_id_is_retired(conversation_id)
    changed: list[str] = []
    foreign = owner is not None and row.student_id not in (None, owner.pk)
    if foreign and not is_webhook_conversation(conversation_id):
        raise PermissionError("conversation belongs to another user")
    # A linked room is not a one-agent session. Refuse before any claim of
    # agent, title, or owner: the room route writes the canonical transcript.
    from swarm.core.room_routing import conversation_has_room
    if conversation_has_room(row.pk):
        raise RoomRouteRequired("Room conversations require the authenticated room route.")
    if foreign:
        if not retired:
            row.student = owner
            changed.append("student")
    elif owner is not None and row.student_id is None and not retired:
        row.student = owner
        changed.append("student")
    if agent and not row.agent_id and not retired:
        row.agent_id = agent
        changed.append("agent_id")
    if title and not row.title and not retired:
        row.title = title
        changed.append("title")
    if changed:
        row.save(update_fields=changed)
    return row


def _replacement_address(owner, agent: str, retired: str) -> str:
    """Keep reads stable across reloads and skip every earlier tombstone."""
    candidate = retired
    # Probe a bounded batch so repeated purges cost one indexed query.
    candidates = []
    for _ in range(64):
        candidate = f"sess-{owner.pk}-" + uuid.uuid5(
            uuid.NAMESPACE_URL, f"oswarm:{owner.pk}:{agent}:{candidate}",
        ).hex
        candidates.append(candidate)
    taken = set(ChatConversation.objects.filter(pk__in=candidates).values_list("pk", flat=True))
    for address in candidates:
        if address not in taken:
            return address
    # Extremely long chains still need a stable provisional id across GETs.
    count = ChatConversation.objects.filter(student=owner, agent_id=agent).count()
    alternate = f"sess-{owner.pk}-" + uuid.uuid5(uuid.NAMESPACE_URL, f"{candidate}:{count}").hex
    if ChatConversation.objects.filter(pk=alternate).exists():
        return mint_user_session_id(owner, agent)
    return alternate


def existing_default_session(user, agent_id: str) -> ChatConversation | None:
    """Picker reads may migrate a real transcript but never allocate a blank."""
    agent = normalize_agent_id(agent_id)
    owner = _user_or_none(user)
    if owner is None:
        return None
    record = load_disk(user_key_for(owner), agent) or {}
    cid = record.get("conversation_id") or conversation_id_for(user, agent)
    rows = ChatConversation.objects.filter(student=owner, agent_id=agent, room__isnull=True,
                                            purged_at__isnull=True, trashed_at__isnull=True)
    if _conversation_is_room(cid) or conversation_id_is_retired(cid, purged_only=True):
        existing = rows.order_by("-updated_at", "-created_at").first()
        if existing is not None:
            return existing
        return ChatConversation(
            conversation_id=_replacement_address(owner, agent, cid), student=owner, agent_id=agent,
        )
    if record.get("messages") or record.get("cli_sessions") or record.get("ui_events"):
        return ensure_default_session(user, agent)
    existing = rows.filter(conversation_id=cid).first()
    if existing is None and agent.endswith("-agy") and not ChatConversation.objects.filter(conversation_id=cid).exists():
        # Project entry needs an address even before the first persisted turn.
        return ChatConversation(conversation_id=cid, student=owner, agent_id=agent)
    return existing


def ensure_default_session(user, agent_id: str) -> ChatConversation:
    """Today's single conversation becomes Session 1 (no extra rows)."""
    agent = normalize_agent_id(agent_id)
    owner = _user_or_none(user)
    fallback_cid = conversation_id_for(user, agent)
    record = None
    if owner is not None:
        try:
            record = load_disk(user_key_for(owner), agent)
        except Exception:
            record = None
    disk_cid = str((record or {}).get("conversation_id") or "").strip()
    cid = disk_cid or fallback_cid
    # Neither a purged default nor a room can own this seat. Reuse the
    # existing replacement on subsequent reads, without restoring a tombstone.
    if owner is not None and (conversation_id_is_retired(cid, purged_only=True) or _conversation_is_room(cid)):
        replacement = ChatConversation.objects.filter(
            student=owner, agent_id=agent, purged_at__isnull=True,
            trashed_at__isnull=True, room__isnull=True,
        ).order_by("-updated_at", "-created_at").first()
        cid = replacement.conversation_id if replacement is not None else _replacement_address(owner, agent, cid)
        record = None
    row = get_or_create_session(user, cid, agent_id=agent, title=DEFAULT_TITLE, student=owner)
    if row.title and row.snippet:
        return row
    messages: list[dict[str, Any]] = list((record or {}).get("messages") or [])
    cli = (record or {}).get("cli_sessions") or {}
    if isinstance(cli, dict) and cli:
        first = next(iter(cli.values()), "")
        if first and not row.cli_session_id:
            touch_session(row, cli_session_id=str(first), agent_id=agent)
    if not messages:
        messages = _messages_for_row(row)
    if messages:
        touch_session(row, messages, agent_id=agent)
    elif not row.title:
        row.title = DEFAULT_TITLE
        row.save(update_fields=["title"])
    return row


def create_empty_session(
    user,
    agent_id: str,
    *,
    title: str = NEW_TITLE,
    labels: list[str] | None = None,
    conversation_id: str | None = None,
) -> ChatConversation:
    """Mint an empty Django session and select-ready conversation id."""
    agent = normalize_agent_id(agent_id)
    owner = _user_or_none(user)
    cid = (conversation_id or "").strip() or mint_user_session_id(user, agent)
    # A caller-supplied id that is already retired is a dead end: every write
    # to it is refused and the read path hides it, so the operator would be
    # handed a "New session" they cannot type into. "New session" is a
    # deliberate create, so mint — the same answer
    # :func:`ensure_default_session` gives for a reused default. It never
    # un-retires the old id; the operator's hard delete stands.
    if conversation_id_is_retired(cid):
        cid = mint_user_session_id(user, agent)
    row = get_or_create_session(user, cid, agent_id=agent, title=title or NEW_TITLE, student=owner)
    if labels:
        touch_session(row, labels=labels, agent_id=agent)
    if owner is not None:
        try:
            save_disk(
                user_key_for(owner),
                agent,
                [],
                conversation_id=cid,
                session_id=cid,
            )
        except OSError:
            pass
    return row


_HISTORY_ROLES = ("user", "assistant", "routine")
_HISTORY_STATUS_KINDS = ("status", "info", "error", "progress")


def _has_disk_history(messages: list[dict[str, Any]]) -> bool:
    return any(
        row.get("role") in _HISTORY_ROLES
        and row.get("kind") not in _HISTORY_STATUS_KINDS
        and (str(row.get("content") or "").strip() or row.get("attachments"))
        for row in messages
        if isinstance(row, dict)
    )


def import_disk_sessions(
    user, agent_id: str, *, history_ids: set[str] | None = None,
) -> list[ChatConversation]:
    """Promote scale-out / disk threads into Django rows (same picker)."""
    owner = _user_or_none(user)
    if owner is None:
        return []
    agent = normalize_agent_id(agent_id)
    imported: list[ChatConversation] = []
    try:
        disk_rows = list_disk_sessions(user_key_for(owner), agent)
    except Exception:
        return imported
    for item in disk_rows:
        cid = str(item.get("conversation_id") or item.get("session_id") or "").strip()
        if not cid:
            continue
        try:
            row = get_or_create_session(user, cid, agent_id=agent, student=owner)
        except PermissionError:
            logger.debug("Skipping session %s; it belongs to another user", cid)
            continue
        # a purged id is a tombstone, not a gap. ``get_or_create``
        # handed the row straight back, and ``touch_session`` then rebuilt its
        # title and snippet from the content the user had permanently deleted,
        # so the session picker offered them a ghost of the first message of a
        # conversation they had emptied from the trash.
        if row.purged_at is not None:
            continue
        record = load_disk(
            user_key_for(owner),
            agent,
            conversation_id=cid,
            session_id=str(item.get("session_id") or ""),
        )
        messages = list((record or {}).get("messages") or [])
        if history_ids is not None and _has_disk_history(messages):
            history_ids.add(cid)
        cli = (record or {}).get("cli_sessions") or {}
        bound = ""
        if isinstance(cli, dict) and cli:
            bound = str(next(iter(cli.values()), "") or "")
        touch_session(row, messages or None, agent_id=agent, cli_session_id=bound or None)
        imported.append(row)
    return imported


def list_agent_sessions(user, agent_id: str, *, include_default: bool = True) -> list[ChatConversation]:
    """This agent's Django sessions, newest activity first.

    Purged rows are excluded. They carry no content — that is the point
    of the tombstone — so listing one would put an empty, unrestorable entry in
    the picker for a conversation the user permanently deleted.
    """
    agent = normalize_agent_id(agent_id)
    owner = _user_or_none(user)
    if include_default:
        ensure_default_session(user, agent)
        import_disk_sessions(user, agent)
    # Room transcripts are listed by the conversation directory, not as this
    # seat's single-agent sessions. The anchor id would otherwise surface the
    # shared room as if it were an ordinary thread.
    qs = ChatConversation.objects.filter(
        agent_id=agent, purged_at__isnull=True, room__isnull=True,
    )
    if owner is not None:
        qs = qs.filter(student=owner)
    else:
        qs = qs.filter(student__isnull=True)
    turns = (
        ChatMessage.objects.filter(conversation_id=OuterRef("pk"), sender__in=_HISTORY_ROLES)
        .filter(Q(extra__kind__isnull=True) | ~Q(extra__kind__in=_HISTORY_STATUS_KINDS))
        .annotate(trimmed=Trim("content"))
        .filter(~Q(trimmed="") | (Q(extra__attachments__isnull=False) & ~Q(extra__attachments=[])))
    )
    return list(qs.annotate(
        has_history=Exists(turns),
        has_summary=Exists(ConversationSummary.objects.filter(conversation_id=OuterRef("pk"))),
    ).order_by("-updated_at", "-created_at"))


_PLACEHOLDER_TITLES = frozenset({DEFAULT_TITLE, NEW_TITLE})


def _placeholder_title(conversation_id: str) -> str:
    tail = (conversation_id or "").strip()[-6:] or "unknown"
    return f"Empty session {tail}"


def present_session_title_and_snippet(row: ChatConversation) -> tuple[str, str]:
    """Picker labels from the stored row, filled from canonical messages.

    A placeholder title is not a name. The first user line wins; a thread
    with no user line uses its first non-empty line. A row with no message
    text keeps a stable per-id fallback. Nothing is written: ``updated_at``
    is activity, and opening the picker is not.
    """
    stored_title = (row.title or "").strip()
    stored_snippet = (row.snippet or "").strip()
    curated = bool(stored_title) and stored_title not in _PLACEHOLDER_TITLES
    derived_title = ""
    derived_snippet = ""
    if not curated or not stored_snippet:
        messages = _messages_for_row(row)
        derived_title, derived_snippet = title_and_snippet(messages)
        if not derived_title:
            for item in messages:
                role = str(item.get("role") or "")
                content = str(item.get("content") or "")
                if role in {"status", "system", "info"} or not content.strip():
                    continue
                derived_title = _clip(content, TITLE_MAX)
                if not derived_snippet:
                    derived_snippet = _clip(content, SNIPPET_MAX)
                break
    if curated:
        title = stored_title
    elif derived_title:
        title = derived_title
    elif getattr(row, "has_history", False) or getattr(row, "has_summary", False) or row.cli_session_id:
        title = "Untitled conversation"
    else:
        title = _placeholder_title(row.conversation_id)
    return title, stored_snippet or derived_snippet


def unused_browser_session(row: ChatConversation, running: bool) -> bool:
    """Only legacy browser addresses without any durable state can be folded away."""
    if (running or row.title != DEFAULT_TITLE or row.snippet or row.labels or row.cli_session_id
            or row.ui_events or row.context_meta or row.trashed_at or not row.student_id):
        return False
    try:
        import re

        # crypto.randomUUID on secure origins, timestamp-random on HTTP.
        if re.fullmatch(r"[a-z0-9]{8}-[a-z0-9]{9,12}", row.conversation_id):
            created_ms = int(row.conversation_id.split("-", 1)[0], 36)
            if abs(row.created_at.timestamp() * 1000 - created_ms) > 86_400_000:
                return False
        else:
            value = uuid.UUID(row.conversation_id)
            if value.version != 4 or str(value) != row.conversation_id:
                return False
        if ChatJob.objects.filter(conversation_id=row.pk).exists():
            return False
        if row.chat_messages.exists() or row.summaries.exists() or ChatAttachment.objects.filter(
            owner_id=row.student_id, conversation_id=row.conversation_id,
        ).exists():
            return False
        record = load_disk(user_key_for(row.student), row.agent_id, conversation_id=row.conversation_id)
        return record is None
    except Exception:
        # Ambiguous provenance is visible. This never deletes or retitles a row.
        return False


def session_to_dict(row: ChatConversation, *, active_ids: list[str] | None = None) -> dict[str, Any]:
    running = bool(active_ids) and row.conversation_id in set(active_ids or [])
    title, snippet = present_session_title_and_snippet(row)
    updated = _iso(row.updated_at or row.created_at)
    created = _iso(row.created_at)
    return {
        "id": row.conversation_id,
        "conversation_id": row.conversation_id,
        "agent_id": row.agent_id,
        "title": title,
        "snippet": snippet,
        "created_at": created,
        "updated_at": updated,
        "labels": _safe_labels(row.labels),
        "cli_session_id": row.cli_session_id or None,
        "status": "running" if running else "finished",
        "started_at": created,
        "updated_at_ms": _parse_iso_ms(updated),
        "started_at_ms": _parse_iso_ms(created),
        "empty": not bool(snippet),
        "unused_browser_session": unused_browser_session(row, running),
    }


def persist_allocated_session(
    user,
    agent_id: str,
    conversation_id: str,
    *,
    empty: bool = False,
    title: str = "",
) -> ChatConversation:
    """Ensure a scale-out / allocate POST has a Django row in the picker.

    An allocation is a deliberate *create*, so it must not be answered with a
    retired id. Callers derive ids — ``agt-<pk>-<agent>`` for the reuse-mode
    default, ``task-<pk>-<agent>-<task_id>`` for a named on-mode task — and
    both are deterministic, so both are re-derived after the operator empties
    the trash or archives the thread. Every write to a retired id is refused
    and the read path hides it, which is how a re-run task came to complete
    with its turns dropped and nothing on screen.

    So a retired id is substituted here, where the id becomes a live Django
    conversation. This is the one place that can know: it is already inside
    the database, whereas the id-derivation callers run from event-loop
    contexts where the synchronous ORM raises. It does not un-retire the old
    id — the operator's hard delete stands, and the substitute starts empty.
    Callers must use ``row.conversation_id`` rather than the id they passed.
    """
    agent = normalize_agent_id(agent_id)
    owner = _user_or_none(user)
    cid = str(conversation_id or "").strip()
    if cid and conversation_id_is_retired(cid):
        cid = mint_user_session_id(user, agent)
    row = get_or_create_session(
        user,
        cid,
        agent_id=agent,
        title=title or (NEW_TITLE if empty else DEFAULT_TITLE),
        student=owner,
    )
    if empty and not row.snippet and row.title == DEFAULT_TITLE:
        row.title = title or NEW_TITLE
        row.save(update_fields=["title"])
    return row


def mirror_thread_to_db(
    user,
    conversation_id: str,
    turns: list[dict[str, Any]] | None,
    *,
    agent_id: str = "",
    ui_events: list[dict[str, Any]] | None = None,
) -> int:
    """Idempotent DB write of one thread's display turns.

    Replaces the conversation's ``ChatMessage`` rows (with restore
    metadata) so Django is the instant, subprocess-free context-handoff
    source. Called on turn completion, switch-away flush, and hop.
    """
    from swarm.core.chat_repository import replace_thread

    chat = replace_thread(
        user,
        conversation_id,
        turns,
        agent_id=agent_id,
        ui_events=ui_events,
        cache=False,
    )
    if chat is None:
        return 0
    return chat.chat_messages.count()
