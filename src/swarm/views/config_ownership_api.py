"""REST surface for config ownership (Full coverage / hybrid).

GET    /v1/config-ownership/              inventory + decision + force-env
GET    /v1/config/sections/<section>/     redacted WebUI-owned section
PATCH  /v1/config/sections/<section>/     persist WebUI-owned section

Out-of-partition keys (secrets, HOST/PORT, DJANGO_*) are refused.
Plaintext secrets are refused. Responses never include secret values.
"""

from __future__ import annotations

import logging
from typing import Any

from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import extend_schema, inline_serializer
from rest_framework import serializers, status
from rest_framework.response import Response
from rest_framework.views import APIView

from swarm.auth import api_permission_classes
from swarm.core import config_ownership as ownership
from swarm.core import llm_connection_policy
from swarm.core import llm_profile_credentials
from swarm.core import remotes as remotes_core

logger = logging.getLogger(__name__)


def _error_response(exc: ownership.ConfigOwnershipError) -> Response:
    return Response(
        {"error": str(exc), "code": exc.code},
        status=exc.status,
    )


class ConfigOwnershipView(APIView):
    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(
        operation_id="v1_config_ownership_get",
        summary="Config ownership inventory (Full coverage / secrets env-only)",
        responses={200: OpenApiTypes.OBJECT},
    )
    def get(self, _request, *_args, **_kwargs):
        try:
            return Response(ownership.ownership_payload())
        except Exception:
            logger.exception("Failed to load config ownership inventory")
            return Response(
                {"error": "failed to load config ownership"},
                status=status.HTTP_500_INTERNAL_SERVER_ERROR,
            )


class ConfigSectionView(APIView):
    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(
        operation_id="v1_config_section_get",
        summary="Read one WebUI-owned swarm_config section (secrets redacted)",
        responses={200: OpenApiTypes.OBJECT, 403: OpenApiTypes.OBJECT},
    )
    def get(self, _request, section: str, *_args, **_kwargs):
        try:
            data = ownership.public_section(section)
        except ownership.ConfigOwnershipError as exc:
            return _error_response(exc)
        return Response(
            {
                "object": "config_section",
                "section": section,
                "partition": "webui",
                "advanced": section in ownership.ADVANCED_SECTIONS,
                "settings_section": ownership.SETTINGS_PANES.get(section, "system"),
                "data": data,
                "force_env": ownership.force_env_enabled(),
            }
        )

    @extend_schema(
        operation_id="v1_config_section_patch",
        summary="Persist one WebUI-owned swarm_config section",
        request=inline_serializer(
            name="ConfigSectionPatchRequest",
            fields={
                "entries": serializers.DictField(required=False),
                "upsert": serializers.DictField(required=False),
                "delete": serializers.ListField(required=False, child=serializers.CharField()),
            },
        ),
        responses={200: OpenApiTypes.OBJECT, 400: OpenApiTypes.OBJECT, 403: OpenApiTypes.OBJECT},
    )
    def patch(self, request, section: str, *_args, **_kwargs):
        body = request.data if isinstance(request.data, dict) else {}
        if not any(key in body for key in ("entries", "upsert", "delete")):
            return Response(
                {"error": "Provide at least one of entries, upsert, delete."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        delete = body.get("delete") if "delete" in body else None
        if delete is not None and not isinstance(delete, (list, str)):
            return Response(
                {"error": "delete must be a name or a list of names."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        entries = body.get("entries") if "entries" in body else None
        upsert = body.get("upsert") if "upsert" in body else None
        if entries is not None and not isinstance(entries, dict):
            return Response({"error": "entries must be an object."}, status=status.HTTP_400_BAD_REQUEST)
        if upsert is not None and not isinstance(upsert, dict):
            return Response({"error": "upsert must be an object."}, status=status.HTTP_400_BAD_REQUEST)
        # #1828 — this is the write path the Settings LLM-profile form uses, and
        # it replaces each profile dict wholesale. Without this, editing a
        # profile's base URL erased its stored credential even though the client
        # never mentioned one: the upserted dict simply had no `api_key`. The
        # rule is the same one `POST /v1/llm-profiles/` applies — an absent or
        # blank credential keeps what is stored.
        # #1817 — the three connection fields (`enabled`, `model_ids`,
        # `prefix_id`) need the same non-destructive merge, for the same reason.
        # A save through this path must not switch a connection off, empty its
        # allowlist or strip its prefix by omission.
        # `is_llm_upsert`, not `stored_llm is not None`: an empty config has no
        # `llm` section at all, and that is exactly the case where the merge has
        # the most work to do. The original condition was `stored_cfg.get("llm")`
        # being *passed in* as `None`, which both merge helpers read as `{}`.
        stored_llm: Any = None
        merge_llm = section == "llm" and isinstance(upsert, dict) and bool(upsert)
        if merge_llm:
            # The *raw* stored section, not the redacted view: this is a merge,
            # not a response, and it must read the reference as it was written.
            # `None` resolves the same default path `persist_webui_section` uses.
            stored_cfg, _ = remotes_core.load_raw_config()
            stored_llm = stored_cfg.get("llm")
        try:
            if merge_llm:
                upsert = llm_connection_policy.merge_section_fields(
                    stored_llm,
                    llm_profile_credentials.merge_section_upsert(stored_llm, upsert),
                )
            data, path = ownership.persist_webui_section(
                section,
                entries=entries,
                upsert=upsert,
                delete=delete,
            )
        except llm_connection_policy.ConnectionPolicyError as exc:
            return _error_response(ownership.ConfigOwnershipError(str(exc), code=exc.code))
        except ownership.ConfigOwnershipError as exc:
            return _error_response(exc)
        except OSError:
            logger.exception("Failed to persist config section %s", section)
            return Response(
                {"error": "Failed to persist configuration section."},
                status=status.HTTP_500_INTERNAL_SERVER_ERROR,
            )
        return Response(
            {
                "object": "config_section",
                "section": section,
                "partition": "webui",
                "advanced": section in ownership.ADVANCED_SECTIONS,
                "data": ownership.redact_for_api(data),
                "persisted_to": str(path),
                "force_env": ownership.force_env_enabled(),
            }
        )
