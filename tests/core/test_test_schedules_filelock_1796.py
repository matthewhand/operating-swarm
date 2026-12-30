"""The test-schedules store is a whole-file read-modify-write.

Every mutator used to read the file, mutate the snapshot it read, and write it
back with nothing serialising the two. The ``swarm-schedule-engine`` daemon
thread ticks the store while an operator POSTs/PATCHes the same file, so
whichever writer finished second published a snapshot that had never seen the
other's edit: a created schedule vanished, a history row vanished, a PATCH
reverted a tick's run.

Contracts:
- every read-modify-write runs inside one critical section that spans the read
  *and* the write, and re-reads from disk rather than building on the cache;
- the guard is the *canonical* ``routines`` lock (one ``FileLock`` per path, a
  busy timeout surfaced as ``OSError``) rather than a second implementation;
- the lock is not held across the check body, so a slow harness cannot block an
  operator write — let alone deadlock the scheduler;
- a crash mid-write cannot truncate the JSON store (temp file + rename).
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import textwrap
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from filelock import FileLock

from swarm.core import test_schedules as store


def _isolate(tmp_path, monkeypatch) -> Path:
    path = tmp_path / "test_schedules.json"
    path.write_text('{"schema": 1, "schedules": []}\n', encoding="utf-8")
    monkeypatch.setenv("SWARM_TEST_SCHEDULES_PATH", str(path))
    store.reset_test_schedules_cache()
    store.set_check_runner(None)
    store.set_failure_notifier(lambda *_args, **_kwargs: None)
    return path


def _stagger_reads(monkeypatch, delay: float) -> None:
    """Widen the read->write window so interleaving is the rule, not luck.

    Without the guard every writer reads the same snapshot and then all of them
    write, so the assertion fails deterministically instead of racing. This is
    the same technique ``tests/core/test_routines_filelock_1666.py`` uses, and it
    is what
    makes the tests below genuine concurrency tests rather than two sequential
    calls that happen to be written in a loop.
    """
    real_read = store._read_store

    def staggered_read() -> dict:
        data = real_read()
        time.sleep(delay)
        return data

    monkeypatch.setattr(store, "_read_store", staggered_read)


def _stored_names(path: Path) -> set[str]:
    return {
        str(row.get("name"))
        for row in json.loads(path.read_text(encoding="utf-8"))["schedules"]
    }


def _create(name: str) -> dict:
    return store.create_schedule({"name": name})


# --- genuine concurrency: every writer's row survives ----------------------------


def test_concurrent_creates_keep_every_row(tmp_path, monkeypatch):
    path = _isolate(tmp_path, monkeypatch)
    _stagger_reads(monkeypatch, 0.05)

    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(_create, [f"row-{i}" for i in range(8)]))

    store.reset_test_schedules_cache()
    assert _stored_names(path) == {f"row-{i}" for i in range(8)}


def test_concurrent_history_appends_keep_every_run_row(tmp_path, monkeypatch):
    """The scheduler thread and a run-now land in the same second."""
    path = _isolate(tmp_path, monkeypatch)
    created = _create("nightly")
    _stagger_reads(monkeypatch, 0.05)

    with ThreadPoolExecutor(max_workers=6) as pool:
        futures = [
            pool.submit(
                store.append_history,
                created["id"],
                source="test",
                summary=f"run-{i}",
            )
            for i in range(6)
        ]
        for future in futures:
            future.result()

    store.reset_test_schedules_cache()
    stored = store.get_schedule(created["id"])
    assert stored is not None
    assert {row["summary"] for row in stored["history"]} == {f"run-{i}" for i in range(6)}
    on_disk = json.loads(path.read_text(encoding="utf-8"))["schedules"]
    assert len(on_disk[0]["history"]) == 6


def test_a_tick_fire_and_an_operator_patch_lose_nothing(tmp_path, monkeypatch):
    """The filed case: a scheduled run and a PATCH on the same schedule."""
    path = _isolate(tmp_path, monkeypatch)
    created = _create("nightly")
    _stagger_reads(monkeypatch, 0.02)

    errors: list[BaseException] = []
    lock = threading.Lock()

    def fire(index: int) -> None:
        try:
            store.append_history(created["id"], source="schedule", summary=f"run-{index}")
        except BaseException as exc:  # noqa: BLE001 - reported below
            with lock:
                errors.append(exc)

    def patch(index: int) -> None:
        try:
            store.update_schedule(created["id"], {"name": f"nightly-{index}"})
        except BaseException as exc:  # noqa: BLE001 - reported below
            with lock:
                errors.append(exc)

    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = [pool.submit(fire, i) for i in range(4)]
        futures += [pool.submit(patch, i) for i in range(4)]
        for future in futures:
            future.result()

    assert errors == []
    store.reset_test_schedules_cache()
    stored = store.get_schedule(created["id"])
    assert stored is not None
    # Every run row survived the four renames, and the last write's name stuck.
    assert {row["summary"] for row in stored["history"]} == {f"run-{i}" for i in range(4)}
    assert stored["name"].startswith("nightly-")
    on_disk = json.loads(path.read_text(encoding="utf-8"))["schedules"]
    assert len(on_disk[0]["history"]) == 4


def test_concurrent_deletes_and_creates_keep_every_survivor(tmp_path, monkeypatch):
    path = _isolate(tmp_path, monkeypatch)
    doomed = [_create(f"doomed-{i}") for i in range(3)]
    _create("keeper")
    _stagger_reads(monkeypatch, 0.05)

    def remove(schedule_id: str) -> None:
        assert store.delete_schedule(schedule_id) is True

    with ThreadPoolExecutor(max_workers=6) as pool:
        futures = [pool.submit(remove, row["id"]) for row in doomed]
        futures += [pool.submit(_create, f"fresh-{i}") for i in range(3)]
        for future in futures:
            future.result()

    store.reset_test_schedules_cache()
    assert _stored_names(path) == {"keeper", "fresh-0", "fresh-1", "fresh-2"}


@pytest.mark.skipif(not hasattr(os, "fork"), reason="fork-based writers need POSIX")
def test_two_processes_writing_one_store_lose_nothing(tmp_path, monkeypatch):
    """Separate processes: the race a threading primitive cannot order."""
    path = _isolate(tmp_path, monkeypatch)
    created = _create("hourly")
    per_child, children = 10, 2

    pids = []
    for child in range(children):
        pid = os.fork()
        if pid == 0:  # pragma: no cover - the child only speaks through the file
            try:
                for index in range(per_child):
                    store.append_history(
                        created["id"],
                        source="schedule",
                        summary=f"child {child} run {index}",
                    )
            finally:
                os._exit(0)
        pids.append(pid)
    for pid in pids:
        assert os.waitpid(pid, 0)[1] == 0

    store.reset_test_schedules_cache()
    assert len(store.get_schedule(created["id"])["history"]) == per_child * children
    on_disk = json.loads(path.read_text(encoding="utf-8"))["schedules"]
    assert len(on_disk[0]["history"]) == per_child * children


# --- the lock is the canonical one, and it is not held across the check ---------


def test_the_lock_is_the_sibling_filelock_the_canonical_helper_owns(tmp_path, monkeypatch):
    """One lock per path, shared with every other writer in this process.

    ``filelock`` counts re-entry per thread, so a second ``FileLock`` instance
    for the same file would block a nested write on a lock the same thread
    already holds. Asserting the identity catches a second implementation being
    added here instead of reusing ``routines._locked_file``.
    """
    _isolate(tmp_path, monkeypatch)
    from swarm.core.routines import _file_lock_for

    path = store.test_schedules_path()
    expected = Path(f"{path}.lock")
    assert store.test_schedules_lock_path() == expected

    _create("writer")
    if os.name == "nt":
        # Windows filelock deletes the sibling .lock file on release; assert it
        # exists while held rather than after the write finishes.
        held = FileLock(str(expected), timeout=1)
        held.acquire()
        try:
            assert expected.exists(), "the sibling .lock must be created next to the store"
        finally:
            held.release()
    else:
        assert expected.exists(), "the sibling .lock must be created next to the store"
    # The canonical helper hands out the very instance a later write reuses,
    # and it is a *different* lock from the routines store's own.
    from swarm.core import routines

    assert _file_lock_for(path) is _file_lock_for(path)
    assert _file_lock_for(path) is not _file_lock_for(
        routines.routines_lock_path(store.test_schedules_path())
    )
    assert str(_file_lock_for(path).lock_file) == str(expected)


def test_a_contended_store_reports_busy_instead_of_clobbering(tmp_path, monkeypatch):
    """A held lock fails loudly (``OSError``) — it never silently drops rows."""
    _isolate(tmp_path, monkeypatch)
    _create("kept")
    held = FileLock(str(store.test_schedules_lock_path()), timeout=1)
    held.acquire()
    try:
        with pytest.raises(OSError, match="lock"):
            _create("never-written")
    finally:
        held.release()

    store.reset_test_schedules_cache()
    assert _stored_names(store.test_schedules_path()) == {"kept"}


def test_another_process_holding_the_lock_blocks_the_write(tmp_path, monkeypatch):
    """The lock is a real OS lock, not a thread-local one."""
    path = _isolate(tmp_path, monkeypatch)
    _create("kept")
    holder = textwrap.dedent(
        """
        import sys, time
        from filelock import FileLock
        lock = FileLock(sys.argv[1])
        lock.acquire()
        print("held", flush=True)
        time.sleep(float(sys.argv[2]))
        lock.release()
        """
    )
    child = subprocess.Popen(
        [sys.executable, "-c", holder, str(store.test_schedules_lock_path()), "5"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert child.stdout is not None
    assert child.stdout.readline().strip() == "held"

    from swarm.core import routines

    original = routines._LOCK_TIMEOUT_SECONDS
    try:
        routines._LOCK_TIMEOUT_SECONDS = 1
        with pytest.raises(OSError, match="lock"):
            _create("never-written")
    finally:
        routines._LOCK_TIMEOUT_SECONDS = original
        child.kill()
        child.wait(timeout=10)

    store.reset_test_schedules_cache()
    assert _stored_names(path) == {"kept"}


def test_the_lock_is_released_after_a_failed_write(tmp_path, monkeypatch):
    _isolate(tmp_path, monkeypatch)
    _create("first")

    with pytest.raises(RuntimeError), store._store_guard():
        raise RuntimeError("write blew up")

    # If the guard leaked the lock, the next write would block and time out.
    _create("second")
    store.reset_test_schedules_cache()
    assert _stored_names(store.test_schedules_path()) == {"first", "second"}


def test_the_check_body_runs_outside_the_store_lock(tmp_path, monkeypatch):
    """A slow harness must not hold the store lock, or an operator write waits.

    If ``fire_schedule`` took the guard around the runner, the operator write
    below could only proceed once the check finished — the scheduler would be
    able to wedge the whole store on one slow endpoint.
    """
    _isolate(tmp_path, monkeypatch)
    created = _create("slow-harness")
    inside_check = threading.Event()
    release_check = threading.Event()
    saw_lock_held: list[bool] = []

    def slow_runner(_schedule: dict) -> dict:
        held = _store_lock_held_by_this_thread()
        saw_lock_held.append(held)
        inside_check.set()
        assert release_check.wait(timeout=10)
        return {"status": "success", "summary": "slow"}

    def _store_lock_held_by_this_thread() -> bool:
        from swarm.core import routines

        return routines._file_lock_for(store.test_schedules_path()).is_locked

    store.set_check_runner(slow_runner)
    fired: dict = {}
    worker = threading.Thread(target=lambda: fired.update(store.fire_schedule(created["id"], source="run_now")))
    worker.start()
    try:
        assert inside_check.wait(timeout=10)
        # The check is mid-flight; a concurrent operator write must still land.
        started = time.monotonic()
        _create("written-during-the-check")
        elapsed = time.monotonic() - started
    finally:
        release_check.set()
        worker.join(timeout=10)

    assert saw_lock_held == [False], "the check body must not hold the store lock"
    assert elapsed < 5, "an operator write waited on the check body"
    store.reset_test_schedules_cache()
    assert {"written-during-the-check"} <= _stored_names(store.test_schedules_path())
    assert fired["history"][0]["summary"] == "slow"


# --- the write itself is atomic --------------------------------------------------


def test_a_crash_mid_write_cannot_truncate_the_store(tmp_path, monkeypatch):
    """Temp file + rename: a serialisation failure leaves the old store intact."""
    path = _isolate(tmp_path, monkeypatch)
    _create("before-the-crash")
    good = path.read_text(encoding="utf-8")

    real_dump = json.dump

    def exploding_dump(_payload, handle, **_kwargs):
        handle.write('{"schema": 1, "schedul')  # a half-written prefix
        handle.flush()
        raise RuntimeError("power cut")

    monkeypatch.setattr(json, "dump", exploding_dump)
    with pytest.raises(RuntimeError, match="power cut"):
        _create("never-committed")
    monkeypatch.setattr(json, "dump", real_dump)

    assert path.read_text(encoding="utf-8") == good, "the store was truncated"
    store.reset_test_schedules_cache()
    assert _stored_names(path) == {"before-the-crash"}
    # The abandoned temp file is cleaned up, not left beside the store.
    assert [p.name for p in path.parent.iterdir() if p.suffix == ".tmp"] == []


def test_a_reader_never_sees_a_half_written_store(tmp_path, monkeypatch):
    """Concurrent writers and a reader: the reader always parses the file."""
    _isolate(tmp_path, monkeypatch)
    for i in range(20):
        _create(f"row-{i}")
    path = store.test_schedules_path()
    stop = threading.Event()
    torn: list[str] = []

    def reader() -> None:
        while not stop.is_set():
            try:
                raw = path.read_text(encoding="utf-8")
            except PermissionError:
                if os.name == "nt":
                    # On Windows, opening a file at the instant os.replace swaps it
                    # can transiently return ERROR_ACCESS_DENIED (errno 13).
                    time.sleep(0.002)
                    continue
                torn.append("PermissionError")
                return
            except OSError as exc:
                torn.append(repr(exc))
                return
            try:
                json.loads(raw)
            except json.JSONDecodeError as exc:
                torn.append(repr(exc))
                return

    watcher = threading.Thread(target=reader, daemon=True)
    watcher.start()
    try:
        with ThreadPoolExecutor(max_workers=6) as pool:
            list(pool.map(_create, [f"later-{i}" for i in range(40)]))
    finally:
        stop.set()
        watcher.join(timeout=10)

    assert torn == [], f"a reader observed a torn store: {torn[:1]}"
