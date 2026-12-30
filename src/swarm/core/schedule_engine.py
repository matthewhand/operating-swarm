"""In-process scheduler loop for Routines + Test schedules.

Lives with the Django process. A daemon thread ticks due interval / cron /
one-shot rows. Not a distributed scheduler — one process, one loop. Tests
call ``tick()`` directly and never start the thread.
"""

from __future__ import annotations

import logging
import os
import threading
from datetime import datetime
from typing import Any

logger = logging.getLogger(__name__)

ENV_DISABLE = "SWARM_DISABLE_SCHEDULE_ENGINE"
DEFAULT_INTERVAL_SECONDS = 30

_lock = threading.Lock()
_stop = threading.Event()
_thread: threading.Thread | None = None
_interval_seconds = DEFAULT_INTERVAL_SECONDS

# Summarisation must never starve the routine scheduler. One bounded daemon
# worker per process; DB compare-and-set prevents duplicate revisions across
# processes. A stalled worker holds the lock, preventing paid retry storms.
_idle_sweep_lock = threading.Lock()


def _spawn_idle_sweep(now=None):
    if not _idle_sweep_lock.acquire(blocking=False):
        return "already_running"

    def perform():
        try:
            from swarm.core.idle_compaction_runner import tick_idle_compaction
            tick_idle_compaction(now=now)
        except Exception:
            logger.exception("Idle compaction sweep failed")
        finally:
            _idle_sweep_lock.release()

    try:
        threading.Thread(target=perform, name="swarm-idle-compaction", daemon=True).start()
    except Exception:
        _idle_sweep_lock.release()
        raise
    return "scheduled"



def tick(now: datetime | None = None) -> dict[str, Any]:
    """Fire due routines and test schedules once. Safe to call from tests."""
    routines_fired: list[Any] = []
    schedules_fired: list[Any] = []
    try:
        from swarm.core.routines import tick_due_routines

        routines_fired = tick_due_routines(now)
    except Exception:
        logger.exception("Routine schedule tick failed")
    try:
        from swarm.core.test_schedules import tick_due_schedules

        schedules_fired = tick_due_schedules(now)
    except Exception:
        logger.exception("Test-schedule tick failed")
    try:
        from swarm.core.profile_routines import tick as tick_profile_routines

        tick_profile_routines(now)
    except Exception:
        logger.exception("Profile routine schedule tick failed.")
    # Idle LLM summarisation is deployment-gated and handles at most one
    # revision per sweep; ordinary schedule ticks never spend API tokens.
    idle_stats = None
    if (os.environ.get("SWARM_IDLE_COMPACTION_ENABLED") == "1"
            and not os.environ.get("SWARM_TEST_MODE")):
        idle_stats = _spawn_idle_sweep(now)
    # A receipt durable before a crash may have missed its idle callback.
    # Recovery only schedules exact, explicitly configured local-route work.
    if not os.environ.get("SWARM_TEST_MODE"):
        try:
            from swarm.core.background_idle_wake import tick_pending
            tick_pending()
        except Exception:
            logger.exception("Background completion wake sweep failed.")
    result = {
        "routines": len(routines_fired),
        "schedules": len(schedules_fired),
        "routine_rows": routines_fired,
        "schedule_rows": schedules_fired,
    }
    if idle_stats is not None:
        result["idle_compaction"] = idle_stats
    return result


def _loop() -> None:
    logger.info(
        "Schedule engine started (interval=%ss, single-process; no distributed claims).",
        _interval_seconds,
    )
    while not _stop.wait(_interval_seconds):
        try:
            tick()
        except Exception:
            logger.exception("Schedule engine tick crashed")
    logger.info("Schedule engine stopped.")


def start_loop(interval_seconds: int = DEFAULT_INTERVAL_SECONDS) -> bool:
    """Start the daemon ticker if this process is serving. Idempotent."""
    global _thread, _interval_seconds
    if os.environ.get(ENV_DISABLE) or os.environ.get("SWARM_TEST_MODE"):
        return False
    with _lock:
        if _thread is not None and _thread.is_alive():
            return False
        _interval_seconds = max(1, int(interval_seconds))
        _stop.clear()
        _thread = threading.Thread(target=_loop, name="swarm-schedule-engine", daemon=True)
        _thread.start()
        return True


def stop_loop() -> None:
    global _thread
    _stop.set()
    with _lock:
        thread = _thread
        _thread = None
    if thread is not None:
        thread.join(timeout=1.0)


def is_running() -> bool:
    return _thread is not None and _thread.is_alive()
