"""ChatMessage.speaker_agent_id — the seat the operator is addressed by.

``produced_by`` (0027) answers "which seat's turn wrote this text".
``speaker_agent_id`` answers a different question: "who is speaking". They
disagree for every non-entry node of a seat graph and for every turn that ends in
a handoff; after a handoff they agree, which is the one case where collapsing them
would have looked harmless. Two columns with two names.

Like ``produced_by`` this is additive and empty for every pre-existing row, and
nothing is back-filled. Empty means *not recorded*, and every projection omits the
key -- the substitution a reader is tempted to make when it finds nothing is "the
seat I already have open", which is precisely the defect this removes.

Back-filling from ``ChatConversation.agent_id`` would have been easy and would have
been a lie for the rows written before it: it would assert those rows were
presented by a seat at a time when nothing recorded whether a handoff had moved
the pointer.
"""

from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ("swarm", "0027_chatmessage_produced_by"),
    ]

    operations = [
        migrations.AddField(
            model_name="chatmessage",
            name="speaker_agent_id",
            field=models.CharField(blank=True, default="", max_length=255),
        ),
    ]