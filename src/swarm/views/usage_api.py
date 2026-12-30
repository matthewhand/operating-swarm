"""REST endpoints for #2769 usage snapshots and quota limits.

GET     /v1/usage/summary/     per-provider and optional per-session usage snapshots
GET     /v1/usage/limits/      configured provider and session quota limits
PUT     /v1/usage/limits/      update provider and/or session quota limits

Responses never include secrets or api_key values.
"""

from __future__ import annotations

import logging
from typing import Any

from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import extend_schema
from rest_framework import status
from rest_framework.response import Response
from rest_framework.views import APIView

from swarm.auth import api_permission_classes
from swarm.core import usage_guardrails

logger = logging.getLogger(__name__)

_SECRET_KEYS = frozenset({"api_key", "apikey", "secret", "token", "password", "authorization"})


def _opt_float(raw: Any, field_name: str) -> float | None:
    if raw is None or raw == "":
        return None
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise ValueError(f"{field_name} must be a number or null.")
    value = float(raw)
    if value < 0:
        raise ValueError(f"{field_name} must be non-negative.")
    return value


def _opt_int(raw: Any, field_name: str) -> int | None:
    if raw is None or raw == "":
        return None
    if isinstance(raw, bool) or not isinstance(raw, int):
        raise ValueError(f"{field_name} must be an integer or null.")
    if raw < 0:
        raise ValueError(f"{field_name} must be non-negative.")
    return raw


def _limits_payload() -> dict[str, Any]:
    provider_limits, session_limit = usage_guardrails.get_quota_limits()
    return {
        "object": "usage_limits",
        "providers": [
            usage_guardrails.serialize_provider_limit(provider_limits[pid])
            for pid in sorted(provider_limits.keys())
        ],
        "session_limit": usage_guardrails.serialize_session_limit(session_limit),
        "note": "Empty values mean no limit.",
    }


def _parse_provider_limit(raw: Any) -> usage_guardrails.ProviderQuotaLimit:
    if not isinstance(raw, dict):
        raise ValueError("Each provider limit entry must be an object.")
    provider_id = raw.get("provider_id") or raw.get("provider")
    if not isinstance(provider_id, str) or not provider_id.strip():
        raise ValueError("provider_id must be a non-empty string.")
    unit = str(raw.get("unit") or "tokens").strip().lower()
    if unit not in {"tokens", "usd", "percent"}:
        raise ValueError(f"Unsupported unit: {unit!r}. Use tokens, usd, or percent.")
    window_seconds = _opt_float(raw.get("window_seconds"), "window_seconds")
    return usage_guardrails.ProviderQuotaLimit(
        provider_id=provider_id.strip(),
        unit=unit,
        soft_warning=_opt_float(raw.get("soft_warning"), "soft_warning"),
        hard_stop=_opt_float(raw.get("hard_stop"), "hard_stop"),
        fanout_hard_stop=_opt_float(raw.get("fanout_hard_stop"), "fanout_hard_stop"),
        window_seconds=window_seconds if window_seconds is not None else 86400.0 * 7,
    )


def _parse_session_limit(raw: Any) -> usage_guardrails.SessionQuotaLimit | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError("session_limit must be an object or null.")
    ratio_raw = raw.get("soft_warning_ratio", 0.75)
    ratio = _opt_float(ratio_raw, "soft_warning_ratio")
    return usage_guardrails.SessionQuotaLimit(
        max_tokens=_opt_int(raw.get("max_tokens"), "max_tokens"),
        max_usd=_opt_float(raw.get("max_usd"), "max_usd"),
        max_context_percent=_opt_float(raw.get("max_context_percent"), "max_context_percent"),
        soft_warning_ratio=ratio if ratio is not None else 0.75,
    )


class UsageSummaryView(APIView):
    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(
        operation_id="v1_usage_summary_get",
        summary="Return per-provider and optional per-session usage snapshots",
        responses={200: OpenApiTypes.OBJECT},
    )
    def get(self, request, *_args, **_kwargs):
        session_id = str(request.query_params.get("session_id") or "").strip()
        raw_window = request.query_params.get("window_seconds")
        window_seconds = 86400.0 * 7
        if raw_window not in (None, ""):
            try:
                parsed = float(raw_window)
                if parsed < 0:
                    raise ValueError("window_seconds must be non-negative.")
                window_seconds = parsed
            except (TypeError, ValueError):
                return Response(
                    {"error": "window_seconds must be a non-negative number."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
        summary = usage_guardrails.build_usage_summary(
            session_id=session_id,
            window_seconds=window_seconds,
        )
        return Response(summary)


class UsageLimitsView(APIView):
    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(
        operation_id="v1_usage_limits_get",
        summary="Read configured provider and session quota limits",
        responses={200: OpenApiTypes.OBJECT},
    )
    def get(self, _request, *_args, **_kwargs):
        return Response(_limits_payload())

    @extend_schema(
        operation_id="v1_usage_limits_put",
        summary="Update provider and/or session quota limits",
        responses={200: OpenApiTypes.OBJECT, 400: OpenApiTypes.OBJECT},
    )
    def put(self, request, *_args, **_kwargs):
        body = request.data
        if not isinstance(body, dict):
            return Response(
                {"error": "Request body must be a JSON object."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        # Never persist or echo secret fields.
        if _SECRET_KEYS.intersection({str(k).lower() for k in body.keys()}):
            return Response(
                {"error": "Secret fields such as api_key are not accepted on this endpoint."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        provider_limits: dict[str, usage_guardrails.ProviderQuotaLimit] | None = None
        session_limit: usage_guardrails.SessionQuotaLimit | None = None
        update_session = "session_limit" in body
        replace = bool(body.get("replace", False))
        try:
            if "providers" in body:
                raw_providers = body["providers"]
                provider_limits = {}
                if isinstance(raw_providers, list):
                    for item in raw_providers:
                        rule = _parse_provider_limit(item)
                        provider_limits[rule.provider_id] = rule
                elif isinstance(raw_providers, dict):
                    for pid, item in raw_providers.items():
                        merged = dict(item) if isinstance(item, dict) else {}
                        merged.setdefault("provider_id", pid)
                        rule = _parse_provider_limit(merged)
                        provider_limits[rule.provider_id] = rule
                else:
                    raise ValueError("providers must be a list or object.")
            if update_session:
                session_limit = _parse_session_limit(body.get("session_limit"))
            usage_guardrails.set_quota_limits(
                provider_limits=provider_limits,
                session_limit=session_limit,
                update_session_limit=update_session,
                replace=replace,
            )
        except ValueError as exc:
            return Response({"error": str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        return Response(_limits_payload())
