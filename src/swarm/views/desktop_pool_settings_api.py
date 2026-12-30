"""REST surface for the Desktop pool settings section.

GET   /v1/settings/desktop-pool/       effective hub URL, token presence/preview, sources
PATCH /v1/settings/desktop-pool/       save hub_url and/or bearer token (0600 file)
POST  /v1/settings/desktop-pool/test/  probe connectivity + auth (nothing persisted)

Operator-only, same rule as the desktop-pool API (``DesktopPoolOperator``).
The raw bearer token is never returned or logged.
"""

from __future__ import annotations

import logging
import time
from typing import Any

from drf_spectacular.utils import extend_schema
from rest_framework import status
from rest_framework.response import Response
from rest_framework.views import APIView

from swarm.views.desktop_pool_api import DesktopPoolOperator

logger = logging.getLogger(__name__)


def _scrub(message: str, *secrets: str) -> str:
    text = str(message or "")
    for secret in secrets:
        if secret:
            text = text.replace(secret, "[redacted]")
    return text[:300]


def probe_desktop_pool_hub(hub_url: str | None = None, token: str | None = None) -> dict[str, Any]:
    """List desktops on the hub to check reachability and auth. Nothing is persisted."""
    from swarm.core.desktop_pool import (
        DesktopPoolClient,
        DesktopPoolError,
        _default_rpc_transport,
        _resolve_hub_settings,
        validate_hub_token,
    )

    started = time.monotonic()
    current_url, current_token = _resolve_hub_settings()
    target_url = hub_url or current_url
    used_token = current_token if target_url == current_url else ""
    if token is not None:
        used_token = validate_hub_token(token)

    def probe_transport(url, payload, headers, timeout):
        # Never inject credentials from the configured client into a draft.
        if used_token:
            headers["Authorization"] = f"Bearer {used_token}"
        return _default_rpc_transport(url, payload, headers, timeout)

    client = DesktopPoolClient(url=target_url, bearer_token="", transport=probe_transport)

    def done(payload: dict[str, Any]) -> dict[str, Any]:
        payload["hub_url"] = target_url
        payload["latency_ms"] = round((time.monotonic() - started) * 1000)
        return payload

    try:
        result = client.list_desktops(agent_id="settings-test")
        rows = result.get("desktops", result.get("value")) if isinstance(result, dict) else result
        if not isinstance(rows, list):
            raise DesktopPoolError("The hub did not return a desktop list.", code="invalid_hub_response")
    except DesktopPoolError as exc:
        code = getattr(exc, "code", "desktop_pool_error")
        unauthorized = code == "desktop_pool_unauthorized"
        unreachable = code == "desktop_pool_unreachable"
        message = "The hub did not return a valid desktop list."
        if unauthorized:
            message = (
                "The hub is reachable but rejected the bearer token."
                if used_token
                else "The hub is reachable but requires a bearer token."
            )
        return done(
            {
                "ok": False,
                "reachable": not unreachable,
                "authenticated": False if unauthorized else None,
                "error_code": code,
                "error": message,
                "desktop_count": None,
                "desktops": [],
            }
        )
    except Exception as exc:  # pragma: no cover - defensive
        logger.warning("Desktop pool settings probe failed: %s", type(exc).__name__)
        return done(
            {
                "ok": False,
                "reachable": False,
                "authenticated": None,
                "error_code": "desktop_pool_error",
                "error": "Desktop pool probe failed.",
                "desktop_count": None,
                "desktops": [],
            }
        )

    desktops: list[dict[str, Any]] = []
    for row in rows[:50]:
        if isinstance(row, dict):
            desktops.append(
                {
                    "id": str(row.get("id") or row.get("desktop_id") or row.get("name") or ""),
                    "kind": str(row.get("kind") or row.get("type") or row.get("protocol") or ""),
                    "status": str(row.get("status") or row.get("state") or ""),
                }
            )
        else:
            desktops.append({"id": str(row), "kind": "", "status": ""})
    for desktop in desktops:
        for field in desktop:
            desktop[field] = _scrub(desktop[field], used_token)
    count = len(rows)
    return done(
        {
            "ok": True,
            "reachable": True,
            "authenticated": True if used_token else None,
            "error_code": None,
            "error": None,
            "desktop_count": count,
            "desktops": desktops,
        }
    )


class DesktopPoolSettingsView(APIView):
    """GET/PATCH /v1/settings/desktop-pool/"""

    permission_classes = [DesktopPoolOperator]

    @extend_schema(summary="Desktop pool hub connection settings (secrets masked)")
    def get(self, request):  # noqa: ARG002
        from swarm.core.desktop_pool import describe_hub_settings

        return Response(describe_hub_settings())

    @extend_schema(summary="Update desktop pool hub URL and/or bearer token")
    def patch(self, request):
        from swarm.core.desktop_pool import describe_hub_settings, save_hub_settings

        if not isinstance(request.data, dict):
            return Response({"error": "Use a settings object."}, status=400)
        body = request.data
        unknown = set(body) - {"hub_url", "token", "clear_token"}
        if unknown:
            return Response(
                {"error": f"Unknown field(s): {', '.join(sorted(unknown))}", "code": "unknown_field"},
                status=status.HTTP_400_BAD_REQUEST,
            )
        hub_url = body.get("hub_url") if "hub_url" in body else None
        if "hub_url" in body and not isinstance(hub_url, str):
            return Response({"error": "hub_url must be a string.", "code": "invalid_hub_url"}, status=400)
        token = body.get("token") if "token" in body else None
        if "token" in body and not isinstance(token, str):
            return Response({"error": "token must be a string.", "code": "invalid_token"}, status=400)
        clear_token = body.get("clear_token", False)
        try:
            save_hub_settings(hub_url=hub_url, token=token, clear_token=clear_token)
        except ValueError as exc:
            return Response({"error": str(exc), "code": "invalid_settings"}, status=status.HTTP_400_BAD_REQUEST)
        except OSError:
            logger.exception("Could not persist desktop pool settings")
            return Response(
                {"error": "Could not write desktop pool settings on the server.", "code": "write_failed"},
                status=status.HTTP_500_INTERNAL_SERVER_ERROR,
            )
        changed = [k for k, v in (("hub_url", hub_url), ("token", token)) if v is not None]
        if clear_token and "token" not in changed:
            changed.append("token")
        logger.info("Updated desktop pool connection settings: %s", ", ".join(changed) or "nothing")
        return Response(describe_hub_settings())

    put = patch


class DesktopPoolSettingsTestView(APIView):
    """POST /v1/settings/desktop-pool/test/"""

    permission_classes = [DesktopPoolOperator]

    @extend_schema(summary="Test desktop pool hub connectivity and auth")
    def post(self, request):
        from swarm.core.desktop_pool import validate_hub_token, validate_hub_url

        if not isinstance(request.data, dict):
            return Response({"error": "Use a settings object."}, status=400)
        body = request.data
        if set(body) - {"hub_url", "token"} or not all(isinstance(v, str) for v in body.values()):
            return Response({"error": "Use a hub URL and optional token."}, status=400)
        try:
            hub_url = validate_hub_url(body.get("hub_url"))
            token = validate_hub_token(body["token"]) if "token" in body else None
        except ValueError as exc:
            return Response({"error": str(exc), "code": "invalid_settings"}, status=400)
        return Response(probe_desktop_pool_hub(hub_url, token))
