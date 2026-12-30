"""The SDK reference idempotency check and the mkdocs build run on every PR.

This file locks CI *wiring*, not SDK behaviour. The SDK surface contracts
themselves live in ``tests/unit/test_req857_sdk_docs.py``.

Two of the three steps in the old ``sdk-docs`` workflow could not be reached by
pytest, which is why they were lost rather than merely inconvenient:

* the reference pages under ``docs/sdk/reference/`` are generated, and nothing
  asserted that they still match what the generator produces. The doc suite only
  checks the directory exists and that ``index.md`` mentions ``swarm.core`` --
  a far weaker property, so a page could document a module that was never added
  and every test stayed green.
* ``mkdocs build`` was never run by any workflow.

The whole job sat behind ``if: false``, so a PR carried a check that verified
nothing while reading as a gate. The checks now run as ``sdk-reference`` in
``python-pytest.yml``, the workflow that actually gates PRs.

What is pinned here is the relocated contract, and each part is something a
future edit could quietly undo:

1. the job exists and is not switched off,
2. it is reachable -- ``python-pytest.yml`` still triggers on pull_request,
3. it runs the generator AND diffs the result, because regenerating without
   diffing proves nothing and diffing without regenerating checks a stale tree,
4. it builds mkdocs rather than only linting config,
5. it is fail-closed, and
6. that fail-closed check runs BEFORE the generator, which is what makes it
   non-vacuous.

Points 5 and 6 exist because ``gen && git diff --exit-code`` was measured to be
fail-OPEN in two separate ways on this tree, each of which produced a green run
that verified nothing:

* relocating the generator's output path -- ``git diff`` only compares tracked
  files, so pages that were never regenerated look unchanged;
* deleting a generated page -- it is absent from the checkout, the generator
  recreates it as an untracked file that ``git diff`` cannot see, and
  ``mkdocs build`` treats the resulting dangling nav entry as a WARNING and
  still exits 0.

Both are the failure mode ``measure-ci.mjs`` refuses for the measured-layout
gates: a harness that cannot read what it claims to measure is a FAILURE, never
a skip.
"""

from __future__ import annotations

import re
from pathlib import Path

import yaml

REPO = Path(__file__).resolve().parents[2]
WORKFLOW = REPO / ".github" / "workflows" / "python-pytest.yml"
GENERATOR = REPO / "scripts" / "gen_sdk_reference.py"
REFERENCE_DIR = REPO / "docs" / "sdk" / "reference"
JOB = "sdk-reference"

GEN_CMD = "uv run python scripts/gen_sdk_reference.py"


def _load() -> dict:
    return yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))


def _job() -> dict:
    jobs = _load()["jobs"]
    assert JOB in jobs, (
        f"python-pytest.yml has no {JOB!r} job, so the SDK reference "
        "idempotency check and the mkdocs build are not gating anything. The "
        "old sdk-docs.yml job is `if: false`, so nothing else runs them."
    )
    return jobs[JOB]


def _commands(job: dict) -> list[str]:
    """The step scripts reduced to the shell commands they actually execute.

    Matching raw `run:` text is the trap this file has to avoid: the job's own
    comments and its `::error::` messages name `scripts/gen_sdk_reference.py`
    and `mkdocs build` in prose, so a substring search over the whole blob passes
    even after the command itself is deleted. So continuation lines are joined,
    comment-only lines dropped, and trailing `# ...` comments removed -- the
    shell rule, since `#` only opens a comment at the start of a word.
    """
    commands: list[str] = []
    for step in job.get("steps") or []:
        if not isinstance(step, dict):
            continue
        run = str(step.get("run") or "")
        joined: list[str] = []
        pending = ""
        for line in run.splitlines():
            pending += line.strip() if pending.endswith("\\") else line.strip()
            if pending.endswith("\\"):
                pending = pending[:-1].strip() + " "
                continue
            joined.append(pending)
            pending = ""
        for line in joined:
            line = re.sub(r"\s+#.*$", "", line).strip()
            if line and not line.startswith("#"):
                commands.append(line)
    return commands


def _runs(job: dict, command: str) -> bool:
    """True only if `command` is actually invoked, not merely mentioned."""
    return any(line.startswith(command) or f" {command}" in line for line in _commands(job))


def test_sdk_reference_job_is_not_switched_off():
    """A disabled job reads as a gate to every future reader.

    Structural, off the parsed YAML rather than a search for the literal: the
    job's own comment explains what `if: false` used to be, so a substring
    search over the file text would match this file's own documentation.
    """
    job = _job()
    assert str(job.get("if", "")).lower() != "false", (
        f"python-pytest.yml's {JOB!r} job is `if: false`. It is the only place "
        "the SDK reference drift check runs; the workflow it was moved out of is "
        "quarantined, so a disabled job here means no check at all."
    )
    disabled = sorted(
        name
        for name, spec in _load()["jobs"].items()
        if str(spec.get("if", "")).lower() == "false"
    )
    assert not disabled, f"python-pytest.yml has job(s) permanently disabled: {disabled}"


def test_workflow_is_reachable_on_pull_request():
    """A job in a workflow with no pull_request trigger never runs."""
    triggers = _load().get("on", _load().get(True))  # PyYAML parses bare `on:` as True
    assert isinstance(triggers, dict), "python-pytest.yml `on:` must be a mapping"
    assert "pull_request" in triggers, "the SDK reference gate needs a pull_request trigger"


def test_generates_then_diffs():
    """Both halves, in order. This is the check the old quarantine lost."""
    commands = _commands(_job())
    gen = next((i for i, line in enumerate(commands) if line.startswith(GEN_CMD)), None)
    diff = next((i for i, line in enumerate(commands) if "git diff --exit-code" in line), None)
    assert gen is not None, (
        f"{JOB} never invokes {GEN_CMD!r} (only mentions it). Regenerating the "
        "reference pages is one half of the check; diffing a stale tree is the "
        "other, and neither alone means anything."
    )
    assert diff is not None, (
        f"{JOB} regenerates the reference pages but never diffs them, so it "
        "cannot detect that they were stale to begin with"
    )
    assert gen < diff, "the diff must come after regeneration, not before"


def test_builds_mkdocs():
    """The docs build is half the verification the quarantine lost."""
    assert _runs(_job(), "mkdocs build"), (
        f"{JOB} no longer invokes `mkdocs build`, so a broken mkdocstrings "
        "directive or a nav entry pointing at a missing file ships undetected. "
        "tests/unit/test_req857_sdk_docs.py only checks that mkdocs.yml names "
        "the plugins."
    )


def test_preconditions_make_the_diff_meaningful():
    """The gate must fail closed, not just run.

    `gen && git diff --exit-code` is fail-OPEN on its own, and the hole is
    specific: `git diff` only compares tracked files, so if the generator's
    output path moves it writes somewhere new, the committed pages are never
    regenerated, the diff is empty, and the job is green having measured
    nothing. Verified on this tree -- with the precondition removed, a relocated
    output path exits 0; with it, exit 1.

    This is the same refusal measure-ci.mjs encodes for the measured-layout
    gates: a harness that cannot read what it claims to measure is a FAILURE,
    never a skip.
    """
    commands = _commands(_job())
    blob = "\n".join(commands)
    assert "REGISTRY" in blob, (
        f"{JOB} must cross-check the generated pages against the generator's own "
        "registry, otherwise a renamed or relocated generator is a silent pass"
    )
    assert any("sys.exit" in line for line in commands), (
        f"{JOB} must exit non-zero when the generator did not write the "
        "committed pages; a warning would leave the check fail-open"
    )


def test_precondition_runs_before_the_generator():
    """Ordering is load-bearing, so it is pinned rather than left to review.

    A generated page DELETED in a commit is absent from the checkout. Run the
    cross-check first and the absence is visible; run it after generating and the
    generator has already recreated the file, so there is nothing left to see.
    `git diff` cannot cover this either -- a page HEAD does not track is
    untracked, so it never appears in a diff -- and `mkdocs build` does not
    either, because a nav entry pointing at a missing page is only a WARNING and
    the build still exits 0. Verified on this tree: with the cross-check ordered
    after generation, deleting docs/sdk/reference/remotes.md passes the job.

    Both fail-closed properties therefore depend on this order, and either can be
    reintroduced by a well-meaning "just merge the two steps into one" edit.
    """
    commands = _commands(_job())
    cross_check = next((i for i, line in enumerate(commands) if "gen.REGISTRY" in line), None)
    gen = next((i for i, line in enumerate(commands) if line.startswith(GEN_CMD)), None)
    assert cross_check is not None, f"{JOB} has no registry cross-check to order"
    assert gen is not None
    assert cross_check < gen, (
        f"{JOB} cross-checks the committed pages AFTER regenerating them, which "
        "makes the check vacuous: the generator recreates any page that is "
        "missing, so a deleted page passes the whole job. Move the cross-check "
        "ahead of the generator."
    )


def test_reference_pages_match_the_generator_right_now():
    """The property the gate enforces, asserted directly.

    Keeps the test honest when the workflow cannot be run: if a registry entry
    is added without regenerating, this fails here too, on a workstation, with
    the same message the CI step would emit.
    """
    import importlib.util

    spec = importlib.util.spec_from_file_location("gen_sdk_reference", GENERATOR)
    gen = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(gen)

    assert Path(gen.OUT).resolve() == REFERENCE_DIR.resolve(), (
        f"the generator writes to {gen.OUT}, not the committed {REFERENCE_DIR}"
    )
    expected = {f"{section}.md" for section in gen.REGISTRY} | {"index.md"}
    actual = {p.name for p in REFERENCE_DIR.glob("*.md")}
    assert expected == actual, (
        "reference pages do not match the generator registry: "
        f"missing={sorted(expected - actual)} unexpected={sorted(actual - expected)}. "
        "Run scripts/gen_sdk_reference.py and commit the result."
    )
