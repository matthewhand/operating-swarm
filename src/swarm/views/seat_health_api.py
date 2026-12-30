"""Seat health API — one honest verdict for API, CLI and remote seats.

Batch-shaped on purpose: the frontend polls every seat it shows, so one request
per tick beats one per seat. The probe itself is cached in
:mod:`swarm.core.seat_health`, so a chatty client costs nothing extra.
"""

from __future__ import annotations

from typing import Any

from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import OpenApiParameter, extend_schema
from rest_framework.response import Response
from rest_framework.views import APIView

from swarm.auth import api_permission_classes
from swarm.core.seat_doctor import MAX_SEATS
from swarm.core.seat_health import VALID_KINDS
from swarm.throttling import (
    HealthProbeAnonRateThrottle,
    HealthProbeUserRateThrottle,
)


from swarm.core.cli_probe_policy import allowed_http_clis as _allowed_http_clis
from swarm.core.cli_probe_policy import safe_http_cli_name as _safe_http_cli_name


def _sanitize_http_batch(raw_seats: list[Any], allowed_clis: set[str]) -> list[dict[str, Any]]:
    sanitized: list[dict[str, Any]] = []
    for item in raw_seats:
        if not isinstance(item, dict):
            continue
        kind = str(item.get("kind") or "").strip().lower()
        seat_id = str(item.get("seat_id") or item.get("id") or "").strip()
        row: dict[str, Any] = {"kind": kind, "seat_id": seat_id}
        if kind == "cli":
            raw_cli = item.get("cli")
            target = raw_cli if raw_cli not in (None, "") else seat_id
            safe_cli = _safe_http_cli_name(target, allowed_clis)
            if safe_cli is None:
                # Reject untrusted/path-bearing CLI names before probing; keep seat_id intact.
                row["cli"] = "__untrusted_http_cli__"
            elif raw_cli not in (None, ""):
                row["cli"] = safe_cli
        sanitized.append(row)
    return sanitized


class SeatHealthBatchView(APIView):
    """Probe many seats at once.

    POST /v1/seats/health
      body: {"seats": [{"kind": "api|cli|remote", "seat_id": "...", ...}], "force": false}
      -> 200 {"object": "seat_health_batch", "results": [{seat_id, kind, state,
          reason, latency_ms, checked_at, broken}, ...]}

    A broken seat is reported, never raised: this is a status poll.
    """

    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    # This poll is a POST -- it names the seats to probe in a body, because the
    # rail batches a whole tick into one request -- so the method-keyed read
    # split cannot reach it and it was charged to the `anon` write budget, the
    # same bucket as /v1/responses and the operator's own actions. A poll's rate
    # is a function of fleet size rather than user activity, so a large fleet
    # throttled the user for traffic they did not generate. Its own scope is
    # finite, so a pathological poll loop is still capped rather than exempt.
    throttle_classes = [
        HealthProbeAnonRateThrottle,
        HealthProbeUserRateThrottle,
    ]

    @extend_schema(
        operation_id="v1_seats_health",
        summary="Probe API/CLI/remote seats for reachability (never raises).",
        request=OpenApiTypes.OBJECT,
        responses={200: OpenApiTypes.OBJECT},
    )
    def post(self, request, *_args, **_kwargs) -> Response:
        from swarm.core import seat_health

        body: Any = request.data if isinstance(request.data, dict) else {}
        raw_seats = body.get("seats")
        if not isinstance(raw_seats, list):
            raw_seats = []
        allowed_clis = _allowed_http_clis()
        clean_seats = _sanitize_http_batch(raw_seats, allowed_clis)
        untrusted = {
            idx
            for idx, item in enumerate(clean_seats)
            if item.get("kind") == "cli" and item.get("cli") == "__untrusted_http_cli__"
        }
        probe_input = [
            {"kind": item["kind"], "seat_id": item["seat_id"]}
            if idx in untrusted
            else item
            for idx, item in enumerate(clean_seats)
        ]
        results: list[dict[str, Any]] = []
        raw_results = seat_health.probe_seats(
            [item for idx, item in enumerate(clean_seats) if idx not in untrusted],
            force=bool(body.get("force")),
        )
        res_iter = iter(raw_results)
        for idx, item in enumerate(probe_input):
            if idx in untrusted:
                results.append(
                    seat_health.SeatVerdict(
                        seat_id=item["seat_id"],
                        kind="cli",
                        state=seat_health.STATE_UNKNOWN,
                        reason="CLI probe over HTTP is limited to known catalog or configured CLIs",
                    ).as_dict()
                )
            else:
                row = next(res_iter, None)
                if row is not None:
                    results.append(row)
        return Response(
            {
                "object": "seat_health_batch",
                "results": results,
                "checked": len(results),
                "broken": sum(1 for row in results if row.get("broken")),
            }
        )


class SeatDoctorView(APIView):
    """The seat doctor over HTTP, so the UI can ask the same question the CLI can.

    GET /v1/seats/doctor?kind=remote&deep=1&limit=50
      -> 200 the ``seat_doctor`` report payload, unchanged.

    This is the *diagnostic*, and it is deliberately NOT the same signal as the
    batch probe above. Do not merge them:

    * a batch probe is cheap liveness, polled every 60s, and its ``broken`` verdict
      is what the rail's ``⚠ broken`` label is allowed to claim;
    * the doctor is a bounded, evidence-backed audit that buckets a fault and names
      the remediation, and whose ``ok`` verdict is stricter than the probe's (only a
      *proved turn* is ``ok``; a ``--version`` and a health GET are ``unverified``).

    Writing doctor verdicts into the liveness store would let a 40-second audit
    silently relabel the rail, which is the exact false-positive failure this
    module exists to prevent. The two stay separate and the caller decides.

    Read-only and never polled: a client must ask for it, and it is bounded by
    :data:`swarm.core.seat_doctor.MAX_SEATS` seats and 8 workers.
    """

    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(
        operation_id="v1_seats_doctor",
        summary="Audit every api/cli/remote seat and return bucket + remediation.",
        parameters=[
            OpenApiParameter(
                name="kind",
                type=str,
                many=True,
                required=False,
                description="Repeatable: api | cli | remote. Omit for all.",
            ),
            OpenApiParameter(
                name="deep",
                type=bool,
                required=False,
                description="Spend a real round trip per seat (slower, more evidence).",
            ),
            OpenApiParameter(
                name="limit", type=int, required=False, description=f"Max seats (default {MAX_SEATS})."
            ),
        ],
        responses={200: OpenApiTypes.OBJECT, 400: OpenApiTypes.OBJECT},
    )
    def get(self, request, *_args, **_kwargs) -> Response:
        from swarm.core.seat_doctor import report_payload

        raw_kinds = request.query_params.getlist("kind")
        kinds = [str(k).strip().lower() for k in raw_kinds if str(k).strip()]
        unknown = sorted({k for k in kinds if k not in VALID_KINDS})
        if unknown:
            return Response(
                {
                    "error": f"unknown kind(s): {', '.join(unknown)}",
                    "valid": sorted(VALID_KINDS),
                },
                status=400,
            )

        raw_limit = request.query_params.get("limit")
        if raw_limit in (None, ""):
            limit = MAX_SEATS
        else:
            try:
                limit = int(raw_limit)
            except (TypeError, ValueError):
                return Response({"error": f"limit must be an integer, got {raw_limit!r}"}, status=400)
            # A limit of 0 or a negative one would silently mean "audit nothing",
            # which reads as "everything is fine". Clamp instead of honouring it.
            limit = max(1, min(limit, MAX_SEATS))

        deep_raw = str(request.query_params.get("deep") or "").strip().lower()
        deep = deep_raw in {"1", "true", "yes", "on"}

        return Response(report_payload(deep=deep, limit=limit, kinds=kinds or None))


class SeatHealthView(APIView):
    """Probe one seat.

    POST /v1/seats/<kind>/<seat_id>/health -> the same row shape as a batch item.
    """

    # Same reasoning as the batch view: a POST, so the read split cannot reach
    # it, and its rate tracks fleet size rather than anything the user did.
    throttle_classes = [
        HealthProbeAnonRateThrottle,
        HealthProbeUserRateThrottle,
    ]

    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(
        operation_id="v1_seat_health",
        summary="Probe one seat (kind = api | cli | remote).",
        request=OpenApiTypes.OBJECT,
        responses={200: OpenApiTypes.OBJECT, 404: OpenApiTypes.OBJECT},
    )
    def post(self, request, kind: str, seat_id: str, *_args, **_kwargs) -> Response:
        from swarm.core import seat_health

        body: Any = request.data if isinstance(request.data, dict) else {}
        norm_kind = (kind or "").strip().lower()
        kwargs: dict[str, Any] = {}
        if norm_kind == "cli":
            allowed_clis = _allowed_http_clis()
            raw_cli = body.get("cli")
            target = raw_cli if raw_cli not in (None, "") else seat_id
            safe_cli = _safe_http_cli_name(target, allowed_clis)
            if safe_cli is None:
                verdict = seat_health.SeatVerdict(
                    seat_id=(seat_id or "").strip(),
                    kind="cli",
                    state=seat_health.STATE_UNKNOWN,
                    reason="CLI probe over HTTP is limited to known catalog or configured CLIs",
                )
                return Response({"object": "seat_health", **verdict.as_dict()})
            if raw_cli not in (None, ""):
                kwargs["cli"] = safe_cli
        verdict = seat_health.probe_seat(
            norm_kind or kind,
            seat_id,
            force=bool(body.get("force")),
            **kwargs,
        )
        return Response({"object": "seat_health", **verdict.as_dict()})
