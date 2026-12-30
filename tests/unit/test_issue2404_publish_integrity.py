"""#2404: Reconcile inert release-workflow identity with operator publication boundary.

Verifies:
1. publish.yml jobs are fail-closed in matthewhand/open-swarm-private.
2. Canonical package identity in pyproject.toml is os-core.
3. Private source is never automatically published to PyPI/TestPyPI.
4. Repository guards strictly enforce operator-controlled public mirror publication.
"""

from __future__ import annotations

from pathlib import Path
import tomllib
import yaml

REPO = Path(__file__).resolve().parents[2]
PUBLISH_WF = REPO / ".github" / "workflows" / "publish.yml"
PYPROJECT = REPO / "pyproject.toml"


def _load_workflow() -> dict:
    return yaml.safe_load(PUBLISH_WF.read_text(encoding="utf-8"))


def _load_pyproject() -> dict:
    return tomllib.loads(PYPROJECT.read_text(encoding="utf-8"))


def test_publish_workflow_exists():
    assert PUBLISH_WF.is_file(), f"{PUBLISH_WF} must exist"


def test_canonical_package_identity_in_pyproject():
    data = _load_pyproject()
    project = data.get("project", {})
    assert project.get("name") == "os-core", (
        f"pyproject.toml package name must be 'os-core', got {project.get('name')!r}"
    )
    assert project.get("version"), "pyproject.toml version must be declared"


def test_publish_workflow_is_inert_in_private_repository():
    wf = _load_workflow()
    jobs = wf.get("jobs", {})
    assert set(jobs.keys()) == {"build", "publish-testpypi", "publish-pypi"}, (
        f"Unexpected job list in publish.yml: {sorted(jobs.keys())}"
    )

    private_repo = "matthewhand/open-swarm-private"
    public_mirror = "matthewhand/open-swarm"

    for job_id, job_cfg in jobs.items():
        if_clause = job_cfg.get("if", "")
        assert if_clause, f"Job {job_id} must have a guard condition"

        # The guard must require public mirror, never private repo
        assert f"github.repository == '{public_mirror}'" in if_clause, (
            f"Job {job_id} must explicitly gate on {public_mirror}"
        )
        assert private_repo not in if_clause, (
            f"Job {job_id} must never allow automatic publishing from {private_repo}"
        )


def test_simulated_guard_evaluation():
    """Verify that simulating github.repository evaluates false on private repo under all triggers."""
    wf = _load_workflow()
    jobs = wf.get("jobs", {})

    def evaluate_guard(if_clause: str, repo: str, event_name: str, target: str) -> bool:
        expr = if_clause.replace("github.repository", repr(repo))
        expr = expr.replace("github.event_name", repr(event_name))
        expr = expr.replace("inputs.target", repr(target))
        expr = expr.replace("&&", " and ").replace("||", " or ")
        return bool(eval(expr, {"__builtins__": {}}, {}))

    # Test 1: On private repository, every job MUST evaluate to False in all situations
    for job_id, job_cfg in jobs.items():
        if_clause = job_cfg["if"]
        for event in ("release", "workflow_dispatch"):
            for target in ("pypi", "testpypi"):
                allowed = evaluate_guard(if_clause, "matthewhand/open-swarm-private", event, target)
                assert not allowed, f"Job {job_id} must NEVER run on private repo (event={event}, target={target})"

    # Test 2: On public mirror, jobs evaluate according to their target event
    # build runs on any event for public mirror
    assert evaluate_guard(jobs["build"]["if"], "matthewhand/open-swarm", "release", "pypi")
    assert evaluate_guard(jobs["build"]["if"], "matthewhand/open-swarm", "workflow_dispatch", "testpypi")

    # publish-testpypi runs only on workflow_dispatch with testpypi
    assert evaluate_guard(jobs["publish-testpypi"]["if"], "matthewhand/open-swarm", "workflow_dispatch", "testpypi")
    assert not evaluate_guard(jobs["publish-testpypi"]["if"], "matthewhand/open-swarm", "release", "pypi")

    # publish-pypi runs on release OR workflow_dispatch with pypi
    assert evaluate_guard(jobs["publish-pypi"]["if"], "matthewhand/open-swarm", "release", "pypi")
    assert evaluate_guard(jobs["publish-pypi"]["if"], "matthewhand/open-swarm", "workflow_dispatch", "pypi")
    assert not evaluate_guard(jobs["publish-pypi"]["if"], "matthewhand/open-swarm", "workflow_dispatch", "testpypi")


def test_workflow_documents_inert_policy():
    content = PUBLISH_WF.read_text(encoding="utf-8")
    assert "INERT / LEGACY WORKFLOW in matthewhand/open-swarm-private (#2404)" in content
    assert "matthewhand/open-swarm-private" in content
    assert "matthewhand/open-swarm" in content
    assert "os-core" in content
