"""GET /v1/providers/catalog/ — the vendor catalogue, served.

The point of this endpoint is that the SPA has no vendor list of its own. Five
of them used to exist and all five drifted; every consumer now renders what this
returns, so adding a vendor is one edit in ``swarm.core.provider_vendors``.

Nothing here is a secret. ``api_key_env_hint`` is an environment variable
**name** — the credential reference OpenRig stores — never a value.
"""

from __future__ import annotations

from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import extend_schema
from rest_framework.response import Response
from rest_framework.views import APIView

from swarm.auth import api_permission_classes
from swarm.core import provider_vendors


class ProviderVendorCatalogView(APIView):
    """Read-only. There is no write path: a vendor row is code, not config."""

    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(
        operation_id="v1_providers_catalog_get",
        summary="Vendor catalogue: every provider, its label, glyph, env-var hint",
        responses={200: OpenApiTypes.OBJECT},
    )
    def get(self, _request, *_args, **_kwargs):
        return Response(provider_vendors.catalog_payload())