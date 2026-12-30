"""Owner-only, revision-guarded native remote bot preference endpoint."""
from django.utils import timezone
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import extend_schema
from rest_framework.response import Response
from rest_framework.views import APIView

from swarm.auth import api_permission_classes
from swarm.core import remotes
from swarm.core.hermes_profile_connections import profile_members
from swarm.core.rail_preview_owner import rail_preview_owner
from swarm.models.preferences import RemoteBotPreference

# Native roster-aware adapters, not sessions/models masquerading as bots.
_NATIVE_ROSTER_KINDS = frozenset({"rakazo", "omb", "openmousbot", "trueforge", "octop", "orca"})


class RemoteBotPreferenceView(APIView):
    def get_permissions(self):
        return [perm() for perm in api_permission_classes()]

    def _scope(self, request, remote_id):
        owner = rail_preview_owner(request.user)
        if owner is None:
            return None, Response({"error": "Sign in to remember a remote bot."}, status=403)
        specs = remotes.list_configured_remotes()
        members = profile_members(specs, remote_id)
        if not (members and members[0] == remote_id) and not any(
            spec.id == remote_id and spec.kind in _NATIVE_ROSTER_KINDS for spec in specs
        ):
            return None, Response({"error": "Native bot preference is unavailable for this remote."}, status=404)
        return owner, None

    def _payload(self, owner, remote_id, row):
        return {
            "object": "remote_bot_preference", "owner": owner, "remote_id": remote_id,
            "bot_id": row.bot_id if row else "", "revision": row.revision if row else 0,
        }

    def _response(self, owner, remote_id, row, status_code=200):
        result = Response(self._payload(owner, remote_id, row), status=status_code)
        result["Cache-Control"] = "private, no-store"
        return result

    @extend_schema(summary="Get the signed-in owner's native remote bot preference",
                   responses={200: OpenApiTypes.OBJECT, 403: OpenApiTypes.OBJECT, 404: OpenApiTypes.OBJECT})
    def get(self, request, remote_id):
        owner, error = self._scope(request, remote_id)
        if error is not None:
            return error
        row = RemoteBotPreference.objects.filter(user=request.user, remote_id=remote_id).first()
        return self._response(owner, remote_id, row)

    @extend_schema(summary="Compare and set the signed-in owner's last native bot",
                   request=OpenApiTypes.OBJECT, responses={200: OpenApiTypes.OBJECT, 409: OpenApiTypes.OBJECT})
    def patch(self, request, remote_id):
        owner, error = self._scope(request, remote_id)
        if error is not None:
            return error
        body = request.data
        bot_id = body.get("bot_id") if isinstance(body, dict) else None
        revision = body.get("expected_revision") if isinstance(body, dict) else None
        if (not isinstance(bot_id, str) or not bot_id.strip() or bot_id != bot_id.strip()
                or len(bot_id) > 512 or any(ord(c) < 32 for c in bot_id)
                or type(revision) is not int or not 0 <= revision < 2**53 - 1):
            return Response({"error": "Provide a valid bot_id and expected_revision."}, status=400)

        members = profile_members(remotes.list_configured_remotes(), remote_id)
        if members and (remote_id != members[0] or bot_id not in members):
            return Response({"error": "Choose a configured profile on this Hermes server."}, status=400)

        # The preference isn't authorization; today’s native roster is checked
        # before routing. Only the authenticated user/connection key can change.
        row, _ = RemoteBotPreference.objects.get_or_create(
            user=request.user, remote_id=remote_id, defaults={"bot_id": "", "revision": 0},
        )
        updated = RemoteBotPreference.objects.filter(pk=row.pk, revision=revision).update(
            bot_id=bot_id, revision=revision + 1, updated_at=timezone.now(),
        )
        row.refresh_from_db()
        return self._response(owner, remote_id, row, 200 if updated else 409)
