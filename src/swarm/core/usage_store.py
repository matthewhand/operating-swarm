"""Opt-in same-host quota journal. Never persist prompts, raw ACP payloads or credentials."""

from __future__ import annotations

import json
import math
import os
import sqlite3
import time
from contextlib import contextmanager
from dataclasses import asdict
from pathlib import Path
from uuid import uuid4

from swarm.core.provider_contract import PreflightRequest
from swarm.core.usage_guardrails import (
    ProviderQuotaLimit,
    SessionQuotaLimit,
    make_quota_preflight_hook,
)


class _Totals:
    """Read usage without materializing a worker's entire session history."""

    def __init__(self, db):
        self.db = db

    def _sum(self, clause, values):
        tokens, known, spend = self.db.execute(
            "SELECT coalesce(sum(tokens),0), count(*)=count(usd), coalesce(sum(usd),0) FROM meter WHERE "
            + clause,
            values,
        ).fetchone()
        return {"tokens": tokens, "spend_usd": round(spend, 6) if known else None}

    def provider_totals(self, provider_id, *, window_seconds, now=None):
        now = time.time() if now is None else now
        totals = self._sum(
            "provider=? AND ts>=?", (provider_id, now - max(window_seconds, 0))
        )
        return {
            **totals,
            "provider_id": provider_id,
            "spend_known": totals["spend_usd"] is not None,
        }

    def session_totals(self, session_id):
        totals = self._sum("session=?", (session_id,))
        used, capacity = self.db.execute(
            """SELECT
            (SELECT used FROM meter WHERE session=? AND used IS NOT NULL ORDER BY rowid DESC LIMIT 1),
            (SELECT capacity FROM meter WHERE session=? AND capacity IS NOT NULL ORDER BY rowid DESC LIMIT 1)""",
            (session_id, session_id),
        ).fetchone()
        pct = (
            100 * used / capacity
            if used is not None and capacity and capacity > 0
            else None
        )
        return {
            **totals,
            "session_id": session_id,
            "context_used": used,
            "context_limit": capacity,
            "context_percent": pct,
        }


class SharedUsageLedger:
    """One SQLite file per installation, opened afresh for each transaction."""

    def __init__(self, path):
        self.path = Path(path)
        if not self.path.is_absolute():
            raise ValueError("Shared usage requires an absolute file path.")

    @contextmanager
    def transaction(self, *, write=False):
        # The parent directory is provisioned by the operator.
        fd = os.open(
            self.path, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600
        )
        os.close(fd)
        db = sqlite3.connect(self.path, timeout=3, isolation_level=None)
        try:
            ready = db.execute(
                "SELECT 1 FROM sqlite_master WHERE name='policy'"
            ).fetchone()
            db.execute("BEGIN IMMEDIATE" if write or not ready else "BEGIN")
            if ready:
                yield db
                db.commit()
                return
            db.execute("""CREATE TABLE IF NOT EXISTS meter (
                receipt TEXT PRIMARY KEY, provider TEXT NOT NULL, session TEXT NOT NULL,
                ts REAL NOT NULL, tokens INTEGER NOT NULL, usd REAL, used INTEGER,
                capacity INTEGER, state TEXT NOT NULL, expires REAL)""")
            db.execute(
                "CREATE INDEX IF NOT EXISTS meter_provider ON meter(provider, ts)"
            )
            db.execute("CREATE INDEX IF NOT EXISTS meter_session ON meter(session)")
            db.execute(
                "CREATE INDEX IF NOT EXISTS meter_running ON meter(expires) WHERE state='running'"
            )
            db.execute(
                "CREATE TABLE IF NOT EXISTS policy (id INTEGER PRIMARY KEY, body TEXT NOT NULL)"
            )
            yield db
            db.commit()
        except BaseException:
            if db.in_transaction:
                db.rollback()
            raise
        finally:
            db.close()

    @staticmethod
    def _limits(db):
        row = db.execute("SELECT body FROM policy WHERE id=1").fetchone()
        if not row:
            return {}, None
        providers, session = json.loads(row[0])
        return (
            {key: ProviderQuotaLimit(**value) for key, value in providers.items()},
            SessionQuotaLimit(**session) if session is not None else None,
        )

    def limits(self):
        with self.transaction() as db:
            return self._limits(db)

    def configure(self, providers, session, update_session, replace):
        with self.transaction(write=True) as db:
            current, prior = ({}, None) if replace else self._limits(db)
            for key, rule in (providers or {}).items():
                if (
                    not isinstance(key, str)
                    or not key.strip()
                    or rule.unit not in {"percent", "tokens", "usd"}
                ):
                    raise ValueError("Invalid provider quota rule.")
                current[key.strip()] = rule
            if update_session or session is not None:
                prior = session
            body = json.dumps(
                [
                    {k: asdict(v) for k, v in current.items()},
                    asdict(prior) if prior else None,
                ],
                allow_nan=False,
            )
            db.execute("INSERT OR REPLACE INTO policy VALUES (1, ?)", (body,))
            return current, prior

    def record(self, event, *, now=None, receipt=None, hold=None):
        if event.estimated_usd is not None and (
            not math.isfinite(event.estimated_usd) or event.estimated_usd < 0
        ):
            raise ValueError("Invalid usage amount.")
        with self.transaction(write=True) as db:
            result = db.execute(
                """INSERT INTO meter VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reported', NULL)
                   ON CONFLICT(receipt) DO NOTHING""",
                (
                    "event:" + (receipt or uuid4().hex),
                    event.provider_id,
                    event.session_id,
                    time.time() if now is None else now,
                    event.total_tokens,
                    event.estimated_usd,
                    event.context_used,
                    event.context_limit,
                ),
            )
            if result.rowcount and hold and event.total_tokens:
                # The event and the replacement of the provisional debit must
                # commit together. A replay must never retire another hold.
                db.execute(
                    """UPDATE meter SET tokens=0, usd=0, state='delegated', expires=NULL
                       WHERE receipt=? AND provider=? AND session=? AND
                       (state='running' OR (state='uncertain' AND expires IS NOT NULL))""",
                    (hold, event.provider_id, event.session_id),
                )
            return result.rowcount == 1

    def provider_totals(self, provider_id, *, window_seconds=604800, now=None):
        with self.transaction() as db:
            return _Totals(db).provider_totals(
                provider_id, window_seconds=window_seconds, now=now
            )

    def session_totals(self, session_id):
        with self.transaction() as db:
            return _Totals(db).session_totals(session_id)

    def list_provider_ids(self):
        with self.transaction() as db:
            return [
                r[0]
                for r in db.execute(
                    "SELECT DISTINCT provider FROM meter WHERE provider!='' ORDER BY 1"
                )
            ]

    def list_session_ids(self):
        with self.transaction() as db:
            return [
                r[0]
                for r in db.execute(
                    "SELECT DISTINCT session FROM meter WHERE session!='' ORDER BY 1"
                )
            ]

    def reserve(self, job_id, provider, session, estimate, ttl):
        """Admit once using the same transaction for policy, totals and debit."""
        if not job_id or not provider or not session or estimate < 1 or ttl <= 0:
            raise ValueError("Invalid quota reservation.")
        with self.transaction(write=True) as db:
            now = time.time()
            # The worker may have sent the prompt before dying. Keep that
            # provisional debit and never replay an uncertain dispatch.
            db.execute(
                "UPDATE meter SET state='uncertain' WHERE state='running' AND expires<=?",
                (now,),
            )
            key = "job:" + job_id
            if db.execute("SELECT 1 FROM meter WHERE receipt=?", (key,)).fetchone():
                raise RuntimeError("Background job already accounted for.")
            providers, limit = self._limits(db)
            ledger = _Totals(db)
            hook = make_quota_preflight_hook(
                ledger, provider_limits=providers, session_limit=limit
            )
            decision = hook(
                PreflightRequest(
                    provider_id=provider,
                    kind="api",
                    operation="background_job",
                    session_id=session,
                    estimated_tokens=estimate,
                )
            )
            if not decision.allowed:
                raise RuntimeError(decision.reason)
            db.execute(
                "INSERT INTO meter VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, 'running', ?)",
                (key, provider, session, now, estimate, now + ttl),
            )

    def finish(self, job_id, *, tokens=None, unsent=False):
        """Replace a provisional debit once. Only confirmed unsent work costs zero."""
        if tokens is not None and (not isinstance(tokens, int) or tokens < 0):
            raise ValueError("Invalid settled token count.")
        with self.transaction(write=True) as db:
            key = "job:" + job_id
            if unsent:
                result = db.execute(
                    "DELETE FROM meter WHERE receipt=? AND state='running'", (key,)
                )
            else:
                result = db.execute(
                    """UPDATE meter SET tokens=coalesce(?, tokens), state=?, expires=NULL
                       WHERE receipt=? AND state='running'""",
                    (tokens, "estimated" if tokens is not None else "uncertain", key),
                )
            return result.rowcount == 1


def estimate_text(value):
    """Offline byte-based estimate. Neither tokenizers nor message text go to disk."""
    if not value:
        return 0
    raw = (
        value
        if isinstance(value, str)
        else json.dumps(value, ensure_ascii=False, default=str)
    )
    return (len(raw.encode("utf-8")) + 3) // 4


async def admit_or_release(admit, release):
    """Drain an in-flight commit before propagating caller cancellation.

    A rejected attempt owns nothing. Compensating it could remove a hold
    belonging to the original worker when two receipts collide.
    """
    import asyncio

    task = asyncio.create_task(asyncio.to_thread(admit))
    try:
        await asyncio.shield(task)
    except asyncio.CancelledError as cancelled:
        try:
            await task
        except Exception as failure:
            raise cancelled from failure
        await asyncio.shield(asyncio.to_thread(release))
        raise
