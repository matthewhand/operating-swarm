"""Synthetic offline #2598 acceptance for worker lease fencing and restart."""
from __future__ import annotations

from types import SimpleNamespace

import pytest

from swarm.core import unified_jobs
from swarm.core.unified_jobs import UnifiedJobManager


@pytest.fixture
def lifecycle(tmp_path, monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(unified_jobs, "time", SimpleNamespace(time=lambda: clock[0]))
    manager = UnifiedJobManager(storage_dir=tmp_path / "fictional-jobs", enable_persistence=True)
    return manager, clock


def queued(manager, *, owner="fictional:alice", request="r1", max_attempts=2):
    receipt, created = manager.enqueue_job(
        owner_principal=owner,
        agent_id="fictional-agent",
        conversation_id="fictional-conversation",
        request_id=request,
        job_kind="chat",
        target_kind="api",
        payload={"fictional": request},
        max_attempts=max_attempts,
    )
    assert created
    return receipt


def test_other_worker_cannot_publish_during_valid_lease(lifecycle):
    manager, clock = lifecycle
    r = queued(manager)
    assert manager.acquire_lease("worker-alpha", lease_seconds=30).job_id == r.job_id
    clock[0] += 1
    with pytest.raises(PermissionError):
        manager.publish_result(r.job_id, "worker-beta", output_text="forged result")
    assert manager.get_job_receipt(r.job_id, "fictional:alice").state == "running"
    assert manager.publish_result(r.job_id, "worker-alpha", output_text="legitimate").state == "delivered"


def test_expired_owner_cannot_renew_or_publish_and_recovery_is_bounded(lifecycle):
    manager, clock = lifecycle
    r = queued(manager)
    manager.acquire_lease("worker-alpha", lease_seconds=5)
    clock[0] += 6
    assert manager.renew_lease(r.job_id, "worker-alpha", additional_seconds=5) is False
    with pytest.raises(PermissionError):
        manager.publish_result(r.job_id, "worker-alpha", output_text="stale")
    assert manager.sweep_leases()[0].state == "interrupted"
    assert manager.acquire_lease("worker-beta", lease_seconds=5).attempt == 2
    with pytest.raises(PermissionError):
        manager.publish_result(r.job_id, "worker-alpha", output_text="stale second")
    clock[0] += 6
    assert manager.sweep_leases()[0].state == "error"
    assert manager.acquire_lease("worker-gamma") is None
    assert manager.get_job_receipt(r.job_id, "fictional:alice").attempt == 2


def test_terminal_result_cannot_be_read_by_rogue_worker(lifecycle):
    manager, _ = lifecycle
    r = queued(manager)
    manager.acquire_lease("worker-alpha", lease_seconds=30)
    done = manager.publish_result(r.job_id, "worker-alpha", output_text="fictional private text")
    with pytest.raises(PermissionError):
        manager.publish_result(r.job_id, "worker-beta", output_text="overwrite")
    assert manager.publish_result(r.job_id, "worker-alpha", output_text="duplicate").output_text == done.output_text
    with pytest.raises(PermissionError):
        manager.get_job_receipt(r.job_id, "fictional:bob")


def test_terminal_cancel_is_idempotent_and_cannot_change_receipt(lifecycle):
    manager, _ = lifecycle
    r = queued(manager)
    manager.acquire_lease("worker-alpha", lease_seconds=30)
    done = manager.publish_result(r.job_id, "worker-alpha", output_text="terminal")
    assert manager.cancel_job(r.job_id, "fictional:alice") == done
    assert manager.get_job_receipt(r.job_id, "fictional:alice") == done


def test_restart_with_expired_lease_preserves_owner_and_retry_bound(lifecycle, tmp_path):
    first, clock = lifecycle
    r = queued(first)
    first.acquire_lease("worker-alpha", lease_seconds=2)
    clock[0] += 3
    # A fresh manager instance simulates process restart from fictional persisted files.
    restarted = UnifiedJobManager(storage_dir=tmp_path / "fictional-jobs", enable_persistence=True)
    with pytest.raises(PermissionError):
        restarted.get_job_receipt(r.job_id, "fictional:bob")
    with pytest.raises(PermissionError):
        restarted.cancel_job(r.job_id, "fictional:bob")
    with pytest.raises(PermissionError):
        restarted.publish_result(r.job_id, "worker-alpha", output_text="expired")
    assert restarted.sweep_leases()[0].state == "interrupted"
    assert restarted.acquire_lease("worker-beta", lease_seconds=10).attempt == 2
    assert restarted.cancel_job(r.job_id, "fictional:alice").cancel_requested
    assert restarted.publish_result(r.job_id, "worker-beta", output_text="not delivered").state == "cancelled"
    after_restart = UnifiedJobManager(storage_dir=tmp_path / "fictional-jobs", enable_persistence=True)
    saved = after_restart.get_job_receipt(r.job_id, "fictional:alice")
    assert saved.state == "cancelled" and not saved.output_text
    assert after_restart.acquire_lease("worker-gamma") is None


@pytest.mark.parametrize("bad_duration", [0, -1, float("inf"), float("-inf"), float("nan")])
def test_invalid_lease_duration_is_rejected_without_claiming_job(lifecycle, bad_duration):
    manager, _ = lifecycle
    r = queued(manager)
    with pytest.raises(ValueError):
        manager.acquire_lease("worker-alpha", lease_seconds=bad_duration)
    assert manager.get_job_receipt(r.job_id, "fictional:alice").state == "queued"
    assert manager.acquire_lease("worker-alpha", lease_seconds=10).state == "running"
    assert manager.renew_lease(r.job_id, "worker-alpha", additional_seconds=bad_duration) is False


def test_empty_worker_identity_is_not_a_lease(lifecycle):
    manager, _ = lifecycle
    r = queued(manager)
    with pytest.raises(ValueError):
        manager.acquire_lease("", lease_seconds=10)
    assert manager.get_job_receipt(r.job_id, "fictional:alice").state == "queued"
    assert manager.acquire_lease("worker-alpha", lease_seconds=10).state == "running"
    assert manager.renew_lease(r.job_id, "") is False
    with pytest.raises(PermissionError):
        manager.publish_result(r.job_id, "", output_text="forged")
