"""#238 — REQ-79 + Issue-136 own-diff workflows stay present and honest.

Local pytest of both selections is green. GitHub Actions currently fails
these jobs before step 1 with no logs (#250 billing/spend), which paints
every PR red and masks real regressions. Workflows must keep existing,
keep firing on pull_request, use concurrency, and if quarantined mention
#250 (no silent `if: false`).

The billing refusal is now *measured* rather than assumed, from the Actions
run history rather than from the account settings page: a refused job
completes in one to two seconds with `steps: []` and carries the annotation

    The job was not started because recent account payments have failed or
    your spending limit needs to be increased.

which is why it reports `failure` rather than staying silent. So a workflow
that fires is truthful even while it is refused — and that is the property
this file defends, because the one state that is NOT truthful is the one
where a workflow never fires at all. Enabling is therefore free while
refused; disabling is not, because an absent check is indistinguishable
from a pass.

The first four tests pin two workflows by name. The rest pin the property
they stand for, across every workflow in the directory, on parsed YAML —
because a comment cannot be asserted on structurally and a substring
search over a file passes on any mention of the issue number anywhere in
it, including the sentence that explains the convention.
"""

from __future__ import annotations

from pathlib import Path

import yaml

REPO = Path(__file__).resolve().parents[2]
REQ79 = REPO / ".github" / "workflows" / "req79-survival.yml"
KIND = REPO / ".github" / "workflows" / "issue136-kind-chat-e2e.yml"
WORKFLOWS = (REQ79, KIND)


def _load(path: Path) -> dict:
    return yaml.safe_load(path.read_text(encoding="utf-8"))


def _on(data: dict) -> dict:
    # PyYAML 1.1 treats the key `on` as boolean True.
    on = data.get("on", data.get(True))
    assert isinstance(on, dict), f"workflow on: must be a mapping, got {type(on)}"
    return on


def test_workflow_files_exist():
    for path in WORKFLOWS:
        assert path.is_file(), path


def test_workflows_run_on_pull_request():
    for path in WORKFLOWS:
        on = _on(_load(path))
        assert "pull_request" in on, f"{path.name} must run on pull_request"


def test_workflows_declare_concurrency():
    for path in WORKFLOWS:
        data = _load(path)
        conc = data.get("concurrency")
        assert isinstance(conc, dict), f"{path.name} must declare concurrency"
        assert conc.get("group"), f"{path.name} concurrency.group is required"


def test_quarantined_jobs_mention_issue_250():
    """Silent `if: false` is forbidden; tracking comment must cite #250."""
    for path in WORKFLOWS:
        text = path.read_text(encoding="utf-8")
        job = _load(path)["jobs"]["own-diff"]
        skipped = job.get("if") is False or str(job.get("if")).lower() == "false"
        if skipped:
            assert "if: false" in text
            assert "#250" in text, f"{path.name} quarantine must cite #250"
            assert "#238" in text, f"{path.name} quarantine must cite #238"


# ---------------------------------------------------------------------------
# Below here: the invariants that keep "it did not report" from being read as
# "it passed", for every workflow in the directory rather than two of them.
# ---------------------------------------------------------------------------

WORKFLOW_DIR = REPO / ".github" / "workflows"
CI_DOC = REPO / "docs" / "CI_WORKFLOWS.md"

# Every job in `.github/workflows/` that is switched off, as
# `<file>.yml:<job-id>`. Derived from the YAML and compared against this set,
# so a fourth quarantine has to be added here deliberately rather than turning
# up in a diff as one unexplained line.
EXPECTED_QUARANTINES = {
    ("issue136-kind-chat-e2e.yml", "own-diff"),
    ("req79-survival.yml", "own-diff"),
    ("sdk-docs.yml", "sdk-docs"),
}

# Workflows in which every job is quarantined. Such a workflow reports
# `skipped` and runs nothing, which is honest but is not a gate; it is only
# tolerated where the coverage it used to carry now runs somewhere that
# reports. The reason lives here as well as in the doc, so deleting the doc
# does not delete the argument.
QUARANTINE_ONLY_WORKFLOWS = {
    "issue136-kind-chat-e2e.yml": (
        "its selection is a subset of python-pytest.yml's suite-wide pytest "
        "job, which reports on every PR"
    ),
    "req79-survival.yml": (
        "its selection, plus the self-update proof harness, is now run by "
        "python-pytest.yml's suite-wide pytest job, which reports on every PR"
    ),
    "sdk-docs.yml": (
        "the docstring tests moved into the suite-wide pytest job and the "
        "reference drift check plus the docs build moved into python-pytest.yml's "
        "sdk-reference job; both of those report on every PR"
    ),
}

# Workflows permitted NOT to cancel superseded runs. `cancel-in-progress: false`
# queues a run instead of dropping the stale one, so every later push spends
# minutes re-verifying a commit nobody will merge. The deployment sync is the
# exception and the reason is mechanical: cancelling it would abort a host
# update halfway through, which is worse than a queued run.
NEVER_CANCEL = {
    "on-main.yml": (
        "it drives a self-hosted runner that pulls and restarts the deployment "
        "host; cancelling one mid-update leaves the host half-updated, which is "
        "strictly worse than queuing"
    ),
}

# Workflows deliberately left `disabled_manually` in repository settings, with
# the measured reason. Must stay in step with the table in docs/CI_WORKFLOWS.md,
# which the test below cross-checks, because the disable itself leaves no trace
# in a diff: `gh workflow disable` writes to repository settings and nothing in
# the tree records it.
#
# #2189 emptied this on 2026-10-04. Both former entries met the condition each
# one was waiting on -- measured, not argued:
#
#   python-pytest.yml  the two source-text assertions over AgentSidebar.tsx and
#                      sidebar/rowsRender.tsx now match the markup that is
#                      there; run on its own they are 2 passed, exit 0.
#   tsc-ratchet.yml    npm run build && npm run measure:ci is green on a
#                      retained checkout: VERDICT[build]=0 and
#                      VERDICT[measure-ci]=0, "28/28 measured-layout gates
#                      green". The "3 of 5 gates fail" note that justified this
#                      entry was stale on both the count and the outcome.
#
# So there is no deliberate dark workflow left. That is a stronger claim than it
# looks, and it is only as good as the cross-check below: it holds because the
# table and this set are compared on every run, so re-disabling one in settings
# without retiring the reason here fails the suite rather than passing quietly.
#
# A refusal is NOT a reason to refill this map. Both workflows now report
# `failure` with `steps: 0` and the annotation "The job was not started because
# an Actions budget is preventing further use." That is Actions refusing to
# start a hosted job, not a suite finding a defect, and this file's own rule --
# do not answer a red by switching a workflow off -- is why they stay enabled.
DELIBERATELY_DARK: dict[str, str] = {}

# Switched off in repository settings by hand, with the measurement that says so.
# This is a DIFFERENT claim from DELIBERATELY_DARK and must not look the same
# from a diff: a deliberate dark gate was argued for in a diff and has a reason
# on both sides, while a hand disable is a fact about settings that leaves no
# trace in any file, so the only thing that can carry it is a dated reading.
#
# The value is (measured-on, how-it-was-measured). Both are required and neither
# may be empty, because an undated "it was disabled at some point" is the same
# title-shaped claim this file was written to stop trusting.
#
# What this does NOT do is detect the disable. Nothing that runs in CI can read
# `gh workflow disable`'s write to repository settings, so a hand disable that is
# not added here is invisible to this suite -- the same blind spot the Actions
# budget has, pointed the other way. What it does do is make the row in
# docs/CI_WORKFLOWS.md impossible to leave reading `enabled` while it is listed
# here, which is the specific untruth this map was added for.
HAND_DISABLED: dict[str, tuple[str, str]] = {
    "barebones-install.yml": (
        "2026-10-06",
        "gh api repos/matthewhand/open-swarm-private/actions/workflows "
        "--jq '.workflows[] | [.path,.state]|@tsv'",
    ),
}


def _all_workflows() -> dict[str, dict]:
    return {path.name: _load(path) for path in sorted(WORKFLOW_DIR.glob("*.yml"))}


def _refuses(job: dict) -> bool:
    """True for a job switched off outright — it will never start."""
    return job.get("if") is False or str(job.get("if")).strip().lower() == "false"


def _triggers(data: dict) -> dict:
    on = data.get("on", data.get(True)) or {}
    if isinstance(on, str):
        return {on: None}
    if isinstance(on, list):
        return {str(item): None for item in on}
    return dict(on)


def _run_scripts(job: dict) -> list[str]:
    scripts: list[str] = []
    for step in job.get("steps") or []:
        if isinstance(step, dict) and step.get("run"):
            scripts.append(str(step["run"]))
    return scripts


def _testpaths() -> list[str]:
    """`testpaths` from pytest.ini, the single source of pytest config."""
    found: list[str] = []
    for line in (REPO / "pytest.ini").read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if stripped.startswith("testpaths"):
            found = stripped.split("=", 1)[1].split()
    assert found, "pytest.ini no longer declares testpaths, so 'suite-wide' is undecidable"
    return found


def _runs_the_whole_suite(job: dict) -> bool:
    """True if the job invokes pytest with no path argument.

    This is the mechanical content of "the live suite already runs it": a bare
    `pytest` picks up pytest.ini's testpaths, so any selection under them is
    necessarily inside what the command runs. A filtered invocation proves
    nothing about any other file and does not count — which is why the mode is
    named per entry rather than assumed for the whole file.

    "Names a path" is decided against testpaths, not by looking for a slash:
    `pytest tests/unit/test_x.py` narrows to exactly one file, and treating any
    slash as a narrowing would have let that pass as a whole-tree run.
    """
    testpaths = _testpaths()
    for script in _run_scripts(job):
        for line in script.splitlines():
            words = line.split()
            if "pytest" not in words:
                continue
            argv = words[words.index("pytest") + 1 :]
            narrowed = False
            for word in argv:
                if word.startswith("-"):
                    continue
                candidate = word[2:] if word.startswith("./") else word
                if any(
                    candidate == entry or candidate.startswith(f"{entry}/")
                    for entry in testpaths
                ):
                    narrowed = True
                    break
            if not narrowed:
                return True
    return False


def _quarantined_jobs() -> list[tuple[str, str, dict]]:
    found: list[tuple[str, str, dict]] = []
    for name, data in _all_workflows().items():
        for job_id, job in (data.get("jobs") or {}).items():
            if _refuses(job):
                found.append((name, job_id, job))
    return found


def test_the_quarantine_set_is_the_one_this_file_declares():
    """A new `if: false` anywhere in the directory has to be argued for here.

    Every workflow here was disabled at the repository level, so for a while the
    only way to learn a gate was dark was to read a settings page. Now that they
    fire again, the durable part of a quarantine belongs in the tree, and the
    set is pinned so a fourth one cannot appear as a single unexplained line.
    """
    actual = {(name, job_id) for name, job_id, _ in _quarantined_jobs()}
    assert actual == EXPECTED_QUARANTINES, (
        f"the set of switched-off jobs changed: {sorted(actual)} != "
        f"{sorted(EXPECTED_QUARANTINES)}. A quarantine is a cost decision with a "
        "named issue, a stated reason and a named job that now covers the work; "
        "update EXPECTED_QUARANTINES and that job's env block together, or drop "
        "the `if: false`."
    )


def test_every_quarantined_job_carries_a_machine_readable_reason():
    """The justification is data, not prose sitting next to the data.

    A comment is written for the next reader and drifts silently; an `env:` key
    on the job can be resolved. Requiring both means the prose stays for humans
    while the reason a gate is dark stays assertable — and the reason a gate is
    dark is the only thing that distinguishes a deliberate quarantine from a
    leftover.
    """
    required = (
        "QUARANTINE",
        "QUARANTINE_ISSUE",
        "QUARANTINE_REASON",
        "QUARANTINE_COVERED_BY",
        "QUARANTINE_REENABLE_WHEN",
    )
    for name, job_id, job in _quarantined_jobs():
        env = job.get("env") or {}
        for key in required:
            assert key in env, (
                f"{name}:{job_id} is `if: false` with no {key}. A switched-off job "
                "whose reason lives only in a comment is indistinguishable, in a "
                "diff and to this test, from one nobody meant to switch off."
            )
            assert str(env[key]).strip(), f"{name}:{job_id} {key} is empty"
        assert str(env["QUARANTINE"]).lower() == "true", (
            f"{name}:{job_id} declares QUARANTINE={env['QUARANTINE']!r} while its "
            "`if:` refuses; if the job were re-enabled this block would be a lie, "
            "so the two must change together"
        )
        assert str(env["QUARANTINE_ISSUE"]).strip().isdigit(), (
            f"{name}:{job_id} QUARANTINE_ISSUE must be the tracking issue number, "
            f"got {env['QUARANTINE_ISSUE']!r}"
        )


def test_a_quarantined_job_names_a_live_job_that_still_covers_it():
    """The justification is checked against the tree, so it cannot rot.

    This is the load-bearing half. Every quarantine here rests on "the live
    suite already runs this", and that claim is a statement about a *different*
    workflow — which can be renamed, switched off, or deleted, at which point the
    quarantine is no longer redundant, it is the only copy, and the file still
    says `if: false` above a comment insisting it is fine.
    """
    workflows = _all_workflows()
    for name, job_id, job in _quarantined_jobs():
        covered_by = str((job.get("env") or {}).get("QUARANTINE_COVERED_BY") or "")
        entries = [entry.strip() for entry in covered_by.split(";") if entry.strip()]
        assert entries, f"{name}:{job_id} declares no covering job"
        for entry in entries:
            parts = entry.split(":")
            assert len(parts) == 3, (
                f"{name}:{job_id} COVERED_BY entry {entry!r} is not "
                "`<file>.yml:<job-id>:<mode>`"
            )
            wf_name, covering_id, mode = parts
            assert mode in {"suite-wide", "gate"}, (
                f"{name}:{job_id} claims mode {mode!r} for {wf_name}:{covering_id}; "
                "only 'suite-wide' (covered by a whole-tree pytest run) and 'gate' "
                "(covered by that job's own commands, asserted separately) are "
                "claims this test can check. An unrecognised mode is a claim that "
                "has silently stopped being checked."
            )
            assert wf_name in workflows, (
                f"{name}:{job_id} says {wf_name} covers it, but there is no such "
                "workflow. The covering job was renamed or deleted, so this "
                "quarantine is now the only copy of the work."
            )
            jobs = workflows[wf_name].get("jobs") or {}
            assert covering_id in jobs, (
                f"{name}:{job_id} says {wf_name}:{covering_id} covers it, but that "
                f"job does not exist. Jobs there: {sorted(jobs)}"
            )
            covering = jobs[covering_id]
            assert not _refuses(covering), (
                f"{name}:{job_id} is justified by {wf_name}:{covering_id}, which is "
                "itself `if: false`. Two dark jobs do not cover each other."
            )
            assert "if" not in covering, (
                f"{name}:{job_id} is justified by {wf_name}:{covering_id}, which "
                f"carries `if: {covering['if']}`. A covering job that may decline to "
                "run is not evidence that anything ran."
            )
            if mode == "suite-wide":
                assert _runs_the_whole_suite(covering), (
                    f"{name}:{job_id} claims {wf_name}:{covering_id} runs this "
                    "suite-wide, but it never invokes pytest without a path "
                    "argument, so pytest.ini's testpaths do not apply and the claim "
                    "is unchecked. Narrow the claim or restore the whole-tree run."
                )


def test_no_pull_request_workflow_can_conclude_green_having_run_nothing():
    """A workflow whose every job refuses runs no gate at all.

    This is the absent check wearing a workflow's clothes. If the last live job
    in a PR-gating workflow gains `if: false`, the run concludes on quarantined
    jobs alone: nothing executes, and the run's own status is derived from jobs
    that never started. Whatever that renders as, it is not evidence.
    """
    offenders = []
    for name, data in _all_workflows().items():
        if not {"pull_request", "push"} & set(_triggers(data)):
            continue
        jobs = data.get("jobs") or {}
        assert jobs, f"{name} has a PR/push trigger and no jobs at all"
        if all(_refuses(job) for job in jobs.values()):
            offenders.append(name)
    assert sorted(offenders) == sorted(QUARANTINE_ONLY_WORKFLOWS), (
        f"workflow(s) where every job is switched off: {sorted(offenders)}. "
        f"QUARANTINE_ONLY_WORKFLOWS declares {sorted(QUARANTINE_ONLY_WORKFLOWS)}. "
        "Either a live job lost its trigger or its `if`, or a workflow was added "
        "with nothing in it that can run."
    )


def test_a_pr_gated_workflow_always_has_a_job_that_reports():
    """The weaker half of the above, kept separate so it names its own cause.

    `on-main.yml`, `docker-io-fly-deploy.yml` and `publish.yml` each guard every
    job with `github.repository ==`. In this repository they report `skipped`
    on every push, which is truthful — they decline because this is not the
    repository they deploy — but it does mean they contribute no evidence here
    either. That is deliberate and allowed. What is not allowed is a workflow
    that holds nothing but switches.
    """
    for name, data in _all_workflows().items():
        if not {"pull_request", "push"} & set(_triggers(data)):
            continue
        jobs = data.get("jobs") or {}
        live = [job_id for job_id, job in jobs.items() if not _refuses(job)]
        assert live or name in QUARANTINE_ONLY_WORKFLOWS, (
            f"{name} triggers on PR or push and has no job that can run: {sorted(jobs)}"
        )


def test_no_workflow_reports_the_same_check_name_from_two_jobs():
    """A check name has to identify one job.

    GitHub collapses two same-named jobs of one workflow into a single entry,
    and a merge rule naming that entry cannot tell them apart — so a red one can
    be masked by a green one, or the rule satisfied by either.

    Two *job ids* is the unit, not two matrix legs: a matrix lives inside one job
    and GitHub appends its value, so `test (3.12)` and `test (3.13)` are two
    checks produced by the job id `test`. Colliding those would mean comparing
    jobs to themselves and would pass on anything.
    """
    collisions = []
    for name, data in _all_workflows().items():
        by_display: dict[str, list[str]] = {}
        for job_id, job in (data.get("jobs") or {}).items():
            by_display.setdefault(str(job.get("name") or job_id), []).append(job_id)
        for display, job_ids in by_display.items():
            if len(job_ids) > 1:
                collisions.append((name, display, sorted(job_ids)))
    assert not collisions, (
        "job ids rendering the same check name within one workflow: "
        + "; ".join(f"{n}: {d!r} <- {ids}" for n, d, ids in collisions)
        + ". Give each job its own name, or fold them into one job with a matrix."
    )


def test_a_superseded_run_is_cancelled_rather_than_queued():
    """The cancellation policy is a reviewed decision, not an accident.

    `cancel-in-progress: false` does not make anything green. It queues every
    later push behind the stale one, so a busy branch spends minutes re-verifying
    commits nobody will merge — and a queue is exactly what someone reaches for
    after a red, which is when the gate's cost matters most. Pinning the policy
    means changing it is a diff.
    """
    for name, data in _all_workflows().items():
        conc = data.get("concurrency")
        if not isinstance(conc, dict) or "cancel-in-progress" not in conc:
            continue
        if conc["cancel-in-progress"] is True:
            continue
        assert name in NEVER_CANCEL, (
            f"{name} sets concurrency.cancel-in-progress: {conc['cancel-in-progress']!r} "
            f"and is not in NEVER_CANCEL ({sorted(NEVER_CANCEL)}). Restore "
            "cancel-in-progress: true, or record why this workflow may queue."
        )
        assert str(NEVER_CANCEL[name]).strip(), f"{name} has an empty NEVER_CANCEL reason"

    for name, reason in NEVER_CANCEL.items():
        path = WORKFLOW_DIR / name
        assert path.is_file(), f"NEVER_CANCEL names {name}, which does not exist"
        conc = _load(path).get("concurrency") or {}
        assert conc.get("cancel-in-progress") is False, (
            f"{name} is in NEVER_CANCEL because it must not cancel a superseded "
            f"run, but its concurrency says {conc.get('cancel-in-progress')!r}. "
            f"Reason on file: {reason}"
        )


def _doc_state_rows() -> dict[str, str]:
    """`<file>.yml` -> Actions state, from the table in docs/CI_WORKFLOWS.md.

    Parsed from the rendered table rather than trusted, so the doc and this file
    cannot drift apart silently: the table is the only in-tree record of which
    workflows are meant to report, because `gh workflow disable` writes to
    repository settings and leaves no trace in any file.
    """
    rows: dict[str, str] = {}
    for line in CI_DOC.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if not stripped.startswith("| `"):
            continue
        cells = [cell.strip() for cell in stripped.strip("|").split("|")]
        if len(cells) < 3:
            continue
        name = cells[0].strip("`")
        if name.endswith(".yml"):
            rows[name] = cells[2]
    return rows


def test_every_workflow_has_a_declared_actions_state():
    """Which workflows should be reporting is a reviewed fact, in the tree.

    Three states are honest, and the difference between them is the whole point:
    a workflow that fires and fails says what happened, while one that does not
    fire says nothing at all and is read as a pass. So every workflow must appear
    in the table with one of those three states, and both kinds of dark must
    carry evidence -- a measured reason for a deliberate dark, a dated reading for
    a hand disable.
    """
    rows = _doc_state_rows()
    assert rows, (
        "docs/CI_WORKFLOWS.md no longer has a parseable Actions-state table, and "
        "that table is the only in-tree record of which workflows are meant to "
        "report."
    )

    files = set(_all_workflows())
    assert set(rows) == files, (
        "the Actions-state table and .github/workflows/ disagree: "
        f"unrecorded={sorted(files - set(rows))} stale={sorted(set(rows) - files)}"
    )

    for name, state in rows.items():
        assert state in {"enabled", "dark", "disabled_manually"}, (
            f"{name} has Actions state {state!r}; the only honest states are "
            "`enabled` (fires, and reports whatever happened), `dark` (never "
            "fires, argued for in a diff, reason in DELIBERATELY_DARK) and "
            "`disabled_manually` (never fires, switched off by hand, dated "
            "reading in HAND_DISABLED). A workflow that cannot fire is not "
            "`enabled`, whatever the file was meant to do."
        )

    dark = {name for name, state in rows.items() if state == "dark"}
    assert dark == set(DELIBERATELY_DARK), (
        f"workflows marked dark in docs/CI_WORKFLOWS.md: {sorted(dark)} != "
        f"{sorted(DELIBERATELY_DARK)}. A dark workflow needs a measured reason on "
        "both sides, so changing one is a two-file edit."
    )


def test_a_hand_disabled_workflow_is_named_with_a_dated_reading():
    """A workflow switched off by hand cannot be `enabled`, and cannot be quiet.

    `gh workflow disable` writes to repository settings and leaves no trace in a
    file, so the Actions-state table in docs/CI_WORKFLOWS.md is the only in-tree
    record of which workflows can actually appear on a pull request. The measured
    drift this pins: `barebones-install.yml` was `disabled_manually` in settings
    while its row read `enabled`, which is the state this file's own header calls
    the one that is not truthful -- an absent check is indistinguishable from a
    pass.

    The fix is a third column value rather than a claim that a hand disable is a
    deliberate one. The two are different assertions with different evidence: a
    deliberate dark gate has an argument in the diff, a hand disable has a
    reading of settings taken on a date. Collapsing them would let the next
    reader believe somebody chose it.
    """
    rows = _doc_state_rows()

    hand_disabled = {
        name for name, state in rows.items() if state == "disabled_manually"
    }
    dark = {name for name, state in rows.items() if state == "dark"}
    assert hand_disabled == set(HAND_DISABLED), (
        "workflows marked disabled_manually in docs/CI_WORKFLOWS.md: "
        f"{sorted(hand_disabled)} != {sorted(HAND_DISABLED)}. A workflow that "
        "cannot fire must not read `enabled`, and saying so is a two-file edit: "
        "the row and HAND_DISABLED in this file."
    )

    assert not (hand_disabled & dark), (
        "a workflow is both deliberate-dark and hand-disabled, so the diff cannot "
        "say which claim to believe"
    )

    for name, (measured_on, how) in HAND_DISABLED.items():
        assert measured_on, f"{name}: HAND_DISABLED needs the date it was measured"
        assert how, (
            f"{name}: HAND_DISABLED needs the command that measured it, so the "
            "next reader can re-measure instead of trusting this snapshot"
        )
        assert name in rows, (
            f"{name} is listed as hand-disabled but has no row in the "
            "Actions-state table at all"
        )
        assert rows[name] == "disabled_manually", (
            f"{name} is in HAND_DISABLED, so its row must read "
            f"`disabled_manually`, not {rows[name]!r} -- a row that reads "
            "`enabled` for a workflow that cannot fire is the untruth this test "
            "exists to prevent"
        )