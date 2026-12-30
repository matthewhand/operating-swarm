"""Real admission journal with synthetic providers, sockets and ACP reports."""

import asyncio
import json
import threading
from types import SimpleNamespace

import pytest

from swarm.core import usage_guardrails as guard
from swarm.core.acp_protocol import AcpStdioClient
from swarm.core.dispatch_usage import (
    Dispatch,
    DispatchRefused,
    active_leg,
    turn_receipt,
)


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_USAGE_DB", str(tmp_path / "usage.sqlite"))
    return guard.get_default_ledger()


def turn(key, provider="p", session="s"):
    return Dispatch(session, key, [("leg", provider, "api")], "abcd" * 6)


async def test_chat_turn_reservation_competes_with_worker(store):
    guard.set_quota_limits(
        provider_limits={"p": guard.ProviderQuotaLimit("p", hard_stop=10)}
    )
    async with turn("first").admitted() as legs:
        with pytest.raises(RuntimeError, match="cap 10"):
            store.reserve("worker", "p", "other", 5, 10)
        with pytest.raises(DispatchRefused, match="cap 10"):
            async with turn("second").admitted():
                pytest.fail("overcommitted")
        legs["leg"].start("hello")
        legs["leg"].complete("done")
    assert store.session_totals("s")["tokens"] == 7
    assert active_leg.get() is None
    with pytest.raises(DispatchRefused, match="already admitted"):
        async with turn("first").admitted():
            pytest.fail("replayed")


async def test_cancel_while_waiting_for_commit_releases_unsent_work(store, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    dispatch = turn("waiting")
    original = dispatch._admit

    def delay():
        original()
        entered.set()
        assert release.wait(5)

    monkeypatch.setattr(dispatch, "_admit", delay)

    async def wait():
        async with dispatch.admitted():
            pytest.fail("cancelled turn started")

    task = asyncio.create_task(wait())
    assert await asyncio.to_thread(entered.wait, 5)
    task.cancel()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert store.session_totals("s")["tokens"] == 0
    async with turn("waiting").admitted():
        pass


async def test_partial_stop_keeps_one_receipt_and_only_started_cost(store):
    routes = [("one", "p", "api"), ("two", "q", "remote")]
    with pytest.raises(asyncio.CancelledError):
        async with Dispatch("s", "batch", routes, "abcd").admitted() as legs:
            legs["two"].start("abcd")
            raise asyncio.CancelledError
    assert store.provider_totals("p")["tokens"] == 0
    assert store.provider_totals("q")["tokens"] == 1
    with pytest.raises(DispatchRefused, match="already admitted"):
        async with turn("batch").admitted():
            pytest.fail("partial batch was replayed")


async def test_matching_acp_report_supersedes_estimate_on_pooled_client(
    store, monkeypatch
):
    def report(payload):
        guard.ingest_acp_usage_update(store, "p", payload, session_id="s")

    client = AcpStdioClient([], on_usage_update=report)

    async def stream(session_id, *_args, **_kwargs):
        client._dispatch_line(
            json.dumps(
                {
                    "method": "usage_update",
                    "params": {
                        "sessionId": session_id,
                        "eventId": session_id,
                        "inputTokens": 14,
                    },
                }
            )
        )
        yield "reply"

    monkeypatch.setattr(client, "_stream_prompt", stream)
    for index in range(2):
        async with Dispatch(
            "s", str(index), [("member", "p", "cli")], "hello"
        ).admitted() as legs:
            leg = legs["member"]
            leg.start("hello")
            assert [
                text async for text in client.session_prompt(str(index), "hello")
            ] == ["reply"]
            leg.complete("reply")
        assert not client._usage_prompts
        assert store.session_totals("s")["tokens"] == 14 * (index + 1)


def test_receipts_are_owner_and_conversation_scoped():
    owner = SimpleNamespace(pk=1)
    key = turn_receipt(owner, "c", "same")
    assert key == turn_receipt(owner, "c", "same")
    assert key != turn_receipt(owner, "other", "same")
    assert key != turn_receipt(SimpleNamespace(pk=2), "c", "same")


async def test_report_replaces_hold_atomically_and_replay_cannot_erase_next_turn(store):
    payload = {"eventId": "stable", "sessionId": "native", "inputTokens": 14}
    async with turn("first").admitted() as legs:
        legs["leg"].start("hello")
        guard.ingest_acp_usage_update(store, "p", payload, session_id="s")
        # A second process reading before the prompt returns must see only
        # the provider debit, even if the original process dies here.
        assert guard.get_default_ledger().session_totals("s")["tokens"] == 14
    async with turn("next").admitted() as legs:
        legs["leg"].start("hello")
        guard.ingest_acp_usage_update(store, "p", payload, session_id="s")
        legs["leg"].complete("done")
    assert store.session_totals("s")["tokens"] == 21


async def test_long_turn_settles_after_another_worker_expires_holds(store):
    async with turn("slow").admitted() as legs:
        legs["leg"].start("hello")
        with store.transaction(write=True) as db:
            db.execute("UPDATE meter SET expires=0")
        store.reserve("other", "q", "different", 1, 10)
        legs["leg"].complete("done")
    assert store.session_totals("s")["tokens"] == 7


async def test_cancelled_admission_keeps_cancellation_if_storage_fails(store, monkeypatch):
    import sqlite3

    entered, release = threading.Event(), threading.Event()
    dispatch = turn("failure")

    def unavailable():
        entered.set()
        assert release.wait(5)
        raise sqlite3.OperationalError("unavailable")

    monkeypatch.setattr(dispatch, "_admit", unavailable)

    async def wait():
        async with dispatch.admitted():
            pytest.fail("cancelled turn started")

    task = asyncio.create_task(wait())
    assert await asyncio.to_thread(entered.wait, 5)
    task.cancel()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert store.session_totals("s")["tokens"] == 0
