"""REQ-138 — hop a swarm thread onto a new CLI/API backend.

GET  /v1/cli-sessions/hop/   capability matrix + defaults
POST /v1/cli-sessions/hop/   {agent, from_cli, to_cli, conversation_id?, mode?, ...}
"""

from __future__ import annotations

import logging

from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import extend_schema
from rest_framework import status
from rest_framework.response import Response
from rest_framework.views import APIView

from swarm.views.cli_sessions_api import _is_operator, _lists_host_store

from swarm.auth import api_permission_classes
from swarm.core.chat_store import normalize_agent_id, user_key_for
from swarm.core.cli_catalog import cli_from_rail_id

logger = logging.getLogger(__name__)


def _user_key(request) -> str:
    user = getattr(request, "user", None)
    if user is not None and getattr(user, "is_authenticated", False):
        try:
            return user_key_for(user)
        except Exception:
            logger.exception("Could not resolve user_key")
    return "u0"


def _resolve_cli(agent_id: str, cli: str | None) -> str:
    raw = (cli or "").strip()
    if raw:
        return normalize_agent_id(raw)
    mapped = cli_from_rail_id(agent_id)
    if mapped:
        return mapped
    if agent_id == "cli_agent":
        return "grok"
    return normalize_agent_id(agent_id)


def _swarm_config() -> dict:
    try:
        from swarm.core.llm_task_routing import load_swarm_config

        cfg = load_swarm_config()
        return cfg if isinstance(cfg, dict) else {}
    except Exception:
        return {}


class CliSessionHopAPIView(APIView):
    """GET matrix / POST hop — same swarm conversation, always a new backend session."""

    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(
        operation_id="v1_cli_sessions_hop_capabilities",
        summary="CLI/API hop capability matrix (export vs summary inject)",
        responses={200: OpenApiTypes.OBJECT},
    )
    def get(self, request, *_args, **_kwargs):
        from swarm.core.cli_session_hop import hop_defaults

        return Response(hop_defaults(), status=status.HTTP_200_OK)

    @extend_schema(
        operation_id="v1_cli_sessions_hop",
        summary="Start a new backend session and seed it with prior swarm context",
        responses={200: OpenApiTypes.OBJECT, 400: OpenApiTypes.OBJECT, 403: OpenApiTypes.OBJECT},
    )
    def post(self, request, *_args, **_kwargs):
        from swarm.core.cli_session_hop import hop_backend

        body = request.data if isinstance(request.data, dict) else {}
        agent = normalize_agent_id(
            str(body.get("agent") or body.get("agent_id") or "cli_agent")
        )
        from_cli = _resolve_cli(
            agent, body.get("from_cli") if isinstance(body.get("from_cli"), str) else None
        )
        raw_to = body.get("to_cli") or body.get("cli")
        to_cli = _resolve_cli(agent, raw_to if isinstance(raw_to, str) else None)
        to_agent_raw = body.get("to_agent")
        if isinstance(to_agent_raw, str) and to_agent_raw.strip():
            to_agent_resolved = normalize_agent_id(to_agent_raw.strip())
            if to_agent_resolved and to_agent_resolved != agent:
                to_cli = to_agent_resolved
        conversation_id = ""
        raw_cid = body.get("conversation_id") or body.get("from_conversation_id")
        if isinstance(raw_cid, str):
            conversation_id = raw_cid.strip()
        import_ids = [body[key] for key in ("import_session_id", "session_id") if key in body]
        if any(not isinstance(value, str) or not value.strip() for value in import_ids):
            return Response({"error": "Provide a valid selected session ID."}, status=400)
        normalized_ids = {value.strip() for value in import_ids}
        if len(normalized_ids) > 1:
            return Response({"error": "Selected session IDs differ."}, status=400)
        import_sid = next(iter(normalized_ids), None)
        config = _swarm_config()
        if import_sid and _lists_host_store(from_cli, config) and not _is_operator(request):
            return Response(
                {"error": "Not permitted to import a provider session."},
                status=status.HTTP_403_FORBIDDEN,
            )
        imported = body.get("imported_messages")
        if "imported_messages" in body and not isinstance(imported, list):
            return Response({"error": "Provide a list of transcript turns."}, status=400)
        kind = str(body.get("kind") or "cli").strip().lower()
        # cross-kind destination (cli | api | remote). Falls back to the
        # legacy ``kind`` field so existing CLI/API callers are unchanged.
        to_kind = body.get("to_kind") or body.get("from_kind") and kind
        if not isinstance(to_kind, str) or not to_kind.strip():
            to_kind = kind
        to_label = body.get("to_label")
        to_label = to_label.strip() if isinstance(to_label, str) else None
        from_label = body.get("from_label")
        from_label = from_label.strip() if isinstance(from_label, str) else None
        from_agent = body.get("from_agent") or body.get("from_blueprint")
        from_agent = from_agent.strip() if isinstance(from_agent, str) else None
        user = getattr(request, "user", None)
        phase = body.get("preference_phase") or ""
        if phase not in ("", "preview", "confirm", "restore"):
            return Response({"error": "Invalid provider switch phase."}, status=400)
        if phase:
            from swarm.middleware import is_shared_preview_user

            if not getattr(user, "is_authenticated", False) or is_shared_preview_user(user):
                return Response({"error": "The provider switch requires a private signed-in conversation."}, status=403)
        proof = body.get("proof") or ""
        model = body.get("destination_model") or ""
        if phase and (not isinstance(proof, str) or not isinstance(model, str) or len(model) > 255):
            return Response({"error": "Invalid provider switch details."}, status=400)
        strategy = body.get("preference_strategy") or "direct"
        if phase and strategy not in ("direct", "configured", "previous"):
            return Response({"error": "Unknown handoff strategy."}, status=400)
        from contextlib import nullcontext
        from swarm.core.chat_compact import CompactError
        from swarm.core.cli_session_hop import claim_preference_route, restore_preference_source

        user_key = _user_key(request)
        claim = (
            claim_preference_route(user_key, conversation_id)
            if phase in ("confirm", "restore") else nullcontext(True)
        )
        try:
            with claim as admitted:
                if not admitted:
                    return Response({"error": "Wait for the current CLI turn to finish."}, status=409)
                if phase == "restore":
                    return Response(restore_preference_source(
                        user, user_key, agent, conversation_id, proof, config,
                    ))
                payload = hop_backend(
                    user_key,
                    agent,
                    from_cli=from_cli,
                    to_cli=to_cli,
                    conversation_id=conversation_id,
                    mode=body.get("mode") or body.get("hop_mode") or "",
                    token_budget=body.get("token_budget") or body.get("hop_token_budget"),
                    import_session_id=import_sid,
                    imported_messages=imported,
                    strict_transcript_import=True,
                    kind=kind,
                    to_kind=to_kind,
                    to_label=to_label,
                    from_label=from_label,
                    from_agent=from_agent,
                    config=config,
                    user=user,
                    preference_phase=phase,
                    proof=proof,
                    destination_model=model,
                    preference_strategy=strategy,
                )
        except CompactError as exc:
            return Response({"error": str(exc)}, status=exc.status)
        except ValueError as exc:
            return Response({"error": str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        except OSError:
            logger.exception("Failed to hop %s → %s for %s", from_cli, to_cli, agent)
            return Response(
                {"error": "Could not hop session."},
                status=status.HTTP_500_INTERNAL_SERVER_ERROR,
            )
        return Response(payload, status=status.HTTP_200_OK)
