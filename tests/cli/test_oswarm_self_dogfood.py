"""Actual subprocess evidence checks; no provider, remote host or model calls."""
from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys

import pytest


ROOT = Path(__file__).resolve().parents[2]


def _run_script(script: str, tmp_path: Path):
    return subprocess.run(
        [sys.executable, str(ROOT / "scripts" / script),
         "--output", str(tmp_path / "receipt.json")],
        cwd=ROOT, stdin=subprocess.DEVNULL, capture_output=True,
        text=True, timeout=45, check=False,
    )


def test_cli_planner_launches_two_real_bounded_subprocess_workers(tmp_path):
    result = _run_script("probe_oswarm_delegated_goal.py", tmp_path)
    assert result.returncode == 0, result.stderr[-400:]
    data = json.loads((tmp_path / "receipt.json").read_text())
    assert data["verdict"] == "pass"
    assert data["subprocess_roles"] == ["auditor", "verifier"]
    assert data["distinct_subprocesses"] == 2
    assert data["rounds"] == 2
    assert data["replanned"] and data["goal_met"]
    assert "no LLM" in data["scope"]


@pytest.mark.skipif(sys.platform.startswith("win"), reason="POSIX hook shell required")
def test_real_installed_oswarm_enforces_strict_hook_exit_codes(tmp_path):
    result = _run_script("probe_oswarm_strict_hooks.py", tmp_path)
    assert result.returncode == 0, result.stderr[-400:]
    data = json.loads((tmp_path / "receipt.json").read_text())
    assert data["verdict"] == "pass"
    assert len(data["cases"]) == 6
    assert [x["verdict"] for x in data["cases"]] == ["pass"] * 6
    assert data["cases"][0]["order"] == [
        "review_pre", "doctor_main", "review_listen", "review_post"
    ]
    assert data["cases"][-1]["exit"] == 0  # legacy behavior is unchanged


def test_ci_workflow_does_not_force_test_mode_for_compilation_lifecycle():
    # Several lifecycle tests explicitly verify SWARM_TEST_MODE=1, while
    # test_compile_and_both_aliases_build_identical_argv requires normal mode.
    # A job-level test flag silently breaks the normal-mode test.
    workflow = (ROOT / ".github/workflows/goal-doctor.yml").read_text(encoding="utf-8")
    assert 'SWARM_TEST_MODE: "1"' not in workflow.split("    steps:", 1)[0]
    assert "test_oswarm_self_dogfood.py" in workflow
    assert "pytest -q -o addopts=''" in workflow


def test_optional_free_worker_source_compiles_and_fails_closed_without_opencode(
    tmp_path, monkeypatch,
):
    import asyncio
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "oswarm_goal_loop_probe", ROOT / "scripts/probe_oswarm_delegated_goal.py"
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    compile(module.LIVE_WORKER_SCRIPT, "<free-worker>", "exec")
    compile(module.WORKER_SCRIPT, "<synthetic-worker>", "exec")
    assert "--pure" in module.LIVE_WORKER_SCRIPT
    assert "env_allowlist" in (ROOT / "scripts/probe_oswarm_delegated_goal.py").read_text()
    monkeypatch.setattr(module.shutil, "which", lambda _name: None)
    report = asyncio.run(module.demonstrate(tmp_path, live_free=True))
    assert report["verdict"] == "not_run"
    assert report["reason"] == "opencode unavailable"


def test_optional_free_worker_explicit_executable_is_absolute_and_executable(
    tmp_path, monkeypatch,
):
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "oswarm_goal_loop_probe_path", ROOT / "scripts/probe_oswarm_delegated_goal.py"
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    monkeypatch.setattr(module.shutil, "which", lambda _name: None)

    assert module._resolve_opencode_executable(None) is None
    assert module._resolve_opencode_executable(Path("relative/opencode")) is None
    binary = tmp_path / "opencode"
    binary.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    # The rejection of a non-executable file is a POSIX exec-bit property.
    # On Windows os.access(path, os.X_OK) reports True for any existing readable
    # file and chmod only toggles the read-only bit, so a 0o600 file is still
    # "executable" by that API and the assertion cannot hold there.
    if not sys.platform.startswith("win"):
        binary.chmod(0o600)
        assert module._resolve_opencode_executable(binary) is None
    binary.chmod(0o700)
    assert module._resolve_opencode_executable(binary) == str(binary)

@pytest.mark.skipif(sys.platform.startswith("win"), reason="POSIX process-group proof")
def test_live_worker_timeout_kills_its_descendants(tmp_path):
    import importlib.util
    import time

    spec = importlib.util.spec_from_file_location(
        "oswarm_goal_cleanup_probe", ROOT / "scripts/probe_oswarm_delegated_goal.py"
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    # Only replace the timeout in the disposable script. This never calls a
    # provider or touches an installed OpenCode executable.
    assert module.LIVE_WORKER_SCRIPT.count("timeout=75") == 1
    child_source = module.LIVE_WORKER_SCRIPT.replace("timeout=75", "timeout=0.5")
    binary = tmp_path / "fake-opencode"
    binary.write_text(
        "#!/bin/sh\n"
        'echo started > "$PWD/started"\n'
        '(sleep 1.2; echo orphan > "$PWD/orphan") &\n'
        "sleep 4\n",
        encoding="utf-8",
    )
    binary.chmod(0o700)
    receipt = tmp_path / "child-log.jsonl"
    result = subprocess.run(
        [sys.executable, "-c", child_source, "auditor", str(binary),
         "opencode/step-5-preview-free", str(receipt), "synthetic probe"],
        cwd=tmp_path, stdin=subprocess.DEVNULL, capture_output=True,
        text=True, timeout=5,
        env={"PATH": "/usr/bin:/bin"},
        check=False,
    )
    assert (tmp_path / "started").exists()
    assert result.returncode == 1
    data = json.loads(receipt.read_text().strip())
    assert data["failure"] == "TimeoutExpired"
    assert data["ai_completed"] is False
    time.sleep(1.3)
    assert not (tmp_path / "orphan").exists(), "orphaned process survived timeout"


@pytest.mark.skipif(sys.platform.startswith("win"), reason="POSIX shell fixture")
def test_live_worker_uses_pinned_model_and_accepts_valid_synthetic_event(tmp_path):
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "oswarm_goal_event_probe", ROOT / "scripts/probe_oswarm_delegated_goal.py"
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    binary = tmp_path / "fake-opencode"
    binary.write_text(
        "#!/bin/sh\n"
        """printf '%s\n' '{"part":{"type":"text","text":"synthetic success"}}'\n""",
        encoding="utf-8",
    )
    binary.chmod(0o700)
    receipt = tmp_path / "child-log.jsonl"
    result = subprocess.run(
        [sys.executable, "-c", module.LIVE_WORKER_SCRIPT, "auditor", str(binary),
         "opencode/step-5-preview-free", str(receipt), "synthetic probe"],
        cwd=tmp_path, stdin=subprocess.DEVNULL, capture_output=True,
        text=True, timeout=5,
        env={"PATH": "/usr/bin:/bin"},
        check=False,
    )
    assert result.returncode == 0, result.stderr[-300:]
    assert "synthetic success" in result.stdout
    data = json.loads(receipt.read_text().strip())
    assert data["ai_completed"] is True
    assert data["model"] == "opencode/step-5-preview-free"

@pytest.mark.parametrize("cancel_signal", ["SIGTERM", "SIGINT"])
@pytest.mark.skipif(sys.platform.startswith("win"), reason="POSIX signal-chain proof")
def test_live_worker_parent_cancel_kills_its_descendants(tmp_path, cancel_signal):
    import importlib.util
    import os
    import signal
    import time

    spec = importlib.util.spec_from_file_location(
        "oswarm_goal_parent_cancel", ROOT / "scripts/probe_oswarm_delegated_goal.py"
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    binary = tmp_path / "fake-opencode"
    binary.write_text(
        "#!/bin/sh\n"
        'echo "$$" > "$PWD/worker-pid"\n'
        'echo started > "$PWD/started"\n'
        '(sleep 1.0; echo orphan > "$PWD/orphan") &\n'
        "sleep 3\n",
        encoding="utf-8",
    )
    binary.chmod(0o700)
    receipt = tmp_path / "cancel-log.jsonl"
    parent = subprocess.Popen(
        [sys.executable, "-c", module.LIVE_WORKER_SCRIPT, "auditor", str(binary),
         "opencode/step-5-preview-free", str(receipt), "synthetic cancel"],
        cwd=tmp_path, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, start_new_session=True,
        env={"PATH": "/usr/bin:/bin"},
    )
    try:
        for _ in range(30):
            if (tmp_path / "started").exists():
                break
            time.sleep(0.03)
        assert (tmp_path / "started").exists()
        os.killpg(parent.pid, getattr(signal, cancel_signal))
        parent.communicate(timeout=3)
        time.sleep(1.2)
        assert not (tmp_path / "orphan").exists(), (
            "canceling the wrapper left a detached OpenCode child alive"
        )
    finally:
        worker_pid_file = tmp_path / "worker-pid"
        if worker_pid_file.exists():
            try:
                os.killpg(int(worker_pid_file.read_text()), signal.SIGKILL)
            except ProcessLookupError:
                pass
        if parent.poll() is None:
            os.killpg(parent.pid, signal.SIGKILL)
            parent.communicate(timeout=3)

@pytest.mark.skipif(sys.platform.startswith("win"), reason="POSIX shell fixture")
def test_live_worker_rejects_error_only_events_and_pins_flags(tmp_path):
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "oswarm_goal_failclosed", ROOT / "scripts/probe_oswarm_delegated_goal.py"
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    binary = tmp_path / "fake-opencode"
    binary.write_text("""#!/bin/sh
printf '%s\\n' "$@" > "$PWD/argv.txt"
printf '%s\\n' '{"part":{"type":"error","message":"synthetic denial"}}'
""", encoding="utf-8")
    binary.chmod(0o700)
    receipt = tmp_path / "child-log.jsonl"
    result = subprocess.run(
        [sys.executable, "-c", module.LIVE_WORKER_SCRIPT, "auditor", str(binary),
         "opencode/step-5-preview-free", str(receipt), "synthetic denial"],
        cwd=tmp_path, stdin=subprocess.DEVNULL, capture_output=True,
        text=True, timeout=5, env={"PATH": "/usr/bin:/bin"}, check=False,
    )
    assert result.returncode == 1
    data = json.loads(receipt.read_text().strip())
    assert data["ai_completed"] is False
    assert data["text_events"] == 0
    assert data["returncode"] == 0
    argv = (tmp_path / "argv.txt").read_text().splitlines()
    assert argv[:8] == [
        "run", "--pure", "--agent", "plan", "--model",
        "opencode/step-5-preview-free", "--format", "json",
    ]

@pytest.mark.skipif(sys.platform.startswith("win"), reason="POSIX shell fixture")
def test_live_worker_does_not_accept_text_followed_by_error(tmp_path):
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "oswarm_goal_mixed_event", ROOT / "scripts/probe_oswarm_delegated_goal.py"
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    binary = tmp_path / "fake-opencode"
    binary.write_text("""#!/bin/sh
printf '%s\\n' '{"part":{"type":"text","text":"synthetic response"}}'
printf '%s\\n' '{"type":"session.error","properties":{"error":"synthetic"}}'
""", encoding="utf-8")
    binary.chmod(0o700)
    receipt = tmp_path / "child-log.jsonl"
    result = subprocess.run(
        [sys.executable, "-c", module.LIVE_WORKER_SCRIPT, "auditor", str(binary),
         "opencode/step-5-preview-free", str(receipt), "synthetic error"],
        cwd=tmp_path, stdin=subprocess.DEVNULL, capture_output=True,
        text=True, timeout=5, env={"PATH": "/usr/bin:/bin"}, check=False,
    )
    assert result.returncode == 1
    data = json.loads(receipt.read_text().strip())
    assert data["ai_completed"] is False
    assert data["returncode"] == 0
    assert data["text_events"] == 1
    assert data["error_events"] == 1
