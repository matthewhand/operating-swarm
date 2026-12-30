"""Base session watch poller with bounded backoff and health reporting (#2451).

Provides a common foundation for CLI, Herdr, and external agent session watchers,
eliminating duplicate polling loops and memory leaks.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections import deque
from typing import Any

logger = logging.getLogger(__name__)


class BaseSessionWatchPoller:
    """Reusable bounded poller for session changes with backoff and cancellation (#2451)."""

    def __init__(
        self,
        *,
        interval_seconds: float = 2.0,
        max_interval_seconds: float = 30.0,
        backoff_factor: float = 1.5,
        max_queue_size: int = 50,
        clock: Any = time.time,
    ) -> None:
        self.interval_seconds = float(interval_seconds)
        self.max_interval_seconds = float(max_interval_seconds)
        self.backoff_factor = float(backoff_factor)
        self.max_queue_size = int(max_queue_size)
        self._clock = clock
        self._running: bool = False
        self._task: asyncio.Task[None] | None = None
        self._queues: dict[str, deque[dict[str, Any]]] = {}
        self.last_tick_at: float = 0.0
        self.consecutive_errors: int = 0

    def user_queue(self, user_key: str) -> deque[dict[str, Any]]:
        if user_key not in self._queues:
            self._queues[user_key] = deque(maxlen=self.max_queue_size)
        return self._queues[user_key]

    def current_delay(self) -> float:
        if self.consecutive_errors <= 0:
            return self.interval_seconds
        delay = self.interval_seconds * (self.backoff_factor ** min(self.consecutive_errors, 5))
        return min(delay, self.max_interval_seconds)

    async def poll_tick(self) -> None:
        """Subclasses implement one polling step."""
        raise NotImplementedError

    async def run_loop(self) -> None:
        self._running = True
        while self._running:
            self.last_tick_at = float(self._clock())
            try:
                await self.poll_tick()
                self.consecutive_errors = 0
            except asyncio.CancelledError:
                break
            except Exception as exc:
                self.consecutive_errors += 1
                logger.debug(
                    "Session watch poller tick failed (consecutive=%d): %s",
                    self.consecutive_errors,
                    exc,
                )
            try:
                await asyncio.sleep(self.current_delay())
            except asyncio.CancelledError:
                break
        self._running = False

    def stop(self) -> None:
        self._running = False
        if self._task and not self._task.done():
            self._task.cancel()
