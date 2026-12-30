"""slice 5 — nested-swarm (kind ``swarm``) impl bodies, moved
verbatim out of ``swarm.core.remotes``. References to other moved
names go through ``R`` (the remotes module object) so monkeypatching
on ``remotes`` still lands: behaviorally this is the same code.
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

logger = logging.getLogger(__name__)

__all__ = [
    'COMPLETIONS_MODE',
    'RESPONSES_MODE',
    'RESPONSES_PATH',
    'RESPONSES_UNAVAILABLE_GAP',
    'UNKNOWN_MODE',
    '_swarm_agents_from_body',
    '_swarm_list',
    '_swarm_send',
    '_swarm_try_get',
    'forget_responses_capability',
    'probe_responses_mode',
    'send_mode_sentence',
]


def _swarm_try_get(spec: RemoteSpec, paths: tuple[str, ...], timeout: float) -> HttpResult:
    last = R.HttpResult(status=None, error="no paths")
    for path in paths:
        last = R.http_json("GET", f"{spec.base_url}{path}", headers=R._auth_headers(spec), timeout=timeout)
        if last.status in R._UP or last.status in R._AUTH:
            last.headers = {**(last.headers or {}), "x-swarm-path": path}
            return last
    return last


def _swarm_agents_from_body(body: Any) -> list[Any]:
    if isinstance(body, dict):
        items = body.get("data")
        if isinstance(items, list):
            return items
    if isinstance(body, list):
        return body
    return []


# --- Responses session continuity -------------------------------------------
#
# A child open-swarm serves the OpenAI Responses surface, which holds the
# conversation on the child and hands back a ``resp_*`` id. Sending turn 2 as
# ``input`` + ``previous_response_id`` is therefore a *real* two-turn
# conversation; sending it as Completions ``messages[]`` is not, however
# plausible the reply looks. Responses is the preferred path for exactly that
# reason, and Completions remains only as a named fallback for a child that
# predates the surface.
RESPONSES_MODE = "responses"
COMPLETIONS_MODE = "completions"
UNKNOWN_MODE = "unknown"

#: Machine-readable "this turn went out as Completions because the child has no
#: Responses surface". A renderer turns it into a remedy; without it the same
#: seat would look identical whether the child is holding a session or not.
RESPONSES_UNAVAILABLE_GAP = "swarm_responses_unavailable"

#: Prefixed to the reply on the fallback path. The gap code rides the operate
#: payload and the mode rides the health detail; this is the one that reaches
#: the transcript in the seat where the turn actually ran, because a successful
#: send renders only its reply.
_COMPLETIONS_CAVEAT = (
    "[nested swarm: this child exposes no /v1/responses, so the turn went out as "
    "chat/completions with no server-held session — nothing carries into the next turn]"
)

RESPONSES_PATH = "/v1/responses"
#: Only a ``resp_*`` shape is sent as a reference. Anything else in the session
#: slot came from another harness (or an operator) and would turn a wrong-id
#: error into a failed turn.
_RESPONSE_ID_RE = re.compile(r"^resp_[A-Za-z0-9_.:-]{1,128}$")
#: "The route is not there", as distinct from "the route refused this request".
#: Only the former justifies a fallback: a 401 is a misconfiguration to report,
#: not a missing feature to route around.
_ROUTE_ABSENT_STATUS = frozenset({404, 405, 501})
#: "The route is there and read the request": a rejected body, not a missing
#: feature. Narrow on purpose — a rate limit or a proxy's own refusal says
#: nothing about which routes the child serves.
_ROUTE_REJECTED_STATUS = frozenset({400, 422})
_TERMINAL_STATUSES = frozenset({"completed", "failed", "cancelled"})
_POLL_INTERVAL_S = 0.2

#: base_url -> mode, so a child that has already answered "no Responses" is not
#: asked again on every turn. Health re-probes and overwrites, which is how an
#: operator picks up a child upgrade without restarting the parent.
_responses_capability: dict[str, str] = {}


def forget_responses_capability() -> None:
    """Drop every cached child verdict, so the next turn probes again."""
    _responses_capability.clear()


def _capability_key(spec: RemoteSpec) -> str:
    return (spec.base_url or "").rstrip("/")


def _remember_capability(spec: RemoteSpec, mode: str) -> None:
    key = _capability_key(spec)
    if key:
        _responses_capability[key] = mode


def _responses_capable(spec: RemoteSpec) -> bool:
    """Whether this child is still worth a Responses attempt.

    Only a child already known to lack the surface is skipped. ``unknown`` and
    ``responses`` both get the attempt: a verdict that could not classify the
    route (an auth gate answers before routing, so it proves nothing) is not
    evidence of absence, and the real POST is a better classifier than the probe.
    """
    return _responses_capability.get(_capability_key(spec)) != COMPLETIONS_MODE


def send_mode_sentence(mode: str) -> str:
    """One clause naming where a child's sends go, for a health detail line.

    Lives here so the path and the mode label are decided in the same place as
    the behaviour they describe; health only reports what this says.
    """
    if mode == RESPONSES_MODE:
        return f"sends go out via {RESPONSES_PATH} ({mode})"
    if mode == COMPLETIONS_MODE:
        return (
            f"sends fall back to /v1/chat/completions ({mode}) — this child has no "
            f"{RESPONSES_PATH}, so no turn carries into the next"
        )
    return (
        f"send mode unverified ({mode}) — the child would not say whether it "
        f"serves {RESPONSES_PATH}"
    )


def probe_responses_mode(spec: RemoteSpec, timeout: float) -> str:
    """Which send path this child supports: ``responses`` or ``completions``.

    The probe is a POST that cannot succeed whatever the answer: ``model`` is
    empty, so a child that serves the route rejects it (400) before it resolves a
    blueprint, runs anything, or writes a record. A child without the route
    answers 404 instead. That difference is the whole signal, and it costs no
    model call and no stored session.

    ``unknown`` is an honest third answer. An auth gate (401/403) and a transport
    failure both say nothing about which routes exist, so neither is read as
    "supported" or as "absent" — health reports ``unknown`` and the next real
    send finds out by asking.
    """
    if not _capability_key(spec):
        return UNKNOWN_MODE
    result = R.http_json(
        "POST",
        f"{spec.base_url}{RESPONSES_PATH}",
        headers=R._auth_headers(spec),
        body={"model": "", "input": ""},
        timeout=timeout,
    )
    if result.status in _ROUTE_ABSENT_STATUS:
        mode = COMPLETIONS_MODE
    elif result.status in R._AUTH or result.status is None:
        mode = UNKNOWN_MODE
    elif result.status in _ROUTE_REJECTED_STATUS:
        # The route parsed the request and rejected the empty model, which is
        # what a Responses surface does with a body it cannot run. Any other 4xx
        # (a rate limit, a proxy's own refusal) says nothing about the route.
        mode = RESPONSES_MODE
    else:
        mode = UNKNOWN_MODE
    _remember_capability(spec, mode)
    return mode


def _response_session_key(session_id: str | None) -> str:
    """The stored session key, when it is one of this child's ``resp_*`` ids."""
    text = str(session_id or "").strip()
    return text if _RESPONSE_ID_RE.match(text) else ""


def _swarm_remember_session(spec: RemoteSpec, response_id: str) -> None:
    """Make the child's response id this remote's resume key.

    That slot is the one the operate path already reads for the next turn, so
    the second turn of a nested conversation continues on the child with no id
    threaded back through the caller. The per-agent session policy still wins on
    the way out: an on-mode agent reads it as "start fresh", which is the point
    of having a policy layer above this one.

    Best-effort by design. A preference write failing must not turn a delivered
    turn into a reported failure — the operator loses resume, not the reply.
    """
    try:
        from swarm.core.agent_settings import set_remote_session_id

        set_remote_session_id(spec.id, response_id)
    except Exception:  # noqa: BLE001 — a lost key must not lose the turn
        logger.warning(
            "nested swarm turn delivered but its session key was not stored for %s",
            spec.id, exc_info=True,
        )


def _swarm_responses_turn(
    spec: RemoteSpec, model: str, prompt: str, session: str, deadline: float
) -> HttpResult:
    """POST one Responses turn and return the child's answer.

    Only the new prompt travels. A turn with a reference sends the id and nothing
    else, which is the whole difference between a server-held session and a
    parent that is still holding the words.

    ``deadline`` is a monotonic instant, not a duration: the synchronous window
    offered to the child and this request's own timeout both come off the same
    clock, so a child that uses the whole window still leaves this call inside
    the budget its caller granted.
    """
    budget = max(0.0, deadline - time.monotonic())
    payload: dict[str, Any] = {
        "model": model,
        "input": prompt,
        "store": True,
        # Ask the child to answer inside this turn's window rather than handing
        # back a handle we would immediately have to poll.
        "max_wait_seconds": budget,
    }
    if session:
        payload["previous_response_id"] = session
    last = R.HttpResult(status=None, error="no paths")
    for path in (f"{RESPONSES_PATH}/", RESPONSES_PATH):
        last = R.http_json(
            "POST",
            f"{spec.base_url}{path}",
            headers=R._auth_headers(spec),
            body=payload,
            timeout=max(0.0, deadline - time.monotonic()),
        )
        if last.status not in _ROUTE_ABSENT_STATUS:
            return last
    return last


def _swarm_responses_poll(spec: RemoteSpec, response_id: str, timeout: float) -> HttpResult:
    """Wait for a queued child response to reach a terminal status.

    Bounded by the same budget as the POST, and a single request cannot overrun
    it: each attempt gets only the time left.
    """
    deadline = time.monotonic() + max(0.0, float(timeout))
    result = R.HttpResult(status=None, error="no response id to poll")
    while True:
        remaining = max(0.0, deadline - time.monotonic())
        result = R.http_json(
            "GET",
            f"{spec.base_url}{RESPONSES_PATH}/{quote(response_id, safe='')}",
            headers=R._auth_headers(spec),
            timeout=max(0.5, remaining),
        )
        state = ""
        if isinstance(result.body, dict):
            state = str(result.body.get("status") or "").strip()
        if state in _TERMINAL_STATUSES or not state:
            return result
        if remaining <= 0:
            return result
        R.interruptible_sleep(min(_POLL_INTERVAL_S, remaining))


def _swarm_responses_text(body: Any) -> str:
    """The assistant text out of a Responses-shaped body.

    ``output_text`` is the flattened convenience field; the ``output`` items are
    the structured form, and a child is free to send only one of the two.
    """
    if not isinstance(body, dict):
        return ""
    text = str(body.get("output_text") or "")
    if text:
        return text
    parts: list[str] = []
    for item in body.get("output") or []:
        if not isinstance(item, dict):
            continue
        for part in item.get("content") or []:
            if isinstance(part, dict) and part.get("type") == "output_text":
                parts.append(str(part.get("text") or ""))
    return "".join(parts)


def _swarm_completions_text(body: Any) -> str:
    """The assistant text out of a Completions-shaped body."""
    if not isinstance(body, dict):
        return ""
    for choice in body.get("choices") or []:
        if not isinstance(choice, dict):
            continue
        message = choice.get("message") or choice.get("delta") or {}
        if isinstance(message, dict) and message.get("content"):
            return str(message["content"])
    return ""


def _swarm_turn_failure(result: HttpResult, why: str, *, remote_id: str = "swarm") -> OperateResult:
    """A failed turn, in the child's own words where it gave any.

    An upstream body can be a 42 KB HTML error page, so only the child's own
    short message is carried into the detail; the body stays on ``data`` for a
    caller that wants it.
    """
    body = result.body
    child_detail = ""
    if isinstance(body, dict):
        error = body.get("error")
        if isinstance(error, dict):
            child_detail = str(error.get("message") or "").strip()
        elif isinstance(error, str):
            child_detail = error.strip()
        child_detail = child_detail or str(body.get("detail") or "").strip()
    if child_detail:
        detail = f"{why} (http {result.status}): {child_detail}"
    else:
        detail = result.error or f"{why} (http {result.status})"
    return R.OperateResult(
        remote=remote_id,
        op="send",
        ok=False,
        detail=detail,
        http_status=result.status,
        data=body or result.text,
    )


def _swarm_list(spec: RemoteSpec, timeout: float) -> OperateResult:
    """List child agents (blueprints / models) on a nested open-swarm."""
    result = _swarm_try_get(
        spec,
        ("/v1/blueprints/", "/v1/blueprints", "/v1/models/", "/v1/models"),
        timeout,
    )
    path = (result.headers or {}).get("x-swarm-path", "/v1/blueprints/")
    if result.status in R._UP:
        agents = _swarm_agents_from_body(result.body)
        return R.OperateResult(
            remote=spec.id,
            op="list",
            ok=True,
            detail=f"nested swarm listed {len(agents)} agent(s) via GET {path}",
            http_status=result.status,
            data={"agents": agents, "path": path, "raw": result.body},
        )
    if result.status in R._AUTH:
        return R.OperateResult(
            remote=spec.id,
            op="list",
            ok=False,
            detail=(
                "Nested swarm list requires Bearer auth. "
                "Set remotes.swarm.api_key or SWARM_REMOTE_API_KEY (env var name only)."
            ),
            http_status=result.status,
            data=result.body,
        )
    return R.OperateResult(
        remote=spec.id,
        op="list",
        ok=False,
        detail=result.error or f"nested swarm list failed (http {result.status})",
        http_status=result.status,
        data=result.body or result.text,
    )


def _swarm_send(
    spec: RemoteSpec,
    prompt: str,
    target: str,
    timeout: float,
    *,
    session_id: str | None = None,
) -> OperateResult:
    """Send one turn to a child swarm, preferring its Responses session.

    A nested open-swarm is the one remote whose history can live on the child
    instead of in a parent-side buffer: it serves the OpenAI Responses surface,
    which keeps the conversation server-side and hands back a ``resp_*`` id. So
    turn 1 posts ``input`` to ``/v1/responses`` and keeps the returned id as this
    remote's session key; turn 2 posts only the new prompt plus
    ``previous_response_id``. The transcript is never resent as Completions
    ``messages[]`` — a resent transcript proves only that the parent still had
    the words, which is a different and much weaker claim.

    A child that predates the surface falls back to Completions. That fallback
    is never silent: the result carries ``mode`` and a gap code, health reports
    the mode, and the reply the operator reads is prefixed with the degradation.

    ``session_id`` is whatever the caller stored from the previous turn. Only a
    value shaped like a ``resp_*`` is used as a reference; anything else in that
    slot belongs to some other harness and would turn a wrong-id error into a
    failed turn.
    """
    if not prompt.strip():
        return R.OperateResult(remote=spec.id, op="send", ok=False, detail="prompt is required")
    model = (target or "").strip()
    headers = R._auth_headers(spec)
    listed: R.OperateResult | None = None
    if not model:
        listed = _swarm_list(spec, timeout)
        if listed.ok and isinstance(listed.data, dict):
            agents = listed.data.get("agents") or []
            if isinstance(agents, list) and agents and isinstance(agents[0], dict):
                model = str(agents[0].get("id") or "")
        if not model:
            return R.OperateResult(
                remote=spec.id,
                op="send",
                ok=False,
                detail="Need a child blueprint id (target) or a working list.",
                http_status=listed.http_status,
                data=listed.data,
            )
    session = _response_session_key(session_id)
    if _responses_capable(spec):
        turned = _swarm_send_responses(spec, model, prompt, session, timeout)
        if turned is not None:
            return turned
    return _swarm_send_completions(spec, model, prompt, headers, timeout)


def _swarm_send_responses(
    spec: RemoteSpec,
    model: str,
    prompt: str,
    session: str,
    timeout: float,
) -> OperateResult | None:
    """One Responses turn. ``None`` means "this child has no Responses surface".

    That is the only answer that hands over to Completions. An auth refusal, a
    bad model or a child error is the child's own verdict about a real request
    and is reported as one — routing around them would turn a fixable
    misconfiguration into a silently different conversation model.

    One budget covers the whole turn: the POST asks the child to spend it inline,
    and whatever is left is what a queued handle gets to finish on. A caller that
    gave this send 180s does not get 360s.
    """
    deadline = time.monotonic() + max(0.0, float(timeout))
    result = _swarm_responses_turn(spec, model, prompt, session, deadline)
    if result.status in _ROUTE_ABSENT_STATUS:
        # Remember it: this child is asked once, not once per turn. Health
        # re-probes and refreshes the verdict, which is how an operator picks up
        # a child upgrade without restarting the parent.
        _remember_capability(spec, COMPLETIONS_MODE)
        logger.info(
            "nested swarm %s has no %s (http %s); sending this and later turns as chat/completions",
            spec.id, RESPONSES_PATH, result.status,
        )
        return None
    if result.status not in R._UP:
        return _swarm_turn_failure(result, "the child refused the Responses turn", remote_id=spec.id)
    body = result.body if isinstance(result.body, dict) else {}
    response_id = str(body.get("id") or "").strip()
    if not response_id:
        return _swarm_turn_failure(
            result, "the child answered /v1/responses without a response id", remote_id=spec.id
        )
    state = str(body.get("status") or "").strip()
    if state and state not in _TERMINAL_STATUSES:
        # A 202 is a queued turn, not an answer. Handing the handle back as the
        # reply would be a lie, so wait — on what is left of the same budget.
        polled = _swarm_responses_poll(
            spec, response_id, max(0.0, deadline - time.monotonic())
        )
        if polled.status in R._UP and isinstance(polled.body, dict):
            body = polled.body
            state = str(body.get("status") or "").strip()
            result = polled
        else:
            # The handle went nowhere — the child lost it, or the poll itself was
            # refused. Its answer is the more useful one than "still running".
            return _swarm_turn_failure(
                polled, f"the child did not finish the turn (status '{state}')", remote_id=spec.id
            )
        if state and state not in _TERMINAL_STATUSES:
            return _swarm_turn_failure(
                result, f"the child did not finish the turn (status '{state}')", remote_id=spec.id
            )
    if state and state != "completed":
        return _swarm_turn_failure(result, f"the child ended the turn as '{state}'", remote_id=spec.id)
    _swarm_remember_session(spec, response_id)
    return R.OperateResult(
        remote=spec.id,
        op="send",
        ok=True,
        detail=(
            f"sent nested swarm turn via POST {RESPONSES_PATH} model={model} "
            f"session={'continued ' + session if session else 'started'}"
        ),
        http_status=result.status,
        data={
            "model": model,
            "mode": RESPONSES_MODE,
            "response": body,
            "text": _swarm_responses_text(body),
            "response_id": response_id,
            "session_key": response_id,
            "resumed": bool(session),
        },
    )


def _swarm_send_completions(
    spec: RemoteSpec,
    model: str,
    prompt: str,
    headers: dict[str, str],
    timeout: float,
) -> OperateResult:
    """The legacy Completions turn: one prompt, no session.

    The child holds no transcript, so this is not a conversation — the reply is
    the whole of what the parent will ever know about the child, and the next
    turn starts from nothing. That is a different product from a Responses turn,
    so a turn that succeeds says so: a ``mode``, a gap code a renderer can turn
    into a remedy, and a one-line prefix on the reply itself, which is the only
    place the degradation is visible in the seat where the turn actually ran.

    A turn that *fails* carries no gap code. Its cause is the child's own answer
    — auth, a bad model, an error — and a second code about the send path would
    compete with the one thing the operator has to act on.
    """
    payload = {
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "stream": False,
    }
    last = R.HttpResult(status=None, error="no paths")
    for path in ("/v1/chat/completions/", "/v1/chat/completions"):
        last = R.http_json(
            "POST",
            f"{spec.base_url}{path}",
            headers=headers,
            body=payload,
            timeout=timeout,
        )
        if last.status in R._UP:
            return _completions_ok(last, path, model, last.body or last.text, remote_id=spec.id)
        if last.status == 403 and _looks_like_csrf_rejection(last):
            # keyless parent + CSRF-enforcing child. Django folds CSRF
            # failures into 403 — distinguish them from real auth refusals by
            # body, dance browser-style, and only then treat 403 as auth.
            for dance_path in ("/v1/chat/completions/", "/v1/chat/completions"):
                danced = _swarm_csrf_dance_post(
                    spec, f"{spec.base_url}{dance_path}", payload, timeout
                )
                if danced.status in R._UP:
                    return _completions_ok(
                        danced, dance_path, model, danced.body or danced.text, via="dance", remote_id=spec.id
                    )
            last = danced
        if last.status in R._AUTH and not _looks_like_csrf_rejection(last):
            return R.OperateResult(
                remote=spec.id,
                op="send",
                ok=False,
                detail=(
                    "Nested swarm send requires Bearer auth. "
                    "Set remotes.swarm.api_key or SWARM_REMOTE_API_KEY (env var name only)."
                ),
                http_status=last.status,
                data=last.body,
            )
        # a 403 that is really CSRF (or a failed dance) falls through to
        # the honest final return below — the child's answer is the truth.
    return _swarm_turn_failure(last, "nested swarm send failed", remote_id=spec.id)


def _completions_ok(result: HttpResult, path: str, model: str, body: Any, via: str = "", *, remote_id: str = "swarm") -> OperateResult:
    """A completed Completions turn, labelled as the degraded mode it is.

    ``via`` names the transport that carried it, so the CSRF-dance retry still
    says so in the detail the way it always has.
    """
    reply = _swarm_completions_text(body)
    transport = f"CSRF dance POST {path}" if via else f"POST {path}"
    return R.OperateResult(
        remote=remote_id,
        op="send",
        ok=True,
        detail=(
            f"sent nested swarm turn via {transport} model={model} "
            "(no server session: this child has no /v1/responses)"
        ),
        http_status=result.status,
        gap=RESPONSES_UNAVAILABLE_GAP,
        data={
            "model": model,
            "mode": COMPLETIONS_MODE,
            "response": body,
            "text": f"{_COMPLETIONS_CAVEAT}\n{reply}" if reply else "",
        },
    )


def _looks_like_csrf_rejection(result: HttpResult) -> bool:
    text = (result.text or "") + json.dumps(result.body) if isinstance(result.body, dict) else (result.text or "")
    return "CSRF" in text


def _swarm_csrf_dance_post(
    spec: RemoteSpec, url: str, payload: dict[str, Any], timeout: float
) -> HttpResult:
    """Browser-equivalent CSRF dance: collect the child's csrftoken cookie
    from GET /, then POST with the cookie jar plus X-CSRFToken and Referer.
    Uses a cookie-aware opener (http_json is one-shot, jar-less)."""
    import http.cookiejar

    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(jar)
    )
    try:
        with opener.open(urllib.request.Request(f"{spec.base_url.rstrip('/')}/"), timeout=timeout) as resp:
            resp.read()
    except (urllib.error.URLError, OSError):
        return R.HttpResult(status=None, error="CSRF dance: could not fetch token page")
    token = ""
    for cookie in jar:
        if cookie.name == "csrftoken":
            token = cookie.value
            break
    if not token:
        return R.HttpResult(status=None, error="CSRF dance: child issued no csrftoken cookie")
    headers = {
        **R._auth_headers(spec),
        "Content-Type": "application/json",
        "X-CSRFToken": token,
        "Referer": f"{spec.base_url.rstrip('/')}/",
    }
    request = urllib.request.Request(
        url, data=json.dumps(payload).encode("utf-8"), headers=headers, method="POST"
    )
    started = time.monotonic()
    try:
        with opener.open(request, timeout=timeout) as resp:
            raw = resp.read()
            text = raw.decode("utf-8", errors="replace")
            parsed: Any = None
            if text.strip():
                try:
                    parsed = json.loads(text)
                except json.JSONDecodeError:
                    parsed = None
            return R.HttpResult(
                status=getattr(resp, "status", None) or resp.getcode(),
                body=parsed,
                text=text,
                url=url,
                latency_ms=round((time.monotonic() - started) * 1000),
                headers={k.lower(): v for k, v in resp.headers.items()},
            )
    except urllib.error.HTTPError as exc:
        raw = exc.read() if hasattr(exc, "read") else b""
        text = raw.decode("utf-8", errors="replace") if raw else ""
        parsed = None
        if text.strip():
            try:
                parsed = json.loads(text)
            except json.JSONDecodeError:
                parsed = None
        return R.HttpResult(status=exc.code, body=parsed, text=text, url=url, headers={})
    except (urllib.error.URLError, OSError) as exc:
        return R.HttpResult(status=None, error=f"CSRF dance failed: {exc}")


