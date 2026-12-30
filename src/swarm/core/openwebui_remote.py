"""External Open WebUI remote: list chats, resume, stream.

This talks to a self-hosted **Open WebUI** box over HTTP. It is not
Operating Swarm's own WebUI (os-webui) and must never replace it.
"""

from __future__ import annotations

import json
from http.client import IncompleteRead
import re
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Iterator
from uuid import uuid4

_SEND_TIMEOUT_S = 45.0
_MAX_LIST_PAGES = 8
_PAGE_SIZE = 60


def send_timeout(timeout: float) -> float:
    return timeout if timeout >= 30 else _SEND_TIMEOUT_S


def _remotes():
    from swarm.core import remotes as remotes_core

    return remotes_core


def _filter_session_rows(rows: list[dict[str, Any]], query: str) -> list[dict[str, Any]]:
    needle = (query or "").strip().lower()
    if not needle:
        return rows
    out: list[dict[str, Any]] = []
    for row in rows:
        blob = " ".join(
            str(row.get(key) or "") for key in ("id", "title", "snippet", "channel", "thread_ts")
        )
        if needle in blob.lower():
            out.append(row)
    return out


def _chat_rows(body: Any) -> list[dict[str, Any]]:
    if isinstance(body, list):
        return [item for item in body if isinstance(item, dict)]
    if not isinstance(body, dict):
        return []
    for key in ("chats", "data", "items", "sessions"):
        val = body.get(key)
        if isinstance(val, list):
            return [item for item in val if isinstance(item, dict)]
    if body.get("id") or body.get("chat_id"):
        return [body]
    return []


def _chat_id(row: dict[str, Any]) -> str:
    nested = row.get("chat") if isinstance(row.get("chat"), dict) else {}
    return str(row.get("id") or row.get("chat_id") or nested.get("id") or "").strip()


def _chat_title(row: dict[str, Any]) -> str:
    nested = row.get("chat") if isinstance(row.get("chat"), dict) else {}
    return str(row.get("title") or nested.get("title") or row.get("name") or "").strip()


def _chat_snippet(row: dict[str, Any]) -> str:
    nested = row.get("chat") if isinstance(row.get("chat"), dict) else {}
    preview = row.get("snippet") or row.get("preview") or nested.get("preview") or ""
    if preview:
        return str(preview).strip()[:240]
    messages = nested.get("messages") if isinstance(nested.get("messages"), list) else row.get("messages")
    if isinstance(messages, list):
        for item in reversed(messages):
            if isinstance(item, dict) and item.get("content"):
                return str(item.get("content") or "").strip()[:240]
    return ""


def _chat_updated(row: dict[str, Any]) -> str:
    nested = row.get("chat") if isinstance(row.get("chat"), dict) else {}
    value = row.get("updated_at") or row.get("updatedAt") or nested.get("updated_at") or ""
    return str(value).strip()


def _session_row(row: dict[str, Any]) -> dict[str, Any] | None:
    from swarm.core.remote_harness import remote_session_from_dict

    chat_id = _chat_id(row)
    if not chat_id:
        return None
    title = _chat_title(row) or chat_id
    session = remote_session_from_dict(
        {
            "id": chat_id,
            "title": title,
            "snippet": _chat_snippet(row),
            "source": "openwebui",
            "updated_at": _chat_updated(row),
            "channel": "Open WebUI",
            "thread_ts": chat_id[:64],
        }
    )
    return None if session is None else session.as_dict()


def _auth_detail() -> str:
    return (
        "Open WebUI requires a valid API key. Set remotes.openwebui.api_key or "
        "OPENWEBUI_API_KEY (Open WebUI → Settings → Account → API keys). "
        "This remote is an external Open WebUI instance, not Operating Swarm's WebUI."
    )


def _get_json(spec: Any, path: str, timeout: float) -> Any:
    r = _remotes()
    return r.http_json(
        "GET",
        f"{spec.base_url}{path}",
        headers=r._auth_headers(spec),
        timeout=timeout,
    )


def _list_via_search(spec: Any, query: str, timeout: float) -> Any:
    encoded = urllib.parse.quote(query.strip(), safe="")
    return _get_json(spec, f"/api/v1/chats/search?text={encoded}", timeout)


def _list_page(spec: Any, page: int | None, timeout: float) -> Any:
    if page is None:
        return _get_json(spec, "/api/v1/chats/", timeout)
    return _get_json(spec, f"/api/v1/chats/?page={page}", timeout)


def openwebui_list(spec: Any, timeout: float, query: str = "") -> Any:
    """List Open WebUI chats as resumable sessions. ``query`` filters when many."""
    r = _remotes()
    needle = (query or "").strip()
    result = None
    rows: list[dict[str, Any]] = []
    if needle:
        result = _list_via_search(spec, needle, timeout)
        if result.status in r._UP:
            rows = _chat_rows(result.body)
        elif result.status not in r._AUTH and (result.status is None or result.status == 404):
            result = None
    if result is None:
        result = _list_page(spec, None, timeout)
        if result.status == 404:
            result = _get_json(spec, "/api/chats", timeout)
        if result.status in r._UP:
            rows = _chat_rows(result.body)
            if len(rows) == _PAGE_SIZE:
                for page in range(2, _MAX_LIST_PAGES + 1):
                    extra = _list_page(spec, page, timeout)
                    if extra.status not in r._UP:
                        break
                    more = _chat_rows(extra.body)
                    if not more:
                        break
                    rows.extend(more)
                    if len(more) < _PAGE_SIZE:
                        break
    normalized: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in rows:
        session = _session_row(raw)
        if session is None or session["id"] in seen:
            continue
        seen.add(session["id"])
        normalized.append(session)
    if needle and result is not None and result.status in r._UP:
        # Search endpoint may ignore text; always apply a local filter too.
        normalized = _filter_session_rows(normalized, needle)
    data: dict[str, Any] = {"sessions": normalized, "source": "openwebui"}
    if result is not None and result.status in r._UP:
        return r.OperateResult(
            remote=spec.id or "openwebui",
            op="list",
            ok=True,
            detail=f"listed {len(normalized)} Open WebUI chat(s)",
            http_status=result.status,
            data=data,
        )
    if result is not None and result.status in r._AUTH:
        return r.OperateResult(
            remote=spec.id or "openwebui",
            op="list",
            ok=False,
            detail=_auth_detail(),
            http_status=result.status,
            data=data,
        )
    return r.OperateResult(
        remote=spec.id or "openwebui",
        op="list",
        ok=False,
        detail=(result.error if result is not None else None)
        or f"Open WebUI list failed (http {getattr(result, 'status', None)})",
        http_status=getattr(result, "status", None),
        data=data,
    )


def _openai_messages(payload: Any) -> list[dict[str, str]]:
    chat = payload.get("chat") if isinstance(payload, dict) else None
    root = chat if isinstance(chat, dict) else payload if isinstance(payload, dict) else {}
    raw = root.get("messages")
    out: list[dict[str, str]] = []
    if isinstance(raw, list):
        for item in raw:
            if not isinstance(item, dict):
                continue
            role = str(item.get("role") or "").strip()
            content = str(item.get("content") or "").strip()
            if role in ("user", "assistant", "system") and content:
                out.append({"role": role, "content": content})
        if out:
            return out
    history = root.get("history") if isinstance(root.get("history"), dict) else {}
    hist_msgs = history.get("messages")
    if isinstance(hist_msgs, dict):
        for item in hist_msgs.values():
            if not isinstance(item, dict):
                continue
            role = str(item.get("role") or "").strip()
            content = str(item.get("content") or "").strip()
            if role in ("user", "assistant", "system") and content:
                out.append({"role": role, "content": content})
    return out


def _chat_model(payload: Any) -> str:
    chat = payload.get("chat") if isinstance(payload, dict) else None
    root = chat if isinstance(chat, dict) else payload if isinstance(payload, dict) else {}
    models = root.get("models") or (payload.get("models") if isinstance(payload, dict) else None) or []
    if isinstance(models, list) and models:
        if len(models) != 1:
            return ""
        first = models[0]
        if isinstance(first, str) and first.strip():
            return first.strip()
        if isinstance(first, dict):
            return str(first.get("id") or first.get("name") or "").strip()
    model = root.get("model") or (payload.get("model") if isinstance(payload, dict) else "")
    return str(model or "").strip()


def _finish_reason(event):
    """An explicit non-stop terminator disqualifies a partial answer in any transport."""
    choices = event.get("choices") if isinstance(event, dict) else None
    if isinstance(choices, list) and choices and isinstance(choices[0], dict):
        return choices[0].get("finish_reason")
    return None


def _stream_events(lines, status):
    """Only a complete provider response may be added to the stored chat."""
    stopped = False
    for line in lines:
        text = line.strip()
        if not text or text.startswith((":", "event:", "id:", "retry:")):
            continue
        payload = text.removeprefix("data:").strip()
        if payload == "[DONE]":
            return
        try:
            event = json.loads(payload)
        except json.JSONDecodeError:
            event = None
        if not isinstance(event, dict):
            yield None, status, "Malformed stream"
            return
        reason = _finish_reason(event)
        if reason not in (None, "", "stop"):
            yield None, status, "Incomplete answer"
            return
        stopped = stopped or reason == "stop"
        yield event, status, ""
    if not stopped:
        yield None, status, "Stream closed before completion"


def _delta_from_payload(payload: dict[str, Any]) -> str:
    choices = payload.get("choices")
    if isinstance(choices, list) and choices and isinstance(choices[0], dict):
        choice = choices[0]
        delta = choice.get("delta") if isinstance(choice.get("delta"), dict) else {}
        message = choice.get("message") if isinstance(choice.get("message"), dict) else {}
        text = str(delta.get("content") or message.get("content") or "")
        if text:
            return text
    return str(payload.get("content") or payload.get("text") or payload.get("response") or "")


def _post_events(
    spec: Any,
    url: str,
    body: dict[str, Any],
    timeout: float,
    *,
    accept_sse: bool,
) -> Iterator[tuple[dict[str, Any] | None, int | None, str]]:
    r = _remotes()
    req_headers = dict(r._auth_headers(spec))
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
            if status not in r._UP:
                raw = resp.read()
                text = raw.decode("utf-8", errors="replace") if raw else ""
                parsed: Any = None
                if text.strip():
                    try:
                        parsed = json.loads(text)
                    except json.JSONDecodeError:
                        parsed = None
                err = ""
                if isinstance(parsed, dict):
                    err = str(parsed.get("detail") or parsed.get("error") or parsed.get("message") or "").strip()
                yield (parsed if isinstance(parsed, dict) else None, status, err or f"http {status}")
                return
            if "event-stream" in ctype:
                yield from _stream_events((line.decode("utf-8") for line in resp), status)
                return
            raw = resp.read()
            text = raw.decode("utf-8") if raw else ""
            if text.lstrip().startswith("data:"):
                yield from _stream_events(text.splitlines(), status)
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
                yield (None, status, "Malformed completion")
    except urllib.error.HTTPError as exc:
        raw = exc.read() if hasattr(exc, "read") else b""
        text = raw.decode("utf-8", errors="replace") if raw else ""
        parsed = None
        if text.strip():
            try:
                parsed = json.loads(text)
            except json.JSONDecodeError:
                parsed = None
        err = ""
        if isinstance(parsed, dict):
            err = str(parsed.get("detail") or parsed.get("error") or parsed.get("message") or "").strip()
        yield (parsed if isinstance(parsed, dict) else None, exc.code, err or f"http {exc.code}")
    except (urllib.error.URLError, TimeoutError, OSError, ValueError, IncompleteRead) as exc:
        yield (None, None, f"{type(exc).__name__}: {exc}")


def _persist_completed(
    spec: Any,
    *,
    chat_id: str,
    model: str,
    messages: list[dict[str, str]],
    timeout: float,
) -> bool:
    r = _remotes()
    persisted = r.http_json(
        "POST",
        f"{spec.base_url}/api/chat/completed",
        headers=r._auth_headers(spec),
        body={"chat_id": chat_id, "model": model, "messages": messages, "session_id": "open-swarm"},
        timeout=min(timeout, 8.0),
    )


    return persisted.status in r._UP


def _native_turn_supported(spec: Any, timeout: float) -> bool | None:
    version = _get_json(spec, "/api/version", min(timeout, 4.0))
    value = version.body.get("version") if isinstance(version.body, dict) else None
    match = re.match(r"^v?(\d+)\.(\d+)\.(\d+)", value) if isinstance(value, str) else None
    if version.status != 200 or match is None:
        return None
    return tuple(map(int, match.groups())) >= (0, 13, 5)


def _native_history(payload: Any) -> tuple[str | None, dict[str, Any]]:
    root = payload.get("chat", payload) if isinstance(payload, dict) else {}
    history = root.get("history", {}) if isinstance(root, dict) else {}
    messages = history.get("messages", {}) if isinstance(history, dict) else {}
    return history.get("currentId") if isinstance(history, dict) else None, messages if isinstance(messages, dict) else {}


def _native_tip(parent: str | None, rows: dict[str, Any]) -> str | None:
    """Some versions leave the selected pointer on the user after saving a reply."""
    if not parent and not rows:
        return None
    if not isinstance(parent, str) or not isinstance(rows.get(parent), dict):
        raise ValueError("The selected Open WebUI branch is unavailable.")
    tip = rows[parent]
    if tip.get("role") != "user":
        if tip.get("role") == "assistant" and tip.get("done") is True and str(tip.get("content") or "").strip():
            return parent
        raise ValueError("Select one completed reply in Open WebUI before continuing.")
    replies = [
        key for key, row in rows.items()
        if isinstance(row, dict) and row.get("parentId") == parent
        and row.get("role") == "assistant"
    ]
    if len(replies) == 1:
        reply = rows[replies[0]]
        if reply.get("done") is True and str(reply.get("content") or "").strip():
            return replies[0]
    raise ValueError("Select one completed reply in Open WebUI before continuing.")


def _native_branch(parent: str | None, rows: dict[str, Any]) -> list[dict[str, str]]:
    branch = []
    seen = set()
    while parent:
        if not isinstance(parent, str) or parent in seen or not isinstance(rows.get(parent), dict):
            raise ValueError("Open WebUI could not resolve the selected chat history.")
        seen.add(parent)
        row = rows[parent]
        if row.get("role") in ("system", "user", "assistant") and isinstance(row.get("content"), str):
            branch.append({"role": row["role"], "content": row["content"]})
        parent = row.get("parentId")
    return list(reversed(branch))


def _selected_history(payload: dict, *, native: bool = False) -> tuple[str | None, list[dict[str, str]]]:
    """Read the same selected branch for the screen and either completion protocol."""
    current, rows = _native_history(payload)
    if current or rows:
        tip = _native_tip(current, rows)
        return tip, _native_branch(tip, rows)
    root = payload.get("chat", payload)
    if not isinstance(root, dict):
        raise ValueError("The selected Open WebUI chat is unavailable.")
    history = root.get("history")
    flat = root.get("messages")
    if history is not None and (not isinstance(history, dict) or history.get("messages") != {}):
        raise ValueError("The selected Open WebUI branch is unavailable.")
    if not isinstance(flat, list) and history is None:
        raise ValueError("Open WebUI did not provide a transcript.")
    if native and flat:
        raise ValueError("Open WebUI did not provide a parent for this chat. Nothing was sent.")
    return None, _openai_messages(payload)


def _iter_native_turn(
    spec: Any, path: str, sid: str, loaded: Any, model: str, prompt: str, timeout: float
) -> Iterator[tuple[str, bool, str | None]]:
    r = _remotes()
    try:
        parent, history = _selected_history(loaded, native=True)
    except ValueError as exc:
        yield ("", True, str(exc))
        return
    user_id, assistant_id = str(uuid4()), str(uuid4())
    user_row = {"id": user_id, "role": "user", "content": prompt, "parentId": parent, "models": [model]}
    result = r.http_json(
        "POST",
        f"{spec.base_url}/api/chat/completions",
        headers=r._auth_headers(spec),
        body={
            "model": model, "messages": history + [{"role": "user", "content": prompt}],
            "stream": False, "chat_id": sid, "parent_id": parent,
            "user_message": user_row, "id": assistant_id,
        },
        timeout=timeout,
    )
    if result.status in r._AUTH:
        yield ("", True, _auth_detail())
        return
    if result.status not in r._UP:
        yield ("", True, "Open WebUI did not confirm the send. Reopen the chat before retrying.")
        return
    persisted = _get_json(spec, path, min(timeout, 8.0))
    cursor, saved = _native_history(persisted.body)
    try:
        tip = _native_tip(cursor, saved)
    except ValueError:
        tip = None
    accepted = saved.get(user_id)
    reply = saved.get(assistant_id)
    if (
        persisted.status == 200 and isinstance(persisted.body, dict)
        and _finish_reason(result.body) in (None, "", "stop")
        and (not isinstance(result.body, dict) or result.body.get("model") in (None, "", model))
        and _chat_id(persisted.body) == sid and tip == assistant_id
        and isinstance(accepted, dict) and accepted.get("role") == "user"
        and accepted.get("parentId") == parent
        and accepted.get("models") in (None, [model])
        and accepted.get("content") == prompt and isinstance(reply, dict)
        and reply.get("role") == "assistant" and reply.get("parentId") == user_id
        and reply.get("model") in (None, "", model)
        and reply.get("done") is True and isinstance(reply.get("content"), str) and reply["content"].strip()
    ):
        yield (reply["content"], True, None)
        return
    yield ("", True, "Open WebUI accepted the request, but the exact persisted reply is unconfirmed. Reopen the chat before retrying.")


def iter_openwebui_chat(
    spec: Any,
    prompt: str,
    *,
    session_id: str | None = None,
    remote_model: str = "",
    target: str = "",
    timeout: float = _SEND_TIMEOUT_S,
) -> Iterator[tuple[str, bool, str | None]]:
    """Yield ``(delta, done, error)`` from Open WebUI chat completions.

    Resume key is an existing Open WebUI chat id. Never mints a new chat.
    """
    r = _remotes()
    sid = (session_id or target or "").strip()
    if not sid:
        yield (
            "",
            True,
            (
                "Pick an Open WebUI chat. Operating Swarm does not mint new chats. "
                "Pass session_id as the chat id (list the remote to see available sessions)."
            ),
        )
        return
    if not prompt.strip():
        yield ("", True, "prompt is required")
        return
    chat_timeout = send_timeout(timeout)
    path = f"/api/v1/chats/{urllib.parse.quote(sid, safe='')}"
    loaded = _get_json(spec, path, chat_timeout)
    if loaded.status in r._AUTH:
        yield ("", True, _auth_detail())
        return
    if loaded.status not in r._UP:
        yield (
            "",
            True,
            loaded.error or f"Open WebUI chat {sid} was not found (http {loaded.status})",
        )
        return
    if not isinstance(loaded.body, dict) or _chat_id(loaded.body) != sid:
        yield ("", True, "Open WebUI returned a different chat. Nothing was sent.")
        return
    model = _chat_model(loaded.body)
    if remote_model != "":
        from swarm.core.remote_models import model_error

        error = model_error(spec, remote_model, session_id, chat_timeout)
        if error:
            yield ("", True, error)
            return
        model = remote_model
    elif spec.allowed_models is not None and model not in spec.allowed_models:
        model = ""
    if not model:
        yield ("", True, "Pick one available model for this Open WebUI chat before sending.")
        return
    native = _native_turn_supported(spec, chat_timeout)
    if native is None:
        yield ("", True, "Could not verify the Open WebUI version. Nothing was sent.")
        return
    if native:
        yield from _iter_native_turn(spec, path, sid, loaded.body, model, prompt, chat_timeout)
        return
    try:
        _, history = _selected_history(loaded.body)
    except ValueError as exc:
        yield ("", True, str(exc))
        return
    messages = history + [{"role": "user", "content": prompt}]
    body = {
        "model": model,
        "messages": messages,
        "stream": True,
        "chat_id": sid,
        "session_id": "open-swarm",
    }
    url = f"{spec.base_url}/api/chat/completions"
    assembled = ""
    stream_error = None
    for event, http_status, fail in _post_events(spec, url, body, chat_timeout, accept_sse=True):
        if http_status in r._AUTH:
            yield ("", True, _auth_detail())
            return
        if fail:
            stream_error = fail
            break
        if event is None:
            continue
        if _finish_reason(event) not in (None, "", "stop"):
            stream_error = "Incomplete answer"
            break
        if event.get("model") not in (None, "", model):
            yield ("", True, "Open WebUI reported a different model. Check the chat before retrying.")
            return
        gateway = str(event.get("error") or event.get("detail") or "").strip()
        if gateway and gateway.lower() not in ("false", "0"):
            yield ("", True, f"Open WebUI upstream error: {gateway}")
            return
        delta = _delta_from_payload(event)
        if delta:
            assembled += delta
            yield (delta, False, None)
    # The server may already have accepted the stream. Retrying as a new
    # synchronous completion can create a duplicate native turn.
    if stream_error or not assembled.strip():
        yield ("", True, "Open WebUI did not confirm the reply. Reopen the chat before retrying.")
        return
    messages.append({"role": "assistant", "content": assembled})
    if not _persist_completed(spec, chat_id=sid, model=model, messages=messages, timeout=chat_timeout):
        yield ("", True, "Could not confirm saved history. Reopen the chat before retrying.")
        return
    yield ("", True, None)


def read_openwebui_recent_turns(remote_id: str, chat_id: str, *, timeout: float = 10.0, strict: bool = False) -> list[dict[str, str]]:
    """Read exactly one configured Open WebUI transcript for chat hydration."""
    from swarm.core.native_session_history import verified_rows

    r = _remotes()
    if not chat_id or not r.is_configured(remote_id):
        return verified_rows(None, strict)
    try:
        spec = r.load_remote(remote_id)
    except r.RemoteError:
        return verified_rows(None, strict)
    if (spec.kind or spec.id) != "openwebui" or not spec.base_url:
        return verified_rows(None, strict)
    page = _get_json(spec, f"/api/v1/chats/{urllib.parse.quote(chat_id, safe='')}", timeout)
    if page.status != 200 or not isinstance(page.body, dict) or _chat_id(page.body) != chat_id:
        return verified_rows(None, strict)
    try:
        return _selected_history(page.body)[1]
    except ValueError:
        return verified_rows(None, strict)


def openwebui_send(
    spec: Any,
    prompt: str,
    timeout: float,
    *,
    session_id: str | None = None,
    remote_model: str = "",
    target: str = "",
) -> Any:
    """Send into an existing Open WebUI chat (never mints a new one)."""
    r = _remotes()
    sid = (session_id or target or "").strip()
    if not sid:
        return r.OperateResult(
            remote=spec.id or "openwebui",
            op="send",
            ok=False,
            detail=(
                "Pick an Open WebUI chat. Operating Swarm does not mint new chats. "
                "Pass session_id as the chat id (list the remote to see available sessions)."
            ),
            gap="openwebui_chat_required",
        )
    if not prompt.strip():
        return r.OperateResult(
            remote=spec.id or "openwebui", op="send", ok=False, detail="prompt is required"
        )
    assembled = ""
    error = None
    for delta, done, err in iter_openwebui_chat(
        spec, prompt, session_id=sid, target=target, timeout=timeout, remote_model=remote_model
    ):
        if err:
            error = err
            break
        if delta:
            assembled += delta
        if done:
            break
    if assembled and not error:
        return r.OperateResult(
            remote=spec.id or "openwebui",
            op="send",
            ok=True,
            detail=f"Open WebUI replied in chat {sid}",
            http_status=200,
            data={"response": assembled, "chat_id": sid},
        )
    if error and "API key" in error:
        return r.OperateResult(
            remote=spec.id or "openwebui",
            op="send",
            ok=False,
            detail=error,
            http_status=401,
            gap="openwebui_auth",
        )
    if error and error.startswith("Open WebUI upstream error:"):
        return r.OperateResult(
            remote=spec.id or "openwebui",
            op="send",
            ok=False,
            detail=error,
            data={"error": error},
        )
    if error == "prompt is required":
        return r.OperateResult(
            remote=spec.id or "openwebui", op="send", ok=False, detail=error
        )
    if error and "does not mint" in error:
        return r.OperateResult(
            remote=spec.id or "openwebui",
            op="send",
            ok=False,
            detail=error,
            gap="openwebui_chat_required",
        )
    return r.OperateResult(
        remote=spec.id or "openwebui",
        op="send",
        ok=False,
        detail=error or "Open WebUI send failed",
        data={"chat_id": sid},
    )
