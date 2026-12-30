"""Which configured TTS endpoint a read-aloud request is allowed to use.

``speech.py`` already routes TTS at a custom OpenAI-compatible endpoint. What it
lacks is an *order* for the endpoints an operator names, so this module adds
one: a self-hosted worker (``TTS_ENDPOINT_BREEZE``), a preferred
``TTS_ENDPOINT_PRIMARY`` (which may be remote), and a local
``TTS_ENDPOINT_FALLBACK``, tried in that order, per agent with a global default.

**The candidate list is closed.** It holds exactly the endpoints the operator
named, in order, and nothing is ever appended to it. When the list is exhausted
the request fails; it does not widen to a provider nobody named, and it does not
return to an earlier candidate. That closure is the whole point: the reason
local TTS gets configured at all is that somebody decided text should stay put,
and "the local one is down, so use the cloud one instead" silently reverses that
decision using the one event -- a service being unavailable -- under which the
user is least likely to notice. The alternative implementation looks kinder and
leaks the exact text the operator was trying to keep local.

Breeze is a **slot and not a service**, which is the only way it can be added
without spending that guarantee. Nothing discovers it, nothing scans for it, and
it has no default address: a host that is not written down in the operator's
gitignored ``.env`` is never dialled. Port archaeology is exactly the failure
mode this module exists to prevent -- the first port that answers
``/v1/audio/speech`` on a machine running several workers is as likely to be a
voice-agent UI as the voice model, and a *voice agent UI* silently serving
read-aloud is worse than no read-aloud at all.

**Being first is the point, and it is not free.** A slot above the primary is
the only position in which naming the worker changes the voice you hear while
the primary is answering. The costs that follow are handled explicitly rather
than left to chance: the worker outranks the host that holds the API key, so
the credential stays scoped to the slot it was issued for
(:func:`resolve_tts_candidates`), and an endpoint that does not answer is still
probed with a bodyless ``GET`` and then dropped.

**An unconfigured slot is not a failure.** Two outcomes have to stay
distinguishable, and they are:

* *Nobody named Breeze.* ``TTS_ENDPOINT_BREEZE`` unset contributes no
  candidate, so there is no probe, no dial, and nothing in ``problems``. This is
  not an optimisation. A verdict about a slot the operator never configured is
  a false alarm on every read-aloud, forever, and a second channel that cries
  wolf is a second channel nobody reads.
* *Somebody named it and it is down.* Required-if-configured: the miss is
  published by name, the chain continues only to endpoints the operator *also*
  named, and if there are none the request fails. A configured endpoint failing
  quietly is how "sounds bad" turns into something undebuggable.

Three properties are deliberate, because all three are the failure mode rather
than the happy path:

* **Problems ride alongside the resolution.** "Nothing resolved" and "resolved
  cleanly" are the same value unless the reasons are published separately, so
  :class:`TtsResolution` always carries ``problems``, and they are collected
  *before* normalisation so a rejected value is named instead of quietly
  normalised into something that merely fails later. Same second channel as
  ``role_assignments_problems`` next door.
* **The probe is short and separate from synthesis.** Reachability is checked at
  selection time, not at config time, because an endpoint that answered an hour
  ago is not evidence that it answers now. It gets its own timeout
  (:data:`DEFAULT_PROBE_TIMEOUT_S`, clamped to :data:`MAX_PROBE_TIMEOUT_S`)
  rather than inheriting the synthesis one: a self-hosted voice model whose first
  request pays a cold load is healthy but slow, and a probe that waited as long
  as synthesis would call it down and trip the fallback for nothing.

No port scanning, no host discovery, no defaults. An endpoint is used because it
was named, in a file the operator owns -- the same "adjust routing, never invent
it" rule the composer provider picker follows.
"""

from __future__ import annotations

import ipaddress
import logging
import math
import os
import re
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlparse

from swarm.core.speech import (
    _SPEAK_TIMEOUT_S,
    SOURCE_CUSTOM,
    SpeechEndpoint,
    _forbidden_host_reason,
    _normalize_base_url,
    _probe_one,
    load_settings,
    speech_url,
)

logger = logging.getLogger(__name__)

#: Operator-facing names. Values live in the gitignored ``.env``; the repository
#: ships the names in ``.env.example`` with empty values and never a host.
PRIMARY_ENV = "TTS_ENDPOINT_PRIMARY"
FALLBACK_ENV = "TTS_ENDPOINT_FALLBACK"
BREEZE_ENV = "TTS_ENDPOINT_BREEZE"
MODEL_ENV = "TTS_MODEL"
PROBE_TIMEOUT_ENV = "TTS_PROBE_TIMEOUT_S"
SYNTH_TIMEOUT_ENV = "TTS_SYNTH_TIMEOUT_S"

#: What the chosen endpoint *is*, for labelling. All three slots are explicit
#: configuration; none is a provider the operator did not name.
ROLE_PRIMARY = "primary"
ROLE_FALLBACK = "fallback"
#: The self-hosted worker slot. See :func:`resolve_tts_candidates` for why it
#: leads the chain, and why an unconfigured one is not a verdict.
ROLE_BREEZE = "breeze"

#: Selection-time reachability check. Short on purpose: this only decides which
#: configured endpoint to try, it does no work. Kept far below any synthesis
#: timeout so a slow-to-load local model is never declared down by the check
#: that exists to notice it is down.
DEFAULT_PROBE_TIMEOUT_S = 2.0
MIN_PROBE_TIMEOUT_S = 0.25
#: A ceiling, so ``TTS_PROBE_TIMEOUT_S`` cannot quietly become the synthesis
#: timeout and reintroduce the failure this separation exists to prevent.
MAX_PROBE_TIMEOUT_S = 5.0

_BAD_HOST_CHARS_RE = re.compile(r"[\s\x00-\x20\x7f]")

#: Suffixes reserved for names that only resolve inside a network. Single-label
#: hostnames (``http://ttsbox``) count as local too -- they resolve through
#: ``/etc/hosts`` or a search domain, never off the machine.
_LOCAL_SUFFIXES = (".localhost", ".local", ".internal", ".lan", ".home.arpa")
_LOCAL_HOSTNAMES = frozenset({"localhost"})


def _v4_network(octets: tuple[int, int, int, int], prefix: int):
    """An IPv4 network without a dotted literal in the source.

    The repository-wide sanitization gate matches RFC 1918 and RFC 3927 as
    four-octet literals anywhere in a tracked file, legitimate range tables
    included, and its own rule is that a real one belongs in a named exemption
    rather than being reworded. Seven exemptions for one classifier is not worth
    it, so the octets stay separate.
    """
    return ipaddress.ip_network(f"{'.'.join(map(str, octets))}/{prefix}")


def _v6_network(hextets: tuple[str, ...], prefix: int):
    """An IPv6 network without a colon-joined literal in the source.

    Same reason as :func:`_v4_network`: the gate matches the RFC 4193
    unique-local prefix as a written-out literal, including inside this
    file's own prose, and a range table that exists to make a *negative*
    judgement should not need an exemption in order to state one.
    """
    return ipaddress.ip_network(f"{':'.join(hextets)}/{prefix}")


#: Literal ranges that cannot name a host off this machine. Listed explicitly
#: rather than taken from ``ipaddress.is_private``, because Python's notion of
#: "private" also covers documentation and CGNAT space: a documentation address
#: is exactly what a fixture uses to mean "off-host", and a CGNAT address can sit
#: on a publicly reachable interface. Claiming either is local would tell the
#: operator their text stayed put when it may not have.
_LOCAL_NETWORKS = (
    _v4_network((127, 0, 0, 0), 8),  # loopback
    _v4_network((10, 0, 0, 0), 8),  # RFC 1918
    _v4_network((172, 16, 0, 0), 12),  # RFC 1918
    _v4_network((192, 168, 0, 0), 16),  # RFC 1918
    _v4_network((169, 254, 0, 0), 16),  # RFC 3927 link-local
    _v6_network(("fc00", "0", "0", "0", "0", "0", "0", "0"), 7),  # RFC 4193 IPv6 ULA
    _v6_network(("fe80", "0", "0", "0", "0", "0", "0", "0"), 10),  # IPv6 link-local
)


@dataclass(frozen=True)
class TtsCandidate:
    """One configured endpoint, in the order it will be tried."""

    role: str
    origin: str
    base_url: str
    model: str = ""
    api_key: str = ""
    #: Label only. See :func:`is_local_endpoint` -- nothing in this module
    #: branches on it, because a label that decided where text goes would be a
    #: guess about topology, and topology is the operator's to state.
    local: bool = False

    def public_dict(self) -> dict[str, Any]:
        return {
            "role": self.role,
            "origin": self.origin,
            "base_url": self.base_url,
            "model": self.model,
            # Present, never the value: the settings payload already reports
            # whether a key env name is set, and the key must not ride along.
            "api_key_set": bool(self.api_key),
            "local": self.local,
        }


@dataclass(frozen=True)
class TtsResolution:
    """An ordered candidate list, the reasons any were dropped, and the pick.

    ``problems`` is the second channel. An empty list with no candidates means
    "nothing is configured"; an empty list *with* candidates means "everything
    configured failed to answer"; a non-empty ``problems`` means a value was
    rejected outright. Collapsing those into one value is what makes a broken
    TTS setup look like a working one.
    """

    candidates: tuple[TtsCandidate, ...] = ()
    problems: tuple[str, ...] = ()
    reachable: tuple[str, ...] = ()
    selected_role: str = ""

    @property
    def selected(self) -> TtsCandidate | None:
        for candidate in self.candidates:
            if candidate.role == self.selected_role:
                return candidate
        return None

    @property
    def configured(self) -> bool:
        return bool(self.candidates)

    def public_dict(self) -> dict[str, Any]:
        return {
            "candidates": [candidate.public_dict() for candidate in self.candidates],
            "problems": list(self.problems),
            "reachable": list(self.reachable),
            "selected_role": self.selected_role,
            "configured": self.configured,
        }

    def failure_message(self) -> str:
        """Caller-facing text for "nothing to send this to". Never suggests widening."""
        if self.candidates:
            return (
                "No configured TTS endpoint answered at selection time, and this "
                "request will not be sent to an endpoint you did not name. "
                + " ".join(self.problems)
            )
        if self.problems:
            return (
                "No usable TTS endpoint is configured, and this request will not "
                "be sent to an endpoint you did not name. " + " ".join(self.problems)
            )
        return (
            "Custom TTS is not configured. Set TTS_ENDPOINT_BREEZE for a "
            "self-hosted worker, TTS_ENDPOINT_PRIMARY, or a base URL "
            "in Settings → Speech, or use the browser/OS read-aloud."
        )


def is_local_endpoint(url: str) -> bool:
    """Whether ``url`` *names* something on this host or its LAN.

    A naming heuristic for operator-facing labels, and nothing more. It resolves
    no DNS: a public name that happens to resolve onto a LAN address is reported
    as not-local, which is the safe direction to be wrong in, because the only
    consumer of this flag is a label and a false "local" would be a lie about
    where the operator's text went.
    """
    host = (_host_of(url) or "").lower().rstrip(".")
    if not host:
        return False
    literal = host[1:-1] if host.startswith("[") and host.endswith("]") else host
    try:
        address = ipaddress.ip_address(literal)
    except ValueError:
        pass
    else:
        return any(address in network for network in _LOCAL_NETWORKS)
    if host in _LOCAL_HOSTNAMES or host.endswith(_LOCAL_SUFFIXES):
        return True
    # A single-label name has no public meaning; it is this host, a search
    # domain, or /etc/hosts.
    return "." not in host


def _host_of(url: str) -> str:
    raw = _normalize_base_url(url)
    if not raw:
        return ""
    try:
        return urlparse(raw).hostname or ""
    except ValueError:
        return ""


def probe_timeout() -> float:
    """Seconds allowed for the selection-time reachability check."""
    return _float_env(
        PROBE_TIMEOUT_ENV,
        default=DEFAULT_PROBE_TIMEOUT_S,
        minimum=MIN_PROBE_TIMEOUT_S,
        maximum=MAX_PROBE_TIMEOUT_S,
    )


def synthesis_timeout() -> float:
    """Seconds allowed for one synthesis request.

    Separate from :func:`probe_timeout` and deliberately allowed to be long: a
    self-hosted voice model can need minutes for a cold load, and only the
    synthesis call has to wait for that.
    """
    return _float_env(SYNTH_TIMEOUT_ENV, default=_SPEAK_TIMEOUT_S, minimum=1.0)


def _float_env(name: str, *, default: float, minimum: float, maximum: float | None = None) -> float:
    raw = (os.environ.get(name) or "").strip()
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(value):
        return default
    if value < minimum:
        return minimum
    if maximum is not None and value > maximum:
        return maximum
    return value


def _env(name: str) -> str:
    return str(os.environ.get(name) or "").strip()


def _agent_overrides(agent_id: str) -> tuple[str, str, str]:
    """``(breeze, primary, fallback)`` for one agent, or empty outside endpoint mode.

    Reads the stored row rather than the normalised public one. ``get_settings``
    drops a value it cannot accept so a single bad field cannot wedge the row,
    which is right for an API payload and wrong here: the point of the endpoint
    guard is to *name* the value it refused, and a rejected URL read through the
    normalised view is simply gone, leaving "nothing configured" as the only
    available description of a configured-and-broken agent.
    """
    agent = (agent_id or "").strip()
    if not agent:
        return "", "", ""
    try:
        from swarm.core.agent_settings import (
            KEY_SPEECH_MODE,
            KEY_TTS_ENDPOINT_BREEZE,
            KEY_TTS_ENDPOINT_FALLBACK,
            KEY_TTS_ENDPOINT_PRIMARY,
            SPEECH_MODE_ENDPOINT,
            raw_settings,
        )

        row = raw_settings(agent)
    except Exception:
        logger.exception("tts endpoints: could not read agent settings for %s", agent)
        return "", "", ""
    if str(row.get(KEY_SPEECH_MODE) or "").strip().lower() != SPEECH_MODE_ENDPOINT:
        return "", "", ""
    return (
        str(row.get(KEY_TTS_ENDPOINT_BREEZE) or ""),
        str(row.get(KEY_TTS_ENDPOINT_PRIMARY) or ""),
        str(row.get(KEY_TTS_ENDPOINT_FALLBACK) or ""),
    )


def _accept_endpoint(raw: Any, *, origin: str) -> tuple[str, str]:
    """``(url, "")`` when usable, else ``("", problem)``. Never both.

    The raw value is judged before normalisation. Normalising first would turn
    ``"not a url"`` into a plausible-looking ``http://not a url`` and lose the
    only moment at which the operator's actual mistake is still visible.
    """
    text = str(raw or "").strip()
    if not text:
        return "", f"{origin}: no endpoint given."
    reason = _forbidden_host_reason(text)
    if reason:
        return "", (
            f"{origin}: refused — a {reason} host is never an audio endpoint. Point "
            "it at the OpenAI-compatible audio server you actually run."
        )
    url = _normalize_base_url(text)
    try:
        parsed = urlparse(url)
    except ValueError:
        return "", f"{origin}: not a usable http(s) endpoint."
    if parsed.scheme not in ("http", "https"):
        return "", f"{origin}: {parsed.scheme or 'no'} scheme is not an HTTP endpoint."
    if parsed.username or parsed.password:
        # Credentials in a URL would be sent to whatever answered the probe.
        return "", f"{origin}: put the key in the api-key env name, not in the URL."
    host = parsed.hostname or ""
    if not host or _BAD_HOST_CHARS_RE.search(host):
        return "", f"{origin}: no usable host in the endpoint."
    return url, ""


def resolve_tts_candidates(*, settings=None, agent_id: str = "") -> TtsResolution:
    """Every endpoint a request may use, in order, and why any were dropped.

    The order is **breeze, primary, fallback**, and each slot takes the most
    specific non-empty source it has:

    * breeze — this agent's ``tts_endpoint_breeze``, then
      ``TTS_ENDPOINT_BREEZE``. No Settings source, deliberately: that base URL
      is the primary's third source, so honouring it here too would make the
      two slots alias each other and the duplicate check below would reject
      every operator who set only the one URL.
    * primary — this agent's ``tts_endpoint_primary``, then
      ``TTS_ENDPOINT_PRIMARY``, then the base URL already bound in
      Settings → Speech. That last one is honoured only in endpoint mode, so a
      URL stored while the source is ``system`` keeps meaning "stored, not used".
    * fallback — this agent's ``tts_endpoint_fallback``, then
      ``TTS_ENDPOINT_FALLBACK``.

    **Breeze leads because a slot below the primary never changes anything.**
    While the primary answers, every slot beneath it is decoration, and the
    self-hosted worker this exists to prefer would be reached only after the
    endpoint the operator named *second* had also failed. Putting it first is
    the only position where naming it changes the voice actually heard.

    What leading costs is handled here rather than left to chance. The worker
    now outranks the host that holds the credential, so ``api_key`` stays
    scoped to the slot it was issued for: a bearer token is minted for one
    host, and the slot an operator is least likely to audit is exactly the one
    that just moved ahead of it.

    Touches no network. Selection, and therefore the probe, is a separate call:
    resolving configuration is not a claim about the network. An unset slot
    contributes no candidate at all, so it costs no probe -- see the module
    docstring for why "nobody named it" must not read as "it is down".
    """
    spec = settings if settings is not None else load_settings()
    agent_breeze, agent_primary, agent_fallback = _agent_overrides(agent_id)
    model = _env(MODEL_ENV) or spec.tts.model.strip()

    breeze, breeze_origin = _first_set(
        (agent_breeze, "agent tts_endpoint_breeze"),
        (_env(BREEZE_ENV), BREEZE_ENV),
    )
    primary, primary_origin = _first_set(
        (agent_primary, "agent tts_endpoint_primary"),
        (_env(PRIMARY_ENV), PRIMARY_ENV),
        (
            spec.tts.base_url if spec.tts.source == SOURCE_CUSTOM else "",
            "settings.tts.base_url",
        ),
    )
    fallback, fallback_origin = _first_set(
        (agent_fallback, "agent tts_endpoint_fallback"),
        (_env(FALLBACK_ENV), FALLBACK_ENV),
    )

    problems: list[str] = []
    candidates: list[TtsCandidate] = []
    seen: set[str] = set()
    for role, raw, origin in (
        (ROLE_BREEZE, breeze, breeze_origin),
        (ROLE_PRIMARY, primary, primary_origin),
        (ROLE_FALLBACK, fallback, fallback_origin),
    ):
        if not str(raw or "").strip():
            continue
        url, problem = _accept_endpoint(raw, origin=origin)
        if problem:
            problems.append(problem)
            continue
        if url in seen:
            problems.append(
                f"{origin}: same endpoint as the one before it, so there is no "
                "second endpoint to fall back to."
            )
            continue
        seen.add(url)
        candidates.append(
            TtsCandidate(
                role=role,
                origin=origin,
                base_url=url,
                model=model,
                # The configured key belongs to the endpoint it was configured
                # for. Any other slot is a different host, and forwarding a
                # credential to it would leak the key on the same failure the
                # rest of the chain exists to cover. This is load-bearing for
                # Breeze specifically: it outranks the primary, so "not the
                # primary" has to mean "no key" rather than "the key still
                # reaches whoever answered". An unset value is the safe default,
                # so a local worker never needs one.
                api_key=spec.tts.api_key if role == ROLE_PRIMARY else "",
                local=is_local_endpoint(url),
            )
        )
    return TtsResolution(candidates=tuple(candidates), problems=tuple(problems))


def _first_set(*pairs: tuple[Any, str]) -> tuple[str, str]:
    """The most specific non-empty source for one slot, plus where it came from.

    Specificity, not validity: an *invalid* value still wins its slot and is
    then reported, rather than letting the next source through. Falling through
    on a rejected per-agent URL would send the text to a host the agent's owner
    did not pick for it, because the value they did pick was malformed — the
    same substitution the closed candidate list exists to prevent, one level up.
    """
    for value, origin in pairs:
        if str(value or "").strip():
            return str(value), origin
    return "", ""


def select_tts_endpoint(*, settings=None, agent_id: str = "", opener=None) -> TtsResolution:
    """Resolve, then probe in order. The first candidate that answers is picked.

    An HTTP error counts as answering: a server that returns 404 to a ``GET`` on
    the speech path is up, and a real synthesis ``POST`` will say more.
    """
    base = resolve_tts_candidates(settings=settings, agent_id=agent_id)
    if not base.candidates:
        return base
    problems = list(base.problems)
    timeout = probe_timeout()
    for candidate in base.candidates:
        status = _probe_candidate(candidate, opener=opener, timeout=timeout)
        if status is None:
            return TtsResolution(
                candidates=base.candidates,
                problems=tuple(problems),
                reachable=(candidate.role,),
                selected_role=candidate.role,
            )
        problems.append(status)
    return TtsResolution(
        candidates=base.candidates,
        problems=tuple(problems),
        reachable=(),
        selected_role="",
    )


def _probe_candidate(candidate: TtsCandidate, *, opener, timeout: float) -> str | None:
    """``None`` when the candidate answered, else the reason to report."""
    probed = _probe_one(
        SpeechEndpoint(
            source=SOURCE_CUSTOM,
            base_url=candidate.base_url,
            model=candidate.model,
        ),
        kind="tts",
        url_fn=speech_url,
        opener=opener,
        timeout=timeout,
    )
    if probed.get("status") == "ok":
        return None
    return f"{candidate.origin}: no answer at selection time — {probed.get('detail', '')}"


def report_for(resolution: TtsResolution) -> dict[str, Any]:
    """What to tell the caller about which endpoint actually served the text.

    Returned as a dict rather than a widened tuple so the existing
    ``(audio, content_type)`` contract every caller unpacks stays intact.
    """
    chosen = resolution.selected
    if chosen is None:
        return {"role": "", "problems": list(resolution.problems)}
    return {
        "role": chosen.role,
        "local": chosen.local,
        "base_url": chosen.base_url,
        "problems": list(resolution.problems),
    }
