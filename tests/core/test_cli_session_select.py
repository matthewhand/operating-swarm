"""REQ-104 — list / switch CLI sessions (design A + honest degrade)."""

from __future__ import annotations

import json
from urllib.parse import quote
import sys

import pytest


from swarm.core import agent_settings as settings_store
from swarm.core import chat_store
from swarm.core.cli_adapter import CliAdapter
from swarm.core.cli_catalog import can_list_sessions, catalog_entry, list_sessions_argv
from swarm.core.cli_session_select import (
    PRIOR_HISTORY_KIND,
    format_prior_history,
    list_cli_sessions,
    parse_grok_sessions_table,
    parse_provider_sessions,
    remember_recent_session,
    select_cli_session,
    switch_notice_text,
)
from swarm.core.cli_sessions import get_cli_session
from swarm.core.git_identity import GitIdentity


# Folder resolution consults the canonical preferences row. Tests that
# exercise it must use pytest-django's isolated test database rather than
# misclassify the test harness's blocked ORM access as an absent row.
pytestmark = pytest.mark.django_db


def _list_config(script: str) -> dict:
    return {
        "cli_agents": {
            "echo": {
                "cmd": [sys.executable, script, "{prompt}"],
                "parse": "json:.result",
                "resume_argv": ["--resume", "{session_id}"],
                "list_argv": [sys.executable, script, "--list"],
            }
        }
    }


def test_catalog_list_defaults_match_capability():
    assert can_list_sessions("grok") is True
    assert list_sessions_argv("grok") == ["grok", "sessions", "list", "--limit", "50"]
    assert can_list_sessions("agy") is True
    assert list_sessions_argv("agy") is None
    assert can_list_sessions("opencode") is True
    # codex discovers threads from its own configured Codex home, so it lists
    # without a list argv; claude/gemini/pi (#2425) do the same from their own
    # provider stores.
    assert can_list_sessions("codex") is True
    assert list_sessions_argv("codex") is None
    for name in ("claude", "gemini", "pi"):
        assert can_list_sessions(name) is True
        assert list_sessions_argv(name) is None


def test_parse_provider_sessions_sanitizes_and_skips_secrets():
    raw = json.dumps(
        [
            {"id": "sid-ok", "title": "Alpha", "snippet": "hi", "updated_at": "2026-09-05T12:00:00Z"},
            {"id": "sk-secret-key", "title": "nope"},
            {"session_id": "sid-two", "name": "Beta"},
        ]
    )
    rows = parse_provider_sessions(raw)
    assert [r["id"] for r in rows] == ["sid-ok", "sid-two"]
    assert rows[0]["source"] == "provider"


def test_list_fixture_cli_returns_n_sessions(tmp_path):
    script = tmp_path / "list_cli.py"
    script.write_text(
        "import json, sys\n"
        "if '--list' in sys.argv:\n"
        "    print(json.dumps([\n"
        "        {'id': 'sid-1', 'title': 'First', 'snippet': 'hello', 'updated_at': '2026-09-05T10:00:00Z'},\n"
        "        {'id': 'sid-2', 'title': 'Second', 'snippet': 'again', 'updated_at': '2026-09-05T11:00:00Z'},\n"
        "        {'id': 'sid-3', 'title': 'Third', 'snippet': 'more', 'updated_at': '2026-09-05T12:00:00Z'},\n"
        "    ]))\n"
        "    raise SystemExit(0)\n"
        "print(json.dumps({'result': 'ok'}))\n"
    )
    payload = list_cli_sessions(
        "u1",
        "cli_agent",
        "echo",
        config=_list_config(str(script)),
        base_dir=tmp_path,
    )
    assert payload["can_list"] is True
    assert [row["id"] for row in payload["sessions"]] == ["sid-3", "sid-2", "sid-1"]
    assert payload["empty_reason"] is None
    assert payload["activity_sot"] == "provider"


def test_store_backed_cli_with_missing_root_is_honest(tmp_path, monkeypatch):
    """#2425: a store-backed CLI whose root is absent lists nothing.

    The lister must not fall back to scanning an arbitrary path (or the
    developer's real ``$HOME``) to manufacture rows; a missing root is an empty
    provider list plus swarm-touched recents, exactly as before the change.
    """
    monkeypatch.setenv("SWARM_CLAUDE_PROJECTS_DIR", str(tmp_path / "absent"))
    payload = list_cli_sessions("u1", "cli_agent", "claude", config={}, base_dir=tmp_path)
    assert payload["can_list"] is True
    assert payload["list_capability"] == "works"
    assert payload["sessions"] == []
    assert payload["empty_reason"] == "No sessions found"
    assert payload["activity_sot"] == "provider"
    remember_recent_session(
        "u1",
        "cli_agent",
        "claude",
        "sid-recent",
        title="Touched",
        snippet="last send",
        base_dir=tmp_path,
    )
    again = list_cli_sessions("u1", "cli_agent", "claude", config={}, base_dir=tmp_path)
    assert again["can_list"] is True
    assert [row["id"] for row in again["sessions"]] == ["sid-recent"]
    assert again["empty_reason"] is None


def test_non_listable_cli_degrades_honestly(tmp_path):
    payload = list_cli_sessions("u1", "cli_agent", "kilocode", config={}, base_dir=tmp_path)
    assert payload["can_list"] is False
    assert payload["list_capability"] == "paste-only"
    assert payload["sessions"] == []
    assert payload["empty_reason"] == "This CLI can't list sessions"


def test_select_updates_stored_id_and_mints_new_conversation(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    settings_store.reset_agent_settings_cache()
    chat_store.save(
        "u1",
        "cli_agent",
        [
            {"role": "user", "content": "old question"},
            {"role": "assistant", "content": "old answer"},
            {"role": "status", "content": "Started a new echo session."},
        ],
        conversation_id="agt-1-cli_agent",
        base_dir=tmp_path,
    )
    first = select_cli_session(
        "u1",
        "cli_agent",
        "echo",
        session_id="sid-2",
        from_conversation_id="agt-1-cli_agent",
        imported_messages=[{"role": "user", "content": "from cli"}, {"role": "assistant", "content": "cli reply"}],
        title="Second",
        snippet="again",
        base_dir=tmp_path,
    )
    assert first["same_session"] is False
    assert first["conversation_id"] != "agt-1-cli_agent"
    assert first["conversation_id"].startswith("cli-cli_agent-")
    assert first["cli_session_id"] == "sid-2"
    assert first["collapsed_prior"] is True
    assert first["import"] == "full"
    assert "Restored" not in first["status"]
    assert first["status"] == "Switched to echo session sid-2."
    assert get_cli_session("u1", "cli_agent", "echo", base_dir=tmp_path) == "sid-2"
    assert settings_store.stored_cli_session_id("cli_agent") == "sid-2"

    kinds = [m.get("kind") for m in first["messages"]]
    assert PRIOR_HISTORY_KIND in kinds
    pill = next(m for m in first["messages"] if m.get("kind") == PRIOR_HISTORY_KIND)
    assert "old question" in pill["content"]
    assert "old answer" in pill["content"]
    assert any(m.get("content") == "from cli" for m in first["messages"])
    assert not any(m.get("role") in ("status", "info") for m in first["turns"])
    assert any(e.get("content") == first["status"] for e in first["ui_events"])
    assert any(e.get("kind") == PRIOR_HISTORY_KIND for e in first["ui_events"])

    old = chat_store.load("u1", "cli_agent", conversation_id="agt-1-cli_agent", base_dir=tmp_path)
    assert old is not None
    assert any(m.get("content") == "old question" for m in old["messages"])

    new = chat_store.load(
        "u1",
        "cli_agent",
        conversation_id=first["conversation_id"],
        session_id=first["conversation_id"],
        base_dir=tmp_path,
    )
    assert new is not None
    assert new["conversation_id"] == first["conversation_id"]
    assert not any(m.get("role") in ("status", "info") for m in new["messages"])
    assert any(e.get("content") == first["status"] for e in new["ui_events"])
    assert any(e.get("kind") == PRIOR_HISTORY_KIND for e in new["ui_events"])


def test_select_same_session_does_not_double_collapse(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    settings_store.reset_agent_settings_cache()
    chat_store.save(
        "u1",
        "cli_agent",
        [{"role": "user", "content": "hi"}],
        conversation_id="cur",
        cli_sessions={"echo": "sid-1"},
        base_dir=tmp_path,
    )
    again = select_cli_session(
        "u1",
        "cli_agent",
        "echo",
        session_id="sid-1",
        from_conversation_id="cur",
        base_dir=tmp_path,
    )
    assert again["same_session"] is True
    assert again["collapsed_prior"] is False
    assert again["conversation_id"] == "cur"


def test_start_new_clears_id_and_collapses_prior(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    settings_store.reset_agent_settings_cache()
    chat_store.save(
        "u1",
        "cli_agent",
        [{"role": "user", "content": "keep me"}, {"role": "assistant", "content": "ok"}],
        conversation_id="old",
        cli_sessions={"echo": "sid-1"},
        base_dir=tmp_path,
    )
    result = select_cli_session(
        "u1",
        "cli_agent",
        "echo",
        start_new=True,
        from_conversation_id="old",
        base_dir=tmp_path,
    )
    assert result["cli_session_id"] is None
    assert result["collapsed_prior"] is True
    assert result["status"] == "Started a new echo session."
    assert "Restored" not in result["status"]
    assert get_cli_session("u1", "cli_agent", "echo", base_dir=tmp_path) is None
    assert settings_store.stored_cli_session_id("cli_agent") is None
    assert any(m.get("kind") == PRIOR_HISTORY_KIND for m in result["messages"])
    assert not any(m.get("role") in ("status", "info") for m in result["turns"])
    assert any(e.get("content") == result["status"] for e in result["ui_events"])


def test_old_compressions_are_not_copied(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    settings_store.reset_agent_settings_cache()
    chat_store.save(
        "u1",
        "cli_agent",
        [
            {"role": "user", "content": "summarized turn"},
            {"role": "assistant", "content": "long answer"},
        ],
        conversation_id="compacted",
        base_dir=tmp_path,
    )
    result = select_cli_session(
        "u1",
        "cli_agent",
        "echo",
        session_id="sid-new",
        from_conversation_id="compacted",
        base_dir=tmp_path,
    )
    assert result["conversation_id"] != "compacted"
    # New thread has the pill + status only — no copied summary rows.
    roles = [m.get("role") for m in result["messages"]]
    assert "assistant" not in roles
    assert any(m.get("kind") == PRIOR_HISTORY_KIND for m in result["messages"])


def test_select_imports_qwen_provider_transcript_and_folder(tmp_path, monkeypatch):
    import swarm.core.cli_session_stores as stores
    from swarm.core.cli_session_select import select_cli_session
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    settings_store.reset_agent_settings_cache()
    monkeypatch.setattr(
        stores,
        "read_provider_transcript",
        lambda cli, sid, store_dir=None: {
            "turns": [
                {"role": "user", "content": "run the tests"},
                {"role": "assistant", "content": "Running now."},
            ],
            "cwd": "/home/dev/proj",
            "git_branch": "feat/x",
        },
    )
    # NOTE: select imports the reader from the stores module namespace,
    # so patching stores.read_provider_transcript takes effect.
    res = select_cli_session(
        "u9",
        "cli_agent",
        "qwen",
        session_id="sid-9",
        title="tests",
        base_dir=tmp_path,
    )
    assert res["same_session"] is False
    assert res["import"] == "full"
    assert res["folder"] == "/home/dev/proj"
    assert res["git_branch"] == "feat/x"
    assert any(m.get("content") == "run the tests" for m in res["messages"])
    assert any(m.get("content") == "Running now." for m in res["messages"])



def test_import_preserves_per_turn_time_and_marks_unknown(tmp_path, monkeypatch):
    from swarm.core import cli_session_stores

    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    settings_store.reset_agent_settings_cache()
    stamp = "2026-10-10T12:34:56+11:00"
    monkeypatch.setattr(cli_session_stores, "read_provider_transcript", lambda *_: {
        "turns": [
            {"role": "user", "content": "dated", "timestamp": stamp},
            {"role": "assistant", "content": "naive", "created_at": "2026-10-10T13:00:00"},
            {"role": "assistant", "content": "missing"},
            {"role": "assistant", "content": "synthesized", "ts": stamp, "rail_time_unknown": True},
        ],
    })
    result = select_cli_session("u1", "cli_agent", "qwen", session_id="sid", base_dir=tmp_path)
    thread = chat_store.load("u1", "cli_agent", conversation_id=result["conversation_id"], base_dir=tmp_path)
    by_content = {row["content"]: row for row in thread["messages"]}
    assert by_content["dated"]["ts"] == stamp
    assert "rail_time_unknown" not in by_content["dated"]
    for content in ("naive", "missing", "synthesized"):
        assert by_content[content]["rail_time_unknown"] is True


def test_select_reports_the_checkout_identity_for_the_badge(tmp_path, monkeypatch):
    """#1900 — the select response carries the folder's repo, remote and ref.

    The badge names `owner/repo`, and the only place the server can learn that is
    here: the transcript reader reports `git_branch` for qwen only and `None` for
    opencode / grok / agy, so the checkout is read from the session's own cwd.
    """
    import swarm.core.cli_session_stores as stores
    from swarm.core.cli_session_select import select_cli_session

    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    settings_store.reset_agent_settings_cache()
    monkeypatch.setattr(
        stores,
        "read_provider_transcript",
        lambda cli, sid, store_dir=None: {
            "turns": [{"role": "user", "content": "go"}],
            "cwd": str(tmp_path),
            # opencode reports None here. The live read has to be what the badge
            # ends up with, or the badge is blank for every opencode seat.
            "git_branch": None,
        },
    )
    (tmp_path / ".git").mkdir()
    identity = {
        "repo": "matthewhand/open-swarm-private",
        "remote": "github.com/matthewhand/open-swarm-private",
        "branch": "fix/1900-badge-repo-branch",
        "detached_sha": "",
    }
    monkeypatch.setattr(
        "swarm.core.cli_session_select.read_git_identity",
        lambda cwd: GitIdentity(**identity),
    )
    res = select_cli_session(
        "u9", "cli_agent", "opencode", session_id="sid-1900", base_dir=tmp_path
    )
    assert res["git_repo"] == "matthewhand/open-swarm-private"
    assert res["git_remote"] == "github.com/matthewhand/open-swarm-private"
    assert res["git_branch"] == "fix/1900-badge-repo-branch"
    assert res["git_detached_sha"] == ""


def test_select_never_puts_a_remote_credential_on_the_wire(tmp_path, monkeypatch):
    """#1900 — the token must not exist anywhere in the response.

    This is the response the browser stores per agent and renders in a badge that
    gets screenshotted, so a token here is a token in a bug report.

    The remote is REAL: `git init`, then `git remote add origin` with the token in
    the URL. A stubbed `read_git_identity` returning a sanitized string would
    prove only that the stub sanitizes; this proves `git_identity` reads the
    credential off the actual remote and drops it on the way out.
    """
    import subprocess as _sp

    import swarm.core.cli_session_stores as stores
    from swarm.core.cli_session_select import select_cli_session

    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    settings_store.reset_agent_settings_cache()
    repo = tmp_path / "repo"
    repo.mkdir()
    raw = "https://ci-bot:ghp_supersecrettoken@github.com/matthewhand/open-swarm-private"
    _sp.run(["git", "init", "-q", str(repo)], check=True)
    _sp.run(["git", "-C", str(repo), "remote", "add", "origin", raw], check=True)
    monkeypatch.setattr(
        stores,
        "read_provider_transcript",
        lambda cli, sid, store_dir=None: {
            "turns": [{"role": "user", "content": "go"}],
            "cwd": str(repo),
            "git_branch": "main",
        },
    )
    res = select_cli_session(
        "u9", "cli_agent", "opencode", session_id="sid-1900", base_dir=tmp_path
    )
    assert res["git_repo"] == "matthewhand/open-swarm-private"
    assert res["git_remote"] == "github.com/matthewhand/open-swarm-private"
    blob = json.dumps(res)
    assert "ghp_supersecrettoken" not in blob
    assert "ci-bot" not in blob


def test_select_survives_a_folder_that_is_not_a_checkout(tmp_path, monkeypatch):
    """A plain directory is the common case, and it must not break the switch."""
    import swarm.core.cli_session_stores as stores
    from swarm.core.cli_session_select import select_cli_session

    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    settings_store.reset_agent_settings_cache()
    work = tmp_path / "plain"
    work.mkdir()
    monkeypatch.setattr(
        stores,
        "read_provider_transcript",
        lambda cli, sid, store_dir=None: {
            "turns": [{"role": "user", "content": "go"}],
            "cwd": str(work),
            "git_branch": "main",
        },
    )
    res = select_cli_session(
        "u9", "cli_agent", "qwen", session_id="sid-plain", base_dir=tmp_path
    )
    # Blank identity, not an exception: the badge falls back to `.../<basename>`.
    assert res["git_repo"] == ""
    assert res["git_remote"] == ""
    # And the transcript's branch still comes through, so the badge is not blank.
    assert res["git_branch"] == "main"


def test_select_keeps_the_transcript_branch_when_the_folder_is_unreadable(tmp_path, monkeypatch):
    """A git that times out or is missing must not cost the badge its branch."""
    import swarm.core.cli_session_stores as stores
    from swarm.core.cli_session_select import select_cli_session

    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    settings_store.reset_agent_settings_cache()
    monkeypatch.setattr(
        stores,
        "read_provider_transcript",
        lambda cli, sid, store_dir=None: {
            "turns": [{"role": "user", "content": "go"}],
            "cwd": str(tmp_path),
            "git_branch": "feat/from-transcript",
        },
    )

    def boom(_cwd):
        raise RuntimeError("git exploded")

    monkeypatch.setattr("swarm.core.cli_session_select.read_git_identity", boom)
    res = select_cli_session(
        "u9", "cli_agent", "qwen", session_id="sid-boom", base_dir=tmp_path
    )
    assert res["git_repo"] == ""
    assert res["git_branch"] == "feat/from-transcript"


def test_rejects_secret_shaped_paste(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    try:
        select_cli_session(
            "u1",
            "cli_agent",
            "echo",
            session_id="sk-live-secret-key",
            base_dir=tmp_path,
        )
    except ValueError as exc:
        assert "session id" in str(exc).lower()
    else:
        raise AssertionError("expected ValueError")


def test_switch_notice_never_says_restored():
    assert "restored" not in switch_notice_text("echo", "sid-1", start_new=False).lower()
    assert "restored" not in switch_notice_text("echo", None, start_new=True).lower()


def test_format_prior_history_skips_empty():
    text = format_prior_history(
        [
            {"role": "user", "content": "q"},
            {"role": "assistant", "content": "a"},
            {"role": "status", "content": "Started a new echo session."},
        ]
    )
    assert "**User:** q" in text
    assert "**Assistant:** a" in text
    assert "Started a new echo session." not in text



GROK_TABLE = """
Label: main
SESSION ID                            CREATED    UPDATED    STATUS     SUMMARY
aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee 2026-09-01 2026-09-05 local      External grok chat
bbbbbbbb-cccc-4ddd-8eee-ffffffffffff 2026-08-20 2026-08-22 remote     Older sibling
sk-secret-key-should-never-appear    2026-09-01 2026-09-05 local      nope
"""


def test_parse_grok_sessions_table_ids_and_metadata_only():
    rows = parse_grok_sessions_table(GROK_TABLE)
    assert [r["id"] for r in rows] == [
        "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff",
    ]
    assert rows[0]["title"] == "External grok chat"
    assert rows[0]["source"] == "provider"
    assert rows[0]["updated_at"] == "2026-09-05T00:00:00Z"
    assert parse_grok_sessions_table("No sessions found.") == []


def test_grok_list_then_select_resumes_external_id(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    settings_store.reset_agent_settings_cache()

    def run_list(argv, timeout):
        assert "sessions" in argv and "list" in argv
        return 0, GROK_TABLE, ""

    payload = list_cli_sessions(
        "u1",
        "cli_agent",
        "grok",
        config={},
        run_list=run_list,
        base_dir=tmp_path,
    )
    assert payload["can_list"] is True
    assert payload["list_capability"] == "works"
    assert payload["activity_sot"] == "provider"
    sid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
    assert [row["id"] for row in payload["sessions"]][0] == sid

    selected = select_cli_session(
        "u1",
        "cli_agent",
        "grok",
        session_id=sid,
        title="External grok chat",
        base_dir=tmp_path,
    )
    assert selected["cli_session_id"] == sid
    assert get_cli_session("u1", "cli_agent", "grok", base_dir=tmp_path) == sid

    adapter = CliAdapter.from_config("grok", catalog_entry("grok"))
    argv, _ = adapter._build_invocation("continue please", "/tmp", session_id=sid)
    assert argv[0] == "grok"
    assert "--resume" in argv
    assert argv[argv.index("--resume") + 1] == sid


def test_grok_list_does_not_invent_rows_on_garbage(tmp_path):
    def run_list(argv, timeout):
        return 0, "not a session table and not json", ""

    payload = list_cli_sessions(
        "u1", "cli_agent", "grok", run_list=run_list, base_dir=tmp_path
    )
    assert payload["can_list"] is True
    assert payload["sessions"] == []
    assert payload["warning"] == "Session list had no parseable ids"
    assert payload["empty_reason"] == "No sessions found"


def test_opencode_json_list_normalizes_unix_ms(tmp_path):
    raw = json.dumps(
        [
            {
                "id": "ses_external1",
                "title": "Outside OpenCode",
                "updated": 1_725_552_000_000,
                "directory": "/tmp/proj",
            }
        ]
    )

    def run_list(argv, timeout):
        assert argv[-2:] == ["--format", "json"] or "--format" in argv
        return 0, raw, ""

    payload = list_cli_sessions(
        "u1", "cli_agent", "opencode", run_list=run_list, base_dir=tmp_path
    )
    assert payload["can_list"] is True
    assert payload["sessions"][0]["id"] == "ses_external1"
    assert payload["sessions"][0]["title"] == "Outside OpenCode"
    assert payload["sessions"][0]["updated_at"].endswith("Z")
    assert payload["sessions"][0]["source"] == "provider"

    adapter = CliAdapter.from_config("opencode", catalog_entry("opencode"))
    argv, _ = adapter._build_invocation("hi", "/tmp", session_id="ses_external1")
    assert "--session" in argv
    assert argv[argv.index("--session") + 1] == "ses_external1"


def test_agy_store_lists_external_conversation_ids(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    settings_store.reset_agent_settings_cache()
    conv = tmp_path / "conversations"
    conv.mkdir()
    sid = "3b4a1d20-3968-4ed2-90b3-00eea3060b02"
    (conv / f"{sid}.db").write_bytes(b"SQLite format 3")
    (conv / "sk-secret-key.db").write_bytes(b"nope")
    (conv / "notes.txt").write_text("ignore")
    config = {"cli_agents": {"agy": {"list_store_dir": str(conv)}}}
    payload = list_cli_sessions(
        "u1", "cli_agent", "agy", config=config, base_dir=tmp_path
    )
    assert payload["can_list"] is True
    assert payload["list_capability"] == "works"
    assert payload["activity_sot"] == "provider"
    assert [row["id"] for row in payload["sessions"]] == [sid]
    assert payload["sessions"][0]["source"] == "provider"

    selected = select_cli_session(
        "u1", "cli_agent", "agy", session_id=sid, base_dir=tmp_path
    )
    assert selected["cli_session_id"] == sid
    adapter = CliAdapter.from_config("agy", catalog_entry("agy"))
    argv, _ = adapter._build_invocation("next", "/tmp", session_id=sid)
    assert "--conversation" in argv
    assert argv[argv.index("--conversation") + 1] == sid


def test_agy_missing_store_dir_is_empty_not_fake(tmp_path):
    config = {"cli_agents": {"agy": {"list_store_dir": str(tmp_path / "missing")}}}
    payload = list_cli_sessions(
        "u1", "cli_agent", "agy", config=config, base_dir=tmp_path
    )
    assert payload["can_list"] is True
    assert payload["sessions"] == []
    assert payload["empty_reason"] == "No sessions found"


def test_parse_provider_sessions_accepts_conversation_id():
    raw = json.dumps(
        [{"conversationId": "3b4a1d20-3968-4ed2-90b3-00eea3060b02", "name": "Cloud Run"}]
    )
    rows = parse_provider_sessions(raw, cli_name="agy")
    assert rows[0]["id"] == "3b4a1d20-3968-4ed2-90b3-00eea3060b02"
    assert rows[0]["title"] == "Cloud Run"


def test_list_uses_folder_as_cwd(tmp_path, monkeypatch):
    from swarm.core.agent_folder import AgentFolderError

    captured: dict[str, str | None] = {}

    def fake_run(argv, timeout, cwd=None):
        captured["cwd"] = cwd
        return 0, json.dumps([{"id": "sid-1", "title": "One"}]), ""

    monkeypatch.setattr(
        "swarm.core.cli_session_select._default_run_list", fake_run
    )
    folder = tmp_path / "ws"
    folder.mkdir()
    payload = list_cli_sessions(
        "u1",
        "cli_agent",
        "echo",
        config=_list_config(str(tmp_path / "unused.py")),
        base_dir=tmp_path,
        folder=str(folder),
    )
    assert captured["cwd"] == str(folder.resolve())
    assert payload["sessions"][0]["id"] == "sid-1"

    with pytest.raises(AgentFolderError, match="does not exist"):
        list_cli_sessions(
            "u1",
            "cli_agent",
            "echo",
            config=_list_config(str(tmp_path / "unused.py")),
            base_dir=tmp_path,
            folder=str(tmp_path / "missing"),
        )


def test_select_rejects_bad_folder(tmp_path):
    from swarm.core.agent_folder import AgentFolderError

    with pytest.raises(AgentFolderError, match="does not exist"):
        select_cli_session(
            "u1",
            "cli_agent",
            "echo",
            start_new=True,
            folder=str(tmp_path / "missing"),
            base_dir=tmp_path,
        )


def test_select_explicit_sid_empty_chat_forces_reimport(tmp_path, monkeypatch):
    """#139: bound sid + empty/notice-only chat must not same_session import=none."""
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    settings_store.reset_agent_settings_cache()
    # Notice-only: status chrome is not a visible model turn.
    chat_store.save(
        "u1",
        "cli_agent",
        [{"role": "status", "content": "Started a new echo session. No prior context."}],
        conversation_id="cur",
        cli_sessions={"echo": "sid-1"},
        base_dir=tmp_path,
    )

    import swarm.core.cli_session_stores as stores

    def fake_read(cli, sid):
        assert cli == "echo" and sid == "sid-1"
        return {
            "turns": [
                {"role": "user", "content": "hello from provider"},
                {"role": "assistant", "content": "provider reply"},
            ]
        }

    monkeypatch.setattr(stores, "read_provider_transcript", fake_read)
    again = select_cli_session(
        "u1",
        "cli_agent",
        "echo",
        session_id="sid-1",
        from_conversation_id="cur",
        base_dir=tmp_path,
    )
    assert again["same_session"] is False
    assert again["import"] == "full"
    texts = [str(m.get("content") or "") for m in again.get("messages") or []]
    assert any("hello from provider" in t for t in texts)
    assert any("provider reply" in t for t in texts)


def test_select_forwards_folder_into_resolve(tmp_path, monkeypatch):
    """#139: row.folder from SPA must reach resolve_session_cwd on select."""
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    settings_store.reset_agent_settings_cache()
    folder = tmp_path / "ws"
    folder.mkdir()
    captured: dict = {}

    import swarm.core.agent_folder as agent_folder

    real = agent_folder.resolve_session_cwd

    def wrap(*, agent_id, raw):
        captured["agent_id"] = agent_id
        captured["raw"] = raw
        return real(agent_id=agent_id, raw=raw)

    monkeypatch.setattr(agent_folder, "resolve_session_cwd", wrap)
    res = select_cli_session(
        "u1",
        "cli_agent",
        "echo",
        session_id="sid-folder",
        folder=str(folder),
        base_dir=tmp_path,
    )
    assert res["same_session"] is False
    assert captured.get("raw") == str(folder)


def test_select_forwards_principal_only_when_set(tmp_path, monkeypatch):
    """The trusted #2364 principal reaches resolve; its absence is not a kwarg.

    Omitting `principal` when there is none keeps a pre-#2364 two-keyword
    wrapper working; supplying it must never be dropped.
    """
    import swarm.core.agent_folder as agent_folder
    from swarm.core.cli_session_select import _resolve_session_cwd

    real = agent_folder.resolve_session_cwd
    calls: list[dict] = []

    def wrap(**kwargs):
        calls.append(dict(kwargs))
        return real(**kwargs)

    monkeypatch.setattr(agent_folder, "resolve_session_cwd", wrap)

    _resolve_session_cwd("cli_agent", None, None)
    _resolve_session_cwd("cli_agent", None, "")
    _resolve_session_cwd("cli_agent", None, "tenant-a")

    assert calls[0] == {"agent_id": "cli_agent", "raw": None}
    assert calls[1] == {"agent_id": "cli_agent", "raw": None}
    assert calls[2] == {
        "agent_id": "cli_agent",
        "raw": None,
        "principal": "tenant-a",
    }


def test_select_imports_grok_provider_transcript_real_reader(tmp_path, monkeypatch):
    """Non-qwen reader path: grok chat_history.jsonl -> select import=full."""
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    settings_store.reset_agent_settings_cache()

    sid = "01a0849e-006a-70f1-ba75-603ac2aeb6d1"
    store = tmp_path / "grok-sessions"
    sess = store / quote("/home/dev/proj", safe="") / sid
    sess.mkdir(parents=True)
    lines = [
        {"type": "user", "content": [{"type": "text", "text": "hydrate me"}], "prompt_index": 0},
        {"type": "assistant", "content": "hydrated from grok"},
    ]
    (sess / "chat_history.jsonl").write_text(
        "\n".join(json.dumps(x) for x in lines) + "\n", encoding="utf-8"
    )
    monkeypatch.setenv("SWARM_GROK_SESSIONS_DIR", str(store))

    res = select_cli_session(
        "u-grok",
        "cli_agent",
        "grok",
        session_id=sid,
        title="hydrate",
        base_dir=tmp_path,
    )
    assert res["same_session"] is False
    assert res["import"] == "full"
    assert res["folder"] == "/home/dev/proj"
    texts = [str(m.get("content") or "") for m in res.get("messages") or []]
    assert any("hydrate me" in t for t in texts)
    assert any("hydrated from grok" in t for t in texts)


@pytest.mark.django_db
def test_select_cli_session_tolerates_escaped_provider_folder_hint(tmp_path, monkeypatch):
    """#71: a provider escaped-project hint must not 400 the select path.

    The hint names qwen's per-project dir, not a path. When it resolves we use
    the real directory; when it cannot, we drop it (the session's own
    transcript supplies the cwd) instead of raising AgentFolderError.
    """
    from swarm.core.cli_session_select import select_cli_session

    escaped = "-tmp-nope-project"
    (tmp_path / "projects" / escaped).mkdir(parents=True)
    monkeypatch.setenv("SWARM_QWEN_PROJECTS_DIR", str(tmp_path / "projects"))

    payload = select_cli_session(
        "user:test",
        "cli_agent",
        "qwen",
        session_id="11111111-1111-1111-1111-111111111111",
        folder=escaped,
    )
    assert payload["object"] == "cli_session_select"
    assert payload["cli_session_id"] == "11111111-1111-1111-1111-111111111111"


def test_select_cli_session_still_rejects_a_bad_real_path(tmp_path):
    """Validation is not weakened: a real path that does not exist still fails."""
    from swarm.core.agent_folder import AgentFolderError
    from swarm.core.cli_session_select import select_cli_session

    with pytest.raises(AgentFolderError):
        select_cli_session(
            "user:test",
            "cli_agent",
            "qwen",
            start_new=True,
            folder=str(tmp_path / "definitely-missing"),
        )


def test_selected_session_with_no_turns_reports_unavailable_history(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    settings_store.reset_agent_settings_cache()
    result = select_cli_session(
        "u1", "cli_agent", "echo", session_id="sid-no-turns",
        imported_messages=[{"role": "status", "content": "Connected"}],
        from_conversation_id="cur", base_dir=tmp_path,
    )
    assert result["import"] == "none"
    assert result["status"] == "No conversation history was loaded for this echo session."
    assert result["cli_session_id"] == "sid-no-turns"


def test_unreadable_provider_history_is_not_an_empty_session(tmp_path, monkeypatch):
    def unreadable(*_args):
        raise OSError("fixture read failure")

    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    settings_store.reset_agent_settings_cache()
    monkeypatch.setattr("swarm.core.cli_session_stores.read_provider_transcript", unreadable)
    result = select_cli_session(
        "u1", "cli_agent", "echo", session_id="sid-unreadable",
        from_conversation_id="cur", base_dir=tmp_path,
    )
    assert result["import"] == "none"
    assert result["status"] == "Could not read the echo transcript. History is unavailable."
