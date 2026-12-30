#!/usr/bin/env python3
"""Measure the backend gate's per-test failure distribution across N runs.

Why this exists
---------------
The backend gate is a single ``pytest`` exit code, and every claim about "the
N pre-existing failures" that circulated in review was a human reading one run's
terminal. Those numbers were never checked, and they were wrong: on a pinned
``origin/main`` commit, in an isolated worktree with its own virtualenv, five
whole-tree runs produced *the same two failures every time*, while the number in
circulation was five, then seven.

A single run cannot tell the two cases apart, and they mean opposite things:

* a test that fails in **every** run is a real, deterministic defect. It is red
  for a reason, and the reason is the same reason next time.
* a test that fails in **some** runs is nondeterministic. A red run does not
  identify a regression, so "it was already broken" and "you broke it" are both
  unfalsifiable, and re-running until green is the rational move -- which is
  exactly how a regression gets waved through.

Only the second kind makes the gate untrustworthy, and only a multi-run
measurement can name it. So this runs the gate N times, records the failing
test IDs per run, and reports the two kinds separately.

  # measure and classify (defaults to 5 runs, which is where "it moves" shows)
  python scripts/measure_gate_flakes.py

  # narrower, or with extra pytest flags
  python scripts/measure_gate_flakes.py -n 9 -- pytest tests/core --no-cov

  # classify runs someone already collected (no re-running)
  python scripts/measure_gate_flakes.py --from-xml artifacts/gate-runs/

Provenance is recorded with every run, and a run whose ``swarm`` package
resolved outside the checkout is **discarded**, not counted. That is not
defensive bookkeeping: a worktree that reuses another checkout's virtualenv
inherits its ``.pth``, which puts the *other* checkout's ``src/`` on
``sys.path``. The suite then passes while testing a tree nobody is looking at,
and the tests that notice the difference fail in a way that reads exactly like a
flake. Measured, that produced two failures of the measurement's own making --
so a harness that counted them would be reporting its own contamination as a
finding.

Fails closed
------------
Fewer than two runs cannot classify anything, so ``-n 1`` is a usage error
rather than a clean report. A run whose XML is missing or unreadable is a
failure that names the run, never a silently dropped data point -- the same
"refuse to measure what you cannot read" rule as the coverage ratchet. And the
exit code is 1 whenever any test failed in some runs and passed in others: that
is the thing this script exists to make impossible to argue with.

The ordering seed
------------------
Five runs in the gate's natural order can hide an order-dependent failure
entirely -- that is what five were measured at, and they agreed exactly. So the
runs this script takes are expected to include ``--order-seed``, which
``tests/conftest.py`` implements as a seeded shuffle: the same seed replays the
same order, so a failure it finds comes back reproducible. ``pytest-randomly``
would do this and more, and was not taken: it reshuffles every run by default,
which changes the gate's order on every invocation and makes a red run harder to
replay, not easier. One opt-in flag, deterministic, does the job.

This is a diagnostic, not a gate. A deterministic pre-existing failure exits 0
here on purpose -- those are real defects with real causes, and hiding them
behind "the flake checker says 0" would trade a known problem for an unknown
one. Run it when a merge decision turns on the word "pre-existing".
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]

#: Two runs is the floor at which "fails sometimes" and "fails always" are
#: different statements. One run makes both identical by construction.
MIN_RUNS = 2

#: Tags junit-xml uses for "this test did not pass, and was not a skip".
FAILURE_TAGS = ("failure", "error")


class MeasurementError(RuntimeError):
    """The measurement could not be taken or read. Always a failure."""


@dataclass
class Run:
    """One whole-tree gate run and what it recorded."""

    index: int
    junit_xml: Path
    failures: list[str] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)
    tests: int = 0
    provenance: dict = field(default_factory=dict)


# --------------------------------------------------------------------------
# provenance
# --------------------------------------------------------------------------


def read_provenance() -> dict:
    """Where did the code under test actually come from?

    ``swarm.__file__`` is the answer that matters: the editable install writes
    a ``.pth`` holding an *absolute* path, so a virtualenv built for one
    checkout resolves another checkout's ``src/`` without any warning. Comparing
    it against the tree under test is what distinguishes "the gate is red" from
    "the gate measured something else".
    """
    probe = (
        "import json, pathlib, sys\n"
        "import swarm\n"
        "print(json.dumps({\n"
        "    'swarm_file': str(pathlib.Path(swarm.__file__).resolve()),\n"
        "    'repo_root': str(pathlib.Path(sys.argv[1]).resolve()),\n"
        "    'executable': sys.executable,\n"
        "}))\n"
    )
    result = subprocess.run(
        [sys.executable, "-c", probe, str(REPO_ROOT)],
        capture_output=True,
        text=True,
        cwd=str(REPO_ROOT),
        check=False,
    )
    if result.returncode != 0:
        raise MeasurementError(
            f"gate-flakes: cannot resolve the package under test "
            f"({result.stderr.strip().splitlines()[-1] if result.stderr.strip() else 'no output'})"
        )
    try:
        return json.loads(result.stdout.strip().splitlines()[-1])
    except (ValueError, IndexError) as exc:
        raise MeasurementError(f"gate-flakes: unreadable provenance: {result.stdout!r}") from exc


def contamination(provenance: dict) -> str:
    """A non-empty reason if this run tested something other than ``REPO_ROOT``.

    Empty string means the run is usable. Both checks are needed: the resolved
    file is the authority, and it is only meaningful next to the root it was
    resolved against.
    """
    repo_root = Path(provenance.get("repo_root", REPO_ROOT)).resolve()
    swarm_file = provenance.get("swarm_file")
    if not swarm_file:
        return "the provenance probe did not report a swarm package location"
    resolved = Path(swarm_file).resolve()
    if not resolved.is_relative_to(repo_root):
        # Say which tree, because "somewhere else" is not actionable and the
        # whole point is that the reader has to fix this before the numbers mean
        # anything.
        return (
            f"the package under test resolved to {resolved}, which is outside "
            f"{repo_root}. This is what an editable-install .pth does when a "
            f"worktree reuses another checkout's virtualenv: give this tree its "
            f"own virtualenv (`uv sync`) and the failures attributed to flake "
            f"disappear."
        )
    return ""


# --------------------------------------------------------------------------
# reading a run
# --------------------------------------------------------------------------


def parse_junit_xml(path: Path) -> tuple[list[str], list[str], int]:
    """``(failures, errors, test_count)`` from one junit-xml report."""
    if not path.is_file():
        raise MeasurementError(f"gate-flakes: {path} does not exist")
    try:
        root = ET.parse(path).getroot()
    except ET.ParseError as exc:
        raise MeasurementError(f"gate-flakes: {path.name} is not valid XML: {exc}") from exc

    failures: list[str] = []
    errors: list[str] = []
    total = 0
    for suite in root.iter("testsuite"):
        for case in suite.iter("testcase"):
            total += 1
            node_id = f"{case.get('classname')}::{case.get('name')}"
            tags = {child.tag for child in case}
            if tags & set(FAILURE_TAGS):
                bucket = errors if "error" in tags else failures
                bucket.append(node_id)
    return sorted(failures), sorted(errors), total


def load_run(index: int, junit_xml: Path) -> Run:
    failures, errors, total = parse_junit_xml(junit_xml)
    if total == 0:
        raise MeasurementError(
            f"gate-flakes: run {index} ({junit_xml.name}) recorded 0 tests. A run that "
            f"measured nothing cannot be classified, and reporting it as clean would "
            f"be a lie with a number attached."
        )
    meta_path = junit_xml.with_suffix(".provenance.json")
    provenance: dict = {}
    if meta_path.is_file():
        try:
            provenance = json.loads(meta_path.read_text(encoding="utf-8"))
        except ValueError as exc:
            raise MeasurementError(f"gate-flakes: {meta_path.name} is not valid JSON: {exc}") from exc
    return Run(
        index=index,
        junit_xml=junit_xml,
        failures=failures,
        errors=errors,
        tests=total,
        provenance=provenance,
    )


# --------------------------------------------------------------------------
# classification
# --------------------------------------------------------------------------


def classify(runs: list[Run]) -> tuple[dict[str, int], list[str], list[str]]:
    """``(per_test, always, sometimes)`` -- the shape the whole script exists for.

    ``always`` is a test that failed in every run: deterministic, a real defect
    with one cause. ``sometimes`` is a test that failed in some runs and passed
    in others: the gate is untrustworthy for exactly that test, and nothing else
    in the report needs fixing before a merge decision can be made.
    """
    counts: dict[str, int] = {}
    for run in runs:
        for node_id in set(run.failures) | set(run.errors):
            counts[node_id] = counts.get(node_id, 0) + 1
    total = len(runs)
    always = sorted(name for name, n in counts.items() if n == total)
    sometimes = sorted(name for name, n in counts.items() if 0 < n < total)
    return counts, always, sometimes


def render(runs: list[Run], counts: dict[str, int], always: list[str], sometimes: list[str]) -> str:
    total = len(runs)
    lines = [
        f"gate-flakes: {total} run(s), "
        f"{runs[0].tests} tests each",
        "",
    ]
    per_run = ", ".join(f"run{r.index}={len(set(r.failures) | set(r.errors))}" for r in runs)
    lines.append(f"failures per run: {per_run}")
    lines.append("")

    if always:
        lines.append(f"DETERMINISTIC ({len(always)}) - failed in all {total} runs:")
        lines.extend(f"  {total}/{total}  {name}" for name in always)
        lines.append("")
    if sometimes:
        lines.append(f"NONDETERMINISTIC ({len(sometimes)}) - failed in some runs, passed in others:")
        lines.extend(f"  {counts[name]}/{total}  {name}" for name in sometimes)
        lines.append("")
    if not always and not sometimes:
        lines.append("No failures in any run.")
        lines.append("")

    lines.append("per-test distribution (failures / runs):")
    for name in sorted(counts, key=lambda n: (-counts[n], n)):
        lines.append(f"  {counts[name]}/{total}  {name}")
    return "\n".join(lines)


# --------------------------------------------------------------------------
# running the gate
# --------------------------------------------------------------------------


def git_describe() -> str:
    result = subprocess.run(
        ["git", "rev-parse", "--short", "HEAD"],
        capture_output=True,
        text=True,
        cwd=str(REPO_ROOT),
        check=False,
    )
    return result.stdout.strip() if result.returncode == 0 else "unknown"


def run_gate_once(index: int, out_dir: Path, pytest_args: list[str]) -> Run:
    """One gate run with its junit-xml and provenance written next to it."""
    junit_xml = out_dir / f"run{index}.xml"
    cmd = [
        sys.executable,
        "-m",
        "pytest",
        f"--junit-xml={junit_xml}",
        *pytest_args,
    ]
    result = subprocess.run(cmd, cwd=str(REPO_ROOT), check=False)
    provenance = read_provenance()
    (out_dir / f"run{index}.provenance.json").write_text(
        json.dumps(provenance, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    run = load_run(index, junit_xml)
    reason = contamination(provenance)
    if reason:
        raise MeasurementError(f"gate-flakes: run {index} measured the wrong tree: {reason}")
    print(
        f"  run {index}: {len(set(run.failures) | set(run.errors))} failing "
        f"of {run.tests} (pytest exit {result.returncode})",
        flush=True,
    )
    return run


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Run the backend gate N times and report each test's failure "
            "distribution, separating deterministic failures from flaky ones."
        )
    )
    parser.add_argument(
        "-n",
        "--runs",
        type=int,
        default=5,
        help="how many gate runs to measure (default: %(default)s; minimum 2)",
    )
    parser.add_argument(
        "--from-xml",
        type=Path,
        default=None,
        help="classify junit-xml reports already on disk instead of re-running the gate",
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=REPO_ROOT / "artifacts" / "gate-flake-runs",
        help="where run reports are written (default: %(default)s)",
    )
    parser.add_argument(
        "--json",
        type=Path,
        default=None,
        help="also write the distribution as JSON to this path",
    )
    parser.add_argument(
        "pytest_args",
        nargs="*",
        help="arguments forwarded to pytest (prefix with -- to separate them)",
    )
    args = parser.parse_args(argv)

    if args.runs < MIN_RUNS:
        parser.error(
            f"-n {args.runs} cannot classify anything: with a single run, "
            f"'fails every time' and 'fails sometimes' are the same statement. "
            f"Use at least {MIN_RUNS}."
        )

    if args.from_xml is not None:
        paths = sorted(args.from_xml.glob("*.xml"))
        if len(paths) < MIN_RUNS:
            parser.error(
                f"{args.from_xml} holds {len(paths)} junit-xml report(s); "
                f"at least {MIN_RUNS} are needed to classify anything."
            )
        runs = [load_run(i, path) for i, path in enumerate(paths, start=1)]
        print(f"gate-flakes: classified {len(runs)} existing report(s) from {args.from_xml}")
    else:
        out_dir = args.out
        out_dir.mkdir(parents=True, exist_ok=True)
        for stale in out_dir.glob("run*.xml"):
            stale.unlink()
        print(
            f"gate-flakes: measuring {args.runs} run(s) of the gate at "
            f"{git_describe()} in {REPO_ROOT}\n"
            f"gate-flakes: writing reports to {out_dir}"
        )
        runs = [
            run_gate_once(i, out_dir, list(args.pytest_args))
            for i in range(1, args.runs + 1)
        ]

    counts, always, sometimes = classify(runs)
    print()
    print(render(runs, counts, always, sometimes))

    if args.json is not None:
        args.json.parent.mkdir(parents=True, exist_ok=True)
        args.json.write_text(
            json.dumps(
                {
                    "runs": len(runs),
                    "tests_per_run": runs[0].tests,
                    "commit": git_describe(),
                    "deterministic": always,
                    "nondeterministic": sometimes,
                    "per_test": counts,
                },
                indent=2,
                sort_keys=True,
            )
            + "\n",
            encoding="utf-8",
        )
        print(f"\ngate-flakes: distribution written to {args.json}")

    if sometimes:
        print(
            f"gate-flakes: FAIL - {len(sometimes)} test(s) are nondeterministic across "
            f"{len(runs)} runs. Until they are fixed, a red gate does not identify a "
            f"regression and a green gate is partly luck.",
            file=sys.stderr,
        )
        return 1

    if always:
        print(
            f"gate-flakes: PASS - no nondeterminism in {len(runs)} runs. "
            f"{len(always)} test(s) fail deterministically, which is a real defect "
            f"with one cause, not a flake."
        )
        return 0

    print(f"gate-flakes: PASS - no failures in {len(runs)} runs.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
