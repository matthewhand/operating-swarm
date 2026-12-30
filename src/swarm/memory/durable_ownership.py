"""Opt-in durable native-memory control metadata; no provider calls or activation.

A source-only SQLite reference registry, NOT a production storage backend.
Every operation re-resolves a trusted server identity; token hashes, scoped
metadata and tombstones survive new processes. Payloads, model memory,
provider credentials and snapshot bytes are never stored.

An owning trusted provider adapter must separately invoke the real provider
and report verified receipts. Do not expose acknowledgement methods as HTTP
endpoints or infer successful remote deletion from local tombstones.
"""

from __future__ import annotations

import hashlib
import json
import os
import secrets
import sqlite3
import stat
import sys
from contextlib import contextmanager, suppress
from pathlib import Path
from typing import Literal

from swarm.tui.session_auth import (
    is_private_directory_to_owner,
    is_private_to_owner,
    write_private_file,
)

from .contracts import (
    AccessDenied,
    BackendSession,
    BackendSnapshot,
    CommitReceipt,
    InvalidProviderResponse,
    MemoryConflict,
    MemoryScope,
    ProviderUnavailable,
    SessionToken,
    SnapshotToken,
    UncertainCommit,
)
from .coordinator import MemoryCoordinator, _require_identifier, _valid_identity

CommitStart = Literal["started", "already_committed"]
CommitOutcome = Literal["committed", "aborted"]


class SQLiteNativeOwnership:
    """Control-only prototype for a single trusted SQLite filesystem.

    No production integration, encryption at rest, or distributed DB. The
    directory must already exist and be private. SQLite write transactions
    serialize cross-worker state changes on this filesystem. No external
    provider calls occur while holding SQLite locks.
    """

    def __init__(
        self,
        path: str | Path,
        resolver: object,
        *,
        allowed_models: frozenset[str],
    ) -> None:
        if not isinstance(path, (str, Path)):
            raise ValueError("explicit private SQLite path required")
        self._path = Path(path)
        if not self._path.is_absolute() or self._path == Path(":memory:"):
            raise ValueError("absolute file-backed SQLite path required")
        if self._path.is_symlink() or self._path.parent.is_symlink():
            raise ValueError("symlink database paths are forbidden")
        directory = self._path.parent
        if not directory.is_dir() or not is_private_directory_to_owner(directory):
            raise ValueError("ownership directory must exist with private permissions")
        if not allowed_models or any(not _valid_identity(m) for m in allowed_models):
            raise ValueError("explicit model allowlist required")
        # Reuse the coordinator's existing server-authenticated scope rules.
        self._identity = MemoryCoordinator(resolver)
        self._models = frozenset(allowed_models)
        self._ensure_private_file()
        file_stat = self._path.lstat()
        self._file_identity = (file_stat.st_dev, file_stat.st_ino)
        with self._transaction() as db:
            schema = """
                CREATE TABLE IF NOT EXISTS owned_sessions (
                    handle_hash TEXT PRIMARY KEY,
                    scope_json TEXT NOT NULL,
                    provider_session_id TEXT NOT NULL,
                    epoch TEXT NOT NULL,
                    model_identity TEXT NOT NULL,
                    reset_lease_id TEXT,
                    state TEXT NOT NULL CHECK(state IN
                        ('ready','uncertain','resetting','deleted')),
                    UNIQUE(provider_session_id, epoch)
                );
                CREATE TABLE IF NOT EXISTS transaction_receipts (
                    handle_hash TEXT NOT NULL,
                    transaction_id TEXT NOT NULL,
                    payload_digest TEXT NOT NULL,
                    lease_id TEXT,
                    state TEXT NOT NULL CHECK(state IN
                        ('pending','committed','aborted')),
                    PRIMARY KEY(handle_hash,transaction_id),
                    FOREIGN KEY(handle_hash) REFERENCES owned_sessions(handle_hash)
                );
                CREATE TABLE IF NOT EXISTS owned_snapshots (
                    snapshot_hash TEXT PRIMARY KEY,
                    handle_hash TEXT NOT NULL,
                    scope_json TEXT NOT NULL,
                    provider_snapshot_id TEXT NOT NULL UNIQUE,
                    model_identity TEXT NOT NULL,
                    snapshot_format TEXT NOT NULL,
                    deletion_lease_id TEXT,
                    state TEXT NOT NULL CHECK(state IN
                        ('active','deleting','deleted')),
                    FOREIGN KEY(handle_hash) REFERENCES owned_sessions(handle_hash)
                );
                """
            # executescript() implicitly COMMITs before running its SQL.
            # Individual CREATE statements preserve BEGIN IMMEDIATE atomicity.
            for statement in schema.split(";"):
                if statement.strip():
                    db.execute(statement)

    def _ensure_private_file(self) -> None:
        if not self._path.exists():
            if sys.platform == "win32":
                try:
                    write_private_file(self._path, b"", exclusive=True)
                except FileExistsError:
                    pass
            else:
                flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY
                if hasattr(os, "O_NOFOLLOW"):
                    flags |= os.O_NOFOLLOW
                try:
                    fd = os.open(self._path, flags, 0o600)
                except FileExistsError:
                    pass
                else:
                    os.close(fd)
        if self._path.is_symlink() or not self._path.is_file():
            raise ValueError("ownership database must be a regular file")
        if not is_private_to_owner(self._path):
            raise ValueError("ownership database permissions too broad")

    def _check_file_identity(self) -> None:
        # Protect existing workers from silent database replacement. This
        # check is not a race-free filesystem descriptor publication scheme.
        try:
            st = self._path.lstat()
            parent = self._path.parent
            if (
                not stat.S_ISREG(st.st_mode)
                or not is_private_to_owner(self._path)
                or (st.st_dev, st.st_ino) != self._file_identity
                or parent.is_symlink()
                or not is_private_directory_to_owner(parent)
            ):
                raise ProviderUnavailable("ownership database identity changed")
        except OSError as exc:
            raise ProviderUnavailable("ownership database is unavailable") from exc

    @contextmanager
    def _transaction(self):
        self._check_file_identity()
        # A separate connection per call also tests cross-instance semantics.
        # No remote I/O occurs inside an immediate SQLite write transaction.
        db = None
        try:
            db = sqlite3.connect(str(self._path), timeout=4, isolation_level=None)
            db.execute("PRAGMA foreign_keys=ON")
            db.execute("PRAGMA busy_timeout=4000")
            db.execute("BEGIN IMMEDIATE")
            yield db
            db.execute("COMMIT")
        except sqlite3.Error as exc:
            # Cleanup must not replace the original failure or its safe category.
            with suppress(sqlite3.Error):
                if db is not None and db.in_transaction:
                    db.execute("ROLLBACK")
            raise ProviderUnavailable("durable ownership store unavailable") from exc
        except Exception:
            # Cleanup must not replace the original failure or its safe category.
            with suppress(sqlite3.Error):
                if db is not None and db.in_transaction:
                    db.execute("ROLLBACK")
            raise
        finally:
            if db is not None:
                db.close()

    @staticmethod
    def _scope_json(scope: MemoryScope) -> str:
        return json.dumps(
            [
                scope.tenant_id,
                scope.principal_id,
                scope.project_id,
                scope.conversation_id,
                scope.agent_id,
            ],
            ensure_ascii=True,
            separators=(",", ":"),
        )

    @staticmethod
    def _hash(token: SessionToken | SnapshotToken) -> str:
        if (
            not isinstance(token, (SessionToken, SnapshotToken))
            or not isinstance(token.value, str)
            or not 20 <= len(token.value) <= 256
        ):
            raise AccessDenied("unrecognized ownership handle")
        return hashlib.sha256(token.value.encode("utf-8")).hexdigest()

    def _scope(self, trusted_context: object) -> str:
        return self._scope_json(self._identity._scope(trusted_context))

    @staticmethod
    def _session(db, scope: str, token_hash: str, *, ready: bool = True):
        row = db.execute(
            "SELECT provider_session_id,epoch,model_identity,state "
            "FROM owned_sessions WHERE handle_hash=? AND scope_json=?",
            (token_hash, scope),
        ).fetchone()
        if row is None or row[3] == "deleted":
            raise AccessDenied("session is not authorized")
        if ready and row[3] != "ready":
            raise UncertainCommit("native session requires reconciliation")
        return row

    def register_session(
        self, trusted_context: object, backend: BackendSession
    ) -> SessionToken:
        scope = self._scope(trusted_context)
        if (
            not isinstance(backend, BackendSession)
            or backend.model_identity not in self._models
            or not _valid_identity(backend.session_id)
            or not _valid_identity(backend.epoch)
        ):
            raise InvalidProviderResponse("invalid or unauthorized provider session")
        result = SessionToken(secrets.token_urlsafe(32))
        with self._transaction() as db:
            exists = db.execute(
                "SELECT 1 FROM owned_sessions WHERE provider_session_id=? AND epoch=?",
                (backend.session_id, backend.epoch),
            ).fetchone()
            if exists:
                raise MemoryConflict("provider session identity already registered")
            db.execute(
                "INSERT INTO owned_sessions "
                "(handle_hash,scope_json,provider_session_id,epoch,model_identity,state) "
                "VALUES(?,?,?,?,?,?)",
                (
                    self._hash(result),
                    scope,
                    backend.session_id,
                    backend.epoch,
                    backend.model_identity,
                    "ready",
                ),
            )
        return result

    def get_session(
        self, trusted_context: object, token: SessionToken
    ) -> BackendSession:
        scope = self._scope(trusted_context)
        with self._transaction() as db:
            session_id, epoch, model, _ = self._session(db, scope, self._hash(token))
            if model not in self._models:
                raise AccessDenied("provider model is no longer allowed")
            return BackendSession(session_id, epoch, model)

    def begin_commit(
        self,
        trusted_context: object,
        token: SessionToken,
        transaction_id: str,
        payload_digest: str,
        *,
        lease_id: str | None = None,
    ) -> CommitStart:
        scope = self._scope(trusted_context)
        handle = self._hash(token)
        _require_identifier(transaction_id, label="transaction")
        if (
            not isinstance(payload_digest, str)
            or len(payload_digest) != 64
            or any(c not in "0123456789abcdef" for c in payload_digest)
        ):
            raise ValueError("SHA256 payload digest required")
        if lease_id is not None:
            _require_identifier(lease_id, label="provider lease")
        with self._transaction() as db:
            _, _, _, state = self._session(db, scope, handle, ready=False)
            row = db.execute(
                "SELECT payload_digest,state FROM transaction_receipts "
                "WHERE handle_hash=? AND transaction_id=?",
                (handle, transaction_id),
            ).fetchone()
            if row:
                if row[0] != payload_digest:
                    raise MemoryConflict("transaction payload identity differs")
                if row[1] == "committed":
                    return "already_committed"
                if row[1] == "pending":
                    raise UncertainCommit("transaction outcome is not reconciled")
                raise MemoryConflict("aborted transaction identity cannot be reused")
            if state != "ready":
                raise UncertainCommit("session is not ready for a new transaction")
            # Write-ahead intent is durable BEFORE the adapter may perform
            # its network side-effect. Crash => pending/uncertain, no replay.
            db.execute(
                "INSERT INTO transaction_receipts VALUES(?,?,?,?,?)",
                (handle, transaction_id, payload_digest, lease_id, "pending"),
            )
            db.execute(
                "UPDATE owned_sessions SET state='uncertain' WHERE handle_hash=?",
                (handle,),
            )
        return "started"

    def pending_commit(
        self,
        trusted_context: object,
        token: SessionToken,
        transaction_id: str,
    ) -> tuple[BackendSession, str, str | None]:
        """Read an uncertain write for recovery, never initiate or replay it.

        A trusted adapter uses this to inspect provider state following a
        process crash; the same authenticated principal is checked again.
        """
        scope = self._scope(trusted_context)
        handle = self._hash(token)
        _require_identifier(transaction_id, label="transaction")
        with self._transaction() as db:
            sid, epoch, model, state = self._session(db, scope, handle, ready=False)
            row = db.execute(
                "SELECT payload_digest,lease_id,state FROM transaction_receipts "
                "WHERE handle_hash=? AND transaction_id=?",
                (handle, transaction_id),
            ).fetchone()
            if state != "uncertain" or row is None or row[2] != "pending":
                raise UncertainCommit("no pending authenticated transaction")
            if model not in self._models:
                raise AccessDenied("model identity no longer authorized")
            return BackendSession(sid, epoch, model), row[0], row[1]

    def reconcile_commit(
        self,
        trusted_context: object,
        token: SessionToken,
        receipt: CommitReceipt,
        *,
        outcome: CommitOutcome,
    ) -> None:
        """Trusted adapter must establish provider outcome independently.

        Never bind this method to client input; receipt and outcome are NOT
        cryptographically verified by this registry.
        """
        scope = self._scope(trusted_context)
        handle = self._hash(token)
        if outcome not in ("committed", "aborted") or not isinstance(
            receipt, CommitReceipt
        ):
            raise UncertainCommit("provider outcome must be verified")
        with self._transaction() as db:
            session_id, _, _, state = self._session(db, scope, handle, ready=False)
            row = db.execute(
                "SELECT state FROM transaction_receipts "
                "WHERE handle_hash=? AND transaction_id=?",
                (handle, receipt.transaction_id),
            ).fetchone()
            if (
                state != "uncertain"
                or row is None
                or row[0] != "pending"
                or receipt.session_id != session_id
                or receipt.acknowledged is not True
            ):
                raise UncertainCommit("provider acknowledgement does not match")
            db.execute(
                "UPDATE transaction_receipts SET state=? "
                "WHERE handle_hash=? AND transaction_id=?",
                (outcome, handle, receipt.transaction_id),
            )
            db.execute(
                "UPDATE owned_sessions SET state='ready' WHERE handle_hash=?",
                (handle,),
            )

    def register_snapshot(
        self, trusted_context: object, token: SessionToken, backend: BackendSnapshot
    ) -> SnapshotToken:
        scope = self._scope(trusted_context)
        handle = self._hash(token)
        if (
            not isinstance(backend, BackendSnapshot)
            or not _valid_identity(backend.snapshot_id)
            or not _valid_identity(backend.format)
        ):
            raise InvalidProviderResponse("invalid provider snapshot")
        result = SnapshotToken(secrets.token_urlsafe(32))
        with self._transaction() as db:
            _, _, model, _ = self._session(db, scope, handle)
            if model not in self._models or backend.model_identity != model:
                raise AccessDenied("snapshot model identity denied")
            if db.execute(
                "SELECT 1 FROM owned_snapshots WHERE provider_snapshot_id=?",
                (backend.snapshot_id,),
            ).fetchone():
                raise MemoryConflict("snapshot provider identity already registered")
            db.execute(
                "INSERT INTO owned_snapshots "
                "(snapshot_hash,handle_hash,scope_json,provider_snapshot_id,"
                "model_identity,snapshot_format,state) VALUES(?,?,?,?,?,?,?)",
                (
                    self._hash(result),
                    handle,
                    scope,
                    backend.snapshot_id,
                    backend.model_identity,
                    backend.format,
                    "active",
                ),
            )
        return result

    @staticmethod
    def _snapshot(db, scope: str, snapshot_hash: str, *, active: bool = True):
        row = db.execute(
            "SELECT provider_snapshot_id,model_identity,snapshot_format,state "
            "FROM owned_snapshots WHERE snapshot_hash=? AND scope_json=?",
            (snapshot_hash, scope),
        ).fetchone()
        if row is None or row[3] == "deleted":
            raise AccessDenied("snapshot is not authorized")
        if active and row[3] != "active":
            raise UncertainCommit("snapshot deletion remains unresolved")
        return row

    def get_snapshot(
        self, trusted_context: object, token: SnapshotToken
    ) -> BackendSnapshot:
        scope = self._scope(trusted_context)
        with self._transaction() as db:
            sid, model, fmt, _ = self._snapshot(db, scope, self._hash(token))
            if model not in self._models:
                raise AccessDenied("snapshot model is no longer allowed")
            return BackendSnapshot(sid, model, fmt)

    def begin_snapshot_delete(
        self,
        trusted_context: object,
        token: SnapshotToken,
        *,
        lease_id: str | None = None,
    ) -> BackendSnapshot:
        scope = self._scope(trusted_context)
        snap = self._hash(token)
        if lease_id is not None:
            _require_identifier(lease_id, label="snapshot deletion lease")
        with self._transaction() as db:
            sid, model, fmt, _ = self._snapshot(db, scope, snap)
            row = db.execute(
                "SELECT handle_hash FROM owned_snapshots "
                "WHERE snapshot_hash=? AND scope_json=?",
                (snap, scope),
            ).fetchone()
            if row is None:
                raise AccessDenied("snapshot is not authorized")
            _, _, session_model, _ = self._session(db, scope, row[0])
            if session_model != model or model not in self._models:
                raise AccessDenied("snapshot owning model not authorized")
            db.execute(
                "UPDATE owned_snapshots SET state='deleting', deletion_lease_id=? "
                "WHERE snapshot_hash=? AND scope_json=?",
                (lease_id, snap, scope),
            )
            return BackendSnapshot(sid, model, fmt)

    def snapshot_binding(
        self, trusted_context: object, token: SnapshotToken
    ) -> tuple[BackendSession, BackendSnapshot]:
        """Look up snapshot and its exact ready owning session."""
        scope = self._scope(trusted_context)
        with self._transaction() as db:
            sh = self._hash(token)
            snapshot_id, model, fmt, _ = self._snapshot(db, scope, sh)
            row = db.execute(
                "SELECT handle_hash FROM owned_snapshots "
                "WHERE snapshot_hash=? AND scope_json=?",
                (sh, scope),
            ).fetchone()
            if row is None:
                raise AccessDenied("snapshot is not authorized")
            sid, epoch, owner_model, _ = self._session(db, scope, row[0])
            if model != owner_model or model not in self._models:
                raise AccessDenied("snapshot model is no longer allowed")
            return (
                BackendSession(sid, epoch, owner_model),
                BackendSnapshot(snapshot_id, model, fmt),
            )

    def pending_snapshot_delete(
        self, trusted_context: object, token: SnapshotToken
    ) -> tuple[BackendSession, BackendSnapshot, str | None]:
        """Inspect persisted deletion intent; never repeat the side effect."""
        scope = self._scope(trusted_context)
        with self._transaction() as db:
            sh = self._hash(token)
            snapshot_id, model, fmt, state = self._snapshot(db, scope, sh, active=False)
            if state != "deleting":
                raise UncertainCommit("no pending snapshot deletion")
            row = db.execute(
                "SELECT handle_hash,deletion_lease_id FROM owned_snapshots "
                "WHERE snapshot_hash=? AND scope_json=?",
                (sh, scope),
            ).fetchone()
            if row is None:
                raise AccessDenied("snapshot is not authorized")
            sid, epoch, owner_model, owner_state = self._session(
                db, scope, row[0], ready=False
            )
            if (
                owner_state != "ready"
                or model != owner_model
                or model not in self._models
            ):
                raise UncertainCommit("snapshot owning session not valid")
            return (
                BackendSession(sid, epoch, owner_model),
                BackendSnapshot(snapshot_id, model, fmt),
                row[1],
            )

    def confirm_snapshot_deleted(
        self,
        trusted_context: object,
        token: SnapshotToken,
        *,
        provider_acknowledged: bool,
    ) -> None:
        # Only a trusted adapter may claim provider acknowledgement.
        scope = self._scope(trusted_context)
        snap = self._hash(token)
        with self._transaction() as db:
            _, _, _, state = self._snapshot(db, scope, snap, active=False)
            if state != "deleting" or provider_acknowledged is not True:
                raise UncertainCommit("snapshot erasure not confirmed")
            # Retain the unique provider ID tombstone permanently; a
            # provider cannot silently reuse the same ID for another tenant.
            db.execute(
                "UPDATE owned_snapshots SET state='deleted' "
                "WHERE snapshot_hash=? AND scope_json=?",
                (snap, scope),
            )

    def begin_reset(
        self,
        trusted_context: object,
        token: SessionToken,
        *,
        lease_id: str | None = None,
    ) -> BackendSession:
        scope = self._scope(trusted_context)
        handle = self._hash(token)
        if lease_id is not None:
            _require_identifier(lease_id, label="reset lease")
        with self._transaction() as db:
            sid, epoch, model, _ = self._session(db, scope, handle)
            if db.execute(
                "SELECT 1 FROM owned_snapshots WHERE handle_hash=? "
                "AND state!='deleted' LIMIT 1",
                (handle,),
            ).fetchone():
                raise MemoryConflict("delete all linked snapshots before reset")
            db.execute(
                "UPDATE owned_sessions SET state='resetting',reset_lease_id=? "
                "WHERE handle_hash=? AND scope_json=?",
                (lease_id, handle, scope),
            )
            return BackendSession(sid, epoch, model)

    def pending_reset(
        self, trusted_context: object, token: SessionToken
    ) -> tuple[BackendSession, str | None]:
        """Read the original lease for a pending reset after restart."""
        scope = self._scope(trusted_context)
        with self._transaction() as db:
            handle = self._hash(token)
            sid, epoch, model, state = self._session(db, scope, handle, ready=False)
            if state != "resetting" or model not in self._models:
                raise UncertainCommit("no pending authenticated reset")
            row = db.execute(
                "SELECT reset_lease_id FROM owned_sessions "
                "WHERE handle_hash=? AND scope_json=?",
                (handle, scope),
            ).fetchone()
            if row is None:
                raise AccessDenied("session is not authorized")
            return BackendSession(sid, epoch, model), row[0]

    def confirm_reset(
        self,
        trusted_context: object,
        token: SessionToken,
        *,
        provider_acknowledged: bool,
    ) -> None:
        scope = self._scope(trusted_context)
        handle = self._hash(token)
        with self._transaction() as db:
            *_, state = self._session(db, scope, handle, ready=False)
            if state != "resetting" or provider_acknowledged is not True:
                raise UncertainCommit("provider reset not verified")
            db.execute(
                "UPDATE owned_sessions SET state='deleted' "
                "WHERE handle_hash=? AND scope_json=?",
                (handle, scope),
            )
