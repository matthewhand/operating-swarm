"""Real Django-auth + memory-grant boundary; isolated test database only.

The resolver is not imported by current views. No network, inference,
service state, models/migrations or runtime configuration are modified.
"""

from __future__ import annotations

import pytest
from django.contrib.auth import get_user_model, login
from django.contrib.sessions.backends.db import SessionStore
from django.test import RequestFactory
from rest_framework.parsers import JSONParser
from rest_framework.request import Request
from rest_framework.test import APIRequestFactory

from swarm.auth import token_principal
from swarm.core.agent_kind import API_AGENT_RAIL_ID
from swarm.memory.contracts import AccessDenied, AuthenticationRequired
from swarm.memory.django_identity import (
    DjangoMemoryIdentityResolver,
    DjangoMemoryRequestContext,
)
from swarm.models import ChatConversation, UserPreference

TOKEN = "fixture-static-token-a"
OTHER = "fixture-static-token-b"
PROJECT = "/workspace/team-a"
FOREIGN = "/workspace/team-b"


@pytest.fixture(autouse=True)
def identity_settings(settings):
    settings.ENABLE_API_AUTH = True
    settings.SWARM_API_KEYS = [TOKEN, OTHER]
    settings.SWARM_API_KEY = TOKEN
    settings.SWARM_MEMORY_TENANT_ID = "local-tenant-1"
    settings.LOCAL_MEMORY_BINDINGS = {
        token_principal(TOKEN): {
            "seat": API_AGENT_RAIL_ID,
            "global": True,
            "projects": [PROJECT],
        },
        token_principal(OTHER): {
            "seat": API_AGENT_RAIL_ID,
            "global": True,
            "projects": [FOREIGN],
        },
    }


def bearer(token=TOKEN, *, query="", body=None):
    if body is None:
        return RequestFactory().get(
            "/v1/memory/" + query, HTTP_AUTHORIZATION=f"Bearer {token}"
        )
    req = APIRequestFactory().post(
        "/v1/memory/" + query,
        body,
        format="json",
        HTTP_AUTHORIZATION=f"Bearer {token}",
    )
    return Request(req, parsers=[JSONParser()])


def member(principal, path):
    UserPreference.objects.update_or_create(
        principal=principal,
        defaults={
            "values": {
                "rail_sections": {
                    "sections": [{"id": "project", "folder": path, "name": "Project"}],
                    "membership": {API_AGENT_RAIL_ID: "project"},
                },
            }
        },
    )


def context(request, **kwargs):
    return DjangoMemoryRequestContext(request=request, **kwargs)


@pytest.mark.django_db
def test_valid_static_token_reverified_and_server_tenant_bound():
    resolver = DjangoMemoryIdentityResolver()
    ctx = context(bearer())
    identity = resolver.resolve(ctx)
    assert identity.tenant_id == "local-tenant-1"
    assert identity.principal_id == token_principal(TOKEN)
    assert identity.agent_id == API_AGENT_RAIL_ID
    assert identity.project_id is None


@pytest.mark.django_db
def test_anonymous_disabled_auth_and_unconfigured_tenant_fail_closed(settings):
    resolver = DjangoMemoryIdentityResolver()
    with pytest.raises(AuthenticationRequired):
        resolver.resolve(context(RequestFactory().get("/v1/memory/")))
    settings.ENABLE_API_AUTH = False
    with pytest.raises(AuthenticationRequired):
        resolver.resolve(context(bearer()))
    settings.ENABLE_API_AUTH = True
    del settings.SWARM_MEMORY_TENANT_ID
    with pytest.raises(AuthenticationRequired):
        resolver.resolve(context(bearer()))


@pytest.mark.django_db
def test_raw_request_auth_or_user_cannot_mint_identity():
    resolver = DjangoMemoryIdentityResolver()
    req = RequestFactory().get("/v1/memory/")
    req.auth = TOKEN
    req.user = get_user_model()(username="forged")
    with pytest.raises(AuthenticationRequired):
        resolver.resolve(context(req))


@pytest.mark.django_db
@pytest.mark.parametrize("token", ["expired", " ", OTHER])
def test_invalid_or_other_token_is_not_alice(token):
    resolver = DjangoMemoryIdentityResolver()
    req = bearer(token)
    if token == OTHER:
        assert resolver.resolve(context(req)).principal_id == token_principal(OTHER)
        assert resolver.resolve(context(req)).principal_id != token_principal(TOKEN)
    else:
        with pytest.raises(AuthenticationRequired):
            resolver.resolve(context(req))


@pytest.mark.django_db
def test_token_rotation_and_no_grant_rejected(settings):
    resolver = DjangoMemoryIdentityResolver()
    settings.SWARM_API_KEYS = ["rotated-token"]
    settings.SWARM_API_KEY = "rotated-token"
    with pytest.raises(AuthenticationRequired):
        resolver.resolve(context(bearer()))
    with pytest.raises(AccessDenied):
        resolver.resolve(context(bearer("rotated-token")))


@pytest.mark.django_db
@pytest.mark.parametrize(
    "forged",
    [
        "?user_id=user:other",
        "?tenant_id=foreign",
        "?owner_principal=other",
        "?principal_id=user:other",
        "?delegation_owner=user:other",
    ],
)
def test_forged_query_identity_is_refused(forged):
    with pytest.raises(AccessDenied):
        DjangoMemoryIdentityResolver().resolve(context(bearer(query=forged)))


@pytest.mark.django_db
def test_forged_drf_json_body_identity_is_refused():
    req = bearer(body={"principal_id": "user:other", "content": "synthetic"})
    with pytest.raises(AccessDenied):
        DjangoMemoryIdentityResolver().resolve(context(req))


@pytest.mark.django_db
def test_project_requires_both_grant_and_seat_section_membership():
    resolver = DjangoMemoryIdentityResolver()
    c = context(bearer(), project_id=PROJECT)
    with pytest.raises(AccessDenied):
        resolver.resolve(c)
    member(token_principal(TOKEN), PROJECT)
    assert resolver.resolve(c).project_id == PROJECT
    with pytest.raises(AccessDenied):
        resolver.resolve(context(bearer(), project_id=FOREIGN))
    with pytest.raises(AccessDenied):
        resolver.resolve(context(bearer(OTHER), project_id=PROJECT))
    with pytest.raises(AccessDenied):
        resolver.resolve(context(bearer(), project_id="/workspace/../team-a"))


@pytest.mark.django_db
def test_seat_restriction_and_empty_global_grant(settings):
    resolver = DjangoMemoryIdentityResolver()
    with pytest.raises(AccessDenied):
        resolver.resolve(context(bearer(), seat_id="cli_agent"))
    settings.LOCAL_MEMORY_BINDINGS[token_principal(TOKEN)]["global"] = False
    with pytest.raises(AccessDenied):
        resolver.resolve(context(bearer()))


@pytest.mark.django_db
def test_session_user_requires_cryptographically_backed_django_session(settings):
    user = get_user_model().objects.create_user(
        username="session-owner", password="unused"
    )
    principal = "user:session-owner"
    settings.LOCAL_MEMORY_BINDINGS[principal] = {
        "seat": API_AGENT_RAIL_ID,
        "global": True,
        "projects": [PROJECT],
    }
    resolver = DjangoMemoryIdentityResolver()
    fake = RequestFactory().get("/v1/memory/")
    fake.user = user  # A caller or test may assign this; it is NOT proof.
    with pytest.raises(AuthenticationRequired):
        resolver.resolve(context(fake))

    req = RequestFactory().get("/v1/memory/")
    req.session = SessionStore()
    req.user = user
    login(req, user, backend="django.contrib.auth.backends.ModelBackend")
    assert resolver.resolve(context(req)).principal_id == principal
    user.is_active = False
    user.save(update_fields=["is_active"])
    with pytest.raises(AuthenticationRequired):
        resolver.resolve(context(req))


@pytest.mark.django_db
def test_conversation_ownership_and_agent_binding(settings):
    user = get_user_model().objects.create_user(username="alice", password="unused")
    other = get_user_model().objects.create_user(username="bob", password="unused")
    settings.LOCAL_MEMORY_BINDINGS["user:alice"] = {
        "seat": API_AGENT_RAIL_ID,
        "global": True,
        "projects": [PROJECT],
    }
    own = ChatConversation.objects.create(
        conversation_id="own", student=user, agent_id=API_AGENT_RAIL_ID
    )
    ChatConversation.objects.create(
        conversation_id="foreign", student=other, agent_id=API_AGENT_RAIL_ID
    )
    ChatConversation.objects.create(
        conversation_id="other-seat", student=user, agent_id="cli_agent"
    )
    req = RequestFactory().get("/v1/memory/")
    req.session = SessionStore()
    req.user = user
    login(req, user, backend="django.contrib.auth.backends.ModelBackend")
    resolver = DjangoMemoryIdentityResolver()
    assert (
        resolver.resolve(context(req, conversation_id="own")).conversation_id == "own"
    )
    for name in ("foreign", "other-seat", "missing"):
        with pytest.raises(AccessDenied):
            resolver.resolve(context(req, conversation_id=name))
    own.purged_at = own.created_at
    own.save(update_fields=["purged_at"])
    with pytest.raises(AccessDenied):
        resolver.resolve(context(req, conversation_id="own"))
    with pytest.raises(AccessDenied):
        resolver.resolve(context(bearer(), conversation_id="own"))


class OwnedDelegationVerifier:
    def __init__(self, mapping):
        self.mapping = mapping
        self.calls = []

    def authorize(self, *, principal, handle, seat_id, project_id, conversation_id):
        self.calls.append((principal, handle, seat_id, project_id, conversation_id))
        owner, authorized_agent = self.mapping[handle]
        if owner != principal:
            raise AccessDenied("delegation owner mismatch")
        if not authorized_agent:
            raise AccessDenied("delegated agent revoked")
        return authorized_agent


@pytest.mark.django_db
def test_delegation_default_deny_and_server_verified_owner():
    verifier = OwnedDelegationVerifier(
        {
            "delegation-a": (token_principal(TOKEN), "api:authorized-child"),
            "delegation-b": (token_principal(OTHER), "api:other-child"),
        }
    )
    ctx = context(bearer(), delegation_handle="delegation-a")
    with pytest.raises(AccessDenied):
        DjangoMemoryIdentityResolver().resolve(ctx)
    resolver = DjangoMemoryIdentityResolver(delegation_verifier=verifier)
    assert resolver.resolve(ctx).agent_id == "api:authorized-child"
    with pytest.raises(AccessDenied):
        resolver.resolve(context(bearer(), delegation_handle="delegation-b"))
    with pytest.raises(AccessDenied):
        resolver.resolve(context(bearer(), delegation_handle="unrecorded"))
    assert verifier.calls[0][0] == token_principal(TOKEN)


@pytest.mark.django_db
def test_malicious_delegation_return_cannot_invent_agent():
    class InvalidVerifier:
        def authorize(self, **_kwargs):
            return " malicious "

    with pytest.raises(AccessDenied):
        DjangoMemoryIdentityResolver(delegation_verifier=InvalidVerifier()).resolve(
            context(bearer(), delegation_handle="any")
        )


@pytest.mark.django_db
def test_identity_grant_revocation_is_observed_on_next_resolution(settings):
    resolver = DjangoMemoryIdentityResolver()
    ctx = context(bearer())
    assert resolver.resolve(ctx).principal_id == token_principal(TOKEN)
    del settings.LOCAL_MEMORY_BINDINGS[token_principal(TOKEN)]
    with pytest.raises(AccessDenied):
        resolver.resolve(ctx)


@pytest.mark.django_db
def test_section_membership_removal_immediately_denies_project():
    principal = token_principal(TOKEN)
    member(principal, PROJECT)
    resolver = DjangoMemoryIdentityResolver()
    ctx = context(bearer(), project_id=PROJECT)
    assert resolver.resolve(ctx).project_id == PROJECT
    UserPreference.objects.filter(principal=principal).delete()
    with pytest.raises(AccessDenied):
        resolver.resolve(ctx)


@pytest.mark.django_db
def test_combined_session_and_token_identity_is_ambiguous(settings):
    user = get_user_model().objects.create_user(username="alice", password="unused")
    settings.LOCAL_MEMORY_BINDINGS["user:alice"] = {
        "seat": API_AGENT_RAIL_ID,
        "global": True,
        "projects": [],
    }
    req = RequestFactory().get("/v1/memory/", HTTP_AUTHORIZATION=f"Bearer {TOKEN}")
    req.session = SessionStore()
    req.user = user
    login(req, user, backend="django.contrib.auth.backends.ModelBackend")
    with pytest.raises(AccessDenied):
        DjangoMemoryIdentityResolver().resolve(context(req))


@pytest.mark.django_db
def test_database_grant_failure_is_a_sanitized_denial(monkeypatch):
    from swarm.core import local_memory

    def bad_grant(_principal):
        raise RuntimeError("postgres://hidden-credential")

    monkeypatch.setattr(local_memory, "grant_for", bad_grant)
    with pytest.raises(AccessDenied) as error:
        DjangoMemoryIdentityResolver().resolve(context(bearer()))
    assert "postgres://" not in str(error.value)


@pytest.mark.django_db
def test_database_section_failure_is_a_sanitized_denial(monkeypatch):
    from swarm.core import local_memory

    def failed_section(_principal, _project):
        raise RuntimeError("postgres://hidden-credential")

    monkeypatch.setattr(local_memory, "_section_project_matches", failed_section)
    with pytest.raises(AccessDenied) as error:
        DjangoMemoryIdentityResolver().resolve(context(bearer(), project_id=PROJECT))
    assert "postgres://" not in str(error.value)


@pytest.mark.django_db
def test_tenant_identity_with_newline_is_not_valid(settings):
    settings.SWARM_MEMORY_TENANT_ID = "tenant\ninjected"
    with pytest.raises(AuthenticationRequired):
        DjangoMemoryIdentityResolver().resolve(context(bearer()))


@pytest.mark.django_db
@pytest.mark.parametrize(
    "authorization,api_key",
    [
        (f"Bearer {TOKEN}", OTHER),
        (f"Bearer {TOKEN}", "revoked-fixture-token"),
        ("Bearer", TOKEN),
        ("Basic ignored", TOKEN),
        (f"Bearer {TOKEN} extra", TOKEN),
        (f"Bearer {TOKEN}", ""),
        ("", TOKEN),
        (f"Bearer {TOKEN}", "non-ascii-\N{SNOWMAN}"),
    ],
)
def test_conflicting_or_malformed_credential_headers_fail_closed(
    authorization, api_key
):
    request = RequestFactory().get(
        "/v1/memory/", HTTP_AUTHORIZATION=authorization, HTTP_X_API_KEY=api_key
    )
    with pytest.raises((AuthenticationRequired, AccessDenied)):
        DjangoMemoryIdentityResolver().resolve(context(request))


@pytest.mark.django_db
@pytest.mark.parametrize(
    "headers",
    [
        {"HTTP_AUTHORIZATION": f"Bearer {TOKEN}"},
        {"HTTP_X_API_KEY": TOKEN},
        {"HTTP_AUTHORIZATION": f"Bearer {TOKEN}", "HTTP_X_API_KEY": TOKEN},
    ],
)
def test_single_or_matching_credential_headers_preserve_identity(headers):
    request = RequestFactory().get("/v1/memory/", **headers)
    identity = DjangoMemoryIdentityResolver().resolve(context(request))
    assert identity.principal_id == token_principal(TOKEN)


@pytest.mark.django_db
@pytest.mark.parametrize(
    "headers",
    [
        {"HTTP_AUTHORIZATION": f"Bearer {TOKEN}"},
        {"HTTP_X_API_KEY": TOKEN},
        {"HTTP_X_API_KEY": ""},
    ],
)
def test_session_cannot_hide_unverified_credential_headers(settings, headers):
    user = get_user_model().objects.create_user(
        username="session-only", password="unused"
    )
    settings.LOCAL_MEMORY_BINDINGS["user:session-only"] = {
        "seat": API_AGENT_RAIL_ID,
        "global": True,
        "projects": [],
    }
    settings.SWARM_API_KEYS = []
    settings.SWARM_API_KEY = None
    request = RequestFactory().get("/v1/memory/", **headers)
    request.session = SessionStore()
    request.user = user
    login(request, user, backend="django.contrib.auth.backends.ModelBackend")
    with pytest.raises(AuthenticationRequired):
        DjangoMemoryIdentityResolver().resolve(context(request))
    for header in headers:
        request.META.pop(header)
    assert (
        DjangoMemoryIdentityResolver().resolve(context(request)).principal_id
        == "user:session-only"
    )


@pytest.mark.django_db
def test_invalid_unicode_header_is_sanitized_authentication_failure():
    request = RequestFactory().get(
        "/v1/memory/", HTTP_AUTHORIZATION=f"Bearer {TOKEN}", HTTP_X_API_KEY="\ud800"
    )
    with pytest.raises(AuthenticationRequired) as error:
        DjangoMemoryIdentityResolver().resolve(context(request))
    assert str(error.value) == "invalid API credential header"
