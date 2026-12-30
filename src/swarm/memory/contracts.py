"""Capability-specific memory contracts; no provider activation or network calls.

These types are NOT authentication credentials. Only a trusted server-side
resolver may supply VerifiedIdentity to MemoryCoordinator. No caller-supplied
scope, user_id or metadata field is accepted as authorization.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol, runtime_checkable


class MemoryBoundaryError(Exception):
    """Base for intentionally sanitized memory boundary failures."""


class AuthenticationRequired(MemoryBoundaryError):
    pass


class AccessDenied(MemoryBoundaryError):
    pass


class CapabilityUnavailable(MemoryBoundaryError):
    pass


class ProviderUnavailable(MemoryBoundaryError):
    pass


class MemoryConflict(MemoryBoundaryError):
    pass


class UncertainCommit(MemoryBoundaryError):
    pass


class InvalidProviderResponse(MemoryBoundaryError):
    pass


@dataclass(frozen=True, slots=True)
class VerifiedIdentity:
    """Identity resolved from authenticated server context, not a request body."""

    tenant_id: str
    principal_id: str
    project_id: str | None = None
    conversation_id: str | None = None
    agent_id: str | None = None


@dataclass(frozen=True, slots=True)
class MemoryScope:
    tenant_id: str
    principal_id: str
    project_id: str | None
    conversation_id: str | None
    agent_id: str | None


class IdentityResolver(Protocol):
    def resolve(self, trusted_context: object) -> VerifiedIdentity: ...


@dataclass(frozen=True, slots=True)
class RetrievalCapabilities:
    read: bool = True
    write: bool = False
    delete: bool = False
    idempotent_write: bool = False


@dataclass(frozen=True, slots=True)
class NativeCapabilities:
    sessions: bool = False
    transactions: bool = False
    snapshots: bool = False
    snapshot_delete: bool = False
    recovery: bool = False
    reset: bool = False


@dataclass(frozen=True, slots=True)
class MemoryHit:
    scope: MemoryScope
    content: str
    source: str
    record_id: str | None = None


@dataclass(frozen=True, slots=True)
class WriteReceipt:
    scope: MemoryScope
    idempotency_key: str
    acknowledged: bool


@dataclass(frozen=True, slots=True)
class DeleteReceipt:
    scope: MemoryScope
    record_id: str
    acknowledged: bool


@dataclass(frozen=True, slots=True)
class BackendSession:
    session_id: str
    epoch: str
    model_identity: str


@dataclass(frozen=True, slots=True)
class BackendSnapshot:
    snapshot_id: str
    model_identity: str
    format: str


@dataclass(frozen=True, slots=True)
class SessionToken:
    """Opaque process-local token; never a provider session ID."""

    value: str


@dataclass(frozen=True, slots=True)
class SnapshotToken:
    """Opaque process-local reference; not a filesystem path."""

    value: str


@dataclass(frozen=True, slots=True)
class CommitReceipt:
    session_id: str
    transaction_id: str
    acknowledged: bool


@runtime_checkable
class RetrievalMemory(Protocol):
    capabilities: RetrievalCapabilities

    async def search(
        self, scope: MemoryScope, query: str, limit: int
    ) -> list[MemoryHit]: ...

    async def write(
        self, scope: MemoryScope, entries: tuple[str, ...], idempotency_key: str
    ) -> WriteReceipt: ...

    async def delete(self, scope: MemoryScope, record_id: str) -> DeleteReceipt: ...


@runtime_checkable
class NativeSessionMemory(Protocol):
    capabilities: NativeCapabilities

    async def open(self, scope: MemoryScope, model_identity: str) -> BackendSession: ...

    async def generate(self, session: BackendSession, prompt: str) -> str: ...

    async def commit(
        self, session: BackendSession, transaction_id: str, turns: tuple[str, ...]
    ) -> CommitReceipt: ...

    async def recover(self, session: BackendSession) -> bool: ...

    async def snapshot(self, session: BackendSession) -> BackendSnapshot: ...

    async def restore(
        self, scope: MemoryScope, model_identity: str, snapshot: BackendSnapshot
    ) -> BackendSession: ...

    async def reset(self, session: BackendSession) -> bool: ...

    async def delete_snapshot(self, snapshot: BackendSnapshot) -> bool: ...
