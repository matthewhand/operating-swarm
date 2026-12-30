"""Windows-only external fixture watchdog for PR #2368.

Source preparation ONLY. No test executes without separate host approval.
The watchdog process owns a kill-on-close Job Object containing ONE synthetic
case subprocess; it closes the job on case completion, parent death or timeout.
The case waits at a file gate until job assignment succeeds. The caller does
not inspect or terminate unrelated host processes or stale PID files.

This controls synthetic fixture descendants, NOT the production Popen-to-job
assignment race. It must never be reused as a general-purpose process launcher.
"""
from __future__ import annotations

import ctypes
import json
import os
import subprocess
import sys
import time
from ctypes import wintypes
from pathlib import Path

MAX_CASE_S = 9.0
POLL_S = 0.025
WAIT_OBJECT_0 = 0
WAIT_TIMEOUT = 0x00000102
WAIT_FAILED = 0xFFFFFFFF
SYNCHRONIZE = 0x00100000
JOB_CLEANUP_WAIT_MS = 1500


def _assignment_policy_error(exc: OSError) -> bool:
    """Recognize only documented assignment failures; never generic errors."""
    raw = getattr(exc, "winerror", None)
    if raw is None:
        raw = getattr(exc, "errno", None)
    # ERROR_INVALID_PARAMETER (87) can signal a defective ABI or argument;
    # it is not independent evidence of unsupported nested jobs.
    return (raw in (5, 50) and
            "AssignProcessToJobObject failed" in str(exc))


def _minimal_env():
    # No full os.environ copy or arbitrary user-supplied env forwarding.
    allow = ("SystemRoot", "WINDIR", "PATH", "TEMP", "TMP")
    env = {name: os.environ[name] for name in allow if name in os.environ}
    project_root = Path(__file__).resolve().parents[2]
    env["PYTHONPATH"] = os.pathsep.join((str(project_root / "src"), str(project_root / "tests")))
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    if os.environ.get("OSWARM_ALLOW_WINDOWS_NATIVE_2368") == "1":
        env["OSWARM_ALLOW_WINDOWS_NATIVE_2368"] = "1"
    return env


def _receipt(path: Path, outcome: str, *, reason: str, exit_code: int | None = None):
    if outcome not in {"PASS", "FAIL", "BLOCKED"}:
        raise ValueError("invalid watchdog outcome")
    # Never record prompts, environment values, stdout, stderr or host paths.
    record = {"outcome": outcome, "reason": reason, "exit_code": exit_code}
    path.write_text(json.dumps(record, sort_keys=True), encoding="utf-8")


def _monitor_parent(api, pid: int):
    api.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    api.OpenProcess.restype = wintypes.HANDLE
    api.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    api.WaitForSingleObject.restype = wintypes.DWORD
    api.CloseHandle.argtypes = [wintypes.HANDLE]
    api.CloseHandle.restype = wintypes.BOOL
    handle = api.OpenProcess(SYNCHRONIZE, False, pid)
    if not handle:
        raise OSError(ctypes.get_last_error(), "Could not open owning parent process")
    return handle


class _BasicJobAccounting(ctypes.Structure):
    """Win32 JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, class 1."""
    _fields_ = [
        ("TotalUserTime", ctypes.c_int64),
        ("TotalKernelTime", ctypes.c_int64),
        ("ThisPeriodTotalUserTime", ctypes.c_int64),
        ("ThisPeriodTotalKernelTime", ctypes.c_int64),
        ("TotalPageFaultCount", ctypes.c_uint32),
        ("TotalProcesses", ctypes.c_uint32),
        ("ActiveProcesses", ctypes.c_uint32),
        ("TotalTerminatedProcesses", ctypes.c_uint32),
    ]


def _terminate_owned_job(api, job) -> bool:
    api.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
    api.TerminateJobObject.restype = wintypes.BOOL
    return bool(api.TerminateJobObject(job._handle, 125))


def _confirm_owned_job_empty(api, job) -> bool:
    """Require zero active assigned members, not just CloseHandle success.

    A job handle is NOT generally signalled when all processes exit.
    Query native active-process accounting after the test's Popen handle has
    been reaped and released; malformed queries or a deadline fail closed.
    """
    api.QueryInformationJobObject.argtypes = [
        wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD,
        ctypes.c_void_p,
    ]
    api.QueryInformationJobObject.restype = wintypes.BOOL
    cutoff = time.monotonic() + JOB_CLEANUP_WAIT_MS / 1000
    while True:
        info = _BasicJobAccounting()
        if not api.QueryInformationJobObject(
            job._handle, 1, ctypes.byref(info), ctypes.sizeof(info), None,
        ):
            return False
        if info.TotalProcesses and info.ActiveProcesses == 0:
            return True
        if time.monotonic() >= cutoff:
            return False
        time.sleep(POLL_S)


def _watch(case: str, root: Path, parent_pid: int):
    # Imported here so even accidental non-Windows imports don't touch WinAPI.
    if os.environ.get("OSWARM_ALLOW_WINDOWS_NATIVE_2368") != "1":
        raise RuntimeError("Native watchdog is not operator-enabled")
    from swarm.core.launch_windows_job import KillOnCloseJob, _kernel32

    api = _kernel32()
    owner = None
    child = None
    job = None
    gate = root / "begin"
    receipt = root / "watchdog.json"
    deadline = time.monotonic() + MAX_CASE_S
    reason = "watchdog-setup-failed"
    result = "FAIL"
    exit_code = None
    try:
        owner = _monitor_parent(api, parent_pid)
        child = subprocess.Popen(
            [sys.executable, "-u",
             str(Path(__file__).with_name("test_windows_launch_job_native_2368.py")),
             "--native-child", case, str(root), str(gate)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            close_fds=True,
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP,
            env=_minimal_env(),
        )
        # Child waits at the gate; no user-supplied worker may spawn pre-assignment.
        try:
            job = KillOnCloseJob.attach(child)
        except OSError as exc:
            # Expected incompatibilities alone can be marked BLOCKED; otherwise FAIL.
            if _assignment_policy_error(exc):
                result, reason = "BLOCKED", "watchdog-nested-job-unavailable"
            else:
                reason = "watchdog-job-assignment-failed"
            return
        api.IsProcessInJob.argtypes = [
            wintypes.HANDLE, wintypes.HANDLE, ctypes.POINTER(wintypes.BOOL),
        ]
        api.IsProcessInJob.restype = wintypes.BOOL
        assigned = wintypes.BOOL()
        if not api.IsProcessInJob(child._handle, job._handle, ctypes.byref(assigned)) or not assigned.value:
            reason = "watchdog-membership-unconfirmed"
            return
        gate.touch()
        while time.monotonic() < deadline:
            parent_wait = api.WaitForSingleObject(owner, 0)
            if parent_wait != WAIT_TIMEOUT:  # FAIL on owner exit or error
                reason = "watchdog-parent-gone-or-unverifiable"
                return
            rc = child.poll()
            if rc is not None:
                exit_code = rc
                outcome = root / "case_result.json"
                if outcome.is_file():
                    try:
                        data = json.loads(outcome.read_text(encoding="utf-8"))
                        if data.get("outcome") in {"PASS", "FAIL", "BLOCKED"}:
                            result, reason = data["outcome"], data.get("reason", "case-finished")
                        else:
                            reason = "malformed-case-result"
                    except (OSError, ValueError):
                        reason = "unreadable-case-result"
                else:
                    reason = "missing-case-result"
                if rc != 0 and result == "PASS":
                    result, reason = "FAIL", "case-process-failed"
                return
            time.sleep(POLL_S)
        reason = "watchdog-case-deadline-exceeded"
    finally:
        # Terminate only our own job, reap our direct Popen handle, then
        # confirm no members remain via JobObjectBasicAccountingInformation.
        # Keep kill-on-close as a fail-safe until all checks finish.
        cleanup = True
        if job is not None:
            try:
                if not _terminate_owned_job(api, job):
                    cleanup = False
            except (OSError, ValueError):
                cleanup = False
        if child is not None:
            try:
                child.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                # Only the watchdog's own Popen handle is eligible.
                try:
                    child.kill()
                    child.wait(timeout=1.0)
                except (OSError, subprocess.TimeoutExpired):
                    cleanup = False
            # An open Popen process HANDLE can keep the accounting process
            # reference alive. Release it only after a confirmed wait.
            if child.returncode is not None:
                try:
                    child._handle.Close()
                except OSError:
                    cleanup = False
            else:
                cleanup = False
        if job is not None:
            try:
                if not _confirm_owned_job_empty(api, job):
                    cleanup = False
            except (OSError, ValueError):
                cleanup = False
            finally:
                try:
                    job.close()
                except OSError:
                    cleanup = False
        if owner is not None and not api.CloseHandle(owner):
            cleanup = False
        if not cleanup:
            result, reason = "FAIL", "watchdog-cleanup-unconfirmed"
        _receipt(receipt, result, reason=reason, exit_code=exit_code)


def guarded_case(case: str, root: Path) -> None:
    """Pytest-side wrapper; never execute the test body outside the watchdog."""
    if sys.platform != "win32":
        raise RuntimeError("native Windows watchdog required")
    import pytest

    # Deliberately no native execution without the distinct operator opt-in.
    if os.environ.get("OSWARM_ALLOW_WINDOWS_NATIVE_2368") != "1":
        pytest.skip("BLOCKED: native Windows test opt-in absent")
    supervisor = subprocess.Popen(
        [sys.executable, "-u", str(Path(__file__)), "--watch",
         case, str(root), str(os.getpid())],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        close_fds=True,
        env=_minimal_env(),
    )
    try:
        cutoff = time.monotonic() + MAX_CASE_S + 5
        while time.monotonic() < cutoff:
            if supervisor.poll() is not None:
                break
            time.sleep(POLL_S)
        else:
            supervisor.kill()  # Kill only our own watchdog Popen handle.
            supervisor.wait(timeout=2)
            pytest.fail("watchdog failed to finish inside its bounded lease")
        receipt = root / "watchdog.json"
        assert receipt.exists(), "watchdog exited without an outcome/cleanup receipt"
        data = json.loads(receipt.read_text(encoding="utf-8"))
        if data.get("outcome") == "BLOCKED":
            pytest.skip("BLOCKED: " + data.get("reason", "unknown"))
        assert data.get("outcome") == "PASS", data.get("reason", "watchdog-failed")
    finally:
        if supervisor.poll() is None:
            supervisor.kill()  # Never kill by global PID/image name.
            supervisor.wait(timeout=2)


def _entry():
    if len(sys.argv) != 5 or sys.argv[1] != "--watch":
        raise SystemExit("Internal fixture watchdog only")
    _, _mode, case, root, parent_pid = sys.argv
    _watch(case, Path(root), int(parent_pid))


if __name__ == "__main__":
    _entry()
