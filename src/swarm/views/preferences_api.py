"""GET/PATCH ``/v1/preferences/`` — per-user rail chrome prefs (REQ-144).

Permissions follow ``api_permission_classes()`` — never guest-only. Responses
never include secrets. SQLite/Postgres only; no Neon.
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
from swarm.core import user_preferences as prefs
from swarm.core.context_idle_compaction import IDLE_PREF_KEY, normalize as normalize_idle
from swarm.core.role_assignments import RoleAssignmentError, validate_role_assignments
from swarm.models.preferences import UserPreference

logger = logging.getLogger(__name__)


def _row_for(request) -> tuple[UserPreference | None, str, bool]:
    user, principal, guest = prefs.preference_identity(request)
    if user is not None:
        row = UserPreference.objects.filter(user=user).first()
        if row is None:
            row = UserPreference.objects.filter(principal=principal).first()
        return row, principal, guest
    return UserPreference.objects.filter(principal=principal).first(), principal, guest


def _payload(request, row: UserPreference | None) -> dict:
    _user, principal, guest = prefs.preference_identity(request)
    empty = row is None
    values = row.values if row is not None else None
    payload = prefs.public_payload(
        principal=principal,
        guest=guest,
        empty=empty,
        values=values,
    )
    from swarm.core.rail_preview_owner import rail_preview_owner
    owner = rail_preview_owner(_user) if not guest else None
    if owner is not None:
        payload["rail_cache_scope"] = owner
    return payload


class UserPreferencesView(APIView):
    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    @extend_schema(
        operation_id="v1_preferences_get",
        summary="Load this caller's UI preferences (favourites, Hidden Bots, hostname)",
        responses={200: OpenApiTypes.OBJECT},
    )
    def get(self, request, *_args, **_kwargs):
        row, _principal, _guest = _row_for(request)
        response = Response(_payload(request, row))
        response["Cache-Control"] = "private, no-store"
        return response

    @extend_schema(
        operation_id="v1_preferences_patch",
        summary="Persist favourites, Hidden Bots, and/or hostname override",
        request=inline_serializer(
            name="UserPreferencesPatchRequest",
            fields={
                "favourites": serializers.ListField(required=False),
                "hidden_agents": serializers.ListField(required=False),
                "hostname_override": serializers.CharField(
                    required=False, allow_blank=True
                ),
                "context_idle_compaction": serializers.DictField(required=False),
                "context_auto_compress_pct": serializers.IntegerField(
                    required=False, min_value=1, max_value=99
                ),
                "context_strategy": serializers.ChoiceField(
                    required=False, choices=["compress", "cull"]
                ),
                "context_cull_trigger_pct": serializers.IntegerField(
                    required=False, min_value=1, max_value=99
                ),
                "context_cull_fraction_pct": serializers.IntegerField(
                    required=False, min_value=1, max_value=99
                ),
                "theme": serializers.ChoiceField(
                    required=False, choices=["system", "light", "dark"]
                ),
                "theme_navbar_mode": serializers.ChoiceField(
                    required=False, choices=["if_not_system", "always", "never"]
                ),
                "bubble_theme": serializers.CharField(
                    required=False, allow_blank=True, max_length=64
                ),
                "rail_sections": serializers.DictField(required=False),
                "role_assignments": serializers.DictField(required=False),
                "operator_profile": serializers.DictField(required=False),
                "about_me": serializers.CharField(required=False, allow_blank=True),
                "values": serializers.DictField(required=False),
            },
        ),
        responses={200: OpenApiTypes.OBJECT, 400: OpenApiTypes.OBJECT},
    )
    def patch(self, request, *_args, **_kwargs):
        body = request.data if isinstance(request.data, dict) else {}
        if not any(
            key in body
            for key in (
                "favourites",
                "hidden_agents",
                "hostname_override",
                prefs.AUTO_COMPRESS_KEY,
                IDLE_PREF_KEY,
                prefs.CONTEXT_STRATEGY,
                prefs.CULL_TRIGGER_KEY,
                prefs.CULL_FRACTION_KEY,
                prefs.THEME_KEY,
                prefs.THEME_NAVBAR_MODE_KEY,
                prefs.BUBBLE_THEME_KEY,
                prefs.RAIL_SECTIONS_KEY,
                prefs.ROLE_ASSIGNMENTS_KEY,
                prefs.OPERATOR_PROFILE_KEY,
                prefs.ABOUT_ME_KEY,
                "values",
            )
        ):
            return Response(
                {
                    "error": (
                        "Provide at least one of favourites, hidden_agents, "
                        "hostname_override, context_auto_compress_pct, "
                        "context_strategy, context_cull_trigger_pct, "
                        "context_cull_fraction_pct, theme, theme_navbar_mode, "
                        "bubble_theme, rail_sections, role_assignments, "
                        "operator_profile, about_me, values."
                    )
                },
                status=status.HTTP_400_BAD_REQUEST,
            )

        if "favourites" in body and not isinstance(body.get("favourites"), list):
            return Response(
                {"error": "favourites must be a list of agent ids or {id, name} objects."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        if "hidden_agents" in body and not isinstance(body.get("hidden_agents"), list):
            return Response(
                {"error": "hidden_agents must be a list of agent ids."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        if "hostname_override" in body and body.get("hostname_override") is not None:
            if not isinstance(body.get("hostname_override"), str):
                return Response(
                    {"error": "hostname_override must be a string."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
        if "theme" in body and body.get("theme") is not None:
            if not isinstance(body.get("theme"), str):
                return Response(
                    {"error": "theme must be a string ('system', 'light', 'dark')."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
        if "theme_navbar_mode" in body and body.get("theme_navbar_mode") is not None:
            if not isinstance(body.get("theme_navbar_mode"), str):
                return Response(
                    {"error": "theme_navbar_mode must be a string ('if_not_system', 'always', 'never')."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
        if "bubble_theme" in body and body.get("bubble_theme") is not None:
            if not isinstance(body.get("bubble_theme"), str):
                return Response(
                    {"error": "bubble_theme must be a string."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
        if "values" in body and not isinstance(body.get("values"), dict):
            return Response(
                {"error": "values must be an object."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        user, principal, _guest = prefs.preference_identity(request)
        row, _p, _g = _row_for(request)
        patch: dict = {}
        if "values" in body:
            patch.update(body["values"])
        if "favourites" in body:
            patch[prefs.FAVOURITES_KEY] = body["favourites"]
        if "hidden_agents" in body:
            patch[prefs.HIDDEN_KEY] = body["hidden_agents"]
        if "hostname_override" in body:
            patch[prefs.HOSTNAME_KEY] = body["hostname_override"]
        if IDLE_PREF_KEY in body and not isinstance(body[IDLE_PREF_KEY], dict):
            return Response({"error": "context_idle_compaction must be an object."}, status=400)
        if IDLE_PREF_KEY in body:
            patch[IDLE_PREF_KEY] = normalize_idle(body[IDLE_PREF_KEY])
        if prefs.AUTO_COMPRESS_KEY in body:
            patch[prefs.AUTO_COMPRESS_KEY] = body[prefs.AUTO_COMPRESS_KEY]
        if prefs.CONTEXT_STRATEGY in body:
            patch[prefs.CONTEXT_STRATEGY] = body[prefs.CONTEXT_STRATEGY]
        if prefs.CULL_TRIGGER_KEY in body:
            patch[prefs.CULL_TRIGGER_KEY] = body[prefs.CULL_TRIGGER_KEY]
        if prefs.CULL_FRACTION_KEY in body:
            patch[prefs.CULL_FRACTION_KEY] = body[prefs.CULL_FRACTION_KEY]
        if prefs.THEME_KEY in body:
            patch[prefs.THEME_KEY] = body[prefs.THEME_KEY]
        if prefs.THEME_NAVBAR_MODE_KEY in body:
            patch[prefs.THEME_NAVBAR_MODE_KEY] = body[prefs.THEME_NAVBAR_MODE_KEY]
        if prefs.BUBBLE_THEME_KEY in body:
            patch[prefs.BUBBLE_THEME_KEY] = body[prefs.BUBBLE_THEME_KEY]
        if prefs.RAIL_SECTIONS_KEY in body:
            if not isinstance(body.get(prefs.RAIL_SECTIONS_KEY), dict):
                return Response(
                    {"error": "rail_sections must be an object."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            # #2364: a section may carry a working Folder. It is validated on the
            # way in — through this endpoint's existing per-caller permission
            # classes, never a new privileged route — so a path that could never
            # be a directory is a 400 naming the section rather than a stored
            # value that normalizes to "no folder" and reads back as if the
            # operator had cleared it. Existence on disk is not checked here:
            # that is a claim about the host, and it is checked when the value
            # is actually used as a cwd.
            try:
                validated_sections = prefs.validate_rail_sections(
                    body[prefs.RAIL_SECTIONS_KEY]
                )
            except prefs.RailSectionsError as exc:
                return Response(
                    {"error": str(exc)},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            patch[prefs.RAIL_SECTIONS_KEY] = validated_sections
        # The same bag can also arrive inside ``values``. Validate it there too
        # rather than letting the second route through unchecked: this endpoint
        # already treats a role-assignment map as needing validation wherever it
        # came from, and a route that skipped validation would be a way to write
        # a value the writer is supposed to refuse.
        values_sections = patch.get(prefs.RAIL_SECTIONS_KEY)
        if (
            prefs.RAIL_SECTIONS_KEY not in body
            and isinstance(values_sections, dict)
        ):
            try:
                patch[prefs.RAIL_SECTIONS_KEY] = prefs.validate_rail_sections(
                    values_sections
                )
            except prefs.RailSectionsError as exc:
                return Response(
                    {"error": str(exc)},
                    status=status.HTTP_400_BAD_REQUEST,
                )
        # Role wiring arrives either at the top level or inside the values bag.
        # Validate it strictly wherever it came from: a wire-up naming a role
        # nobody has, or a consumer list that is not a list of ids, would
        # otherwise be stored as a well-formed map that does nothing — and the
        # operator has no way to tell that from a working assignment.
        role_assignments_candidates = []
        if prefs.ROLE_ASSIGNMENTS_KEY in patch:
            role_assignments_candidates.append(patch[prefs.ROLE_ASSIGNMENTS_KEY])
        if prefs.ROLE_ASSIGNMENTS_KEY in body:
            role_assignments_candidates.append(body[prefs.ROLE_ASSIGNMENTS_KEY])
        for raw_assignments in role_assignments_candidates:
            try:
                validated = validate_role_assignments(raw_assignments)
            except RoleAssignmentError as exc:
                return Response(
                    {"error": str(exc)},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            patch[prefs.ROLE_ASSIGNMENTS_KEY] = validated
        if prefs.OPERATOR_PROFILE_KEY in body:
            card = body.get(prefs.OPERATOR_PROFILE_KEY)
            if not isinstance(card, dict):
                return Response(
                    {"error": "operator_profile must be an object."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            for field in prefs.OPERATOR_PROFILE_FIELDS:
                raw_field = card.get(field)
                if isinstance(raw_field, str) and prefs.secret_looking_content(raw_field):
                    return Response(
                        {"error": "operator_profile contains secret-looking content."},
                        status=status.HTTP_400_BAD_REQUEST,
                    )
            patch[prefs.OPERATOR_PROFILE_KEY] = card
        about_candidates = []
        if isinstance(body.get("values"), dict) and prefs.ABOUT_ME_KEY in body["values"]:
            about_candidates.append(body["values"][prefs.ABOUT_ME_KEY])
        if prefs.ABOUT_ME_KEY in body:
            about_candidates.append(body[prefs.ABOUT_ME_KEY])
        for raw_about in about_candidates:
            if raw_about is not None and not isinstance(raw_about, str):
                return Response(
                    {"error": "about_me must be a string."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            if isinstance(raw_about, str) and prefs.secret_looking_content(raw_about):
                return Response(
                    {"error": "about_me contains secret-looking content."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
        if prefs.ABOUT_ME_KEY in body:
            patch[prefs.ABOUT_ME_KEY] = body[prefs.ABOUT_ME_KEY]

        current = row.values if row is not None else {}
        merged = prefs.merge_values(current, patch)

        try:
            if row is None:
                row = UserPreference(user=user, principal=principal, values=merged)
                row.save()
            else:
                if user is not None and row.user_id is None:
                    row.user = user
                if not row.principal:
                    row.principal = principal
                row.values = merged
                row.save()
        except Exception:
            logger.exception("Failed to persist user preferences for %s", principal)
            return Response(
                {"error": "Could not save preferences."},
                status=status.HTTP_500_INTERNAL_SERVER_ERROR,
            )

        response = Response(_payload(request, row))
        response["Cache-Control"] = "private, no-store"
        return response


class BaseUserPreferenceMapView(APIView):
    """Declarative base class for key-value UserPreference map endpoints (#2447).

    Eliminates duplicated GET/PATCH/DELETE error handling and problem-channel
    serialization across preference maps.
    """

    payload_key: str = ""
    get_map_fn: Any = None
    get_problems_fn: Any = None
    save_fn: Any = None
    reset_fn: Any = None

    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    def _resolve_principal(self, request) -> str:
        _user, principal, _guest = prefs.preference_identity(request)
        return principal

    def _serialize(self, values: dict[str, Any], problems: list[str]) -> dict[str, Any]:
        return {self.payload_key: values, "problems": problems}

    def get(self, request, *_args, **_kwargs) -> Response:
        principal = self._resolve_principal(request)
        values = self.get_map_fn(principal) if self.get_map_fn else {}
        problems = self.get_problems_fn(values) if self.get_problems_fn else []
        return Response(self._serialize(values, problems))

    def patch(self, request, *_args, **_kwargs) -> Response:
        body = request.data if isinstance(request.data, dict) else {}
        if self.payload_key not in body:
            return Response(
                {"error": f"Request body must be a JSON object with '{self.payload_key}'."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        principal = self._resolve_principal(request)
        try:
            raw_input = body[self.payload_key]
            updated = self.save_fn(principal, raw_input) if self.save_fn else {}
        except (ValueError, prefs.RailSectionsError, RoleAssignmentError) as exc:
            return Response({"error": str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        problems = self.get_problems_fn(updated) if self.get_problems_fn else []
        return Response(self._serialize(updated, problems))

    def delete(self, request, *_args, **_kwargs) -> Response:
        principal = self._resolve_principal(request)
        updated = self.reset_fn(principal) if self.reset_fn else {}
        return Response(self._serialize(updated, []))


def _get_section_folders_map(principal: str) -> dict[str, str]:
    sections_list = prefs.stored_rail_sections(principal).get("sections", [])
    if isinstance(sections_list, dict):
        return {
            sec_id: data.get("folder", "")
            for sec_id, data in sections_list.items()
            if isinstance(data, dict) and data.get("folder")
        }
    return {
        item.get("id"): item.get("folder")
        for item in (sections_list or [])
        if isinstance(item, dict) and item.get("id") and item.get("folder")
    }


def _save_section_folders_map(principal: str, mapping: Any) -> dict[str, str]:
    if not isinstance(mapping, dict):
        raise ValueError("section_folders must be a JSON object mapping section IDs to folder paths.")
    current = prefs.stored_rail_sections(principal)
    sections_list = list(current.get("sections") or [])
    sections_by_id = {s.get("id"): s for s in sections_list if isinstance(s, dict) and s.get("id")}
    for sec_id, folder_path in mapping.items():
        clean_id = str(sec_id).strip()
        cleaned_folder = prefs.clean_section_folder(folder_path) if folder_path else ""
        if clean_id in sections_by_id:
            sections_by_id[clean_id]["folder"] = cleaned_folder
        else:
            new_sec = {"id": clean_id, "name": clean_id, "folder": cleaned_folder}
            sections_list.append(new_sec)
            sections_by_id[clean_id] = new_sec

    validated = prefs.validate_rail_sections(
        {"sections": sections_list, "membership": current.get("membership", {})}
    )
    row = UserPreference.objects.filter(principal=principal).first()
    vals = row.values if row is not None else {}
    vals[prefs.RAIL_SECTIONS_KEY] = validated
    if row is None:
        UserPreference.objects.create(principal=principal, values=vals)
    else:
        row.values = vals
        row.save()
    return _get_section_folders_map(principal)


class SectionFoldersMapView(BaseUserPreferenceMapView):
    """GET/PATCH/DELETE /v1/preferences/section-folders/ (#2447)."""

    payload_key = "section_folders"
    get_map_fn = staticmethod(_get_section_folders_map)
    save_fn = staticmethod(_save_section_folders_map)


class SectionFoldersStatusView(APIView):
    """GET /v1/preferences/section-folders/status/ (#2452).

    Returns non-blocking existence, directory, and git worktree status for all
    configured section folders.
    """

    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    def get(self, request, *_args, **_kwargs) -> Response:
        from swarm.core.agent_folder import probe_folder_status

        _user, principal, _guest = prefs.preference_identity(request)
        mapping = _get_section_folders_map(principal)
        statuses = {sec_id: probe_folder_status(path).to_dict() for sec_id, path in mapping.items()}
        return Response({"section_folders": statuses})

