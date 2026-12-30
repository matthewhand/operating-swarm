"""REST surface for the Sandboxes settings section (REQ-860).

GET   /v1/settings/sandbox/       current sandbox settings
PUT   /v1/settings/sandbox/       persist provider selection + options
POST  /v1/settings/sandbox/test   provider probe (honest result, nothing persisted)

Providers: ``none`` (default — no execution tools) | ``bare_metal`` (direct
host execution, requires ``confirm_dangerous``). Persisted under
``settings.sandbox`` in swarm_config.json.

A persisted provider this build no longer offers is reported as ``none``
(and rewritten to ``none`` on the next save), never as host execution.
"""

from __future__ import annotations

import logging
import os
import time
from typing import Any

from drf_spectacular.utils import extend_schema
from rest_framework import status
from rest_framework.response import Response
from rest_framework.views import APIView

from swarm.auth import api_permission_classes
from swarm.core.sandbox.opt_in import ALLOWED_PROVIDERS
from swarm.core.sandbox.disabled_sandbox import unavailable_provider_status
from swarm.middleware import is_shared_preview_user

logger = logging.getLogger(__name__)

SANDBOX_SETTINGS_KEY = "sandbox"
DANGEROUS_PROVIDERS = frozenset({"bare_metal"})

PROVIDER_DESCRIPTIONS: dict[str, str] = {
    "none": "No sandbox tools attached to agents (default).",
    "bare_metal": (
        "Execute directly on this host with swarm's privileges. "
        "No isolation. DANGEROUS — only for trusted, single-operator hosts."
    ),
}

_RETIRED_OPTION_KEYS = ("auto_stop_interval", "sync_workspace")


def _loaded_config() -> dict[str, Any]:
    """Live swarm config (file-backed, ADR-002)."""
    from swarm.core.remotes import load_raw_config

    return load_raw_config()[0]


def sandbox_settings_block(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Normalized ``settings.sandbox`` block from the loaded app config."""
    cfg = config if isinstance(config, dict) else _loaded_config()
    settings = cfg.get("settings") if isinstance(cfg.get("settings"), dict) else {}
    raw = settings.get(SANDBOX_SETTINGS_KEY) if isinstance(settings.get(SANDBOX_SETTINGS_KEY), dict) else {}
    provider = str(raw.get("provider") or raw.get("backend_type") or raw.get("backend") or "none").strip().lower()
    unavailable = unavailable_provider_status(provider)
    if provider not in ALLOWED_PROVIDERS:
        provider = "none"
    tools_on = provider != "none" and bool(raw.get("enable_sandbox_tools", True))
    inherit_default = provider == "bare_metal"
    return {
        "provider": provider,
        "enable_sandbox_tools": tools_on,
        "timeout_seconds": int(raw.get("timeout_seconds") or 30),
        "dangerous_confirmed": provider in DANGEROUS_PROVIDERS and raw.get("dangerous_confirmed") is True,
        "inherit_env": bool(raw.get("inherit_env", inherit_default)),
        **({"unavailable_provider": unavailable} if unavailable else {}),
    }


def persist_sandbox_settings(
    *,
    provider: str | None = None,
    enable_sandbox_tools: bool | None = None,
    timeout_seconds: int | None = None,
    confirm_dangerous: bool = False,
    inherit_env: bool | None = None,
    config_path: str | None = None,
) -> tuple[dict[str, Any], Any]:
    """Validate + persist the sandbox settings block."""
    from swarm.core.config_ownership import refresh_app_config
    from swarm.core.remotes import load_raw_config

    cfg, path = load_raw_config(config_path)
    current = sandbox_settings_block(cfg)
    unavailable = current.pop("unavailable_provider", None)
    settings_in = cfg.get("settings") if isinstance(cfg.get("settings"), dict) else {}
    stored = settings_in.get(SANDBOX_SETTINGS_KEY) if isinstance(settings_in.get(SANDBOX_SETTINGS_KEY), dict) else {}

    new_provider = current["provider"]
    if provider is not None:
        new_provider = str(provider).strip().lower()
        blocked = unavailable_provider_status(new_provider)
        if blocked:
            raise ValueError(blocked["detail"])
        if new_provider not in ALLOWED_PROVIDERS:
            raise ValueError(
                f"Unknown sandbox provider '{provider}'. Allowed: {', '.join(ALLOWED_PROVIDERS)}"
            )
        if new_provider in DANGEROUS_PROVIDERS and not (
            confirm_dangerous or current.get("dangerous_confirmed")
        ):
            raise ValueError(
                f"Provider '{new_provider}' is dangerous (direct host execution). "
                "Set confirm_dangerous=true to accept."
            )
        if new_provider in DANGEROUS_PROVIDERS and confirm_dangerous:
            current["dangerous_confirmed"] = True
        elif new_provider not in DANGEROUS_PROVIDERS:
            current["dangerous_confirmed"] = False

    if enable_sandbox_tools is not None:
        current["enable_sandbox_tools"] = bool(enable_sandbox_tools)
    elif provider is not None:
        # Selecting a real provider attaches tools; none detaches them.
        current["enable_sandbox_tools"] = new_provider not in (None, "", "none")
    if inherit_env is not None:
        current["inherit_env"] = bool(inherit_env)
    elif provider is not None and new_provider == "bare_metal":
        current["inherit_env"] = True
    if timeout_seconds is not None:
        try:
            current["timeout_seconds"] = max(1, min(int(timeout_seconds), 600))
        except (TypeError, ValueError):
            raise ValueError("timeout_seconds must be an integer (1..600)") from None

    if unavailable and provider is None:
        raise ValueError("Choose a supported sandbox provider explicitly before saving settings.")
    current["provider"] = new_provider
    # Preserve unrelated keys, but drop options that belonged to retired providers.
    if new_provider == "none":
        current["enable_sandbox_tools"] = False
    retired = set(_RETIRED_OPTION_KEYS)
    previous = str(stored.get("provider") or "").strip().lower()
    if previous and previous not in ALLOWED_PROVIDERS:
        retired.update({f"{previous}_api_key_env", f"{previous}_api_url"})
    preserved = {
        k: v
        for k, v in stored.items()
        if k not in current and k not in retired
    }
    settings = dict(settings_in)
    settings[SANDBOX_SETTINGS_KEY] = {**preserved, **current}
    cfg["settings"] = settings
    path.parent.mkdir(parents=True, exist_ok=True)
    import json as _json
    import tempfile

    payload_text = _json.dumps(cfg, indent=4) + "\n"
    fd, tmp_path = tempfile.mkstemp(prefix=".swarm_config.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(payload_text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise
    refresh_app_config(cfg)
    logger.info("Persisted settings.sandbox (provider=%s) to %s", new_provider, path)
    return current, path


def probe_sandbox_provider(provider: str | None = None) -> dict[str, Any]:
    """Honest provider probe. Nothing persisted; no secrets returned."""
    from swarm.core.sandbox import SandboxManager

    config = sandbox_settings_block() if provider is None else {}
    unavailable = config.get("unavailable_provider")
    provider = (str(provider) if provider is not None else
                str(unavailable["id"]) if unavailable else str(config["provider"])).strip().lower()
    blocked = unavailable_provider_status(provider)
    started = time.monotonic()
    if blocked:
        return {"provider": provider, "ok": False, "detail": blocked["detail"], "latency_ms": 0,
                "classification": "sandbox_provider_unavailable", "operator_hint": blocked["operator_hint"]}
    if provider == "none":
        return {
            "provider": "none",
            "ok": True,
            "detail": "Sandboxing disabled — no execution tools are attached to agents.",
            "latency_ms": 0,
        }
    if provider == "bare_metal":
        manager = SandboxManager.from_config({"backend_type": "local"})
        result = manager.execute_python("print('ok')")
        return {
            "provider": "bare_metal",
            "ok": bool(result.success),
            "detail": (result.stdout or result.stderr or "").strip()[:200]
            or ("bare-metal execution ok" if result.success else "bare-metal execution failed"),
            "latency_ms": round((time.monotonic() - started) * 1000),
        }
    return {"provider": provider, "ok": False, "detail": f"Unknown provider '{provider}'", "latency_ms": 0}


class SandboxSettingsView(APIView):
    """GET/PUT /v1/settings/sandbox/ — Sandboxes settings section."""

    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(responses={200: dict})
    def get(self, request, *_args, **_kwargs):
        return self._response({**sandbox_settings_block(), "read_only": is_shared_preview_user(request.user)})

    @staticmethod
    def _response(block):
        """The editor replaces its entire cached payload after a save."""
        return Response(
            {
                "object": "sandbox_settings",
                "providers": [
                    {"id": pid, "label": label, "description": PROVIDER_DESCRIPTIONS[pid], "dangerous": pid in DANGEROUS_PROVIDERS}
                    for pid, label in (
                        ("none", "None (default)"),
                        ("bare_metal", "Bare metal host"),
                    )
                ],
                **block,
            }
        )

    @extend_schema(request=dict, responses={200: dict})
    def put(self, request, *_args, **_kwargs):
        return self._persist(request)

    @extend_schema(request=dict, responses={200: dict})
    def post(self, request, *_args, **_kwargs):
        return self._persist(request)

    def _persist(self, request):
        if is_shared_preview_user(request.user):
            return Response({"error": "Shared login has read-only sandbox access."}, status=403)
        body = request.data if isinstance(request.data, dict) else {}
        try:
            block, _path = persist_sandbox_settings(
                provider=body.get("provider"),
                enable_sandbox_tools=body.get("enable_sandbox_tools"),
                timeout_seconds=body.get("timeout_seconds"),
                confirm_dangerous=body.get("confirm_dangerous") is True,
                inherit_env=body.get("inherit_env"),
            )
        except ValueError as exc:
            return Response({"error": str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        except Exception:  # pragma: no cover — persistence failure
            logger.exception("Failed to persist sandbox settings")
            return Response({"error": "Failed to persist sandbox settings."}, status=500)
        return self._response(block)


class SandboxSettingsTestView(APIView):
    """POST /v1/settings/sandbox/test — honest provider probe."""

    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(request=dict, responses={200: dict})
    def post(self, request, *_args, **_kwargs):
        if is_shared_preview_user(request.user):
            return Response({"error": "Shared login has read-only sandbox access."}, status=403)
        body = request.data if isinstance(request.data, dict) else {}
        try:
            return Response(probe_sandbox_provider(body.get("provider")))
        except Exception:  # pragma: no cover — probe failure
            logger.exception("Sandbox provider probe failed")
            return Response({"error": "Sandbox provider probe failed."}, status=500)
