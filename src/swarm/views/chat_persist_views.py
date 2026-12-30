"""SPA chat thread restore + Settings-only retention actions.

``GET /chat/thread/`` hydrates an agent thread after reload / agent switch.
Load order is Django first, then one-way JSON migrate — same helper as WS
``fetch_conversation`` (``swarm.core.thread_load``).
``POST /chat/compact/`` summarises a span (REQ-37). Retention (archive,
restore, empty trash) is on the SPA Settings Retention pane and the
Django ``/settings/`` operator dump.
"""

from __future__ import annotations

import json
import logging
from datetime import datetime, timezone

from django.http import HttpResponse, JsonResponse
from django.utils.http import content_disposition_header
from django.views.decorators.cache import never_cache
from django.views.decorators.csrf import ensure_csrf_cookie
from django.views.decorators.http import require_http_methods

from swarm.auth import session_json_required
from swarm.core import chat_attachments, chat_store
from swarm.core.agent_kind import can_edit_agent_messages, classify_agent_kind
from swarm.core.chat_compact import (
    CompactError,
    compact_backlog,
    list_summaries,
    summary_to_dict,
)
from swarm.core.thread_load import load_thread
from swarm.core.thread_load import public_messages as _public_messages
from swarm.models import ConversationSummary


def _conversation_owned_by_other(user, conversation_id: str) -> bool:
    """True when *conversation_id* belongs to a different Django user."""
    cid = (conversation_id or "").strip()
    if not cid:
        return False
    from swarm.models import ChatConversation

    rows = list(
        ChatConversation.objects.filter(conversation_id=cid)
        .values_list("student_id", flat=True)[:1]
    )
    if not rows:
        return False
    owner_id = rows[0]
    # A row with no owner is not this caller. Treating NULL like "missing"
    # let a later get_or_create_session claim the transcript.
    if owner_id is None:
        return True
    if not getattr(user, "is_authenticated", False):
        return True
    user_id = getattr(user, "id", None)
    return user_id is None or owner_id != user_id


def _usage_payload(*, user, agent: str, conversation_id: str, turns=None, model_id: str | None = None):
    """read-only usage snapshot. Failures stay off the main action path."""
    from swarm.core.context_usage import usage_snapshot

    cid = (conversation_id or "").strip()
    agent_id = chat_store.normalize_agent_id(agent)
    if _conversation_owned_by_other(user, cid):
        return usage_snapshot(
            conversation_id="",
            agent_id=agent_id,
            turns=[],
            model_id=model_id,
        )
    rows = turns
    if rows is None:
        loaded = load_thread(
            user,
            agent_id,
            requested_cid=cid,
            session_id=cid,
            default_cid=cid,
            fresh_task=False,
        )
        rows = loaded.turns
    return usage_snapshot(
        conversation_id=cid,
        agent_id=agent_id,
        turns=rows,
        model_id=model_id,
    )


logger = logging.getLogger(__name__)

_ALLOWED_ACTIONS = frozenset({"archive", "archive_all", "restore", "empty_trash"})


def _user_key(user) -> str:
    return chat_store.user_key_for(user)


def _json_body(request) -> dict | None:
    content_type = request.content_type or ""
    if content_type == "application/json":
        try:
            payload = json.loads(request.body)
        except (UnicodeDecodeError, json.JSONDecodeError):
            return None
        return payload if isinstance(payload, dict) else None
    if content_type in {"application/x-www-form-urlencoded", "multipart/form-data"}:
        return {}
    return None if request.body else {}


def _summaries_for(*conversation_ids: str) -> tuple[str, list[dict]]:
    """Return ``(conversation_id, summaries)`` for the first id that has rows."""
    seen: list[str] = []
    for cid in conversation_ids:
        text = (cid or "").strip()
        if not text or text in seen:
            continue
        seen.append(text)
        rows = [summary_to_dict(row) for row in list_summaries(text)]
        if rows:
            return text, rows
    return (seen[0] if seen else ""), []


def _thread_payload_messages(turns, events) -> list[dict]:
    from swarm.core.transcript_roles import reconstruct_display

    return _public_messages(reconstruct_display(turns, events))


def _sync_django_and_memory(
    user,
    messages,
    conversation_ids: list[str],
    *,
    agent_id: str = "",
    ui_events: list | None = None,
) -> None:
    from swarm.consumers import IN_MEMORY_CONVERSATIONS, _conversation_cache_key
    from swarm.core.agent_sessions import get_or_create_session, touch_session

    seen: set[str] = set()
    for cid in conversation_ids:
        if not cid or cid in seen:
            continue
        seen.add(cid)
        try:
            chat = get_or_create_session(user, cid, agent_id=agent_id)
        except PermissionError:
            continue
        # Canonical rows are written by ChatRepository before this memory sync.
        mem_rows: list[dict] = []
        for item in messages:
            row = {
                "role": item.get("role", "user"),
                "content": item.get("content", ""),
            }
            ts = item.get("ts") or item.get("timestamp")
            if isinstance(ts, str) and ts:
                row["ts"] = ts
            if item.get("edited"):
                row["edited"] = True
            if item.get("fatal_config_error") is True:
                row["fatal_config_error"] = True
            mem_rows.append(row)
        IN_MEMORY_CONVERSATIONS[_conversation_cache_key(user, cid)] = mem_rows
        try:
            touch_session(chat, messages, agent_id=agent_id)
        except Exception:
            logger.exception("Failed to touch Django session %s", cid)
        # background semantic retitle when the title is still raw.
        from swarm.core.agent_sessions import schedule_session_retitle
        schedule_session_retitle(chat, messages=messages)


@session_json_required
@ensure_csrf_cookie
@never_cache
@require_http_methods(["GET", "POST", "PATCH"])
def chat_thread(request):
    """Hydrate (GET), append (POST), or edit (PATCH) the persisted transcript for one agent."""
    from swarm.core.agent_settings import is_new_chat_per_task
    from swarm.core.session_policy import list_active_task_sessions, resolve_on_mode_conversation

    body = {}
    if request.method in ("PATCH", "POST"):
        body = _json_body(request)
        if body is None:
            return JsonResponse({"error": "Expected a JSON object."}, status=400)

    if (body_cid := body.get("conversation_id")) is not None and not isinstance(body_cid, str):
        return JsonResponse({"error": "conversation_id must be a string."}, status=400)

    agent_raw = request.GET.get("agent")
    agent = chat_store.normalize_agent_id(agent_raw)
    if agent_raw and str(agent_raw).startswith(("remote:", "remote-")):
        # Remote rail seats ('remote:<kind>' from hydrate, 'remote-<kind>' from
        # SPA status appends) persist their transcripts under the remote_harness
        # blueprint agent — the id the chat websocket send frame uses — not the
        # rail id. Map here so GET hydrate / POST append land on the same thread
        # file the websocket reads and writes.
        agent = "remote_harness"
    user_key = _user_key(request.user)
    default_cid = chat_store.conversation_id_for(request.user, agent)
    conversation_id = default_cid
    requested_cid = (request.GET.get("conversation_id") or "").strip()
    if body_cid is not None:
        requested_cid = body_cid.strip() or requested_cid
    # Old one-agent hydrate/append/edit code has no member selector. The owner
    # gets an explicit refusal rather than a derived JSON cache written into
    # the shared timeline. Anyone else gets the ordinary missing-thread path:
    # naming the room would tell them an id they do not own is a live room.
    # The derived default id is not a request for that room. When a room was
    # bound to it, open the same single-seat stand-in the session list uses.
    from swarm.models import ChatConversation
    if not requested_cid and ChatConversation.objects.filter(
        conversation_id=default_cid, student=request.user, room__isnull=False,
    ).exists():
        from swarm.core.agent_sessions import ensure_default_session, existing_default_session

        resolve_default = existing_default_session if request.method == "GET" else ensure_default_session
        seat = resolve_default(request.user, agent)
        if seat is None:
            return JsonResponse({"error": "room_route_required"}, status=409)
        default_cid = seat.conversation_id
        conversation_id = default_cid
    probe = requested_cid or default_cid
    if agent == "remote_harness" and probe:
        from swarm.core.native_session_history import NativeHistoryUnavailable, check_cached_native_access

        try:
            check_cached_native_access(request.user, agent_raw, probe)
        except NativeHistoryUnavailable as exc:
            if str(exc) == "private_native":
                return JsonResponse({"error": "private_native_history",
                                     "detail": "Sign in as owner to read provider history."}, status=403)
            return JsonResponse({"error": "native_instance_mismatch",
                                 "detail": "Reopen the conversation from its original provider instance."}, status=409)
    if probe and ChatConversation.objects.filter(
        conversation_id=probe, student=request.user, room__isnull=False,
    ).exists():
        return JsonResponse({"error": "room_route_required"}, status=409)
    fresh_task = is_new_chat_per_task(agent)
    # REQ-171C-4 / C-H7: mint or refuse reuse before loading the old Django row.
    minted = resolve_on_mode_conversation(
        request.user, agent, requested_cid, persist=request.method != "GET",
    )
    session_id = ""
    session_missing = False
    if minted is not None:
        conversation_id = minted.conversation_id
        session_id = minted.conversation_id
        requested_for_load = conversation_id
    else:
        if requested_cid and requested_cid != default_cid:
            session_id = requested_cid
        requested_for_load = requested_cid

    flush_requested = request.GET.get("flush") in ("1", "true") or request.GET.get("force") in ("1", "true")
    if flush_requested:
        from swarm.consumers import IN_MEMORY_CONVERSATIONS, IN_MEMORY_UI_EVENTS, _conversation_cache_key

        for cid in {requested_cid, requested_for_load, default_cid, session_id}:
            if cid:
                ck = _conversation_cache_key(request.user, cid)
                IN_MEMORY_CONVERSATIONS.pop(ck, None)
                IN_MEMORY_UI_EVENTS.pop(ck, None)

    # newest-first hydration paging. Only GET honours ?limit/?before;
    # append/edit (POST/PATCH) always load the full thread so a bounded page
    # can never drop older turns from the persisted transcript.
    page_limit = None
    page_before = None
    if request.method == "GET":
        raw_limit = (request.GET.get("limit") or "").strip()
        if raw_limit:
            try:
                parsed_limit = int(raw_limit)
            except (TypeError, ValueError):
                parsed_limit = 0
            if parsed_limit > 0:
                page_limit = parsed_limit
        raw_before = (request.GET.get("before") or "").strip()
        if raw_before:
            page_before = raw_before

    # Django first, one-way JSON migrate — same order as WS fetch_conversation.
    loaded = load_thread(
        request.user,
        agent,
        requested_cid=requested_for_load,
        session_id=session_id,
        default_cid=default_cid,
        fresh_task=fresh_task,
        limit=page_limit,
        before=page_before,
    )
    record = loaded.record
    turns, events = list(loaded.turns), list(loaded.events)
    foreign_requested = bool(
        requested_cid and _conversation_owned_by_other(request.user, requested_cid)
    )
    if foreign_requested:
        turns, events = [], []
        session_missing = True

    is_herdr = bool(
        (agent_raw and str(agent_raw).startswith(("remote:herdr", "remote-herdr")))
        or (requested_cid and requested_cid.startswith("remote-herdr"))
    )
    if not foreign_requested and is_herdr:
        from swarm.core.remotes import (
            read_herdr_recent,
            read_herdr_recent_raw,
            sanitize_herdr_response,
        )

        target = ""
        if requested_cid and requested_cid.startswith("remote-herdr-"):
            target = requested_cid[len("remote-herdr-") :]
        elif session_id and not session_id.startswith("remote-herdr"):
            target = session_id

        if target:
            recent = read_herdr_recent(target)
            raw_recent = read_herdr_recent_raw(target) or recent
            if recent:
                if not turns:
                    turns = [
                        {
                            "role": "assistant",
                            "content": recent,
                            "raw_response": raw_recent,
                            "ts": datetime.now(timezone.utc).isoformat(),
                            "rail_time_unknown": True,
                        }
                    ]
                elif flush_requested and turns and turns[-1].get("content") != recent:
                    turns.append(
                        {
                            "role": "assistant",
                            "content": recent,
                            "raw_response": raw_recent,
                            "ts": datetime.now(timezone.utc).isoformat(),
                            "rail_time_unknown": True,
                        }
                    )
        for item in turns:
            if isinstance(item, dict) and "content" in item and isinstance(item["content"], str):
                if not item.get("raw_response"):
                    item["raw_response"] = item["content"]
                item["content"] = sanitize_herdr_response(item["content"])
    if (
        request.method == "GET" and not foreign_requested
        and not turns and not page_before and minted is None
        and requested_cid and str(agent_raw).startswith(("remote:", "remote-"))
    ):
        from swarm.core.native_session_history import NativeHistoryUnavailable, native_session_history

        try:
            turns = native_session_history(request.user, str(agent_raw), requested_cid, page_limit)
        except NativeHistoryUnavailable as exc:
            kind = str(exc)
            if kind == "private_native":
                return JsonResponse({"error":"private_native_history","detail":"Sign in as owner to read provider history."},status=403)
            if kind not in {"openmuse","trueforge"}:
                raise
            title = "OpenMuse" if kind == "openmuse" else "TrueForge"
            return JsonResponse({
                "error": f"{kind}_history_unavailable",
                "detail": f"History could not be loaded. Retry or open the session in {title}.",
            }, status=502)
    if (
        minted is None
        and requested_cid
        and record is None
        and not turns
        and requested_cid.startswith(("cli-", "sess-", "task-"))
    ):
        # Select-minted / on-mode ids — honest miss, no swap.
        session_missing = True
        turns, events = [], []
    if minted is None and requested_cid:
        conversation_id = requested_cid
    elif minted is None and record and record.get("conversation_id") and not fresh_task:
        conversation_id = record["conversation_id"]
    if foreign_requested:
        session_missing = True
        turns, events = [], []
    # REQ-105: never fall back to another conversation's compact tree.
    if foreign_requested:
        summaries = []
    elif minted is not None:
        summaries = [summary_to_dict(row) for row in list_summaries(conversation_id)]
    elif requested_cid:
        summaries = [summary_to_dict(row) for row in list_summaries(requested_cid)]
    else:
        conversation_id, summaries = _summaries_for(
            (record or {}).get("conversation_id") if record else "",
            conversation_id,
        )
    if not conversation_id:
        conversation_id = requested_cid or (record or {}).get("conversation_id") or default_cid
    sessions = list_active_task_sessions(user_key, agent) if fresh_task else []
    kind = classify_agent_kind(agent_raw or agent)
    session_title = ""
    conversation_persisted = None
    if not session_missing and not foreign_requested:
        try:
            stored_title = ChatConversation.objects.filter(
                student=request.user, conversation_id=conversation_id, agent_id=agent,
                room__isnull=True, trashed_at__isnull=True, purged_at__isnull=True,
            ).values_list("title", flat=True).first()
            conversation_persisted = stored_title is not None
            session_title = stored_title or ""
        except Exception:
            session_title = ""

    server_managed = False
    if is_herdr:
        server_managed = True
    elif agent_raw and str(agent_raw).startswith(("remote:", "remote-")):
        rname = str(agent_raw).replace("remote:", "").replace("remote-", "").split("-")[0]
        try:
            from swarm.core.remote_harness import capabilities_for

            server_managed = getattr(capabilities_for(rname), "server_managed_context", False)
        except Exception:
            server_managed = False

    payload = {
        "agent_id": agent,
        "conversation_id": conversation_id,
        "session_title": session_title,
        "conversation_persisted": conversation_persisted,
        "kind": kind,
        "server_managed_context": server_managed,
        # REQ-808: CLI threads are editable too (edit restarts the provider
        # session); only remote threads stay read-only.
        "editable": can_edit_agent_messages(agent_raw or agent),
        "new_chat_per_task": fresh_task,
        "active_sessions": sessions,
        "session_missing": session_missing,
        "messages": _thread_payload_messages(turns, events),
        "turns": _public_messages(turns),
        "ui_events": _public_messages(events),
        # older-page cursor for newest-first hydration.
        "has_more": loaded.has_more,
        "cursor": loaded.next_cursor,
        "summaries": summaries if not (fresh_task and not requested_cid) else [],
        "context_meta": {},
    }
    if foreign_requested:
        payload["context_meta"] = {"start_offset": 0, "last_event": None}
    else:
        try:
            from swarm.core.context_cull_policy import last_context_event_for_popup, load_context_meta

            meta = load_context_meta(conversation_id)
            if not meta.get("last_event"):
                meta["last_event"] = last_context_event_for_popup(conversation_id)
            payload["context_meta"] = meta
        except Exception:
            payload["context_meta"] = {"start_offset": 0, "last_event": None}
    if request.method == "GET":
        from swarm.core.rail_preview_owner import rail_preview_owner

        owner = rail_preview_owner(request.user) if not session_missing and not foreign_requested else None
        if owner is not None:
            payload["rail_cache_scope"] = owner
        response = JsonResponse(payload)
        response["Cache-Control"] = "private, no-cache, no-store, must-revalidate, max-age=0"
        response["Pragma"] = "no-cache"
        return response

    if request.method == "POST":
        if str(body.get("action") or "").strip().lower() == "clear":
            if foreign_requested:
                return JsonResponse({"error": "Forbidden."}, status=403)
            try:
                from swarm.core.chat_repository import clear_thread

                clear_thread(request.user, conversation_id, agent_id=agent)
            except PermissionError:
                return JsonResponse({"error": "Forbidden."}, status=403)
            except OSError:
                logger.exception("Failed to clear canonical chat for %s/%s", user_key, agent)
                return JsonResponse({"error": "Could not clear the local conversation."}, status=503)
            _sync_django_and_memory(
                request.user,
                [],
                [conversation_id],
                agent_id=agent,
                ui_events=[],
            )
            try:
                from swarm.consumers import IN_MEMORY_UI_EVENTS, _conversation_cache_key

                IN_MEMORY_UI_EVENTS[_conversation_cache_key(request.user, conversation_id)] = []
            except Exception:
                logger.debug("in-memory ui_events clear skipped", exc_info=True)
            payload["messages"] = []
            payload["turns"] = []
            payload["ui_events"] = []
            return JsonResponse(payload)
        msg = body.get("message")
        if isinstance(msg, dict) and msg.get("content"):
            from swarm.core.transcript_roles import (
                append_event,
                append_turn,
                is_chrome_message,
                stamp_ui_event,
            )

            current_turns = list(turns)
            current_events = list(events)
            new_row = {
                "role": str(msg.get("role") or "status"),
                "content": str(msg.get("content") or ""),
            }
            ts = msg.get("ts") or msg.get("timestamp") or msg.get("created_at")
            if isinstance(ts, str) and ts.strip():
                new_row["ts"] = ts.strip()
            if is_chrome_message(new_row):
                if not new_row.get("ts"):
                    new_row = stamp_ui_event(new_row)
                append_event(
                    current_turns,
                    current_events,
                    new_row["role"],
                    new_row["content"],
                    ts=new_row.get("ts"),
                    kind=msg.get("kind"),
                )
            else:
                append_turn(
                    current_turns,
                    current_events,
                    new_row["role"],
                    new_row["content"],
                    ts=new_row.get("ts"),
                )
            from swarm.core.chat_repository import append_message, append_ui_event

            try:
                if is_chrome_message(new_row):
                    saved = append_ui_event(
                        request.user,
                        agent,
                        conversation_id,
                        current_events[-1],
                    )
                else:
                    saved = append_message(
                        request.user,
                        agent,
                        conversation_id,
                        current_turns[-1],
                    )
            except PermissionError:
                # The ownership decision is already made, in one owner:
                # ``get_or_create_session`` refuses to hand another account a row
                # that belongs to someone else. Letting that refusal escape
                # answered **500** and logged a traceback carrying this server's
                # absolute paths, which inverts the convention this route already
                # follows two branches above: a read of another account's
                # conversation is invisible (200, empty), so a *write* to one must
                # be forbidden (403) rather than reported as a server fault. The
                # refusal is unchanged; only the status it travelled as was wrong.
                logger.info(
                    "Refused a thread write to %s/%s for a conversation this "
                    "account does not own",
                    user_key,
                    agent,
                )
                return JsonResponse(
                    {"error": "This conversation belongs to another account."},
                    status=403,
                )
            except OSError:
                logger.exception("Failed to append canonical chat for %s/%s", user_key, agent)
                return JsonResponse(
                    {"error": "Could not persist the message. See server logs."},
                    status=500,
                )
            if saved is None:
                return JsonResponse(
                    {"error": "This chat is in the trash."},
                    status=409,
                )
            _sync_django_and_memory(
                request.user,
                current_turns,
                [conversation_id],
                agent_id=agent,
                ui_events=current_events,
            )
            payload["messages"] = _thread_payload_messages(current_turns, current_events)
            payload["turns"] = _public_messages(current_turns)
            payload["ui_events"] = _public_messages(current_events)
            return JsonResponse(payload)
        return JsonResponse({"error": "message must be provided."}, status=400)

    if request.method == "PATCH" and foreign_requested:
        return JsonResponse(
            {"error": "This conversation belongs to another account."},
            status=403,
        )
    if not can_edit_agent_messages(agent_raw or agent):
        return JsonResponse(
            {"error": "Edits are only allowed on API-agent threads."},
            status=403,
        )
    index = body.get("index")
    content = body.get("content")
    if type(index) is not int:
        return JsonResponse({"error": "index must be an integer."}, status=400)
    if not isinstance(content, str):
        return JsonResponse({"error": "content must be a string."}, status=400)
    from swarm.core.message_edits import edit_saved_message, publish_edit
    from swarm.core.reply_threads import clean_link

    key = body.get("message_id")
    if key is not None:
        matches = [i for i, turn in enumerate(turns) if clean_link(turn.get("reply_link")).get("id") == key]
        if not isinstance(key, str) or len(matches) != 1:
            return JsonResponse({"error": "No message with that identity."}, status=404)
        index = matches[0]
    if index < 0 or index >= len(turns):
        return JsonResponse({"error": "No message at that index."}, status=404)
    source = turns[index]
    expected = body.get("expected_content")
    if expected is not None and (
        not isinstance(expected, str) or (source.get("content") or "").strip() != expected.strip()
    ):
        return JsonResponse({"error": "This message changed. Reload before editing it."}, status=409)
    try:
        cli_reset = edit_saved_message(request.user, conversation_id, agent, source, index, content)
        current_turns, events = publish_edit(request.user, conversation_id, agent)
        if cli_reset:
            payload["kind"] = "cli"
            payload["session_reset"] = True
            payload["cli_session_reset"] = True
    except LookupError:
        return JsonResponse({"error": "No editable message in this conversation."}, status=404)
    except ValueError as exc:
        return JsonResponse({"error": str(exc)}, status=409)
    except OSError:
        logger.exception("Failed to refresh edited chat for %s/%s", user_key, agent)
        return JsonResponse({"error": "Could not confirm the edit. Reload the conversation."}, status=503)
    payload["messages"] = _thread_payload_messages(current_turns, events)
    payload["turns"] = _public_messages(current_turns)
    payload["ui_events"] = _public_messages(events)
    return JsonResponse(payload)


@session_json_required
@ensure_csrf_cookie
@require_http_methods(["GET"])
def chat_raw_context(request):
    """exactly what the model sees for one conversation — read-only.

    Reuses the production context builder (``context_for_conversation``), so
    the payload is the honest splice: spliced summary trees (with the
    include-in-context state marked), uncovered raw turns, and the cull
    offset. No fabrication; no transcript mutation.
    """
    from swarm.core.chat_compact import context_for_conversation, list_summaries
    from swarm.core.transcript_roles import reconstruct_display

    agent = chat_store.normalize_agent_id(request.GET.get("agent"))
    requested_cid = (request.GET.get("conversation_id") or "").strip()
    if not requested_cid:
        return JsonResponse({"error": "conversation_id required"}, status=400)
    if _conversation_owned_by_other(request.user, requested_cid):
        return JsonResponse(
            {
                "conversation_id": requested_cid,
                "agent_id": agent,
                "context": [],
                "summaries_included": [],
                "summaries_excluded": [],
                "cull_offset": 0,
                "raw_turn_count": 0,
            }
        )
    loaded = load_thread(
        request.user,
        agent,
        requested_cid=requested_cid,
        session_id=requested_cid,
        default_cid=requested_cid,
        fresh_task=False,
    )
    turns = loaded.turns
    model_context = context_for_conversation(requested_cid, turns)
    included_ids: set[int] = set()
    excluded_ids: list[int] = []
    for row in list_summaries(requested_cid):
        summary_id = getattr(row, "id", None)
        if summary_id is None:
            continue
        if getattr(row, "include_in_context", True):
            included_ids.add(summary_id)
        else:
            excluded_ids.append(summary_id)
    from swarm.core.context_cull_policy import load_context_meta

    try:
        cull_offset = int(load_context_meta(requested_cid).get("start_offset") or 0)
    except Exception:
        cull_offset = 0
    return JsonResponse(
        {
            "conversation_id": requested_cid,
            "agent_id": agent,
            "context": model_context,
            "summaries_included": sorted(included_ids),
            "summaries_excluded": sorted(excluded_ids),
            "cull_offset": cull_offset,
            "raw_turn_count": len(reconstruct_display(turns, loaded.events)),
        }
    )


@session_json_required
@ensure_csrf_cookie
@require_http_methods(["GET"])
def chat_context_usage(request):
    """per-seat context-window usage — read-only estimate.

    Tokens of current model context (messages + spliced summaries +
    system/instructions + tool-schema overhead) against the seat's declared
    window. ``estimate: true`` until a per-provider tokenizer is wired.
    """
    agent = chat_store.normalize_agent_id(request.GET.get("agent"))
    requested_cid = (request.GET.get("conversation_id") or "").strip()
    if not requested_cid:
        return JsonResponse({"error": "conversation_id required"}, status=400)
    model_id = (
        (request.GET.get("model") or request.GET.get("llm_profile") or "")
        .strip()
        or None
    )
    try:
        payload = _usage_payload(
            user=request.user,
            agent=agent,
            conversation_id=requested_cid,
            model_id=model_id,
        )
    except Exception:
        logger.exception("context usage snapshot failed")
        return JsonResponse({"error": "Could not estimate context usage."}, status=500)
    return JsonResponse(payload)


@require_http_methods(["POST"])
def chat_attachment_upload(request):
    """Store one composer file and return its id (REQ-38).

    Session cookie required (same gate as the chat websocket). Bytes go to
    the local attachment store; sqlite holds metadata. Multipart field
    ``file``; optional ``conversation_id``.
    """
    if not getattr(request.user, "is_authenticated", False):
        return JsonResponse({"error": "authentication required"}, status=401)

    uploaded = request.FILES.get("file")
    if uploaded is None:
        return JsonResponse({"error": "file is required"}, status=400)

    size = int(getattr(uploaded, "size", 0) or 0)
    if size <= 0:
        return JsonResponse({"error": "empty file"}, status=400)
    if size > chat_attachments.MAX_ATTACHMENT_BYTES:
        return JsonResponse(
            {
                "error": (
                    f"file too large (max {chat_attachments.MAX_ATTACHMENT_BYTES} bytes)"
                ),
            },
            status=413,
        )

    name = chat_attachments.safe_display_name(getattr(uploaded, "name", "") or "file")
    content_type = (getattr(uploaded, "content_type", None) or "").strip()[:255]
    conversation_id = (request.POST.get("conversation_id") or "").strip()[:255]
    if conversation_id:
        from swarm.models import ChatConversation

        existing = (
            ChatConversation.objects.filter(conversation_id=conversation_id)
            .only("student_id")
            .first()
        )
        if existing is not None and existing.student_id != request.user.pk:
            return JsonResponse(
                {"error": "This conversation belongs to another account."},
                status=403,
            )
    data = uploaded.read()
    if len(data) > chat_attachments.MAX_ATTACHMENT_BYTES:
        return JsonResponse(
            {
                "error": (
                    f"file too large (max {chat_attachments.MAX_ATTACHMENT_BYTES} bytes)"
                ),
            },
            status=413,
        )

    row = None
    try:
        row = chat_attachments.store_for_user(
            request.user, conversation_id, name, content_type, data
        )
    except OSError:
        logger.exception("Failed to store chat attachment")
        return JsonResponse({"error": "could not store file"}, status=500)

    return JsonResponse(
        {
            "id": str(row.id),
            "name": row.original_name,
            "size": row.size,
            "content_type": row.content_type,
        },
        status=201,
    )


@require_http_methods(["GET"])
def chat_attachment_content(request, attachment_id):
    """Owner-only bytes for a stored attachment (audio bubbles).

    Same session gate as upload. Inline playback, no secrets in the body.
    Another user's id is 404 so existence is not leaked.
    """
    if not getattr(request.user, "is_authenticated", False):
        return JsonResponse({"error": "authentication required"}, status=401)

    from swarm.models import ChatAttachment

    try:
        row = ChatAttachment.objects.get(id=attachment_id, owner=request.user)
    except (ChatAttachment.DoesNotExist, ValueError, TypeError):
        return JsonResponse({"error": "not found"}, status=404)

    try:
        data = chat_attachments.read_bytes(request.user, row.id)
    except (OSError, ValueError):
        return JsonResponse({"error": "not found"}, status=404)

    content_type = chat_attachments.normalized_content_type(
        row.content_type, row.original_name
    )
    filename = chat_attachments.safe_display_name(row.original_name)
    # Audio plays in the bubble. Every other type is a download, and a
    # navigation to this URL cannot run script (owner-stored HTML/SVG).
    inline_audio = chat_attachments.is_audio_content_type(content_type)
    response = HttpResponse(data, content_type=content_type)
    disposition = content_disposition_header(not inline_audio, filename) or (
        "inline" if inline_audio else "attachment"
    )
    response["Content-Disposition"] = disposition
    response["Content-Security-Policy"] = "default-src 'none'; sandbox"
    response["X-Content-Type-Options"] = "nosniff"
    response["Cache-Control"] = "private, max-age=60"
    return response


@session_json_required
@require_http_methods(["POST"])
def chat_compact(request):
    """LLM-summarise the current backlog (or a selected span) into a nested summary."""
    payload = _json_body(request)
    if payload is None:
        return JsonResponse({"error": "Expected a JSON object."}, status=400)
    for key in ("agent", "agent_id", "conversation_id"):
        if payload.get(key) is not None and not isinstance(payload[key], str):
            return JsonResponse({"error": f"{key} must be a string."}, status=400)
    agent = chat_store.normalize_agent_id(
        payload.get("agent") or payload.get("agent_id") or request.POST.get("agent_id")
    )
    conversation_id = (
        (payload.get("conversation_id") or request.POST.get("conversation_id") or "")
        .strip()
    )
    if not conversation_id:
        conversation_id = chat_store.conversation_id_for(request.user, agent)
    messages = payload.get("messages")
    span_start = payload.get("span_start", payload.get("start"))
    span_end = payload.get("span_end", payload.get("end"))
    through_message_id = (
        payload.get("through_message_id")
        or payload.get("message_id")
        or payload.get("through")
    )
    try:
        start = int(span_start) if span_start is not None and span_start != "" else None
        end = int(span_end) if span_end is not None and span_end != "" else None
    except (TypeError, ValueError):
        return JsonResponse({"error": "span_start / span_end must be integers."}, status=400)
    try:
        row, raw = compact_backlog(
            user=request.user,
            conversation_id=conversation_id,
            agent_id=agent,
            messages=messages if isinstance(messages, list) else None,
            span_start=start,
            span_end=end,
            through_message_id=through_message_id,
        )
    except CompactError as exc:
        return JsonResponse({"error": str(exc)}, status=exc.status)
    summaries = [summary_to_dict(item) for item in list_summaries(conversation_id)]
    from swarm.core.chat_compact import build_model_context
    from swarm.core.context_cull_policy import EVENT_COMPRESS, record_context_event

    try:
        record_context_event(
            conversation_id,
            EVENT_COMPRESS,
            user=request.user,
            agent_id=agent,
        )
    except Exception:
        logger.debug("compress last-event stamp skipped", exc_info=True)

    payload = {
        "summary": summary_to_dict(row),
        "summaries": summaries,
        "context": build_model_context(raw, list_summaries(conversation_id)),
        "raw_count": len(raw),
    }
    try:
        payload["usage"] = _usage_payload(
            user=request.user,
            agent=agent,
            conversation_id=conversation_id,
            turns=raw,
        )
    except Exception:
        logger.debug("compact usage snapshot skipped", exc_info=True)
    return JsonResponse(payload)


@session_json_required
@require_http_methods(["POST"])
def chat_summary_toggle_context(request):
    """toggle a summary's include_in_context (default True keeps today's behavior).

    Unticked = the summary (and the raw span it replaced) stops feeding model
    context — a lightweight "new chat". The transcript row is untouched.
    """
    payload = _json_body(request)
    if payload is None:
        return JsonResponse({"error": "Expected a JSON object."}, status=400)
    summary_id = payload.get("summary_id")
    try:
        summary_id = int(summary_id)
    except (TypeError, ValueError):
        return JsonResponse({"error": "summary_id must be an integer."}, status=400)
    include = payload.get("include_in_context")
    if not isinstance(include, bool):
        return JsonResponse({"error": "include_in_context must be a boolean."}, status=400)
    try:
        row = ConversationSummary.objects.select_related("conversation").get(pk=summary_id)
    except ConversationSummary.DoesNotExist:
        return JsonResponse({"error": "Summary not found."}, status=404)
    owner = row.conversation.student
    if owner is None or request.user.pk != owner.pk:
        return JsonResponse({"error": "Not your conversation."}, status=403)
    row.include_in_context = include
    row.save(update_fields=["include_in_context"])
    body = {"summary": summary_to_dict(row)}
    try:
        conversation = row.conversation
        body["usage"] = _usage_payload(
            user=request.user,
            agent=getattr(conversation, "agent_id", "") or "",
            conversation_id=row.conversation_id,
        )
    except Exception:
        logger.debug("toggle usage snapshot skipped", exc_info=True)
    return JsonResponse(body)


@session_json_required
@require_http_methods(["POST"])
def chat_context_start(request):
    """REQ-121: start chat context from a chosen message (cull mode)."""
    payload = _json_body(request)
    if payload is None:
        return JsonResponse({"error": "Expected a JSON object."}, status=400)
    for key in ("agent", "agent_id", "conversation_id"):
        if payload.get(key) is not None and not isinstance(payload[key], str):
            return JsonResponse({"error": f"{key} must be a string."}, status=400)
    agent = chat_store.normalize_agent_id(
        payload.get("agent") or payload.get("agent_id") or request.POST.get("agent_id")
    )
    conversation_id = (
        (payload.get("conversation_id") or request.POST.get("conversation_id") or "")
        .strip()
    )
    if not conversation_id:
        conversation_id = chat_store.conversation_id_for(request.user, agent)
    messages = payload.get("messages")
    start_offset = payload.get("start_offset", payload.get("start"))
    through_message_id = (
        payload.get("through_message_id")
        or payload.get("message_id")
        or payload.get("through")
    )
    confirm = payload.get("confirm") in (True, "true", "1", 1)
    model_id = payload.get("model_id") or payload.get("model")
    inference_entry = None
    for key in ("context_length", "context_window", "max_context"):
        raw_max = payload.get(key)
        try:
            value = int(raw_max)
        except (TypeError, ValueError):
            continue
        if value > 0:
            inference_entry = {key: value}
            break
    try:
        start = int(start_offset) if start_offset is not None and start_offset != "" else None
    except (TypeError, ValueError):
        return JsonResponse({"error": "start_offset must be an integer."}, status=400)

    from swarm.core.context_cull_policy import (
        FOREIGN_CONVERSATION,
        FOREIGN_CONVERSATION_INFO,
        preview_start_from_here,
    )

    result = preview_start_from_here(
        user=request.user,
        conversation_id=conversation_id,
        agent_id=agent,
        messages=messages if isinstance(messages, list) else None,
        start_offset=start,
        through_message_id=through_message_id,
        model_id=str(model_id).strip() if isinstance(model_id, str) and model_id.strip() else None,
        inference_entry=inference_entry,
        confirm=confirm,
    )
    body = {
        "applied": result.acted,
        "warning": result.warning,
        "reason": result.reason,
        "info": result.info,
        "start_offset": result.start_offset,
        "estimated_tokens": result.estimated_tokens,
        "estimated_pct": result.estimated_pct,
        "cull_trigger_pct": result.threshold_pct,
        "max_context": result.max_context,
        "context": result.context,
        "last_event": result.last_event,
        "context_meta": {
            "start_offset": result.start_offset,
            "last_event": result.last_event,
        },
    }
    if result.reason == "unknown_message":
        return JsonResponse({"error": result.info or "Unknown message id.", **body}, status=400)
    if result.reason == "missing_start":
        return JsonResponse({"error": result.info or "start_offset required.", **body}, status=400)
    if result.reason == FOREIGN_CONVERSATION:
        # The refusal is `ensure_transcript`'s, carried out by
        # `preview_start_from_here`; only the status is added here. It is the
        # same 403 the rest of this route family already uses for a
        # cross-account write — `/chat/thread/` append (A-098),
        # `/chat/compact/`, `/chat/summary/toggle-context/` — so this route
        # stops being the one member of the family that answered 200 and
        # mutated somebody else's row.
        return JsonResponse(
            {"error": result.info or FOREIGN_CONVERSATION_INFO, **body},
            status=403,
        )
    return JsonResponse(body)


@session_json_required
@require_http_methods(["POST"])
def chat_retention_action(request):
    """Archive / restore / empty-trash on the canonical database threads."""
    if request.content_type == "application/json":
        body = _json_body(request)
        if body is None:
            return JsonResponse({"error": "Expected a JSON object."}, status=400)
    else:
        body = request.POST
    action = body.get("action")
    raw_agent = body.get("agent_id")
    if not isinstance(action, str) or (raw_agent is not None and not isinstance(raw_agent, str)):
        return JsonResponse({"success": False, "error": "Unknown action or invalid agent."}, status=400)
    action = action.strip()

    if action not in _ALLOWED_ACTIONS:
        return JsonResponse({"success": False, "error": "Unknown action."}, status=400)

    agent = chat_store.normalize_agent_id(raw_agent)
    from swarm.core import chat_repository

    try:
        if action == "archive":
            if not chat_repository.archive_agent(request.user, agent):
                return JsonResponse(
                    {"success": False, "error": "No active chat to archive."},
                    status=404,
                )
            return JsonResponse({"success": True, "archived": agent})
        if action == "archive_all":
            archived = chat_repository.archive_all(request.user)
            return JsonResponse({"success": True, "archived": archived})
        if action == "restore":
            if not chat_repository.restore_agent(request.user, agent):
                return JsonResponse(
                    {"success": False, "error": "No trashed chat to restore."},
                    status=404,
                )
            return JsonResponse({"success": True, "restored": agent})
        removed = chat_repository.empty_trash(request.user)
        return JsonResponse({"success": True, "removed": removed})
    except OSError:
        logger.exception("Chat retention action %s failed", action)
        return JsonResponse(
            {"success": False, "error": "Could not update chat files. See server logs."},
            status=500,
        )
