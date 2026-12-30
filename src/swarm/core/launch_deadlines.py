"""Opt-in bounded subprocess lifecycle for oswarm launch.

The no-timeout-flags CLI path retains its original unbounded subprocess.run
calls. Bounded stages drain both pipes; raw child output is never echoed unless
the operator explicitly enables it. This is not an OS filesystem sandbox.
"""
from __future__ import annotations

import contextlib
import os
import signal
import subprocess
import threading
import time
from dataclasses import dataclass

from swarm.core.proc import group_id, kill_tree, on_windows, signal_group, spawn_kwargs

OUTPUT_LIMIT = 256 * 1024
CLEANUP_GRACE = 0.25
CLEANUP_WAIT = 1.5


class LaunchContainmentError(RuntimeError):
    """The bounded worker's process-tree ownership could not be established."""


@dataclass(frozen=True)
class BoundedResult:
    returncode: int | None
    stdout: str
    stderr: str
    timed_out: bool = False
    cleanup_confirmed: bool = True
    truncated: bool = False


def _stop_tree(process, threads, job) -> bool:
    """Best effort process-tree termination and bounded pipe reaping."""
    confirmed = True
    if on_windows():
        if job is not None:
            try:
                job.close()  # Kill-on-close reaches descendants of exited parents.
            except OSError:
                confirmed = False
        else:
            # Only a fallback for attach failure; do not claim tree ownership.
            try:
                kill_tree(process.pid)
            except OSError:
                confirmed = False
    else:
        # The setsid leader's pid is the group id, and that group outlives
        # the leader. Resolving the group from the pid fails once that pid
        # is gone, so a later kill_tree call misses descendants that
        # ignored SIGTERM. Signal the id captured while the leader lived.
        pid = int(getattr(process, "pid", 0) or 0)
        pgid = 0
        if pid <= 1:
            confirmed = False
        else:
            try:
                pgid = group_id(pid)
            except ProcessLookupError:
                pgid = pid
            except OSError:
                confirmed = False

        def _signal(sig: int) -> None:
            nonlocal confirmed
            if pgid <= 1:
                confirmed = False
                return
            try:
                signal_group(pgid, sig)
            except ProcessLookupError:
                pass
            except OSError:
                confirmed = False

        _signal(signal.SIGTERM)
        if process.poll() is None:
            with contextlib.suppress(subprocess.TimeoutExpired):
                process.wait(timeout=CLEANUP_GRACE)
        _signal(signal.SIGKILL)
    try:
        process.wait(timeout=CLEANUP_WAIT)
    except subprocess.TimeoutExpired:
        confirmed = False
    # Share one cleanup budget rather than waiting this long per reader.
    deadline = time.monotonic() + CLEANUP_WAIT
    for thread in threads:
        if thread.ident is not None:
            thread.join(max(0, deadline - time.monotonic()))
    return confirmed and not any(thread.is_alive() for thread in threads)


def run_bounded(
    argv: list[str], *, timeout: float, capture_output: bool = False,
) -> BoundedResult:
    """Bound process, pipes, and child tree when supported.

    The execution deadline starts before Popen. Cleanup may add bounded time.
    SIGINT/KeyboardInterrupt and catchable POSIX SIGTERM trigger cleanup before
    propagating cancellation to the caller.
    """
    deadline = time.monotonic() + timeout
    process = None
    job = None
    threads: list[threading.Thread] = []
    buffers = [bytearray(), bytearray()]
    truncated = [False, False]
    completed = False
    old_sigterm = None

    if os.name == "posix" and threading.current_thread() is threading.main_thread():
        old_sigterm = signal.getsignal(signal.SIGTERM)

        def _cancel_sigterm(signum, _frame):
            raise SystemExit(128 + signum)

        signal.signal(signal.SIGTERM, _cancel_sigterm)

    def _drain(pipe, slot: int):
        try:
            while True:
                data = pipe.read(4096)
                if not data:
                    return
                if not capture_output:
                    continue
                room = OUTPUT_LIMIT - len(buffers[slot])
                if room > 0:
                    buffers[slot].extend(data[:room])
                if len(data) > room:
                    truncated[slot] = True
        finally:
            pipe.close()

    try:
        process = subprocess.Popen(
            argv, stdin=None, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            **spawn_kwargs(),
        )
        if on_windows():
            from swarm.core.launch_windows_job import KillOnCloseJob
            try:
                job = KillOnCloseJob.attach(process)
            except OSError:
                # Even non-strict hooks must not run later stages when a
                # bounded Windows child was never placed under job ownership.
                raise LaunchContainmentError("Windows Job Object containment unavailable") from None

        assert process.stdout is not None and process.stderr is not None
        threads = [
            threading.Thread(target=_drain, args=(process.stdout, 0), daemon=True),
            threading.Thread(target=_drain, args=(process.stderr, 1), daemon=True),
        ]
        for reader in threads:
            reader.start()
        timed_out = False
        try:
            process.wait(timeout=max(0, deadline - time.monotonic()))
            for reader in threads:
                reader.join(max(0, deadline - time.monotonic()))
            timed_out = any(reader.is_alive() for reader in threads)
        except subprocess.TimeoutExpired:
            timed_out = True
        # Popen and pipe-drain setup also count against the execution deadline.
        timed_out = timed_out or time.monotonic() >= deadline

        if timed_out:
            confirmed = _stop_tree(process, threads, job)
            job = None
        else:
            confirmed = True
            if job is not None:
                try:
                    job.close()  # Dispose of still-assigned background descendants.
                except OSError:
                    raise LaunchContainmentError("Windows Job Object release failed") from None
                job = None
        completed = True
        return BoundedResult(
            returncode=process.returncode,
            stdout=bytes(buffers[0]).decode("utf-8", "replace"),
            stderr=bytes(buffers[1]).decode("utf-8", "replace"),
            timed_out=timed_out,
            cleanup_confirmed=confirmed,
            truncated=any(truncated),
        )
    finally:
        if not completed and process is not None:
            try:
                _stop_tree(process, threads, job)
            except (OSError, subprocess.TimeoutExpired):
                pass  # Preserve the original interruption/launch exception.
        if old_sigterm is not None:
            signal.signal(signal.SIGTERM, old_sigterm)
