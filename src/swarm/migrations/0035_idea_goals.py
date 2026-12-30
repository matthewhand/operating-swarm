import uuid
from django.db import migrations, models
import django.db.models.deletion


class Migration(migrations.Migration):
    dependencies = [("swarm", "0034_background_tool_receipts")]
    operations = [
        migrations.CreateModel(
            name="IdeaGoal",
            fields=[
                ("id", models.UUIDField(default=uuid.uuid4, editable=False, primary_key=True, serialize=False)),
                ("agent_id", models.CharField(max_length=128)),
                ("request_id", models.UUIDField()),
                ("title", models.CharField(max_length=160)),
                ("task", models.TextField()),
                ("source_kind", models.CharField(default="user", max_length=12)),
                ("goal_at", models.DateTimeField(blank=True, null=True)),
                ("task_request_id", models.UUIDField(default=uuid.uuid4, editable=False, unique=True)),
                ("started_at", models.DateTimeField(blank=True, null=True)),
                ("achieved_at", models.DateTimeField(blank=True, null=True)),
                ("created_at", models.DateTimeField(auto_now_add=True)),
                ("owner", models.ForeignKey(on_delete=django.db.models.deletion.CASCADE, to="auth.user")),
                ("conversation", models.ForeignKey(on_delete=django.db.models.deletion.CASCADE, to="swarm.chatconversation")),
                ("source_job", models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.SET_NULL, related_name="suggested_ideas", to="swarm.chatjob")),
                ("job", models.OneToOneField(blank=True, null=True, on_delete=django.db.models.deletion.SET_NULL, related_name="idea_goal", to="swarm.chatjob")),
            ],
            options={"constraints": [models.UniqueConstraint(fields=("owner", "conversation", "request_id"),
                                                            name="idea_goal_owner_conversation_request")]},
        ),
    ]
