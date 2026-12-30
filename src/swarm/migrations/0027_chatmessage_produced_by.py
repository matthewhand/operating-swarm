"""ChatMessage.produced_by — the producer of a transcript row's text.

Every assistant row used to be structurally single-identity: the transcript
recorded a role and a body, and which seat had produced it was reconstructed
at render time from whatever seat the page happened to have open. Two rows from
two different seats were therefore indistinguishable, and a row from a seat
the operator had since navigated away from was relabelled with the new one.

This adds the producer as a **column** rather than another ``extra`` key,
because ``extra`` is not queryable and the whole point is that "which seat
produced this row" becomes a question a row can answer.

``blank=True, default=""`` and nothing is back-filled: ``""`` means *unresolved*,
which is the honest state for every row written before this migration and for
every row whose producer the runtime could not name (a roster aggregate has N
producers and therefore none of its own; a canned reply has none either).
Projections omit the key when it is empty rather than substituting a value, so
the additive migration cannot make an old row claim an identity it never had.
"""

from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ("swarm", "0026_chatconversation_purged_at"),
    ]

    operations = [
        migrations.AddField(
            model_name="chatmessage",
            name="produced_by",
            field=models.CharField(blank=True, default="", max_length=255),
        ),
    ]