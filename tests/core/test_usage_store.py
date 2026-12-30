"""No Django or external providers. Each child opens the same temporary file."""

import multiprocessing
import sqlite3

import pytest

from swarm.core import usage_guardrails as guard
from swarm.core.provider_contract import NormalizedUsageEvent
from swarm.core.usage_store import SharedUsageLedger


def _race(path, key, barrier, results):
    store = SharedUsageLedger(path)
    barrier.wait(timeout=15)
    try:
        store.reserve(key, "provider", key, 6, 100)
    except RuntimeError as exc:
        results.put(str(exc))
    else:
        results.put("admitted")


@pytest.fixture
def journal(tmp_path, monkeypatch):
    path = tmp_path / "usage.sqlite"
    monkeypatch.setenv("SWARM_USAGE_DB", str(path))
    return guard.get_default_ledger()


def test_simultaneous_worker_admission(journal):
    guard.set_quota_limits(
        provider_limits={"provider": guard.ProviderQuotaLimit("provider", hard_stop=10)}
    )
    ctx = multiprocessing.get_context("spawn")
    results, barrier = ctx.Queue(), ctx.Barrier(2)
    children = [
        ctx.Process(target=_race, args=(journal.path, key, barrier, results))
        for key in ("a", "b")
    ]
    for process in children:
        process.start()
    for process in children:
        process.join(20)
        assert process.exitcode == 0
    outcomes = [results.get(timeout=2) for _ in children]
    assert outcomes.count("admitted") == 1
    assert any("cap 10" in value for value in outcomes)
    assert journal.provider_totals("provider")["tokens"] == 6


def test_release_retry_settlement_and_duplicate(journal):
    journal.reserve("receipt", "p", "s", 8, 10)
    assert journal.finish("receipt", unsent=True)
    assert journal.session_totals("s")["tokens"] == 0
    journal.reserve("receipt", "p", "s", 8, 10)
    assert journal.finish("receipt", tokens=12)
    restarted = SharedUsageLedger(journal.path)
    assert not restarted.finish("receipt", tokens=48)
    with pytest.raises(RuntimeError, match="already accounted"):
        restarted.reserve("receipt", "p", "s", 8, 10)
    assert restarted.session_totals("s")["tokens"] == 12


def test_worker_loss_prevents_replay_and_keeps_debit(journal):
    journal.reserve("lost", "p", "s", 8, 10)
    with sqlite3.connect(journal.path) as db:
        db.execute("UPDATE meter SET expires=0")
    restarted = SharedUsageLedger(journal.path)
    restarted.reserve("next", "p", "s", 1, 10)
    assert not restarted.finish("lost", unsent=True)
    assert restarted.session_totals("s")["tokens"] == 9
    with pytest.raises(RuntimeError, match="already accounted"):
        restarted.reserve("lost", "p", "s", 1, 10)


def test_shared_session_cap_across_providers_and_uncertain_cancel(journal):
    guard.set_quota_limits(session_limit=guard.SessionQuotaLimit(max_tokens=10))
    journal.reserve("first", "p", "s", 8, 10)
    assert journal.finish("first")
    with pytest.raises(RuntimeError, match="token limit"):
        SharedUsageLedger(journal.path).reserve("second", "other", "s", 2, 10)
    journal.reserve("third", "other", "another", 2, 10)
    guard.clear_quota_limits()
    assert guard.get_quota_limits() == ({}, None)
    assert journal.session_totals("s")["tokens"] == 8


def test_event_deduplication_privacy_and_windows(journal):
    event = NormalizedUsageEvent(
        provider_id="p",
        session_id="s",
        input_tokens=3,
        output_tokens=2,
        metadata={"private": "do-not-persist"},
        context_used=3,
        context_limit=12,
    )
    assert journal.record(event, receipt="abc", now=100)
    assert not journal.record(event, receipt="abc", now=101)
    assert journal.provider_totals("p", window_seconds=5, now=106)["tokens"] == 0
    summary = guard.build_usage_summary(session_id="s", now=101)
    assert summary["session"]["tokens"] == 5
    assert summary["session"]["context_percent"] == 25
    assert summary["session"]["spend_usd"] is None
    assert b"do-not-persist" not in journal.path.read_bytes()


def test_broken_journal_never_reverts_to_empty_counters(journal):
    journal.path.write_bytes(b"invalid journal")
    with pytest.raises(sqlite3.DatabaseError):
        guard.evaluate_preflight(provider_id="p")


def test_acp_repeated_event_identity_across_restart(journal):
    payload = {"sessionId": "native", "eventId": "one", "inputTokens": 12}
    for key in ["one", "one", "two"]:
        guard.ingest_acp_usage_update(
            guard.get_default_ledger(),
            "provider",
            {**payload, "eventId": key},
            session_id="owned",
        )
    assert journal.session_totals("owned")["tokens"] == 24
    assert journal.session_totals("native")["tokens"] == 0
    assert guard.build_usage_summary()["storage"] == "shared_local"


def test_failed_transaction_leaves_no_partial_reservation(journal):
    journal.reserve("first", "p", "s", 3, 10)
    with pytest.raises(ValueError):
        with journal.transaction(write=True) as db:
            db.execute("UPDATE meter SET tokens=77")
            raise ValueError("abort transaction")
    assert SharedUsageLedger(journal.path).session_totals("s")["tokens"] == 3
    journal.reserve("second", "p", "s", 1, 10)
    assert journal.session_totals("s")["tokens"] == 4
