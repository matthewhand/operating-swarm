"""Durable background delegation — a consult outlives the turn that asked.

A delegated consult used to run on a ``ThreadPoolExecutor`` created *inside*
the tool call, with ``fut.result(timeout=8.0)`` on the event-loop thread. Two
things went wrong at once, and only one of them was loud:

1. Past 8 seconds the tool returned the string
   ``"Error consulting <name>: timed out after 8s"`` into the parent's
   context. The parent could not tell a slow child from a dead one.
2. The ``with`` block then tore the pool down mid-flight, so a child that was
   still genuinely working was killed — and nothing about it was persisted.
   Not a record, not a handle, nothing inspectable afterwards. Silent work
   loss: the expensive part had already been paid for and the answer was
   thrown away.

What lives here instead:

* **A durable record with a stable handle.** One delegation is one JSON file
  under ``$SWARM_DELEGATIONS_DIR`` (or an XDG default), written
  temp-then-rename so a reader never sees a half-written record. The handle
  charset is restricted, so a caller-supplied id cannot traverse out of the
  store directory.
* **Per-leg liveness, unchanged.** Status travels the existing
  :class:`~swarm.core.team_roster_executor.FanOutEvent` protocol —
  ``queued → running → done|error|cancelled`` — with the handle as the
  ``leg_id``, and the transitions are *kept on the record* rather than only
  streamed. Nothing here is coarser than a fire-and-forget placeholder.
* **Cancellation that cancels.** :class:`FanOutCancel` stops one leg.
  :meth:`DelegationRegistry.cancel_parent` propagates a parent interrupt to
  that parent's outstanding legs instead of orphaning them. A leg cancelled
  before it starts never runs its work at all.
* **Past the inline wait the parent gets the handle, not an error string.**
  The child keeps running; :meth:`DelegationRegistry.resolve` reads the
  result whenever it lands — in this turn, a later turn, or after a worker
  restart.

Two numbers are policy rather than implementation, so they are named
configuration with a stated default and a resolution order an operator can
see: :func:`max_background_children` and :func:`resume_attempts`. They are
not constants buried in a call site.
"""

from __future__ import annotations

import contextlib
import json
import logging
import os
import re
import tempfile
import threading
import time
import uuid
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from swarm.core.team_roster_executor import FanOutCancel, FanOutEvent

logger = logging.getLogger(__name__)

#: Handles we mint look like ``dleg_<hex>``. The same restricted-charset
#: discipline as the responses store: a caller-supplied id must never be able
#: to traverse out of the store directory.
_HANDLE_RE = re.compile(r"^dleg_[A-Za-z0-9]{8,64}$")

ENV_DELEGATIONS_DIR = "SWARM_DELEGATIONS_DIR"
ENV_MAX_CHILDREN = "SWARM_DELEGATION_MAX_CHILDREN"
ENV_RESUME_ATTEMPTS = "SWARM_DELEGATION_RESUME_ATTEMPTS"
ENV_INLINE_WAIT_S = "SWARM_DELEGATION_INLINE_WAIT_S"
ENV_MAX_AGE_DAYS = "SWARM_DELEGATIONS_MAX_AGE_DAYS"

#: How many background children one parent may have *running* at once.
#:
#: A security decision, surfaced for the operator rather than buried here.
#: A delegated consult is a whole model session, and a parent turn can call
#: ``consult_*`` as many times as it likes, so an unbounded fan-out from one
#: unattended turn is unbounded spend.
#:
#: The default is **2**. It is the smallest cap that still lets the common
#: shape work — two specialists consulted side by side — while bounding the
#: worst case at two concurrent child sessions per parent. ``1`` would
#: serialise the fan-out, which reintroduces the stall the old
#: ``fut.result(timeout=...)`` caused at a different layer: the Nth leg would
#: not even *start* until the N-1th finished, so a four-consult turn pays the
#: sum of four slow children instead of the max. Anything above ``2`` buys
#: nothing for the shipped four-persona router and adds another concurrent
#: session the operator did not ask for.
#:
#: The cap bounds *concurrency*, not admission, and that distinction is the
#: whole design. A leg over the cap is a durable record in ``queued`` state
#: that the operator can see and cancel — never a refusal, because a refusal
#: would recreate the exact silent-loss defect this module exists to remove.
DEFAULT_MAX_CHILDREN = 2

#: How many times an outstanding leg is re-queued after a worker restart.
#:
#: A cap, not a loop. Re-running is the right default because a delegation is
#: a consult: the durable record carries everything needed to re-issue it, and
#: re-running loses nothing the parent was relying on. But an unbounded re-run
#: is a spend amplifier — a leg that fails deterministically would be
#: re-queued on every boot, forever.
#:
#: The default is **1**: one re-queue, which covers the case this exists for
#: (a worker restarted mid-flight, which is transient). A *second* failure is
#: not a flake, so the leg settles to ``error`` with its handle intact and an
#: operator can inspect it and re-issue deliberately. The attempt counter is
#: persisted, so the ceiling also holds across a further restart.
DEFAULT_RESUME_ATTEMPTS = 1

#: Seconds a consult call waits for an answer before handing back the handle.
#: Bounded, because the call runs on the event-loop thread and
#: ``wait_for`` cannot cancel a blocking call. What changed is the
#: consequence of reaching the deadline: the child keeps running and the
#: parent gets the handle — not an error string, and not a kill.
DEFAULT_INLINE_WAIT_S = 8.0

#: Statuses that need no further work. A settled leg is never re-queued and
#: never waited on again.
TERMINAL_STATUSES = frozenset({"done", "error", "cancelled"})

_POLL_S = 0.02
#: Cap on how long a ``resolve`` wait blocks before returning a still-running
#: leg. Bounds a poll loop that would otherwise never notice its deadline.
_MAX_RESOLVE_WAIT_S = 3600.0
#: Cap on settled legs kept in memory. The store holds the record, so
#: dropping the copy costs nothing but bounds a process that delegates all day.
_LIVE_CACHE_MAX = 256


def _positive(raw: Any, default: float) -> float:
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return default
    return value if value > 0 else default


def setting_number(env: str, config: dict[str, Any] | None, key: str, default: float) -> float:
    """Resolve one number: environment, then ``swarm_config.json``, then default.

    Same order as :func:`swarm.core.agent_run_timeout.agent_run_timeout`, so an
    operator already knows where to look.

    Public because another module's named configuration has to resolve by the
    same order. Two resolution orders that can disagree are worse than one, and
    a private helper would have meant growing a second copy of it.
    """
    raw = str(os.environ.get(env, "") or "").strip()
    if not raw and isinstance(config, dict):
        settings = config.get("settings")
        if isinstance(settings, dict):
            raw = str(settings.get(key) or "").strip()
    return _positive(raw, default)


def _setting(env: str, config: dict[str, Any] | None, key: str, default: float) -> float:
    """Alias kept so this module's own call sites read unchanged."""
    return setting_number(env, config, key, default)


def max_background_children(config: dict[str, Any] | None = None) -> int:
    """Concurrent background children allowed per parent. Named configuration."""
    return int(
        _setting(
            ENV_MAX_CHILDREN, config, "background_delegation_max_children", DEFAULT_MAX_CHILDREN
        )
    )


def resume_attempts(config: dict[str, Any] | None = None) -> int:
    """Times a restarted worker's outstanding leg is re-queued. Named configuration."""
    return int(
        _setting(
            ENV_RESUME_ATTEMPTS,
            config,
            "background_delegation_resume_attempts",
            DEFAULT_RESUME_ATTEMPTS,
        )
    )


def inline_wait_s(config: dict[str, Any] | None = None) -> float:
    """Seconds a consult call waits before returning the handle instead of a result."""
    return _setting(
        ENV_INLINE_WAIT_S, config, "background_delegation_inline_wait_s", DEFAULT_INLINE_WAIT_S
    )


def max_age_days() -> float:
    """Days a settled record is kept before :meth:`DelegationStore.prune` drops it."""
    raw = str(os.environ.get(ENV_MAX_AGE_DAYS, "") or "").strip()
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return 7.0
    return value if value >= 0 else 7.0


def new_handle() -> str:
    return f"dleg_{uuid.uuid4().hex[:16]}"


def _store_dir() -> Path:
    env = os.environ.get(ENV_DELEGATIONS_DIR)
    if env:
        return Path(env)
    base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(base) / "swarm" / "delegations"


@dataclass
class DelegationLeg:
    """One delegated consult: the durable record behind a handle."""

    handle: str
    parent: str = ""
    agent_id: str = ""
    label: str = ""
    query: str = ""
    status: str = "queued"
    result: str = ""
    error: str = ""
    created_at: float = 0.0
    started_at: float = 0.0
    ended_at: float = 0.0
    attempts: int = 1
    events: list[FanOutEvent] = field(default_factory=list)
    coordination: dict = field(default_factory=dict)

    def as_dict(self) -> dict[str, Any]:
        return {
            "handle": self.handle,
            "parent": self.parent,
            "agent_id": self.agent_id,
            "label": self.label,
            "query": self.query,
            "status": self.status,
            "result": self.result,
            "error": self.error,
            "created_at": self.created_at,
            "started_at": self.started_at,
            "ended_at": self.ended_at,
            "attempts": self.attempts,
            **({"coordination": dict(self.coordination)} if self.coordination else {}),
            "events": [
                {
                    "leg_id": e.leg_id,
                    "status": e.status,
                    "label": e.label,
                    "kind": e.kind,
                    "open_id": e.open_id,
                }
                for e in self.events
            ],
        }

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> DelegationLeg:
        events: list[FanOutEvent] = []
        for entry in raw.get("events") or []:
            if not isinstance(entry, dict):
                continue
            events.append(
                FanOutEvent(
                    leg_id=str(entry.get("leg_id") or ""),
                    status=str(entry.get("status") or ""),
                    label=str(entry.get("label") or ""),
                    kind=str(entry.get("kind") or ""),
                    open_id=str(entry.get("open_id") or ""),
                )
            )
        return cls(
            handle=str(raw.get("handle") or ""),
            parent=str(raw.get("parent") or ""),
            agent_id=str(raw.get("agent_id") or ""),
            label=str(raw.get("label") or ""),
            query=str(raw.get("query") or ""),
            status=str(raw.get("status") or "queued"),
            result=str(raw.get("result") or ""),
            error=str(raw.get("error") or ""),
            created_at=float(raw.get("created_at") or 0.0),
            started_at=float(raw.get("started_at") or 0.0),
            ended_at=float(raw.get("ended_at") or 0.0),
            attempts=int(raw.get("attempts") or 1),
            coordination=dict(raw["coordination"]) if isinstance(raw.get("coordination"), dict) else {},
            events=events,
        )

    @property
    def terminal(self) -> bool:
        return self.status in TERMINAL_STATUSES

    def liveness(self) -> list[str]:
        """The ``queued -> running -> done`` trail, in order."""
        return [e.status for e in self.events]


class DelegationStore:
    """One JSON file per handle, written temp-then-rename.

    The store is the source of truth across turns *and* across a worker
    restart, which is the whole reason the record exists. The registry's
    in-memory copies are a freshness fast path, never the record.
    """

    def __init__(self, base_dir: Path | None = None) -> None:
        self._dir = base_dir or _store_dir()

    @property
    def base_dir(self) -> Path:
        return self._dir

    def path_for(self, handle: str) -> Path | None:
        if not _HANDLE_RE.match(str(handle or "")):
            return None
        return self._dir / f"{handle}.json"

    def save(self, leg: DelegationLeg) -> bool:
        path = self.path_for(leg.handle)
        if path is None:
            return False
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp = tempfile.mkstemp(dir=str(path.parent), suffix=".tmp")
            try:
                with os.fdopen(fd, "w") as stream:
                    json.dump(leg.as_dict(), stream, default=str)
                os.replace(tmp, path)
            except Exception:
                with contextlib.suppress(OSError):
                    os.unlink(tmp)
                raise
        except OSError:
            logger.warning("Delegation %s could not be persisted", leg.handle, exc_info=True)
            return False
        return True

    def load(self, handle: str) -> DelegationLeg | None:
        path = self.path_for(handle)
        if path is None or not path.is_file():
            return None
        try:
            with open(path) as stream:
                raw = json.load(stream)
        except (OSError, json.JSONDecodeError):
            return None
        if not isinstance(raw, dict):
            return None
        return DelegationLeg.from_dict(raw)

    def iter_all(self) -> Iterator[DelegationLeg]:
        if not self._dir.is_dir():
            return
        for path in sorted(self._dir.glob("dleg_*.json")):
            leg = self.load(path.stem)
            if leg is not None:
                yield leg

    def prune(self, days: float) -> int:
        """Drop settled records older than *days*. Never prunes a live leg.

        A durable store that only grows is a slow leak, and a settled record
        is fully described by the file, so dropping it loses nothing an
        operator could still act on.
        """
        if days <= 0 or not self._dir.is_dir():
            return 0
        cutoff = time.time() - days * 86400.0
        removed = 0
        for leg in list(self.iter_all()):
            if not leg.terminal or leg.ended_at <= 0 or leg.ended_at > cutoff:
                continue
            path = self.path_for(leg.handle)
            if path is None:
                continue
            with contextlib.suppress(OSError):
                path.unlink()
                removed += 1
        return removed


#: A leg's work: a blocking call returning the child's text. Invoked with the
#: turn long gone, which is the point.
Work = Callable[[], str]
#: Rebuilds a leg's work from its durable fields, or ``None`` when the target
#: seat is not available in this process. This is what makes a re-run after a
#: restart possible at all: the closure from the previous process is gone, the
#: record is not.
Resolver = Callable[[DelegationLeg], "Work | None"]


class DelegationRegistry:
    """Process-wide registry of background delegations.

    Deliberately *not* owned by a turn. The old pool was created inside the
    tool call and destroyed with it, which is precisely why a child could not
    outlive the turn that asked for it.
    """

    def __init__(
        self,
        *,
        store: DelegationStore | None = None,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self._store = store or DelegationStore()
        self._clock = clock or time.time
        self._lock = threading.RLock()
        self._cancel = FanOutCancel()
        self._live: dict[str, DelegationLeg] = {}
        self._stops: dict[str, threading.Event] = {}
        self._waiting: list[tuple[str, Work]] = []
        self._inflight: dict[str, int] = {}
        self._config: dict[str, Any] | None = None
        self._resolvers: list[Resolver] = []
        self._recovered = False

    # -- configuration ---------------------------------------------------

    def configure(self, config: dict[str, Any] | None) -> None:
        """Attach the blueprint config the caps resolve against."""
        self._config = config

    def register_resolver(self, resolver: Resolver) -> None:
        """Register how to re-issue a leg from its durable fields after a restart.

        Registrations **accumulate** rather than replace, because the registry
        is process-wide while its resolvers are per call site: the agent
        router's own persona seats and a designer swarm's specialists are
        different kinds of leg, rebuilt by different functions, and both live
        on this one singleton. Last-writer-wins would mean whichever blueprint
        path ran last silently disabled the other's resume path, turning every
        outstanding leg of the other kind into an unrecoverable
        "cannot re-issue" at exactly the moment a restart makes it matter.

        Each resolver returns ``None`` for legs it does not own, and the first
        non-``None`` answer wins — see :meth:`_reissue`.
        """
        with self._lock:
            # Idempotent by identity: the same call site registers on every
            # turn, and recovery must not multiply the candidates.
            if resolver not in self._resolvers:
                self._resolvers.append(resolver)

    @property
    def store(self) -> DelegationStore:
        return self._store

    # -- submit / resolve ------------------------------------------------

    def submit(
        self,
        *,
        parent: str,
        agent_id: str,
        label: str,
        query: str,
        work: Work,
    ) -> str:
        """Start a delegated consult in the background and return its handle.

        Returns as soon as the record is durable. The child runs on its own
        thread and is not waited on here; the caller may wait, bounded, via
        :meth:`resolve`.
        """
        self._maybe_recover()
        handle = new_handle()
        leg = DelegationLeg(
            handle=handle,
            parent=str(parent or ""),
            agent_id=str(agent_id or ""),
            label=str(label or agent_id or ""),
            query=str(query or ""),
            status="queued",
            created_at=self._clock(),
        )
        from swarm.core.coordination import submission

        leg.coordination = submission(leg.agent_id, leg.created_at)
        leg.events.append(self._event(leg, "queued"))
        with self._lock:
            self._live[handle] = leg
            stop = threading.Event()
            self._stops[handle] = stop
            # Track and bind the stop event *before* the record is visible, so
            # a cancel arriving in the same instant is never dropped.
            self._cancel.track(handle)
            self._cancel.bind_stop(handle, stop)
            self._persist(leg)
        if self._cancel.is_requested(handle):
            # Cancelled in the window between persisting and enqueuing.
            self._settle(handle, "cancelled", error="cancelled before it started")
            return handle
        with self._lock:
            self._waiting.append((handle, work))
            self._admit()
        return handle

    def resolve(self, handle: str, *, wait: float = 0.0) -> DelegationLeg | None:
        """Read a leg by handle, optionally waiting up to *wait* seconds.

        Returns whatever is true at the deadline — including a still-``running``
        leg. A caller that reaches its deadline gets the record, so it can hand
        the parent the handle rather than an error string.
        """
        budget = min(max(0.0, float(wait)), _MAX_RESOLVE_WAIT_S)
        deadline = time.monotonic() + budget
        while True:
            leg = self._peek(handle)
            if leg is None or leg.terminal or time.monotonic() >= deadline:
                return leg
            time.sleep(_POLL_S)

    def cancel(self, handle: str) -> bool:
        """Stop one leg. True when this call actually stopped a live leg.

        A leg cancelled before it starts never runs its work; a leg cancelled
        while running discards its result, because a cancelled leg does not
        deliver. Either way the leg reaches a terminal state rather than
        lingering as a permanent ``running`` record.
        """
        key = str(handle or "").strip()
        with self._lock:
            leg = self._live.get(key) or self._store.load(key)
            if leg is None or leg.terminal:
                return False
            self._cancel.track(key)
            self._cancel.cancel(key)
            # Leaving the admission queue is what makes "cancelled before it
            # started" mean it: the work callable is never invoked at all.
            self._waiting = [entry for entry in self._waiting if entry[0] != key]
        self._settle(key, "cancelled", error="cancelled")
        return True

    def cancel_parent(self, parent: str) -> int:
        """Propagate a parent interrupt to that parent's outstanding legs.

        Never orphans one. A settled leg is left alone, so this is safe to call
        from a turn's interrupt path whether or not anything is still running.
        """
        wanted = str(parent or "")
        with self._lock:
            handles = [
                leg.handle
                for leg in list(self._live.values())
                if leg.parent == wanted and not leg.terminal
            ]
        for leg in self._store.iter_all():
            if leg.parent == wanted and not leg.terminal and leg.handle not in handles:
                handles.append(leg.handle)
        stopped = 0
        for handle in handles:
            if self.cancel(handle):
                stopped += 1
        return stopped

    def active(self, parent: str = "") -> list[DelegationLeg]:
        """Outstanding legs, newest first. Optional ``parent`` filter."""
        wanted = str(parent or "")
        with self._lock:
            legs = [leg for leg in self._live.values() if not leg.terminal]
        if wanted:
            legs = [leg for leg in legs if leg.parent == wanted]
        legs.sort(key=lambda leg: leg.created_at, reverse=True)
        return [self._as_readonly(leg) for leg in legs]

    # -- restart ---------------------------------------------------------

    def _reissue(self, leg: DelegationLeg) -> "Work | None":
        """Ask each registered resolver in turn; the first owner wins.

        A resolver that does not recognise the leg returns ``None`` and the
        next one is asked, so two call sites can share this registry without
        either knowing the other exists. A resolver that raises is treated as
        a non-answer rather than allowed to abort recovery for every other
        leg — one broken call site must not make the rest unresumable.
        """
        for resolver in list(self._resolvers):
            try:
                work = resolver(leg)
            except Exception:  # noqa: BLE001 — one call site must not block the rest
                logger.warning(
                    "Delegation resolver %s failed to handle %s",
                    getattr(resolver, "__qualname__", resolver),
                    leg.handle,
                    exc_info=True,
                )
                continue
            if work is not None:
                return work
        return None

    def _maybe_recover(self) -> None:
        """Run :meth:`recover` at most once per registry."""
        with self._lock:
            if self._recovered:
                return
            self._recovered = True
        self.recover()

    def recover(self) -> int:
        """Re-queue whatever a previous worker left in flight. Returns how many.

        Bounded by :func:`resume_attempts`. A leg that has already used its
        attempts settles to ``error`` with its handle intact rather than
        looping, and a leg whose target seat is not present in this process
        settles honestly instead of pretending to run.

        Safe to call at startup, and safe to call more than once: the
        attempt counter is persisted, so the ceiling holds however often it
        runs and however many restarts follow.
        """
        outstanding = [leg for leg in self._store.iter_all() if not leg.terminal]
        if not outstanding:
            self._store.prune(max_age_days())
            return 0
        cap = resume_attempts(self._config)
        resumed = 0
        for leg in outstanding:
            # A handed-off consult belongs to the new owner, even on restart.
            if leg.coordination.get("state") == "handed_off":
                self._settle(leg.handle, "cancelled", error="Consult handed off")
                continue
            if leg.attempts > cap:
                self._settle(
                    leg.handle,
                    "error",
                    error=(
                        f"not resumed: {leg.attempts} attempt(s) already used, "
                        f"ceiling is {cap}"
                    ),
                )
                continue
            work = self._reissue(leg)
            if work is None:
                self._settle(
                    leg.handle,
                    "error",
                    error=(
                        "not resumed: this process cannot re-issue "
                        f"{leg.agent_id or 'the target agent'}"
                    ),
                )
                continue
            retry = DelegationLeg.from_dict(leg.as_dict())
            retry.attempts = leg.attempts + 1
            retry.status = "queued"
            if retry.coordination:
                retry.coordination.update(state="idle", at=self._clock(), reason="")
            retry.started_at = 0.0
            retry.ended_at = 0.0
            retry.result = ""
            retry.error = ""
            retry.events.append(self._event(retry, "queued"))
            with self._lock:
                self._live[retry.handle] = retry
                stop = threading.Event()
                self._stops[retry.handle] = stop
                self._cancel.track(retry.handle)
                self._cancel.bind_stop(retry.handle, stop)
                self._persist(retry)
                self._waiting.append((retry.handle, work))
                self._admit()
            resumed += 1
        self._store.prune(max_age_days())
        logger.info(
            "Restart recovery: %d outstanding delegation leg(s), %d re-queued "
            "(resume ceiling %d)",
            len(outstanding),
            resumed,
            cap,
        )
        return resumed

    # -- internals -------------------------------------------------------

    def _admit(self) -> None:
        """Start queued legs while their parent is under the concurrency cap.

        Takes the lock itself rather than trusting the caller. Two children
        finishing at the same moment both reach this from their ``finally``,
        and an unsynchronised check-then-increment on the per-parent counter
        would let the cap be exceeded by exactly the case it exists for.

        A leg over the cap stays in ``_waiting`` — a durable ``queued`` record,
        not a refusal.
        """
        with self._lock:
            cap = max_background_children(self._config)
            deferred: list[tuple[str, Work]] = []
            for handle, work in self._waiting:
                leg = self._live.get(handle)
                if leg is None or leg.terminal or self._cancel.is_requested(handle):
                    continue
                parent = leg.parent
                if self._inflight.get(parent, 0) >= cap:
                    deferred.append((handle, work))
                    continue
                self._inflight[parent] = self._inflight.get(parent, 0) + 1
                self._start(handle, work)
            self._waiting = deferred

    def _start(self, handle: str, work: Work) -> None:
        with self._lock:
            leg = self._live.get(handle)
            if leg is None:
                return
            leg.status = "running"
            leg.started_at = self._clock()
            if leg.coordination and leg.coordination.get("state") != "handed_off":
                leg.coordination.update(state="working", at=leg.started_at, reason="")
            leg.events.append(self._event(leg, "running"))
            self._persist(leg)
            stop = self._stops.get(handle)
            if stop is None:
                stop = threading.Event()
                self._stops[handle] = stop
        threading.Thread(
            target=self._run, args=(handle, work, stop), name=f"delegation:{handle}", daemon=True
        ).start()

    def _run(self, handle: str, work: Work, stop: threading.Event) -> None:
        try:
            if stop.is_set():
                # Cancelled between admission and the first line of work.
                self._settle(handle, "cancelled", error="cancelled before it started")
                return
            from swarm.core.coordination import reporting

            def update(state, title, reason):
                with self._lock:
                    leg = self._live.get(handle)
                    if not leg or leg.terminal or not leg.coordination or leg.coordination.get("state") == "handed_off":
                        return
                    leg.coordination.update(state=state, at=self._clock(), reason=reason)
                    if title:
                        leg.coordination["title"] = title
                    self._persist(leg)

            with reporting(update):
                out = work()
        except Exception as exc:  # noqa: BLE001 — one child must never kill the worker
            logger.warning("Delegation %s failed", handle, exc_info=True)
            self._settle(handle, "error", error=str(exc) or type(exc).__name__)
        else:
            if stop.is_set():
                # Work finished, but the leg was cancelled while it ran. The
                # result is discarded: a cancelled leg does not deliver.
                self._settle(handle, "cancelled", error="cancelled")
            else:
                self._settle(handle, "done", result=str(out))
        finally:
            with self._lock:
                leg = self._live.get(handle)
                parent = leg.parent if leg is not None else ""
                left = self._inflight.get(parent, 0) - 1
                if left > 0:
                    self._inflight[parent] = left
                else:
                    self._inflight.pop(parent, None)
            # The slot freed either way — a crashed or cancelled child must not
            # hold its parent's concurrency slot hostage.
            self._admit()

    def _settle(self, handle: str, status: str, *, result: str = "", error: str = "") -> None:
        """Move a leg to a terminal state, exactly once, and persist it."""
        with self._lock:
            leg = self._live.get(handle) or self._store.load(handle)
            if leg is None or leg.terminal:
                return
            leg.status = status
            leg.result = result
            leg.error = error
            leg.ended_at = self._clock()
            leg.events.append(self._event(leg, status))
            self._live[handle] = leg
            self._persist(leg)
            # The record is durable now, so the per-leg cancel bookkeeping and
            # the in-memory copy are both redundant. Releasing them is what
            # keeps a registry that runs for days from growing without bound;
            # ``_peek`` falls back to the store, so a handle still resolves.
            self._cancel.forget(handle)
            self._stops.pop(handle, None)
            self._evict_settled()

    def _evict_settled(self) -> None:
        """Drop the oldest settled in-memory legs once the cache is over cap.

        Caller holds the lock. Only settled legs go: an outstanding leg's copy
        is what ``active()`` and the cap accounting read.
        """
        excess = len(self._live) - _LIVE_CACHE_MAX
        if excess <= 0:
            return
        settled = sorted(
            (leg for leg in self._live.values() if leg.terminal),
            key=lambda leg: leg.ended_at,
        )
        for leg in settled[:excess]:
            self._live.pop(leg.handle, None)

    def _persist(self, leg: DelegationLeg) -> None:
        if self._store.save(leg) and leg.coordination:
            from swarm.core.coordination import index_record

            index_record(self._store, leg)

    def _peek(self, handle: str) -> DelegationLeg | None:
        key = str(handle or "").strip()
        if not _HANDLE_RE.match(key):
            return None
        with self._lock:
            leg = self._live.get(key)
            if leg is not None:
                return self._as_readonly(leg)
        return self._store.load(key)

    @staticmethod
    def _as_readonly(leg: DelegationLeg) -> DelegationLeg:
        return DelegationLeg.from_dict(leg.as_dict())

    @staticmethod
    def _event(leg: DelegationLeg, status: str) -> FanOutEvent:
        return FanOutEvent(
            leg_id=leg.handle,
            status=status,
            label=leg.label,
            kind="delegation",
            open_id=leg.agent_id,
        )


_registry: DelegationRegistry | None = None
_registry_lock = threading.Lock()


def delegations() -> DelegationRegistry:
    """The process-wide registry. One per process, like the mailbox queue.

    Process-level on purpose: it is what lets a consult outlive the turn, and
    ``concurrency.py`` already pins a single worker so this accounting is
    consistent with the other process-local registries.
    """
    global _registry
    with _registry_lock:
        if _registry is None:
            _registry = DelegationRegistry()
        return _registry


def _reset_registry() -> None:
    """Drop the singleton so the next :func:`delegations` reads a fresh store.

    Test seam: this is how a "worker restart" is simulated in-process.
    """
    global _registry
    with _registry_lock:
        _registry = None


__all__ = [
    "DEFAULT_INLINE_WAIT_S",
    "DEFAULT_MAX_CHILDREN",
    "DEFAULT_RESUME_ATTEMPTS",
    "DelegationLeg",
    "DelegationRegistry",
    "DelegationStore",
    "TERMINAL_STATUSES",
    "delegations",
    "inline_wait_s",
    "max_age_days",
    "max_background_children",
    "new_handle",
    "resume_attempts",
    "setting_number",
]
