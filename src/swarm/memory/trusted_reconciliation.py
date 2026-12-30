"""Source-only, fake-transport protocol for authoritative native write receipts.

This is NOT a MemT/GetZep adapter. A real deployment must establish
independent server-side signing key provenance, channel authentication,
model/lease fencing, epoch identity and recovery API semantics.
No provider endpoint is contacted by this module.

IMPORTANT: SQLiteNativeOwnership still has privileged raw acknowledgement
methods: never expose that registry or its methods to client/controller
input. Only a protected server-side composition root may construct this
driver and its trusted resolver, transport and verifier.
"""

from __future__ import annotations

import hashlib
import hmac
import json
from dataclasses import dataclass, fields
from typing import Literal, Protocol

from .contracts import (
    BackendSession,
    CommitReceipt,
    InvalidProviderResponse,
    ProviderUnavailable,
    SessionToken,
    UncertainCommit,
)
from .durable_ownership import SQLiteNativeOwnership

ProofKind = Literal["lease", "commit", "snapshot_delete", "reset"]
Outcome = Literal["active", "committed", "aborted", "deleted", "reset"]
Result = Literal["started_and_committed", "already_committed", "aborted"]


@dataclass(frozen=True, slots=True)
class SignedProviderProof:
    """Opaque-to-user, provider-authenticated receipt. Never a bearer token."""

    kind: str
    provider_id: str
    scope_digest: str
    session_id: str
    epoch: str
    model_identity: str
    lease_id: str
    transaction_id: str
    payload_digest: str
    outcome: str
    signature: str
    snapshot_id: str = ""
    snapshot_format: str = ""


def _message(proof: SignedProviderProof) -> bytes:
    # Domain-separated, versioned exact-schema canonical signed encoding.
    body = {
        field.name: getattr(proof, field.name)
        for field in fields(SignedProviderProof)
        if field.name != "signature"
    }
    if any(not isinstance(value, str) for value in body.values()):
        raise InvalidProviderResponse("provider proof has invalid field types")
    return b"osp-native-provider-proof-v1\0" + json.dumps(
        body,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
    ).encode("ascii")


class HMACProofVerifier:
    """Synthetic signed-receipt boundary, configured by trusted server only.

    HMAC here models an authoritative provider proof. Real MemT/GetZep
    signing and channel contracts are *unknown*; this verifier proves no
    upstream support and must not be used with user-provided keys.
    """

    def __init__(self, provider_id: str, key: bytes) -> None:
        if (
            not isinstance(provider_id, str)
            or not provider_id.strip()
            or provider_id != provider_id.strip()
            or not isinstance(key, bytes)
            or len(key) < 32
        ):
            raise ValueError("trusted provider identity and strong test key required")
        self._provider_id = provider_id
        self._key = key

    def verify(
        self,
        proof: SignedProviderProof,
        *,
        kind: ProofKind,
        scope_digest: str,
        backend: BackendSession,
        lease_id: str | None = None,
        transaction_id: str = "",
        payload_digest: str = "",
        outcome: Outcome | None = None,
        snapshot_id: str = "",
        snapshot_format: str = "",
    ) -> None:
        if not isinstance(proof, SignedProviderProof):
            raise InvalidProviderResponse("provider proof missing or invalid")
        if (
            proof.provider_id != self._provider_id
            or proof.kind != kind
            or proof.scope_digest != scope_digest
            or proof.session_id != backend.session_id
            or proof.epoch != backend.epoch
            or proof.model_identity != backend.model_identity
            or (lease_id is not None and proof.lease_id != lease_id)
            or not proof.lease_id
            or proof.transaction_id != transaction_id
            or proof.payload_digest != payload_digest
            or proof.snapshot_id != snapshot_id
            or proof.snapshot_format != snapshot_format
            or (outcome is not None and proof.outcome != outcome)
            or (kind == "lease" and proof.outcome != "active")
            or (kind == "commit" and proof.outcome not in ("committed", "aborted"))
            or (kind == "snapshot_delete" and proof.outcome != "deleted")
            or (kind == "reset" and proof.outcome != "reset")
            or not isinstance(proof.signature, str)
            or len(proof.signature) != 64
        ):
            raise InvalidProviderResponse("provider proof identity or state mismatch")
        try:
            expected = hmac.new(self._key, _message(proof), hashlib.sha256).hexdigest()
        except (ValueError, TypeError) as exc:
            raise InvalidProviderResponse("malformed provider proof") from exc
        if not hmac.compare_digest(expected, proof.signature):
            raise InvalidProviderResponse("provider proof authentication failed")


class TrustedNativeTransport(Protocol):
    """Server-owned transport facade, never a user/client supplied callback."""

    def lease(
        self, scope_digest: str, backend: BackendSession
    ) -> SignedProviderProof: ...

    def submit(
        self,
        scope_digest: str,
        backend: BackendSession,
        *,
        lease_id: str,
        transaction_id: str,
        payload_digest: str,
    ) -> SignedProviderProof | None: ...

    def inspect(
        self,
        scope_digest: str,
        backend: BackendSession,
        *,
        lease_id: str,
        transaction_id: str,
        payload_digest: str,
    ) -> SignedProviderProof | None: ...


class TrustedNativeReconciler:
    """Fail-closed, privileged adapter around the durable ownership registry.

    The fake transport is responsible for enforcing exclusive leases on
    writes. This adapter validates provider-signed proofs before it marks
    durable pending work as committed/aborted. Losing a reply never
    automatically resubmits a write: inspect/recovery is the only path.
    """

    def __init__(
        self,
        store: SQLiteNativeOwnership,
        transport: TrustedNativeTransport,
        verifier: HMACProofVerifier,
    ) -> None:
        if not isinstance(store, SQLiteNativeOwnership):
            raise ValueError("durable ownership registry required")
        if not isinstance(verifier, HMACProofVerifier):
            raise ValueError("trusted provider verifier required")
        if not all(
            callable(getattr(transport, name, None))
            for name in ("lease", "submit", "inspect")
        ):
            raise ValueError("trusted provider transport required")
        self._store = store
        self._transport = transport
        self._verifier = verifier

    def _scope_digest(self, trusted_context: object) -> str:
        # Rechecks authenticated identity; transport only sees a digest.
        return hashlib.sha256(
            self._store._scope(trusted_context).encode("utf-8")
        ).hexdigest()

    def _lease(self, scope_digest: str, backend: BackendSession) -> str:
        try:
            proof = self._transport.lease(scope_digest, backend)
        except Exception as exc:
            raise ProviderUnavailable("native lease could not be verified") from exc
        self._verifier.verify(
            proof,
            kind="lease",
            scope_digest=scope_digest,
            backend=backend,
        )
        return proof.lease_id

    def _reconcile(
        self,
        trusted_context: object,
        token: SessionToken,
        backend: BackendSession,
        *,
        scope_digest: str,
        lease_id: str,
        transaction_id: str,
        payload_digest: str,
        proof: SignedProviderProof | None,
    ) -> Result:
        if proof is None:
            raise UncertainCommit("provider transaction outcome remains unknown")
        try:
            self._verifier.verify(
                proof,
                kind="commit",
                scope_digest=scope_digest,
                backend=backend,
                lease_id=lease_id,
                transaction_id=transaction_id,
                payload_digest=payload_digest,
            )
        except InvalidProviderResponse as exc:
            raise UncertainCommit(
                "provider receipt could not be authenticated"
            ) from exc
        outcome = proof.outcome
        # Only a provider-bound proof can reach this privileged method here.
        self._store.reconcile_commit(
            trusted_context,
            token,
            CommitReceipt(backend.session_id, transaction_id, True),
            outcome=outcome,  # type: ignore[arg-type]
        )
        return "started_and_committed" if outcome == "committed" else "aborted"

    def submit(
        self,
        trusted_context: object,
        token: SessionToken,
        transaction_id: str,
        payload: bytes,
    ) -> Result:
        if not isinstance(payload, bytes) or not payload:
            raise ValueError("nonempty immutable payload bytes required")
        scope_digest = self._scope_digest(trusted_context)
        backend = self._store.get_session(trusted_context, token)
        lease_id = self._lease(scope_digest, backend)
        payload_digest = hashlib.sha256(payload).hexdigest()
        outcome = self._store.begin_commit(
            trusted_context,
            token,
            transaction_id,
            payload_digest,
            lease_id=lease_id,
        )
        if outcome == "already_committed":
            return "already_committed"
        # The intent is now durably pending. ALL exceptions must leave
        # it pending; no blind retry or switch to another provider.
        try:
            proof = self._transport.submit(
                scope_digest,
                backend,
                lease_id=lease_id,
                transaction_id=transaction_id,
                payload_digest=payload_digest,
            )
        except Exception as exc:
            raise UncertainCommit("provider write outcome uncertain") from exc
        return self._reconcile(
            trusted_context,
            token,
            backend,
            scope_digest=scope_digest,
            lease_id=lease_id,
            transaction_id=transaction_id,
            payload_digest=payload_digest,
            proof=proof,
        )

    def recover(
        self, trusted_context: object, token: SessionToken, transaction_id: str
    ) -> Result:
        # Reads the *persisted* digest; caller must not provide an
        # alternative payload to alter the meaning of an uncertain write.
        backend, payload_digest, original_lease_id = self._store.pending_commit(
            trusted_context,
            token,
            transaction_id,
        )
        scope_digest = self._scope_digest(trusted_context)
        try:
            lease_id = self._lease(scope_digest, backend)
        except (ProviderUnavailable, InvalidProviderResponse) as exc:
            raise UncertainCommit("provider lease/epoch cannot be reconciled") from exc
        # An inspected outcome signed under a *new* lease is not evidence
        # about the old lease that performed the original remote write.
        if original_lease_id is None or original_lease_id != lease_id:
            raise UncertainCommit("original provider lease is no longer valid")
        try:
            proof = self._transport.inspect(
                scope_digest,
                backend,
                lease_id=lease_id,
                transaction_id=transaction_id,
                payload_digest=payload_digest,
            )
        except Exception as exc:
            raise UncertainCommit("provider inspection failed") from exc
        return self._reconcile(
            trusted_context,
            token,
            backend,
            scope_digest=scope_digest,
            lease_id=lease_id,
            transaction_id=transaction_id,
            payload_digest=payload_digest,
            proof=proof,
        )
