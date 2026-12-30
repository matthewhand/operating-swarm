"""Bounded idle-compaction scheduler worker. Disabled until operator approves live API spend."""
import logging
import os
from datetime import timedelta

from django.db import transaction
from django.utils import timezone
from swarm.core.chat_compact import build_context_items, build_model_context, choose_parent, llm_summarize_items
from swarm.core.chat_db import turn_from_row
from swarm.core.context_compress_policy import estimate_context_tokens, resolve_model_context_max
from swarm.core.context_idle_compaction import IDLE_META_KEY, IDLE_PREF_KEY, evaluate
from swarm.models import ChatConversation, ChatJob, ConversationSummary
from swarm.models.preferences import UserPreference

log = logging.getLogger(__name__)

# Hard caps for a billable *background* summary, independent of the
# interactive/manual compaction path. Revisit only with measured economics.
MAX_IDLE_INPUT_TOKENS = 65536
MAX_ATTEMPTS_24H_PER_USER = 3
IDLE_REQUEST_TIMEOUT_SECONDS = 40


def tick_idle_compaction(*, now=None, summarizer=None, test_mode=False):
    if not test_mode and os.environ.get("SWARM_IDLE_COMPACTION_ENABLED") != "1":
        return {"attempted": 0, "compacted": 0, "reason": "operator_gate"}
    now = now or timezone.now()
    result = {"attempted": 0, "compacted": 0, "skipped": {}}
    def skip(reason):
        result["skipped"][reason] = result["skipped"].get(reason, 0) + 1
    rows = ChatConversation.objects.filter(
        student_id__isnull=False, trashed_at__isnull=True, purged_at__isnull=True,
        updated_at__lt=now - timedelta(minutes=1),
    ).order_by("-updated_at")[:12]
    for chat in rows:
        if result["attempted"]:
            break  # one paid invocation maximum per sweep
        meta = chat.context_meta if isinstance(chat.context_meta, dict) else {}
        info = meta.get(IDLE_META_KEY)
        if not isinstance(info, dict):
            skip("missing_route_telemetry")
            continue
        if not chat.agent_id or ChatJob.objects.filter(conversation=chat, status__in=("queued", "running")).exists():
            skip("busy_or_unsupported")
            continue
        messages = list(chat.chat_messages.all())
        if len(messages) < 4:
            skip("short_conversation")
            continue
        raw = [turn_from_row(m) for m in messages]
        last_activity = max(chat.updated_at, max(m.timestamp for m in messages))
        route = info.get("chat_route") or {}
        compact = info.get("compact_route") or {}
        if not isinstance(route, dict) or not isinstance(compact, dict):
            skip("unverified_route")
            continue
        last_cache = info.get("last_cache_at")
        if isinstance(last_cache, str):
            from datetime import datetime
            try: last_cache = datetime.fromisoformat(last_cache)
            except ValueError: last_cache = None
        if not hasattr(last_cache, "tzinfo"):
            last_cache = None
        pref = UserPreference.objects.filter(user=chat.student).first()
        settings = (pref.values or {}).get(IDLE_PREF_KEY) if pref else {}
        revision = (chat.updated_at.isoformat(), messages[-1].pk,
                    chat.summaries.order_by("-id").values_list("id", flat=True).first())
        last_stamp = info.get("last_activity_at")
        if isinstance(last_stamp, str):
            from datetime import datetime
            try: last_activity = max(last_activity, datetime.fromisoformat(last_stamp))
            except (ValueError, TypeError): pass
        used_tokens = estimate_context_tokens(build_model_context(raw, list(chat.summaries.all())))
        if used_tokens > MAX_IDLE_INPUT_TOKENS:
            skip("budget_input_limit")
            continue
        since = (now - timedelta(hours=24)).isoformat()
        # Stored attempt receipts survive worker restarts. This is a best-
        # effort owner budget: cross-worker races are still prevented per
        # conversation by the revision claim below.
        prior_attempts = ChatConversation.objects.filter(
            student=chat.student,
            context_meta__idle_compaction__attempted_at__gte=since,
        ).count()
        if prior_attempts >= MAX_ATTEMPTS_24H_PER_USER:
            skip("daily_attempt_cap")
            continue
        decision = evaluate(
            settings=settings, chat_route=route, compact_route=compact,
            used_tokens=used_tokens,
            context_window=info.get("context_window") or resolve_model_context_max(model_id=route.get("model")),
            last_activity_at=last_activity, last_cache_at=last_cache, now=now,
            busy=bool(info.get("busy") or info.get("pending_approval")),
            previously_attempted=info.get("attempted_revision") == str(revision),
        )
        if not decision.eligible:
            skip(decision.reason)
            continue
        end = len(raw) - 3  # keep recent two turns
        items = build_context_items(raw, chat.summaries.all())
        mix = [item for item in items if
               (item.get("kind") == "summary" and item.get("span", {}).get("start", 0) <= end)
               or (isinstance(item.get("offset"), int) and item["offset"] <= end)]
        if not mix:
            skip("nothing_to_summarize")
            continue
        state = {
            **info, "attempted_revision": str(revision),
            "attempted_at": now.isoformat(), "status": "running",
        }
        claimed_meta = {**meta, IDLE_META_KEY: state}
        if ChatConversation.objects.filter(
            pk=chat.pk, updated_at=chat.updated_at, context_meta=meta,
        ).update(context_meta=claimed_meta) != 1:
            skip("concurrent_claim")
            continue
        result["attempted"] += 1
        try:
            measured_usage = {}
            if summarizer is None:
                summary = llm_summarize_items(
                    mix, agent_id=chat.agent_id,
                    usage_callback=lambda usage: measured_usage.update(usage),
                    request_timeout_seconds=IDLE_REQUEST_TIMEOUT_SECONDS,
                )
            else:
                summary = summarizer(mix, agent_id=chat.agent_id)
            if not isinstance(summary, str) or not summary.strip():
                raise ValueError("empty summary")
            with transaction.atomic():
                # Acquire write intent before any reads. SQLite ignores
                # select_for_update; a deferred read-to-write upgrade can fail
                # while the losing worker finishes its claim UPDATE.
                if ChatConversation.objects.filter(
                    pk=chat.pk, updated_at=chat.updated_at,
                    context_meta=claimed_meta,
                ).update(context_meta=claimed_meta) != 1:
                    skip("claim_lost")
                    continue
                current = ChatConversation.objects.select_for_update().get(pk=chat.pk)
                current_messages = list(current.chat_messages.all())
                new_revision = (current.updated_at.isoformat(),
                                current_messages[-1].pk if current_messages else None,
                                current.summaries.order_by("-id").values_list("id", flat=True).first())
                if (new_revision != revision
                    or ChatJob.objects.filter(
                        conversation=current, status__in=("queued", "running")
                    ).exists()
                    or bool((current.context_meta or {}).get(IDLE_META_KEY, {}).get("busy"))
                    or bool((current.context_meta or {}).get(IDLE_META_KEY, {}).get("pending_approval"))):
                    skip("changed_during_summary")
                    continue
                current_info = (current.context_meta or {}).get(IDLE_META_KEY) or {}
                if (current_info.get("attempted_revision") != str(revision) or
                    current_info.get("last_activity_at") != state.get("last_activity_at")):
                    skip("claim_lost")
                    continue
                prior = list(current.summaries.all())
                ConversationSummary.objects.create(
                    conversation=current, span={"start": 0, "end": end},
                    parent_summary=choose_parent(prior, 0, end), body=summary.strip())
                # Keep the claimed state immutable: a save or commit failure
                # rolls back to it, and failure cleanup must match that receipt.
                completed = {
                    **state, "status": "compacted",
                    # Request usage, not a cache hit or pricing estimate.
                    "last_usage": measured_usage or {"status": "not_reported"},
                }
                current.context_meta = {**current.context_meta, IDLE_META_KEY: completed}
                current.save(update_fields=["context_meta"])
            result["compacted"] += 1
        except Exception:
            log.warning("Idle compaction failed (contents suppressed)")
            ChatConversation.objects.filter(pk=chat.pk, context_meta=claimed_meta).update(
                context_meta={**meta, IDLE_META_KEY: {**state, "status": "failed"}})
            skip("failure")
    return result


def stamp_idle_activity(*, user, conversation_id, agent_id, model_id=None, context_window=None):
    """Mark a real API send's activity, without claiming a provider cache hit."""
    if not getattr(user, "pk", None) or not conversation_id or not agent_id:
        return False
    with transaction.atomic():
        chat = ChatConversation.objects.select_for_update().filter(
            pk=conversation_id, student=user, agent_id=agent_id,
        ).first()
        if chat is None or chat.trashed_at or chat.purged_at:
            return False
        meta = chat.context_meta if isinstance(chat.context_meta, dict) else {}
        old = meta.get(IDLE_META_KEY) if isinstance(meta.get(IDLE_META_KEY), dict) else {}
        old = dict(old)
        old["last_activity_at"] = timezone.now().isoformat()
        if isinstance(model_id, str) and model_id:
            old["chat_route"] = {"model": model_id, "upstream_provider": "other"}
        # Compaction model is independently resolved. Never assume equivalent
        # providers just because both names go through an OpenAI-compatible API.
        try:
            from swarm.core.chat_compact import resolve_compact_model
            old["compact_route"] = {
                "model": resolve_compact_model(agent_id),
                "upstream_provider": "other",
            }
        except Exception:
            old["compact_route"] = {}
        if isinstance(context_window, int) and context_window > 0:
            old["context_window"] = context_window
        chat.context_meta = {**meta, IDLE_META_KEY: old}
        chat.save(update_fields=["context_meta"])
    return True
