"""Atomic admission for a chat turn or a resolved roster on one installation."""

from __future__ import annotations

import asyncio
import hashlib
import json
from contextlib import asynccontextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from uuid import uuid4

from swarm.core.provider_contract import PreflightRequest
from swarm.core.usage_guardrails import make_quota_preflight_hook, shared_ledger
from swarm.core.usage_store import _Totals, admit_or_release, estimate_text


active_leg = ContextVar("active_usage_leg", default=None)


class DispatchRefused(Exception):
    """Safe to report to the operator before any leg starts."""


@dataclass
class Leg:
    provider: str
    kind: str
    prompt: int
    session: str
    hold: str = ""
    started: bool = False
    total: int | None = None

    def start(self, text):
        self.prompt = max(self.prompt, estimate_text(text))
        self.started = True
        active_leg.set(self)

    def complete(self, text):
        self.total = self.prompt + estimate_text(text)


def turn_receipt(user, conversation, submission):
    """A request key cannot alias a different owner or conversation."""
    if not isinstance(submission, str) or not 0 < len(submission) <= 160:
        submission = uuid4().hex
    identity = json.dumps([str(getattr(user, "pk", "")), str(conversation), submission])
    return hashlib.sha256(identity.encode()).hexdigest()


def previously_admitted(store, receipt):
    """Fast reconnect check. Atomic admission remains the authority on races."""
    with store.transaction() as db:
        return (
            db.execute(
                "SELECT 1 FROM meter WHERE receipt=?", (f"turn:{receipt}:0",)
            ).fetchone()
            is not None
        )


class Dispatch:
    def __init__(self, session, receipt, routes, message):
        self.store = shared_ledger()
        self.session = str(session or "")
        self.receipt = receipt or uuid4().hex
        self.legs = {}
        if self.store:
            for key, provider, kind in routes:
                if key in self.legs or not provider or not self.session:
                    raise DispatchRefused(
                        "Cannot verify conversation or member identity for usage accounting."
                    )
                self.legs[key] = Leg(
                    provider, kind, max(1, estimate_text(message)), self.session
                )

    def _admit(self):
        import time

        with self.store.transaction(write=True) as db:
            now = time.time()
            providers, limit = self.store._limits(db)
            check = make_quota_preflight_hook(
                _Totals(db), provider_limits=providers, session_limit=limit
            )
            count = len(self.legs)
            for index, leg in enumerate(self.legs.values()):
                key = f"turn:{self.receipt}:{index}"
                leg.hold = key
                if db.execute("SELECT 1 FROM meter WHERE receipt=?", (key,)).fetchone():
                    raise DispatchRefused(
                        "This send was already admitted. Check the conversation before retrying."
                    )
                decision = check(
                    PreflightRequest(
                        provider_id=leg.provider,
                        kind=leg.kind,
                        session_id=self.session,
                        operation="team_fanout" if count > 1 else "chat_turn",
                        fanout_count=count,
                        estimated_tokens=leg.prompt,
                    )
                )
                if not decision.allowed:
                    raise DispatchRefused(decision.reason)
                # All inserts share a transaction. The next leg sees the
                # previous hold even when two seats use the same provider.
                db.execute(
                    "INSERT INTO meter VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, 'running', ?)",
                    (key, leg.provider, self.session, now, leg.prompt, now + 3600),
                )

    def _settle(self):
        with self.store.transaction(write=True) as db:
            for index, leg in enumerate(self.legs.values()):
                key = f"turn:{self.receipt}:{index}"
                if (
                    not leg.started
                    and index == 0
                    and any(item.started for item in self.legs.values())
                ):
                    # A partial cancellation must still fence replays of the batch.
                    db.execute(
                        "UPDATE meter SET tokens=0, usd=0, state='cancelled', expires=NULL WHERE receipt=? AND state='running'",
                        (key,),
                    )
                    continue
                if not leg.started:
                    db.execute(
                        "DELETE FROM meter WHERE receipt=? AND state='running'", (key,)
                    )
                    continue
                # A matching provider report has already replaced its hold.
                # A long-running prompt may finish after a worker expiry scan.
                db.execute(
                    """UPDATE meter SET tokens=?, state=?, expires=NULL
                       WHERE receipt=? AND (state='running' OR
                       (state='uncertain' AND expires IS NOT NULL))""",
                    (
                        leg.total if leg.total is not None else leg.prompt,
                        "estimated" if leg.total is not None else "uncertain",
                        key,
                    ),
                )

    @asynccontextmanager
    async def admitted(self):
        if not self.store:
            yield self.legs
            return
        await admit_or_release(self._admit, self._settle)
        token = active_leg.set(None)
        try:
            yield self.legs
        finally:
            active_leg.reset(token)
            await asyncio.shield(asyncio.to_thread(self._settle))
