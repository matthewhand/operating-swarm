"""One connection family for environment-only OpenAI-compatible clients.

The generic namespace is application configuration, not an OpenAI SDK feature.
Selecting it must never borrow a credential or model from another provider.
Named profiles are resolved separately by ``config_loader``.
"""

from __future__ import annotations

import os
from urllib.parse import urlsplit

OPENAI_COMPAT_ENV_VARS = (
    "OPENAI_COMPAT_MODEL",
    "OPENAI_COMPAT_API_BASE",
    "OPENAI_COMPAT_API_KEY",
)


class InvalidOpenAICompatEnvironment(ValueError):
    """The selected environment-only connection cannot be used."""


def is_valid_bearer_key(value: str) -> bool:
    """A bearer value must fit in one ASCII HTTP header without whitespace."""
    return bool(value) and all("!" <= char <= "~" for char in value)


def is_valid_compat_base_url(value: str) -> bool:
    """Require an SDK-compatible HTTP(S) endpoint without URL credentials."""
    import httpx

    try:
        endpoint = urlsplit(value)
        if (
            endpoint.scheme not in ("http", "https")
            or not endpoint.hostname
            or endpoint.port == 0
            or endpoint.username is not None
            or endpoint.password is not None
        ):
            return False
        httpx.URL(value)
    except (ValueError, httpx.InvalidURL):
        return False
    return True


def openai_compat_env_configured() -> bool:
    """A partial or blank namespace is configured, but not necessarily valid."""
    return any(name in os.environ for name in OPENAI_COMPAT_ENV_VARS)


def openai_compat_env_profile(*, validate: bool = False) -> dict[str, str]:
    """Read the generic tuple without consulting any other provider's env."""
    profile = {
        "provider": "openai_compat",
        "model": os.environ.get("OPENAI_COMPAT_MODEL", "").strip(),
        "base_url": os.environ.get("OPENAI_COMPAT_API_BASE", "").strip(),
        "api_key": os.environ.get("OPENAI_COMPAT_API_KEY", "").strip(),
    }
    if validate:
        missing = [
            env
            for field, env in zip(("model", "base_url", "api_key"), OPENAI_COMPAT_ENV_VARS, strict=True)
            if not profile[field] or "${" in profile[field]
        ]
        if missing:
            raise InvalidOpenAICompatEnvironment(
                "Incomplete OpenAI-compatible connection. Set "
                + ", ".join(missing)
                + "; OPENAI_* credentials are never used for this connection."
            )
        if not is_valid_bearer_key(profile["api_key"]):
            raise InvalidOpenAICompatEnvironment(
                "OPENAI_COMPAT_API_KEY must use visible ASCII without whitespace."
            )
        if not is_valid_compat_base_url(profile["base_url"]):
            raise InvalidOpenAICompatEnvironment(
                "OPENAI_COMPAT_API_BASE must be an HTTP(S) API base URL without user information."
            )
    return profile


def openai_compat_default_config() -> dict:
    """An in-memory default for env-only startup, never a persisted secret."""
    if not openai_compat_env_configured():
        return {}
    return {
        "llm": {"default": {
            "provider": "openai_compat",
            "model": "${OPENAI_COMPAT_MODEL}",
            "base_url": "${OPENAI_COMPAT_API_BASE}",
            "api_key": "${OPENAI_COMPAT_API_KEY}",
        }},
        "settings": {"default_llm_profile": "default"},
        "mcpServers": {},
    }
