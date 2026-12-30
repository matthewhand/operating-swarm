"""#2403: Restore mandatory dependency-install gates and separate no-runner evidence from test verdicts.

Verifies:
1. barebones-install.yml does not allow unconditional continue-on-error at job level.
2. Both barebones and deploy profiles execute import_all_swarm_modules.py.
3. Controlled missing dependency mutation demonstrably fails the import walk (fails closed).
4. Required modules in build_info are verified.
"""

from __future__ import annotations

import importlib
from pathlib import Path
from unittest.mock import patch
import yaml

REPO = Path(__file__).resolve().parents[2]
BAREBONES_WF = REPO / ".github" / "workflows" / "barebones-install.yml"
IMPORT_SCRIPT = REPO / ".github" / "scripts" / "import_all_swarm_modules.py"


def _load_workflow() -> dict:
    return yaml.safe_load(BAREBONES_WF.read_text(encoding="utf-8"))


def test_barebones_install_workflow_has_no_job_continue_on_error():
    wf = _load_workflow()
    jobs = wf.get("jobs", {})
    assert "barebones-import" in jobs, "barebones-import job must exist"
    assert "deploy-profile-import" in jobs, "deploy-profile-import job must exist"

    for job_id, job_cfg in jobs.items():
        coe = job_cfg.get("continue-on-error")
        assert coe is not True and str(coe).lower() != "true", (
            f"Job {job_id} must not set continue-on-error: true; genuine test failures must fail closed (#2403)"
        )


def test_workflow_steps_invoke_import_walk():
    wf = _load_workflow()
    jobs = wf.get("jobs", {})

    for job_id, job_cfg in jobs.items():
        steps = job_cfg.get("steps", [])
        runs = [str(step.get("run", "")) for step in steps if "run" in step]
        combined = "\n".join(runs)
        assert "import_all_swarm_modules.py" in combined, (
            f"Job {job_id} must execute import_all_swarm_modules.py"
        )


def test_controlled_missing_dependency_fails_gate():
    """Mutation test: a missing required dependency causes main() to return exit code 1."""
    # Dynamically load import_all_swarm_modules
    spec = importlib.util.spec_from_file_location("import_all_swarm_modules", IMPORT_SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    # Mutate REQUIRED_MODULES to include a non-existent package
    fake_required = {"non_existent_package_mutated": "non_existent_module_xyz_123"}
    with patch("swarm.core.build_info.REQUIRED_MODULES", fake_required):
        with patch.object(module, "_iter_module_names", return_value=[]):
            exit_code = module.main()
            assert exit_code == 1, (
                f"Controlled mutation: expected import_all_swarm_modules.main() to exit 1 on missing dependency, got {exit_code}"
            )


def test_required_modules_contract():
    from swarm.core.build_info import REQUIRED_MODULES, build_profile

    assert isinstance(REQUIRED_MODULES, dict)
    assert len(REQUIRED_MODULES) > 0, "REQUIRED_MODULES must declare core required dependencies"

    profile = build_profile()
    assert isinstance(profile, dict)
    assert "missing_required" in profile
    assert profile["missing_required"] == [], f"Missing required dependencies in active tree: {profile['missing_required']}"


def test_tui_omp_app_is_optional_and_cli_imports_without_textual():
    import subprocess
    import sys

    spec = importlib.util.spec_from_file_location("import_all_swarm_modules", IMPORT_SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    assert "swarm.tui.omp_app" in module.OPTIONAL_MODULES
    probe = subprocess.run(
        [
            sys.executable,
            "-c",
            (
                "import sys; "
                "sys.modules['textual'] = None; "
                "import swarm.tui.cli; "
                "assert 'swarm.tui.omp_app' not in sys.modules; "
                "print('OK')"
            ),
        ],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert probe.returncode == 0, probe.stderr + probe.stdout
    assert "OK" in probe.stdout
