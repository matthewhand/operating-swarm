"""honest sandbox display resolution for the computer pane.

No remaining sandbox provider (``none``, ``bare_metal``) exposes a remote
preview, so the resolver always returns an honest empty state:

- provider ``none`` (or a persisted provider this build no longer offers)
  → ``no_sandbox_configured``;
- any other provider → ``no_preview_available``.

The payload shape (``display``, ``available``, ``sandbox``, ``reason``) is kept
so existing clients keep rendering their empty state. Resolution never
raises and never fabricates a screenshot.
"""

from __future__ import annotations

import logging
from typing import Any

from .disabled_sandbox import unavailable_provider_status

logger = logging.getLogger(__name__)

NO_SANDBOX_CONFIGURED = "no_sandbox_configured"
NO_PREVIEW_AVAILABLE = "no_preview_available"
UNAVAILABLE_PROVIDER = "sandbox_provider_unavailable"

_KNOWN_PROVIDERS = ("none", "bare_metal")


def _provider_from_config(config: dict[str, Any]) -> str:
    settings = config.get("settings") if isinstance(config.get("settings"), dict) else {}
    block = settings.get("sandbox") if isinstance(settings.get("sandbox"), dict) else {}
    provider = str(block.get("provider") or block.get("backend_type") or block.get("backend") or "none").strip().lower()
    if provider in ("", "none"):
        # REQ-860 honesty: an absent block is the disabled default.
        return "none"
    if unavailable_provider_status(provider):
        return provider
    if provider not in _KNOWN_PROVIDERS:
        # A retired provider reads as the disabled default.
        return "none"
    return provider


def resolve_sandbox_display(
    config: dict[str, Any] | None = None,
    *,
    manager: Any = None,
) -> dict[str, Any]:
    """Resolve the honest (always empty) display payload for the sandbox.

    ``manager`` is accepted for call compatibility and ignored: no backend
    can supply a preview any more.
    """
    del manager
    config = config or {}
    try:
        provider = _provider_from_config(config)
    except Exception as exc:  # pragma: no cover — malformed config
        logger.debug("sandbox provider lookup failed: %s", exc)
        provider = "none"
    blocked = unavailable_provider_status(provider)
    if blocked:
        return {"provider": provider, "display": None, "available": False, "sandbox": None,
                "reason": UNAVAILABLE_PROVIDER,
                "probe": {"ok": False, "classification": UNAVAILABLE_PROVIDER,
                          "detail": blocked["detail"], "operator_hint": blocked["operator_hint"]}}
    return {
        "provider": provider,
        "display": None,
        "available": False,
        "sandbox": None,
        "reason": NO_SANDBOX_CONFIGURED if provider == "none" else NO_PREVIEW_AVAILABLE,
    }
