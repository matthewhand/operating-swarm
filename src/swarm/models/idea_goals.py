"""User-reviewed ideas and goals with an exact existing task receipt."""
import uuid
from django.db import models


class IdeaGoal(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    owner = models.ForeignKey("auth.User", on_delete=models.CASCADE)
    conversation = models.ForeignKey("swarm.ChatConversation", on_delete=models.CASCADE)
    agent_id = models.CharField(max_length=128)
    request_id = models.UUIDField()
    title = models.CharField(max_length=160)
    task = models.TextField()
    source_kind = models.CharField(max_length=12, default="user")
    source_job = models.ForeignKey("swarm.ChatJob", null=True, blank=True, on_delete=models.SET_NULL,
                                   related_name="suggested_ideas")
    goal_at = models.DateTimeField(null=True, blank=True)
    # Separate server-issued idempotency key for the distinct start action.
    task_request_id = models.UUIDField(default=uuid.uuid4, unique=True, editable=False)
    job = models.OneToOneField("swarm.ChatJob", null=True, blank=True, on_delete=models.SET_NULL,
                               related_name="idea_goal")
    started_at = models.DateTimeField(null=True, blank=True)
    achieved_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        app_label = "swarm"
        constraints = [
            models.UniqueConstraint(fields=["owner", "conversation", "request_id"], name="idea_goal_owner_conversation_request")
        ]
