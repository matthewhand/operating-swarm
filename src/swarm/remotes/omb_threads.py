"""Exact OpenMousBot thread operations for the signed-in remote controls."""

from __future__ import annotations

import math
import re
import time
from typing import Any

from swarm.core import remotes as R
from swarm.core.remote_impls.omb import (
    _omb_bots_from,
    _omb_is_bot_text,
    _omb_message_text,
    _omb_messages_from,
    _omb_receipt_ids,
)

_NATIVE_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")


def _thread_catalog(payload: Any, bot_id: str) -> tuple[str, dict[str, str]]:
    for bot in _omb_bots_from(payload):
        if not isinstance(bot, dict) or bot.get("id") != bot_id:
            continue
        tasks = bot.get("tasks")
        if not isinstance(tasks, list):
            break
        threads = {}
        for row in tasks:
            if not isinstance(row, dict):
                continue
            thread_id = row.get("threadId") or row.get("id")
            if isinstance(thread_id, str) and _NATIVE_ID.fullmatch(thread_id):
                title = row.get("title")
                threads[thread_id] = (
                    title.strip()
                    if isinstance(title, str) and title.strip()
                    else thread_id
                )
        return str(bot.get("threadId") or ""), threads
    return "", {}


def _thread_messages(payload: Any) -> list[dict[str, Any]]:
    return [row for row in _omb_messages_from(payload) if isinstance(row, dict)]


def _confirmed_reply(
    rows: list[dict[str, Any]],
    user_id: str,
    accepted_turn: str = "",
    *,
    send_id: str = "",
) -> dict[str, Any] | None:
    """Bind a terminal reply to one accepted message, never to prompt text."""
    users = [(i, row) for i, row in enumerate(rows) if row.get("role") == "user"]
    owners = [(i, row) for i, row in users if row.get("id") == user_id]
    if len(owners) != 1:
        return None
    index, user = owners[0]
    if accepted_turn and user.get("turnId") not in (None, "", accepted_turn):
        return None
    turn = accepted_turn or user.get("turnId")
    if turn not in (None, "") and (not isinstance(turn, str) or not turn.strip()):
        return None
    # A known turn can stand in for missing metadata, never conflicting
    # ownership. Some versions put sendId on the user and turnId on the bot.
    if send_id:
        if user.get("sendId") not in (None, "", send_id):
            return None
        matches = [i for i, row in users if row.get("sendId") == send_id]
        if (matches or not turn) and matches != [index]:
            return None
    elif not turn:
        return None
    match = None
    for reply in rows[index + 1 :]:
        if reply.get("role") == "user":
            break
        reply_turn = reply.get("turnId")
        if not isinstance(reply_turn, str) or not reply_turn.strip():
            continue
        if turn:
            if reply_turn != turn or reply.get("parentId") not in (None, "", user_id):
                continue
        elif reply.get("parentId") != user_id:
            continue
        if reply.get("id") and reply.get("turnTerminal") is True and _omb_is_bot_text(reply):
            if match is not None:
                return None
            match = reply
    return match


def operate_omb_thread(
    spec: R.RemoteSpec,
    op: str,
    timeout: float,
    *,
    target: str,
    thread_id: str,
    prompt: str,
    send_id: str,
) -> R.OperateResult:
    scope = {"bot_id": target, "thread_id": thread_id}

    def result(
        ok: bool,
        detail: str,
        status: int | None = None,
        *,
        data: dict[str, Any] | None = None,
        gap: str = "",
    ) -> R.OperateResult:
        return R.OperateResult(
            spec.id,
            op,
            ok,
            detail,
            http_status=status,
            data=scope | (data or {}),
            gap=gap,
        )

    if not _NATIVE_ID.fullmatch(target) or (
        op != "list-threads" and not _NATIVE_ID.fullmatch(thread_id)
    ):
        return result(
            False,
            "Select an exact OpenMousBot bot and thread.",
            gap="omb_explicit_thread_required",
        )
    if op == "send-thread" and (
        not prompt.strip() or not _NATIVE_ID.fullmatch(send_id)
    ):
        return result(
            False,
            "A message and a stable send ID are required.",
            gap="omb_send_id_required",
        )

    base = (spec.base_url or "").rstrip("/")
    headers = R._auth_headers(spec)
    budget = (
        min(timeout, R._OMB_REPLY_TIMEOUT_S)
        if math.isfinite(timeout) and timeout > 0
        else 10.0
    )
    deadline = time.monotonic() + budget

    def request(
        method: str, path: str, body: dict[str, Any] | None = None
    ) -> R.HttpResult:
        remaining = max(deadline - time.monotonic(), 0.01)
        return R.http_json(
            method, base + path, headers=headers, body=body, timeout=min(8.0, remaining)
        )

    listed = request("GET", "/api/bots?messages=0")
    if listed.status != 200:
        return result(
            False, "OpenMousBot could not list the bot’s threads.", listed.status
        )
    active_id, threads = _thread_catalog(listed.body, target)
    if op == "list-threads":
        if not threads:
            return result(
                False, "No threads were reported for this bot.", listed.status
            )
        return result(
            True,
            "Threads loaded.",
            listed.status,
            data={
                "active_thread_id": active_id,
                "threads": [
                    {"id": key, "title": title} for key, title in threads.items()
                ],
            },
        )
    if thread_id not in threads:
        return result(
            False,
            "This thread was not listed for the selected bot.",
            gap="omb_thread_not_owned",
        )

    path = f"/api/threads/{thread_id}/messages?limit=40"
    if op == "open-thread":
        page = request("GET", path)
        if page.status != 200:
            return result(
                False, "OpenMousBot could not open the selected thread.", page.status
            )
        messages = [
            {"id": row["id"], "role": row["role"], "text": _omb_message_text(row)}
            for row in _thread_messages(page.body)
            if row.get("id")
            and row.get("role")
            and _omb_message_text(row)
            and (row.get("role") == "user" or _omb_is_bot_text(row))
        ]
        data: dict[str, Any] = {"messages": messages}
        # Reconcile a lost acknowledgement by reading the original thread.
        # Matching prompt text alone cannot distinguish repeated messages.
        if send_id and _NATIVE_ID.fullmatch(send_id):
            rows = _thread_messages(page.body)
            matching = [
                row
                for row in rows
                if row.get("role") == "user"
                and row.get("sendId") == send_id
                and row.get("id")
            ]
            if len(matching) == 1:
                owner = matching[0]["id"]
                data["user_message_id"] = owner
                reply = _confirmed_reply(rows, owner, send_id=send_id)
                if reply:
                    data.update(
                        confirmed_send_id=send_id, message_id=reply["id"], turn_id=reply["turnId"]
                    )
        return result(True, "Thread opened.", page.status, data=data)

    if op == "activate-thread":
        activated = request(
            "POST", f"/api/bots/{target}/tasks/{thread_id}?messages=0", {}
        )
        body = activated.body if isinstance(activated.body, dict) else {}
        bot = body.get("bot")
        if (
            activated.status != 200
            or not isinstance(bot, dict)
            or bot.get("id") != target
            or bot.get("threadId") != thread_id
        ):
            return result(
                False,
                "OpenMousBot did not confirm this thread as active.",
                activated.status,
            )
        return result(
            True,
            "Thread activated.",
            activated.status,
            data={"active_thread_id": thread_id},
        )

    if op != "send-thread":
        return result(
            False, "Unsupported thread operation.", gap="omb_unknown_operation"
        )
    accepted = request(
        "POST",
        f"/api/bots/{target}/messages",
        {"text": prompt, "threadId": thread_id, "sendId": send_id},
    )
    if accepted.status == 409:
        return result(
            False,
            "OpenMousBot refused this send. Check the selected thread and its activity.",
            409,
            gap="omb_thread_conflict",
        )
    receipt_thread, user_id = _omb_receipt_ids(accepted.body)
    receipt = accepted.body if isinstance(accepted.body, dict) else {}
    user = receipt.get("message")
    if (
        accepted.status != 202
        or receipt_thread != thread_id
        or not user_id
        or not isinstance(user, dict)
        or user.get("role") != "user"
        or user.get("sendId") != send_id
        or (user.get("turnId") and receipt.get("turnId") and user["turnId"] != receipt["turnId"])
    ):
        return result(
            False,
            "The send is unconfirmed. Open this thread to check it or retry with the same send ID.",
            accepted.status,
            gap="omb_thread_receipt_unconfirmed",
        )
    while time.monotonic() < deadline:
        page = request("GET", path)
        if page.status == 200:
            reply = _confirmed_reply(
                _thread_messages(page.body),
                user_id,
                user.get("turnId") or receipt.get("turnId") or "",
                send_id=send_id,
            )
            if reply is not None:
                return result(
                    True,
                    "Reply confirmed on the selected thread.",
                    accepted.status,
                    data={
                        "user_message_id": user_id,
                        "message_id": reply["id"],
                        "turn_id": reply["turnId"],
                        "text": _omb_message_text(reply),
                    },
                )
        R.interruptible_sleep(
            min(R._OMB_POLL_INTERVAL_S, max(0, deadline - time.monotonic()))
        )
    return result(
        False,
        "The message was accepted. Open this thread to check for its reply.",
        accepted.status,
        data={"user_message_id": user_id, "turn_id": user.get("turnId") or receipt.get("turnId")},
        gap="omb_thread_reply_pending",
    )
