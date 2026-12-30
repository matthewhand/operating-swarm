"""Django-local memory CRUD and operator grant dry-run.

Unauthenticated callers receive 401. An authenticated principal with no
grant receives 403. Nothing in this module contacts a remote memory service.
"""

from __future__ import annotations

from rest_framework import exceptions
from rest_framework.permissions import BasePermission
from rest_framework.response import Response
from rest_framework.views import APIView

from swarm.auth import (
    CustomSessionAuthentication,
    StaticTokenAuthentication,
    request_principal,
)
from swarm.core.local_memory import (
    LocalMemoryError,
    delete_memory,
    ingest_memory,
    list_memories,
    preview_or_apply_grant,
)


class BearerChallengeAuthentication(StaticTokenAuthentication):
    """Same static-token check, with a challenge so a refusal stays 401.

    DRF rewrites ``NotAuthenticated`` and ``AuthenticationFailed`` to 403 when
    the authenticator does not advertise a scheme. Missing and rejected
    credentials must not look like an authorized empty library.
    """

    def authenticate_header(self, _request):
        return "Bearer"


class IsLocalMemoryPrincipal(BasePermission):
    """Require a resolved principal. Missing credentials are 401, not an empty list."""

    def has_permission(self, request, _view) -> bool:
        if request_principal(request):
            return True
        raise exceptions.NotAuthenticated(
            "Authentication credentials were not provided."
        )


class LocalMemoryAPIView(APIView):
    authentication_classes = [
        BearerChallengeAuthentication,
        CustomSessionAuthentication,
    ]
    permission_classes = [IsLocalMemoryPrincipal]


def _answer(fn):
    try:
        return fn()
    except LocalMemoryError as exc:
        return Response({"detail": exc.detail}, status=exc.status)


class LocalMemoryCollectionAPIView(LocalMemoryAPIView):
    tier = "global"

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.tier = kwargs.get("tier", self.tier)

    def get(self, request, *_args, **_kwargs):
        return _answer(lambda: Response(list_memories(request, tier=self.tier)))

    def post(self, request, *_args, **_kwargs):
        return _answer(
            lambda: Response(ingest_memory(request, tier=self.tier), status=201)
        )


class LocalMemoryDetailAPIView(LocalMemoryAPIView):
    tier = "global"

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.tier = kwargs.get("tier", self.tier)

    def delete(self, request, memory_id, *_args, **_kwargs):
        def run():
            delete_memory(request, tier=self.tier, memory_id=str(memory_id))
            return Response(status=204)

        return _answer(run)


class LocalMemoryDeleteAPIView(LocalMemoryAPIView):
    """POST delete, for callers that send the id in a JSON body."""

    tier = "project"

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.tier = kwargs.get("tier", self.tier)

    def post(self, request, *_args, **_kwargs):
        def run():
            delete_memory(request, tier=self.tier, memory_id=None)
            return Response(status=204)

        return _answer(run)


class LocalMemoryGrantAPIView(LocalMemoryAPIView):

    def post(self, request, *_args, **_kwargs):
        return _answer(lambda: Response(preview_or_apply_grant(request, revoke=False)))

    def delete(self, request, *_args, **_kwargs):
        return _answer(lambda: Response(preview_or_apply_grant(request, revoke=True)))
