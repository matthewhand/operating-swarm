"""Codex catalog discovery: the four failure modes stay distinct.

Discovery is ``which`` / ``stat`` only (REQ-157): it never runs a binary and
never probes credentials. The one thing it must not do is collapse *installed*
into *runnable*, or an authentication answer into an execution error — those
are different operator actions with different fixes.
"""

from __future__ import annotations

import os
import stat
import sys
from pathlib import Path

import pytest

from swarm.core import cli_catalog
from swarm.core.cli_adapter import (
    AUTH_AUTHENTICATED,
    AUTH_NOT_INSTALLED,
    AUTH_PROBE_FAILED,
    AUTH_UNAUTHENTICATED,
    AUTH_UNKNOWN,
    CliAdapter,
)
from swarm.utils.cli_path import (
    EXEC_FOREIGN,
    EXEC_MISSING,
    EXEC_NOT_EXECUTABLE,
    EXEC_RUNNABLE,
    INSTALL_INSTALLED,
    INSTALL_MISSING,
    classify_cli_binary,
)

PY = sys.executable


def _make(tmp_path, name: str, *, executable: bool = True, body: str = "") -> str:
    path = tmp_path / name
    path.write_text(body or "#!/bin/sh\nexit 0\n", encoding="utf-8")
    mode = 0o755 if executable else 0o644
    path.chmod(mode)
    return str(path)


@pytest.fixture
def one_cli_on_path(tmp_path, monkeypatch):
    """A PATH holding exactly one executable, so locate_cli_file cannot cheat."""

    def _install(name: str = "codex", **kw) -> str:
        d = tmp_path / "bin"
        d.mkdir(exist_ok=True)
        path = _make(d, name, **kw)
        monkeypatch.setenv("PATH", str(d))
        monkeypatch.delenv("PATHEXT", raising=False)
        return path

    return _install


# --------------------------------------------------------------------------- #
# Installation vs runnable
# --------------------------------------------------------------------------- #


def test_absent_executable_is_missing_not_a_broken_install():
    verdict = classify_cli_binary(None)
    assert verdict == {"installation": INSTALL_MISSING, "executable": EXEC_MISSING}


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX executable mode bit check")
def test_present_but_non_executable_file_is_installed_and_not_runnable(tmp_path):
    path = _make(tmp_path, "codex", executable=False)
    verdict = classify_cli_binary(path)
    assert verdict["installation"] == INSTALL_INSTALLED
    assert verdict["executable"] == EXEC_NOT_EXECUTABLE


def test_executable_file_is_installed_and_runnable(tmp_path):
    path = _make(tmp_path, "codex")
    verdict = classify_cli_binary(path)
    assert verdict == {"installation": INSTALL_INSTALLED, "executable": EXEC_RUNNABLE}


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX executable mode bit check")
def test_locate_cli_file_finds_a_non_runnable_install(one_cli_on_path):
    # which_cli would answer "not found" here. The file is still installed, and
    # reporting it as missing is what sends an operator to reinstall a CLI that
    # is present but has the wrong mode bits.
    path = one_cli_on_path(executable=False)
    assert cli_catalog.locate_cli_file("codex") == path
    assert cli_catalog.which_cli("codex") is None


def test_locate_cli_file_resolves_a_bare_name_through_path(one_cli_on_path):
    path = one_cli_on_path()
    assert cli_catalog.locate_cli_file("codex") == path


def test_locate_cli_file_accepts_an_explicit_path(tmp_path):
    path = _make(tmp_path, "codex")
    assert cli_catalog.locate_cli_file(path) == path
    assert cli_catalog.locate_cli_file(str(tmp_path / "nope")) is None


def test_locate_cli_file_empty_name_is_none():
    assert cli_catalog.locate_cli_file("") is None


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX mode bits")
def test_a_foreign_binary_is_installed_but_not_runnable_here(tmp_path):
    path = tmp_path / "codex.exe"
    path.write_bytes(b"MZ\x90\x00" + b"\x00" * 64)
    path.chmod(0o755)
    if classify_cli_binary(str(path))["executable"] == EXEC_FOREIGN:
        assert classify_cli_binary(str(path))["installation"] == INSTALL_INSTALLED
    else:
        pytest.skip("host does not classify PE headers as foreign")


# --------------------------------------------------------------------------- #
# The catalog readiness payload
# --------------------------------------------------------------------------- #


def test_readiness_separates_installation_from_execution(one_cli_on_path):
    path = one_cli_on_path()
    readiness = cli_catalog.cli_readiness("codex")
    assert readiness["installation"] == INSTALL_INSTALLED
    assert readiness["executable"] == EXEC_RUNNABLE
    assert readiness["path"] == path


def test_readiness_of_a_missing_cli_reports_no_path(one_cli_on_path):
    one_cli_on_path("codex-ghost")  # a bin dir that exists but holds no codex
    readiness = cli_catalog.cli_readiness("codex")
    assert readiness["installation"] == INSTALL_MISSING
    assert readiness["executable"] == EXEC_MISSING
    assert readiness["path"] is None


def test_readiness_never_claims_an_auth_or_execution_verdict(one_cli_on_path):
    # Discovery is PATH/stat only. A CLI that is installed says nothing about
    # whether it is logged in or whether it returns.
    one_cli_on_path()
    readiness = cli_catalog.cli_readiness("codex")
    assert readiness["authentication"] == "not_probed"
    assert readiness["execution"] == "not_run"


def test_catalog_payload_readiness_covers_every_catalog_cli(one_cli_on_path):
    one_cli_on_path()
    payload = cli_catalog.cli_agents_catalog_payload({})
    assert set(payload["readiness"]) == set(cli_catalog.catalog_names())
    assert payload["readiness"]["codex"]["executable"] == EXEC_RUNNABLE


# --------------------------------------------------------------------------- #
# The opt-in auth probe: authentication vs execution failure
# --------------------------------------------------------------------------- #


def _auth_adapter(body: str, **extra):
    from swarm.core.cli_adapter import CliAgentConfig

    cfg = CliAgentConfig(
        name="codex",
        cmd=[PY, "-c", "pass", "{prompt}"],
        prompt_mode="arg",
        auth_check=[PY, "-c", body],
        **extra,
    )
    return CliAdapter(cfg)


async def test_auth_probe_zero_exit_is_authenticated():
    adapter = _auth_adapter("import sys; sys.exit(0)", auth_denials=["not logged in"])
    assert await adapter.check_auth() == AUTH_AUTHENTICATED


async def test_auth_probe_denial_marker_is_unauthenticated():
    adapter = _auth_adapter(
        "import sys; print('Not logged in', file=sys.stderr); sys.exit(1)",
        auth_denials=["not logged in"],
    )
    assert await adapter.check_auth() == AUTH_UNAUTHENTICATED


async def test_auth_probe_rejected_argv_is_a_probe_failure_not_a_denial():
    # Ground truth measured against the real CLI: `codex login status` exits 1
    # with "Not logged in" when there is no credential, and exits 2 with
    # "unrecognized subcommand" for a bad argv. Only the first is about
    # credentials.
    adapter = _auth_adapter(
        "import sys; print('unrecognized subcommand', file=sys.stderr); sys.exit(2)",
        auth_denials=["not logged in"],
    )
    assert await adapter.check_auth() == AUTH_PROBE_FAILED


async def test_auth_probe_crash_is_a_probe_failure():
    adapter = _auth_adapter(
        "raise SystemExit(3)", auth_denials=["not logged in"]
    )
    assert await adapter.check_auth() == AUTH_PROBE_FAILED


async def test_auth_probe_without_declared_denials_never_claims_unauthenticated():
    adapter = _auth_adapter("import sys; print('Not logged in'); sys.exit(1)")
    assert await adapter.check_auth() == AUTH_PROBE_FAILED


async def test_auth_probe_without_auth_check_is_unknown():
    from swarm.core.cli_adapter import CliAgentConfig

    adapter = CliAdapter(
        CliAgentConfig(name="codex", cmd=[PY, "-c", "pass", "{prompt}"], prompt_mode="arg")
    )
    assert await adapter.check_auth() == AUTH_UNKNOWN


async def test_auth_probe_missing_executable_is_not_installed():
    adapter = CliAdapter.from_config(
        "ghost",
        {"cmd": ["definitely-not-a-real-cli-zzz", "{prompt}"], "auth_check": ["true"]},
    )
    assert await adapter.check_auth() == AUTH_NOT_INSTALLED


# --------------------------------------------------------------------------- #
# Catalog declarations the probe relies on
# --------------------------------------------------------------------------- #


def test_catalog_codex_declares_a_working_auth_check_and_its_denial():
    entry = cli_catalog.catalog_entry("codex")
    assert entry["auth_check"] == ["codex", "login", "status"]
    assert entry["auth_denials"] == ["not logged in"]


def test_catalog_codex_declares_store_backed_listing_not_a_list_argv():
    assert cli_catalog.list_sessions_argv("codex") is None
    assert cli_catalog.list_sessions_store("codex") == cli_catalog.CODEX_SESSIONS_STORE
    assert cli_catalog.can_list_sessions("codex") is True


def test_codex_resume_and_fork_argv_are_both_declared():
    policy = cli_catalog.session_policy("codex")
    assert policy["resume_argv"] == ["resume", "{session_id}"]
    assert policy["fork_argv"] == ["fork", "{session_id}"]
    assert policy["resume_insert"] == 2


def test_auth_denials_rejects_a_non_string_list():
    from swarm.core.cli_adapter import CliAdapterError, CliAgentConfig

    with pytest.raises(CliAdapterError, match="auth_denials"):
        CliAgentConfig(
            name="codex",
            cmd=[PY, "-c", "pass", "{prompt}"],
            prompt_mode="arg",
            auth_denials=[1, 2],
        )


@pytest.mark.skipif(os.name == "nt", reason="POSIX mode bits")
def test_non_executable_classification_is_driven_by_mode_bits(tmp_path):
    path = Path(_make(tmp_path, "codex", executable=False))
    assert not os.access(str(path), os.X_OK)
    assert classify_cli_binary(str(path))["executable"] == EXEC_NOT_EXECUTABLE
    path.chmod(stat.S_IRWXU)
    assert classify_cli_binary(str(path))["executable"] == EXEC_RUNNABLE
