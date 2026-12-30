"""Add dormant multi-agent room, membership and event storage (#2370).

No RunPython, legacy ChatConversation changes, data writes or runtime wiring.
"""
import uuid

import django.db.models.deletion
from django.conf import settings
from django.db import migrations, models
from django.db.models import Q


class Migration(migrations.Migration):

    dependencies = [
        ("swarm", "0029_chat_job"),
        migrations.swappable_dependency(settings.AUTH_USER_MODEL),
    ]

    operations = [
        migrations.CreateModel(
            name="ChatRoom",
            fields=[
                ("id", models.UUIDField(default=uuid.uuid4, editable=False, primary_key=True, serialize=False)),
                ("title", models.CharField(blank=True, default="", max_length=255)),
                ("anchor_agent_id", models.CharField(max_length=255)),
                ("created_at", models.DateTimeField(auto_now_add=True)),
                ("updated_at", models.DateTimeField(auto_now=True)),
                ("conversation", models.OneToOneField(
                    on_delete=django.db.models.deletion.PROTECT,
                    related_name="room",
                    to="swarm.chatconversation",
                )),
                ("owner", models.ForeignKey(
                    on_delete=django.db.models.deletion.PROTECT,
                    related_name="swarm_chat_rooms",
                    to=settings.AUTH_USER_MODEL,
                )),
            ],
        ),
        migrations.CreateModel(
            name="ChatRoomParticipant",
            fields=[
                ("id", models.UUIDField(default=uuid.uuid4, editable=False, primary_key=True, serialize=False)),
                ("kind", models.CharField(choices=[("agent", "Agent"), ("operator", "Operator")], max_length=16)),
                ("agent_id", models.CharField(blank=True, default="", max_length=255)),
                ("joined_at", models.DateTimeField(auto_now_add=True)),
                ("left_at", models.DateTimeField(blank=True, null=True)),
                ("operator", models.ForeignKey(
                    blank=True, null=True,
                    on_delete=django.db.models.deletion.PROTECT,
                    related_name="+",
                    to=settings.AUTH_USER_MODEL,
                )),
                ("room", models.ForeignKey(
                    on_delete=django.db.models.deletion.PROTECT,
                    related_name="participants",
                    to="swarm.chatroom",
                )),
            ],
            options={
                "constraints": [
                    models.CheckConstraint(
                        condition=(
                            (Q(kind="agent", operator__isnull=True) & ~Q(agent_id=""))
                            | Q(kind="operator", operator__isnull=False, agent_id="")
                        ),
                        name="swarm_room_member_ident",
                    ),
                    models.UniqueConstraint(
                        fields=("room", "agent_id"),
                        condition=Q(kind="agent", left_at__isnull=True),
                        name="swarm_room_agent_active",
                    ),
                    models.UniqueConstraint(
                        fields=("room", "operator"),
                        condition=Q(kind="operator", left_at__isnull=True),
                        name="swarm_room_user_active",
                    ),
                ],
            },
        ),
        migrations.CreateModel(
            name="ChatRoomEvent",
            fields=[
                ("id", models.UUIDField(default=uuid.uuid4, editable=False, primary_key=True, serialize=False)),
                ("sequence", models.PositiveBigIntegerField()),
                ("event_type", models.CharField(max_length=64)),
                ("payload", models.JSONField(blank=True, default=dict)),
                ("occurred_at", models.DateTimeField(auto_now_add=True)),
                ("room", models.ForeignKey(
                    on_delete=django.db.models.deletion.PROTECT,
                    related_name="events",
                    to="swarm.chatroom",
                )),
            ],
            options={
                "ordering": ["sequence"],
                "constraints": [
                    models.UniqueConstraint(
                        fields=("room", "sequence"),
                        name="swarm_room_event_seq",
                    ),
                ],
            },
        ),
    ]
