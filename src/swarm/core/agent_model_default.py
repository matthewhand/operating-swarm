"""One home for a per-agent default model, and the one function that answers
"which model does this agent use".

Three client stores used to answer that question independently —
``swarm_agent_dropdowns`` (``agentSettings.ts``), ``agent_llm_profiles``
(``agent-store.ts``) and ``swarm_agent_edits``' ``llmOverride`` /
``profileOverride`` (``agentEdits.ts``) — so two browsers gave two answers and
the "default" was whichever dropdown was picked last. This module is the
server-side home and the only ladder; the three stores are read once, as a
*named* lower rung, by the one-way migration in
:func:`swarm.views.agent_settings_api.AgentSettingsAPIView`, and by the client
mirror in ``webui/frontend/src/lib/agentModelDefault.ts``.

Precedence, most specific first
-------------------------------

``agent``
    ``default_model_provider`` / ``default_model`` on the agent settings
    resource (``agent_settings.json``, ``GET``/``PATCH
    /v1/agents/<id>/settings/``). This is the home: the only rung a caller
    writes.

``preferences``
    The operator's per-agent pick in the legacy ``agent_dropdowns`` bag
    (``UserPreference.values['agent_dropdowns']``). Read-only, and only ever
    reported — it is what the operator already had before this rung existed,
    so dropping it would silently re-point routing at the installation
    default for everyone who had set one.

``task``
    ``settings.task_llm_profiles[<task class>]`` for the task class being
    dispatched. Per-task is *less* specific than per-agent: an agent default
    is a decision about the agent, a task binding is a decision about a kind
    of work, and the more specific decision is the one the operator made about
    the thing in front of them.

``installation``
    ``settings.default_llm_profile``. The floor, and the only rung that is not
    about an agent.

Specificity is not validity
----------------------------

An explicit per-agent default that no longer resolves — its profile was
deleted, its catalogue row is gone — **still wins its rung** and is reported in
``problems``. Letting it fall through would re-point that agent at the
installation default at exactly the moment somebody is looking at a broken
model, which is the same substitution
:mod:`swarm.core.speech_endpoints` refuses to make for TTS endpoints: the value
was chosen, and the reason it fails is not a reason to substitute a value
nobody chose. The operator gets a *named* dangling default and a repair, not a
silent reset.

A rung that names a **provider with no model** is the one case that does fall
through, because it names nothing at all: :func:`validate_agent_default` refuses
to store that pair, so reaching one means a hand-edited row, and answering with
a provider that routes nowhere is worse than answering with the installation
default. The damage is still reported — ``problems`` rides on whichever rung
wins, so "the agent rung is broken" and "this model came from the installation
default" are both visible.

This is deliberately **not** the same rule as
:func:`swarm.core.model_namespace.model_valid_for_provider`, which answers a
different question — "may this id be *offered* for this provider kind?" — and
whose documented answer is to ignore a foreign id and keep the provider
default. Offerability falls through; slot assignment does not. Conflating the
two is how an explicit default turns into a silent inheritance.

Provenance, not just a value
----------------------------

:attr:`AgentModelResolution.source` is part of the answer, not a debug detail.
"Explicit" and "inherited" are different states and a UI that cannot tell them
apart shows a fallback with the confidence of a choice — the same lie
``role_assignments_problems`` exists to stop next door. ``public_dict()`` is
what the API publishes.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Iterable

#: Settings-resource keys. The provider and the model are **two** values, not
#: one opaque profile id: a profile id hides which provider it belongs to, and
#: the provider dimension has to be representable to be selectable at all.
DEFAULT_MODEL_PROVIDER_KEY = "default_model_provider"
DEFAULT_MODEL_KEY = "default_model"

SOURCE_AGENT = "agent"
SOURCE_PREFERENCES = "preferences"
SOURCE_TASK = "task"
SOURCE_INSTALLATION = "installation"
SOURCE_UNSET = "unset"

#: Most specific first. ``resolve_agent_model_default`` walks this tuple.
MODEL_SOURCES: tuple[str, ...] = (
    SOURCE_AGENT,
    SOURCE_PREFERENCES,
    SOURCE_TASK,
    SOURCE_INSTALLATION,
    SOURCE_UNSET,
)

#: Both halves are identifiers, not prose. Bounded because they land in a JSON
#: bag with no per-field schema.
MAX_ID_LEN = 255


class AgentModelDefaultError(ValueError):
    """A submitted per-agent default that cannot be stored.

    Raised only by :func:`validate_agent_default`, never by the reader: a stored
    value nobody can fix must not wedge the settings row.
    """


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def _bounded(value: Any) -> str:
    text = _text(value)
    return text[:MAX_ID_LEN] if text else ""


def normalize_default_model(provider: Any, model: Any) -> tuple[str, str]:
    """``(provider, model)`` stripped and length-bounded. Never raises.

    Either half may be blank — a CLI seat names a model and no API provider,
    and an API seat may name a provider and inherit its model. A pair where
    *neither* is set is not a default at all; that is ``SOURCE_UNSET``'s
    business, not a normalization failure.
    """
    return _bounded(provider), _bounded(model)


def validate_agent_default(provider: Any, model: Any) -> dict[str, str]:
    """The storable pair, or raise :class:`AgentModelDefaultError`.

    Rejects a non-string and an over-long id. It does **not** reject a model
    that is not in the catalogue: whether an id resolves is decided at read
    time and reported as a dangling default, because a profile can be deleted
    between the write and the read and a 400 at that moment would be a lie
    about why.
    """
    for name, value in ((DEFAULT_MODEL_PROVIDER_KEY, provider), (DEFAULT_MODEL_KEY, model)):
        if value is None or isinstance(value, str):
            continue
        raise AgentModelDefaultError(f"{name} must be a string.")
    for name, value in ((DEFAULT_MODEL_PROVIDER_KEY, provider), (DEFAULT_MODEL_KEY, model)):
        if isinstance(value, str) and len(value.strip()) > MAX_ID_LEN:
            raise AgentModelDefaultError(f"{name} is longer than {MAX_ID_LEN} characters.")
    clean_provider, clean_model = normalize_default_model(provider, model)
    if clean_provider and not clean_model:
        raise AgentModelDefaultError(
            f"{DEFAULT_MODEL_PROVIDER_KEY} is set to {clean_provider!r} but "
            f"{DEFAULT_MODEL_KEY} is not. Set the model too, or clear the "
            "provider — half a default is not a default."
        )
    return {DEFAULT_MODEL_PROVIDER_KEY: clean_provider, DEFAULT_MODEL_KEY: clean_model}


def agent_default_pair(settings: Any) -> tuple[str, str]:
    """The explicit per-agent pair from a settings row, or ``("", "")``.

    Accepts the nested ``{"default_model": {...}}`` form the API PATCH also
    takes, the flat two-key form the settings store holds, and a bare string
    (the legacy single-id shape, treated as the model with no provider) so a
    value written by an older caller is read rather than dropped.
    """
    if isinstance(settings, str):
        return normalize_default_model("", settings)
    if not isinstance(settings, dict):
        return "", ""
    nested = settings.get(DEFAULT_MODEL_KEY)
    if isinstance(nested, dict):
        return normalize_default_model(nested.get(DEFAULT_MODEL_PROVIDER_KEY), nested.get(DEFAULT_MODEL_KEY))
    return normalize_default_model(
        settings.get(DEFAULT_MODEL_PROVIDER_KEY),
        nested,
    )


def preferences_default_pair(dropdowns: Any, agent_id: Any) -> tuple[str, str]:
    """The legacy per-agent pick from the ``agent_dropdowns`` bag, or ``("", "")``.

    The bag's model dimension is the ``api`` field — an LLM profile id, written
    by the chat routing picker's API branch. The ``model`` field there is a
    *CLI* model id and is a different namespace, so it is not read as a
    default: offering a CLI id as an API default would fail at request time.
    """
    if not isinstance(dropdowns, dict):
        return "", ""
    row = dropdowns.get(_text(agent_id))
    if not isinstance(row, dict):
        return "", ""
    return normalize_default_model("", row.get("api"))


@dataclass(frozen=True)
class AgentModelResolution:
    """One answer, with the rung that produced it and what is wrong with it."""

    provider: str = ""
    model: str = ""
    source: str = SOURCE_UNSET
    problems: tuple[str, ...] = field(default_factory=tuple)

    @property
    def configured(self) -> bool:
        """True when a rung answered. "Not configured" is not an error."""
        return self.source != SOURCE_UNSET

    @property
    def explicit(self) -> bool:
        """True only for the agent's own declared default."""
        return self.source == SOURCE_AGENT

    @property
    def inherited(self) -> bool:
        return self.configured and not self.explicit

    @property
    def dangling(self) -> bool:
        """True when the winning value names something that is not there.

        Only knowable when the caller published a catalogue; a resolution
        without one reports ``False`` rather than guessing, because "I cannot
        tell" and "it is fine" must not share a value.
        """
        return any(problem.startswith("dangling:") for problem in self.problems)

    def public_dict(self) -> dict[str, Any]:
        return {
            DEFAULT_MODEL_PROVIDER_KEY: self.provider,
            DEFAULT_MODEL_KEY: self.model,
            "source": self.source,
            "explicit": self.explicit,
            "inherited": self.inherited,
            "configured": self.configured,
            "dangling": self.dangling,
            "problems": list(self.problems),
        }


def _resolve(
    provider: str,
    model: str,
    source: str,
    *,
    known_models: Iterable[str] | None,
    problems: list[str],
) -> AgentModelResolution:
    clean_provider, clean_model = normalize_default_model(provider, model)
    if clean_provider and not clean_model:
        problems.append(
            f"half-set: {DEFAULT_MODEL_PROVIDER_KEY}={clean_provider!r} with no "
            f"{DEFAULT_MODEL_KEY}."
        )
    if clean_model and known_models is not None and clean_model not in set(known_models):
        # Reported, not substituted — see the module docstring.
        problems.append(f"dangling: {clean_model!r} is not a configured model profile.")
    return AgentModelResolution(
        provider=clean_provider,
        model=clean_model,
        # A rung that names no model never wins, however many problems it
        # carries: `configured` has to mean "a model was named", or a rung that
        # is broken and a rung that is unset become one value.
        source=source if clean_model else SOURCE_UNSET,
        problems=tuple(problems),
    )


def resolve_agent_model_default(
    *,
    agent_settings: Any = None,
    legacy_dropdowns: Any = None,
    agent_id: str = "",
    task_profile: Any = "",
    installation_default: Any = "",
    known_models: Iterable[str] | None = None,
) -> AgentModelResolution:
    """The one function that answers "what model does this agent use".

    Walks :data:`MODEL_SOURCES` most-specific-first and stops at the first rung
    that names a model. A rung that names a *provider with no model* is not a
    winner: the writer refuses to store that pair, so reaching one means a
    hand-edited row, and continuing is strictly more useful than answering with
    a provider that routes nowhere. The damage is still reported on whichever
    rung ends up answering — the problem list rides with the answer, the same
    second channel ``role_assignments_problems`` uses.

    Touches no network and no database: everything it needs is passed in, so the
    same ladder runs inside the API view, inside a CoS handoff, and inside a
    test with no installation behind it.

    ``known_models`` is the profile catalogue when one is available. Passing it
    is what turns "the profile was deleted" from a routing surprise into a
    named dangling default; omitting it disables that check and says so rather
    than silently reporting the default as healthy.
    """
    problems: list[str] = []

    agent_provider, agent_model = agent_default_pair(agent_settings)
    if agent_model or agent_provider:
        won = _resolve(
            agent_provider,
            agent_model,
            SOURCE_AGENT,
            known_models=known_models,
            problems=problems,
        )
        if won.model:
            return won

    legacy_provider, legacy_model = preferences_default_pair(legacy_dropdowns, agent_id)
    if legacy_model or legacy_provider:
        won = _resolve(
            legacy_provider,
            legacy_model,
            SOURCE_PREFERENCES,
            known_models=known_models,
            problems=problems,
        )
        if won.model:
            return won

    task_text = _bounded(task_profile)
    if task_text:
        return _resolve("", task_text, SOURCE_TASK, known_models=known_models, problems=problems)

    installation_text = _bounded(installation_default)
    if installation_text:
        return _resolve(
            "",
            installation_text,
            SOURCE_INSTALLATION,
            known_models=known_models,
            problems=problems,
        )

    return AgentModelResolution(problems=tuple(problems))


__all__ = [
    "AgentModelDefaultError",
    "AgentModelResolution",
    "DEFAULT_MODEL_KEY",
    "DEFAULT_MODEL_PROVIDER_KEY",
    "MAX_ID_LEN",
    "MODEL_SOURCES",
    "SOURCE_AGENT",
    "SOURCE_INSTALLATION",
    "SOURCE_PREFERENCES",
    "SOURCE_TASK",
    "SOURCE_UNSET",
    "agent_default_pair",
    "normalize_default_model",
    "preferences_default_pair",
    "resolve_agent_model_default",
    "validate_agent_default",
]
