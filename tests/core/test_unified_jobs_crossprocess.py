"""Isolated fictional cross-process lease-fencing adversarial regressions.

No service processes, actual agent tools, external storage, or network access.
"""
from __future__ import annotations

import multiprocessing

import pytest

from swarm.core.unified_jobs import UnifiedJobManager


def _claim(storage, ready, go, out, worker):
    # Separate OS process, separate manager, shared fictional persistent directory.
    manager = UnifiedJobManager(storage_dir=storage, enable_persistence=True)
    ready.put(worker)
    if not go.wait(8):
        out.put((worker, "timeout", None))
        return
    claimed = manager.acquire_lease(worker_id=worker, agent_id="agent", lease_seconds=30)
    out.put((worker, claimed.job_id if claimed else None, claimed.attempt if claimed else None))


def _enqueue(manager, *, req="request"):
    receipt, created = manager.enqueue_job(
        owner_principal="fictional:owner", agent_id="agent",
        conversation_id="fictional:conversation", request_id=req,
        job_kind="chat", target_kind="api", payload={"fictional": req},
    )
    assert created
    return receipt


def test_two_independent_processes_cannot_claim_one_job(tmp_path):
    store = tmp_path / "fictional-jobs"
    initial = UnifiedJobManager(store, enable_persistence=True)
    receipt = _enqueue(initial)
    ctx = multiprocessing.get_context("spawn")
    ready, results, go = ctx.Queue(), ctx.Queue(), ctx.Event()
    workers = [ctx.Process(target=_claim, args=(store, ready, go, results, f"worker-{i}"))
               for i in range(2)]
    try:
        for worker in workers:
            worker.start()
        assert {ready.get(timeout=10) for _ in workers} == {"worker-0", "worker-1"}
        go.set()
        outputs = [results.get(timeout=10) for _ in workers]
        assert sum(job_id == receipt.job_id for _, job_id, _ in outputs) == 1
        assert sorted(attempt for _, job_id, attempt in outputs if job_id) == [1]
    finally:
        go.set()
        for worker in workers:
            worker.join(timeout=10)
            if worker.is_alive():
                worker.terminate()
                worker.join(timeout=5)
            assert worker.exitcode == 0
        ready.close()
        results.close()


def test_stale_manager_cannot_overwrite_another_workers_result(tmp_path):
    store = tmp_path / "fictional-jobs"
    a = UnifiedJobManager(store, enable_persistence=True)
    receipt = _enqueue(a)
    b = UnifiedJobManager(store, enable_persistence=True)
    assert a.acquire_lease("worker-a").job_id == receipt.job_id
    assert b.acquire_lease("worker-b") is None
    assert a.publish_result(receipt.job_id, "worker-a", output_text="verified result").state == "delivered"
    with pytest.raises(PermissionError):
        b.publish_result(receipt.job_id, "worker-b", output_text="forgery")
    assert b.get_job_receipt(receipt.job_id, "fictional:owner").output_text == "verified result"
    assert UnifiedJobManager(store, True).get_job_receipt(receipt.job_id, "fictional:owner").output_text == "verified result"


def test_cancel_in_other_manager_prevents_publish_after_refresh(tmp_path):
    store = tmp_path / "fictional-jobs"
    a = UnifiedJobManager(store, enable_persistence=True)
    receipt = _enqueue(a)
    b = UnifiedJobManager(store, enable_persistence=True)
    assert a.acquire_lease("worker-a").state == "running"
    assert b.cancel_job(receipt.job_id, "fictional:owner").cancel_requested
    assert a.publish_result(receipt.job_id, "worker-a", output_text="must not deliver").state == "cancelled"
    saved = UnifiedJobManager(store, True).get_job_receipt(receipt.job_id, "fictional:owner")
    assert saved.state == "cancelled" and not saved.output_text


def test_same_fingerprint_deduplicates_across_independent_managers(tmp_path):
    store = tmp_path / "fictional-jobs"
    a, b = UnifiedJobManager(store, True), UnifiedJobManager(store, True)
    ra = _enqueue(a)
    rb, created = b.enqueue_job(
        "fictional:owner", "agent", "fictional:conversation", "second-request",
        "chat", "api", {"fictional": "request"},
    )
    assert created is False and rb.job_id == ra.job_id
    with pytest.raises(PermissionError):
        b.get_job_receipt(ra.job_id, "fictional:intruder")


def test_corrupt_persisted_job_fails_closed_before_claim(tmp_path):
    store = tmp_path / "fictional-jobs"
    a = UnifiedJobManager(store, True)
    receipt = _enqueue(a)
    (store / "ujob_deadbeefdeadbeef.json").write_text('{"broken":')
    with pytest.raises((ValueError, RuntimeError, OSError)):
        a.acquire_lease("worker-a")
    persisted = (store / f"{receipt.job_id}.json").read_text()
    assert '"state": "queued"' in persisted

def test_failed_durable_write_never_reports_success(tmp_path, monkeypatch):
    store = tmp_path / "fictional-jobs"
    manager = UnifiedJobManager(store, enable_persistence=True)
    receipt = _enqueue(manager)
    original = __import__("os").replace
    def refuse_write(*args):
        raise OSError("fictional disk failure")
    monkeypatch.setattr("swarm.core.unified_jobs.os.replace", refuse_write)
    with pytest.raises(OSError, match="fictional disk failure"):
        manager.acquire_lease("worker-a", lease_seconds=10)
    monkeypatch.setattr("swarm.core.unified_jobs.os.replace", original)
    # The next operation reloads the durable queued record, not the failed claim.
    fresh = UnifiedJobManager(store, enable_persistence=True)
    assert fresh.get_job_receipt(receipt.job_id, "fictional:owner").state == "queued"
    assert manager.acquire_lease("worker-b", lease_seconds=10).worker_id == "worker-b"
    assert list(store.glob(".ujob_*.json.tmp")) == []


def test_failed_durable_enqueue_does_not_leave_claimable_phantom(tmp_path, monkeypatch):
    store = tmp_path / "fictional-jobs"
    manager = UnifiedJobManager(store, enable_persistence=True)
    monkeypatch.setattr("swarm.core.unified_jobs.os.replace",
                        lambda *_: (_ for _ in ()).throw(OSError("fictional unavailable storage")))
    with pytest.raises(OSError, match="fictional unavailable storage"):
        _enqueue(manager)
    assert not list(store.glob("ujob_*.json"))
    # A failed enqueue raises to the caller and leaves no durable or claimable job.
    assert manager.acquire_lease("worker-a") is None


def test_unsafe_lockfile_symlink_fails_closed(tmp_path):
    store = tmp_path / "fictional-jobs"
    store.mkdir()
    target = tmp_path / "fictional-other-file"
    target.write_text("should not be followed")
    (store / ".unified-jobs.lock").symlink_to(target)
    with pytest.raises((OSError, RuntimeError)):
        UnifiedJobManager(store, enable_persistence=True)
    assert target.read_text() == "should not be followed"


def test_other_manager_sees_cancelled_queue_before_claim(tmp_path):
    store = tmp_path / "fictional-jobs"
    a = UnifiedJobManager(store, True)
    receipt = _enqueue(a)
    b = UnifiedJobManager(store, True)
    assert b.cancel_job(receipt.job_id, "fictional:owner").state == "cancelled"
    assert a.acquire_lease("worker-a", lease_seconds=10) is None
    assert a.get_job_receipt(receipt.job_id, "fictional:owner").state == "cancelled"
    assert not a.list_agent_jobs("agent", "fictional:intruder")


def test_in_memory_jobs_remain_local_even_if_storage_is_enabled(tmp_path):
    store = tmp_path / "fictional-jobs"
    a = UnifiedJobManager(store, True)
    first, created = a.enqueue_job(
        "fictional:owner", "agent", "fictional:conversation", "local-req",
        "chat", "api", {"fictional": "in-memory"}, is_durable=False,
    )
    assert created and not first.is_durable
    assert a.acquire_lease("local-worker", lease_seconds=10).job_id == first.job_id
    b = UnifiedJobManager(store, True)
    assert b.acquire_lease("other-worker") is None
    assert a.get_job_receipt(first.job_id, "fictional:owner").state == "running"

def test_no_supported_flock_backend_fails_closed(tmp_path, monkeypatch):
    from swarm.core import unified_jobs
    monkeypatch.setattr(unified_jobs, "fcntl", None)
    monkeypatch.setattr(unified_jobs, "_WINDOWS_LOCK_ENABLED", False)
    with pytest.raises(RuntimeError, match="coordination unavailable"):
        UnifiedJobManager(tmp_path / "fictional-jobs", enable_persistence=True)
    # In-memory-only mode still works on hosts with no OS file locking.
    local = UnifiedJobManager(tmp_path / "fictional-local", enable_persistence=False)
    assert not local.enqueue_job(
        "fictional:owner", "agent", "fictional:conv", "req",
        "chat", "api", {"fictional": "value"}, is_durable=False,
    )[0].is_durable
