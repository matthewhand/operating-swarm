"""REST API for Desktop Pool configuration, server-side desktop proxy, and live screenshots.

GET/PUT/PATCH /v1/agents/<agent_id>/desktop-pool/
GET           /v1/desktop-pool/desktops/
GET           /v1/desktop-pool/desktops/<desktop_id>/screenshot/[?prefer_agent_frame=1&agent_id=<id>]
GET           /v1/agents/<agent_id>/desktop-pool/last-screenshot/[?desktop_id=<id>]

Screenshot responses carry ``source`` (``agent_tool`` when the frame is the exact one an
agent consumed via desktop-pool/screenshot, else ``live_capture``), ``captured_at``
(ISO-8601 UTC), ``agent_id``, ``desktop_id``, ``width`` and ``height``.

Hub Bearer tokens stay strictly server-side and are never returned to the frontend.
"""

from __future__ import annotations

import logging
from collections.abc import Mapping
from typing import Any

from django.conf import settings
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import extend_schema
from rest_framework import status
from rest_framework.permissions import BasePermission
from rest_framework.response import Response
from rest_framework.views import APIView

from swarm.auth import configured_token_principals, request_principal
from swarm.core.agent_settings import get_desktop_pool, update_desktop_pool
from swarm.core.chat_store import normalize_agent_id
from swarm.core.desktop_pool import (
    FRAME_SOURCE_LIVE,
    DesktopPoolClient,
    DesktopPoolError,
    active_lease_for_agent,
    agent_frame_payload,
    format_agent_header,
    image_dimensions,
    lookup_agent_screenshot,
    utc_iso,
    validate_desktop_id,
)

logger = logging.getLogger(__name__)

_TRUTHY = frozenset({"1", "true", "yes", "on"})


def _flag(value: Any) -> bool:
    return str(value or "").strip().lower() in _TRUTHY


def _error(message: str, code: int, *, error_code: str = "desktop_pool_error") -> Response:
    return Response({"error": message, "code": error_code}, status=code)


def _client() -> DesktopPoolClient:
    return DesktopPoolClient()


class DesktopPoolOperator(BasePermission):
    """The hub and cached frames are host-wide. An agent label is not an identity."""

    def has_permission(self, request, view):
        user = request.user
        if user is not None and user.is_authenticated:
            return bool(user.is_staff or getattr(user, "is_superuser", False))
        return bool(
            getattr(settings, "ENABLE_API_AUTH", False)
            and request_principal(request) in configured_token_principals()
        )


class AgentDesktopPoolAPIView(APIView):
    """GET/PUT/PATCH /v1/agents/<agent_id>/desktop-pool/"""

    permission_classes = [DesktopPoolOperator]

    @extend_schema(
        operation_id="v1_agent_desktop_pool_get",
        summary="Get desktop-pool configuration for an agent",
        responses={200: OpenApiTypes.OBJECT},
    )
    def get(self, _request, agent_id: str, *_args, **_kwargs):
        agent = normalize_agent_id(agent_id)
        cfg = get_desktop_pool(agent)
        lease = active_lease_for_agent(agent)
        return Response(
            {
                "object": "agent_desktop_pool",
                "agent_id": agent,
                "desktop_pool": cfg,
                "active_lease": (
                    {
                        "desktop": lease.desktop_id,
                        "holder": format_agent_header(lease.agent_id),
                        "ttl_seconds": lease.ttl_seconds,
                    }
                    if lease is not None
                    else None
                ),
            },
            status=status.HTTP_200_OK,
        )

    def _save(self, request, agent_id: str, *, partial: bool):
        agent = normalize_agent_id(agent_id)
        body = request.data
        if not isinstance(body, Mapping):
            return _error("Request body must be a JSON object.", status.HTTP_400_BAD_REQUEST, error_code="bad_payload")
        if "desktop_pool" in body:
            payload = body["desktop_pool"]
            if not isinstance(payload, Mapping):
                return _error("desktop_pool must be a JSON object.", status.HTTP_400_BAD_REQUEST, error_code="bad_payload")
        else:
            payload = body
        try:
            saved = update_desktop_pool(agent, dict(payload), partial=partial)
        except ValueError as exc:
            return _error(str(exc), status.HTTP_400_BAD_REQUEST, error_code="bad_payload")
        except Exception:
            logger.exception("Failed to save desktop_pool settings for %s", agent)
            return _error("Failed to save desktop-pool settings.", status.HTTP_500_INTERNAL_SERVER_ERROR)
        return Response(
            {
                "object": "agent_desktop_pool",
                "agent_id": agent,
                "desktop_pool": saved,
            },
            status=status.HTTP_200_OK,
        )

    @extend_schema(
        operation_id="v1_agent_desktop_pool_put",
        summary="Replace desktop-pool configuration for an agent",
        responses={200: OpenApiTypes.OBJECT, 400: OpenApiTypes.OBJECT},
    )
    def put(self, request, agent_id: str, *_args, **_kwargs):
        return self._save(request, agent_id, partial=False)

    @extend_schema(
        operation_id="v1_agent_desktop_pool_patch",
        summary="Partially update desktop-pool configuration for an agent",
        responses={200: OpenApiTypes.OBJECT, 400: OpenApiTypes.OBJECT},
    )
    def patch(self, request, agent_id: str, *_args, **_kwargs):
        return self._save(request, agent_id, partial=True)


class DesktopPoolDesktopsProxyAPIView(APIView):
    """GET /v1/desktop-pool/desktops/ — server-side proxy to list_desktops."""

    permission_classes = [DesktopPoolOperator]

    @extend_schema(
        operation_id="v1_desktop_pool_desktops_list",
        summary="List desktops from the configured desktop-pool hub (server-side proxy)",
        responses={200: OpenApiTypes.OBJECT, 502: OpenApiTypes.OBJECT},
    )
    def get(self, request, *_args, **_kwargs):
        raw_agent = str(request.query_params.get("agent_id") or "").strip()
        agent_id = normalize_agent_id(raw_agent) if raw_agent else "system"
        try:
            data = _client().list_desktops(agent_id=agent_id)
        except DesktopPoolError as exc:
            return _error(str(exc), exc.status, error_code=exc.code)
        except Exception:
            logger.exception("Desktop pool list proxy failed")
            return _error("Failed to query desktop-pool hub.", status.HTTP_502_BAD_GATEWAY)
        return Response(
            {
                "object": "desktop_pool_list",
                "desktops": list(data.get("desktops") or []),
                "default_desktop": data.get("default_desktop"),
                "count": int(data.get("count") or len(data.get("desktops") or [])),
                "hub_version": data.get("hub_version"),
            },
            status=status.HTTP_200_OK,
        )


def _live_frame_payload(frame: Mapping[str, Any], *, desktop_id: str, agent_id: str | None) -> dict[str, Any]:
    meta = frame.get("meta") if isinstance(frame.get("meta"), Mapping) else {}
    width = meta.get("width") if isinstance(meta, Mapping) else None
    height = meta.get("height") if isinstance(meta, Mapping) else None
    if not isinstance(width, int) or not isinstance(height, int) or isinstance(width, bool):
        width, height = image_dimensions(str(frame.get("image_base64") or ""))
    return {
        **frame,
        "source": FRAME_SOURCE_LIVE,
        "captured_at": utc_iso(),
        "agent_id": agent_id,
        "desktop_id": str(frame.get("desktop") or desktop_id),
        "width": width,
        "height": height,
    }


class DesktopPoolScreenshotProxyAPIView(APIView):
    """GET /v1/desktop-pool/desktops/<desktop_id>/screenshot/ — server-side screenshot proxy.

    ``prefer_agent_frame=1`` returns the latest frame this agent consumed via
    desktop-pool/screenshot on this desktop (``source: agent_tool``) without contacting
    the hub. Falls back to a live capture (``source: live_capture``) when no such frame
    is cached. Without the flag (manual Refresh) a fresh live capture is always taken.
    """

    permission_classes = [DesktopPoolOperator]

    @extend_schema(
        operation_id="v1_desktop_pool_desktop_screenshot",
        summary="Capture a live screenshot, or return the agent's last consumed frame, for a desktop-pool desktop",
        responses={200: OpenApiTypes.OBJECT, 400: OpenApiTypes.OBJECT, 502: OpenApiTypes.OBJECT},
    )
    def get(self, request, desktop_id: str, *_args, **_kwargs):
        try:
            did = validate_desktop_id(desktop_id)
        except ValueError as exc:
            return _error(str(exc), status.HTTP_400_BAD_REQUEST, error_code="bad_payload")
        raw_agent = str(request.query_params.get("agent_id") or "").strip()
        agent_id = normalize_agent_id(raw_agent) if raw_agent else "system"
        raw_mw = request.query_params.get("max_width")
        max_width: int | None = 1280
        if raw_mw is not None and str(raw_mw).strip():
            try:
                max_width = max(160, min(int(raw_mw), 2560))
            except ValueError:
                return _error("max_width must be an integer.", status.HTTP_400_BAD_REQUEST, error_code="bad_payload")

        if _flag(request.query_params.get("prefer_agent_frame")):
            cached = lookup_agent_screenshot(agent_id=raw_agent or None, desktop_id=did)
            if cached is not None:
                return Response(
                    {"object": "desktop_pool_screenshot", **agent_frame_payload(cached)},
                    status=status.HTTP_200_OK,
                )

        try:
            frame = _client().screenshot(did, agent_id=agent_id, max_width=max_width)
        except DesktopPoolError as exc:
            return _error(str(exc), exc.status, error_code=exc.code)
        except Exception:
            logger.exception("Desktop pool screenshot proxy failed for %s", did)
            return _error("Failed to capture desktop screenshot.", status.HTTP_502_BAD_GATEWAY)
        return Response(
            {
                "object": "desktop_pool_screenshot",
                **_live_frame_payload(frame, desktop_id=did, agent_id=agent_id),
            },
            status=status.HTTP_200_OK,
        )


class AgentDesktopPoolLastScreenshotAPIView(APIView):
    """GET /v1/agents/<agent_id>/desktop-pool/last-screenshot/ — latest frame the agent consumed.

    Never contacts the hub. Optional ``desktop_id`` restricts to that desktop.
    Returns 404 ``no_agent_frame`` when the agent has not consumed a screenshot yet.
    """

    permission_classes = [DesktopPoolOperator]

    @extend_schema(
        operation_id="v1_agent_desktop_pool_last_screenshot",
        summary="Latest desktop-pool screenshot consumed by an agent (cached, no hub call)",
        responses={200: OpenApiTypes.OBJECT, 404: OpenApiTypes.OBJECT},
    )
    def get(self, request, agent_id: str, *_args, **_kwargs):
        agent = normalize_agent_id(agent_id)
        raw_did = str(request.query_params.get("desktop_id") or "").strip()
        did: str | None = None
        if raw_did:
            try:
                did = validate_desktop_id(raw_did)
            except ValueError as exc:
                return _error(str(exc), status.HTTP_400_BAD_REQUEST, error_code="bad_payload")
        frame = lookup_agent_screenshot(agent_id=agent_id, desktop_id=did)
        if frame is None and agent != agent_id:
            frame = lookup_agent_screenshot(agent_id=agent, desktop_id=did)
        if frame is None:
            return _error(
                "No desktop-pool screenshot has been consumed by this agent yet.",
                status.HTTP_404_NOT_FOUND,
                error_code="no_agent_frame",
            )
        return Response(
            {
                "object": "desktop_pool_agent_screenshot",
                "agent_id": agent,
                **{k: v for k, v in agent_frame_payload(frame).items() if k != "agent_id"},
                "frame_agent_id": frame.agent_id or None,
            },
            status=status.HTTP_200_OK,
        )
