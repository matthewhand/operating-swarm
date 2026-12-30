"""REQ-43 — default LLM + per-task-class routing.

Task classes (roles, not required model ids):

- ``orchestration`` — mid, user-facing chat
- ``auxiliary`` — cheapest / fastest (code summary, cheap analyse)
- ``delegation`` — smartest / most expensive (blueprint design / coding)

``orchestration`` / ``auxiliary`` / ``delegation`` are optional LiteLLM-style
aliases. Most catalogs use boring ids (``gpt-5.6-terra``). Auto-pick chooses
three models from whatever the user connected (CLI, API vendor, remote). If
the user never opens Settings, those auto-picks **are** the defaults. CLI
lists come from sibling (`{cli, models}`) when that helper is present;
otherwise the picker stubs on ``/v1/models`` + fixtures and never scrapes
``--help``.

Persistence is the existing SoT: ``settings.default_llm_profile`` plus
``settings.override_per_task`` and ``settings.task_llm_profiles``. Do not
invent a parallel model list.

hook: when the role/blueprint/team code summariser lands, call
:func:`resolve_summary_model` (auxiliary when override is on).
"""

from __future__ import annotations

import json
import logging
import os
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Iterable

from swarm.core import cli_catalog, inference_profile, llm_list_models
from swarm.core.grok_route_policy import known_grok_route, BLOCKED_PROFILE, MESSAGE, GrokRouteRequiresExplicitSelection
from swarm.core import llm_connection_policy as connection_policy
from swarm.core import llm_profile_credentials as credentials
from swarm.core.llm_provider import (
    MODEL_TYPE_CHAT,
    MODEL_TYPES,
    is_categorizer_model_type,
    model_type_for_provider,
    normalize_model_type,
)

logger = logging.getLogger("swarm.llm_task_routing")

TASK_CLASS_ORCHESTRATION = "orchestration"
TASK_CLASS_AUXILIARY = "auxiliary"
TASK_CLASS_DELEGATION = "delegation"
TASK_CLASS_TINY = "tiny"
TASK_CLASS_COMPACTION = "compaction"
TASK_CLASS_AUTOCOMPLETE = "autocomplete"

TASK_CLASSES: tuple[str, ...] = (
    TASK_CLASS_ORCHESTRATION,
    TASK_CLASS_AUXILIARY,
    TASK_CLASS_DELEGATION,
    TASK_CLASS_TINY,
    TASK_CLASS_COMPACTION,
    TASK_CLASS_AUTOCOMPLETE,
)

# code-summary jobs honour this map (auxiliary when override on).
TASK_CLASS_SUMMARY = TASK_CLASS_AUXILIARY
# Blueprint design / coding-class work.
TASK_CLASS_DESIGN = TASK_CLASS_DELEGATION
# User chat / server default when override is on.
TASK_CLASS_CHAT = TASK_CLASS_ORCHESTRATION

SETTINGS_DEFAULT_KEY = "default_llm_profile"
SETTINGS_OVERRIDE_KEY = "override_per_task"
SETTINGS_TASK_MAP_KEY = "task_llm_profiles"

#: Legacy nesting for named profiles (``llm.profiles.<id>``). It is a container,
#: never a profile id, so a delete must never take it by name.
PROFILES_CONTAINER_KEY = "profiles"

BUILTIN_FALLBACK = "default"

# Intent targets for auto-pick (cost = cheapness, matching inference_profile).
TASK_TARGETS: dict[str, dict[str, float]] = {
    TASK_CLASS_AUXILIARY: {"speed": 1.0, "cost": 1.0},
    TASK_CLASS_ORCHESTRATION: {"intelligence": 0.65, "speed": 0.60, "cost": 0.50},
    TASK_CLASS_DELEGATION: {"intelligence": 1.0},
    TASK_CLASS_TINY: {"speed": 1.0, "cost": 1.0},
    TASK_CLASS_COMPACTION: {"intelligence": 0.70, "cost": 0.80},
    TASK_CLASS_AUTOCOMPLETE: {"speed": 1.0, "cost": 0.90},
}

CORE_TASK_CLASSES: tuple[str, ...] = (
    TASK_CLASS_ORCHESTRATION,
    TASK_CLASS_AUXILIARY,
    TASK_CLASS_DELEGATION,
)

# Pick extremes first so the leftover mid id becomes orchestration.
_PICK_ORDER: tuple[str, ...] = (
    TASK_CLASS_AUXILIARY,
    TASK_CLASS_DELEGATION,
    TASK_CLASS_ORCHESTRATION,
)

# Built-in preferred ids per known vendor/CLI. Boring ids are valid. No single
# cloud vendor is the only path — local OpenAI-compatible ids always participate.
VENDOR_PREFERRED: dict[str, dict[str, tuple[str, ...]]] = {
    "openai": {
        TASK_CLASS_AUXILIARY: (
            "gpt-4o-mini",
            "gpt-4.1-nano",
            "gpt-4.1-mini",
            "gpt-3.5-turbo-instruct",
            "gpt-3.5-turbo",
        ),
        TASK_CLASS_ORCHESTRATION: (
            "gpt-5.6-terra",
            "gpt-4o",
            "gpt-4.1",
            "gpt-4",
        ),
        TASK_CLASS_DELEGATION: ("o3", "o3-pro", "o1", "o1-pro", "o1-preview", "gpt-5"),
        TASK_CLASS_TINY: ("gpt-4.1-nano", "gpt-4o-mini", "gpt-3.5-turbo"),
        TASK_CLASS_COMPACTION: ("gpt-4.1", "gpt-4o", "gpt-4o-mini"),
        TASK_CLASS_AUTOCOMPLETE: ("gpt-4.1-nano", "gpt-4o-mini"),
    },
    "anthropic": {
        TASK_CLASS_AUXILIARY: ("claude-haiku-4-5", "claude-3-haiku", "claude-haiku"),
        TASK_CLASS_ORCHESTRATION: (
            "claude-sonnet-4-6",
            "claude-3.5-sonnet",
            "claude-sonnet",
        ),
        TASK_CLASS_DELEGATION: (
            "claude-opus-5-5",
            "claude-opus-4-8",
            "claude-3-opus",
            "claude-opus",
        ),
        TASK_CLASS_TINY: ("claude-haiku-4-5", "claude-3-haiku", "claude-haiku"),
        TASK_CLASS_COMPACTION: ("claude-sonnet-4-6", "claude-3.5-sonnet", "claude-sonnet"),
        TASK_CLASS_AUTOCOMPLETE: ("claude-haiku-4-5", "claude-3-haiku", "claude-haiku"),
    },
    "gemini": {
        TASK_CLASS_AUXILIARY: (
            "gemini-3-flash-preview",
            "gemini-2.0-flash",
            "gemini-flash",
        ),
        TASK_CLASS_ORCHESTRATION: ("gemini-2.5-pro", "gemini-1.5-pro", "gemini-pro"),
        TASK_CLASS_DELEGATION: ("gemini-3-pro-preview", "gemini-ultra"),
        TASK_CLASS_TINY: ("gemini-2.0-flash", "gemini-flash"),
        TASK_CLASS_COMPACTION: ("gemini-2.5-pro", "gemini-1.5-pro", "gemini-2.0-flash"),
        TASK_CLASS_AUTOCOMPLETE: ("gemini-2.0-flash", "gemini-flash"),
    },
    "groq": {
        TASK_CLASS_AUXILIARY: ("llama-3.1-8b", "llama3.2", "gemma"),
        TASK_CLASS_ORCHESTRATION: ("llama-3.1-70b", "mixtral"),
        TASK_CLASS_DELEGATION: ("llama-3.1-405b", "deepseek-r1"),
        TASK_CLASS_TINY: ("llama-3.1-8b", "llama3.2"),
        TASK_CLASS_COMPACTION: ("llama-3.1-70b", "llama-3.1-8b"),
        TASK_CLASS_AUTOCOMPLETE: ("llama-3.1-8b", "llama3.2"),
    },
    "openrouter": {
        TASK_CLASS_AUXILIARY: ("openrouter/gpt-4o-mini", "openrouter/haiku"),
        TASK_CLASS_ORCHESTRATION: ("openrouter/gpt-4o", "openrouter/sonnet"),
        TASK_CLASS_DELEGATION: ("openrouter/o3", "openrouter/opus"),
        TASK_CLASS_TINY: ("openrouter/gpt-4o-mini", "openrouter/haiku"),
        TASK_CLASS_COMPACTION: ("openrouter/gpt-4o", "openrouter/sonnet"),
        TASK_CLASS_AUTOCOMPLETE: ("openrouter/gpt-4o-mini", "openrouter/haiku"),
    },
    "litellm": {
        TASK_CLASS_AUXILIARY: ("auxiliary", "litellm-fast"),
        TASK_CLASS_ORCHESTRATION: ("orchestration", "litellm"),
        TASK_CLASS_DELEGATION: ("delegation", "litellm-reason"),
        TASK_CLASS_TINY: ("tiny", "litellm-fast"),
        TASK_CLASS_COMPACTION: ("compaction", "auxiliary"),
        TASK_CLASS_AUTOCOMPLETE: ("autocomplete", "litellm-fast"),
    },
    "grok": {
        TASK_CLASS_AUXILIARY: ("grok-3-mini", "grok-2-mini"),
        TASK_CLASS_ORCHESTRATION: ("grok-3", "grok-2", "grok"),
        TASK_CLASS_DELEGATION: ("grok-4", "grok-3-reasoning"),
        TASK_CLASS_TINY: ("grok-3-mini", "grok-2-mini"),
        TASK_CLASS_COMPACTION: ("grok-3", "grok-2"),
        TASK_CLASS_AUTOCOMPLETE: ("grok-3-mini", "grok-2-mini"),
    },
    "claude": {
        TASK_CLASS_AUXILIARY: ("claude-haiku-4-5", "claude-haiku"),
        TASK_CLASS_ORCHESTRATION: ("claude-sonnet-4-6", "claude-sonnet"),
        TASK_CLASS_DELEGATION: ("claude-opus-5-5", "claude-opus-4-8", "claude-opus"),
        TASK_CLASS_TINY: ("claude-haiku-4-5", "claude-haiku"),
        TASK_CLASS_COMPACTION: ("claude-sonnet-4-6", "claude-sonnet"),
        TASK_CLASS_AUTOCOMPLETE: ("claude-haiku-4-5", "claude-haiku"),
    },
    "codex": {
        TASK_CLASS_AUXILIARY: ("codex-mini", "gpt-4o-mini"),
        TASK_CLASS_ORCHESTRATION: ("codex", "gpt-5.6-terra"),
        TASK_CLASS_DELEGATION: ("o3", "codex-pro"),
        TASK_CLASS_TINY: ("codex-mini", "gpt-4o-mini"),
        TASK_CLASS_COMPACTION: ("codex", "gpt-5.6-terra"),
        TASK_CLASS_AUTOCOMPLETE: ("codex-mini", "gpt-4o-mini"),
    },
    "opencode": {
        TASK_CLASS_AUXILIARY: ("litellm/orchestration",),
        TASK_CLASS_ORCHESTRATION: ("litellm/orchestration",),
        TASK_CLASS_DELEGATION: ("opencode/pro",),
        TASK_CLASS_TINY: ("litellm/orchestration",),
        TASK_CLASS_COMPACTION: ("litellm/orchestration",),
        TASK_CLASS_AUTOCOMPLETE: ("litellm/orchestration",),
    },
}

# Name / size hints. First match wins — cheap/fast needles before family names
# so ``gpt-4o-mini`` scores as auxiliary, not mid-tier gpt-4o.
_NAME_HINTS: tuple[tuple[str, dict[str, float]], ...] = (
    ("haiku", {"intelligence": 0.35, "speed": 0.95, "cost": 0.95}),
    ("flash", {"intelligence": 0.40, "speed": 0.95, "cost": 0.92}),
    ("nano", {"intelligence": 0.25, "speed": 0.96, "cost": 0.96}),
    ("mini", {"intelligence": 0.35, "speed": 0.90, "cost": 0.90}),
    ("lite", {"intelligence": 0.35, "speed": 0.88, "cost": 0.90}),
    ("instruct", {"intelligence": 0.30, "speed": 0.85, "cost": 0.88}),
    ("8b", {"intelligence": 0.30, "speed": 0.90, "cost": 0.92}),
    ("7b", {"intelligence": 0.30, "speed": 0.90, "cost": 0.92}),
    ("small", {"intelligence": 0.35, "speed": 0.85, "cost": 0.88}),
    ("fast", {"intelligence": 0.40, "speed": 0.90, "cost": 0.85}),
    ("o3-pro", {"intelligence": 0.99, "speed": 0.25, "cost": 0.10}),
    ("o1-pro", {"intelligence": 0.97, "speed": 0.28, "cost": 0.12}),
    ("opus", {"intelligence": 0.98, "speed": 0.40, "cost": 0.20}),
    ("ultra", {"intelligence": 0.95, "speed": 0.35, "cost": 0.20}),
    ("405b", {"intelligence": 0.93, "speed": 0.30, "cost": 0.25}),
    ("o3", {"intelligence": 0.96, "speed": 0.35, "cost": 0.18}),
    ("o1", {"intelligence": 0.94, "speed": 0.38, "cost": 0.22}),
    ("reason", {"intelligence": 0.90, "speed": 0.40, "cost": 0.30}),
    ("gpt-5.6-terra", {"intelligence": 0.70, "speed": 0.65, "cost": 0.50}),
    ("gpt-5.6", {"intelligence": 0.72, "speed": 0.62, "cost": 0.48}),
    ("sonnet", {"intelligence": 0.82, "speed": 0.70, "cost": 0.55}),
    ("gpt-4o", {"intelligence": 0.75, "speed": 0.70, "cost": 0.50}),
    ("gpt-4.1", {"intelligence": 0.78, "speed": 0.68, "cost": 0.48}),
    ("70b", {"intelligence": 0.70, "speed": 0.55, "cost": 0.50}),
    ("terra", {"intelligence": 0.68, "speed": 0.65, "cost": 0.52}),
    ("gpt-4", {"intelligence": 0.72, "speed": 0.55, "cost": 0.40}),
    ("pro", {"intelligence": 0.85, "speed": 0.50, "cost": 0.35}),
)

_SECRET_KEY_NEEDLES = ("api_key", "apikey", "token", "secret", "password", "cookie")
_PUBLIC_PROFILE_KEYS = (
    "provider",
    "model",
    "model_type",
    "base_url",
    "intelligence",
    "speed",
    "cost",
    "temperature",
    "max_tokens",
    "timeout",
    "description",
    "context_length",
    "context_window",
    "max_context",
    # A connection is more than a model: whether the operator switched it off,
    # which upstream ids it may serve, and how its rows are labelled. All three
    # are named here so `public_profile_fields` — the single gate every stored
    # field passes through — carries them instead of dropping them on save.
    connection_policy.ENABLED_KEY,
    connection_policy.ALLOWLIST_KEY,
    connection_policy.PREFIX_KEY,
)

#: ``llm.<id>`` keys that carry the model type. ``type`` is the legacy
#: spelling accepted on write and normalised to ``model_type``.
MODEL_TYPE_KEY = "model_type"
_LEGACY_MODEL_TYPE_KEYS = ("type", "profile_type")

#: Catalog ``source`` → model namespace. Only ``config`` (a named LLM profile)
#: is an API id; CLI agents and their live model lists are CLI ids; remotes own
#: theirs. Anything unknown falls back to ``api`` (an API profile by default).
_NAMESPACE_BY_SOURCE: dict[str, str] = {
    "config": "api",
    "cli": "cli",
    "list_models": "cli",
    "remote": "remote",
}


def namespace_for_source(source: str | None) -> str:
    """Namespace of a catalog source (``api`` / ``cli`` / ``remote``)."""
    return _NAMESPACE_BY_SOURCE.get((source or "").strip().lower(), "api")


def model_type_for_profile(profile: dict[str, Any] | None) -> str:
    """The model type of a stored profile.

    An explicit ``model_type`` (or the legacy ``type``) wins; otherwise the
    vendor decides — a ``system1`` profile is a categorizer even when the key
    was never written, so an OpenRig-facing System1 endpoint can never be
    mistaken for a chat LLM.
    """
    if not isinstance(profile, dict):
        return MODEL_TYPE_CHAT
    for key in (MODEL_TYPE_KEY, *_LEGACY_MODEL_TYPE_KEYS):
        raw = profile.get(key)
        if raw is not None and str(raw).strip():
            return normalize_model_type(raw)
    return model_type_for_provider(profile.get("provider"))


def model_type_for_catalog_id(
    profile_id: str,
    catalog: Iterable[CatalogEntry] | None = None,
    config: dict[str, Any] | None = None,
) -> str:
    """Model type of a picked id: catalog row first, then the stored profile."""
    for entry in catalog or ():
        if entry.id == profile_id:
            return entry.model_type
    if config is not None:
        return model_type_for_profile(get_profile_dict(profile_id, config))
    return MODEL_TYPE_CHAT


#: #1833 — where a 0..1 vector came from. The provenance is the load-bearing
#: half: ``resolve_traits`` has always been willing to *infer* a vector from a
#: substring of the model id, and task-class auto-pick is allowed to use an
#: inference. A **displayed badge** is not. So the source travels with the value
#: and the catalog refuses to render an inferred number as a measurement.
#:
#: - ``profile``   — the operator wrote the axes on the connection. Declared.
#: - ``catalog``   — the backend model catalogue owns this id. Declared.
#: - ``cli_table`` — the backend CLI-implementation table owns this id. Declared.
#: - ``name_hint`` — a substring of the model id. **Not** declared.
#: - ``default``   — nothing at all; the neutral 0.5 vector. **Not** declared.
TRAIT_SOURCE_PROFILE = "profile"
TRAIT_SOURCE_CATALOG = "catalog"
TRAIT_SOURCE_CLI_TABLE = "cli_table"
TRAIT_SOURCE_NAME_HINT = "name_hint"
TRAIT_SOURCE_DEFAULT = "default"

#: The sources a catalog row may present as a measurement. Anything outside this
#: set is inference, and inference is what the REQ's "never infer a capability
#: optimistically" rule is about.
DECLARED_TRAIT_SOURCES = frozenset(
    {TRAIT_SOURCE_PROFILE, TRAIT_SOURCE_CATALOG, TRAIT_SOURCE_CLI_TABLE}
)


@dataclass(frozen=True)
class CatalogEntry:
    """One pickable model / profile id. Never carries secrets."""

    id: str
    source: str
    owned_by: str
    model: str | None = None
    base_url: str | None = None
    traits: dict[str, float] = field(default_factory=dict)
    context_length: int | None = None
    #: ``chat`` / ``categorizer``. A categorizer never enters a chat
    #: surface — the SPA and the backend auto-pick both filter on this.
    model_type: str = MODEL_TYPE_CHAT
    #: #1828 the credential *reference*: the env-var **name** a stored profile
    #: reads its key from. Never a value. Empty when the profile has none.
    api_key_env: str = ""
    #: Whether that variable is set in this process. A profile can name a
    #: variable the operator has not exported yet, and the two facts have to stay
    #: separate: conflating them is how a live probe gets told a key exists when
    #: none does (the same rule `remotes` and `image_gen` already follow).
    api_key_set: bool = False
    #: #1828 when the operator last set or rotated the reference. Metadata.
    api_key_set_at: str = ""
    #: #1817 — the stored connection record this row belongs to. A display
    #: prefix is a label, never an identity: this plus `model` is what stays
    #: stable when the prefix is renamed.
    connection_id: str = ""
    #: #1817 — this connection's catalog label prefix, already normalised to
    #: `""` or `"<label>/"`. Display only; it never travels to a provider.
    prefix: str = ""
    #: #1817 the operator's enable switch. A disabled connection is not in the
    #: pickable catalog at all (see `collect_catalog`); the flag is carried so
    #: the row Settings still lists for editing says *why* it is not offered.
    enabled: bool = True
    #: #1817 machine-readable "not available for new work". `""` when it is.
    unavailable_reason: str = ""
    #: #1817 the upstream ids this connection is allowed to serve, as stored.
    #: Empty ⇒ no restriction. Published so Settings can say "serves N of the
    #: provider's models" and so the edit form can prefill — without it, an
    #: allowlist is write-only, which is how an operator ends up unable to see
    #: why a model of theirs is not in the catalog.
    model_ids: tuple[str, ...] = ()
    #: What the last check of *this connection* found, resolved against the
    #: configuration as it stands now. Absent on the extra rows the catalog
    #: publishes per model id: one probe of a connection says nothing about
    #: whether a particular upstream model id is served, so repeating it there
    #: would be a promise the endpoint never made.
    health: dict[str, Any] | None = None
    #: #1833 — was the vector *declared*, or inferred? ``False`` for the
    #: name-hint and neutral-default branches of
    #: :func:`resolve_traits_with_source`. It travels on the wire so the catalog
    #: can say "capabilities unknown" instead of printing an invented 30%.
    traits_declared: bool = True
    #: #1833 — which of :data:`DECLARED_TRAIT_SOURCES` produced the vector.
    traits_source: str = TRAIT_SOURCE_PROFILE
    #: #1833 — what the operator declared this model can do. ``None`` is the
    #: honest unknown and is published as ``capabilities_declared: false``; no
    #: caller turns it into ``{}`` or into a set of ``False``.
    capabilities: dict[str, bool] | None = None
    #: #1833 — the operator withdrew this model from every picker. Carried so the
    #: Settings list can say *why* a model of theirs is not on offer, which is the
    #: failure mode `model_ids` already documents ("an allowlist is write-only,
    #: which is how an operator ends up unable to see why a model of theirs is
    #: not in the catalog").
    hidden: bool = False

    @property
    def namespace(self) -> str:
        """The id's model namespace (``api`` / ``cli`` / ``remote``).

        A ``config`` LLM profile is an API-namespace id. Live CLI model lists
        (``list_models``) and connected CLI agents (``cli``) are CLI-namespace;
        ``remote`` ids belong to the remote. The API Model control must only
        ever offer ``api`` ids — a CLI/remote id there just fails at the API
        gateway.
        """
        return namespace_for_source(self.source)

    @property
    def is_categorizer(self) -> bool:
        return is_categorizer_model_type(self.model_type)

    def public_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "id": self.id,
            "object": "llm_profile",
            "source": self.source,
            "namespace": self.namespace,
            "model_type": self.model_type,
            "owned_by": self.owned_by,
        }
        if self.model:
            payload["model"] = self.model
        if self.base_url:
            payload["base_url"] = self.base_url
        if self.context_length:
            payload["context_length"] = self.context_length
        for axis in inference_profile.TRAITS:
            if axis in self.traits:
                payload[axis] = self.traits[axis]
        # #1833 — the provenance, published with the vector it describes. The
        # catalog's "declared" badges are only true while this is `true`, and an
        # older server that omits it is read as *declaring*, because that is what
        # it did before the field existed. `traits_source` names the branch for a
        # reviewer reading the payload.
        payload["traits_declared"] = bool(self.traits_declared)
        payload["traits_source"] = self.traits_source
        # #1833 — `capabilities` only when the operator declared something. The
        # flag is unconditional because "nobody told us" and "told us nothing is
        # supported" are different answers and the row has to be able to tell
        # them apart.
        payload["capabilities_declared"] = self.capabilities is not None
        if self.capabilities:
            payload["capabilities"] = dict(self.capabilities)
        if self.hidden:
            payload["hidden"] = True
        # #1828 — presence for a stored profile, and only for a stored profile.
        # A CLI / remote row has no credential of its own; saying `api_key_set:
        # false` there would be a claim about something this payload does not
        # describe.
        if self.source == "config":
            payload["api_key_env"] = self.api_key_env
            payload["api_key_set"] = self.api_key_set
            if self.api_key_set_at:
                payload["api_key_set_at"] = self.api_key_set_at
            # #1817 — a stored connection's identity and its availability.
            # `connection_id` + `model` is the pair that survives a prefix
            # rename; `prefix` is the label the operator sees and nothing more.
            payload["enabled"] = self.enabled
            if self.connection_id:
                payload["connection_id"] = self.connection_id
                payload["connection_identity"] = connection_policy.connection_identity(
                    self.connection_id, self.model or ""
                )
            if self.prefix:
                payload["prefix"] = self.prefix
            if self.model_ids:
                payload["model_ids"] = list(self.model_ids)
            if self.unavailable_reason:
                payload["unavailable_reason"] = self.unavailable_reason
            if self.health:
                # Published whether or not it is flattering, including
                # `not_checked`. A row that omits the field reads as "nothing to
                # say", which is the same silence as a green pill.
                payload["health"] = dict(self.health)
        return payload


@dataclass(frozen=True)
class AutoPickResult:
    picks: dict[str, str]
    default: str
    warnings: list[str] = field(default_factory=list)
    aliases_used: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class TaskRoute:
    """Resolved profile for one task class. Safe to log / return to the SPA."""

    profile: str
    task_class: str
    used_fallback: bool = False
    warning: str | None = None
    override_on: bool = False
    source: str = "default"
    #: the resolved profile's model type, so the SPA can say "this route
    #: fell back" and never render a gate as a chat option.
    model_type: str = MODEL_TYPE_CHAT

    def public_dict(self) -> dict[str, Any]:
        return {
            "profile": self.profile,
            "task_class": self.task_class,
            "used_fallback": self.used_fallback,
            "warning": self.warning,
            "override_on": self.override_on,
            "source": self.source,
            "model_type": self.model_type,
        }


def is_task_class(value: object) -> bool:
    return isinstance(value, str) and value in TASK_CLASSES


def settings_block(config: dict[str, Any] | None) -> dict[str, Any]:
    block = (config or {}).get("settings")
    return block if isinstance(block, dict) else {}


def stored_default_profile(config: dict[str, Any] | None) -> str | None:
    settings = settings_block(config)
    for key in (SETTINGS_DEFAULT_KEY, "default_llm"):
        value = settings.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def override_per_task_enabled(config: dict[str, Any] | None) -> bool:
    value = settings_block(config).get(SETTINGS_OVERRIDE_KEY, False)
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "yes", "on"}
    return bool(value)


def stored_task_map(config: dict[str, Any] | None) -> dict[str, str]:
    raw = settings_block(config).get(SETTINGS_TASK_MAP_KEY) or {}
    if not isinstance(raw, dict):
        return {}
    out: dict[str, str] = {}
    for key, value in raw.items():
        if is_task_class(key) and isinstance(value, str) and value.strip():
            out[key] = value.strip()
    return out


def _is_secret_key(key: str) -> bool:
    lowered = key.lower()
    return any(needle in lowered for needle in _SECRET_KEY_NEEDLES)


def public_profile_fields(profile: dict[str, Any] | None) -> dict[str, Any]:
    """Copy non-secret profile fields for API / Settings display."""
    if not isinstance(profile, dict):
        return {}
    out: dict[str, Any] = {}
    for key, value in profile.items():
        if _is_secret_key(str(key)):
            continue
        if key not in _PUBLIC_PROFILE_KEYS:
            continue
        out[key] = value
    return out


def _llm_section(config: dict[str, Any] | None) -> dict[str, Any]:
    section = (config or {}).get("llm")
    return section if isinstance(section, dict) else {}


def iter_llm_profiles(config: dict[str, Any] | None) -> list[tuple[str, dict[str, Any]]]:
    """Yield ``(name, profile_dict)`` from ``llm`` and legacy ``llm.profiles``."""
    llm = _llm_section(config)
    rows: list[tuple[str, dict[str, Any]]] = []
    seen: set[str] = set()
    for name, value in llm.items():
        if name == "profiles" and isinstance(value, dict):
            for nested_name, nested in value.items():
                if nested_name in seen or not isinstance(nested, dict):
                    continue
                seen.add(str(nested_name))
                rows.append((str(nested_name), nested))
            continue
        if name in seen or not isinstance(value, dict):
            continue
        seen.add(str(name))
        rows.append((str(name), value))
    return rows


def profile_exists(profile_id: str, config: dict[str, Any] | None) -> bool:
    if not profile_id:
        return False
    known = {name for name, _ in iter_llm_profiles(config)}
    if profile_id in known:
        return True
    for name, profile in iter_llm_profiles(config):
        model = profile.get("model")
        if isinstance(model, str) and model.strip() == profile_id:
            return True
        if name == profile_id:
            return True
    return False


def get_profile_dict(profile_id: str, config: dict[str, Any] | None) -> dict[str, Any] | None:
    for name, profile in iter_llm_profiles(config):
        if name == profile_id:
            return profile
    for _name, profile in iter_llm_profiles(config):
        model = profile.get("model")
        if isinstance(model, str) and model.strip() == profile_id:
            return profile
    return None


def model_id_for_profile(profile_id: str, config: dict[str, Any] | None) -> str:
    """Model for a picked id, resolving explicit environment references."""
    if profile_id == BLOCKED_PROFILE:
        raise GrokRouteRequiresExplicitSelection(MESSAGE)
    profile = get_profile_dict(profile_id, config)
    if not profile:
        return profile_id
    from swarm.core.config_loader import named_profile_model

    model = named_profile_model({"llm": {"selected": profile}}, "selected")
    return model or profile_id


def traits_from_name(model_id: str) -> dict[str, float] | None:
    lowered = model_id.lower()
    for needle, traits in _NAME_HINTS:
        if needle in lowered:
            return dict(traits)
    return None


def infer_vendor(entry_id: str, profile: dict[str, Any] | None = None, *, owned_by: str = "") -> str:
    blob = " ".join(
        part.lower()
        for part in (
            entry_id,
            owned_by,
            str((profile or {}).get("provider") or ""),
            str((profile or {}).get("base_url") or ""),
            str((profile or {}).get("model") or ""),
        )
        if part
    )
    checks = (
        ("anthropic", ("anthropic", "claude")),
        ("gemini", ("gemini", "googleapis", "google")),
        ("groq", ("groq",)),
        ("openrouter", ("openrouter",)),
        ("mistral", ("mistral", "codestral")),
        ("grok", ("grok", "x.ai")),
        ("codex", ("codex",)),
        ("opencode", ("opencode",)),
        ("litellm", ("litellm",)),
        ("openai", ("openai", "api.openai.com")),
    )
    for vendor, needles in checks:
        if any(needle in blob for needle in needles):
            return vendor
    return "local"


def resolve_traits_with_source(
    entry_id: str,
    profile: dict[str, Any] | None = None,
    *,
    owned_by: str = "",
) -> tuple[str, dict[str, float]]:
    """Best available 0..1 traits, **and where they came from**.

    Same precedence as it always had — explicit tags, then the backend
    catalogues, then the name hint, then the neutral default — because changing
    which model a task class auto-picks is a routing decision, not a display one.
    The only new fact is the source, and it is computed on the way through so no
    caller has to re-derive it.
    """
    tagged: dict[str, float] = {}
    if isinstance(profile, dict):
        for axis in inference_profile.TRAITS:
            if axis in profile:
                tagged[axis] = inference_profile._clamp(profile.get(axis))
        if tagged:
            return TRAIT_SOURCE_PROFILE, inference_profile.normalize(tagged)

    catalog_model = cli_catalog.model_traits(entry_id)
    if catalog_model:
        return TRAIT_SOURCE_CATALOG, inference_profile.normalize(catalog_model)

    model_field = (profile or {}).get("model") if isinstance(profile, dict) else None
    if isinstance(model_field, str):
        catalog_model = cli_catalog.model_traits(model_field)
        if catalog_model:
            return TRAIT_SOURCE_CATALOG, inference_profile.normalize(catalog_model)

    cli_default = cli_catalog.cli_traits(entry_id) or cli_catalog.cli_traits(owned_by)
    if cli_default:
        hinted = traits_from_name(entry_id)
        if hinted:
            merged = dict(cli_default)
            merged.update(hinted)
            return TRAIT_SOURCE_CLI_TABLE, inference_profile.normalize(merged)
        return TRAIT_SOURCE_CLI_TABLE, inference_profile.normalize(cli_default)

    hinted = traits_from_name(entry_id)
    if hinted:
        return TRAIT_SOURCE_NAME_HINT, inference_profile.normalize(hinted)
    if isinstance(model_field, str):
        hinted = traits_from_name(model_field)
        if hinted:
            return TRAIT_SOURCE_NAME_HINT, inference_profile.normalize(hinted)
    return TRAIT_SOURCE_DEFAULT, inference_profile.normalize(None)


def resolve_traits(
    entry_id: str,
    profile: dict[str, Any] | None = None,
    *,
    owned_by: str = "",
) -> dict[str, float]:
    """Best available 0..1 traits: explicit tags, catalog, then name hints.

    The vector only. Callers that *display* one must use
    :func:`resolve_traits_with_source` and check the source against
    :data:`DECLARED_TRAIT_SOURCES` — this function's answer is a good routing
    input and, for the name-hint and default branches, not a measurement.
    """
    return resolve_traits_with_source(entry_id, profile, owned_by=owned_by)[1]


def _preferred_for_class(task_class: str, vendor: str, available: Iterable[str]) -> str | None:
    preferred = VENDOR_PREFERRED.get(vendor, {}).get(task_class) or ()
    available_set = set(available)
    lowered = {name.lower(): name for name in available_set}
    for candidate in preferred:
        if candidate in available_set:
            return candidate
        if candidate.lower() in lowered:
            return lowered[candidate.lower()]
        needle = candidate.lower()
        for name in available_set:
            hay = name.lower()
            if (
                hay.startswith(f"{needle}-")
                or hay.startswith(f"{needle}/")
                or hay.endswith(f"-{needle}")
            ):
                return name
    return None


def chat_catalog_entries(entries: Iterable[CatalogEntry]) -> list[CatalogEntry]:
    """Drop categorizer rows — a gate model can never be auto-picked."""
    return [entry for entry in entries if not entry.is_categorizer]


def _is_grok_auto_candidate(entry: CatalogEntry) -> bool:
    return known_grok_route(entry.id, entry.model, entry.owned_by, entry.base_url, entry.connection_id)


def is_grok_profile(value: str, config: dict[str, Any] | None, entries: Iterable[CatalogEntry] = ()) -> bool:
    """Check actual stored profile/connection metadata, not just the displayed id."""
    if known_grok_route(value):
        return True
    profile = get_profile_dict(value, config) or {}
    if known_grok_route(profile.get("provider"), profile.get("model"), profile.get("base_url")):
        return True
    return any((entry.id == value or entry.connection_id == value) and _is_grok_auto_candidate(entry)
               for entry in entries)


def auto_pick_task_models(
    catalog: Iterable[str] | Iterable[CatalogEntry],
    *,
    aliases: Iterable[str] | None = None,
    traits: dict[str, dict[str, float]] | None = None,
    vendors: dict[str, str] | None = None,
) -> AutoPickResult:
    """Pick three distinct class mappings from a catalog.

    Alias profiles named orchestration/auxiliary/delegation win when present.
    Empty catalog warns and falls back to ``default`` — never raises.
    """
    entries: list[CatalogEntry] = []
    for item in catalog:
        if isinstance(item, CatalogEntry):
            entries.append(item)
        elif isinstance(item, str) and item.strip():
            entries.append(
                CatalogEntry(
                    id=item.strip(),
                    source="catalog",
                    owned_by="unknown",
                    traits=resolve_traits(item.strip()),
                )
            )
    # System1 categorizers answer a gate, not chat tokens. They stay in
    # the Settings catalog but never become the default or a task-class pick.
    categorizer_ids = {entry.id for entry in entries if entry.is_categorizer}
    if categorizer_ids:
        entries = [entry for entry in entries if not entry.is_categorizer]
    grok_ids = {entry.id for entry in entries if _is_grok_auto_candidate(entry)}
    entries = [entry for entry in entries if entry.id not in grok_ids]
    ids = [entry.id for entry in entries]
    warnings: list[str] = []
    if categorizer_ids:
        warnings.append(
            "System1 categorizer models are excluded from chat task picks: "
            + ", ".join(sorted(categorizer_ids))
        )
    if not ids:
        if grok_ids:
            return AutoPickResult(picks={cls: BLOCKED_PROFILE for cls in CORE_TASK_CLASSES},
                                  default=BLOCKED_PROFILE, warnings=[MESSAGE])
        warning = "No models in catalog; falling back to 'default'."
        logger.warning(warning)
        return AutoPickResult(
            picks={cls: BUILTIN_FALLBACK for cls in CORE_TASK_CLASSES},
            default=BUILTIN_FALLBACK,
            warnings=warnings + [warning],
        )

    alias_set = {name for name in (aliases or ids) if name in CORE_TASK_CLASSES and name in ids}
    picks: dict[str, str] = {}
    aliases_used: list[str] = []
    remaining = list(dict.fromkeys(ids))

    for cls in CORE_TASK_CLASSES:
        if cls in alias_set and cls in remaining:
            picks[cls] = cls
            aliases_used.append(cls)
            remaining.remove(cls)

    trait_map: dict[str, dict[str, float]] = {}
    vendor_map: dict[str, str] = dict(vendors or {})
    for entry in entries:
        trait_map[entry.id] = entry.traits or resolve_traits(entry.id)
        vendor_map.setdefault(entry.id, infer_vendor(entry.id, owned_by=entry.owned_by))
    if traits:
        for name, value in traits.items():
            trait_map[name] = inference_profile.normalize(value)

    for cls in _PICK_ORDER:
        if cls in picks:
            continue
        if not remaining:
            if cls in (TASK_CLASS_TINY, TASK_CLASS_AUTOCOMPLETE, TASK_CLASS_AUXILIARY, TASK_CLASS_COMPACTION):
                reuse = picks.get(TASK_CLASS_AUXILIARY) or picks.get(TASK_CLASS_ORCHESTRATION) or ids[0]
            else:
                reuse = picks.get(TASK_CLASS_ORCHESTRATION) or picks.get(TASK_CLASS_AUXILIARY) or ids[0]
            picks[cls] = reuse
            warnings.append(
                f"Not enough distinct models for {cls}; reusing {reuse!r}."
            )
            continue
        vendor_hit = None
        for candidate in list(remaining):
            preferred = _preferred_for_class(cls, vendor_map.get(candidate, "local"), remaining)
            if preferred and preferred in remaining:
                vendor_hit = preferred
                break
        if vendor_hit:
            picks[cls] = vendor_hit
            remaining.remove(vendor_hit)
            continue
        chosen = inference_profile.resolve(
            TASK_TARGETS[cls],
            {name: trait_map.get(name, inference_profile.normalize(None)) for name in remaining},
        )
        if chosen is None:
            chosen = remaining[0]
        picks[cls] = chosen
        remaining.remove(chosen)

    default = picks.get(TASK_CLASS_ORCHESTRATION) or ids[0]
    return AutoPickResult(
        picks=picks,
        default=default,
        warnings=warnings,
        aliases_used=aliases_used,
    )


def config_catalog_entries(
    name: str,
    profile: dict[str, Any],
) -> list[CatalogEntry]:
    """The catalog rows one stored connection contributes.

    One constructor for both faces of a connection, on purpose: the pickable
    catalog and the list Settings still offers for editing read the *same* rows
    here and differ only in which ones they take. Two builders would be how a
    disabled row ended up disagreeing with an enabled one about its own model,
    its own credential presence or its own identity.

    Row one is the connection's own name. The rest are one per upstream model id
    this connection may serve, under its display prefix — a *label*. The row's
    ``model`` stays the unprefixed upstream id, because that is the id the
    gateway is asked for.

    #1833 — a model the operator withdrew is not published here. That is the
    whole of the exclusion, and it is structural for the same reason #1817's
    disabled list is: "not pickable" is a *fact about this row list*, not a rule
    each picker has to remember. Dispatch and ``allows_model`` are deliberately
    untouched — a seat already pointed at a since-hidden model keeps working, and
    Settings says why it is no longer on offer, which is the same contract
    ``unavailable_reason`` already has.
    """
    from swarm.core.context_compress_policy import context_length_from_mapping
    from swarm.core.llm_profile_probe import resolve_profile_health

    vendor = infer_vendor(name, profile)
    window = context_length_from_mapping(profile)
    raw_base = profile.get("base_url")
    base_url = raw_base.strip() if isinstance(raw_base, str) and raw_base.strip() else None
    # A System1 categorizer is a first-class catalog row, badged with its type
    # so Settings can list it separately from chat LLMs.
    model_type = model_type_for_profile(profile)
    # #1828 — presence, computed once: the profile row and the model rows
    # describe one stored connection and must not disagree about it.
    presence = credentials.credential_presence(profile)
    prefix = connection_policy.display_prefix(profile)
    enabled = connection_policy.connection_enabled(profile)
    reason = connection_policy.unavailable_reason(profile)
    owned_by = str(profile.get("provider") or vendor)
    hidden = connection_policy.hidden_models(profile)
    hidden_reason = (
        f"Hidden by this connection ({', '.join(hidden)})." if hidden else ""
    )

    def _row(
        trait_key: str,
        row_id: str,
        model: str,
        *,
        is_hidden: bool = False,
    ) -> CatalogEntry:
        source, traits = resolve_traits_with_source(trait_key, profile, owned_by=vendor)
        return CatalogEntry(
            id=row_id,
            source="config",
            owned_by=owned_by,
            model=model,
            base_url=base_url,
            traits=traits,
            context_length=window,
            model_type=model_type,
            api_key_env=presence["api_key_env"],
            api_key_set=bool(presence["api_key_set"]),
            api_key_set_at=presence["api_key_set_at"],
            connection_id=name,
            prefix=prefix,
            enabled=enabled,
            unavailable_reason=reason or (hidden_reason if is_hidden else ""),
            model_ids=connection_policy.allowlist(profile),
            health=resolve_profile_health(profile) if row_id == name else None,
            traits_declared=source in DECLARED_TRAIT_SOURCES,
            traits_source=source,
            capabilities=connection_policy.model_capabilities(profile, model),
            hidden=is_hidden,
        )

    rows = [_row(name, name, connection_policy.upstream_model(profile))]
    for model_id in connection_policy.served_models(profile):
        if connection_policy.is_hidden_model(profile, model_id):
            continue
        row_id = connection_policy.qualified_model_id(prefix, model_id)
        # A connection whose own name already *is* its qualified model id must
        # not publish the same id twice; the catalog dedupes it anyway, but the
        # Settings row list would carry a duplicate nobody asked for.
        if not row_id or row_id == name:
            continue
        rows.append(_row(model_id, row_id, model_id))
    return rows


def withdrawn_models(config: dict[str, Any] | None) -> list[CatalogEntry]:
    """Rows for the models an operator withdrew from every picker (#1833).

    The per-model mirror of :func:`disabled_connections`, and deliberately not a
    flag on a row that is still in the catalog: "not pickable" has to be a fact
    about the published rows, because the alternative is every picker
    re-implementing the rule and one of them forgetting.

    These rows are **not** in :func:`collect_catalog`. Settings publishes them so
    the operator can see what they hid and undo it — the same reason a disabled
    connection is still listed, and the reason ``model_ids`` is published rather
    than write-only.
    """
    rows: list[CatalogEntry] = []
    for name, profile in iter_llm_profiles(config or {}):
        if not connection_policy.connection_enabled(profile):
            continue
        if not connection_policy.hidden_models(profile):
            continue
        published = {
            entry.id: entry for entry in config_catalog_entries(name, profile)
        }
        prefix = connection_policy.display_prefix(profile)
        for model_id in connection_policy.served_models(profile):
            if not connection_policy.is_hidden_model(profile, model_id):
                continue
            row_id = connection_policy.qualified_model_id(prefix, model_id)
            if not row_id or row_id == name or row_id in published:
                continue
            twin = published.get(name)
            rows.append(
                replace(
                    twin,
                    id=row_id,
                    model=model_id,
                    health=None,
                    capabilities=connection_policy.model_capabilities(profile, model_id),
                    unavailable_reason=(
                        f"Hidden in this connection's settings ({model_id})."
                    ),
                    hidden=True,
                )
            )
    return rows


def disabled_connections(config: dict[str, Any] | None) -> list[CatalogEntry]:
    """Rows for connections the operator switched off.

    These are absent from :func:`collect_catalog` — the catalog is the pickable
    set, and a connection the operator turned off must not be auto-picked or
    dispatched to. Settings still needs them, because "off" is a decision taken
    on a form and has to be reversible from that same form.

    Only the connection-identity row is published. The qualified *model* ids a
    disabled connection would claim are deliberately not re-asserted: they are
    not pickable, and re-asserting them here would manufacture exactly the
    catalog collision the prefix exists to prevent, against a sibling that is
    switched on.
    """
    rows: list[CatalogEntry] = []
    for name, profile in iter_llm_profiles(config or {}):
        if connection_policy.connection_enabled(profile):
            continue
        rows.extend(entry for entry in config_catalog_entries(name, profile) if entry.id == name)
    return rows


def catalog_conflicts(config: dict[str, Any] | None) -> list[dict[str, Any]]:
    """Catalog ids claimed by more than one connection.

    The write path refuses to create one of these, so a conflict here means the
    config was hand-edited — or predates the write guard. It is reported rather
    than silently resolved, because ``collect_catalog`` keeps whichever
    connection it saw first and which one that is comes from dict ordering.
    An operator deserves to be told, not to be handed a model that answers
    somewhere they did not choose.
    """
    claims: dict[str, list[str]] = {}
    for name, profile in iter_llm_profiles(config or {}):
        for claimed in connection_policy.claimed_catalog_ids(name, profile):
            claims.setdefault(claimed, []).append(name)
    return [
        {"catalog_id": catalog_id, "profiles": sorted(set(owners))}
        for catalog_id, owners in sorted(claims.items())
        if len(set(owners)) > 1
    ]


#: Why a stored binding did not resolve to the connection it names. These are
#: codes the SPA renders; the human sentence is built by `_binding_warning`.
BINDING_OK = ""
BINDING_MISSING = "missing"
BINDING_DISABLED = connection_policy.UNAVAILABLE_DISABLED
BINDING_NOT_ALLOWED = "model_not_allowed"
BINDING_AMBIGUOUS = "ambiguous"

_BINDING_REASONS: dict[str, str] = {
    BINDING_MISSING: "is not a configured connection",
    BINDING_DISABLED: "names a connection that is switched off",
    BINDING_NOT_ALLOWED: "names a model that connection is not allowed to serve",
    BINDING_AMBIGUOUS: "matches more than one connection",
}

UNAVAILABLE_REASON_LABELS: dict[str, str] = {
    BINDING_MISSING: "Not a configured connection",
    BINDING_DISABLED: "Disabled — not offered to the catalog",
    BINDING_NOT_ALLOWED: "Model outside this connection's allowlist",
    BINDING_AMBIGUOUS: "Ambiguous — several connections serve this id",
}


def resolve_binding(
    value: Any,
    config: dict[str, Any] | None = None,
    known_ids: Iterable[str] | None = None,
) -> tuple[str | None, str]:
    """``(connection id, reason)`` for a stored name. ``reason == ""`` ⇒ resolved.

    Four names can reach this resolver and they are not the same name:

    1. the connection's own id (``llm.<id>``) — unambiguous by construction.
    2. a catalog id (``prefix + upstream model``) — unambiguous only because
       the write path refuses to publish a colliding one, so two matches here
       mean the config was hand-edited.
    3. a bare upstream model id — resolved **only** when exactly one enabled
       connection serves it. With two connections behind one gateway model,
       "which one?" has no honest default answer, and answering it with the
       first is precisely the silent substitution this is here to prevent: the
       operator would be sending their turn to a host they did not pick.
    4. an id that is in the catalog but belongs to nobody here — a CLI seat, a
       remote's own model list, a discovered ``/v1/models`` row. Those are not
       connections and this module has no opinion about them, so ``known_ids``
       resolves them exactly as it always did. Dropping that would turn every
       stored default naming a CLI model into a false "not configured".

    An unavailable connection resolves to its own id with a reason, so the
    caller can say *which* connection is off rather than that the name is
    unknown. The connection table is consulted *before* ``known_ids`` precisely
    so that a disabled connection is never mistaken for an absent one.
    """
    pid = str(value or "").strip()
    if not pid:
        return None, BINDING_MISSING
    cfg = config if config is not None else load_swarm_config()
    rows = list(iter_llm_profiles(cfg))
    for name, profile in rows:
        if name == pid:
            return name, connection_policy.unavailable_reason(profile)
    # Only an *enabled* connection publishes catalog ids — that is the whole
    # contract of `collect_catalog`, and a switched-off connection therefore
    # cannot make a name ambiguous just by still existing.
    catalog_hits = [
        name
        for name, profile in rows
        if connection_policy.connection_enabled(profile)
        for entry in config_catalog_entries(name, profile)
        if entry.id == pid
    ]
    if len(set(catalog_hits)) > 1:
        return None, BINDING_AMBIGUOUS
    if catalog_hits:
        return catalog_hits[0], BINDING_OK
    serving = [
        name
        for name, profile in rows
        if connection_policy.connection_enabled(profile)
        and connection_policy.allows_model(profile, pid)
    ]
    if len(serving) == 1:
        return serving[0], BINDING_OK
    if len(serving) > 1:
        return None, BINDING_AMBIGUOUS
    # No enabled connection serves it. It may still exist — switched off — or
    # exist and be forbidden from this model. Different facts, different copy,
    # so the operator is told which one applies instead of "not found".
    for name, profile in rows:
        if connection_policy.upstream_model(profile) == pid and not connection_policy.allows_model(
            profile, pid
        ):
            return name, BINDING_NOT_ALLOWED
    for name, profile in rows:
        if not connection_policy.connection_enabled(profile):
            return name, BINDING_DISABLED
    if known_ids is not None and pid in set(known_ids):
        # Not a connection at all: a CLI seat, a remote's model list, a discovered
        # row. Out of this module's vocabulary and unchanged by anything here.
        return None, BINDING_OK
    return None, BINDING_MISSING


def _binding_warning(value: str, reason: str, fallback: str) -> str:
    """The operator-facing sentence for a stored binding that is not honoured."""
    detail = _BINDING_REASONS.get(reason, "does not resolve to a connection")
    return (
        f"Stored LLM profile {value!r} {detail}; falling back to {fallback!r}."
    )


def collect_catalog(
    config: dict[str, Any] | None,
    *,
    discovery_payloads: Iterable[Any] | None = None,
) -> list[CatalogEntry]:
    """Connected CLIs, API profiles, remotes, plus REQ-44 ``{cli, models}``.

    Does not scrape CLI ``--help``. Live lists come from helper when
    present; otherwise OpenAI ``/v1/models`` + fixtures (see
    :mod:`swarm.core.llm_list_models`).

    This is the *pickable* catalog, and a connection the operator switched off
    is not in it — not as a row, not as an auto-pick candidate, not as
    something ``resolve_for_task`` will land on. It is still listed and still
    editable through :func:`disabled_connections`.
    """
    config = config or {}
    entries: list[CatalogEntry] = []
    seen: set[str] = set()

    def _add(entry: CatalogEntry) -> None:
        if not entry.id or entry.id in seen:
            return
        seen.add(entry.id)
        entries.append(entry)

    for name, profile in iter_llm_profiles(config):
        if not connection_policy.connection_enabled(profile):
            continue
        for entry in config_catalog_entries(name, profile):
            _add(entry)

    cli_agents = config.get("cli_agents")
    if isinstance(cli_agents, dict):
        for name in cli_agents:
            traits = resolve_traits(str(name), owned_by=str(name))
            _add(
                CatalogEntry(
                    id=str(name),
                    source="cli",
                    owned_by=str(name),
                    traits=traits,
                )
            )

    remotes = config.get("remotes")
    if isinstance(remotes, dict):
        for remote_id, spec in remotes.items():
            if not isinstance(spec, dict):
                continue
            if not spec.get("base_url"):
                continue
            rid = str(remote_id)
            _add(
                CatalogEntry(
                    id=rid,
                    source="remote",
                    owned_by=rid,
                    traits=resolve_traits(rid, owned_by=rid),
                )
            )
            models = spec.get("models")
            if isinstance(models, list):
                for model in models:
                    if isinstance(model, str) and model.strip():
                        mid = model.strip()
                        _add(
                            CatalogEntry(
                                id=mid,
                                source="remote",
                                owned_by=rid,
                                model=mid,
                                traits=resolve_traits(mid, owned_by=rid),
                            )
                        )

    if discovery_payloads is None:
        discovery_payloads = []
    for row in llm_list_models.normalize_list_models_payload(
        list(discovery_payloads) if not isinstance(discovery_payloads, list) else discovery_payloads
    ):
        cli = str(row.get("cli") or "catalog")
        for mid in row.get("models") or []:
            if not isinstance(mid, str) or not mid.strip():
                continue
            model_id = mid.strip()
            _add(
                CatalogEntry(
                    id=model_id,
                    source="list_models",
                    owned_by=cli,
                    model=model_id,
                    traits=resolve_traits(model_id, owned_by=cli),
                )
            )

    return entries


def discover_and_collect(
    config: dict[str, Any] | None,
    *,
    discovery_payloads: Iterable[Any] | None = None,
    probe: bool | None = None,
) -> tuple[list[CatalogEntry], list[dict[str, Any]], str, list[str]]:
    """One discovery pass, then catalog. Used so Settings does not re-probe."""
    warnings: list[str] = []
    source = llm_list_models.SOURCE_STUB
    if discovery_payloads is None:
        rows, source, warnings = llm_list_models.discover_cli_model_lists(
            config, probe=probe
        )
    else:
        rows = llm_list_models.normalize_list_models_payload(list(discovery_payloads))
        source = (
            llm_list_models.SOURCE_REQ44
            if llm_list_models.req44_helper_available()
            else llm_list_models.SOURCE_STUB
        )
    catalog = collect_catalog(config, discovery_payloads=rows)
    return catalog, rows, source, warnings


def effective_auto_picks(
    config: dict[str, Any] | None,
    *,
    catalog: Iterable[CatalogEntry] | None = None,
) -> AutoPickResult:
    entries = list(catalog) if catalog is not None else collect_catalog(config)
    aliases = [entry.id for entry in entries if entry.id in CORE_TASK_CLASSES]
    vendors = {entry.id: infer_vendor(entry.id, owned_by=entry.owned_by) for entry in entries}
    return auto_pick_task_models(entries, aliases=aliases, vendors=vendors)


def effective_default_profile(
    config: dict[str, Any] | None,
    *,
    catalog: Iterable[CatalogEntry] | None = None,
) -> tuple[str, list[str]]:
    """Stored default if present, else auto-pick. Empty catalog → ``default``."""
    warnings: list[str] = []
    from swarm.core import config_ownership as ownership

    if ownership.field_is_forced("DEFAULT_LLM"):
        forced = (os.environ.get("DEFAULT_LLM") or "").strip()
        if forced:
            if is_grok_profile(forced, config):
                return BLOCKED_PROFILE, [MESSAGE]
            return forced, warnings
    stored = stored_default_profile(config)
    entries = list(catalog) if catalog is not None else collect_catalog(config)
    known_ids = {entry.id for entry in entries}
    auto = effective_auto_picks(config, catalog=entries)
    warnings.extend(auto.warnings)
    auto_default = BLOCKED_PROFILE if is_grok_profile(auto.default, config, entries) else auto.default
    if auto_default == BLOCKED_PROFILE:
        warnings.append(MESSAGE)
    if stored:
        if is_grok_profile(stored, config, entries):
            return BLOCKED_PROFILE, [*warnings, MESSAGE]
        _resolved, reason = resolve_binding(stored, config, known_ids)
        if reason == BINDING_OK:
            # a System1 categorizer is a gate, never the chat default.
            # Chat surfaces filter it out; the resolver must agree, or a stored
            # categorizer default would leave chat with no model at all.
            if is_categorizer_model_type(model_type_for_catalog_id(stored, entries, config)):
                warning = (
                    f"Default LLM profile {stored!r} is a System1 categorizer; "
                    f"falling back to {auto_default!r}."
                )
                logger.warning(warning)
                warnings.append(warning)
                return auto_default, warnings
            return stored, warnings
        # #1817 — an existing explicit binding that no longer resolves is
        # *surfaced*, never quietly honoured and never quietly swapped. The
        # fallback happens; the operator is told which stored name was set, why
        # it is not being used, and what is being used instead.
        warning = _binding_warning(stored, reason, auto_default)
        logger.warning(warning)
        warnings.append(warning)
        return auto_default, warnings
    if is_grok_profile(auto_default, config, entries):
        return BLOCKED_PROFILE, [*warnings, MESSAGE]
    return auto_default, warnings


def task_env_override(task_class: str) -> str | None:
    if task_class == TASK_CLASS_TINY:
        forced = (os.environ.get("SWARM_TINY_MODEL") or os.environ.get("TINY_LLM_MODEL") or "").strip()
        if forced:
            return forced
    elif task_class == TASK_CLASS_COMPACTION:
        forced = (os.environ.get("SWARM_COMPACTION_MODEL") or os.environ.get("AUXILIARY_LLM_MODEL") or "").strip()
        if forced:
            return forced
    elif task_class == TASK_CLASS_AUTOCOMPLETE:
        forced = (os.environ.get("SWARM_AUTOCOMPLETE_MODEL") or os.environ.get("AUTOCOMPLETE_LLM_MODEL") or "").strip()
        if forced:
            return forced
    return None


def resolve_for_task(
    task_class: str,
    config: dict[str, Any] | None = None,
    *,
    catalog_ids: Iterable[str] | None = None,
    catalog: Iterable[CatalogEntry] | None = None,
) -> TaskRoute:
    """Resolve the profile id for a task class.

    Override off → everything uses Default. Override on → mapped id, else
    alias, else auto-pick, else Default + visible warning.
    """
    config = config if config is not None else load_swarm_config()
    if catalog is not None:
        entries = list(catalog)
    else:
        entries, _rows, _source, _warnings = discover_and_collect(config)
    known_ids = set(catalog_ids) if catalog_ids is not None else {e.id for e in entries}
    default, warnings = effective_default_profile(config, catalog=entries)
    cls = task_class if is_task_class(task_class) else TASK_CLASS_ORCHESTRATION
    env_override = task_env_override(cls)
    if env_override:
        if is_grok_profile(env_override, config, entries):
            return TaskRoute(profile=BLOCKED_PROFILE, task_class=cls, warning=MESSAGE, source="blocked")
        return TaskRoute(
            profile=env_override,
            task_class=cls,
            override_on=True,
            source="env",
        )
    override = override_per_task_enabled(config)
    if not override:
        extra = warnings[0] if warnings else None
        return TaskRoute(
            profile=default,
            task_class=cls,
            used_fallback=bool(extra),
            warning=extra,
            override_on=False,
            source="default",
            model_type=model_type_for_catalog_id(default, entries, config),
        )

    mapped = stored_task_map(config).get(cls)
    if mapped:
        if is_grok_profile(mapped, config, entries):
            return TaskRoute(profile=BLOCKED_PROFILE, task_class=cls, warning=MESSAGE, source="blocked")
        _target, reason = resolve_binding(mapped, config, known_ids)
        if reason == BINDING_OK:
            # a chat task class never routes to a System1 gate. The
            # operator's pick is honoured for filter seats, which do
            # not come through this resolver.
            if is_categorizer_model_type(model_type_for_catalog_id(mapped, entries, config)):
                warning = (
                    f"Task profile {mapped!r} for {cls} is a System1 categorizer; "
                    f"falling back to default {default!r}."
                )
                logger.warning(warning)
                return TaskRoute(
                    profile=default,
                    task_class=cls,
                    used_fallback=True,
                    warning=warning,
                    override_on=True,
                    source="fallback",
                    model_type=model_type_for_catalog_id(default, entries, config),
                )
            return TaskRoute(
                profile=mapped,
                task_class=cls,
                override_on=True,
                source="map",
                model_type=model_type_for_catalog_id(mapped, entries, config),
            )
        # #1817 — the same surfacing rule as the stored default. A per-task
        # pick naming a switched-off connection (or a model its connection is
        # not allowed to serve) falls back *loudly*, naming the pick that was
        # set, so the operator can re-point it themselves.
        warning = _binding_warning(mapped, reason, default)
        logger.warning(warning)
        return TaskRoute(
            profile=default,
            task_class=cls,
            used_fallback=True,
            warning=warning,
            override_on=True,
            source="fallback",
            model_type=model_type_for_catalog_id(default, entries, config),
        )

    auto = effective_auto_picks(config, catalog=entries)
    picked = auto.picks.get(cls)
    if picked and (picked in known_ids or profile_exists(picked, config)):
        source = "alias" if picked in TASK_CLASSES and picked in known_ids else "auto"
        return TaskRoute(
            profile=picked,
            task_class=cls,
            override_on=True,
            source=source,
            model_type=model_type_for_catalog_id(picked, entries, config),
        )

    warning = (
        f"No {cls} profile available; falling back to default {default!r}."
    )
    logger.warning(warning)
    return TaskRoute(
        profile=default,
        task_class=cls,
        used_fallback=True,
        warning=warning,
        override_on=True,
        source="fallback",
        model_type=model_type_for_catalog_id(default, entries, config),
    )


def resolve_chat_model(config: dict[str, Any] | None = None) -> TaskRoute:
    """User chat / server default model (orchestration when override is on)."""
    return resolve_for_task(TASK_CLASS_CHAT, config)


def resolve_summary_model(config: dict[str, Any] | None = None) -> TaskRoute:
    """hook — role/blueprint/team code summary uses auxiliary when override on."""
    return resolve_for_task(TASK_CLASS_SUMMARY, config)


def resolve_design_model(config: dict[str, Any] | None = None) -> TaskRoute:
    """Blueprint design / coding-class work uses delegation when override on."""
    return resolve_for_task(TASK_CLASS_DESIGN, config)


def resolve_tiny_model(config: dict[str, Any] | None = None) -> TaskRoute:
    """Small / fast model for titles, commits, prompt enhancement."""
    route = resolve_for_task(TASK_CLASS_TINY, config)
    if route.profile == BLOCKED_PROFILE or route.source == "env" or (route.override_on and not route.used_fallback):
        return route
    stored = stored_task_map(config).get(TASK_CLASS_TINY)
    if stored:
        if is_grok_profile(stored, config):
            return TaskRoute(profile=BLOCKED_PROFILE, task_class=route.task_class, warning=MESSAGE, source="blocked")
        return TaskRoute(
            profile=stored,
            task_class=TASK_CLASS_TINY,
            override_on=True,
            source="map",
        )
    return TaskRoute(
        profile="tiny",
        task_class=TASK_CLASS_TINY,
        used_fallback=False,
        source="default",
    )


def resolve_compaction_model(config: dict[str, Any] | None = None) -> TaskRoute:
    """Long-context compaction/summarization model."""
    route = resolve_for_task(TASK_CLASS_COMPACTION, config)
    if route.profile == BLOCKED_PROFILE or route.source == "env" or (route.override_on and not route.used_fallback):
        return route
    stored = stored_task_map(config).get(TASK_CLASS_COMPACTION)
    if stored:
        if is_grok_profile(stored, config):
            return TaskRoute(profile=BLOCKED_PROFILE, task_class=route.task_class, warning=MESSAGE, source="blocked")
        return TaskRoute(
            profile=stored,
            task_class=TASK_CLASS_COMPACTION,
            override_on=True,
            source="map",
        )
    aux_route = resolve_summary_model(config)
    if aux_route.override_on and not aux_route.used_fallback:
        return TaskRoute(
            profile=aux_route.profile,
            task_class=TASK_CLASS_COMPACTION,
            override_on=True,
            source="auxiliary",
        )
    return TaskRoute(
        profile="auxiliary",
        task_class=TASK_CLASS_COMPACTION,
        used_fallback=False,
        source="default",
    )


def resolve_autocomplete_model(config: dict[str, Any] | None = None) -> TaskRoute:
    """Low-latency autocompletion model."""
    route = resolve_for_task(TASK_CLASS_AUTOCOMPLETE, config)
    if route.profile == BLOCKED_PROFILE or route.source == "env" or (route.override_on and not route.used_fallback):
        return route
    stored = stored_task_map(config).get(TASK_CLASS_AUTOCOMPLETE)
    if stored:
        if is_grok_profile(stored, config):
            return TaskRoute(profile=BLOCKED_PROFILE, task_class=route.task_class, warning=MESSAGE, source="blocked")
        return TaskRoute(
            profile=stored,
            task_class=TASK_CLASS_AUTOCOMPLETE,
            override_on=True,
            source="map",
        )
    return TaskRoute(
        profile="autocomplete",
        task_class=TASK_CLASS_AUTOCOMPLETE,
        used_fallback=False,
        source="default",
    )


def load_swarm_config(config_path: str | Path | None = None) -> dict[str, Any]:
    from swarm.core.remotes import load_raw_config

    config = load_raw_config(config_path)[0]
    if not config:
        from swarm.core.llm_environment import openai_compat_default_config

        return openai_compat_default_config()
    return config


def persist_llm_settings(
    *,
    default_llm_profile: str | None = None,
    override_per_task: bool | None = None,
    task_llm_profiles: dict[str, str] | None = None,
    config_path: str | Path | None = None,
) -> tuple[dict[str, Any], Path]:
    """Write default + override map into ``settings`` of swarm_config.json."""
    from swarm.core import config_ownership as ownership
    from swarm.core.remotes import load_raw_config

    if default_llm_profile is not None and ownership.field_is_forced("DEFAULT_LLM"):
        raise ownership.ConfigOwnershipError(
            "DEFAULT_LLM is forced by env (read-only).",
            status=409,
            code="forced_env",
        )

    cfg, path = load_raw_config(config_path)
    settings = cfg.get("settings")
    if not isinstance(settings, dict):
        settings = {}
    settings = dict(settings)
    if default_llm_profile is not None:
        trimmed = default_llm_profile.strip()
        if trimmed:
            settings[SETTINGS_DEFAULT_KEY] = trimmed
        else:
            settings.pop(SETTINGS_DEFAULT_KEY, None)
    if override_per_task is not None:
        settings[SETTINGS_OVERRIDE_KEY] = bool(override_per_task)
    if task_llm_profiles is not None:
        cleaned = stored_task_map({ "settings": {SETTINGS_TASK_MAP_KEY: task_llm_profiles} })
        settings[SETTINGS_TASK_MAP_KEY] = cleaned
    cfg["settings"] = settings
    if "llm" not in cfg or not isinstance(cfg.get("llm"), dict):
        cfg.setdefault("llm", {})
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(cfg, indent=4) + "\n", encoding="utf-8")
    from swarm.core.config_ownership import refresh_app_config

    refresh_app_config(cfg)
    logger.info("Persisted settings.default_llm_profile to %s", path)
    return cfg, path


def _new_catalog_conflicts(
    profile_id: str,
    candidate: dict[str, Any],
    stored_config: dict[str, Any],
) -> list[dict[str, Any]]:
    """Collisions this save would *create*, as opposed to ones already stored.

    The distinction is the whole point of the guard. Refusing every collision
    would make a pre-existing one — two connections sharing an upstream model
    with no prefix, which is what every config looked like before prefixes
    existed — unfixable through the only surface that can fix it: editing one of
    the two connections. That is the same involuntary prohibition as a save gate,
    wearing a different hat.

    So a save that keeps an existing collision is allowed (and loudly reported by
    :func:`catalog_conflicts`), and a save that introduces a new one is not.
    """
    before = {
        (row["catalog_id"], tuple(row["profiles"])) for row in catalog_conflicts(stored_config)
    }
    if not before:
        return connection_policy.find_conflicts(
            profile_id, candidate, iter_llm_profiles(stored_config)
        )
    after_config = dict(stored_config)
    llm = dict(after_config.get("llm") or {})
    llm[profile_id] = candidate
    after_config["llm"] = llm
    new_catalog_ids = {
        row["catalog_id"]
        for row in catalog_conflicts(after_config)
        if (row["catalog_id"], tuple(row["profiles"])) not in before
    }
    if not new_catalog_ids:
        return []
    return [
        row
        for row in connection_policy.find_conflicts(
            profile_id, candidate, iter_llm_profiles(stored_config)
        )
        if new_catalog_ids.intersection(row["catalog_ids"])
    ]


def persist_named_llm_profile(
    *,
    profile_id: str,
    spec: dict[str, Any],
    set_default: bool = False,
    config_path: str | Path | None = None,
) -> tuple[dict[str, Any], Path]:
    """Upsert one named ``llm.<id>`` profile (model + optional base_url). No secrets plaintext."""
    from swarm.core import config_ownership as ownership
    from swarm.core.remotes import load_raw_config

    pid = str(profile_id or "").strip()
    if not pid:
        raise ownership.ConfigOwnershipError(
            "profile id is required.", status=400, code="bad_payload"
        )
    if not isinstance(spec, dict):
        raise ownership.ConfigOwnershipError(
            "profile must be an object.", status=400, code="bad_payload"
        )
    model = str(spec.get("model") or "").strip()
    if not model:
        raise ownership.ConfigOwnershipError(
            "profile model is required.", status=400, code="bad_payload"
        )
    # #1817 — the record is replaced wholesale, so every public field a spec
    # merely *omitted* would be dropped. Carry those forward from the stored row.
    # Three fields are never carried and never should be: `model` and `provider`
    # are required above and `model_type` is derived below, so a stale value
    # there would win over the operator's choice.
    stored_config = load_raw_config(config_path)[0]
    stored = get_profile_dict(pid, stored_config) or {}
    cleaned = public_profile_fields(spec)
    for key in _PUBLIC_PROFILE_KEYS:
        if key in cleaned or key in ("model", "provider", MODEL_TYPE_KEY):
            continue
        if key in stored:
            cleaned[key] = stored[key]
    cleaned["model"] = model
    provider = str(spec.get("provider") or cleaned.get("provider") or "openai").strip()
    cleaned["provider"] = provider or "openai"
    # the model type is part of the profile, not a UI-only badge. Accept
    # the legacy ``type`` spelling and always store the canonical key so a
    # System1 categorizer can never persist as an unmarked chat profile.
    raw_type = spec.get(MODEL_TYPE_KEY)
    if raw_type is None or not str(raw_type).strip():
        for legacy in _LEGACY_MODEL_TYPE_KEYS:
            if str(spec.get(legacy) or "").strip():
                raw_type = spec.get(legacy)
                break
    cleaned[MODEL_TYPE_KEY] = model_type_for_provider(cleaned["provider"], raw_type)
    for legacy in _LEGACY_MODEL_TYPE_KEYS:
        cleaned.pop(legacy, None)
    # #1828 — the credential is a *reference* and the save is non-destructive.
    # Before this, an `api_key: ""` persisted an empty string (erasing the stored
    # reference) and a spec that merely omitted the key dropped it outright,
    # because the profile dict is replaced wholesale. `merge_credential` reads
    # the stored row and carries the reference forward unless the spec actually
    # names a new one. `apply_connection_fields` does the same for the three
    # connection fields, for the same reason: a form whose Advanced disclosure
    # was closed must not switch a connection off by omission.
    cleaned.update(credentials.merge_credential(stored, spec))
    # The last probe verdict is server-written measurement metadata, so it is
    # carried forward rather than dropped (a wholesale replacement would erase
    # it) and never taken from the spec (a client must not be able to assert its
    # own health). What the carry-forward does *not* do is refresh the verdict —
    # the stored fingerprint still describes the previous configuration, which is
    # exactly what makes the read side report the row as stale after an edit.
    from swarm.core.llm_profile_probe import health_fields

    cleaned.update(health_fields(stored))
    # #1817 — two refusals, both about the record being internally or
    # externally contradictory. Neither is a verification gate: this write is
    # about what the operator typed, not about whether the host answered, so a
    # connection that is down right now still saves.
    try:
        cleaned = connection_policy.apply_connection_fields(cleaned, stored, spec)
        connection_policy.validate_allowlist_covers_model(cleaned)
        conflicts = _new_catalog_conflicts(pid, cleaned, stored_config)
    except connection_policy.ConnectionPolicyError as exc:
        raise ownership.ConfigOwnershipError(str(exc), status=400, code=exc.code) from exc
    if conflicts:
        # 409, not 400: nothing about this payload is malformed, it collides
        # with what is already stored. The operator resolves it by giving one of
        # the two connections a different model id prefix.
        detail = "; ".join(
            f"{row['catalog_ids'][0]!r} is already claimed by profile {row['profile']!r}"
            for row in conflicts
        )
        raise ownership.ConfigOwnershipError(
            f"Connection {pid!r} would claim a model id another connection already "
            f"publishes: {detail}. Give one of them a distinct model id prefix.",
            status=409,
            code="model_id_collision",
        )
    ownership.persist_webui_section("llm", upsert={pid: cleaned}, config_path=config_path)
    if set_default:
        return persist_llm_settings(default_llm_profile=pid, config_path=config_path)
    return load_raw_config(config_path)


def persist_probe_verdict(
    *,
    profile_id: str,
    result: dict[str, Any],
    expected_fingerprint: str,
    config_path: str | Path | None = None,
) -> bool:
    """Write one probe's verdict onto the connection record it measured.

    The write is skipped — and ``False`` returned — in every case where storing
    the answer would be worse than losing it:

    * there is no record under that id any more. An operator who removes a
      connection while its check is in flight must not find it back, re-created
      and apparently healthy, when the answer finally arrives. Nothing here can
      recreate a record: the verdict is only ever merged into a dict that is
      already in the file.
    * the record no longer matches ``expected_fingerprint``. The probe read the
      connection at some earlier moment; if the operator has saved since, the
      answer describes a configuration that no longer exists. An id that resolved
      to some *other* profile by model alias fails this comparison too.
    * a newer verdict is already stored. An older result landing late is a
      measurement out of order, and honouring it would move the row's "last
      checked" backwards.

    Nothing here reads the process environment. The credential travels as a
    variable *name* into the fingerprint; the value is not in the record and must
    not be derivable from it.
    """
    from swarm.core.config_ownership import refresh_app_config
    from swarm.core.llm_profile_probe import (
        HEALTH_KEY,
        configuration_fingerprint,
        verdict_from_result,
    )
    from swarm.core.remotes import load_raw_config

    pid = str(profile_id or "").strip()
    if not pid:
        return False
    verdict = verdict_from_result(result, fingerprint=expected_fingerprint)
    # Without a timestamp there is no "last checked", which is the one thing this
    # record exists to say.
    if verdict["checked_at"] <= 0:
        return False

    cfg, path = load_raw_config(config_path)
    stored = get_profile_dict(pid, cfg)
    if not isinstance(stored, dict):
        return False
    if configuration_fingerprint(stored) != expected_fingerprint:
        return False

    previous = stored.get(HEALTH_KEY)
    if isinstance(previous, dict):
        try:
            seen_at = int(previous.get("checked_at") or 0)
        except (TypeError, ValueError):
            seen_at = 0
        if seen_at > verdict["checked_at"]:
            return False

    # Same shape-preserving write as `delete_named_llm_profile`: a legacy profile
    # lives at ``llm.profiles.<id>`` and writing `llm.<id>` instead would publish
    # the same connection twice, with whichever entry `iter_llm_profiles` reached
    # first winning.
    llm = cfg.get("llm")
    llm = dict(llm) if isinstance(llm, dict) else {}
    nested = llm.get(PROFILES_CONTAINER_KEY)
    nested = dict(nested) if isinstance(nested, dict) else None
    if isinstance(llm.get(pid), dict):
        llm[pid] = {**llm[pid], HEALTH_KEY: verdict}
    elif nested is not None and isinstance(nested.get(pid), dict):
        nested[pid] = {**nested[pid], HEALTH_KEY: verdict}
        llm[PROFILES_CONTAINER_KEY] = nested
    else:
        return False
    cfg["llm"] = llm
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(cfg, indent=4) + "\n", encoding="utf-8")
    refresh_app_config(cfg)
    logger.info("Persisted probe verdict for llm.%s", pid)
    return True


def delete_named_llm_profile(
    *,
    profile_id: str,
    config_path: str | Path | None = None,
) -> tuple[str, Path, dict[str, Any]]:
    """Remove the ``llm.<id>`` profile record so nothing dispatches to it again.

    Only the record goes. It holds a *pointer* to an environment secret
    (``api_key`` is a ``${VAR}`` template), never the secret itself, so nothing
    here reads, deletes or rotates a credential.

    ``settings`` is deliberately untouched: a stored ``default_llm_profile`` or
    ``task_llm_profiles`` entry naming this profile is a *dependent*, and the
    caller must surface it rather than let this write leave a dangling id
    behind. Callers that can enumerate dependents must check first (see
    ``llm_profiles_api.profile_dependents``).
    """
    from swarm.core import config_ownership as ownership
    from swarm.core.remotes import load_raw_config

    pid = str(profile_id or "").strip()
    if not pid:
        raise ownership.ConfigOwnershipError(
            "profile id is required.", status=400, code="bad_payload"
        )
    cfg, path = load_raw_config(config_path)
    llm = cfg.get("llm")
    llm = dict(llm) if isinstance(llm, dict) else {}
    nested = llm.get(PROFILES_CONTAINER_KEY)
    nested = dict(nested) if isinstance(nested, dict) else None
    # The catalog (``iter_llm_profiles``) only lists dict entries, so only those
    # are records: a stray scalar under ``llm`` is not a profile to delete.
    flat_present = isinstance(llm.get(profile_id), dict)
    nested_present = nested is not None and isinstance(nested.get(profile_id), dict)
    if profile_id == PROFILES_CONTAINER_KEY:
        # Deleting this name would take the whole nested map with it. Refused
        # rather than guessed at: the cost of being wrong here is every legacy
        # profile at once.
        raise ownership.ConfigOwnershipError(
            f"{PROFILES_CONTAINER_KEY!r} is the nested profile container, not a profile.",
            status=400,
            code="reserved_key",
        )
    if not flat_present and not nested_present:
        raise ownership.ConfigOwnershipError(
            f"LLM profile {profile_id!r} is not configured.",
            status=404,
            code="unknown_profile",
        )
    if flat_present:
        llm.pop(profile_id, None)
    if nested_present and nested is not None:
        nested.pop(profile_id, None)
        if nested:
            llm[PROFILES_CONTAINER_KEY] = nested
        else:
            llm.pop(PROFILES_CONTAINER_KEY, None)
    cfg["llm"] = llm
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(cfg, indent=4) + "\n", encoding="utf-8")
    from swarm.core.config_ownership import refresh_app_config

    refresh_app_config(cfg)
    logger.info("Deleted llm.%s from %s", pid, path)
    return pid, path, cfg


def _template_env_value(value: str) -> str | None:
    """Resolve ``${VAR}`` / ``${VAR:-fallback}`` env templates to a concrete value."""
    text = value.strip()
    if not (text.startswith("${") and text.endswith("}")):
        return None
    expr = text[2:-1]
    default = None
    if ":-" in expr:
        var, default = expr.split(":-", 1)
    else:
        var = expr
    var = var.strip()
    if not var or not var.replace("_", "").isalnum():
        return None
    resolved = os.environ.get(var)
    if resolved is None or resolved == "":
        return (default or "").strip() or None
    return resolved


def profile_is_usable(profile: dict[str, Any] | None) -> bool:
    """REQ-853: does a profile entry resolve to a usable LLM endpoint?

    A profile is usable when it carries a concrete ``model`` (a template that
    resolves, or a literal id) **and** an api key source — either an api_key
    literal/env-template or a custom ``base_url`` that owns its own auth
    (e.g. a local LiteLLM gateway). No secret values are read into the payload
    path; only presence/absence is inspected.
    """
    if not isinstance(profile, dict):
        return False

    # #1817 — a connection the operator switched off resolves to nothing at
    # request time, so reporting it as "ready" would light the REQ-853 tip for
    # an endpoint no turn will reach. Off is a decision, and it reads here
    # exactly as it does everywhere else: not usable, for a stated reason.
    if not connection_policy.connection_enabled(profile):
        return False

    model = profile.get("model")
    if isinstance(model, str) and model.strip():
        if model.strip().startswith("${"):
            if _template_env_value(model) is None:
                return False
        # literal model id: usable
    else:
        return False

    for key in ("api_key", "apikey", "key"):
        value = profile.get(key)
        if isinstance(value, str) and value.strip():
            if value.strip().startswith("${"):
                return _template_env_value(value) is not None
            return True
    if profile.get("base_url"):
        base_url = profile.get("base_url")
        if isinstance(base_url, str) and base_url.strip():
            if base_url.strip().startswith("${"):
                return _template_env_value(base_url) is not None
            return True
    return False


def default_llm_ready(config: dict[str, Any] | None = None) -> bool:
    """REQ-853: is the effective default profile usable right now?

    Mirrors the runtime fallback (``get_profile_dict`` → literal model id),
    so the UI tip fires exactly when a turn would fail to resolve a usable
    endpoint. Unknown ids stay "ready" — the failure mode there is a
    different, resolver-level error that the turn surfaces honestly.
    """
    config = config if config is not None else load_swarm_config()
    default, _warnings = effective_default_profile(config)
    if default == BLOCKED_PROFILE:
        return False
    profile = get_profile_dict(default, config)
    if profile is None:
        return True
    return profile_is_usable(profile)


def settings_public_payload(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """SPA / API payload. Auto-picks fill unsaved defaults. No secrets."""
    from swarm.core import config_ownership as ownership

    config = config if config is not None else load_swarm_config()
    catalog, cli_lists, list_source, discover_warnings = discover_and_collect(config)
    auto = effective_auto_picks(config, catalog=catalog)
    default, warnings = effective_default_profile(config, catalog=catalog)
    warnings = list(discover_warnings) + list(warnings)
    stored_default = stored_default_profile(config)
    override = override_per_task_enabled(config)
    stored_map = stored_task_map(config)
    task_map = {}
    for cls in TASK_CLASSES:
        if cls in stored_map:
            task_map[cls] = stored_map[cls]
        elif cls in auto.picks:
            task_map[cls] = auto.picks[cls]
        elif cls == TASK_CLASS_TINY:
            task_map[cls] = "tiny"
        elif cls == TASK_CLASS_COMPACTION:
            task_map[cls] = "auxiliary"
        elif cls == TASK_CLASS_AUTOCOMPLETE:
            task_map[cls] = "autocomplete"
        else:
            task_map[cls] = default
    missing: list[str] = []
    # #1817 — "not in the pickable catalog" is no longer evidence of "gone". A
    # connection the operator switched off is absent from the catalog on purpose
    # and still exists, so this sweep asks the one resolver what each stored
    # name actually means instead of inferring it from catalog membership.
    unavailable: dict[str, str] = {}
    known_ids = {entry.id for entry in catalog}
    for name in (stored_default, *stored_map.values()):
        if not name or name in unavailable or name in missing:
            continue
        _target, reason = resolve_binding(name, config, known_ids)
        if reason == BINDING_MISSING:
            missing.append(name)
        elif reason:
            unavailable[name] = reason
    for row in catalog_conflicts(config):
        warning = (
            f"Model id {row['catalog_id']!r} is claimed by more than one "
            f"connection ({', '.join(row['profiles'])}); only the first is "
            "offered. Give one of them a distinct model id prefix."
        )
        if warning not in warnings:
            warnings.append(warning)
    for name, reason in unavailable.items():
        warning = _binding_warning(name, reason, default)
        if warning not in warnings:
            warnings.append(warning)
    routes = {
        cls: resolve_for_task(cls, config, catalog=catalog).public_dict()
        for cls in TASK_CLASSES
    }
    return {
        "object": "llm_profiles",
        # #1817 — `profiles` is the *pickable* set and stays exactly that. The
        # switched-off connections go beside it under their own key rather than
        # being appended here, and that is not cosmetic. Every consumer of this
        # list is a picker somewhere (Default, the per-task map, the composer, the
        # agent editor), so appending an unavailable row means every one of them
        # has to learn a new filter — and the one that forgets does not fail, it
        # quietly offers a connection nothing dispatches to. A separate key makes
        # "not pickable" structural instead of a rule each surface has to
        # remember, and the settings pane is the only surface that reads it.
        "profiles": [entry.public_dict() for entry in catalog],
        # #1817 — still listed, still editable, still deletable. Rows carry
        # `enabled` and `unavailable_reason` so the pane can say *why* rather than
        # merely listing them, and both halves come from the same row constructor
        # so they cannot disagree about a connection's own model or credential.
        "disabled_profiles": [
            entry.public_dict() for entry in disabled_connections(config)
        ],
        # #1833 — same contract, per model instead of per connection. Kept out of
        # `profiles` for exactly the reason above, and published rather than
        # write-only so the settings pane can say which models this operator
        # withdrew and offer to put them back.
        "hidden_models": [entry.public_dict() for entry in withdrawn_models(config)],
        "default_llm_profile": default,
        "default_is_auto": stored_default is None,
        "override_per_task": override,
        "task_llm_profiles": task_map,
        "auto_picks": {
            **auto.picks,
            "default": auto.default,
        },
        "aliases_used": auto.aliases_used,
        "warnings": llm_list_models.sanitize_ui_warnings(
            warnings + ([f"Missing profile {mid!r}." for mid in missing] if missing else [])
        ),
        "default_llm_ready": default_llm_ready(config),
        "routes": routes,
        "task_classes": list(TASK_CLASSES),
        # so the SPA renders the type axis from the backend's registry
        # instead of hardcoding a list it can drift from.
        "model_types": list(MODEL_TYPES),
        "list_models_source": list_source,
        "cli_model_lists": cli_lists,
        "force_env": ownership.force_env_enabled(),
        "provenance": {
            "default_llm_profile": ownership.default_llm_provenance(config),
        },
    }
