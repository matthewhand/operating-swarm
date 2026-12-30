"""Socket-free fake signed erasure evidence and restart/race adversarial tests."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace

import pytest

from swarm.memory.contracts import (
    AccessDenied,
    BackendSession,
    BackendSnapshot,
    InvalidProviderResponse,
    MemoryConflict,
    UncertainCommit,
    VerifiedIdentity,
)
from swarm.memory.durable_ownership import SQLiteNativeOwnership
from swarm.tui.session_auth import restrict_directory_to_owner
from swarm.memory.trusted_erasure import TrustedErasureReconciler
from swarm.memory.trusted_reconciliation import (
    HMACProofVerifier,
    SignedProviderProof,
    _message,
)


class Resolver:
    def __init__(self):
        self.grants = {}

    def grant(self, tenant="tenant-a", principal="user-a", project="proj-a"):
        ctx = object()
        self.grants[ctx] = VerifiedIdentity(tenant, principal, project, "c1", "api")
        return ctx

    def resolve(self, ctx):
        if ctx not in self.grants:
            raise AccessDenied("untrusted context")
        return self.grants[ctx]


class SignedFake:
    """Fake provider owns outcomes across registry worker restarts."""

    def __init__(self, key):
        self.key = key
        self.provider = "fake-provider"
        self.epoch = "e1"
        self.lease_id = "lease-1"
        self.deleted = {}
        self.resets = {}
        self.delete_calls = 0
        self.reset_calls = 0
        self.drop_delete = False
        self.drop_reset = False
        self.unknown = False
        self.tamper = None

    def _sign(self, kind, scope, backend, *, snapshot=None, outcome="active"):
        proof = SignedProviderProof(
            kind=kind,
            provider_id=self.provider,
            scope_digest=scope,
            session_id=backend.session_id,
            epoch=self.epoch,
            model_identity=backend.model_identity,
            lease_id=self.lease_id,
            transaction_id="",
            payload_digest="",
            outcome=outcome,
            signature="",
            snapshot_id=snapshot.snapshot_id if snapshot else "",
            snapshot_format=snapshot.format if snapshot else "",
        )
        signature = hmac.new(self.key, _message(proof), hashlib.sha256).hexdigest()
        proof = replace(proof, signature=signature)
        return (
            replace(proof, **self.tamper) if self.tamper and kind != "lease" else proof
        )

    def lease(self, scope, backend):
        return self._sign("lease", scope, backend)

    def delete_snapshot(self, scope, backend, snapshot, *, lease_id):
        self.delete_calls += 1
        if lease_id != self.lease_id or self.epoch != backend.epoch:
            raise RuntimeError("lease/epoch rejected by fake provider")
        self.deleted[(scope, backend.session_id, snapshot.snapshot_id)] = True
        if self.drop_delete:
            raise ConnectionError("ack lost after remote deletion")
        return self._sign(
            "snapshot_delete", scope, backend, snapshot=snapshot, outcome="deleted"
        )

    def inspect_snapshot_delete(self, scope, backend, snapshot, *, lease_id):
        if self.unknown or lease_id != self.lease_id or self.epoch != backend.epoch:
            return None
        if not self.deleted.get((scope, backend.session_id, snapshot.snapshot_id)):
            return None
        return self._sign(
            "snapshot_delete", scope, backend, snapshot=snapshot, outcome="deleted"
        )

    def reset_session(self, scope, backend, *, lease_id):
        self.reset_calls += 1
        if lease_id != self.lease_id or self.epoch != backend.epoch:
            raise RuntimeError("lease/epoch rejected by fake provider")
        self.resets[(scope, backend.session_id)] = True
        if self.drop_reset:
            raise ConnectionError("ack lost after reset")
        return self._sign("reset", scope, backend, outcome="reset")

    def inspect_reset(self, scope, backend, *, lease_id):
        if self.unknown or lease_id != self.lease_id or self.epoch != backend.epoch:
            return None
        if not self.resets.get((scope, backend.session_id)):
            return None
        return self._sign("reset", scope, backend, outcome="reset")


@pytest.fixture
def rig(tmp_path):
    home = tmp_path / "private"
    home.mkdir(mode=0o700)
    restrict_directory_to_owner(home)
    resolver = Resolver()
    provider = SignedFake(os.urandom(32))
    verifier = HMACProofVerifier(provider.provider, provider.key)

    def connect():
        store = SQLiteNativeOwnership(
            home / "state.sqlite3", resolver, allowed_models=frozenset({"m1"})
        )
        return store, TrustedErasureReconciler(store, provider, verifier)

    alice = resolver.grant()
    db, _ = connect()
    token = db.register_session(alice, BackendSession("sid1", "e1", "m1"))
    snap = db.register_snapshot(alice, token, BackendSnapshot("snap1", "m1", "fmt-v1"))
    return connect, resolver, provider, alice, token, snap


def test_successful_signed_delete_then_signed_reset_and_tombstones(rig):
    connect, _, p, alice, token, snap = rig
    db, driver = connect()
    with pytest.raises(MemoryConflict):
        driver.reset_session(alice, token)
    driver.delete_snapshot(alice, snap)
    with pytest.raises(AccessDenied):
        connect()[0].get_snapshot(alice, snap)
    with pytest.raises(AccessDenied):
        driver.delete_snapshot(alice, snap)
    driver.reset_session(alice, token)
    with pytest.raises(AccessDenied):
        connect()[0].get_session(alice, token)
    with pytest.raises(AccessDenied):
        driver.reset_session(alice, token)
    assert (p.delete_calls, p.reset_calls) == (1, 1)
    replacement = connect()[0].register_session(
        alice, BackendSession("sid2", "e1", "m1")
    )
    with pytest.raises(MemoryConflict):
        connect()[0].register_snapshot(
            alice, replacement, BackendSnapshot("snap1", "m1", "fmt-v1")
        )


@pytest.mark.parametrize("kind", ["snapshot_delete", "reset"])
def test_missing_ack_recovered_only_by_provider_inspection(rig, kind):
    connect, _, p, alice, token, snap = rig
    if kind == "snapshot_delete":
        p.drop_delete = True
        with pytest.raises(UncertainCommit):
            connect()[1].delete_snapshot(alice, snap)
        assert p.delete_calls == 1
        with pytest.raises(UncertainCommit):
            connect()[1].delete_snapshot(alice, snap)
        p.drop_delete = False
        connect()[1].recover_snapshot_delete(alice, snap)
        assert p.delete_calls == 1
    else:
        connect()[1].delete_snapshot(alice, snap)
        p.drop_reset = True
        with pytest.raises(UncertainCommit):
            connect()[1].reset_session(alice, token)
        assert p.reset_calls == 1
        with pytest.raises(UncertainCommit):
            connect()[1].reset_session(alice, token)
        p.drop_reset = False
        connect()[1].recover_reset(alice, token)
        assert p.reset_calls == 1
        with pytest.raises(AccessDenied):
            connect()[0].get_session(alice, token)


@pytest.mark.parametrize("kind", ["snapshot_delete", "reset"])
def test_unknown_inspection_blocks_recovery(rig, kind):
    connect, _, p, alice, token, snap = rig
    if kind == "snapshot_delete":
        p.drop_delete = True
        with pytest.raises(UncertainCommit):
            connect()[1].delete_snapshot(alice, snap)
        p.unknown = True
        with pytest.raises(UncertainCommit):
            connect()[1].recover_snapshot_delete(alice, snap)
        with pytest.raises(UncertainCommit):
            connect()[0].get_snapshot(alice, snap)
    else:
        connect()[1].delete_snapshot(alice, snap)
        p.drop_reset = True
        with pytest.raises(UncertainCommit):
            connect()[1].reset_session(alice, token)
        p.unknown = True
        with pytest.raises(UncertainCommit):
            connect()[1].recover_reset(alice, token)
        with pytest.raises(UncertainCommit):
            connect()[0].get_session(alice, token)


@pytest.mark.parametrize("kind", ["snapshot_delete", "reset"])
@pytest.mark.parametrize("change", ["lease_id", "epoch"])
def test_changed_lease_or_epoch_cannot_reconcile_old_erase(rig, kind, change):
    connect, _, p, alice, token, snap = rig
    if kind == "snapshot_delete":
        p.drop_delete = True
        with pytest.raises(UncertainCommit):
            connect()[1].delete_snapshot(alice, snap)
    else:
        connect()[1].delete_snapshot(alice, snap)
        p.drop_reset = True
        with pytest.raises(UncertainCommit):
            connect()[1].reset_session(alice, token)
    setattr(p, change, "rotated")
    with pytest.raises(UncertainCommit):
        if kind == "snapshot_delete":
            connect()[1].recover_snapshot_delete(alice, snap)
        else:
            connect()[1].recover_reset(alice, token)


@pytest.mark.parametrize("kind", ["snapshot_delete", "reset"])
@pytest.mark.parametrize(
    "tamper",
    [
        {"provider_id": "other"},
        {"scope_digest": "f" * 64},
        {"session_id": "wrong"},
        {"model_identity": "other"},
        {"epoch": "other"},
        {"lease_id": "other"},
        {"signature": "0" * 64},
        {"outcome": "active"},
        {"kind": "commit"},
        {"snapshot_id": "foreign-snapshot"},
        {"snapshot_format": "foreign-format"},
    ],
)
def test_tampered_receipts_leave_deletion_unconfirmed(rig, kind, tamper):
    connect, _, p, alice, token, snap = rig
    if kind == "reset":
        connect()[1].delete_snapshot(alice, snap)
    p.tamper = tamper
    with pytest.raises(UncertainCommit):
        if kind == "snapshot_delete":
            connect()[1].delete_snapshot(alice, snap)
        else:
            connect()[1].reset_session(alice, token)
    p.tamper = None
    if kind == "snapshot_delete":
        with pytest.raises(UncertainCommit):
            connect()[0].get_snapshot(alice, snap)
        connect()[1].recover_snapshot_delete(alice, snap)
    else:
        with pytest.raises(UncertainCommit):
            connect()[0].get_session(alice, token)
        connect()[1].recover_reset(alice, token)


@pytest.mark.parametrize("kind", ["snapshot_delete", "reset"])
def test_wrong_signing_key_blocks_before_remote_side_effect(rig, kind):
    connect, _, p, alice, token, snap = rig
    db, _ = connect()
    bad = TrustedErasureReconciler(db, p, HMACProofVerifier(p.provider, os.urandom(32)))
    with pytest.raises(InvalidProviderResponse):
        if kind == "snapshot_delete":
            bad.delete_snapshot(alice, snap)
        else:
            bad.reset_session(alice, token)
    assert p.delete_calls == 0 and p.reset_calls == 0


@pytest.mark.parametrize("kind", ["snapshot_delete", "reset"])
def test_cross_tenant_and_revoked_auth_cannot_recover(rig, kind):
    connect, resolver, p, alice, token, snap = rig
    if kind == "snapshot_delete":
        p.drop_delete = True
        with pytest.raises(UncertainCommit):
            connect()[1].delete_snapshot(alice, snap)
    else:
        connect()[1].delete_snapshot(alice, snap)
        p.drop_reset = True
        with pytest.raises(UncertainCommit):
            connect()[1].reset_session(alice, token)
    foreign = resolver.grant(tenant="tenant-b")
    with pytest.raises(AccessDenied):
        if kind == "snapshot_delete":
            connect()[1].recover_snapshot_delete(foreign, snap)
        else:
            connect()[1].recover_reset(foreign, token)
    del resolver.grants[alice]
    with pytest.raises(AccessDenied):
        if kind == "snapshot_delete":
            connect()[1].recover_snapshot_delete(alice, snap)
        else:
            connect()[1].recover_reset(alice, token)


@pytest.mark.parametrize("kind", ["snapshot_delete", "reset"])
def test_concurrent_workers_invoke_erase_only_once(rig, kind):
    connect, _, p, alice, token, snap = rig
    if kind == "reset":
        connect()[1].delete_snapshot(alice, snap)

    def worker(_):
        try:
            if kind == "snapshot_delete":
                connect()[1].delete_snapshot(alice, snap)
            else:
                connect()[1].reset_session(alice, token)
            return "success"
        except (AccessDenied, UncertainCommit):
            return "blocked"

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(worker, range(8)))
    assert results.count("success") == 1
    assert set(results) <= {"success", "blocked"}
    assert (p.delete_calls if kind == "snapshot_delete" else p.reset_calls) == 1


@pytest.mark.parametrize("kind", ["snapshot_delete", "reset"])
def test_legacy_unpinned_intent_cannot_be_verified_by_signed_adapter(rig, kind):
    connect, _, _, alice, token, snap = rig
    db, driver = connect()
    if kind == "snapshot_delete":
        db.begin_snapshot_delete(alice, snap)
        with pytest.raises(UncertainCommit):
            driver.recover_snapshot_delete(alice, snap)
    else:
        db.begin_snapshot_delete(alice, snap)
        db.confirm_snapshot_deleted(alice, snap, provider_acknowledged=True)
        db.begin_reset(alice, token)
        with pytest.raises(UncertainCommit):
            driver.recover_reset(alice, token)


def test_explicit_other_project_and_snapshot_mismatch_denied(rig):
    connect, resolver, p, alice, _, snap = rig
    other = resolver.grant(project="another-project")
    with pytest.raises(AccessDenied):
        connect()[1].delete_snapshot(other, snap)
    assert p.delete_calls == 0


def test_distinct_process_recovers_original_signed_snapshot_deletion(rig):
    connect, _, p, alice, _, snap = rig
    p.drop_delete = True
    with pytest.raises(UncertainCommit):
        connect()[1].delete_snapshot(alice, snap)
    assert p.delete_calls == 1
    # Recreate a trusted fake inspection signer inside another process.
    db, _ = connect()
    data = {"path": str(db._path), "key": p.key.hex(), "token": snap.value}
    code = """
import hashlib,hmac,json,sys,socket
from dataclasses import replace
def deny(*a,**k):raise AssertionError('network forbidden')
socket.socket.connect=deny
socket.socket.connect_ex=deny
socket.create_connection=deny
socket.getaddrinfo=deny
from swarm.memory.contracts import SnapshotToken,VerifiedIdentity
from swarm.memory.durable_ownership import SQLiteNativeOwnership
from swarm.memory.trusted_erasure import TrustedErasureReconciler
from swarm.memory.trusted_reconciliation import HMACProofVerifier,SignedProviderProof,_message
d=json.loads(sys.stdin.read());key=bytes.fromhex(d['key'])
class Resolver:
 def resolve(self,c):
  if c!='authorized-test-server':raise ValueError('no principal')
  return VerifiedIdentity('tenant-a','user-a','proj-a','c1','api')
class Transport:
 def signed(self,kind,scope,b,snapshot=None):
  p=SignedProviderProof(kind,'fake-provider',scope,b.session_id,'e1',b.model_identity,'lease-1','','','active' if kind=='lease' else 'deleted','',snapshot.snapshot_id if snapshot else '',snapshot.format if snapshot else '')
  return replace(p,signature=hmac.new(key,_message(p),hashlib.sha256).hexdigest())
 def lease(self,scope,b):return self.signed('lease',scope,b)
 def inspect_snapshot_delete(self,scope,b,s,*,lease_id):return self.signed('snapshot_delete',scope,b,s)
 def delete_snapshot(self,*a,**k):raise AssertionError('recovery may not delete twice')
 def reset_session(self,*a,**k):raise AssertionError('no reset')
 def inspect_reset(self,*a,**k):raise AssertionError('no reset')
store=SQLiteNativeOwnership(d['path'],Resolver(),allowed_models=frozenset({'m1'}))
driver=TrustedErasureReconciler(store,Transport(),HMACProofVerifier('fake-provider',key))
driver.recover_snapshot_delete('authorized-test-server',SnapshotToken(d['token']))
"""
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
    proc = subprocess.run(
        [sys.executable, "-B", "-c", code],
        input=json.dumps(data),
        text=True,
        capture_output=True,
        timeout=12,
        env=env,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr[-500:]
    with pytest.raises(AccessDenied):
        connect()[0].get_snapshot(alice, snap)
    assert p.delete_calls == 1


def test_validly_signed_but_wrong_snapshot_identity_still_blocks(rig):
    connect, _, p, alice, _, snap = rig
    original_sign = p._sign

    def signed_wrong_snapshot(kind, scope, backend, *, snapshot=None, outcome="active"):
        if kind == "snapshot_delete" and snapshot is not None:
            snapshot = BackendSnapshot(
                "different-snapshot", snapshot.model_identity, snapshot.format
            )
        return original_sign(kind, scope, backend, snapshot=snapshot, outcome=outcome)

    p._sign = signed_wrong_snapshot
    with pytest.raises(UncertainCommit):
        connect()[1].delete_snapshot(alice, snap)
    with pytest.raises(UncertainCommit):
        connect()[1].recover_snapshot_delete(alice, snap)
    p._sign = original_sign
    connect()[1].recover_snapshot_delete(alice, snap)
    assert p.delete_calls == 1


def test_reset_recovery_in_separate_interpreter_without_resending(rig):
    connect, _, p, alice, token, snap = rig
    connect()[1].delete_snapshot(alice, snap)
    p.drop_reset = True
    with pytest.raises(UncertainCommit):
        connect()[1].reset_session(alice, token)
    assert p.reset_calls == 1
    store, _ = connect()
    data = {"path": str(store._path), "key": p.key.hex(), "token": token.value}
    code = """
import hashlib,hmac,json,sys,socket
from dataclasses import replace
def deny(*a,**kw):raise AssertionError('network disabled')
socket.socket.connect=deny
socket.socket.connect_ex=deny
socket.create_connection=deny
socket.getaddrinfo=deny
from swarm.memory.contracts import SessionToken,VerifiedIdentity
from swarm.memory.durable_ownership import SQLiteNativeOwnership
from swarm.memory.trusted_erasure import TrustedErasureReconciler
from swarm.memory.trusted_reconciliation import SignedProviderProof,HMACProofVerifier,_message
d=json.loads(sys.stdin.read());key=bytes.fromhex(d['key'])
class Resolver:
 def resolve(self,c):
  if c!='trusted-server':raise ValueError('unauthenticated')
  return VerifiedIdentity('tenant-a','user-a','proj-a','c1','api')
class InspectOnly:
 def proof(self,kind,scope,b):
  p=SignedProviderProof(kind,'fake-provider',scope,b.session_id,'e1',b.model_identity,'lease-1','','','active' if kind=='lease' else 'reset','')
  return replace(p,signature=hmac.new(key,_message(p),hashlib.sha256).hexdigest())
 def lease(self,scope,b):return self.proof('lease',scope,b)
 def inspect_reset(self,scope,b,*,lease_id):return self.proof('reset',scope,b)
 def reset_session(self,*a,**k):raise AssertionError('cannot repeat reset')
 def delete_snapshot(self,*a,**k):raise AssertionError('cannot delete')
 def inspect_snapshot_delete(self,*a,**k):raise AssertionError('cannot delete')
store=SQLiteNativeOwnership(d['path'],Resolver(),allowed_models=frozenset({'m1'}))
driver=TrustedErasureReconciler(store,InspectOnly(),HMACProofVerifier('fake-provider',key))
driver.recover_reset('trusted-server',SessionToken(d['token']))
"""
    result = subprocess.run(
        [sys.executable, "-B", "-c", code],
        input=json.dumps(data),
        text=True,
        capture_output=True,
        timeout=12,
        env=dict(os.environ),
        check=False,
    )
    assert result.returncode == 0, result.stderr[-500:]
    with pytest.raises(AccessDenied):
        connect()[0].get_session(alice, token)
    assert p.reset_calls == 1
