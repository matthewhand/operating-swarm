"""Bounded storage-failure acceptance for the opt-in SQLite registry.

Uses disposable private files only. FULL is real statement-time SQLITE_FULL;
the COMMIT and ROLLBACK failures are separately identified injected controls.
"""
# Imported fixture deliberately keeps its pytest name.
# ruff: noqa: F811
import hashlib
import os
import sqlite3
import stat
from contextlib import closing

import pytest

from swarm.memory import durable_ownership as durable
from swarm.memory.contracts import AccessDenied, ProviderUnavailable
from tests.core.test_memory_durable_ownership import (  # noqa: F401
    backend,
    digest,
    registry,
)


class FailingCleanupConnection:
    def __init__(self, connection, *, primary=None):
        self.connection = connection
        self.primary = primary
        self.secondary = sqlite3.OperationalError("fixture-private rollback failure")
        self.rollback_reached = False
        self.closed = False

    @property
    def in_transaction(self):
        return self.connection.in_transaction

    def execute(self, sql, *args):
        if sql == "COMMIT" and self.primary is not None:
            raise self.primary
        if sql == "ROLLBACK":
            self.rollback_reached = True
            raise self.secondary
        return self.connection.execute(sql, *args)

    def close(self):
        try:
            self.connection.close()
        finally:
            self.closed = True


def assert_no_receipt(path, real_connect):
    with closing(real_connect(path)) as db, db:
        assert db.execute("SELECT count(*) FROM transaction_receipts").fetchone()[0] == 0
        assert db.execute("SELECT state FROM owned_sessions").fetchall() == [("ready",)]


def test_commit_error_survives_secondary_rollback_failure(registry, monkeypatch):
    connect, resolver, path = registry
    owner = resolver.grant()
    store = connect()
    token = store.register_session(owner, backend())
    primary = sqlite3.OperationalError("fixture-private primary COMMIT failure")
    real_connect = sqlite3.connect
    connections = []

    def wrapped(*args, **kwargs):
        proxy = FailingCleanupConnection(real_connect(*args, **kwargs), primary=primary)
        connections.append(proxy)
        return proxy

    with monkeypatch.context() as patch:
        patch.setattr(durable.sqlite3, "connect", wrapped)
        with pytest.raises(ProviderUnavailable, match="^durable ownership store unavailable$") as error:
            store.begin_commit(owner, token, "tx-commit-fault", digest())
        assert error.value.__cause__ is primary
        assert "fixture-private" not in str(error.value)
    assert len(connections) == 1
    assert connections[0].rollback_reached and connections[0].closed
    assert_no_receipt(path, real_connect)
    assert connect().get_session(owner, token) == backend()


def test_access_denial_survives_secondary_rollback_failure(registry, monkeypatch):
    connect, resolver, _ = registry
    owner, stranger = resolver.grant(), resolver.grant(principal="another-user")
    store = connect()
    token = store.register_session(owner, backend())
    real_connect = sqlite3.connect
    connections = []

    def wrapped(*args, **kwargs):
        proxy = FailingCleanupConnection(real_connect(*args, **kwargs))
        connections.append(proxy)
        return proxy

    with monkeypatch.context() as patch:
        patch.setattr(durable.sqlite3, "connect", wrapped)
        with pytest.raises(AccessDenied, match="^session is not authorized$"):
            store.get_session(stranger, token)
    assert len(connections) == 1
    assert connections[0].rollback_reached and connections[0].closed
    assert connect().get_session(owner, token) == backend()


def test_real_sqlite_full_rolls_back_intent_and_can_be_retried(registry, monkeypatch):
    connect, resolver, path = registry
    owner = resolver.grant()
    store = connect()
    token = store.register_session(owner, backend())
    real_connect = sqlite3.connect
    with closing(real_connect(path)) as db, db:
        db.execute("CREATE TABLE fixture_padding (content BLOB)")
        db.execute("""CREATE TRIGGER fixture_full BEFORE UPDATE OF state ON owned_sessions
                      WHEN NEW.state='uncertain' BEGIN
                      INSERT INTO fixture_padding VALUES(zeroblob(65536)); END""")
    limits = []

    def capped(*args, **kwargs):
        db = real_connect(*args, **kwargs)
        pages = db.execute("PRAGMA page_count").fetchone()[0]
        cap = pages + 1
        actual = db.execute(f"PRAGMA max_page_count={cap}").fetchone()[0]
        assert actual == cap
        limits.append((pages, cap))
        return db

    with monkeypatch.context() as patch:
        patch.setattr(durable.sqlite3, "connect", capped)
        with pytest.raises(ProviderUnavailable, match="^durable ownership store unavailable$") as error:
            store.begin_commit(owner, token, "tx-real-full", digest())
        cause = error.value.__cause__
        assert isinstance(cause, sqlite3.Error)
        assert cause.sqlite_errorcode & 255 == sqlite3.SQLITE_FULL
    assert len(limits) == 1
    assert_no_receipt(path, real_connect)
    with closing(real_connect(path)) as db, db:
        assert db.execute("SELECT count(*) FROM fixture_padding").fetchone()[0] == 0
        db.execute("PRAGMA max_page_count=32768")
        db.execute("DROP TRIGGER fixture_full")
    assert path.stat().st_size < 1024 * 1024
    assert connect().get_session(owner, token) == backend()
    assert connect().begin_commit(owner, token, "tx-real-full", digest()) == "started"


def test_corrupt_header_is_not_replaced_by_existing_or_fresh_registry(registry):
    connect, resolver, path = registry
    owner = resolver.grant()
    store = connect()
    token = store.register_session(owner, backend())
    before = path.stat()
    with path.open("r+b") as db:
        db.write(b"NotSQLiteHeader!")
        db.flush()
        os.fsync(db.fileno())
    corrupted = hashlib.sha256(path.read_bytes()).hexdigest()
    for operation in (lambda: store.get_session(owner, token), connect):
        with pytest.raises(ProviderUnavailable) as error:
            operation()
        assert isinstance(error.value.__cause__, sqlite3.DatabaseError)
        after = path.stat()
        assert (after.st_dev, after.st_ino, after.st_size) == (before.st_dev, before.st_ino, before.st_size)
        from swarm.tui.session_auth import is_private_to_owner

        assert is_private_to_owner(path)
        if os.name != "nt":
            assert stat.S_IMODE(after.st_mode) == 0o600
        assert hashlib.sha256(path.read_bytes()).hexdigest() == corrupted
