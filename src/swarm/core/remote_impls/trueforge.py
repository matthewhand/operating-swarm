"""slice 5 — TrueForge impl bodies, moved verbatim out of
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
    from swarm.core.remotes import OperateResult, RemoteSpec

R: Any = importlib.import_module("swarm.core.remotes")

__all__ = ['_trueforge_agent_id_shape', '_trueforge_create_session', '_trueforge_list', '_trueforge_required_actions', '_trueforge_resolve_agent_name', '_trueforge_routines', '_trueforge_send', '_trueforge_send_timeout_s', '_trueforge_sessions', '_trueforge_turn_state', '_trueforge_unwired_send', '_trueforge_collect_turn', '_trueforge_resume_pending', '_trueforge_session_turns', '_trueforge_turns_to_transcript', '_normalize_trueforge_catalog_agents', '_normalize_trueforge_catalog_sessions', '_trueforge_catalog_payload', 'read_trueforge_recent_turns', 'trueforge_catalog', 'trueforge_pending_question', 'trueforge_tool_response_body', '_trueforge_sessions_read', '_trueforge_session_rows', '_trueforge_credential_sent', '_trueforge_provable_this_host', '_trueforge_uncredentialed_send_refusal']


def _trueforge_provable_this_host(base_url: str) -> bool:
    """True when ``base_url`` can only mean *this* process's host.

    Deliberately narrower than ``remotes._LOOPBACK_HOSTS``: ``0.0.0.0`` is in
    that set because it is a *bind* address, and #1673/#1823 are precisely
    about a harness bound to it — so as a *destination* it is ambiguous rather
    than local, and it fails closed here. The check runs on the **normalized**
    url, so a container's ``127.0.0.1`` → ``host.docker.internal`` rewrite is
    honoured: inside a container that rewrite means the host gateway, i.e.
    another machine, and a loopback literal must not buy an exemption it
    cannot support."""
    host = (urlparse(R._normalize_base_url(base_url or "")).hostname or "").lower()
    return host in {"127.0.0.1", "localhost", "::1"}


def _trueforge_uncredentialed_send_refusal(spec: RemoteSpec, base_url: str) -> OperateResult | None:
    """Refuse to *start agent work* on a harness OS cannot authenticate to.

    #1673's remediation 3 was "make ``TRUEFORGE_API_KEY`` meaningful", and
    #1823 raised the severity to Critical by confirming the write path: a
    ``400``/``404`` is a *handler* answer, not an auth refusal, and
    ``POST /api/v1/sessions/<id>/turns`` creates **and runs** a turn. A refused
    read is a nuisance; an uncredentialed *write* is OS spending the operator's
    tokens on a host it has not proven is theirs.

    So the rule is narrow on purpose:

    * a resolved credential always passes — the operator's explicit choice wins;
    * a **loopback** harness always passes, so a stock local TrueForge with no
      auth keeps working exactly as before (the shipped default is
      ``http://127.0.0.1:8791`` and must not break);
    * anything else — a LAN name, a public host, ``0.0.0.0``, an unparseable
      url — fails closed, *before the first byte leaves the process*.

    Reads are deliberately not gated: the navbar board still reads, and
    ``_trueforge_list`` already reports that posture as the exposure it is.
    The contract is about the dangerous verb, not about zero traffic.

    A refusal is still a refusal — ``ok is False``, with a reason and the same
    actionable ``action`` the auth-401 legs use, so Settings → Remotes is one
    click away instead of the operator guessing which variable is unset."""
    if _trueforge_credential_sent(spec) or _trueforge_provable_this_host(base_url):
        return None
    env_var = spec.api_key_env or f"{str(getattr(spec, 'id', '') or '').upper()}_API_KEY"
    return R.OperateResult(
        remote=spec.id,
        op="send",
        ok=False,
        detail=(
            f"Refused to start agent work on {base_url}: that address is not provably "
            "this host and the request carried no credential, so the turn would run "
            "anonymously on a harness anyone who can route to it can read and write. "
            "Set the credential — name the env var in Settings → Remotes (e.g. "
            f"{env_var}) and export it — or point the remote at loopback. "
            "No request was sent."
        ),
        data={
            "missing_credential": True,
            "anonymous_write_refused": True,
            "base_url": base_url,
            "credential_sent": False,
        },
        action=R._settings_action(spec.id),
    )


def _trueforge_credential_sent(spec: RemoteSpec) -> bool:
    """True when this request actually carried a credential.

    ``remotes._auth_headers`` sends a bearer only for a *resolved* key — an
    unresolved ``${ENV_VAR}`` is deliberately not sent — so this asks the header
    builder rather than re-deriving the rule, which cannot drift from it."""
    headers = R._auth_headers(spec)
    return bool(headers.get("Authorization") or headers.get("Cookie"))


def _trueforge_auth_remediation(spec: RemoteSpec) -> str:
    """The next action for a data-API 401, naming what the gate really takes.

    "Name the env var and export it" was the whole advice, and it reads as
    though any string in that variable authenticates. Read against the shipped
    TrueForge source that is only half true. ``app.ts`` mounts
    ``createAuthMiddleware`` on ``/api/v1/{agents,sessions,schedules}`` and
    gives ``/api/internal/schedules`` the ``createApiKeyAuthMiddleware`` — the
    only place a static key is compared for equality. So:

    * ``Standalone`` (what ``config.ts`` resolves by default) picks
      ``StandaloneAuthenticator``, which returns a constant context and cannot
      raise, so that mode never answers 401 here at all;
    * ``Oidc`` is the mode that refuses, and it ``jwtVerify``s the bearer
      against the provider JWKS with ``accessToken``/``id_token`` cookies
      accepted as a fallback.

    An operator who followed the old sentence with an arbitrary key on an
    enforcing instance was handed the identical advice a second time, so the
    second half names the token shape rather than implying any string will do.
    The env var still leads, and nothing here claims to detect the mode: OS
    cannot tell a permissive instance from an enforced one.
    """
    env_var = spec.api_key_env or f"{str(getattr(spec, 'id', '') or '').upper()}_API_KEY"
    return (
        f"Name the env var in Settings → Remotes (e.g. {env_var}) and export it before "
        "calling — export the instance's real Bearer token, not an arbitrary string: an "
        "instance that refuses here verifies a user JWT (an accessToken/id_token session "
        "cookie also works). A static API key is only compared for equality on the "
        "internal scheduler route /api/internal/schedules, and an instance left in its "
        "default standalone mode never refuses at all."
    )


def _trueforge_list(spec: RemoteSpec, timeout: float) -> OperateResult:
    base_url = (spec.base_url or "").rstrip("/")
    timeout_s = min(float(timeout or R._OPERATE_TIMEOUT_S), 10.0)
    credentialed = _trueforge_credential_sent(spec)
    result = R.http_json(
        "GET",
        f"{base_url}/api/v1/agents",
        headers=R._auth_headers(spec),
        timeout=timeout_s,
    )
    if result.status in R._UP:
        agents = None
        if isinstance(result.body, dict):
            agents = result.body.get("agents") or result.body.get("data")
        elif isinstance(result.body, list):
            agents = result.body
        count = len(agents) if isinstance(agents, list) else (1 if agents else 0)
        # fetch the real conversation sessions so the navbar History
        # picker resumes actual threads. Best-effort — an unreachable or
        # erroring /api/v1/sessions never fails the agents list, but its
        # *reason* still travels back so a refused read is not read as an
        # empty board (#1673).
        sessions, sessions_posture = _trueforge_sessions_read(spec, timeout_s)
        # these rows are *agents*. A send resume key is a session id, and
        # forwarding a row id as one produced "404 Session not found". Say what
        # the rows are so the caller can tell the two apart.
        payload = result.body if isinstance(result.body, dict) else {"data": result.body}
        detail = (
            f"TrueForge listed {count} agent(s) via GET /api/v1/agents — rows are agents; "
            "send resumes on session_id"
        )
        data: dict[str, Any] = {
            **payload,
            "rows_are": "agents",
            "resume_key": "session_id",
            "sessions": sessions,
            "sessions_posture": sessions_posture,
            "credential_sent": credentialed,
        }
        # #1673 remediation (4), on the *data* API rather than only the health
        # probe: a 2xx that arrived with no credential means every agent row —
        # and, below, every conversation title — was served to a caller that
        # proved nothing. The note is bounded to this observation, in the same
        # words `anonymous_access_note` already uses for /healthz: it cannot
        # claim a stranger on another path would also be admitted.
        if not credentialed:
            detail += (
                " · WARNING: this answer carried no credential, so /api/v1/agents answered "
                "an anonymous request and anyone who can reach this instance reads the same "
                "rows"
            )
            data["anonymous_data_api"] = True
        return R.OperateResult(
            remote=spec.id,
            op="list",
            ok=True,
            detail=detail,
            http_status=result.status,
            data=data,
        )
    if result.status in R._AUTH:
        return R.OperateResult(
            remote=spec.id,
            op="list",
            ok=False,
            # name the env var to export — never "set remotes.<id>.api_key",
            # which reads like the field takes a literal key (persist_remote
            # refuses). The token shape the gate really takes is the helper's.
            detail=(
                f"TrueForge /api/v1/agents requires auth. {_trueforge_auth_remediation(spec)}"
            ),
            http_status=result.status,
            data=result.body,
            action=R._settings_action(spec.id),
        )
    return R.OperateResult(
        remote=spec.id,
        op="list",
        ok=False,
        detail=result.error or f"TrueForge list failed (http {result.status})",
        http_status=result.status,
        data=result.body or result.text,
    )


def _trueforge_turn_state(turn_data: dict[str, Any] | None) -> str:
    """Normalize TrueForge turn ``state`` from a string or ``{"status": ...}`` dict."""
    if not isinstance(turn_data, dict):
        return ""
    raw_state = turn_data.get("state")
    if isinstance(raw_state, dict):
        return str(raw_state.get("status") or raw_state.get("state") or "").strip().lower()
    return str(raw_state or turn_data.get("status") or "").strip().lower()


# TrueForge's built-in clarifying-question tool (RuntimeConfig.ask_user_questions).
_TRUEFORGE_ASK_TOOL_NAMES = frozenset({"ask_user_question"})


def _trueforge_required_actions(turn_data: dict[str, Any] | None) -> list[dict[str, Any]]:
    """Pending actions on a finished turn, normalized (possibly empty).

    TrueForge ends a paused turn ``status: done`` with
    ``state.required_actions`` carrying ``tool.approval_required`` /
    ``tool.response_required`` / ``mcp.auth_required`` entries instead of a
    final model message. A plain completed turn has none.
    """
    if not isinstance(turn_data, dict):
        return []
    state = turn_data.get("state")
    if not isinstance(state, dict):
        return []
    actions = state.get("required_actions")
    if not isinstance(actions, list):
        return []
    return [a for a in actions if isinstance(a, dict)]


def _trueforge_parse_tool_arguments(raw: Any) -> dict[str, Any]:
    """Function-call ``arguments`` are a JSON string (or already a mapping)."""
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw)
        except (TypeError, ValueError):
            return {}
        return parsed if isinstance(parsed, dict) else {}
    return {}


def _trueforge_ask_question_from_action(
    action: dict[str, Any],
    events: list[Any],
    *,
    turn_id: str = "",
) -> dict[str, Any] | None:
    """Map an ``ask_user_question`` ``tool.response_required`` action.

    Returns the local ask-user shape (``{id, ask, choices, other}``) plus the
    resume coordinates needed to answer it, or ``None`` when the pending call
    is not a TrueForge ask-user question.
    """
    if str(action.get("type") or "").strip().lower() != "tool.response_required":
        return None
    thread_id = str(action.get("thread_id") or "main").strip() or "main"
    call_refs = action.get("tool_calls")
    if not isinstance(call_refs, list):
        return None

    # Index model.message tool calls by id so an action ref resolves to the
    # function name + arguments the model actually emitted.
    by_id: dict[str, dict[str, Any]] = {}
    for event in events or []:
        if not isinstance(event, dict):
            continue
        if str(event.get("type") or "").lower() != "model.message":
            continue
        for call in event.get("tool_calls") or []:
            if isinstance(call, dict) and call.get("id"):
                by_id[str(call["id"])] = call

    for ref in call_refs:
        if not isinstance(ref, dict):
            continue
        call_id = str(ref.get("id") or "").strip()
        call = by_id.get(call_id) or {}
        function = call.get("function") if isinstance(call.get("function"), dict) else {}
        name = str(function.get("name") or call.get("name") or "").strip().lower()
        if name not in _TRUEFORGE_ASK_TOOL_NAMES:
            continue
        args = _trueforge_parse_tool_arguments(function.get("arguments"))
        ask = str(args.get("question") or args.get("ask") or "").strip()
        if not ask:
            continue
        raw_options = args.get("options")
        if raw_options is None:
            raw_options = args.get("choices")
        if isinstance(raw_options, str):
            raw_options = [part.strip() for part in raw_options.split(",") if part.strip()]
        choices = (
            [str(opt).strip() for opt in raw_options if str(opt).strip()]
            if isinstance(raw_options, list)
            else []
        )
        return {
            "type": "ask_user_question",
            "action_id": str(action.get("id") or "").strip(),
            "thread_id": thread_id,
            "tool_call_id": call_id,
            "previous_turn_id": str(turn_id or "").strip(),
            "question": {
                "id": call_id or str(action.get("id") or "q"),
                "ask": ask,
                "choices": choices,
                "other": "Other" if choices else "Your answer",
            },
        }
    return None


def trueforge_pending_question(
    turn_data: dict[str, Any] | None,
    events: list[Any] | None = None,
    *,
    turn_id: str = "",
) -> dict[str, Any] | None:
    """First pending ``ask_user_question`` on a paused TrueForge turn, or None."""
    for action in _trueforge_required_actions(turn_data):
        found = _trueforge_ask_question_from_action(action, events or [], turn_id=turn_id)
        if found is not None:
            return found
    return None


def trueforge_tool_response_body(
    *,
    thread_id: str,
    tool_call_id: str,
    content: str,
    previous_turn_id: str = "",
) -> dict[str, Any]:
    """Body to resume a paused TrueForge turn with a client tool response.

    Mirrors the gateway ``UserToolResponseEvent`` input item on
    ``POST /api/v1/sessions/{session_id}/turns``; ``content`` is the answer.
    """
    body: dict[str, Any] = {
        "input": [
            {
                "type": "user.tool_response",
                "thread_id": thread_id or "main",
                "tool_call_id": tool_call_id,
                "content": content,
            }
        ],
        "stream": False,
    }
    if previous_turn_id:
        body["previous_turn_id"] = previous_turn_id
    return body


def _trueforge_sessions_read(
    spec: RemoteSpec, timeout: float
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """``(rows, posture)`` for ``GET /api/v1/sessions``.

    The rows are the old contract — a failure is still an empty list, so a
    broken sessions endpoint never fails the agents list. What changed is that
    the *reason* now travels beside them. Before, a ``401`` and a genuinely
    empty board were the same value, so an instance that had locked its
    conversation API read as "this server has no conversations" in the navbar
    History picker — the exact silence #1673 raised against the health probe.

    ``posture`` is a small, JSON-safe dict: ``state`` is one of ``ok`` /
    ``auth_required`` / ``refused`` / ``unreachable``, ``http_status`` is the
    status actually observed (``None`` for a transport failure), and ``detail``
    is a sentence naming the next action. No body is echoed: these are
    conversation listings.
    """
    base_url = (spec.base_url or "").rstrip("/")
    result = R.http_json(
        "GET",
        f"{base_url}/api/v1/sessions",
        headers=R._auth_headers(spec),
        timeout=timeout,
    )
    if result.status in R._UP:
        return _trueforge_session_rows(result.body), {
            "state": "ok",
            "http_status": result.status,
            "detail": "",
            "credential_sent": _trueforge_credential_sent(spec),
        }
    if result.status in R._AUTH:
        return [], {
            "state": "auth_required",
            "http_status": result.status,
            "detail": (
                f"TrueForge refused GET /api/v1/sessions (http {result.status}), so the "
                "conversations are unread — this is NOT an empty board. "
                f"{_trueforge_auth_remediation(spec)}"
            ),
            "gap": "trueforge_auth_required",
            "action": {"kind": "settings", "section": "remotes", "remote": str(getattr(spec, "id", "") or ""), "field": "api_key_env"},
        }
    if result.status is None:
        return [], {
            "state": "unreachable",
            "http_status": None,
            "detail": f"GET /api/v1/sessions did not answer: {result.error or 'no response'}.",
        }
    return [], {
        "state": "refused",
        "http_status": result.status,
        "detail": f"TrueForge refused GET /api/v1/sessions (http {result.status}).",
    }


def _trueforge_session_rows(body: Any) -> list[dict[str, Any]]:
    """Normalize a ``/api/v1/sessions`` body into picker rows."""
    rows: Any = []
    if isinstance(body, dict):
        rows = body.get("sessions") or body.get("data") or []
    elif isinstance(body, list):
        rows = body
    if not isinstance(rows, list):
        return []
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for row in rows:
        if not isinstance(row, dict):
            continue
        session_id = str(row.get("id") or row.get("session_id") or "").strip()
        if not session_id or session_id in seen:
            continue
        seen.add(session_id)
        agent_raw: Any = row.get("agent")
        if isinstance(agent_raw, dict):
            # the real API nests the agent as {type, id, name} —
            # normalize to its name instead of str()-ed dict garbage.
            agent_raw = agent_raw.get("name") or agent_raw.get("id") or ""
        agent = str(agent_raw or row.get("agent_id") or "").strip()
        metadata = row.get("metadata") if isinstance(row.get("metadata"), dict) else {}
        title = str(
            row.get("title")
            or metadata.get("title")
            or metadata.get("name")
            or (f"{agent} {session_id[:8]}" if agent else session_id)
        ).strip()
        out.append(
            {
                "id": session_id,
                "agent": agent,
                "title": title,
                "created_at": str(row.get("created_at") or row.get("createdAt") or "").strip(),
                # the API exposes per-session recent activity — surface it
                # so the picker can show it instead of an epoch-0 stamp.
                "updated_at": str(row.get("updated_at") or row.get("updatedAt") or "").strip(),
            }
        )
    return out


def _trueforge_sessions(spec: RemoteSpec, timeout: float) -> list[dict[str, Any]]:
    """``GET /api/v1/sessions`` → normalized picker rows.

    Kept as the rows-only view for its one remaining caller, the send
    auto-resume in ``remotes.py``, which wants candidates and nothing else.
    :func:`_trueforge_sessions_read` is the version that also says *why* a read
    produced nothing.
    """
    rows, _posture = _trueforge_sessions_read(spec, timeout)
    return rows


# live check: "Reply with exactly OK" session resumes took 46–59s on
# both TrueForge instances. A 90s SWARM_TRUEFORGE_TIMEOUT leaves ~30s of slack
# and the next slower turn dies as a timeout. The integration floor
# stays 180s; the env var may raise it, not undercut it.
_TRUEFORGE_LOW_TIMEOUT_WARNED = False


def _trueforge_send_floor_s() -> float:
    return float(getattr(R, "_TRUEFORGE_SEND_TIMEOUT_S", 180.0))


def _note_low_trueforge_timeout(raw: str, floor: float) -> None:
    """Warn once per process when the env cap is raised to the send floor."""
    global _TRUEFORGE_LOW_TIMEOUT_WARNED
    if _TRUEFORGE_LOW_TIMEOUT_WARNED:
        return
    _TRUEFORGE_LOW_TIMEOUT_WARNED = True
    R.logger.warning(
        "SWARM_TRUEFORGE_TIMEOUT=%s is below the %.0fs TrueForge send floor "
        "(one-token resume measured 46-59s on #1307); using %.0fs",
        raw,
        floor,
        floor,
    )


def _trueforge_send_timeout_s(timeout: float | None = None, spec: RemoteSpec | None = None) -> float:
    """Send/poll budget for TrueForge LLM turns (not health/list probes).

    ``R.operate()`` send uses ``R._OPERATE_SEND_TIMEOUT_S`` (list stays 8s). Treat
    those generic R.operate defaults as unset and resolve
    ``SWARM_TRUEFORGE_TIMEOUT``, then ``spec.timeout``, then 180s.

    ``SWARM_TRUEFORGE_TIMEOUT`` may raise the budget above the 180s floor. A
    positive value at or below that floor is raised to the floor: a 90s cap
    measured too tight against 46–59s resumes. An explicit per-call
    timeout (anything other than the generic operate defaults) is kept even
    when shorter, so probes and tests can opt out. ``spec.timeout`` is a
    per-remote override and is not floored.
    """
    floor = _trueforge_send_floor_s()
    if timeout is not None:
        try:
            explicit = float(timeout)
        except (TypeError, ValueError):
            explicit = 0.0
        if explicit > 0 and explicit not in {R._OPERATE_TIMEOUT_S, R._OPERATE_SEND_TIMEOUT_S}:
            return explicit
    env_raw = os.environ.get("SWARM_TRUEFORGE_TIMEOUT", "").strip()
    if env_raw:
        try:
            env_val = float(env_raw)
        except ValueError:
            env_val = 0.0
        if env_val > 0:
            if env_val < floor:
                _note_low_trueforge_timeout(env_raw, floor)
                return floor
            return env_val
    spec_timeout = getattr(spec, "timeout", None) if spec is not None else None
    if spec_timeout is not None:
        try:
            spec_val = float(spec_timeout)
            if spec_val > 0:
                return spec_val
        except (TypeError, ValueError):
            pass
    return floor


_TRUEFORGE_ULID_RE = re.compile(r"^[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26}$")


def _trueforge_agent_id_shape(value: str) -> bool:
    """is this key an agent *id* (ULID) rather than a display name?

    TrueForge secondary agents are referenced by 26-char ULID; the session
    create schema rejects a ULID masquerading as ``agent.name`` (HTTP 400).
    Plain test ids like ``agent-1`` and real names stay name-shaped.
    """
    return bool(_TRUEFORGE_ULID_RE.match((value or "").strip()))


def _trueforge_resolve_agent_name(
    spec: R.RemoteSpec, base_url: str, agent_id: str, timeout_s: float
) -> str:
    """look up an agent's display name via ``GET /api/v1/agents``.

    Best-effort: any failure (auth, unreachable, no match) returns ``''`` and
    the caller falls back to the schema-honest ``agent.id`` shape.
    """
    try:
        resp = R.http_json(
            "GET",
            f"{base_url}/api/v1/agents",
            headers=R._auth_headers(spec),
            timeout=min(5.0, timeout_s),
        )
    except Exception:
        return ""
    body = resp.body if isinstance(resp.body, dict) else {}
    rows = body.get("data") if isinstance(body.get("data"), list) else body.get("agents")
    if not isinstance(rows, list):
        return ""
    for row in rows:
        if isinstance(row, dict) and str(row.get("id") or "") == agent_id:
            return str(row.get("name") or "").strip()
    return ""


def _trueforge_create_session(
    spec: R.RemoteSpec, base_url: str, agent_name: str, timeout_s: float
) -> tuple[str, R.OperateResult | None]:
    """``POST /api/v1/sessions`` for one agent. Returns ``(session_id, error)``.

    Both the fresh-send path and the recovery path start sessions the same
    way, so the auth / unreachable / id-missing sentences live here once.
    """
    name = (agent_name or "").strip() or "orchestrator"
    agent: dict[str, str] = {"name": name}
    if _trueforge_agent_id_shape(name):
        # a ULID is an agent id, not a name. Resolve the display name;
        # when that fails, still send the schema-honest ``agent.id`` field.
        resolved = _trueforge_resolve_agent_name(spec, base_url, name, timeout_s)
        if resolved:
            agent["name"] = resolved
        agent["id"] = name
    sess_resp = R.http_json(
        "POST",
        f"{base_url}/api/v1/sessions",
        headers=R._auth_headers(spec),
        body={"agent": agent, "metadata": {}},
        timeout=min(5.0, timeout_s),
    )
    if sess_resp.status in R._AUTH:
        return "", R.OperateResult(
            remote=spec.id,
            op="send",
            ok=False,
            detail=f"TrueForge POST /api/v1/sessions requires auth. {_trueforge_auth_remediation(spec)}",
            http_status=sess_resp.status,
            data=sess_resp.body,
            action=R._settings_action(spec.id),
        )
    if sess_resp.status not in R._UP and sess_resp.status != 201:
        # the gateway answers a bare 400 when the agent payload doesn't
        # match its schema (agent: {name}). Name the schema, the agent we
        # tried, and the gateway's own detail — never a naked "http 400".
        if sess_resp.status == 400:
            gateway = ""
            if isinstance(sess_resp.body, dict):
                gateway = str(
                    sess_resp.body.get("detail")
                    or sess_resp.body.get("error")
                    or sess_resp.body.get("message")
                    or ""
                ).strip()
            elif sess_resp.text:
                gateway = sess_resp.text.strip()[:200]
            detail = (
                f"TrueForge rejected the session create for agent '{name}' (http 400): "
                "the gateway expects {\"agent\": {\"name\": <real agent>}}."
            )
            if gateway:
                detail += f" Gateway said: {gateway}"
            detail += " Check the agent name in Settings → Remotes."
            return "", R.OperateResult(
                remote=spec.id,
                op="send",
                ok=False,
                detail=detail,
                http_status=sess_resp.status,
                data=sess_resp.body or sess_resp.text or None,
            )
        return "", R.OperateResult(
            remote=spec.id,
            op="send",
            ok=False,
            detail=R._unreachable_detail(sess_resp, "TrueForge session create"),
            http_status=sess_resp.status,
            data=sess_resp.body or sess_resp.text or None,
        )
    body = sess_resp.body if isinstance(sess_resp.body, dict) else {}
    sess_id = str(
        (body.get("data") if isinstance(body.get("data"), dict) else {}).get("id")
        or body.get("id")
        or ""
    )
    if not sess_id:
        return "", R.OperateResult(
            remote=spec.id,
            op="send",
            ok=False,
            detail="TrueForge did not return a session id",
            http_status=sess_resp.status,
            data=sess_resp.body,
        )
    return sess_id, None


def _trueforge_unwired_send(spec: R.RemoteSpec, target: str = "") -> bool:
    """this send would use the remote's own name as the agent.

    Auto-resume must not list sessions first — the refusal happens before
    any wire call. A real target or a wired ``spec.agent`` is not a refusal.
    An empty target still defaults to ``orchestrator``.
    """
    agent_name = (
        (target or "").strip()
        or (getattr(spec, "agent", "") or "").strip()
        or "orchestrator"
    )
    ident = str(getattr(spec, "id", "") or "")
    return agent_name == ident or agent_name == "trueforge"


def _trueforge_send(
    spec: R.RemoteSpec,
    prompt: str,
    target: str = "",
    timeout: float | None = None,
    *,
    session_id: str | None = None,
) -> R.OperateResult:
    if not prompt.strip():
        return R.OperateResult(remote=spec.id, op="send", ok=False, detail="prompt is required")
    base_url = (spec.base_url or "").rstrip("/")
    # #1673/#1823: an uncredentialed write to a harness that is not provably
    # this host starts *and runs* a turn. Refuse before any wire call.
    refused = _trueforge_uncredentialed_send_refusal(spec, base_url)
    if refused is not None:
        return refused
    timeout_s = _trueforge_send_timeout_s(timeout, spec)
    start_time = time.monotonic()
    deadline = start_time + timeout_s

    # 1. Session id: reuse or create via POST /api/v1/sessions
    requested_session = (session_id or "").strip()
    sess_id = requested_session
    if not sess_id:
        # a trueforge seat with no agent wired used to pass the
        # REMOTE'S OWN NAME as the agent and eat a bare gateway 400. That is
        # never a valid agent name — fail fast with the rebind path, no wire
        # call at all. (Empty target keeps the legacy "orchestrator" default,
        # which is a real agent in a stock TrueForge install.)
        # uplift: a wired spec.agent outranks both the raw target and
        # the kind default — the operator's declared agent is authoritative
        # for a named instance.
        agent_name = (
            (target or "").strip()
            or (getattr(spec, "agent", "") or "").strip()
            or "orchestrator"
        )
        if _trueforge_unwired_send(spec, target):
            return R.OperateResult(
                remote=spec.id,
                op="send",
                ok=False,
                detail=(
                    "This TrueForge remote has no agent wired — the send would "
                    "use the remote's own name as the agent. Set an agent in "
                    "Settings → Remotes (or pick one from the rail menu)."
                ),
                data={"missing_agent": True, "rejected_agent_name": agent_name},
                action=R._settings_action(spec.id),
            )
        sess_id, err = _trueforge_create_session(spec, base_url, agent_name, timeout_s)
        if err is not None:
            return err

    # 2. POST turn: POST /api/v1/sessions/{session_id}/turns
    remaining = max(1.0, deadline - time.monotonic())
    turn_resp = R.http_json(
        "POST",
        f"{base_url}/api/v1/sessions/{sess_id}/turns",
        headers=R._auth_headers(spec),
        body={
            "input": [{"type": "user.message", "content": prompt}],
            "stream": False,
        },
        timeout=min(5.0, remaining),
    )
    if turn_resp.status in R._AUTH:
        return R.OperateResult(
            remote=spec.id,
            op="send",
            ok=False,
            detail=f"TrueForge POST /turns requires auth. {_trueforge_auth_remediation(spec)}",
            http_status=turn_resp.status,
            data=turn_resp.body,
            action=R._settings_action(spec.id),
        )
    if turn_resp.status not in R._UP and turn_resp.status not in (201, 202):
        if requested_session and turn_resp.status == 404:
            # A picker-selected native session is not an expert id or a
            # request to mint a replacement. Never convert an invalid
            # selection into another native conversation or a second POST.
            return R.OperateResult(
                remote=spec.id, op="send", ok=False,
                detail=f"Selected TrueForge session '{requested_session}' is unavailable. No new session was created and no other conversation was sent the message. Reopen History to select an existing session, or explicitly start a new one.",
                http_status=404,
                data={"requested_session_id":requested_session,"session_created":False},
                gap="trueforge_no_session",
            )
        else:
            return R.OperateResult(
                remote=spec.id,
                op="send",
                ok=False,
                detail=R._unreachable_detail(turn_resp, "TrueForge turn create"),
                http_status=turn_resp.status,
                data=turn_resp.body or turn_resp.text or None,
            )
    return _trueforge_collect_turn(
        spec,
        base_url,
        sess_id,
        turn_resp,
        deadline=deadline,
        timeout_s=timeout_s,
    )


def _trueforge_root_text(event: Any) -> str:
    if not isinstance(event, dict) or event.get("thread_id") not in (None, "", "main"):
        return ""
    if str(event.get("type") or "").lower() not in ("model.message","assistant.message","model_message","message"):
        return ""
    content = event.get("content")
    if isinstance(content, str) and content.strip():
        return content.strip()
    if isinstance(content, list):
        parts = []
        for part in content:
            if not isinstance(part, dict):
                continue
            value = part.get("refusal") if part.get("type") == "refusal" else part.get("text")
            if isinstance(value, str):
                parts.append(value)
        if text := "".join(parts).strip():
            return text
    refusal = event.get("refusal")
    return refusal.strip() if isinstance(refusal, str) else ""


def _trueforge_collect_turn(
    spec: R.RemoteSpec,
    base_url: str,
    sess_id: str,
    turn_resp: Any,
    *,
    deadline: float,
    timeout_s: float,
) -> R.OperateResult:
    """Poll one posted turn to completion, fetch its events, build the result.

    Shared by the initial ``send`` (from a ``user.message`` turn) and the
    ask-user resume (from a ``user.tool_response`` turn) so the poll/parse/event
    logic — including the paused ``ask_user_question`` detection — lives once.
    """
    tbody = turn_resp.body if isinstance(turn_resp.body, dict) else {}
    turn_id = str(
        (tbody.get("data") if isinstance(tbody.get("data"), dict) else {}).get("id")
        or tbody.get("id")
        or ""
    )
    if not turn_id:
        return R.OperateResult(
            remote=spec.id,
            op="send",
            ok=False,
            detail="TrueForge did not return a turn id",
            http_status=turn_resp.status,
            data=turn_resp.body,
        )

    # 3. Poll turn: GET /api/v1/sessions/{session_id}/turns/{turn_id}
    turn_data: dict[str, Any] = {}
    last_state = ""
    while time.monotonic() < deadline:
        poll_resp = R.http_json(
            "GET",
            f"{base_url}/api/v1/sessions/{sess_id}/turns/{turn_id}",
            headers=R._auth_headers(spec),
            timeout=min(3.0, max(1.0, deadline - time.monotonic())),
        )
        if poll_resp.status in R._AUTH:
            return R.OperateResult(
                remote=spec.id,
                op="send",
                ok=False,
                detail=(
                    # A poll that starts refusing after the turn POST was
                    # accepted is the mid-flight shape: the instance verifies
                    # a JWT, so an expired token stops the poll while the turn
                    # itself may still be running server-side. Say so instead of
                    # implying the send never happened.
                    "TrueForge turn poll requires auth — the turn POST was already "
                    "accepted, so it may still be running on the instance; refresh the "
                    f"credential and resume. {_trueforge_auth_remediation(spec)}"
                ),
                http_status=poll_resp.status,
                data=poll_resp.body,
                action=R._settings_action(spec.id),
            )
        if poll_resp.status in R._UP:
            turn_data = (
                poll_resp.body.get("data", {})
                if isinstance(poll_resp.body, dict) and isinstance(poll_resp.body.get("data"), dict)
                else (poll_resp.body if isinstance(poll_resp.body, dict) else {})
            )
            if turn_data.get("id") not in (None, "", turn_id) or turn_data.get("session_id") not in (None, "", sess_id):
                return R.OperateResult(spec.id,"send",False,
                    "TrueForge accepted the send but returned a different turn. Check the original session; do not resend.",
                    http_status=poll_resp.status, data={"session_id":sess_id,"turn_id":turn_id})
            last_state = _trueforge_turn_state(turn_data)
            if last_state in R._TRUEFORGE_DONE_STATES:
                break
            if last_state in R._TRUEFORGE_ERROR_STATES:
                state_dict = turn_data.get("state") if isinstance(turn_data.get("state"), dict) else {}
                err_msg = (
                    turn_data.get("error")
                    or turn_data.get("message")
                    or turn_data.get("detail")
                    or state_dict.get("error")
                    or state_dict.get("message")
                    or state_dict.get("detail")
                    or f"TrueForge turn {turn_id} ended with state '{last_state}'"
                )
                return R.OperateResult(
                    remote=spec.id,
                    op="send",
                    ok=False,
                    detail=str(err_msg),
                    http_status=poll_resp.status,
                    data=turn_data,
                )
        R.interruptible_sleep(0.1)

    if last_state not in R._TRUEFORGE_DONE_STATES:
        return R.OperateResult(
            remote=spec.id,
            op="send",
            ok=False,
            detail=f"TrueForge accepted turn {turn_id}, but its reply timed out after {timeout_s:.1f}s (last state: {last_state or 'unknown'}). Check the original session; do not resend.",
            data=turn_data,
        )

    # 4. Fetch events: GET /api/v1/sessions/{session_id}/turns/{turn_id}/events
    events_resp = R.http_json(
        "GET",
        f"{base_url}/api/v1/sessions/{sess_id}/turns/{turn_id}/events",
        headers=R._auth_headers(spec),
        timeout=min(5.0, max(1.0, deadline - time.monotonic())),
    )
    if events_resp.status not in R._UP:
        return R.OperateResult(spec.id,"send",False,
            "TrueForge accepted the turn but its reply events could not be read. Check the original session; do not resend.",
            http_status=events_resp.status, data={"session_id":sess_id,"turn_id":turn_id})
    events_data = events_resp.body
    events_list: list[Any] = []
    if isinstance(events_data, dict):
        rows = events_data.get("data") or events_data.get("events") or []
        if isinstance(rows,list):
            events_list = rows
    elif isinstance(events_data, list):
        events_list = events_data

    reply_text = next((text for event in reversed(events_list) if (text := _trueforge_root_text(event))), "")
    if not reply_text:
        raw_output = turn_data.get("output") or turn_data.get("result")
        if isinstance(raw_output, str):
            reply_text = raw_output.strip()

    # A turn can finish ``done`` while still paused on a client action — the
    # TrueForge ``ask_user_question`` tool ends exactly this way. Surface the
    # question (and the coordinates to answer it) instead of silently returning
    # the model's lead-in as if it were the final reply.
    pending = trueforge_pending_question(turn_data, events_list, turn_id=turn_id)
    if pending is not None:
        ask = str(pending["question"].get("ask") or "").strip()
        if ask and ask not in reply_text:
            reply_text = f"{reply_text}\n\n{ask}".strip() if reply_text else ask

    if not reply_text and pending is None:
        return R.OperateResult(spec.id,"send",False,
            "TrueForge completed the turn but did not return a root assistant reply. Check the original session; do not resend.",
            http_status=200,data={"session_id":sess_id,"turn_id":turn_id})
    return R.OperateResult(
        remote=spec.id,
        op="send",
        ok=True,
        detail=reply_text,
        http_status=200,
        data={
            "session_id": sess_id,
            "turn_id": turn_id,
            "turn": turn_data,
            "events": events_data,
            # the parsed human reply rides in ``text`` — the chat
            # renderer renders send results from this key and must never fall
            # back to dumping the transport payload (turn + every event) as a
            # raw JSON blob into the conversation.
            "text": reply_text,
            **(
                {
                    "awaiting_input": True,
                    "pending_question": pending["question"],
                    "pending_action": {
                        "type": pending["type"],
                        "action_id": pending["action_id"],
                        "thread_id": pending["thread_id"],
                        "tool_call_id": pending["tool_call_id"],
                        "previous_turn_id": pending["previous_turn_id"],
                    },
                }
                if pending is not None
                else {}
            ),
        },
    )


def _trueforge_resume_pending(
    spec: R.RemoteSpec,
    *,
    session_id: str,
    pending_action: dict[str, Any],
    content: str,
    timeout: float | None = None,
) -> R.OperateResult:
    """Resume a paused TrueForge turn by POSTing the client tool response.

    Posts the ``user.tool_response`` body :func:`trueforge_tool_response_body`
    builds, then polls the new turn — which may itself pause on another
    question, in which case the result is again ``awaiting_input``.
    """
    base_url = (spec.base_url or "").rstrip("/")
    sess_id = (session_id or "").strip()
    action = pending_action if isinstance(pending_action, dict) else {}
    thread_id = str(action.get("thread_id") or "main").strip() or "main"
    tool_call_id = str(action.get("tool_call_id") or "").strip()
    previous_turn_id = str(action.get("previous_turn_id") or "").strip()
    if not sess_id or not tool_call_id:
        return R.OperateResult(
            remote=spec.id,
            op="send",
            ok=False,
            detail=(
                "TrueForge resume needs the paused session id and tool_call_id; "
                "the question payload was incomplete."
            ),
        )
    timeout_s = _trueforge_send_timeout_s(timeout, spec)
    deadline = time.monotonic() + timeout_s
    # same guard as the send leg: a resume POST is a turn POST, and it runs.
    refused = _trueforge_uncredentialed_send_refusal(spec, base_url)
    if refused is not None:
        return refused
    try:
        rows = _trueforge_history_event_rows(spec, sess_id, min(deadline, time.monotonic() + 8.0))
    except R.RemoteError:
        return R.OperateResult(remote=spec.id, op="send", ok=False,
            detail="Could not verify the pending TrueForge question. No response was submitted.")
    if rows is not None:
        active = _trueforge_pending_from_history(rows)
        if (active is None or active["tool_call_id"] != tool_call_id
                or active["previous_turn_id"] != previous_turn_id
                or active["thread_id"] != thread_id):
            return R.OperateResult(remote=spec.id, op="send", ok=False,
                detail="That TrueForge question is no longer pending. No response was submitted.")
    body = trueforge_tool_response_body(
        thread_id=thread_id,
        tool_call_id=tool_call_id,
        content=content,
        previous_turn_id=previous_turn_id,
    )
    turn_resp = R.http_json(
        "POST",
        f"{base_url}/api/v1/sessions/{sess_id}/turns",
        headers=R._auth_headers(spec),
        body=body,
        timeout=min(5.0, timeout_s),
    )
    if turn_resp.status in R._AUTH:
        return R.OperateResult(
            remote=spec.id,
            op="send",
            ok=False,
            detail=f"TrueForge POST /turns requires auth. {_trueforge_auth_remediation(spec)}",
            http_status=turn_resp.status,
            data=turn_resp.body,
            action=R._settings_action(spec.id),
        )
    if turn_resp.status not in R._UP and turn_resp.status not in (201, 202):
        return R.OperateResult(
            remote=spec.id,
            op="send",
            ok=False,
            detail=R._unreachable_detail(turn_resp, "TrueForge tool response"),
            http_status=turn_resp.status,
            data=turn_resp.body or turn_resp.text or None,
        )
    return _trueforge_collect_turn(
        spec,
        base_url,
        sess_id,
        turn_resp,
        deadline=deadline,
        timeout_s=timeout_s,
    )


def _trueforge_routines(spec: RemoteSpec, timeout: float = R._OPERATE_TIMEOUT_S) -> OperateResult:
    base_url = (spec.base_url or "").rstrip("/")
    if not base_url:
        return R.OperateResult(remote=spec.id, op="routines", ok=False, detail="base_url is empty")
    timeout_s = min(float(timeout or R._OPERATE_TIMEOUT_S), 15.0)
    start_time = time.monotonic()
    deadline = start_time + timeout_s

    headers = R._auth_headers(spec)
    result = R.http_json(
        "GET",
        f"{base_url}/api/v1/schedules?limit=25",
        headers=headers,
        timeout=min(5.0, timeout_s),
    )
    if result.status in R._AUTH:
        return R.OperateResult(
            remote=spec.id,
            op="routines",
            ok=False,
            detail=f"TrueForge /api/v1/schedules requires auth. {_trueforge_auth_remediation(spec)}",
            http_status=result.status,
            data={"routines": []},
            action=R._settings_action(spec.id),
        )
    if result.status not in R._UP:
        return R.OperateResult(
            remote=spec.id,
            op="routines",
            ok=False,
            detail=result.error or f"TrueForge schedules failed (http {result.status})",
            http_status=result.status,
            data={"routines": []},
        )

    schedules_data: list[Any] = []
    if isinstance(result.body, dict):
        schedules_data = (
            result.body.get("data")
            or result.body.get("schedules")
            or []
        )
    elif isinstance(result.body, list):
        schedules_data = result.body

    routines: list[dict[str, Any]] = []
    for schedule in schedules_data:
        if not isinstance(schedule, dict):
            continue
        schedule_id = schedule.get("id")
        manifest = schedule.get("manifest") if isinstance(schedule.get("manifest"), dict) else {}

        last_run = None
        if schedule_id and time.monotonic() < deadline:
            remaining = max(0.5, deadline - time.monotonic())
            runs_resp = R.http_json(
                "GET",
                f"{base_url}/api/v1/schedules/{schedule_id}/runs?limit=1",
                headers=headers,
                timeout=min(3.0, remaining),
            )
            if runs_resp.status in R._UP:
                runs_list: list[Any] = []
                if isinstance(runs_resp.body, dict):
                    runs_list = runs_resp.body.get("data") or runs_resp.body.get("runs") or []
                elif isinstance(runs_resp.body, list):
                    runs_list = runs_resp.body
                if runs_list and isinstance(runs_list[0], dict):
                    lr = runs_list[0]
                    last_run = {
                        "id": lr.get("id"),
                        "name": lr.get("name"),
                        "scheduled_for": lr.get("scheduled_for"),
                        "status": lr.get("status"),
                    }

        routines.append({
            "id": schedule.get("id"),
            "name": schedule.get("name") or "",
            "agent": schedule.get("agent_name") or schedule.get("agent") or "",
            "cron": manifest.get("cron") or "",
            "timezone": manifest.get("timezone") or "",
            "task": manifest.get("task") or "",
            "status": manifest.get("status") or schedule.get("status") or "active",
            "created_at": schedule.get("created_at"),
            "last_run": last_run,
        })

    return R.OperateResult(
        remote=spec.id,
        op="routines",
        ok=True,
        detail=f"TrueForge listed {len(routines)} routine(s)",
        http_status=result.status,
        data={"routines": routines},
    )




def _trueforge_session_turns(spec: RemoteSpec, session_id: str, timeout: float) -> list[dict[str, Any]]:
    """GET /api/v1/sessions/{sid}/turns → raw turn rows (hydration).

    A refused read raises RemoteError so strict callers can distinguish it
    from a genuinely empty legacy transcript.
    """
    base_url = (spec.base_url or "").rstrip("/")
    if not base_url or not session_id.strip():
        return []
    result = R.http_json(
        "GET",
        f"{base_url}/api/v1/sessions/{quote(session_id.strip(), safe='')}/turns",
        headers=R._auth_headers(spec),
        timeout=min(float(timeout or R._OPERATE_TIMEOUT_S), 12.0),
    )
    if result.status not in R._UP:
        raise R.RemoteError("TrueForge legacy history is unavailable")
    body = result.body
    rows: Any = []
    if isinstance(body, dict):
        rows = body.get("turns") or body.get("data") or []
    elif isinstance(body, list):
        rows = body
    return [row for row in rows if isinstance(row, dict)]


def _trueforge_turns_to_transcript(turns: list[dict[str, Any]]) -> list[dict[str, str]]:
    """Map TrueForge turns → ``{role, content}`` transcript rows.

    Each turn's ``input`` blocks supply the user row (type ``user.message``
    or plain ``message``); the last ``model.message``/``assistant.message``
    event content supplies the assistant row. Content blocks (a list of
    ``{text}`` parts) are joined. Malformed rows are skipped, not fatal.
    """
    out: list[dict[str, str]] = []
    for turn in turns:
        blocks = turn.get("input")
        for block in (blocks if isinstance(blocks, list) else []):
            if not isinstance(block, dict):
                continue
            btype = str(block.get("type") or "").lower()
            if btype not in ("user.message", "message", "user_message"):
                continue
            content = block.get("content")
            if isinstance(content, str) and content.strip():
                out.append({"role": "user", "content": content.strip()})
            elif isinstance(content, list):
                parts = [
                    b["text"] for b in content
                    if isinstance(b, dict) and isinstance(b.get("text"), str)
                ]
                if "".join(parts).strip():
                    out.append({"role": "user", "content": "".join(parts).strip()})
        reply = ""
        events = turn.get("events")
        stamp = ""
        for event in reversed(events if isinstance(events, list) else []):
            reply = _trueforge_root_text(event)
            if reply:
                stamp = event.get("created_at") or ""
                break
        if reply:
            out.append({"role":"assistant","content":reply,**({"ts":stamp} if isinstance(stamp,str) and stamp else {})})
    return out


def _trueforge_history_event_rows(
    spec: R.RemoteSpec, session_id: str, deadline: float
) -> list[dict[str, Any]] | None:
    """Read the active branch, newest first, within eight pages and one deadline.

    Only an unsupported endpoint on the first request permits the older
    embedded-turn protocol. A refusal or incomplete page walk must not be
    presented as a successfully loaded, partial conversation.
    """
    url = (
        f"{(spec.base_url or '').rstrip('/')}/api/v1/sessions/"
        f"{quote(session_id.strip(), safe='')}/events"
    )
    rows: list[dict[str, Any]] = []
    seen_tokens: set[str] = set()
    token = ""
    for page in range(8):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise R.RemoteError("TrueForge history read exceeded its time budget")
        result = R.http_json(
            "GET",
            url + (f"?page_token={quote(token, safe='')}" if token else ""),
            headers=R._auth_headers(spec),
            timeout=remaining,
        )
        if page == 0 and result.status in (404, 405):
            return None
        if result.status not in R._UP:
            raise R.RemoteError(
                f"TrueForge history read failed (http {result.status})"
            )
        body = result.body
        if not isinstance(body, dict) or not isinstance(body.get("data"), list):
            raise R.RemoteError("TrueForge history returned an invalid event page")
        rows.extend(row for row in body["data"] if isinstance(row, dict))
        pagination = body.get("pagination") or {}
        if not isinstance(pagination, dict):
            raise R.RemoteError("TrueForge history returned invalid pagination")
        next_token = pagination.get("next_page_token")
        if next_token in (None, ""):
            return rows
        if not isinstance(next_token, str) or next_token in seen_tokens:
            raise R.RemoteError("TrueForge history repeated or invalidated its page token")
        seen_tokens.add(next_token)
        token = next_token
    raise R.RemoteError("TrueForge history exceeded its eight-page read budget")


def _trueforge_pending_from_history(rows: list[dict[str, Any]]) -> dict[str, Any] | None:
    """Current pending action on the active branch, never an older answered turn."""
    if not rows:
        return None
    turn_id = str(rows[0].get("turn_id") or "").strip()
    if not turn_id:
        return None
    events = [row["event"] for row in rows if row.get("turn_id") == turn_id
              and isinstance(row.get("event"), dict)]
    done = next((event for event in events if event.get("type") == "turn.done"), None)
    if done is None:
        return None
    return trueforge_pending_question(done, events, turn_id=turn_id)


def recover_trueforge_pending_question(remote_id: str, session_id: str) -> R.OperateResult | None:
    """Inspect a selected native session without dispatching a new turn.

    Return None for a readable, non-pending session (or unsupported legacy
    event endpoint). A failed read cannot be mistaken for an empty session.
    """
    try:
        spec = R.load_remote(remote_id)
        if not R.is_configured(spec.id):
            raise R.RemoteError("Selected TrueForge instance is not configured")
        rows = _trueforge_history_event_rows(spec, session_id, time.monotonic() + 8.0)
        pending = _trueforge_pending_from_history(rows or [])
    except Exception:
        return R.OperateResult(remote=remote_id, op="send", ok=False,
            detail="Could not check the selected TrueForge session before sending. No new message was sent.")
    if pending is None:
        return None
    question = pending["question"]
    text = f"TrueForge is waiting on an earlier question. Your new message was not sent.\n\n{question['ask']}"
    return R.OperateResult(remote=spec.id, op="send", ok=True, detail=text, data={
        "session_id": session_id, "awaiting_input": True, "pending_question": question,
        "pending_action": {k: pending[k] for k in (
            "type", "action_id", "thread_id", "tool_call_id", "previous_turn_id")},
        "text": text,
    })


def _trueforge_history_transcript(
    rows: list[dict[str, Any]],
) -> list[dict[str, str]]:
    """Project the canonical newest-first event stream in display order."""
    out: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for row in reversed(rows):
        event = row.get("event")
        if not isinstance(event, dict):
            continue
        event_id = str(event.get("id") or "")
        identity = (str(row.get("turn_id") or ""), event_id)
        if event_id:
            if identity in seen:
                continue
            seen.add(identity)
        event_type = str(event.get("type") or "").lower()
        if event_type == "turn.created":
            turns = _trueforge_turns_to_transcript([{"input": event.get("input")}])
            if stamp := event.get("created_at"):
                turns = [dict(turn,ts=stamp) for turn in turns]
            out.extend(turns)
        elif event_type in ("model.message", "assistant.message", "model_message", "message"):
            out.extend(_trueforge_turns_to_transcript([{"events": [event]}]))
    return out


def read_trueforge_recent_turns(
    remote_id: str,
    session_id: str,
    config: dict[str, Any] | None = None,
    timeout: float | None = None,
    *,
    strict: bool = False,
) -> list[dict[str, str]]:
    """Load the selected instance's active-branch transcript for chat_thread.

    Session events include both turn inputs and assistant replies; the turn
    listing alone does not embed those replies on current servers. Reads have
    one deadline of at most twelve seconds and an eight-page bound. Older
    servers with no session-events endpoint retain embedded-turn support.
    Strict callers receive a load failure; compatibility callers keep the
    existing empty-list contract for unavailable or incomplete history.
    """
    try:
        spec = R.load_remote(remote_id, config)
        if not R.is_configured(spec.id, config):
            raise R.RemoteError("Selected TrueForge instance is not configured")
        if not spec.base_url or not session_id.strip():
            return []
        budget = min(
            float(R._OPERATE_TIMEOUT_S if timeout is None else timeout), 12.0
        )
        if budget <= 0:
            return []
        deadline = time.monotonic() + budget
        events = _trueforge_history_event_rows(spec, session_id, deadline)
        if events is not None:
            transcript = _trueforge_history_transcript(events)
            pending = _trueforge_pending_from_history(events)
            if pending:
                ask = pending["question"]["ask"]
                if not transcript or transcript[-1].get("content") != ask:
                    transcript.append({"role":"assistant","content":ask})
            return transcript
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise R.RemoteError("TrueForge history read exceeded its time budget")
        turns = _trueforge_session_turns(spec, session_id, remaining)
        return _trueforge_turns_to_transcript(turns)
    except Exception as exc:
        R.logger.debug(
            "trueforge hydrate: history unavailable for %s/%s",
            remote_id, session_id, exc_info=True,
        )
        if strict:
            raise R.RemoteError("TrueForge history is unavailable") from exc
        return []


# ── navbar catalog (moved out of ``remotes``) ────────────────────────────────
# These four names were the residual TrueForge catalog cluster the #812 alarm
# froze in ``RESIDUAL_HARNESS_BODIES`` with the note that moving them out is
# the next slice. They moved verbatim; only the kernel references became ``R.``
# so ``monkeypatch.setattr(remotes, ...)`` still lands. ``trueforge_catalog``
# stays public API through the package's lazy re-export, which is why the view
# and its tests need no change.


def _normalize_trueforge_catalog_agents(data: dict[str, Any]) -> list[dict[str, str]]:
    """Compact ``{id, label, name}`` agent rows from a TrueForge list payload.

    Never copies bulky fields. The rows are TrueForge **agents** — the resume
    key for a send is always a *session id*, so the picker can never
    present an agent row as a resumable session.
    """
    rows: Any = data.get("agents")
    if not isinstance(rows, list):
        rows = data.get("data")
    if not isinstance(rows, list):
        return []
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for row in rows:
        if not isinstance(row, dict):
            continue
        agent_id = str(row.get("id") or row.get("agent_id") or row.get("name") or "").strip()
        if not agent_id or agent_id in seen:
            continue
        seen.add(agent_id)
        label = str(row.get("name") or row.get("title") or row.get("label") or agent_id).strip()
        out.append({"id": agent_id, "label": label or agent_id, "name": label or agent_id})
    return out


def _normalize_trueforge_catalog_sessions(rows: Any) -> list[dict[str, str]]:
    """Validate the normalized session rows attached to a TrueForge list."""
    if not isinstance(rows, list):
        return []
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for row in rows:
        if not isinstance(row, dict):
            continue
        session_id = str(row.get("id") or row.get("session_id") or "").strip()
        if not session_id or session_id in seen:
            continue
        seen.add(session_id)
        agent = str(row.get("agent") or "").strip()
        out.append(
            {
                "id": session_id,
                "title": str(row.get("title") or session_id).strip() or session_id,
                "snippet": str(row.get("snippet") or agent).strip(),
                "agent": agent,
                "created_at": str(row.get("created_at") or "").strip(),
                "updated_at": str(row.get("updated_at") or "").strip(),
            }
        )
    return out


def _trueforge_catalog_payload(
    remote_id: str,
    *,
    ok: bool,
    detail: str,
    http_status: int | None = None,
    agents: list[dict[str, str]] | None = None,
    sessions: list[dict[str, str]] | None = None,
    error: str | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "object": "trueforge.catalog",
        "remote": remote_id,
        "kind": "trueforge",
        "ok": bool(ok),
        "detail": str(detail or ""),
        "http_status": http_status,
        "rows_are": "agents",
        "resume_key": "session_id",
        "agents": list(agents or []),
        "sessions": list(sessions or []),
    }
    if error:
        payload["error"] = error
    return payload


def trueforge_catalog(
    remote_id: str,
    *,
    config: dict[str, Any] | None = None,
    timeout: float | None = None,
) -> dict[str, Any]:
    """the TrueForge navbar catalog: agents **and** sessions in one read.

    Strictly scoped to a TrueForge instance: a non-TrueForge remote id returns
    ``ok=False`` with ``error='not_trueforge'`` and empty lists, so a caller can
    never fan out to another provider or the default inference profile. An
    unconfigured remote or a down endpoint degrades to empty lists with an
    honest ``detail`` — this function never raises.
    """
    rid = str(remote_id or "").strip()
    if not rid:
        return _trueforge_catalog_payload(rid, ok=False, detail="Provide a TrueForge remote id.")
    try:
        spec = R.load_remote(rid, config)
        real_id = spec.id
        rkind = spec.kind or R.kind_of_instance(real_id, config)
    except R.RemoteError as exc:
        return _trueforge_catalog_payload(rid, ok=False, detail=str(exc))
    if not (
        rkind == "trueforge"
        or spec.kind == "trueforge"
        or R.is_trueforge_remote(real_id, config)
    ):
        return _trueforge_catalog_payload(
            real_id,
            ok=False,
            detail=(
                f"'{real_id}' is not a TrueForge remote — the TrueForge pickers never "
                "fall back to another provider."
            ),
            error="not_trueforge",
        )
    kwargs: dict[str, Any] = {}
    if timeout is not None:
        kwargs["timeout"] = timeout
    result = R.operate(real_id, "list", config=config, **kwargs)
    data = result.data if isinstance(result.data, dict) else {}
    return _trueforge_catalog_payload(
        real_id,
        ok=result.ok,
        detail=result.detail,
        http_status=result.http_status,
        agents=_normalize_trueforge_catalog_agents(data),
        sessions=_normalize_trueforge_catalog_sessions(data.get("sessions")),
    )


def _latest_trueforge_session(
    spec: RemoteSpec, timeout: float | None, target: str = ""
) -> dict[str, Any] | None:
    """Newest resumable TrueForge session for *spec*, or ``None``.

    TrueForge only continues a conversation when ``POST
    /api/v1/sessions/{id}/turns`` carries that session's id; with no id it
    mints a brand-new session. So a follow-up turn in the same chat started
    from scratch and lost its TrueForge context. Reuse the newest existing
    session instead of minting a second one.

    Strictly scoped to this TrueForge instance (the list call goes to its
    ``base_url`` only); when the spec wires an agent, only that agent's
    sessions are eligible — a TrueForge seat never resumes another agent's
    thread. Never raises: an unreachable or erroring session list returns
    ``None`` and the caller starts a fresh session exactly as before.
    """
    # A send whose target is the remote's own name has no real agent wired:
    # the adapter refuses before the wire. Don't probe the session
    # list first — that HTTP call would violate the "no agent wired makes no
    # request" contract and there is no agent to scope the resume to.
    requested = str(target or "").strip()
    if requested and requested.lower() == str(getattr(spec, "id", "") or "").lower():
        return None
    try:
        rows = R._trueforge_sessions(spec, min(float(timeout or R._OPERATE_TIMEOUT_S), 8.0))
    except Exception:
        R.logger.debug("trueforge session auto-resume list failed", exc_info=True)
        return None
    if not isinstance(rows, list):
        return None
    candidates = [row for row in rows if isinstance(row, dict) and str(row.get("id") or "").strip()]
    wired = str(getattr(spec, "agent", "") or "").strip()
    if wired:
        candidates = [row for row in candidates if str(row.get("agent") or "").strip() == wired]
    if not candidates:
        return None

    def _stamp(row: dict[str, Any]) -> str:
        return str(row.get("updated_at") or row.get("created_at") or "")

    return max(candidates, key=_stamp)
