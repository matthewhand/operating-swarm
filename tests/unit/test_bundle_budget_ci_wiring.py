"""The production bundle budget must be reached from a pull request.

The situation this file was written for
---------------------------------------

``webui/frontend/scripts/bundle-budget.mjs`` is the only thing keeping the
entry chunk under 600 KB minified and keeping ``three`` off the initial chat
graph. It is fail-closed in every direction -- a missing ``dist``, a missing or
malformed budget file, a non-positive limit, an oversized chunk, and a
forbidden fingerprint all exit non-zero, and
``tests/core/test_bundle_budget_1443.py`` exercises the script itself against
fixture trees on every run.

None of that helps if CI never invokes it. And nothing checked. Measured on
this tree before this file existed:

* ``grep -rn 'tsc-ratchet\\|measure:ci' tests/`` returned nothing at all.
* ``tsc-ratchet.yml`` was named in exactly one place --
  ``tests/unit/test_ci_budget.py`` -- and only as a member of ``PR_OK``, whose
  whole purpose is to *skip* the file. It was a skip, not a check.
* ``tests/core/test_bundle_budget_1443.py`` inspects ``package.json`` and then
  globs workflow *filenames* for "bundle" or "budget". ``tsc-ratchet.yml``
  matches neither, so it was never even considered.

So deleting the ``Production bundle budget`` step -- the single step in all of
CI that reaches the script -- left every workflow-reading test green: 28 passed,
0 failed, with the budget unenforced on the machine that reviews the diff.

It was in fact wired up, via ``run: npm run build`` and the ``build`` script's
``vite build && node scripts/bundle-budget.mjs``. That is a working gate, and it
is invisible at the point of review: no workflow names the script, so the only
way to confirm the budget runs is to know that ``npm run build`` implies it.
This file makes that fact assertable.

Why the assertions resolve ``npm run`` instead of matching text
---------------------------------------------------------------

The obvious version of this test greps the workflow for
``bundle-budget.mjs``. It passes on a workflow that mentions the script in a
comment, in a step *name*, or in an ``::error::`` message -- and this workflow
is full of exactly that kind of prose. So a mutation that deletes the command
and leaves a comment mentioning it stays green.

Instead this file reduces each step's ``run:`` block to the shell lines it
actually executes, then follows ``npm run <script>`` through ``package.json``
to the command that script really expands to, transitively. The gate is
therefore pinned at the only level that means anything: the command the shell
will run. ``measure-ci.mjs`` is the model for the same idea on the JavaScript
side -- a harness that cannot read what it claims to measure is a failure,
never a skip.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import yaml

REPO = Path(__file__).resolve().parents[2]
WORKFLOW = REPO / ".github" / "workflows" / "tsc-ratchet.yml"
FRONTEND = REPO / "webui" / "frontend"
PACKAGE = FRONTEND / "package.json"
BUDGET_SCRIPT = "scripts/bundle-budget.mjs"
MEASURE_SCRIPT = "scripts/measure-ci.mjs"
JOB = "tsc-ratchet"

_NPM_RUN = re.compile(r"\bnpm\s+run\s+(?:--\S+\s+)*([A-Za-z0-9:_-]+)")
_TRAILING_COMMENT = re.compile(r"\s+#.*$")

_SCRIPTS: dict[str, str] = json.loads(PACKAGE.read_text(encoding="utf-8"))["scripts"]


def _load() -> dict:
    assert WORKFLOW.is_file(), (
        f"{WORKFLOW.name} is gone. It is the only pull-request job that builds "
        "the SPA, and building the SPA is what runs the bundle budget: nothing "
        "else in CI measures the entry chunk. If the frontend gates are moving, "
        "move the budget with them and record it in docs/CI_WORKFLOWS.md."
    )
    return yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))


def _job() -> dict:
    jobs = _load().get("jobs") or {}
    assert JOB in jobs, f"{WORKFLOW.name} has no {JOB!r} job (found {sorted(jobs)})"
    return jobs[JOB]


def _steps() -> list[dict]:
    return [s for s in (_job().get("steps") or []) if isinstance(s, dict)]


def _shell_lines(run: str) -> list[str]:
    """A `run:` block reduced to the shell lines it executes.

    Continuation lines are joined, comment-only lines dropped, and trailing
    ``# ...`` comments stripped -- the shell rule, since ``#`` only opens a
    comment at the start of a word. Without this, the block comment above the
    measured-layout steps (which names the build step and the stylesheet) would
    be indistinguishable from a command.
    """
    joined: list[str] = []
    pending = ""
    for line in run.splitlines():
        stripped = line.strip()
        if pending:
            pending = f"{pending} {stripped}".strip()
        else:
            pending = stripped
        if pending.endswith("\\"):
            pending = pending[:-1].strip()
            continue
        joined.append(pending)
        pending = ""
    if pending:
        joined.append(pending)
    out = []
    for line in joined:
        line = _TRAILING_COMMENT.sub("", line).strip()
        if line and not line.startswith("#"):
            out.append(line)
    return out


def _executed_lines() -> list[str]:
    """Every shell line the job runs, with `npm run X` expanded to X's body."""
    out: list[str] = []
    seen: set[str] = set()

    def expand(command: str, depth: int = 0) -> None:
        if depth > 5:
            return
        for name in _NPM_RUN.findall(command):
            if name in seen:
                continue
            body = _SCRIPTS.get(name)
            if not body:
                continue
            seen.add(name)
            out.extend(_shell_lines(body))
            expand(body, depth + 1)

    for step in _steps():
        for line in _shell_lines(str(step.get("run") or "")):
            out.append(line)
            expand(line)
    return out


def _first_index(needle: str) -> int | None:
    for i, line in enumerate(_executed_lines()):
        if needle in line:
            return i
    return None


# --------------------------------------------------------------------------
# The gate is reachable, and switched on.
# --------------------------------------------------------------------------


def test_a_pull_request_that_touches_the_spa_triggers_this_workflow():
    """The budget is a function of the frontend, so the path filter is the reach.

    A budget that only ran on a schedule would catch a regression months after
    it shipped, which is the same lag the mirror-drift detector exists to
    complain about.
    """
    triggers = _load().get("on", _load().get(True))  # PyYAML parses bare `on:` as True
    assert isinstance(triggers, dict), "the workflow's `on:` must be a mapping"
    for event in ("pull_request", "push"):
        assert event in triggers, (
            f"the bundle budget job has no {event} trigger, so a change to the "
            "SPA is never measured before it is reviewed"
        )
        paths = (triggers[event] or {}).get("paths") or []
        assert "webui/frontend/**" in paths, (
            f"the {event} path filter is {paths}, which does not include the "
            "frontend. The budget file, the script and every dependency that "
            "moves the bundle live under webui/frontend/."
        )


def test_the_job_is_not_switched_off():
    """A disabled job reads as a gate to every future reader."""
    assert str(_job().get("if", "")).lower() != "false", (
        f"the {JOB!r} job is `if: false`. It is the only place the bundle is "
        "built and measured, so a disabled job here means the budget is checked "
        "by whoever runs a build next rather than by the reviewer looking at "
        "the diff."
    )
    disabled = sorted(
        name for name, spec in _load()["jobs"].items() if str(spec.get("if", "")).lower() == "false"
    )
    assert not disabled, f"{WORKFLOW.name} has job(s) permanently disabled: {disabled}"


def test_dependencies_come_from_the_lockfile():
    """A byte budget measured against floated dependencies is not a budget.

    `npm install` may resolve a semver range to a different patch than the one
    the lockfile pins, so the same commit would measure two different bundles
    and the ceiling would drift with the registry rather than with the code.
    """
    assert any(line == "npm ci" or line.startswith("npm ci ") for line in _executed_lines()), (
        "the frontend job must install with `npm ci`. `npm install` can float "
        "within the semver ranges, so the bundle the budget measures would not "
        "be the bundle the lockfile describes.\n"
        f"executed: {_executed_lines()}"
    )


def test_the_node_version_is_pinned_and_meets_the_engines_floor():
    """Node changes minified output, so an unpinned toolchain makes the ceiling
    move on its own and a green run means nothing about the code."""
    setup = [s for s in _steps() if "actions/setup-node" in str(s.get("uses", ""))]
    assert setup, f"{WORKFLOW.name} does not set up Node; the job cannot build anything"
    version = str((setup[0].get("with") or {}).get("node-version", ""))
    assert version and version not in {"lts/*", "node", "latest"}, (
        f"node-version is {version!r}. Pin it to a literal major so the byte "
        "budget is measured against one toolchain."
    )
    engines = json.loads(PACKAGE.read_text(encoding="utf-8")).get("engines", {}).get("node", "")
    floor = re.search(r">=\s*(\d+)", engines)
    assert floor, f"package.json engines.node is {engines!r}; expected a >=X.Y.Z floor"
    assert int(version.split(".")[0]) >= int(floor.group(1)), (
        f"CI builds the SPA on Node {version} but package.json requires {engines}. "
        "A build below the declared floor is not the build that ships."
    )


# --------------------------------------------------------------------------
# The gate itself: what the shell will actually run.
# --------------------------------------------------------------------------


def test_an_executed_command_reaches_the_bundle_budget_script():
    """The assertion that was missing, and the reason this file exists.

    Checked against the executed command with `npm run` resolved through
    package.json -- not against the file text, which mentions the budget
    nowhere at all, and not against a substring, which a comment satisfies.
    """
    lines = _executed_lines()
    assert (FRONTEND / BUDGET_SCRIPT).is_file(), f"{BUDGET_SCRIPT} has moved; update this test"
    reaching = [line for line in lines if BUDGET_SCRIPT in line]
    assert reaching, (
        f"no command in {WORKFLOW.name} invokes {BUDGET_SCRIPT}. The production "
        "build in CI would then produce an unbounded bundle, and the budget "
        "would only ever be enforced by whoever runs a build locally.\n"
        f"executed commands: {lines}"
    )


def test_the_bundle_is_built_in_the_same_run_as_it_is_measured():
    """Otherwise the budget measures whatever `dist/` happened to contain."""
    build = _first_index("vite build")
    budget = _first_index(BUDGET_SCRIPT)
    assert build is not None, (
        f"{WORKFLOW.name} never runs `vite build`, so the budget would measure "
        f"whatever dist/ was already on the runner.\nexecuted: {_executed_lines()}"
    )
    assert budget is not None and build <= budget, (
        f"the bundle is measured before it is built (build at line {build}, "
        f"budget at line {budget}). On a clean runner that is a hard failure; "
        "on a cached one it is a budget check against the wrong artefact."
    )


def test_the_measured_layout_gates_are_invoked_and_run_after_the_build():
    """`measure:ci` is the job's second gate and it reads the BUILT stylesheet.

    `measure-rail-chrome.mjs` does not build on demand, deliberately: a gate
    that quietly rebuilds a different bundle would be measuring fiction. So the
    order is load-bearing in both directions -- the gates must run at all, and
    they must run after the build they measure.
    """
    lines = _executed_lines()
    assert (FRONTEND / MEASURE_SCRIPT).is_file(), f"{MEASURE_SCRIPT} has moved; update this test"
    measure = next((i for i, line in enumerate(lines) if MEASURE_SCRIPT in line), None)
    assert measure is not None, (
        f"no command in {WORKFLOW.name} invokes {MEASURE_SCRIPT}, so the "
        "measured-layout gates do not run in CI. jsdom has no layout engine, so "
        "every shipping-visible geometry claim is checked by hand instead.\n"
        f"executed commands: {lines}"
    )
    build = _first_index("vite build")
    assert build is not None and build < measure, (
        f"the measured-layout gates run at line {measure}, before the build at "
        f"line {build}. They read the built stylesheet, so they would be "
        "measuring the previous -- or no -- bundle."
    )


def test_the_build_gate_is_not_reachable_only_through_a_step_name():
    """Guards against the failure mode this file's own docstring describes.

    A test that searched the workflow for `npm run build` would pass if the
    command were deleted and the step renamed to mention it. This asserts the
    opposite direction too: the executed line really is an ``npm run`` of a
    script that exists, so the indirection cannot rot into a dangling name.
    """
    names = [str(s.get("name") or "") for s in _steps()]
    budget_steps = [n for n in names if "bundle" in n.lower() and "budget" in n.lower()]
    assert budget_steps, (
        "the step that enforces the bundle budget is no longer identifiable by "
        f"name. Steps: {names}"
    )
    invoked = _NPM_RUN.findall("\n".join(_executed_lines()))
    assert invoked, "no `npm run` command is executed, so nothing is expanded from package.json"
    for name in invoked:
        assert name in _SCRIPTS, (
            f"the job runs `npm run {name}` but package.json defines no such "
            f"script. Defined: {sorted(_SCRIPTS)}"
        )
