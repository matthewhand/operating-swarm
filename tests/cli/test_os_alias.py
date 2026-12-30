"""Preferred `oswarm` and legacy command names share one Typer app."""

from __future__ import annotations

from pathlib import Path
import tomllib

from typer.testing import CliRunner

from swarm.core.swarm_cli import app

REPO = Path(__file__).resolve().parents[2]
runner = CliRunner()


def test_package_registers_one_callable_under_preferred_and_legacy_cli_names():
    config = tomllib.loads((REPO / "pyproject.toml").read_text(encoding="utf-8"))
    scripts = config["project"]["scripts"]
    for name in ("oswarm", "os-cli", "os"):
        assert scripts[name] == "swarm.core.swarm_cli:app"
    # API/service CLI is a separate executable and must not be altered by
    # renaming the interactive command.
    assert scripts["os-api"] == "swarm.core.swarm_api:main"


def test_root_help_names_oswarm_and_legacy_aliases_and_lists_tui_and_chat():
    result = runner.invoke(app, ["--help"])
    assert result.exit_code == 0, result.stderr
    out = result.stdout
    # Typer/Rich can render Markdown backticks as styled text or raw text.
    # Assert the message, not a particular terminal formatting implementation.
    assert "oswarm" in out.lower()
    assert "os-cli" in out.lower()
    assert "legacy" in out.lower()
    assert "tui" in out
    assert "chat" in out


def test_bare_os_cli_dispatches_to_tui(monkeypatch):
    called = {}

    def _fake_tui(**kwargs):
        called["kwargs"] = kwargs

    monkeypatch.setattr("swarm.tui.cli.tui_cmd", _fake_tui)
    result = runner.invoke(app, [])
    assert result.exit_code == 0, result.stderr
    assert called == {"kwargs": {}}


def test_chat_is_tui_alias(monkeypatch):
    called = {}

    def _fake_tui(**kwargs):
        called["once"] = kwargs.get("once")

    monkeypatch.setattr("swarm.tui.cli._non_interactive", lambda **kw: called.update(kw))
    monkeypatch.setattr("swarm.tui.cli._interactive", lambda **kw: called.update(kw))
    result = runner.invoke(app, ["chat", "--once", "--json"])
    assert result.exit_code == 0, result.stderr
    assert called.get("as_json") is True
