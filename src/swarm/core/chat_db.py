"""Django helpers for canonical chat rows.

``ChatRepository`` is the write path. These helpers load and replace rows.
``chat_store`` JSON is a derived cache/export, not a second message store.
Attachment bytes stay on disk. Load never writes JSON from Django.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from django.utils.dateparse import parse_datetime

from swarm.core.agent_question import AGENT_QUESTION_ROLE, question_payload_from_row
from swarm.core.chat_cache_usage import CACHE_USAGE_KEY, cache_observation
from swarm.core.external_task import external_task_receipt
from swarm.core.team_run_receipt import team_run_receipt
from swarm.core.speaker_attribution import (
    PRESENTER_KEY,
    PRODUCER_KEY,
    normalize_id,
    presenter_from_turn,
    producer_from_turn,
)

logger = logging.getLogger(__name__)

_TURN_EXTRA_KEYS = (
    "cli_provenance",
    "native_prefix",
    "ts",
    "received_at",
    "rail_time_unknown",
    "edited",
    "answer_prompt",
    "role_pipeline_turn_id",
    "role_pipeline_main_producer",
    "stale_after_edit",
    "seq",
    "kind",
    "from_conversation_id",
    "fatal_config_error",
    "dispatch_failed",
    "name",
    "tool_calls",
    "tool_call_id",
    "reactions",
    "reaction_only",
    "config_target",
    # ``attachments`` is a list of ChatAttachment ids carried on the
    # turn. It was missing from this allowlist *and* from
    # ``chat_store._normalize_messages``, so the websocket's
    # ``attachments=[aid]`` was dropped twice on the way to disk and the
    # message -> attachment link did not survive a restart. The bytes were
    # always safe on disk; only the link was lost.
    "attachments",
    # ``question`` is the payload of an ``agent_question`` turn — what the
    # agent asked, the options it offered, and the decline label. It is
    # missing from all three whitelists it crosses unless each one carries
    # it, and it is validated by the shared normalizer rather than by a
    # fixed-key copy, so the Django row and the HTTP projection cannot
    # disagree about what the agent asked.
    "question",
    # Persona identity and avatar accessories snapshots (REQ-156).
    # Preserves historical appearances across preferences edits.
    "persona",
    "accessories",
    # Delegated subtask action (as_tool) data card.
    "as_tool",
    # ``external_task`` is the canonical projection of an EXTERNAL task receipt
    # (Paperclip and any future ``tasks=True`` harness): the correlated
    # upstream identity, the status at the time of the receipt, and whether
    # upstream created the task or replayed an existing one. It is a receipt,
    # not a reply — nothing here holds assistant text, because a task with an
    # id and a lifecycle has no transcript to copy.
    "external_task",
    "team_run",
)


def is_retired(chat) -> bool:
    """True when this conversation must never be read or written again.

    Two states, one predicate, so no caller can honour one and forget the
    other:

    * ``trashed_at`` — soft delete; ``restore_agent`` can bring it back.
    * ``purged_at``  — hard delete (``empty_trash``). The id is
      retired forever. This has to be a durable row, not an absence: an
      absent row is exactly what the one-way JSON import reads as
      "never existed", which resurrected permanently deleted content.
    """
    if chat is None:
        return False
    return (
        getattr(chat, "trashed_at", None) is not None
        or getattr(chat, "purged_at", None) is not None
    )


def user_from_key(user_key: str):
    """Resolve ``u<pk>`` to a Django user. Unknown keys (webhook, tests) miss."""
    text = (user_key or "").strip()
    if len(text) < 2 or text[0] not in "uU" or not text[1:].isdigit():
        return None
    try:
        from django.contrib.auth import get_user_model

        return get_user_model().objects.filter(pk=int(text[1:])).first()
    except Exception:
        return None


_VALID_PERSONA_HATS = {"top_hat", "baseball_cap", "sunhat"}


def normalize_persona_accessories(raw: Any) -> dict[str, Any] | None:
    """Normalize and validate persona avatar accessories metadata."""
    if not isinstance(raw, dict):
        return None
    out: dict[str, Any] = {}
    hat = raw.get("hat")
    if isinstance(hat, str):
        norm_hat = hat.strip().lower().replace("-", "_")
        if norm_hat in _VALID_PERSONA_HATS:
            out["hat"] = norm_hat
        elif norm_hat == "tophat":
            out["hat"] = "top_hat"
        elif norm_hat in ("baseballcap", "cap"):
            out["hat"] = "baseball_cap"
        elif norm_hat in ("ribbon_hat", "ribbon_sunhat", "ribbon"):
            out["hat"] = "sunhat"
    if raw.get("glasses") is True or raw.get("glasses") == "true" or raw.get("eyewear") == "glasses":
        out["glasses"] = True
    elif raw.get("glasses") is False or raw.get("glasses") == "false":
        out["glasses"] = False
    if raw.get("monocle") is True or raw.get("monocle") == "true" or raw.get("eyewear") == "monocle":
        out["monocle"] = True
    elif raw.get("monocle") is False or raw.get("monocle") == "false":
        out["monocle"] = False
    return out if out else None


def extra_from_turn(item: dict[str, Any] | None) -> dict[str, Any]:
    """Project persistable restore metadata off one turn."""
    if not isinstance(item, dict):
        return {}
    from swarm.core.transcript_roles import tool_metadata_from_turn

    extra: dict[str, Any] = tool_metadata_from_turn(item)
    if item.get("native_prefix") is True:
        extra["native_prefix"] = True
    ts = item.get("ts") or item.get("timestamp")
    if isinstance(ts, str) and ts.strip():
        extra["ts"] = ts.strip()
    received_at = item.get("received_at")
    if isinstance(received_at, str) and received_at.strip():
        extra["received_at"] = received_at.strip()
    if item.get("rail_time_unknown") is True:
        extra["rail_time_unknown"] = True
    if item.get("edited") is True:
        extra["edited"] = True
    seq = item.get("seq")
    if isinstance(seq, int) and not isinstance(seq, bool):
        extra["seq"] = seq
    kind = item.get("kind")
    if isinstance(kind, str) and kind:
        extra["kind"] = kind
    from_cid = item.get("from_conversation_id")
    if isinstance(from_cid, str) and from_cid:
        extra["from_conversation_id"] = from_cid
    if item.get("dispatch_failed") is True:
        extra["dispatch_failed"] = True
    if item.get("fatal_config_error") is True:
        extra["fatal_config_error"] = True
    name = item.get("name")
    if isinstance(name, str) and name.strip():
        extra["name"] = name.strip()
    target = item.get("config_target")
    if isinstance(target, dict):
        section = target.get("section")
        if isinstance(section, str) and section.strip():
            extra["config_target"] = {"section": section.strip()}
    # Django wins on reload. Without these keys a reaction-only
    # turn comes back as an empty assistant bubble. The flag is written only
    # when a palette emoji survived, so an off-palette reaction cannot be
    # persisted as a reaction-only shell that reloads with no pill.
    from swarm.core.message_reactions import normalize_reactions

    reactions = normalize_reactions(item.get("reactions"))
    if reactions:
        extra["reactions"] = reactions
    if item.get("reaction_only") is True and reactions:
        extra["reaction_only"] = True
    # the WRITE-side allowlist. ``_TURN_EXTRA_KEYS`` above is the read
    # side and ``chat_store._normalize_messages`` is the cache side; a key has
    # to be carried by all three or it silently vanishes. ``attachments`` was
    # missing from all of them, so an uploaded file's link to its message did
    # not survive a restart (the bytes were never at risk — those stay on
    # disk). Ids are echoed back verbatim; nothing here resolves them, so this
    # is not an authorisation surface.
    attachments = item.get("attachments")
    if isinstance(attachments, list):
        ids = [str(aid).strip() for aid in attachments if isinstance(aid, (str, int))]
        ids = [aid for aid in ids if aid][:64]
        if ids:
            extra["attachments"] = ids
    # Only on the row that is actually a prompt: attaching this to an
    # ordinary turn would put a permission decision on a message that has
    # nothing to do with one.
    if str(item.get("role") or "") == AGENT_QUESTION_ROLE:
        question = question_payload_from_row(item.get("question"))
        if question is not None:
            extra["question"] = question
    persona = item.get("persona")
    if isinstance(persona, str) and persona.strip():
        extra["persona"] = persona.strip()
        accessories = normalize_persona_accessories(item.get("accessories") or item.get("persona_accessories"))
        if accessories is not None:
            extra["accessories"] = accessories
    as_tool = item.get("as_tool") or item.get("asTool")
    if isinstance(as_tool, dict):
        extra["as_tool"] = as_tool
    team_run = team_run_receipt(item)
    if team_run is not None:
        extra["team_run"] = team_run
    receipt = external_task_receipt(item.get("external_task"))
    if receipt is not None:
        extra["external_task"] = receipt
    # ``produced_by`` is deliberately NOT copied here. It is a column, not
    # restore metadata: two storage homes for one fact is two facts the next
    # writer has to keep in step, and a row whose column and ``extra`` disagree
    # has no defined producer. The write side reads the turn and puts it on the
    # column; the read side below puts it back on the turn.
    from swarm.core.transcript_roles import cli_provenance

    provenance = cli_provenance(item.get("cli_provenance"))
    if provenance and item.get("role") == "assistant":
        extra["cli_provenance"] = provenance
    if item.get("role") == "assistant":
        observation = cache_observation(item.get(CACHE_USAGE_KEY))
        if observation is not None:
            extra[CACHE_USAGE_KEY] = observation
    from swarm.core.reply_threads import project

    project(item, extra)
    if item.get("answer_prompt"):
        extra["answer_prompt"] = item["answer_prompt"]
    if item.get("role")=="assistant":
        from swarm.core.role_provenance import project_provenance
        project_provenance(item,extra)

    return extra


def turn_timestamp_or_none(item: dict[str, Any] | None) -> datetime | None:
    """The turn's own ``ts`` as an aware datetime, or None when it carries none.

    :func:`timestamp_for_turn` falls back to *now*, which is right for a row
    that is being created and wrong for identity: a turn with no ``ts`` must
    not be given the current time just so it can be compared against a stored
    one.
    """
    if not isinstance(item, dict):
        return None
    raw = item.get("ts") or item.get("timestamp")
    if not isinstance(raw, str) or not raw.strip():
        return None
    parsed = parse_datetime(raw.strip())
    if parsed is None:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def timestamp_for_turn(item: dict[str, Any] | None, *, fallback: datetime | None = None) -> datetime:
    """Prefer the stored ``ts`` so replace-all keeps chronological order."""
    return turn_timestamp_or_none(item) or fallback or datetime.now(timezone.utc)


def turn_from_row(row) -> dict[str, Any]:
    """Rebuild one public/store turn from a ``ChatMessage`` row."""
    item: dict[str, Any] = {
        "role": getattr(row, "sender", None) or "user",
        "content": getattr(row, "content", None) or "",
    }
    extra = getattr(row, "extra", None)
    if isinstance(extra, dict):
        for key in _TURN_EXTRA_KEYS:
            if key not in extra:
                continue
            value = extra[key]
            if value in (None, "", False) and key != "seq":
                continue
            item[key] = value
        from swarm.core.decision_attention import ANSWER_KEY

        if item["role"] == "user" and isinstance(extra.get(ANSWER_KEY), dict):
            item[ANSWER_KEY] = extra[ANSWER_KEY]
        if item["role"] == "user" and item.get("edited") and not extra.get("edit_history"):
            item["_legacy_edited_prompt"] = True
        if item["role"] == "assistant":
            from swarm.core.decision_attention import decision_status

            if decision := decision_status(item["content"], extra):
                item["decision_status"] = {k: v for k, v in decision.items() if k != "submission"}
            observation = cache_observation(extra.get(CACHE_USAGE_KEY))
            if observation is not None:
                item[CACHE_USAGE_KEY] = observation
    # The producer comes off its column, and only when it holds one. An empty
    # column projects NO key, so a row nobody could attribute reads back as a
    # row with no producer rather than as a row whose producer is "" — which is
    # what keeps a downstream lookup from resolving "" and reporting the page's
    # seat as though the runtime had named it.
    producer = normalize_id(getattr(row, "produced_by", ""))
    if producer:
        item[PRODUCER_KEY] = producer
    # Same rule for the presenter, and independently: a row can name a producer
    # and no presenter (a handoff the runtime could not name) and the reverse.
    presenter = normalize_id(getattr(row, "speaker_agent_id", ""))
    if presenter:
        item[PRESENTER_KEY] = presenter
    if "ts" not in item:
        # Database insertion/order timestamps may have been synthesized for an
        # imported row with no source event time. Don't turn them into rail age.
        ts = getattr(row, "timestamp", None)
        if ts is not None:
            try:
                item["ts"] = ts.isoformat()
                item["rail_time_unknown"] = True
            except Exception:
                pass
    from swarm.core.message_reactions import normalize_reactions

    reactions = normalize_reactions(item.get("reactions"))
    if reactions:
        item["reactions"] = reactions
    else:
        item.pop("reactions", None)
    if item.get("reaction_only") is True and not reactions:
        item.pop("reaction_only", None)
    if item["role"] in {"user", "assistant"} and not item.get("tool_calls"):
        from swarm.core.reply_threads import mark_saved, row_link

        if link := row_link(row):
            item["reply_link"] = link
            mark_saved(item)
    return item


def conversation_agent_mismatch(chat, agent_id: str) -> bool:
    """True when a conversation belongs to a **different** agent than the caller.

    ``ChatConversation.agent_id`` is the durable record of which seat a thread
    belongs to. ``get_or_create_session`` writes it once, from the first writer,
    and nothing ever checked it again — so the chat endpoint, which takes
    ``agent`` and ``conversation_id`` from the *same request*, resolved one
    seat's conversation id for another seat without complaint:

    * the hydrate answered with the wrong seat's transcript, so the operator saw
      another agent's history under this seat (and, once the browser wrote its
      own view back under the stale id, that seat's real history was gone);
    * the append then put the new seat's turn into the old seat's canonical
      ``ChatMessage`` rows, which is unrecoverable.

    Under ``newChatPerTask`` every rail click mints a fresh id, so a stale id was
    always exactly one conversation behind and always named a real thread — the
    corruption had somewhere to land every time.

    The predicate is deliberately one-sided:

    * an **empty** recorded agent binds to nothing. Rows written before the
      column existed, or by a path with no seat context, stay writable; guessing
      there would refuse legitimate sends.
    * it compares the *seat*, which is what these call sites carry. A routed
      turn inside a conversation (CoS handoff, ``params.target``) names a
      different agent on purpose and still belongs in the same thread, so the
      socket's ``sync_transcript`` path is deliberately **not** gated on this.
    """
    if chat is None:
        return False
    recorded = str(getattr(chat, "agent_id", "") or "").strip()
    if not recorded:
        return False
    from swarm.core.chat_store import normalize_agent_id

    return recorded != normalize_agent_id(agent_id)


# Hard ceiling on one page of a thread. ``has_more`` already makes the client
# walk, so a larger page buys nothing, and letting a caller-supplied limit
# reach the query un-bounded would undo the point of bounding the read.
THREAD_PAGE_LIMIT_MAX = 1000


def _resolve_thread_conversation(
    user,
    conversation_id: str,
    *,
    strict: bool,
    agent_id: str,
    require_owner: bool = False,
):
    """The one place a conversation is fetched and cleared to be readable.

    ``None`` means "reads as missing" for every reason at once: no id, no
    row, somebody else's row, retired, or bound to another seat. Keeping the
    five in one function is what stops a new read path from quietly skipping
    one of them — an ownership or retirement check that a caller has to
    remember is a check that eventually is not remembered.
    """
    cid = (conversation_id or "").strip()
    if not cid or user is None:
        return None
    try:
        from swarm.models import ChatConversation

        chat = ChatConversation.objects.filter(conversation_id=cid).first()
    except Exception:
        if strict:
            raise
        logger.debug("chat_db load missed %s", cid, exc_info=True)
        return None
    if chat is None:
        return None
    owner_id = getattr(chat, "student_id", None)
    user_id = getattr(user, "pk", None)
    if require_owner and (user_id is None or owner_id != user_id):
        return None
    if owner_id is not None and user_id is not None and owner_id != user_id:
        return None
    if getattr(chat, "trashed_at", None) is not None or getattr(chat, "purged_at", None) is not None:
        return None
    if agent_id and conversation_agent_mismatch(chat, agent_id):
        logger.debug(
            "chat_db load refused %s for agent %s (bound to %s)",
            cid,
            agent_id,
            getattr(chat, "agent_id", ""),
        )
        return None
    return chat


def _thread_turns(chat) -> list[dict[str, Any]]:
    """Every turn of one conversation, ascending, in its canonical order."""
    turns = [turn_from_row(row) for row in chat.chat_messages.order_by("timestamp", "id")]
    if turns and all(_seq_value(item) is not None for item in turns):
        turns.sort(key=_seq_value)
    return turns


def _tool_completion_events(user, chat):
    events = [event for event in (chat.ui_events or []) if isinstance(event, dict)
              and event.get("kind") != "background_tool_completed"]
    from swarm.core.tool_job_store import project_completion_events
    return events + project_completion_events(user, chat)


def load_db_thread(
    user,
    conversation_id: str,
    *,
    strict: bool = False,
    agent_id: str = "",
    limit: Any = None,
    before: str | int | None = None,
    require_owner: bool = False,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]] | None:
    """Load turns + ui_events from Django. ``None`` when the conversation is missing.

    Always the whole thread. ``strict`` re-raises database errors so a metadata
    save can refuse to publish an empty snapshot — a bounded read that returned
    nothing for a non-empty conversation would make that save wipe metadata, so
    every caller that needs certainty keeps this entry point.

    ``agent_id`` binds the read to a seat. A conversation that belongs
    to a *different* agent reads as missing rather than as another seat's
    transcript, so a stale ``conversation_id`` cannot hydrate the wrong seat.

    ``limit`` / ``before`` page the read newest-first with the bound pushed
    down to the query instead of fetched-then-sliced. This signature cannot
    report ``has_more`` or the cursor, so a caller that needs them — which is
    every real paging caller — should use :func:`load_db_thread_page` directly.
    """
    if limit is None and before is None:
        chat = _resolve_thread_conversation(
            user, conversation_id, strict=strict, agent_id=agent_id, require_owner=require_owner
        )
        if chat is None:
            return None
        events = _tool_completion_events(user, chat)
        return _thread_turns(chat), events
    page = load_db_thread_page(
        user,
        conversation_id,
        limit=limit,
        before=before,
        strict=strict,
        agent_id=agent_id,
        require_owner=require_owner,
    )
    if page is None:
        return None
    return page.turns, page.events


@dataclass
class DbThreadPage:
    """One newest-first page of a conversation, plus the events that go with it.

    ``bounded`` says whether the ``ChatMessage`` read actually applied the
    page in SQL. ``False`` means the conversation has no single ``seq`` order
    to page on (see :func:`_thread_is_seq_ordered`), the read fell back to the
    full transcript, and the caller must run ``paginate_thread`` over it — which
    is the single definition of the page contract either way.
    """

    turns: list[dict[str, Any]]
    events: list[dict[str, Any]]
    has_more: bool = False
    next_cursor: str = ""
    bounded: bool = False


def _thread_page_limit(limit: Any) -> int | None:
    """A caller-supplied page size, or ``None`` for "everything".

    Parsed the way ``paginate_thread`` parses it, so the query bound and the
    Python slice can never disagree about what a request meant. A value that
    is not a positive integer means "no page" there and means it here, and
    the ceiling keeps an absurd value from turning the bound back into an
    unbounded read.
    """
    if limit is None:
        return None
    try:
        parsed = int(limit)
    except (TypeError, ValueError):
        return None
    if parsed <= 0:
        return None
    return min(parsed, THREAD_PAGE_LIMIT_MAX)


def _thread_before_seq(before: Any) -> int | None:
    """The exclusive ``seq`` cursor, or ``None`` for "from the newest"."""
    if before is None:
        return None
    try:
        return int(before)
    except (TypeError, ValueError):
        return None


def _thread_is_seq_ordered(qs) -> bool:
    """True when ``seq`` alone gives this conversation one total order.

    ``load_db_thread`` re-sorts by ``seq`` only when *every* row carries one,
    and otherwise keeps ``(timestamp, id)`` — two different orderings for the
    same conversation. Paging on the wrong one skips or repeats turns, and two
    rows sharing a ``seq`` make a ``seq < cursor`` bound silently drop one of
    them. Both shapes are real: rows written before ``seq`` was stamped, and a
    stale writer reusing a value. One aggregate answers both in a single pass
    — a narrow column read, not a row materialisation.

    A real ``seq`` column with a ``(conversation, seq)`` index removes the
    pass entirely; until then this is the cost of being correct.
    """
    from django.db.models import Count, Q

    stats = qs.aggregate(
        total=Count("id"),
        stamped=Count("id", filter=Q(extra__has_key="seq")),
        distinct=Count("extra__seq", distinct=True),
    )
    total = stats["total"] or 0
    if total == 0:
        return True
    return stats["stamped"] == total and stats["distinct"] == total


def _event_seq(item: Any, fallback: int) -> int:
    """Numeric ``seq`` on a stored event, or its list index when unstamped."""
    if isinstance(item, dict):
        value = item.get("seq")
        if isinstance(value, int) and not isinstance(value, bool):
            return value
    return fallback


def _window_events(
    events: list[dict[str, Any]], *, lo: int | None, hi: int | None
) -> list[dict[str, Any]]:
    """The half-open ``[lo, hi)`` slice of the event array that belongs to a page.

    Mirrors the window ``paginate_thread`` computes, and parity is pinned by
    ``tests/core/test_chat_db_thread_limit.py``, which runs both over the same
    input and compares element for element. It is spelled out here rather than
    shared because the bounded read cannot hand ``paginate_thread`` a full turn
    list to window against — that list is the thing it exists to avoid reading.
    """
    out: list[dict[str, Any]] = []
    for idx, event in enumerate(events):
        seq = _event_seq(event, idx)
        if hi is not None and seq >= hi:
            continue
        if lo is not None and seq < lo:
            continue
        out.append(event)
    return out


def load_db_thread_page(
    user,
    conversation_id: str,
    *,
    limit: Any = None,
    before: str | int | None = None,
    strict: bool = False,
    agent_id: str = "",
    require_owner: bool = False,
) -> DbThreadPage | None:
    """Newest-first page of one conversation, bounded in SQL. ``None`` when missing.

    The page contract is ``thread_load.paginate_thread``; this is the same
    answer with the ``ChatMessage`` read pushed down to the query instead of
    fetching every row, projecting it, and slicing the list. The rows fetched
    are therefore proportional to the page, which is the whole point: paging
    after a ``fetchall()`` costs the same and reads the same.

    The bound is applied on ``seq``, because that is the ordering the caller
    pages on and the ordering ``_thread_turns`` uses whenever the conversation
    has one. Newest-first with a ``LIMIT limit + 1`` (``+1`` is how "there is
    more" is detected without a second ``COUNT(*)``), re-reversed so the
    ascending contract everything downstream depends on still holds.

    Returns the full transcript with ``bounded=False`` — never a wrong page —
    when the conversation cannot be paged safely: no usable cursor, or rows
    that do not share one total ``seq`` order.
    """
    page_limit = _thread_page_limit(limit)
    before_seq = _thread_before_seq(before)
    chat = _resolve_thread_conversation(
        user, conversation_id, strict=strict, agent_id=agent_id, require_owner=require_owner
    )
    if chat is None:
        return None
    events = _tool_completion_events(user, chat)

    def unbounded() -> DbThreadPage:
        return DbThreadPage(_thread_turns(chat), events, False, "", False)

    if page_limit is None and before_seq is None:
        return unbounded()
    if not _thread_is_seq_ordered(chat.chat_messages.all()):
        return unbounded()
    qs = chat.chat_messages.all()
    if before_seq is not None:
        qs = qs.filter(extra__seq__lt=before_seq)
    if page_limit is None:
        rows = list(qs.order_by("extra__seq"))
        has_more = False
    else:
        rows = list(qs.order_by("-extra__seq")[: page_limit + 1])
        has_more = len(rows) > page_limit
        if has_more:
            rows = rows[:page_limit]
        rows.reverse()
    turns = [turn_from_row(row) for row in rows]
    if any(_seq_value(turn) is None for turn in turns):
        # The aggregate said this conversation is ordered; the rows disagree.
        # Believe the rows — a wrong page is worse than a slow one.
        return unbounded()
    lo = _seq_value(turns[0]) if has_more and turns else None
    next_cursor = str(lo) if lo is not None else ""
    return DbThreadPage(
        turns,
        _window_events(events, lo=lo, hi=before_seq),
        has_more,
        next_cursor,
        True,
    )


def conversation_is_trashed(user, conversation_id: str) -> bool:
    """True when the canonical row is in trash, or hard-deleted.

    Missing rows are not trashed — but a *purged* row is, and that is the
    whole point of the tombstone: the id exists precisely so this returns
    True and no write path treats the thread as new.
    """
    cid = (conversation_id or "").strip()
    if not cid or user is None:
        return False
    try:
        from swarm.models import ChatConversation

        chat = ChatConversation.objects.filter(conversation_id=cid).first()
    except Exception:
        logger.debug("chat_db trash check missed %s", cid, exc_info=True)
        return False
    if chat is None:
        return False
    owner_id = getattr(chat, "student_id", None)
    user_id = getattr(user, "pk", None)
    if owner_id is not None and user_id is not None and owner_id != user_id:
        return False
    return is_retired(chat)


def _seq_value(item: dict[str, Any]) -> int | None:
    seq = item.get("seq")
    if isinstance(seq, int) and not isinstance(seq, bool):
        return seq
    return None


def replace_db_thread(
    user,
    conversation_id: str,
    turns: list[dict[str, Any]] | None,
    *,
    agent_id: str = "",
    ui_events: list[dict[str, Any]] | None = None,
):
    """Idempotent Django replace of one thread (SoT write).

    Delete and insert run in one transaction so a failed insert cannot
    leave the thread empty. The conversation row is locked for the
    duration so two ``replace_db_thread`` callers cannot interleave
    delete and insert.

    ``get_or_create`` stays outside that block. A concurrent insert's
    ``IntegrityError`` aborts the surrounding PostgreSQL transaction,
    and Django cannot recover the row from inside it.
    """
    from django.db import transaction

    from swarm.core.agent_sessions import get_or_create_session
    from swarm.core.transcript_roles import is_ui_only_role
    from swarm.models import ChatConversation, ChatMessage

    cid = (conversation_id or "").strip()
    if not cid:
        raise ValueError("conversation_id is required")
    chat = get_or_create_session(user, cid, agent_id=agent_id)
    with transaction.atomic():
        chat = ChatConversation.objects.select_for_update().get(pk=chat.pk)
        from swarm.core.room_routing import conversation_has_room
        if conversation_has_room(chat.pk):
            raise PermissionError("Legacy transcript replacement cannot write a room.")
        if is_retired(chat):
            return chat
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
        ChatMessage.objects.filter(conversation=chat).delete()
        if rows:
            ChatMessage.objects.bulk_create(rows)
        if ui_events is not None:
            chat.ui_events = [event for event in ui_events if isinstance(event, dict)
                              and event.get("kind") != "background_tool_completed"]
            chat.save(update_fields=["ui_events", "updated_at"])
    return chat


def mirror_json_record_to_django(
    user_key: str,
    agent_id: str,
    record: dict[str, Any] | None,
    *,
    user=None,
) -> bool:
    """One-way JSON record → Django, **into an empty thread only**.

    This is the import half of "Django is canonical, ``chat_store`` JSON is a
    derived cache". ``replace_db_thread`` is a full delete-and-reinsert, so
    calling it on a thread that already has canonical rows turns a cache file
    into a write-back source: whoever wrote the file last wins, and a stale,
    short, or foreign-process file silently destroys live content.

    The guard is the contract the docstring above already claimed, now
    enforced in one place instead of only at the ``thread_load`` call site:

    * a retired thread (trashed or purged) is never imported into;
    * a thread that already has any turn or UI event is never imported into.

    Both are checked under the row lock, in the same transaction as the
    replace, so a concurrent canonical write cannot slip between the check and
    the delete-and-reinsert.

    That makes the import genuinely one-way and idempotent: it can populate a
    thread the database has never seen, and it can do that any number of
    times, but it can never shrink or overwrite one. Best-effort; never
    raises to the JSON path.
    """
    if not isinstance(record, dict):
        return False
    owner = user if user is not None else user_from_key(user_key)
    if owner is None:
        return False
    cid = str(record.get("conversation_id") or "").strip()
    if not cid:
        try:
            from swarm.core.chat_store import conversation_id_for

            cid = conversation_id_for(owner, agent_id)
        except Exception:
            cid = ""
    if not cid:
        return False
    if conversation_is_trashed(owner, cid):
        logger.debug("chat_db import refused: %s is retired", cid)
        return False
    # The emptiness check and the replace run in ONE transaction, holding the
    # row lock across both. Checking first and replacing second would leave a
    # window in which a concurrent canonical write commits, and
    # ``replace_db_thread`` then deletes it — a TOCTOU race that only opens
    # under load, which is the hardest kind to reproduce and the worst kind to
    # ship. ``get_or_create`` stays outside the block (see
    # ``replace_db_thread``): a concurrent insert's ``IntegrityError`` aborts the
    # surrounding transaction and Django cannot recover from inside it.
    from django.db import transaction

    from swarm.core.agent_sessions import get_or_create_session
    from swarm.models import ChatConversation

    chat = get_or_create_session(owner, cid, agent_id=agent_id)
    try:
        with transaction.atomic():
            chat = ChatConversation.objects.select_for_update().get(pk=chat.pk)
            if is_retired(chat):
                logger.debug("chat_db import refused: %s retired under lock", cid)
                return False
            # An interrupted clear can leave an older JSON file in place.
            # Empty rows with a clear marker are already authoritative.
            if (chat.context_meta or {}).get("native_history_cleared"):
                return False
            if chat.chat_messages.exists() or (
                isinstance(chat.ui_events, list) and chat.ui_events
            ):
                logger.debug(
                    "chat_db import refused: %s already has canonical rows (#1722)",
                    cid,
                )
                return False
            replace_db_thread(
                owner,
                cid,
                list(record.get("messages") or []),
                agent_id=agent_id or str(record.get("agent_id") or ""),
                ui_events=list(record.get("ui_events") or []),
            )
        return True
    except PermissionError:
        logger.info("chat_db mirror refused %s for %s", cid, user_key)
        return False
    except Exception:
        logger.debug("chat_db mirror failed %s/%s", user_key, agent_id, exc_info=True)
        return False


def django_transcript_record(
    user_key: str,
    agent_id: str,
    *,
    conversation_id: str = "",
    session_id: str = "",
) -> dict[str, Any] | None:
    """Django transcript shaped like a chat_store record, or None.

    Used when the JSON file is missing. File-only :func:`chat_store.load`
    stays the retention/archive signal — this helper is for mutators that
    would otherwise append onto an empty snapshot and replace the SoT.
    """
    owner = user_from_key(user_key)
    if owner is None:
        return None
    cid = (conversation_id or "").strip() or (session_id or "").strip()
    if not cid:
        try:
            from swarm.core.chat_store import conversation_id_for

            cid = conversation_id_for(owner, agent_id)
        except Exception:
            return None
    loaded = load_db_thread(owner, cid, strict=True)
    if not loaded or not (loaded[0] or loaded[1]):
        return None
    turns, events = loaded
    return {
        "agent_id": agent_id,
        "user_key": user_key,
        "conversation_id": cid,
        "session_id": (session_id or "").strip(),
        "messages": turns,
        "ui_events": events,
        "cli_sessions": {},
        "cli_hop": None,
        "active_cli": "",
    }
