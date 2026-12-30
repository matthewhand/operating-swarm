import uuid

from django.db import models
from django.utils import timezone


class ChatConversation(models.Model):
    """One chat session scoped to an agent (REQ-105).

    Messages, info-blocks, and compact summaries belong to this row — not
    a loose agent-global blob. ``cli_session_id`` binds a CLI provider id
    when imports; this model does not list provider sessions.
    """

    conversation_id = models.CharField(max_length=255, primary_key=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    student = models.ForeignKey("auth.User", on_delete=models.CASCADE, blank=True, null=True)
    agent_id = models.CharField(max_length=128, blank=True, default="", db_index=True)
    title = models.CharField(max_length=255, blank=True, default="")
    snippet = models.CharField(max_length=255, blank=True, default="")
    labels = models.JSONField(blank=True, default=list)
    cli_session_id = models.CharField(max_length=128, blank=True, default="")
    context_meta = models.JSONField(blank=True, default=dict)
    # side-channel chrome. Attachment bytes stay on disk.
    ui_events = models.JSONField(blank=True, default=list)
    # Settings trash. Null means the thread is active.
    trashed_at = models.DateTimeField(blank=True, null=True)
    # hard-delete tombstone. ``empty_trash`` retires the id instead of
    # dropping the row, because "the row is gone" is indistinguishable from
    # "this thread never existed" — and the one-way ``chat_store`` JSON import
    # treats an empty DB thread as never-existed, so a deleted conversation
    # came back and was re-written into the database. The row carries no
    # content (see ``chat_repository.empty_trash``); it exists only to refuse
    # the id forever. Null means never purged.
    purged_at = models.DateTimeField(blank=True, null=True)

    class Meta:
        app_label = "swarm"
        verbose_name = "Chat Conversation"
        verbose_name_plural = "Chat Conversations"
        indexes = [
            models.Index(fields=["student", "agent_id", "-updated_at"], name="swarm_chat_agent_upd"),
        ]

    def __str__(self):
        return f"ChatConversation({self.conversation_id})"

    @property
    def messages(self):
        return self.chat_messages.all()

class ChatMessage(models.Model):
    """Stores individual chat messages within a conversation."""
    conversation = models.ForeignKey(ChatConversation, related_name="chat_messages", on_delete=models.CASCADE)
    sender = models.CharField(max_length=50)
    content = models.TextField()
    # Default only — callers may pass a historical ``ts``. auto_now_add would
    # overwrite that on insert and scramble restore order.
    timestamp = models.DateTimeField(default=timezone.now)
    tool_call_id = models.CharField(max_length=255, blank=True, null=True)
    # restore metadata (ts, edited, seq, kind, …). Django is SoT.
    extra = models.JSONField(blank=True, default=dict)
    # --- Speaker attribution: the PRODUCER of this row's text. ---
    #
    # Provenance: which seat's turn generated the text, which is not the same
    # question as which seat the operator is talking to. A team row, a handoff
    # chain and a delegated leg each have a producer and a presenter that can
    # disagree, so they are two columns with two names rather than one
    # agent-shaped field that makes them indistinguishable.
    #
    # Defaults to ``""`` and ``""`` means *unresolved*, not *unknown seat*:
    # every projection omits the key instead of substituting a value. A roster
    # aggregate has N producers and so no single one; a canned reply has none.
    # Silence is a valid answer and a plausible wrong name is not.
    # ``speaker_attribution`` is the single home for the key.
    #
    # No index and no uniqueness: nothing queries by producer, and tying a row
    # to (conversation, producer) would collapse two rows from the same seat —
    # a real case, and the one an instance-distinguishing overlay has to be
    # free to render.
    produced_by = models.CharField(max_length=255, blank=True, default="")
    # --- Speaker attribution: the PRESENTER of this row. ---
    #
    # Which seat the operator is addressed by here. That is the conversation's own
    # seat unless a handoff moved it, and it is what the bubble's avatar should
    # answer to. Distinct from ``produced_by`` above on purpose: a seat graph
    # answers as one of its nodes while the operator is talking to the seat, and
    # the two disagree for every non-entry node. After a handoff they agree --
    # which is the one case where collapsing them would have looked harmless.
    #
    # Blank is a real state and means "not recorded": a row written before this
    # column existed, or a turn on a socket that could not name its seat.
    # Projections omit the key rather than substituting, because the substitution
    # a reader is tempted to make -- "the seat I already have open" -- is the defect
    # this column removes.
    speaker_agent_id = models.CharField(max_length=255, blank=True, default="")

    class Meta:
        ordering = ["timestamp", "id"]
        verbose_name = "Chat Message"
        verbose_name_plural = "Chat Messages"

    def __str__(self):
        return self.content[:50]


class ChatAttachment(models.Model):
    """Uploaded file attached to the next chat send (REQ-38).

    Bytes live under ``SWARM_USER_DATA_DIR/attachments`` (or
    ``SWARM_ATTACHMENTS_DIR``), keyed by owner + id. SQLite holds metadata
    only — no Neon, no secrets in fixtures.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    owner = models.ForeignKey(
        "auth.User",
        on_delete=models.CASCADE,
        related_name="chat_attachments",
    )
    conversation_id = models.CharField(max_length=255, blank=True, default="")
    original_name = models.CharField(max_length=512)
    content_type = models.CharField(max_length=255, blank=True, default="")
    size = models.PositiveIntegerField()
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        app_label = "swarm"
        verbose_name = "Chat Attachment"
        verbose_name_plural = "Chat Attachments"
        ordering = ["created_at"]

    def __str__(self):
        return f"ChatAttachment({self.original_name})"


class ConversationSummary(models.Model):
    """Nested compact of a conversation span (REQ-37).

    Raw turns stay in ``ChatMessage`` / JSON on disk. This row is the
    summarised equivalent used as model context going forward.
    ``span`` is inclusive raw-transcript offsets: ``{"start": int, "end": int}``.
    ``parent_summary`` points at an earlier summary nested inside this one.
    """

    conversation = models.ForeignKey(
        ChatConversation,
        related_name="summaries",
        on_delete=models.CASCADE,
    )
    span = models.JSONField(default=dict)
    parent_summary = models.ForeignKey(
        "self",
        related_name="child_summaries",
        on_delete=models.SET_NULL,
        blank=True,
        null=True,
    )
    body = models.TextField()
    # unticked = transcript stays for humans, but the summary (and its
    # span) stops feeding model context — a lightweight "new chat".
    include_in_context = models.BooleanField(default=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        app_label = "swarm"
        ordering = ["created_at", "id"]
        verbose_name = "Conversation Summary"
        verbose_name_plural = "Conversation Summaries"

    def __str__(self):
        return f"ConversationSummary({self.pk}, {self.conversation_id})"


# Marketplace models live in a submodule; import them here so they are always
# registered with Django when the app loads. Otherwise a stray import of
# swarm.models.core_models at test collection registers them without
# migrations and breaks test-database serialization.
from swarm.models.core_models import (  # noqa: E402
    Blueprint,
    MarketplaceIndex,
    MCPConfig,
)
from swarm.models.activity import ActivityEventRow  # noqa: E402
from swarm.models.company import Company  # noqa: E402
from swarm.models.herdr import HerdrAgent  # noqa: E402
from swarm.models.preferences import RemoteBotPreference, UserPreference  # noqa: E402
from swarm.models.shared_library import SharedLibraryItem  # noqa: E402
from swarm.models.chat_jobs import ChatJob  # noqa: E402
from swarm.models.idea_goals import IdeaGoal  # noqa: E402
from swarm.models.background_tools import BackgroundToolReceipt, DirectSocketTurn  # noqa: E402
from swarm.models.music_jobs import MusicJob, MusicWorkerLease, MusicSettingsRecord  # noqa: E402
from swarm.models.chat_rooms import ChatRoom, ChatRoomParticipant, ChatRoomEvent  # noqa: E402
from swarm.models.memory import GlobalMemory, ProjectMemory  # noqa: E402
from swarm.models.local_memory import LocalMemory, LocalMemoryGrant  # noqa: E402
from swarm.models.role_pipeline import ConversationRolePlan, ConversationRoleTurn, ConversationRoleStageReceipt, ConversationRoleEvent  # noqa: E402

__all__ = [
    "ChatConversation",
    "ChatMessage",
    "ChatAttachment",
    "ConversationSummary",
    "Blueprint",
    "MCPConfig",
    "MarketplaceIndex",
    "HerdrAgent",
    "UserPreference",
    "RemoteBotPreference",
    "Company",
    "ActivityEventRow",
    "SharedLibraryItem",
    "ChatJob",
    "IdeaGoal",
    "BackgroundToolReceipt",
    "DirectSocketTurn",
    "MusicJob",
    "MusicWorkerLease",
    "MusicSettingsRecord",
    "ChatRoom",
    "ChatRoomParticipant",
    "ChatRoomEvent",
    "GlobalMemory",
    "ProjectMemory",
    "LocalMemory",
    "LocalMemoryGrant",
]


class RememberedOwnerBrowser(models.Model):
    """Revocable proof of a browser previously enrolled by password login."""
    user = models.ForeignKey("auth.User", on_delete=models.CASCADE)
    token_hash = models.CharField(max_length=64, unique=True)
    auth_hash = models.CharField(max_length=128)
    staff = models.BooleanField(default=False)
    superuser = models.BooleanField(default=False)
    created_at = models.DateTimeField(auto_now_add=True)
    expires_at = models.DateTimeField(db_index=True)
