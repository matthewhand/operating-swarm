"""Issue #2362: opt-in, low-load synthetic launch deadline tests."""
from __future__ import annotations

import sys
import time
from types import SimpleNamespace

import pytest
from typer.testing import CliRunner

from swarm.core import swarm_cli

runner = CliRunner()


@pytest.fixture
def install(tmp_path, monkeypatch):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    monkeypatch.setattr(swarm_cli.paths, "get_user_bin_dir", lambda: bin_dir)
    monkeypatch.setenv("SWARM_SKIP_DOTENV", "true")

    def add(name, body):
        path = bin_dir / name
        path.write_text("#!/bin/sh\n" + body + "\n", encoding="utf-8")
        path.chmod(0o700)
        return path

    return tmp_path, add


def invoke(*flags):
    return runner.invoke(swarm_cli.app, ["launch", "doctor", *flags])


def test_absent_flags_preserve_original_subprocess_signature(install, monkeypatch):
    _root, add = install
    add("doctor", "exit 0")
    add("audit", "exit 0")
    calls = []

    def fake_run(argv, **kw):
        calls.append((list(argv), kw))
        return SimpleNamespace(returncode=0, stdout="ok", stderr="")

    monkeypatch.setattr(swarm_cli.subprocess, "run", fake_run)
    res = invoke("--pre", "audit", "--strict-hooks")
    assert res.exit_code == 0, res.output
    assert calls[0][1] == {"check": False}
    assert calls[1][1] == {"capture_output": True, "text": True, "check": False}


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX shell fixture")
def test_bounded_fast_stages_and_order(install):
    root, add = install
    trace = root / "trace"
    for role in ("pre", "doctor", "listen", "post"):
        add(role, f"echo {role} >> '{trace}'\nexit 0")
    res = invoke("--pre", "pre", "--listen", "listen", "--post", "post",
                 "--strict-hooks", "--hook-timeout", "1",
                 "--main-timeout", "1", "--total-timeout", "3")
    assert res.exit_code == 0, res.output
    assert trace.read_text().splitlines() == ["pre", "doctor", "listen", "post"]


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX shell fixture")
def test_strict_hook_timeout_blocks_main(install):
    root, add = install
    marker = root / "main-called"
    add("doctor", f"touch '{marker}'")
    add("slow", "sleep 2")
    res = invoke("--pre", "slow", "--strict-hooks", "--hook-timeout", "0.12")
    assert res.exit_code == 124, res.output
    assert not marker.exists()


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX shell fixture")
def test_non_strict_hook_timeout_continues_main(install):
    root, add = install
    marker = root / "main-called"
    add("doctor", f"touch '{marker}'")
    add("slow", "sleep 2")
    res = invoke("--pre", "slow", "--hook-timeout", "0.12")
    assert res.exit_code == 0, res.output
    assert marker.exists()
    assert "timed out" in res.output.lower()


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX shell fixture")
def test_main_timeout_runs_post_but_skips_listen(install):
    root, add = install
    marker = root / "post"
    listener = root / "listen"
    add("doctor", "sleep 2")
    add("post", f"touch '{marker}'")
    add("listen", f"touch '{listener}'")
    res = invoke("--post", "post", "--listen", "listen",
                 "--strict-hooks", "--main-timeout", "0.12")
    assert res.exit_code == 124, res.output
    assert marker.exists()
    assert not listener.exists()


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX shell fixture")
def test_total_budget_stops_pre_before_main(install):
    root, add = install
    marker = root / "main"
    add("doctor", f"touch '{marker}'")
    add("slow", "sleep 2")
    res = invoke("--pre", "slow", "--total-timeout", "0.13")
    assert res.exit_code == 124, res.output
    assert not marker.exists()


@pytest.mark.parametrize("bad", ["0", "-1", "nan", "inf", "-inf"])
def test_invalid_timeouts_fail_before_launch(install, bad):
    _root, add = install
    add("doctor", "exit 0")
    res = invoke("--hook-timeout", bad)
    assert res.exit_code != 0
    assert "positive finite" in res.output


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX shell fixture")
def test_bounded_stdout_capture_capped(install):
    _root, add = install
    add("doctor", f"'{sys.executable}' -c 'print(\"x\" * 300000)'")
    res = invoke("--main-timeout", "2", "--show-bounded-output")
    assert res.exit_code == 0, res.output[-350:]
    assert "truncated" in res.output


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX shell fixture")
def test_parent_exits_but_descendant_holds_pipe(install):
    root, add = install
    marker = root / "orphan-output"
    add("doctor", f"(sleep 0.5; touch '{marker}') &\nexit 0")
    res = invoke("--main-timeout", "0.12")
    assert res.exit_code == 124, res.output
    time.sleep(0.55)
    assert not marker.exists(), "pipe-holder survived bounded process-group cleanup"

@pytest.mark.skipif(sys.platform == "win32", reason="POSIX shell fixture")
def test_main_timeout_status_not_masked_by_failed_post_hook(install):
    _root, add = install
    add("doctor", "sleep 2")
    add("post", "exit 7")
    res = invoke("--post", "post", "--strict-hooks", "--main-timeout", "0.12")
    assert res.exit_code == 124, res.output


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX shell fixture")
def test_non_strict_main_failure_keeps_legacy_zero_exit(install):
    _root, add = install
    add("doctor", "exit 7")
    res = invoke("--hook-timeout", "0.5")
    assert res.exit_code == 0, res.output
    assert "Return Code: 7" in res.output


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX shell fixture")
def test_total_budget_across_sequential_hooks(install):
    root, add = install
    marker = root / "main"
    add("doctor", f"touch '{marker}'")
    add("slow1", "sleep 0.13")
    add("slow2", "sleep 1")
    res = invoke("--pre", "slow1,slow2", "--total-timeout", "0.21")
    assert res.exit_code == 124, res.output
    assert not marker.exists()
