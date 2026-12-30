"""REQ-104 — list / select CLI-provider sessions.

GET  /v1/cli-sessions/?agent=&cli=
POST /v1/cli-sessions/select/   {agent, cli, session_id | start_new}
"""

from __future__ import annotations

import logging
import sqlite3
import subprocess
from pathlib import Path

from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import extend_schema
from rest_framework import status
from rest_framework.response import Response
from rest_framework.views import APIView

from swarm.auth import api_permission_classes
from swarm.core.chat_store import normalize_agent_id, user_key_for
from swarm.core.cli_catalog import cli_from_rail_id
from swarm.core import native_gemini_omp_history as native_cli_history
from swarm.core import qwen_native_picker
from swarm.core.opencode_picker import catalogue, local_database, selected_history
from swarm.core.user_preferences import SectionFolderReadError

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


def _named_agy_route_matches(request, agent: str, cli: str, conversation_id: str = "") -> bool:
    if agent not in {"agy_agent", "agy"} or cli == "agy":
        return True
    if not conversation_id or not getattr(request.user, "is_authenticated", False):
        return False
    from swarm.core.agy_native_route import route_receipt

    return (route_receipt(_user_key(request), agent, conversation_id) or {}).get("target") == cli


def _swarm_config() -> dict | None:
    try:
        from swarm.core.llm_task_routing import load_swarm_config

        cfg = load_swarm_config()
        return cfg if isinstance(cfg, dict) else None
    except Exception:
        return None


def _wants_titles(request) -> bool:
    """``?titles=0`` (or ``false``/``no``) drops the first-prompt scan.

    Titles are per-entry work in a store walk — one file open and a bounded
    parse per session file — and a caller that renders only the activity
    column never reads them. Default stays on, so the session picker is
    unchanged; only an explicit opt-out pays less.
    """
    raw = request.query_params.get("titles")
    if raw is None:
        return True
    return str(raw).strip().lower() not in {"0", "false", "no", "off"}


def _trusted_principal(request) -> str:
    """The principal whose #2364 section defaults this request may read.

    Resolved server-side by the same function that owns the preferences row, so
    it is authenticated (or a guest session this request actually holds). The
    request body is never consulted: a client-nominated principal would let any
    caller pick whose section folders supply a cwd.
    """
    from swarm.core.user_preferences import (
        preference_identity,
        section_folder_principal,
    )

    try:
        _, principal, _guest = preference_identity(request)
    except Exception:
        logger.exception("Could not resolve preference identity")
        return ""
    return section_folder_principal(principal)


def _is_operator(request) -> bool:
    """True for a requester entitled to read host-global CLI session stores.

    A provider store belongs to the *OS user running this process*, not to a web
    tenant: every other authenticated user of a multi-user deployment would
    otherwise read the host operator's session ids and mtimes. The entitlement
    is therefore an operator one — an authenticated staff account, or a static
    API token the operator configured, and only while ``ENABLE_API_AUTH`` is on.

    This **fails closed**. With auth disabled there is no credential to judge,
    so the answer is False rather than True: ``AllowAny`` means "anyone on the
    socket", and a browser tab, a stray LAN client or a CSRF-style page fetch
    are all "anyone" on a deployment that binds a routable interface. A
    single-operator deployment re-enables the listing by explicitly setting
    ``SWARM_CLI_SESSION_STORE_OPERATOR_ONLY = False``, which is a deliberate
    operator choice recorded in configuration rather than a default that leaks.
    """
    from django.conf import settings

    if not getattr(settings, "SWARM_CLI_SESSION_STORE_OPERATOR_ONLY", True):
        return True
    if not getattr(settings, "ENABLE_API_AUTH", False):
        return False
    from swarm.auth import configured_token_principals, request_principal

    if request_principal(request) in configured_token_principals():
        return True
    user = getattr(request, "user", None)
    return bool(
        user is not None
        and getattr(user, "is_authenticated", False)
        and getattr(user, "is_staff", False)
    )


def _lists_host_store(cli: str, config: dict | None = None) -> bool:
    """True when listing ``cli`` would enumerate a store owned by the OS user.

    Only the stores this branch added are host-global-by-construction: a
    provider home directory under the process account's ``$HOME``. The pre-existing
    listers (codex, qwen, opencode, omp) already gate their own roots on
    deployment configuration and their tests cover them, so this gate is scoped
    to the new kinds — failing closed everywhere would break the unrelated
    single-operator listing paths it was never about.
    """
    from swarm.core.cli_catalog import AGY_CONVERSATIONS_STORE, list_sessions_store
    from swarm.core.cli_session_stores import METADATA_ONLY_STORES

    store = list_sessions_store(cli, config)
    # Select and Hop can read AGY's default transcript reader even with a
    # list-configuration override, so gate both the reader and store aliases.
    return (
        cli.lower() in {"agy", "qwen"} or store in METADATA_ONLY_STORES or store == AGY_CONVERSATIONS_STORE
        or local_database(cli, config or {}) is not None
        or (cli == "omp" and _raw_omp_store(config or {}) is not None)
    )


def _raw_omp_store(config):
    """Do not conflate a raw local OMP recording with the live ACP owner."""
    from swarm.core import omp_picker
    from swarm.core.cli_catalog import list_sessions_store_dir
    from swarm.core.cli_session_stores import provider_store_dir
    if omp_picker.uses_live_picker("omp", config):
        return None
    profile = (config.get("cli_agents") or {}).get("omp") or {}
    cmd = profile.get("cmd") or ["omp"]
    if (profile.get("remote") or profile.get("env") or "list_argv" in profile
            or not isinstance(cmd, list) or not cmd or Path(str(cmd[0])).name != "omp"
            or any(str(arg).startswith(("--profile", "--session-dir")) for arg in cmd[1:])):
        return None
    return list_sessions_store_dir("omp", config) or provider_store_dir("omp")


class _SectionPrincipalMixin:
    """Resolve inherited section folders against the signed-in caller's rail layout.

    Bound after authentication (``initial``) and released when the response is
    finalised, so the binding cannot outlive the request that earned it.
    """

    _section_binding = None

    def dispatch(self, request, *args, **kwargs):
        try:
            return super().dispatch(request, *args, **kwargs)
        finally:
            binding, self._section_binding = self._section_binding, None
            if binding is not None:
                binding.__exit__(None, None, None)

    def initial(self, request, *args, **kwargs):
        super().initial(request, *args, **kwargs)
        from swarm.core.agent_folder import bind_section_principal
        from swarm.core.user_preferences import preference_identity

        binding = bind_section_principal(preference_identity(request)[1])
        binding.__enter__()
        self._section_binding = binding

    def finalize_response(self, request, response, *args, **kwargs):
        binding, self._section_binding = self._section_binding, None
        if binding is not None:
            binding.__exit__(None, None, None)
        return super().finalize_response(request, response, *args, **kwargs)


class CliSessionListAPIView(_SectionPrincipalMixin, APIView):
    """GET /v1/cli-sessions/?agent=&cli=[&titles=0] — provider list + recents."""

    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(
        operation_id="v1_cli_sessions_list",
        summary="List CLI-provider sessions for one rail agent",
        responses={200: OpenApiTypes.OBJECT, 403: OpenApiTypes.OBJECT},
    )
    def get(self, request, *_args, **_kwargs):
        from swarm.core.agent_folder import AgentFolderError
        from swarm.core.cli_session_select import list_cli_sessions

        agent = normalize_agent_id(request.query_params.get("agent") or "cli_agent")
        cli = _resolve_cli(agent, request.query_params.get("cli"))
        if not _named_agy_route_matches(request, agent, cli, request.query_params.get("conversation_id", "")):
            return Response({"error": "This is an AGY seat. Select an AGY session or use Preferences to switch providers."}, status=409)
        config = _swarm_config()
        if config is None and cli == "omp":
            return Response({"error": "OMP configuration is unavailable."}, status=503)
        config = config or {}
        if _lists_host_store(cli, config) and not _is_operator(request):
            # No path, no id, no row count in the body: the payload itself is
            # the disclosure this gate exists to prevent.
            return Response(
                {"error": "Not permitted to list provider sessions."},
                status=status.HTTP_403_FORBIDDEN,
            )
        if request.query_params.get("workspace") == "1":
            from swarm.core.agent_folder import lookup_agent_folder
            from swarm.core.quick_workspace import (
                gethostname, host_workspace_key, local_workspace_supported, current_workspace,
                validate_workspace, workspace_state,
            )

            if not _is_operator(request) or not local_workspace_supported(config, agent, cli):
                return Response({"available": False})
            if "path" in request.query_params:
                if request.query_params.get("host") != host_workspace_key():
                    return Response({"error": "The execution host changed."}, status=409)
                try:
                    return Response({"available": True, "path": validate_workspace(request.query_params["path"])})
                except AgentFolderError as exc:
                    return Response({"error": str(exc)}, status=400)
            try:
                default = lookup_agent_folder(agent, principal=_trusted_principal(request))
            except SectionFolderReadError:
                return Response({"error": "Folder preferences are unavailable."}, status=503)
            current = current_workspace(_user_key(request), agent, cli, request.query_params.get("conversation_id"), config)
            return Response({
                "available": True,
                "host": host_workspace_key(),
                "host_label": gethostname(),
                "current": current,
                "default": workspace_state(default, exact=False),
            })
        if cli == "pi" and request.query_params.get("live") == "1":
            from swarm.core.pi_picker import list_bound

            if not _is_operator(request):
                return Response({"error": "Not permitted to list provider sessions."}, status=403)
            return Response(list_bound(request.user, agent, config))
        raw_folder = request.query_params.get("folder")
        folder = raw_folder.strip() if isinstance(raw_folder, str) else None
        if folder:
            from swarm.core.cli_session_select import _normalize_folder_hint

            normalized = _normalize_folder_hint(cli, folder)
            p = Path(normalized or folder).expanduser()
            if not p.is_absolute():
                return Response(
                    {"error": f"Folder {folder!r} must be an absolute path."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            folder = normalized or folder
        from swarm.core import omp_picker

        try:
            if omp_picker.uses_live_picker(cli, config):
                return Response(omp_picker.list_live(request.user, agent, folder))
            if request.query_params.get("live") == "1":
                return Response({"error": "This seat is not configured for live OMP."}, status=409)
            qwen_route = qwen_native_picker.local_route(cli, config)
            if qwen_route:
                from swarm.core.cli_session_select import provider_store_freshness
                try:
                    scoped = _provider_project_cwd(
                        cli, agent, folder, config, principal=_trusted_principal(request)
                    ) or str(Path.home())
                    raw = qwen_native_picker.native_output(qwen_route, scoped)
                    rows = qwen_native_picker.parse_catalogue(
                        raw, qwen_route[1], titles=_wants_titles(request), folder=scoped
                    )
                    # Native Qwen has a limit but no offset. Report the boundary,
                    # not a fabricated complete catalogue or stale local recents.
                    limit = int(request.query_params.get("limit", "50"))
                    offset = int(request.query_params.get("offset", "0"))
                    if not 1 <= limit <= qwen_native_picker.MAX_ROWS or not 0 <= offset <= qwen_native_picker.MAX_ROWS:
                        raise ValueError("Invalid session page.")
                except (OSError, ValueError, subprocess.SubprocessError):
                    return Response({"error": "Qwen native catalogue unavailable."}, status=503)
                page = rows[offset:offset + limit]
                more = offset + limit < len(rows)
                return Response({
                    "object": "cli_session_list", "agent_id": agent, "cli": cli,
                    "can_list": True, "list_capability": "works", "activity_sot": "provider",
                    "sessions": page, "recent": [], "empty_reason": None if page else "No sessions found",
                    "next_offset": offset + limit if more else None,
                    "warning": "More sessions in this working folder." if more else (
                        "Native catalogue limited to newest sessions in this working folder."
                        if len(raw.splitlines()) >= qwen_native_picker.MAX_ROWS else "Sessions in this working folder only."
                    ),
                    **provider_store_freshness(page),
                })
            omp_store = _raw_omp_store(config) if cli == "omp" else None
            if omp_store:
                from swarm.core.cli_session_select import provider_store_freshness
                if not _is_operator(request):
                    return Response({"error": "Not permitted to list provider sessions."}, status=403)
                scoped = _provider_project_cwd(cli, agent, folder, config, principal=_trusted_principal(request))
                rows = native_cli_history.omp_catalogue(omp_store, folder=scoped, titles=_wants_titles(request))
                return Response({"object": "cli_session_list", "agent_id": agent, "cli": cli,
                                 "can_list": True, "list_capability": "works", "activity_sot": "provider",
                                 "sessions": rows, "recent": [],
                                 "empty_reason": None if rows else "No available OMP sessions",
                                 "warning": None, **provider_store_freshness(rows)})
            db = local_database(cli, config)
            if db is not None:
                from swarm.core.cli_session_select import _resolve_session_cwd, provider_store_freshness

                if not _is_operator(request):
                    return Response({"error": "Not permitted to list provider sessions."}, status=403)
                scoped = _resolve_session_cwd(agent, folder, _trusted_principal(request))
                try:
                    limit = int(request.query_params.get("limit", "50"))
                    offset = int(request.query_params.get("offset", "0"))
                    if not 1 <= limit <= 2000 or not 0 <= offset <= 1_000_000:
                        raise ValueError
                except ValueError:
                    return Response({"error": "Invalid session page."}, status=400)
                try:
                    rows, more = catalogue(db, titles=_wants_titles(request), limit=limit, offset=offset, folder=scoped)
                except (sqlite3.Error, ValueError, OSError):
                    return Response({"error": "OpenCode catalogue unavailable."}, status=503)
                return Response({
                    "object": "cli_session_list", "agent_id": agent, "cli": cli,
                    "can_list": True, "list_capability": "works", "activity_sot": "provider",
                    "sessions": rows, "recent": [], "empty_reason": None if rows else "No sessions found",
                    "next_offset": offset + limit if more else None,
                    "warning": "More sessions available." if more else None,
                    **provider_store_freshness(rows),
                })
            payload = list_cli_sessions(
                _user_key(request),
                agent,
                cli,
                config=config,
                folder=folder,
                with_titles=_wants_titles(request),
                principal=_trusted_principal(request),
            )
        except SectionFolderReadError:
            # This is a backend/read fault, not a user-supplied invalid Folder.
            # Never expose a principal, query, backend error or provider path.
            return Response(
                {"error": "Section folder preferences are temporarily unavailable."},
                status=status.HTTP_503_SERVICE_UNAVAILABLE,
            )
        except AgentFolderError as exc:
            return Response({"error": str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        if request.query_params.get("workspace_history") == "1" and _is_operator(request):
            from swarm.core.quick_workspace import (
                history_workspaces, host_workspace_key, local_workspace_supported, current_workspace, workspace_state,
            )
            from swarm.core.agent_folder import lookup_agent_folder

            if local_workspace_supported(config, agent, cli):
                try:
                    default = lookup_agent_folder(agent, principal=_trusted_principal(request))
                except SectionFolderReadError:
                    return Response({"error": "Folder preferences are unavailable."}, status=503)
                payload["workspace_current"] = current_workspace(
                    _user_key(request), agent, cli, request.query_params.get("conversation_id"), config
                )
                payload["workspace_available"] = True
                payload["workspace_host"] = host_workspace_key()
                payload["workspace_default"] = workspace_state(default, exact=False)
                history_workspaces(payload["sessions"], cli, config)
        return Response(payload, status=status.HTTP_200_OK)


def _provider_project_cwd(
    cli: str,
    agent: str,
    folder: str | None,
    config: dict,
    principal: str | None = None,
) -> str | None:
    """The one workspace a provider selection may bind to, or ``None``.

    The requested folder wins when it is a usable path; otherwise the agent's
    own configured Folder. Both go through ``resolve_session_cwd``, so a hint
    that is not a real directory raises ``AgentFolderError`` here instead of
    silently selecting another workspace's bucket.
    """
    from swarm.core.cli_session_select import _normalize_folder_hint, _session_list_cwd

    resolved = _normalize_folder_hint(cli, folder)
    candidate = _session_list_cwd(
        cli, config, agent_id=agent, folder=resolved, principal=principal
    )
    if not candidate:
        return None
    from swarm.core.agent_folder import resolve_agent_folder

    return resolve_agent_folder(candidate)


# Keep the Gemini validation boundary independently replaceable.
_gemini_project_cwd = _provider_project_cwd


class CliSessionSelectAPIView(_SectionPrincipalMixin, APIView):
    """POST /v1/cli-sessions/select/ — design A bind (new Django conversation)."""

    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(
        operation_id="v1_cli_sessions_select",
        summary="Bind a new conversation to a CLI session (or start fresh)",
        responses={200: OpenApiTypes.OBJECT, 400: OpenApiTypes.OBJECT},
    )
    def post(self, request, *_args, **_kwargs):
        from swarm.core.agent_folder import AgentFolderError
        from swarm.core.cli_session_select import select_cli_session

        body = request.data if isinstance(request.data, dict) else {}
        agent = normalize_agent_id(str(body.get("agent") or body.get("agent_id") or "cli_agent"))
        cli = _resolve_cli(agent, body.get("cli") if isinstance(body.get("cli"), str) else None)
        from_cid = str(body.get("from_conversation_id") or body.get("conversation_id") or "").strip()
        if not _named_agy_route_matches(request, agent, cli, from_cid):
            return Response({"error": "This is an AGY seat. Select an AGY session or use Preferences to switch providers."}, status=409)
        quick_workspace = body.get("quick_workspace") is True
        raw_start_new = body.get("start_new", False)
        if quick_workspace and not isinstance(raw_start_new, bool):
            return Response(
                {"error": "start_new must be a boolean for folder-aware selection."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        start_new = bool(raw_start_new)
        raw_sid = body.get("session_id")
        session_id = raw_sid.strip() if isinstance(raw_sid, str) else None
        if not start_new and not session_id:
            return Response(
                {"error": "session_id is required unless start_new is true"},
                status=status.HTTP_400_BAD_REQUEST,
            )
        raw_folder = body.get("folder")
        folder = raw_folder.strip() if isinstance(raw_folder, str) else None
        if folder:
            from swarm.core.cli_session_select import _normalize_folder_hint

            normalized = _normalize_folder_hint(cli, folder)
            p = Path(normalized or folder).expanduser()
            if not p.is_absolute():
                return Response(
                    {"error": f"Folder {folder!r} must be an absolute path."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            folder = normalized or folder
        from swarm.core.cli_catalog import GEMINI_SESSIONS_STORE, list_sessions_store, list_sessions_store_dir

        config = _swarm_config()
        if config is None and cli == "omp":
            return Response({"error": "OMP configuration is unavailable."}, status=503)
        config = config or {}
        # Same operator gate as the GET listing, on the *effective* store kind
        # (so a configured alias to a host store is covered too). It guards the
        # act of binding a host-owned session id — the write that makes this id
        # the workspace's session of record — and runs before any state is
        # touched, so a denial mints no conversation, no chat_store index and no
        # settings write. ``start_new`` reads no provider sid and is untouched.
        from swarm.core import omp_picker

        live_omp = omp_picker.uses_live_picker(cli, config)
        # A stale live picker must never submit its opaque ID as a raw CLI
        # session. Config read errors can return an empty default config.
        if cli == "omp" and "live_acp" in body and body["live_acp"] is not live_omp:
            return Response(
                {"error": "OMP session mode changed or is unavailable. Refresh the session list."},
                status=status.HTTP_409_CONFLICT,
            )
        project_cwd: str | None = None
        if quick_workspace:
            from swarm.core.quick_workspace import host_workspace_key, local_workspace_supported, validate_workspace

            if not _is_operator(request) or not local_workspace_supported(config, agent, cli):
                return Response({"error": "Folder selection is unavailable for this execution route."}, status=403)
            if body.get("workspace_host") != host_workspace_key():
                return Response({"error": "The execution host changed."}, status=409)
            if start_new:
                try:
                    project_cwd = validate_workspace(raw_folder)
                except AgentFolderError as exc:
                    return Response({"error": str(exc)}, status=400)
            # Existing sessions resolve their own provider metadata during selection.
            folder = project_cwd
        if session_id and not start_new:
            if _lists_host_store(cli, config) and not _is_operator(request):
                return Response(
                    {"error": "Not permitted to bind a provider session."},
                    status=status.HTTP_403_FORBIDDEN,
                )
            if live_omp:
                try:
                    return Response(omp_picker.select_live(request.user, agent, raw_sid, folder))
                except AgentFolderError as exc:
                    return Response({"error": str(exc)}, status=status.HTTP_400_BAD_REQUEST)
            if list_sessions_store(cli, config) == GEMINI_SESSIONS_STORE:
                # gemini stores are per-project: only bind an id that this
                # workspace's own bucket holds. A pasted sid from another project
                # is refused here, before a conversation exists to be wrong.
                try:
                    project_cwd = _gemini_project_cwd(
                        cli, agent,
                        body.get("folder") if isinstance(body.get("folder"), str) else None,
                        config,
                        principal=_trusted_principal(request),
                    )
                except SectionFolderReadError:
                    return Response(
                        {"error": "Section folder preferences are temporarily unavailable."},
                        status=status.HTTP_503_SERVICE_UNAVAILABLE,
                    )
                except AgentFolderError as exc:
                    return Response({"error": str(exc)}, status=status.HTTP_400_BAD_REQUEST)
                from swarm.core.cli_catalog import list_sessions_store_dir
                from swarm.core.cli_session_stores import (
                    gemini_session_file_for_project,
                    provider_store_dir,
                )

                if gemini_session_file_for_project(
                    list_sessions_store_dir(cli, config) or provider_store_dir(cli),
                    project_cwd,
                    session_id,
                ) is None:
                    return Response(
                        {
                            "error": (
                                "That gemini session does not belong to this "
                                "agent's Folder."
                            )
                        },
                        status=status.HTTP_400_BAD_REQUEST,
                    )
        # The same verified workspace is used for native resume after a bind;
        # otherwise a configured list_cwd could validate one bucket while
        # select persists a different/empty workspace for the next CLI turn.
        if session_id and not start_new and list_sessions_store(cli, config) == GEMINI_SESSIONS_STORE:
            folder = project_cwd
        pi_profile = (config.get("cli_agents") or {}).get("pi") if cli == "pi" else None
        native = None
        qwen_route = qwen_native_picker.local_route(cli, config)
        if qwen_route and session_id and not start_new:
            try:
                scoped = _provider_project_cwd(
                    cli, agent, folder, config, principal=_trusted_principal(request)
                ) or str(Path.home())
                raw = qwen_native_picker.native_output(qwen_route, scoped)
                native = qwen_native_picker.selected_history(
                    qwen_route[1], raw, session_id, folder=scoped
                )
                project_cwd = native["cwd"]
                from swarm.core.cli_session_select import _resolve_session_cwd
                if _resolve_session_cwd(agent, project_cwd, _trusted_principal(request)) != project_cwd:
                    raise ValueError("Qwen workspace changed.")
                folder = project_cwd
            except SectionFolderReadError:
                return Response({"error": "Folder preferences unavailable."}, status=503)
            except (OSError, ValueError, subprocess.SubprocessError, AgentFolderError):
                return Response({"error": "Qwen history unavailable. Refresh the session list."}, status=409)
        omp_store = _raw_omp_store(config) if cli == "omp" else None
        if omp_store and session_id and not start_new:
            if not _is_operator(request):
                return Response({"error": "Not permitted to bind a provider session."}, status=403)
            try:
                scoped = _provider_project_cwd(cli, agent, folder, config, principal=_trusted_principal(request))
                native = native_cli_history.omp_history(omp_store, session_id, folder=scoped)
                project_cwd = native["cwd"]
                if _provider_project_cwd(cli, agent, project_cwd, config, principal=_trusted_principal(request)) != project_cwd:
                    raise ValueError("OMP workspace changed.")
                folder = project_cwd
            except SectionFolderReadError:
                return Response({"error": "Folder preferences unavailable."}, status=503)
            except (OSError, ValueError, TypeError, AgentFolderError):
                return Response({"error": "OMP history unavailable. Refresh the session list."}, status=409)
        if cli == "gemini" and session_id and not start_new and project_cwd:
            try:
                from swarm.core.cli_session_stores import provider_store_dir
                native = native_cli_history.gemini_history(
                    list_sessions_store_dir(cli, config) or provider_store_dir(cli), project_cwd, session_id
                )
            except (OSError, ValueError, TypeError, RecursionError):
                return Response({"error": "Gemini history unavailable. Refresh the session list."}, status=409)
        db = local_database(cli, config)
        if db is not None and session_id and not start_new:
            if not _is_operator(request):
                return Response({"error": "Not permitted to bind a provider session."}, status=403)
            try:
                from swarm.core.cli_session_select import _resolve_session_cwd

                scoped = _resolve_session_cwd(agent, folder, _trusted_principal(request))
                native = selected_history(db, session_id, folder=scoped)
            except SectionFolderReadError:
                return Response({"error": "Folder preferences unavailable."}, status=503)
            except (sqlite3.Error, ValueError, OSError):
                return Response({"error": "OpenCode history unavailable. Refresh the session list."}, status=409)
        agy_history = None
        if cli == "agy" and agent in {"agy_agent", "agy"} and session_id and not start_new:
            from swarm.core.cli_session_stores import agy_selected_history
            try:
                agy_store = list_sessions_store_dir(cli, config)
                agy_history = agy_selected_history(agy_store, session_id)
                if quick_workspace:
                    project_cwd = validate_workspace(agy_history.get("cwd"))
                    if project_cwd != agy_history.get("cwd"):
                        raise ValueError("The session’s original working folder changed.")
            except (OSError, ValueError):
                return Response({"error": "AGY history unavailable. Refresh the session list."}, status=409)
        pi_history = None
        exact_pi = isinstance(pi_profile, dict) and pi_profile.get("parse") == "json:pi.final"
        from swarm.core.cli_catalog import PI_SESSIONS_STORE

        if (
            session_id and not start_new and cli == "pi"
            and (exact_pi or list_sessions_store(cli, config) == PI_SESSIONS_STORE)
        ):
            if not _is_operator(request):
                return Response({"error": "Not permitted to bind a provider session."}, status=403)
            from swarm.core.cli_session_stores import pi_session_history, provider_store_dir

            try:
                if isinstance(pi_profile, dict) and pi_profile.get("remote"):
                    raise ValueError
                project_cwd = _provider_project_cwd(
                    cli, agent, folder, config, principal=_trusted_principal(request)
                ) if exact_pi or folder else None
                store = list_sessions_store_dir(cli, config) or provider_store_dir(cli)
                if (exact_pi and not project_cwd) or not store:
                    raise ValueError
                pi_history = pi_session_history(store, session_id, project_cwd)
                project_cwd = _provider_project_cwd(
                    cli, agent, pi_history["cwd"], config, principal=_trusted_principal(request)
                )
                if project_cwd != pi_history["cwd"]:
                    raise ValueError
            except SectionFolderReadError:
                return Response({"error": "Folder preferences unavailable."}, status=503)
            except (OSError, ValueError, RuntimeError, AgentFolderError):
                return Response({"error": "Choose a Pi session from this workspace."}, status=400)
            folder = project_cwd
        from_cid = ""
        raw_from = body.get("from_conversation_id") or body.get("conversation_id")
        if isinstance(raw_from, str):
            from_cid = raw_from.strip()
        title = str(body.get("title") or "")[:200]
        snippet = str(body.get("snippet") or "")[:240]
        user = getattr(request, "user", None)
        try:
            from contextlib import nullcontext

            from filelock import FileLock
            from swarm.core.chat_store import store_dir

            lock = nullcontext()
            if pi_history or native or agy_history:
                # Serialize the owner lookup and creation across HTTP workers.
                directory = store_dir() / "native-selection-locks"
                directory.mkdir(parents=True, exist_ok=True)
                lock = FileLock(str(directory / f"{_user_key(request)}.lock"), timeout=5)
            with lock:
                payload = select_cli_session(
                    _user_key(request),
                    agent,
                    cli,
                    session_id=session_id,
                    start_new=start_new,
                    from_conversation_id=from_cid,
                    user=user,
                    title=(pi_history or native or agy_history or {}).get("title", title),
                    snippet="" if pi_history or native or agy_history else snippet,
                    verified_history=pi_history or native or agy_history,
                    folder=folder,
                    principal=_trusted_principal(request),
                    validated_workspace=project_cwd,
                    new_live_omp=start_new and live_omp,
                    quick_workspace=quick_workspace,
                    quick_store_dir=list_sessions_store_dir(cli, config) if quick_workspace else None,
                )
        except SectionFolderReadError:
            # This is a backend/read fault, not a user-supplied invalid Folder.
            # Never expose a principal, query, backend error or provider path.
            return Response(
                {"error": "Section folder preferences are temporarily unavailable."},
                status=status.HTTP_503_SERVICE_UNAVAILABLE,
            )
        except AgentFolderError as exc:
            return Response({"error": str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        except ValueError as exc:
            return Response({"error": str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        except OSError:
            logger.exception("Failed to persist CLI session select for %s/%s", agent, cli)
            return Response(
                {"error": "Could not switch session."},
                status=status.HTTP_500_INTERNAL_SERVER_ERROR,
            )
        if agy_history:
            from swarm.core.agy_native_route import stamp_binding
            from swarm.core.cli_session_stores import agy_native_last_model
            if not stamp_binding(_user_key(request), agent, payload["conversation_id"], session_id,
                                 agy_store, agy_native_last_model(agy_store, session_id)):
                return Response({"error": "AGY native binding could not be verified. Reopen the session."}, status=409)
        return Response(payload, status=status.HTTP_200_OK)
