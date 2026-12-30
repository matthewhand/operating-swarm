"""The decision step of an optional decision-routed roster send.

Grounded in ``docs/architecture/turn-routing-and-consensus.md`` ("Routed
group"): an existing team roster, addressed to all of its members, may instead
name **one** eligible member. This module owns that choice and nothing else.
It is not the roster store (``team_rosters``), not the dispatcher
(``team_roster_executor``), not a chat kind, and not a second model registry.
Model resolution reuses ``llm_task_routing``; nothing here re-declares what a
profile or a model type is.

Two signals, and only two:

``service``
    ``POST {endpoint}/v1/decisions`` with ``state`` plus one ``choice``
    question whose ``criteria`` map is the snapshot's **durable member ids**.
    That is the contract a live probe measured against the decision service: a
    ``choice`` answer carries ``choice`` plus a ``probabilities`` map, and an
    optional ``noul`` answer carries an abstention head.

``llm``
    The **existing resolved chat model** (``llm_task_routing.resolve_chat_model``)
    answering the same closed-set question, with provider-enforced structured
    output where the provider supports it and an instruction-shaped JSON prompt
    where it demonstrably does not. Both shapes are validated identically: a
    prompt for JSON is a weaker generation mechanism, never a weaker contract.

What this module refuses, and why that is the point
-----------------------------------------------------
There is no score threshold anywhere in this file, and that is a decision, not
an omission. A retired candidate for this contract carried
``ABSTAIN_NOUL_THRESHOLD = 0.5`` and dropped a decisive answer: the live
measurement in ``decision-model-live-consumer-proof-result.md`` recorded the
service naming the correct billing desk at p=0.9363 while its own separate
abstention head read 0.6401, so the pick was discarded for crossing a
constant nobody had calibrated. Moving that number to make a demonstration
behave would be inventing a reliability claim.

So the rule is a **finite allowlist**, not a score: the answer must name
exactly one id from the immutable snapshot taken for this turn, and anything
else -- a foreign id, two ids, no id, an unparseable body, a timeout, an
unreachable service, an HTTP error -- is a refusal carrying its reason. A
refusal dispatches nobody. There is no "first candidate", no silent fan-out,
and no picking the higher confidence between two services.

What is deliberately still open
-------------------------------
* **An abstention head that fires alongside a confident in-allowlist choice
  does not veto it here.** Its score is recorded as a fact so the operator can
  see it. Whether a calibrated abstention *should* veto is an unresolved
  semantic question that needs its own evaluation; this slice states the
  behaviour instead of hiding it behind a constant.
* **Explicitly configured service, no LLM fallback.** A configured endpoint
  that times out or is unreachable refuses. Quietly spending a chat model
  after the operator named a service would change what the operator asked for.
* **No equivalent-service twin.** Redundancy is not corroboration, and the
  second endpoint in the retired candidate was unreachable in the live probe.
* **No bounded repair attempt.** A malformed answer refuses with its reason;
  re-asking the model is the design's next step, not this slice's.

Every refusal reason is written to be shown to an operator, so **no reason
string may contain the configured endpoint**: deployment addresses are
configuration, and they belong in ignored operator artifacts, never in a
transcript row.
"""

from __future__ import annotations

import json
import logging
import time
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Iterable, Mapping, Sequence
from urllib.parse import urlsplit

logger = logging.getLogger(__name__)

# --- Configuration surface --------------------------------------------------
#
# Addresses are configuration, never code, and this slice has exactly one owner
# for them: the roster document's optional ``decision`` block, normalized by
# :func:`normalize_decision_config` and stored by ``team_rosters``. There is no
# environment override and no second config file, because a hidden global
# override could silently change which member a send dispatches to.

SIGNAL_OFF = "off"
SIGNAL_SERVICE = "service"
SIGNAL_LLM = "llm"
SIGNALS: tuple[str, ...] = (SIGNAL_OFF, SIGNAL_SERVICE, SIGNAL_LLM)

#: Keys this block accepts. Anything else is a typo, and a typo must not read
#: as "routing is off" -- that would silently restore a fan-out the operator
#: thought they had replaced.
DECISION_CONFIG_KEYS: frozenset[str] = frozenset({"signal", "endpoint", "timeout_s"})

#: Read-only projections :func:`public_decision_config` adds to every roster it
#: publishes. They answer "is a service configured?" and "is this block
#: trustworthy?" from the roster alone; neither is configuration, so neither is
#: ever stored. They are tolerated on input ONLY so a document this module
#: published can be handed straight back -- ``serialize_roster`` output feeds
#: org-pack import, the marketplace catalog and any client that reads a roster
#: and writes it back, and a serializer that refuses its own output is a trap
#: rather than strictness. A non-boolean value here is still refused, because a
#: hand-edited ``"invalid": "no"`` is a typo like any other.
DECISION_READ_ONLY_KEYS: frozenset[str] = frozenset({"invalid", "endpoint_configured"})

#: The decision API path a live probe measured. The base is configuration; the
#: path is contract.
DECISIONS_PATH = "/v1/decisions"

#: The one question this step asks. Question ids are contract-level.
RESPONDER_QID = "responder"

# --- Bounds ----------------------------------------------------------------
#
# Named, and each is a ceiling on work this step may impose rather than a
# policy about who should win.

DEFAULT_TIMEOUT_S = 8.0
MIN_TIMEOUT_S = 0.5
MAX_TIMEOUT_S = 60.0

#: There is no shortlist (the roster tail is never silently dropped), so past
#: this many candidates the step refuses and says so.
MAX_CANDIDATES = 500

#: Matches the roster store's own member-description cap, so a stored member is
#: never re-truncated here.
LABEL_MAX = 280

#: Bounds the request body: a long operator message must not be able to bury the
#: candidate table.
MAX_MESSAGE_CHARS = 4000

#: One member selection needs a few hundred tokens at most; a longer answer is a
#: failure, not a longer answer.
LLM_MAX_TOKENS = 200

# --- Statuses, codes, signals ----------------------------------------------

STATUS_SELECTED = "selected"
STATUS_REFUSED = "refused"

CODE_INVALID_CONFIG = "invalid_config"
CODE_NO_CANDIDATES = "no_candidate_members"
CODE_SEQUENTIAL_CONFLICT = "sequential_conflict"
CODE_STALE_ROSTER = "roster_changed_during_decision"
CODE_TIMEOUT = "service_timeout"
CODE_TRANSPORT = "service_unreachable"
CODE_HTTP = "service_http_error"
CODE_MALFORMED = "malformed_service_answer"
CODE_UNKNOWN_ID = "member_not_in_snapshot"
CODE_AMBIGUOUS = "ambiguous_answer"
CODE_NO_LLM = "no_configured_chat_model"
CODE_LLM_FAILED = "llm_call_failed"
CODE_LLM_MALFORMED = "malformed_llm_answer"

SIGNAL_USED_SERVICE = "decision_service"
SIGNAL_USED_LLM_SCHEMA = "chat_llm_schema"
SIGNAL_USED_LLM_INSTRUCTION = "chat_llm_instruction"

RESPONDER_INSTRUCTIONS = (
    "Choose the single member whose stated purpose best fits this request. "
    "Answer with exactly one id from the candidate list, copied verbatim."
)

#: Tokens that identify a *provider* refusing the structured-output parameter,
#: as opposed to a provider failing for any other reason. The instruction
#: fallback is reached through this list only, so a transient 500 or a bad key
#: cannot quietly downgrade the contract.
SCHEMA_REJECTION_TOKENS: tuple[str, ...] = (
    "response_format",
    "json_schema",
    "structured output",
    "structured_output",
    "unsupported",
    "not supported",
    "unknown parameter",
    "unrecognized request argument",
    "invalid_request_error",
)

#: A service call: ``(payload, endpoint, timeout_s) -> decoded JSON body``.
ServiceCall = Callable[[dict[str, Any], str, float], Awaitable[Any]]
#: A chat-model call: ``(prompt, ids, model, schema_enforced) -> member id text``.
LlmSelect = Callable[[str, Sequence[str], str, bool], Awaitable[str]]


class DecisionConfigError(ValueError):
    """A stored or posted ``decision`` block this step will not act on."""


class _ServiceHTTPError(RuntimeError):
    """A decision service that answered with an error status."""

    def __init__(self, status_code: int) -> None:
        super().__init__(f"HTTP {status_code}")
        self.status_code = int(status_code)


# --- Candidates ------------------------------------------------------------


@dataclass(frozen=True)
class DecisionCandidate:
    """One eligible member, addressed by its durable member id."""

    member_id: str
    label: str
    description: str
    source: str
    order: int

    def criteria_label(self) -> str:
        label = self.label.strip() or self.member_id
        if self.description and self.description != label:
            return f"{label} — {self.description}"
        return label


@dataclass(frozen=True)
class DecisionSnapshot:
    """An immutable eligible-member snapshot for one turn.

    Built once, before the decision runs. Every id in a result is validated
    against *this* set, so a roster edited mid-turn cannot redirect a decision
    that already ran.
    """

    candidates: tuple[DecisionCandidate, ...] = ()
    duplicate_member_ids: tuple[str, ...] = ()

    def __len__(self) -> int:
        return len(self.candidates)

    def __bool__(self) -> bool:
        return bool(self.candidates)

    @property
    def member_ids(self) -> tuple[str, ...]:
        return tuple(c.member_id for c in self.candidates)

    @property
    def allowlist(self) -> frozenset[str]:
        return frozenset(c.member_id for c in self.candidates)

    def by_member_id(self, member_id: str) -> DecisionCandidate | None:
        for candidate in self.candidates:
            if candidate.member_id == member_id:
                return candidate
        return None

    def source_of(self, member_id: str) -> str:
        candidate = self.by_member_id(member_id)
        return candidate.source if candidate is not None else ""

    def criteria(self) -> dict[str, str]:
        """``{member id: concise label}`` -- the finite set a decision may name."""
        return {c.member_id: c.criteria_label() for c in self.candidates}

    def public_dict(self) -> dict[str, Any]:
        return {
            "candidate_count": len(self.candidates),
            "member_ids": list(self.member_ids),
            "duplicate_member_ids": list(self.duplicate_member_ids),
        }


def _truncate(text: str, limit: int) -> str:
    value = (text or "").strip()
    if len(value) <= limit:
        return value
    return value[: max(0, limit - 1)].rstrip() + "…"


def clip_text(text: str, limit: int) -> str:
    """The truncator, public.

    Exists so a sibling decision step (:mod:`swarm.core.filter_verdict`) bounds
    its own request bodies with the same rule instead of growing a second one.
    """
    return _truncate(text, limit)


def build_snapshot(
    members: Iterable[Mapping[str, Any]],
    *,
    max_candidates: int = MAX_CANDIDATES,
) -> DecisionSnapshot:
    """Snapshot eligible members into a validated, addressable candidate set.

    Duplicate member ids collapse to the **first declared** row: an id-keyed
    answer would otherwise be ambiguous, and an ambiguous answer is a wrong
    dispatch. Duplicate *display names* do not collapse -- two members may share
    a name and still be two distinct seats, which is why the id is the dispatch
    key and the name is only ever an explanation.
    """
    candidates: list[DecisionCandidate] = []
    seen: set[str] = set()
    duplicates: list[str] = []
    for row in members or []:
        if not isinstance(row, Mapping):
            continue
        member_id = str(row.get("id") or "").strip()
        if not member_id:
            continue
        if member_id in seen:
            duplicates.append(member_id)
            continue
        seen.add(member_id)
        label = _truncate(str(row.get("name") or "").strip() or member_id, 120)
        description = _truncate(
            str(row.get("description") or row.get("specialty") or "").strip(), LABEL_MAX
        )
        candidates.append(
            DecisionCandidate(
                member_id=member_id,
                label=label,
                description=description,
                source=str(row.get("source") or "").strip(),
                order=len(candidates),
            )
        )
    if len(candidates) > max_candidates:
        raise DecisionConfigError(
            f"{len(candidates)} eligible members exceeds the explicit input "
            f"budget of {max_candidates}; this step refuses rather than dropping "
            "the roster tail"
        )
    return DecisionSnapshot(
        candidates=tuple(candidates), duplicate_member_ids=tuple(duplicates)
    )


# --- Configuration ---------------------------------------------------------


def normalize_decision_config(raw: Any) -> dict[str, Any]:
    """Validate a roster's optional ``decision`` block. Raises on bad input.

    Strict on purpose. An unknown key, an unknown signal, a non-HTTP endpoint,
    credentials embedded in a URL, or a missing endpoint on ``signal=service``
    are all refused here, so a typo cannot read as "routing is off" and quietly
    restore a fan-out.
    """
    if raw is None or raw == {} or raw == "":
        return {"signal": SIGNAL_OFF}
    if not isinstance(raw, Mapping):
        raise DecisionConfigError("decision must be an object.")

    unknown = sorted(set(raw) - DECISION_CONFIG_KEYS - DECISION_READ_ONLY_KEYS)
    if unknown:
        raise DecisionConfigError(
            "decision has unsupported keys: "
            f"{', '.join(unknown)} (supported: {', '.join(sorted(DECISION_CONFIG_KEYS))})"
        )
    for key in sorted(DECISION_READ_ONLY_KEYS & set(raw)):
        if not isinstance(raw[key], bool):
            raise DecisionConfigError(f"decision.{key} is a read-only flag and must be a boolean.")

    signal = str(raw.get("signal") or SIGNAL_OFF).strip().lower()
    if signal not in SIGNALS:
        raise DecisionConfigError(
            f"decision.signal must be one of {', '.join(SIGNALS)}."
        )

    endpoint = str(raw.get("endpoint") or "").strip()
    if signal == SIGNAL_SERVICE:
        if not endpoint:
            raise DecisionConfigError(
                "decision.endpoint is required when decision.signal is 'service'."
            )
        endpoint = normalize_endpoint(endpoint)

    timeout_s = DEFAULT_TIMEOUT_S
    if raw.get("timeout_s") is not None:
        try:
            timeout_s = float(raw.get("timeout_s"))
        except (TypeError, ValueError) as exc:
            raise DecisionConfigError("decision.timeout_s must be a number.") from exc
        if not MIN_TIMEOUT_S <= timeout_s <= MAX_TIMEOUT_S:
            raise DecisionConfigError(
                f"decision.timeout_s must be between {MIN_TIMEOUT_S} and {MAX_TIMEOUT_S}."
            )

    config: dict[str, Any] = {"signal": signal}
    if endpoint:
        config["endpoint"] = endpoint
    if signal == SIGNAL_SERVICE:
        config["timeout_s"] = timeout_s
    return config


def normalize_endpoint(value: Any) -> str:
    """A decision endpoint: ``http``/``https``, no credentials, no query.

    Credentials in a URL are refused rather than stored or logged. The trailing
    slash is trimmed so the joined path is not doubled.
    """
    text = str(value or "").strip()
    if not text:
        raise DecisionConfigError("decision.endpoint must not be empty.")
    parts = urlsplit(text)
    if parts.scheme not in {"http", "https"}:
        raise DecisionConfigError("decision.endpoint must be an http:// or https:// URL.")
    if parts.username or parts.password:
        raise DecisionConfigError("decision.endpoint must not carry credentials.")
    if parts.query or parts.fragment:
        raise DecisionConfigError("decision.endpoint must not carry a query or fragment.")
    if not parts.netloc:
        raise DecisionConfigError("decision.endpoint must name a host.")
    return text.rstrip("/")


def public_decision_config(raw: Any) -> dict[str, Any]:
    """The effective decision config for the roster's read surfaces.

    Answers "who answers this roster, and is a service configured for it", which
    is the question an operator has when a send routed somewhere unexpected.

    The endpoint **value** is deliberately absent. ``serialize_roster`` feeds
    more than the operator's own REST read: it feeds the workspace library,
    ``operator_plane`` org packs (exported and imported across deployments) and
    the marketplace catalog. A configured address is deployment topology, and
    those surfaces carry it somewhere the person reading it did not configure.
    ``endpoint_configured`` says there is one; the value stays in the roster
    store the operator wrote it into.
    """
    try:
        config = normalize_decision_config(raw)
    except DecisionConfigError:
        return {"signal": SIGNAL_OFF, "invalid": True, "endpoint_configured": False}
    public: dict[str, Any] = {
        "signal": config["signal"],
        "invalid": False,
        "endpoint_configured": bool(config.get("endpoint")),
    }
    if config.get("timeout_s") is not None:
        public["timeout_s"] = config["timeout_s"]
    return public


# --- Outcome ---------------------------------------------------------------


@dataclass(frozen=True)
class DecisionOutcome:
    """What the decision step concluded, and why.

    ``status == STATUS_SELECTED`` is the only state that may dispatch, and only
    to ``member_id`` -- a member id from the snapshot the caller passed in.
    """

    status: str
    signal: str = ""
    member_id: str = ""
    label: str = ""
    code: str = ""
    reason: str = ""
    elapsed_ms: int = 0
    #: What the configured signal reported without being ranked on it: the
    #: service's own distribution, its reported confidence, its abstention head,
    #: and whether the chat model actually enforced the schema. Evidence for a
    #: reviewer, never a ranking input.
    facts: dict[str, Any] = field(default_factory=dict)
    candidate_count: int = 0

    @property
    def selected(self) -> bool:
        return self.status == STATUS_SELECTED

    def public_dict(self) -> dict[str, Any]:
        return {
            "status": self.status,
            "signal": self.signal,
            "member_id": self.member_id,
            "label": self.label,
            "code": self.code,
            "reason": self.reason,
            "elapsed_ms": self.elapsed_ms,
            "candidate_count": self.candidate_count,
            "facts": dict(self.facts),
        }


def _refusal(
    code: str,
    reason: str,
    *,
    signal: str = "",
    started: float,
    candidate_count: int,
    facts: dict[str, Any] | None = None,
) -> DecisionOutcome:
    return DecisionOutcome(
        status=STATUS_REFUSED,
        signal=signal,
        code=code,
        reason=reason,
        elapsed_ms=int((time.monotonic() - started) * 1000),
        facts=dict(facts or {}),
        candidate_count=candidate_count,
    )


# --- The decision ----------------------------------------------------------


def build_request(snapshot: DecisionSnapshot, message: str) -> dict[str, Any]:
    """The request body both signals answer: one closed-set ``choice`` question.

    The candidate set is a **finite allowlist of durable member ids**. There is
    no abstention question in it: an abstention head that this step does not
    honour should not be solicited, because a recorded answer nobody acts on is
    a claim about the operator's service that nothing supports.
    """
    return {
        "state": _truncate(str(message or ""), MAX_MESSAGE_CHARS),
        "questions": {
            RESPONDER_QID: {
                "type": "choice",
                "instructions": RESPONDER_INSTRUCTIONS,
                "criteria": snapshot.criteria(),
            }
        },
    }


def _validated_selection(
    snapshot: DecisionSnapshot, raw: Any, *, started: float, signal: str, facts: dict[str, Any]
) -> DecisionOutcome:
    """The single allowlist gate both signals go through.

    Accepts one id from the snapshot and nothing else. A list of ids, an
    unknown id, a bare probability, or prose all refuse, because every one of
    them would otherwise have to be resolved by guessing -- and a guessed
    dispatch is the failure this whole step exists to prevent.
    """
    count = len(snapshot)
    if isinstance(raw, (list, tuple, set)):
        ids = [str(item).strip() for item in raw]
        if len(ids) == 1:
            raw = ids[0]
        else:
            return _refusal(
                CODE_AMBIGUOUS,
                f"the decision named {len(ids)} members; exactly one is required",
                signal=signal,
                started=started,
                candidate_count=count,
                facts=facts,
            )
    if not isinstance(raw, str) or not raw.strip():
        return _refusal(
            CODE_MALFORMED,
            "the decision did not name a member id",
            signal=signal,
            started=started,
            candidate_count=count,
            facts=facts,
        )
    member_id = raw.strip()
    if member_id not in snapshot.allowlist:
        return _refusal(
            CODE_UNKNOWN_ID,
            "the decision named a member that is not in this turn's snapshot",
            signal=signal,
            started=started,
            candidate_count=count,
            facts={**facts, "rejected_member_id": member_id},
        )
    candidate = snapshot.by_member_id(member_id)
    return DecisionOutcome(
        status=STATUS_SELECTED,
        signal=signal,
        member_id=member_id,
        label=candidate.label if candidate else member_id,
        elapsed_ms=int((time.monotonic() - started) * 1000),
        facts=facts,
        candidate_count=count,
    )


async def decide_responder(
    snapshot: DecisionSnapshot,
    message: str,
    config: Mapping[str, Any],
    *,
    service_call: ServiceCall | None = None,
    llm_select: LlmSelect | None = None,
) -> DecisionOutcome:
    """Resolve the one member that should answer, or refuse with a reason.

    Never raises for a signal failure and never dispatches anything itself. A
    configured ``service`` that fails does **not** fall back to the chat model:
    the operator named a service, and spending a different one after it fails
    would answer a question they did not ask.
    """
    started = time.monotonic()
    signal = str((config or {}).get("signal") or SIGNAL_OFF)
    if not snapshot:
        return _refusal(
            CODE_NO_CANDIDATES,
            "the roster has no eligible member to choose between",
            signal=signal,
            started=started,
            candidate_count=0,
        )
    if signal == SIGNAL_SERVICE:
        return await _decide_with_service(snapshot, message, config, service_call, started)
    if signal == SIGNAL_LLM:
        return await _decide_with_chat_llm(snapshot, message, llm_select, started)
    return _refusal(
        CODE_INVALID_CONFIG,
        "decision routing is not configured for this roster",
        signal=signal,
        started=started,
        candidate_count=len(snapshot),
    )


async def _decide_with_service(
    snapshot: DecisionSnapshot,
    message: str,
    config: Mapping[str, Any],
    service_call: ServiceCall | None,
    started: float,
) -> DecisionOutcome:
    endpoint = str((config or {}).get("endpoint") or "")
    timeout_s = float((config or {}).get("timeout_s") or DEFAULT_TIMEOUT_S)
    signal = SIGNAL_USED_SERVICE
    call = service_call or post_decision_request
    try:
        body = await call(build_request(snapshot, message), endpoint, timeout_s)
    except TimeoutError as exc:
        return _refusal(
            CODE_TIMEOUT,
            f"the decision service did not answer within {timeout_s:g}s",
            signal=signal,
            started=started,
            candidate_count=len(snapshot),
        )
    except Exception as exc:  # noqa: BLE001 - every transport failure refuses
        detail = str(exc or "").strip()
        kind = type(exc).__name__
        if is_timeout(exc):
            # Checked before the transport test: an httpx timeout is a
            # TransportError, and reporting it as "unreachable" would hide the
            # one number the operator can act on — the configured bound.
            return _refusal(
                CODE_TIMEOUT,
                f"the decision service did not answer within {timeout_s:g}s",
                signal=signal,
                started=started,
                candidate_count=len(snapshot),
            )
        code = CODE_TRANSPORT if is_transport(exc) else CODE_HTTP
        reason = (
            "the decision service could not be reached"
            if code == CODE_TRANSPORT
            else "the decision service returned an error"
        )
        logger.info("decision service call failed: %s %s", kind, detail)
        return _refusal(
            code,
            reason,
            signal=signal,
            started=started,
            candidate_count=len(snapshot),
            facts={"transport_error": kind},
        )

    return _outcome_from_service_body(snapshot, body, started=started)


def is_timeout(exc: BaseException) -> bool:
    """A request that ran out of time, as opposed to one that never connected.

    ``httpx`` raises :class:`httpx.TimeoutException` for this and the builtin
    ``TimeoutError`` for a caller-supplied transport, and neither is an
    ``httpx.TransportError`` — so without this rule a real read timeout is
    reported as *unreachable* and the configured bound never reaches the
    operator. Found by running the real transport against a stub that took longer
    than the timeout, not by reading this code.
    """
    if isinstance(exc, TimeoutError):
        return True
    try:
        import httpx
    except Exception:  # noqa: BLE001
        return False
    return isinstance(exc, httpx.TimeoutException)


def _is_transport(exc: BaseException) -> bool:
    """A connection-level failure, as opposed to a service that answered."""
    return is_transport(exc)


def is_transport(exc: BaseException) -> bool:
    """A connection-level failure, as opposed to a service that answered.

    Public so a sibling decision step classifies its own transport errors with
    the same rule rather than guessing again at what "unreachable" means.
    """
    try:
        import httpx
    except Exception:  # noqa: BLE001
        return isinstance(exc, (OSError, ConnectionError))
    return isinstance(exc, httpx.TransportError)


def _outcome_from_service_body(
    snapshot: DecisionSnapshot, body: Any, *, started: float
) -> DecisionOutcome:
    signal = SIGNAL_USED_SERVICE
    if not isinstance(body, Mapping):
        return _refusal(
            CODE_MALFORMED,
            "the decision service returned a body that is not an object",
            signal=signal,
            started=started,
            candidate_count=len(snapshot),
        )
    answers = body.get("answers")
    if not isinstance(answers, Mapping):
        return _refusal(
            CODE_MALFORMED,
            "the decision service returned no answers object",
            signal=signal,
            started=started,
            candidate_count=len(snapshot),
        )
    answer = answers.get(RESPONDER_QID)
    if not isinstance(answer, Mapping):
        return _refusal(
            CODE_MALFORMED,
            f"the decision service did not answer the '{RESPONDER_QID}' question",
            signal=signal,
            started=started,
            candidate_count=len(snapshot),
        )

    facts: dict[str, Any] = {}
    declared_type = str(answer.get("type") or "").strip()
    if declared_type and declared_type != "choice":
        facts["answer_type"] = declared_type
    probabilities = answer.get("probabilities")
    if isinstance(probabilities, Mapping):
        facts["probabilities"] = {
            str(key): float(value) for key, value in probabilities.items()
        }
    if answer.get("confidence") is not None:
        # Recorded, never ranked on: the measured probe found this field moves
        # under candidate reordering, so it is not a top-1 probability.
        facts["service_reported_confidence"] = answer.get("confidence")
    abstain = answers.get("abstain")
    if isinstance(abstain, Mapping):
        # An abstention head is recorded, not obeyed: see the module docstring.
        facts["service_abstention_head"] = abstain.get("noul")

    return _validated_selection(
        snapshot,
        answer.get("choice"),
        started=started,
        signal=signal,
        facts=facts,
    )


async def post_decision_request(
    payload: dict[str, Any], endpoint: str, timeout_s: float
) -> Any:
    """The real transport: one POST to the configured decision endpoint."""
    import httpx

    async with httpx.AsyncClient(timeout=timeout_s) as client:
        response = await client.post(
            f"{endpoint}{DECISIONS_PATH}", json=payload
        )
    if response.status_code >= 400:
        raise _ServiceHTTPError(response.status_code)
    return response.json()


# --- The default chat-LLM path ---------------------------------------------


def _schema_unsupported(exc: BaseException) -> bool:
    """True only when the provider actually refused the schema parameter."""
    return schema_unsupported(exc)


def schema_unsupported(exc: BaseException) -> bool:
    """True only when the provider actually refused the schema parameter.

    Public so :mod:`swarm.core.filter_verdict` reaches its instruction-shaped
    retry through the *same* token list. A second copy of these strings would be
    a second judgement about what counts as a provider refusing structured
    output, and it would drift.
    """
    text = f"{type(exc).__name__} {exc}".lower()
    return any(token in text for token in SCHEMA_REJECTION_TOKENS)


async def _decide_with_chat_llm(
    snapshot: DecisionSnapshot,
    message: str,
    llm_select: LlmSelect | None,
    started: float,
) -> DecisionOutcome:
    """Ask the existing resolved chat model, schema-constrained where possible."""
    signal = SIGNAL_USED_LLM_SCHEMA
    ids = list(snapshot.member_ids)
    try:
        from swarm.core.llm_task_routing import (
            load_swarm_config,
            model_id_for_profile,
            resolve_chat_model,
        )
    except Exception as exc:  # noqa: BLE001
        logger.info("decision routing could not import model routing: %s", exc)
        return _refusal(
            CODE_NO_LLM,
            "the configured chat model could not be resolved",
            signal=signal,
            started=started,
            candidate_count=len(snapshot),
        )
    try:
        config = load_swarm_config()
        route = resolve_chat_model(config)
        model = model_id_for_profile(route.profile, config)
    except Exception as exc:  # noqa: BLE001
        logger.info("decision routing could not resolve a chat model: %s", exc)
        return _refusal(
            CODE_NO_LLM,
            "the configured chat model could not be resolved",
            signal=signal,
            started=started,
            candidate_count=len(snapshot),
        )
    if not model or str(model) == "default":
        # "No usable configured model" cannot choose a responder. It refuses
        # rather than guessing, and it does not reach for a member itself.
        return _refusal(
            CODE_NO_LLM,
            "no chat model is configured to answer the routing question",
            signal=signal,
            started=started,
            candidate_count=len(snapshot),
        )

    prompt = build_llm_prompt(snapshot, message)
    call = llm_select or _chat_model_select
    try:
        raw = await call(prompt, ids, str(model), True)
    except Exception as exc:  # noqa: BLE001
        if not _schema_unsupported(exc):
            logger.info("decision routing chat call failed: %s", type(exc).__name__)
            return _refusal(
                CODE_LLM_FAILED,
                "the configured chat model could not answer the routing question",
                signal=signal,
                started=started,
                candidate_count=len(snapshot),
            )
        # The provider rejected structured output itself, so the same question
        # goes once more as instruction-shaped JSON. Validation is unchanged:
        # a prompt for JSON is a weaker mechanism, not a weaker contract.
        try:
            raw = await call(prompt, ids, str(model), False)
        except Exception as retry_exc:  # noqa: BLE001
            logger.info(
                "decision routing chat call failed after instruction fallback: %s",
                type(retry_exc).__name__,
            )
            return _refusal(
                CODE_LLM_FAILED,
                "the configured chat model could not answer the routing question",
                signal=SIGNAL_USED_LLM_INSTRUCTION,
                started=started,
                candidate_count=len(snapshot),
            )
        signal = SIGNAL_USED_LLM_INSTRUCTION

    return _outcome_from_llm_text(snapshot, raw, signal=signal, started=started)


def build_llm_prompt(snapshot: DecisionSnapshot, message: str) -> str:
    """The same closed-set question, asked of the chat model."""
    lines = "\n".join(
        f"- {c.member_id}: {c.criteria_label()}" for c in snapshot.candidates
    )
    return (
        f"{RESPONDER_INSTRUCTIONS}\n\n"
        f"Request:\n{_truncate(str(message or ''), MAX_MESSAGE_CHARS)}\n\n"
        f"Candidates:\n{lines}\n\n"
        'Answer with JSON only: {"member_id": "<one id from the list above>"}'
    )


def _response_schema(ids: Sequence[str]) -> dict[str, Any]:
    """A closed-set schema: the model cannot name an id outside the snapshot."""
    return {
        "type": "json_schema",
        "json_schema": {
            "name": "decision_routing_responder",
            "strict": True,
            "schema": {
                "type": "object",
                "properties": {"member_id": {"type": "string", "enum": list(ids)}},
                "required": ["member_id"],
                "additionalProperties": False,
            },
        },
    }


async def _chat_model_select(
    prompt: str, ids: Sequence[str], model: str, schema_enforced: bool
) -> str:
    """One chat completion against the resolved chat model."""
    from openai import OpenAI

    from swarm.utils.env_utils import openai_client_kwargs

    request: dict[str, Any] = {
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "temperature": 0,
        "max_tokens": LLM_MAX_TOKENS,
    }
    if schema_enforced:
        request["response_format"] = _response_schema(ids)
    client = OpenAI(**openai_client_kwargs())
    response = client.chat.completions.create(**request)
    choices = getattr(response, "choices", None) or []
    if not choices:
        return ""
    message = getattr(choices[0], "message", None)
    return str(getattr(message, "content", None) or "")


def _outcome_from_llm_text(
    snapshot: DecisionSnapshot, raw: Any, *, signal: str, started: float
) -> DecisionOutcome:
    facts = {"schema_enforced": signal == SIGNAL_USED_LLM_SCHEMA}
    text = str(raw or "").strip()
    if not text:
        return _refusal(
            CODE_LLM_MALFORMED,
            "the chat model returned an empty answer for the routing question",
            signal=signal,
            started=started,
            candidate_count=len(snapshot),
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
    if not isinstance(payload, Mapping):
        return _refusal(
            CODE_LLM_MALFORMED,
            "the chat model did not answer with a member id object",
            signal=signal,
            started=started,
            candidate_count=len(snapshot),
            facts=facts,
        )
    return _validated_selection(
        snapshot,
        payload.get("member_id"),
        started=started,
        signal=signal,
        facts=facts,
    )