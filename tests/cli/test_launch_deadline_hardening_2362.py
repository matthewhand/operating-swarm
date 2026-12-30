"""P1/P2 launch hardening evidence; synthetic-only, no models or hosts."""
from __future__ import annotations

import contextlib
import ctypes
import os
import signal
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from typer.testing import CliRunner

from swarm.core import launch_deadlines, swarm_cli
from swarm.core.launch_windows_job import KillOnCloseJob, _ExtendedLimitInfo

runner = CliRunner()


@pytest.fixture
def binaries(tmp_path, monkeypatch):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    monkeypatch.setattr(swarm_cli.paths, "get_user_bin_dir", lambda: bin_dir)

    def add(name, script):
        p = bin_dir / name
        p.write_text("#!/bin/sh\n" + script + "\n", encoding="utf-8")
        p.chmod(0o700)
        return p

    return add


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX fixture")
def test_bounded_output_private_by_default(binaries):
    binaries("doctor", "printf 'child-secret-239\\n'; printf 'stderr-token-599\\n' >&2")
    res = runner.invoke(swarm_cli.app, [
        "launch", "doctor", "--main-timeout", "1", "--message", "prompt-secret-741",
    ])
    assert res.exit_code == 0, res.output
    assert "child-secret-239" not in res.output
    assert "stderr-token-599" not in res.output
    assert "prompt-secret-741" not in res.output
    assert "Return Code: 0" in res.output

    explicit = runner.invoke(swarm_cli.app, [
        "launch", "doctor", "--main-timeout", "1", "--show-bounded-output",
    ])
    assert explicit.exit_code == 0
    assert "child-secret-239" in explicit.output
    assert "stderr-token-599" in explicit.output


def test_unbounded_output_optin_flag_is_rejected(binaries):
    binaries("doctor", "exit 0")
    res = runner.invoke(swarm_cli.app, ["launch", "doctor", "--show-bounded-output"])
    assert res.exit_code != 0
    assert "requires an explicit timeout flag" in res.output


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX fixture")
@pytest.mark.parametrize("signum", [signal.SIGTERM, signal.SIGINT])
def test_outer_interrupt_cleans_owned_descendants(tmp_path, signum):
    binary = tmp_path / "fake-worker"
    marker = tmp_path / "started"
    orphan = tmp_path / "orphan"
    binary.write_text(
        "#!/bin/sh\n"
        f"echo started > '{marker}'\n"
        f"(sleep 0.6; touch '{orphan}') &\n"
        "sleep 3\n",
        encoding="utf-8",
    )
    binary.chmod(0o700)
    code = (
        "import sys; from swarm.core.launch_deadlines import run_bounded; "
        "run_bounded([sys.argv[1]], timeout=8)"
    )
    proc = subprocess.Popen(
        [sys.executable, "-c", code, str(binary)],
        cwd=tmp_path, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        start_new_session=True,
        env={**os.environ, "PYTHONPATH": str(Path(__file__).resolve().parents[2] / "src")},
    )
    try:
        for _ in range(40):
            if marker.exists():
                break
            time.sleep(0.025)
        assert marker.exists(), "synthetic child never started"
        os.kill(proc.pid, signum)  # Only the parent wrapper receives the signal.
        proc.communicate(timeout=3)
        assert proc.returncode != 0
        time.sleep(0.75)
        assert not orphan.exists(), "child process survived parent cancellation"
    finally:
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.communicate(timeout=3)


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX fixture")
def test_deadline_sigkill_reaches_group_after_leader_exits(tmp_path):
    """Descendants that ignore SIGTERM still die with the deadline.

    The session leader's pid is the process-group id. SIGTERM reaps that
    leader, after which os.getpgid(leader) fails. Cleanup has to signal the
    group id taken while the leader was alive. A second kill_tree lookup
    raises ProcessLookupError and leaves the survivor running.
    """
    marker = tmp_path / "survivor.pid"
    script = tmp_path / "ignore_term.py"
    script.write_text(
        "\n".join((
            "import os",
            "import signal",
            "import sys",
            "import time",
            "marker = sys.argv[1]",
            "if os.fork() == 0:",
            "    signal.signal(signal.SIGTERM, signal.SIG_IGN)",
            "    with open(marker, 'w', encoding='utf-8') as handle:",
            "        handle.write(str(os.getpid()))",
            "    time.sleep(60)",
            "    raise SystemExit(0)",
            "time.sleep(60)",
            "",
        )),
        encoding="utf-8",
    )
    survivor = 0
    try:
        result = launch_deadlines.run_bounded(
            [sys.executable, str(script), str(marker)],
            timeout=1.5,
        )
        assert result.timed_out, result
        assert marker.exists(), "survivor never recorded its pid"
        survivor = int(marker.read_text(encoding="utf-8").strip())
        assert survivor > 1
        deadline = time.monotonic() + 1.0
        while time.monotonic() < deadline and _pid_alive(survivor):
            time.sleep(0.05)
        assert not _pid_alive(survivor), "process group survived the deadline SIGKILL"
        assert result.cleanup_confirmed, result
    finally:
        if survivor > 1 and _pid_alive(survivor):
            with contextlib.suppress(OSError):
                os.kill(survivor, signal.SIGKILL)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX fixture")
def test_spawn_delay_counts_against_explicit_deadline(tmp_path, monkeypatch):
    binary = tmp_path / "slow-worker"
    binary.write_text("#!/bin/sh\nsleep 2\n", encoding="utf-8")
    binary.chmod(0o700)
    original = launch_deadlines.subprocess.Popen

    def late_spawn(*args, **kwargs):
        time.sleep(0.12)
        return original(*args, **kwargs)

    monkeypatch.setattr(launch_deadlines.subprocess, "Popen", late_spawn)
    result = launch_deadlines.run_bounded([str(binary)], timeout=0.09)
    assert result.timed_out
    assert result.cleanup_confirmed


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX fixture")
def test_mock_windows_job_reaps_descendants_after_parent_exit(tmp_path, monkeypatch):
    import swarm.core.launch_windows_job as module

    binary = tmp_path / "parent-exits"
    orphan = tmp_path / "orphan"
    binary.write_text(
        "#!/bin/sh\n"
        f"(sleep 0.6; touch '{orphan}') &\n"
        "exit 0\n",
        encoding="utf-8",
    )
    binary.chmod(0o700)
    calls = []

    class SimulatedJob:
        @staticmethod
        def attach(proc):
            calls.append("attached")
            return SimulatedJob(proc.pid)

        def __init__(self, pid):
            self.pid = pid

        def close(self):
            calls.append("closed")
            with contextlib.suppress(ProcessLookupError):
                os.killpg(self.pid, signal.SIGKILL)

    monkeypatch.setattr(launch_deadlines, "on_windows", lambda: True)
    monkeypatch.setattr(launch_deadlines, "spawn_kwargs", lambda: {"start_new_session": True})
    monkeypatch.setattr(module, "KillOnCloseJob", SimulatedJob)
    result = launch_deadlines.run_bounded([str(binary)], timeout=0.12)
    assert result.timed_out
    assert result.cleanup_confirmed
    assert calls == ["attached", "closed"]
    time.sleep(0.75)
    assert not orphan.exists()


def test_windows_job_object_configures_kill_on_close(monkeypatch):
    import swarm.core.launch_windows_job as module

    calls = []

    class Api:
        def CreateJobObjectW(self, *_args):
            calls.append("created")
            return 99

        def SetInformationJobObject(self, _handle, kind, ptr, size):
            flags = ctypes.cast(ptr, ctypes.POINTER(_ExtendedLimitInfo)).contents.BasicLimitInformation.LimitFlags
            calls.append(("limits", kind, flags, size))
            return True

        def AssignProcessToJobObject(self, _job, proc):
            calls.append(("assigned", proc))
            return True

        def CloseHandle(self, _handle):
            calls.append("closed")
            return True

    monkeypatch.setattr(module, "_kernel32", lambda: Api())
    job = KillOnCloseJob.attach(SimpleNamespace(_handle=1234))
    job.close()
    assert calls[0] == "created"
    assert calls[1][1:3] == (9, 0x2000)
    assert ("assigned", 1234) in calls
    assert calls[-1] == "closed"

@pytest.mark.skipif(sys.platform == "win32", reason="Linux-side Windows failure mock")
def test_windows_job_attach_failure_fails_closed(binaries, monkeypatch):
    import swarm.core.launch_windows_job as module

    binaries("doctor", "sleep 0.2")

    def broken_attach(_process):
        raise OSError("mock unsupported job assignment")

    monkeypatch.setattr(launch_deadlines, "on_windows", lambda: True)
    monkeypatch.setattr(launch_deadlines, "spawn_kwargs", lambda: {"start_new_session": True})
    monkeypatch.setattr(module.KillOnCloseJob, "attach", staticmethod(broken_attach))
    res = runner.invoke(swarm_cli.app, [
        "launch", "doctor", "--main-timeout", "1",
    ])
    assert res.exit_code == 125, res.output
    assert "Cannot guarantee bounded subprocess containment" in res.output
    assert "mock unsupported" not in res.output  # no exception echo
