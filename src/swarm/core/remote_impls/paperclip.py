"""Paperclip remote — one Paperclip **task** per OS remote seat.

Paperclip is a peer control plane reached through the existing ``remote``
harness seam. It is not a fifth seat kind and not an inference provider, and
this module creates no second registry: it maps Paperclip's own vocabulary
onto :class:`swarm.core.remote_harness.RemoteHarness` operations.

Verified against the *installed* instance's live ``GET /api/openapi.json``
(696 paths, 200 OK) rather than the published reference. The live schema
agrees with the reference on every route bound here and adds one the
reference does not document:

* ``GET  /api/health`` — public liveness, ``{"status": "ok", ...}``.
* ``GET  /api/companies/{companyId}/agents`` — the worker roster.
* ``GET  /api/companies/{companyId}/issues`` — the company's tasks
  (``view`` is the only declared query parameter).
* ``POST /api/companies/{companyId}/issues`` — create one task. The live
  OpenAPI document declares this route with ``201/400/401/403/422`` and an
  **empty** body schema, so no field is contractually guaranteed. The create
  body is therefore built from the *server's own validator* (read out of the
  installed instance, not from the docs): ``title``, ``description``,
  ``idempotencyKey`` and ``allowDuplicate`` are all accepted, and the
  duplicate guard is what makes a second delegation a real second task instead
  of a silent alias — see :func:`_delegation_key`.
* ``GET  /api/issues/{id}`` — task status (``200/401/403/404``).
* ``GET  /api/issues/{id}/runs`` — external runs for the task.
* ``GET  /api/issues/{issueId}/active-run`` — the run executing now, or 404.
* ``POST /api/heartbeat-runs/{runId}/cancel`` — the reference publishes no
  run-cancel route; the live instance has one, with **no request body**.

Two shapes this module refuses to invent:

* **A Paperclip task id is not a native session.** ``sessions`` stays
  ``False``, nothing here returns a ``session_id``, and a task reference is
  namespaced (``paperclip:issue:<id>``) so it can never be read back as a
  stored remote thread.
* **Acceptance is not an answer.** ``send`` returns a receipt naming the
  real task reference and its status. It never synthesises assistant text
  from an acknowledgement, a status log, or a run id.
* **A lost create response is not a refused create.** When the create POST
  comes back with no HTTP status, OS cannot tell "Paperclip refused it" from
  "Paperclip created it and the answer was lost", so the receipt says the
  outcome is **unconfirmed** and repeats the ``idempotencyKey`` rather than
  reporting a failure that invites the blind retry this bridge prevents.
* **A submission is identified by its content, not by its title.** The server
  dedupes creates by *recent open title* (same company, same parent, not
  done/cancelled, created in the last 48h), and OS's title was the prompt
  truncated to 200 characters — so two different prompts that shared a
  200-character prefix silently became one task while the receipt claimed a
  new one. Identity is now the whole submission's digest, sent as
  ``idempotencyKey``, with the title heuristic switched off
  (``allowDuplicate``). The server still honours an idempotency key by
  replaying its original issue, so an OS-level retry cannot duplicate either.

Paperclip owns execution of its own tasks. OS observes; it never calls
``checkout``/``release`` (the external executor's lock) and never triggers a
wakeup, a heartbeat, or an adapter. Those are paid/executing operations and
are out of this bridge's scope.
"""

from __future__ import annotations

import hashlib
import importlib
import re
from contextvars import ContextVar
from datetime import datetime
from typing import Any
from urllib.parse import quote

R: Any = importlib.import_module("swarm.core.remotes")

__all__ = [
    "_paperclip_health",
    "_paperclip_list",
    "_paperclip_send",
    "_paperclip_operate",
    "PAPERCLIP_TASK_PREFIX",
    "paperclip_task_ref",
    "paperclip_task_id_of",
    "paperclip_task_row",
    "paperclip_status_of",
]

# The one namespaced external identity this bridge mints. Namespacing is what
# keeps a task id from being mistaken for ``session_id`` downstream.
PAPERCLIP_TASK_PREFIX = "paperclip:issue:"

# Live routes, named once so a path is never retyped.
_HEALTH_PATH = "/api/health"
_COMPANIES_PATH = "/api/companies"

_TASK_REF_RE = re.compile(r"^paperclip:issue:(?P<task_id>[A-Za-z0-9-]{8,64})$")
_TASK_ID_RE = re.compile(r"^[A-Za-z0-9-]{8,64}$")

# Paperclip issue status values seen in the live schema's enum surface, plus
# the terminal set the bridge maps to OS outcomes.
_TASK_COMPLETED_STATES = frozenset({"done", "completed"})
_TASK_CANCELLED_STATES = frozenset({"cancelled", "canceled"})
_TASK_TERMINAL_STATES = _TASK_COMPLETED_STATES | _TASK_CANCELLED_STATES | {"failed"}

# A *run* row reports the execution lifecycle, and it is the only place a
# cancellation or a failure is recorded. Measured on the live board 2026-10-04:
# `--op cancel-task` is accepted upstream and the run row flips to `cancelled`
# with `errorCode: cancelled`, while the ISSUE row keeps `status: in_progress`
# and `cancelledAt: null`. Reading only the issue row therefore cannot see a
# cancelled execution at all.
_RUN_ACTIVE_STATES = frozenset({"running", "in_progress", "queued", "pending"})
_RUN_CANCELLED_STATES = frozenset({"cancelled", "canceled"})
_RUN_CANCEL_REQUEST_STATES = frozenset({"cancel_requested", "cancelrequested"})
_RUN_FAILED_STATES = frozenset({"failed", "error", "errored", "timeout", "timed_out", "timedout"})


def _base(spec: Any) -> str:
    return str(getattr(spec, "base_url", "") or "").rstrip("/")


def _token(spec: Any) -> str:
    """Bearer value from the canonical env-name secret store, never config text."""
    key = str(getattr(spec, "api_key", "") or "").strip()
    if not key or R._is_unresolved_placeholder(key):
        return ""
    if key.lower().startswith("bearer "):
        key = key[7:].strip()
    return key


def _headers(token: str) -> dict[str, str]:
    # No token means no Authorization header at all. Sending a bare
    # ``Bearer `` is a malformed credential the operator never configured, and
    # the only route that can reach here without one is liveness.
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    return headers


def _env_var_name(spec: Any) -> str:
    env = str(getattr(spec, "api_key_env", "") or "").strip()
    if env:
        return env
    return f"{(getattr(spec, 'id', '') or '').upper()}_API_KEY"


def _settings_action(spec: Any, field: str) -> dict[str, Any]:
    return {
        "kind": "settings",
        "section": "remotes",
        "remote": getattr(spec, "id", "") or "",
        "field": field,
    }


def _auth_gap(spec: Any, op: str, detail: str = "", http_status: int | None = None) -> Any:
    """Missing/rejected credential. Never degrades into a transport error.

    ``http_status`` is passed when a request actually went out, so an
    automation consumer can tell "no key configured" (nothing was sent) from
    "the key was refused" (401 came back).
    """
    env_name = _env_var_name(spec)
    return R.OperateResult(
        remote=getattr(spec, "id", "") or "",
        op=op,
        ok=False,
        detail=detail
        or (
            "Paperclip needs a board API key: set the env var named by this remote's "
            f"api_key_env ({env_name}). OS stores the name, never the token."
        ),
        http_status=http_status,
        gap="paperclip_auth_required",
        action=_settings_action(spec, "api_key_env"),
    )


def _company(spec: Any) -> str:
    return str(getattr(spec, "company_id", "") or "").strip()


def _company_gap(spec: Any, op: str) -> Any:
    """No company scope configured: every company route would 404/403 blind."""
    return R.OperateResult(
        remote=getattr(spec, "id", "") or "",
        op=op,
        ok=False,
        detail=(
            "Paperclip work is company-scoped. Set this remote's company_id "
            "(the exact id, or the slug/name the instance accepts) so discovery "
            "and submission address one company instead of guessing."
        ),
        gap="paperclip_company_required",
        action=_settings_action(spec, "company_id"),
    )


def paperclip_task_ref(task_id: str) -> str:
    """Namespaced external reference. Empty input stays empty."""
    tid = str(task_id or "").strip()
    if not tid:
        return ""
    if tid.startswith(PAPERCLIP_TASK_PREFIX):
        return tid
    return PAPERCLIP_TASK_PREFIX + tid


def paperclip_task_id_of(ref: Any) -> str:
    """Accept a bare id or a namespaced ref; reject anything else.

    Returning ``""`` for a malformed reference is deliberate: a caller that
    sends it onward would otherwise ask Paperclip about an id that was never
    issued, and the resulting 404 would be reported as a missing task rather
    than as the bad input it is.
    """
    raw = str(ref or "").strip()
    if not raw:
        return ""
    if raw.startswith(PAPERCLIP_TASK_PREFIX):
        match = _TASK_REF_RE.match(raw)
        return match.group("task_id") if match else ""
    return raw if _TASK_ID_RE.match(raw) else ""


def _server_message(body: Any, fallback: str) -> str:
    """Paperclip error bodies are ``{"error": "..."}``; never echo a body dump."""
    if isinstance(body, dict):
        for key in ("error", "message", "detail"):
            value = body.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()[:300]
    return fallback


def _call(
    spec: Any,
    method: str,
    path: str,
    *,
    token: str,
    body: Any = None,
    timeout: float = 8.0,
    query: str = "",
) -> Any:
    url = f"{_base(spec)}{path}"
    if query:
        url = f"{url}?{query}"
    return R.http_json(method, url, headers=_headers(token), body=body, timeout=timeout)


def _classify(
    spec: Any,
    op: str,
    result: Any,
    what: str,
    *,
    company_scoped: bool = False,
) -> Any:
    """One place that turns a failed HTTP status into an honest OS outcome.

    The classes stay distinct because the operator's next action differs: a
    missing key is a settings problem, a 403 is a scope problem, a 404 is a
    wrong reference, and anything else is upstream. ``company_scoped`` names
    which route was called instead of sniffing the caller's prose: a 403 on a
    company route is provably about company membership, while a 403 on a bare
    issue route is only known to be *some* authorization refusal — so that
    answer says less rather than guessing which.
    """
    status = getattr(result, "status", None)
    body = getattr(result, "body", None)
    if status == 403:
        return R.OperateResult(
            remote=getattr(spec, "id", "") or "",
            op=op,
            ok=False,
            detail=_server_message(
                body,
                f"Paperclip refused this company ({what}). The credential is valid but "
                "is not a member of the configured company_id.",
            ),
            http_status=status,
            gap="paperclip_company_forbidden" if company_scoped else "paperclip_forbidden",
        )
    if status == 401:
        return _auth_gap(
            spec,
            op,
            detail=_server_message(
                body, f"Paperclip rejected the credential ({what}, http {status})."
            ),
            http_status=status,
        )
    if status == 404:
        return R.OperateResult(
            remote=getattr(spec, "id", "") or "",
            op=op,
            ok=False,
            detail=_server_message(body, f"Paperclip has no such {what} (http 404)."),
            http_status=status,
            gap="paperclip_not_found",
        )
    if status is None:
        return R.OperateResult(
            remote=getattr(spec, "id", "") or "",
            op=op,
            ok=False,
            detail=str(getattr(result, "error", "") or "Paperclip request failed"),
            http_status=None,
            gap="paperclip_unreachable",
        )
    return R.OperateResult(
        remote=getattr(spec, "id", "") or "",
        op=op,
        ok=False,
        detail=_server_message(body, f"Paperclip {what} failed (http {status})."),
        http_status=status,
        gap="paperclip_error",
    )


def _preflight(spec: Any, op: str) -> tuple[str, str, str] | Any:
    """Shared entry guard: company scope, then credential. Returns (company, token)."""
    company = _company(spec)
    if not company:
        return _company_gap(spec, op)
    token = _token(spec)
    if not token:
        return _auth_gap(spec, op)
    return company, token


def _as_rows(payload: Any, *keys: str) -> list[dict[str, Any]]:
    """Rows from a list body, a ``{"data"|"items"|"issues"|"agents": [...]}`` wrapper.

    A body that is neither is not silently treated as "no rows": a malformed
    payload must read as a failure, or an empty company and a broken response
    are indistinguishable.
    """
    if isinstance(payload, list):
        return [row for row in payload if isinstance(row, dict)]
    if isinstance(payload, dict):
        for key in keys:
            nested = payload.get(key)
            if isinstance(nested, list):
                return [row for row in nested if isinstance(row, dict)]
        for key in ("data", "items", "results"):
            nested = payload.get(key)
            if isinstance(nested, list):
                return [row for row in nested if isinstance(row, dict)]
    return []


def paperclip_status_of(task: dict[str, Any]) -> str:
    return str((task or {}).get("status") or "").strip().lower()


def paperclip_task_row(row: Any) -> dict[str, Any] | None:
    """One task row. ``None`` when the payload carries no usable task id.

    Deliberately *not* shaped like a ``RemoteSession``: a Paperclip task has
    no transcript to resume, and publishing it under a session key is how a
    task id would end up in the Sessions control's ``?session=`` parameter.
    """
    if not isinstance(row, dict):
        return None
    task_id = paperclip_task_id_of(row.get("id") or row.get("issueId") or row.get("issue_id"))
    if not task_id:
        return None
    status = paperclip_status_of(row)
    title = str(row.get("title") or "").strip()
    return {
        "task_id": task_id,
        "task_ref": paperclip_task_ref(task_id),
        # Paperclip's own operator-facing handle, carried alongside the uuid so
        # a human comparing OS against the Paperclip UI reads the same label.
        "identifier": str(row.get("identifier") or "").strip()[:64],
        "issue_number": row.get("issueNumber") if isinstance(row.get("issueNumber"), int) else None,
        "title": (title or task_id)[:200],
        "status": status or "unknown",
        "terminal": status in _TASK_TERMINAL_STATES,
        "assignee_agent_id": str(row.get("assigneeAgentId") or "").strip(),
        "assignment_state": ("agent" if row.get("assigneeAgentId") else "user" if row.get("assigneeUserId")
                             else "unassigned" if "assigneeAgentId" in row and "assigneeUserId" in row else "unknown"),
        "updated_at": str(row.get("updatedAt") or "").strip(),
    }


def _agent_row(row: Any) -> dict[str, Any] | None:
    """One Paperclip worker as an agent-selection row.

    Workers belong in agent selection (they are what a task can be assigned
    to), never in the composer provider list: Paperclip workers are not
    inference models.
    """
    if not isinstance(row, dict):
        return None
    agent_id = str(row.get("id") or "").strip()
    if not agent_id:
        return None
    name = str(row.get("name") or row.get("title") or "").strip()
    return {
        "id": agent_id,
        "agent_id": agent_id,
        "label": (name or agent_id)[:120],
        "name": (name or agent_id)[:120],
        "role": str(row.get("role") or "").strip()[:80],
        "status": str(row.get("status") or "").strip().lower(),
        "kind": "paperclip_worker",
    }


def _matches(row: dict[str, Any], query: str) -> bool:
    if not query:
        return True
    needle = query.strip().lower()
    return any(needle in str(value or "").lower() for value in row.values())


def _paperclip_health(spec: Any, timeout: float = R._DEFAULT_TIMEOUT_S) -> Any:
    """Probe the documented route directly.

    The generic prober would ask the spec's default ``/health``, which this
    instance does not serve, so a correct answer would arrive as a 404 and be
    reported as a dead harness.
    """
    result = _call(spec, "GET", _HEALTH_PATH, token=_token(spec), timeout=timeout)
    body = getattr(result, "body", None)
    detail = ""
    if isinstance(body, dict):
        detail = str(body.get("status") or body.get("bootstrapStatus") or "").strip()
    if result.status in R._UP:
        return R.HealthResult(
            remote=getattr(spec, "id", "") or "",
            ok=True,
            state="UP",
            detail=(
                f"Paperclip /api/health is reachable (http {result.status}"
                + (f", status={detail}" if detail else "")
                + ")."
            ),
            http_status=result.status,
            version=str(getattr(spec, "company_name", "") or "") or None,
            url=f"{_base(spec)}{_HEALTH_PATH}",
            remote_kind="paperclip",
        )
    if result.status in R._AUTH:
        # Liveness needs no credential; a 401 here is still a reachable server.
        return R.HealthResult(
            remote=getattr(spec, "id", "") or "",
            ok=True,
            state="DEGRADED",
            detail=(
                f"Paperclip /api/health answered http {result.status}. The server is up; "
                "the credential is not accepted for this instance."
            ),
            http_status=result.status,
            url=f"{_base(spec)}{_HEALTH_PATH}",
            remote_kind="paperclip",
        )
    return R.HealthResult(
        remote=getattr(spec, "id", "") or "",
        ok=False,
        state="DOWN",
        detail=str(getattr(result, "error", "") or f"Paperclip health failed (http {result.status})."),
        http_status=result.status,
        url=f"{_base(spec)}{_HEALTH_PATH}",
        remote_kind="paperclip",
    )


def _paperclip_list(spec: Any, timeout: float, query: str = "") -> Any:
    """Company workers (agent selection) + company tasks (read-only status).

    Tasks are published under ``tasks``, never ``sessions``: this harness has
    no resumable transcript, and the Sessions control is unmounted for it.
    """
    pre = _preflight(spec, "list")
    if isinstance(pre, R.OperateResult):
        return pre
    company, token = pre
    timeout_s = min(float(timeout or R._OPERATE_TIMEOUT_S), 10.0)
    cid = quote(company, safe="")

    agents_result = _call(
        spec, "GET", f"{_COMPANIES_PATH}/{cid}/agents", token=token, timeout=timeout_s
    )
    if agents_result.status not in R._UP:
        return _classify(
            spec, "list", agents_result, "worker discovery", company_scoped=True
        )

    worker_rows = _as_rows(agents_result.body, "agents")
    agents = [row for row in (_agent_row(raw) for raw in worker_rows) if row]
    workers_verified = all(raw.get("companyId") == company for raw in worker_rows)
    tasks_verified = False
    tasks: list[dict[str, Any]] = []
    tasks_detail = ""
    tasks_result = _call(
        spec, "GET", f"{_COMPANIES_PATH}/{cid}/issues", token=token, timeout=timeout_s
    )
    if tasks_result.status in R._UP:
        body = tasks_result.body
        if isinstance(body, dict):
            body = next((body[key] for key in ("issues", "tasks", "data", "items", "results")
                         if isinstance(body.get(key), list)), None)
        if not isinstance(body, list) or any(
            not isinstance(raw, dict) or raw.get("companyId", company) != company for raw in body
        ):
            tasks_detail = "the issue response was malformed or outside the configured company"
        else:
            tasks_verified = all(raw.get("companyId") == company for raw in body)
            tasks = [row for raw in body if (row := paperclip_task_row(raw))]
            if body and not tasks:
                tasks_detail = "the issue response contained no usable task references"
    else:
        # Worker discovery is the seat's identity. Losing the task list is a
        # partial answer, so it is reported as one instead of as "no tasks".
        tasks_detail = _server_message(
            tasks_result.body, f"task list failed (http {tasks_result.status})"
        )

    agents = [row for row in agents if _matches(row, query)]
    tasks = [row for row in tasks if _matches(row, query)]
    ok = tasks_detail == ""
    return R.OperateResult(
        remote=getattr(spec, "id", "") or "",
        op="list",
        ok=ok,
        detail=(
            f"Paperclip listed {len(agents)} worker(s) and {len(tasks)} task(s) for the "
            "configured company. Rows under 'agents' are Paperclip workers for agent "
            "selection; rows under 'tasks' are Paperclip tasks, which are not native "
            "sessions and are never resumable."
        )
        if ok
        else f"Paperclip worker discovery succeeded but {tasks_detail}. No task list is shown rather than an empty one.",
        http_status=agents_result.status,
        data={
            "agents": agents,
            "tasks": tasks,
            "rows_are": "agents",
            "task_unit": "paperclip_issue",
            "task_ref_prefix": PAPERCLIP_TASK_PREFIX,
            "company_id": company,
            "company_verified": tasks_verified,
            "workers_verified": workers_verified,
            "capability_note": (
                "Read-only discovery: listing never submits, assigns, or wakes work."
            ),
        },
    )


def _assignee(spec: Any, target: str, session_id: str | None) -> tuple[str, str]:
    """Resolve the optional worker from the explicit target / stored resume key.

    Returns ``(agent_id, bad_value)``. A malformed value is reported instead
    of being dropped, so an operator never believes a task was assigned.
    """
    for candidate in (target, session_id):
        raw = str(candidate or "").strip()
        if not raw:
            continue
        if raw.startswith("paperclip:worker:"):
            raw = raw.split(":", 2)[2]
        if _TASK_ID_RE.match(raw):
            return raw, ""
        return "", raw
    return str(getattr(spec, "agent", "") or "").strip(), ""


# Optional request identity for the authenticated work inspector. Legacy CLI
# submissions retain their existing replay keys.
reviewed_run = ContextVar("paperclip_reviewed_run", default="")
submission_scope = ContextVar("paperclip_submission", default="")


def _delegation_key(spec_id: str, company: str, prompt: str) -> str:
    """Stable identity for one delegation, as the whole submission.

    The server keeps ``(companyId, idempotencyKey)`` and **replays the original
    issue** for a repeat within its retention window. What it also does, by
    default, is dedupe by *recent open title* — same company, same parent, not
    done/cancelled, created in the last 48h — and OS's title was the prompt cut
    to 200 characters. Two different prompts sharing a prefix therefore aliased
    each other, and the receipt still read like a new task.

    Keying on the whole submission instead fixes both halves at once: a
    different prompt is a different key (no aliasing), and an identical
    resubmission is the same key (a replay instead of a duplicate task). The
    key is namespaced so an operator reading a Paperclip issue can see it came
    from OS, and it stays far below the server's 255-character cap.
    """
    digest = hashlib.sha256(
        "\x1f".join((str(spec_id or ""), str(company or ""), str(prompt or ""))).encode("utf-8")
    ).hexdigest()
    return f"swarm:{digest[:48]}"


def _paperclip_send(
    spec: Any,
    prompt: str,
    timeout: float,
    *,
    session_id: str | None = None,
    target: str = "",
) -> Any:
    """Submit **one** task. Returns a receipt, never a synthesised reply."""
    text = str(prompt or "").strip()
    if not text:
        return R.OperateResult(
            remote=getattr(spec, "id", "") or "",
            op="send",
            ok=False,
            detail="prompt is required to submit a Paperclip task.",
            gap="paperclip_prompt_required",
        )
    pre = _preflight(spec, "send")
    if isinstance(pre, R.OperateResult):
        return pre
    company, token = pre
    agent_id, bad = _assignee(spec, target, session_id)
    if bad:
        return R.OperateResult(
            remote=getattr(spec, "id", "") or "",
            op="send",
            ok=False,
            detail=(
                f"'{bad}' is not a Paperclip worker id. Submit without a target for an "
                "unassigned task, or pass a worker id from the company's agent list."
            ),
            gap="paperclip_worker_invalid",
        )

    remote = getattr(spec, "id", "") or ""
    scope = submission_scope.get()
    identity = f"{remote}\x1f{scope}\x1f{agent_id}" if scope else remote
    delegation_key = _delegation_key(identity, company, text)
    body: dict[str, Any] = {
        "title": text[:200],
        # The title is a 200-character display label, never the identity: the
        # full submission rides in `description` so a task created from a long
        # prompt carries the whole prompt.
        "description": text,
        "idempotencyKey": delegation_key,
        # Bypasses ONLY the recent-open-title guard. An idempotency key still
        # replays its original issue (verified in the server's create service),
        # so switching the title heuristic off costs the retry protection
        # nothing and buys a distinct task per distinct submission.
        "allowDuplicate": True,
    }
    if agent_id:
        body["assigneeAgentId"] = agent_id
    result = _call(
        spec,
        "POST",
        f"{_COMPANIES_PATH}/{quote(company, safe='')}/issues",
        token=token,
        body=body,
        timeout=min(float(timeout or R._OPERATE_SEND_TIMEOUT_S), 30.0),
    )
    if result.status is None:
        # The one create failure where the *outcome* is unknown. The request
        # left this host and no HTTP status came back, so "Paperclip refused
        # it" and "Paperclip created it and the answer was lost" are the same
        # observation. Reporting that as a failed submission invites exactly the
        # blind retry this bridge exists to prevent, so the receipt says
        # UNCONFIRMED instead and carries the ``idempotencyKey`` upstream: the
        # server keeps ``(companyId, idempotencyKey)`` and replays the original
        # issue, so re-sending *this* prompt is safe, while a rewritten prompt
        # is a different submission and correctly becomes a second task.
        return R.OperateResult(
            remote=remote,
            op="send",
            ok=False,
            detail=(
                "Paperclip returned no HTTP status for the submission ("
                f"{str(getattr(result, 'error', '') or 'transport failure')}). Whether "
                "the task was created upstream is UNCONFIRMED — it may exist and be "
                "executing. No task reference can be reported. Do not rewrite the "
                "prompt and resubmit blindly: list the company's tasks first, or "
                "resubmit this exact prompt to replay idempotency key "
                f"{delegation_key} instead of creating a duplicate. Separately, check "
                "that the Paperclip host is up and base_url points at its API."
            ),
            http_status=None,
            gap="paperclip_task_unconfirmed",
            data={
                "source": "paperclip",
                "receipt_only": True,
                "outcome_unconfirmed": True,
                "company_id": company,
                "assignee_agent_id": agent_id,
                "idempotency_key": delegation_key,
                "task_created": False,
                "replayed": False,
                "next_op": "list",
            },
        )
    if result.status not in R._UP:
        return _classify(spec, "send", result, "task submission", company_scoped=True)

    payload = getattr(result, "body", None)
    if not isinstance(payload, dict):
        # A 2xx that is not an object cannot name the task that was created.
        # Reporting success here would hand the operator a reference that does
        # not exist, and a retry would create a duplicate task.
        return R.OperateResult(
            remote=getattr(spec, "id", "") or "",
            op="send",
            ok=False,
            detail=(
                "Paperclip accepted the submission but returned no task object "
                f"(http {result.status}). No task reference can be reported, so the "
                "outcome is unconfirmed — do not retry blindly."
            ),
            http_status=result.status,
            gap="paperclip_task_unconfirmed",
        )
    task = paperclip_task_row(payload) if payload.get("companyId", _company(spec)) == _company(spec) else None
    if task is None:
        return R.OperateResult(
            remote=getattr(spec, "id", "") or "",
            op="send",
            ok=False,
            detail=(
                "Paperclip returned a task object without a usable id, so the created "
                f"task cannot be referenced or re-read (http {result.status}). The "
                "outcome is unconfirmed \u2014 do not retry blindly."
            ),
            http_status=result.status,
            gap="paperclip_task_unconfirmed",
        )

    assigned = task["assignee_agent_id"] or agent_id
    # The server answers a deduplicated create with 200 + `deduplicated: true`
    # and the reason, instead of 201. That is the only evidence of whether a
    # NEW task exists, so it is read rather than assumed: a replayed submission
    # must never be reported as a second, distinct task.
    replayed = bool(payload.get("deduplicated") is True)
    dedupe_reason = str(payload.get("deduplicationReason") or "").strip()
    if replayed:
        detail = (
            f"Paperclip resolved this submission to EXISTING task {task['task_id']} "
            f"(status={task['status']}"
            + (f", assignee={assigned}" if assigned else ", no assignee")
            + (
                f", deduplicated by {dedupe_reason}"
                if dedupe_reason
                else ", deduplicated upstream"
            )
            + "). No new task was created. This is an acceptance receipt, not a "
            "completed task: Paperclip executes its own work. Read status/result "
            f"with --op task --target {task['task_ref']}. Paperclip exposes no chat "
            "transcript for this seat."
        )
    else:
        detail = (
            f"Paperclip accepted task {task['task_id']} (status={task['status']}"
            + (f", assignee={assigned}" if assigned else ", no assignee")
            + "). This is an acceptance receipt, not a completed task: Paperclip "
            "executes its own work. Read status/result with --op task --target "
            f"{task['task_ref']}. Paperclip exposes no chat transcript for this seat."
        )
    return R.OperateResult(
        remote=getattr(spec, "id", "") or "",
        op="send",
        ok=True,
        detail=detail,
        http_status=result.status,
        data={
            # No session_id: a Paperclip task id is not a native session.
            "text": "",
            "response": "",
            "task_id": task["task_id"],
            "task_ref": task["task_ref"],
            "task_identifier": task["identifier"],
            "issue_number": task["issue_number"],
            "task_status": task["status"],
            "task_terminal": task["terminal"],
            "assignee_agent_id": assigned,
            "company_id": company,
            "company_verified": payload.get("companyId") == company,
            "source": "paperclip",
            "awaiting_input": False,
            "receipt_only": True,
            "next_op": f"task --target {task['task_ref']}",
            # Correlation: the identity this submission carried upstream, so a
            # re-read can be tied to the exact delegation that created the task.
            "idempotency_key": delegation_key,
            "task_created": not replayed,
            "replayed": replayed,
            "deduplication_reason": dedupe_reason,
        },
    )


def _run_rows(payload: Any) -> list[dict[str, Any]]:
    out = []
    for raw in _as_rows(payload, "runs"):
        run_id = str(raw.get("runId") or raw.get("id") or "").strip()
        if not run_id:
            continue
        out.append(
            {
                "run_id": run_id,
                "status": str(raw.get("status") or "").strip().lower(),
                "agent_id": str(raw.get("agentId") or "").strip(),
                "started_at": str(raw.get("startedAt") or "").strip(),
                "finished_at": str(raw.get("finishedAt") or "").strip(),
            }
        )
    return out


def _latest_run(runs: list[dict[str, Any]]) -> dict[str, Any]:
    """The newest run row, by start time, ties broken by the order returned.

    Paperclip does not promise an ordering, so an earlier run that finished
    after a later one started must not decide the answer: ``started_at`` is the
    one timestamp every row carries. An empty list answers with ``{}``, and the
    caller treats that exactly like "no runs at all".
    """
    best: dict[str, Any] = {}
    for run in runs:
        if not best or (run.get("started_at") or "") >= (best.get("started_at") or ""):
            best = run
    return best


def _result_text(payload: Any) -> str:
    """External result text, quoted from Paperclip's own record only.

    Acknowledgements, status logs, and issue titles are **not** results: a task
    sitting in a backlog has produced no answer, and rendering its title as one
    is the fabricated-reply failure this bridge exists to avoid.
    """
    if not isinstance(payload, dict):
        return ""
    summary = payload.get("resultSummary") or payload.get("result_summary")
    if isinstance(summary, str) and summary.strip():
        return summary.strip()
    result = payload.get("result")
    if isinstance(result, dict):
        for key in ("summary", "text", "output"):
            value = result.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
    return ""


def _event_instant(raw: Any) -> datetime | None:
    if not isinstance(raw, str):
        return None
    try:
        parsed = datetime.fromisoformat(raw)
        return parsed if parsed.utcoffset() is not None else None
    except ValueError:
        return None


def _comment_result_text(
    spec: Any, task_id: str, run: dict[str, Any], *, token: Any, timeout: float
) -> str:
    """Only a recorded comment from the succeeded run, after it finished."""
    finished = _event_instant(run.get("finished_at"))
    if finished is None:
        return ""
    result = _call(
        spec, "GET", f"/api/issues/{quote(task_id, safe='')}/comments",
        token=token, timeout=timeout,
    )
    if result.status not in R._UP:
        return ""
    latest = finished
    text = ""
    for row in _as_rows(getattr(result, "body", None), "comments"):
        if (
            row.get("deletedAt")
            or row.get("issueId") != task_id
            or row.get("createdByRunId") != run["run_id"]
            or str(row.get("authorType") or "").strip().lower() != "agent"
            or (run.get("agent_id") and row.get("authorAgentId") != run["agent_id"])
        ):
            continue
        recorded = _event_instant(row.get("createdAt"))
        body = row.get("body")
        if recorded is not None and recorded >= latest and isinstance(body, str) and body.strip():
            latest, text = recorded, body.strip()
    return text


def _run_summary_result_text(spec: Any, run_id: str, *, token: Any, timeout: float) -> str:
    """Read the explicit summary from the exact succeeded execution."""
    got = _call(spec, "GET", f"/api/heartbeat-runs/{quote(run_id, safe='')}",
                token=token, timeout=timeout)
    payload = getattr(got, "body", None)
    if (
        got.status not in R._UP
        or not isinstance(payload, dict)
        or (payload.get("runId") or payload.get("id")) != run_id
        or payload.get("status") != "succeeded"
    ):
        return ""
    result_json = payload.get("resultJson")
    summary = result_json.get("summary") if isinstance(result_json, dict) else None
    return summary.strip() if isinstance(summary, str) else ""


def _paperclip_task(spec: Any, task_ref: str, timeout: float) -> Any:
    """Read one task: status, runs, and result **only if Paperclip recorded one**."""
    task_id = paperclip_task_id_of(task_ref)
    if not task_id:
        return R.OperateResult(
            remote=getattr(spec, "id", "") or "",
            op="task",
            ok=False,
            detail=(
                f"'{task_ref}' is not a Paperclip task reference. Use a task id or "
                f"{PAPERCLIP_TASK_PREFIX}<id>."
            ),
            gap="paperclip_task_invalid",
        )
    pre = _preflight(spec, "task")
    if isinstance(pre, R.OperateResult):
        return pre
    _company_id, token = pre
    timeout_s = min(float(timeout or R._OPERATE_TIMEOUT_S), 15.0)

    detail_result = _call(spec, "GET", f"/api/issues/{quote(task_id, safe='')}", token=token, timeout=timeout_s)
    if detail_result.status not in R._UP:
        return _classify(spec, "task", detail_result, "task")
    payload = getattr(detail_result, "body", None)
    if not isinstance(payload, dict):
        return R.OperateResult(
            remote=getattr(spec, "id", "") or "",
            op="task",
            ok=False,
            detail=(
                "Paperclip returned a non-object task body, so its status cannot be read. "
                "Reported as a failure rather than as a task with unknown state."
            ),
            http_status=detail_result.status,
            gap="paperclip_malformed_response",
        )
    task = paperclip_task_row(payload) if payload.get("companyId", _company(spec)) == _company(spec) else None
    if task is None:
        return R.OperateResult(
            remote=getattr(spec, "id", "") or "",
            op="task",
            ok=False,
            detail=(
                "Paperclip's task body carries no usable task id, so the requested "
                f"reference {task_id} cannot be confirmed against it."
            ),
            http_status=detail_result.status,
            gap="paperclip_malformed_response",
        )
    if task["task_id"] != task_id:
        # Stale or forged reference: refuse rather than report another task's
        # status under the id the operator asked for.
        return R.OperateResult(
            remote=getattr(spec, "id", "") or "",
            op="task",
            ok=False,
            detail=(
                f"Paperclip answered for task {task['task_id']} when {task_id} was "
                "requested. Refusing to report one task's state under another's id."
            ),
            http_status=detail_result.status,
            gap="paperclip_task_mismatch",
        )

    runs_result = _call(
        spec, "GET", f"/api/issues/{quote(task_id, safe='')}/runs", token=token, timeout=timeout_s
    )
    runs_body = getattr(runs_result, "body", None)
    if isinstance(runs_body, dict):
        runs_body = next((
            runs_body[key] for key in ("runs", "data", "items", "results")
            if isinstance(runs_body.get(key), list)
        ), None)
    runs = _run_rows(runs_body) if runs_result.status in R._UP and isinstance(runs_body, list) else []
    runs_available = (
        runs_result.status in R._UP
        and isinstance(runs_body, list)
        and len(runs) == len(runs_body)
    )
    if not runs_available:
        runs = []
    active = [run for run in runs if run["status"] in _RUN_ACTIVE_STATES]
    newest = _latest_run(runs)
    terminal = task["terminal"]
    status = task["status"]
    result_text = ""
    result_source = ""
    result_run = ""
    if status in _TASK_COMPLETED_STATES:
        result_text = _result_text(payload)
        if result_text:
            result_source = "issue"
        else:
            succeeded = _latest_run([run for run in runs if run["status"] == "succeeded"])
            if succeeded:
                result_text = _comment_result_text(spec, task_id, succeeded, token=token, timeout=timeout_s)
                if result_text:
                    result_source = "run_comment"
                else:
                    result_text = _run_summary_result_text(spec, succeeded["run_id"], token=token, timeout=timeout_s)
                    if result_text:
                        result_source = "run_summary"
                if result_text:
                    result_run = succeeded["run_id"]
        state = "result" if result_text else "terminal_no_result"
        reason = (
            "Paperclip recorded a result."
            if result_text else "No completed result was verified."
        )
    elif status in _TASK_CANCELLED_STATES or status == "failed":
        state = "failed" if status == "failed" else "cancelled"
        reason = f"Paperclip marked this issue {status}."
    elif not runs_available:
        state = "unknown"
        reason = "Run history is unavailable. Execution status is unknown."
    elif active:
        state = "running"
        reason = "An external run is active."
    elif newest.get("status") in _RUN_CANCEL_REQUEST_STATES:
        state = "cancel_requested"
        reason = f"Cancellation was requested for run {newest['run_id']}. Its stop is still unconfirmed."
    elif newest.get("status") in _RUN_CANCELLED_STATES:
        state = "cancelled"
        reason = f"Paperclip's run {newest['run_id']} ended cancelled. The issue still reads '{status}'."
    elif newest.get("status") in _RUN_FAILED_STATES:
        state = "failed"
        reason = f"Paperclip's run {newest['run_id']} ended in failure. The issue still reads '{status}'."
    elif not runs:
        state = "submitted"
        reason = "It is accepted and not executing yet. A submission receipt is not completion."
    else:
        state = "unknown"
        reason = "No active run was verified for this open issue."

    return R.OperateResult(
        remote=getattr(spec, "id", "") or "",
        op="task",
        ok=True,
        detail=f"Paperclip task {task['task_id']} is {status}. {reason}",
        http_status=detail_result.status,
        data={
            "task_id": task["task_id"],
            "task_ref": task["task_ref"],
            "identifier": task["identifier"],
            "issue_number": task["issue_number"],
            "status": task["status"],
            "terminal": terminal,
            "state": state,
            "title": task["title"],
            "updated_at": task["updated_at"],
            "assignee_agent_id": task["assignee_agent_id"],
            "assignment_state": task["assignment_state"],
            "runs": runs,
            "runs_available": runs_available,
            "active_run": active[0]["run_id"] if len(active) == 1 and not terminal else "",
            "result": result_text,
            "result_source": result_source,
            "result_run": result_run,
            "result_available": bool(result_text),
            "company_id": _company(spec),
            "company_verified": payload.get("companyId") == _company(spec),
            "source": "paperclip",
        },
    )


def _paperclip_cancel_task(spec: Any, task_ref: str, timeout: float) -> Any:
    """Request cancellation of external execution, and report what was confirmed.

    Two different outcomes, kept apart on purpose: stopping OS's own polling
    is local and immediate; confirming that a remote run stopped is an
    upstream fact that this route can only establish when a run exists.
    """
    task_id = paperclip_task_id_of(task_ref)
    if not task_id:
        return R.OperateResult(
            remote=getattr(spec, "id", "") or "",
            op="cancel-task",
            ok=False,
            detail=(
                f"'{task_ref}' is not a Paperclip task reference. Use a task id or "
                f"{PAPERCLIP_TASK_PREFIX}<id>."
            ),
            gap="paperclip_task_invalid",
        )
    pre = _preflight(spec, "cancel-task")
    if isinstance(pre, R.OperateResult):
        return pre
    _company_id, token = pre
    timeout_s = min(float(timeout or R._OPERATE_TIMEOUT_S), 15.0)
    quoted = quote(task_id, safe="")

    active_result = _call(spec, "GET", f"/api/issues/{quoted}/active-run", token=token, timeout=timeout_s)
    if active_result.status not in R._UP:
        # 404 is the documented "no run is executing" answer, not an error.
        if active_result.status == 404:
            return R.OperateResult(
                remote=getattr(spec, "id", "") or "",
                op="cancel-task",
                ok=False,
                detail=(
                    f"Paperclip reports no executing run for task {task_id}. OS stopped "
                    "observing it; there is no external execution to cancel, so this is "
                    "not a confirmed cancellation."
                ),
                http_status=404,
                gap="paperclip_no_active_run",
                data={
                    "task_id": task_id,
                    "task_ref": paperclip_task_ref(task_id),
                    "local_observation_stopped": True,
                    "external_cancellation_confirmed": False,
                },
            )
        return _classify(spec, "cancel-task", active_result, "active run lookup")

    active_body = getattr(active_result, "body", None)
    run_id = str(
        (active_body or {}).get("runId") or (active_body or {}).get("id") or ""
    ).strip() if isinstance(active_body, dict) else ""
    if not run_id:
        return R.OperateResult(
            remote=getattr(spec, "id", "") or "",
            op="cancel-task",
            ok=False,
            detail=(
                "Paperclip's active-run response carries no run id, so OS cannot name "
                "what it would cancel. OS stopped observing; external state is unchanged."
            ),
            http_status=active_result.status,
            gap="paperclip_malformed_response",
            data={
                "task_id": task_id,
                "task_ref": paperclip_task_ref(task_id),
                "local_observation_stopped": True,
                "external_cancellation_confirmed": False,
            },
        )

    if reviewed_run.get() and run_id != reviewed_run.get():
        return R.OperateResult(
            remote=spec.id, op="cancel-task", ok=False, gap="paperclip_run_changed",
            detail="Active run changed. Review the current run before cancelling.",
        )
    cancel_result = _call(
        spec, "POST", f"/api/heartbeat-runs/{quote(run_id, safe='')}/cancel", token=token, timeout=timeout_s
    )
    if cancel_result.status not in R._UP:
        return _classify(spec, "cancel-task", cancel_result, "run cancellation")
    return R.OperateResult(
        remote=getattr(spec, "id", "") or "",
        op="cancel-task",
        ok=True,
        detail=(
            f"Paperclip accepted cancellation of run {run_id} on task {task_id}. That is a "
            "request receipt: re-read the task with --op task --target "
            f"{paperclip_task_ref(task_id)} to see the terminal status."
        ),
        http_status=cancel_result.status,
        data={
            "task_id": task_id,
            "task_ref": paperclip_task_ref(task_id),
            "run_id": run_id,
            "local_observation_stopped": True,
            "external_cancellation_requested": True,
            "external_cancellation_confirmed": False,
        },
    )


_TASK_OPS = {"task": _paperclip_task, "cancel-task": _paperclip_cancel_task}


def _paperclip_operate(
    spec: Any,
    op: str,
    *,
    timeout: float,
    config: dict[str, Any] | None = None,  # noqa: ARG001
    prompt: str = "",  # noqa: ARG001
    target: str = "",
    session_id: str | None = None,
) -> Any:
    """``BoundRemoteHarness.operate`` entry for this harness's own verbs.

    A resume key is accepted as the task reference so the operator's stored
    value is not silently ignored — but a ``session_id`` here is only ever an
    explicit task reference the caller already holds.
    """
    action = (op or "").strip().lower()
    handler = _TASK_OPS.get(action)
    if handler is None:
        from swarm.core.remote_harness import unsupported_operate

        return unsupported_operate("paperclip", op)
    return handler(spec, target or (session_id or ""), timeout)
