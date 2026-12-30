"""Codex native session stores: listing, history import, locking, redaction.

Two native layouts have to work, because the host CLI ships both:

* **state + thread_history sqlite** — ``state_<n>.sqlite`` ``threads`` rows and
  paginated ``thread_history_<n>.sqlite`` ``thread_items``. Column sets drift
  between CLI versions, so every column is probed rather than assumed.
* **legacy rollout JSONL** under ``sessions/``.

Neither store is Swarm's to write. Everything here opens sqlite read-only and
copies no reasoning item, no auth record, and no unredacted command.
"""

from __future__ import annotations

import json
import os
import sqlite3
import sys
from pathlib import Path

import pytest

from swarm.core import cli_catalog
from swarm.core import codex_native as cn
from swarm.core.cli_adapter import CliAdapter
from swarm.core.cli_session_stores import (
    latest_session_id_from_store,
    list_store_sessions,
    read_codex_transcript,
)

THREAD_A = "11111111-1111-1111-1111-111111111111"
THREAD_B = "22222222-2222-2222-2222-222222222222"


# --------------------------------------------------------------------------- #
# Fixture builders — a synthetic store, never a copy of the operator's
# --------------------------------------------------------------------------- #


def _state_db(
    root: Path,
    *,
    threads: list[dict] | None = None,
    columns: tuple[str, ...] | None = None,
    number: int = 1,
    journal: str = "",
) -> Path:
    """Build a synthetic ``state_<n>.sqlite``."""
    cols = columns or (
        "id",
        "rollout_path",
        "created_at",
        "updated_at",
        "cwd",
        "title",
        "archived",
        "first_user_message",
        "preview",
        "history_mode",
    )
    path = root / f"state_{number}.sqlite"
    con = sqlite3.connect(str(path))
    if journal:
        con.execute(f"PRAGMA journal_mode={journal}")
    con.execute("CREATE TABLE threads (" + ", ".join(f"{c} TEXT" for c in cols) + ")")
    if threads:
        placeholders = ", ".join("?" for _ in cols)
        for row in threads:
            con.execute(
                f"INSERT INTO threads ({', '.join(cols)}) VALUES ({placeholders})",
                tuple(row.get(c) for c in cols),
            )
    con.commit()
    con.close()
    # A WAL build leaves -wal/-shm behind. Drop them so the assertion about
    # sidecars measures what the READER creates, not what the builder left.
    for suffix in ("-wal", "-shm"):
        sidecar = Path(str(path) + suffix)
        if sidecar.exists():
            sidecar.unlink()
    return path


def _history_db(root: Path, items: list[tuple[str, str, str]], *, number: int = 1) -> Path:
    path = root / f"thread_history_{number}.sqlite"
    con = sqlite3.connect(str(path))
    con.execute(
        "CREATE TABLE thread_items (thread_id TEXT, item_type TEXT, item_json TEXT)"
    )
    for thread_id, item_type, payload in items:
        con.execute(
            "INSERT INTO thread_items VALUES (?, ?, ?)", (thread_id, item_type, payload)
        )
    con.commit()
    con.close()
    return path


def _legacy_rollout(root: Path, sid: str, meta: dict, items: list[dict]) -> Path:
    sessions = root / "sessions" / "2026" / "09"
    sessions.mkdir(parents=True, exist_ok=True)
    path = sessions / f"rollout-{sid}.jsonl"
    lines = [json.dumps({"timestamp": meta.get("timestamp"), "type": "session_meta", "payload": meta})]
    for item in items:
        lines.append(json.dumps({"type": "response_item", "payload": item}))
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


# --------------------------------------------------------------------------- #
# Listing: the sqlite layout
# --------------------------------------------------------------------------- #


def test_lists_paginated_and_legacy_threads_from_state(tmp_path):
    _state_db(
        tmp_path,
        threads=[
            {
                "id": THREAD_A,
                "title": "Alpha",
                "cwd": "/repo",
                "updated_at": 1780000000,
                "archived": 0,
                "history_mode": "paginated",
                "preview": "first turn",
            },
            {
                "id": THREAD_B,
                "title": "Beta",
                "cwd": "/repo",
                "updated_at": 1780000009,
                "archived": 0,
                "history_mode": "legacy",
            },
        ],
    )
    rows = list(cn.list_codex_sessions(tmp_path))
    by_id = {row["id"]: row for row in rows}
    assert set(by_id) == {THREAD_A, THREAD_B}
    assert by_id[THREAD_A]["history_mode"] == "paginated"
    assert by_id[THREAD_B]["history_mode"] == "legacy"
    assert by_id[THREAD_A]["title"] == "Alpha"
    assert by_id[THREAD_A]["source"] == "provider"


def test_archived_threads_are_not_offered_for_resume(tmp_path):
    _state_db(
        tmp_path,
        threads=[
            {"id": THREAD_A, "title": "Live", "archived": 0},
            {"id": THREAD_B, "title": "Archived", "archived": 1},
        ],
    )
    rows = {row["id"] for row in cn.list_codex_sessions(tmp_path)}
    assert rows == {THREAD_A}


def test_newest_state_db_wins_when_several_exist(tmp_path):
    # The CLI rolls the file forward (state_1 → state_5). Reading the lowest
    # number would show an operator a history from months ago.
    _state_db(
        tmp_path,
        threads=[{"id": THREAD_A, "title": "Old"}],
        columns=("id", "title"),
        number=1,
    )
    _state_db(
        tmp_path,
        threads=[{"id": THREAD_B, "title": "New"}],
        columns=("id", "title"),
        number=5,
    )
    rows = {row["id"]: row for row in cn.list_codex_sessions(tmp_path)}
    assert set(rows) == {THREAD_B}


def test_a_thinner_thread_schema_still_lists(tmp_path):
    # No title/preview/updated_at/archived columns at all — an older CLI.
    _state_db(tmp_path, threads=[{"id": THREAD_A}], columns=("id",))
    rows = cn.list_codex_sessions(tmp_path)
    assert [row["id"] for row in rows] == [THREAD_A]
    assert rows[0]["title"] == THREAD_A
    assert rows[0]["history_mode"] == "unknown"


def test_session_index_jsonl_only_titles_threads_already_found(tmp_path):
    _state_db(tmp_path, threads=[{"id": THREAD_A, "title": ""}], columns=("id", "title"))
    (tmp_path / "session_index.jsonl").write_text(
        json.dumps({"id": THREAD_A, "thread_name": "Named thread"})
        + "\n"
        + json.dumps({"id": THREAD_B, "thread_name": "Ghost thread"})
        + "\n",
        encoding="utf-8",
    )
    rows = {row["id"]: row for row in cn.list_codex_sessions(tmp_path)}
    assert rows[THREAD_A]["title"] == "Named thread"
    # The index is a partial title index, not a session list: an id it mentions
    # but the store never produced is not a session.
    assert THREAD_B not in rows


def test_listing_a_missing_or_absent_store_is_empty_not_an_error(tmp_path):
    assert cn.list_codex_sessions(None) == []
    assert cn.list_codex_sessions(tmp_path / "nope") == []
    assert cn.list_codex_sessions(tmp_path) == []


def test_list_store_dispatch_reaches_the_codex_reader(tmp_path):
    _state_db(tmp_path, threads=[{"id": THREAD_A, "title": "Alpha"}], columns=("id", "title"))
    rows = list_store_sessions(cli_catalog.CODEX_SESSIONS_STORE, tmp_path)
    assert [row["id"] for row in rows] == [THREAD_A]


# --------------------------------------------------------------------------- #
# The store belongs to the host CLI. Reading it must leave no trace.
# --------------------------------------------------------------------------- #


def test_reading_a_store_leaves_it_byte_identical(tmp_path):
    # The store belongs to the host CLI. Reading it must not rewrite a single
    # byte of it, whatever journal mode it uses.
    _state_db(
        tmp_path,
        threads=[{"id": THREAD_A, "title": "Alpha"}],
        columns=("id", "title"),
        journal="WAL",
    )
    db = tmp_path / "state_1.sqlite"
    before = db.read_bytes()
    assert [r["id"] for r in cn.list_codex_sessions(tmp_path)] == [THREAD_A]
    assert db.read_bytes() == before


def test_every_store_connection_is_opened_read_only(tmp_path, monkeypatch):
    # Assert the mechanism, not an emergent file property: sqlite mode=ro is
    # what makes a stray write impossible. Measured, sidecar presence is NOT a
    # usable proxy — a mode=ro open of a WAL database still materialises
    # -wal/-shm, so asserting on their absence would pass for a writable open
    # too. Capturing the open is the only honest check.
    seen: list[tuple] = []

    class _RecordingConnection:
        def __init__(self, real):
            self._real = real

        def execute(self, sql, *a):
            return self._real.execute(sql, *a)

        def close(self):
            self._real.close()

    real_connect = sqlite3.connect

    def _spy(target, *args, **kwargs):
        seen.append((target, args, kwargs))
        return _RecordingConnection(real_connect(target, *args, **kwargs))

    # Build the fixture with the real driver; only the reader is spied on.
    _state_db(tmp_path, threads=[{"id": THREAD_A}], columns=("id",))
    monkeypatch.setattr(sqlite3, "connect", _spy)

    assert cn.list_codex_sessions(tmp_path)

    assert seen, "the reader opened nothing"
    for target, _args, kwargs in seen:
        assert kwargs.get("uri") is True, f"not opened as a uri: {target}"
        assert str(target).endswith("?mode=ro"), f"not opened read-only: {target}"


@pytest.mark.skipif(os.name == "nt", reason="POSIX mode bits")
def test_a_read_only_store_directory_is_still_readable(tmp_path):
    # A store the operator mounted read-only must list. A writable connection
    # to a WAL database fails outright here, which is the whole reason the
    # reader opens mode=ro.
    _state_db(tmp_path, threads=[{"id": THREAD_A, "title": "Alpha"}], columns=("id", "title"))
    db = tmp_path / "state_1.sqlite"
    db.chmod(0o444)
    tmp_path.chmod(0o500)
    try:
        assert [r["id"] for r in cn.list_codex_sessions(tmp_path)] == [THREAD_A]
    finally:
        tmp_path.chmod(0o700)
        db.chmod(0o600)


def test_reading_a_store_does_not_fabricate_a_lock_directory(tmp_path):
    _state_db(tmp_path, threads=[{"id": THREAD_A, "title": "Alpha"}], columns=("id", "title"))
    cn.list_codex_sessions(tmp_path)
    cn.read_codex_transcript(tmp_path, THREAD_A)
    assert not (tmp_path / "thread-writer-locks").exists()


# --------------------------------------------------------------------------- #
# Listing: the legacy rollout JSONL layout
# --------------------------------------------------------------------------- #


def test_lists_a_legacy_rollout_thread_not_in_state(tmp_path):
    _legacy_rollout(
        tmp_path,
        THREAD_A,
        {"id": THREAD_A, "cwd": "/repo", "timestamp": "2026-09-05T10:00:00Z"},
        [],
    )
    rows = cn.list_codex_sessions(tmp_path)
    assert [row["id"] for row in rows] == [THREAD_A]
    assert rows[0]["history_mode"] == "legacy"
    assert rows[0]["cwd"] == "/repo"


def test_state_wins_over_a_rollout_with_the_same_id(tmp_path):
    _state_db(tmp_path, threads=[{"id": THREAD_A, "title": "From state"}], columns=("id", "title"))
    _legacy_rollout(tmp_path, THREAD_A, {"id": THREAD_A, "cwd": "/repo"}, [])
    rows = cn.list_codex_sessions(tmp_path)
    assert len(rows) == 1
    assert rows[0]["title"] == "From state"


def test_auth_json_in_the_sessions_tree_is_never_listed(tmp_path):
    sessions = tmp_path / "sessions"
    sessions.mkdir(parents=True)
    (sessions / "auth.json").write_text(
        json.dumps({"tokens": {"access_token": "sk-live-should-never-appear"}}) + "\n",
        encoding="utf-8",
    )
    assert cn.list_codex_sessions(tmp_path) == []


# --------------------------------------------------------------------------- #
# History import
# --------------------------------------------------------------------------- #


def test_reads_visible_paginated_items_and_drops_reasoning(tmp_path):
    _history_db(
        tmp_path,
        [
            (THREAD_A, "userMessage", json.dumps({"content": "fix the parser"})),
            (THREAD_A, "reasoning", json.dumps({"summary": "private chain of thought"})),
            (THREAD_A, "commandExecution", json.dumps({"command": "pytest -q", "status": "completed", "exitCode": 0})),
            (THREAD_A, "agentMessage", json.dumps({"text": "parser fixed"})),
            (THREAD_A, "fileChange", json.dumps({"path": "src/parser.py"})),
            (THREAD_A, "webSearch", json.dumps({"query": "pytest fixtures"})),
            (THREAD_B, "agentMessage", json.dumps({"text": "other thread"})),
        ],
    )
    _state_db(tmp_path, threads=[{"id": THREAD_A, "cwd": "/repo"}], columns=("id", "cwd"))
    doc = cn.read_codex_transcript(tmp_path, THREAD_A)
    assert doc is not None
    roles = [turn["role"] for turn in doc["turns"]]
    assert roles == ["user", "tool", "assistant", "tool", "tool"]
    assert doc["turns"][0]["content"] == "fix the parser"
    assert doc["turns"][2]["content"] == "parser fixed"
    assert "pytest -q" in doc["turns"][1]["content"]
    assert doc["cwd"] == "/repo"


def test_no_thread_id_leaks_between_threads(tmp_path):
    _history_db(
        tmp_path,
        [
            (THREAD_A, "userMessage", json.dumps({"content": "mine"})),
            (THREAD_B, "userMessage", json.dumps({"content": "theirs"})),
        ],
    )
    doc = cn.read_codex_transcript(tmp_path, THREAD_A)
    assert [turn["content"] for turn in doc["turns"]] == ["mine"]


def test_reads_legacy_jsonl_history_when_there_is_no_thread_items(tmp_path):
    _legacy_rollout(
        tmp_path,
        THREAD_A,
        {"id": THREAD_A, "cwd": "/repo"},
        [
            {"role": "developer", "content": "you are a reviewer"},
            {"role": "user", "content": "why is this slow?"},
            {"role": "assistant", "content": [{"type": "output_text", "text": "it is I/O bound"}]},
            {"role": "function_call", "name": "bash"},
            {"role": "reasoning", "content": [{"type": "reasoning_text", "text": "hidden"}]},
        ],
    )
    doc = cn.read_codex_transcript(tmp_path, THREAD_A)
    roles = [turn["role"] for turn in doc["turns"]]
    assert roles == ["user", "assistant", "tool"]
    assert "hidden" not in json.dumps(doc["turns"])
    assert "you are a reviewer" not in json.dumps(doc["turns"])
    assert doc["cwd"] == "/repo"


def test_reading_an_unknown_or_unusable_thread_is_none(tmp_path):
    assert cn.read_codex_transcript(tmp_path, "no-such-thread") is None
    assert cn.read_codex_transcript(tmp_path, None) is None
    assert cn.read_codex_transcript(None, THREAD_A) is None
    assert cn.read_codex_transcript(tmp_path / "nope", THREAD_A) is None


def test_transcript_reader_is_registered_for_codex(tmp_path):
    _legacy_rollout(tmp_path, THREAD_A, {"id": THREAD_A, "cwd": "/repo"}, [{"role": "user", "content": "hi"}])
    doc = read_codex_transcript(tmp_path, THREAD_A)
    assert doc["turns"][0]["content"] == "hi"


def test_a_fresh_turn_never_adopts_the_newest_native_thread(tmp_path):
    # The newest thread on a shared host is often an operator's own live
    # session. A fresh chat turn must not bind to it.
    _state_db(
        tmp_path,
        threads=[{"id": THREAD_B, "title": "Newest"}],
        columns=("id", "title"),
    )
    assert latest_session_id_from_store("codex", tmp_path) is None


def test_a_corrupt_rollout_line_does_not_abort_the_import(tmp_path):
    path = tmp_path / "sessions"
    path.mkdir(parents=True)
    (path / "rollout-bad.jsonl").write_text(
        "{not json\n"
        + json.dumps({"type": "session_meta", "payload": {"id": THREAD_A, "cwd": "/repo"}})
        + "\n"
        + "{still not json\n"
        + json.dumps({"type": "response_item", "payload": {"role": "user", "content": "kept"}})
        + "\n",
        encoding="utf-8",
    )
    doc = cn.read_codex_transcript(tmp_path, THREAD_A)
    assert [turn["content"] for turn in doc["turns"]] == ["kept"]


# --------------------------------------------------------------------------- #
# Redaction
# --------------------------------------------------------------------------- #


def test_secret_shaped_text_is_redacted_from_thread_titles():
    assert cn.redact_text("key sk-abcdefgh12345678 leaked") == "key [redacted] leaked"
    assert cn.redact_text("Authorization: Bearer abc.def.ghi") == "Authorization: [redacted]"
    # A `token=` prefix swallows its own value, which is the safer direction.
    assert "ghp_abcdefghijklmnop" not in cn.redact_text("token=ghp_abcdefghijklmnop")
    assert cn.redact_text("plain text") == "plain text"
    assert cn.redact_text("") == ""
    assert cn.redact_text(None) == ""


def test_a_secret_in_a_stored_thread_title_never_reaches_a_row(tmp_path):
    _state_db(
        tmp_path,
        threads=[{"id": THREAD_A, "title": "deploy with sk-abcdefgh12345678"}],
        columns=("id", "title"),
    )
    row = cn.list_codex_sessions(tmp_path)[0]
    assert "sk-abcdefgh12345678" not in row["title"]
    assert "[redacted]" in row["title"]


def test_a_command_carrying_a_secret_is_replaced_not_truncated(tmp_path):
    _history_db(
        tmp_path,
        [
            (
                THREAD_A,
                "commandExecution",
                json.dumps({"command": "curl -H 'api_key: sk-abcdefgh12345678'", "status": "failed"}),
            ),
            (THREAD_A, "commandExecution", json.dumps({"command": "git status"})),
        ],
    )
    doc = cn.read_codex_transcript(tmp_path, THREAD_A)
    joined = doc["turns"][0]["content"]
    assert "sk-abcdefgh12345678" not in joined
    assert "[redacted command]" in joined
    # A harmless command still reads as itself — a blanket redaction would make
    # the imported history useless.
    assert "git status" in doc["turns"][1]["content"]


def test_reasoning_typed_content_is_dropped_inside_a_multipart_message(tmp_path):
    _history_db(
        tmp_path,
        [
            (
                THREAD_A,
                "agentMessage",
                json.dumps(
                    {
                        "content": [
                            {"type": "reasoning_text", "text": "private deliberation"},
                            {"type": "output_text", "text": "public answer"},
                        ]
                    }
                ),
            )
        ],
    )
    doc = cn.read_codex_transcript(tmp_path, THREAD_A)
    assert "private deliberation" not in json.dumps(doc["turns"])
    assert "public answer" in doc["turns"][0]["content"]


# --------------------------------------------------------------------------- #
# Writer lock and the fork/join contract
# --------------------------------------------------------------------------- #


def test_writer_lock_is_read_by_existence_only(tmp_path):
    locks = tmp_path / "thread-writer-locks"
    locks.mkdir()
    assert cn.writer_lock_held(tmp_path, THREAD_A) is False
    (locks / f"{THREAD_A}.lock").write_text("", encoding="utf-8")
    assert cn.writer_lock_held(tmp_path, THREAD_A) is True
    # An empty lock file is still a lock: the content is never interpreted.
    (locks / f"{THREAD_B}.lock").write_text("pid=1 host=elsewhere", encoding="utf-8")
    assert cn.writer_lock_held(tmp_path, THREAD_B) is True


def test_writer_lock_is_ignored_for_an_unsafe_id(tmp_path):
    assert cn.writer_lock_path(tmp_path, "../escape") is None
    assert cn.writer_lock_held(tmp_path, "") is False
    assert cn.writer_lock_held(None, THREAD_A) is False


def test_listing_reports_an_unlocked_thread_as_resume_and_a_locked_one_as_observe(tmp_path):
    _state_db(
        tmp_path,
        threads=[{"id": THREAD_A, "title": "Free"}, {"id": THREAD_B, "title": "Busy"}],
        columns=("id", "title"),
    )
    locks = tmp_path / "thread-writer-locks"
    locks.mkdir()
    (locks / f"{THREAD_B}.lock").write_text("", encoding="utf-8")
    rows = {row["id"]: row for row in cn.list_codex_sessions(tmp_path)}
    assert rows[THREAD_A]["attachment"] == "resume"
    assert rows[THREAD_A]["continuation"] == "resume"
    assert rows[THREAD_B]["attachment"] == "observe"
    assert rows[THREAD_B]["continuation"] == "fork"


def test_selecting_a_locked_thread_defaults_to_observe_and_refuses_a_second_writer():
    assert cn.resolve_select_continuation(None, locked=True) == "observe"
    assert cn.resolve_select_continuation("observe", locked=True) == "observe"
    assert cn.resolve_select_continuation("fork", locked=True) == "fork"
    with pytest.raises(ValueError, match="writer"):
        cn.resolve_select_continuation("resume", locked=True)
    with pytest.raises(ValueError, match="writer"):
        cn.resolve_select_continuation("join", locked=True)


def test_selecting_a_free_thread_defaults_to_resume():
    assert cn.resolve_select_continuation(None, locked=False) == "resume"
    assert cn.resolve_select_continuation("fork", locked=False) == "fork"
    # Join with nothing to join is a plain resume, not a second concept.
    assert cn.resolve_select_continuation("join", locked=False) == "resume"


def test_an_unknown_continuation_is_refused():
    assert cn.normalize_continuation(None) is None
    assert cn.normalize_continuation("FORK") == "fork"
    with pytest.raises(ValueError, match="observe, resume, fork, or join"):
        cn.normalize_continuation("take-over")


def test_launch_refuses_observe_and_a_locked_second_writer():
    assert cn.launch_continuation("observe", locked=False) == (
        "observe",
        "continuation observe does not start a writer; fork to continue on a new thread",
    )
    mode, error = cn.launch_continuation(None, locked=True)
    assert mode == "resume"
    assert "writer lock" in error
    mode, error = cn.launch_continuation("join", locked=True)
    assert error and "writer lock" in error
    # Forking is the sanctioned continuation while the lock is held.
    assert cn.launch_continuation("fork", locked=True) == ("fork", None)
    assert cn.launch_continuation("resume", locked=False) == ("resume", None)


# --------------------------------------------------------------------------- #
# The adapter refuses to become a second writer
# --------------------------------------------------------------------------- #


def _lock(tmp_path, sid):
    locks = tmp_path / "thread-writer-locks"
    locks.mkdir(exist_ok=True)
    (locks / f"{sid}.lock").write_text("", encoding="utf-8")


# A stand-in ``codex`` executable that records the argv it was handed. Putting
# it on PATH (rather than rewriting the adapter cmd) keeps the assembled argv
# byte-identical to production and exercises is_available/_resolved_argv.
_STUB_TEMPLATE = """\
#!{python}
import sys

with open({sentinel!r}, "a") as _fh:
    _fh.write("\\x00".join(sys.argv[1:]) + "\\n")
print("stub-codex ran")
"""


def _codex_on_path(tmp_path, monkeypatch, store_dir, sentinel, **over):
    """Point PATH at a recording stub named ``codex``; return its adapter."""
    from swarm.core.cli_adapter import CliAgentConfig

    bindir = tmp_path / "stubbin"
    bindir.mkdir(exist_ok=True)
    if os.name == "nt":
        script = bindir / "codex_stub.py"
        script.write_text(
            _STUB_TEMPLATE.format(python=sys.executable, sentinel=str(sentinel)),
            encoding="utf-8",
        )
        stub = bindir / "codex.cmd"
        stub.write_text(
            f'@echo off\r\n"{sys.executable}" "{script}" %*\r\n', encoding="utf-8"
        )
    else:
        stub = bindir / "codex"
        stub.write_text(
            _STUB_TEMPLATE.format(python=sys.executable, sentinel=str(sentinel)),
            encoding="utf-8",
        )
        stub.chmod(0o755)
    monkeypatch.setenv("PATH", f"{bindir}{os.pathsep}{os.environ.get('PATH', '')}")
    cfg = CliAgentConfig(
        name="codex",
        cmd=list(cli_catalog.catalog_entry("codex")["cmd"]),
        prompt_mode="arg",
        list_store_dir=str(store_dir),
        **over,
    )
    return CliAdapter(cfg)


def _spawned_argv(sentinel: Path) -> list[str]:
    return sentinel.read_text(encoding="utf-8").splitlines()[0].split("\x00")


async def test_adapter_refuses_to_resume_a_locked_thread(tmp_path, monkeypatch):
    store = tmp_path / "store"
    store.mkdir()
    sentinel = tmp_path / "spawned.txt"
    _lock(store, THREAD_A)
    adapter = _codex_on_path(tmp_path, monkeypatch, store, sentinel)
    result = await adapter.run("hello", session_id=THREAD_A)
    assert result.ok is False
    assert "writer lock" in result.error
    # The whole point of refusing before spawn: no pid raced the real writer.
    assert sentinel.exists() is False


async def test_adapter_fork_is_allowed_while_the_lock_is_held(tmp_path, monkeypatch):
    store = tmp_path / "store"
    store.mkdir()
    sentinel = tmp_path / "spawned.txt"
    _lock(store, THREAD_A)
    adapter = _codex_on_path(tmp_path, monkeypatch, store, sentinel)
    result = await adapter.run("hello", session_id=THREAD_A, session_mode="fork")
    assert result.ok is True
    argv = _spawned_argv(sentinel)
    # `codex exec fork <SESSION_ID> ...`, confirmed against `codex exec fork --help`.
    assert argv[0] == "exec" and argv[1] == "fork" and argv[2] == THREAD_A


async def test_adapter_resume_argv_is_used_for_an_unlocked_thread(tmp_path, monkeypatch):
    store = tmp_path / "store"
    store.mkdir()
    sentinel = tmp_path / "spawned.txt"
    adapter = _codex_on_path(tmp_path, monkeypatch, store, sentinel)
    result = await adapter.run("hello", session_id=THREAD_A, session_mode="resume")
    assert result.ok is True
    argv = _spawned_argv(sentinel)
    # `codex exec resume [SESSION_ID] [PROMPT]`, confirmed against `codex exec resume --help`.
    assert argv[0] == "exec" and argv[1] == "resume" and argv[2] == THREAD_A
    assert argv[-1] == "hello"


async def test_observe_refuses_before_spawning_anything(tmp_path, monkeypatch):
    store = tmp_path / "store"
    store.mkdir()
    sentinel = tmp_path / "spawned.txt"
    adapter = _codex_on_path(tmp_path, monkeypatch, store, sentinel)
    result = await adapter.run("hello", session_id=THREAD_A, session_mode="observe")
    assert result.ok is False
    assert "does not start a writer" in result.error
    assert sentinel.exists() is False


def test_assembled_argv_puts_the_subcommand_after_codex_exec(tmp_path):
    adapter = CliAdapter.from_config("codex", cli_catalog.catalog_entry("codex"))
    argv, _ = adapter._build_invocation(
        "hello", str(tmp_path), session_id=THREAD_A, session_mode="fork"
    )
    assert argv[1:4] == ["exec", "fork", THREAD_A]
    argv, _ = adapter._build_invocation(
        "hello", str(tmp_path), session_id=THREAD_A, session_mode="resume"
    )
    assert argv[1:4] == ["exec", "resume", THREAD_A]


def test_a_cli_without_a_lock_contract_is_never_gated():
    # No locked store kind: nothing to observe, so guessing would refuse
    # launches that were always legal.
    adapter = CliAdapter.from_config(
        "grok",
        {
            "cmd": ["grok", "--resume", "{session_id}", "{prompt}"],
            "resume_argv": ["--resume", "{session_id}"],
        },
    )
    assert adapter._continuation_refusal(THREAD_A, "resume") == ""
    assert adapter._continuation_refusal(THREAD_A, "observe") == ""


def test_only_codex_store_kinds_are_lock_contracted():
    assert frozenset({cli_catalog.CODEX_SESSIONS_STORE}) == cli_catalog.LOCKED_SESSION_STORES


def test_picker_prefers_explicit_name_then_index_over_prompt(tmp_path):
    _state_db(tmp_path, columns=("id", "name", "title", "preview", "first_user_message"), threads=[
        {"id": THREAD_A, "name": "Chosen name", "title": "First", "first_user_message": "First"},
        {"id": THREAD_B, "title": "Second", "preview": "Second", "first_user_message": "Second"},
    ])
    (tmp_path / "session_index.jsonl").write_text("".join(
        json.dumps({"id": sid, "thread_name": title}) + "\n"
        for sid, title in [(THREAD_A, "Old"), (THREAD_B, "Old"), (THREAD_B, "Latest")]
    ))
    by_id = {row["id"]: row for row in cn.list_codex_sessions(tmp_path)}
    assert by_id[THREAD_A]["title"] == "Chosen name"
    assert by_id[THREAD_B]["title"] == "Latest"
    assert by_id[THREAD_B]["snippet"] == "Second"


def test_picker_skips_indexed_rollouts_and_activity_does_not_read_names(tmp_path, monkeypatch):
    rollout = _legacy_rollout(tmp_path, THREAD_A, {"id": THREAD_A}, [])
    _state_db(tmp_path, threads=[{
        "id": THREAD_A, "rollout_path": str(rollout), "title": "Title", "preview": "Preview",
    }])
    monkeypatch.setattr(cn, "_rollout_header", lambda *_: pytest.fail("indexed rollout opened"))
    monkeypatch.setattr(cn, "_apply_session_index_titles", lambda *_: pytest.fail("index opened"))
    row, = cn.list_codex_sessions(tmp_path, with_titles=False)
    assert row["title"] == THREAD_A and not row["snippet"]


def test_legacy_picker_reads_only_bounded_structured_prompt(tmp_path):
    path = _legacy_rollout(tmp_path, THREAD_A, {"id": THREAD_A}, [
        {"role": "assistant", "content": "Private assistant message"},
    ])
    with path.open("a") as stream:
        stream.write(json.dumps({"type": "event_msg", "payload": {
            "type": "user_message", "message": "Reply with exactly: SOL-OK",
        }}) + "\n")
    assert cn.list_codex_sessions(tmp_path)[0]["title"] == "Reply with exactly: SOL-OK"
    path.write_bytes(b"x" * 300000 + b"\n" + path.read_bytes())
    assert cn.list_codex_sessions(tmp_path) == []
