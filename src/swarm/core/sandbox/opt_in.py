"""per-agent sandbox opt-in: param validation + resolution.

An agent may carry a ``sandbox`` param (persisted on the custom seat,
forwarded through ``set_params``) that overrides the *global* settings
provider for that agent alone:

- ``{"provider": "bare_metal", ...}`` opts the agent into sandbox tools even
  when the global provider is ``none``;
- ``{"provider": "none"}`` opts the agent *out* even when the global
  provider would attach tools;
- absent params fall back to the global settings unchanged;
- a stored param naming a provider this build no longer offers (a retired
  provider) resolves to ``none`` for that agent — never to host execution and
  never to the global provider.

Validation is deliberately strict — the param arrives from user-editable
surfaces, so the provider allow-list mirrors the settings surface (REQ-860).
"""

from __future__ import annotations

import logging
from typing import Any

logger = logging.getLogger(__name__)

ALLOWED_PROVIDERS = ("none", "bare_metal")

_ALLOWED_PARAM_KEYS = (
    "provider",
    "timeout_seconds",
    "work_dir",
)


def normalize_sandbox_param(raw: Any) -> dict[str, Any]:
    """Validate a per-agent ``sandbox`` param; raise ``ValueError`` on abuse.

    Returns a clean dict containing only the recognized keys. ``provider``
    must be in the allow-list.
    """
    if not isinstance(raw, dict):
        raise ValueError("sandbox param must be an object like {'provider': 'bare_metal'}")
    provider = str(raw.get("provider") or "").strip().lower()
    if provider not in ALLOWED_PROVIDERS:
        raise ValueError(
            f"sandbox provider must be one of {', '.join(ALLOWED_PROVIDERS)}"
        )
    out: dict[str, Any] = {"provider": provider}

    if "timeout_seconds" in raw and raw["timeout_seconds"] is not None:
        try:
            out["timeout_seconds"] = max(0, int(raw["timeout_seconds"]))
        except (TypeError, ValueError) as exc:
            raise ValueError("sandbox timeout_seconds must be an integer") from exc

    work_dir = raw.get("work_dir")
    if work_dir is not None and str(work_dir).strip():
        out["work_dir"] = str(work_dir).strip()

    return {k: v for k, v in out.items() if k in _ALLOWED_PARAM_KEYS}


def effective_sandbox_config(
    settings_config: dict[str, Any] | None,
    params: dict[str, Any] | None,
) -> dict[str, Any] | None:
    """Resolve the sandbox block ``make_agent`` should honour.

    The per-agent param wins when present and valid. A param that names a
    provider outside the allow-list (for example one persisted before that
    provider was retired) disables sandbox tools for this agent: it resolves
    to ``none``, never to the global provider. A malformed explicit param
    disables execution rather than silently inheriting host execution.
    Returns ``None`` when the resolved provider is ``none``.
    """
    settings = settings_config or {}
    settings_cfg = settings.get("settings") if isinstance(settings.get("settings"), dict) else {}
    block = settings_cfg.get("sandbox") if isinstance(settings_cfg.get("sandbox"), dict) else {}

    param_raw = (params or {}).get("sandbox")
    if param_raw is not None:
        if isinstance(param_raw, dict):
            named = str(param_raw.get("provider") or "").strip().lower()
            if named and named not in ALLOWED_PROVIDERS:
                logger.warning(
                    "Per-agent sandbox provider %r is not available; sandbox tools disabled for this agent",
                    named,
                )
                return None
        try:
            param = normalize_sandbox_param(param_raw)
        except ValueError as exc:
            logger.warning("Invalid per-agent sandbox param; execution tools disabled: %s", exc)
            return None
        else:
            merged = dict(block)
            merged.update(param)
            return merged if str(merged.get("provider") or "none") != "none" else None

    provider = str(block.get("provider") or "none").strip().lower()
    if provider not in ALLOWED_PROVIDERS or provider == "none":
        return None
    return dict(block)
