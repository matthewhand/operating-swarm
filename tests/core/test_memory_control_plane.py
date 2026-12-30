"""Bounded offline tests: fake providers, server identity, zero network/inference."""

from __future__ import annotations

import asyncio
import traceback

import pytest

from swarm.memory.contracts import (
    AccessDenied,
    AuthenticationRequired,
    BackendSession,
    BackendSnapshot,
    CapabilityUnavailable,
    CommitReceipt,
    DeleteReceipt,
    InvalidProviderResponse,
    MemoryConflict,
    MemoryHit,
    NativeCapabilities,
    ProviderUnavailable,
    RetrievalCapabilities,
    SessionToken,
    SnapshotToken,
    UncertainCommit,
    VerifiedIdentity,
    WriteReceipt,
)
from swarm.memory.coordinator import LegacyRetrievalAdapter, MemoryCoordinator


def run(value):
    return asyncio.run(value)


class ServerResolver:
    """Test stand-in for authenticated server context, never request body."""

    def __init__(self):
        self._authenticated = {}

    def authorize(
        self,
        tenant="tenant-a",
        principal="user-a",
        *,
        project="proj-a",
        conversation="conversation-a",
        agent="agent-a",
    ):
        ctx = object()
        self._authenticated[ctx] = VerifiedIdentity(
            tenant, principal, project, conversation, agent
        )
        return ctx

    def resolve(self, trusted_context):
        if trusted_context not in self._authenticated:
            raise AuthenticationRequired("server authentication missing")
        return self._authenticated[trusted_context]


class FakeRetrieval:
    capabilities = RetrievalCapabilities(
        read=True, write=True, delete=True, idempotent_write=True
    )

    def __init__(self):
        self.hits = []
        self.calls = []
        self.bad_receipt = False
        self.fail = False

    async def search(self, scope, query, limit):
        self.calls.append(("search", scope, query))
        if self.fail:
            raise RuntimeError("secret://example/token")
        return self.hits

    async def write(self, scope, entries, idempotency_key):
        self.calls.append(("write", scope, entries))
        return WriteReceipt(
            scope, "wrong" if self.bad_receipt else idempotency_key, True
        )

    async def delete(self, scope, record_id):
        self.calls.append(("delete", scope, record_id))
        return DeleteReceipt(scope, record_id, True)


class FakeNative:
    capabilities = NativeCapabilities(
        sessions=True,
        transactions=True,
        snapshots=True,
        snapshot_delete=True,
        recovery=True,
        reset=True,
    )

    def __init__(self):
        self.next_id = 0
        self.events = []
        self.commit_error = False
        self.recovered = True
        self.ack_reset = True

    async def open(self, scope, model_identity):
        self.next_id += 1
        self.events.append(("open", scope))
        return BackendSession(f"sid-{self.next_id}", "epoch1", model_identity)

    async def generate(self, session, prompt):
        self.events.append(("generate", session.session_id, prompt))
        return "safe response"

    async def commit(self, session, transaction_id, turns):
        self.events.append(("commit", session.session_id, transaction_id))
        if self.commit_error:
            raise ConnectionError("after remote write")
        return CommitReceipt(session.session_id, transaction_id, True)

    async def recover(self, session):
        self.events.append(("recover", session.session_id))
        return self.recovered

    async def snapshot(self, session):
        self.events.append(("snapshot", session.session_id))
        return BackendSnapshot(
            "snap-" + session.session_id, session.model_identity, "memt-memory-v1"
        )

    async def restore(self, scope, model_identity, snapshot):
        self.next_id += 1
        self.events.append(("restore", scope))
        return BackendSession(f"sid-{self.next_id}", "epoch1", model_identity)

    async def delete_snapshot(self, snapshot):
        self.events.append(("delete_snapshot", snapshot.snapshot_id))
        return True

    async def reset(self, session):
        self.events.append(("reset", session.session_id))
        return self.ack_reset


def make_coordinator(*, retrieval=None, native=None):
    resolver = ServerResolver()
    coordinator = MemoryCoordinator(
        resolver,
        retrieval=retrieval,
        native=native,
        allowed_model_identities=frozenset({"memt-nano-test"}),
    )
    return coordinator, resolver


def test_requires_trusted_resolver_and_denies_unknown_request():
    with pytest.raises(ValueError):
        MemoryCoordinator(None)
    c, _ = make_coordinator(retrieval=FakeRetrieval())
    with pytest.raises(AuthenticationRequired):
        run(c.search({"user_id": "user-a", "tenant": "tenant-a"}, "anything"))
    with pytest.raises(AuthenticationRequired):
        c.capabilities(object())


@pytest.mark.parametrize(
    "principal,tenant",
    [
        ("", "tenant-a"),
        ("default", "tenant-a"),
        ("anonymous", "tenant-a"),
        ("user-a", ""),
        ("user-a", "default"),
        (" user-a ", "tenant-a"),
        ("user\na", "tenant-a"),
    ],
)
def test_placeholder_or_malformed_resolved_identity_rejected(principal, tenant):
    c, auth = make_coordinator(retrieval=FakeRetrieval())
    ctx = auth.authorize(tenant, principal)
    with pytest.raises(AuthenticationRequired):
        run(c.search(ctx, "query"))


def test_retrieval_rejects_cross_tenant_result_and_does_not_leak():
    provider = FakeRetrieval()
    c, auth = make_coordinator(retrieval=provider)
    alice = auth.authorize()
    bob = auth.authorize("tenant-b", "user-b")
    foreign = c._scope(bob)
    provider.hits = [MemoryHit(foreign, "Bob's secret", "fake")]
    with pytest.raises(InvalidProviderResponse):
        run(c.search(alice, "secret", limit=2))
    assert len(provider.calls) == 1


def test_retrieval_valid_receipts_and_typed_capabilities():
    provider = FakeRetrieval()
    c, auth = make_coordinator(retrieval=provider)
    alice = auth.authorize()
    scope = c._scope(alice)
    provider.hits = [MemoryHit(scope, "record", "mock", "record1")]
    caps, native_caps = c.capabilities(alice)
    assert caps.write and caps.idempotent_write and native_caps is None
    assert run(c.search(alice, "query"))[0].content == "record"
    assert run(c.write(alice, ("entry",), idempotency_key="key-1")).acknowledged
    assert run(c.delete(alice, "record1")).acknowledged


def test_retrieval_rejects_bad_ack_and_sanitizes_runtime_error():
    provider = FakeRetrieval()
    c, auth = make_coordinator(retrieval=provider)
    alice = auth.authorize()
    provider.bad_receipt = True
    with pytest.raises(InvalidProviderResponse):
        run(c.write(alice, ("entry",), idempotency_key="key-1"))
    provider.fail = True
    with pytest.raises(ProviderUnavailable) as exception:
        run(c.search(alice, "query"))
    assert "secret://" not in str(exception.value)


@pytest.mark.parametrize("limit", [0, 101, True, "10"])
def test_retrieval_rejects_invalid_limit(limit):
    c, auth = make_coordinator(retrieval=FakeRetrieval())
    with pytest.raises(ValueError):
        run(c.search(auth.authorize(), "query", limit=limit))


def test_legacy_bridge_preserves_old_sync_read_without_claiming_write_delete():
    class OldMemory:
        def __init__(self):
            self.calls = []

        def search(self, query, user_id="default", limit=None):
            self.calls.append((query, user_id, limit))
            return ["one", "two"]

    old = OldMemory()
    c, auth = make_coordinator(retrieval=LegacyRetrievalAdapter(old))
    alice = auth.authorize("tenant-a", "user-a", project="one")
    bob = auth.authorize("tenant-a", "user-a", project="two")
    assert [x.content for x in run(c.search(alice, "query"))] == ["one", "two"]
    run(c.search(bob, "query"))
    assert old.calls[0][1] != old.calls[1][1]
    with pytest.raises(CapabilityUnavailable):
        run(c.write(alice, ("entry",), idempotency_key="key1"))
    with pytest.raises(CapabilityUnavailable):
        run(c.delete(alice, "record1"))


def test_native_session_rejects_cross_scope_and_forged_tokens():
    provider = FakeNative()
    c, auth = make_coordinator(native=provider)
    alice = auth.authorize()
    bob_tenant = auth.authorize("tenant-b", "user-a")
    bob_project = auth.authorize("tenant-a", "user-a", project="another")
    bob_conversation = auth.authorize("tenant-a", "user-a", conversation="another")
    token = run(c.open_native(alice, "memt-nano-test"))
    assert isinstance(token, SessionToken)
    assert token.value != "sid-1"
    for other in (bob_tenant, bob_project, bob_conversation):
        with pytest.raises(AccessDenied):
            run(c.generate_native(other, token, "hello"))
    with pytest.raises(AccessDenied):
        run(c.generate_native(alice, SessionToken("sid-1"), "hello"))
    assert run(c.generate_native(alice, token, "hello")) == "safe response"
    assert [event[0] for event in provider.events] == ["open", "generate"]


def test_native_requires_explicit_model_allowlist():
    provider = FakeNative()
    c, auth = make_coordinator(native=provider)
    with pytest.raises(AccessDenied):
        run(c.open_native(auth.authorize(), "other-model"))
    assert provider.events == []


def test_native_session_rejects_backend_id_collision():
    class Reused(FakeNative):
        async def open(self, scope, model_identity):
            return BackendSession("same-id", "epoch1", model_identity)

    c, auth = make_coordinator(native=Reused())
    run(c.open_native(auth.authorize(), "memt-nano-test"))
    with pytest.raises(InvalidProviderResponse):
        run(c.open_native(auth.authorize("tenant-b", "user-b"), "memt-nano-test"))


@pytest.mark.parametrize("failure", ["transport", "boundary", "invalid_receipt"])
def test_native_uncertain_write_blocks_replay_until_recovery(failure):
    provider_detail = "synthetic provider detail"

    class FailingNative(FakeNative):
        async def commit(self, session, transaction_id, turns):
            if self.commit_error and failure != "transport":
                self.events.append(("commit", session.session_id, transaction_id))
                if failure == "boundary":
                    # This exception can be raised *after* a provider wrote.
                    raise CapabilityUnavailable(provider_detail)
                return CommitReceipt(session.session_id, transaction_id, False)
            return await super().commit(session, transaction_id, turns)

    provider = FailingNative()
    c, auth = make_coordinator(native=provider)
    alice = auth.authorize()
    token = run(c.open_native(alice, "memt-nano-test"))
    provider.commit_error = True
    with pytest.raises(UncertainCommit) as error:
        run(c.commit_native(alice, token, "tx1", ("turn",)))
    displayed = "".join(traceback.format_exception(error.value))
    assert provider_detail not in displayed
    with pytest.raises(UncertainCommit):
        run(c.commit_native(alice, token, "tx1", ("turn",)))
    with pytest.raises(UncertainCommit):
        run(c.generate_native(alice, token, "query"))
    assert [x[0] for x in provider.events].count("commit") == 1
    provider.recovered = False
    with pytest.raises(UncertainCommit):
        run(c.recover_native(alice, token))
    provider.recovered = True
    run(c.recover_native(alice, token))
    provider.commit_error = False
    with pytest.raises(MemoryConflict):
        run(c.commit_native(alice, token, "tx1", ("turn",)))
    assert [event[0] for event in provider.events].count("commit") == 1
    assert run(c.commit_native(alice, token, "tx2", ("turn",))).acknowledged


class PausedNative(FakeNative):
    def __init__(self):
        super().__init__()
        self.commit_started = asyncio.Event()
        self.finish_commit = asyncio.Event()

    async def commit(self, session, transaction_id, turns):
        if self.commit_started.is_set():
            return await super().commit(session, transaction_id, turns)
        self.events.append(("commit", session.session_id, transaction_id))
        self.commit_started.set()
        await self.finish_commit.wait()
        return CommitReceipt(session.session_id, transaction_id, True)


@pytest.mark.parametrize("operation", ["duplicate_id", "second_id", "recover"])
def test_inflight_native_write_is_reserved_before_dispatch(operation):
    async def scenario():
        provider = PausedNative()
        coordinator, auth = make_coordinator(native=provider)
        identity = auth.authorize()
        token = await coordinator.open_native(identity, "memt-nano-test")
        pending = asyncio.create_task(
            coordinator.commit_native(identity, token, "tx1", ("turn",))
        )
        await provider.commit_started.wait()
        try:
            with pytest.raises(MemoryConflict):
                if operation == "recover":
                    await coordinator.recover_native(identity, token)
                else:
                    next_id = "tx1" if operation == "duplicate_id" else "tx2"
                    await coordinator.commit_native(identity, token, next_id, ("turn",))
        finally:
            provider.finish_commit.set()
            await pending
        assert [event[0] for event in provider.events].count("commit") == 1
        assert not any(event[0] == "recover" for event in provider.events)

    run(scenario())


def test_cancelled_native_write_is_uncertain_and_cannot_replay():
    async def scenario():
        provider = PausedNative()
        coordinator, auth = make_coordinator(native=provider)
        identity = auth.authorize()
        token = await coordinator.open_native(identity, "memt-nano-test")
        pending = asyncio.create_task(
            coordinator.commit_native(identity, token, "tx1", ("turn",))
        )
        await provider.commit_started.wait()
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending
        with pytest.raises(UncertainCommit):
            await coordinator.generate_native(identity, token, "query")
        await coordinator.recover_native(identity, token)
        with pytest.raises(MemoryConflict):
            await coordinator.commit_native(identity, token, "tx1", ("turn",))
        assert await coordinator.commit_native(identity, token, "tx2", ("turn",))
        assert [event[2] for event in provider.events if event[0] == "commit"] == [
            "tx1",
            "tx2",
        ]

    run(scenario())


def test_native_recovery_cannot_overlap_another_reconciliation():
    async def scenario():
        recovery_started, finish_recovery = asyncio.Event(), asyncio.Event()

        class PausedRecovery(FakeNative):
            async def recover(self, session):
                if not recovery_started.is_set():
                    recovery_started.set()
                    await finish_recovery.wait()
                return await super().recover(session)

        provider = PausedRecovery()
        coordinator, auth = make_coordinator(native=provider)
        identity = auth.authorize()
        token = await coordinator.open_native(identity, "memt-nano-test")
        provider.commit_error = True
        with pytest.raises(UncertainCommit):
            await coordinator.commit_native(identity, token, "tx1", ("turn",))
        pending = asyncio.create_task(coordinator.recover_native(identity, token))
        await recovery_started.wait()
        try:
            with pytest.raises(MemoryConflict):
                await coordinator.recover_native(identity, token)
        finally:
            finish_recovery.set()
            await pending
        assert [event[0] for event in provider.events].count("recover") == 1

    run(scenario())


def test_native_snapshots_scoped_and_explicitly_purged_before_reset():
    provider = FakeNative()
    c, auth = make_coordinator(native=provider)
    alice = auth.authorize()
    bob = auth.authorize("tenant-b", "user-b")
    session = run(c.open_native(alice, "memt-nano-test"))
    snapshot = run(c.snapshot_native(alice, session))
    assert isinstance(snapshot, SnapshotToken)
    with pytest.raises(AccessDenied):
        run(c.restore_native(bob, snapshot))
    with pytest.raises(AccessDenied):
        run(c.delete_snapshot(bob, snapshot))
    with pytest.raises(CapabilityUnavailable):
        run(c.reset_native(alice, session))
    fresh = run(c.restore_native(alice, snapshot))
    assert fresh != session
    run(c.delete_snapshot(alice, snapshot))
    with pytest.raises(AccessDenied):
        run(c.restore_native(alice, snapshot))
    run(c.reset_native(alice, session))
    run(c.reset_native(alice, fresh))
    with pytest.raises(AccessDenied):
        run(c.generate_native(alice, session, "query"))


def test_native_snapshot_capability_refusal():
    provider = FakeNative()
    provider.capabilities = NativeCapabilities(sessions=True, transactions=True)
    c, auth = make_coordinator(native=provider)
    alice = auth.authorize()
    token = run(c.open_native(alice, "memt-nano-test"))
    with pytest.raises(CapabilityUnavailable):
        run(c.snapshot_native(alice, token))
    assert not any(event[0] == "snapshot" for event in provider.events)


def test_native_reset_unacknowledged_does_not_discard_session():
    provider = FakeNative()
    provider.ack_reset = False
    c, auth = make_coordinator(native=provider)
    alice = auth.authorize()
    session = run(c.open_native(alice, "memt-nano-test"))
    with pytest.raises(UncertainCommit):
        run(c.reset_native(alice, session))
    with pytest.raises(UncertainCommit):
        run(c.generate_native(alice, session, "query"))


def test_no_retrieval_or_native_backend_is_not_silent_fallback():
    c, auth = make_coordinator()
    alice = auth.authorize()
    with pytest.raises(CapabilityUnavailable):
        run(c.search(alice, "query"))
    with pytest.raises(CapabilityUnavailable):
        run(c.open_native(alice, "memt-nano-test"))


def test_duplicate_confirmed_native_transaction_is_not_replayed():
    provider = FakeNative()
    coordinator, auth = make_coordinator(native=provider)
    alice = auth.authorize()
    token = run(coordinator.open_native(alice, "memt-nano-test"))
    with pytest.raises(ValueError):
        run(coordinator.commit_native(alice, token, "tx-1", ()))
    assert run(coordinator.commit_native(alice, token, "tx-1", ("turn",))).acknowledged
    with pytest.raises(MemoryConflict):
        run(coordinator.commit_native(alice, token, "tx-1", ("turn",)))
    assert [event[0] for event in provider.events].count("commit") == 1


def test_provider_snapshot_id_reuse_across_tenants_is_rejected():
    class ReusedSnapshot(FakeNative):
        async def snapshot(self, session):
            return BackendSnapshot(
                "shared-provider-path", session.model_identity, "memt-memory-v1"
            )

    coordinator, auth = make_coordinator(native=ReusedSnapshot())
    alice = auth.authorize()
    bob = auth.authorize("tenant-b", "user-b")
    token_a = run(coordinator.open_native(alice, "memt-nano-test"))
    token_b = run(coordinator.open_native(bob, "memt-nano-test"))
    run(coordinator.snapshot_native(alice, token_a))
    with pytest.raises(InvalidProviderResponse):
        run(coordinator.snapshot_native(bob, token_b))


def test_malicious_backend_cannot_claim_different_model():
    class WrongModel(FakeNative):
        async def open(self, scope, model_identity):
            return BackendSession("id1", "epoch1", "model-not-authorized")

    coordinator, auth = make_coordinator(native=WrongModel())
    with pytest.raises(InvalidProviderResponse):
        run(coordinator.open_native(auth.authorize(), "memt-nano-test"))
