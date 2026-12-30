"""#2474 authenticated durable music settings/jobs/media; HTTP is worker-only.

Default is synthetic. Real jobs only enqueue after explicit operator gating.
Web request handlers never contact inference providers.
"""
from __future__ import annotations

from django.db import IntegrityError, transaction
from django.http import HttpResponse
from rest_framework.response import Response
from rest_framework.views import APIView

from swarm.auth import HasValidTokenOrSession, request_principal
from swarm.core import music_jobs, music_mock
from swarm.models.music_jobs import MusicSettingsRecord


def _settings(row):
    if row is None:
        return {**music_mock.defaults(), "version": 0}
    try:
        validated = music_mock.settings(row.data)
    except music_mock.MusicInputError:
        return {**music_mock.defaults(), "version": 0}
    return {**validated, "version": row.version}


class MusicView(APIView):
    permission_classes = [HasValidTokenOrSession]

    @staticmethod
    def principal(request):
        # Unlike relaxed generic preferences, music settings are never shared
        # with anonymous operator fallback identities.
        return request_principal(request)

    def row(self, request, lock=False):
        owner = self.principal(request)
        rows = MusicSettingsRecord.objects
        if lock:
            rows = rows.select_for_update()
        # The principal used by the existing preferences API is the canonical
        # token/user owner string, without exposure of raw credentials.
        return rows.filter(principal=owner).first()

    @staticmethod
    def deny():
        return Response({"error": "Authenticated account or API token required"}, status=403)


class MusicSettingsView(MusicView):
    def get(self, request):
        if not self.principal(request):
            return self.deny()
        return Response({**_settings(self.row(request)), "transport": "mock-only"})

    def patch(self, request):
        owner = self.principal(request)
        if not owner:
            return self.deny()
        body = request.data
        if not isinstance(body, dict) or set(body) != {"version", "providers", "genres"}:
            return Response({"error": "Only version, providers and genres are accepted; never submit a token"}, status=400)
        if type(body["version"]) is not int or body["version"] < 0:
            return Response({"error": "version must be a nonnegative integer"}, status=400)
        try:
            validated = music_mock.settings(body)
        except music_mock.MusicInputError as exc:
            return Response({"error": str(exc)}, status=400)
        # A row can be absent for two concurrent PATCH requests. The primary
        # key makes the loser fail. IntegrityError has to leave the atomic
        # block, or the database keeps earlier writes from that attempt and
        # PostgreSQL turns the conflict into a failed transaction.
        try:
            with transaction.atomic():
                row = self.row(request, lock=True)
                previous = _settings(row)
                if body["version"] != previous["version"]:
                    return Response({"error": "Settings changed; reload before saving"}, status=409)
                result = {**validated, "version": previous["version"] + 1}
                if row is None:
                    row = MusicSettingsRecord(principal=owner, data=validated,
                                              version=result["version"])
                else:
                    row.data = validated
                    row.version = result["version"]
                row.save()
                music_jobs.invalidate(owner)
        except IntegrityError:
            return Response({"error": "Concurrent music-settings update; reload"}, status=409)
        return Response({**result, "transport": "mock-only"})


class MusicJobsView(MusicView):
    def post(self, request):
        owner = self.principal(request)
        if not owner:
            return self.deny()
        body = request.data
        if not isinstance(body, dict) or set(body) not in (
            {"provider_id", "genre_id", "text"},
            {"provider_id", "genre_id", "text", "mode"},
        ):
            return Response({"error": "Expected provider_id, genre_id, text and optional mode"}, status=400)
        cfg = _settings(self.row(request))
        provider = next((x for x in cfg["providers"] if x["id"] == body["provider_id"]), None)
        genre = next((x for x in cfg["genres"] if x["id"] == body["genre_id"]), None)
        if provider is None or genre is None:
            return Response({"error": "Choose a configured music provider and genre"}, status=400)
        try:
            job = music_jobs.create(owner, cfg, provider, genre, body["text"],
                                    mode=body.get("mode", "mock"))
        except music_jobs.MusicJobError as exc:
            return Response({"error": str(exc)}, status=exc.status)
        except music_mock.MusicInputError as exc:
            return Response({"error": str(exc)}, status=400)
        return Response(music_jobs.snapshot_public(job), status=202)


class MusicJobDetailView(MusicView):
    def get(self, request, job_id):
        owner = self.principal(request)
        if not owner:
            return self.deny()
        job = music_jobs.get(owner, job_id)
        return Response(music_jobs.snapshot_public(job)) if job else Response(
            {"error": "Music job not found"}, status=404)

    def delete(self, request, job_id):
        owner = self.principal(request)
        if not owner:
            return self.deny()
        job = music_jobs.cancel(owner, job_id)
        return Response(music_jobs.snapshot_public(job)) if job else Response(
            {"error": "Music job not found"}, status=404)


class MusicJobAudioView(MusicView):
    def get(self, request, job_id):
        owner = self.principal(request)
        if not owner:
            return self.deny()
        job = music_jobs.get(owner, job_id)
        if not job:
            return Response({"error": "Music job not found"}, status=404)
        if job.status != "ready":
            return Response({"error": "Audio is not ready"}, status=409)
        if job.mode == "mock":
            data = music_jobs.mock_audio(job)
        else:
            data = bytes(job.audio or b"")
            if not (44 <= len(data) <= music_jobs.MAX_AUDIO_BYTES):
                return Response({"error": "Audio is unavailable"}, status=409)
        result = HttpResponse(data, content_type="audio/wav")
        result["Cache-Control"] = "private, no-store"
        result["X-Music-Backend"] = "synthetic-fixture" if job.mode == "mock" else "generated"
        result["X-Content-Type-Options"] = "nosniff"
        return result
