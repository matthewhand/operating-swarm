"""A measured-layout gate that never measured must not be reported as a failure.

The situation
-------------
``npm run measure:ci`` runs each ``scripts/measure-*.mjs`` harness and prints one
summary. For a long time that summary had a single failure bucket, and a harness
that *threw* went into it:

    measure:ci: FAIL composer-dead-zone-1946 exited 1
    measure:ci: FAIL — 3/7 measured-layout gate(s) failed: rail-chrome, chat-chrome,
    composer-dead-zone-1946

Read that line and three gates measured layout and found it broken. One of them
had not: ``composer-dead-zone-1946`` blocked on a selector that tier preferences
had made absent, a 30s timeout stood in for a result, and the throw killed the
process before a single measurement printed. The count was arithmetically right —
three gates did exit non-zero — and the sentence attached to it was false, and
it attributed a layout regression to a gate that produced no evidence.

This is the same disease as a gate that passes without measuring, facing the other
way: not absence-is-green, but absence-is-red, filed under a heading that asserts
the measurement happened. It is worse than a plain miscount because the number is
right. Anyone reading the summary has to take the claim on trust, and the claim is
the one thing the run did not establish.

Why this file is a pytest and not a vitest
------------------------------------------
The runner is ``scripts/measure-ci.mjs`` — Node, outside ``src/``, outside the
vitest ``include`` glob (``src/**/*.{test,spec}.{ts,tsx}``). So no vitest file can
import the runner or the classifier it calls without either widening that glob or
duplicating the logic in TypeScript. A copy is worse than nothing here: the bug
being guarded is precisely a divergence between the summary's wording and the
runner's behaviour, and a re-implementation would diverge from the moment it was
written.

So this drives the REAL runner and the REAL classifier with Node, from pytest.
Both are skipped, not failed, when Node is absent — the backend suite must not
depend on a toolchain it does not own.

What is asserted here, and what is deliberately not
---------------------------------------------------
Asserted: that a harness which throws, which is killed, which cannot start, or
which exits without printing a verdict is classified ``no-measurement`` and is
reported in its own bucket, never inside the measured-failure count; that a
harness which does print a verdict is classified by that verdict; and that the
summary states both numbers separately.

Not asserted: any particular wording of the summary, and any literal inside a
harness. Both would fail for reasons that have nothing to do with whether the
runner tells the truth, which is the disease this repository already documents at
length. The assertions below read behaviour from a subprocess and read the gate
LIST structurally.

Where the gates under test live
-------------------------------
Making a gate misbehave means replacing the contents of a harness, and a harness
is a tracked file in the checkout. So the fixture that hands the runner a
misbehaving gate does not hand it the tracked one: it copies `webui/frontend`
into a private directory for that one invocation and mutates the copy. Everything
the runner reads or writes -- `src`, `scripts`, and the BUILT `dist` the run
refuses to start without -- is inside that copy, and `node_modules` is the one
thing linked rather than duplicated, because it is a dependency tree no gate
writes to.

The alternative was measured, not assumed: while these tests ran against the
checkout, `git status` in another process reported
`webui/frontend/scripts/measure-pinned-grid.mjs` as modified, `git diff` showed
the whole 366-line harness replaced by a one-line `throw`, and the file was 51
bytes on disk. The restore lives in a fixture teardown, so a run that is killed
before teardown leaves the tracked bytes corrupted with nothing to put them
back. ``TestTheGateFixtureOwnsACopyNotTheCheckout`` below is the regression for
that, and it is about the FIXTURE: the path it yields is outside the repository,
and an injected probe leaves every byte under `webui/frontend/scripts/` alone.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
FRONTEND = REPO / "webui" / "frontend"
SCRIPTS = FRONTEND / "scripts"
RUNNER = SCRIPTS / "measure-ci.mjs"
CLASSIFIER = SCRIPTS / "measureGateOutcome.mjs"

NODE = shutil.which("node")
needs_node = pytest.mark.skipif(NODE is None, reason="node is required to drive the measured-layout runner")

# Exactly what Node prints when a harness dies on an uncaught exception, and the
# harness stack frame that goes with it. Copied from a real #1946 run rather
# than invented, because the classifier's whole job is to recognise this shape.
THREW_STDERR = (
    "node:internal/modules/run_main:123\n"
    "    triggerUncaughtException(\n"
    "\n"
    "page.waitForSelector: Timeout 30000ms exceeded.\n"
    "    at main (/app/webui/frontend/scripts/measure-composer-dead-zone-1946.mjs:575:18)\n"
)

# The two probes injected into a gate, shared by the end-to-end run and by the
# fixture's own regression below so that both inject exactly the same bytes. The
# first dies before it measures anything; the second exits green having measured
# nothing. `measureGateOutcome.mjs` must call both `no-measurement`, and neither
# may reach the tracked harness.
THROWING_PROBE = 'throw new Error("the probe element never mounted")\n'
SILENT_PROBE = "process.exitCode = 0\n"

# What a staged frontend copy leaves behind. `node_modules` is linked rather than
# copied (see `_stage_frontend`), and the rest is scratch: each harness
# vite-builds a throwaway probe page into a dot-directory beside the sources it
# measures, so those are artefacts of an earlier run and this copy rebuilds its
# own. `dist` is NOT in this list — the built bundle is what several gates
# measure, so it is copied when the caller wants it and left out when the caller
# is staging the no-build path.
_STAGING_IGNORES = (
    "node_modules",
    "test-results",
    "playwright-report",
    ".playwright",
    "e2e-screenshots",
    ".*-probe*",
    ".composer-*",
    ".chat-*",
    "dist.bak*",
)


def _stage_frontend(root: Path, *, keep_build: bool) -> Path:
    """Copy the frontend into `root/frontend` for a runner under test.

    One copy per invocation, never a shared one: two tests writing probes into
    the same staging tree are each other's interrupted run, which is the failure
    this staging exists to remove.

    `keep_build` decides whether the BUILT `dist` comes along, and the gate run
    needs it. `measure-ci.mjs` refuses to start without a stylesheet at
    `dist/assets/*.css`, and five of the registered harnesses — rail-chrome,
    rail-feedback, rail-search-inset, agent-pill-glyphs and rail-label-lines —
    measure that compiled bundle rather than `src/index.css`, three of them by
    `readdirSync('dist/assets')` relative to the working directory the runner
    gives them. Copying it is what keeps the staged run measuring the bytes a
    browser would actually serve instead of a fixture.

    `node_modules` is the single item linked rather than duplicated: it is a
    dependency tree of hundreds of megabytes that no gate writes to, so a
    symlink keeps vite resolving the same install the repository uses without
    giving the run a second copy to keep in sync. Everything else is copied
    verbatim, so a harness that writes into its own tree — fifteen of the
    registered gates create directories as they run — writes into the copy.
    """
    ignore = list(_STAGING_IGNORES) + ([] if keep_build else ["dist"])
    staging = root / "frontend"
    shutil.copytree(FRONTEND, staging, ignore=shutil.ignore_patterns(*ignore), symlinks=True)
    if (FRONTEND / "node_modules").is_dir():
        os.symlink(FRONTEND / "node_modules", staging / "node_modules", target_is_directory=True)
    assert (staging / "scripts" / "measure-ci.mjs").is_file(), (
        "the staged tree has no runner: the copy is wrong, not the runner's verdict"
    )
    return staging


def _script_digests() -> dict[str, str]:
    """Every file under `webui/frontend/scripts/`, hashed.

    The property is about BYTES and about the whole directory, not about the one
    file this file used to corrupt: a fixture that wrote somewhere else, or a
    harness that rewrote a neighbour, has to be caught too. One digest per file,
    keyed by path relative to the directory, so a failure names the file that
    moved instead of reporting that some bytes differ somewhere.
    """
    return {
        str(path.relative_to(SCRIPTS)): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in sorted(SCRIPTS.rglob("*"))
        if path.is_file()
    }


def _assert_scripts_unchanged(before: dict[str, str], label: str) -> None:
    after = _script_digests()
    # The symmetric difference reports an addition, a deletion and a changed
    # digest as the same fact — which is what "those bytes changed" means here.
    moved = sorted({path for path, _ in set(before.items()) ^ set(after.items())})
    assert not moved, (
        f"the {label} changed repository bytes under {SCRIPTS.relative_to(REPO)}: {moved}"
    )


@pytest.fixture
def staged_frontend(tmp_path_factory) -> Path:
    """A private copy of the frontend for ONE invocation of the runner."""
    return _stage_frontend(tmp_path_factory.mktemp("measured-gate-stage"), keep_build=True)


@pytest.fixture
def gate(staged_frontend) -> Path:
    """A real gate the runner invokes — a copy, never the tracked harness.

    The copy is byte-identical to the tracked harness until a test overwrites it,
    so the gate under test is still the gate the repository holds, and the only
    thing this fixture can damage is a directory pytest deletes.
    """
    return staged_frontend / "scripts" / "measure-pinned-grid.mjs"


def _reporting_probe(script: str, verdict: str) -> str:
    """A real child process with an independently observable execution receipt."""
    receipt = (
        "console.log('runner-child ' + JSON.stringify({script: "
        + json.dumps(script)
        + ", cwd: process.cwd()}))\n"
    )
    return receipt + verdict


@pytest.fixture
def reporting_frontend(staged_frontend):
    """Control child outcomes without changing the real runner or its registry.

    These tests measure subprocess reporting, not geometry. The complete built
    layout checkpoint remains `npm run measure:ci`; running it again for every
    injected reporting failure obscures the subject and exceeded the test guard.
    Every registered script still executes in order, inside a private copy.
    """
    before = _script_digests()
    scripts = staged_frontend / "scripts"
    owners = {
        name: (scripts / name).read_bytes()
        for name in ("measure-ci.mjs", "measureGateOutcome.mjs", "measureGates.mjs")
    }
    result = subprocess.run(
        [NODE, "--input-type=module", "-e",
         "import {GATES} from './scripts/measureGates.mjs'; console.log(JSON.stringify(GATES))"],
        cwd=staged_frontend, capture_output=True, text=True, check=True, timeout=600,
    )
    registry = json.loads(result.stdout)
    assert registry and len({row["script"] for row in registry}) == len(registry)
    for row in registry:
        (scripts / row["script"]).write_text(
            _reporting_probe(row["script"], "console.log('PASS')\n"), encoding="utf-8",
        )
    assert all((scripts / name).read_bytes() == original for name, original in owners.items())
    _assert_scripts_unchanged(before, "reporting fixture injection")
    try:
        yield staged_frontend, registry
    finally:
        _assert_scripts_unchanged(before, "reporting fixture execution")


def _classify(cases: list[dict]) -> list[dict]:
    """Ask the real classifier about synthetic harness runs.

    ``measureGateOutcome.mjs`` runs as a CLI when invoked directly (see the
    ``import.meta.url`` guard at its foot), which is what makes it drivable from
    here without a bundler or a module loader.
    """
    out = subprocess.run(
        [NODE, str(CLASSIFIER), json.dumps(cases)],
        capture_output=True,
        text=True,
        check=True,
        cwd=FRONTEND,
    )
    rows = []
    for line in out.stdout.splitlines():
        label, outcome, reason = line.split("\t", 2)
        rows.append({"label": label, "outcome": outcome, "reason": reason})
    return rows


@needs_node
class TestClassifierTellsSilenceFromFailure:
    """The distinction itself: measured-and-failed vs produced-nothing."""

    def test_a_thrown_harness_is_no_measurement_not_a_failure(self):
        # The exact #1946 shape. The exit status is 1, which is ALSO what a
        # harness that measured a regression exits — so the status alone cannot
        # be the discriminator, and this is the case that makes the point.
        (row,) = _classify([{"label": "x", "status": 1, "stdout": "", "stderr": THREW_STDERR}])
        assert row["outcome"] == "no-measurement"
        # Said in terms a reader can act on, not as a bare enum.
        assert "nothing" in row["reason"]

    def test_a_harness_that_measured_a_regression_is_a_failure(self):
        (row,) = _classify(
            [{"label": "x", "status": 1, "stdout": "\nFAIL\n  - [phone 320px] the row paints 12px past", "stderr": ""}]
        )
        assert row["outcome"] == "fail"
        assert "measured" in row["reason"]

    def test_a_green_harness_is_a_pass(self):
        (row,) = _classify([{"label": "x", "status": 0, "stdout": "\nPASS: every claim held", "stderr": ""}])
        assert row["outcome"] == "pass"

    def test_verdict_position_is_not_load_bearing(self):
        # `measure-agents-page-avatar-1858` prefixes its verdict with its own
        # name; the others open the line with PASS/FAIL. A classifier that
        # anchored on the start of a line would read that one as silent — and
        # would then report a green gate as having measured nothing.
        (prefixed,) = _classify(
            [{"label": "x", "status": 0, "stdout": "measure-agents-page-avatar-1858: PASS", "stderr": ""}]
        )
        assert prefixed["outcome"] == "pass"

    def test_exit_zero_with_no_verdict_is_still_no_measurement(self):
        # The absence-is-green case. Nothing printed and nothing thrown, status
        # 0: the harness could not find its probe element, found no claim to
        # check, and returned. Reading status alone calls this a pass.
        (row,) = _classify([{"label": "x", "status": 0, "stdout": "", "stderr": ""}])
        assert row["outcome"] == "no-measurement"
        assert "nothing" in row["reason"]

    def test_a_killed_harness_is_no_measurement(self):
        (row,) = _classify([{"label": "x", "status": None, "signal": "SIGTERM", "stdout": "", "stderr": ""}])
        assert row["outcome"] == "no-measurement"
        assert "SIGTERM" in row["reason"]

    def test_a_harness_that_cannot_start_is_no_measurement(self):
        (row,) = _classify([{"label": "x", "error": {"message": "spawnSync node ENOENT"}}])
        assert row["outcome"] == "no-measurement"
        assert "could not run" in row["reason"]

    def test_a_throw_after_a_pass_still_counts_as_no_measurement(self):
        # The teardown edge: a harness prints PASS and then dies flushing. The
        # word is printed before the thing that can still throw, so the verdict
        # alone would call this green.
        (row,) = _classify([{"label": "x", "status": 1, "stdout": "\nPASS: all claims held", "stderr": THREW_STDERR}])
        assert row["outcome"] == "no-measurement"

    def test_verdicts_are_read_from_stdout_and_stderr_together(self):
        # Some harnesses report on stderr, some on stdout. Reading only one
        # turns half of them into silent gates.
        on_stderr = _classify([{"label": "x", "status": 1, "stdout": "", "stderr": "\nFAIL"}])
        on_stdout = _classify([{"label": "x", "status": 1, "stdout": "\nFAIL", "stderr": ""}])
        assert on_stderr[0]["outcome"] == on_stdout[0]["outcome"] == "fail"

    def test_fail_wins_when_a_harness_prints_both_words(self):
        # A harness that lists a regression and then prints a banner containing
        # PASS is reporting the regression. Ordering of the two tokens must not
        # decide the verdict.
        (row,) = _classify([{"label": "x", "status": 1, "stdout": "\nFAIL\n  - something", "stderr": "SOME PASS MARKER"}])
        assert row["outcome"] == "fail"

    def test_a_missing_verdict_field_is_no_measurement_rather_than_a_crash(self):
        # `classifyGate` is called with a `spawnSync` result whose stdout is a
        # Buffer when `encoding` is not set. Coercing rather than throwing keeps
        # a reporting path from becoming the thing that fails.
        (row,) = _classify([{"label": "x", "status": 1, "stdout": "\nFAIL", "stderr": ""}])
        assert row["outcome"] == "fail"
        (bare,) = _classify([{"label": "x", "status": 1}])
        assert bare["outcome"] == "no-measurement"


@needs_node
class TestRunnerKeepsTheBucketsApart:
    """Real runner, classifier and full registry; controlled subprocess outcomes."""

    def _run(self, reporting_frontend) -> subprocess.CompletedProcess:
        staged_frontend, registry = reporting_frontend
        assets = staged_frontend / "dist" / "assets"
        assert assets.is_dir() and any(assets.glob("*.css")), (
            "the staged tree carries no built stylesheet, and the runner refuses to "
            "start without one — run `npm run build` in webui/frontend first"
        )
        out = subprocess.run(
            [NODE, str(staged_frontend / "scripts" / "measure-ci.mjs")],
            capture_output=True,
            text=True,
            cwd=staged_frontend,
            timeout=600,
        )
        children = [
            json.loads(line.removeprefix("runner-child "))
            for line in out.stdout.splitlines() if line.startswith("runner-child ")
        ]
        assert children == [
            {"script": row["script"], "cwd": str(staged_frontend)} for row in registry
        ], "the runner must execute every registered child, once and in order, in its staging tree"
        return out

    def _assert_separate_buckets(self, out, registry, missing, failed):
        assert out.returncode == 1
        combined = out.stdout + out.stderr
        assert re.findall(r"^measure:ci: NO MEASUREMENT ([\w.-]+) —", combined, re.MULTILINE) == [missing]
        assert re.findall(r"^measure:ci: FAIL ([\w.-]+) —", combined, re.MULTILINE) == [failed]
        denominator = len(registry)
        measured = re.findall(r"^measure:ci: FAIL — (\d+)/(\d+).*measured and failed: (.+)$", combined, re.MULTILINE)
        assert measured == [("1", str(denominator), failed)]
        absent = re.findall(r"^measure:ci: NO MEASUREMENT — (\d+)/(\d+).*produced no result at all: (.+)$", combined, re.MULTILINE)
        assert len(absent) == 1 and absent[0][:2] == ("1", str(denominator))
        assert absent[0][2].startswith(missing + " (")
        assert not re.search(r"^measure:ci: PASS", combined, re.MULTILINE)

    def test_a_throwing_gate_is_reported_as_no_measurement_and_not_counted_as_a_failure(
        self, reporting_frontend
    ):
        staged, registry = reporting_frontend
        broken = next(row for row in registry if row["name"] == "pinned-grid")
        failed = next(row for row in registry if row != broken)
        (staged / "scripts" / broken["script"]).write_text(_reporting_probe(broken["script"], THROWING_PROBE))
        (staged / "scripts" / failed["script"]).write_text(_reporting_probe(failed["script"], "console.log('FAIL'); process.exitCode = 1\n"))
        self._assert_separate_buckets(self._run(reporting_frontend), registry, broken["name"], failed["name"])

    def test_a_silent_gate_that_exits_zero_is_still_reported_and_still_fails_the_run(
        self, reporting_frontend
    ):
        staged, registry = reporting_frontend
        silent = next(row for row in registry if row["name"] == "pinned-grid")
        failed = next(row for row in registry if row != silent)
        (staged / "scripts" / silent["script"]).write_text(_reporting_probe(silent["script"], SILENT_PROBE))
        (staged / "scripts" / failed["script"]).write_text(_reporting_probe(failed["script"], "console.log('FAIL'); process.exitCode = 1\n"))
        self._assert_separate_buckets(self._run(reporting_frontend), registry, silent["name"], failed["name"])

    def test_all_registered_children_execute_and_report_a_complete_pass(self, reporting_frontend):
        _, registry = reporting_frontend
        out = self._run(reporting_frontend)
        assert out.returncode == 0
        summaries = re.findall(r"^measure:ci: PASS — (\d+)/(\d+)", out.stdout, re.MULTILINE)
        assert summaries == [(str(len(registry)), str(len(registry)))]
        assert "NO MEASUREMENT" not in out.stdout + out.stderr

    def test_the_run_refuses_to_start_without_a_built_stylesheet(self, tmp_path):
        """`npm run build` gates the run, and says so by name.

        Five of the registered harnesses read the BUILT `dist/assets/*.css`
        rather than `src/index.css`, deliberately: measuring the bytes the
        browser serves is the point. Without a build they throw on
        `readdirSync`, which is honest but anonymous — a screenful of gate
        headings, then an ENOENT, with nothing tying it to the command nobody
        ran. The runner checks first and names the cause.

        Implemented by pointing the runner at a copy of the frontend in which
        `dist/assets` is absent, so the real `dist` is never at risk.
        """
        staging = _stage_frontend(tmp_path, keep_build=False)
        assert not (staging / "dist").exists(), "staging copy must have no build output"

        out = subprocess.run(
            [NODE, str(staging / "scripts" / "measure-ci.mjs")],
            capture_output=True,
            text=True,
            cwd=staging,
            timeout=600,
        )
        assert out.returncode == 1
        combined = out.stdout + out.stderr
        # Named as the build, not as a measurement.
        assert "npm run build" in combined
        # …and no gate was allowed to pretend it ran.
        assert "measure:ci -- " not in combined, "the run must stop before any gate starts"


class TestTheGateFixtureOwnsACopyNotTheCheckout:
    """The fixture that hands the runner a misbehaving gate owns a COPY.

    Two tests above need a gate that misbehaves, and the cheapest way to build
    one is to replace a harness file's contents. When that file is a tracked path
    in the checkout, the replacement is not private to the test:

    - every other process on the machine sees it for as long as the run lasts.
      `git status` reports a modified tracked file, a concurrent frontend build
      or `npm run measure:ci` reads a one-line `throw`, and the gate that
      actually runs is not the gate the repository holds;
    - the repair lives in a fixture teardown, so a run that never reaches it —
      a killed pytest, a closed laptop, `SIGKILL` — leaves the tracked bytes
      corrupted and nothing to put them back.

    Both were measured on this file before the staging change rather than
    argued: mid-run, `webui/frontend/scripts/measure-pinned-grid.mjs` was 51
    bytes on disk and `git diff` showed the entire harness replaced by the
    injected probe.

    So what is asserted here is about the FIXTURE, not the runner: the path it
    yields is not a repository path, and injected throwing and silent probes —
    including one raised through an exception, the shape of the interrupted run —
    leave every byte under `webui/frontend/scripts/` as they were. Neither needs
    a browser or a built stylesheet, because ownership is not reporting; the
    reporting stays covered by the end-to-end tests above.
    """

    def test_the_gate_it_yields_is_a_private_copy_not_a_repository_path(self, gate):
        staged = gate.resolve()
        tracked = (SCRIPTS / "measure-pinned-grid.mjs").resolve()
        assert staged != tracked, "the fixture still hands out the tracked harness"
        assert not staged.is_relative_to(REPO), (
            f"the fixture hands out a path inside the repository: {staged}"
        )
        # And it is the SAME harness, copied — not a stub. A staging copy that
        # lost the gate would make the tests above measure nothing at all, and
        # nothing else in this file would say so.
        assert staged.read_bytes() == tracked.read_bytes(), (
            "the staged gate is not a copy of the tracked harness"
        )

    def _inject_through_an_exception(self, request, probe: str, label: str) -> None:
        """Overwrite the staged gate, then raise out of the consumer.

        The exception is the load-bearing part. A fixture that restores tracked
        bytes protects the checkout only for as long as its teardown actually
        runs, so the property has to hold with the exception in flight and not
        merely after it has been handled.
        """
        before = _script_digests()
        with pytest.raises(RuntimeError, match="injected consumer abort"):
            gate = request.getfixturevalue("gate")
            gate.write_text(probe, encoding="utf-8")
            assert gate.read_text(encoding="utf-8") == probe, (
                "the probe was not installed where the runner will read it"
            )
            _assert_scripts_unchanged(before, label)
            raise RuntimeError("injected consumer abort")
        _assert_scripts_unchanged(before, label)

    def test_a_throwing_probe_raised_through_the_fixture_leaves_repository_scripts_unchanged(
        self, request
    ):
        self._inject_through_an_exception(request, THROWING_PROBE, "throwing probe")

    def test_a_silent_probe_raised_through_the_fixture_leaves_repository_scripts_unchanged(
        self, request
    ):
        self._inject_through_an_exception(request, SILENT_PROBE, "silent probe")


class TestRunnerGateListIsStructural:
    """The runner's shape, read from its own source.

    Which harnesses are registered, that each one resolves to a file, that no
    name is registered twice, that every one is runnable by name, and that a
    harness on disk is neither gated nor declared nowhere — all of that lives in
    ``tests/unit/test_measure_gate_registry.py``, which imports the registry
    rather than grepping the runner. Grepping is what let a comment pass for a
    registration, so the registry is read by import and this class keeps only the
    two facts that are about the runner's own code: it still classifies gate
    outcomes rather than reading exit statuses, and the classifier it calls still
    exports the three outcomes it counts.
    """

    def test_the_classifier_exports_the_three_outcomes_the_runner_counts(self):
        source = CLASSIFIER.read_text(encoding="utf-8")
        for name in ("GATE_PASS", "GATE_FAIL", "GATE_NO_MEASUREMENT"):
            assert re.search(rf"export const {name}\b", source), f"{name} is not exported"

    def test_the_runner_classifies_rather_than_reading_the_exit_status_alone(self):
        # The whole fix in one structural check: if the runner stops calling the
        # classifier and goes back to `status !== 0`, every distinction above
        # evaporates while every individual harness keeps working.
        source = RUNNER.read_text(encoding="utf-8")
        assert "classifyGate" in source, "the runner no longer classifies gate outcomes"
        assert "GATE_NO_MEASUREMENT" in source, "the runner no longer separates 'measured nothing'"
