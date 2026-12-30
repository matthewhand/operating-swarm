"""A CLI the OS can run must never be reported ``not_installed`` (#1675).

The seat-doctor runbook's own captures kept bucketing six `pi` rows as
`not_installed` while the application's own bootstrap found and ran the same
binary in the same breath. Both were right about their own question, which is
what made the report wrong:

* the **product** launches a CLI seat with `PATH` widened by
  `swarm.utils.cli_path.host_cli_path` — `SWARM_CLI_PATH_DIRS`, the nvm version
  bins, a container image's own bins — so `~/.npm-global/bin/pi` is runnable;
* the **probe** called `shutil.which(name)` on the caller's own `PATH`. Under
  `manage.py`, cron, or a fresh shell that dir is absent, so the same binary read
  as missing, and the remediation offered an install command for a binary that
  was already on disk and already working.

So the defect is not a stale capture; it is a question asked of the wrong PATH.
These cases pin the corrected rule in both directions, because a resolver that
simply widened its search would turn the next class of bug (a genuinely absent
binary reported present) into a new one.

Hermetic: every case builds its own bin dir in `tmp_path` and points both
`PATH` and `SWARM_CLI_PATH_DIRS` at it. No real CLI, no network, no host state.
"""

from __future__ import annotations

import os
import stat
from pathlib import Path

from swarm.core import seat_health


def _fake_cli(directory: Path, name: str, *, version: str = "1.0.0") -> Path:
    """An executable that answers ``--version`` and nothing else."""
    directory.mkdir(parents=True, exist_ok=True)
    if os.name == "nt":
        path = directory / f"{name}.cmd"
        path.write_text(f"@echo off\r\necho {name} {version}\r\n", encoding="utf-8")
        return path
    path = directory / name
    path.write_text(f'#!/bin/sh\necho "{name} {version}"\n')
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return path


def _narrow_path(monkeypatch, only: Path, *, product_dirs: str = "") -> None:
    """A caller PATH that contains `only` and nothing else.

    `product_dirs` is what the *product* scans (`SWARM_CLI_PATH_DIRS`). Leaving
    it empty reproduces the ordinary host: the process PATH is narrow while the
    product still finds user bin dirs such as `~/.npm-global/bin`.
    """
    monkeypatch.setenv("PATH", str(only))
    monkeypatch.setenv("SWARM_CLI_PATH_DIRS", product_dirs)
    monkeypatch.setenv("HOME", str(only))


def test_a_cli_only_the_product_can_see_is_not_reported_missing(monkeypatch, tmp_path):
    """The repro: the binary lives in a dir the *product* scans, not in PATH."""
    product_only = tmp_path / "npm-global-bin"
    _fake_cli(product_only, "pi")
    _narrow_path(monkeypatch, tmp_path / "empty", product_dirs=str(product_only))

    verdict = seat_health.probe_seat("cli", "pi", cli="pi", force=True)

    assert verdict.state == seat_health.STATE_OK, (
        "a CLI the product resolves must not read as not installed: "
        f"state={verdict.state} reason={verdict.reason!r}"
    )
    assert "not installed" not in (verdict.reason or "")


def test_a_genuinely_absent_cli_is_still_reported_missing(monkeypatch, tmp_path):
    """The other direction: widening the search must not invent a binary."""
    _narrow_path(monkeypatch, tmp_path / "empty")

    verdict = seat_health.probe_seat(
        "cli", "definitely-not-installed-xyz", cli="definitely-not-installed-xyz", force=True
    )

    assert verdict.state == seat_health.STATE_BROKEN
    assert "not installed" in (verdict.reason or "")


def test_the_resolver_reports_the_same_path_the_product_would_run(monkeypatch, tmp_path):
    """The resolver and the launcher's PATH must be one owner, not two."""
    product_only = tmp_path / "image-bin"
    expected = _fake_cli(product_only, "opencode")
    _narrow_path(monkeypatch, tmp_path / "empty", product_dirs=str(product_only))

    resolved = seat_health.resolve_cli_executable("opencode")

    assert resolved == str(expected)
    # And the product's own PATH builder contains the dir we resolved from, so
    # the two cannot drift without this test going red.
    from swarm.utils.cli_path import host_cli_path

    assert str(product_only) in host_cli_path().split(os.pathsep)


def test_resolve_cli_executable_checks_cli_catalog_which_cli(monkeypatch, tmp_path):
    catalog_bin = tmp_path / "catalog_cli"
    catalog_bin.write_text("#!/bin/sh\n")
    from swarm.core import cli_catalog

    monkeypatch.setattr(
        cli_catalog,
        "which_cli",
        lambda name: str(catalog_bin) if name == "special_cli" else None,
    )
    assert seat_health.resolve_cli_executable("special_cli") == str(catalog_bin)

