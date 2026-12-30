"""OpenAI-compatible chat providers (LiteLLM gateway, Groq, Mistral, …).

adds the *model type* axis alongside the vendor axis. ``provider`` says
who serves a model; ``model_type`` says what the model emits. A System1
categorizer answers a gate question (allow / deny) instead of chat tokens, so
it is a first-class type here — never a "hidden OpenAI-compat base URL hack" —
and it is deliberately **absent** from :data:`OPENAI_CHAT_PROVIDERS` so chat
resolution can never select one.

The vendor *rows* live in :mod:`swarm.core.provider_vendors` — the single
catalogue the SPA also reads via ``GET /v1/providers/catalog/``. Everything here
is derived from it, so naming a vendor means editing one list.
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from typing import Any
from urllib.parse import urlsplit

from swarm.core import provider_vendors as vendors

#: Vendors that can speak Chat Completions through the OpenAI SDK plus a
#: ``base_url``. **Derived from the vendor catalogue**, so a vendor row is the
#: only place a chat provider is named — this used to be a hand-maintained
#: frozenset that disagreed with every other vendor list in the tree.
OPENAI_CHAT_PROVIDERS = frozenset(vendors.chat_provider_keys())

#: Model types. ``chat`` emits tokens; ``categorizer`` answers a gate.
MODEL_TYPE_CHAT = vendors.MODEL_TYPE_CHAT
MODEL_TYPE_CATEGORIZER = vendors.MODEL_TYPE_CATEGORIZER
MODEL_TYPES: tuple[str, ...] = vendors.MODEL_TYPES

#: Vendors that only ever serve categorizer models. Registering one of these
#: as a profile's provider implies ``model_type: categorizer`` even when the
#: stored profile omits the key. Derived, for the same reason as above.
CATEGORIZER_PROVIDERS = frozenset(vendors.categorizer_only_keys())

_MODEL_TYPE_ALIASES = {
    "system1": MODEL_TYPE_CATEGORIZER,
    "system-1": MODEL_TYPE_CATEGORIZER,
    "system_1": MODEL_TYPE_CATEGORIZER,
    "categoriser": MODEL_TYPE_CATEGORIZER,
    "classifier": MODEL_TYPE_CATEGORIZER,
    "classify": MODEL_TYPE_CATEGORIZER,
    "gate": MODEL_TYPE_CATEGORIZER,
    "gating": MODEL_TYPE_CATEGORIZER,
    "filter": MODEL_TYPE_CATEGORIZER,
    "text": MODEL_TYPE_CHAT,
    "llm": MODEL_TYPE_CHAT,
}


def normalize_chat_provider(provider: str | None) -> str:
    """Strip / lower / alias a profile provider string (``litellm`` stays ``litellm``).

    Alias resolution is the vendor catalogue's ``routing_aliases``, not a list
    here. ``litellm/openai`` and ``lite-llm`` are both how a stored profile
    spells the same vendor, and a second table is how those two drifted.
    """
    key = (provider or "openai").strip().lower()
    for sep in ("/", ":", "|"):
        if sep in key:
            key = key.split(sep, 1)[0].strip()
    return vendors.normalize_vendor(key)


# Shared OpenAI-compat engine defaults, derived from the vendor catalogue. Only
# vendors that declare a ``default_base_url`` appear — a vendor with no public
# endpoint of its own must not inherit one. Env *names* only, never secrets: the
# System1 row keeps `${VAR}` placeholders so no credential can land in
# swarm_config.json from this module.
PROVIDER_DEFAULTS: dict[str, dict[str, str]] = {
    spec.key: {
        "base_url": spec.default_base_url,
        **({"base_url_env": spec.base_url_env} if spec.base_url_env else {}),
        "api_key_env": spec.api_key_env_hint,
    }
    for spec in vendors.VENDORS
    if spec.engine_defaults
}


def normalize_model_type(value: object) -> str:
    """Normalize a stored/typed model type to one of :data:`MODEL_TYPES`.

    Unknown or missing values collapse to ``chat`` so an unrecognised key can
    never silently exclude a model from every chat surface.
    """
    key = str(value or "").strip().lower()
    if not key:
        return MODEL_TYPE_CHAT
    key = _MODEL_TYPE_ALIASES.get(key, key)
    return key if key in MODEL_TYPES else MODEL_TYPE_CHAT


def is_categorizer_model_type(value: object) -> bool:
    """True for System1-style categorizer / gate models."""
    return normalize_model_type(value) == MODEL_TYPE_CATEGORIZER


def is_categorizer_provider(provider: str | None) -> bool:
    """True when this vendor only serves categorizer models."""
    return normalize_chat_provider(provider) in CATEGORIZER_PROVIDERS


def model_type_for_provider(
    provider: str | None,
    model_type: object | None = None,
) -> str:
    """Resolve a profile's model type: an explicit type wins over the vendor."""
    if model_type is not None and str(model_type).strip():
        return normalize_model_type(model_type)
    if is_categorizer_provider(provider):
        return MODEL_TYPE_CATEGORIZER
    return MODEL_TYPE_CHAT


def is_openai_chat_provider(provider: str | None) -> bool:
    """True when Chat Completions can be spoken via the OpenAI SDK + base_url."""
    return normalize_chat_provider(provider) in OPENAI_CHAT_PROVIDERS


def is_privategpt_provider(provider: str | None) -> bool:
    """True when the provider resolves to PrivateGPT."""
    return vendors.normalize_vendor(provider) == "privategpt"


def openai_sdk_provider(provider: str | None) -> str:
    """Return the cache family, distinguishing the generic SDK header policy."""
    normalized = normalize_chat_provider(provider)
    if normalized == "openai_compat":
        return normalized
    return "openai" if is_openai_chat_provider(normalized) else normalized


def provider_owns_endpoint(provider: str | None) -> bool:
    """True when this provider has its own URL and key, not the LiteLLM gateway.

    Gateway env (``LITELLM_BASE_URL`` / ``OPENAI_API_KEY`` / ``LITELLM_MODEL``)
    must not redirect these profiles. An explicit ``base_url`` on the profile
    still wins inside :func:`apply_provider_defaults`.
    """
    return normalize_chat_provider(provider) in PROVIDER_DEFAULTS


def apply_provider_defaults(profile: dict | None) -> dict:
    """Fill omitted fields without changing an explicitly configured connection.

    A vendor's default credential belongs only to its default endpoint. Custom
    endpoints must provide their own key or an explicit environment reference.
    Blank/null fields stay invalid rather than silently selecting defaults.
    """
    out = dict(profile or {})
    provider = normalize_chat_provider(out.get("provider"))
    spec = vendors.vendor(provider)
    if spec is not None and spec.group == vendors.GROUP_LOCAL and spec.openai_chat and not spec.needs_key:
        # A keyless local preset needs a nonsecret SDK value. Only its default
        # endpoint or an explicit key reference may use the preset's real key.
        placeholder = provider if provider == "ollama" else "local-no-key"
        hint_env = spec.api_key_env_hint
        base = out.get("base_url", spec.default_base_url)
        same_endpoint = (
            isinstance(base, str)
            and bool(spec.default_base_url)
            and base.rstrip("/") == spec.default_base_url.rstrip("/")
        )
        if "api_key" not in out:
            out["api_key"] = (os.getenv(hint_env) if hint_env and same_endpoint else None) or placeholder
        elif hint_env and out["api_key"] == f"${{{hint_env}}}":
            out["api_key"] = os.getenv(hint_env) or placeholder
    defaults = PROVIDER_DEFAULTS.get(provider)
    if not defaults:
        return out

    base_env = defaults.get("base_url_env") or ""
    default_base = defaults.get("base_url") or ""
    if base_env and default_base == f"${{{base_env}}}":
        default_base = (os.getenv(base_env) or "").strip() or default_base

    if "base_url" not in out:
        out["base_url"] = default_base
    elif (
        base_env
        and isinstance(out["base_url"], str)
        and out["base_url"].strip() == f"${{{base_env}}}"
    ):
        out["base_url"] = (os.getenv(base_env) or "").strip() or out["base_url"]

    base = out.get("base_url")
    same_connection = (
        isinstance(base, str)
        and bool(base.strip())
        and base.rstrip("/") == default_base.rstrip("/")
    )
    env_name = defaults.get("api_key_env") or ""
    key = out.get("api_key")
    explicit_reference = (
        isinstance(key, str) and key.strip() == f"${{{env_name}}}"
    )
    if env_name and (explicit_reference or ("api_key" not in out and same_connection)):
        out["api_key"] = os.getenv(env_name) or f"${{{env_name}}}"
    return out


def openai_compat_client_kwargs(base_url: str, api_key: str) -> dict[str, Any]:
    """Keep OpenAI account headers off an independent compatible connection."""
    from openai import Omit

    from swarm.core.llm_environment import is_valid_bearer_key

    if not is_valid_bearer_key(api_key):
        raise ValueError("The OpenAI-compatible API key must use visible ASCII without whitespace.")
    return {
        "base_url": base_url,
        "api_key": api_key,
        "default_headers": {"OpenAI-Organization": Omit(), "OpenAI-Project": Omit()},
    }


def profile_client_kwargs(profile: dict | None) -> dict[str, Any]:
    """Explicit SDK connection kwargs, with no ambient credential inheritance.

    Resolve the named profile first. Missing endpoint/key references must fail
    here rather than being omitted and silently filled by the OpenAI SDK. A
    keyless service can be configured with an explicit nonsecret dummy key.
    """
    data = dict(profile or {})
    from swarm.core.grok_route_policy import refuse_grok_api_route
    refuse_grok_api_route(data.get("provider"), data.get("model"), data.get("base_url"))
    provider = normalize_chat_provider(data.get("provider"))
    if not is_openai_chat_provider(provider):
        raise ValueError(f"Unsupported OpenAI-compatible provider: {provider}")
    base = data.get("base_url")
    key = data.get("api_key")
    missing = [
        name
        for name, value in (("base_url", base), ("api_key", key))
        if not isinstance(value, str) or not value.strip() or "${" in value
    ]
    if missing:
        raise ValueError(
            f"LLM profile ({provider}) needs explicit " + ", ".join(missing)
            + "; another provider's environment is not a fallback."
        )
    if provider == "openai_compat":
        from swarm.core.llm_environment import is_valid_compat_base_url

        if not is_valid_compat_base_url(base):
            raise ValueError("The OpenAI-compatible base_url must be an HTTP(S) URL without user information.")
        return openai_compat_client_kwargs(base, key)

    parsed = urlsplit(base)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError("LLM profile base_url must be an HTTP(S) API base URL.")
    return {"base_url": base, "api_key": key}


def privategpt_client_kwargs(profile: Mapping[str, Any]) -> dict[str, Any]:
    """Extract validated PrivateGPT connection kwargs from a profile mapping.

    Validates ``base_url`` as an HTTP(S) URL without userinfo and allows an
    empty ``api_key`` (PrivateGPT servers may run unauthenticated locally).
    """
    from swarm.core.llm_environment import is_valid_bearer_key, is_valid_compat_base_url

    data = dict(profile or {})
    raw_base = data.get("base_url")
    base_url = str(raw_base).strip() if isinstance(raw_base, str) else ""
    if not base_url or "${" in base_url or not is_valid_compat_base_url(base_url):
        raise ValueError("PrivateGPT base_url must be an HTTP(S) URL without user information.")

    raw_key = data.get("api_key")
    api_key = str(raw_key).strip() if isinstance(raw_key, str) else ""
    if "${" in api_key:
        api_key = ""
    if api_key and not is_valid_bearer_key(api_key):
        raise ValueError("PrivateGPT api_key must use visible ASCII without whitespace.")

    raw_model = data.get("model")
    model = str(raw_model).strip() if isinstance(raw_model, str) else ""
    model = model or "auto"

    raw_collection = data.get("collection")
    collection = str(raw_collection).strip() if isinstance(raw_collection, str) else ""

    return {
        "base_url": base_url,
        "api_key": api_key,
        "model": model,
        "collection": collection or None,
    }
