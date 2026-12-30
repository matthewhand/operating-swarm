import uuid

from django.db import models
from django.utils import timezone


class MusicJob(models.Model):
    """Durable, principal-scoped music job. WAV bytes stored in DB to avoid unsafe file URLs."""
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    owner = models.CharField(max_length=255, db_index=True)
    fingerprint = models.CharField(max_length=64)
    provider_id = models.CharField(max_length=40)
    genre_id = models.CharField(max_length=40)
    settings_version = models.PositiveIntegerField()
    provider_snapshot = models.JSONField(default=dict)
    prompt = models.TextField()
    mode = models.CharField(max_length=8, default="mock")
    status = models.CharField(max_length=16, default="queued")
    cancel_requested = models.BooleanField(default=False)
    audio = models.BinaryField(null=True, blank=True)
    error_code = models.CharField(max_length=48, blank=True, default="")
    created_at = models.DateTimeField(default=timezone.now)
    updated_at = models.DateTimeField(auto_now=True)
    expires_at = models.DateTimeField()
    lease_expires_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        app_label = "swarm"
        indexes = [
            models.Index(fields=["owner", "expires_at"], name="swarm_music_owner_exp"),
            models.Index(fields=["mode", "status", "created_at"], name="swarm_music_queue"),
        ]

class MusicSettingsRecord(models.Model):
    """Dedicated private music configuration, NOT part of general user preferences."""
    principal = models.CharField(max_length=255, primary_key=True)
    data = models.JSONField(default=dict)
    version = models.PositiveIntegerField(default=0)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        app_label = "swarm"

class MusicWorkerLease(models.Model):
    """Single global DB lease for explicitly enabled real music generation."""
    key = models.PositiveSmallIntegerField(primary_key=True, default=1)
    token = models.UUIDField(null=True, blank=True)
    expires_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        app_label = "swarm"
