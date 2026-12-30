"""opencode transcript: one part read for the page, and a bounded message read.

``_read_opencode_db_transcript`` had two independent defects stacked in one
function. The ``message`` read had no ``LIMIT``, so every row for the session
— each with its ``data`` blob — was materialised and then mostly discarded by
a ``max_turns`` break. And the ``part`` read ran once per message *inside* the
loop, so a 200-turn hydrate cost 202 statements where three would do.

Both are asserted on statements and rows handed to Python, never on wall
clock: wall clock is page-cache dependent and will not fail reliably in CI.
"""

from __future__ import annotations

import json
import sqlite3

import pytest

from swarm.core import cli_session_stores
from swarm.core.cli_session_stores import (
    _opencode_part_text,
    _read_opencode_db_transcript,
    read_opencode_transcript,
)

SID = "ses_test123abcXYZ"
NO_CHAR_BUDGET = 10**9
OPENCODE_STEPS_PER_TURN = cli_session_stores.OPENCODE_STEPS_PER_TURN
PAGE = cli_session_stores._TRANSCRIPT_MAX_TURNS * OPENCODE_STEPS_PER_TURN

SCHEMA = """
CREATE TABLE session (
  id TEXT PRIMARY KEY, project_id TEXT, directory TEXT, title TEXT,
  time_created INTEGER, time_updated INTEGER
);
CREATE TABLE message (
  id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER,
  time_updated INTEGER, data TEXT
);
CREATE TABLE part (
  id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT,
  time_created INTEGER, time_updated INTEGER, data TEXT
);
"""


# --- statement tracing ------------------------------------------------------


class _TracingCursor:
    """Records (statement, rows handed to Python) for every read."""

    def __init__(self, cursor, trace, sql):
        self._cursor = cursor
        self._trace = trace
        self._sql = sql

    def fetchall(self):
        rows = self._cursor.fetchall()
        self._trace.append((self._sql, len(rows)))
        return rows

    def fetchone(self):
        row = self._cursor.fetchone()
        self._trace.append((self._sql, 1 if row is not None else 0))
        return row

    def __getattr__(self, name):
        return getattr(self._cursor, name)


class _TracingConnection:
    def __init__(self, connection, trace):
        self._connection = connection
        self._trace = trace

    def execute(self, sql, *args, **kwargs):
        return _TracingCursor(
            self._connection.execute(sql, *args, **kwargs), self._trace, " ".join(sql.split())
        )

    def __getattr__(self, name):
        return getattr(self._connection, name)


class _TracingSqlite:
    def __init__(self, trace):
        self._trace = trace
        self.Error = sqlite3.Error

    def connect(self, *args, **kwargs):
        return _TracingConnection(sqlite3.connect(*args, **kwargs), self._trace)


@pytest.fixture
def trace(monkeypatch):
    statements: list[tuple[str, int]] = []
    monkeypatch.setattr(cli_session_stores, "sqlite3", _TracingSqlite(statements))
    return statements


def _statements(trace) -> list[str]:
    return [sql for sql, _rows in trace]


def _rows_for(trace, table: str) -> list[int]:
    return [rows for sql, rows in trace if f"FROM {table}" in sql or f"INTO {table}" in sql]


# --- fixtures ---------------------------------------------------------------


def _write_opencode_db(root, messages, *, sid: str = SID, directory: str | None = "/home/dev/oc"):
    """``messages``: list of ``(time_created, role, [part payloads])``.

    A part payload of ``None`` means no ``part`` row at all for that message.
    """
    db = root / "opencode.db"
    con = sqlite3.connect(db)
    con.executescript(SCHEMA)
    if directory is not None:
        con.execute(
            "INSERT INTO session(id, project_id, directory, title, time_created, "
            "time_updated) VALUES (?,?,?,?,?,?)",
            (sid, "global", directory, "hi", 1, 2),
        )
    for index, (created, role, parts) in enumerate(messages):
        mid = f"msg_{index:05d}"
        data: dict = {"role": role}
        if directory is None:
            data["path"] = {"cwd": directory}
        con.execute(
            "INSERT INTO message(id, session_id, time_created, time_updated, data) "
            "VALUES (?,?,?,?,?)",
            (mid, sid, created, created, json.dumps(data)),
        )
        for part_index, payload in enumerate(parts):
            if payload is None:
                continue
            con.execute(
                "INSERT INTO part(id, message_id, session_id, time_created, "
                "time_updated, data) VALUES (?,?,?,?,?,?)",
                (
                    f"prt_{index:05d}_{part_index:03d}",
                    mid,
                    sid,
                    created + part_index + 1,
                    created + part_index + 1,
                    payload,
                ),
            )
    con.commit()
    con.close()
    return root / "opencode.db", sid


def _text(value: str) -> str:
    return json.dumps({"type": "text", "text": value, "synthetic": False})


def _simple_messages(count: int, *, parts_per_message: int = 4):
    out = []
    for index in range(count):
        role = "user" if index % 2 == 0 else "assistant"
        parts = [
            _text(f"body {index} part {p}") if p % 2 == 0 else json.dumps({"type": "tool"})
            for p in range(parts_per_message)
        ]
        out.append((10 + index * 2, role, parts))
    return out


def _seed_sized(root, count: int, *, parts_per_message: int = 4, **kwargs):
    return _write_opencode_db(root, _simple_messages(count, parts_per_message=parts_per_message), **kwargs)


# --- tests ------------------------------------------------------------------


def test_part_read_is_batched_not_per_message(tmp_path, trace):
    """The N+1 assertion: a count, not a wall clock.

    500 messages, ``max_turns=200`` — today this is 202 statements
    (``session`` + ``message`` + one ``part`` per message processed).
    """
    db, sid = _seed_sized(tmp_path, 500)

    _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)

    assert len(trace) <= 5, f"statement count is still O(max_turns): {_statements(trace)}"
    part_statements = [sql for sql in _statements(trace) if "FROM part" in sql]
    assert len(part_statements) <= 2, f"part read is still N+1: {len(part_statements)}"
    assert all("IN (" in sql or "JOIN" in sql for sql in part_statements)


def test_statement_count_does_not_grow_with_the_store(tmp_path, trace):
    """The property, stated directly: statements are O(1) in message count."""
    for count in (50, 500, 5_000):
        trace.clear()
        store = tmp_path / f"n{count}"
        store.mkdir()
        db, sid = _seed_sized(store, count)
        _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)
        assert len(trace) <= 5, f"{count} messages cost {len(trace)} statements"


def test_message_read_is_bounded_in_the_query(tmp_path, trace):
    """The pagination assertion: 5 000 rows in, ``max_turns * STEPS_PER_TURN`` out.

    Asserted on rows the cursor handed to Python, so a fix that fetches
    everything and slices afterwards still fails here.
    """
    db, sid = _seed_sized(tmp_path, 5_000)

    _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)

    message_rows = [rows for sql, rows in trace if "FROM message" in sql]
    assert message_rows, "the message read was not traced"
    assert max(message_rows) <= PAGE
    assert max(message_rows) < 5_000


def test_part_read_is_bounded_by_the_page_not_the_store(tmp_path, trace):
    """A 5 000-message session must not drag 5 000 messages' parts into memory."""
    db, sid = _seed_sized(tmp_path, 5_000, parts_per_message=20)

    _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)

    part_rows = sum(rows for sql, rows in trace if "FROM part" in sql)
    assert part_rows <= PAGE * 20
    assert part_rows < 5_000 * 20


def test_bounded_page_is_the_newest_window_in_ascending_order(tmp_path, trace):
    """The wrong-end guard: ``ORDER BY time_created ASC LIMIT n`` fails this.

    ``max_turns`` is set high enough that the Python safety net cannot be what
    shapes the result, so the ordering is the query's doing.
    """
    monkey = pytest.MonkeyPatch()
    monkey.setattr(cli_session_stores, "OPENCODE_STEPS_PER_TURN", 1)
    try:
        messages = [
            (10 + index * 2, "user" if index % 2 == 0 else "assistant", [_text(f"m{index:03d}")])
            for index in range(40)
        ]
        db, sid = _write_opencode_db(tmp_path, messages)

        result = _read_opencode_db_transcript(
            db, sid, max_turns=8, max_chars=NO_CHAR_BUDGET
        )
    finally:
        monkey.undo()

    assert result is not None
    assert max(rows for sql, rows in trace if "FROM message" in sql) <= 8
    contents = [turn["content"] for turn in result["turns"]]
    assert [int(text[1:]) for text in contents] == list(range(32, 40))
    assert contents == sorted(contents)


def test_parts_keep_their_time_created_order_within_a_message(tmp_path, trace):
    """The assertion that catches a batched part read that lost the ordering.

    Insertion order is deliberately reversed relative to ``time_created`` and
    the text parts are interleaved with a non-text one, so a read that comes
    back in rowid order (or that drops the ordering column) fails here.
    """
    db, sid = _write_opencode_db(
        tmp_path,
        [(10, "assistant", [_text("third"), _text("first"), _text("second")])],
    )
    # Rewrite time_created so it disagrees with insertion order.
    con = sqlite3.connect(db)
    for part_id, created in (("prt_00000_000", 40), ("prt_00000_001", 10), ("prt_00000_002", 20)):
        con.execute("UPDATE part SET time_created = ? WHERE id = ?", (created, part_id))
    con.commit()
    con.close()

    result = _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)

    assert result is not None
    assert result["turns"] == [{"role": "assistant", "content": "first\nsecond\nthird"}]


def test_non_text_and_partless_messages_produce_no_turn(tmp_path, trace):
    """Batching is a transport change, not a filtering change.

    A message with no parts and a message whose parts are all non-text must
    both yield nothing, and neither may abort the loop.
    """
    db, sid = _write_opencode_db(
        tmp_path,
        [
            (10, "user", [_text("kept one")]),
            (20, "assistant", [None]),
            (30, "user", [json.dumps({"type": "tool"}), json.dumps({"type": "reasoning"})]),
            (40, "assistant", [_text("kept two")]),
            (50, "system", [_text("not a chat turn")]),
        ],
    )

    result = _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)

    assert result is not None
    assert result["turns"] == [
        {"role": "user", "content": "kept one"},
        {"role": "assistant", "content": "kept two"},
    ]


def test_synthetic_and_non_text_parts_stay_filtered(tmp_path, trace):
    """``_opencode_part_text`` is the only filter, and batching does not add one."""
    db, sid = _write_opencode_db(
        tmp_path,
        [
            (
                10,
                "user",
                [
                    json.dumps({"type": "text", "text": "synthetic", "synthetic": True}),
                    json.dumps({"type": "reasoning", "text": "thinking"}),
                    json.dumps({"type": "text", "text": "  real  "}),
                ],
            )
        ],
    )

    result = _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)

    assert result is not None
    assert result["turns"] == [{"role": "user", "content": "real"}]
    assert _opencode_part_text({"type": "text", "text": "x", "synthetic": True}) == ""


def test_unreadable_part_table_keeps_the_session(tmp_path, trace):
    """Error isolation: a failed part read must not lose the whole session.

    The per-message ``except sqlite3.Error`` this replaced degraded to "no
    text for that message". Batching can only do that at batch granularity, so
    the floor is that the ``cwd`` and the session survive: an empty hydrate
    is still a session, and ``None`` would read as "no such session".
    """
    db, sid = _write_opencode_db(tmp_path, [(10, "user", [_text("before")])])
    con = sqlite3.connect(db)
    con.execute("DROP TABLE part")
    con.commit()
    con.close()

    result = _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)

    assert result is not None, "a bad part read returned None for the whole session"
    assert result["cwd"] == "/home/dev/oc"
    assert result["turns"] == []


def test_one_corrupt_part_row_costs_only_that_message(tmp_path, trace):
    """Per-item isolation survives the batch: neighbours keep their text."""
    db, sid = _write_opencode_db(
        tmp_path,
        [
            (10, "user", [_text("before")]),
            (20, "assistant", [_text("corrupt one"), "{{{ not json"]),
            (30, "user", [_text("after")]),
        ],
    )

    result = _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)

    assert result is not None
    assert [turn["content"] for turn in result["turns"]] == ["before", "corrupt one", "after"]


def test_cwd_from_message_path_survives_a_missing_session_row(tmp_path, trace):
    """The ``cwd`` fallback is independent of the batching change."""
    db, sid = _write_opencode_db(
        tmp_path, [(10, "assistant", [_text("hi")])], directory=None
    )

    result = _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)

    assert result is not None
    assert result["cwd"] is None
    assert result["turns"] == [{"role": "assistant", "content": "hi"}]


def test_small_store_output_is_unchanged(tmp_path, trace):
    """Non-regression guard: below the bound the reader is byte-identical."""
    db, sid = _write_opencode_db(
        tmp_path,
        [
            (
                10,
                "user",
                [
                    _text("ping opencode"),
                    json.dumps({"type": "reasoning", "text": "thinking"}),
                ],
            ),
            (20, "assistant", [_text("pong from opencode")]),
        ],
    )

    result = _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)

    assert result == {
        "turns": [
            {"role": "user", "content": "ping opencode"},
            {"role": "assistant", "content": "pong from opencode"},
        ],
        "cwd": "/home/dev/oc",
        "git_branch": None,
        # The tally is part of the contract now, so this guard pins its exact
        # values too: the one ``reasoning`` part above is the only drop, and it
        # is counted under the reason that describes it rather than being
        # skipped without trace.
        "dropped_parts": {
            "non_text": 1,
            "synthetic": 0,
            "empty": 0,
            "unreadable": 0,
            "total": 1,
        },
    }
    assert len(trace) <= 5


def test_page_boundary_loses_and_repeats_nothing(tmp_path, trace):
    """No data loss: the store is one row over the page, and all of it returns."""
    max_turns = cli_session_stores._TRANSCRIPT_MAX_TURNS
    monkey = pytest.MonkeyPatch()
    monkey.setattr(cli_session_stores, "OPENCODE_STEPS_PER_TURN", 1)
    try:
        messages = [
            (10 + index * 2, "user" if index % 2 == 0 else "assistant", [_text(f"m{index:04d}")])
            for index in range(max_turns + 1)
        ]
        db, sid = _write_opencode_db(tmp_path, messages)

        result = _read_opencode_db_transcript(
            db, sid, max_turns=max_turns, max_chars=NO_CHAR_BUDGET
        )
    finally:
        monkey.undo()

    assert result is not None
    numbers = [int(turn["content"][1:]) for turn in result["turns"]]
    assert numbers == list(range(1, max_turns + 1))


def test_public_reader_still_prefers_the_db(tmp_path, trace):
    """The public entry point is unchanged; only its internals got bounded."""
    db, sid = _seed_sized(tmp_path, 3)

    result = read_opencode_transcript(tmp_path, sid)

    assert result is not None
    assert [turn["content"] for turn in result["turns"]] == [
        "body 0 part 0\nbody 0 part 2",
        "body 1 part 0\nbody 1 part 2",
        "body 2 part 0\nbody 2 part 2",
    ]


def test_missing_db_is_none(tmp_path, trace):
    assert read_opencode_transcript(tmp_path, SID) is None
    assert read_opencode_transcript(None, SID) is None
