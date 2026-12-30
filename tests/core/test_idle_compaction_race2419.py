from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from threading import Barrier
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.db import close_old_connections
from django.test import TransactionTestCase
from django.utils import timezone

from swarm.core.context_idle_compaction import IDLE_META_KEY, evaluate
from swarm.core.idle_compaction_runner import tick_idle_compaction
from swarm.models import ChatConversation, ChatMessage, ConversationSummary


class ConcurrentIdleClaims2419(TransactionTestCase):
    reset_sequences = False

    def setUp(self):
        self.now = timezone.now()
        user = get_user_model().objects.create_user("two-workers-2419")
        chat = ChatConversation.objects.create(
            conversation_id="two-workers-synthetic", student=user, agent_id="api"
        )
        for n in range(6):
            ChatMessage.objects.create(
                conversation=chat, sender="assistant" if n % 2 else "user",
                timestamp=self.now-timedelta(minutes=26),
                content=f"synthetic {n} " + "hello " * 250)
        route = {
            "upstream_provider": "openai", "model": "gpt-5.6",
            "prefix_signature": "synthetic", "cache_scope": "synthetic",
        }
        ChatConversation.objects.filter(pk=chat.pk).update(
            updated_at=self.now-timedelta(minutes=26),
            context_meta={IDLE_META_KEY: {
                "chat_route": route, "compact_route": route,
                "context_window": 2000,
                "last_cache_at": (self.now-timedelta(minutes=26)).isoformat(),
            }},
        )

    def test_concurrent_workers_only_one_claims_summary(self):
        barrier = Barrier(2)
        def synchronise(**kwargs):
            decision = evaluate(**kwargs)
            if decision.eligible:
                barrier.wait(timeout=8)
            return decision

        def worker():
            try:
                return tick_idle_compaction(
                    now=self.now, summarizer=lambda items, **kwargs: "unique synthetic",
                    test_mode=True)
            finally:
                close_old_connections()

        with patch("swarm.core.idle_compaction_runner.evaluate", side_effect=synchronise):
            with ThreadPoolExecutor(max_workers=2) as pool:
                futures = [pool.submit(worker) for _ in range(2)]
                rows = [f.result(timeout=12) for f in futures]
        self.assertEqual(ConversationSummary.objects.count(), 1, rows)
        self.assertEqual(sum(r["attempted"] for r in rows), 1, rows)
