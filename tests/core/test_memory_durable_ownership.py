"""Adversarial durable native ownership tests: temporary private SQLite only."""

from __future__ import annotations

import hashlib
import os
import stat
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

import pytest

from swarm.memory.contracts import (
    AccessDenied,
    AuthenticationRequired,
    BackendSession,
    BackendSnapshot,
    CommitReceipt,
    InvalidProviderResponse,
    MemoryConflict,
    ProviderUnavailable,
    SessionToken,
    SnapshotToken,
    UncertainCommit,
    VerifiedIdentity,
)
from swarm.memory.durable_ownership import SQLiteNativeOwnership
from swarm.tui.session_auth import (
    is_private_to_owner,
    restrict_directory_to_owner,
    restrict_file_to_owner,
)


class TrustedTestResolver:
    """Fixture-only server identity map; client dicts are not credentials."""

    def __init__(self):
        self.contexts = {}

    def grant(
        self,
        tenant="tenant-a",
        principal="user-a",
        project="p1",
        conversation="c1",
        agent="agent-a",
    ):
        context = object()
        self.contexts[context] = VerifiedIdentity(
            tenant, principal, project, conversation, agent
        )
        return context

    def resolve(self, context):
        if context not in self.contexts:
            raise AuthenticationRequired("untrusted")
        return self.contexts[context]


@pytest.fixture
def registry(tmp_path):
    home = tmp_path / "registry"
    home.mkdir(mode=0o700)
    restrict_directory_to_owner(home)
    resolver = TrustedTestResolver()
    path = home / "owned.sqlite3"

    def connect():
        return SQLiteNativeOwnership(
            path, resolver, allowed_models=frozenset({"memt-v1"})
        )

    return connect, resolver, path


def backend(sid="sid-1", model="memt-v1", epoch="epoch1"):
    return BackendSession(sid, epoch, model)


def digest(data="synthetic"):
    return hashlib.sha256(data.encode()).hexdigest()


def receipt(sid="sid-1", tid="tx-1", acknowledged=True):
    return CommitReceipt(sid, tid, acknowledged)


def _grant_everyone_windows(path):
    """Grant read access to Everyone (S-1-1-0) on Windows to test fail-closed ACL checks."""
    result = subprocess.run(
        ["icacls", str(path), "/grant", "*S-1-1-0:(R)"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr or result.stdout


def test_private_files_and_explicit_identity_guards(registry, tmp_path):
    connect, resolver, path = registry
    store = connect()
    assert is_private_to_owner(path)
    if sys.platform != "win32":
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
    ctx = resolver.grant()
    with pytest.raises(AuthenticationRequired):
        store.register_session({"tenant": "tenant-a"}, backend())
    with pytest.raises(ValueError):
        SQLiteNativeOwnership(
            "relative.db", resolver, allowed_models=frozenset({"memt-v1"})
        )
    with pytest.raises(ValueError):
        SQLiteNativeOwnership(path, resolver, allowed_models=frozenset())
    if sys.platform == "win32":
        _grant_everyone_windows(path)
    else:
        os.chmod(path, 0o644)
    with pytest.raises(ValueError):
        connect()
    restrict_file_to_owner(path)
    loose = tmp_path / "loose"
    loose.mkdir()
    if sys.platform == "win32":
        _grant_everyone_windows(loose)
    else:
        os.chmod(loose, 0o755)
    with pytest.raises(ValueError):
        SQLiteNativeOwnership(
            loose / "a.db", resolver, allowed_models=frozenset({"memt-v1"})
        )
    link = path.parent / "linked.db"
    link.symlink_to(path)
    with pytest.raises(ValueError):
        SQLiteNativeOwnership(link, resolver, allowed_models=frozenset({"memt-v1"}))
    assert store.get_session(ctx, store.register_session(ctx, backend())) == backend()


def test_restart_and_multiworker_scope_enforcement(registry):
    connect, resolver, _ = registry
    alice = resolver.grant()
    foreign_tenant = resolver.grant(tenant="tenant-b")
    foreign_principal = resolver.grant(principal="user-b")
    foreign_project = resolver.grant(project="p2")
    foreign_conversation = resolver.grant(conversation="c2")
    foreign_agent = resolver.grant(agent="agent-b")
    store1 = connect()
    token = store1.register_session(alice, backend())
    store2 = connect()  # simulated new worker/restart with separate DB connection
    assert store2.get_session(alice, token) == backend()
    for other in (
        foreign_tenant,
        foreign_principal,
        foreign_project,
        foreign_conversation,
        foreign_agent,
    ):
        with pytest.raises(AccessDenied):
            store2.get_session(other, token)
        with pytest.raises(AccessDenied):
            store2.begin_commit(other, token, "tx-1", digest())
    with pytest.raises(AccessDenied):
        store2.get_session(alice, SessionToken("forged-opaque-token-0000000"))
    assert store2.get_session(alice, token) == backend()


def test_model_allowlist_session_collision_and_tombstones(registry):
    connect, resolver, _ = registry
    alice = resolver.grant()
    bob = resolver.grant(tenant="tenant-b")
    store = connect()
    with pytest.raises(InvalidProviderResponse):
        store.register_session(alice, backend(model="unsupported-model"))
    first = store.register_session(alice, backend())
    with pytest.raises(MemoryConflict):
        connect().register_session(bob, backend())
    store.begin_reset(alice, first)
    with pytest.raises(UncertainCommit):
        connect().get_session(alice, first)
    with pytest.raises(UncertainCommit):
        connect().confirm_reset(alice, first, provider_acknowledged=False)
    connect().confirm_reset(alice, first, provider_acknowledged=True)
    with pytest.raises(AccessDenied):
        store.get_session(alice, first)
    with pytest.raises(MemoryConflict):
        connect().register_session(bob, backend())


def test_transaction_intent_survives_restart_and_cannot_replay(registry):
    connect, resolver, _ = registry
    alice = resolver.grant()
    store = connect()
    token = store.register_session(alice, backend())
    assert store.begin_commit(alice, token, "tx-1", digest("first")) == "started"
    restarted = connect()
    with pytest.raises(UncertainCommit):
        restarted.get_session(alice, token)
    with pytest.raises(UncertainCommit):
        restarted.begin_commit(alice, token, "tx-1", digest("first"))
    with pytest.raises(MemoryConflict):
        restarted.begin_commit(alice, token, "tx-1", digest("tampered"))
    with pytest.raises(UncertainCommit):
        restarted.reconcile_commit(
            alice, token, receipt(acknowledged=False), outcome="committed"
        )
    restarted.reconcile_commit(alice, token, receipt(), outcome="committed")
    assert restarted.get_session(alice, token) == backend()
    assert (
        restarted.begin_commit(alice, token, "tx-1", digest("first"))
        == "already_committed"
    )
    with pytest.raises(MemoryConflict):
        restarted.begin_commit(alice, token, "tx-1", digest("changed"))
    assert restarted.begin_commit(alice, token, "tx-2", digest("second")) == "started"
    restarted.reconcile_commit(alice, token, receipt(tid="tx-2"), outcome="aborted")
    with pytest.raises(MemoryConflict):
        restarted.begin_commit(alice, token, "tx-2", digest("second"))
    assert restarted.get_session(alice, token) == backend()


def test_concurrent_workers_start_at_most_one_remote_write(registry):
    connect, resolver, _ = registry
    alice = resolver.grant()
    token = connect().register_session(alice, backend())

    def worker(_):
        try:
            return connect().begin_commit(alice, token, "tx-1", digest())
        except UncertainCommit:
            return "uncertain"

    with ThreadPoolExecutor(max_workers=8) as executor:
        results = list(executor.map(worker, range(8)))
    assert results.count("started") == 1
    assert results.count("uncertain") == 7
    connect().reconcile_commit(alice, token, receipt(), outcome="committed")
    assert connect().begin_commit(alice, token, "tx-1", digest()) == "already_committed"


def test_snapshot_scope_model_delete_uncertainty_and_reset(registry):
    connect, resolver, _ = registry
    alice = resolver.grant()
    bob = resolver.grant(tenant="tenant-b")
    store = connect()
    token = store.register_session(alice, backend())
    snap = BackendSnapshot("provider-snap-1", "memt-v1", "memt-memory-v1")
    opaque = store.register_snapshot(alice, token, snap)
    assert isinstance(opaque, SnapshotToken)
    restarted = connect()
    assert restarted.get_snapshot(alice, opaque) == snap
    with pytest.raises(AccessDenied):
        restarted.get_snapshot(bob, opaque)
    with pytest.raises(AccessDenied):
        restarted.begin_snapshot_delete(bob, opaque)
    with pytest.raises(MemoryConflict):
        restarted.register_snapshot(alice, token, snap)
    with pytest.raises(MemoryConflict):
        restarted.begin_reset(alice, token)
    assert restarted.begin_snapshot_delete(alice, opaque) == snap
    with pytest.raises(UncertainCommit):
        connect().get_snapshot(alice, opaque)
    with pytest.raises(UncertainCommit):
        connect().begin_snapshot_delete(alice, opaque)
    with pytest.raises(UncertainCommit):
        connect().confirm_snapshot_deleted(alice, opaque, provider_acknowledged=False)
    connect().confirm_snapshot_deleted(alice, opaque, provider_acknowledged=True)
    with pytest.raises(AccessDenied):
        connect().get_snapshot(alice, opaque)
    with pytest.raises(MemoryConflict):
        connect().register_snapshot(alice, token, snap)
    assert connect().begin_reset(alice, token) == backend()
    connect().confirm_reset(alice, token, provider_acknowledged=True)


def test_snapshot_model_mismatch_and_provider_alias_rejected(registry):
    connect, resolver, _ = registry
    alice = resolver.grant()
    bob = resolver.grant(tenant="tenant-b")
    store = connect()
    t1 = store.register_session(alice, backend())
    t2 = store.register_session(bob, backend("sid-2"))
    with pytest.raises(AccessDenied):
        store.register_snapshot(
            alice, t1, BackendSnapshot("snap-1", "unknown-model", "memt-memory-v1")
        )
    store.register_snapshot(
        alice, t1, BackendSnapshot("snap-1", "memt-v1", "memt-memory-v1")
    )
    with pytest.raises(MemoryConflict):
        store.register_snapshot(
            bob, t2, BackendSnapshot("snap-1", "memt-v1", "memt-memory-v1")
        )


def test_database_error_sanitized(registry):
    connect, resolver, path = registry
    alice = resolver.grant()
    store = connect()
    token = store.register_session(alice, backend())
    path.unlink()
    path.mkdir()
    with pytest.raises(ProviderUnavailable) as error:
        store.get_session(alice, token)
    assert "sqlite" not in str(error.value).lower()


def test_restart_in_separate_python_process_with_authenticated_fixture(registry):
    connect, resolver, path = registry
    alice = resolver.grant()
    token = connect().register_session(alice, backend())
    # Only a synthetic trusted resolver in the subprocess. A real process
    # still needs its own authoritative auth/session verifier.
    script = """
import sys
from swarm.memory.contracts import VerifiedIdentity,SessionToken
from swarm.memory.durable_ownership import SQLiteNativeOwnership
from swarm.tui.session_auth import (
    is_private_to_owner,
    restrict_directory_to_owner,
    restrict_file_to_owner,
)
class Resolver:
    def resolve(self, context):
        if context != 'synthetic-server-authenticated':
            raise ValueError('not authenticated')
        return VerifiedIdentity('tenant-a','user-a','p1','c1','agent-a')
store=SQLiteNativeOwnership(sys.argv[1],Resolver(),allowed_models=frozenset({'memt-v1'}))
assert store.get_session('synthetic-server-authenticated',SessionToken(sys.argv[2])).session_id=='sid-1'
try:
    store.get_session('client-body',SessionToken(sys.argv[2]))
except Exception:
    sys.exit(0)
sys.exit(13)
"""
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
    result = subprocess.run(
        [sys.executable, "-B", "-c", script, str(path), token.value],
        env=env,
        capture_output=True,
        text=True,
        timeout=12,
        check=False,
    )
    assert result.returncode == 0, result.stderr[:300]


@pytest.mark.django_db
def test_real_django_token_grant_used_for_durable_scope(settings, tmp_path):
    from django.test import RequestFactory

    from swarm.auth import token_principal
    from swarm.core.agent_kind import API_AGENT_RAIL_ID
    from swarm.memory.django_identity import (
        DjangoMemoryIdentityResolver,
        DjangoMemoryRequestContext,
    )

    auth_token = "synthetic-token-fixture-only"
    settings.ENABLE_API_AUTH = True
    settings.SWARM_API_KEYS = [auth_token]
    settings.SWARM_API_KEY = auth_token
    settings.SWARM_MEMORY_TENANT_ID = "deploy-one"
    settings.LOCAL_MEMORY_BINDINGS = {
        token_principal(auth_token): {
            "seat": API_AGENT_RAIL_ID,
            "global": True,
            "projects": [],
        },
    }
    private = tmp_path / "auth"
    private.mkdir(mode=0o700)
    restrict_directory_to_owner(private)
    store = SQLiteNativeOwnership(
        private / "ownership.sqlite3",
        DjangoMemoryIdentityResolver(),
        allowed_models=frozenset({"memt-v1"}),
    )
    req = RequestFactory().get("/memory", HTTP_AUTHORIZATION=f"Bearer {auth_token}")
    trusted = DjangoMemoryRequestContext(request=req)
    token = store.register_session(trusted, backend())
    assert store.get_session(trusted, token) == backend()
    foreign = RequestFactory().get("/memory", HTTP_AUTHORIZATION="Bearer forged")
    with pytest.raises(AuthenticationRequired):
        store.get_session(DjangoMemoryRequestContext(request=foreign), token)
    with pytest.raises(AuthenticationRequired):
        store.get_session({"user_id": token_principal(auth_token)}, token)
    settings.LOCAL_MEMORY_BINDINGS = {}
    with pytest.raises(AccessDenied):
        store.get_session(trusted, token)


@pytest.mark.parametrize(
    "id_value",
    ["", " spaced ", "bad\nvalue", "a" * 270],
)
def test_untrusted_provider_session_ids_refused(registry, id_value):
    connect, resolver, _ = registry
    ctx = resolver.grant()
    with pytest.raises(InvalidProviderResponse):
        connect().register_session(ctx, backend(sid=id_value))


@pytest.mark.parametrize(
    "txn_id",
    ["", " spaced ", "bad\nvalue", "x" * 161],
)
def test_invalid_transaction_ids_have_no_side_effect(registry, txn_id):
    connect, resolver, _ = registry
    ctx = resolver.grant()
    token = connect().register_session(ctx, backend())
    with pytest.raises(ValueError):
        connect().begin_commit(ctx, token, txn_id, digest())
    assert connect().get_session(ctx, token) == backend()


@pytest.mark.parametrize(
    "payload_digest",
    ["", "0" * 65, "Z" * 64, "a" * 30],
)
def test_invalid_digests_have_no_side_effect(registry, payload_digest):
    connect, resolver, _ = registry
    ctx = resolver.grant()
    token = connect().register_session(ctx, backend())
    with pytest.raises(ValueError):
        connect().begin_commit(ctx, token, "tx-1", payload_digest)
    assert connect().get_session(ctx, token) == backend()


def test_pending_one_transaction_blocks_different_transaction_id(registry):
    connect, resolver, _ = registry
    ctx = resolver.grant()
    token = connect().register_session(ctx, backend())
    assert connect().begin_commit(ctx, token, "tx-1", digest()) == "started"
    with pytest.raises(UncertainCommit):
        connect().begin_commit(ctx, token, "tx-2", digest("second"))
    with pytest.raises(UncertainCommit):
        connect().begin_reset(ctx, token)
    connect().reconcile_commit(ctx, token, receipt(), outcome="committed")
    assert connect().begin_commit(ctx, token, "tx-2", digest("second")) == "started"


@pytest.mark.parametrize(
    "outcome,ack,tid,sid",
    [
        ("not-confirmed", True, "tx-1", "sid-1"),
        ("committed", False, "tx-1", "sid-1"),
        ("committed", True, "tx-other", "sid-1"),
        ("committed", True, "tx-1", "sid-other"),
    ],
)
def test_forged_or_unmatched_recovery_ack_cannot_unlock(
    registry, outcome, ack, tid, sid
):
    connect, resolver, _ = registry
    ctx = resolver.grant()
    token = connect().register_session(ctx, backend())
    connect().begin_commit(ctx, token, "tx-1", digest())
    with pytest.raises(UncertainCommit):
        connect().reconcile_commit(
            ctx, token, CommitReceipt(sid, tid, ack), outcome=outcome
        )
    with pytest.raises(UncertainCommit):
        connect().get_session(ctx, token)
    connect().reconcile_commit(ctx, token, receipt(), outcome="committed")


def test_db_persists_only_hashes_of_opaque_handles(registry):
    connect, resolver, path = registry
    ctx = resolver.grant()
    store = connect()
    handle = store.register_session(ctx, backend())
    snap = store.register_snapshot(
        ctx, handle, BackendSnapshot("remote-snap", "memt-v1", "format-v1")
    )
    raw = path.read_bytes()
    assert handle.value.encode() not in raw
    assert snap.value.encode() not in raw
    # No model bytes or turn content is stored in the registry.
    assert b"synthetic memory body" not in raw


def test_two_independent_workers_observe_revocation_via_fresh_resolver(registry):
    connect, resolver, _ = registry
    ctx = resolver.grant()
    token = connect().register_session(ctx, backend())
    assert connect().get_session(ctx, token) == backend()
    del resolver.contexts[ctx]
    with pytest.raises(AuthenticationRequired):
        connect().get_session(ctx, token)


def test_deleted_snapshot_cannot_be_accessed_by_another_worker(registry):
    connect, resolver, _ = registry
    ctx = resolver.grant()
    token = connect().register_session(ctx, backend())
    snapshot = connect().register_snapshot(
        ctx, token, BackendSnapshot("remote-snap", "memt-v1", "format-v1")
    )
    store_b = connect()
    store_b.begin_snapshot_delete(ctx, snapshot)
    with pytest.raises(UncertainCommit):
        connect().get_snapshot(ctx, snapshot)
    store_b.confirm_snapshot_deleted(ctx, snapshot, provider_acknowledged=True)
    with pytest.raises(AccessDenied):
        connect().get_snapshot(ctx, snapshot)


def test_aborted_transaction_reconciles_without_reusing_old_id(registry):
    connect, resolver, _ = registry
    ctx = resolver.grant()
    token = connect().register_session(ctx, backend())
    connect().begin_commit(ctx, token, "tx-one", digest())
    connect().reconcile_commit(
        ctx, token, CommitReceipt("sid-1", "tx-one", True), outcome="aborted"
    )
    with pytest.raises(MemoryConflict):
        connect().begin_commit(ctx, token, "tx-one", digest())
    assert connect().begin_commit(ctx, token, "tx-new", digest()) == "started"


def test_same_worker_rejects_database_replacement_or_symlink_swap(registry):
    connect, resolver, path = registry
    ctx = resolver.grant()
    store = connect()
    token = store.register_session(ctx, backend())
    other = path.with_suffix(".saved")
    path.rename(other)
    path.symlink_to(other)
    with pytest.raises(ProviderUnavailable):
        store.get_session(ctx, token)
    path.unlink()
    # Even a valid private SQLite file under the same name is not trusted
    # by an already-running worker after its original inode disappears.
    path.write_bytes(other.read_bytes())
    restrict_file_to_owner(path)
    with pytest.raises(ProviderUnavailable):
        store.get_session(ctx, token)
