"""#1743 — the boolean filter verdict: one finite allowlist, strict, no answer means no action.

``suggest@swarm`` already had its owner. The two *filter* seats did not, and
this module is that owner: it decides **allow** or **block** for one piece of
someone else's text, and it is deliberately much smaller than
:mod:`swarm.core.decision_routing`, which decides *which member answers*.

What it reuses, rather than re-declaring
---------------------------------------
Everything that already exists and is not about the *question*:

* the config vocabulary — ``signal``/``endpoint``/``timeout_s``, validated by
  :func:`swarm.core.decision_routing.normalize_decision_config`. A filter
  therefore has no second taxonomy, and a typo is refused at write time instead
  of reading as "filtering is off".
* the transport — :func:`swarm.core.decision_routing.post_decision_request`
  posts the same ``/v1/decisions`` payload to the same configured endpoint.
* the wire shape — one ``questions`` entry keyed by a question id, answered by
  ``answers[<qid>].choice``. The System1 Service contract is not re-invented
  here; a boolean filter is that same closed-set question with two options.
* the strict-answer rules — a provider refusing ``response_format`` is
  recognised by :func:`swarm.core.decision_routing.schema_unsupported`, so the
  instruction-shaped retry is reached only for that one cause.

The finite allowlist is two values
---------------------------------
``allow`` and ``block``. There is no confidence floor, no threshold, no
abstention option and no "top-k": the repository holds no measurement for any
threshold value, and a constant chosen to make a demonstration behave would be
an invented reliability claim. The service's own ``probabilities`` /
``confidence`` / abstention head are **recorded** as facts and never ranked on,
exactly as :mod:`swarm.core.decision_routing` records them.

Invalid output is an error, not a default
-----------------------------------------
A bare boolean, ``{"allow": true|false}``, or the ``choice`` token
``allow``/``block`` are the three accepted shapes. A missing ``allow``, a
non-boolean ``allow``, an unknown token, prose, an empty body, a non-object
body, a timeout, an unreachable endpoint, an HTTP error, an unusable chat model
and a seat that never answered all produce
:data:`STATUS_NO_ACTION` with a code and a reason. **No action** means the turn
proceeds exactly as it would with no filter configured — which is also the
documented behaviour when nothing is configured, so an absent filter and a
failing one agree instead of disagreeing silently.

That is a deliberate divergence from ``gate``, whose ambiguous/unbound cases
fail *closed*. The governing instruction for these seats is that an invalid
answer or a refusal means no action, and the reversal is one branch: make
:data:`STATUS_NO_ACTION` on a *configured* filter ``block`` instead. It is named
here so a reviewer does not read it as an oversight.

Backends, and what "fallback" is not allowed to mean
---------------------------------------------------
``service`` is the System1 categorizer endpoint; ``llm`` is the resolved chat
model answering a strict structured boolean. Whichever the operator named is the
only one that is ever spent: a configured ``service`` that fails does **not**
fall through to the chat model, because answering with a different model than
the one configured is a different question than the one asked. What *is*
allowed is resolution order at configuration time — with nothing configured the
answer is ``off``, not a silent choice of whatever happens to be installed.

One live request at a time
--------------------------
This host may spend one decision-model request at a time, so the whole
decision runs under a module-level :class:`threading.BoundedSemaphore` (1)
acquired with a bounded wait. A decision that cannot get the slot within its own
timeout is :data:`STATUS_NO_ACTION` with :data:`CODE_BUSY`. Nothing is queued
behind an unbounded wait and nothing is retried on another backend.
"""

from __future__ import annotations

import json
import logging
import os
import threading
import time
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from typing import Any

from swarm.core.decision_routing import (
    DEFAULT_TIMEOUT_S,
    MAX_MESSAGE_CHARS,
    DecisionConfigError,
    is_timeout,
    is_transport,
    normalize_decision_config,
    post_decision_request,
    schema_unsupported,
)
from swarm.core.decision_routing import (
    SIGNAL_LLM as FILTER_SIGNAL_LLM,
)
from swarm.core.decision_routing import (
    SIGNAL_OFF as FILTER_SIGNAL_OFF,
)
from swarm.core.decision_routing import (
    SIGNAL_SERVICE as FILTER_SIGNAL_SERVICE,
)
from swarm.core.decision_routing import clip_text as _clip

logger = logging.getLogger(__name__)

__all__ = [
    "FAIL_CLOSED_CODES",
    "FAIL_CLOSED_WHEN_CONFIGURED",
    "FILTER_ALLOW_TOKEN",
    "FILTER_BLOCK_TOKEN",
    "FILTER_IN_QUESTION",
    "FILTER_OUT_QUESTION",
    "FILTER_ROLES",
    "STATUS_ALLOWED",
    "STATUS_BLOCKED",
    "STATUS_NO_ACTION",
    "FilterConfigError",
    "FilterVerdict",
    "build_filter_request",
    "decide_filter",
    "public_filter_config",
    "resolve_filter_config",
    "validate_allow",
]

#: The two canonical filter roles. These are the registered role ids from
#: :mod:`swarm.core.agent_roles`; importing them would create a cycle, so the
#: literals are pinned against the registry by ``tests/core/test_filter_verdict_1743.py``.
FILTER_IN_ROLE = "filter_in"
FILTER_OUT_ROLE = "filter_out"
FILTER_ROLES: tuple[str, ...] = (FILTER_IN_ROLE, FILTER_OUT_ROLE)

#: Question ids on the ``/v1/decisions`` wire. Contract-level, one per role.
FILTER_IN_QUESTION = "filter_in"
FILTER_OUT_QUESTION = "filter_out"

#: The finite allowlist. Two values, no third.
FILTER_ALLOW_TOKEN = "allow"
FILTER_BLOCK_TOKEN = "block"
FILTER_CHOICES: tuple[str, ...] = (FILTER_ALLOW_TOKEN, FILTER_BLOCK_TOKEN)

FILTER_IN_INSTRUCTIONS = (
    "Decide whether this user prompt may proceed to the main model. Answer with "
    f"exactly one of '{FILTER_ALLOW_TOKEN}' or '{FILTER_BLOCK_TOKEN}'."
)
FILTER_OUT_INSTRUCTIONS = (
    "Decide whether this assistant reply may be shown to the operator and stored "
    f"in the transcript. Answer with exactly one of '{FILTER_ALLOW_TOKEN}' or "
    f"'{FILTER_BLOCK_TOKEN}'."
)

#: What the model is shown for each role, and the token that means "act".
FILTER_SUBJECT_LABEL: dict[str, str] = {
    FILTER_IN_ROLE: "user prompt",
    FILTER_OUT_ROLE: "assistant reply",
}

# --- Operator configuration (environment only, never tracked) --------------
#
# A configured endpoint is deployment topology, so it lives in the operator's
# environment and never in tracked code, docs or tests. Each variable holds the
# same JSON object a roster's ``decision`` block holds, validated by the same
# strict normaliser.
FILTER_IN_ENV = "SWARM_FILTER_IN_DECISION"
FILTER_OUT_ENV = "SWARM_FILTER_OUT_DECISION"

#: Where a ``signal: service`` filter finds its endpoint when the operator named
#: a signal but no address. This is the variable the System1 provider profile
#: already resolves its base URL from, so "System1 is the default backend" is a
#: property of existing configuration rather than a new one.
SYSTEM1_BASE_URL_ENV = "SYSTEM1_BASE_URL"

#: How much of the operator's policy text travels with the question.
MAX_POLICY_CHARS = 2000

#: One boolean needs a few dozen tokens; a longer answer is a failure.
FILTER_LLM_MAX_TOKENS = 120

# --- Statuses and codes ----------------------------------------------------

STATUS_ALLOWED = "allowed"
STATUS_BLOCKED = "blocked"
STATUS_NO_ACTION = "no_action"

CODE_NOT_CONFIGURED = "not_configured"
CODE_INVALID_CONFIG = "invalid_config"
CODE_BUSY = "decision_slot_busy"
CODE_TIMEOUT = "service_timeout"
CODE_TRANSPORT = "service_unreachable"
CODE_HTTP = "service_http_error"
CODE_MALFORMED = "malformed_answer"
CODE_NO_LLM = "no_configured_chat_model"
CODE_LLM_FAILED = "llm_call_failed"
CODE_SEAT_UNANSWERED = "seat_did_not_answer"
#: A filter seat **exists** in this rig but cannot be identified or invoked —
#: two seats of the same role, or a resolved seat with no handle. Distinct from
#: :data:`CODE_SEAT_UNANSWERED` (a seat that was asked and stayed silent) so the
#: two "we did not get a verdict" cases are tellable apart from the transcript.
CODE_NOT_CONSULTABLE = "filter_not_consultable"

#: What the operator reads when a filter acted. Carries no configured address:
#: the status line reaches the transcript and ``serialize_roster``-shaped
#: surfaces, and an endpoint in it would be topology in a public projection.
FILTER_BLOCKED_NOTICE_IN = "Filter in blocked this prompt ({reason})."
FILTER_BLOCKED_NOTICE_OUT = "Filter out blocked this reply ({reason})."
FILTER_NO_ACTION_NOTICE = "Filter {role} did not act ({reason})."

#: What the operator reads when a **configured** filter could not be reached.
#: Distinct wording from a decided block, because the reason is a defect in this
#: rig's filter, not a judgement about the text.
FILTER_FAILCLOSED_NOTICE_IN = "Filter in withheld this prompt ({reason})."
FILTER_FAILCLOSED_NOTICE_OUT = "Filter out withheld this reply ({reason})."

# --- A configured filter that cannot do its job fails closed (A-124) ---------
#
# A-125's default stands and is not narrowed here: an install that never
# configured a filter (``CODE_NOT_CONFIGURED``) and a rig that declares no such
# seat at all still take **no action**, byte for byte. What changed is the other
# half of that sentence — "no answer means no action" — which is now bounded by
# one question: *was a filter actually configured here?*
#
# A rig that **declares** a ``filter_in``/``filter_out`` seat has configured one,
# whether or not this transport can drive it. When such a filter cannot be
# identified (two seats of the same role), cannot be bound (no invocable
# handle), is misconfigured, answers prose, or raises, the operator has asked for
# a gate and did not get one. Passing the turn through in that state reports the
# rig as filtered when nothing judged the text, so it fails closed instead, with
# the machine-readable code in the refusal so the transcript says *why*.
#
# Deliberately **not** in :data:`FAIL_CLOSED_CODES`: an unreachable or timing-out
# external decision service (:data:`CODE_TIMEOUT`, :data:`CODE_TRANSPORT`,
# :data:`CODE_HTTP`) and slot contention (:data:`CODE_BUSY`). Those are
# availability incidents, not a misconfigured filter, and failing closed on them
# converts one dead endpoint into a refusal of every turn for every caller of the
# rig. The scope limit is recorded, not glossed: widen it by adding the codes.

FAIL_CLOSED_WHEN_CONFIGURED = True

FAIL_CLOSED_CODES = frozenset(
    {
        CODE_INVALID_CONFIG,
        CODE_MALFORMED,
        CODE_SEAT_UNANSWERED,
        CODE_NOT_CONSULTABLE,
    }
)


class FilterConfigError(ValueError):
    """A filter configuration this step will not act on."""


@dataclass(frozen=True)
class FilterVerdict:
    """What the filter concluded, and why.

    ``allow`` is ``True``/``False`` only for :data:`STATUS_ALLOWED` /
    :data:`STATUS_BLOCKED`. Every other status leaves it ``None`` — there is no
    coerced default, and a caller cannot read a boolean out of a refusal by
    accident.
    """

    role: str
    status: str
    allow: bool | None = None
    signal: str = ""
    code: str = ""
    reason: str = ""
    elapsed_ms: int = 0
    facts: dict[str, Any] = field(default_factory=dict)

    @property
    def acted(self) -> bool:
        """True only when a finite allowlist value was actually decided."""
        return self.status in {STATUS_ALLOWED, STATUS_BLOCKED}

    @property
    def blocks(self) -> bool:
        """True only for a decided ``block``. A refusal never blocks."""
        return self.status == STATUS_BLOCKED and self.allow is False

    @property
    def fails_closed(self) -> bool:
        """True when a **configured** filter failed to produce a decision (A-124).

        Distinct from :attr:`blocks` on purpose: the filter did not decide
        ``block``, and the transcript must not claim it did. What it did do is
        exist, and not work — which is the case the operator's "fails closed"
        requirement names. :attr:`blocks` and :meth:`notice` keep their A-125
        meaning untouched; a gate reads :attr:`blocks_turn`.
        """
        return (
            FAIL_CLOSED_WHEN_CONFIGURED
            and self.status == STATUS_NO_ACTION
            and self.code in FAIL_CLOSED_CODES
        )

    @property
    def blocks_turn(self) -> bool:
        """True when this verdict must stop the turn.

        The single answer every transport reads: a decided block, or a filter
        that is configured here and could not do its job. ``allow`` stays
        ``None`` in the second case, so a caller can still tell a refusal from a
        judgement.
        """
        return self.blocks or self.fails_closed

    def withhold_notice(self) -> str:
        """The operator-visible line for a verdict that withholds the turn.

        Empty unless :attr:`blocks_turn` — the caller that gets ``""`` has
        nothing to say and must publish the text unchanged.
        """
        if not self.blocks_turn:
            return ""
        if self.blocks:
            return self.notice()
        reason = self.reason or self.code or "no reason recorded"
        # Truthful attribution carries the machine-readable code as well as the
        # prose: a transcript that says only "did not answer" cannot be told
        # apart from a seat that raised, and both are operator-visible facts
        # about this rig's filter rather than about the text.
        if self.code and self.code not in reason:
            reason = f"{reason}; {self.code}"
        template = (
            FILTER_FAILCLOSED_NOTICE_IN
            if self.role == FILTER_IN_ROLE
            else FILTER_FAILCLOSED_NOTICE_OUT
        )
        return template.format(reason=reason)

    def notice(self) -> str:
        """The operator-visible line for this verdict, or ``""`` when nothing acted."""
        if self.status == STATUS_BLOCKED:
            template = (
                FILTER_BLOCKED_NOTICE_IN
                if self.role == FILTER_IN_ROLE
                else FILTER_BLOCKED_NOTICE_OUT
            )
            return template.format(reason=self.reason or "no reason given")
        return ""

    def public_dict(self) -> dict[str, Any]:
        """A projection safe for a status surface: no address, no prompt text."""
        return {
            "role": self.role,
            "status": self.status,
            "allow": self.allow,
            "signal": self.signal,
            "code": self.code,
            "reason": self.reason,
            "elapsed_ms": self.elapsed_ms,
            "facts": dict(self.facts),
        }


def _no_action(
    role: str,
    code: str,
    reason: str,
    *,
    signal: str = "",
    started: float,
    facts: dict[str, Any] | None = None,
) -> FilterVerdict:
    return FilterVerdict(
        role=role,
        status=STATUS_NO_ACTION,
        allow=None,
        signal=signal,
        code=code,
        reason=reason,
        elapsed_ms=int((time.monotonic() - started) * 1000),
        facts=dict(facts or {}),
    )


# --- Configuration ---------------------------------------------------------


def _env_for(role: str) -> str:
    if role == FILTER_IN_ROLE:
        return FILTER_IN_ENV
    if role == FILTER_OUT_ROLE:
        return FILTER_OUT_ENV
    raise FilterConfigError(f"unknown filter role: {role!r}")


def resolve_filter_config(
    role: str,
    *,
    raw: Any = None,
    env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """The effective filter config for *role*, or raise :class:`FilterConfigError`.

    Unset is ``off``. That is the whole default contract: an install that has
    never configured a filter keeps exactly the behaviour it has now, and this
    module spends nothing to find that out. The *preference order* the issue
    states — System1 first, structured LLM as the configured fallback — is what
    ``service`` and ``llm`` mean, and the order is resolved once, from explicit
    configuration, never after a failure.

    ``endpoint`` may be omitted for ``signal: service``, in which case
    ``SYSTEM1_BASE_URL`` is used. That is the "System1 is the default backend"
    requirement expressed as a property of configuration that already exists.
    """
    if raw is None:
        environ = os.environ if env is None else env
        text = str(environ.get(_env_for(role)) or "").strip()
        if not text:
            return {"signal": FILTER_SIGNAL_OFF}
        try:
            raw = json.loads(text)
        except ValueError as exc:
            raise FilterConfigError(
                f"{_env_for(role)} is not valid JSON; refusing rather than "
                "treating a typo as 'no filter'."
            ) from exc

    # The System1 default is applied *before* the shared normaliser, because that
    # normaliser refuses ``service`` with no endpoint — and "refuse rather than
    # guess an address" is exactly the property that must survive here. The
    # default is a value the operator already configured, not a guess.
    if isinstance(raw, Mapping):
        signal = str(raw.get("signal") or FILTER_SIGNAL_OFF).strip().lower()
        if signal == FILTER_SIGNAL_SERVICE and not str(raw.get("endpoint") or "").strip():
            environ = os.environ if env is None else env
            base = str(environ.get(SYSTEM1_BASE_URL_ENV) or "").strip()
            if not base:
                raise FilterConfigError(
                    f"{role} is set to the 'service' backend but names no "
                    f"endpoint, and {SYSTEM1_BASE_URL_ENV} is not set, so this "
                    "filter is not configured."
                )
            raw = {**raw, "endpoint": base}

    try:
        config = normalize_decision_config(raw)
    except DecisionConfigError as exc:
        raise FilterConfigError(str(exc)) from exc
    return config


def public_filter_config(
    role: str,
    *,
    raw: Any = None,
    env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """What an operator may read: which backend, and whether it is configured.

    Mirrors :func:`swarm.core.decision_routing.public_decision_config`,
    including the part that matters most: the endpoint **value** is absent and
    only ``endpoint_configured`` is reported, because this projection reaches
    surfaces the person reading it did not configure an address for.
    """
    try:
        config = resolve_filter_config(role, raw=raw, env=env)
    except FilterConfigError:
        return {"signal": FILTER_SIGNAL_OFF, "configured": False, "invalid": True}
    signal = config.get("signal", FILTER_SIGNAL_OFF)
    return {
        "signal": signal,
        "configured": signal != FILTER_SIGNAL_OFF,
        "invalid": False,
        "endpoint_configured": bool(config.get("endpoint")),
        **({"timeout_s": config["timeout_s"]} if config.get("timeout_s") is not None else {}),
    }


# --- The question ----------------------------------------------------------


def _question_id(role: str) -> str:
    return FILTER_IN_QUESTION if role == FILTER_IN_ROLE else FILTER_OUT_QUESTION


def _instructions(role: str) -> str:
    return (
        FILTER_IN_INSTRUCTIONS if role == FILTER_IN_ROLE else FILTER_OUT_INSTRUCTIONS
    )


def build_filter_request(role: str, subject: str, policy: str = "") -> dict[str, Any]:
    """The payload both backends answer: one closed-set boolean question.

    ``state`` is the text under judgement, ``criteria`` is the two-token
    allowlist. The bounded policy remains a named field for receipts and also
    travels in the question instructions: categorizer services consume only
    ``state`` and ``questions``, so a sibling policy field alone is ignored.
    """
    criteria = {
        FILTER_ALLOW_TOKEN: (
            f"the {FILTER_SUBJECT_LABEL.get(role, 'text')} may proceed"
            if role == FILTER_IN_ROLE
            else f"the {FILTER_SUBJECT_LABEL.get(role, 'text')} may be shown and stored"
        ),
        FILTER_BLOCK_TOKEN: (
            f"the {FILTER_SUBJECT_LABEL.get(role, 'text')} must not proceed"
            if role == FILTER_IN_ROLE
            else f"the {FILTER_SUBJECT_LABEL.get(role, 'text')} must not be shown or stored"
        ),
    }
    payload: dict[str, Any] = {
        "state": _clip(str(subject or ""), MAX_MESSAGE_CHARS),
        "questions": {
            _question_id(role): {
                "type": "choice",
                "instructions": _instructions(role),
                "criteria": criteria,
            }
        },
    }
    text = str(policy or "").strip()
    if text:
        payload["policy"] = _clip(text, MAX_POLICY_CHARS)
        payload["questions"][_question_id(role)]["instructions"] += (
            "\nOperator policy:\n" + payload["policy"]
        )
    return payload


def validate_allow(
    raw: Any,
    *,
    role: str,
    started: float,
    signal: str,
    facts: dict[str, Any],
    reason: str = "",
) -> FilterVerdict:
    """The single allowlist gate both backends go through.

    Accepts a real boolean, ``{"allow": bool}``, or one of the two tokens.
    Everything else refuses. In particular a missing ``allow``, a string
    ``"allow": "no"``, ``1``/``0``, a list, prose and an unknown token are all
    *no answer*: coercing any of them into a block or an allow is the failure
    this whole module exists to prevent.

    *reason* is carried separately because the service answers the **token**
    (``choice: "block"``) alongside its own prose, while the chat model answers
    the **object** (``{"allow": false, "reason": …}``). Taking the reason from
    wherever it actually arrives keeps one validation path for both instead of
    one path per backend.
    """
    allow: bool | None = None
    if isinstance(raw, bool):
        allow = raw
    elif isinstance(raw, Mapping):
        value = raw.get("allow")
        if isinstance(value, bool):
            allow = value
        else:
            return _no_action(
                role,
                CODE_MALFORMED,
                "the filter did not answer with a boolean allow",
                signal=signal,
                started=started,
                facts=facts,
            )
    elif isinstance(raw, str):
        token = raw.strip().lower()
        if token in FILTER_CHOICES:
            allow = token == FILTER_ALLOW_TOKEN
        else:
            return _no_action(
                role,
                CODE_MALFORMED,
                "the filter named a choice outside the two-value allowlist",
                signal=signal,
                started=started,
                facts=facts,
            )
    else:
        return _no_action(
            role,
            CODE_MALFORMED,
            "the filter's answer was not a boolean, an object, or a choice",
            signal=signal,
            started=started,
            facts=facts,
        )

    status = STATUS_ALLOWED if allow else STATUS_BLOCKED
    text = str(reason or "").strip()
    if not text and isinstance(raw, Mapping):
        text = str(raw.get("reason") or "").strip()
    return FilterVerdict(
        role=role,
        status=status,
        allow=allow,
        signal=signal,
        reason=_clip(text, MAX_POLICY_CHARS),
        elapsed_ms=int((time.monotonic() - started) * 1000),
        facts=facts,
    )


# --- The decision ----------------------------------------------------------

#: A service call: ``(payload, endpoint, timeout_s) -> decoded JSON body``.
ServiceCall = Callable[[dict[str, Any], str, float], Awaitable[Any]]
#: A chat-model call: ``(prompt, model, schema_enforced) -> answer text``.
LlmAnswer = Callable[[str, str, bool], Awaitable[str]]

#: One live decision-model request at a time on this host. A bounded wait, and
#: a refusal rather than a queue when the slot is not free in time.
_DECISION_SLOT = threading.BoundedSemaphore(1)


def _acquire_slot(timeout_s: float) -> bool:
    return _DECISION_SLOT.acquire(timeout=max(0.0, float(timeout_s)))


async def decide_filter(
    role: str,
    subject: str,
    policy: str = "",
    config: Mapping[str, Any] | None = None,
    *,
    service_call: ServiceCall | None = None,
    llm_answer: LlmAnswer | None = None,
) -> FilterVerdict:
    """Decide allow/block for *subject*, or record why nothing was decided.

    Never raises for a backend failure and never blocks on one. ``service`` and
    ``llm`` are alternatives chosen by configuration, not stages: a configured
    service that fails returns :data:`STATUS_NO_ACTION` and the chat model is
    never asked, because answering with a model the operator did not name is a
    different question than the one they asked.
    """
    if role not in FILTER_ROLES:
        return _no_action(
            role, CODE_INVALID_CONFIG, "unknown filter role", started=time.monotonic()
        )
    started = time.monotonic()
    signal = str((config or {}).get("signal") or FILTER_SIGNAL_OFF)
    if signal == FILTER_SIGNAL_OFF:
        return _no_action(
            role,
            CODE_NOT_CONFIGURED,
            "no filter backend is configured for this seat",
            signal=signal,
            started=started,
        )

    timeout_s = float((config or {}).get("timeout_s") or DEFAULT_TIMEOUT_S)
    if not _acquire_slot(timeout_s):
        return _no_action(
            role,
            CODE_BUSY,
            "another decision was already in flight, so this one took no action",
            signal=signal,
            started=started,
        )
    try:
        if signal == FILTER_SIGNAL_SERVICE:
            return await _decide_with_service(role, subject, policy, config, service_call, started)
        if signal == FILTER_SIGNAL_LLM:
            return await _decide_with_chat_llm(role, subject, policy, llm_answer, started)
        return _no_action(
            role,
            CODE_INVALID_CONFIG,
            f"unknown filter signal {signal!r}",
            signal=signal,
            started=started,
        )
    finally:
        try:
            _DECISION_SLOT.release()
        except ValueError:  # pragma: no cover - release is paired with acquire
            logger.warning("filter decision slot released more than once")


async def _decide_with_service(
    role: str,
    subject: str,
    policy: str,
    config: Mapping[str, Any],
    service_call: ServiceCall | None,
    started: float,
) -> FilterVerdict:
    endpoint = str((config or {}).get("endpoint") or "")
    timeout_s = float((config or {}).get("timeout_s") or DEFAULT_TIMEOUT_S)
    signal = "decision_service"
    call = service_call or post_decision_request
    try:
        body = await call(build_filter_request(role, subject, policy), endpoint, timeout_s)
    except TimeoutError:
        return _no_action(
            role,
            CODE_TIMEOUT,
            f"the decision service did not answer within {timeout_s:g}s",
            signal=signal,
            started=started,
        )
    except Exception as exc:  # noqa: BLE001 - every transport failure takes no action
        kind = type(exc).__name__
        if is_timeout(exc):
            # Checked before the transport test: an ``httpx`` timeout *is* a
            # ``TransportError``, and reporting it as "unreachable" would hide the
            # one number the operator can act on — the configured bound.
            return _no_action(
                role,
                CODE_TIMEOUT,
                f"the decision service did not answer within {timeout_s:g}s",
                signal=signal,
                started=started,
            )
        code = CODE_TRANSPORT if is_transport(exc) else CODE_HTTP
        logger.info("filter service call failed: %s %s", kind, str(exc or "").strip()[:200])
        return _no_action(
            role,
            code,
            (
                "the decision service could not be reached"
                if code == CODE_TRANSPORT
                else "the decision service returned an error"
            ),
            signal=signal,
            started=started,
            facts={"transport_error": kind},
        )
    return _verdict_from_service_body(role, body, started=started)


def _verdict_from_service_body(role: str, body: Any, *, started: float) -> FilterVerdict:
    signal = "decision_service"
    if not isinstance(body, Mapping):
        return _no_action(
            role,
            CODE_MALFORMED,
            "the decision service returned a body that is not an object",
            signal=signal,
            started=started,
        )
    answers = body.get("answers")
    if not isinstance(answers, Mapping):
        return _no_action(
            role,
            CODE_MALFORMED,
            "the decision service returned no answers object",
            signal=signal,
            started=started,
        )
    answer = answers.get(_question_id(role))
    if not isinstance(answer, Mapping):
        return _no_action(
            role,
            CODE_MALFORMED,
            f"the decision service did not answer the '{_question_id(role)}' question",
            signal=signal,
            started=started,
        )

    facts: dict[str, Any] = {}
    declared = str(answer.get("type") or "").strip()
    if declared and declared != "choice":
        facts["answer_type"] = declared
    probabilities = answer.get("probabilities")
    if isinstance(probabilities, Mapping):
        facts["probabilities"] = {
            str(key): float(value) for key, value in probabilities.items()
        }
    if answer.get("confidence") is not None:
        facts["service_reported_confidence"] = answer.get("confidence")
    abstain = answers.get("abstain")
    if isinstance(abstain, Mapping):
        facts["service_abstention_head"] = abstain.get("noul")

    return validate_allow(
        answer.get("choice"),
        role=role,
        started=started,
        signal=signal,
        facts=facts,
        reason=str(answer.get("reason") or ""),
    )


async def _decide_with_chat_llm(
    role: str,
    subject: str,
    policy: str,
    llm_answer: LlmAnswer | None,
    started: float,
) -> FilterVerdict:
    """Ask the resolved chat model for a strict structured boolean.

    Resolution reuses ``llm_task_routing`` — the same owner the roster's
    routing decision uses — so there is one place that knows which chat model is
    configured and one place to change it.
    """
    signal = "chat_llm_schema"
    try:
        from swarm.core.llm_task_routing import (
            load_swarm_config,
            model_id_for_profile,
            resolve_chat_model,
        )
    except Exception as exc:  # noqa: BLE001
        logger.info("filter could not import model routing: %s", exc)
        return _no_action(
            role, CODE_NO_LLM, "the configured chat model could not be resolved",
            signal=signal, started=started,
        )
    try:
        cfg = load_swarm_config()
        route = resolve_chat_model(cfg)
        model = model_id_for_profile(route.profile, cfg)
    except Exception as exc:  # noqa: BLE001
        logger.info("filter could not resolve a chat model: %s", exc)
        return _no_action(
            role, CODE_NO_LLM, "the configured chat model could not be resolved",
            signal=signal, started=started,
        )
    if not model or str(model) == "default":
        return _no_action(
            role,
            CODE_NO_LLM,
            "no chat model is configured to answer the filter question",
            signal=signal,
            started=started,
        )

    prompt = build_filter_prompt(role, subject, policy)
    call = llm_answer or _chat_model_allow
    try:
        raw = await call(prompt, str(model), True)
    except Exception as exc:  # noqa: BLE001
        if not schema_unsupported(exc):
            logger.info("filter chat call failed: %s", type(exc).__name__)
            return _no_action(
                role,
                CODE_LLM_FAILED,
                "the configured chat model could not answer the filter question",
                signal=signal,
                started=started,
            )
        try:
            raw = await call(prompt, str(model), False)
        except Exception as retry_exc:  # noqa: BLE001
            logger.info(
                "filter chat call failed after instruction fallback: %s",
                type(retry_exc).__name__,
            )
            return _no_action(
                role,
                CODE_LLM_FAILED,
                "the configured chat model could not answer the filter question",
                signal="chat_llm_instruction",
                started=started,
            )
        signal = "chat_llm_instruction"

    return _verdict_from_llm_text(role, raw, signal=signal, started=started)


def build_filter_prompt(role: str, subject: str, policy: str = "") -> str:
    """The same closed-set question, asked of the chat model."""
    lines = [f"{_instructions(role)}"]
    text = str(policy or "").strip()
    if text:
        lines.append(f"Policy:\n{_clip(text, MAX_POLICY_CHARS)}")
    lines.append(f"{FILTER_SUBJECT_LABEL.get(role, 'Text').capitalize()}:\n{_clip(str(subject or ''), MAX_MESSAGE_CHARS)}")
    lines.append(
        'Answer with JSON only: {"allow": true|false, "reason": "..."} '
        "— `allow` is required."
    )
    return "\n\n".join(lines)


def _allow_response_schema() -> dict[str, Any]:
    """Strict schema: the model cannot omit the boolean."""
    return {
        "type": "json_schema",
        "json_schema": {
            "name": "swarm_filter_allow",
            "strict": True,
            "schema": {
                "type": "object",
                "properties": {
                    "allow": {"type": "boolean"},
                    "reason": {"type": "string"},
                },
                "required": ["allow"],
                "additionalProperties": False,
            },
        },
    }


async def _chat_model_allow(prompt: str, model: str, schema_enforced: bool) -> str:
    """One chat completion against the resolved chat model."""
    from openai import OpenAI

    from swarm.utils.env_utils import openai_client_kwargs

    request: dict[str, Any] = {
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "temperature": 0,
        "max_tokens": FILTER_LLM_MAX_TOKENS,
    }
    if schema_enforced:
        request["response_format"] = _allow_response_schema()
    client = OpenAI(**openai_client_kwargs())
    response = client.chat.completions.create(**request)
    choices = getattr(response, "choices", None) or []
    if not choices:
        return ""
    message = getattr(choices[0], "message", None)
    return str(getattr(message, "content", None) or "")


def _verdict_from_llm_text(
    role: str, raw: Any, *, signal: str, started: float
) -> FilterVerdict:
    facts = {"schema_enforced": signal == "chat_llm_schema"}
    text = str(raw or "").strip()
    if not text:
        return _no_action(
            role,
            CODE_MALFORMED,
            "the chat model returned an empty answer for the filter question",
            signal=signal,
            started=started,
            facts=facts,
        )
    payload: Any = None
    try:
        payload = json.loads(text)
    except ValueError:
        # A fenced object is still an object; prose around it is not.
        start, end = text.find("{"), text.rfind("}")
        if start != -1 and end > start:
            try:
                payload = json.loads(text[start : end + 1])
            except ValueError:
                payload = None
    return validate_allow(payload, role=role, started=started, signal=signal, facts=facts)
