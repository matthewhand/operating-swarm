"""Scoped tests for the oswarm alias comparison harness (no host CLI calls)."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import sys

REPO = Path(__file__).resolve().parents[2]
PROBE = REPO / "scripts" / "probe_cli_entrypoints.py"


def _module():
    spec = importlib.util.spec_from_file_location("oswarm_probe_under_test", PROBE)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_executable_never_uses_a_foreign_path_alias(monkeypatch, tmp_path):
    probe = _module()
    isolated = tmp_path / "owned-environment"
    bin_dir = isolated / "bin"
    bin_dir.mkdir(parents=True)
    monkeypatch.setattr(probe.sys, "prefix", str(isolated))
    # Even if a conflicting 'oswarm' exists in the ambient PATH, missing
    # in-environment entrypoints must fail rather than silently test that app.
    monkeypatch.setenv("PATH", str(tmp_path / "foreign-bin"))
    assert probe.executable("oswarm") is None

    candidate = bin_dir / "oswarm"
    candidate.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    assert probe.executable("oswarm") == str(candidate)


def test_probe_refuses_to_inherit_auth_and_compares_old_new_help(
    monkeypatch, tmp_path, capsys
):
    probe = _module()
    monkeypatch.setenv("API_AUTH_TOKEN", "secret-not-to-leak")
    monkeypatch.setenv("SWARM_SESSION_FILE", str(tmp_path / "private-cookie"))
    monkeypatch.setenv("SWARM_CONFIG_PATH", str(tmp_path / "private-config"))
    monkeypatch.setattr(probe, "executable", lambda name: f"/sandbox/{name}")
    state = {"phase": "before", "drift": False}

    def fake_run(binary, args, env):
        assert "API_AUTH_TOKEN" not in env
        assert "SWARM_SESSION_FILE" not in env
        assert "SWARM_CONFIG_PATH" not in env
        label = "/".join(args[:-1]) if args[-1] == "--help" and len(args) > 1 else args[0]
        if label == "--help":
            fingerprint = "old-banner" if state["phase"] == "before" else "new-banner"
        elif state["drift"] and label == "session":
            fingerprint = "changed-session-contract"
        else:
            fingerprint = "same-" + label
        return {"verdict": "ok", "exit": 0, "fingerprint": fingerprint}

    monkeypatch.setattr(probe, "run", fake_run)
    before = tmp_path / "before.json"
    after = tmp_path / "after.json"
    monkeypatch.setattr(sys, "argv", ["probe", "--phase", "before", "--deep-help", "--output", str(before)])
    assert probe.main() == 0
    baseline = json.loads(before.read_text(encoding="utf-8"))
    assert baseline["verdict"] == "pass"
    assert baseline["commands_checked"] == len(probe.HELP_PATHS) + len(probe.DEEP_HELP_PATHS)
    assert set(baseline["checks"]["root"]["exits"]) == {"os", "os-cli"}
    state["phase"] = "after"
    monkeypatch.setattr(sys, "argv", [
        "probe", "--phase", "after", "--deep-help", "--baseline-report", str(before),
        "--output", str(after),
    ])
    assert probe.main() == 0
    candidate = json.loads(after.read_text(encoding="utf-8"))
    assert candidate["baseline_comparison"]["verdict"] == "pass"
    assert candidate["baseline_comparison"]["changed_subcommand_help"] == []
    assert set(candidate["checks"]["root"]["exits"]) == {"os", "os-cli", "oswarm"}

    state["drift"] = True
    assert probe.main() == 1
    failed = json.loads(after.read_text(encoding="utf-8"))
    assert failed["verdict"] == "fail"
    assert failed["baseline_comparison"]["changed_subcommand_help"] == ["session"]
    assert "secret-not-to-leak" not in capsys.readouterr().out


def test_run_closes_stdin_and_normalizes_aliases(monkeypatch):
    probe = _module()
    captured = []

    def fake_subprocess(argv, **kwargs):
        captured.append(kwargs)
        class Process:
            returncode = 0
            stdout = f"Usage: {argv[0].split('/')[-1]} session --help"
        return Process()

    monkeypatch.setattr(probe.subprocess, "run", fake_subprocess)
    a = probe.run("/sandbox/os-cli", ["session", "--help"], {})
    b = probe.run("/sandbox/oswarm", ["session", "--help"], {})
    assert a["verdict"] == b["verdict"] == "ok"
    assert a["fingerprint"] == b["fingerprint"]
    assert all(entry["stdin"] == probe.subprocess.DEVNULL for entry in captured)


def test_read_only_json_probe_requires_parseable_output(monkeypatch):
    probe = _module()

    def fake_subprocess(_argv, **_kwargs):
        class Process:
            returncode = 0
            stdout = "informative output, but not JSON"
        return Process()

    monkeypatch.setattr(probe.subprocess, "run", fake_subprocess)
    bad = probe.run("/sandbox/oswarm", ["cli-agents", "--json"], {})
    assert bad["verdict"] == "error"
    assert bad["valid_json"] is False

    def good_subprocess(_argv, **_kwargs):
        class Process:
            returncode = 0
            stdout = '{"agents": []}'
        return Process()

    monkeypatch.setattr(probe.subprocess, "run", good_subprocess)
    good = probe.run("/sandbox/oswarm", ["cli-agents", "--json"], {})
    assert good["verdict"] == "ok"
    assert good["valid_json"] is True


def test_deep_help_routes_are_declared_on_actual_typer_command_tree():
    probe = _module()
    import typer.main
    from swarm.core.swarm_cli import app

    root = typer.main.get_command(app)
    for label, argv in {**probe.HELP_PATHS, **probe.DEEP_HELP_PATHS}.items():
        node = root
        for verb in argv[:-1]:
            assert verb in node.commands, (
                f"{label}: {verb!r} missing from command tree")
            node = node.commands[verb]
        assert argv[-1] == "--help", label
