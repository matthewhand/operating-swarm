"""Opt-in Django identity resolver for the unified memory coordinator.

Uses the existing Django session/static-token authentication and API-seat
memory grants. This module is *not* wired into any production view or factory.
Delegation fails closed unless an explicitly trusted owner verifier is supplied.
"""

from __future__ import annotations

import hmac
from dataclasses import dataclass
from typing import Protocol

from .contracts import AccessDenied, AuthenticationRequired, VerifiedIdentity

# A seat or user string supplied by the client is NEVER an authorization.
_FORBIDDEN_SELECTORS = frozenset(
    {
        "tenant_id",
        "principal",
        "principal_id",
        "user_id",
        "owner_principal",
        "memory_scope",
        "delegated_principal",
        "delegation_owner",
    }
)


@dataclass(frozen=True, slots=True)
class DjangoMemoryRequestContext:
    """Server-side adapter input, not a user-supplied authorization token.

    Caller-selected project, conversation or delegation handles are permitted
    only as *selectors*; each is checked against server-owned state.
    """

    request: object
    seat_id: str = "api_agent"
    project_id: str | None = None
    conversation_id: str | None = None
    delegation_handle: str | None = None


class TrustedDelegationVerifier(Protocol):
    """Authoritative server-owned delegation mapping, not a request-body map.

    Must validate actor, parent conversation, target seat and project
    ownership, delegation liveness/revocation and target agent, and return
    the authorized agent ID. The current legacy delegation store does not
    record principal ownership, so it MUST NOT be used as this verifier.
    """

    def authorize(
        self,
        *,
        principal: str,
        handle: str,
        seat_id: str,
        project_id: str | None,
        conversation_id: str | None,
    ) -> str: ...


class DjangoMemoryIdentityResolver:
    """Authenticated API-seat memory scope with no anonymous/default mode.

    Explicit SWARM_MEMORY_TENANT_ID must be set by trusted Django settings.
    There is presently no authoritative general multi-tenant ORM membership
    model: tenant isolation is a deployment namespace, NOT a claim of
    cross-organization membership checks.
    """

    def __init__(self, *, delegation_verifier: TrustedDelegationVerifier | None = None):
        self._delegation_verifier = delegation_verifier

    @staticmethod
    def _request(request: object):
        from django.http import HttpRequest
        from rest_framework.request import Request

        raw = request._request if isinstance(request, Request) else request
        if not isinstance(raw, HttpRequest):
            raise AuthenticationRequired("Django HTTP request required")
        return raw

    @staticmethod
    def _principal(request: object) -> tuple[str, object | None]:
        """Reauthenticate directly; never trust a mutable request.auth/user."""
        from django.conf import settings
        from django.contrib.auth import get_user
        from rest_framework.exceptions import AuthenticationFailed

        from swarm.auth import StaticTokenAuthentication, token_principal

        if settings.ENABLE_API_AUTH is not True:
            raise AuthenticationRequired(
                "memory requires enabled server authentication"
            )
        raw = DjangoMemoryIdentityResolver._request(request)
        # The legacy authenticator prefers Bearer and otherwise falls back to
        # X-API-Key. That precedence is not proof of one unambiguous identity.
        # Keep this stricter boundary opt-in; do not change current HTTP auth.
        authorization = raw.META.get("HTTP_AUTHORIZATION")
        api_key = raw.META.get("HTTP_X_API_KEY")
        if api_key is not None and (not isinstance(api_key, str) or not api_key):
            raise AuthenticationRequired("invalid API credential header")
        if authorization is not None:
            parts = authorization.split() if isinstance(authorization, str) else []
            if len(parts) != 2 or parts[0].lower() != "bearer":
                raise AuthenticationRequired("invalid API credential header")
            if api_key is not None:
                try:
                    matching = hmac.compare_digest(parts[1].encode(), api_key.encode())
                except UnicodeError as exc:
                    raise AuthenticationRequired(
                        "invalid API credential header"
                    ) from exc
                if not matching:
                    raise AccessDenied("ambiguous API-token identities")
        try:
            session_user = get_user(raw) if hasattr(raw, "session") else None
        except Exception as exc:
            raise AuthenticationRequired("session authentication failed") from exc
        authenticated_session = bool(
            session_user is not None
            and getattr(session_user, "is_authenticated", False)
            and getattr(session_user, "is_active", False)
        )
        try:
            token_pair = StaticTokenAuthentication().authenticate(raw)
        except AuthenticationFailed as exc:
            raise AuthenticationRequired("invalid API credential") from exc
        except Exception as exc:
            raise AuthenticationRequired("API credential verification failed") from exc

        if token_pair is None and (authorization is not None or api_key is not None):
            raise AuthenticationRequired("API credential could not be verified")
        if token_pair is not None and authenticated_session:
            raise AccessDenied("ambiguous session and API-token identities")
        if token_pair is not None:
            # Derive ownership only from independently checked token bytes,
            # never arbitrary request.auth, forwarded client user_id or headers
            # that merely *claim* to identify a principal.
            return token_principal(str(token_pair[1])), None
        if authenticated_session:
            username = session_user.get_username()
            if not isinstance(username, str) or not username.strip():
                raise AuthenticationRequired("authenticated user identity is missing")
            return f"user:{username}", session_user
        raise AuthenticationRequired("authenticated session or API token required")

    @staticmethod
    def _refuse_forged_identity(request: object) -> None:
        raw = DjangoMemoryIdentityResolver._request(request)
        query = getattr(request, "query_params", None)
        if query is None:
            query = getattr(raw, "GET", None)
        if query is not None and any(k in query for k in _FORBIDDEN_SELECTORS):
            raise AccessDenied("client-nominated memory identity is forbidden")
        # DRF Request parses form/JSON bodies; raw Django HttpRequest's POST
        # is never needed here. For both request types inspect only already
        # parsed mappings; do not make a user body into an authority.
        from rest_framework.request import Request

        if isinstance(request, Request):
            body = request.data
            if isinstance(body, dict) and any(k in body for k in _FORBIDDEN_SELECTORS):
                raise AccessDenied("client-nominated memory identity is forbidden")

    def resolve(self, trusted_context: object) -> VerifiedIdentity:
        from django.conf import settings

        from swarm.core.agent_kind import API_AGENT_RAIL_ID
        from swarm.core.local_memory import (
            _section_project_matches,
            canonical_project_key,
            grant_for,
        )
        from swarm.core.seat_kind import seat_kind_for_agent

        if not isinstance(trusted_context, DjangoMemoryRequestContext):
            raise AuthenticationRequired(
                "trusted Django memory request context required"
            )
        tenant_id = getattr(settings, "SWARM_MEMORY_TENANT_ID", None)
        if (
            not isinstance(tenant_id, str)
            or not tenant_id.strip()
            or tenant_id != tenant_id.strip()
            or tenant_id.lower() in {"default", "anonymous", "none"}
            or len(tenant_id) > 120
            or any(ord(char) < 32 for char in tenant_id)
        ):
            raise AuthenticationRequired("explicit server tenant identity required")

        request = trusted_context.request
        self._refuse_forged_identity(request)
        principal, user = self._principal(request)

        seat = trusted_context.seat_id
        if seat != API_AGENT_RAIL_ID or seat_kind_for_agent(seat) != "api":
            raise AccessDenied("memory requires authorized API seat")
        try:
            grant = grant_for(principal)
        except Exception as exc:
            raise AccessDenied("memory grant could not be verified") from exc
        if grant is None or grant.seat != seat:
            raise AccessDenied("memory grant missing for authenticated seat")

        project = None
        if trusted_context.project_id is None:
            if grant.global_enabled is not True:
                raise AccessDenied("global memory is not granted")
        else:
            try:
                project = canonical_project_key(trusted_context.project_id)
            except (ValueError, TypeError) as exc:
                raise AccessDenied("invalid project identity") from exc
            # MemoryScope currently accepts <=255-char identity fields.
            if len(project) > 255:
                raise AccessDenied("project identity exceeds coordinator limit")
            if project not in grant.projects:
                raise AccessDenied("project memory grant denied")
            try:
                section_matches = _section_project_matches(principal, project)
            except Exception as exc:
                raise AccessDenied(
                    "project section membership could not be verified"
                ) from exc
            if not section_matches:
                raise AccessDenied("project section membership denied")

        conversation_id = trusted_context.conversation_id
        if conversation_id is not None:
            if (
                not isinstance(conversation_id, str)
                or not conversation_id
                or len(conversation_id) > 255
                or user is None
            ):
                raise AccessDenied("authenticated conversation ownership required")
            from swarm.models import ChatConversation

            try:
                owned = ChatConversation.objects.filter(
                    conversation_id=conversation_id,
                    student_id=user.pk,
                    agent_id=seat,
                    purged_at__isnull=True,
                    trashed_at__isnull=True,
                ).exists()
            except Exception as exc:
                raise AccessDenied(
                    "conversation ownership could not be verified"
                ) from exc
            if not owned:
                raise AccessDenied("conversation ownership denied")

        agent_id = seat
        handle = trusted_context.delegation_handle
        if handle is not None:
            if (
                not isinstance(handle, str)
                or not handle
                or len(handle) > 128
                or self._delegation_verifier is None
            ):
                raise AccessDenied("delegation ownership verifier required")
            try:
                agent_id = self._delegation_verifier.authorize(
                    principal=principal,
                    handle=handle,
                    seat_id=seat,
                    project_id=project,
                    conversation_id=conversation_id,
                )
            except Exception as exc:
                raise AccessDenied("delegation ownership denied") from exc
            if (
                not isinstance(agent_id, str)
                or not agent_id.strip()
                or agent_id != agent_id.strip()
                or len(agent_id) > 128
                or any(ord(c) < 32 for c in agent_id)
            ):
                raise AccessDenied("delegation verifier returned invalid agent")

        return VerifiedIdentity(
            tenant_id=tenant_id,
            principal_id=principal,
            project_id=project,
            conversation_id=conversation_id,
            agent_id=agent_id,
        )
