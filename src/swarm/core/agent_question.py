"""The payload of an ``agent_question`` transcript turn (#1885).

A provider agent can stop mid-run and wait on the operator — a permission
decision, or a question it could only answer by asking. Operating Swarm
renders that as its own turn role rather than a bubble pretending to be a
message, and this module is the one normalizer its three whitelists share.

Three whitelists cross this value on the way to disk and back:
``chat_store._normalize_messages`` (the derived cache),
``chat_db.extra_from_turn`` / ``_TURN_EXTRA_KEYS`` (the Django write and read
sides) and ``thread_load.public_message`` (the HTTP / WS projection). Each is
a fixed-key rebuild, so a key missing from one vanishes there and nowhere
else. One normalizer called from all three makes that a ``None`` at the call
site rather than a silent drop.

The shape is derived, not invented. opencode writes a question as a ``part``
with ``type: "tool"`` and ``tool: "question"``, its options under
``state.input.questions[].options[]`` as ``{label, description}``, and a
permission decision as a tool part parked on ``state.status: "pending"``. This
module validates what came out of that and nothing more.
"""

from __future__ import annotations

from typing import Any

# Bounds are not decoration: the payload is another tool's store projected
# into our transcript and then into a browser. Every field is a string the
# store chose, and an unbounded one is an unbounded render.
QUESTION_MAX_CALL_ID = 200
QUESTION_MAX_HEADER = 200
QUESTION_MAX_TEXT = 4000
QUESTION_MAX_DESCRIPTION = 2048
QUESTION_MAX_OPTIONS = 12
QUESTION_MAX_QUESTIONS = 8
QUESTION_MAX_LABEL = 512
QUESTION_MAX_DECLINE_LABEL = 200

QUESTION_KINDS = ("question", "permission")

# A prompt is chrome, so it lives on the ui-events side channel and is never
# re-sent to the model. Both whitelists below have to agree on this name or
# the row is re-classified somewhere along the way.
AGENT_QUESTION_ROLE = "agent_question"
AGENT_QUESTION_KIND = "agent_question"


def _text(value: Any, limit: int) -> str:
    if isinstance(value, bool) or not isinstance(value, (str, int, float)):
        return ""
    return str(value).strip()[:limit]


def _option(raw: Any) -> dict[str, str] | None:
    if isinstance(raw, str):
        label = _text(raw, QUESTION_MAX_LABEL)
        return {"label": label, "description": ""} if label else None
    if not isinstance(raw, dict):
        return None
    label = _text(raw.get("label"), QUESTION_MAX_LABEL)
    if not label:
        return None
    return {
        "label": label,
        "description": _text(raw.get("description"), QUESTION_MAX_DESCRIPTION),
    }


def question_payload_from_row(raw: Any) -> dict[str, Any] | None:
    """Project one stored ``question`` payload, or ``None``.

    ``None`` is the honest answer for anything this cannot vouch for: an
    absent payload, a non-dict, a missing question text. A card rendered from
    an unvalidated blob would put text in front of the operator that came from
    nowhere — and for a permission decision, a button that says "allow".
    """
    if not isinstance(raw, dict):
        return None

    kind = _text(raw.get("kind"), 32) or "question"
    if kind not in QUESTION_KINDS:
        return None

    questions: list[dict[str, Any]] = []
    entries = raw.get("questions")
    if isinstance(entries, list):
        for entry in entries[:QUESTION_MAX_QUESTIONS]:
            if not isinstance(entry, dict):
                continue
            ask = _text(entry.get("question"), QUESTION_MAX_TEXT)
            if not ask:
                continue
            options: list[dict[str, str]] = []
            raw_options = entry.get("options")
            if isinstance(raw_options, list):
                for option_raw in raw_options[:QUESTION_MAX_OPTIONS]:
                    option = _option(option_raw)
                    if option is not None:
                        options.append(option)
            questions.append(
                {
                    "question": ask,
                    "header": _text(entry.get("header"), QUESTION_MAX_HEADER),
                    "options": options,
                }
            )
    if not questions:
        return None

    return {
        "kind": kind,
        "call_id": _text(raw.get("call_id"), QUESTION_MAX_CALL_ID),
        "pending": raw.get("pending") is not False,
        # opencode halts the run until the request is answered, so a decline
        # has to be as reachable as an accept or the operator cannot escape a
        # prompt they do not understand.
        "decline_label": _text(raw.get("decline_label"), QUESTION_MAX_DECLINE_LABEL),
        "questions": questions,
    }
