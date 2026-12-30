"""Herdr CLI discovery/invocation PATH parity (#2424).

Synthetic only: temporary directories holding a stub ``herdr`` script and/or a
Windows PE file named ``herdr``, an inherited ``PATH`` that does **not**
contain them, and the widened ``SWARM_CLI_PATH_DIRS`` that does. No live TUI,
no host config, no network.

The properties under test:

* discovery (``herdr_available`` / ``resolve_herdr_executable``) and a real
  local run (``_default_runner``) search the *same* PATH, so "available" can
  never disagree with "runnable";
* a binary that lives only in an expanded user bin (``~/.local/bin``) is found
  when the inherited PATH does not contain it;
* neither mutates ``os.environ``, nor the argv a custom runner or a remote
  transport receives;
* a binary this OS cannot exec — a host-mounted Windows PE — is skipped rather
  than reported, so an earlier unrunnable entry cannot shadow a valid binary
  later on the PATH, and invoking it raises ``HerdrCLIError``;
* a missing binary's error still contains ``not found on PATH``.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from unittest.mock import Mock

import pytest

from swarm.herdr.client import (
    HerdrClient,
    HerdrCLIError,
    _default_runner,
    herdr_child_environment,
    resolve_herdr_executable,
)

_STUB = """#!/bin/sh
printf '{"type":"agent_prompted","self":"%s"}' "$0"
"""

_PE_MAGIC = b"MZ\x90\x00"


def _write_stub(directory):
    """An executable stub named ``herdr`` in *directory*."""
    directory.mkdir(parents=True, exist_ok=True)
    if os.name == "nt":
        script = directory / "herdr_stub.py"
        stub = directory / "herdr.cmd"
        script.write_text(
            "import json, sys\n"
            f'print(json.dumps({{"type": "agent_prompted", "self": {str(stub)!r}}}))\n',
            encoding="utf-8",
        )
        stub.write_text(f'@echo off\r\n"{sys.executable}" "{script}" %*\r\n', encoding="utf-8")
        return stub
    stub = directory / "herdr"
    stub.write_text(_STUB)
    stub.chmod(0o755)
    return stub


def _same_exe(actual: str | None, expected) -> bool:
    if actual is None:
        return False
    if os.name == "nt":
        return os.path.normcase(os.path.normpath(actual)) == os.path.normcase(os.path.normpath(str(expected)))
    return actual == str(expected)


def _write_pe(directory):
    """An executable Windows PE named ``herdr`` (as a host mount presents it)."""
    directory.mkdir(parents=True, exist_ok=True)
    pe = directory / "herdr"
    pe.write_bytes(_PE_MAGIC)
    pe.chmod(0o755)
    return pe


@pytest.fixture
def widened_only(tmp_path, monkeypatch):
    """A stub ``herdr`` reachable *only* via ``SWARM_CLI_PATH_DIRS``."""
    bindir = tmp_path / "herdr-bin"
    _write_stub(bindir)
    # Inherited PATH is stripped of the stub: discovery must use the widened
    # path, not the caller's.
    monkeypatch.setenv("PATH", str(tmp_path / "empty"))
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.setenv("SWARM_CLI_PATH_DIRS", str(bindir))
    return bindir


def test_discovery_finds_herdr_only_on_the_widened_path(widened_only):
    assert shutil.which("herdr") is None, "stub must be absent from inherited PATH"
    resolved = resolve_herdr_executable()
    expected = widened_only / ("herdr.cmd" if os.name == "nt" else "herdr")
    assert _same_exe(resolved, expected)
    assert HerdrClient().herdr_available() is True


def test_user_cli_dir_is_found_when_inherited_path_is_narrow(tmp_path, monkeypatch):
    """``~/.local/bin/herdr`` with ``SWARM_CLI_PATH_DIRS`` unset and PATH empty."""
    home = tmp_path / "home"
    bindir = home / ".local" / "bin"
    expected = _write_stub(bindir)
    monkeypatch.setenv("PATH", str(tmp_path / "empty"))
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.delenv("SWARM_CLI_PATH_DIRS", raising=False)

    assert shutil.which("herdr") is None
    assert _same_exe(resolve_herdr_executable(), expected)
    assert HerdrClient().herdr_available() is True

    before = os.environ.get("PATH", "")
    payload = json.loads(_default_runner(["herdr"], timeout=30).stdout)
    assert _same_exe(payload["self"], expected)
    assert os.environ.get("PATH", "") == before


def test_real_run_sees_the_same_widened_path_without_mutating_environ(widened_only):
    before = os.environ.get("PATH", "")
    result = _default_runner(["herdr"], timeout=30)
    payload = json.loads(result.stdout)
    assert payload["type"] == "agent_prompted"
    # Executed the stub itself, reached through the widened PATH.
    expected = widened_only / ("herdr.cmd" if os.name == "nt" else "herdr")
    assert _same_exe(payload["self"], expected)
    assert os.environ.get("PATH", "") == before


def test_child_environment_only_widens_and_keeps_the_rest(monkeypatch, tmp_path):
    monkeypatch.setenv("PATH", str(tmp_path / "empty"))
    monkeypatch.setenv("HERDR_TEST_MARKER", "keep-me")
    env = herdr_child_environment()
    assert env["HERDR_TEST_MARKER"] == "keep-me"
    assert str(tmp_path / "empty") in env["PATH"]
    assert os.environ["PATH"] == str(tmp_path / "empty")


@pytest.mark.usefixtures("widened_only")
def test_missing_binary_is_unavailable_and_is_a_cli_error():
    assert HerdrClient(herdr_bin="herdr-not-installed").herdr_available() is False
    # The real runner raises FileNotFoundError; _invoke maps it to a CLI error.
    with pytest.raises(HerdrCLIError) as excinfo:
        HerdrClient(herdr_bin="herdr-not-installed").agent_list()
    assert excinfo.value.argv == ["herdr-not-installed", "agent", "list"]
    # Existing callers match this substring; do not reword it away.
    assert "not found on PATH" in str(excinfo.value)


def test_absolute_binary_keeps_its_own_semantics(tmp_path, monkeypatch):
    bindir = tmp_path / "abs"
    stub = _write_stub(bindir)
    monkeypatch.setenv("PATH", str(tmp_path / "empty"))
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.setenv("SWARM_CLI_PATH_DIRS", str(tmp_path / "not-a-dir"))

    # Not on PATH, but an absolute path is resolved directly.
    assert resolve_herdr_executable(str(stub)) == str(stub)
    assert HerdrClient(herdr_bin=str(stub)).herdr_available() is True
    # A non-executable absolute path is not available (POSIX execute bits).
    if os.name != "nt":
        missing = bindir / "herdr-noexec"
        missing.write_text(_STUB)
        missing.chmod(0o644)
        assert resolve_herdr_executable(str(missing)) is None
        assert HerdrClient(herdr_bin=str(missing)).herdr_available() is False


def test_bare_foreign_binary_is_rejected(tmp_path, monkeypatch):
    if os.name == "nt":
        pytest.skip("foreign-binary rule only applies to non-Windows hosts")
    bindir = tmp_path / "pe"
    _write_pe(bindir)
    monkeypatch.setenv("PATH", str(tmp_path / "empty"))
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.setenv("SWARM_CLI_PATH_DIRS", str(bindir))

    # Present and executable, yet unrunnable here: discovery must not report it.
    assert shutil.which("herdr", path=str(bindir)) == str(bindir / "herdr")
    assert resolve_herdr_executable() is None
    assert resolve_herdr_executable(str(bindir / "herdr")) is None
    assert HerdrClient().herdr_available() is False
    # Discovery rejected it; a real local run must not surface ENOEXEC.
    before = os.environ.get("PATH", "")
    with pytest.raises(HerdrCLIError) as excinfo:
        HerdrClient().agent_list()
    assert "not found on PATH" in str(excinfo.value)
    with pytest.raises(HerdrCLIError) as absolute:
        HerdrClient(herdr_bin=str(bindir / "herdr")).agent_list()
    assert "not found on PATH" in str(absolute.value)
    assert os.environ.get("PATH", "") == before


def test_unrunnable_entry_does_not_shadow_a_later_valid_binary(tmp_path, monkeypatch):
    if os.name == "nt":
        pytest.skip("foreign-binary rule only applies to non-Windows hosts")
    pe_dir = tmp_path / "mounted"
    ok_dir = tmp_path / "linux"
    _write_pe(pe_dir)
    _write_stub(ok_dir)
    monkeypatch.setenv("PATH", str(tmp_path / "empty"))
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    # The PE dir is searched first: a single ``shutil.which`` would stop there.
    monkeypatch.setenv("SWARM_CLI_PATH_DIRS", os.pathsep.join([str(pe_dir), str(ok_dir)]))

    assert resolve_herdr_executable() == str(ok_dir / "herdr")
    assert HerdrClient().herdr_available() is True

    # The real run executes the resolved Linux binary, not the PE shim.
    payload = json.loads(_default_runner(["herdr"], timeout=30).stdout)
    assert payload["self"] == str(ok_dir / "herdr")


@pytest.mark.usefixtures("widened_only")
def test_real_run_of_resolved_binary_succeeds_and_leaves_argv_intact():
    argv = ["herdr", "agent", "list"]
    original = list(argv)
    result = _default_runner(argv, timeout=30)
    assert result.returncode == 0
    assert json.loads(result.stdout)["type"] == "agent_prompted"
    # The runner pins its own copy; the caller's argv keeps the bare name.
    assert argv == original


@pytest.mark.usefixtures("widened_only")
def test_custom_runner_argv_is_untouched():
    calls: list[list[str]] = []

    def runner(argv, **_kwargs):
        calls.append(list(argv))
        return subprocess.CompletedProcess(argv, 0, '{"ok":true}', "")

    client = HerdrClient(runner=runner)
    client.agent_list()
    # The stub is on the widened path, but a fake runner still receives the
    # bare, operator-configured binary — no absolute resolution leaked in.
    assert calls == [["herdr", "agent", "list"]]
    assert client.herdr_available() is True


@pytest.mark.usefixtures("widened_only")
def test_remote_transport_still_receives_plain_argv():
    calls: list[list[str]] = []

    class Transport:
        def run(self, argv, **_kwargs):
            calls.append(list(argv))
            return subprocess.CompletedProcess(argv, 0, '{"ok":true}', "")

    HerdrClient(remote="box", transport=Transport()).workspace_list()
    assert calls == [["herdr", "--remote", "box", "workspace", "list"]]


@pytest.mark.skipif(os.name == "nt", reason="foreign-binary rule applies to non-Windows hosts")
def test_explicit_foreign_binary_never_reaches_the_os_runner(tmp_path, monkeypatch):
    binary = _write_pe(tmp_path / "foreign")
    execute = Mock(return_value=subprocess.CompletedProcess([], 0, '{"ok":true}', ""))
    monkeypatch.setattr("swarm.herdr.client.execute_command_safe", execute)

    with pytest.raises(HerdrCLIError, match="not found on PATH"):
        HerdrClient(herdr_bin=str(binary)).agent_list()
    execute.assert_not_called()


def test_explicit_script_is_actually_invoked(tmp_path):
    binary = _write_stub(tmp_path / "native-script")
    result = _default_runner([str(binary)], timeout=10)
    assert result.returncode == 0
    assert json.loads(result.stdout)["self"] == str(binary)


def test_explicit_native_binary_is_actually_invoked():
    result = _default_runner([sys.executable, "-c", "print('native-ok')"], timeout=10)
    assert result.returncode == 0
    assert result.stdout.strip() == "native-ok"


@pytest.mark.skipif(os.name == "nt", reason="POSIX execute permission semantics")
@pytest.mark.parametrize("write_binary", [_write_stub, _write_pe], ids=["script", "foreign"])
def test_explicit_nonexecutable_keeps_permission_error(tmp_path, write_binary):
    binary = write_binary(tmp_path / "nonexecutable")
    binary.chmod(0o644)
    with pytest.raises(PermissionError):
        _default_runner([str(binary)], timeout=10)
