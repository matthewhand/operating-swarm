"""Bounded fictional production ChatJob crash/restart regression tests (#2598).

Each test starts its own disposable SQLite database and worker processes.
No live database, external tool, CLI inference, or network service is needed.
This is single-host transaction/lease evidence, not exactly-once tool execution.
"""
from __future__ import annotations

import os
import subprocess
import sys
import time
from datetime import timedelta
from pathlib import Path

import pytest


# Independent subprocesses must share a *file-backed*, isolated DB; the
# in-memory SQLite pytest DB cannot survive a process kill.
ROOT = Path(__file__).resolve().parents[2]
SCENARIOS = (
    "after_claim",
    "after_heartbeat_commit",
    "before_completion_commit",
    "after_completion_commit",
    "before_claim_transaction_commit",
    "actual_worker_after_claim",
    "actual_worker_heartbeat_killed",
)


def _fictional_env(tmp_path: Path) -> dict[str, str]:
    from tests.helpers.swarm_subprocess import windows_swarm_paths

    return {
        "PATH": os.environ.get("PATH", ""),
        "HOME": str(tmp_path / "home"),
        **windows_swarm_paths(tmp_path),
        "USER": "fictional-test-user",
        "PYTHONPATH": str(ROOT / "src"),
        "PYTHONDONTWRITEBYTECODE": "1",
        "SWARM_SKIP_DOTENV": "1",
        "SWARM_SKIP_DB_HEALTH": "1",
        "SWARM_TEST_MODE": "1",
        "DJANGO_SETTINGS_MODULE": "swarm.settings",
        "DJANGO_DEBUG": "true",
        "DJANGO_ALLOW_ASYNC_UNSAFE": "true",
        "DJANGO_DB_NAME": str(tmp_path / "fictional.sqlite3"),
        "DJANGO_TEST_DB_NAME": str(tmp_path / "unused-test.sqlite3"),
        "XDG_CONFIG_HOME": str(tmp_path / "xdg-config"),
        "XDG_DATA_HOME": str(tmp_path / "xdg-data"),
        "SWARM_USER_DATA_DIR": str(tmp_path / "user-data"),
        "SWARM_CHAT_DIR": str(tmp_path / "chat-store"),
        "SWARM_FAKE_READY": str(tmp_path / "worker-ready"),
    }


@pytest.mark.parametrize("scenario", SCENARIOS)
def test_fictional_chatjob_process_crash_is_atomic(tmp_path: Path, scenario: str) -> None:
    # New environment, fresh DB and fresh OS processes for each case.
    env = _fictional_env(tmp_path)
    result = subprocess.run(
        [sys.executable, "-B", str(Path(__file__).resolve()), "_driver", scenario],
        cwd=ROOT,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=24,
        check=False,
    )
    assert result.returncode == 0, (
        f"fictional crash acceptance {scenario} failed ({result.returncode}): "
        f"{result.stdout[-700:]} {result.stderr[-1200:]}"
    )
    assert "CRASH_SCENARIO_PASS:" + scenario in result.stdout


def _fatal_child(stage: str, job_id: str) -> None:
    """Run one bounded production transition and terminate without cleanup."""
    import asyncio
    from unittest.mock import MagicMock

    from django.utils import timezone
    from swarm.core import chat_jobs
    from swarm.models import ChatJob, ChatMessage

    if stage == "claim":
        now = timezone.now()
        assert ChatJob.objects.filter(
            pk=job_id, status="queued", lease_expires_at__gte=now,
        ).update(status="running") == 1
    elif stage == "heartbeat":
        now = timezone.now()
        assert ChatJob.objects.filter(
            pk=job_id, status="running", lease_expires_at__gte=now,
        ).update(lease_expires_at=now + timedelta(seconds=20)) == 1
    elif stage == "before_completion_commit":
        from django.db import transaction

        with transaction.atomic():
            chat_jobs.finish_job(job_id, "completed", answer="fictional uncommitted answer")
            assert ChatMessage.objects.filter(sender="assistant").count() == 1
            os._exit(77)
    elif stage == "after_completion_commit":
        chat_jobs.finish_job(job_id, "completed", answer="fictional committed answer")
    elif stage == "before_claim_transaction_commit":
        from django.db import transaction

        with transaction.atomic():
            job = ChatJob.objects.get(pk=job_id)
            job.status = "running"
            job.save(update_fields=["status", "updated_at"])
            os._exit(77)
    elif stage == "actual_worker_after_claim":
        # Terminate inside the real run_job after its atomic queued claim.
        chat_jobs._job_turn_owner = lambda job: os._exit(77)
        chat_jobs.run_job(job_id)
        raise AssertionError("Real worker did not reach its claim hook")
    elif stage == "actual_worker_heartbeat_killed":
        from swarm.core.kind_bases import ApiKindBase
        from swarm.views import responses_views, utils

        bp = MagicMock(spec=ApiKindBase)
        bp.approval_required = False

        async def fictional_blueprint(*args, **kwargs):
            return bp

        async def fictional_consume(*args, **kwargs):
            Path(os.environ["SWARM_FAKE_READY"]).write_text("worker entered")
            await asyncio.sleep(20)
            return "unreachable fictional response", None

        utils.get_blueprint_instance = fictional_blueprint
        responses_views._consume_blueprint = fictional_consume
        chat_jobs._job_turn_owner = lambda job: None
        chat_jobs.LEASE_SECONDS = 0.6
        chat_jobs.EXECUTION_SECONDS = 30
        chat_jobs.run_job(job_id)
        raise AssertionError("Worker unexpectedly returned before termination")
    else:
        raise AssertionError("Unsupported fictional stage")
    os._exit(77)


def _driver(scenario: str) -> None:
    import uuid

    from django.contrib.auth import get_user_model
    from django.core.management import call_command
    from django.db import connections
    from django.utils import timezone
    from swarm.core import chat_jobs
    from swarm.models import ChatConversation, ChatJob, ChatMessage

    call_command("migrate", interactive=False, run_syncdb=True, verbosity=0)
    owner = get_user_model().objects.create_user(username="fictional-owner")
    outsider = get_user_model().objects.create_user(username="fictional-outsider")
    conversation = ChatConversation.objects.create(
        conversation_id="fictional-crash-chat", student=owner, agent_id="api_agent",
    )
    receipt = ChatJob.objects.create(
        owner=owner,
        conversation=conversation,
        request_id=uuid.uuid4(),
        fingerprint=uuid.uuid4().hex,
        model="api_agent",
        params={"durable_kind": "api"},
        messages=[{"role": "user", "content": "fictional test input"}],
        status="queued",
        lease_expires_at=timezone.now() + timedelta(seconds=30),
    )

    def run_fatal(stage: str) -> None:
        connections.close_all()
        result = subprocess.run(
            [sys.executable, "-B", str(Path(__file__).resolve()), "_child", stage, str(receipt.pk)],
            env=os.environ.copy(),
            cwd=ROOT,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=10,
            check=False,
        )
        assert result.returncode == 77, (
            f"child stage {stage}: {result.returncode}, {result.stderr[-600:]}"
        )

    def expire() -> None:
        ChatJob.objects.filter(pk=receipt.pk).update(
            lease_expires_at=timezone.now() - timedelta(seconds=1),
        )
        chat_jobs.expire_jobs(ChatJob.objects.filter(pk=receipt.pk))
        receipt.refresh_from_db()
        assert receipt.status == "interrupted"
        assert not receipt.output_text

    if scenario == "after_claim":
        run_fatal("claim")
        assert ChatJob.objects.get(pk=receipt.pk).status == "running"
        assert not ChatJob.objects.filter(owner=outsider, pk=receipt.pk).exists()
        expire()
    elif scenario == "after_heartbeat_commit":
        ChatJob.objects.filter(pk=receipt.pk).update(status="running")
        run_fatal("heartbeat")
        assert ChatJob.objects.get(pk=receipt.pk).status == "running"
        expire()
    elif scenario == "before_completion_commit":
        ChatJob.objects.filter(pk=receipt.pk).update(status="running")
        run_fatal("before_completion_commit")
        assert ChatJob.objects.get(pk=receipt.pk).status == "running"
        assert not ChatMessage.objects.filter(sender="assistant").exists()
        expire()
    elif scenario == "after_completion_commit":
        ChatJob.objects.filter(pk=receipt.pk).update(status="running")
        run_fatal("after_completion_commit")
        receipt.refresh_from_db()
        assert receipt.status == "completed"
        assert receipt.output_text == "fictional committed answer"
        chat_jobs.finish_job(receipt.pk, "completed", answer="fictional duplicate")
        assert list(
            ChatMessage.objects.filter(sender="assistant").values_list("content", flat=True)
        ) == ["fictional committed answer"]
    elif scenario == "before_claim_transaction_commit":
        run_fatal("before_claim_transaction_commit")
        assert ChatJob.objects.get(pk=receipt.pk).status == "queued"
    elif scenario == "actual_worker_after_claim":
        run_fatal("actual_worker_after_claim")
        assert ChatJob.objects.get(pk=receipt.pk).status == "running"
        expire()
    elif scenario == "actual_worker_heartbeat_killed":
        initial_deadline = timezone.now() + timedelta(seconds=12)
        ChatJob.objects.filter(pk=receipt.pk).update(lease_expires_at=initial_deadline)
        ready = Path(os.environ["SWARM_FAKE_READY"])
        proc = subprocess.Popen(
            [sys.executable, "-B", str(Path(__file__).resolve()),
             "_child", "actual_worker_heartbeat_killed", str(receipt.pk)],
            env=os.environ.copy(),
            cwd=ROOT,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            observed = False
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    raise AssertionError("real worker exited early: " + proc.stderr.read()[-600:])
                connections.close_all()
                current = ChatJob.objects.get(pk=receipt.pk)
                if (ready.exists() and current.status == "running"
                        and current.lease_expires_at < initial_deadline - timedelta(seconds=1)):
                    observed = True
                    break
                time.sleep(0.10)
            assert observed, "real worker did not heartbeat while running"
        finally:
            if proc.poll() is None:
                proc.kill()  # Only this test-owned PID; never a process group.
            proc.communicate(timeout=5)
        assert proc.returncode is not None and proc.returncode != 0
        assert ChatJob.objects.get(pk=receipt.pk).status == "running"
        expire()
    else:
        raise AssertionError("Unsupported scenario " + scenario)

    # No test may replay external work or write a ghost assistant answer.
    if scenario != "after_completion_commit":
        assert not ChatMessage.objects.filter(sender="assistant").exists()
    assert not ChatJob.objects.filter(owner=outsider, pk=receipt.pk).exists()
    print("CRASH_SCENARIO_PASS:" + scenario, flush=True)


if __name__ == "__main__":
    assert len(sys.argv) in (3, 4)
    assert sys.argv[1] in ("_driver", "_child")
    # Refuse any environment that points at a remote/production DB.
    if (os.environ.get("DATABASE_URL") or os.environ.get("POSTGRES_HOST")
            or not os.environ.get("SWARM_TEST_MODE")
            or not os.environ.get("SWARM_SKIP_DOTENV")
            or not os.path.isabs(os.environ.get("DJANGO_DB_NAME", ""))
            or "fictional" not in os.environ["DJANGO_DB_NAME"]):
        raise SystemExit("Unsafe crash-test database configuration")
    import django

    django.setup()
    if sys.argv[1] == "_driver":
        _driver(sys.argv[2])
    else:
        assert len(sys.argv) == 4
        _fatal_child(sys.argv[2], sys.argv[3])
