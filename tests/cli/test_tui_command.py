"""CLI smoke for ``os-cli tui`` (REQ-111)."""

from __future__ import annotations

import json
import re

import pytest
from typer.testing import CliRunner

from swarm.core.swarm_cli import app
from swarm.tui.client import RailSeat, SwarmApiError

runner = CliRunner()

# Rich/Click help can color each hyphen, so "--once" is not contiguous in raw stdout.
_ANSI_RE = re.compile(r"\x1b\[[0-9;]*[mK]")


def test_tui_help_lists_command():
    result = runner.invoke(app, ["tui", "--help"])
    assert result.exit_code == 0
    stdout = _ANSI_RE.sub("", result.stdout)
    assert "same HTTP API" in stdout or "REQ-111" in stdout
    assert "--once" in stdout
    assert "--interactive" in stdout
    assert "--base-url" in stdout
    # Wave 1c: help names the env vars (names only) — no :8001 anywhere.
    assert "SWARM_API_BASE" in stdout
    assert "API_AUTH_TOKEN" in stdout
    assert "SWARM_API_KEY" in stdout
    assert "8001" not in stdout


def test_tui_once_renders_rail_and_placeholder(monkeypatch):
    monkeypatch.setattr(
        "swarm.tui.cli.list_rail_agents",
        lambda **_: [
            RailSeat(id="support", name="Support", kind="api", source="blueprints"),
            RailSeat(id="grok", name="Grok", kind="cli", source="cli-agents"),
        ],
    )
    result = runner.invoke(app, ["tui", "--once", "--base-url", "http://127.0.0.1:8000"])
    assert result.exit_code == 0, result.stderr
    assert "AGENTS" in result.stdout
    assert "Support" in result.stdout
    assert "Grok" in result.stdout
    assert "Operating Swarm TUI" in result.stdout
    assert "placeholder" in result.stdout.lower()
    assert "Wave 0" not in result.stdout
    assert "Wave 1" not in result.stdout
    assert "Open Swarm" not in result.stdout
    assert "8001" not in result.stdout


def test_tui_json_lists_seats_and_kind_sections(monkeypatch):
    monkeypatch.delenv("API_AUTH_TOKEN", raising=False)
    monkeypatch.delenv("SWARM_API_KEY", raising=False)
    monkeypatch.setattr(
        "swarm.tui.cli.list_rail_agents",
        lambda **_: [
            RailSeat(id="support", name="Support", kind="api", source="blueprints"),
            RailSeat(id="grok", name="Grok", kind="cli", source="cli-agents"),
            RailSeat(id="team:office", name="Office", kind="team", source="team-rosters"),
        ],
    )
    result = runner.invoke(app, ["tui", "--json"])
    assert result.exit_code == 0, result.stderr
    payload = json.loads(result.stdout)
    assert payload["object"] == "tui.rail"
    assert [row["id"] for row in payload["data"]] == ["support", "grok", "team:office"]
    # Wave 1b: sections bucket seat ids by kind, empty sections omitted.
    assert payload["sections"] == {
        "CLI": ["grok"],
        "API": ["support"],
        "Blueprint": ["team:office"],
    }
    # Bearer is a boolean, never a value. chat stays false: TUI v1 has no cookie jar.
    assert payload["auth"] == {"bearer": False, "chat": False}
    assert payload["selected"] == "support"


def test_tui_json_reports_auth_flag_with_env_token(monkeypatch):
    monkeypatch.setattr("swarm.tui.cli.list_rail_agents", lambda **_: [])
    monkeypatch.delenv("API_AUTH_TOKEN", raising=False)
    monkeypatch.delenv("SWARM_API_KEY", raising=False)
    result = runner.invoke(app, ["tui", "--json"])
    assert result.exit_code == 0, result.stderr
    assert json.loads(result.stdout)["auth"] == {"bearer": False, "chat": False}

    monkeypatch.setenv("API_AUTH_TOKEN", "env-only-token")
    result = runner.invoke(app, ["tui", "--json"])
    assert result.exit_code == 0, result.stderr
    payload = json.loads(result.stdout)
    assert payload["auth"]["bearer"] is True
    assert payload["auth"]["chat"] is False


def test_tui_once_empty_rail_exits_zero_and_invents_nothing(monkeypatch):
    monkeypatch.setattr("swarm.tui.cli.list_rail_agents", lambda **_: [])
    result = runner.invoke(app, ["tui", "--once"])
    assert result.exit_code == 0, result.stderr
    assert "AGENTS" in result.stdout
    assert "none" in result.stdout
    assert "Support" not in result.stdout
    assert "placeholder" in result.stdout.lower()


def test_tui_api_down_is_honest(monkeypatch):
    monkeypatch.setattr(
        "swarm.tui.cli.list_rail_agents",
        lambda **_: (_ for _ in ()).throw(SwarmApiError("API unreachable at http://127.0.0.1:8000")),
    )
    result = runner.invoke(app, ["tui", "--once"])
    assert result.exit_code == 1
    assert "API unreachable" in result.stderr
    assert "Support" not in result.stdout


def test_tui_unknown_agent_is_error_once_and_json(monkeypatch):
    monkeypatch.setattr(
        "swarm.tui.cli.list_rail_agents",
        lambda **_: [
            RailSeat(id="support", name="Support", kind="api", source="blueprints"),
            RailSeat(id="grok", name="Grok", kind="cli", source="cli-agents"),
        ],
    )
    once = runner.invoke(app, ["tui", "--once", "--agent", "nosuch"])
    assert once.exit_code == 1
    assert "Unknown --agent" in once.stderr
    assert "nosuch" in once.stderr
    assert "> Support" not in once.stdout
    assert "> Grok" not in once.stdout

    as_json = runner.invoke(app, ["tui", "--json", "--agent", "nosuch"])
    assert as_json.exit_code == 1
    assert "Unknown --agent" in as_json.stderr
    assert "nosuch" in as_json.stderr
    assert as_json.stdout.strip() == "" or "selected" not in as_json.stdout


def test_tui_json_selected_is_a_real_seat_id(monkeypatch):
    monkeypatch.setattr(
        "swarm.tui.cli.list_rail_agents",
        lambda **_: [
            RailSeat(id="support", name="Support", kind="api", source="blueprints"),
            RailSeat(id="grok", name="Grok", kind="cli", source="cli-agents"),
        ],
    )
    result = runner.invoke(app, ["tui", "--json", "--agent", "grok"])
    assert result.exit_code == 0, result.stderr
    payload = json.loads(result.stdout)
    assert payload["selected"] == "grok"
    assert payload["selected"] in {row["id"] for row in payload["data"]}


def test_tui_interactive_default_needs_terminal():
    # Wave 1a: interactive is the default, but a non-TTY (CI / pipe) must get
    # an honest hint instead of hanging or pretending to open a TUI.
    result = runner.invoke(app, ["tui"])
    assert result.exit_code == 2
    assert "--once" in result.stderr
    assert "terminal" in result.stderr


@pytest.mark.parametrize("args", [[], ["tui"], ["chat"]])
def test_interactive_entry_uses_real_defaults(monkeypatch, args):
    # Bare invocation calls tui_cmd directly, outside Typer's option parser.
    calls = []
    monkeypatch.setattr("swarm.tui.cli._interactive", lambda **kw: calls.append(kw))
    monkeypatch.setattr("swarm.tui.cli._non_interactive", lambda **kw: calls.append(kw))
    result = runner.invoke(app, args)
    assert result.exit_code == 0, result.stderr
    assert calls == [{"base_url": None, "agent": None}]


@pytest.mark.parametrize("flag", ["--once", "--json"])
def test_chat_alias_keeps_noninteractive_routing(monkeypatch, flag):
    calls = []
    monkeypatch.setattr("swarm.tui.cli._non_interactive", lambda **kw: calls.append(kw))
    result = runner.invoke(app, ["chat", flag])
    assert result.exit_code == 0, result.stderr
    assert calls == [{"as_json": flag == "--json", "agent": None, "base_url": None}]


@pytest.mark.parametrize("command", ["tui", "chat"])
def test_explicit_acpx_route_bypasses_api(monkeypatch, tmp_path, command):
    import sys
    from types import SimpleNamespace

    from swarm.tui.acpx_seat import AcpxSeat

    seat = SimpleNamespace(record_id="pinned", agent="fixture")
    attached = []
    launched = []

    def attach(*args):
        attached.append(args)
        return seat

    monkeypatch.setattr("swarm.tui.cli._require_terminal", lambda: None)
    monkeypatch.setattr(AcpxSeat, "attach", staticmethod(attach))
    ui = SimpleNamespace(run_tui_app=lambda seats, **kw: launched.append((seats, kw)))
    monkeypatch.setitem(sys.modules, "swarm.tui.app", ui)
    monkeypatch.setattr("swarm.tui.cli._fetch_seats", lambda *_: pytest.fail("unexpected API lookup"))
    args = [
        command, "--acpx-session", "demo", "--acpx-cwd", str(tmp_path),
        "--acpx-record-id", "pinned", "--acpx-agent", "fixture", "--acpx-read-only",
    ]
    result = runner.invoke(app, args)
    assert result.exit_code == 0, result.stderr
    assert attached == [(tmp_path, "demo", "pinned", None, "fixture", None, True, None)]
    assert launched == [([RailSeat("pinned", "fixture", "cli", "acpx")], {"acpx": seat})]


@pytest.mark.parametrize(
    "args",
    [
        ["--acpx-session", "demo"],
        ["--acpx-session", ""],
        ["--acpx-read-only"],
        ["--acpx-session", "demo", "--acpx-record-id", "record", "--acpx-cwd", ".", "--once"],
        ["--acpx-session", "demo", "--acpx-record-id", "record", "--acpx-cwd", ".", "--json"],
        ["--acpx-session", "demo", "--acpx-record-id", "record", "--acpx-cwd", ".", "--agent", "other"],
    ],
)
def test_incomplete_or_mixed_acpx_mode_fails_before_lookup(monkeypatch, args):
    monkeypatch.setattr("swarm.tui.cli._fetch_seats", lambda *_: pytest.fail("unexpected API lookup"))
    result = runner.invoke(app, ["tui", *args])
    assert result.exit_code == 2
    assert "ACPX mode requires" in result.stderr
