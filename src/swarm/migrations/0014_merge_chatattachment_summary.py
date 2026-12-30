# Merge 0012_chatattachment with 0012_herdragent → 0013_conversationsummary.

from django.db import migrations


class Migration(migrations.Migration):

    dependencies = [
        ("swarm", "0012_chatattachment"),
        ("swarm", "0013_conversationsummary"),
    ]

    operations = []
