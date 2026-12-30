"""Shared transcript load for HTTP ``GET /chat/thread/`` and WS reconnect.

Load order (Django is the source of truth):

1. Django ``ChatMessage`` / ``ChatConversation.ui_events`` for the
   conversation id (keeps ``ts`` / ``edited`` / ``seq`` in ``extra``).
2. Per-agent / session JSON on disk (``chat_store.load``) only when Django
   has no turns and no events.
3. One-way upgrade write: if Django was empty and JSON had turns, migrate
   those turns into Django. Load never writes JSON from Django (no loop).

``GET /chat/thread/`` and ``DjangoChatConsumer.fetch_conversation`` both use
this order so reload and reconnect return the same turns, including ``ts``
and ``edited``. In-memory WS cache and on-mode mint (REQ-171C-4) run
*before* this helper and are not a second source of truth.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any

from swarm.core import chat_store
from swarm.core.agent_question import AGENT_QUESTION_ROLE, question_payload_from_row
from swarm.core.chat_db import (
    load_db_thread,
    load_db_thread_page,
    mirror_json_record_to_django,
)
from swarm.core.external_task import EXTERNAL_TASK_KEY, external_task_receipt
from swarm.core.team_run_receipt import team_run_receipt
from swarm.core.transcript_roles import carried_summary_from_row
from swarm.core.speaker_attribution import PRESENTER_KEY, PRODUCER_KEY, normalize_id

logger = logging.getLogger(__name__)


@dataclass
class ThreadLoad:
    """Result of the shared Django-first / JSON-migrate load."""

    record: dict[str, Any] | None
    turns: list[dict[str, Any]]
    events: list[dict[str, Any]]
    db_id: str
    from_json: bool
    # newest-first paging — ``has_more`` is True when older turns were
    # sliced off, ``next_cursor`` is the ``before`` value that fetches them.
    has_more: bool = False
    next_cursor: str = ""


def _seq_of(row: Any, fallback: int) -> int:
    """Numeric ``seq`` on a stored row, or the list index when unstamped."""
    if isinstance(row, dict):
        value = row.get("seq")
        if isinstance(value, int) and not isinstance(value, bool):
            return value
    return fallback


def paginate_thread(
    turns: list[dict[str, Any]] | None,
    events: list[dict[str, Any]] | None,
    *,
    limit: int | None = None,
    before: str | int | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], bool, str]:
    """Slice one contiguous newest-first page of turns + UI events.

    Newest-page-first hydration: the newest ``limit`` turns are returned,
    ``has_more`` flags older turns, and ``next_cursor`` is the exclusive
    ``before`` bound (oldest ``seq`` on the page) that fetches the next
    older page. UI events are windowed to the same ``seq`` range so a page
    reconstructs without gaps or duplicates; compacted spans that reference
    raw turn offsets therefore stay contiguous across page boundaries.

    With ``limit=None`` and ``before=None`` the full transcript is returned
    unchanged (backward compatible).
    """
    all_turns = list(turns or [])
    all_events = list(events or [])
    before_seq: int | None = None
    if before is not None:
        try:
            before_seq = int(before)
        except (TypeError, ValueError):
            before_seq = None
    page_limit: int | None = None
    if limit is not None:
        try:
            parsed = int(limit)
        except (TypeError, ValueError):
            parsed = 0
        page_limit = parsed if parsed > 0 else None

    if page_limit is None and before_seq is None:
        return all_turns, all_events, False, ""

    turn_seqs = [_seq_of(row, idx) for idx, row in enumerate(all_turns)]
    if before_seq is None:
        end = len(all_turns)
    else:
        end = 0
        for seq in turn_seqs:
            if seq < before_seq:
                end += 1
            else:
                break
    start = max(0, end - page_limit) if page_limit is not None else 0
    page_turns = all_turns[start:end]
    has_more = start > 0
    next_cursor = str(turn_seqs[start]) if has_more else ""

    # Events share the same seq space. Window by half-open [lo, hi): include
    # events at/after this page's oldest turn, below the exclusive cursor.
    # On the oldest page keep events that precede the very first turn too.
    lo: int | None = None if start == 0 else turn_seqs[start]
    hi = before_seq
    page_events: list[dict[str, Any]] = []
    for idx, event in enumerate(all_events):
        seq = _seq_of(event, idx)
        if hi is not None and seq >= hi:
            continue
        if lo is not None and seq < lo:
            continue
        page_events.append(event)
    return page_turns, page_events, has_more, next_cursor


def public_message(item: Any) -> dict[str, Any]:
    """Project one stored row for HTTP / WS (keep ``ts`` and ``edited``)."""
    if not isinstance(item, dict):
        return {"role": "user", "content": ""}
    row: dict[str, Any] = {
        "role": item.get("role", "user"),
        "content": item.get("content", ""),
    }
    from swarm.core.transcript_roles import tool_metadata_from_turn

    from swarm.core.transcript_roles import cli_provenance

    provenance = cli_provenance(item.get("cli_provenance"))
    if provenance and item.get("role") == "assistant":
        row["cli_provenance"] = provenance
    row.update(tool_metadata_from_turn(item))
    ts = item.get("ts") or item.get("timestamp")
    if isinstance(ts, str) and ts:
        row["ts"] = ts
    received_at = item.get("received_at")
    if isinstance(received_at, str) and received_at.strip():
        row["received_at"] = received_at.strip()
    if item.get("rail_time_unknown") is True:
        row["rail_time_unknown"] = True
    if item.get("edited"):
        row["edited"] = True
    if item.get("role") == "assistant" and isinstance(item.get("decision_status"), dict):
        row["decision_status"] = item["decision_status"]
    if item.get("stale_after_edit") is True:
        row["stale_after_edit"] = True
    kind = item.get("kind")
    if item.get("role") == "assistant" and item.get("dispatch_failed") is True:
        row["role"] = "status"
        kind = "transport_error"
    if isinstance(kind, str) and kind:
        row["kind"] = kind
    # The last fixed-key rebuild before the client. Shares the normalizer with
    # ``chat_store`` and ``chat_db`` deliberately: a question payload that
    # survives to Django but not through here is still invisible after a
    # reload, and an operator who answered a prompt and then reloaded to find
    # it gone has been told the seat is waiting again.
    if str(item.get("role") or "") == AGENT_QUESTION_ROLE:
        question = question_payload_from_row(item.get("question"))
        if question is not None:
            row["question"] = question
    if kind == "transport_error" and isinstance(item.get("transport_event_id"), str):
        row["transport_event_id"] = item["transport_event_id"]
    if kind == "provider_switch" and isinstance(item.get("provider_switch"), dict):
        row["provider_switch"] = {
            key: value for key, value in item["provider_switch"].items() if key not in {"route_binding", "seed"}
        }
    from_cid = item.get("from_conversation_id")
    if isinstance(from_cid, str) and from_cid:
        row["from_conversation_id"] = from_cid
    seq = item.get("seq")
    if isinstance(seq, int) and not isinstance(seq, bool):
        row["seq"] = seq
    if item.get("fatal_config_error") is True:
        row["fatal_config_error"] = True
    name = item.get("name")
    if isinstance(name, str) and name.strip():
        row["name"] = name.strip()
    target = item.get("config_target")
    if isinstance(target, dict):
        section = target.get("section")
        if isinstance(section, str) and section.strip():
            row["config_target"] = {"section": section.strip()}
    from swarm.core.message_reactions import public_reactions

    reactions = public_reactions(item.get("reactions"))
    if reactions:
        row["reactions"] = reactions
    # the HTTP / WS projection is the third whitelist on this key, and
    # it was the one the websocket send actually went through. Attachment ids
    # are opaque strings the client already owns; they are echoed back, never
    # resolved, so this is not an authorisation surface.
    attachments = item.get("attachments")
    if isinstance(attachments, list):
        ids = [str(aid).strip() for aid in attachments if isinstance(aid, (str, int))]
        ids = [aid for aid in ids if aid][:64]
        if ids:
            row["attachments"] = ids
    # The PRODUCER of this row's text. This is the last fixed-key rebuild
    # before the client, so it is the third whitelist the key has to clear
    # (Django column, ``chat_store`` cache, this projection) — see the same
    # three-hop requirement ``attachments`` documents above.
    #
    # Omitted entirely when unresolved. A key present with a blank value is
    # worse than an absent one: a client that reads ``row.produced_by`` finds
    # ``""``, and the natural next step is to substitute the seat it already
    # had selected — which is the exact defect the field exists to remove.
    producer = normalize_id(item.get(PRODUCER_KEY))
    if producer:
        row[PRODUCER_KEY] = producer
    presenter = normalize_id(item.get(PRESENTER_KEY))
    if presenter:
        row[PRESENTER_KEY] = presenter
    # Flag without a palette emoji reloads as an empty bubble.
    if item.get("reaction_only") is True and reactions:
        row["reaction_only"] = True
    # the carried summary reaches the browser through here. This is the
    # projection the HTTP thread endpoint and the websocket send both go
    # through, and it is the last fixed-key rebuild before the client — a
    # summary that survives to Django but not through here is still invisible
    # after a reload. Shares its normalizer with ``chat_store`` deliberately:
    # the two whitelists must agree on the shape or one silently drops it.
    if "carried_summary" in item:
        carried = carried_summary_from_row(item.get("carried_summary"))
        if carried is not None:
            row["carried_summary"] = carried
    persona = item.get("persona")
    if isinstance(persona, str) and persona.strip():
        row["persona"] = persona.strip()
        from swarm.core.chat_db import normalize_persona_accessories

        accessories = normalize_persona_accessories(item.get("accessories") or item.get("persona_accessories"))
        if accessories is not None:
            row["accessories"] = accessories
    as_tool = item.get("as_tool") or item.get("asTool")
    if isinstance(as_tool, dict):
        row["as_tool"] = as_tool
    # The EXTERNAL task receipt (a ``tasks=True`` harness, e.g. Paperclip): the
    # correlated upstream id and the state at submission. Same fourth whitelist
    # the keys above describe, and the same shared normalizer, so a receipt that
    # survives Django and the cache rebuild still cannot be dropped on the way
    # to the client — which would leave the operator with a transcript line
    # naming a task the browser cannot resolve or re-read.
    from swarm.core.reply_threads import project

    project(item, row)
    team_run = team_run_receipt(item)
    if team_run is not None:
        row["team_run"] = team_run
    receipt = external_task_receipt(item.get(EXTERNAL_TASK_KEY))
    if receipt is not None:
        row[EXTERNAL_TASK_KEY] = receipt
    return row


def public_messages(messages: Any) -> list[dict[str, Any]]:
    from swarm.core.reply_threads import clean_link

    rows = []
    edited_prompt = None
    for item in messages or []:
        row = public_message(item)
        if isinstance(item, dict):
            link = clean_link(item.get("reply_link"))
            if item.get("role") == "user" and not link.get("parent"):
                # Before revision history existed, an edited prompt could
                # survive beside an unmarked answer. Label when the original
                # prompt and its answer are both in this ordered projection.
                edited_prompt = link.get("id") if item.get("_legacy_edited_prompt") else None
            elif (item.get("role") == "assistant" and edited_prompt
                    and not link.get("parent") and not item.get("tool_calls")
                    and item.get("answer_prompt") in (None, edited_prompt)):
                row["stale_after_edit"] = True
        rows.append(row)
    return rows


def messages_from_db(user, conversation_id: str) -> list[dict[str, Any]]:
    """Django SoT rows. ``ts`` / ``edited`` / ``seq`` live in ``extra``."""
    loaded = load_db_thread(user, conversation_id)
    if loaded is None:
        return []
    turns, _events = loaded
    return turns


def _drop_foreign_seat_record(user, agent_id: str, requested_cid: str, record):
    """Discard a JSON cache record that belongs to another seat.

    ``chat_store.load`` is already scoped to ``agent_id``, so in practice a
    foreign id finds no file. This is the belt: if a seat's own file ever names
    a conversation the database says belongs to somebody else's seat, that
    record is not this seat's transcript and must not be published as one — and
    must not be imported either, which is why the caller drops it before the
    one-way migrate below.
    """
    if record is None or not requested_cid:
        return record
    if str(record.get("conversation_id") or "") != str(requested_cid):
        return record
    try:
        from swarm.core.chat_db import conversation_agent_mismatch
        from swarm.models import ChatConversation

        chat = ChatConversation.objects.filter(conversation_id=requested_cid).first()
    except Exception:
        return record
    if chat is None or not conversation_agent_mismatch(chat, agent_id):
        return record
    logger.debug(
        "thread_load dropped cache record %s: bound to seat %s, asked for %s",
        requested_cid,
        getattr(chat, "agent_id", ""),
        agent_id,
    )
    return None


def load_thread(
    user,
    agent_id: str,
    *,
    requested_cid: str = "",
    session_id: str = "",
    default_cid: str = "",
    fresh_task: bool = False,
    backfill_json: bool = True,
    limit: int | None = None,
    before: str | int | None = None,
) -> ThreadLoad:
    """Load one agent thread: Django first, then one-way JSON migrate.

    ``agent_id`` is the **seat**. A conversation that belongs to a different
    seat reads as empty here: the chat endpoint takes ``agent`` and
    ``conversation_id`` from the same request, and under ``newChatPerTask``
    every rail click mints a new id, so a stale id was always one conversation
    behind. Answering with the other seat's transcript is what let the browser
    hydrate seat B with seat A's history and then write its own view back under
    A's id.

    ``fresh_task`` (on-mode) looks up DB rows only for ``requested_cid`` so
    a new task cannot inherit the reused default conversation.

    ``limit`` / ``before`` page the transcript newest-first. Django
    and the JSON cache always hold the *full* transcript; only the returned
    ``turns`` / ``events`` slice is bounded.

    ``backfill_json`` is accepted and ignored: forbids Django → JSON
    writes on load (no JSON↔SQL loop).
    """
    from swarm.core.transcript_roles import split_store

    user_key = chat_store.user_key_for(user)
    record = chat_store.load(
        user_key,
        agent_id,
        conversation_id=requested_cid,
        session_id=session_id,
    )
    db_id = requested_cid or (record or {}).get("conversation_id") or default_cid
    lookup_id = requested_cid if fresh_task else db_id

    from swarm.core.chat_repository import thread_is_trashed

    if thread_is_trashed(user, lookup_id):
        page_turns, page_events, has_more, next_cursor = paginate_thread(
            [], [], limit=limit, before=before
        )
        return ThreadLoad(
            record=None,
            turns=page_turns,
            events=page_events,
            db_id=db_id,
            from_json=False,
            has_more=has_more,
            next_cursor=next_cursor,
        )

    # The seat binding. ``load_db_thread`` reads as "missing" for a
    # conversation owned by another seat, and the derived cache must not be the
    # thing that answers instead — the file is filed under the *other* seat's
    # agent stem, and ``chat_store.load`` above is seat-scoped, so a foreign id
    # only resolves when the caller also names the foreign seat. Belt on top of
    # the durable check: a record whose own conversation id is bound elsewhere
    # is not this seat's transcript either.
    record = _drop_foreign_seat_record(user, agent_id, requested_cid, record)

    if limit is not None or before is not None:
        # The page is pushed into the ``ChatMessage`` read, so the rows that
        # cross the wire are proportional to the page instead of to the whole
        # thread. ``load_db_thread_page`` still refuses to page a conversation
        # whose rows do not share one ``seq`` order — it hands back the full
        # transcript with ``bounded=False`` and ``paginate_thread`` slices it,
        # which is the pre-existing behaviour, not a new failure mode.
        page = load_db_thread_page(
            user, lookup_id, limit=limit, before=before, agent_id=agent_id
        )
        if page is not None and (page.turns or page.events):
            turns, events = split_store(page.turns, page.events, stamp_seq=False)
            if not page.bounded:
                turns, events, has_more, next_cursor = paginate_thread(
                    turns, events, limit=limit, before=before
                )
            else:
                # `turns`/`events` deliberately keep the `split_store` result
                # computed above. That call is where chrome mixed into `messages`
                # is moved into `events` and normalised — role coerced to status,
                # `kind` stamped, `ts` filled. Overwriting them with the page's raw
                # rows here skipped all of it, and because the SPA sends a limit
                # this branch is the *default* path rather than a rare one: a
                # stored hop row came back as an assistant turn and rendered as a
                # chat bubble instead of status chrome. Paging is row-based and
                # `split_store` neither drops nor reorders rows, so the page's
                # `has_more`/`next_cursor` remain correct.
                has_more, next_cursor = page.has_more, page.next_cursor
            return ThreadLoad(
                record=record,
                turns=turns,
                events=events,
                db_id=db_id,
                from_json=False,
                has_more=has_more,
                next_cursor=next_cursor,
            )

    loaded_db = load_db_thread(user, lookup_id, agent_id=agent_id)
    if loaded_db is not None and (loaded_db[0] or loaded_db[1]):
        turns, events = split_store(loaded_db[0], loaded_db[1], stamp_seq=False)
        page_turns, page_events, has_more, next_cursor = paginate_thread(
            turns, events, limit=limit, before=before
        )
        return ThreadLoad(
            record=record,
            turns=page_turns,
            events=page_events,
            db_id=db_id,
            from_json=False,
            has_more=has_more,
            next_cursor=next_cursor,
        )

    if record is not None and agent_id == "remote_harness":
        from swarm.core.native_session_history import clear_revision

        if clear_revision(user, lookup_id):
            record = None

    if record is not None:
        turns, events = split_store(
            record.get("messages") or [],
            record.get("ui_events") or [],
        )
        if turns or events:
            try:
                mirror_json_record_to_django(
                    user_key,
                    agent_id,
                    {**record, "conversation_id": db_id or record.get("conversation_id") or ""},
                    user=user,
                )
            except Exception:
                logger.exception("Failed to migrate chat JSON into Django for %s/%s", user_key, agent_id)
        page_turns, page_events, has_more, next_cursor = paginate_thread(
            turns, events, limit=limit, before=before
        )
        return ThreadLoad(
            record=record,
            turns=page_turns,
            events=page_events,
            db_id=db_id,
            from_json=True,
            has_more=has_more,
            next_cursor=next_cursor,
        )

    page_turns, page_events, has_more, next_cursor = paginate_thread(
        [], [], limit=limit, before=before
    )
    return ThreadLoad(
        record=None,
        turns=page_turns,
        events=page_events,
        db_id=db_id,
        from_json=False,
        has_more=has_more,
        next_cursor=next_cursor,
    )
