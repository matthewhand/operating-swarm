"""slice 5 — Hermes impl bodies, moved verbatim out of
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
from urllib.parse import quote, urlparse
from uuid import uuid4

import httpx

if TYPE_CHECKING:  # annotations only, never evaluated at runtime
    # These names are used in ANNOTATIONS ONLY -- 'from __future__ import
    # annotations' keeps them strings, never evaluated at runtime -- and a
    # runtime import of swarm.core.remotes here would close the import cycle
    # these modules exist to avoid: their bodies reach remotes through the
    # lazily-imported module object 'R' instead. Without this declaration
    # ruff F821 reports every one of those annotations as an undefined name
    # and a type checker resolves them to nothing.
    from swarm.core.remotes import OperateResult, RemoteSpec

R: Any = importlib.import_module("swarm.core.remotes")

__all__ = ['_hermes_find_job', '_hermes_job_status', '_hermes_job_text', '_hermes_jobs_from', '_hermes_list', '_hermes_poll_run', '_hermes_run_id', '_hermes_send', '_hermes_session_messages', '_hermes_messages_to_transcript', 'read_hermes_recent_turns']


def gateway_base_url(base_url: str) -> str:
    """Resolve a gateway or OpenAI-style base URL to the Hermes gateway root."""
    parsed = urlparse(base_url)
    path = parsed.path.rstrip("/").removesuffix("/v1")
    return parsed._replace(path=path).geturl()


def _hermes_list(spec: RemoteSpec, timeout: float) -> OperateResult:
    headers = R._auth_headers(spec)
    models = R.http_json("GET", f"{spec.base_url}/v1/models", headers=headers, timeout=timeout)
    sessions = R.http_json("GET", f"{spec.base_url}/api/sessions", headers=headers, timeout=timeout)
    jobs = R.http_json("GET", f"{spec.base_url}/api/jobs", headers=headers, timeout=timeout)
    data: dict[str, Any] = {"models": models.body, "sessions": sessions.body, "jobs": jobs.body}
    # Model or job discovery succeeding says nothing about access to sessions.
    rows = sessions.body
    if isinstance(rows, dict):
        rows = next((rows[key] for key in ("data", "sessions", "items") if key in rows), None)
    if sessions.status not in R._UP or not isinstance(rows, list):
        return R.OperateResult(
            remote=spec.id, op="list", ok=False, http_status=sessions.status,
            detail="Could not read Hermes sessions. Check this profile's access.",
            gap="hermes_sessions_unavailable",
        )
    return R.OperateResult(
        remote=spec.id, op="list", ok=True, detail="Listed Hermes sessions",
        http_status=sessions.status, data=data,
    )


def create_hermes_session(spec: RemoteSpec, timeout: float) -> OperateResult:
    sid = f"api_{uuid4().hex}"
    result = R.http_json(
        "POST", f"{gateway_base_url(spec.base_url)}/api/sessions",
        headers=R._auth_headers(spec), timeout=timeout, body={"id": sid},
    )
    payload = result.body if isinstance(result.body, dict) else {}
    session = payload.get("session")
    if result.status == 201 and isinstance(session, dict) and session.get("id") == sid:
        return R.OperateResult(spec.id, "create-session", True, "Created Hermes conversation", data={"session_id": sid})
    if result.status in (405, 501):
        detail = "This Hermes gateway does not support creating conversations here."
    elif result.status in R._AUTH:
        detail = "Hermes refused access. Check this connection in Settings."
    else:
        detail = "Hermes did not confirm creation. Check History before creating another conversation."
    return R.OperateResult(spec.id, "create-session", False, detail, http_status=result.status)


def send_hermes_diagnostic(spec: RemoteSpec, session_id: str, prompt: str, timeout: float) -> OperateResult:
    """Use the session resource API, whose chat endpoint requires an existing ID."""
    op = "diagnostic-send"

    def refuse(detail: str, status: int | None = None) -> OperateResult:
        return R.OperateResult(spec.id, op, False, detail, http_status=status)

    if not prompt.strip():
        return refuse("Enter a test message.")
    if spec.allowed_models is not None:
        return refuse("This profile requires a model selection. Send from its conversation.")
    sid = quote(session_id, safe="")
    url = f"{gateway_base_url(spec.base_url)}/api/sessions/{sid}"
    headers = R._auth_headers(spec)
    deadline = time.monotonic() + timeout
    found = R.http_json("GET", url, headers=headers, timeout=min(timeout, 8.0))
    data = found.body if isinstance(found.body, dict) else {}
    session = data.get("session")
    if found.status != 200 or not isinstance(session, dict) or session.get("id") != session_id:
        return refuse("Hermes could not confirm this conversation. Refresh the list before testing.", found.status)
    if session.get("source") != "api_server":
        return refuse("Use this conversation's original client. Diagnostic send requires an API-owned Hermes conversation.")
    if session.get("archived") or session.get("is_internal_child") or session.get("ended_at"):
        return refuse("Select an active Hermes API conversation before testing.")
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return refuse("Could not verify the conversation within the diagnostic deadline.")
    result = R.http_json("POST", f"{url}/chat", body={"message": prompt}, headers=headers, timeout=remaining)
    payload = result.body if isinstance(result.body, dict) else {}
    if result.status == 404:
        return refuse("The selected Hermes conversation is unavailable. Refresh the list before testing.", result.status)
    if result.status != 200 or payload.get("session_id") != session_id or payload.get("status") != "completed":
        return refuse("Hermes did not confirm completion in this conversation. Check its history before sending again.", result.status)
    return R.OperateResult(spec.id, op, True, "Hermes confirmed completion in the selected conversation.", http_status=200)


def _hermes_run_id(payload: Any) -> str:
    if isinstance(payload, dict):
        for key in ("run_id", "job_id", "id", "jobId", "runId"):
            val = payload.get(key)
            if isinstance(val, (str, int)) and str(val).strip():
                return str(val).strip()
        data = payload.get("data")
        if data is not payload:
            found = _hermes_run_id(data)
            if found:
                return found
    return ""


def _hermes_jobs_from(payload: Any) -> list[dict[str, Any]]:
    if isinstance(payload, list):
        return [item for item in payload if isinstance(item, dict)]
    if not isinstance(payload, dict):
        return []
    for key in ("jobs", "data", "items", "sessions", "runs"):
        val = payload.get(key)
        if isinstance(val, list):
            return [item for item in val if isinstance(item, dict)]
    if _hermes_run_id(payload) or payload.get("status") or payload.get("state"):
        return [payload]
    return []


def _hermes_find_job(payload: Any, run_id: str) -> dict[str, Any] | None:
    needle = (run_id or "").strip()
    if not needle:
        return None
    for job in _hermes_jobs_from(payload):
        if _hermes_run_id(job) == needle:
            return job
    return None


def _hermes_job_text(job: Any) -> str:
    if isinstance(job, str) and job.strip():
        return job.strip()
    if not isinstance(job, dict):
        return ""
    for key in ("output", "result", "text", "response", "content", "message"):
        val = job.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
        nested = _hermes_job_text(val)
        if nested:
            return nested
    choices = job.get("choices")
    if isinstance(choices, list):
        for choice in choices:
            nested = _hermes_job_text(choice)
            if nested:
                return nested
    return ""


def _hermes_job_status(job: Any) -> str:
    if not isinstance(job, dict):
        return ""
    return str(job.get("status") or job.get("state") or "").strip().lower()


def _hermes_reply(job: Any, http_status: int | None) -> str:
    """Messages can be progress notices. Only a terminal state makes one a reply."""
    if not isinstance(job, dict):
        return ""
    state = _hermes_job_status(job)
    if state in ("completed", "complete", "succeeded", "success", "done", "finished"):
        return _hermes_job_text(job)
    if state or http_status == 202:
        return ""
    return _hermes_job_text({key: value for key, value in job.items() if key != "message"})


def _matches_session(job: Any, expected: str | None) -> bool:
    if not expected or not isinstance(job, dict):
        return True
    return all(job.get(key) in (None, "", expected) for key in ("session_id", "sessionId"))


def _hermes_poll_run(
    spec: R.RemoteSpec,
    *,
    run_id: str,
    deadline: float,
    seed: Any = None,
    remote_model: str = "",
    session_id: str | None = None,
) -> tuple[str, str, dict[str, Any] | None]:
    """Poll for output within the send deadline. Returns (text, error, job)."""
    headers = R._auth_headers(spec)
    base_url = (spec.base_url or "").rstrip("/")
    # An admission message is never a completed poll, even if it carries text.
    job = seed if _hermes_job_status(seed) in ("failed", "error", "cancelled", "canceled") else None
    poll_status = None
    while True:
        if job is None:
            key = quote(run_id, safe="")
            for path, detail in (
                (f"{base_url}/v1/runs/{key}", True),
                (f"{base_url}/api/jobs/{key}", True),
                (f"{base_url}/api/jobs", False),
                (f"{base_url}/api/sessions", False),
            ):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                polled = R.http_json(
                    "GET", path, headers=headers, timeout=min(R._HERMES_POLL_HTTP_TIMEOUT_S, remaining)
                )
                if time.monotonic() >= deadline:
                    break
                if polled.status not in R._UP:
                    continue
                found = _hermes_find_job(polled.body, run_id)
                if found is None and detail and isinstance(polled.body, dict):
                    wrapper = any(k in polled.body for k in ("jobs", "sessions", "items", "runs"))
                    body_id = _hermes_run_id(polled.body)
                    if not wrapper and body_id in ("", run_id) and (
                        _hermes_job_text(polled.body) or _hermes_job_status(polled.body)
                    ):
                        found = polled.body
                if found:
                    if not _matches_session(found, session_id):
                        return "", "Hermes reported a different session", None
                    if remote_model and found.get("model") not in (None, "", remote_model):
                        return "", "Hermes reported a different model", None
                    job = found
                    poll_status = polled.status
                    if _hermes_job_text(job) or _hermes_job_status(job) in ("failed", "error", "cancelled", "canceled"):
                        break
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return "", "Hermes run timed out", job
        text = _hermes_reply(job, poll_status)
        status = _hermes_job_status(job)
        if text:
            return text, "", job
        if status in ("failed", "error", "cancelled", "canceled"):
            err = ""
            if isinstance(job, dict):
                err = str(job.get("error") or job.get("message") or "").strip()
            return "", err or f"Hermes run {run_id} ended with status {status}", job
        # Discard progress text so the next iteration always fetches fresh state.
        job = None
        R.interruptible_sleep(min(max(R._HERMES_POLL_INTERVAL_S, 0.0), remaining))


def _hermes_send(
    spec: R.RemoteSpec,
    prompt: str,
    timeout: float,
    *,
    session_id: str | None = None,
    remote_model: str = "",
) -> R.OperateResult:
    if not prompt.strip():
        return R.OperateResult(remote=spec.id, op="send", ok=False, detail="prompt is required")
    headers = R._auth_headers(spec)
    body: dict[str, Any] = {"input": prompt}
    if remote_model == "" and spec.allowed_models is not None:
        return R.OperateResult(
            remote=spec.id, op="send", ok=False,
            detail="Choose a permitted model for this Hermes profile.", gap="remote_model_required",
        )
    if remote_model != "":
        from swarm.core.remote_models import model_error

        error = model_error(spec, remote_model, session_id, timeout)
        if error:
            return R.OperateResult(remote=spec.id, op="send", ok=False, detail=error, gap="remote_model_invalid")
        body["model"] = remote_model
    if session_id:
        body["session_id"] = session_id
    timeout_s = float(timeout or R._OPERATE_SEND_TIMEOUT_S)
    deadline = time.monotonic() + timeout_s
    result = R.http_json(
        "POST",
        f"{spec.base_url}/v1/runs",
        headers=headers,
        body=body,
        timeout=min(timeout_s, 10.0),
    )
    payload = result.body if isinstance(result.body, dict) else {}
    run_id = _hermes_run_id(payload)
    if time.monotonic() >= deadline:
        return R.OperateResult(
            remote=spec.id,
            op="send",
            ok=False,
            detail="Hermes run timed out",
            http_status=result.status,
            data={"run_id": run_id, "job": payload},
            gap="hermes_reply_timeout",
        )
    if result.status in R._AUTH:
        return R.OperateResult(
            remote=spec.id,
            op="send",
            ok=False,
            detail="Hermes POST /v1/runs requires Bearer API_SERVER_KEY",
            http_status=result.status,
            data=result.body,
        )
    if result.status not in R._UP:
        error = payload.get("error")
        code = error.get("code") if isinstance(error, dict) else None
        if result.status == 409 and code == "permission_denied":
            detail = "Hermes denied this connection access to continue the selected conversation. Open it in its original client or start a separate Hermes conversation."
        elif result.status == 409:
            detail = "Hermes refused the selected conversation. Check its state in Hermes before sending again."
        else:
            detail = "Hermes did not confirm the send. Check the selected conversation before sending again."
        return R.OperateResult(
            spec.id, "send", False, detail, http_status=result.status, gap="hermes_send_unconfirmed",
        )
    if not _matches_session(payload, session_id):
        return R.OperateResult(
            remote=spec.id, op="send", ok=False,
            detail="Hermes reported a different session", gap="hermes_session_mismatch",
        )
    if remote_model and payload.get("model") not in (None, "", remote_model):
        return R.OperateResult(
            remote=spec.id, op="send", ok=False, gap="hermes_model_mismatch",
            detail="Hermes reported a different model. Reopen the session before retrying.",
        )
    immediate = _hermes_reply(payload, result.status)
    if immediate:
        return R.OperateResult(
            remote=spec.id,
            op="send",
            ok=True,
            detail="Hermes reply",
            http_status=result.status,
            data={"run_id": run_id, "text": immediate, "response": immediate},
        )
    if not run_id:
        return R.OperateResult(
            remote=spec.id,
            op="send",
            ok=False,
            detail="Hermes POST /v1/runs did not return a run id",
            http_status=result.status,
            data=payload or result.text,
            gap="hermes_run_id_missing",
        )
    text, err, job = _hermes_poll_run(
        spec, run_id=run_id, deadline=deadline, seed=payload, session_id=session_id, remote_model=remote_model
    )
    if remote_model and isinstance(job, dict) and job.get("model") not in (None, "", remote_model):
        return R.OperateResult(
            remote=spec.id, op="send", ok=False, gap="hermes_model_mismatch",
            detail="Hermes reported a different model. Reopen the session before retrying.",
        )
    if text:
        data: dict[str, Any] = {"run_id": run_id, "text": text, "response": text}
        if isinstance(job, dict):
            data["job"] = job
        return R.OperateResult(
            remote=spec.id,
            op="send",
            ok=True,
            detail="Hermes reply",
            http_status=result.status,
            data=data,
        )
    return R.OperateResult(
        remote=spec.id,
        op="send",
        ok=False,
        detail=err or "Hermes run timed out",
        http_status=result.status,
        data={"run_id": run_id, "job": job},
        gap="hermes_reply_timeout" if "timed out" in (err or "") else "hermes_reply_failed",
    )


def _hermes_session_messages(
    spec: R.RemoteSpec, session_id: str, timeout: float
) -> list[dict[str, Any]] | None:
    """GET /api/sessions/{sid}/messages → raw message rows (chat hydration).

    None indicates a failed read. An empty list is a verified empty session.
    """
    base_url = (spec.base_url or "").rstrip("/")
    sid = (session_id or "").strip()
    if not base_url or not sid:
        return None
    result = R.http_json(
        "GET",
        f"{base_url}/api/sessions/{quote(sid, safe='')}/messages",
        headers=R._auth_headers(spec),
        timeout=min(float(timeout or R._OPERATE_TIMEOUT_S), 12.0),
    )
    if result.status not in R._UP:
        return None
    body = result.body
    rows: Any = None
    if not _matches_session(body, sid):
        return None
    if isinstance(body, dict):
        rows = next((body[k] for k in ("data", "messages", "turns") if body.get(k) is not None), None)
    elif isinstance(body, list):
        rows = body
    if not isinstance(rows, list) or any(not isinstance(row, dict) or not _matches_session(row, sid) for row in rows):
        return None
    return [row for row in rows if isinstance(row, dict)]


def _hermes_messages_to_transcript(
    rows: list[dict[str, Any]],
) -> list[dict[str, str]]:
    """Map Hermes messages → ``{role, content}`` transcript rows.

    Only user/assistant prose is rendered; tool call plumbing is not chat.
    Content may be a plain string or a list of ``{text}`` blocks.
    """
    out: list[dict[str, str]] = []
    for row in rows:
        role = str(row.get("role") or "").strip().lower()
        if role not in ("user", "assistant"):
            continue
        content = row.get("content")
        text = ""
        if isinstance(content, str):
            text = content.strip()
        elif isinstance(content, list):
            text = "".join(
                str(part.get("text") or "")
                for part in content
                if isinstance(part, dict) and part.get("text")
            ).strip()
        if text:
            out.append({"role": role, "content": text})
    return out


def read_hermes_recent_turns(
    remote_id: str,
    session_id: str,
    config: dict[str, Any] | None = None,
    timeout: float | None = None,
    *, strict: bool = False,
) -> list[dict[str, str]]:
    """Public hydration hook for chat_thread (Hermes session history).

    Resolves the remote spec (works with the bare kind id the SPA sends),
    fetches the session's messages, and maps them to transcript rows. Strict
    mode distinguishes an unreadable session from a verified empty one.
    """
    from swarm.core.native_session_history import verified_rows
    try:
        cfg = config if config is not None else R.load_raw_config()[0]
        if not R.is_configured(remote_id, cfg):
            return verified_rows(None, strict)
        spec = R.load_remote(remote_id, cfg)
        if spec.kind != "hermes":
            return verified_rows(None, strict)
    except Exception:
        R.logger.debug(
            "hermes hydrate: cannot resolve remote %s", remote_id, exc_info=True
        )
        return verified_rows(None, strict)
    try:
        rows = _hermes_session_messages(
            spec, session_id, timeout or R._OPERATE_TIMEOUT_S
        )
    except Exception:
        R.logger.debug(
            "hermes hydrate: message fetch failed for %s/%s",
            remote_id,
            session_id,
            exc_info=True,
        )
        return verified_rows(None, strict)
    return _hermes_messages_to_transcript(verified_rows(rows, strict))


