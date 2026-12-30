"""Server-owned chat work, distinct from a socket-owned interactive turn."""
import uuid

from django.db import models


class ChatJob(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    owner = models.ForeignKey("auth.User", on_delete=models.CASCADE)
    conversation = models.ForeignKey("swarm.ChatConversation", on_delete=models.CASCADE)
    request_id = models.UUIDField()
    fingerprint = models.CharField(max_length=64)
    model = models.CharField(max_length=255)
    params = models.JSONField(default=dict)
    messages = models.JSONField(default=list)
    status = models.CharField(max_length=16, default="queued")
    cancel_requested = models.BooleanField(default=False)
    output_text = models.TextField(blank=True, default="")
    error = models.TextField(blank=True, default="")
    lease_expires_at = models.DateTimeField()
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        app_label = "swarm"
        constraints = [
            models.UniqueConstraint(fields=["owner", "request_id"], name="chat_job_owner_request"),
        ]
