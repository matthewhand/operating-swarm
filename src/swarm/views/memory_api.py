"""REST API endpoints for global and project agent memory (REQ-2592).

Endpoints:
- GET /v1/memory/global — list global memory entries for operator
- GET /v1/memory/project/<project_id> — list project-scoped entries
- POST /v1/memory/ingest — manual ingest (for testing/debugging)
- DELETE /v1/memory/<entry_id> — remove entry
"""
from __future__ import annotations

import logging
from typing import Any

from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import OpenApiParameter, extend_schema
from rest_framework import status
from rest_framework.exceptions import PermissionDenied
from rest_framework.permissions import AllowAny
from rest_framework.response import Response
from rest_framework.views import APIView

from swarm.auth import api_permission_classes, request_principal
from swarm.core.memory_service import account_memory_principal, memory_service
from swarm.middleware import is_shared_preview_user
from swarm.permissions import HasValidTokenOrSession
from swarm.settings import ENABLE_API_AUTH

logger = logging.getLogger(__name__)

MEMORY_API_PERMISSIONS = [HasValidTokenOrSession] if ENABLE_API_AUTH else [AllowAny]


def _request_principals(request: Any) -> tuple[str, str]:
    principal = request_principal(request)
    if not principal or is_shared_preview_user(request.user):
        raise PermissionDenied("Sign in with your own account to use durable memories.")
    user_id = request.user.pk if request.user.is_authenticated else None
    if user_id is None and not principal.startswith("token:"):
        raise PermissionDenied("Your account identity is unavailable.")
    return (account_memory_principal(user_id) if user_id is not None else principal), principal


class GlobalMemoryAPIView(APIView):
    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(
        summary="List global memory entries",
        description="Retrieve global memories shared across API seats for the operator.",
        parameters=[
            OpenApiParameter("query", OpenApiTypes.STR, OpenApiParameter.QUERY, required=False),
            OpenApiParameter("limit", OpenApiTypes.INT, OpenApiParameter.QUERY, required=False),
        ],
        responses={200: OpenApiTypes.OBJECT},
    )
    def get(self, request, *_args, **_kwargs):
        principal, auth_principal = _request_principals(request)
        query = request.query_params.get("query")
        try:
            limit = int(request.query_params.get("limit", 50))
        except (ValueError, TypeError):
            limit = 50

        memories = memory_service.retrieve_global(principal, query=query, limit=limit)
        return Response({"principal": auth_principal, "memories": memories}, status=status.HTTP_200_OK)


class MemoryScopeAPIView(APIView):
    """Return the opaque workspace key used by a seat's ordinary API turns."""

    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(
        summary="Resolve the active workspace for memory",
        parameters=[
            OpenApiParameter("agent_id", OpenApiTypes.STR, OpenApiParameter.QUERY, required=True),
        ],
        responses={200: OpenApiTypes.OBJECT, 503: OpenApiTypes.OBJECT},
    )
    def get(self, request, *_args, **_kwargs):
        _, auth_principal = _request_principals(request)
        agent = (request.query_params.get("agent_id") or "").strip()
        if not agent or len(agent) > 128 or not memory_service.is_api_seat(agent):
            return Response({"project_id": ""})
        try:
            project_id = memory_service.derive_project_id(agent, principal=auth_principal)
        except Exception as exc:
            logger.warning("Durable memory scope unavailable (%s)", type(exc).__name__)
            return Response({"error": "Workspace memory is unavailable."}, status=status.HTTP_503_SERVICE_UNAVAILABLE)
        return Response({"project_id": project_id})


class ProjectMemoryAPIView(APIView):
    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(
        summary="List project-scoped memory entries",
        description="Retrieve memories scoped to a project/workspace for the operator.",
        parameters=[
            OpenApiParameter("query", OpenApiTypes.STR, OpenApiParameter.QUERY, required=False),
            OpenApiParameter("limit", OpenApiTypes.INT, OpenApiParameter.QUERY, required=False),
        ],
        responses={200: OpenApiTypes.OBJECT},
    )
    def get(self, request, project_id: str, *_args, **_kwargs):
        principal, auth_principal = _request_principals(request)
        proj = (project_id or "").strip()
        if not proj:
            return Response({"error": "project_id is required"}, status=status.HTTP_400_BAD_REQUEST)

        query = request.query_params.get("query")
        try:
            limit = int(request.query_params.get("limit", 50))
        except (ValueError, TypeError):
            limit = 50

        memories = memory_service.retrieve_project(principal, proj, query=query, limit=limit)
        return Response({"principal": auth_principal, "project_id": proj, "memories": memories}, status=status.HTTP_200_OK)


class MemoryIngestAPIView(APIView):
    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(
        summary="Ingest memory entry",
        description="Manually ingest a memory item for testing or context persistence.",
        request=OpenApiTypes.OBJECT,
        responses={201: OpenApiTypes.OBJECT, 400: OpenApiTypes.OBJECT},
    )
    def post(self, request, *_args, **_kwargs):
        principal, auth_principal = _request_principals(request)
        data = request.data or {}
        content = data.get("content")
        if not content or not str(content).strip():
            return Response({"error": "content is required"}, status=status.HTTP_400_BAD_REQUEST)

        agent_id = str(data.get("agent_id") or "")
        project_id = str(data.get("project_id") or "")
        metadata = data.get("metadata") or {}

        result = memory_service.ingest_turn(
            user_or_principal=principal,
            content=str(content),
            agent_id=agent_id,
            project_id=project_id,
            is_api_seat=True,
            metadata=metadata,
        )
        if not result:
            return Response({"error": "Failed to ingest memory"}, status=status.HTTP_400_BAD_REQUEST)

        return Response({**result, "principal": auth_principal}, status=status.HTTP_201_CREATED)


class MemoryDetailAPIView(APIView):
    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(
        summary="Delete memory entry",
        description="Remove a specific memory item owned by the operator.",
        responses={204: None, 404: OpenApiTypes.OBJECT},
    )
    def delete(self, request, entry_id: str, *_args, **_kwargs):
        principal, _ = _request_principals(request)
        entry = (entry_id or "").strip()
        if not entry:
            return Response({"error": "entry_id is required"}, status=status.HTTP_400_BAD_REQUEST)

        deleted = memory_service.delete_entry(principal, entry)
        if not deleted:
            return Response({"error": "Memory entry not found or unauthorized"}, status=status.HTTP_404_NOT_FOUND)

        return Response(status=status.HTTP_204_NO_CONTENT)
