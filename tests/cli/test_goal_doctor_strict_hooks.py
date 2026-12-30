"""Opt-in strict blueprint hook tests; no binary/model/provider execution."""
from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest
from typer.testing import CliRunner

from swarm.core import swarm_cli


@pytest.fixture
def harness(tmp_path, monkeypatch):
    monkeypatch.setattr(swarm_cli.paths, "get_user_bin_dir", lambda: tmp_path)
    monkeypatch.setattr(swarm_cli.os, "access", lambda _p, _mode: True)
    for name in ("doctor", "audit", "verify", "report"):
        (tmp_path / name).write_text("# stub, not executed", encoding="utf-8")
    calls = []
    failure = {"name": "", "code": 0}

    def fake_run(args, **_kwargs):
        name = Path(args[0]).name
        calls.append(name)
        rc = failure["code"] if name == failure["name"] else 0
        return SimpleNamespace(returncode=rc, stdout="result", stderr="")

    monkeypatch.setattr(swarm_cli.subprocess, "run", fake_run)
    return tmp_path, calls, failure


def run(*args):
    return CliRunner().invoke(swarm_cli.app, ["launch", "doctor", *args])


def test_strict_hooks_runs_pre_main_listener_post_in_order(harness):
    _path, calls, failure = harness
    result = run("--pre", "audit", "--listen", "verify", "--post", "report",
                 "--strict-hooks", "--message", "do not print this prompt")
    assert result.exit_code == 0, result.stdout
    assert calls == ["audit", "doctor", "verify", "report"]
    assert "do not print this prompt" not in result.stdout


def test_strict_missing_pre_hook_blocks_main(harness):
    _path, calls, _failure = harness
    result = run("--pre", "missing", "--strict-hooks")
    assert result.exit_code == 1
    assert calls == []


def test_strict_pre_failure_blocks_main(harness):
    _path, calls, failure = harness
    failure.update(name="audit", code=11)
    result = run("--pre", "audit", "--strict-hooks")
    assert result.exit_code == 1
    assert calls == ["audit"]


def test_strict_post_failure_reports_nonzero(harness):
    _path, calls, failure = harness
    failure.update(name="report", code=9)
    result = run("--post", "report", "--strict-hooks")
    assert result.exit_code == 1
    assert calls == ["doctor", "report"]


def test_strict_main_failure_propagates_after_post(harness):
    _path, calls, failure = harness
    failure.update(name="doctor", code=8)
    result = run("--post", "report", "--strict-hooks")
    assert result.exit_code == 1
    assert calls == ["doctor", "report"]


def test_legacy_default_skips_missing_hooks_without_failing(harness):
    _path, calls, _failure = harness
    result = run("--pre", "missing")
    assert result.exit_code == 0
    assert calls == ["doctor"]


def test_strict_unsafe_hook_name_is_rejected(harness):
    _path, calls, _failure = harness
    result = run("--pre", "../escape", "--strict-hooks")
    assert result.exit_code == 1
    assert calls == []
