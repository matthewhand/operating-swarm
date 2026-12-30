"""Tests for Unified Durable Agent Job Lifecycle (#2598).

Covers:
- Canonical job/receipt fields, provenance, and serialization.
- Target kind semantics: API/CLI supported, Team/Remote explicitly refused.
- Queue backpressure and deduplication.
- Lease acquisition, heartbeat renewal, and at-most-once delivery.
- Crash recovery and lease expiry without infinite loops.
- Exact owner principal authorization for reads, cancellations, and terminal results.
- Disk-backed recovery across manager restarts.
"""

from __future__ import annotations

import os
import stat
import tempfile
import time
import uuid
from pathlib import Path
import pytest

from swarm.core import unified_jobs
from swarm.core.unified_jobs import (
    DEFAULT_LEASE_SECONDS,
    DEFAULT_MAX_ATTEMPTS,
    MAX_QUEUE_DEPTH_PER_AGENT,
    JobReceipt,
    UnifiedJob,
    UnifiedJobManager,
    compute_fingerprint,
)


@pytest.fixture
def temp_jobs_dir(tmp_path: Path) -> Path:
    jobs_dir = tmp_path / "test_unified_jobs"
    jobs_dir.mkdir()
    return jobs_dir


@pytest.fixture
def job_manager(temp_jobs_dir: Path) -> UnifiedJobManager:
    return UnifiedJobManager(storage_dir=temp_jobs_dir, enable_persistence=True)


class TestUnifiedJobsCore:
    def test_canonical_job_fields_and_provenance(self, job_manager: UnifiedJobManager):
        req_id = str(uuid.uuid4())
        receipt, is_new = job_manager.enqueue_job(
            owner_principal="user_alice",
            agent_id="code_assistant",
            conversation_id="conv_101",
            request_id=req_id,
            job_kind="chat",
            target_kind="api",
            payload={"prompt": "Hello world", "temperature": 0.7},
        )
        assert is_new is True
        assert receipt.job_id.startswith("ujob_")
        assert receipt.owner_principal == "user_alice"
        assert receipt.agent_id == "code_assistant"
        assert receipt.conversation_id == "conv_101"
        assert receipt.request_id == req_id
        assert receipt.job_kind == "chat"
        assert receipt.target_kind == "api"
        assert receipt.state == "queued"
        assert receipt.attempt == 0
        assert receipt.max_attempts == DEFAULT_MAX_ATTEMPTS
        assert receipt.is_durable is True
        assert receipt.cancel_requested is False
        assert "created_at" in receipt.provenance

    def test_target_kind_semantics_and_explicit_refusals(self, job_manager: UnifiedJobManager):
        # API and CLI are supported
        job_api, _ = job_manager.enqueue_job(
            owner_principal="user_1",
            agent_id="agent_api",
            conversation_id="conv_1",
            request_id=str(uuid.uuid4()),
            job_kind="chat",
            target_kind="api",
            payload={"task": "api_task"},
        )
        assert job_api.target_kind == "api"

        job_cli, _ = job_manager.enqueue_job(
            owner_principal="user_1",
            agent_id="agent_cli",
            conversation_id="conv_1",
            request_id=str(uuid.uuid4()),
            job_kind="chat",
            target_kind="cli",
            payload={"task": "cli_task"},
        )
        assert job_cli.target_kind == "cli"

        # Team is explicitly refused with explanation
        with pytest.raises(ValueError, match="team roster fans out"):
            job_manager.enqueue_job(
                owner_principal="user_1",
                agent_id="agent_team",
                conversation_id="conv_1",
                request_id=str(uuid.uuid4()),
                job_kind="chat",
                target_kind="team",
                payload={"task": "team_task"},
            )

        # Remote is explicitly refused with explanation
        with pytest.raises(ValueError, match="remote harness owns its own execution"):
            job_manager.enqueue_job(
                owner_principal="user_1",
                agent_id="agent_remote",
                conversation_id="conv_1",
                request_id=str(uuid.uuid4()),
                job_kind="chat",
                target_kind="remote",
                payload={"task": "remote_task"},
            )

        # Unknown kind raises ValueError
        with pytest.raises(ValueError, match="Unsupported target kind"):
            job_manager.enqueue_job(
                owner_principal="user_1",
                agent_id="agent_unknown",
                conversation_id="conv_1",
                request_id=str(uuid.uuid4()),
                job_kind="chat",
                target_kind="magic",  # type: ignore
                payload={},
            )

    def test_idempotency_and_deduplication(self, job_manager: UnifiedJobManager):
        payload = {"prompt": "Write a test", "model": "gpt-4"}
        receipt1, is_new1 = job_manager.enqueue_job(
            owner_principal="user_bob",
            agent_id="agent_writer",
            conversation_id="conv_2",
            request_id=str(uuid.uuid4()),
            job_kind="chat",
            target_kind="api",
            payload=payload,
        )
        assert is_new1 is True

        # Second enqueue with identical principal, agent, conv, and payload returns existing job
        receipt2, is_new2 = job_manager.enqueue_job(
            owner_principal="user_bob",
            agent_id="agent_writer",
            conversation_id="conv_2",
            request_id=str(uuid.uuid4()),
            job_kind="chat",
            target_kind="api",
            payload=payload,
        )
        assert is_new2 is False
        assert receipt2.job_id == receipt1.job_id

        # Different principal with colliding fingerprint must fail closed
        with pytest.raises(PermissionError, match="Access denied: fingerprint owned by another principal"):
            job_manager.enqueue_job(
                owner_principal="malicious_user",
                agent_id="agent_writer",
                conversation_id="conv_2",
                request_id=str(uuid.uuid4()),
                job_kind="chat",
                target_kind="api",
                payload=payload,
            )

    def test_queue_backpressure(self, job_manager: UnifiedJobManager):
        for i in range(MAX_QUEUE_DEPTH_PER_AGENT):
            job_manager.enqueue_job(
                owner_principal="user_heavy",
                agent_id="busy_agent",
                conversation_id="conv_spam",
                request_id=str(uuid.uuid4()),
                job_kind="chat",
                target_kind="api",
                payload={"item": i},
            )

        # Exceeding queue depth raises BufferError
        with pytest.raises(BufferError, match="Backpressure"):
            job_manager.enqueue_job(
                owner_principal="user_heavy",
                agent_id="busy_agent",
                conversation_id="conv_spam",
                request_id=str(uuid.uuid4()),
                job_kind="chat",
                target_kind="api",
                payload={"item": 9999},
            )


class TestUnifiedJobsLeaseAndDelivery:
    def test_lease_acquisition_and_terminal_publication(self, job_manager: UnifiedJobManager):
        receipt, _ = job_manager.enqueue_job(
            owner_principal="user_carol",
            agent_id="agent_worker",
            conversation_id="conv_work",
            request_id=str(uuid.uuid4()),
            job_kind="chat",
            target_kind="api",
            payload={"code": "run_analysis()"},
        )

        # Worker 1 acquires lease
        job = job_manager.acquire_lease(worker_id="worker_alpha", agent_id="agent_worker")
        assert job is not None
        assert job.job_id == receipt.job_id
        assert job.state == "running"
        assert job.attempt == 1
        assert job.worker_id == "worker_alpha"

        # Heartbeat renewal
        assert job_manager.renew_lease(job.job_id, worker_id="worker_alpha", additional_seconds=30.0) is True
        # Rogue worker cannot renew
        assert job_manager.renew_lease(job.job_id, worker_id="worker_beta") is False

        # Publish terminal result
        done_receipt = job_manager.publish_result(
            job_id=job.job_id,
            worker_id="worker_alpha",
            output_text="Analysis complete: score 98%",
        )
        assert done_receipt.state == "delivered"
        assert done_receipt.output_text == "Analysis complete: score 98%"
        assert done_receipt.finished_at is not None

        # Subsequent publish is idempotent (at-most-once)
        idempotent_receipt = job_manager.publish_result(
            job_id=job.job_id,
            worker_id="worker_alpha",
            output_text="Ignored second write",
        )
        assert idempotent_receipt.output_text == "Analysis complete: score 98%"

    def test_crash_recovery_and_bounded_retries(self, job_manager: UnifiedJobManager):
        receipt, _ = job_manager.enqueue_job(
            owner_principal="user_dave",
            agent_id="flaky_agent",
            conversation_id="conv_crash",
            request_id=str(uuid.uuid4()),
            job_kind="chat",
            target_kind="cli",
            payload={"action": "step_1"},
            max_attempts=2,  # capped at 2 attempts
        )

        # Attempt 1: worker acquires lease with very short duration
        job1 = job_manager.acquire_lease(worker_id="worker_1", agent_id="flaky_agent", lease_seconds=0.01)
        assert job1 is not None
        assert job1.attempt == 1

        # Simulate time passing / lease expiring
        time.sleep(0.02)

        # Sweeper runs
        recovered = job_manager.sweep_leases()
        assert len(recovered) == 1
        assert recovered[0].job_id == receipt.job_id
        assert recovered[0].state == "interrupted"

        # Attempt 2: second worker picks up interrupted job
        job2 = job_manager.acquire_lease(worker_id="worker_2", agent_id="flaky_agent", lease_seconds=0.01)
        assert job2 is not None
        assert job2.attempt == 2
        assert job2.state == "running"

        # Simulate second crash / lease expiring
        time.sleep(0.02)
        recovered2 = job_manager.sweep_leases()
        assert len(recovered2) == 1
        # Max attempts reached -> transitions to error, never loops infinitely
        assert recovered2[0].state == "error"
        assert "Lease expired after 2 attempts" in recovered2[0].error

        # Queue is now empty
        assert job_manager.acquire_lease(worker_id="worker_3", agent_id="flaky_agent") is None

    def test_owner_authorization_and_cancellation(self, job_manager: UnifiedJobManager):
        receipt, _ = job_manager.enqueue_job(
            owner_principal="owner_eve",
            agent_id="agent_secure",
            conversation_id="conv_sec",
            request_id=str(uuid.uuid4()),
            job_kind="chat",
            target_kind="api",
            payload={"secret": "safe"},
        )

        # Non-owner cannot read receipt
        with pytest.raises(PermissionError, match="Access denied"):
            job_manager.get_job_receipt(receipt.job_id, requesting_principal="attacker")

        # Owner can read receipt
        owned = job_manager.get_job_receipt(receipt.job_id, requesting_principal="owner_eve")
        assert owned.job_id == receipt.job_id

        # Non-owner cannot cancel
        with pytest.raises(PermissionError, match="Access denied"):
            job_manager.cancel_job(receipt.job_id, requesting_principal="attacker")

        # Owner cancels queued job -> immediately cancelled
        cancelled = job_manager.cancel_job(receipt.job_id, requesting_principal="owner_eve")
        assert cancelled.state == "cancelled"
        assert cancelled.cancel_requested is True


class TestUnifiedJobsPersistence:
    def test_manager_restart_reloads_persisted_state(self, temp_jobs_dir: Path):
        mgr1 = UnifiedJobManager(storage_dir=temp_jobs_dir, enable_persistence=True)
        r1, _ = mgr1.enqueue_job(
            owner_principal="user_persisted",
            agent_id="agent_p",
            conversation_id="conv_p",
            request_id=str(uuid.uuid4()),
            job_kind="chat",
            target_kind="api",
            payload={"key": "value"},
        )

        # Worker acquires job
        job = mgr1.acquire_lease(worker_id="w1", agent_id="agent_p")
        assert job is not None
        mgr1.publish_result(job.job_id, worker_id="w1", output_text="Finished successfully")

        # Simulate restart by creating a new manager pointing to the same storage dir
        mgr2 = UnifiedJobManager(storage_dir=temp_jobs_dir, enable_persistence=True)
        reloaded = mgr2.get_job_receipt(r1.job_id, requesting_principal="user_persisted")
        assert reloaded.job_id == r1.job_id
        assert reloaded.state == "delivered"
        assert reloaded.output_text == "Finished successfully"

    def test_persisted_job_json_drops_group_and_other_bits(self, temp_jobs_dir: Path, monkeypatch):
        """``mkstemp`` on POSIX is 0o600; a looser temp must not survive the write."""
        real_mkstemp = tempfile.mkstemp

        def loose_mkstemp(*args, **kwargs):
            fd, name = real_mkstemp(*args, **kwargs)
            os.chmod(name, 0o666)
            return fd, name

        monkeypatch.setattr(unified_jobs.tempfile, "mkstemp", loose_mkstemp)
        manager = UnifiedJobManager(storage_dir=temp_jobs_dir, enable_persistence=True)
        receipt, _ = manager.enqueue_job(
            owner_principal="user_acl",
            agent_id="agent_acl",
            conversation_id="conv_acl",
            request_id=str(uuid.uuid4()),
            job_kind="chat",
            target_kind="api",
            payload={"prompt": "owner only"},
        )
        path = temp_jobs_dir / f"{receipt.job_id}.json"
        if os.name == "nt":
            from swarm.tui.session_auth import is_private_to_owner

            assert is_private_to_owner(path) is True
        else:
            assert stat.S_IMODE(path.stat().st_mode) == 0o600

    def test_windows_job_json_writer_applies_owner_acl(self, temp_jobs_dir: Path, monkeypatch):
        """The lock file is owner-only on Windows. The JSON record must be too."""
        calls: list[Path] = []

        def spy(path):
            target = Path(path)
            calls.append(target)
            if os.name != "nt":
                os.chmod(target, 0o600)

        monkeypatch.setattr(unified_jobs, "_windows_job_acl", lambda: True)
        monkeypatch.setattr("swarm.tui.session_auth.restrict_file_to_owner", spy)
        manager = UnifiedJobManager(storage_dir=temp_jobs_dir, enable_persistence=True)
        receipt, _ = manager.enqueue_job(
            owner_principal="user_acl",
            agent_id="agent_acl",
            conversation_id="conv_acl",
            request_id=str(uuid.uuid4()),
            job_kind="chat",
            target_kind="api",
            payload={"prompt": "owner only"},
        )
        final = temp_jobs_dir / f"{receipt.job_id}.json"
        assert any(path.name == final.name for path in calls)
        assert any(path.name.startswith(".ujob_") for path in calls)
        if os.name != "nt":
            assert stat.S_IMODE(final.stat().st_mode) == 0o600
