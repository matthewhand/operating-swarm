"""Explicit one-shot worker command. No implicit startup."""
import os

from django.core.management.base import BaseCommand, CommandError

from swarm.core.music_worker import run_once


class Command(BaseCommand):
    help = "Dispatch one real music job; requires explicit CLI and operator gates"

    def add_arguments(self, parser):
        parser.add_argument("--once", action="store_true")
        parser.add_argument("--allow-real-http", action="store_true")

    def handle(self, *args, **options):
        if not options["once"] or not options["allow_real_http"]:
            raise CommandError("Refused: --once and --allow-real-http are both required")
        if os.environ.get("OSWARM_MUSIC_REAL_ENABLED") != "1" or os.environ.get("OSWARM_MUSIC_WORKER_APPROVED") != "1":
            raise CommandError("Refused: live-generation approval flags not set")
        self.stdout.write("One job processed" if run_once() else "No eligible job")
