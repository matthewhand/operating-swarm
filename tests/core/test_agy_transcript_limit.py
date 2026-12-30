"""AGY imports a bounded, chronological tail from its native SQLite store."""

from __future__ import annotations

import json
import logging
import random
import re
import sqlite3
import string

import pytest

from swarm.core import cli_session_stores
from swarm.core.cli_session_stores import (
    _AGY_STEP_ASSISTANT_FINAL,
    _AGY_STEP_MODEL,
    _AGY_STEP_USER,
    read_agy_transcript,
)

SID = "a960100c-b1a8-4520-8cfb-fafea20cf206"
BOUND = cli_session_stores._TRANSCRIPT_MAX_TURNS * cli_session_stores.AGY_STEPS_PER_TURN
NO_CHAR_BUDGET = 10**9


# --- statement tracing ------------------------------------------------------


class _TracingCursor:
    """Counts rows handed to Python, which is the cost that has to be bounded."""

    def __init__(self, cursor, trace):
        self._cursor = cursor
        self._trace = trace

    def fetchall(self):
        rows = self._cursor.fetchall()
        self._trace.append(len(rows))
        return rows

    def fetchone(self):
        row = self._cursor.fetchone()
        self._trace.append(1 if row is not None else 0)
        return row

    def __getattr__(self, name):
        return getattr(self._cursor, name)


class _TracingConnection:
    def __init__(self, connection, trace):
        self._connection = connection
        self._trace = trace

    def execute(self, sql, *args, **kwargs):
        return _TracingCursor(self._connection.execute(sql, *args, **kwargs), self._trace)

    def __getattr__(self, name):
        return getattr(self._connection, name)


class _TracingSqlite:
    """Stand-in for the module's ``sqlite3``; ``Error`` stays the real one."""

    def __init__(self, trace):
        self._real = sqlite3
        self._trace = trace
        self.Error = sqlite3.Error

    def connect(self, *args, **kwargs):
        return _TracingConnection(self._real.connect(*args, **kwargs), self._trace)


@pytest.fixture
def trace(monkeypatch):
    rows: list[int] = []
    monkeypatch.setattr(cli_session_stores, "sqlite3", _TracingSqlite(rows))
    return rows


# --- fixtures ---------------------------------------------------------------


def _user_blob(prompt: str) -> bytes:
    # agy stores the prompt twice; the reader peels the repeated chunk out.
    return prompt.encode() + b"\x00\x01" + prompt.encode()


def _assistant_blob(message: str) -> bytes:
    return json.dumps({"Message": message, "Recipient": "user"}).encode()


def _pad(idx: int) -> bytes:
    return f'{{"AbsolutePath":"/x/{idx}","toolAction":"Viewing"}}'.encode()


def _write_agy_store(root, steps, *, sid: str = SID, cwd: str | None = "/home/dev/agy"):
    """``steps`` is a list of ``(step_type, payload)`` written in ``idx`` order."""
    db = root / f"{sid}.db"
    con = sqlite3.connect(db)
    con.execute(
        "CREATE TABLE steps (idx INTEGER, step_type INTEGER, "
        "step_payload BLOB, step_format INTEGER)"
    )
    con.execute("CREATE TABLE trajectory_metadata_blob (id TEXT, data BLOB)")
    if cwd is not None:
        con.execute(
            "INSERT INTO trajectory_metadata_blob(id, data) VALUES (?, ?)",
            ("main", f"pad file://{cwd} more".encode()),
        )
    con.executemany(
        "INSERT INTO steps(idx, step_type, step_payload, step_format) VALUES (?,?,?,0)",
        [(idx, kind, payload) for idx, (kind, payload) in enumerate(steps)],
    )
    con.commit()
    con.close()
    return root, sid


def _seed_sized(root, count: int, *, sid: str = SID):
    """``count`` steps, every fourth one a printable user turn."""
    steps: list[tuple[int, bytes]] = []
    for idx in range(count):
        if idx % 4 == 0:
            steps.append((_AGY_STEP_USER, _user_blob(f"User prompt number {idx} here.")))
        elif idx % 4 == 2:
            steps.append((_AGY_STEP_ASSISTANT_FINAL, _assistant_blob(f"Reply number {idx}.")))
        else:
            steps.append((8, _pad(idx)))
    return _write_agy_store(root, steps, sid=sid)


def _step_number(text: str) -> int:
    match = re.search(r"(\d+)", text)
    assert match, f"no step marker in {text!r}"
    return int(match.group(1))


# --- tests ------------------------------------------------------------------


def test_step_read_is_bounded_in_the_query(tmp_path, trace):
    """The pinning assertion: 20 000 steps in, ``max_turns * STEPS_PER_TURN`` out.

    Asserted on rows the cursor handed to Python, not on the length of the
    returned turn list — otherwise a fix that fetched everything and sliced in
    Python would still pass.
    """
    root, sid = _seed_sized(tmp_path, 20_000)

    read_agy_transcript(root, sid, max_chars=NO_CHAR_BUDGET)

    assert trace, "no statement was traced; the fixture did not reach the reader"
    assert max(trace) <= BOUND
    # And the bound is a real reduction, not a coincidence of the fixture.
    assert max(trace) < 20_000


def test_bounded_page_is_the_newest_window_in_ascending_order(tmp_path, trace):
    """The wrong-end guard: a head-only ``LIMIT`` fails this.

    ``AGY_STEPS_PER_TURN`` is forced to 1 so the page is 8 rows of a 40-row
    store, and ``max_turns`` is set to 8 so the Python safety net cannot be
    what shapes the result — the ordering is the query's doing.
    """
    monkey = pytest.MonkeyPatch()
    monkey.setattr(cli_session_stores, "AGY_STEPS_PER_TURN", 1)
    try:
        steps: list[tuple[int, bytes]] = []
        for idx in range(40):
            if idx % 2 == 0:
                steps.append((_AGY_STEP_USER, _user_blob(f"Prompt {idx:02d} for the walk.")))
            else:
                steps.append(
                    (_AGY_STEP_ASSISTANT_FINAL, _assistant_blob(f"Answer {idx:02d}."))
                )
        root, sid = _write_agy_store(tmp_path, steps)

        result = read_agy_transcript(
            root, sid, max_turns=8, max_chars=NO_CHAR_BUDGET
        )
    finally:
        monkey.undo()

    assert result is not None
    assert max(trace) <= 8
    contents = [turn["content"] for turn in result["turns"]]
    # 8 steps of an alternating trace is 8 printable turns, none cut.
    assert len(contents) == 8
    numbers = [_step_number(text) for text in contents]
    # Newest end kept, oldest end dropped.
    assert numbers == [32, 33, 34, 35, 36, 37, 38, 39]
    assert not any(number < 32 for number in numbers)
    # Ascending: the page is the tail, re-sorted oldest-to-newest.
    assert numbers == sorted(numbers)
    assert contents[0] == "Prompt 32 for the walk."
    assert contents[-1] == "Answer 39."


def test_page_boundary_loses_and_repeats_nothing(tmp_path, trace):
    """No data loss at a page boundary: the store is one row over the page.

    Every step is printable, so the page is the only thing that can drop a
    turn. A page that skipped, repeated, or reversed a row would show up as a
    gap or a duplicate in the sequence below.
    """
    max_turns = cli_session_stores._TRANSCRIPT_MAX_TURNS
    monkey = pytest.MonkeyPatch()
    monkey.setattr(cli_session_stores, "AGY_STEPS_PER_TURN", 1)
    try:
        steps = [
            (_AGY_STEP_USER, _user_blob(f"Prompt {idx:04d} for the walk."))
            for idx in range(max_turns + 1)
        ]
        root, sid = _write_agy_store(tmp_path, steps)

        result = read_agy_transcript(
            root, sid, max_turns=max_turns, max_chars=NO_CHAR_BUDGET
        )
    finally:
        monkey.undo()

    assert result is not None
    assert max(trace) <= max_turns
    numbers = [_step_number(turn["content"]) for turn in result["turns"]]
    # The newest page, ascending, contiguous: step 0 is outside the page and
    # step max_turns is the last one in it. No gap, no duplicate, no repeat.
    assert numbers == list(range(1, max_turns + 1))


def test_mixed_steps_fill_max_turns_from_newest_text(tmp_path, trace):
    root, sid = _seed_sized(tmp_path, BOUND + 1)

    result = read_agy_transcript(root, sid, max_chars=NO_CHAR_BUDGET)

    assert result is not None
    assert max(trace) <= BOUND
    assert len(result["turns"]) == cli_session_stores._TRANSCRIPT_MAX_TURNS
    numbers = [_step_number(turn["content"]) for turn in result["turns"]]
    assert numbers == list(range(BOUND - 2 * (len(numbers) - 1), BOUND + 1, 2))


def test_small_store_output_is_unchanged(tmp_path, trace):
    """Non-regression guard: below the bound the reader is byte-identical."""
    steps = [
        (_AGY_STEP_USER, _user_blob("Audit the scripts and report two findings.")),
        (8, b'{"AbsolutePath":"/x","toolAction":"Viewing"}'),
        (
            _AGY_STEP_ASSISTANT_FINAL,
            json.dumps(
                {"Message": "Finding one.\nFinding two.", "Recipient": "user"}
            ).encode(),
        ),
        (_AGY_STEP_USER, _user_blob("Now write the regression test for it.")),
        (
            _AGY_STEP_ASSISTANT_FINAL,
            json.dumps({"Message": "Test added.", "Recipient": "user"}).encode(),
        ),
    ]
    root, sid = _write_agy_store(tmp_path, steps)

    result = read_agy_transcript(root, sid)

    assert result == {
        "turns": [
            {"role": "user", "content": "Audit the scripts and report two findings."},
            {"role": "assistant", "content": "Finding one.\nFinding two."},
            {"role": "user", "content": "Now write the regression test for it."},
            {"role": "assistant", "content": "Test added."},
        ],
        "cwd": "/home/dev/agy",
        "git_branch": None,
    }
    assert max(trace) <= BOUND


def test_short_read_is_reported_not_silent(tmp_path, trace, caplog, monkeypatch):
    """Report when rejected text candidates exhaust the bounded page."""
    monkeypatch.setattr(cli_session_stores, "AGY_STEPS_PER_TURN", 1)
    steps: list[tuple[int, bytes]] = []
    for idx in range(600):
        if idx in (590, 594, 598):
            steps.append((_AGY_STEP_USER, _user_blob(f"Only late prompt {idx}.")))
        else:
            steps.append((_AGY_STEP_USER, b"nonprintable"))
    root, sid = _write_agy_store(tmp_path, steps)

    with caplog.at_level(logging.WARNING, logger=cli_session_stores.__name__):
        result = read_agy_transcript(root, sid, max_turns=10, max_chars=NO_CHAR_BUDGET)

    assert result is not None
    assert max(trace) <= 10
    assert len(result["turns"]) == 3
    assert any("truncat" in record.getMessage().lower() for record in caplog.records)


def test_full_page_does_not_warn(tmp_path, trace, caplog):
    """A short transcript that filled its page is not a truncation."""
    steps = [(_AGY_STEP_USER, _user_blob(f"Short prompt number {idx}.")) for idx in range(4)]
    root, sid = _write_agy_store(tmp_path, steps)

    with caplog.at_level(logging.WARNING, logger=cli_session_stores.__name__):
        result = read_agy_transcript(root, sid)

    assert result is not None
    assert len(result["turns"]) == 4
    assert not any("truncat" in record.getMessage().lower() for record in caplog.records)


def test_missing_store_is_still_none(tmp_path, trace):
    """A bound must not turn "no file" into "no turns"."""
    assert read_agy_transcript(tmp_path, "does-not-exist") is None
    assert read_agy_transcript(None, SID) is None


def test_store_with_no_printable_steps_is_still_none(tmp_path, trace):
    """Empty turns *and* no cwd is a missing session, not an empty transcript."""
    steps = [(8, _pad(idx)) for idx in range(10)]
    root, sid = _write_agy_store(tmp_path, steps, cwd=None)

    assert read_agy_transcript(root, sid) is None


def test_cwd_only_store_still_hydrates(tmp_path, trace):
    """No turns but a resolvable cwd is a real session, bound or not."""
    steps = [(8, _pad(idx)) for idx in range(10)]
    root, sid = _write_agy_store(tmp_path, steps, cwd="/home/dev/agy")

    result = read_agy_transcript(root, sid)

    assert result == {"turns": [], "cwd": "/home/dev/agy", "git_branch": None}


def test_char_budget_preserves_the_newest_text(tmp_path, trace):
    root, sid = _seed_sized(tmp_path, 40)

    result = read_agy_transcript(root, sid, max_turns=200, max_chars=60)

    assert result is not None
    assert sum(len(turn["content"]) for turn in result["turns"]) == 60
    assert result["turns"][-1] == {"role": "assistant", "content": "Reply number 38."}
    assert max(trace) <= BOUND


def _proto_varint(number: int) -> bytes:
    octets = bytearray()
    while number >= 128:
        octets.append((number & 127) | 128)
        number >>= 7
    octets.append(number)
    return bytes(octets)


def _proto_bytes(field: int, data: bytes) -> bytes:
    return _proto_varint(field * 8 + 2) + _proto_varint(len(data)) + data


def test_native_user_and_model_skip_tool_payloads(tmp_path, trace, monkeypatch):
    monkeypatch.setattr(cli_session_stores, "AGY_STEPS_PER_TURN", 1)
    tool_output = _assistant_blob("A tool result that must not become assistant text.")
    prompt = "やあ"
    answer = "Done ✅"
    user = _proto_bytes(
        19,
        _proto_bytes(2, prompt.encode())
        + _proto_bytes(12, b"Repeated provider context in a user envelope. " * 100),
    )
    model = _proto_bytes(20, _proto_bytes(1, answer.encode()))
    tool_call = _proto_bytes(20, _proto_bytes(7, _proto_bytes(3, tool_output)))
    root, sid = _write_agy_store(
        tmp_path,
        [
            (_AGY_STEP_USER, user),
            *[(_AGY_STEP_ASSISTANT_FINAL, tool_output) for _ in range(40)],
            (_AGY_STEP_MODEL, model),
            (_AGY_STEP_MODEL, tool_call),
            *[(_AGY_STEP_ASSISTANT_FINAL, tool_output) for _ in range(40)],
        ],
    )

    result = read_agy_transcript(root, sid, max_turns=2)

    assert result is not None
    assert result["turns"] == [
        {"role": "user", "content": prompt},
        {"role": "assistant", "content": answer},
    ]
    assert max(trace) <= 2


def test_single_oversized_turn_is_cut_to_budget(tmp_path):
    body = "é水🙂" * 100
    root, sid = _write_agy_store(
        tmp_path, [(_AGY_STEP_MODEL, _proto_bytes(20, _proto_bytes(1, body.encode())))]
    )

    result = read_agy_transcript(root, sid, max_chars=5)

    assert result is not None
    assert result["turns"] == [{"role": "assistant", "content": body[:5]}]


def test_legacy_notify_skips_messages_to_non_user_recipients(tmp_path):
    tool_output = json.dumps(
        {"Message": "Internal coordination between tools.", "Recipient": "other-agent"}
    ).encode()
    root, sid = _write_agy_store(
        tmp_path,
        [
            (_AGY_STEP_ASSISTANT_FINAL, tool_output),
            (_AGY_STEP_ASSISTANT_FINAL, _assistant_blob("A reply for the user.")),
        ],
    )

    result = read_agy_transcript(root, sid)

    assert result is not None
    assert result["turns"] == [{"role": "assistant", "content": "A reply for the user."}]


def test_summary_workspace_uri_takes_precedence_and_decodes_path(tmp_path):
    root = tmp_path / "conversations"
    root.mkdir()
    _write_agy_store(root, [], cwd="/home/dev/legacy")
    with sqlite3.connect(tmp_path / "conversation_summaries.db") as con:
        con.execute(
            "CREATE TABLE conversation_summaries ("
            "conversation_id TEXT PRIMARY KEY, workspace_uris TEXT)"
        )
        con.executemany(
            "INSERT INTO conversation_summaries VALUES (?, ?)",
            [
                ("other", '["file:///home/dev/other"]'),
                (
                    SID,
                    '["https://example.test/project", '
                    '"file:///home/dev/Project%20Name/%E2%98%83"]',
                ),
            ],
        )

    assert read_agy_transcript(root, SID) == {
        "turns": [],
        "cwd": "/home/dev/Project Name/☃",
        "git_branch": None,
    }

    with sqlite3.connect(tmp_path / "conversation_summaries.db") as con:
        con.execute("UPDATE conversation_summaries SET workspace_uris = ''")

    assert read_agy_transcript(root, SID) == {
        "turns": [],
        "cwd": "/home/dev/legacy",
        "git_branch": None,
    }


def test_legacy_repeated_prompt_search_checks_only_a_bounded_number_of_candidates(monkeypatch):
    real_noise_check = cli_session_stores._agy_is_noise
    checked = []

    def record(text):
        checked.append(text)
        return real_noise_check(text)

    monkeypatch.setattr(cli_session_stores, "_agy_is_noise", record)
    rng = random.Random(14)
    prompt = "".join(rng.choices(string.ascii_letters, k=150))
    assert cli_session_stores._agy_longest_repeated_chunk(f"pad{prompt}gap{prompt}") == prompt
    assert cli_session_stores._agy_longest_repeated_chunk(prompt) is None
    assert len(checked) <= 16
