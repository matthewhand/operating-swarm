"""Offline, privileged fake-provider signed snapshot-delete and reset proof.

Not MemT/GetZep integration. The legacy registry's raw confirmation methods
are unsafe to expose to callers. Signing key custody and actual provider
side-effect truth are NOT established by this test-only protocol.
"""

from __future__ import annotations

import hashlib
from typing import Protocol

from .contracts import (
    BackendSession,
    BackendSnapshot,
    InvalidProviderResponse,
    ProviderUnavailable,
    SessionToken,
    SnapshotToken,
    UncertainCommit,
)
from .durable_ownership import SQLiteNativeOwnership
from .trusted_reconciliation import (
    HMACProofVerifier,
    SignedProviderProof,
)


class ErasureTransport(Protocol):
    """Trusted provider facade, never a client-supplied callback."""

    def lease(
        self, scope_digest: str, backend: BackendSession
    ) -> SignedProviderProof: ...

    def delete_snapshot(
        self,
        scope_digest: str,
        backend: BackendSession,
        snapshot: BackendSnapshot,
        *,
        lease_id: str,
    ) -> SignedProviderProof | None: ...

    def inspect_snapshot_delete(
        self,
        scope_digest: str,
        backend: BackendSession,
        snapshot: BackendSnapshot,
        *,
        lease_id: str,
    ) -> SignedProviderProof | None: ...

    def reset_session(
        self,
        scope_digest: str,
        backend: BackendSession,
        *,
        lease_id: str,
    ) -> SignedProviderProof | None: ...

    def inspect_reset(
        self,
        scope_digest: str,
        backend: BackendSession,
        *,
        lease_id: str,
    ) -> SignedProviderProof | None: ...


class TrustedErasureReconciler:
    """Only trusted/verified proof can confirm the prior durable erase intent."""

    def __init__(
        self,
        registry: SQLiteNativeOwnership,
        transport: ErasureTransport,
        verifier: HMACProofVerifier,
    ) -> None:
        if not isinstance(registry, SQLiteNativeOwnership):
            raise ValueError("durable registry required")
        if not isinstance(verifier, HMACProofVerifier):
            raise ValueError("trusted signer verifier required")
        if not all(
            callable(getattr(transport, method, None))
            for method in (
                "lease",
                "delete_snapshot",
                "inspect_snapshot_delete",
                "reset_session",
                "inspect_reset",
            )
        ):
            raise ValueError("trusted erasure transport required")
        self._store = registry
        self._transport = transport
        self._verifier = verifier

    def _scope_hash(self, context: object) -> str:
        return hashlib.sha256(self._store._scope(context).encode("utf-8")).hexdigest()

    def _lease(self, scope_hash: str, backend: BackendSession) -> str:
        try:
            proof = self._transport.lease(scope_hash, backend)
        except Exception as exc:
            raise ProviderUnavailable("provider erasure lease unavailable") from exc
        self._verifier.verify(
            proof,
            kind="lease",
            scope_digest=scope_hash,
            backend=backend,
        )
        return proof.lease_id

    def _verify_proof(
        self,
        proof: SignedProviderProof | None,
        *,
        kind: str,
        scope_hash: str,
        backend: BackendSession,
        lease_id: str,
        snapshot: BackendSnapshot | None = None,
    ) -> None:
        if proof is None:
            raise UncertainCommit("provider erasure remains unverified")
        try:
            if kind == "snapshot_delete":
                if snapshot is None:
                    raise InvalidProviderResponse("snapshot identity missing")
                self._verifier.verify(
                    proof,
                    kind="snapshot_delete",
                    scope_digest=scope_hash,
                    backend=backend,
                    lease_id=lease_id,
                    snapshot_id=snapshot.snapshot_id,
                    snapshot_format=snapshot.format,
                    outcome="deleted",
                )
            elif kind == "reset":
                self._verifier.verify(
                    proof,
                    kind="reset",
                    scope_digest=scope_hash,
                    backend=backend,
                    lease_id=lease_id,
                    outcome="reset",
                )
            else:
                raise InvalidProviderResponse("invalid erasure operation")
        except InvalidProviderResponse as exc:
            raise UncertainCommit("provider erasure proof rejected") from exc

    def delete_snapshot(
        self,
        context: object,
        token: SnapshotToken,
    ) -> None:
        scope = self._scope_hash(context)
        backend, snapshot = self._store.snapshot_binding(context, token)
        lease = self._lease(scope, backend)
        self._store.begin_snapshot_delete(context, token, lease_id=lease)
        # Intent persisted BEFORE side effect. Never auto-retry after an
        # exception, missing response or invalid proof.
        try:
            proof = self._transport.delete_snapshot(
                scope,
                backend,
                snapshot,
                lease_id=lease,
            )
        except Exception as exc:
            raise UncertainCommit("snapshot deletion outcome uncertain") from exc
        self._verify_proof(
            proof,
            kind="snapshot_delete",
            scope_hash=scope,
            backend=backend,
            lease_id=lease,
            snapshot=snapshot,
        )
        self._store.confirm_snapshot_deleted(
            context,
            token,
            provider_acknowledged=True,
        )

    def recover_snapshot_delete(
        self,
        context: object,
        token: SnapshotToken,
    ) -> None:
        backend, snapshot, original_lease = self._store.pending_snapshot_delete(
            context,
            token,
        )
        scope = self._scope_hash(context)
        try:
            lease = self._lease(scope, backend)
        except (ProviderUnavailable, InvalidProviderResponse) as exc:
            raise UncertainCommit("snapshot lease reconciliation failed") from exc
        if original_lease is None or original_lease != lease:
            raise UncertainCommit("original snapshot deletion lease changed")
        try:
            proof = self._transport.inspect_snapshot_delete(
                scope,
                backend,
                snapshot,
                lease_id=lease,
            )
        except Exception as exc:
            raise UncertainCommit("snapshot erasure inspection failed") from exc
        self._verify_proof(
            proof,
            kind="snapshot_delete",
            scope_hash=scope,
            backend=backend,
            lease_id=lease,
            snapshot=snapshot,
        )
        self._store.confirm_snapshot_deleted(
            context,
            token,
            provider_acknowledged=True,
        )

    def reset_session(
        self,
        context: object,
        token: SessionToken,
    ) -> None:
        scope = self._scope_hash(context)
        backend = self._store.get_session(context, token)
        lease = self._lease(scope, backend)
        # The registry blocks resets while ANY known snapshot has not
        # been confirmed deleted.
        self._store.begin_reset(context, token, lease_id=lease)
        try:
            proof = self._transport.reset_session(
                scope,
                backend,
                lease_id=lease,
            )
        except Exception as exc:
            raise UncertainCommit("session reset outcome uncertain") from exc
        self._verify_proof(
            proof,
            kind="reset",
            scope_hash=scope,
            backend=backend,
            lease_id=lease,
        )
        self._store.confirm_reset(
            context,
            token,
            provider_acknowledged=True,
        )

    def recover_reset(
        self,
        context: object,
        token: SessionToken,
    ) -> None:
        backend, original_lease = self._store.pending_reset(context, token)
        scope = self._scope_hash(context)
        try:
            lease = self._lease(scope, backend)
        except (ProviderUnavailable, InvalidProviderResponse) as exc:
            raise UncertainCommit("reset lease reconciliation failed") from exc
        if original_lease is None or original_lease != lease:
            raise UncertainCommit("original session reset lease changed")
        try:
            proof = self._transport.inspect_reset(
                scope,
                backend,
                lease_id=lease,
            )
        except Exception as exc:
            raise UncertainCommit("reset inspection failed") from exc
        self._verify_proof(
            proof,
            kind="reset",
            scope_hash=scope,
            backend=backend,
            lease_id=lease,
        )
        self._store.confirm_reset(
            context,
            token,
            provider_acknowledged=True,
        )
