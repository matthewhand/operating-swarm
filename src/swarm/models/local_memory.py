"""Django-local global and project memory for the built-in API seat.

Rows with a nonempty ``remote_backend_id`` belong to a separate
provider-backed store. The local API never lists or deletes them. The column
is named ``getzep_id`` so a later provider-backed writer can share the row
shape without this module calling that backend.
"""

from __future__ import annotations

import uuid

from django.db import models


class LocalMemory(models.Model):
    """One local memory owned by a single authenticated principal."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    tier = models.CharField(max_length=16)
    owner_principal = models.CharField(max_length=191, db_index=True)
    project_key = models.CharField(max_length=4096, blank=True, default="")
    title = models.CharField(max_length=200, blank=True, default="")
    content = models.TextField()
    # Empty means this process owns the row. Nonempty means a provider-backed
    # writer owns it; local queries filter those rows out.
    getzep_id = models.CharField(max_length=255, blank=True, default="")
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        app_label = "swarm"
        indexes = [
            models.Index(
                fields=["owner_principal", "tier", "project_key"],
                name="swarm_localmem_scope",
            ),
        ]

    def __str__(self) -> str:
        return f"LocalMemory({self.tier}, {self.pk})"


class LocalMemoryGrant(models.Model):
    """Operator-applied local-memory binding.

    Settings ``LOCAL_MEMORY_BINDINGS`` win when they name the same principal.
    A section layout never creates a row here.
    """

    principal = models.CharField(max_length=191, unique=True)
    seat = models.CharField(max_length=64)
    global_enabled = models.BooleanField(default=False)
    projects = models.JSONField(default=list, blank=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        app_label = "swarm"

    def __str__(self) -> str:
        return f"LocalMemoryGrant({self.seat})"
