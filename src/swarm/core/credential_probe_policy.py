"""Guardrail against server secret exfiltration via unsaved URL probes.

When an HTTP client asks the server to probe a caller-supplied ``base_url`` and
simultaneously names an environment variable (``api_key_env``), blindly reading
``os.environ[api_key_env]`` and sending it as ``Authorization: Bearer`` lets the
caller exfiltrate server secrets such as ``DJANGO_SECRET_KEY``, ``DATABASE_URL``,
or ``SWARM_API_KEY``.
"""

from __future__ import annotations

import re

#: Exact names never eligible for outbound unsaved probe auth.
_FORBIDDEN_EXACT = frozenset(
    {
        "SECRET_KEY",
        "SWARM_API_KEY",
        "SWARM_AUTH_TOKEN",
        "DATABASE_URL",
        "REDIS_URL",
        "CELERY_BROKER_URL",
        "CELERY_RESULT_BACKEND",
        "SESSION_COOKIE_NAME",
        "CSRF_TRUSTED_ORIGINS",
    }
)

#: Infrastructure / framework prefixes that are never outbound LLM/remote keys.
_FORBIDDEN_PREFIXES = (
    "DJANGO_",
    "SWARM_OAUTH_",
    "SWARM_SESSION_",
    "SWARM_SECRET_",
    "SWARM_AUTH_",
    "SWARM_ADMIN_",
    "DATABASE_",
    "POSTGRES_",
    "PG",
    "REDIS_",
    "CELERY_",
    "AWS_",
    "GCP_",
    "GOOGLE_APPLICATION_",
    "AZURE_",
    "GITHUB_",
    "GH_",
    "GITLAB_",
    "SSH_",
    "SOCIAL_AUTH_",
    "OAUTH_",
    "SESSION_",
    "CSRF_",
    "ADMIN_",
    "SSL_",
    "TLS_",
)

_FORBIDDEN_SUFFIXES = (
    "_PASSWORD",
    "_PASSWD",
    "_PRIVATE_KEY",
    "_COOKIE",
    "_SECRET",
    "_SECRET_KEY",
    "_DATABASE_URL",
    "_DSN",
)

_VALID_ENV_NAME = re.compile(r"^[A-Z_][A-Z0-9_]*$")


def is_forbidden_probe_env_name(env_name: str) -> bool:
    """True when *env_name* identifies a server/infra secret unsuitable for probing."""
    name = (env_name or "").strip().upper()
    if not name:
        return False
    if name in _FORBIDDEN_EXACT:
        return True
    if any(name.startswith(prefix) for prefix in _FORBIDDEN_PREFIXES):
        return True
    return any(name.endswith(suffix) for suffix in _FORBIDDEN_SUFFIXES)


def validate_probe_env_name(
    env_name: str | None,
    *,
    allowed_saved_envs: set[str] | frozenset[str] | None = None,
) -> tuple[bool, str]:
    """Validate an environment variable name before reading it for an HTTP probe.

    Returns ``(True, "")`` if permitted, or ``(False, reason)`` if refused.
    When *allowed_saved_envs* contains the exact uppercase env name (bound to a
    saved record whose ``base_url`` matches), it is permitted even if its name
    resembles a sensitive suffix such as ``_COOKIE``.
    """
    raw = (env_name or "").strip()
    if not raw:
        return True, ""
    upper = raw.upper()
    if allowed_saved_envs and upper in {e.strip().upper() for e in allowed_saved_envs if e}:
        return True, ""
    if not _VALID_ENV_NAME.match(upper):
        return False, "Environment variable name is not valid."
    if is_forbidden_probe_env_name(upper):
        return (
            False,
            f"Environment variable '{upper}' cannot be sent to an unsaved probe URL.",
        )
    return True, ""
