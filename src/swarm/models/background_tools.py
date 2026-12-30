"""Durable receipts for individual opted-in SDK tool executions, not ChatJobs."""
from django.db import models


class BackgroundToolReceipt(models.Model):
    id = models.CharField(max_length=64, primary_key=True)
    owner = models.ForeignKey("auth.User", on_delete=models.CASCADE)
    conversation = models.ForeignKey("swarm.ChatConversation", on_delete=models.CASCADE)
    agent_id = models.CharField(max_length=128)
    tool_call_id = models.CharField(max_length=255)
    tool_name = models.CharField(max_length=128)
    worker_id = models.CharField(max_length=64)
    status = models.CharField(max_length=40, default="running")
    backgrounded = models.BooleanField(default=False)
    notice_claimed = models.BooleanField(default=False)  # acknowledged by a provider response
    notice_lease_token = models.CharField(max_length=64, blank=True, default="")
    notice_lease_until = models.FloatField(default=0)
    ui_event_seq = models.BigIntegerField(null=True)
    wake_route = models.JSONField(default=dict, blank=True)
    wake_request_id = models.UUIDField(null=True)
    started_at = models.FloatField()
    finished_at = models.FloatField(null=True)
    lease_expires_at = models.FloatField()
    exit_code = models.IntegerField(null=True)
    output = models.TextField(default="", blank=True)
    error = models.TextField(default="", blank=True)

    class Meta:
        app_label = "swarm"
        constraints = [
            models.UniqueConstraint(fields=["owner", "conversation", "agent_id", "tool_call_id"],
                                    name="swarm_tool_receipt_call"),
        ]
        indexes = [models.Index(fields=["owner", "conversation", "agent_id", "backgrounded"],
                                name="swarm_tool_receipt_scope")]


class DirectSocketTurn(models.Model):
    """A waiting/running authenticated direct websocket turn, not a transcript."""
    conversation = models.ForeignKey("swarm.ChatConversation", on_delete=models.CASCADE)
    state = models.CharField(max_length=8, default="waiting")
    created_at = models.DateTimeField(auto_now_add=True)
    expires_at = models.DateTimeField()

    class Meta:
        app_label = "swarm"
        indexes = [models.Index(fields=["conversation", "state", "expires_at"],
                                name="swarm_direct_socket_scope")]
