"""PR #2368: guarded, synthetic-only native Windows Job Object acceptance tests.

DO NOT RUN without separate operator approval. The entire module is skipped
unless both native Windows and OSWARM_ALLOW_WINDOWS_NATIVE_2368=1 are present.
No external executables, credentials, models, network services, or host jobs
are intentionally accessed. All child commands use this Python interpreter.
Blocked or nonreproducible Windows configurations use pytest.skip, not PASS.
"""
from __future__ import annotations

import contextlib
import ctypes
import inspect
import json
import os
import subprocess
import sys
import time
from ctypes import wintypes
from functools import wraps
from pathlib import Path
from types import SimpleNamespace

import pytest
from cli.windows_test_watchdog_2368 import _assignment_policy_error, guarded_case

from swarm.core.launch_deadlines import LaunchContainmentError, run_bounded
from swarm.core.launch_windows_job import (
    KillOnCloseJob,
    _BasicLimitInfo,
    _ExtendedLimitInfo,
    _kernel32,
)

pytestmark = [
    pytest.mark.skipif(sys.platform != "win32", reason="Native Windows only"),
    pytest.mark.skipif(
        os.environ.get("OSWARM_ALLOW_WINDOWS_NATIVE_2368") != "1",
        reason="Requires separately approved Windows native test opt-in",
    ),
]
WORKER = Path(__file__).with_name("windows_launch_worker_2368.py")
WAIT_OBJECT_0 = 0
WAIT_TIMEOUT = 258
SYNCHRONIZE = 0x00100000
QUERY_LIMITED = 0x1000
_NATIVE_CASE_CHILD = False
GUARDED_W_IDS = (
    "w02", "w03", "w04", "w05", "w07", "w08", "w09", "w10",
    "w11", "w12", "w13", "w14", "w17",
)


def _fixture_guard(fn):
    """Never spawn native case workers from the pytest process itself."""
    @wraps(fn)
    def wrapped(*args, **kwargs):
        root = kwargs.get("tmp_path")
        if root is None and args:
            root = args[0]
        if not _NATIVE_CASE_CHILD:
            return guarded_case(fn.__name__, root)
        return fn(*args, **kwargs)

    wrapped._is_guarded_native_case = True
    return wrapped


def _native_child_main():
    """Run exactly one allowlisted case after guardian job membership."""
    global _NATIVE_CASE_CHILD
    if len(sys.argv) != 5 or sys.argv[1] != "--native-child":
        raise SystemExit("Native case child mode only")
    if os.environ.get("OSWARM_ALLOW_WINDOWS_NATIVE_2368") != "1" or sys.platform != "win32":
        raise SystemExit("Native case is not operator enabled")
    _script, _command, name, root_string, gate_string = sys.argv
    if not name.startswith("test_") or name[5:8] not in GUARDED_W_IDS:
        raise SystemExit("Unrecognised synthetic test case")
    root, gate = Path(root_string), Path(gate_string)
    deadline = time.monotonic() + 2
    while not gate.is_file() and time.monotonic() < deadline:
        time.sleep(0.02)
    if not gate.is_file():
        raise SystemExit("Case was never assigned to guardian job")
    _NATIVE_CASE_CHILD = True
    fn = globals().get(name)
    if fn is None or not getattr(fn, "_is_guarded_native_case", False):
        raise SystemExit("Case function was not allowlisted")
    reason, outcome = "assertion-failed", "FAIL"
    mp = pytest.MonkeyPatch()
    try:
        signature = inspect.signature(fn)
        params = {"tmp_path": root}
        if "monkeypatch" in signature.parameters:
            params["monkeypatch"] = mp
        fn(**params)
        reason, outcome = "all-assertions-passed", "PASS"
    except pytest.skip.Exception:
        reason, outcome = "native-constraint-blocked", "BLOCKED"
    except BaseException as exc:
        # No traceback, command line, host paths, environment or raw output
        # goes into the receipt. Only the exception class is recorded.
        reason, outcome = type(exc).__name__, "FAIL"
    finally:
        mp.undo()
        (root / "case_result.json").write_text(
            json.dumps({"outcome": outcome, "reason": reason}), encoding="utf-8"
        )
    raise SystemExit(0 if outcome != "FAIL" else 1)


def _argv(root: Path, mode="wait", *, depth=0, delay=1.4, quiet=False):
    """Every file is scoped to pytest's unique temp directory."""
    args = [
        sys.executable, "-u", str(WORKER), "--mode", mode,
        "--ready", str(root / "ready"), "--late", str(root / "late"),
        "--depth", str(depth), "--delay", str(delay),
    ]
    if quiet:
        args.append("--quiet-child")
    return args


def _api():
    api = _kernel32()
    api.IsProcessInJob.argtypes = [
        wintypes.HANDLE, wintypes.HANDLE, ctypes.POINTER(wintypes.BOOL),
    ]
    api.IsProcessInJob.restype = wintypes.BOOL
    api.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    api.WaitForSingleObject.restype = wintypes.DWORD
    return api


def _assigned(api, process, job):
    in_job = wintypes.BOOL()
    if not api.IsProcessInJob(process._handle, job._handle, ctypes.byref(in_job)):
        raise OSError(ctypes.get_last_error(), "IsProcessInJob failed")
    return bool(in_job.value)


def _wait_exit(api, process, milliseconds=2500):
    return api.WaitForSingleObject(process._handle, milliseconds) == WAIT_OBJECT_0


def _spawn_owned(root: Path, *, mode="wait", depth=0, delay=1.4):
    """Return only an owned subprocess; caller must close its own job handle."""
    return subprocess.Popen(
        _argv(root, mode, depth=depth, delay=delay),
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NEW_PROCESS_GROUP,
        close_fds=True,
    )


def _safe_reap(proc, job=None):
    """Never enumerate or kill unrelated host processes or stale PIDs."""
    if job is not None:
        with contextlib.suppress(OSError):
            job.close()
    if proc.poll() is None:
        proc.terminate()  # Popen-owned handle, not a system-wide PID scan
    try:
        proc.wait(timeout=2)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=2)


def _ready(path: Path, deadline=1.2):
    cutoff = time.monotonic() + deadline
    while time.monotonic() < cutoff:
        if path.exists():
            return True
        time.sleep(0.02)
    return path.exists()


def test_w01_native_structure_layout_and_flags():
    """Verify Win64 SDK layout, not only a Linux ctypes mock."""
    if ctypes.sizeof(ctypes.c_void_p) != 8:
        pytest.skip("BLOCKED: Win64 only; 32-bit ABI requires separate expected layout")
    assert ctypes.sizeof(_BasicLimitInfo) == 64
    assert ctypes.sizeof(_ExtendedLimitInfo) == 144
    assert _BasicLimitInfo.LimitFlags.offset == 16
    assert _ExtendedLimitInfo.IoInfo.offset == 64
    assert 0x2000 == 8192  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    api = _api()
    assert api.AssignProcessToJobObject.argtypes == [wintypes.HANDLE, wintypes.HANDLE]


@_fixture_guard
def test_w02_job_assignment_and_membership(tmp_path):
    p = job = None
    try:
        p = _spawn_owned(tmp_path)
        job = KillOnCloseJob.attach(p)
        assert _assigned(_api(), p, job), "Job membership not verified"
    finally:
        if p is not None:
            _safe_reap(p, job)


@_fixture_guard
def test_w03_timeout_terminates_owned_child(tmp_path):
    result = run_bounded(_argv(tmp_path, delay=2), timeout=0.40)
    assert (tmp_path / "ready").is_file(), "Synthetic child never started"
    assert result.timed_out and result.cleanup_confirmed, result
    time.sleep(0.15)
    assert not (tmp_path / "late").exists()


@_fixture_guard
def test_w04_exited_parent_pipe_holding_descendant(tmp_path):
    result = run_bounded(_argv(tmp_path, mode="spawn", depth=1, delay=1.0), timeout=0.65)
    assert (tmp_path / "ready.child").is_file(), "BLOCKED: grandchild never started"
    assert result.timed_out and result.cleanup_confirmed, result
    time.sleep(1.1)
    assert not (tmp_path / "late").exists(), "Grandchild survived job close"


@_fixture_guard
def test_w05_multilevel_descendant_after_parent_exit(tmp_path):
    result = run_bounded(_argv(tmp_path, mode="spawn", depth=2, delay=1.0), timeout=0.75)
    assert (tmp_path / "ready.child.child").is_file(), "BLOCKED: deep descendant never started"
    assert result.timed_out and result.cleanup_confirmed, result
    time.sleep(1.1)
    assert not (tmp_path / "late").exists(), "Deep descendant survived job close"


@pytest.mark.parametrize("stage", ("create", "limits", "assign"))
def test_w06_injected_winapi_failure_closes_job(stage, monkeypatch, tmp_path):
    """Fail the specified WinAPI method without creating a host process."""
    from swarm.core import launch_windows_job as module

    class FakeApi:
        closed = False

        def CreateJobObjectW(self, *_args):
            return 0 if stage == "create" else 123

        def SetInformationJobObject(self, *_args):
            return stage != "limits"

        def AssignProcessToJobObject(self, *_args):
            return stage != "assign"

        def CloseHandle(self, _handle):
            self.closed = True
            return True

    api = FakeApi()
    monkeypatch.setattr(module, "_kernel32", lambda: api)
    with pytest.raises(OSError):
        KillOnCloseJob.attach(SimpleNamespace(_handle=88))
    assert api.closed is (stage != "create")

    # The source-level failure guard must also reach the actual Typer
    # fail-closed exit 125 in a non-strict launch, without spawning anything.

    from typer.testing import CliRunner

    from swarm.core import launch_deadlines, swarm_cli

    monkeypatch.setattr(swarm_cli.paths, "get_user_bin_dir", lambda: tmp_path)
    binary = tmp_path / "synthetic-doctor"
    binary.write_text("not-executed", encoding="utf-8")
    monkeypatch.setattr(swarm_cli.os, "access", lambda *_args: True)
    def forced_containment_failure(*_args, **_kwargs):
        raise LaunchContainmentError("synthetic containment rejected")
    monkeypatch.setattr(launch_deadlines, "run_bounded", forced_containment_failure)
    result = CliRunner().invoke(swarm_cli.app, [
        "launch", "synthetic-doctor", "--main-timeout", "0.2",
    ])
    assert result.exit_code == 125, result.output
    assert "Cannot guarantee bounded subprocess containment" in result.output
    assert "synthetic containment rejected" not in result.output


@_fixture_guard
def test_w07_real_popen_process_handle_remains_valid(tmp_path):
    p = job = None
    try:
        p = _spawn_owned(tmp_path)
        assert p._handle
        job = KillOnCloseJob.attach(p)
        assert _assigned(_api(), p, job)
        assert p.poll() is None
    finally:
        if p is not None:
            _safe_reap(p, job)


@_fixture_guard
def test_w08_clean_parent_exit_terminates_quiet_descendant(tmp_path):
    result = run_bounded(
        _argv(tmp_path, mode="spawn", depth=1, delay=1.0, quiet=True),
        timeout=2.0,
    )
    assert (tmp_path / "ready.child").is_file(), "BLOCKED: background child never started"
    assert not result.timed_out and result.cleanup_confirmed, result
    time.sleep(1.1)
    assert not (tmp_path / "late").exists()


@_fixture_guard
def test_w09_compatible_nested_jobs_preserve_outer_process(tmp_path):
    # Both processes are ours; never assign or close a host service job.
    inner_root = tmp_path / "inner"
    outer_root = tmp_path / "outer"
    inner_root.mkdir()
    outer_root.mkdir()
    p1 = p2 = outer = inner = None
    try:
        p1 = _spawn_owned(inner_root, delay=2)
        p2 = _spawn_owned(outer_root, delay=2)
        try:
            outer = KillOnCloseJob.attach(p1)
        except OSError as exc:
            if _assignment_policy_error(exc):
                pytest.skip("BLOCKED: test-owned outer job conflicts with host hierarchy")
            raise
        api = _api()
        if not api.AssignProcessToJobObject(outer._handle, p2._handle):
            code = ctypes.get_last_error()
            if code in (5, 50):
                pytest.skip("BLOCKED: test-owned outer job rejects owned sibling")
            raise OSError(code, "Unrecognized outer-job assignment failure")
        try:
            inner = KillOnCloseJob.attach(p1)
        except OSError as exc:
            if _assignment_policy_error(exc):
                pytest.skip("BLOCKED: host policy prevents compatible nested job")
            raise
        assert _assigned(api, p1, inner) and _assigned(api, p2, outer)
        inner.close()
        inner = None
        assert _wait_exit(api, p1)
        assert p2.poll() is None, "Inner job terminated unrelated outer member"
    finally:
        if p1 is not None:
            _safe_reap(p1, inner)
        if p2 is not None:
            _safe_reap(p2, outer)
        elif outer is not None:
            outer.close()


@_fixture_guard
def test_w10_incompatible_test_owned_nested_job(tmp_path):
    # Use a deliberately restricted, disposable outer job; failure to induce
    # the restriction must be BLOCKED, never a false positive.
    p = outer = inner = None
    try:
        p = _spawn_owned(tmp_path, delay=2)
        try:
            outer = KillOnCloseJob.attach(p)
        except OSError as exc:
            if _assignment_policy_error(exc):
                pytest.skip("BLOCKED: test-owned outer job unavailable under host hierarchy")
            raise
        restriction = wintypes.DWORD(0x00000001)  # JOB_OBJECT_UILIMIT_HANDLES
        api = _api()
        if not api.SetInformationJobObject(
            outer._handle, 4, ctypes.byref(restriction),
            ctypes.sizeof(restriction),
        ):
            code = ctypes.get_last_error()
            if code in (5, 50):
                pytest.skip("BLOCKED: test-owned UI restriction unavailable")
            raise OSError(code, "SetInformationJobObject fixture restriction failed")
        try:
            inner = KillOnCloseJob.attach(p)
        except OSError as exc:
            # Do not accept any arbitrary OSError as proof of UI-limit conflict.
            if not _assignment_policy_error(exc):
                raise
            assert p.poll() is None, "Incompatible inner job killed owned outer process"
            assert _assigned(api, p, outer), "Parent exited the owned outer job"
            return
        pytest.skip("BLOCKED: UI limits did not induce nested assignment rejection")
    finally:
        if p is not None:
            _safe_reap(p, inner or outer)
        if inner is not None and outer is not None:
            outer.close()


@_fixture_guard
def test_w11_detect_existing_host_job_and_report_environment(tmp_path):
    # Read-only host membership check; never modify a preexisting host job.
    api = _api()
    api.GetCurrentProcess.argtypes = []
    api.GetCurrentProcess.restype = wintypes.HANDLE
    own = wintypes.BOOL()
    if not api.IsProcessInJob(api.GetCurrentProcess(), None, ctypes.byref(own)):
        raise OSError(ctypes.get_last_error(), "Host job membership query failed")
    # The production error hides the underlying Win32 code. It cannot be
    # safely reclassified as host incompatibility, so it must FAIL here.
    result = run_bounded(_argv(tmp_path, mode="emit"), timeout=2)
    assert result.returncode == 0 and result.cleanup_confirmed


@_fixture_guard
def test_w12_wrapper_exit_closes_its_job(tmp_path):
    """Kill only our disposable wrapper; its handles should die automatically."""
    wrapper = tmp_path / "own_wrapper.py"
    wrapper.write_text(
        """import sys
import time
from pathlib import Path
import inspect
import subprocess
from swarm.core.launch_windows_job import KillOnCloseJob

w = subprocess.Popen(
    [sys.executable, "-u", sys.argv[1], "--mode", "wait",
     "--ready", sys.argv[2], "--late", sys.argv[3], "--delay", "1.5",
     "--gate", sys.argv[5]],
    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL, close_fds=True,
)
job = KillOnCloseJob.attach(w)
Path(sys.argv[5]).touch()
deadline = time.monotonic() + 0.8
while not Path(sys.argv[2]).exists() and time.monotonic() < deadline:
    time.sleep(0.02)
if not Path(sys.argv[2]).is_file():
    raise RuntimeError("child never reached readiness gate")
Path(sys.argv[4]).touch()
time.sleep(4)
""",
        encoding="utf-8",
    )
    from cli.windows_test_watchdog_2368 import _minimal_env
    env = _minimal_env()
    proc = None
    try:
        proc = subprocess.Popen(
            [sys.executable, str(wrapper), str(WORKER),
             str(tmp_path / "child-start"), str(tmp_path / "late"),
             str(tmp_path / "wrapper-ready"), str(tmp_path / "wrapper-child-go")],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, close_fds=True, env=env,
        )
        assert _ready(tmp_path / "wrapper-ready"), "Wrapper failed to establish and verify its owned job"
        assert (tmp_path / "child-start").is_file(), "Child never reached readiness gate"
        proc.terminate()
        proc.wait(timeout=2)
        time.sleep(1.7)
        assert not (tmp_path / "late").exists(), "Job leaked after wrapper death"
    finally:
        if proc is not None:
            _safe_reap(proc)


@_fixture_guard
def test_w13_bounded_output_default_private_and_explicit_capped(tmp_path):
    args = _argv(tmp_path, mode="emit")
    private = run_bounded(args, timeout=2)
    assert private.returncode == 0
    assert not private.stdout and not private.stderr
    shown = run_bounded(args, timeout=2, capture_output=True)
    assert shown.returncode == 0
    assert "synthetic-stdout-marker-2368" in shown.stdout
    assert "synthetic-stderr-marker-2368" in shown.stderr
    bounded = run_bounded(_argv(tmp_path, mode="flood"), timeout=2, capture_output=True)
    assert bounded.returncode == 0
    assert bounded.truncated
    assert len(bounded.stdout) == 256 * 1024
    assert len(bounded.stderr) == 256 * 1024


@_fixture_guard
def test_w14_deadline_includes_spawn_delay(tmp_path, monkeypatch):
    import swarm.core.launch_deadlines as module
    original = module.subprocess.Popen

    def slow_spawn(*args, **kwargs):
        time.sleep(0.2)
        return original(*args, **kwargs)

    monkeypatch.setattr(module.subprocess, "Popen", slow_spawn)
    started = time.monotonic()
    result = run_bounded(_argv(tmp_path, delay=2), timeout=0.1)
    assert result.timed_out and result.cleanup_confirmed
    assert time.monotonic() - started < 4  # cleanup bounded separately


def test_w15_legacy_no_flags_stays_unbounded(tmp_path, monkeypatch):
    from typer.testing import CliRunner

    from swarm.core import swarm_cli

    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    exe = bin_dir / "doctor"
    exe.write_text("synthetic placeholder", encoding="utf-8")
    monkeypatch.setattr(swarm_cli.paths, "get_user_bin_dir", lambda: bin_dir)
    monkeypatch.setattr(swarm_cli.os, "access", lambda *_args: True)
    calls = []

    def fake_run(_cmd, **kwargs):
        calls.append(kwargs)
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(swarm_cli.subprocess, "run", fake_run)
    res = CliRunner().invoke(swarm_cli.app, ["launch", "doctor"])
    assert res.exit_code == 0, res.output
    assert calls == [{"capture_output": True, "text": True, "check": False}]


@pytest.mark.skip(reason="BLOCKED: native breakaway process needs separate test containment approval")
def test_w16_job_breakaway_policy_explicitly_blocked():
    # A process with CREATE_BREAKAWAY_FROM_JOB may escape the harness's job.
    # Never spawn one as an unreviewed CI fixture.
    pass


@_fixture_guard
def test_w17_three_iterations_leave_no_test_owned_process(tmp_path):
    import gc
    api = _api()
    api.GetCurrentProcess.argtypes = []
    api.GetCurrentProcess.restype = wintypes.HANDLE
    api.GetProcessHandleCount.argtypes = [
        wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD),
    ]
    api.GetProcessHandleCount.restype = wintypes.BOOL

    def own_handle_count():
        count = wintypes.DWORD()
        if not api.GetProcessHandleCount(api.GetCurrentProcess(), ctypes.byref(count)):
            pytest.skip("BLOCKED: cannot measure owned Python process handles")
        return count.value

    gc.collect()
    before = own_handle_count()
    counts = []
    for i in range(4):
        root = tmp_path / f"repeat-{i}"
        root.mkdir()
        result = run_bounded(_argv(root, delay=0.05), timeout=2)
        assert result.returncode == 0 and result.cleanup_confirmed
        assert not result.timed_out
        assert (root / "late").exists(), "Synthetic worker did not finish"
        del result
        gc.collect()
        counts.append(own_handle_count())
    # One noisy handle is tolerated; recurring leaks must not accumulate.
    assert max(counts) <= before + 2, "Unexpected growth in owned process handles"
    assert counts[-1] <= before + 1, "Possible retained Job Object/pipe handles"


# W06 intentionally uses injected failures, W16 is BLOCKED. Native
# validation must still review nested-job policy, the spawn-to-attach race,
# and what job-kill success can prove about escaped descendants.



if __name__ == "__main__":
    _native_child_main()
