"""Durable global and project memory models for API seats (REQ-2592)."""
import uuid

from django.db import models
from django.utils import timezone


class GlobalMemory(models.Model):
    """Global operator-scoped memory entry shared across API seats."""
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    principal = models.CharField(max_length=255, db_index=True)
    content = models.TextField()
    metadata = models.JSONField(default=dict, blank=True)
    zep_id = models.CharField(max_length=128, blank=True, default="")
    created_at = models.DateTimeField(default=timezone.now)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        app_label = "swarm"
        indexes = [
            models.Index(fields=["principal", "-created_at"], name="swarm_glob_mem_idx"),
        ]

    def __str__(self) -> str:
        return f"GlobalMemory({self.id}, principal={self.principal})"


class ProjectMemory(models.Model):
    """Project-scoped memory entry tied to a workspace/section folder."""
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    principal = models.CharField(max_length=255, db_index=True)
    project_id = models.CharField(max_length=255, db_index=True)
    agent_id = models.CharField(max_length=128, blank=True, default="")
    content = models.TextField()
    metadata = models.JSONField(default=dict, blank=True)
    zep_id = models.CharField(max_length=128, blank=True, default="")
    created_at = models.DateTimeField(default=timezone.now)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        app_label = "swarm"
        indexes = [
            models.Index(fields=["principal", "project_id", "-created_at"], name="swarm_proj_mem_idx"),
        ]

    def __str__(self) -> str:
        return f"ProjectMemory({self.id}, principal={self.principal}, project={self.project_id})"
