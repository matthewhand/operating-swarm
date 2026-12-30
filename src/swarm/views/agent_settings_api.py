"""Per-agent settings API (REQ-65).

GET/PATCH ``/v1/agents/<id>/settings/`` — agent-scoped only. Not global
Settings (Remotes / Retention / Hostname).

``default_model_provider`` / ``default_model`` are the home for a per-agent
default model; ``default_model_resolution`` is what
:mod:`swarm.core.agent_model_default` makes of the four rungs, so a caller
learns *which* rung answered without re-deriving the ladder.

**Concurrency model: per-field merge, not full replace.** ``PATCH`` merges
only the keys it carries into the stored row, so two writers touching
different fields cannot destroy each other's write, and the model default in
particular is not clobbered by a save that happened to be carrying the folder.
Both halves of the model pair are validated as a pair *against the merged
row*, which is what makes two writers of different halves safe too: a provider
that arrives alone is completed by the stored model rather than rejected.
"""

from __future__ import annotations

import logging

from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import extend_schema
from rest_framework import status
from rest_framework.permissions import AllowAny
from rest_framework.response import Response
from rest_framework.views import APIView
from swarm.auth import api_permission_classes

from swarm.core.activity_log import bound_activity_actor, request_actor_id
from swarm.core.agent_model_default import (
    DEFAULT_MODEL_KEY,
    DEFAULT_MODEL_PROVIDER_KEY,
    resolve_agent_model_default,
)
from swarm.core.agent_sessions import (
    create_empty_session,
    existing_default_session,
    import_disk_sessions,
    list_agent_sessions,
    persist_allocated_session,
    session_to_dict,
)
from swarm.core.agent_profile import (
    PACK_SECRET_KEYS,
    PROFILE_BODY_ALIASES,
    PROFILE_FIELD_KEY_SET,
    extract_profile_patch,
    rail_header_fields,
    serialize_template_pack,
)
from swarm.core.agent_settings import (
    KEY_SPECIALTY,
    KEY_RUNTIME_INSTRUCTION,
    KEY_SUGGESTIONS_COUNT,
    get_profile,
    get_settings,
    replace_profile,
    update_profile,
    update_settings,
)
from swarm.core.chat_store import normalize_agent_id
from swarm.core.desktop_pool import KEY_DESKTOP_POOL
from swarm.core.session_policy import allocate_task_session, list_active_task_sessions
from swarm.permissions import HasValidTokenOrSession
from swarm.settings import ENABLE_API_AUTH

logger = logging.getLogger(__name__)

SETTINGS_API_PERMISSIONS = [HasValidTokenOrSession] if ENABLE_API_AUTH else [AllowAny]


def _error(message: str, code: int) -> Response:
    return Response({"error": message}, status=code)


def _installation_default() -> str:
    """``settings.default_llm_profile``, or ``""``. Never raises.

    The settings resource must answer even on an installation with no config
    file at all, so a broken or missing ``swarm_config.json`` degrades to
    "this rung has nothing" rather than a 500 on the GET.
    """
    try:
        from swarm.core import llm_task_routing as routing

        return str(routing.stored_default_profile(routing.load_swarm_config()) or "")
    except Exception:  # pragma: no cover - defensive
        logger.warning("Could not read the installation default model.", exc_info=True)
        return ""


def _known_models() -> set[str] | None:
    """The configured profile ids, or ``None`` when the catalogue is unreadable.

    ``None`` is meaningful: it tells :func:`resolve_agent_model_default` to skip
    the dangling check rather than report every default as dangling. Guessing
    an empty catalogue would turn a healthy default into an error on every read.
    """
    try:
        from swarm.core import llm_task_routing as routing

        return {name for name, _spec in routing.iter_llm_profiles(routing.load_swarm_config())}
    except Exception:  # pragma: no cover - defensive
        logger.warning("Could not read the model profile catalogue.", exc_info=True)
        return None


def _legacy_dropdowns(request, agent_id: str) -> dict:
    """The caller's legacy per-agent dropdown bag for this agent.

    Read-only and deliberately last-but-one in the ladder: it is where an
    operator's per-agent model pick lived before ``default_model`` existed, and
    reporting it as ``source: "preferences"`` is what lets the UI offer the
    migration instead of showing an inherited value as if it were chosen.
    """
    try:
        from swarm.core import user_preferences as prefs

        _user, principal, _guest = prefs.preference_identity(request)
        # Keyed by agent id, because that is the shape
        # `agent_model_default.preferences_default_pair` reads. The reader
        # returns this one agent's row.
        choice = prefs.agent_dropdown_choice(principal, agent_id)
        return {agent_id: choice} if choice else {}
    except Exception:  # pragma: no cover - defensive
        logger.warning("Could not read the legacy dropdown bag.", exc_info=True)
        return {}


def _flatten_default_model(body: dict) -> dict:
    """Accept ``default_model`` as one value or as the ``{provider, model}`` pair.

    A string is the model with no provider, which is the CLI seat's shape and
    the legacy single-id one. The pair is the canonical form: two explicit
    values, because a profile id alone leaves "which provider is this" a
    question the stored value cannot answer.
    """
    if DEFAULT_MODEL_KEY not in body:
        return body
    value = body.get(DEFAULT_MODEL_KEY)
    if not isinstance(value, dict):
        return body
    out = dict(body)
    out.pop(DEFAULT_MODEL_KEY, None)
    out[DEFAULT_MODEL_PROVIDER_KEY] = value.get(DEFAULT_MODEL_PROVIDER_KEY)
    out[DEFAULT_MODEL_KEY] = value.get(DEFAULT_MODEL_KEY)
    return out


def _model_resolution(agent_id: str, settings: dict, request) -> dict:
    return resolve_agent_model_default(
        agent_settings=settings,
        legacy_dropdowns=_legacy_dropdowns(request, agent_id),
        agent_id=agent_id,
        task_profile="",
        installation_default=_installation_default(),
        known_models=_known_models(),
    ).public_dict()


def _payload(agent_id: str, settings: dict, request) -> dict:
    user = getattr(request, "user", None)
    user_key = ""
    try:
        from swarm.core.chat_store import user_key_for

        if user is not None and getattr(user, "is_authenticated", False):
            user_key = user_key_for(user)
    except Exception:
        user_key = ""
    sessions = list_active_task_sessions(user_key, agent_id) if user_key else []
    identity = rail_header_fields(settings.get("profile"))
    return {
        "object": "agent_settings",
        "agent_id": agent_id,
        "new_chat_per_task": bool(settings.get("new_chat_per_task")),
        "use_suggestions": bool(settings.get("use_suggestions")),
        # Already inside the 3-4 contract by the store's own clamp, so the
        # editor renders a number the validator will not refuse.
        KEY_SUGGESTIONS_COUNT: int(settings.get(KEY_SUGGESTIONS_COUNT)),
        "cli_session_id": settings.get("cli_session_id"),
        "remote_session_id": settings.get("remote_session_id"),
        "folder": settings.get("folder"),
        DEFAULT_MODEL_PROVIDER_KEY: settings.get(DEFAULT_MODEL_PROVIDER_KEY) or "",
        DEFAULT_MODEL_KEY: settings.get(DEFAULT_MODEL_KEY) or "",
        # The one-line "what is this agent for". Top-level rather than inside
        # `profile` because it is routing identity, not storefront chrome, and
        # it is already collapsed to one line by the store's own normaliser —
        # so the editor can render exactly what a routing prompt would read.
        KEY_SPECIALTY: settings.get(KEY_SPECIALTY) or "",
        "default_model_resolution": _model_resolution(agent_id, settings, request),
        "speech_mode": settings.get("speech_mode") or "inherit",
        "tts_voice": settings.get("tts_voice") or "",
        "tts_voice_instruction": settings.get("tts_voice_instruction") or "",
        "stt_base_url": settings.get("stt_base_url") or "",
        "stt_model": settings.get("stt_model") or "",
        "stt_api_key_env": settings.get("stt_api_key_env") or "",
        "tts_base_url": settings.get("tts_base_url") or "",
        "tts_model": settings.get("tts_model") or "",
        "tts_api_key_env": settings.get("tts_api_key_env") or "",
        "tts_endpoint_breeze": settings.get("tts_endpoint_breeze") or "",
        "tts_endpoint_primary": settings.get("tts_endpoint_primary") or "",
        "tts_endpoint_fallback": settings.get("tts_endpoint_fallback") or "",
        "auto_speak_replies": bool(settings.get("auto_speak_replies")),
        "command_allowlist": settings.get("command_allowlist")
        or {"allow": [], "deny": [], "ask": []},
        "mcp_tool_grants": list(settings.get("mcp_tool_grants") or []),
        "mcp_tool_grants_set": bool(settings.get("mcp_tool_grants_set")),
        "starter_prompts": list(settings.get("starter_prompts") or []),
        "starter_prompts_set": bool(settings.get("starter_prompts_set")),
        "active_sessions": sessions,
        **identity,
    }


class AgentSettingsAPIView(APIView):
    """GET/PATCH /v1/agents/<agent_id>/settings/"""

    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(
        operation_id="v1_agent_settings_get",
        summary="Get agent-scoped settings (per-agent default model lives here)",
        responses={200: OpenApiTypes.OBJECT},
    )
    def get(self, request, agent_id: str, *_args, **_kwargs):
        agent = normalize_agent_id(agent_id)
        return Response(_payload(agent, get_settings(agent), request), status=status.HTTP_200_OK)

    @extend_schema(
        operation_id="v1_agent_settings_patch",
        summary="Update agent-scoped settings (per-field merge)",
        responses={200: OpenApiTypes.OBJECT, 400: OpenApiTypes.OBJECT},
    )
    def patch(self, request, agent_id: str, *_args, **_kwargs):
        agent = normalize_agent_id(agent_id)
        body = request.data if isinstance(request.data, dict) else {}
        # Desktop leases affect the whole host. Check before applying any sibling fields.
        if KEY_RUNTIME_INSTRUCTION in body:
            return _error("Use the runtime-instruction endpoint.", status.HTTP_400_BAD_REQUEST)
        if KEY_DESKTOP_POOL in body:
            return _error("Use the operator-only desktop-pool endpoint.", status.HTTP_400_BAD_REQUEST)
        profile_patch = extract_profile_patch(body)
        body = {
            key: value
            for key, value in body.items()
            if key not in {"object", "agent_id", "active_sessions"}
            and key not in PROFILE_BODY_ALIASES
        }
        if profile_patch is not None:
            body["profile"] = profile_patch
        body = _flatten_default_model(body)
        try:
            with bound_activity_actor(request_actor_id(request)):
                # D.16 — the RAW `agent_id`, not the slugified `agent`.
                # `update_settings` normalizes for its own store key, but a
                # `chat:` / `team:` row id must reach the role gate intact or
                # the slug cannot classify and the write is wrongly accepted.
                settings = update_settings(agent_id, body)
        except ValueError as exc:
            return _error(str(exc), status.HTTP_400_BAD_REQUEST)
        except OSError:
            logger.exception("Failed to persist agent settings for %s", agent)
            return _error("Could not save agent settings.", status.HTTP_500_INTERNAL_SERVER_ERROR)
        return Response(_payload(agent, settings, request), status=status.HTTP_200_OK)


def _profile_payload(agent_id: str, profile: dict) -> dict:
    identity = rail_header_fields(profile)
    return {
        "object": "agent_profile",
        "agent_id": agent_id,
        **identity,
        "pack": serialize_template_pack(agent_id, profile),
    }


class AgentRuntimeInstructionAPIView(APIView):
    """Edit the instruction consumed by supported API seats."""

    def get_permissions(self):
        # Instructions modify a host-wide agent for every conversation.
        from swarm.views.desktop_pool_api import DesktopPoolOperator

        return [*(perm() for perm in api_permission_classes()), DesktopPoolOperator()]

    def get(self, request, agent_id: str):
        from swarm.core.runtime_instruction import (
            MAX_RUNTIME_INSTRUCTION,
            read_runtime_instruction,
            supports_runtime_instruction,
        )
        from swarm.views.utils import get_available_blueprints_sync

        supported = supports_runtime_instruction(agent_id, get_available_blueprints_sync())
        return Response({
            "supported": supported,
            **({"instruction": read_runtime_instruction(agent_id),
                "max_length": MAX_RUNTIME_INSTRUCTION} if supported else {}),
        })

    def patch(self, request, agent_id: str):
        from swarm.core.runtime_instruction import supports_runtime_instruction
        from swarm.views.utils import get_available_blueprints_sync

        if not supports_runtime_instruction(agent_id, get_available_blueprints_sync()):
            return _error("This seat has no editable system instruction.", status.HTTP_404_NOT_FOUND)
        if not isinstance(request.data, dict) or set(request.data) != {"instruction"}:
            return _error("Send only the instruction field.", status.HTTP_400_BAD_REQUEST)
        try:
            with bound_activity_actor(request_actor_id(request)):
                saved = update_settings(agent_id, {KEY_RUNTIME_INSTRUCTION: request.data["instruction"]})
        except ValueError as exc:
            return _error(str(exc), status.HTTP_400_BAD_REQUEST)
        except OSError:
            return _error("Could not save the instruction.", status.HTTP_500_INTERNAL_SERVER_ERROR)
        return Response({"supported": True, "instruction": saved[KEY_RUNTIME_INSTRUCTION]})


class AgentProfileAPIView(APIView):
    """GET/PUT/PATCH /v1/agents/<agent_id>/profile/ — storefront identity.

    PUT replaces the profile (missing fields become defaults). PATCH merges.
    GET returns rail/header fields plus a secret-free ``pack.profile`` section.
    """

    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(
        operation_id="v1_agent_profile_get",
        summary="Get agent storefront / rail profile",
        responses={200: OpenApiTypes.OBJECT},
    )
    def get(self, request, agent_id: str, *_args, **_kwargs):
        agent = normalize_agent_id(agent_id)
        return Response(_profile_payload(agent, get_profile(agent)), status=status.HTTP_200_OK)

    @extend_schema(
        operation_id="v1_agent_profile_put",
        summary="Replace agent storefront / rail profile",
        responses={200: OpenApiTypes.OBJECT, 400: OpenApiTypes.OBJECT},
    )
    def put(self, request, agent_id: str, *_args, **_kwargs):
        return self._write(request, agent_id, replace=True)

    @extend_schema(
        operation_id="v1_agent_profile_patch",
        summary="Update agent storefront / rail profile",
        responses={200: OpenApiTypes.OBJECT, 400: OpenApiTypes.OBJECT},
    )
    def patch(self, request, agent_id: str, *_args, **_kwargs):
        return self._write(request, agent_id, replace=False)

    def _write(self, request, agent_id: str, *, replace: bool):
        agent = normalize_agent_id(agent_id)
        body = request.data if isinstance(request.data, dict) else {}
        reserved = {"object", "agent_id", "pack", "profile", "storefront_description"}
        secret_keys = [key for key in body if key in PACK_SECRET_KEYS]
        if secret_keys:
            return _error(
                "Profile must not include secrets or session settings "
                f"({', '.join(sorted(secret_keys))}).",
                status.HTTP_400_BAD_REQUEST,
            )
        unknown = [
            key
            for key in body
            if key not in PROFILE_FIELD_KEY_SET and key not in reserved
        ]
        if unknown:
            return _error(
                f"Unknown profile field(s): {', '.join(sorted(unknown))}.",
                status.HTTP_400_BAD_REQUEST,
            )
        patch = extract_profile_patch(body)
        if patch is None:
            patch = body.get("profile") if isinstance(body.get("profile"), dict) else body
        try:
            # D.16 — the RAW `agent_id`, not the slugified `agent`.
            # `role` is a profile field, so this is a role write path too.
            # `update_profile` normalizes for its own store key, but a `chat:` /
            # `team:` row id must reach the role gate intact or the slug cannot
            # classify and the write is wrongly accepted.
            profile = replace_profile(agent_id, patch) if replace else update_profile(agent_id, patch)
        except ValueError as exc:
            return _error(str(exc), status.HTTP_400_BAD_REQUEST)
        except OSError:
            logger.exception("Failed to persist agent profile for %s", agent)
            return _error("Could not save agent profile.", status.HTTP_500_INTERNAL_SERVER_ERROR)
        return Response(_profile_payload(agent, profile), status=status.HTTP_200_OK)


class AgentTaskSessionAPIView(APIView):
    """GET/POST /v1/agents/<agent_id>/sessions/ — Django session list + create.

    POST ``{"new": true}`` (or ``{"empty": true}``) always mints an empty
    user session. POST without that flag keeps REQ-65 allocate-task behaviour.
    """

    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(
        operation_id="v1_agent_sessions_list",
        summary="List Django-backed sessions for one agent (REQ-105)",
        responses={200: OpenApiTypes.OBJECT},
    )
    def get(self, request, agent_id: str, *_args, **_kwargs):
        agent = normalize_agent_id(agent_id)
        user = request.user
        user_key = ""
        try:
            from swarm.core.chat_store import user_key_for

            if user is not None and getattr(user, "is_authenticated", False):
                user_key = user_key_for(user)
        except Exception:
            user_key = ""
        if request.query_params.get("agy_route") == "1":
            from swarm.core.agy_native_route import owned_chat, route_receipt
            requested_id = str(request.query_params.get("conversation_id") or "").strip()
            chat = owned_chat(user_key, agent, requested_id) if user_key else None
            if chat is None:
                return _error("AGY conversation is unavailable.", status.HTTP_404_NOT_FOUND)
            native = (chat.context_meta or {}).get("agy_native_binding", {})
            return Response({
                "agent_id": agent, "conversation_id": requested_id,
                "route": route_receipt(user_key, agent, requested_id),
                "last_model": native.get("last_model") if native.get("provider") == "agy" else None,
            }, headers={"Cache-Control": "private, no-store"})
        active: set[str] = set()
        if user_key:
            active.update(list_active_task_sessions(user_key, agent))
            # A live CLI subprocess is the other real evidence that a turn is
            # running. The registry re-checks the pid and its process group on
            # every read, so an exited child stops claiming its conversation
            # instead of pinning the picker's running row forever.
            try:
                from swarm.core.cli_run_registry import list_cli_runs

                active.update(
                    run.conversation_id
                    for run in list_cli_runs(user_key, agent)
                    if run.conversation_id
                )
            except Exception:
                logger.debug("CLI run registry unavailable for %s", agent)
        default = existing_default_session(user, agent)
        disk_history_ids: set[str] = set()
        import_disk_sessions(user, agent, history_ids=disk_history_ids)
        rows = list_agent_sessions(user, agent, include_default=False)
        default_id = default.conversation_id if default and (default._state.adding or any(row.pk == default.pk for row in rows)) else None
        project = {}
        if agent.endswith("-agy"):
            from swarm.core.cli_session_hop import conversation_cli
            from swarm.core.cli_session_select import selected_cli_conversation_id

            owned_ids = {row.conversation_id for row in rows if row.trashed_at is None}
            if default and default._state.adding:
                owned_ids.add(default.conversation_id)
            selected_id = selected_cli_conversation_id(user_key, agent) if user_key else None
            if selected_id in owned_ids:
                default_id = selected_id
            default_cli = conversation_cli(user_key, agent, default_id) if default_id in owned_ids else None
            project["default_cli"] = default_cli

            requested_id = str(request.query_params.get("conversation_id") or "").strip()
            if requested_id:
                if not user_key or requested_id not in owned_ids:
                    return _error("Project conversation is unavailable.", status.HTTP_404_NOT_FOUND)
                project["conversation_id"] = requested_id
                project["conversation_cli"] = (
                    default_cli if requested_id == default_id else conversation_cli(user_key, agent, requested_id)
                )
        return Response(
            {
                "object": "agent_session_list",
                "history_only": True,
                "agent_id": agent,
                "default_conversation_id": default_id,
                "sessions": [
                    session_to_dict(row, active_ids=sorted(active))
                    for row in rows
                    if row.has_history or row.has_summary or row.cli_session_id
                    or row.conversation_id in disk_history_ids
                ],
                **project,
            },
            status=status.HTTP_200_OK,
        )

    @extend_schema(
        operation_id="v1_agent_task_session_create",
        summary="Allocate a chat session (task reuse, or New session)",
        responses={200: OpenApiTypes.OBJECT},
    )
    def post(self, request, agent_id: str, *_args, **_kwargs):
        agent = normalize_agent_id(agent_id)
        body = request.data if isinstance(request.data, dict) else {}
        new_session = body.get("new") is True or body.get("empty") is True
        if new_session:
            labels = body.get("labels") if isinstance(body.get("labels"), list) else None
            title = str(body.get("title") or "").strip()
            row = create_empty_session(request.user, agent, title=title, labels=labels)
            payload = session_to_dict(row)
            payload.update(
                {
                    "object": "agent_session",
                    "new_chat_per_task": False,
                    "empty": True,
                    "resume_external": False,
                    "task_id": "",
                },
            )
            return Response(payload, status=status.HTTP_200_OK)

        task_id = str(body.get("task_id") or "").strip() or None
        session = allocate_task_session(request.user, agent, task_id=task_id)
        conversation_id = session.conversation_id
        try:
            # ``persist_allocated_session`` substitutes a fresh id for a
            # retired one, so the row's id is the one the operator may use.
            # Reporting ``session.conversation_id`` instead would send them to
            # a thread that refuses every write and reads back empty.
            row = persist_allocated_session(
                request.user,
                agent,
                conversation_id,
                empty=session.empty,
            )
            conversation_id = str(row.conversation_id or conversation_id)
        except Exception:
            logger.exception("Failed to persist allocated session %s", conversation_id)
        return Response(
            {
                "object": "agent_task_session",
                "agent_id": session.agent_id,
                "conversation_id": conversation_id,
                "id": conversation_id,
                "new_chat_per_task": session.new_chat_per_task,
                "empty": session.empty,
                "resume_external": session.resume_external,
                "task_id": session.task_id,
            },
            status=status.HTTP_200_OK,
        )


class AgentQuietNotesAPIView(APIView):
    """Inspect an agent's held quiet notes queue before delivery (REQ-8)."""

    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    def get(self, request, agent_id: str):
        from swarm.core.quiet_notes import get_held_notes

        agent = normalize_agent_id(agent_id)
        notes = get_held_notes(agent)
        return Response(
            {
                "ok": True,
                "agent_id": agent,
                "count": len(notes),
                "notes": notes,
            },
            status=status.HTTP_200_OK,
        )

