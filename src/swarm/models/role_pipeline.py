"""Durable conversation-local transform plans and immutable per-turn receipts."""
import uuid
from django.db import models

class ConversationRolePlan(models.Model):
    conversation = models.OneToOneField("swarm.ChatConversation", on_delete=models.CASCADE, related_name="role_plan")
    revision = models.PositiveIntegerField(default=0)
    stages = models.JSONField(default=list)
    identities = models.JSONField(default=dict)
    event_seq = models.PositiveBigIntegerField(default=0)
    cleared_before_seq = models.PositiveBigIntegerField(default=0)
    updated_at = models.DateTimeField(auto_now=True)

class ConversationRoleTurn(models.Model):
    conversation = models.ForeignKey("swarm.ChatConversation", on_delete=models.CASCADE, related_name="role_turns")
    turn_id = models.CharField(max_length=255)
    revision = models.PositiveIntegerField()
    stages = models.JSONField(default=list)
    original_input_hash = models.CharField(max_length=64)
    effective_input_hash = models.CharField(max_length=64, blank=True)
    raw_output_hash = models.CharField(max_length=64, blank=True)
    approved_raw_output = models.TextField(blank=True)
    main_producer = models.CharField(max_length=255, blank=True)
    reply = models.ForeignKey("swarm.ChatMessage", on_delete=models.SET_NULL, null=True, related_name="role_pipeline_origin")
    final_output_hash = models.CharField(max_length=64, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=("conversation", "turn_id"), name="swarm_unique_role_turn")]

class ConversationRoleStageReceipt(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    turn = models.ForeignKey(ConversationRoleTurn, on_delete=models.CASCADE, related_name="receipts")
    stage_id = models.UUIDField()
    agent_id = models.CharField(max_length=128)
    direction = models.CharField(max_length=6)
    order = models.PositiveIntegerField()
    status = models.CharField(max_length=16, default="queued")
    version = models.PositiveIntegerField(default=1)
    input_hash = models.CharField(max_length=64, blank=True)
    output_hash = models.CharField(max_length=64, blank=True)
    provider_model = models.CharField(max_length=255, blank=True)
    provider_profile = models.CharField(max_length=255, blank=True)
    approved_output = models.TextField(blank=True)
    error_code = models.CharField(max_length=64, blank=True)
    lease_expires_at = models.DateTimeField(null=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=("turn", "stage_id"), name="swarm_unique_role_stage")]
        indexes = [models.Index(fields=("stage_id", "-updated_at"), name="swarm_role_stage_recent")]


class ConversationRoleEvent(models.Model):
    """Commit-ordered cursor for one conversation; never stores model text."""
    plan = models.ForeignKey(ConversationRolePlan, on_delete=models.CASCADE, related_name="events")
    seq = models.PositiveBigIntegerField()
    stage_id = models.UUIDField()
    receipt = models.JSONField()
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=("plan", "seq"), name="swarm_unique_role_event_seq")]
        indexes = [models.Index(fields=("plan", "stage_id", "seq"), name="swarm_role_event_cursor")]
