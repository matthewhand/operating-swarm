"""Scoped OpenRig work and person-decision views.

Only native queue metadata within the bound seat's known rig is exposed.
A distinct, administrator-confirmed native person grant may answer a structured
question only from the exact displayed revision. No blanket approval, runner
permission, arbitrary mutation, or privileged daemon access is exposed.
"""

from __future__ import annotations

import re

from swarm.remotes.openrig_native import OpenRigError, call, read_tool_result

_ID = re.compile(r"[A-Za-z0-9_-]{1,40}")
_QITEM = re.compile(r"qitem-[A-Za-z0-9][A-Za-z0-9_-]{0,160}")
_TERMINAL = {"done", "failed", "denied", "canceled", "handed-off"}


def _bounded_text(value, bound=255):
    return value[:bound] if isinstance(value, str) else ""


def _required_text(value, bound):
    if not isinstance(value, str) or not value.strip() or len(value) > bound:
        raise OpenRigError("openrig_protocol", "Invalid native question metadata.")
    return value


def _in_rig(value, rig):
    return (
        isinstance(value, str) and value.count("@") == 1 and value.endswith("@" + rig)
    )


def native_capabilities(connection, tools):
    expected = {"rig_team", "rig_queue_create", "rig_queue_show"}
    if connection.native_inbox:
        expected.add("rig_queue_list")
    if connection.person:
        expected.update({"rig_question_list", "rig_question_answer"})
    exact = tools == expected
    return {
        "can_native_inbox": exact and connection.native_inbox,
        "can_read_questions": exact and bool(connection.person),
        "can_answer_questions": exact and bool(connection.person),
    }


async def read_native_inbox(session, connection):
    result = await session.call_tool(
        "rig_queue_list", {"mine": True, "all": True, "limit": 50}
    )
    if getattr(result, "isError", False):
        read_tool_result(result)
    payload = getattr(result, "structuredContent", None)
    structured = isinstance(payload, dict) and isinstance(payload.get("items"), list)
    rows = payload["items"] if structured else read_tool_result(result)
    if not isinstance(rows, list) or len(rows) > 50:
        raise OpenRigError("openrig_protocol", "Invalid native queue page.")
    items, ids = [], set()
    for row in rows:
        if not isinstance(row, dict):
            raise OpenRigError("openrig_protocol", "Invalid native queue item.")
        src, dst = row.get("sourceSession"), row.get("destinationSession")
        if not (
            (src == connection.sender and _in_rig(dst, connection.rig))
            or (dst == connection.sender and _in_rig(src, connection.rig))
        ):
            continue
        ref = row.get("qitemId")
        if not isinstance(ref, str) or not _QITEM.fullmatch(ref) or ref in ids:
            raise OpenRigError("openrig_protocol", "Ambiguous native queue item.")
        ids.add(ref)
        state = _required_text(row.get("state"), 80)
        items.append(
            {
                "qitem_id": ref,
                "state": state,
                "direction": "received" if dst == connection.sender else "sent",
                "seat": src if dst == connection.sender else dst,
                "summary": _bounded_text(
                    row.get("summary") or row.get("displayText"), 300
                ),
                "updated_at": _bounded_text(row.get("tsUpdated"), 80),
                "terminal": state in _TERMINAL,
            }
        )
    return {
        "items": items,
        "truncated": payload.get("truncated")
        if structured and type(payload.get("truncated")) is bool
        else None,
    }


def _questions(raw, answered):
    if not isinstance(raw, list) or not 1 <= len(raw) <= 4:
        return [], []
    if not isinstance(answered, dict):
        return [], []
    seen, questions, answered_ids = set(), [], []
    for q in raw:
        if (
            not isinstance(q, dict)
            or not isinstance(q.get("id"), str)
            or not _ID.fullmatch(q["id"])
            or q["id"] in seen
        ):
            raise OpenRigError("openrig_protocol", "Invalid native question ID.")
        seen.add(q["id"])
        if not isinstance(q.get("options"), list) or not 2 <= len(q["options"]) <= 4:
            raise OpenRigError("openrig_protocol", "Invalid native question options.")
        option_ids, options = set(), []
        for option in q["options"]:
            if (
                not isinstance(option, dict)
                or not isinstance(option.get("id"), str)
                or not _ID.fullmatch(option["id"])
                or option["id"] in option_ids
            ):
                raise OpenRigError(
                    "openrig_protocol", "Invalid native question option."
                )
            option_ids.add(option["id"])
            options.append(
                {
                    "id": option["id"],
                    "label": _required_text(option.get("label"), 75),
                }
            )
        questions.append(
            {
                "id": q["id"],
                "question": _required_text(q.get("question"), 500),
                "options": options,
            }
        )
        if q["id"] in answered and answered[q["id"]] is not None:
            answered_ids.append(q["id"])
    return questions, answered_ids


async def read_native_questions(session, connection, *, can_answer=False):
    value = await call(session, "rig_question_list", {})
    if not (
        isinstance(value, dict)
        and value.get("person") == connection.person + "@external"
        and isinstance(value.get("items"), list)
        and len(value["items"]) <= 25
    ):
        raise OpenRigError(
            "openrig_person", "OpenRig did not verify the configured person."
        )
    items, seen = [], set()
    for row in value["items"]:
        if not isinstance(row, dict):
            raise OpenRigError("openrig_protocol", "Invalid native question.")
        if not _in_rig(row.get("from"), connection.rig):
            continue
        ref = row.get("qitemId")
        if not isinstance(ref, str) or not _QITEM.fullmatch(ref) or ref in seen:
            raise OpenRigError("openrig_protocol", "Ambiguous native question.")
        seen.add(ref)
        revision = _required_text(row.get("revision"), 255)
        questions, answered = _questions(row.get("questions"), row.get("answered"))
        # The 0.8.6 native permission subsystem uses ASK_PREFIX
        # qitem-runner-permission- even for structured options, and its
        # question_list projection omits tags. Never route them through an
        # ordinary human question action; native permission flow owns them.
        tags = row.get("tags", [])
        privileged = ref.startswith("qitem-runner-permission-") or (
            isinstance(tags, list)
            and any(
                isinstance(tag, str)
                and (
                    tag == "runner-permission"
                    or tag.startswith("permission-native-hook:")
                )
                for tag in tags
            )
        )
        # Words-only asks or unknown question types may also be approval gates.
        answerable = bool(
            not privileged
            and can_answer
            and row.get("kind") == "ask"
            and row.get("answerWith") == "choices or words"
            and questions
            and len(answered) < len(questions)
        )
        body = row.get("body")
        # Never enable a choice if its native context could not be displayed whole.
        detail, summary = row.get("detail"), row.get("summary")
        if (
            not isinstance(body, str)
            or len(body.encode("utf-8")) > 32000
            or (
                detail is not None
                and (not isinstance(detail, str) or len(detail) > 4000)
            )
            or (
                summary is not None
                and (not isinstance(summary, str) or len(summary) > 1000)
            )
            or row.get("evidenceRef")
        ):
            answerable = False
        items.append(
            {
                "qitem_id": ref,
                "from": row["from"],
                "kind": _bounded_text(row.get("kind"), 80),
                "revision": revision,
                "summary": _bounded_text(row.get("summary"), 1000),
                "body": body
                if isinstance(body, str) and len(body.encode("utf-8")) <= 32000
                else "",
                "detail": _bounded_text(row.get("detail"), 4000),
                "questions": questions,
                "answered": answered,
                "can_answer": answerable,
            }
        )
    return {"items": items, "more": bool(value.get("more") or value.get("incomplete"))}


async def answer_native_question(session, connection, body, still_authorized):
    # One explicit choice at a time; no multi-step partial commits. An
    # uncaptured or stale revision never triggers an automatically retried write.
    ref, revision = body.get("qitem_id"), body.get("revision")
    if (
        not isinstance(ref, str)
        or not _QITEM.fullmatch(ref)
        or not isinstance(revision, str)
        or not 1 <= len(revision) <= 255
    ):
        raise OpenRigError(
            "openrig_question", "Select the displayed native question and revision."
        )
    view = await read_native_questions(session, connection, can_answer=True)
    question = next((q for q in view["items"] if q["qitem_id"] == ref), None)
    if not question or not question["can_answer"] or question["revision"] != revision:
        raise OpenRigError(
            "openrig_question_changed",
            "Question unavailable or changed. Refresh it before answering.",
        )
    if "words" in body:
        words = body["words"]
        if (
            "question_id" in body
            or "option_id" in body
            or not isinstance(words, str)
            or not words.strip()
            or len(words.encode("utf-8")) > 8000
        ):
            raise OpenRigError(
                "openrig_answer",
                "Enter your exact words or choose one displayed option.",
            )
        submitted = {"words": words}
    else:
        qid, oid = body.get("question_id"), body.get("option_id")
        q = next(
            (
                q
                for q in question["questions"]
                if q["id"] == qid and qid not in question["answered"]
            ),
            None,
        )
        if not q or not any(o["id"] == oid for o in q["options"]):
            raise OpenRigError(
                "openrig_answer", "Choose an unanswered question's displayed option."
            )
        submitted = [{"questionId": qid, "optionId": oid}]
    if not await still_authorized():
        raise OpenRigError("openrig_not_owner", "OpenRig decision authority changed.")
    key = "words" if isinstance(submitted, dict) else "choices"
    args = submitted if key == "words" else {"choices": submitted}
    result = await call(
        session, "rig_question_answer", {"qitemId": ref, "revision": revision, **args}
    )
    if (
        not isinstance(result, dict)
        or result.get("ok") is not True
        or result.get("qitemId") != ref
        or result.get("outcome") not in {"recorded", "answered", "already-recorded"}
        or result.get("submitted") != submitted
    ):
        raise OpenRigError(
            "openrig_unknown",
            "Answer confirmation is unavailable. Refresh the question; it is not retried automatically.",
        )
    return {"qitem_id": ref, "outcome": result["outcome"]}
