"""Canonical status for nonblocking API questions on their assistant rows."""

import hashlib

from swarm.core.decision_question import parse_decision_question

KEY = "decision_attention"


def pending_decision(content):
    if not parse_decision_question(content):
        return None
    return {"state": "pending", "version": hashlib.sha256(content.encode()).hexdigest()}


def decision_status(content, extra):
    saved = (extra or {}).get(KEY)
    if not isinstance(saved, dict) or saved.get("state") not in ("pending", "answered", "dismissed", "replaced"):
        return None
    current = pending_decision(content)
    if not current or current["version"] != saved.get("version"):
        return None
    if extra.get("stale_after_edit") is True and saved["state"] == "pending":
        return {**saved, "state": "replaced"}
    return saved


def settle_locked(chat, reference, state, answer=None, submission=None):
    """Caller holds the conversation lock and owns the transaction."""
    if not isinstance(reference, dict) or not isinstance(reference.get("message"), str):
        raise PermissionError("Question unavailable")
    rows = list(chat.chat_messages.select_for_update().filter(
        sender="assistant", extra__reply_link__id=reference["message"],
    )[:2])
    row = rows[0] if len(rows) == 1 else None
    status = decision_status(row.content, row.extra) if row else None
    if not status or status["state"] != "pending" or status["version"] != reference.get("version"):
        raise PermissionError("Question unavailable")
    detail = {"answer": answer, "submission": submission} if answer is not None else {}
    row.extra = {**row.extra, KEY: {**status, "state": state, **detail}}
    row.save(update_fields=["extra"])
    return parse_decision_question(row.content)["ask"]


def pending_agents(user):
    from swarm.models import ChatMessage

    rows = ChatMessage.objects.filter(
        conversation__student=user, conversation__trashed_at__isnull=True,
        conversation__purged_at__isnull=True, sender="assistant",
        extra__decision_attention__state="pending",
    ).values_list("conversation__agent_id", "content", "extra")
    return sorted({agent for agent, content, extra in rows
                   if (decision_status(content, extra) or {}).get("state") == "pending"})


def conversation_decisions(user, conversation, agent):
    from swarm.core.reply_threads import row_link
    from swarm.models import ChatMessage

    rows = ChatMessage.objects.filter(
        conversation_id=conversation, conversation__student=user, conversation__agent_id=agent,
        conversation__trashed_at__isnull=True, conversation__purged_at__isnull=True,
        sender="assistant", extra__decision_attention__isnull=False,
    )
    return {
        row_link(row)["id"]: {k: v for k, v in status.items() if k != "submission"} for row in rows
        if (status := decision_status(row.content, row.extra))
    }


def decision_receipt(user, cid, seat, reference, submission, answer):
    from swarm.models import ChatMessage

    if not isinstance(reference.get("message"), str):
        return False
    rows = list(ChatMessage.objects.filter(
        conversation_id=cid, conversation__student=user, conversation__agent_id=seat,
        conversation__trashed_at__isnull=True, conversation__purged_at__isnull=True,
        sender="assistant", extra__reply_link__id=reference["message"],
    )[:2])
    if len(rows) != 1:
        return False
    row = rows[0]
    status = decision_status(row.content, row.extra)
    return bool(status and status["state"] == "answered" and status["version"] == reference.get("version")
                and status.get("submission") == submission and status.get("answer") == answer)


ANSWER_KEY = "decision_answer_to"
ANSWER_DIVIDER = "\n\nResponse:\n"


def model_decision_text(turn, content):
    if turn.get("role") == "assistant" and isinstance(content, str):
        status = turn.get("decision_status")
        if not status and turn.get("_track_decision"):
            status = pending_decision(turn.get("content") or "")
        link = turn.get("reply_link")
        if (isinstance(status, dict) and status.get("state") == "pending"
                and isinstance(link, dict) and link.get("id")):
            return (content + "\n\nSaved question reference for explicit replacement: "
                    + link["id"] + " version " + status["version"])
    reference = turn.get(ANSWER_KEY) if turn.get("role") == "user" else None
    if not isinstance(reference, dict) or not isinstance(reference.get("ask"), str) or not isinstance(content, str):
        return content
    return "Answer to the earlier question: " + reference["ask"] + ANSWER_DIVIDER + content
