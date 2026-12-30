"""Bounded expired music media cleanup. Dry-run unless --apply is explicitly chosen."""
from django.core.management.base import BaseCommand
from django.utils import timezone

from swarm.models.music_jobs import MusicJob


class Command(BaseCommand):
    help = "Count expired music jobs (default); --apply deletes expired job/audio rows"

    def add_arguments(self, parser):
        parser.add_argument("--apply", action="store_true")
        parser.add_argument("--limit", type=int, default=100)

    def handle(self, *args, **options):
        limit = options["limit"]
        if limit < 1 or limit > 500:
            self.stderr.write("Limit must be 1..500")
            return
        stale = list(MusicJob.objects.filter(expires_at__lte=timezone.now())
                     .order_by("expires_at").values_list("pk", flat=True)[:limit])
        if options["apply"] and stale:
            MusicJob.objects.filter(pk__in=stale).delete()
        self.stdout.write(f"{'deleted' if options['apply'] else 'would_delete'}={len(stale)}")
