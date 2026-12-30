"""Canonical transcript resolution for ``os-cli session last-message`` / ``dump``.

Why this module exists
----------------------
``swarm.core.chat_store`` says, in its own docstring, that its JSON record is *"a
derived cache/export"* and that Django ``ChatConversation`` / ``ChatMessage``
**is canonical**. Reading only the cache answers a question about canonical
history from the wrong source, and the two disagree in ordinary situations: a
thread whose file was archived, whose file was never written because the process
died before the mirror, or whose file lags a canonical write. A CLI whose purpose
is "what did this seat last say" must read canonical rows first and may fall back
to the cache only when canonical history has nothing.

It reuses the owners rather than re-deriving them
-------------------------------------------------
* **ownership, retirement and seat binding** — ``chat_db.load_db_thread_page``
  resolves a conversation through ``_resolve_thread_conversation``, which already
  refuses another account's row, a trashed/purged tombstone and a row bound to a
  different seat. A second, weaker check written here would be a cross-account
  reader that every later reviewer would have to re-audit; there is one place
  where a conversation "reads as missing" and this is not it.
* **paging** — ``chat_db.load_db_thread_page`` pushes the page bound into the
  query and ``thread_load.paginate_thread`` is the one definition of the page
  contract for the unbounded fallback. ``has_more`` / ``next_cursor`` are that
  contract's own fields, not a CLI-shaped copy.
* **the file side** — ``launcher._iter_chat_session_rows`` is already the single
  owner of "every active record, newest first", and stays it.
* **agent setup** — ``ensure_django_ready`` is the only place that calls
  ``django.setup()`` from this read path, because ``swarm.core.swarm_cli``
  imports no Django at module scope by design (the file-store commands must work
  on an install with no database).

Nothing here writes. There is no new store, no new file format, no new session
database, and no import of canonical rows into the cache.
"""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass, field
from typing import Any

logger = logging.getLogger(__name__)

#: Which reader answered. Published in ``--json`` so a script can tell a canonical
#: answer from a cache answer instead of inferring it.
SOURCE_DJANGO = "django"
SOURCE_FILE = "file"


class UsageError(Exception):
    """A malformed cursor or page size. Exit 2 — the command line was wrong."""


def ensure_django_ready() -> bool:
    """Configure Django if this process has not already. True when usable.

    ``swarm.core.swarm_cli`` deliberately imports no Django at module scope — the
    file-store commands must work on an install with no database at all. A
    canonical read is different: it needs the ORM, and in a bare ``os session
    dump`` process nothing has called ``django.setup()``, so every ORM call raises
    ``AppRegistryNotReady`` and ``user_from_key`` swallows it. The measured result
    was a command that reported "no record" for history which existed, with
    nothing in the output to say why. Hence this, called once at the top of the
    read path — and ``tests/cli/test_session_canonical_subprocess_2195.py`` is the
    falsifier, because every in-process test passed while this was broken.

    Best-effort by design: a failed setup means "no canonical rows here", and the
    caller's next step is the cache, which is the pre-existing behaviour on a
    database-less install.
    """
    try:
        from django.apps import apps as django_apps

        if not django_apps.ready:
            os.environ.setdefault("DJANGO_SETTINGS_MODULE", "swarm.settings")
            import django

            django.setup()
        return bool(django_apps.ready)
    except Exception:
        logger.debug("canonical transcript read: Django unavailable", exc_info=True)
        return False


@dataclass
class ResolvedTranscript:
    """One session record, and the reader that produced it.

    ``messages`` is filled for an unbounded read. ``_page`` defers the read so a
    ``--limit`` read is bounded in SQL rather than fetching every turn and slicing
    it, which is the whole point of the page contract.
    """

    agent_id: str
    source: str
    user_key: str = ""
    session_id: str = ""
    conversation_id: str = ""
    updated_at: str = ""
    message_count: int = 0
    messages: list[dict[str, Any]] = field(default_factory=list)
    ui_events: list[dict[str, Any]] = field(default_factory=list)
    has_more: bool = False
    next_cursor: str = ""
    _page: Any = None

    def bounded(self, limit: int = 0, before: Any = None) -> "ResolvedTranscript | None":
        """This record's newest-first page of at most ``limit`` turns."""
        limit_value = _parse_limit(limit)
        cursor = _parse_cursor(before)
        if self._page is not None:
            return self._page(limit_value, cursor)
        from swarm.core.thread_load import paginate_thread

        turns, events, has_more, next_cursor = paginate_thread(
            self.messages, self.ui_events, limit=limit_value, before=cursor
        )
        return ResolvedTranscript(
            agent_id=self.agent_id,
            source=self.source,
            user_key=self.user_key,
            session_id=self.session_id,
            conversation_id=self.conversation_id,
            updated_at=self.updated_at,
            message_count=self.message_count,
            messages=list(turns),
            ui_events=list(events),
            has_more=has_more,
            next_cursor=next_cursor,
        )

    def payload(self) -> dict[str, Any]:
        """The published record. ``ui_event_count`` rather than the event bodies.

        A transcript dump is about turns; UI events are a separate windowed
        sequence, and the count is what lets a caller know whether any exist
        without a second command.
        """
        return {
            "agent_id": self.agent_id,
            "user_key": self.user_key,
            "session_id": self.session_id,
            "conversation_id": self.conversation_id,
            "updated_at": self.updated_at,
            "message_count": self.message_count,
            "ui_event_count": len(self.ui_events),
            "source": self.source,
        }


def _parse_limit(limit: Any) -> int | None:
    """``None`` means "no page". Parsed the way ``paginate_thread`` parses it."""
    if limit is None or limit == 0 or limit == "":
        return None
    try:
        parsed = int(limit)
    except (TypeError, ValueError):
        raise UsageError(f"--limit must be a whole number, got {limit!r}") from None
    if parsed < 0:
        raise UsageError(f"--limit must not be negative, got {parsed}")
    return parsed or None


def _parse_cursor(before: Any) -> int | None:
    """A cursor that will not parse is a usage error here, not "from the newest".

    ``paginate_thread`` deliberately tolerates an unparsable cursor because its
    readers are tolerant. A script paging a transcript is not: silently turning a
    typo into "the newest page" makes the second call re-read the first page and
    the caller believe it walked the thread.
    """
    if before is None or before == "":
        return None
    try:
        return int(before)
    except (TypeError, ValueError):
        raise UsageError(f"--before must be a seq number, got {before!r}") from None


def _owner(user_key: str | None):
    """The Django account a read is scoped to, or ``None`` when unresolvable.

    An explicit ``--user-key`` is honoured as given. Without one the read is
    scoped to the primary operator — the account whose threads this CLI is being
    used to inspect — so a conversation belonging to anybody else is out of scope
    by construction rather than by a check someone can forget.
    """
    from swarm.core import chat_db, chat_store

    key = (user_key or "").strip()
    if not key:
        if not ensure_django_ready():
            return None
        key = chat_store.primary_operator_user_key()
    if not key:
        return None
    return chat_db.user_from_key(key)


def _django_records(agent_id: str, owner) -> list[ResolvedTranscript]:
    """Canonical conversations for one seat and owner, newest activity first.

    Message bodies are deliberately **not** read here: choosing a record and
    reading it are different costs, and a listing must not materialise every turn
    of every conversation to answer "which one is current".
    """
    if owner is None:
        return []
    from django.db.models import Q

    from swarm.core.chat_store import normalize_agent_id
    from swarm.models import ChatConversation

    agent = normalize_agent_id(agent_id)
    queryset = ChatConversation.objects.filter(
        Q(trashed_at__isnull=True) & Q(purged_at__isnull=True),
        agent_id=agent,
    )
    queryset = queryset.filter(student=owner) if owner.pk else queryset.filter(student__isnull=True)
    rows: list[ResolvedTranscript] = []
    for chat in queryset.order_by("-updated_at", "-created_at", "-pk"):
        conversation_id = str(chat.conversation_id or "")
        if not conversation_id:
            continue
        turn_total = int(chat.chat_messages.count())
        rows.append(
            ResolvedTranscript(
                agent_id=agent,
                source=SOURCE_DJANGO,
                user_key=f"u{owner.pk}" if owner.pk else "",
                conversation_id=conversation_id,
                updated_at=chat.updated_at.isoformat() if chat.updated_at else "",
                message_count=turn_total,
                _page=_django_pager(owner, agent, conversation_id, turn_total),
            )
        )
    return rows


def _django_pager(owner, agent_id: str, conversation_id: str, turn_total: int):
    """A deferred bounded read of one canonical conversation.

    ``turn_total`` is captured from the same row the page is read for, so
    ``message_count`` stays the conversation's real size while the turns
    themselves are only read for the requested page.
    """

    def page(limit: int | None, cursor: int | None) -> ResolvedTranscript | None:
        from swarm.core import chat_db

        loaded = chat_db.load_db_thread_page(
            owner,
            conversation_id,
            limit=limit,
            before=cursor,
            agent_id=agent_id,
        )
        if loaded is None:
            # Reads as missing for every reason the owner knows: another
            # account's row, a tombstone, or a row bound to a different seat.
            return None
        return ResolvedTranscript(
            agent_id=agent_id,
            source=SOURCE_DJANGO,
            user_key=f"u{owner.pk}" if getattr(owner, "pk", None) else "",
            conversation_id=conversation_id,
            message_count=int(turn_total),
            messages=list(loaded.turns),
            ui_events=list(loaded.events),
            has_more=bool(loaded.has_more),
            next_cursor=str(loaded.next_cursor or ""),
        )

    return page


def _file_records(agent_id: str, session_id: str, user_key: str | None) -> list[ResolvedTranscript]:
    """The cache rows this CLI already listed, shaped like a resolved record."""
    from swarm.cli import launcher as cli_launcher

    out: list[ResolvedTranscript] = []
    for row in cli_launcher._iter_chat_session_rows(include_messages=True):
        if row["agent_id"] != agent_id:
            continue
        if session_id and row["session_id"] != session_id:
            continue
        if user_key and row["user_key"] != user_key:
            continue
        messages = list(row.get("messages") or [])
        out.append(
            ResolvedTranscript(
                agent_id=agent_id,
                source=SOURCE_FILE,
                user_key=str(row.get("user_key") or ""),
                session_id=str(row.get("session_id") or ""),
                conversation_id=str(row.get("conversation_id") or ""),
                updated_at=str(row.get("updated_at") or ""),
                message_count=int(row.get("message_count") or len(messages)),
                messages=messages,
                ui_events=list(row.get("ui_events") or []),
                _page=_file_pager(dict(row)),
            )
        )
    return out


def _file_pager(record: dict):
    """A deferred bounded read of one cached record."""
    messages = list(record.get("messages") or [])
    events = list(record.get("ui_events") or [])

    def page(limit: int | None, cursor: int | None) -> ResolvedTranscript:
        from swarm.core.thread_load import paginate_thread

        turns, windowed, has_more, next_cursor = paginate_thread(
            messages, events, limit=limit, before=cursor
        )
        return ResolvedTranscript(
            agent_id=str(record.get("agent_id") or ""),
            source=SOURCE_FILE,
            user_key=str(record.get("user_key") or ""),
            session_id=str(record.get("session_id") or ""),
            conversation_id=str(record.get("conversation_id") or ""),
            updated_at=str(record.get("updated_at") or ""),
            message_count=int(record.get("message_count") or len(messages)),
            messages=list(turns),
            ui_events=list(windowed),
            has_more=has_more,
            next_cursor=next_cursor,
        )

    return page


def resolve(
    agent_id: str,
    *,
    session: str = "",
    conversation: str = "",
    user_key: str | None = None,
) -> ResolvedTranscript | None:
    """The one record both commands read, resolved canonical-first.

    Canonical rows win over a cached file for the same conversation, because the
    file is derived from them. The cache is consulted only when canonical history
    holds nothing for the seat and owner — the ordinary headless case, where
    there are no canonical rows at all, and the case this CLI already served.
    """
    owner = _owner(user_key)
    canonical = _django_records(agent_id, owner)
    if conversation:
        canonical = [row for row in canonical if row.conversation_id == conversation]
    elif session:
        # A `--session` names a concurrent session's file stem. A canonical
        # conversation whose id equals it is the same thread, so it is eligible;
        # anything else is a different conversation and is not guessed at.
        canonical = [row for row in canonical if row.conversation_id == session]
    if canonical:
        return canonical[0]
    cached = _file_records(agent_id, session, user_key)
    if conversation:
        cached = [row for row in cached if row.conversation_id == conversation]
    return cached[0] if cached else None