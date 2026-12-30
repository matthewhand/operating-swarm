"""Durable work survives server loss as a receipt, never as a replay.

The registered API blueprint is deterministic in the disposable server process.
Authentication, job dispatch, leases, persistence and CLI requests remain real.
The external effect log distinguishes a worker invocation from a receipt read.
"""
from __future__ import annotations

import hashlib
import json
import os
import signal
import sys
import time
import uuid
from pathlib import Path

import httpx
import pytest

from tests.cli.test_session_auth_cli_subprocess import (
    CONVERSATION, DURABLE_MODEL, OPERATOR, STRANGER, _DisposableService, invoke,
)

BOOTSTRAP = r"""
import asyncio
import json
import os
import sys
import time
from pathlib import Path

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "swarm.settings")
import django
django.setup()

from django.core.management import execute_from_command_line
from swarm.core import chat_jobs
from swarm.core.kind_bases import ApiKindBase
from swarm.views.utils import get_available_blueprints_sync, get_blueprint_instance

cfg = json.loads(Path(sys.argv[1]).read_text())
# Keep the service's safe response while retaining a fixture-only failure trace.
from swarm.utils import env_utils
original_safe_error = env_utils.client_safe_error_message
def record_failure(exc, *args, **kwargs):
    import traceback
    Path(cfg["diagnostic"]).write_text(json.dumps({
        "type": type(exc).__name__, "traceback": traceback.format_exception(exc),
    }))
    return original_safe_error(exc, *args, **kwargs)
env_utils.client_safe_error_message = record_failure
assert cfg["phase"] in {"before-effect", "after-effect", "cancel-worker-loss", "completed"}
cls = get_available_blueprints_sync()["example_api_minimal"]["class_type"]
assert issubclass(cls, ApiKindBase)
assert cls.__name__ == "ExampleApiMinimalBlueprint"

def record(stage):
    with Path(cfg["effect_log"]).open("a", encoding="utf-8") as stream:
        stream.write(json.dumps({"stage": stage, "pid": os.getpid(), "marker": cfg["marker"]}) + "\n")
        stream.flush()
        os.fsync(stream.fileno())

async def block_until_killed():
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        await asyncio.sleep(0.05)
    raise AssertionError("Fixture barrier expired before the owned server was killed")

async def fixture_run(self, messages, **kwargs):
    assert sum(m.get("role") == "user" and m.get("content") == cfg["marker"] for m in messages) == 1
    record("dispatch")
    if cfg["phase"] == "before-effect":
        await block_until_killed()
    record("effect")
    if cfg["phase"] in {"after-effect", "cancel-worker-loss"}:
        await block_until_killed()
    yield {"role": "assistant", "content": cfg["answer"], "final": True}

cls.run = fixture_run
probe = asyncio.run(get_blueprint_instance("example_api_minimal"))
assert type(probe) is cls and type(probe).run is fixture_run
chat_jobs.LEASE_SECONDS = 6
chat_jobs.EXECUTION_SECONDS = 30
Path(cfg["installed"]).write_text(json.dumps({"pid": os.getpid(), "ppid": os.getppid(), "phase": cfg["phase"]}))
execute_from_command_line([sys.argv[0], "runserver", sys.argv[2], "--noreload", "--skip-checks"])
"""


def _records(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text().splitlines() if line]


def _poll(read, accepted, *, seconds: float = 15):
    deadline = time.monotonic() + seconds
    last = None
    while time.monotonic() < deadline:
        last = read()
        if accepted(last):
            return last
        time.sleep(0.1)
    raise AssertionError(f"Timed out waiting for fixture state: {last!r}")


def _cli(server, *args, code=0, as_user=OPERATOR):
    result = invoke(server, "chat-jobs", *args, "--json", as_user=as_user, with_token=False, timeout=45)
    assert result.returncode == code, (result.returncode, result.stdout, result.stderr)
    for name in (OPERATOR, STRANGER):
        assert server.session_key(name) not in result.stdout + result.stderr
    return json.loads(result.stdout)


def _identity(server):
    db = server.root / "state" / "db.sqlite3"
    st = db.stat()
    return {
        "database": (st.st_dev, st.st_ino),
        "origin": server.origin,
        "config": hashlib.sha256(server.config_path.read_bytes()).hexdigest(),
        "sessions": {
            name: hashlib.sha256(path.read_bytes()).hexdigest()
            for name, path in server.session_files.items()
        },
    }


def _history(server, *, user=OPERATOR):
    response = httpx.get(
        server.origin + "/chat/thread/",
        params={"agent": DURABLE_MODEL, "conversation_id": CONVERSATION},
        cookies={"sessionid": server.session_key(user)},
        timeout=15,
    )
    assert response.status_code == 200, response.text
    return response.json()


@pytest.mark.parametrize("phase", ["before-effect", "after-effect", "cancel-worker-loss", "completed"])
def test_receipt_recovery_never_replays_external_work(tmp_path, phase):
    server = _DisposableService(tmp_path)
    marker = "restart-fixture-" + str(uuid.uuid4())
    answer = "fixture-answer-" + marker
    effect_log = tmp_path / "effect.jsonl"
    installed = tmp_path / "installed.json"
    bootstrap = tmp_path / "server-bootstrap.py"
    bootstrap.write_text(BOOTSTRAP)
    config = tmp_path / "server-fixture.json"
    config.write_text(json.dumps({
        "phase": phase, "marker": marker, "answer": answer,
        "effect_log": str(effect_log), "installed": str(installed),
        "diagnostic": str(tmp_path / "worker-error.json"),
    }))
    argv = [sys.executable, str(bootstrap), str(config), f"127.0.0.1:{server.port}"]
    request_id = str(uuid.uuid4())
    create = (
        "create", "--conversation-id", CONVERSATION, "--agent-id", DURABLE_MODEL,
        "--model", DURABLE_MODEL, "--input", marker, "--request-id", request_id,
    )
    try:
        server.start(seat=DURABLE_MODEL, server_argv=argv)
        assert server.process is not None
        first_pid = server.process.pid
        installed_data = json.loads(installed.read_text())
        assert installed_data["phase"] == phase
        if sys.platform == "win32":
            # Windows venv python.exe spawns the base interpreter as a child process.
            assert first_pid in (installed_data["pid"], installed_data["ppid"])
        else:
            assert installed_data["pid"] == first_pid
        identity = _identity(server)

        accepted = invoke(
            server, "chat-jobs", *create, "--wait", "--timeout", "0", "--json",
            with_token=False, timeout=45,
        )
        assert accepted.returncode in (0, 5), (accepted.returncode, accepted.stdout, accepted.stderr)
        job = json.loads(accepted.stdout)
        assert accepted.returncode == (0 if job["status"] == "completed" else 5)
        assert job["request_id"] == request_id
        assert job["conversation_id"] == CONVERSATION
        assert job["agent_id"] == DURABLE_MODEL and job["kind"] == "api"
        job_id = job["id"]
        expected_effects = 0 if phase == "before-effect" else 1

        events = _poll(
            lambda: _records(effect_log),
            lambda rows: len(rows) == 1 + expected_effects,
        )
        installed_pid = installed_data["pid"]
        assert events == [
            {"stage": stage, "pid": installed_pid, "marker": marker}
            for stage in (["dispatch"] if expected_effects == 0 else ["dispatch", "effect"])
        ]
        if phase == "completed":
            completed = _cli(server, "show", job_id, "--wait", "--timeout", "15")
            assert completed["status"] == "completed" and completed["output_text"] == answer
        else:
            running = _cli(server, "show", job_id)
            assert running["status"] == "running"
            if phase == "cancel-worker-loss":
                requested = _cli(server, "cancel", job_id)
                assert requested["cancel_requested"] is True
                assert requested["status"] == "running"

        # This process group was created by the fixture. Reap A before starting B.
        from swarm.core.proc import kill_tree

        kill_tree(first_pid, getattr(signal, "SIGKILL", None))
        exit_code = server.process.wait(timeout=15)
        if os.name == "posix":
            assert exit_code == -signal.SIGKILL
        else:
            assert exit_code != 0
        server.process = None
        server.start_process(argv=argv)
        assert server.process is not None and server.process.pid != first_pid
        second_installed = json.loads(installed.read_text())
        assert second_installed["phase"] == phase
        if sys.platform == "win32":
            assert server.process.pid in (second_installed["pid"], second_installed["ppid"])
        else:
            assert second_installed["pid"] == server.process.pid
        assert _identity(server) == identity

        final = _poll(
            lambda: _cli(server, "show", job_id),
            lambda row: row["status"] not in ("queued", "running"),
        )
        expected_status = "completed" if phase == "completed" else "interrupted"
        assert final["id"] == job_id and final["request_id"] == request_id
        assert final["status"] == expected_status
        assert final["cancel_requested"] is (phase == "cancel-worker-loss")
        assert final["output_text"] == (answer if phase == "completed" else "")
        if phase != "completed":
            assert final["error"] == "Worker stopped responding. This job was not replayed."
        assert "lease_expires_at" not in final and "messages" not in final
        waited = _cli(
            server, "show", job_id, "--wait", "--timeout", "2",
            code=0 if phase == "completed" else 6,
        )
        assert waited == final
        assert _cli(server, *create) == final
        listed = _cli(server, "list", "--conversation-id", CONVERSATION, "--request-id", request_id)
        assert listed["jobs"] == [final]

        conflict_args = list(create)
        conflict_args[conflict_args.index("--input") + 1] = marker + "-changed"
        conflict = invoke(server, "chat-jobs", *conflict_args, "--json", with_token=False, timeout=45)
        assert conflict.returncode == 4
        assert "request_id" in conflict.stderr and "different request" in conflict.stderr
        for args in [
            ("show", job_id), ("cancel", job_id),
            ("list", "--conversation-id", CONVERSATION),
        ]:
            refused = invoke(
                server, "chat-jobs", *args, "--json", as_user=STRANGER,
                with_token=False, timeout=45,
            )
            assert refused.returncode == 4, (refused.stdout, refused.stderr)
            assert marker not in refused.stdout + refused.stderr
            assert answer not in refused.stdout + refused.stderr

        history = _history(server)
        messages = history["messages"]
        assert sum(row.get("content") == marker for row in messages) == 1
        assert sum(row.get("content") == answer for row in messages) == (phase == "completed")
        stranger = _history(server, user=STRANGER)
        assert marker not in json.dumps(stranger) and answer not in json.dumps(stranger)
        assert _cli(server, "show", job_id) == final
        assert not (tmp_path / "worker-error.json").exists()
        assert _records(effect_log) == events
        assert _identity(server) == identity
        assert all(server.session_key(user) not in server.log_text() for user in (OPERATOR, STRANGER))
    finally:
        server.stop()
