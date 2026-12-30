"""Canonical chat writes.

Product code inserts and retains ``ChatMessage`` / ``ChatConversation``
rows here. Each new composer message is one ``ChatMessage`` via
``sync_transcript`` (tail insert, in-place edit). ``replace_thread``
remains the full-snapshot write used by hops and compact. The JSON
``chat_store`` file is rewritten only as a derived cache
(``mirror_db=False``), so a send does not create a second record.
"""

from __future__ import annotations

import json
import logging
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

from django.db import transaction

from swarm.core.speaker_attribution import (
    normalize_id,
    presenter_from_turn,
    producer_from_turn,
)

logger = logging.getLogger(__name__)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _owned(user):
    from swarm.models import ChatConversation

    if user is None:
        return ChatConversation.objects.none()
    return ChatConversation.objects.filter(student=user)


def thread_is_trashed(user, conversation_id: str) -> bool:
    """True when the *caller's own* copy of this id is soft- or hard-deleted.

    ``purged_at`` counts: a thread the user emptied from the trash is gone
    for good.

    This is the cheap pre-check every write path runs before it resolves a
    row, and it is scoped to ``student=user`` — so it answers "is *my* copy
    retired", which is ``False`` for a row whose ``student`` is unset or has
    drifted even though the row itself is retired forever. It is therefore
    **not sufficient on its own**: each write path also runs
    :func:`refuse_retired_write` on the row it actually resolved, inside the
    same transaction, so the decision is made once, on the row, by whoever
    the caller is. :func:`agent_sessions.conversation_id_is_retired` is the
    same question asked by id alone, for the allocation paths.
    """
    cid = (conversation_id or "").strip()
    if not cid or user is None:
        return False
    chat = _owned(user).filter(conversation_id=cid).first()
    if chat is None:
        return False
    from swarm.core.chat_db import is_retired

    return is_retired(chat)


def refuse_retired_write(chat) -> bool:
    """True when ``chat`` is retired and this write must not happen.

    The one place a write path asks "may I still write here", asked of the row
    it is about to write to rather than of a lookup keyed on the caller.
    Retirement is a property of the conversation id, so a thread that is in
    the trash — or emptied from it — stays refused no matter who asks, and no
    writer can add content to a tombstone.

    Call it inside the transaction that performs the write, after the row is
    locked. Checking retirement in a separate query first would leave a gap
    between the answer and the write, which is the window a concurrent
    ``empty_trash`` would slip a resurrection through.
    """
    from swarm.core.chat_db import is_retired

    if not is_retired(chat):
        return False
    logger.info(
        "Refusing to write to retired conversation %s",
        str(getattr(chat, "conversation_id", "") or ""),
    )
    return True


def _cache_turns(chat) -> list[dict[str, Any]]:
    from swarm.core.chat_db import turn_from_row

    return [turn_from_row(row) for row in chat.chat_messages.all()]


def _write_cache(
    user,
    agent_id: str,
    chat,
    *,
    turns: list[dict[str, Any]] | None = None,
    ui_events: list[dict[str, Any]] | None = None,
    session_id: str = "",
    cli_sessions: dict[str, Any] | None = None,
    cli_hop: Any = ...,
    active_cli: str | None = None,
    base_dir: Path | None = None,
) -> None:
    """Refresh the JSON export from the canonical rows. Never mirrors back.

    ``user is None`` is a genuine early return: ``user_key_for(None)`` raises
    and there is no owner to file the export under. An EMPTY ``agent_id`` is
    *not* an error. The default-model seat has no blueprint, and
    ``chat_store.normalize_agent_id("")`` maps it to ``_default`` — a real,
    addressable seat. Treating "" as "nothing to write" meant the default-model
    thread was never exported to JSON, so every file-only reader (archive,
    retention/prune, the export endpoint, the one-way import) reported an empty
    thread while the Django rows were correct. ``load_or_django`` masked it by
    falling back to the DB; the file-only paths did not.
    """
    from swarm.core import chat_store

    if user is None:
        return
    try:
        user_key = chat_store.user_key_for(user)
    except Exception:
        logger.debug("chat cache user key skipped", exc_info=True)
        return
    events = ui_events
    if events is None:
        raw_events = getattr(chat, "ui_events", None)
        events = list(raw_events) if isinstance(raw_events, list) else []
    body = turns if turns is not None else _cache_turns(chat)
    try:
        chat_store.save(
            user_key,
            agent_id,
            body,
            conversation_id=getattr(chat, "conversation_id", "") or "",
            session_id=session_id,
            ui_events=events,
            cli_sessions=cli_sessions,
            cli_hop=cli_hop,
            active_cli=active_cli,
            base_dir=base_dir,
            mirror_db=False,
        )
    except Exception:
        logger.debug("chat cache refresh skipped for %s", agent_id, exc_info=True)


def replace_thread(
    user,
    conversation_id: str,
    turns: list[dict[str, Any]] | None,
    *,
    agent_id: str = "",
    ui_events: list[dict[str, Any]] | None = None,
    cli_sessions: dict[str, Any] | None = None,
    cli_hop: Any = ...,
    active_cli: str | None = None,
    session_id: str = "",
    cache: bool = True,
):
    """Replace one thread's canonical rows, then refresh the JSON cache.

    ``cache=False`` is the DB-only mirror. The JSON file stays empty
    so a later hop can still read the database snapshot.
    """
    from swarm.core.chat_db import replace_db_thread
    from swarm.core.room_routing import conversation_has_room

    if conversation_has_room(conversation_id):
        return None
    if thread_is_trashed(user, conversation_id):
        return None
    try:
        chat = replace_db_thread(
            user,
            conversation_id,
            turns,
            agent_id=agent_id,
            ui_events=ui_events,
        )
    except PermissionError:
        return None
    if cache:
        _write_cache(
            user,
            agent_id,
            chat,
            turns=list(turns or []),
            ui_events=ui_events,
            session_id=session_id,
            cli_sessions=cli_sessions,
            cli_hop=cli_hop,
            active_cli=active_cli,
        )
    return chat


def sync_transcript(
    user,
    conversation_id: str,
    turns: list[dict[str, Any]] | None,
    *,
    agent_id: str = "",
    ui_events: list[dict[str, Any]] | None = None,
    refresh: bool = True,
    session_id: str = "",
    base_dir: Path | None = None,
    truncate: bool = False,
    expected_clear: str | bool | None = None,
    require_existing: bool = False,
) -> int:
    """Insert only new tail rows and update rows whose content changed.

    Returns the number of ``ChatMessage`` rows inserted. Existing primary
    keys stay put. This is the composer / disconnect write — not a
    delete-all plus bulk insert.

    Rows are paired with incoming turns by **identity, not position**:
    see :class:`_TurnMatcher`. A turn that cannot be identified is inserted;
    it is never guessed onto a stored row.

    ``truncate`` is the *only* way canonical rows are ever deleted here, and
    it means "the user asked for this thread to be shorter", not "the caller
    happens to hold a shorter list". It is set by exactly one caller,
    :func:`clear_thread`. What it deletes is the rows the caller's list did not
    claim — again by identity, not by tail index.

    this used to delete the tail whenever ``turns`` was shorter than
    what the database held, which made "short list" indistinguishable from
    "delete". Every writer that is behind — a websocket socket hydrated before
    a concurrent append, a ``chat_store`` cache file left behind by a failed
    write, a second worker process with its own memory — then destroyed live
    rows. Under DB-is-canonical a short list is *stale*, not authoritative,
    so the rows it does not mention survive and the ones it does mention are
    still updated in place.
    """
    from django.db import transaction

    from swarm.core.agent_sessions import get_or_create_session
    from swarm.core.chat_db import extra_from_turn, timestamp_for_turn
    from swarm.core.transcript_roles import is_ui_only_role
    from swarm.models import ChatConversation, ChatMessage

    cid = (conversation_id or "").strip()
    if not cid:
        raise ValueError("conversation_id is required")
    linked = any(
        isinstance(t, dict) and isinstance(t.get("reply_link"), dict) and t["reply_link"].get("parent")
        for t in turns or []
    )
    if thread_is_trashed(user, cid):
        if expected_clear is not None or linked:
            raise PermissionError("Remote conversation retired.")
        return 0
    model_turns = [
        item
        for item in (turns or [])
        if isinstance(item, dict) and not is_ui_only_role(item.get("role"))
    ]
    inserted = 0
    with transaction.atomic():
        if require_existing:
            chat = ChatConversation.objects.select_for_update().filter(
                pk=cid, student_id=user.pk, agent_id=agent_id,
            ).first()
            if chat is None:
                raise PermissionError("Original conversation unavailable.")
        else:
            chat = get_or_create_session(user, cid, agent_id=agent_id)
            chat = ChatConversation.objects.select_for_update().get(pk=chat.pk)
        from swarm.core.room_routing import conversation_has_room
        if conversation_has_room(chat.pk):
            raise PermissionError("Legacy transcript sync cannot write a room.")
        # Asked of the locked row, inside the transaction that writes it, so
        # there is no gap for a concurrent ``empty_trash`` to slip through and
        # no dependence on who owns the row.
        # Even a socket with no native snapshot must not rebind an existing
        # remote conversation on disconnect.
        if chat.agent_id == "remote_harness" and agent_id and agent_id != chat.agent_id:
            raise PermissionError("Remote conversation seat changed.")
        if expected_clear is not None and (
            chat.student_id != user.pk or chat.agent_id != agent_id or chat.trashed_at or chat.purged_at
        ):
            raise PermissionError("Remote conversation binding changed.")
        if refuse_retired_write(chat):
            if expected_clear is not None or linked:
                raise PermissionError("Remote conversation retired.")
            return 0
        if expected_clear is not None and (
            (chat.context_meta or {}).get("native_history_cleared", False) != expected_clear
        ):
            from swarm.core.native_session_history import NativeHistoryUnavailable

            # A different tab cleared this exact snapshot. Do not export
            # it to the reconnect cache or insert its rows on disconnect.
            raise NativeHistoryUnavailable
        if expected_clear is not None and agent_id == "remote_harness":
            from swarm.core.native_session_history import composer_route

            route = composer_route.get()
            if route is not None:
                # The concatenated CID alone is ambiguous when both the remote
                # instance and the upstream session can contain hyphens.
                meta = chat.context_meta or {}
                if route[0] != cid or meta.get("native_remote_id", route[1]) != route[1]:
                    raise PermissionError("Native remote changed.")
                if "native_remote_id" not in meta:
                    chat.context_meta = {**meta, "native_remote_id": route[1]}
                    chat.save(update_fields=["context_meta"])
        # A clear may race the native read. Never re-import its old prefix.
        if (chat.context_meta or {}).get("native_history_cleared") and agent_id == "remote_harness":
            model_turns = [turn for turn in model_turns if not turn.get("native_prefix")]
            turns = [turn for turn in (turns or []) if isinstance(turn, dict) and not turn.get("native_prefix")]
        existing = list(chat.chat_messages.select_for_update().order_by("timestamp", "id"))
        if existing and all(_row_seq(row) is not None for row in existing):
            existing.sort(key=_row_seq)
        from swarm.core.reply_threads import check_appends

        check_appends(existing, model_turns, chat=chat, user=user, seat=agent_id)
        matcher = _TurnMatcher(existing, model_turns)
        # ``seq`` values already spoken for. A turn that arrives carrying one of
        # them is a stale writer's turn, not a new one, and stamping it again
        # would give two rows one identity — which then makes the ``seq``
        # ordering ``load_db_thread`` reads back ambiguous.
        seqs_in_use = {seq for seq in (_row_seq(row) for row in existing) if seq is not None}
        from swarm.core.decision_attention import ANSWER_KEY, KEY, pending_decision, settle_locked

        settlements = []
        for turn in model_turns:
            payload_extra = extra_from_turn(turn)
            sender = turn.get("role") or "user"
            content = turn.get("content") or ""
            found = matcher.match(turn)
            if found is not None:
                row, tier = found
                matcher.claim(row)
                _apply_turn(
                    row,
                    tier,
                    turn,
                    sender,
                    content,
                    payload_extra, producer_from_turn(turn), presenter_from_turn(turn)
                )
                continue
            turn_seq = _turn_seq(turn)
            if turn_seq is not None and turn_seq in seqs_in_use:
                payload_extra.pop("seq", None)
            elif turn_seq is not None:
                seqs_in_use.add(turn_seq)
            if sender == "user" and turn.get("_decision_answer"):
                if chat.student_id != user.pk or chat.agent_id != agent_id:
                    raise PermissionError("Question unavailable")
                answer_reference = turn["_decision_answer"]
            else:
                answer_reference = None
            if sender == "assistant" and turn.get("_track_decision") and chat.student_id == user.pk:
                decision = pending_decision(content)
                if decision:
                    from swarm.core.decision_question import parse_decision_question

                    replaces = parse_decision_question(content).get("replaces")
                    if replaces:
                        settlements.append((replaces, "replaced", None, None, None, None))
                    payload_extra[KEY] = decision
            inserted_row = ChatMessage.objects.create(
                conversation=chat,
                sender=sender,
                content=content,
                timestamp=timestamp_for_turn(turn),
                extra=payload_extra,
                produced_by=producer_from_turn(turn),
                speaker_agent_id=presenter_from_turn(turn),
            )
            if answer_reference:
                settlements.append((answer_reference, "answered", content, turn.get("_decision_submission"), inserted_row, turn))
            inserted += 1
        for reference, state, answer, submission, answer_row, incoming in settlements:
            try:
                ask = settle_locked(chat, reference, state, answer=answer, submission=submission)
                if answer_row:
                    answer_row.extra = {**answer_row.extra, ANSWER_KEY: {"message": reference["message"], "ask": ask}}
                    answer_row.save(update_fields=["extra"])
                    incoming[ANSWER_KEY] = answer_row.extra[ANSWER_KEY]
            except PermissionError:
                if state == "answered":
                    raise
                # A stale replacement cannot dismiss another question.
        if truncate:
            from swarm.core.role_pipeline import clear_role_history
            clear_role_history(chat)
            # Identity, not position: the rows the caller's list did not claim.
            # ``clear_thread`` is the only caller that sets ``truncate`` and it
            # passes an empty list, so every row is unclaimed and every row goes
            # — the same outcome, without an index deciding what "the tail"
            # means.
            tail_ids = matcher.unclaimed_ids()
            if tail_ids:
                ChatMessage.objects.filter(id__in=tail_ids).delete()
            if agent_id == "remote_harness":
                # Unlike an empty socket cache, a deliberate clear must block
                # subsequent native history backfill, even after a restart.
                chat.context_meta = {**(chat.context_meta or {}), "native_history_cleared": uuid4().hex}
                chat.save(update_fields=["context_meta"])
        if ui_events is not None:
            snapshot = [event for event in ui_events if isinstance(event, dict)
                        and event.get("kind") != "background_tool_completed"]
            # Preserve canonical switch receipts across stale socket saves.
            auth_events = [event for event in (chat.ui_events or [])
                           if isinstance(event, dict) and event.get("kind") == "provider_switch"]
            preserved_errors = [event for event in (chat.ui_events or [])
                                if isinstance(event, dict) and event.get("kind") == "transport_error"] if not truncate else []
            seen_errors = {_ui_event_key(event) for event in preserved_errors}
            chat.ui_events = [event for event in snapshot
                              if event.get("kind") != "provider_switch"
                              and not (event.get("kind") == "transport_error" and _ui_event_key(event) in seen_errors)] + auth_events + preserved_errors
            ui_events = chat.ui_events
            chat.save(update_fields=["ui_events", "updated_at"])
        elif inserted:
            chat.save(update_fields=["updated_at"])
    if refresh:
        try:
            refresh_cache(
                user,
                agent_id,
                cid,
                list(turns or []),
                ui_events,
                session_id=session_id,
                base_dir=base_dir,
            )
        except Exception:
            if expected_clear is None and not require_existing:
                raise
            logger.exception("Transcript committed but cache refresh failed")
    return inserted


@transaction.atomic
def append_message(user, agent_id: str, conversation_id: str, turn: dict[str, Any]):
    """Insert exactly one ``ChatMessage``. The JSON file is cache-only.

    ``None`` when the thread may not be written: retired, or bound to another
    seat. ``agent_id`` is the *seat* on every call site here
    (``chat_thread`` passes the request's ``agent``; ``conversation_directory``
    passes the conversation's own recorded agent), and a conversation belongs to
    exactly one seat — so a stale id carried across an agent switch is refused
    instead of writing this seat's turn into the other seat's history.
    """
    from swarm.core.agent_sessions import RoomRouteRequired, get_or_create_session
    from swarm.core.chat_db import extra_from_turn, timestamp_for_turn
    from swarm.models import ChatConversation, ChatMessage

    cid = (conversation_id or "").strip()
    if not cid:
        raise ValueError("conversation_id is required")
    if thread_is_trashed(user, cid):
        return None
    item = dict(turn or {})
    try:
        chat = get_or_create_session(user, cid, agent_id=agent_id or "")
    except RoomRouteRequired:
        return None
    from swarm.core.room_routing import conversation_has_room
    # Lock against create_room(existing_conversation_id=...) before inserting.
    chat = ChatConversation.objects.select_for_update().get(pk=chat.pk)
    if conversation_has_room(chat.pk):
        return None
    if refuse_retired_write(chat):
        return None
    from swarm.core.chat_db import conversation_agent_mismatch

    if conversation_agent_mismatch(chat, agent_id):
        logger.warning(
            "Refusing to append to %s: it belongs to agent %r, not %r",
            cid,
            str(getattr(chat, "agent_id", "") or ""),
            str(agent_id or ""),
        )
        return None
    if item.get("reply_link"):
        from swarm.core.reply_threads import check_appends

        check_appends(list(chat.chat_messages.select_for_update()), [item],
                      chat=chat, user=user, seat=agent_id, append_only=True)
    created = ChatMessage.objects.bulk_create(
        [
            ChatMessage(
                conversation=chat,
                sender=item.get("role") or "user",
                content=item.get("content") or "",
                timestamp=timestamp_for_turn(item),
                extra=extra_from_turn(item),
                produced_by=producer_from_turn(item),
                speaker_agent_id=presenter_from_turn(item),
            )
        ]
    )
    row = created[0]
    chat.save(update_fields=["updated_at"])
    _write_cache(
        user,
        agent_id,
        chat,
        session_id=_session_id_for(user, agent_id, cid),
    )
    return row


def append_ui_event(user, agent_id: str, conversation_id: str, event: dict[str, Any]):
    """Same seat binding as :func:`append_message` — chrome is transcript too."""
    from swarm.core.agent_sessions import RoomRouteRequired, get_or_create_session

    cid = (conversation_id or "").strip()
    if not cid:
        raise ValueError("conversation_id is required")
    if thread_is_trashed(user, cid):
        return None
    try:
        chat = get_or_create_session(user, cid, agent_id=agent_id or "")
    except RoomRouteRequired:
        return None
    from swarm.core.room_routing import conversation_has_room
    if conversation_has_room(chat.pk):
        return None
    if refuse_retired_write(chat):
        return None
    from swarm.core.chat_db import conversation_agent_mismatch

    if conversation_agent_mismatch(chat, agent_id):
        logger.warning(
            "Refusing a ui event for %s: it belongs to agent %r, not %r",
            cid,
            str(getattr(chat, "agent_id", "") or ""),
            str(agent_id or ""),
        )
        return None
    events = list(chat.ui_events or []) if isinstance(chat.ui_events, list) else []
    if isinstance(event, dict):
        events.append(event)
    chat.ui_events = events
    chat.save(update_fields=["ui_events", "updated_at"])
    _write_cache(
        user,
        agent_id,
        chat,
        session_id=_session_id_for(user, agent_id, cid),
    )
    return chat


def insert_turns(chat, turns: list[dict[str, Any]] | None) -> int:
    """Append canonical rows without deleting the ones already stored."""
    from swarm.core.chat_db import extra_from_turn, is_retired, timestamp_for_turn
    from swarm.core.transcript_roles import is_ui_only_role
    from swarm.models import ChatMessage

    from swarm.core.room_routing import conversation_has_room
    if is_retired(chat) or conversation_has_room(chat.pk):
        return 0
    rows: list[ChatMessage] = []
    for item in turns or []:
        if not isinstance(item, dict) or is_ui_only_role(item.get("role")):
            continue
        rows.append(
            ChatMessage(
                conversation=chat,
                sender=item.get("role") or "user",
                content=item.get("content") or "",
                timestamp=timestamp_for_turn(item),
                extra=extra_from_turn(item),
                produced_by=producer_from_turn(item),
                speaker_agent_id=presenter_from_turn(item),
            )
        )
    if not rows:
        return 0
    ChatMessage.objects.bulk_create(rows)
    return len(rows)


def clear_thread(
    user,
    conversation_id: str,
    *,
    agent_id: str = "",
    base_dir: Path | None = None,
) -> None:
    """Drop every canonical row and write an empty JSON cache.

    ``agent_id=""`` is the default-model seat, so the empty cache it writes is
    ``_default.json`` — otherwise clearing the default thread left a stale
    export behind that a later ``load`` would return as live.

    This is the one caller that means "shorter" as *intent*, so it is the one
    caller that passes ``truncate=True``.
    """
    from swarm.core import chat_store

    cid = (conversation_id or "").strip()
    from swarm.core.room_routing import conversation_has_room
    if conversation_has_room(cid):
        raise PermissionError("Legacy clear cannot remove room messages.")
    if thread_is_trashed(user, cid):
        return
    sync_transcript(
        user,
        cid,
        [],
        agent_id=agent_id,
        ui_events=[],
        refresh=False,
        truncate=True,
    )
    if user is None:
        return
    session_id = _session_id_for(user, agent_id, cid)
    chat_store.save(
        chat_store.user_key_for(user),
        agent_id,
        [],
        conversation_id=cid,
        session_id=session_id,
        ui_events=[],
        cli_sessions={},
        cli_hop=None,
        active_cli="",
        base_dir=base_dir,
        mirror_db=False,
    )


def refresh_cache(
    user,
    agent_id: str,
    conversation_id: str,
    turns: list[dict[str, Any]] | None,
    ui_events: list[dict[str, Any]] | None,
    *,
    session_id: str = "",
    base_dir: Path | None = None,
) -> None:
    """Write the JSON cache from turns that were already stored in Django.

    An empty ``agent_id`` is the default-model seat, not a skip: the store
    normalises it to ``_default``.
    """
    from swarm.core import chat_store

    if user is None:
        return
    sid = session_id or _session_id_for(user, agent_id, conversation_id)
    chat_store.save(
        chat_store.user_key_for(user),
        agent_id,
        list(turns or []),
        conversation_id=conversation_id,
        session_id=sid,
        ui_events=ui_events,
        base_dir=base_dir,
        mirror_db=False,
    )


def _unwritten_suffix(
    owner,
    conversation_id: str,
    turns: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """The tail of ``turns`` the database does not already hold.

    Longest common prefix on ``(role, content)``. A JSON cache is a
    *derived* view, so a cache writer may only ever contribute turns the
    canonical store has not seen; it may not rewrite the ones it has.
    """
    from swarm.core.chat_db import load_db_thread

    loaded = load_db_thread(owner, conversation_id)
    stored = list(loaded[0]) if loaded else []
    matched = 0
    for row, incoming in zip(stored, turns):
        if (row.get("role") or "user") != (incoming.get("role") or "user"):
            break
        if (row.get("content") or "") != (incoming.get("content") or ""):
            break
        matched += 1
    return list(turns[matched:])


def _ui_event_key(item: Any) -> tuple[str, Any]:
    """Stable identity for one UI event, so a union can skip what it has."""
    if isinstance(item, dict):
        if item.get("kind") == "transport_error" and isinstance(item.get("transport_event_id"), str):
            return ("transport_error", item["transport_event_id"])
        if item.get("kind") == "provider_switch":
            switch = item.get("provider_switch")
            if isinstance(switch, dict) and isinstance(switch.get("id"), str):
                return ("provider_switch", switch["id"])
        seq = item.get("seq")
        if isinstance(seq, int) and not isinstance(seq, bool):
            return ("seq", seq)
        return ("raw", json.dumps(item, sort_keys=True, default=str))
    return ("raw", str(item))


def _extend_ui_events(chat, events: list[dict[str, Any]] | None) -> int:
    """Add cache-origin UI events the column does not already hold. Never removes.

    ``ChatConversation.ui_events`` is a column, so it is canonical for the
    side-channel chrome. A JSON-origin write may extend it (a mailbox hop
    notice the cache saw and the column has not) but may not shrink it: a short
    cache file must never be able to delete chrome.
    """
    if not events:
        return 0
    stored = list(chat.ui_events or []) if isinstance(chat.ui_events, list) else []
    seen = {_ui_event_key(item) for item in stored}
    added = [
        item
        for item in events
        if isinstance(item, dict) and item.get("kind") != "background_tool_completed"
        and _ui_event_key(item) not in seen
    ]
    if not added:
        return 0
    chat.ui_events = stored + added
    chat.save(update_fields=["ui_events", "updated_at"])
    return len(added)


def persist_from_cache_record(
    user_key: str,
    agent_id: str,
    record: dict[str, Any] | None,
    *,
    base_dir: Path | None = None,
) -> bool:
    """Append-only database write from a ``chat_store`` record. False when
    the key is not a user.

    Every ``chat_store.save(..., mirror_db=True)`` call site lands here, so
    this is the one funnel that decides what a JSON file is allowed to do to
    the canonical rows. made that decision "reconcile by index", which
    is the same thing as "the cache is authoritative": a writer that was
    behind, or that was writing about a different conversation, overwrote or
    deleted live rows.

    It is now **append-only**:

    * a retired thread (trashed / purged) gets no write at all;
    * turns the database already holds are never rewritten or removed;
    * only the genuinely new tail is inserted.

    The JSON file is then rewritten so it can never be shorter than the
    canonical rows, and the record's thread metadata (``cli_sessions`` /
    ``cli_hop`` / ``active_cli``) is carried across, since that is the part of
    the record the database does not model.
    """
    from swarm.core import chat_store
    from swarm.core.agent_sessions import get_or_create_session
    from swarm.core.chat_db import user_from_key

    if not isinstance(record, dict):
        return False
    owner = user_from_key(user_key)
    if owner is None:
        return False
    cid = str(record.get("conversation_id") or "").strip()
    if not cid:
        cid = chat_store.conversation_id_for(owner, agent_id)
    if not cid:
        return False
    if thread_is_trashed(owner, cid):
        return True
    session_id = str(record.get("session_id") or "")
    incoming = list(record.get("messages") or [])
    events = [item for item in (record.get("ui_events") or []) if isinstance(item, dict)]
    from swarm.models import ChatConversation

    with transaction.atomic():
        chat = get_or_create_session(owner, cid, agent_id=agent_id)
        chat = ChatConversation.objects.select_for_update().get(pk=chat.pk)
        if (chat.context_meta or {}).get("native_history_cleared"):
            # A JSON-originated snapshot does not prove its generation. Only
            # canonical writes may extend an explicitly cleared native chat.
            return True
        suffix = _unwritten_suffix(owner, cid, incoming)
        if suffix:
            written = insert_turns(chat, suffix)
            if written:
                chat.save(update_fields=["updated_at"])
        _extend_ui_events(chat, events)
    # Not even an EMPTY incoming list truncates. "The cache says this thread is
    # empty" and "the user cleared this thread" are different claims, and a
    # ``chat_store.save(..., messages=[])`` call cannot tell them apart — the
    # two real callers of that shape (``create_empty_session`` and
    # ``_persist_empty_task_record``) both write freshly minted ids where it is
    # a no-op anyway. Clearing is :func:`clear_thread`'s job, on the canonical
    # store, with ``truncate=True``. Anything else would leave "a JSON file that
    # happens to be empty" able to destroy live rows.
    # Export the caller's own turn dicts so per-turn metadata it supplied
    # (``ts`` from the client, a title, an attachment list) survives the round
    # trip, EXCEPT when that list is shorter than the canonical rows — which is
    # exactly the stale-cache case. Publishing a cache shorter than the
    # database is what leaves a permanently truncating file on disk for the
    # next writer to read back, so that case is repaired from the rows.
    canonical = _cache_turns(chat)
    export = list(incoming) if len(incoming) >= len(canonical) else canonical
    sessions = record.get("cli_sessions")
    # The workspace map travels with the id for the same reason the id itself
    # does: this is the record-to-save copy that every thread writer funnels
    # through, so dropping the map here would silently erase the workspace on
    # any write that goes via the database, leaving the proactive guard with
    # nothing to check on the next turn.
    workspaces = record.get("cli_session_workspaces")
    chat_store.save(
        user_key,
        agent_id,
        export,
        conversation_id=cid,
        session_id=session_id or _session_id_for(owner, agent_id, cid),
        cli_sessions=sessions if isinstance(sessions, dict) else None,
        cli_session_workspaces=(
            workspaces if isinstance(workspaces, dict) else None
        ),
        ui_events=list(record.get("ui_events") or []),
        cli_hop=record.get("cli_hop"),
        active_cli=str(record.get("active_cli") or ""),
        base_dir=base_dir,
        mirror_db=False,
    )
    return True


def _forget_memory_cache(user, *conversation_ids: str) -> None:
    """Drop a thread from the process-local websocket cache.

    ``archive_agent`` / ``empty_trash`` touch the database and the filesystem
    only, so a live socket in this process kept being served the full
    transcript out of ``IN_MEMORY_CONVERSATIONS`` after the user had deleted
    it. Retirement is a privacy promise; the memory cache has to honour it
    too. Best-effort: the module is importable without Django's
    consumer stack.
    """
    try:
        from swarm.consumers import IN_MEMORY_CONVERSATIONS, IN_MEMORY_UI_EVENTS
        from swarm.consumers import _conversation_cache_key
    except Exception:
        logger.debug("ws memory cache unavailable for purge", exc_info=True)
        return
    for cid in conversation_ids:
        if not cid or user is None:
            continue
        try:
            key = _conversation_cache_key(user, cid)
        except Exception:
            continue
        IN_MEMORY_CONVERSATIONS.pop(key, None)
        IN_MEMORY_UI_EVENTS.pop(key, None)


def archive_agent(user, agent_id: str, *, base_dir: Path | None = None) -> bool:
    """Trash the agent's canonical threads. JSON archive follows as a cache move.

    The cache move covers **every** file this seat owns, not just
    ``<agent>.json``. ``archive_all`` already did (it walks
    ``list_active``), and the single-agent path leaving ``<agent>__<cid>.json``
    behind in ``active/`` is what let a session thread survive its own
    archive and be re-imported later. One rule, both entry points.
    """
    from swarm.core import chat_store

    agent = (agent_id or "").strip()
    from swarm.core.room_routing import conversation_has_room
    rows = [row for row in _owned(user).filter(agent_id=agent)
            if row.trashed_at is None and not conversation_has_room(row.pk)]
    if _owned(user).filter(agent_id=agent, room__isnull=False).exists() and not rows:
        return False
    if not rows:
        try:
            moved = chat_store.archive(chat_store.user_key_for(user), agent, base_dir=base_dir)
        except Exception:
            logger.debug("chat cache archive skipped for %s", agent, exc_info=True)
            return False
        return moved is not None
    stamp = _now()
    for row in rows:
        row.trashed_at = stamp
        row.save(update_fields=["trashed_at", "updated_at"])
    _forget_memory_cache(user, *(row.conversation_id for row in rows))
    try:
        chat_store.archive(chat_store.user_key_for(user), agent, base_dir=base_dir)
    except Exception:
        logger.debug("chat cache archive skipped for %s", agent, exc_info=True)
    try:
        from swarm.core.quiet_notes import retire_held_notes

        retire_held_notes(agent)
    except Exception:
        logger.debug("quiet notes archive skipped for %s", agent, exc_info=True)
    return True


def archive_all(user, *, base_dir: Path | None = None) -> list[str]:
    from swarm.core import chat_store

    agents: list[str] = []
    seen: set[str] = set()
    for row in _owned(user):
        agent = (row.agent_id or "").strip()
        if not agent or agent in seen or row.trashed_at is not None or row.purged_at is not None:
            continue
        if archive_agent(user, agent, base_dir=base_dir):
            agents.append(agent)
            seen.add(agent)
    try:
        # Cache files the DB did not know about still leave the active dir.
        for agent in chat_store.archive_all(chat_store.user_key_for(user), base_dir=base_dir):
            if agent not in seen:
                agents.append(agent)
                seen.add(agent)
    except Exception:
        logger.debug("chat cache archive_all skipped", exc_info=True)
    return agents


def restore_agent(user, agent_id: str, *, base_dir: Path | None = None) -> bool:
    from swarm.core import chat_store
    from swarm.core.chat_db import load_db_thread

    agent = (agent_id or "").strip()
    from swarm.core.room_routing import conversation_has_room
    rows = [
        row
        for row in _owned(user).filter(agent_id=agent)
        if row.trashed_at is not None and row.purged_at is None
        and not conversation_has_room(row.pk)
    ]
    json_restored = False
    try:
        json_restored = (
            chat_store.restore(chat_store.user_key_for(user), agent, base_dir=base_dir) is not None
        )
    except Exception:
        logger.debug("chat cache restore skipped for %s", agent, exc_info=True)
    if not rows and not json_restored:
        return False
    for row in rows:
        row.trashed_at = None
        row.save(update_fields=["trashed_at", "updated_at"])
    if rows:
        primary = rows[0]
        try:
            loaded = load_db_thread(user, primary.conversation_id)
            turns = list(loaded[0]) if loaded else []
            events = list(loaded[1]) if loaded else []
            refresh_cache(
                user,
                agent,
                primary.conversation_id,
                turns,
                events,
                base_dir=base_dir,
            )
        except Exception:
            logger.debug("restore cache rebuild skipped for %s", agent, exc_info=True)
    return True


def empty_trash(user, *, base_dir: Path | None = None) -> int:
    """Permanently delete every trashed thread.

    The row is **retired, not dropped**. ``ChatConversation.purged_at`` is the
    tombstone: a missing row is indistinguishable from a thread that never
    existed, and the one-way ``chat_store`` JSON import is gated on "the DB
    thread is empty" — so deleting the row and leaving the cache file on disk
    is precisely the combination that resurrected permanently deleted content
    and re-wrote it into the database. Keeping a content-free row means every
    read and write path can refuse the id forever, including one that runs in
    another process or against a cache file written after this call.

    The content really is gone: every ``ChatMessage`` row is deleted, the
    title/snippet/cli binding/UI chrome and automatic memory are cleared, the active cache files
    for these conversations are unlinked, and the in-process websocket cache
    is dropped.
    """
    from swarm.core import chat_store
    from swarm.core.room_routing import conversation_has_room
    from swarm.core.memory_service import account_memory_principal
    from swarm.models import BackgroundToolReceipt, ChatConversation, ChatMessage
    from swarm.models.memory import GlobalMemory, ProjectMemory

    removed = 0
    stamp = _now()
    principal = account_memory_principal(user.pk) if user is not None else None
    purged: list[tuple[str, str]] = []
    candidates = _owned(user).filter(trashed_at__isnull=False, purged_at__isnull=True)
    for cid in list(candidates.values_list("pk", flat=True)):
        with transaction.atomic():
            row = ChatConversation.objects.select_for_update().filter(
                pk=cid, student=user, trashed_at__isnull=False, purged_at__isnull=True,
            ).first()
            if row is None or conversation_has_room(row.pk):
                continue
            agent = (row.agent_id or "").strip()
            from swarm.core.role_pipeline import clear_role_history
            clear_role_history(row,purge=True)
            ChatMessage.objects.filter(conversation=row).delete()
            BackgroundToolReceipt.objects.filter(conversation=row, owner=user).delete()
            for model in (GlobalMemory, ProjectMemory):
                model.objects.filter(
                    principal=principal,
                    metadata__conversation_id=cid,
                    metadata__source="completed_api_turn",
                ).delete()
            row.purged_at = stamp
            row.trashed_at = stamp
            row.title = ""
            row.snippet = ""
            row.labels = []
            row.cli_session_id = ""
            row.context_meta = {}
            row.ui_events = []
            row.save(
                update_fields=[
                    "purged_at",
                    "trashed_at",
                    "title",
                    "snippet",
                    "labels",
                    "cli_session_id",
                    "context_meta",
                    "ui_events",
                    "updated_at",
                ]
            )
            purged.append((agent, row.conversation_id))
            removed += 1
    _forget_memory_cache(user, *(cid for _agent, cid in purged))
    # The cache file for a purged conversation is the resurrection fuel. Delete
    # it here as well as at archive time: a file written by a racing process
    # between the archive and this call would otherwise be all that is left.
    for agent, cid in purged:
        # Forget the exact local process cache; another process cannot recover
        # the purged DB row or publish a new completion for it.
        try:
            from swarm.core.background_jobs import get_job_manager
            from swarm.core.coordination import direct_scope
            get_job_manager().cleanup_session(cid, scope=direct_scope(chat_store.user_key_for(user), agent, cid))
        except Exception:
            logger.debug("tool receipt cache purge skipped", exc_info=True)
        try:
            chat_store.purge_conversation(
                chat_store.user_key_for(user),
                agent,
                cid,
                base_dir=base_dir,
            )
        except Exception:
            logger.debug("chat cache purge skipped for %s/%s", agent, cid, exc_info=True)
    try:
        json_removed = chat_store.empty_trash(chat_store.user_key_for(user), base_dir=base_dir)
    except Exception:
        logger.debug("chat cache empty_trash skipped", exc_info=True)
        json_removed = 0
    return removed or int(json_removed or 0)


def prune_expired(
    user, *, max_age_days: int | None = None, now: datetime | None = None, base_dir: Path | None = None
) -> list[str]:
    from swarm.core import chat_store
    from swarm.core.chat_store import get_max_age_days

    age = int(max_age_days) if max_age_days is not None else get_max_age_days()
    if age <= 0:
        return []
    clock = now or _now()
    if clock.tzinfo is None:
        clock = clock.replace(tzinfo=timezone.utc)
    cutoff = clock - timedelta(days=age)
    archived: list[str] = []
    seen: set[str] = set()
    # Trash only the stale rows. archive_agent would also hide a fresh
    # sibling conversation that shares the agent id (on-mode sessions).
    for row in list(_owned(user)):
        if row.trashed_at is not None or row.purged_at is not None:
            continue
        from swarm.core.room_routing import conversation_has_room
        if conversation_has_room(row.pk):
            continue
        updated = row.updated_at
        if updated is None:
            continue
        if updated.tzinfo is None:
            updated = updated.replace(tzinfo=timezone.utc)
        if updated > cutoff:
            continue
        row.trashed_at = clock
        row.save(update_fields=["trashed_at", "updated_at"])
        agent = (row.agent_id or "").strip()
        label = agent or row.conversation_id
        if label not in seen:
            archived.append(label)
            seen.add(label)
        if not agent:
            continue
        if _owned(user).filter(
            agent_id=agent, trashed_at__isnull=True, purged_at__isnull=True
        ).exists():
            continue
        try:
            chat_store.archive(chat_store.user_key_for(user), agent, base_dir=base_dir)
        except Exception:
            logger.debug("chat cache archive skipped for %s", agent, exc_info=True)
    return archived


def stats_for(user, *, base_dir: Path | None = None) -> dict[str, Any]:
    from swarm.core.chat_store import (
        ENV_CHAT_DIR,
        ENV_CHAT_MAX_AGE_DAYS,
        format_bytes,
        get_max_age_days,
        store_dir,
    )

    active: list[dict[str, Any]] = []
    trash: list[dict[str, Any]] = []
    total_bytes = 0
    for row in _owned(user).order_by("-updated_at"):
        messages = list(row.chat_messages.all())
        nbytes = sum(len(message.content or "") for message in messages)
        total_bytes += nbytes
        updated = row.updated_at
        item = {
            "agent_id": row.agent_id or row.conversation_id,
            "filename": row.conversation_id,
            "updated_at": updated.isoformat() if updated is not None else "",
            "message_count": len(messages),
            "bytes": nbytes,
        }
        if row.trashed_at is not None or row.purged_at is not None:
            trash.append(item)
        else:
            active.append(item)
    age = get_max_age_days()
    return {
        "store_dir": str(store_dir(base_dir=base_dir)),
        "format": "db",
        "canonical": "django:ChatMessage",
        "active_count": len(active),
        "trash_count": len(trash),
        "bytes_used": total_bytes,
        "bytes_label": format_bytes(total_bytes),
        "active_bytes_label": format_bytes(sum(row["bytes"] for row in active)),
        "trash_bytes_label": format_bytes(sum(row["bytes"] for row in trash)),
        "max_age_days": age,
        "auto_archive_enabled": age > 0,
        "chats": active,
        "trash": trash,
        "env_dir": ENV_CHAT_DIR,
        "env_max_age": ENV_CHAT_MAX_AGE_DAYS,
    }


def _session_id_for(user, agent_id: str, conversation_id: str) -> str:
    """The ``chat_store`` stem that holds this conversation's transcript.

    Delegates to :func:`chat_store.session_stem_for_conversation`, which is
    also what ``cli_sessions.thread_session_id`` uses. The rule used to be
    written down twice, in two modules, and the two copies had already
    drifted: this one only predicted, that one also honoured a layout
    already on disk. A cache writer that predicted a *different* file than
    the one the transcript was in wrote one conversation's turns into
    another's rows, so there is now exactly one copy.
    """
    from swarm.core import chat_store

    if not agent_id or not conversation_id:
        return ""
    return chat_store.session_stem_for_conversation(
        chat_store.user_key_for(user), agent_id, conversation_id
    )


def _row_seq(row) -> int | None:
    extra = getattr(row, "extra", None)
    if not isinstance(extra, dict):
        return None
    seq = extra.get("seq")
    if isinstance(seq, int) and not isinstance(seq, bool):
        return seq
    return None


# --------------------------------------------------------------------------- #
# Turn identity
#
# ``sync_transcript`` used to pair the caller's list with the stored rows by
# position (``existing[index]``). Position is not an identity: a list that is
# shifted — culled from the front, filtered, prepended, or a snapshot taken
# before a concurrent append — points index 0 at the wrong row, and because the
# content differed the "in-place update" then rewrote a real historical message
# with an unrelated turn. Irreversible, and reachable from ordinary input.
#
# The codebase already stamps a per-turn identity, so this matches on that
# rather than inventing a third scheme. Strongest first:
#
#   ``seq``           ``chat_db.extra_from_turn`` writes it, ``turn_from_row``
#                     reads it, ``transcript_roles.append_turn`` allocates it.
#                     Only believed when the row and the turn do not *also*
#                     disagree about ``sender`` / ``ts`` — see :func:`_seq_agrees`.
#   ``(ts, sender)``  for rows and turns written before ``seq`` was stamped, or
#                     by a caller that dropped it. ``ts`` is minted once per turn
#                     and an edit never changes it, so it is the same fact one
#                     step weaker.
#   ``(sender, content)``  last resort, and safe *because* it is a no-op on the
#                     text: the match asserts the two already say the same
#                     thing, so the in-place write can only touch ``extra``.
#
# Every tier requires the identity to be unique on *both* sides — an identity
# the caller repeats names more than one turn, so it names none. A turn that
# matches nothing is new and is inserted: that is the only direction which
# cannot lose history.
# --------------------------------------------------------------------------- #

_TIER_SEQ = "seq"
_TIER_STAMP = "stamp"
_TIER_TEXT = "text"


def _aware(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _turn_seq(turn: Any) -> int | None:
    if not isinstance(turn, dict):
        return None
    seq = turn.get("seq")
    if isinstance(seq, int) and not isinstance(seq, bool):
        return seq
    return None


def _turn_sender(turn: Any) -> str:
    return str(turn.get("role") or "user") if isinstance(turn, dict) else "user"


def _row_sender(row) -> str:
    return str(getattr(row, "sender", None) or "user")


def _turn_text_key(turn: Any) -> tuple[str, str]:
    if not isinstance(turn, dict):
        return ("user", "")
    return (_turn_sender(turn), str(turn.get("content") or ""))


def _row_text_key(row) -> tuple[str, str]:
    return (_row_sender(row), str(getattr(row, "content", None) or ""))


def _turn_stamp_key(turn: Any) -> tuple[datetime, str] | None:
    from swarm.core.chat_db import turn_timestamp_or_none

    if not isinstance(turn, dict):
        return None
    stamp = turn_timestamp_or_none(turn)
    if stamp is None:
        return None
    return (stamp, _turn_sender(turn))


def _row_stamp_key(row) -> tuple[datetime, str] | None:
    stamp = _aware(getattr(row, "timestamp", None))
    if stamp is None:
        return None
    return (stamp, _row_sender(row))


def _identity_counts(values) -> dict[Any, int]:
    out: dict[Any, int] = {}
    for value in values:
        if value is None:
            continue
        out[value] = out.get(value, 0) + 1
    return out


def _seq_agrees(row, turn: Any) -> bool:
    """Believe a ``seq`` match only when nothing else disagrees with it.

    ``seq`` is allocated from the caller's *in-memory* transcript
    (:func:`transcript_roles.next_seq` is ``max + 1`` over the list the writer
    holds). A writer whose snapshot predates a concurrent append therefore hands
    out a ``seq`` that already belongs to a different row. The turn's ``sender``
    and ``ts`` are facts about the turn rather than about the counter, so a
    disagreement there means the ``seq`` is stale and the match is refused; the
    turn is then appended, which cannot lose history.
    """
    if _row_sender(row) != _turn_sender(turn):
        return False
    row_stamp = _aware(getattr(row, "timestamp", None))
    turn_stamp = _turn_stamp_key(turn)
    if row_stamp is None or turn_stamp is None:
        return True
    return row_stamp == turn_stamp[0]


class _TurnMatcher:
    """Which stored row, if any, one incoming turn refers to."""

    def __init__(self, rows: list[Any], turns: list[Any]):
        from swarm.core.reply_threads import by_identity

        self._rows = list(rows)
        self._by_identity = by_identity(self._rows)
        self._claimed: set[Any] = set()
        self._by_seq: dict[int, Any] = {}
        self._by_stamp: dict[tuple[datetime, str], Any] = {}
        self._by_text: dict[tuple[str, str], list[Any]] = {}
        row_seqs = _identity_counts(_row_seq(row) for row in self._rows)
        row_stamps = _identity_counts(_row_stamp_key(row) for row in self._rows)
        for row in self._rows:
            seq = _row_seq(row)
            if seq is not None and row_seqs[seq] == 1:
                self._by_seq[seq] = row
            stamp = _row_stamp_key(row)
            if stamp is not None and row_stamps[stamp] == 1:
                self._by_stamp[stamp] = row
            self._by_text.setdefault(_row_text_key(row), []).append(row)
        self._turn_seqs = _identity_counts(_turn_seq(turn) for turn in turns)
        self._turn_stamps = _identity_counts(_turn_stamp_key(turn) for turn in turns)

    def match(self, turn: Any) -> tuple[Any, str] | None:
        """``(row, tier)`` for this turn, or None when it names no stored row."""
        from swarm.core.reply_threads import clean_link

        if isinstance(turn, dict) and (key := clean_link(turn.get("reply_link")).get("id")):
            row = self._by_identity.get(key)
            if key in self._by_identity and (row is None or row.pk in self._claimed or row.sender != _turn_sender(turn)):
                raise PermissionError("Ambiguous message identity")
            return (row, _TIER_SEQ) if row else None
        seq = _turn_seq(turn)
        if seq is not None and self._turn_seqs[seq] == 1:
            row = self._by_seq.get(seq)
            if row is not None and row.pk not in self._claimed and _seq_agrees(row, turn):
                return row, _TIER_SEQ
        stamp = _turn_stamp_key(turn)
        if stamp is not None and self._turn_stamps[stamp] == 1:
            row = self._by_stamp.get(stamp)
            if row is not None and row.pk not in self._claimed:
                return row, _TIER_STAMP
        # Ordered within a bucket, so a user who really did send the same text
        # twice still gets one row per turn instead of a duplicate.
        for row in self._by_text.get(_turn_text_key(turn), ()):
            if row.pk not in self._claimed:
                return row, _TIER_TEXT
        return None

    def claim(self, row) -> None:
        self._claimed.add(row.pk)

    def unclaimed_ids(self) -> list[Any]:
        """Stored rows no incoming turn claimed. ``truncate`` deletes exactly these."""
        return [row.pk for row in self._rows if row.pk not in self._claimed]


def _apply_turn(
    row,
    tier: str,
    turn: Any,
    sender: str,
    content: str,
    payload_extra: dict, produced_by: str = "", speaker_agent_id: str = ""
) -> None:
    """Write one incoming turn onto the row it was matched to. In place only.

    ``tier == _TIER_TEXT`` means the match was proved by ``(sender, content)``
    equality alone, so those two are already the values that would be written
    and only ``extra`` may change. A turn that carries no ``ts`` never moves a
    row's timestamp: re-stamping it "now" would scramble the chronological order
    the rows are read back in, and it is not needed — the turn has no opinion
    about when it happened.

    ``produced_by`` is fill-only, deliberately. It reaches rows written before
    attribution existed (their column is empty) and rows a writer that could
    not name a producer left blank — but it can never overwrite a producer a
    previous writer recorded. A later writer holding a *shorter* snapshot is
    stale, not authoritative, and letting it erase provenance would lose the
    one fact the column exists to keep.
    """
    changed: list[str] = []
    if tier != _TIER_TEXT:
        if row.sender != sender:
            row.sender = sender
            changed.append("sender")
        if row.content != content and not (row.extra or {}).get("edit_history"):
            row.content = content
            changed.append("content")
    from swarm.core.chat_cache_usage import CACHE_USAGE_KEY, cache_observation

    existing_observation = cache_observation(
        row.extra.get(CACHE_USAGE_KEY) if isinstance(row.extra, dict) else None
    )
    if sender == "assistant" and existing_observation is not None:
        payload_extra[CACHE_USAGE_KEY] = existing_observation
    # A metadata-poor writer must never unlink or reparent an existing reply.
    from swarm.core.decision_attention import ANSWER_KEY, KEY

    if isinstance(row.extra, dict):
        for key in ("reply_link", "edit_history", "edited", "stale_after_edit", "answer_prompt",
                    "cli_provenance", "role_pipeline_turn_id", "role_pipeline_main_producer", KEY, ANSWER_KEY):
            if key in row.extra:
                payload_extra[key] = row.extra[key]
        if row.extra.get("dispatch_failed") is True:
            payload_extra["dispatch_failed"] = True
    if (row.extra or {}) != payload_extra:
        row.extra = payload_extra
        changed.append("extra")
    if produced_by and not normalize_id(getattr(row, "produced_by", "")):
        row.produced_by = produced_by
        changed.append("produced_by")
    if speaker_agent_id and not normalize_id(getattr(row, "speaker_agent_id", "")):
        row.speaker_agent_id = speaker_agent_id
        changed.append("speaker_agent_id")
    if not changed:
        return
    if tier != _TIER_TEXT:
        stamp = _turn_stamp_key(turn)
        if stamp is not None and _aware(getattr(row, "timestamp", None)) != stamp[0]:
            row.timestamp = stamp[0]
            changed.append("timestamp")
    row.save(update_fields=changed)


class ChatRepository:
    """Object wrapper around the module functions."""

    append_message = staticmethod(append_message)
    append_ui_event = staticmethod(append_ui_event)
    replace_thread = staticmethod(replace_thread)
    sync_transcript = staticmethod(sync_transcript)
    insert_turns = staticmethod(insert_turns)
    clear_thread = staticmethod(clear_thread)
    persist_from_cache_record = staticmethod(persist_from_cache_record)
    archive_agent = staticmethod(archive_agent)
    archive_all = staticmethod(archive_all)
    restore_agent = staticmethod(restore_agent)
    empty_trash = staticmethod(empty_trash)
    prune_expired = staticmethod(prune_expired)
    stats_for = staticmethod(stats_for)
