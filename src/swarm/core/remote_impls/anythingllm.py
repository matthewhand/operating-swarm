"""slice 5 — AnythingLLM impl bodies, moved verbatim out of
``swarm.core.remotes``. References to other moved names go
through ``R`` (the remotes module object) so monkeypatching on
``remotes`` still lands: behaviorally this is the same code.
"""

from __future__ import annotations

import importlib
from http.client import IncompleteRead
import json
import logging
import os
import re
import socket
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
    from swarm.core.remotes import RemoteSpec

R: Any = importlib.import_module("swarm.core.remotes")

__all__ = ['_anythingllm_chat_body', '_anythingllm_chat_urls', '_anythingllm_delta', '_anythingllm_fetch_threads', '_anythingllm_list', '_anythingllm_post_events', '_anythingllm_send', '_anythingllm_session_row', '_anythingllm_split_session', '_anythingllm_threads_payload', '_parse_sse_json_line', 'filter_anythingllm_sessions', 'iter_anythingllm_chat']


def filter_anythingllm_sessions(
    rows: list[dict[str, Any]], query: str = ""
) -> list[dict[str, Any]]:
    """Client-or-server search over AnythingLLM workspace/thread session rows."""
    needle = (query or "").strip().lower()
    if not needle:
        return list(rows)
    out: list[dict[str, Any]] = []
    for row in rows:
        blob = " ".join(
            str(row.get(key) or "")
            for key in ("id", "title", "snippet", "channel", "thread_ts")
        ).lower()
        if needle in blob:
            out.append(row)
    return out


def _anythingllm_threads_payload(body: Any) -> list[Any]:
    if isinstance(body, list):
        return body
    if isinstance(body, dict):
        nested = body.get("threads") or body.get("data") or body.get("items") or []
        return nested if isinstance(nested, list) else []
    return []


def _anythingllm_fetch_threads(
    spec: R.RemoteSpec, ws_slug: str, timeout: float
) -> list[Any]:
    result = R.http_json(
        "GET",
        f"{spec.base_url}/api/v1/workspace/{quote(ws_slug, safe='')}/threads",
        headers=R._auth_headers(spec),
        timeout=timeout,
    )
    if result.status not in R._UP:
        return []
    return _anythingllm_threads_payload(result.body)


def _anythingllm_session_row(
    *,
    session_id: str,
    title: str,
    snippet: str,
    channel: str,
    thread_ts: str = "",
    updated_at: str = "",
) -> dict[str, Any] | None:
    from swarm.core.remote_harness import remote_session_from_dict

    session = remote_session_from_dict(
        {
            "id": session_id,
            "title": title,
            "snippet": snippet,
            "source": "anythingllm",
            "updated_at": updated_at,
            "channel": channel[:128],
            "thread_ts": thread_ts[:64],
        }
    )
    return None if session is None else session.as_dict()


def _anythingllm_list(
    spec: R.RemoteSpec, timeout: float, query: str = ""
) -> R.OperateResult:
    """List AnythingLLM workspaces and threads as searchable, resumable sessions.

    GET /api/v1/workspaces returns each workspace (optional nested ``threads``).
    A workspace itself is a session (id = slug) so the main chat can be resumed.
    Each thread is ``workspace:thread``. Missing nested threads fall back to
    GET /api/v1/workspace/<slug>/threads. ``query`` filters title/id/channel.
    """
    result = R.http_json(
        "GET",
        f"{spec.base_url}/api/v1/workspaces",
        headers=R._auth_headers(spec),
        timeout=timeout,
    )
    workspaces: Any
    body = result.body
    if isinstance(body, dict):
        workspaces = body.get("workspaces") or body.get("data") or []
    elif isinstance(body, list):
        workspaces = body
    else:
        workspaces = []
    if result.status not in R._UP or not isinstance(workspaces, list):
        workspaces = []
    normalized: list[dict[str, Any]] = []
    seen: set[str] = set()
    for ws in workspaces:
        if not isinstance(ws, dict):
            continue
        ws_slug = str(ws.get("slug") or ws.get("id") or "").strip()
        ws_name = str(ws.get("name") or ws_slug or "workspace").strip()
        if not ws_slug:
            continue
        workspace_row = _anythingllm_session_row(
            session_id=ws_slug,
            title=ws_name,
            snippet="workspace",
            channel=ws_name,
            updated_at=str(ws.get("updatedAt") or ws.get("lastUpdatedAt") or "").strip(),
        )
        if workspace_row is not None and ws_slug not in seen:
            seen.add(ws_slug)
            normalized.append(workspace_row)
        threads = ws.get("threads")
        # An explicit [] is an authoritative empty roster in current
        # AnythingLLM, whose native API has no /threads fallback endpoint.
        # Keep compatibility for older responses that omit the field.
        if not isinstance(threads, list):
            threads = _anythingllm_fetch_threads(spec, ws_slug, timeout)
        for thread in threads:
            if not isinstance(thread, dict):
                continue
            thread_slug = str(thread.get("slug") or thread.get("id") or "").strip()
            if not thread_slug:
                continue
            sid = f"{ws_slug}:{thread_slug}"
            if sid in seen:
                continue
            row = _anythingllm_session_row(
                session_id=sid,
                title=str(thread.get("name") or f"{ws_name} thread").strip(),
                snippet=ws_name,
                channel=ws_name,
                thread_ts=thread_slug,
                updated_at=str(thread.get("updatedAt") or thread.get("updated_at") or "").strip(),
            )
            if row is None:
                continue
            seen.add(sid)
            normalized.append(row)
    normalized = filter_anythingllm_sessions(normalized, query)
    data: dict[str, Any] = {"sessions": normalized, "source": "anythingllm"}
    if result.status in R._UP:
        return R.OperateResult(
            remote=spec.id,
            op="list",
            ok=True,
            detail=(
                f"listed {len(normalized)} AnythingLLM session(s) across "
                f"{len(workspaces)} workspace(s)"
            ),
            http_status=result.status,
            data=data,
        )
    if result.status in R._AUTH:
        return R.OperateResult(
            remote=spec.id,
            op="list",
            ok=False,
            detail=(
                "AnythingLLM /api/v1/workspaces requires a valid API key. "
                "Set remotes.anythingllm.api_key or ANYTHINGLLM_API_KEY "
                "(Settings → API keys on the AnythingLLM box)."
            ),
            http_status=result.status,
            data=data,
        )
    return R.OperateResult(
        remote=spec.id,
        op="list",
        ok=False,
        detail=result.error or f"AnythingLLM list failed (http {result.status})",
        http_status=result.status,
        data=data,
    )


def _anythingllm_split_session(session_id: str) -> tuple[str, str]:
    sid = (session_id or "").strip()
    if ":" in sid:
        ws_slug, _, thread_slug = sid.partition(":")
        return ws_slug.strip(), thread_slug.strip()
    return sid, ""


def _anythingllm_resolve_session(
    spec: RemoteSpec, timeout: float
) -> tuple[str, str]:
    """resolve a session automatically when the caller gave none.

    Order: the remote's wired ``agent`` (Settings → Remotes, wiring —
    beats auto), else the first workspace GET /api/v1/workspaces exposes
    (the same list the UI would offer the user). Returns ``(sid, ws_name)``;
    ``("", "")`` when nothing is wired and no workspace is visible — the
    caller then refuses honestly. Nothing is ever minted.
    """
    wired = (getattr(spec, "agent", "") or "").strip()
    if wired:
        return wired, ""
    result = R.http_json(
        "GET",
        f"{spec.base_url}/api/v1/workspaces",
        headers=R._auth_headers(spec),
        timeout=timeout,
    )
    if result.status not in R._UP:
        return "", ""
    body = result.body
    if isinstance(body, dict):
        workspaces = body.get("workspaces") or body.get("data") or []
    elif isinstance(body, list):
        workspaces = body
    else:
        workspaces = []
    if not isinstance(workspaces, list):
        return "", ""
    for ws in workspaces:
        if not isinstance(ws, dict):
            continue
        slug = str(ws.get("slug") or ws.get("id") or "").strip()
        if not slug:
            continue
        name = str(ws.get("name") or slug).strip()
        return slug, name
    return "", ""


def _anythingllm_chat_urls(spec: RemoteSpec, ws_slug: str, thread_slug: str) -> tuple[str, str]:
    ws_q = quote(ws_slug, safe="")
    thread_q = quote(thread_slug, safe="") if thread_slug else ""
    base = f"{spec.base_url}/api/v1/workspace/{ws_q}"
    if thread_q:
        return f"{base}/thread/{thread_q}/stream-chat", f"{base}/thread/{thread_q}/chat"
    return f"{base}/stream-chat", f"{base}/chat"


def _anythingllm_chat_body(prompt: str, ws_slug: str, thread_slug: str) -> dict[str, Any]:
    body: dict[str, Any] = {"message": prompt, "mode": "chat"}
    if not thread_slug and ws_slug:
        # Workspace-level resume: AnythingLLM keys history by sessionId.
        body["sessionId"] = ws_slug
    return body


def _parse_sse_json_line(line: str) -> dict[str, Any] | None:
    text = (line or "").strip()
    if not text:
        return None
    if text.startswith("data:"):
        text = text[5:].strip()
    if text == "[DONE]":
        return {"close": True}
    if not text:
        return None
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        return None
    return parsed if isinstance(parsed, dict) else None


def _anythingllm_delta(payload: dict[str, Any], assembled: str) -> str:
    text = str(payload.get("textResponse") or payload.get("text") or payload.get("content") or "")
    if not text:
        return ""
    if assembled and text.startswith(assembled):
        return text[len(assembled) :]
    if assembled and assembled.endswith(text):
        return ""
    return text


def iter_anythingllm_chat(
    spec: R.RemoteSpec,
    prompt: str,
    *,
    session_id: str | None = None,
    target: str = "",
    timeout: float = R._ANYTHINGLLM_SEND_TIMEOUT_S,
) -> Any:
    """Yield ``(delta, done, error)`` from AnythingLLM stream-chat (sync fallback).

    Resume key is a workspace slug (main workspace chat) or ``workspace:thread``.
    Never mints a new thread.
    """
    sid = (session_id or target or "").strip()
    ws_slug, thread_slug = _anythingllm_split_session(sid)
    if not ws_slug:
        yield (
            "",
            True,
            (
                "Pick an AnythingLLM workspace or thread. Operating Swarm does not mint "
                "new threads. Pass session_id as workspace or workspace:thread "
                "(list the remote to see available sessions)."
            ),
        )
        return
    if not prompt.strip():
        yield ("", True, "prompt is required")
        return
    chat_timeout = timeout if timeout >= 30 else R._ANYTHINGLLM_SEND_TIMEOUT_S
    stream_url, sync_url = _anythingllm_chat_urls(spec, ws_slug, thread_slug)
    body = _anythingllm_chat_body(prompt, ws_slug, thread_slug)
    assembled = ""
    fallback = False
    # A 2xx response or any upstream JSON error may already represent a
    # dispatched turn, even before the first token. Never repeat the prompt
    # unless the HTTP server definitively says this endpoint is unsupported.
    for event, http_status, fail in _anythingllm_post_events(
        spec, stream_url, body, chat_timeout, accept_sse=True
    ):
        if http_status in R._AUTH:
            yield ("", True, "AnythingLLM chat requires a valid API key (Settings → API keys).")
            return
        if fail:
            if (
                not assembled and event is None
                and http_status in {404, 405, 501}
                and fail == "stream endpoint unsupported"
            ):
                fallback = True
                break
            if event is not None:
                detail = str(event.get("error") or event.get("message") or fail).strip()
                yield ("", True, f"AnythingLLM upstream error: {http_status or ''} {detail}".strip())
                return
            if http_status is not None and 400 <= http_status < 500:
                yield ("", True, f"AnythingLLM upstream error: {fail}")
                return
            yield ("", True, "AnythingLLM delivery status unknown. Check history before sending again; no automatic retry.")
            return
        if event is None:
            continue
        gateway_error = str(event.get("error") or "").strip()
        if gateway_error and gateway_error.lower() not in ("false", "0"):
            yield ("", True, f"AnythingLLM upstream error: {gateway_error}")
            return
        delta = _anythingllm_delta(event, assembled)
        close = bool(event.get("close"))
        if delta:
            assembled += delta
            yield (delta, close, None)
        elif close:
            yield ("", True, None if assembled else "AnythingLLM delivery status unknown. Check history before sending again; no automatic retry.")
        if close:
            return
    if not fallback:
        # EOF without native completion, with or without a partial response,
        # is not success and not permission to run another inference.
        yield ("", True, "AnythingLLM delivery status unknown. Check history before sending again; no automatic retry.")
        return

    # Definitively unsupported streaming endpoint; same exact workspace or
    # thread and identical body. This is not a retry of an accepted request.
    try:
        result = R.http_json(
            "POST",
            sync_url,
            headers=R._auth_headers(spec),
            body=body,
            timeout=chat_timeout,
        )
    except (IncompleteRead, urllib.error.URLError, TimeoutError, OSError, ValueError):
        yield ("", True, "AnythingLLM delivery status unknown. Check history before sending again; no automatic retry.")
        return
    payload = result.body if isinstance(result.body, dict) else {}
    text_response = str(payload.get("textResponse") or payload.get("text") or "").strip()
    gateway_error = str(payload.get("error") or "").strip()
    if result.status in R._AUTH:
        yield ("", True, "AnythingLLM chat requires a valid API key (Settings → API keys).")
        return
    if gateway_error and gateway_error.lower() not in ("false", "0"):
        yield ("", True, f"AnythingLLM upstream error: {gateway_error}")
        return
    if result.status in R._UP and text_response:
        yield (text_response, True, None)
        return
    if result.status is None or result.status in R._UP or result.status >= 500:
        yield ("", True, "AnythingLLM delivery status unknown. Check history before sending again; no automatic retry.")
        return
    yield ("", True, result.error or f"AnythingLLM send failed (http {result.status})")



def _stream_error(raw: bytes, status: int, url: str):
    text = raw.decode("utf-8", errors="replace").strip()
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        parsed = None
    if isinstance(parsed, dict):
        detail = str(parsed.get("error") or parsed.get("message") or "").strip()
        return parsed, status, detail or f"http {status}"
    missing = f"Cannot POST {urlparse(url).path}"
    if status in {404, 405, 501} and text in {"no route", missing, f"<pre>{missing}</pre>"}:
        return None, status, "stream endpoint unsupported"
    return None, status, f"http {status}"


def _anythingllm_post_events(
    spec: R.RemoteSpec,
    url: str,
    body: dict[str, Any],
    timeout: float,
    *,
    accept_sse: bool,
) -> Any:
    """Yield ``(event_dict|None, http_status, error)`` from stream-chat or JSON."""
    req_headers = dict(R._auth_headers(spec))
    req_headers.setdefault("Content-Type", "application/json")
    if accept_sse:
        req_headers["Accept"] = "text/event-stream, application/json"
    data = json.dumps(body).encode("utf-8")
    request = urllib.request.Request(url, data=data, headers=req_headers, method="POST")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(request, timeout=timeout) as resp:
            status = getattr(resp, "status", None) or resp.getcode()
            ctype = str(resp.headers.get("Content-Type") or "").lower()
            if status not in R._UP:
                yield _stream_error(resp.read(), status, url)
                return
            if "event-stream" in ctype:
                buf = b""
                while True:
                    chunk = resp.read(256)
                    if not chunk:
                        break
                    buf += chunk
                    while b"\n" in buf:
                        line, buf = buf.split(b"\n", 1)
                        event = _parse_sse_json_line(line.decode("utf-8", errors="replace"))
                        if event is not None:
                            yield (event, status, "")
                return
            raw = resp.read()
            text = raw.decode("utf-8", errors="replace") if raw else ""
            if text.lstrip().startswith("data:"):
                for line in text.splitlines():
                    event = _parse_sse_json_line(line)
                    if event is not None:
                        yield (event, status, "")
                return
            parsed = None
            if text.strip():
                try:
                    parsed = json.loads(text)
                except json.JSONDecodeError:
                    parsed = None
            if isinstance(parsed, dict):
                yield (parsed, status, "")
            elif text.strip():
                yield ({"textResponse": text.strip()}, status, "")
    except urllib.error.HTTPError as exc:
        try:
            yield _stream_error(exc.read(), exc.code, url)
        except (IncompleteRead, OSError, ValueError) as err:
            yield (None, None, type(err).__name__)
    except (IncompleteRead, urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
        yield (None, None, type(exc).__name__)


def _anythingllm_send(
    spec: R.RemoteSpec,
    prompt: str,
    timeout: float,
    *,
    session_id: str | None = None,
    target: str = "",
) -> R.OperateResult:
    """Send into an existing AnythingLLM workspace or thread (never mints a new one).

    ``session_id`` is a workspace slug (main chat) or ``workspace:thread``.
    Prefers POST .../stream-chat and falls back to .../chat. AnythingLLM
    ``error`` bodies surface, never faked.
    """
    sid = (session_id or target or "").strip()
    auto_selected = False
    ws_name = ""
    if not sid:
        # no explicit session — resolve one automatically (wired agent
        # first, then the first listed workspace). Refuse honestly when neither
        # exists; never mint anything.
        sid, ws_name = _anythingllm_resolve_session(spec, timeout)
        auto_selected = bool(sid)
    ws_slug, thread_slug = _anythingllm_split_session(sid)
    if not ws_slug:
        return R.OperateResult(
            remote=spec.id,
            op="send",
            ok=False,
            detail=(
                "Pick an AnythingLLM workspace or thread. Operating Swarm does not mint "
                "new threads. Pass session_id as workspace or workspace:thread "
                "(list the remote to see available sessions)."
            ),
            gap="anythingllm_thread_required",
        )
    if not prompt.strip():
        return R.OperateResult(remote=spec.id, op="send", ok=False, detail="prompt is required")
    assembled = ""
    error = None
    http_status: int | None = None
    for delta, done, err in iter_anythingllm_chat(
        spec, prompt, session_id=sid, timeout=timeout
    ):
        if err:
            error = err
            break
        if delta:
            assembled += delta
        if done:
            break
    label = thread_slug or ws_slug
    if assembled and not error:
        if auto_selected:
            detail = f"AnythingLLM replied in {ws_name or label} (auto-selected workspace)"
        else:
            detail = f"AnythingLLM replied in {label}"
        return R.OperateResult(
            remote=spec.id,
            op="send",
            ok=True,
            detail=detail,
            http_status=http_status or 200,
            data={"response": assembled, "thread": sid},
        )
    if error and error.startswith("AnythingLLM delivery status unknown"):
        return R.OperateResult(
            remote=spec.id, op="send", ok=False, detail=error,
            gap="anythingllm_delivery_unknown",
            data={"error": error, "thread": sid, "delivery": "unknown", "retry_safe": False},
        )
    if error and "API key" in error:
        return R.OperateResult(
            remote=spec.id,
            op="send",
            ok=False,
            detail=error,
            http_status=401,
        )
    if error and error.startswith("AnythingLLM upstream error:"):
        return R.OperateResult(
            remote=spec.id,
            op="send",
            ok=False,
            detail=error,
            data={"error": error},
        )
    if error and error == "prompt is required":
        return R.OperateResult(remote=spec.id, op="send", ok=False, detail=error)
    if error and "does not mint" in error:
        return R.OperateResult(
            remote=spec.id,
            op="send",
            ok=False,
            detail=error,
            gap="anythingllm_thread_required",
        )
    return R.OperateResult(
        remote=spec.id,
        op="send",
        ok=False,
        detail=error or "AnythingLLM send failed",
    )


