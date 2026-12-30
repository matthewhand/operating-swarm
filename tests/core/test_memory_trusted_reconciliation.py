"""Fake signed provider: no actual network or model inference."""

from __future__ import annotations

import hashlib
import hmac
import os
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace

import pytest

from swarm.memory.contracts import (
    AccessDenied,
    BackendSession,
    InvalidProviderResponse,
    MemoryConflict,
    UncertainCommit,
    VerifiedIdentity,
)
from swarm.memory.durable_ownership import SQLiteNativeOwnership
from swarm.tui.session_auth import restrict_directory_to_owner
from swarm.memory.trusted_reconciliation import (
    HMACProofVerifier,
    SignedProviderProof,
    TrustedNativeReconciler,
    _message,
)


class Resolver:
    def __init__(self):
        self.authorized = {}

    def grant(self, tenant="tenant-a", project="project-a"):
        ctx = object()
        self.authorized[ctx] = VerifiedIdentity(
            tenant, "user-a", project, "conversation-a", "api-agent"
        )
        return ctx

    def resolve(self, ctx):
        if ctx not in self.authorized:
            raise AccessDenied("not an authenticated fixture")
        return self.authorized[ctx]


class FakeSignedProvider:
    """Test-only signer independent of the verification implementation."""

    def __init__(self, key):
        self.key = key
        self.provider_id = "test-provider"
        self.epoch = "epoch-a"
        self.lease_id = "lease-a"
        self.results = {}
        self.sent = 0
        self.drop_response = False
        self.inspect_unknown = False
        self.abort = False
        self.tamper_commit = None
        self.tamper_lease = None

    def sign(
        self,
        kind,
        scope_digest,
        backend,
        *,
        transaction_id="",
        payload_digest="",
        outcome="active",
    ):
        p = SignedProviderProof(
            kind,
            self.provider_id,
            scope_digest,
            backend.session_id,
            self.epoch,
            backend.model_identity,
            self.lease_id,
            transaction_id,
            payload_digest,
            outcome,
            "",
        )
        digest = hmac.new(self.key, _message(p), hashlib.sha256).hexdigest()
        return replace(p, signature=digest)

    def lease(self, scope_digest, backend):
        proof = self.sign("lease", scope_digest, backend)
        if self.tamper_lease:
            return replace(proof, **self.tamper_lease)
        return proof

    def submit(
        self, scope_digest, backend, *, lease_id, transaction_id, payload_digest
    ):
        self.sent += 1
        if lease_id != self.lease_id or backend.epoch != self.epoch:
            raise RuntimeError("stale provider lease")
        key = (scope_digest, backend.session_id, transaction_id)
        outcome = "aborted" if self.abort else "committed"
        self.results[key] = (payload_digest, outcome)
        if self.drop_response:
            raise ConnectionError("after provider side effect")
        proof = self.sign(
            "commit",
            scope_digest,
            backend,
            transaction_id=transaction_id,
            payload_digest=payload_digest,
            outcome=outcome,
        )
        if self.tamper_commit:
            return replace(proof, **self.tamper_commit)
        return proof

    def inspect(
        self, scope_digest, backend, *, lease_id, transaction_id, payload_digest
    ):
        if (
            self.inspect_unknown
            or lease_id != self.lease_id
            or backend.epoch != self.epoch
        ):
            return None
        row = self.results.get((scope_digest, backend.session_id, transaction_id))
        if row is None or row[0] != payload_digest:
            return None
        proof = self.sign(
            "commit",
            scope_digest,
            backend,
            transaction_id=transaction_id,
            payload_digest=payload_digest,
            outcome=row[1],
        )
        if self.tamper_commit:
            return replace(proof, **self.tamper_commit)
        return proof


@pytest.fixture
def rig(tmp_path):
    root = tmp_path / "registry"
    root.mkdir(mode=0o700)
    restrict_directory_to_owner(root)
    resolver = Resolver()
    provider = FakeSignedProvider(os.urandom(32))
    verifier = HMACProofVerifier(provider.provider_id, provider.key)

    def connect():
        db = SQLiteNativeOwnership(
            root / "state.sqlite3",
            resolver,
            allowed_models=frozenset({"test-model"}),
        )
        return db, TrustedNativeReconciler(db, provider, verifier)

    ctx = resolver.grant()
    db, _ = connect()
    token = db.register_session(
        ctx, BackendSession("session-a", "epoch-a", "test-model")
    )
    return connect, resolver, provider, ctx, token


def test_synthetic_signed_commit_and_idempotency(rig):
    connect, _, p, ctx, token = rig
    assert (
        connect()[1].submit(ctx, token, "tx-1", b"payload") == "started_and_committed"
    )
    assert connect()[1].submit(ctx, token, "tx-1", b"payload") == "already_committed"
    assert p.sent == 1
    with pytest.raises(MemoryConflict):
        connect()[1].submit(ctx, token, "tx-1", b"different")


def test_lost_ack_restart_inspection_and_no_replay(rig):
    connect, _, p, ctx, token = rig
    p.drop_response = True
    with pytest.raises(UncertainCommit):
        connect()[1].submit(ctx, token, "tx-1", b"payload")
    assert p.sent == 1
    with pytest.raises(UncertainCommit):
        connect()[1].submit(ctx, token, "tx-1", b"payload")
    p.drop_response = False
    assert connect()[1].recover(ctx, token, "tx-1") == "started_and_committed"
    assert connect()[1].submit(ctx, token, "tx-1", b"payload") == "already_committed"
    assert p.sent == 1


def test_unknown_recovery_fails_closed(rig):
    connect, _, p, ctx, token = rig
    p.drop_response = True
    with pytest.raises(UncertainCommit):
        connect()[1].submit(ctx, token, "tx-1", b"payload")
    p.inspect_unknown = True
    with pytest.raises(UncertainCommit):
        connect()[1].recover(ctx, token, "tx-1")
    with pytest.raises(UncertainCommit):
        connect()[0].get_session(ctx, token)


def test_aborted_signed_outcome_not_replayable(rig):
    connect, _, p, ctx, token = rig
    p.abort = True
    assert connect()[1].submit(ctx, token, "tx-1", b"payload") == "aborted"
    with pytest.raises(MemoryConflict):
        connect()[1].submit(ctx, token, "tx-1", b"payload")
    p.abort = False
    assert (
        connect()[1].submit(ctx, token, "tx-2", b"payload") == "started_and_committed"
    )


@pytest.mark.parametrize(
    "tamper",
    [
        {"outcome": "aborted"},
        {"provider_id": "other"},
        {"scope_digest": "0" * 64},
        {"session_id": "other"},
        {"epoch": "other"},
        {"model_identity": "other"},
        {"lease_id": "other"},
        {"transaction_id": "other"},
        {"payload_digest": "0" * 64},
        {"signature": "0" * 64},
    ],
)
def test_forged_commit_proofs_block_until_valid_inspection(rig, tamper):
    connect, _, p, ctx, token = rig
    p.tamper_commit = tamper
    with pytest.raises(UncertainCommit):
        connect()[1].submit(ctx, token, "tx-1", b"payload")
    with pytest.raises(UncertainCommit):
        connect()[0].get_session(ctx, token)
    p.tamper_commit = None
    assert connect()[1].recover(ctx, token, "tx-1") == "started_and_committed"


def test_forged_lease_never_begins_write(rig):
    connect, _, p, ctx, token = rig
    p.tamper_lease = {"signature": "0" * 64}
    with pytest.raises(InvalidProviderResponse):
        connect()[1].submit(ctx, token, "tx-1", b"payload")
    assert p.sent == 0
    assert connect()[0].get_session(ctx, token).session_id == "session-a"


@pytest.mark.parametrize("change", ["epoch", "lease_id"])
def test_epoch_or_lease_rotation_blocks_recovery(rig, change):
    connect, _, p, ctx, token = rig
    p.drop_response = True
    with pytest.raises(UncertainCommit):
        connect()[1].submit(ctx, token, "tx-1", b"payload")
    setattr(p, change, "new-" + change)
    with pytest.raises(UncertainCommit):
        connect()[1].recover(ctx, token, "tx-1")
    with pytest.raises(UncertainCommit):
        connect()[0].get_session(ctx, token)


def test_fake_provider_wrong_signing_key_refused(rig):
    connect, _, p, ctx, token = rig
    db, _ = connect()
    driver = TrustedNativeReconciler(
        db, p, HMACProofVerifier(p.provider_id, os.urandom(32))
    )
    with pytest.raises(InvalidProviderResponse):
        driver.submit(ctx, token, "tx-1", b"payload")
    assert p.sent == 0


def test_tampered_inspection_across_restart_fails(rig):
    connect, _, p, ctx, token = rig
    p.drop_response = True
    with pytest.raises(UncertainCommit):
        connect()[1].submit(ctx, token, "tx-1", b"payload")
    p.drop_response = False
    p.tamper_commit = {"transaction_id": "other"}
    with pytest.raises(UncertainCommit):
        connect()[1].recover(ctx, token, "tx-1")
    p.tamper_commit = None
    assert connect()[1].recover(ctx, token, "tx-1") == "started_and_committed"
    assert p.sent == 1


def test_cross_tenant_recovery_and_revocation_denied(rig):
    connect, resolver, p, ctx, token = rig
    p.drop_response = True
    with pytest.raises(UncertainCommit):
        connect()[1].submit(ctx, token, "tx-1", b"payload")
    with pytest.raises(AccessDenied):
        connect()[1].recover(resolver.grant(tenant="tenant-b"), token, "tx-1")
    del resolver.authorized[ctx]
    with pytest.raises(AccessDenied):
        connect()[1].recover(ctx, token, "tx-1")


def test_competing_workers_do_not_duplicate_provider_side_effect(rig):
    connect, _, p, ctx, token = rig

    def job(_):
        try:
            return connect()[1].submit(ctx, token, "tx-1", b"payload")
        except (UncertainCommit, MemoryConflict):
            return "blocked"

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(job, range(8)))
    assert p.sent == 1
    assert set(results) <= {"blocked", "already_committed", "started_and_committed"}


def test_lease_epoch_mismatch_prevents_write(rig):
    connect, _, p, ctx, token = rig
    p.epoch = "epoch-b"
    with pytest.raises(InvalidProviderResponse):
        connect()[1].submit(ctx, token, "tx-1", b"payload")
    assert p.sent == 0


def test_no_invalid_payload_or_verifier_config(rig):
    connect, _, p, ctx, token = rig
    with pytest.raises(ValueError):
        connect()[1].submit(ctx, token, "tx-1", "not bytes")
    with pytest.raises(ValueError):
        HMACProofVerifier(p.provider_id, b"weak")
    with pytest.raises(ValueError):
        HMACProofVerifier("", os.urandom(32))
    assert p.sent == 0


def test_restart_in_distinct_process_reconciles_signed_old_receipt(rig):
    """Separate interpreter reads original pending intent and authenticated proof."""
    import json
    import subprocess
    import sys

    connect, _, p, ctx, token = rig
    p.drop_response = True
    with pytest.raises(UncertainCommit):
        connect()[1].submit(ctx, token, "tx-process", b"original-payload")
    assert p.sent == 1
    db, _ = connect()
    payload = {
        "db": str(db._path),
        "token": token.value,
        "key": p.key.hex(),  # ephemeral test-only signer; via stdin, not argv
        "digest": hashlib.sha256(b"original-payload").hexdigest(),
    }
    source = """
import hashlib,hmac,json,socket,sys
def deny(*a,**kw):raise AssertionError('no outbound sockets')
socket.socket.connect=deny
socket.socket.connect_ex=deny
socket.create_connection=deny
socket.getaddrinfo=deny
from dataclasses import replace
from swarm.memory.contracts import SessionToken,VerifiedIdentity
from swarm.memory.durable_ownership import SQLiteNativeOwnership
from swarm.memory.trusted_reconciliation import SignedProviderProof,HMACProofVerifier,TrustedNativeReconciler,_message
data=json.loads(sys.stdin.read())
key=bytes.fromhex(data['key'])
class Resolver:
    def resolve(self,context):
        if context!='trusted-server':
            raise ValueError('unauthenticated')
        return VerifiedIdentity('tenant-a','user-a','project-a','conversation-a','api-agent')
class InspectOnlyFakeTransport:
    def proof(self,kind,scope_digest,backend,tid='',digest='',outcome='active'):
        p=SignedProviderProof(kind,'test-provider',scope_digest,backend.session_id,'epoch-a',backend.model_identity,'lease-a',tid,digest,outcome,'')
        return replace(p,signature=hmac.new(key,_message(p),hashlib.sha256).hexdigest())
    def lease(self,scope_digest,backend):
        return self.proof('lease',scope_digest,backend)
    def submit(self,*args,**kwargs):
        raise AssertionError('crash recovery must not resubmit write')
    def inspect(self,scope_digest,backend,*,lease_id,transaction_id,payload_digest):
        if payload_digest!=data['digest']:
            raise AssertionError('original payload digest mismatch')
        return self.proof('commit',scope_digest,backend,transaction_id,payload_digest,'committed')
store=SQLiteNativeOwnership(data['db'],Resolver(),allowed_models=frozenset({'test-model'}))
driver=TrustedNativeReconciler(store,InspectOnlyFakeTransport(),HMACProofVerifier('test-provider',key))
assert driver.recover('trusted-server',SessionToken(data['token']),'tx-process')=='started_and_committed'
"""
    proc = subprocess.run(
        [sys.executable, "-B", "-c", source],
        input=json.dumps(payload),
        text=True,
        capture_output=True,
        timeout=12,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr[-400:]
    assert (
        connect()[1].submit(ctx, token, "tx-process", b"original-payload")
        == "already_committed"
    )
    assert p.sent == 1


def test_provider_lease_revoked_between_lease_check_and_write(rig):
    connect, _, provider, ctx, token = rig
    original_submit = provider.submit

    def revoke_then_submit(*args, **kwargs):
        provider.lease_id = "revoked-lease"
        return original_submit(*args, **kwargs)

    provider.submit = revoke_then_submit
    with pytest.raises(UncertainCommit):
        connect()[1].submit(ctx, token, "tx-one", b"payload")
    with pytest.raises(UncertainCommit):
        connect()[1].recover(ctx, token, "tx-one")
    with pytest.raises(UncertainCommit):
        connect()[0].get_session(ctx, token)


def test_legacy_pending_intent_without_persisted_lease_cannot_be_reconciled(rig):
    connect, _, _, ctx, token = rig
    store, driver = connect()
    payload_digest = hashlib.sha256(b"payload").hexdigest()
    assert store.begin_commit(ctx, token, "old-tx", payload_digest) == "started"
    # Historical registry callers have no lease binding. This trusted
    # adapter refuses to promote them just because a signed result exists.
    with pytest.raises(UncertainCommit):
        driver.recover(ctx, token, "old-tx")
    with pytest.raises(UncertainCommit):
        connect()[0].get_session(ctx, token)
