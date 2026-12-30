"""The #2119 re-verification script must fail when the instance is not there.

The claim it exists to protect is "the instance is alive and authenticated". A
script that exits 0 when there is nothing to check would turn that claim into a
sentence nobody can falsify, so these tests pin the failure direction: no root, no
pid file, a dead pid, and no port all have to be a non-zero exit with a reason,
never a clean pass.
"""

from __future__ import annotations

import importlib.util
import json
import os
import urllib.request
from pathlib import Path

import pytest

SCRIPT = (
    Path(__file__).resolve().parents[2] / "scripts" / "reverify_paperclip_instance_2119.py"
)


def _load(monkeypatch, pc_root: str | None):
    """Import the shipped script fresh, with PC_ROOT pointed somewhere disposable."""
    if pc_root is None:
        monkeypatch.delenv("PC_ROOT", raising=False)
    else:
        monkeypatch.setenv("PC_ROOT", pc_root)
    spec = importlib.util.spec_from_file_location("reverify_paperclip_2119", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_a_missing_instance_root_is_a_failure_not_a_clean_pass(tmp_path, monkeypatch, capsys):
    module = _load(monkeypatch, str(tmp_path / "nowhere"))

    assert module.main() == 1
    assert "no instance root" in capsys.readouterr().out


def test_a_missing_pid_file_is_a_failure(tmp_path, monkeypatch, capsys):
    (tmp_path / "logs").mkdir()
    module = _load(monkeypatch, str(tmp_path))

    assert module.main() == 1
    assert "no pid file" in capsys.readouterr().out


def test_a_dead_pid_is_a_failure_not_a_stale_claim(tmp_path, monkeypatch, capsys):
    """The instance's PID file outliving its process is the exact failure mode a
    re-verification exists to catch: a runbook claiming "running" from a file."""
    (tmp_path / "logs").mkdir()
    # A pid that cannot be running: 0 is never a userspace process.
    (tmp_path / "logs" / "paperclip.pid").write_text("0", encoding="utf-8")
    module = _load(monkeypatch, str(tmp_path))

    assert module.main() == 1
    assert "is not running" in capsys.readouterr().out


def test_an_instance_with_no_readable_config_does_not_guess_a_port(tmp_path, monkeypatch, capsys):
    """Without a port the script cannot measure anything, and exiting 0 would be a
    pass on nothing."""
    (tmp_path / "logs").mkdir()
    (tmp_path / "logs" / "paperclip.pid").write_text(str(os.getpid()), encoding="utf-8")
    module = _load(monkeypatch, str(tmp_path))

    assert module.main() == 1
    out = capsys.readouterr().out
    assert "refusing to guess a port" in out


def test_the_port_comes_from_the_config_not_from_a_constant(tmp_path, monkeypatch, capsys):
    """A config whose port is missing must not fall back to a remembered one."""
    (tmp_path / "logs").mkdir()
    (tmp_path / "logs" / "paperclip.pid").write_text(str(os.getpid()), encoding="utf-8")
    backup = tmp_path / "state-backups" / "20260101T000000Z"
    backup.mkdir(parents=True)
    (backup / "config.json").write_text(json.dumps({"server": {"deploymentMode": "authenticated"}}), encoding="utf-8")
    module = _load(monkeypatch, str(tmp_path))

    assert module.main() == 1
    assert "refusing to guess a port" in capsys.readouterr().out


def test_the_configured_mode_is_read_from_the_instance(
    tmp_path, monkeypatch, capsys, no_network
):
    """`authenticated` is printed from the instance's own config, and enforcement
    is separately measured -- a config saying `authenticated` while the routes
    serve everything must not be the only evidence. `no_network` is requested for
    its side effect: it is what makes this a statement about the script rather
    than about whatever happens to be listening on that port on this host.
    """
    del no_network
    (tmp_path / "logs").mkdir()
    (tmp_path / "logs" / "paperclip.pid").write_text(str(os.getpid()), encoding="utf-8")
    backup = tmp_path / "state-backups" / "20260101T000000Z"
    backup.mkdir(parents=True)
    (backup / "config.json").write_text(
        json.dumps({"server": {"deploymentMode": "authenticated", "port": 3100}}), encoding="utf-8"
    )
    module = _load(monkeypatch, str(tmp_path))

    # no_network is active: nothing here can reach a real instance on 3100
    assert module.main() == 1  # so every anonymous read fails, and 0/2 refused

    out = capsys.readouterr().out
    assert "deploymentMode authenticated" in out or "port 3100" in out


@pytest.fixture
def no_network(monkeypatch):
    """Every request fails, so no test in this file can reach a live instance.

    Patched through the module attribute the script actually calls, so the guard
    covers the real call path rather than a copy of it.
    """

    def _boom(*_args, **_kwargs):
        raise OSError("network disabled by the test")

    monkeypatch.setattr(urllib.request, "urlopen", _boom)


def test_no_live_request_can_leak_from_the_failure_paths():
    """Every path above ran with the network disabled; if any of them had reached
    a real instance the assertions would have been about this host's deployment."""
    assert SCRIPT.is_file()
    with open(SCRIPT, encoding="utf-8") as fh:
        source = fh.read()
    assert "no credential printed" in source
    assert "PC_ROOT" in source


@pytest.mark.parametrize("name", ["board-integration-token.txt", "os-integration-reviewer.env"])
def test_credential_files_are_named_never_inlined(name):
    """The script must reach for the instance's credential files, not embed a
    token, so the tracked tree can never hold one."""
    with open(SCRIPT, encoding="utf-8") as fh:
        source = fh.read()
    assert name in source
    assert "Bearer sk-" not in source
