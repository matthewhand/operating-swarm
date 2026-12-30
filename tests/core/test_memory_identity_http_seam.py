"""Offline synthetic DRF entrypoint, never installed in production URLs.

Exercise real authenticators/parsing, then the opt-in resolver. These checks
prove the proposed seam, not existing agent-memory API tenancy or a provider.
"""

from dataclasses import asdict

import pytest
from rest_framework.permissions import AllowAny
from rest_framework.response import Response
from rest_framework.test import APIRequestFactory
from rest_framework.views import APIView

from swarm.auth import StaticTokenAuthentication, token_principal
from swarm.memory.contracts import AccessDenied, AuthenticationRequired
from swarm.memory.django_identity import (
    DjangoMemoryIdentityResolver,
    DjangoMemoryRequestContext,
)

TOKEN = "synthetic-seam-token"
OTHER = "synthetic-other-token"


class MemoryScopeProbe(APIView):
    authentication_classes = [StaticTokenAuthentication]
    # Deliberately permissive: resolver must independently fail closed.
    permission_classes = [AllowAny]

    def post(self, request, project_id=None):
        try:
            identity = DjangoMemoryIdentityResolver().resolve(
                # The project comes from the trusted test route, not request data.
                DjangoMemoryRequestContext(request=request, project_id=project_id)
            )
        except (AuthenticationRequired, AccessDenied):
            return Response({"error": "memory scope denied"}, status=403)
        return Response(asdict(identity))


@pytest.fixture(autouse=True)
def identity_settings(settings):
    settings.ENABLE_API_AUTH = True
    settings.SWARM_MEMORY_TENANT_ID = "synthetic-tenant"
    settings.SWARM_API_KEYS = [TOKEN, OTHER]
    settings.SWARM_API_KEY = TOKEN
    settings.LOCAL_MEMORY_BINDINGS = {
        token_principal(token): {"seat": "api_agent", "global": True, "projects": []}
        for token in (TOKEN, OTHER)
    }


def invoke(body=None, *, project_id=None, **headers):
    request = APIRequestFactory().post(
        "/synthetic-memory-scope/", body or {}, format="json", **headers
    )
    return MemoryScopeProbe.as_view()(request, project_id=project_id)


@pytest.mark.django_db
def test_http_seam_reauthenticates_each_token_and_ignores_identity_headers():
    for token in (TOKEN, OTHER):
        response = invoke(
            HTTP_AUTHORIZATION=f"Bearer {token}",
            HTTP_X_USER_ID="forged-owner",
            HTTP_X_TENANT_ID="forged-tenant",
            HTTP_X_PROJECT_ID="forged-project",
            HTTP_X_SEAT_ID="forged-seat",
        )
        assert response.status_code == 200
        assert response.data == {
            "tenant_id": "synthetic-tenant",
            "principal_id": token_principal(token),
            "project_id": None,
            "conversation_id": None,
            "agent_id": "api_agent",
        }


@pytest.mark.django_db
@pytest.mark.parametrize(
    "selector", ["user_id", "principal_id", "tenant_id", "delegated_principal"]
)
def test_http_seam_rejects_parsed_json_identity_selectors(selector):
    response = invoke({selector: "forged"}, HTTP_AUTHORIZATION=f"Bearer {TOKEN}")
    assert response.status_code == 403


@pytest.mark.django_db
def test_http_seam_denies_missing_rotated_and_ambiguous_credentials(settings):
    assert invoke().status_code == 403
    assert (
        invoke(HTTP_AUTHORIZATION=f"Bearer {TOKEN}", HTTP_X_API_KEY=OTHER).status_code
        == 403
    )
    settings.SWARM_API_KEYS = [OTHER]
    settings.SWARM_API_KEY = OTHER
    assert invoke(HTTP_AUTHORIZATION=f"Bearer {TOKEN}").status_code == 403
    assert invoke(HTTP_AUTHORIZATION=f"Bearer {OTHER}").status_code == 200


@pytest.mark.django_db
@pytest.mark.parametrize(
    "headers",
    [
        {"HTTP_AUTHORIZATION": f"Bearer {TOKEN}", "HTTP_X_API_KEY": OTHER},
        {"HTTP_AUTHORIZATION": f"Bearer {TOKEN}", "HTTP_X_API_KEY": "revoked-key"},
        {"HTTP_AUTHORIZATION": "Bearer revoked-key", "HTTP_X_API_KEY": TOKEN},
        {"HTTP_AUTHORIZATION": "Bearer", "HTTP_X_API_KEY": TOKEN},
    ],
)
def test_http_seam_conflicting_valid_and_revoked_headers_never_fall_back(headers):
    """The permissive DRF view must not accept one valid credential by precedence."""
    assert invoke(**headers).status_code == 403
    # A later unambiguous request must retain its own verified principal.
    clean = invoke(HTTP_AUTHORIZATION=f"Bearer {TOKEN}")
    assert clean.status_code == 200
    assert clean.data["principal_id"] == token_principal(TOKEN)


@pytest.mark.django_db
def test_http_seam_revocation_rechecks_both_headers_and_never_reuses_identity(settings):
    """A previously successful request must not grandfather a rotated API key."""
    before = invoke(HTTP_AUTHORIZATION=f"Bearer {TOKEN}", HTTP_X_API_KEY=TOKEN)
    assert before.status_code == 200
    assert before.data["principal_id"] == token_principal(TOKEN)

    settings.SWARM_API_KEYS = [OTHER]
    settings.SWARM_API_KEY = OTHER
    for headers in (
        {"HTTP_AUTHORIZATION": f"Bearer {TOKEN}"},
        {"HTTP_X_API_KEY": TOKEN},
        {"HTTP_AUTHORIZATION": f"Bearer {TOKEN}", "HTTP_X_API_KEY": TOKEN},
        {"HTTP_AUTHORIZATION": f"Bearer {TOKEN}", "HTTP_X_API_KEY": OTHER},
    ):
        assert invoke(**headers).status_code == 403

    after = invoke(HTTP_X_API_KEY=OTHER)
    assert after.status_code == 200
    assert after.data["principal_id"] == token_principal(OTHER)
    assert after.data["principal_id"] != before.data["principal_id"]


@pytest.mark.django_db
def test_http_seam_project_scope_does_not_cross_identity_or_survive_revocation(
    settings,
):
    """Real DRF authentication + trusted project selection must recheck two grants."""
    from swarm.core.agent_kind import API_AGENT_RAIL_ID
    from swarm.models import UserPreference

    projects = {TOKEN: "/workspace/team-a", OTHER: "/workspace/team-b"}
    for token, project in projects.items():
        principal = token_principal(token)
        settings.LOCAL_MEMORY_BINDINGS[principal]["projects"] = [project]
        UserPreference.objects.update_or_create(
            principal=principal,
            defaults={
                "values": {
                    "rail_sections": {
                        "sections": [
                            {"id": "project", "folder": project, "name": "Project"}
                        ],
                        "membership": {API_AGENT_RAIL_ID: "project"},
                    },
                }
            },
        )

    for token, owned_project in projects.items():
        foreign_project = projects[OTHER if token == TOKEN else TOKEN]
        result = invoke(
            project_id=owned_project,
            HTTP_AUTHORIZATION=f"Bearer {token}",
            HTTP_X_PROJECT_ID=foreign_project,  # Not a trusted project selector.
        )
        assert result.status_code == 200
        assert result.data["project_id"] == owned_project
        assert result.data["principal_id"] == token_principal(token)
        assert (
            invoke(
                project_id=foreign_project,
                HTTP_AUTHORIZATION=f"Bearer {token}",
            ).status_code
            == 403
        )

    # A later request must not reuse a successful earlier project identity.
    UserPreference.objects.filter(principal=token_principal(TOKEN)).delete()
    assert invoke(project_id=projects[TOKEN], HTTP_X_API_KEY=TOKEN).status_code == 403
    assert invoke(project_id=projects[OTHER], HTTP_X_API_KEY=OTHER).status_code == 200
    # Revoking a grant must independently deny the other project.
    settings.LOCAL_MEMORY_BINDINGS[token_principal(OTHER)]["projects"] = []
    assert (
        invoke(
            project_id=projects[OTHER], HTTP_AUTHORIZATION=f"Bearer {OTHER}"
        ).status_code
        == 403
    )
    # Neither revoked identity can select the opposite principal's project.
    assert (
        invoke(
            project_id=projects[OTHER], HTTP_AUTHORIZATION=f"Bearer {TOKEN}"
        ).status_code
        == 403
    )
