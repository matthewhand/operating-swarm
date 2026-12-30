"""Durable #2474 job orchestration. HTTP dispatch is NEVER performed from web requests."""
from __future__ import annotations

import hashlib
import json
import os
import uuid
from datetime import timedelta

from django.db import transaction
from django.utils import timezone

from swarm.core import music_mock
from swarm.models.music_jobs import MusicJob, MusicSettingsRecord, MusicWorkerLease

TTL = timedelta(minutes=30)
MAX_JOBS_PER_OWNER = 24
MAX_ACTIVE_PER_OWNER = 1
MAX_AUDIO_BYTES = 8 * 1024 * 1024
MAX_REAL_JOBS_PER_OWNER = 4
MAX_REAL_JOBS_GLOBAL = 48
MOCK_READY_AFTER = .7
LEASE_SECONDS = 1500

class MusicJobError(ValueError):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status

def allow_real():
    return os.environ.get("OSWARM_MUSIC_REAL_ENABLED", "") == "1"

def snapshot_public(job):
    # Browsers accept only this 32-character hex form. str(uuid) adds hyphens
    # and the player then refuses the URL, so a ready job never starts.
    ident = job.pk.hex
    return {"id": ident, "status": job.status,
            "provider_id": job.provider_id, "genre_id": job.genre_id,
            "mock": job.mode == "mock",
            "audio_url": f"/v1/music/jobs/{ident}/audio/" if job.status == "ready" else None}

def get(owner, ident):
    try:
        ident = uuid.UUID(str(ident))
    except (TypeError, ValueError, AttributeError):
        return None
    job = MusicJob.objects.filter(pk=ident, owner=owner, expires_at__gt=timezone.now()).first()
    if job is None:
        return None
    if job.mode == "mock" and job.status in ("queued", "generating"):
        elapsed = (timezone.now() - job.created_at).total_seconds()
        status = "ready" if elapsed >= MOCK_READY_AFTER else "generating" if elapsed >= .2 else "queued"
        if status != job.status:
            MusicJob.objects.filter(pk=job.pk, owner=owner, status__in=["queued", "generating"], cancel_requested=False).update(status=status)
            job = MusicJob.objects.filter(pk=ident, owner=owner, expires_at__gt=timezone.now()).first()
    return job

def create(owner, cfg, provider, genre, text, mode="mock"):
    text = music_mock.required(text, "response text", 2000)
    if mode not in ("mock", "real"):
        raise MusicJobError("Invalid job mode")
    if mode == "real":
        if not allow_real():
            raise MusicJobError("Live music generation is disabled", 403)
        # Must pass operator allowlist before even queueing a real job.
        from swarm.core.music_provider import validate_provider
        validate_provider(provider)
    stamp = json.dumps([provider, genre, text, cfg["version"], mode], sort_keys=True)
    fingerprint = hashlib.sha256((owner + "\0" + stamp).encode()).hexdigest()
    now = timezone.now()
    with transaction.atomic():
        # Every music provider must have a stored settings row. Locking it
        # serializes same-principal quota/dedupe with concurrent settings PATCH.
        # In PostgreSQL this is a real row lock (and the settings patch uses it).
        owner_row = MusicSettingsRecord.objects.select_for_update().filter(principal=owner).first()
        if owner_row is None or owner_row.version != cfg["version"]:
            raise MusicJobError("Music settings changed; reload", 409)
        if mode == "real":
            # Serialize cross-principal global quota checks on the same DB
            # singleton the worker uses, not just each owner's settings row.
            MusicWorkerLease.objects.get_or_create(key=1)
            MusicWorkerLease.objects.select_for_update().get(key=1)
        MusicJob.objects.filter(owner=owner, expires_at__lte=now).delete()
        previous = MusicJob.objects.filter(owner=owner, fingerprint=fingerprint, expires_at__gt=now).exclude(
            status__in=["cancelled", "failed"]).first()
        if previous:
            return previous
        if MusicJob.objects.filter(owner=owner, expires_at__gt=now).count() >= MAX_JOBS_PER_OWNER:
            raise MusicJobError("Too many music jobs; wait for existing jobs to expire", 429)
        if mode == "real":
            if MusicJob.objects.filter(owner=owner, mode="real", status__in=["queued", "generating"],
                                       expires_at__gt=now).count() >= MAX_ACTIVE_PER_OWNER:
                raise MusicJobError("A real music job is already in progress", 429)
            if MusicJob.objects.filter(owner=owner, mode="real", expires_at__gt=now).count() >= MAX_REAL_JOBS_PER_OWNER:
                raise MusicJobError("Real music storage quota reached", 429)
            if MusicJob.objects.filter(mode="real", expires_at__gt=now).count() >= MAX_REAL_JOBS_GLOBAL:
                raise MusicJobError("Global music storage quota reached", 429)
        return MusicJob.objects.create(owner=owner, fingerprint=fingerprint,
            provider_id=provider["id"], genre_id=genre["id"],
            settings_version=cfg["version"], provider_snapshot=provider,
            prompt=(genre["tags"] + "; " + text)[:2300],
            mode=mode, expires_at=now + TTL)

def cancel(owner, ident):
    with transaction.atomic():
        job = get(owner, ident)
        if job is None:
            return None
        if job.status in ("queued", "generating"):
            MusicJob.objects.filter(pk=job.pk, owner=owner, status__in=["queued", "generating"]).update(
                cancel_requested=True, status="cancelled", audio=None)
            job = MusicJob.objects.filter(pk=job.pk, owner=owner, expires_at__gt=timezone.now()).first()
        return job

def invalidate(owner):
    # All previous media becomes inaccessible after a music-settings edit.
    MusicJob.objects.filter(owner=owner).delete()

def mock_audio(job):
    if job.mode != "mock" or job.status != "ready":
        raise MusicJobError("Audio not ready", 409)
    return music_mock.wav_fixture()

def save_real_result(job_id, token, audio):
    """Atomic terminal write; cancellation or invalidation always wins."""
    if not isinstance(audio, bytes) or not (44 <= len(audio) <= MAX_AUDIO_BYTES):
        raise MusicJobError("Invalid music output size")
    if not (audio.startswith(b"RIFF") and audio[8:12] == b"WAVE"):
        raise MusicJobError("Invalid WAV output")
    with transaction.atomic():
        slot = MusicWorkerLease.objects.select_for_update().filter(key=1, token=token,
            expires_at__gt=timezone.now()).first()
        if slot is None:
            return False
        count = MusicJob.objects.filter(pk=job_id, mode="real", status="generating",
            cancel_requested=False, lease_expires_at__gt=timezone.now()).update(
                status="ready", audio=audio, error_code="")
        slot.token = None
        slot.expires_at = None
        slot.save(update_fields=["token", "expires_at"])
        return count == 1

def fail_real(job_id, token, code="worker_failed"):
    MusicJob.objects.filter(pk=job_id, mode="real", status="generating").update(
        status="failed", error_code=code[:48], audio=None)
    MusicWorkerLease.objects.filter(key=1, token=token).update(token=None, expires_at=None)

def claim_next():
    """DB-wide lease serializes GPU claims across server processes."""
    if not allow_real():
        return None
    now = timezone.now()
    with transaction.atomic():
        # lock singleton first, then job; never simultaneously claim two models.
        slot, _ = MusicWorkerLease.objects.get_or_create(key=1)
        slot = MusicWorkerLease.objects.select_for_update().get(key=1)
        if slot.token and slot.expires_at and slot.expires_at > now:
            return None
        # An abandoned lease never automatically reruns uncertain inference.
        MusicJob.objects.filter(mode="real", status="generating",
            lease_expires_at__lte=now).update(status="failed", error_code="lease_expired")
        job = MusicJob.objects.select_for_update().filter(mode="real", status="queued",
            cancel_requested=False, expires_at__gt=now).order_by("created_at").first()
        if job is None:
            slot.token = None
            slot.expires_at = None
            slot.save(update_fields=["token", "expires_at"])
            return None
        token = uuid.uuid4()
        expires = now + timedelta(seconds=LEASE_SECONDS)
        slot.token = token
        slot.expires_at = expires
        slot.save(update_fields=["token", "expires_at"])
        job.status = "generating"
        job.lease_expires_at = expires
        job.save(update_fields=["status", "lease_expires_at", "updated_at"])
        return job, token
