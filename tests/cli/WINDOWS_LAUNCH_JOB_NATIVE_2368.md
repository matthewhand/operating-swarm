# PR #2368 — Native Windows fixture acceptance plan (NOT EXECUTED)

This document describes test-only source for the private, unmerged PR #2368.
It is not evidence of native Windows correctness. Separate owner approval
must name a Windows host and a low-load execution window.

## Assets and two independent collection guards

- test_windows_launch_job_native_2368.py: 17 native-only W01-W17 scenarios.
- windows_launch_worker_2368.py: synthetic-only Python helper, scoped to
  unique pytest temporary directories.
- windows_test_watchdog_2368.py: separate run-owned kill-on-close watchdog,
  with test case launch-gating and parent-handle monitoring; NOT yet executed.
- Native tests require both a Windows interpreter (sys.platform == win32)
  and OSWARM_ALLOW_WINDOWS_NATIVE_2368=1. Without both they skip.
- The environment variable does NOT replace explicit host-specific approval.
- No model, network call, login, service change, download, package install,
  production invocation or global process scan is part of the fixtures.
- Own only processes started via Popen and handles created by the fixture.
  Never terminate by image name or PID read from a stale file.
- A future authorised execution needs one pytest worker, an external run-owned
  process-handle watchdog (fixture source now present, a 9-second case
  lease plus up to 5 seconds for cleanup/reporting), and an independently
  supervised suite limit sized for the approved set of cases. Neither has been
  executed; suite-level independent supervision still requires approval.
- W16 (breakaway) is deliberately skipped. It needs a separately approved
  escape-safe harness because CREATE_BREAKAWAY_FROM_JOB may escape ownership.

## Native regression matrix — planned, not passing claims

| ID | Scenario | Expected evidence |
|----|----------|-------------------|
| W01 | Native Win64 structure/WinAPI ABI | Correct sizes, offsets, flags, signatures |
| W02 | Real child assignment | IsProcessInJob(child, owned job) true |
| W03 | Deadline kill-on-close | Owned waiting child stops, timeout |
| W04 | Parent exits, pipe-holding descendant | No delayed grandchild marker |
| W05 | Two-level descendants | No delayed descendant marker |
| W06 | WinAPI failure injection | Raise failure, close owned handle; injected not natural |
| W07 | Native process handle validity | Live _handle still valid and assigned |
| W08 | Success with quiet descendant | Close job, terminate assigned background child |
| W09 | Compatible nested test-owned jobs | Inner close stops inner, outer sibling remains |
| W10 | Incompatible nested restriction | Safe failure, otherwise BLOCKED |
| W11 | Host-job membership detection | Read only, unsupported nesting BLOCKED |
| W12 | Abrupt wrapper termination | Last job handle closes, no delayed marker |
| W13 | Output suppression and cap | Private default, explicit capped output |
| W14 | Popen startup delay | Charged to deadline, cleanup noted separately |
| W15 | Legacy no-timeout flags | Original subprocess.run call signature |
| W16 | Job breakaway | BLOCKED pending additional escape-safe approval |
| W17 | Four bounded repetitions | Successful exits, bounded test-owned handle count |

## Limitations / approval requirements

A normal Windows Popen launches before Job Object assignment. These fixtures
do not prove the startup-to-assignment race is absent. Nested job membership,
UI restrictions and breakaway are policy-dependent; SKIP/BLOCKED is not PASS.
Last-handle-close applies only to members of the owned job, not to processes
which have escaped it. Cleanup grace may extend wall-clock beyond a timeout.

Before execution: inspect 64-bit Windows OS build, Python version, current
job membership, available temp resources and approved test host. The runner
must separately enforce bounded per-case/suite deadlines and use only owned
process handles for cleanup. Record only per-W-ID PASS/FAIL/BLOCKED, elapsed
time, sanitized WinAPI error category and own-handle counts. Do not record
secrets, environment values, full argv, prompts, raw output or HOME paths.

Preparation authorisation permits adding these files to the isolated draft.
It does not permit Windows execution, CI reruns, models, merges, deployments,
restarts, or modification of existing host services.

## Source-only safety hardening following independent review

The guarded native fixture module now delegates process-owning scenarios
(W02-W05, W07-W14, W17) to a **separate watchdog process** implemented in
windows_test_watchdog_2368.py. A case subprocess waits at a readiness gate
until that watchdog creates its own kill-on-close Job Object, assigns the
case, and verifies native IsProcessInJob membership. A bounded watchdog
lease and an opened *parent process handle* cause the watchdog to close
the owned job when its parent dies, when the case ends, or when its deadline
expires. Killing the watchdog also closes its non-inheritable job handle.
This restricts fixture cleanup to the processes assigned to its own job.

W04/W05/W08 now require a child/grandchild readiness marker. The worker
does not let the parent exit until its child has reported readiness; W12's
nested wrapper additionally gates its child until its own Job Object is
attached. These markers demonstrate code execution, not by themselves
proof that a process remained alive at the moment of termination. W12
unready/failed wrappers now FAIL and are contained by the outer watchdog,
rather than SKIP with an untracked child.

W09 includes both Popen calls inside the cleanup block. W09/W10 and the
watchdog classify only recognized AssignProcessToJobObject errors by
numeric errno/winerror AND operation before returning BLOCKED; other
failures must FAIL. W11 now treats unknown production containment
failures as FAIL, not an assumed host policy. W06 additionally asserts
the mocked non-strict Typer launch produces exit 125 and no raw exception
message. W17 compares handle counts after successive synthetic cases
with a much stricter tolerance.

**These changes have been statically inspected only; native outcomes are
not established.** The parent/child gate is not an atomic production
CREATE_SUSPENDED implementation, and the guardian does not sandbox other
uncontrolled programs. Native execution requires distinct approval,
an independent review of the new watchdog code, Windows API and nested-job
limits, and the prior host-specific resource gate. W16 remains BLOCKED.

## Watchdog receipt hardening (source-only; still NOT executed)

A completed case may claim PASS only after the watchdog calls
`TerminateJobObject` on its **own** Job Object while retaining its handle,
reaps the direct Popen-owned child and releases its process handle, then
polls `QueryInformationJobObject(JobObjectBasicAccountingInformation)` until
`ActiveProcesses == 0` with nonzero `TotalProcesses` (up to 1.5 seconds).
A generic `WaitForSingleObject(job)` is **not** a valid substitute:
Microsoft documents job signalling under specific end-of-job time-limit
conditions, not for ordinary cleanup. The watchdog must then close its own
job and its parent-monitor handle. API errors, unknown outcomes or a
nonzero active-process count mean FAIL, never PASS. This verifies only
assigned members; a breakaway process would not be covered. The same
bounded termination is attempted for FAIL and BLOCKED receipts.

Windows error 87 (invalid parameter) is no longer accepted as proof of
environmental assignment incompatibility. W09/W10/W11 reject unknown API
failures rather than silently treating them as BLOCKED. A separate review
and operator-approved Windows execution are still needed before any
runtime safety claims; no Windows tests were executed for these edits.
