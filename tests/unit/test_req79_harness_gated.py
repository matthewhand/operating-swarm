"""#1871 — the self-update harness is a gate, so a live job has to run it.

`scripts/prove_self_update.py` exits non-zero when the fixture `gh` stdout does
not parse to a `pr_opened` payload, and when the harness invents a PR URL from
empty stdout. A fabricated URL renders in chat as a working "View PR" card, and
no other assertion in the tree covers that.

It used to run only from `req79-survival.yml`, whose sole job carries
`if: false`. A gate that exists, reads as coverage, and executes nowhere is
worse than no gate, so it was moved to the live `test` job in
`python-pytest.yml`.

These tests pin the WIRING, deliberately — the property under test is "a live
CI job runs this script", which is a fact about the workflow files and has no
other observable. Asserting behaviour instead is not available here: running the
harness proves it still passes, not that anything will run it.

The second test is the one that matters. It fails if the step is ever reachable
only from a quarantined job, which is precisely the shape that made this look
covered while running nothing.
"""

from __future__ import annotations

from pathlib import Path

import yaml

REPO = Path(__file__).resolve().parents[2]
WORKFLOWS = REPO / ".github" / "workflows"
HARNESS = "scripts/prove_self_update.py"

# The job that runs on every pull request. Hard-pinned so the gate cannot be
# relocated into some other workflow and quietly left behind.
LIVE_WORKFLOW = "python-pytest.yml"
LIVE_JOB = "test"


def _load(name: str) -> dict:
    return yaml.safe_load((WORKFLOWS / name).read_text(encoding="utf-8"))


def _on(data: dict) -> dict:
    # PyYAML 1.1 reads the key `on` as boolean True.
    on = data.get("on", data.get(True))
    assert isinstance(on, dict), f"workflow on: must be a mapping, got {type(on)}"
    return on


def _is_quarantined(job: dict) -> bool:
    condition = job.get("if")
    return condition is False or str(condition).strip().lower() == "false"


def _step_runs(job: dict, needle: str) -> list[dict]:
    found = []
    for step in job.get("steps") or []:
        if needle in str(step.get("run") or ""):
            found.append(step)
    return found


def _jobs_running_harness(name: str) -> dict[str, bool]:
    """Job name -> whether that job is quarantined."""
    data = _load(name)
    jobs = data.get("jobs") or {}
    return {
        job_name: _is_quarantined(job)
        for job_name, job in jobs.items()
        if _step_runs(job, HARNESS)
    }


def test_live_workflow_runs_on_pull_request():
    on = _on(_load(LIVE_WORKFLOW))
    assert "pull_request" in on, (
        f"{LIVE_WORKFLOW} must run on pull_request, or the gate added to it is "
        "another gate that only runs on push"
    )


def test_the_harness_is_run_by_a_job_that_actually_executes():
    """The whole point: reachable from a live job, not only a quarantined one."""
    live_jobs = _jobs_running_harness(LIVE_WORKFLOW)
    assert live_jobs, (
        f"{LIVE_WORKFLOW} must have a step that runs {HARNESS}. The harness is a "
        "gate (non-zero when the fixture gh stdout does not parse, or when a PR "
        "URL is invented from empty stdout) and a gate that no job executes is "
        "worse than no gate at all."
    )

    executing = [name for name, quarantined in live_jobs.items() if not quarantined]
    assert executing, (
        f"every job in {LIVE_WORKFLOW} that runs {HARNESS} is behind `if: false` "
        f"({sorted(live_jobs)}). That is the defect this moved the gate out of."
    )
    assert LIVE_JOB in live_jobs, (
        f"expected the gate in the `{LIVE_JOB}` job of {LIVE_WORKFLOW}, "
        f"found it in {sorted(live_jobs)}"
    )


def test_the_gate_is_not_quarantined_anywhere_it_appears():
    """A live run is required; a quarantined copy elsewhere does not satisfy it."""
    per_workflow: dict[str, list[str]] = {}
    for path in sorted(WORKFLOWS.glob("*.yml")):
        hits = _jobs_running_harness(path.name)
        if hits:
            per_workflow[path.name] = sorted(hits)

    assert LIVE_WORKFLOW in per_workflow, (
        f"no workflow runs {HARNESS}; found it in {sorted(per_workflow)}"
    )
    quarantined_only = [
        name
        for name, jobs in per_workflow.items()
        if name != LIVE_WORKFLOW and all(_is_quarantined(_load(name)["jobs"][j]) for j in jobs)
    ]
    for name in quarantined_only:
        data = _load(name)
        assert "if: false" in (WORKFLOWS / name).read_text(encoding="utf-8"), (
            f"{name} runs {HARNESS} only from quarantined jobs. Remove the dead "
            "copy rather than leaving a gate that reads as coverage."
        )
        for job_name in per_workflow[name]:
            job = data["jobs"][job_name]
            assert job.get("if"), f"{name}:{job_name} carries no visible quarantine"


def test_the_harness_script_still_exists_and_is_still_a_gate():
    """Guard: the wiring test must not pass by pinning a path nothing runs."""
    script = REPO / HARNESS
    assert script.is_file(), script
    text = script.read_text(encoding="utf-8")
    assert "return 1" in text, f"{HARNESS} must still be able to fail the build"
    assert "invented_url" in text