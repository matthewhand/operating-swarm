"""Owner-scoped reply links. Original text is never stored on the reply."""

import hashlib
import re
import uuid

_ID = re.compile(r"(?:[0-9a-f]{32}|db-[1-9][0-9]{0,19})")


def clean_link(raw):
    if not isinstance(raw, dict) or not _ID.fullmatch(str(raw.get("id", ""))):
        return {}
    ref = {"id": str(raw["id"])}
    if not all(_ID.fullmatch(str(raw.get(key, ""))) for key in ("root", "parent")):
        return ref
    ref.update(parent=str(raw["parent"]), root=str(raw["root"]))
    if re.fullmatch("[0-9a-f]{64}", str(raw.get("digest", ""))):
        ref["digest"] = str(raw["digest"])
    start, end = raw.get("start"), raw.get("end")
    if type(start) is int and type(end) is int and 0 <= start < end:
        ref.update(start=start, end=end)
    return ref


def project(item, out):
    if link := clean_link(item.get("reply_link")):
        out["reply_link"] = link


def row_link(row):
    extra = getattr(row, "extra", None)
    link = clean_link(extra.get("reply_link")) if isinstance(extra, dict) else {}
    if link:
        return link
    pk = getattr(row, "pk", None)
    return {"id": f"db-{pk}"} if type(pk) is int and pk > 0 else {}


def _digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def quote(link, text):
    if not text or link.get("digest") != _digest(text):
        return ""
    return text[link.get("start"):link.get("end")]


def owned_rows(user, cid, seat):
    from swarm.core.chat_db import _resolve_thread_conversation

    if not cid or not seat:
        raise PermissionError
    chat = _resolve_thread_conversation(user, cid, strict=True, agent_id=seat, require_owner=True)
    if not chat or chat.agent_id != seat or hasattr(chat, "room"):
        raise PermissionError
    rows = list(chat.chat_messages.filter(sender__in=("user", "assistant")).order_by("timestamp", "id"))
    if all(isinstance(r.extra, dict) and isinstance(r.extra.get("seq"), int) for r in rows):
        rows.sort(key=lambda r: r.extra["seq"])
    return rows


def by_identity(rows):
    """Ambiguous IDs never resolve to the first occurrence."""
    mapped = {}
    for row in rows:
        if isinstance(row.extra, dict) and (
            row.extra.get("tool_calls")
            or (row.sender == "assistant" and row.extra.get("dispatch_failed") is True)
        ):
            continue
        if row.sender in ("user", "assistant") and (key := row_link(row).get("id")):
            mapped[key] = None if key in mapped else row
    return mapped


def valid_origin(link, mapped, *, verify_text=True):
    """Validate every parent edge and the root, and verify text for sending."""
    root = link.get("root")
    seen = set()
    while parent := link.get("parent"):
        row = mapped.get(parent)
        if not row or parent in seen or link.get("root") != root:
            return False
        if verify_text and not quote(link, row.content):
            return False
        seen.add(parent)
        link = row_link(row)
    return link.get("id") == root


def prepare_reply(user, cid, seat, request):
    if not isinstance(request, dict) or request.get("conversation") != cid:
        raise PermissionError
    parent = request.get("parent")
    if not isinstance(parent, str) or not _ID.fullmatch(parent):
        raise PermissionError
    mapped = by_identity(owned_rows(user, cid, seat))
    source = mapped.get(parent)
    if isinstance(request.get("retry"), str):
        prior = mapped.get(request["retry"])
        previous = row_link(prior)
        if (not prior or prior.sender != "user" or previous.get("parent") != parent
                or not valid_origin(previous, mapped)):
            raise PermissionError
        return {**previous, "id": uuid.uuid4().hex}
    if not source or request.get("version") != _digest(source.content):
        raise PermissionError
    link = {
        "id": uuid.uuid4().hex, "parent": parent, "root": row_link(source).get("root", parent),
        "digest": _digest(source.content),
    }
    if "selection" in request:
        selection = request["selection"]
        if not isinstance(selection, str) or not selection or selection not in source.content:
            raise PermissionError
        start = source.content.index(selection)
        link.update(start=start, end=start + len(selection))
    if not valid_origin(link, mapped):
        raise PermissionError
    return link


def mark_saved(turn):
    """An in-memory version fence. Never exported as reply text or a new field."""
    if turn.get("reply_link") and isinstance(turn.get("content"), str):
        turn["_reply_version"] = _digest(turn["content"])


def check_appends(existing, turns, *, chat, user, seat, append_only=False):
    """Check against locked rows before a stale socket can reinsert its parent."""
    linked = [(t, clean_link(t.get("reply_link"))) for t in turns if t.get("reply_link")]
    if not linked:
        return
    mapped = by_identity(existing)
    seen = set()
    for turn, link in linked:
        key = link.get("id")
        if not key or key in seen:
            raise PermissionError("Duplicate message identity")
        seen.add(key)
        prior = mapped.get(key)
        if turn.get("_new_receipted_submission") and (chat.student_id != user.pk or chat.agent_id != seat):
            raise PermissionError("Submitted conversation binding changed")
        if key in mapped and turn.get("_new_receipted_submission"):
            raise PermissionError("Reply submission already committed")
        version = turn.get("_reply_version")
        if version and (not prior or version != _digest(prior.content)):
            raise PermissionError("Original message changed")
        if prior:
            if append_only or (turn.get("content") != prior.content and not turn.get("edited")):
                raise PermissionError("Conflicting message identity")
            continue
        if "parent" in link and (
            chat.student_id != user.pk or not seat or chat.agent_id != seat or not valid_origin(link, mapped)
        ):
            raise PermissionError("Original message unavailable")


def thread_view(user, cid, seat, target=""):
    mapped = by_identity(owned_rows(user, cid, seat))
    selected = mapped.get(target)
    if target and not selected:
        raise PermissionError
    link = row_link(selected) if selected else {}
    root = link.get("root", target)
    if target and root != target and not valid_origin(link, mapped):
        raise PermissionError
    quotes, messages, reply_counts = {}, [], {}
    for key, row in mapped.items():
        if not row:
            continue
        link = row_link(row)
        if target and link.get("root", key) != root:
            continue
        replyable = True
        if "parent" in link:
            replyable = valid_origin(link, mapped)
            # Keep a recorded discussion accessible after its source is edited.
            # Only verified text is quotable, and only verified paths can send.
            if not replyable and not valid_origin(link, mapped, verify_text=False):
                continue
            if row.sender == "user":
                if replyable:
                    quotes[key] = quote(link, mapped[link["parent"]].content)[:240]
                thread_root = link["root"]
                reply_counts[thread_root] = reply_counts.get(thread_root, 0) + 1
        if target and link.get("root", key) == root:
            stale = row.sender == "assistant" and (not replyable or (row.extra or {}).get("stale_after_edit") is True)
            messages.append({
                "id": key, "role": row.sender, "text": row.content, "version": _digest(row.content),
                **({"parent": link["parent"]} if "parent" in link else {}),
                **({"replyable": False} if not replyable else {}),
                **({"stale_after_edit": True} if stale else {}),
            })
    return {"root": root, "quotes": quotes, "messages": messages, "reply_counts": reply_counts}


def answer_link(user_link, content):
    """The first assistant response shares the ID on its socket container."""
    link = {"id": uuid.uuid4().hex}
    if user_link.get("root"):
        link.update(root=user_link["root"], parent=user_link["id"], digest=_digest(content))
    return link


def record_answer(consumer, extra):
    current = getattr(consumer, "_current_turn", None)
    turn = current() if callable(current) else None
    link = getattr(turn, "response_link", None)
    if isinstance(link, dict) and link:
        extra["reply_link"] = dict(link)
        if prompt := getattr(turn, "answer_prompt", ""):
            extra["answer_prompt"] = prompt
        # Interrupted or multi-agent answers may append more than one row.
        turn.response_link = {**link, "id": uuid.uuid4().hex}


def projected_content(item, sources, content):
    """Restore quotes after context selection, without recovering archived rows."""
    link = clean_link(item.get("reply_link"))
    if not link or not isinstance(content, str):
        return content
    prior = sources.get(link.get("parent"))
    sources[link["id"]] = content
    if item.get("role") == "user" and (excerpt := quote(link, prior)):
        return "> " + excerpt.replace("\n", "\n> ") + "\n\n" + content
    return content


def dispatch_text(cid, turns, selected, fallback):
    """Resolve just the addressed turn, respecting excluded summary spans."""
    from swarm.core.chat_compact import build_context_items, list_summaries

    sources = {}
    for item in build_context_items(turns, list_summaries(cid)):
        if item.get("kind") != "message":
            continue
        raw = turns[item["offset"]]
        content = projected_content(raw, sources, raw.get("content"))
        if clean_link(raw.get("reply_link")).get("id") == selected:
            return content or fallback
    return fallback


def supports_focused_params(params):
    """Focused replies currently use the stateless API chatbot recipe."""
    from swarm.core.inference_list import normalize_inference_list, seat_kind

    seats = normalize_inference_list(params.get("inference_list"))
    return not any(seat_kind(seat) != "llm" for seat in seats) and not any(params.get(key) for key in (
        "team", "remote", "name", "cli", "cli_remote", "new_session",
        "session", "session_id", "previous_response_id", "resume",
        "inference_seats", "inference_index", "scale_out",
    ))


def supports_focused_blueprint(bp):
    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint

    if type(bp) is not ChatbotBlueprint or getattr(bp, "server_managed_context", False):
        return False
    capabilities = getattr(bp, "capabilities", None)
    return not (capabilities.get("server_managed_context") if isinstance(capabilities, dict)
                else getattr(capabilities, "server_managed_context", False))


def focused_messages(user, cid, seat, link, text):
    """Build provider input from verified canonical rows up to this committed send."""
    from swarm.core.chat_db import turn_from_row

    rows = owned_rows(user, cid, seat)
    mapped = by_identity(rows)
    child = mapped.get(link.get("id"))
    root = mapped.get(link.get("root"))
    if (not child or not root or child.sender != "user" or row_link(child) != link
            or child.content != text or not valid_origin(link, mapped)):
        raise PermissionError("Original message unavailable.")
    # valid_origin checked every parent, so this is exactly the selected path.
    # A same-root reply to a different message is a sibling, not a prior turn
    # on this path.
    path = [child]
    edge = link
    while parent := edge.get("parent"):
        row = mapped[parent]
        path.append(row)
        edge = row_link(row)

    sources = {}
    messages = []
    for row in reversed(path):
        item = turn_from_row(row)
        content = projected_content(item, sources, row.content)
        message = {"role": row.sender, "content": content}
        if item.get("attachments"):
            message["attachments"] = item["attachments"]
        messages.append(message)
    return messages


def job_messages(job):
    """Revalidate the committed reply immediately before background execution."""
    from swarm.core.chat_jobs import JOB_REPLY

    return focused_messages(job.owner, job.conversation_id, job.conversation.agent_id,
                            job.params[JOB_REPLY], job.messages[-1]["content"])


def reply_already_committed(user, cid, seat, link, text, attachments):
    """A retry may acknowledge the exact existing local commit."""
    from swarm.core.chat_db import turn_from_row

    try:
        mapped = by_identity(owned_rows(user, cid, seat))
    except PermissionError:
        return False
    row = mapped.get(link["id"])
    return bool(row and row.sender == "user" and row_link(row) == link
                and row.content == text
                and (turn_from_row(row).get("attachments") or []) == (attachments or []))
