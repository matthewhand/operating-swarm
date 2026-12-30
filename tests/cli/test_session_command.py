"""REQ-871 workstream D — ``swarm-cli session list`` / ``session show``.

These read the existing stores: the chat store for Swarm-side records and the
provider's own store for a CLI's sessions. No parallel ``~/.cache/*/sessions``
DB is created or written (asserted below).

Plan: docs/qa/REQ-871-cli-blueprint-lifecycle.md
Source lock: tests/unit/test_req871_cli_blueprint_lifecycle.py
"""

from __future__ import annotations

import json

import pytest
from typer.testing import CliRunner

from swarm.core import chat_store, swarm_cli

runner = CliRunner()


@pytest.fixture
def chat_dir(tmp_path, monkeypatch):
    """Point the chat store at a temp root via its documented env override."""
    root = tmp_path / "chats"
    monkeypatch.setenv("SWARM_CHAT_DIR", str(root))
    return root


def _seed(chat_dir, user_key="u1", agent_id="codey", cli_sessions=None):
    path = chat_store.save(
        user_key,
        agent_id,
        [{"role": "user", "content": "hi"}],
        cli_sessions=cli_sessions or {},
    )
    assert path is not None
    return path


def test_session_list_empty_state_is_not_an_error(chat_dir):
    result = runner.invoke(swarm_cli.app, ["session", "list"])

    assert result.exit_code == 0, result.stdout
    assert "No Swarm-side session records found" in result.stdout


def test_session_list_shows_agent_cli_ids_and_transcript(chat_dir):
    _seed(chat_dir, cli_sessions={"grok": "sess-abc"})

    result = runner.invoke(swarm_cli.app, ["session", "list"])

    assert result.exit_code == 0, result.stdout
    assert "codey" in result.stdout
    assert "grok=sess-abc" in result.stdout
    assert "transcript:" in result.stdout


def test_session_list_json_is_machine_readable(chat_dir):
    _seed(chat_dir, cli_sessions={"grok": "sess-abc"})

    result = runner.invoke(swarm_cli.app, ["session", "list", "--json"])

    assert result.exit_code == 0, result.stdout
    payload = json.loads(result.stdout)
    assert payload["sessions"][0]["agent_id"] == "codey"
    assert payload["sessions"][0]["cli_sessions"] == {"grok": "sess-abc"}


def test_session_show_prints_record_and_transcript_path(chat_dir):
    path = _seed(chat_dir, cli_sessions={"grok": "sess-abc"})

    result = runner.invoke(swarm_cli.app, ["session", "show", "codey"])

    assert result.exit_code == 0, result.stdout
    assert "agent_id        : codey" in result.stdout
    assert "grok=sess-abc" in result.stdout
    assert f"transcript      : {path}" in result.stdout


def test_session_show_unknown_agent_exits_1(chat_dir):
    result = runner.invoke(swarm_cli.app, ["session", "show", "ghost"])

    assert result.exit_code == 1
    assert "No Swarm-side session record" in result.output  # click>=8.2: stderr merged into output


def test_session_show_names_a_provider_it_has_no_id_for(chat_dir):
    _seed(chat_dir, cli_sessions={"grok": "sess-abc"})

    result = runner.invoke(
        swarm_cli.app, ["session", "show", "codey", "--provider", "not_a_cli"]
    )

    assert result.exit_code == 0, result.stdout
    assert "no stored session id" in result.stdout


def test_session_show_marks_an_id_it_cannot_verify(chat_dir):
    """A CLI with no list argv must be named as such, not silently trusted."""
    _seed(chat_dir, cli_sessions={"not_a_cli": "sess-abc"})

    result = runner.invoke(
        swarm_cli.app, ["session", "show", "codey", "--provider", "not_a_cli"]
    )

    assert result.exit_code == 0, result.stdout
    assert "can't list sessions" in result.stdout
    assert "unverified" in result.stdout


def test_session_list_provider_without_a_lister_invents_nothing(chat_dir):
    result = runner.invoke(
        swarm_cli.app, ["session", "list", "--provider", "not_a_cli"]
    )

    assert result.exit_code == 0, result.stdout
    assert "can't list sessions" in result.stdout
    assert "(no provider sessions reported)" in result.stdout


def test_session_commands_never_write_a_cache_session_store(chat_dir, tmp_path, mocker):
    """The TODO's ``~/.cache/swarm/sessions`` path must stay unused."""
    cache = tmp_path / "cache"
    cache.mkdir()
    mocker.patch("swarm.core.paths.get_user_cache_dir_for_swarm", return_value=cache)
    _seed(chat_dir, cli_sessions={"grok": "sess-abc"})

    runner.invoke(swarm_cli.app, ["session", "list"])
    runner.invoke(swarm_cli.app, ["session", "show", "codey"])

    assert not (cache / "sessions").exists()
    assert list(cache.iterdir()) == []


def test_subprocess_provider_listing_uses_the_config_and_folder(tmp_path, chat_dir):
    import os
    import subprocess
    import sys

    _seed(chat_dir, cli_sessions={"fixture-provider": "sess-project"})
    folder = tmp_path / "project"
    folder.mkdir()
    config_path = tmp_path / "swarm.json"
    code = (
        "from pathlib import Path; import json; "
        f"assert Path.cwd() == Path({str(folder)!r}); "
        "print(json.dumps([{'id': 'sess-project', 'title': 'Fixture project'}]))"
    )
    config_path.write_text(json.dumps({
        "cli_agents": {"fixture-provider": {"list_argv": [sys.executable, "-c", code]}},
    }))
    prefix = [sys.executable, "-c", "from swarm.core.swarm_cli import app; app()", "session"]
    flags = ["--provider", "fixture-provider", "--config", str(config_path), "--folder", str(folder)]
    commands = [
        (["list", "--agent", "codey", "--json"], "sess-project"),
        (["show", "codey"], "stored id sess-project is still reported"),
    ]
    env = {**os.environ, "SWARM_CHAT_DIR": str(chat_dir)}
    for args, expected in commands:
        result = subprocess.run([*prefix, *args, *flags], capture_output=True, text=True, env=env, timeout=30)
        assert result.returncode == 0, result.stderr
        if args[0] == "list":
            assert [row["id"] for row in json.loads(result.stdout)["provider"]["rows"]] == [expected]
        else:
            assert expected in result.stdout


@pytest.mark.usefixtures("chat_dir")
def test_invalid_explicit_folder_cannot_fall_back_to_provider_context():
    result = runner.invoke(
        swarm_cli.app, ["session", "list", "--provider", "fixture", "--folder", "relative-folder"],
    )
    assert result.exit_code == 2
    assert "Invalid value for --folder" in result.output
    assert "must be an absolute" in result.output


@pytest.mark.parametrize("live", [True, False])
def test_live_omp_listing_uses_authenticated_server_only(monkeypatch, live):
    import httpx

    from swarm.tui import client

    def no_local_scan(*_args, **_kwargs):
        pytest.fail("live discovery must not open a provider store or local recents")

    def perform(_credential, _transport, method, url, _headers, **_kwargs):
        request = httpx.Request(method, url)
        assert method == "GET" and request.url.path == "/v1/cli-sessions/"
        assert dict(request.url.params) == {"agent": "omp_agent", "cli": "omp", "live": "1"}
        return httpx.Response(200, request=request, json={
            "object": "cli_session_list", "agent_id": "omp_agent", "cli": "omp",
            "live_acp": live, "sessions": [{"id": "native-b"}],
        })

    monkeypatch.setattr(swarm_cli, "_iter_chat_session_rows", no_local_scan)
    monkeypatch.setattr(swarm_cli, "_inspect_provider_sessions", no_local_scan)
    monkeypatch.setattr(client, "_perform", perform)
    monkeypatch.setattr(client, "_resolve_credential", lambda _token: client.Credential(None))
    monkeypatch.setattr(client, "_transport_for", lambda *_args: None)
    result = runner.invoke(swarm_cli.app, [
        "session", "list", "--provider", "omp", "--agent", "omp_agent", "--live",
        "--base-url", "http://example.invalid", "--json",
    ])
    if live:
        assert result.exit_code == 0, result.output
        assert json.loads(result.stdout)["provider"]["rows"] == [{"id": "native-b"}]
    else:
        assert result.exit_code != 0 and "native-b" not in result.output
        assert "live OMP" in result.output


def test_live_pi_needs_a_confirmed_server_binding(monkeypatch):
    import httpx

    from swarm.tui import client

    selected = {"id": "session-b", "conversation_id": "chat-b", "binding_tag": "b" * 64}
    payload = {"object": "cli_session_list", "agent_id": "pi_agent", "cli": "pi",
               "bound_pi": True, "sessions": [selected]}

    def perform(_credential, _transport, method, url, _headers, **_kwargs):
        request = httpx.Request(method, url)
        assert method == "GET" and request.url.path == "/v1/cli-sessions/"
        assert dict(request.url.params) == {"agent": "pi_agent", "cli": "pi", "live": "1"}
        return httpx.Response(200, request=request, json=payload)

    monkeypatch.setattr(client, "_perform", perform)
    monkeypatch.setattr(client, "_resolve_credential", lambda _token: client.Credential(None))
    monkeypatch.setattr(client, "_transport_for", lambda *_args: None)
    args = ["session", "list", "--provider", "pi", "--agent", "pi_agent", "--live", "--json"]
    result = runner.invoke(swarm_cli.app, args)
    assert result.exit_code == 0 and "session-b" in result.output
    payload["bound_pi"] = False
    assert runner.invoke(swarm_cli.app, args).exit_code != 0
    payload["bound_pi"] = True
    selected.pop("binding_tag")
    assert runner.invoke(swarm_cli.app, args).exit_code != 0
