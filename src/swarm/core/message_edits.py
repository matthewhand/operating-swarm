"""Atomic, owner-scoped transcript corrections and answer provenance."""
from django.db import transaction
from django.utils.timezone import now

from swarm.core.chat_db import _thread_turns
from swarm.core.reply_threads import by_identity, clean_link, row_link
from swarm.models import ChatConversation


def _conversation(user, cid, seat):
    return ChatConversation.objects.filter(
        pk=cid, student_id=user.pk, agent_id=seat, room__isnull=True,
        trashed_at__isnull=True, purged_at__isnull=True,
    )


@transaction.atomic
def edit_saved_message(user, cid, seat, source, index, content):
    """Edit one exact row and report whether an actual CLI binding was cleared."""
    chat = _conversation(user, cid, seat).select_for_update().first()
    if chat is None:
        raise LookupError
    rows = list(chat.chat_messages.select_for_update().order_by("timestamp", "id"))
    if rows and all(type((row.extra or {}).get("seq")) is int for row in rows):
        rows.sort(key=lambda row: row.extra["seq"])
    identity = clean_link(source.get("reply_link")).get("id")
    row = by_identity(rows).get(identity) if identity else (rows[index] if 0 <= index < len(rows) else None)
    if row is None or row.sender not in ("user", "assistant"):
        raise LookupError
    if row.content != source.get("content") or row.sender != source.get("role"):
        raise ValueError("This message changed. Reload before editing it.")
    if row.content == content:
        return False
    if any(
        isinstance(event, dict) and event.get("kind") == "provider_switch"
        for event in chat.ui_events or []
    ):
        raise ValueError("Editing a provider-switched transcript is unavailable. Its native history was kept.")
    extra = dict(row.extra or {})
    history = list(extra.get("edit_history") or [])
    history.append({"content": row.content, "changed_at": now().isoformat()})
    row.content = content
    row.extra = {**extra, "edited": True, "edit_history": history}
    row.save(update_fields=["content", "extra"])
    if row.sender == "user":
        _mark_answers(rows, row)
    cli_reset = _reset_native_session(user, cid, seat)
    chat.save(update_fields=["updated_at"])
    return cli_reset


def _mark_answers(rows, prompt):
    prompt_link = row_link(prompt)
    prompt_id = prompt_link["id"]
    follows_prompt = False
    for candidate in rows:
        if candidate.pk == prompt.pk:
            follows_prompt = True
            continue
        link = row_link(candidate)
        if candidate.sender == "user" and not link.get("parent"):
            follows_prompt = False
        extra = dict(candidate.extra or {})
        if candidate.sender != "assistant" or extra.get("tool_calls"):
            continue
        bound_prompt = extra.get("answer_prompt") or link.get("parent")
        if bound_prompt != prompt_id and (bound_prompt or not follows_prompt or prompt_link.get("parent")):
            continue
        if not extra.get("stale_after_edit"):
            candidate.extra = {**extra, "stale_after_edit": True}
            candidate.save(update_fields=["extra"])


def edited_transcript_address(consumer):
    """Find the authenticated address before entering the database worker."""
    from django.contrib.auth import get_user_model

    current = consumer._current_turn()
    cid = getattr(consumer, "conversation_id", "")
    seat = current.agent_id if current is not None else getattr(consumer, "active_agent", "")
    if not cid or not seat or not isinstance(getattr(consumer, "user", None), get_user_model()):
        return None
    return consumer.user, cid, seat


def refresh_edited_transcript(user, cid, seat):
    """Read canonical content before a send if another tab made an edit."""
    chat = _conversation(user, cid, seat).filter(chat_messages__extra__has_key="edit_history").first()
    if chat is None:
        return None
    return _thread_turns(chat), list(chat.ui_events or [])


def publish_edit(user, cid, seat):
    """Refresh derived state without scheduling a model-generated title."""
    from swarm.consumers import IN_MEMORY_CONVERSATIONS, IN_MEMORY_UI_EVENTS, _conversation_cache_key
    from swarm.core.chat_repository import refresh_cache

    chat = _conversation(user, cid, seat).first()
    if chat is None:
        raise LookupError
    turns, events = _thread_turns(chat), list(chat.ui_events or [])
    refresh_cache(user, seat, cid, turns, events)
    key = _conversation_cache_key(user, cid)
    IN_MEMORY_CONVERSATIONS[key] = turns
    IN_MEMORY_UI_EVENTS[key] = events
    return turns, events


def _reset_native_session(user, cid, seat):
    """Invalidate the edited CLI conversation's actual reusable binding."""
    from swarm.core.agent_kind import classify_agent_kind, resolve_chat_blueprint_id
    from swarm.core.chat_store import normalize_cli_sessions, user_key_for
    from swarm.core.cli_catalog import cli_from_rail_id
    from swarm.core.cli_sessions import _load_thread_record, clear_cli_session

    if classify_agent_kind(seat) != "cli" and resolve_chat_blueprint_id(seat) != "cli_agent":
        return False
    owner = user_key_for(user)
    record = _load_thread_record(owner, seat, cid, "", None)
    if record.get("conversation_id") != cid:
        return False
    stored = normalize_cli_sessions(record.get("cli_sessions"))
    cli = record.get("active_cli") or cli_from_rail_id(seat)
    if not cli and len(stored) == 1:
        cli = next(iter(stored))
    if not cli and stored:
        raise ValueError("Choose an exact native session before editing this conversation.")
    if cli not in stored:
        return False
    clear_cli_session(owner, seat, cli, conversation_id=cid)
    return True
