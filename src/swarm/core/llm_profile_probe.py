"""Live LLM-provider probe for Settings add-profile (REQ-854).

POST /v1/llm-profiles/test never persists and never echoes a key. The
browser sends ``base_url`` + an env-var name; this module resolves the
secret server-side, applies the remotes SSRF guard, then does a cheap
OpenAI-compatible ``GET /models`` (1-token chat as fallback).

Every result carries ``checked_at`` and ``broken`` alongside ``state``. That is
not decoration: it makes this probe speak the same verdict vocabulary as
:mod:`swarm.core.seat_health` (``ok`` / ``broken`` plus when it was measured),
so persisting a verdict is a storage decision rather than a second health
engine with a second shape.

The *probe* still never persists: :func:`probe_llm_profile` is pure measurement.
What this module additionally owns is the **shape** of a verdict that may be
kept — :func:`configuration_fingerprint`, :func:`verdict_from_result`,
:func:`health_fields` and :func:`resolve_profile_health` — which are pure
functions over a profile dict and touch no configuration file. Where a verdict
is written is :func:`swarm.core.llm_task_routing.persist_probe_verdict`, called
by ``POST /v1/llm-profiles/test/`` **only** when the request named a stored
``profile_id``. A check of an unsaved connection still writes nothing.
"""

from __future__ import annotations

import hashlib
import logging
import os
import re
import time
from typing import Any
from urllib.parse import urlparse

from swarm.core.config_ownership import (
    ConfigOwnershipError,
    is_placeholder,
    looks_like_env_name,
    placeholder_env_name,
    refuse_plaintext_secrets,
)
from swarm.core.llm_list_models import (
    normalize_list_models_payload,
    sanitize_ui_warning,
)
from swarm.core.remotes import (
    HttpResult,
    _looks_like_forbidden_llm_proxy,
    _normalize_base_url,
    http_json,
)

logger = logging.getLogger(__name__)

PROBE_TIMEOUT_S = 8.0

ACTION_TEST = "test"
ACTION_LIST_MODELS = "list_models"

ERROR_AUTH = "auth"
ERROR_DNS = "dns"
ERROR_TIMEOUT = "timeout"
ERROR_BAD_MODEL = "bad_model"
ERROR_MODEL_MISSING = "model_missing"
ERROR_SSRF = "ssrf"
ERROR_UNREACHABLE = "unreachable"
ERROR_MISSING_KEY = "missing_key"
ERROR_INVALID = "invalid"

HINTS: dict[str, str] = {
    ERROR_AUTH: "check key",
    ERROR_DNS: "could not resolve host",
    ERROR_TIMEOUT: "is the host up?",
    ERROR_BAD_MODEL: "model not found",
    ERROR_MODEL_MISSING: "reachable, but that model is not on the provider",
    ERROR_SSRF: "that base URL is not allowed",
    ERROR_UNREACHABLE: "could not reach host",
    ERROR_MISSING_KEY: "set the API key env var first",
    ERROR_INVALID: "base URL is required",
}

#: The closed set :func:`verdict_from_result` may persist as a ``reason``.
#: Being closed is the point: a persisted reason is a *code*, so no amount of
#: provider text, header or key fragment can reach the operator's config file
#: through it. An unrecognised code is dropped rather than stored.
ERROR_CLASSES: frozenset[str] = frozenset(HINTS)

_DNS_HINTS = (
    "name or service not known",
    "nodename nor servname",
    "getaddrinfo",
    "nxdomain",
    "temporary failure in name resolution",
    "dns",
)
_TIMEOUT_HINTS = ("timed out", "timeout", "timeouterror")
_MODEL_ERROR_HINTS = ("model", "not found", "does not exist", "unknown model", "invalid model")

_SECRET_RE = re.compile(r"sk-[A-Za-z0-9_\-]{8,}")


def hint_for(error_class: str | None) -> str:
    if not error_class:
        return ""
    return HINTS.get(error_class, "")


# --------------------------------------------------------------------------- #
# The persisted verdict
# --------------------------------------------------------------------------- #
#
# Four fields, and the list is the design. A check of a stored connection writes
# ``status``, ``checked_at``, a ``reason`` code and a ``fingerprint`` of the
# configuration it measured — nothing else, ever. No key, no header, no response
# body, no endpoint echo, no latency that would look like a live measurement
# after an hour. The file this lands in is the operator's own config, which they
# also hand-edit, so "small enough to read" is a safety property and not a
# nicety.
#
# The second thing the shape has to do is refuse to imply more than it knows. A
# verdict is about *one configuration at one moment*: the fingerprint is what
# lets a later read say "this was true of something you have since edited"
# instead of "this is working".

#: The profile record's key for its last verdict. Reserved in the sense that no
#: client may write it — see :func:`health_fields` and its caller.
HEALTH_KEY = "probe_health"

#: Verdict statuses, reused verbatim from ``_result``'s ``state`` rather than
#: coined again, so one probe speaks one vocabulary wherever it is read.
HEALTH_STATUS_OK = "ok"
HEALTH_STATUS_WARN = "warn"
HEALTH_STATUS_ERROR = "error"
VERDICT_STATUSES: frozenset[str] = frozenset(
    {HEALTH_STATUS_OK, HEALTH_STATUS_WARN, HEALTH_STATUS_ERROR}
)

#: Resolved states a client renders. ``stale`` and ``not_checked`` are the two
#: the persisted trio cannot express on its own, and they are the two that keep
#: a historical success from reading as current health.
HEALTH_NOT_CHECKED = "not_checked"
HEALTH_STALE = "stale"

#: The bounded allowlist. Nothing outside it is ever written, and anything
#: outside it that is found on disk is dropped on the next read.
VERDICT_FIELDS: tuple[str, ...] = ("status", "checked_at", "reason", "fingerprint")

#: Namespacing the digest so a future change to what goes into it invalidates
#: every stored verdict loudly (everything reads ``stale``) instead of silently
#: comparing two different projections.
FINGERPRINT_PREFIX = "fp1"


def _as_int(value: Any) -> int:
    """A stored integer, or ``0``. Hand-edited JSON has no types to trust."""
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


def endpoint_identity(base_url: Any) -> str:
    """The part of a base URL that says *which provider* it is.

    Userinfo, query and fragment are dropped on purpose. A provider that takes
    its key in a query string is a real configuration, and this value ends up
    hashed into a file the operator edits by hand — so what gets hashed has to be
    the address, never anything that could be a credential. Scheme, host, port
    and path survive, which is exactly the set of edits that change which host
    answers.
    """
    text = str(base_url or "").strip()
    if not text:
        return ""
    try:
        parsed = urlparse(_normalize_base_url(text))
        port = f":{parsed.port}" if parsed.port else ""
        path = (parsed.path or "").rstrip("/")
        host = (parsed.hostname or "").lower()
    except (ValueError, AttributeError):
        return ""
    if not parsed.scheme or not host:
        return ""
    return f"{parsed.scheme.lower()}://{host}{port}{path}"


def configuration_fingerprint(profile: dict[str, Any] | None) -> str:
    """A digest of *what was probed*, for deciding whether a verdict still applies.

    Built from an endpoint :func:`endpoint_identity`, the credential reference's
    **variable name** (never its value — the value is not in the record and must
    not be derivable from it), and the model id the request would carry. Those
    three are exactly what :func:`probe_llm_profile` is given, so the set is
    "what was probed" and not "what the record happens to contain".

    Deliberately *not* included:

    * ``provider`` and ``model_type`` — neither reaches the probe. A label
      change, or a chat↔categorizer flip, does not change whether the host
      answers, and a fingerprint that fires on those would teach the operator
      that "stale" means nothing;
    * ``enabled`` — whether a connection is switched off is a configuration
      choice, not a change in what the provider answers;
    * the model's ``prefix_id`` and allowlist — those rename catalog rows. They
      change which *id* an operator picks, not whether the provider answers;
    * ``HEALTH_KEY`` itself — including it would make every verdict stale the
      instant it was written.
    """
    from swarm.core.llm_profile_credentials import credential_env_name

    record = profile if isinstance(profile, dict) else {}
    parts = (
        endpoint_identity(record.get("base_url")),
        credential_env_name(record.get("api_key")),
        str(record.get("model") or ""),
    )
    digest = hashlib.sha256("\x1f".join(parts).encode("utf-8")).hexdigest()
    return f"{FINGERPRINT_PREFIX}:{digest}"


def verdict_from_result(
    result: dict[str, Any], *, fingerprint: str
) -> dict[str, Any]:
    """The bounded allowlist a probe result contributes to a profile record.

    ``fingerprint`` is passed in rather than recomputed because it must be the
    value taken *before* the probe ran. Recomputing it after would silently
    bless a measurement taken against a configuration that has since moved.
    """
    record = result if isinstance(result, dict) else {}
    status = str(record.get("state") or "")
    if status not in VERDICT_STATUSES:
        status = HEALTH_STATUS_OK if record.get("ok") else HEALTH_STATUS_ERROR
    reason = str(record.get("error_class") or "")
    if reason not in ERROR_CLASSES:
        reason = ""
    if status == HEALTH_STATUS_OK:
        reason = ""
    return {
        "status": status,
        "checked_at": _as_int(record.get("checked_at")),
        "reason": reason,
        "fingerprint": str(fingerprint or ""),
    }


def health_fields(stored_profile: dict[str, Any] | None) -> dict[str, Any]:
    """The verdict a profile save carries forward, re-validated on the way through.

    Two callers, one rule. A save replaces the record dict wholesale, so without
    this the verdict would be *erased* by every edit — and "erased" is a lie the
    operator cannot act on, where "stale" is a thing they can. The verdict is
    carried as it was, and the read side decides staleness from the fingerprint.

    It is kept out of ``llm_task_routing._PUBLIC_PROFILE_KEYS`` on purpose. That
    allowlist also accepts a client's upsert spec, and a caller must not be able
    to type ``probe_health: {status: "ok"}`` and thereby assert its own health.
    """
    raw = stored_profile.get(HEALTH_KEY) if isinstance(stored_profile, dict) else None
    if not isinstance(raw, dict):
        return {}
    status = str(raw.get("status") or "")
    reason = str(raw.get("reason") or "")
    fingerprint = str(raw.get("fingerprint") or "")
    checked_at = _as_int(raw.get("checked_at"))
    if status not in VERDICT_STATUSES or not fingerprint or checked_at <= 0:
        # Hand-edited, truncated or from a future shape: drop it rather than
        # propagate something no reader would honour.
        return {}
    if reason not in ERROR_CLASSES:
        reason = ""
    return {
        HEALTH_KEY: {
            "status": status,
            "checked_at": checked_at,
            "reason": reason,
            "fingerprint": fingerprint,
        }
    }


def resolve_profile_health(profile: dict[str, Any] | None) -> dict[str, Any]:
    """What a stored connection's row publishes about its last check.

    Pure, total, and never raises: this runs while the profiles list is being
    built, and a bad verdict must degrade one row's wording rather than take the
    whole Settings payload down.

    The returned ``state`` is one of :data:`VERDICT_STATUSES` plus
    :data:`HEALTH_NOT_CHECKED` and :data:`HEALTH_STALE`. A stale row publishes
    *no* ``reason`` — the code described a configuration that no longer exists,
    so repeating it would attach a fault to the wrong thing.
    """
    record = profile if isinstance(profile, dict) else {}
    carried = health_fields(record).get(HEALTH_KEY)
    if not carried:
        return {"state": HEALTH_NOT_CHECKED}
    if carried["fingerprint"] != configuration_fingerprint(record):
        return {"state": HEALTH_STALE, "checked_at": carried["checked_at"]}
    return {
        "state": carried["status"],
        "checked_at": carried["checked_at"],
        "reason": carried["reason"],
    }


def models_url(base_url: str) -> str:
    url = _normalize_base_url(base_url).rstrip("/")
    if url.endswith("/models"):
        return url
    if url.endswith("/v1"):
        return f"{url}/models"
    return f"{url}/v1/models"


def chat_url(base_url: str) -> str:
    url = _normalize_base_url(base_url).rstrip("/")
    if url.endswith("/chat/completions"):
        return url
    if url.endswith("/v1"):
        return f"{url}/chat/completions"
    return f"{url}/v1/chat/completions"


def extract_model_ids(payload: Any) -> list[str]:
    """Flatten an OpenAI ``/v1/models`` (or REQ-44) payload to unique ids."""
    ids: list[str] = []
    seen: set[str] = set()
    for row in normalize_list_models_payload(payload):
        for ident in row.get("models") or []:
            if not isinstance(ident, str):
                continue
            name = ident.strip()
            if not name or name in seen:
                continue
            seen.add(name)
            ids.append(name)
    return ids


def classify_transport(error: str) -> str:
    low = (error or "").lower()
    if any(hint in low for hint in _DNS_HINTS):
        return ERROR_DNS
    if any(hint in low for hint in _TIMEOUT_HINTS):
        return ERROR_TIMEOUT
    return ERROR_UNREACHABLE


def classify_http(result: HttpResult, *, model: str = "") -> str:
    if result.status in {401, 403}:
        return ERROR_AUTH
    if result.status is None:
        return classify_transport(result.error)
    text = f"{result.error} {result.text}".lower()
    if result.status in {400, 404, 422} and model and any(hint in text for hint in _MODEL_ERROR_HINTS):
        return ERROR_BAD_MODEL
    if result.status == 404 and model:
        return ERROR_BAD_MODEL
    return ERROR_UNREACHABLE


def _auth_headers(api_key: str) -> dict[str, str]:
    headers = {"Accept": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    return headers


def _redact(text: str, secret: str = "") -> str:
    cleaned = text or ""
    if secret:
        cleaned = cleaned.replace(secret, "***")
    cleaned = _SECRET_RE.sub("sk-***", cleaned)
    return cleaned


def _redact_result(result: HttpResult, secret: str) -> HttpResult:
    return HttpResult(
        status=result.status,
        body=result.body,
        text=_redact(result.text, secret),
        error=_redact(result.error, secret),
        url=result.url,
        latency_ms=result.latency_ms,
        headers=result.headers,
    )


def _result(
    *,
    ok: bool,
    error_class: str | None = None,
    latency_ms: int = 0,
    models: list[str] | None = None,
    action: str = ACTION_TEST,
) -> dict[str, Any]:
    if error_class == ERROR_MODEL_MISSING:
        state = "warn"
        ok = True
    elif ok:
        state = "ok"
        error_class = None
    else:
        state = "error"
    payload: dict[str, Any] = {
        "object": "llm_profile_probe",
        "ok": bool(ok),
        "latency_ms": int(latency_ms or 0),
        "error_class": error_class,
        "hint": sanitize_ui_warning(hint_for(error_class)),
        "state": state,
        "action": action,
        # #1817 — the measurement half of the verdict, in the vocabulary
        # `seat_health` already uses. `warn` is reachable-but-model-missing, so
        # it is emphatically *not* broken; only a hard error is.
        "checked_at": int(time.time() * 1000),
        "broken": state == "error",
    }
    if models is not None:
        payload["models"] = list(models)
    return payload


def _resolve_env_name(*candidates: Any) -> str:
    for raw in candidates:
        if not isinstance(raw, str):
            continue
        text = raw.strip()
        if not text:
            continue
        if is_placeholder(text):
            return placeholder_env_name(text)
        if looks_like_env_name(text):
            return text
        refuse_plaintext_secrets({"api_key": text})
    return ""


def _validate_base_url(raw: Any) -> str:
    text = str(raw or "").strip()
    if not text:
        raise ConfigOwnershipError("base_url is required.", status=400, code="bad_payload")
    normalized = _normalize_base_url(text)
    parsed = urlparse(normalized)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ConfigOwnershipError(
            "base_url must be an http(s) URL with a host.",
            status=400,
            code="bad_payload",
        )
    if _looks_like_forbidden_llm_proxy(normalized):
        return normalized  # caller maps to SSRF without probing
    return normalized


def probe_llm_profile(
    *,
    base_url: Any = "",
    api_key_env: Any = None,
    api_key_ref: Any = None,
    api_key: Any = None,
    model: Any = None,
    action: Any = ACTION_TEST,
    timeout: float = PROBE_TIMEOUT_S,
    allowed_saved_envs: set[str] | frozenset[str] | None = None,
) -> dict[str, Any]:
    """Probe a provider. Never persists. Never returns a secret."""
    from swarm.core.credential_probe_policy import validate_probe_env_name

    act = str(action or ACTION_TEST).strip().lower() or ACTION_TEST
    if act not in {ACTION_TEST, ACTION_LIST_MODELS}:
        act = ACTION_TEST
    model_id = str(model or "").strip()

    refuse_plaintext_secrets(
        {
            "api_key_env": api_key_env,
            "api_key_ref": api_key_ref,
            "api_key": api_key,
        }
    )

    env_name = _resolve_env_name(api_key_env, api_key_ref, api_key)
    if env_name:
        ok_env, env_reason = validate_probe_env_name(
            env_name, allowed_saved_envs=allowed_saved_envs
        )
        if not ok_env:
            raise ConfigOwnershipError(env_reason, status=400, code="forbidden_env")
    secret = os.environ.get(env_name, "").strip() if env_name else ""

    try:
        normalized = _validate_base_url(base_url)
    except ConfigOwnershipError as exc:
        if exc.code == "bad_payload":
            return _result(ok=False, error_class=ERROR_INVALID, action=act)
        raise

    if _looks_like_forbidden_llm_proxy(normalized):
        logger.info("llm profile probe blocked as forbidden LLM proxy")
        return _result(ok=False, error_class=ERROR_SSRF, action=act)

    headers = _auth_headers(secret)
    list_result = _redact_result(
        http_json("GET", models_url(normalized), headers=headers, timeout=timeout),
        secret,
    )

    if list_result.status in {200, 201}:
        listed = extract_model_ids(list_result.body if list_result.body is not None else list_result.text)
        if act == ACTION_LIST_MODELS:
            return _result(ok=True, latency_ms=list_result.latency_ms, models=listed, action=act)
        if model_id and listed and model_id not in listed:
            return _result(
                ok=True,
                error_class=ERROR_MODEL_MISSING,
                latency_ms=list_result.latency_ms,
                models=listed,
                action=act,
            )
        if model_id:
            return _chat_probe(
                normalized,
                headers=headers,
                secret=secret,
                model_id=model_id,
                models=listed,
                action=act,
                timeout=timeout,
                fallback_latency=list_result.latency_ms,
            )
        return _result(ok=True, latency_ms=list_result.latency_ms, models=listed, action=act)

    if act == ACTION_LIST_MODELS:
        if list_result.status in {404, 405}:
            return _result(ok=True, latency_ms=list_result.latency_ms, models=[], action=act)
        return _result(
            ok=False,
            error_class=classify_http(list_result),
            latency_ms=list_result.latency_ms,
            action=act,
        )

    if list_result.status in {401, 403}:
        return _result(ok=False, error_class=ERROR_AUTH, latency_ms=list_result.latency_ms, action=act)

    if list_result.status in {404, 405}:
        if model_id:
            return _chat_probe(
                normalized,
                headers=headers,
                secret=secret,
                model_id=model_id,
                models=[],
                action=act,
                timeout=timeout,
                fallback_latency=list_result.latency_ms,
            )
        return _result(ok=True, latency_ms=list_result.latency_ms, models=[], action=act)

    return _result(
        ok=False,
        error_class=classify_http(list_result),
        latency_ms=list_result.latency_ms,
        action=act,
    )


def _chat_probe(
    base_url: str,
    *,
    headers: dict[str, str],
    secret: str,
    model_id: str,
    models: list[str] | None,
    action: str,
    timeout: float,
    fallback_latency: int,
) -> dict[str, Any]:
    body = {
        "model": model_id,
        "messages": [{"role": "user", "content": "ping"}],
        "max_tokens": 1,
        "stream": False,
    }
    result = http_json("POST", chat_url(base_url), headers=headers, body=body, timeout=timeout)
    latency = result.latency_ms or fallback_latency
    if result.status in {200, 201}:
        return _result(ok=True, latency_ms=latency, models=models, action=action)
    error_class = classify_http(
        HttpResult(
            status=result.status,
            body=result.body,
            text=_redact(result.text, secret),
            error=_redact(result.error, secret),
            url=result.url,
            latency_ms=result.latency_ms,
        ),
        model=model_id,
    )
    return _result(
        ok=False,
        error_class=error_class,
        latency_ms=latency,
        models=models,
        action=action,
    )
