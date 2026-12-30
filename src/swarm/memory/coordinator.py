"""Opt-in, source-only memory coordinator.

No existing blueprint, Django service, or provider factory imports this module.
A trusted identity resolver MUST be installed before any operation. In-memory
session/snapshot ownership is deliberate: restart-safe identity persistence and
actual provider activation require a separate security/deployment project.
"""

from __future__ import annotations

import secrets
from dataclasses import dataclass, field

from .contracts import (
    AccessDenied,
    AuthenticationRequired,
    BackendSession,
    BackendSnapshot,
    CapabilityUnavailable,
    CommitReceipt,
    DeleteReceipt,
    IdentityResolver,
    InvalidProviderResponse,
    MemoryBoundaryError,
    MemoryConflict,
    MemoryHit,
    MemoryScope,
    NativeCapabilities,
    NativeSessionMemory,
    ProviderUnavailable,
    RetrievalCapabilities,
    RetrievalMemory,
    SessionToken,
    SnapshotToken,
    UncertainCommit,
    VerifiedIdentity,
    WriteReceipt,
)


def _valid_identity(value: str | None, *, optional: bool = False) -> bool:
    if optional and value is None:
        return True
    return (
        isinstance(value, str)
        and bool(value)
        and value == value.strip()
        and len(value) <= 255
        and not any(ord(char) < 32 for char in value)
    )


def _require_identifier(value: str, *, label: str) -> None:
    if not _valid_identity(value) or len(value) > 160:
        raise ValueError(f"invalid {label}")


def _backend_failure(error: Exception) -> ProviderUnavailable:
    # Do not propagate provider-supplied text: it may contain URLs or secrets.
    return ProviderUnavailable("memory provider operation failed")


@dataclass(slots=True)
class _OwnedSession:
    scope: MemoryScope
    backend: BackendSession
    uncertain: bool = False
    write_pending: bool = False
    dispatched_ids: set[str] = field(default_factory=set)


@dataclass(frozen=True, slots=True)
class _OwnedSnapshot:
    scope: MemoryScope
    backend: BackendSnapshot


class MemoryCoordinator:
    """Capability router with server-resolved identity and fail-closed errors.

    The resolver is a trusted *server integration dependency*, never populated
    by a user JSON body. It must validate authentication and project access.
    Each operation re-resolves identity and denies cross-scope handles.
    """

    def __init__(
        self,
        resolver: IdentityResolver,
        *,
        retrieval: RetrievalMemory | None = None,
        native: NativeSessionMemory | None = None,
        allowed_model_identities: frozenset[str] = frozenset(),
    ) -> None:
        if resolver is None or not callable(getattr(resolver, "resolve", None)):
            raise ValueError("trusted identity resolver required")
        if retrieval is not None and not isinstance(
            getattr(retrieval, "capabilities", None), RetrievalCapabilities
        ):
            raise ValueError("invalid retrieval capabilities")
        if native is not None and not isinstance(
            getattr(native, "capabilities", None), NativeCapabilities
        ):
            raise ValueError("invalid native capabilities")
        if any(not _valid_identity(x) for x in allowed_model_identities):
            raise ValueError("invalid model allowlist")
        self._resolver = resolver
        self._retrieval = retrieval
        self._native = native
        self._models = frozenset(allowed_model_identities)
        self._sessions: dict[str, _OwnedSession] = {}
        self._snapshots: dict[str, _OwnedSnapshot] = {}
        self._backend_ids: set[tuple[str, str]] = set()
        self._backend_snapshot_ids: set[str] = set()

    def _scope(self, trusted_context: object) -> MemoryScope:
        try:
            identity = self._resolver.resolve(trusted_context)
        except MemoryBoundaryError:
            raise
        except Exception as exc:
            raise AuthenticationRequired("identity verification failed") from exc
        if not isinstance(identity, VerifiedIdentity):
            raise AuthenticationRequired("verified server identity required")
        if not _valid_identity(identity.tenant_id) or not _valid_identity(
            identity.principal_id
        ):
            raise AuthenticationRequired("missing authenticated identity")
        if identity.tenant_id.lower() in ("default", "anonymous", "none"):
            raise AuthenticationRequired("placeholder tenant denied")
        if identity.principal_id.lower() in ("default", "anonymous", "none"):
            raise AuthenticationRequired("placeholder principal denied")
        if not all(
            _valid_identity(x, optional=True)
            for x in (identity.project_id, identity.conversation_id, identity.agent_id)
        ):
            raise AccessDenied("invalid authorized scope")
        return MemoryScope(
            tenant_id=identity.tenant_id,
            principal_id=identity.principal_id,
            project_id=identity.project_id,
            conversation_id=identity.conversation_id,
            agent_id=identity.agent_id,
        )

    def capabilities(
        self, trusted_context: object
    ) -> tuple[RetrievalCapabilities | None, NativeCapabilities | None]:
        self._scope(trusted_context)
        return (
            self._retrieval.capabilities if self._retrieval else None,
            self._native.capabilities if self._native else None,
        )

    def _retrieval_ready(self, operation: str) -> RetrievalMemory:
        backend = self._retrieval
        if backend is None or not getattr(backend.capabilities, operation, False):
            raise CapabilityUnavailable("requested retrieval capability unavailable")
        return backend

    def _native_ready(self, capability: str) -> NativeSessionMemory:
        backend = self._native
        if backend is None or not getattr(backend.capabilities, capability, False):
            raise CapabilityUnavailable("requested native capability unavailable")
        return backend

    async def search(
        self, trusted_context: object, query: str, *, limit: int = 10
    ) -> list[MemoryHit]:
        scope = self._scope(trusted_context)
        if not isinstance(query, str) or not query.strip():
            raise ValueError("nonempty query required")
        if type(limit) is not int or not 1 <= limit <= 100:
            raise ValueError("limit must be 1..100")
        provider = self._retrieval_ready("read")
        try:
            result = await provider.search(scope, query, limit)
        except MemoryBoundaryError:
            raise
        except Exception as exc:
            raise _backend_failure(exc) from exc
        if (
            not isinstance(result, list)
            or len(result) > limit
            or any(
                not isinstance(hit, MemoryHit)
                or hit.scope != scope
                or not isinstance(hit.content, str)
                or not isinstance(hit.source, str)
                for hit in result
            )
        ):
            raise InvalidProviderResponse(
                "retrieval result did not satisfy scope contract"
            )
        return result

    async def write(
        self, trusted_context: object, entries: tuple[str, ...], *, idempotency_key: str
    ) -> WriteReceipt:
        scope = self._scope(trusted_context)
        provider = self._retrieval_ready("write")
        if not provider.capabilities.idempotent_write:
            raise CapabilityUnavailable("idempotent writes not supported")
        _require_identifier(idempotency_key, label="idempotency key")
        if (
            not isinstance(entries, tuple)
            or not entries
            or any(not isinstance(s, str) or not s.strip() for s in entries)
        ):
            raise ValueError("nonempty tuple of memory entries required")
        try:
            receipt = await provider.write(scope, entries, idempotency_key)
        except MemoryBoundaryError:
            raise
        except Exception as exc:
            raise _backend_failure(exc) from exc
        if (
            not isinstance(receipt, WriteReceipt)
            or receipt.scope != scope
            or receipt.idempotency_key != idempotency_key
            or receipt.acknowledged is not True
        ):
            raise InvalidProviderResponse("write was not verifiably acknowledged")
        return receipt

    async def delete(self, trusted_context: object, record_id: str) -> DeleteReceipt:
        scope = self._scope(trusted_context)
        provider = self._retrieval_ready("delete")
        _require_identifier(record_id, label="record ID")
        try:
            receipt = await provider.delete(scope, record_id)
        except MemoryBoundaryError:
            raise
        except Exception as exc:
            raise _backend_failure(exc) from exc
        if (
            not isinstance(receipt, DeleteReceipt)
            or receipt.scope != scope
            or receipt.record_id != record_id
            or receipt.acknowledged is not True
        ):
            raise InvalidProviderResponse("deletion not verifiably acknowledged")
        return receipt

    def _validate_new_session(
        self, session: BackendSession, model_identity: str
    ) -> None:
        if (
            not isinstance(session, BackendSession)
            or not _valid_identity(session.session_id)
            or not _valid_identity(session.epoch)
            or session.model_identity != model_identity
        ):
            raise InvalidProviderResponse("invalid backend session identity")
        if (session.session_id, session.epoch) in self._backend_ids:
            raise InvalidProviderResponse("backend session reused across scopes")

    def _adopt_session(
        self, scope: MemoryScope, session: BackendSession
    ) -> SessionToken:
        token = SessionToken(secrets.token_urlsafe(32))
        self._sessions[token.value] = _OwnedSession(scope, session)
        self._backend_ids.add((session.session_id, session.epoch))
        return token

    async def open_native(
        self, trusted_context: object, model_identity: str
    ) -> SessionToken:
        scope = self._scope(trusted_context)
        provider = self._native_ready("sessions")
        if model_identity not in self._models:
            raise AccessDenied("model identity is not authorized")
        try:
            session = await provider.open(scope, model_identity)
        except MemoryBoundaryError:
            raise
        except Exception as exc:
            raise _backend_failure(exc) from exc
        self._validate_new_session(session, model_identity)
        return self._adopt_session(scope, session)

    def _owned(
        self,
        trusted_context: object,
        token: SessionToken,
        *,
        allow_uncertain: bool = False,
    ) -> _OwnedSession:
        scope = self._scope(trusted_context)
        if not isinstance(token, SessionToken):
            raise AccessDenied("unrecognized session token")
        owned = self._sessions.get(token.value)
        if owned is None or owned.scope != scope:
            raise AccessDenied("session is not authorized for this scope")
        if owned.write_pending:
            raise MemoryConflict("native write or recovery is already in progress")
        if owned.uncertain and not allow_uncertain:
            raise UncertainCommit("session has an unresolved write")
        return owned

    async def generate_native(
        self, trusted_context: object, token: SessionToken, prompt: str
    ) -> str:
        owned = self._owned(trusted_context, token)
        provider = self._native_ready("sessions")
        if not isinstance(prompt, str) or not prompt.strip():
            raise ValueError("nonempty prompt required")
        try:
            result = await provider.generate(owned.backend, prompt)
        except MemoryBoundaryError:
            raise
        except Exception as exc:
            raise _backend_failure(exc) from exc
        if not isinstance(result, str):
            raise InvalidProviderResponse("invalid generation response")
        return result

    async def commit_native(
        self,
        trusted_context: object,
        token: SessionToken,
        transaction_id: str,
        turns: tuple[str, ...],
    ) -> CommitReceipt:
        owned = self._owned(trusted_context, token)
        provider = self._native_ready("transactions")
        _require_identifier(transaction_id, label="transaction")
        if transaction_id in owned.dispatched_ids:
            raise MemoryConflict("transaction has already been dispatched")
        if (
            not isinstance(turns, tuple)
            or not turns
            or any(not isinstance(turn, str) or not turn.strip() for turn in turns)
        ):
            raise ValueError("nonempty committed turns required")
        # Reserve before the provider can suspend. An exception (including
        # a boundary error), cancellation, or bad acknowledgement cannot prove
        # that the write never happened. Recovery does not release this ID.
        owned.dispatched_ids.add(transaction_id)
        owned.uncertain = True
        owned.write_pending = True
        try:
            receipt = await provider.commit(owned.backend, transaction_id, turns)
        except Exception:
            raise UncertainCommit(
                "write outcome uncertain; recovery required"
            ) from None
        finally:
            owned.write_pending = False
        if (
            not isinstance(receipt, CommitReceipt)
            or receipt.session_id != owned.backend.session_id
            or receipt.transaction_id != transaction_id
            or receipt.acknowledged is not True
        ):
            raise UncertainCommit("write acknowledgement invalid; recovery required")
        owned.uncertain = False
        return receipt

    async def recover_native(
        self, trusted_context: object, token: SessionToken
    ) -> None:
        owned = self._owned(trusted_context, token, allow_uncertain=True)
        if not owned.uncertain:
            return
        provider = self._native_ready("recovery")
        owned.write_pending = True
        try:
            reconciled = await provider.recover(owned.backend)
        except Exception:
            raise UncertainCommit("provider recovery failed") from None
        finally:
            owned.write_pending = False
        if reconciled is not True:
            raise UncertainCommit("provider has not reconciled the write")
        owned.uncertain = False

    async def snapshot_native(
        self, trusted_context: object, token: SessionToken
    ) -> SnapshotToken:
        owned = self._owned(trusted_context, token)
        provider = self._native_ready("snapshots")
        try:
            snapshot = await provider.snapshot(owned.backend)
        except MemoryBoundaryError:
            raise
        except Exception as exc:
            raise _backend_failure(exc) from exc
        if (
            not isinstance(snapshot, BackendSnapshot)
            or not _valid_identity(snapshot.snapshot_id)
            or not _valid_identity(snapshot.format)
            or snapshot.model_identity != owned.backend.model_identity
        ):
            raise InvalidProviderResponse("invalid snapshot identity")
        if snapshot.snapshot_id in self._backend_snapshot_ids:
            raise InvalidProviderResponse("backend snapshot identity reused")
        result = SnapshotToken(secrets.token_urlsafe(32))
        self._snapshots[result.value] = _OwnedSnapshot(owned.scope, snapshot)
        self._backend_snapshot_ids.add(snapshot.snapshot_id)
        return result

    async def restore_native(
        self, trusted_context: object, snapshot: SnapshotToken
    ) -> SessionToken:
        scope = self._scope(trusted_context)
        provider = self._native_ready("snapshots")
        if not isinstance(snapshot, SnapshotToken):
            raise AccessDenied("unrecognized snapshot token")
        owned = self._snapshots.get(snapshot.value)
        if owned is None or owned.scope != scope:
            raise AccessDenied("snapshot is not authorized for this scope")
        model_id = owned.backend.model_identity
        if model_id not in self._models:
            raise AccessDenied("snapshot model is not authorized")
        try:
            session = await provider.restore(scope, model_id, owned.backend)
        except MemoryBoundaryError:
            raise
        except Exception as exc:
            raise _backend_failure(exc) from exc
        self._validate_new_session(session, model_id)
        return self._adopt_session(scope, session)

    async def delete_snapshot(
        self, trusted_context: object, token: SnapshotToken
    ) -> None:
        scope = self._scope(trusted_context)
        provider = self._native_ready("snapshot_delete")
        if not isinstance(token, SnapshotToken):
            raise AccessDenied("unrecognized snapshot token")
        owned = self._snapshots.get(token.value)
        if owned is None or owned.scope != scope:
            raise AccessDenied("snapshot is not authorized for this scope")
        try:
            acknowledged = await provider.delete_snapshot(owned.backend)
        except Exception as exc:
            raise UncertainCommit("snapshot deletion uncertain") from exc
        if acknowledged is not True:
            raise UncertainCommit("snapshot deletion unconfirmed")
        del self._snapshots[token.value]
        self._backend_snapshot_ids.discard(owned.backend.snapshot_id)

    async def reset_native(self, trusted_context: object, token: SessionToken) -> None:
        owned = self._owned(trusted_context, token)
        provider = self._native_ready("reset")
        if any(s.scope == owned.scope for s in self._snapshots.values()):
            raise CapabilityUnavailable(
                "snapshot purge required before session erasure"
            )
        try:
            acknowledged = await provider.reset(owned.backend)
        except Exception as exc:
            owned.uncertain = True
            raise UncertainCommit("session reset uncertain") from exc
        if acknowledged is not True:
            owned.uncertain = True
            raise UncertainCommit("session reset unconfirmed")
        del self._sessions[token.value]
        self._backend_ids.discard((owned.backend.session_id, owned.backend.epoch))


class LegacyRetrievalAdapter:
    """Read-only bridge for existing synchronous add/search memory providers.

    This deliberately does NOT claim idempotent writes, deletion or identity
    enforcement by legacy providers. Older classes/factory remain unchanged.
    Production integration must first provide durable scoped namespaces.
    """

    capabilities = RetrievalCapabilities(read=True)

    def __init__(self, backend: object) -> None:
        if not callable(getattr(backend, "search", None)):
            raise TypeError("legacy backend must provide search")
        self._backend = backend

    async def search(
        self, scope: MemoryScope, query: str, limit: int
    ) -> list[MemoryHit]:
        # Legacy APIs key only by user_id. Combine full authorized scope to
        # avoid accidental cross-tenant/project namespace aliasing; do NOT
        # assume the provider actually guarantees isolation or deletion.
        namespaced_id = "|".join(
            f"{len(s)}:{s}"
            for s in (
                scope.tenant_id,
                scope.principal_id,
                scope.project_id or "",
                scope.conversation_id or "",
                scope.agent_id or "",
            )
        )
        snippets = self._backend.search(query, user_id=namespaced_id, limit=limit)
        if not isinstance(snippets, list):
            raise InvalidProviderResponse("legacy search must return a list")
        return [MemoryHit(scope=scope, content=s, source="legacy") for s in snippets]

    async def write(
        self, scope: MemoryScope, entries: tuple[str, ...], idempotency_key: str
    ) -> WriteReceipt:
        raise CapabilityUnavailable("legacy writes lack idempotent scope contract")

    async def delete(self, scope: MemoryScope, record_id: str) -> DeleteReceipt:
        raise CapabilityUnavailable("legacy deletion not verified")
