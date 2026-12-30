"""slice 5 — Rakazo impl bodies, moved verbatim out of
``swarm.core.remotes``. References to other moved names go
through ``R`` (the remotes module object) so monkeypatching on
``remotes`` still lands: behaviorally this is the same code.
"""

from __future__ import annotations

import importlib
import json
import logging
import os
import re
import socket
import time
import urllib.error  # noqa: F401
import urllib.request  # noqa: F401
from pathlib import Path  # noqa: F401
from typing import TYPE_CHECKING, Any
from urllib.parse import quote, urlparse, urlunparse  # noqa: F401

import httpx

if TYPE_CHECKING:  # annotations only, never evaluated at runtime
    # These names are used in ANNOTATIONS ONLY -- 'from __future__ import
    # annotations' keeps them strings, never evaluated at runtime -- and a
    # runtime import of swarm.core.remotes here would close the import cycle
    # these modules exist to avoid: their bodies reach remotes through the
    # lazily-imported module object 'R' instead. Without this declaration
    # ruff F821 reports every one of those annotations as an undefined name
    # and a type checker resolves them to nothing.
    from swarm.core.remotes import HttpResult, OperateResult, RemoteSpec

R: Any = importlib.import_module("swarm.core.remotes")

__all__ = ['_rakazo_list', '_rakazo_rpc', '_rakazo_send']


def _rakazo_rpc(spec: RemoteSpec, path: str, payload: dict[str, Any], timeout: float) -> HttpResult:
    url = f"{spec.base_url}{path}"
    headers = dict(R._auth_headers(spec))
    headers.setdefault("Content-Type", "application/json")
    started = time.monotonic()
    # httpx so respx can mock CI; never log header values.
    try:
        with httpx.Client(timeout=timeout, trust_env=False) as client:
            resp = client.post(url, headers=headers, json={"json": payload})
        text = resp.text or ""
        parsed: Any = None
        if text.strip():
            try:
                parsed = resp.json()
            except ValueError:
                parsed = None
        return R.HttpResult(
            status=resp.status_code,
            body=parsed,
            text=text,
            error="" if resp.status_code < 400 else f"http {resp.status_code}",
            url=url,
            latency_ms=round((time.monotonic() - started) * 1000),
            headers={k.lower(): v for k, v in resp.headers.items()},
        )
    except (httpx.HTTPError, OSError, ValueError) as exc:
        return R.HttpResult(
            status=None,
            error=f"{type(exc).__name__}: {exc}",
            url=url,
            latency_ms=round((time.monotonic() - started) * 1000),
        )


def _rakazo_list(spec: RemoteSpec, timeout: float) -> OperateResult:
    result = _rakazo_rpc(spec, "/rpc/bots/list", {}, timeout)
    if result.status in R._UP:
        bots = result.body.get("json") if isinstance(result.body, dict) else result.body
        count = len(bots) if isinstance(bots, list) else "?"
        return R.OperateResult(
            remote=spec.id,
            op="list",
            ok=True,
            detail=f"Rakazo listed {count} bot(s) via POST /rpc/bots/list",
            http_status=result.status,
            data=result.body,
        )
    if result.status in R._AUTH:
        return R.OperateResult(
            remote=spec.id,
            op="list",
            ok=False,
            detail=(
                "Rakazo /rpc/bots/list requires a Better Auth session. "
                "Health (GET /health) is public; R.operate is not. "
                "Export RAKAZO_SESSION_COOKIE and/or RAKAZO_API_KEY "
                "(env/secret-store names only; never persist values)."
            ),
            http_status=result.status,
            data=result.body,
            gap="rakazo_rpc_requires_better_auth_session",
        )
    return R.OperateResult(
        remote=spec.id,
        op="list",
        ok=False,
        detail=result.error or f"Rakazo list failed (http {result.status})",
        http_status=result.status,
        data=result.body or result.text,
        gap="rakazo_rpc_unusable" if result.status is None else "",
    )


def _body_object(result: HttpResult) -> dict[str, Any]:
    body = result.body
    if isinstance(body, dict) and isinstance(body.get("json"), dict):
        return body["json"]
    return {}


def _accepted_without_reply(spec: RemoteSpec, receipt: dict[str, Any], detail: str,
                            *, thread_id: str = "", status: int | None = None) -> OperateResult:
    # The send has happened. A read failure is not a failed dispatch and must
    # never encourage the user or caller to resend. The deterministic chat
    # path renders this as a non-context transport/status event.
    return R.OperateResult(
        remote=spec.id, op="send", ok=False,
        detail=f"Rakazo accepted the message, but {detail}. Check the original bot conversation; do not resend.",
        http_status=status, data={**receipt, "thread_id": thread_id, "accepted": True},
        gap="rakazo_reply_unconfirmed",
    )


def _rakazo_send(spec: RemoteSpec, prompt: str, target: str, timeout: float) -> OperateResult:
    if not prompt.strip():
        return R.OperateResult(remote=spec.id, op="send", ok=False, detail="prompt is required")
    bot_id = (target or "").strip()
    if not bot_id:
        return R.OperateResult(
            remote=spec.id, op="send", ok=False,
            detail="Select a Rakazo bot before sending.", gap="rakazo_bot_required",
        )
    deadline = time.monotonic() + float(timeout)
    result = _rakazo_rpc(
        spec,
        "/rpc/threads/send",
        {"botId": bot_id, "text": prompt},
        max(0.01, min(float(timeout), 30.0)),
    )
    if result.status in R._UP:
        raw = _body_object(result)
        if not (isinstance(raw.get("taskId"), str) and raw["taskId"] and
                isinstance(raw.get("runId"), str) and raw["runId"] and
                type(raw.get("seq")) is int and raw["seq"] >= 0):
            return R.OperateResult(
                spec.id, "send", False,
                "Rakazo did not confirm an identifiable receipt. Check the original bot conversation; do not resend.",
                http_status=result.status, gap="rakazo_send_unconfirmed",
            )
        receipt = {"task_id": raw["taskId"], "run_id": raw["runId"], "seq": raw["seq"]}
        # The native RPC result is a receipt, never an assistant answer.
        # Poll that bot's owned thread, on the same authenticated connection.
        # Only persisted text from this exact run, bot, thread and after the
        # receipt sequence may become conversation context.
        thread_id = ""
        while time.monotonic() < deadline:
            R.raise_if_remote_cancelled()
            remaining = deadline - time.monotonic()
            snapshot_response = _rakazo_rpc(
                spec, "/rpc/threads/get", {"botId": bot_id}, max(0.01, min(remaining, 15.0))
            )
            if snapshot_response.status not in R._UP:
                return _accepted_without_reply(
                    spec, receipt, "the original reply could not be read",
                    thread_id=thread_id, status=snapshot_response.status,
                )
            snapshot = _body_object(snapshot_response)
            sid = snapshot.get("threadId")
            rows = snapshot.get("messages")
            if (snapshot.get("botId") != bot_id or not isinstance(sid, str) or not sid or
                    (thread_id and sid != thread_id) or not isinstance(rows, list)):
                return _accepted_without_reply(
                    spec, receipt, "the returned thread identity could not be verified",
                    thread_id=thread_id, status=snapshot_response.status,
                )
            thread_id = sid
            current = snapshot.get("run")
            active = snapshot.get("activeRuns", [])
            if not isinstance(active, list):
                return _accepted_without_reply(spec, receipt, "the run status could not be verified",
                                               thread_id=thread_id, status=snapshot_response.status)
            matching = [run for run in [current, *active]
                        if isinstance(run, dict) and run.get("id") == receipt["run_id"]]
            states = {run.get("status") for run in matching if isinstance(run.get("status"), str)}
            if states & {"failed", "cancelled"}:
                return _accepted_without_reply(spec, receipt, "the native run did not complete",
                                               thread_id=thread_id, status=snapshot_response.status)
            if states & {"waiting_input", "waiting_takeover"}:
                return _accepted_without_reply(spec, receipt, "the native run needs your input",
                                               thread_id=thread_id, status=snapshot_response.status)
            matched_messages: list[tuple[int, str]] = []
            for row in rows:
                if not isinstance(row, dict):
                    continue
                row_id = row.get("id")
                if (not isinstance(row_id, str) or not row_id or row_id.startswith(("progress:", "subagent:"))
                        or row.get("role") != "bot" or row.get("botId") != bot_id
                        or row.get("threadId") != thread_id or row.get("runId") != receipt["run_id"]
                        or type(row.get("seq")) is not int or row["seq"] <= receipt["seq"]):
                    continue
                blocks = row.get("blocks")
                if not isinstance(blocks, list):
                    continue
                text = "\n".join(block["text"].strip() for block in blocks
                                 if isinstance(block, dict) and block.get("kind") == "text"
                                 and isinstance(block.get("text"), str) and block["text"].strip())
                if text:
                    matched_messages.append((row["seq"], text))
            if matched_messages and (not matching or states == {"completed"}):
                reply = "\n\n".join(text for _, text in sorted(set(matched_messages)))
                return R.OperateResult(
                    remote=spec.id, op="send", ok=True, detail=reply, http_status=snapshot_response.status,
                    data={**receipt, "thread_id": thread_id, "accepted": True, "text": reply},
                )
            R.interruptible_sleep(min(0.4, max(0.0, deadline - time.monotonic())))
        return _accepted_without_reply(spec, receipt, "the reply is still pending",
                                       thread_id=thread_id, status=result.status)
    if result.status in R._AUTH:
        return R.OperateResult(
            remote=spec.id, op="send", ok=False,
            detail="Rakazo refused access. Reconnect its Better Auth session in provider settings. Nothing was sent.",
            http_status=result.status, gap="rakazo_rpc_requires_better_auth_session",
            action=R._settings_action(spec.id),
        )
    if result.status is None:
        return R.OperateResult(
            spec.id, "send", False,
            "Rakazo's send receipt was not received. Check the original bot conversation; do not resend.",
            gap="rakazo_send_unconfirmed",
        )
    return R.OperateResult(
        remote=spec.id,
        op="send",
        ok=False,
        detail=R._unreachable_detail(result, "Rakazo send"),
        http_status=result.status,
    )
