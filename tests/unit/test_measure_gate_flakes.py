"""The gate's per-test failure distribution has to be measurable, not asserted.

Every claim of the form "there are N pre-existing failures" that circulated in
review came from one person reading one run's terminal. The numbers were never
checked and they did not agree with each other: five, then seven, then a
measurement that found two. Nothing in the suite could tell those apart, because
a single run cannot distinguish a test that fails every time from one that fails
sometimes -- and only the second kind makes a red gate meaningless.

So the classifier is the thing under test here, and it is tested on the property
that matters rather than on its output format: a test that fails in some runs
and passes in others must be reported as nondeterministic, must not be lumped in
with the deterministic failures, and must make the tool exit non-zero. A
deterministic failure must be reported honestly *and* must not be reported as
flake -- hiding a real defect behind "no nondeterminism" would trade a known
problem for an unknown one.

The provenance check is tested alongside because it is the part that decides
whether a run is evidence at all: a worktree running another checkout's
virtualenv measures a different tree, and its failures must be rejected rather
than counted.
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT = REPO_ROOT / "scripts" / "measure_gate_flakes.py"


def _load():
    spec = importlib.util.spec_from_file_location("measure_gate_flakes_under_test", SCRIPT)
    assert spec is not None and spec.loader is not None, f"{SCRIPT} is not loadable"
    module = importlib.util.module_from_spec(spec)
    # Registered before exec: `@dataclass` resolves annotations through
    # sys.modules[cls.__module__], so a module that is not there yet raises an
    # AttributeError that has nothing to do with the code under test.
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


mg = _load()


# --- fixtures --------------------------------------------------------------


def _xml(path: Path, cases: list[tuple[str, str, str]]) -> Path:
    """Write a junit-xml report shaped like pytest's. `cases` are (class, name, outcome).

    The ``<testsuite>`` wrapper is not decoration: the parser walks
    ``testsuite`` elements, so a report without one would read as zero tests and
    every fixture here would be measuring an empty tree.
    """
    parts = [
        '<?xml version="1.0" encoding="utf-8"?>',
        f'<testsuites><testsuite name="pytest" tests="{len(cases)}">',
    ]
    for classname, name, outcome in cases:
        if outcome == "passed":
            parts.append(f'<testcase classname="{classname}" name="{name}" />')
        elif outcome == "failed":
            parts.append(
                f'<testcase classname="{classname}" name="{name}">'
                f'<failure message="boom {name}" /></testcase>'
            )
        elif outcome == "errored":
            parts.append(
                f'<testcase classname="{classname}" name="{name}">'
                f'<error message="setup {name}" /></testcase>'
            )
        else:
            raise AssertionError(f"unknown outcome {outcome!r}")
    parts.append("</testsuite></testsuites>")
    path.write_text("\n".join(parts) + "\n", encoding="utf-8")
    return path


# --- the classifier --------------------------------------------------------


def _runs(*specs):
    """``_runs([["passed", "failed"], ...])`` -> one Run per spec.

    Position in a spec is the test number, so ``["passed", "failed"]`` is
    ``mod.t1`` failing and ``mod.t0`` passing.
    """
    return [
        mg.Run(
            index=i,
            junit_xml=Path(f"run{i}.xml"),
            failures=[
                f"mod.t{n}" for n, outcome in enumerate(spec) if outcome != "passed"
            ],
            tests=len(spec),
        )
        for i, spec in enumerate(specs, start=1)
    ]


def test_a_test_that_fails_everywhere_is_deterministic():
    runs = _runs(
        ["passed", "failed"],
        ["passed", "failed"],
        ["passed", "failed"],
    )
    counts, always, sometimes = mg.classify(runs)
    assert always == ["mod.t1"]
    assert sometimes == []
    assert counts == {"mod.t1": 3}


def test_a_test_that_fails_sometimes_is_nondeterministic():
    runs = _runs(
        ["passed", "failed"],
        ["passed", "passed"],
        ["passed", "failed"],
    )
    counts, always, sometimes = mg.classify(runs)
    assert always == []
    assert sometimes == ["mod.t1"]
    assert counts == {"mod.t1": 2}


def test_failures_that_move_between_runs_are_all_reported():
    """The shape the gate cannot survive: a different test each run."""
    runs = _runs(
        ["failed", "passed", "passed"],
        ["passed", "failed", "passed"],
        ["passed", "passed", "failed"],
    )
    counts, always, sometimes = mg.classify(runs)
    assert always == []
    assert sometimes == ["mod.t0", "mod.t1", "mod.t2"]
    assert counts == {"mod.t0": 1, "mod.t1": 1, "mod.t2": 1}


def test_a_deterministic_and_a_flaky_failure_are_kept_apart():
    runs = _runs(
        ["failed", "failed"],
        ["failed", "passed"],
        ["failed", "failed"],
    )
    counts, always, sometimes = mg.classify(runs)
    assert always == ["mod.t0"], "the 3/3 failure is deterministic and must say so"
    assert sometimes == ["mod.t1"], "the 2/3 failure is the untrustworthy one"


def test_errors_and_failures_are_both_counted_as_not_passing():
    """An errored test is not a passing test; a teardown crash is not a skip."""
    runs = _runs(
        ["passed", "passed", "errored"],
        ["passed", "failed"],
        ["passed", "passed"],
    )
    counts, always, sometimes = mg.classify(runs)
    assert always == []
    assert sometimes == ["mod.t1", "mod.t2"]
    assert counts == {"mod.t1": 1, "mod.t2": 1}


def test_no_failures_is_no_findings():
    counts, always, sometimes = mg.classify(_runs(["passed", "passed"], ["passed", "passed"]))
    assert (counts, always, sometimes) == ({}, [], [])


# --- reading a run ---------------------------------------------------------


def test_parse_junit_xml_counts_only_what_did_not_pass(tmp_path):
    path = _xml(
        tmp_path / "run1.xml",
        [
            ("mod", "t_pass", "passed"),
            ("mod", "t_fail", "failed"),
            ("mod", "t_err", "errored"),
        ],
    )
    failures, errors, total = mg.parse_junit_xml(path)
    assert total == 3
    assert failures == ["mod::t_fail"]
    assert errors == ["mod::t_err"]


def test_a_run_that_measured_nothing_is_a_failure_not_a_clean_run(tmp_path):
    """An empty report must never read as 'no failures found'."""
    path = _xml(tmp_path / "run1.xml", [])
    with pytest.raises(mg.MeasurementError, match="recorded 0 tests"):
        mg.load_run(1, path)


def test_a_missing_report_is_a_failure_not_a_skipped_run(tmp_path):
    with pytest.raises(mg.MeasurementError, match="does not exist"):
        mg.load_run(1, tmp_path / "absent.xml")


def test_a_corrupt_report_is_a_failure_not_a_skipped_run(tmp_path):
    path = tmp_path / "run1.xml"
    path.write_text("<testsuites><testcase", encoding="utf-8")
    with pytest.raises(mg.MeasurementError, match="not valid XML"):
        mg.load_run(1, path)


# --- provenance ------------------------------------------------------------


def test_provenance_rejects_a_package_from_another_checkout():
    expected_root = str(Path("/tmp/checkout-under-test").resolve())
    expected_file = str(Path("/tmp/some-other-checkout/src/swarm/__init__.py").resolve())
    reason = mg.contamination(
        {
            "repo_root": "/tmp/checkout-under-test",
            "swarm_file": "/tmp/some-other-checkout/src/swarm/__init__.py",
        }
    )
    assert reason, "a package from outside the tree under test must be refused"
    assert expected_file in reason
    assert expected_root in reason, "the message must say which tree"


def test_provenance_accepts_a_package_from_the_tree_under_test():
    assert (
        mg.contamination(
            {
                "repo_root": "/tmp/checkout-under-test",
                "swarm_file": "/tmp/checkout-under-test/src/swarm/__init__.py",
            }
        )
        == ""
    )


def test_provenance_refuses_to_count_a_run_with_no_location_at_all():
    assert mg.contamination({"repo_root": "/tmp/checkout-under-test"}) != ""


def test_provenance_of_this_running_suite_is_clean():
    """The live interpreter, not a synthetic one.

    If this fails, the whole file is measuring a tree other than the one it sits
    in, and every count above is about the wrong code.
    """
    assert mg.contamination(mg.read_provenance()) == ""


# --- the exit code ---------------------------------------------------------


def _write_runs(directory: Path, specs: list[list[tuple[str, str, str]]]) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    for i, spec in enumerate(specs, start=1):
        _xml(directory / f"run{i}.xml", spec)
    return directory


def test_nondeterminism_exits_nonzero(tmp_path, capsys):
    runs = _write_runs(
        tmp_path / "xml",
        [
            [("mod", "t_flaky", "failed"), ("mod", "t_ok", "passed")],
            [("mod", "t_flaky", "passed"), ("mod", "t_ok", "passed")],
        ],
    )
    code = mg.main(["--from-xml", str(runs)])
    out = capsys.readouterr()
    assert code == 1
    assert "NONDETERMINISTIC" in out.out
    assert "mod::t_flaky" in out.out
    assert "1/2" in out.out, "the per-test distribution is the whole point"


def test_a_deterministic_failure_alone_exits_zero_and_is_still_named(tmp_path, capsys):
    runs = _write_runs(
        tmp_path / "xml",
        [
            [("mod", "t_broken", "failed")],
            [("mod", "t_broken", "failed")],
        ],
    )
    code = mg.main(["--from-xml", str(runs)])
    out = capsys.readouterr()
    assert code == 0, "a deterministic failure is a real defect, not a flake"
    assert "DETERMINISTIC" in out.out
    assert "mod::t_broken" in out.out
    assert "2/2" in out.out


def test_one_report_on_disk_cannot_classify_anything_and_is_refused(tmp_path):
    """`--from-xml` must not quietly classify a single run.

    With one run, "fails always" and "fails sometimes" are the same statement, so
    a tool that accepted it would report a number it cannot support.
    """
    runs = _write_runs(tmp_path / "xml", [[("mod", "t_ok", "passed")]])
    with pytest.raises(SystemExit):
        mg.main(["--from-xml", str(runs)])


def test_runs_negative_is_a_usage_error_not_a_zero_failure_report():
    with pytest.raises(SystemExit):
        mg.main(["-n", "-1"])


def test_the_tool_documents_the_measurement_it_claims_to_make():
    """A harness that cannot say what it measured is a FAILURE, never a pass.

    The one number this whole file exists to replace was copied from a terminal
    nobody could re-derive. So the command that produces the replacement has to
    state its own contract where a reader will meet it.
    """
    text = SCRIPT.read_text(encoding="utf-8")
    for phrase in ("pre-existing", "deterministic", "nondeterministic"):
        assert phrase in text, f"the docstring no longer mentions {phrase!r}"
    assert "pytest-randomly" in text, (
        "the alternative this replaces should stay named, so a reader who reaches "
        "for that plugin first knows what was decided here and why"
    )
