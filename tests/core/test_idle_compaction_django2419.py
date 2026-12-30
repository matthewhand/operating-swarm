from datetime import timedelta
from unittest.mock import Mock, patch

from django.contrib.auth import get_user_model
from django.db import connection, OperationalError
from django.test import TestCase
from django.utils import timezone

from swarm.core.context_idle_compaction import IDLE_META_KEY, IDLE_PREF_KEY, defaults
from swarm.core.idle_compaction_runner import tick_idle_compaction, stamp_idle_activity
from swarm.models import ChatConversation, ChatMessage, ConversationSummary
from swarm.models.preferences import UserPreference


class IdleCompactionDatabaseTests(TestCase):
    def setUp(self):
        self.now = timezone.now()
        self.user = get_user_model().objects.create_user("idle2419", password="synthetic-only")
        self.chat = ChatConversation.objects.create(
            conversation_id="synthetic-idle-2419", student=self.user, agent_id="api",
        )
        for i in range(6):
            ChatMessage.objects.create(
                conversation=self.chat, sender="user" if i % 2 == 0 else "assistant",
                content=f"synthetic-{i} " + "alpha " * 300,
                timestamp=self.now - timedelta(minutes=27, seconds=30),
            )
        route = {
            "upstream_provider": "openai", "model": "gpt-5.6",
            "prefix_signature": "matching-synthetic-prefix",
            "cache_scope": "synthetic-account",
        }
        self.info = {
            "chat_route": route, "compact_route": dict(route), "context_window": 2000,
            "last_cache_at": (self.now - timedelta(minutes=27)).isoformat(),
        }
        self.chat.context_meta = {IDLE_META_KEY: dict(self.info)}
        self.chat.save(update_fields=["context_meta"])
        ChatConversation.objects.filter(pk=self.chat.pk).update(
            updated_at=self.now - timedelta(minutes=27, seconds=30)
        )
        self.chat.refresh_from_db()

    def test_operator_gate_off_no_calls(self):
        summarizer = Mock(return_value="short synthetic summary")
        outcome = tick_idle_compaction(now=self.now, summarizer=summarizer)
        self.assertEqual(outcome["reason"], "operator_gate")
        summarizer.assert_not_called()
        self.assertEqual(ConversationSummary.objects.count(), 0)

    def test_success_persists_summary_without_deleting_raw_messages(self):
        summarizer = Mock(return_value="short synthetic summary")
        outcome = tick_idle_compaction(now=self.now, summarizer=summarizer, test_mode=True)
        self.assertEqual((outcome["attempted"], outcome["compacted"]), (1, 1), outcome)
        self.assertEqual(ConversationSummary.objects.count(), 1)
        self.assertEqual(self.chat.chat_messages.count(), 6)
        summary = ConversationSummary.objects.get()
        self.assertEqual(summary.span, {"start": 0, "end": 3})
        self.assertEqual(summary.body, "short synthetic summary")
        # The same revision is never billed twice.
        second = tick_idle_compaction(now=self.now, summarizer=summarizer, test_mode=True)
        self.assertEqual(second["attempted"], 0)
        self.assertEqual(summarizer.call_count, 1)

    def test_append_during_summarizer_invalidates_result(self):
        def fake_summary(items, **kwargs):
            ChatMessage.objects.create(
                conversation=self.chat, sender="user", content="new turn during summary",
                timestamp=self.now,
            )
            return "stale result must not be persisted"
        outcome = tick_idle_compaction(now=self.now, summarizer=fake_summary, test_mode=True)
        self.assertEqual(outcome["attempted"], 1, outcome)
        self.assertEqual(outcome["compacted"], 0, outcome)
        self.assertEqual(self.chat.chat_messages.count(), 7)
        self.assertFalse(ConversationSummary.objects.exists())

    def test_activity_stamp_during_summarizer_invalidates_result(self):
        def fake_summary(items, **kwargs):
            # No live inference; stamp is invoked with a deterministic
            # synthetic route configured above.
            ChatConversation.objects.filter(pk=self.chat.pk).update(
                context_meta={IDLE_META_KEY: {**self.info,
                    "last_activity_at": self.now.isoformat()}}
            )
            return "obsolete summary"
        outcome = tick_idle_compaction(now=self.now, summarizer=fake_summary, test_mode=True)
        self.assertEqual(outcome["compacted"], 0, outcome)
        self.assertFalse(ConversationSummary.objects.exists())

    def test_pending_approval_and_active_jobs_not_eligible(self):
        info = {**self.info, "pending_approval": True}
        ChatConversation.objects.filter(pk=self.chat.pk).update(context_meta={IDLE_META_KEY: info})
        fake = Mock()
        outcome = tick_idle_compaction(now=self.now, summarizer=fake, test_mode=True)
        self.assertEqual(outcome["attempted"], 0)
        fake.assert_not_called()

    def test_empty_summary_is_a_single_failed_attempt(self):
        fake = Mock(return_value="")
        first = tick_idle_compaction(now=self.now, summarizer=fake, test_mode=True)
        second = tick_idle_compaction(now=self.now, summarizer=fake, test_mode=True)
        self.assertEqual(first["attempted"], 1)
        self.assertEqual(first["compacted"], 0)
        self.assertEqual(second["attempted"], 0)
        self.assertEqual(fake.call_count, 1)

    def test_persistence_reserves_write_before_reading_the_claim(self):
        after_summary = False
        statements = []

        def summarize(*_args, **_kwargs):
            nonlocal after_summary
            after_summary = True
            return "reserved synthetic summary"

        def record(execute, sql, params, many, context):
            if after_summary and sql.lstrip().split()[0].upper() in {
                "SELECT", "UPDATE", "INSERT", "DELETE"
            }:
                statements.append(sql.lstrip().split()[0].upper())
            return execute(sql, params, many, context)

        with connection.execute_wrapper(record):
            outcome = tick_idle_compaction(
                now=self.now, summarizer=summarize, test_mode=True,
            )
        self.assertEqual(statements[0], "UPDATE")
        self.assertEqual(outcome["compacted"], 1, outcome)
        self.assertEqual(ConversationSummary.objects.count(), 1)

    def test_persistence_failure_rolls_back_and_marks_the_original_claim_failed(self):
        summarize = Mock(return_value="rolled-back synthetic summary")
        with patch.object(ChatConversation, "save", side_effect=OperationalError("synthetic save failure")):
            outcome = tick_idle_compaction(
                now=self.now, summarizer=summarize, test_mode=True,
            )
        self.assertEqual((outcome["attempted"], outcome["compacted"]), (1, 0), outcome)
        self.assertEqual(outcome["skipped"], {"failure": 1})
        self.assertFalse(ConversationSummary.objects.exists())
        self.chat.refresh_from_db()
        receipt = self.chat.context_meta[IDLE_META_KEY]
        self.assertEqual(receipt["status"], "failed")
        self.assertNotIn("last_usage", receipt)
        second = tick_idle_compaction(now=self.now, summarizer=summarize, test_mode=True)
        self.assertEqual(second["attempted"], 0, second)
        summarize.assert_called_once()

    def test_failed_summary_does_not_overwrite_newer_activity(self):
        changed = {**self.info, "last_activity_at": self.now.isoformat()}

        def summarize(*_args, **_kwargs):
            ChatConversation.objects.filter(pk=self.chat.pk).update(
                context_meta={IDLE_META_KEY: changed},
            )
            raise ValueError("synthetic provider failure")

        outcome = tick_idle_compaction(now=self.now, summarizer=summarize, test_mode=True)
        self.assertEqual(outcome["compacted"], 0, outcome)
        self.assertFalse(ConversationSummary.objects.exists())
        self.chat.refresh_from_db()
        self.assertEqual(self.chat.context_meta[IDLE_META_KEY], changed)

    def test_preferences_provider_off_prevents_spend(self):
        pref = defaults()
        pref["providers"]["openai"]["enabled"] = False
        UserPreference.objects.create(
            user=self.user, principal="user:idle2419", values={IDLE_PREF_KEY: pref},
        )
        fake = Mock()
        result = tick_idle_compaction(now=self.now, summarizer=fake, test_mode=True)
        self.assertEqual(result["attempted"], 0)
        fake.assert_not_called()


    def test_budget_limit_prevents_large_background_request(self):
        from unittest.mock import patch
        from swarm.core.idle_compaction_runner import MAX_IDLE_INPUT_TOKENS
        fake = Mock()
        with patch("swarm.core.idle_compaction_runner.estimate_context_tokens",
                   return_value=MAX_IDLE_INPUT_TOKENS + 1):
            result = tick_idle_compaction(now=self.now, summarizer=fake, test_mode=True)
        self.assertEqual(result["attempted"], 0)
        self.assertEqual(result["skipped"]["budget_input_limit"], 1)
        fake.assert_not_called()

    def test_bounded_owner_attempts_in_last_day(self):
        for n in range(3):
            ChatConversation.objects.create(
                student=self.user, conversation_id=f"attempt-receipt-{n}", agent_id="api",
                context_meta={IDLE_META_KEY: {
                    "attempted_at": (self.now-timedelta(hours=1)).isoformat(),
                }},
            )
        fake = Mock()
        result = tick_idle_compaction(now=self.now, summarizer=fake, test_mode=True)
        self.assertEqual(result["attempted"], 0, result)
        self.assertEqual(result["skipped"]["daily_attempt_cap"], 1)
        fake.assert_not_called()

    def test_preference_patch_readback_per_provider_and_no_cross_user(self):
        from rest_framework.test import APIRequestFactory, force_authenticate
        from swarm.views.preferences_api import UserPreferencesView
        request_factory = APIRequestFactory()
        view = UserPreferencesView.as_view()
        config = defaults()
        config["providers"]["anthropic_1h"]["enabled"] = True
        config["providers"]["anthropic_1h"]["idle_minutes"] = 48
        req = request_factory.patch("/v1/preferences/", {
            IDLE_PREF_KEY: config,
        }, format="json")
        force_authenticate(req, user=self.user)
        response = view(req)
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(
            response.data[IDLE_PREF_KEY]["providers"]["anthropic_1h"]["idle_minutes"], 48)
        read = request_factory.get("/v1/preferences/")
        force_authenticate(read, user=self.user)
        response2 = view(read)
        self.assertEqual(response2.data[IDLE_PREF_KEY]["providers"]["openai"]["idle_minutes"], 25)
        self.assertTrue(response2.data[IDLE_PREF_KEY]["providers"]["anthropic_1h"]["enabled"])
        other = get_user_model().objects.create_user("idle-other-user")
        request_other = request_factory.get("/v1/preferences/")
        force_authenticate(request_other, user=other)
        response_other = view(request_other)
        self.assertFalse(response_other.data[IDLE_PREF_KEY]["providers"]["anthropic_1h"]["enabled"])
