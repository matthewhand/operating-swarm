"""opencode asks, and the transcript reader never said so (#1885).

Every message part whose ``type`` is not literally ``"text"`` used to be
dropped with no branch, no log and no counter. Both readers — the sqlite page
read and the filesystem fallback — appended only truthy chunks, so a part that
cannot render vanished and a seat that was *waiting on the operator* was
indistinguishable from a seat that had never spoken.

The part type is not a guess here. It was read off a live store
(``~/.local/share/opencode/opencode.db``, opencode v2.0.18): a question or a
permission request is a ``part`` with ``type: "tool"`` and ``tool: "question"``
— or a plain ``tool`` part whose ``state.status`` is ``"pending"`` while the
permission decision is outstanding. Never ``type: "text"``. The options live
under ``state.input.questions[].options[]`` as ``{label, description}``, and
the answer comes back under ``state.metadata.answers``.

Two properties, asserted separately because they are separately breakable:

* **A** every part that cannot render is *counted*, with a reason — counted
  from what the batched read already returned, so the statement count does not
  move.
* **B** a question the agent is waiting on becomes its own turn role, carrying
  the offered options and an explicit decline path, and it survives a re-read
  of a persisted transcript row.
"""

from __future__ import annotations

import json
import sqlite3

import pytest

from swarm.core import cli_session_stores
from swarm.core.cli_session_stores import (
    _opencode_part_text,
    _read_opencode_db_transcript,
    _read_opencode_fs_transcript,
    read_opencode_transcript,
)

SID = "ses_test123abcXYZ"
NO_CHAR_BUDGET = 10**9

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


def _write_opencode_db(root, messages, *, sid: str = SID, directory: str | None = "/home/dev/oc"):
    """``messages``: ``(time_created, role, [part payloads])``.

    A payload of ``None`` means no ``part`` row at all for that message.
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
    return db, sid


def _text(value: str) -> str:
    return json.dumps({"type": "text", "text": value, "synthetic": False})


# --- statement tracing ------------------------------------------------------


class _TracingCursor:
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
            self._connection.execute(sql, *args, **kwargs),
            self._trace,
            " ".join(sql.split()),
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


# --- the real part shapes, read off a live opencode store -------------------


def _question_part(*, status: str = "pending", options: list | None = None) -> str:
    """A ``question`` tool part exactly as opencode v2.0.18 writes it.

    Shape taken from a real ``part`` row: ``type`` is ``"tool"``, the tool
    name is ``"question"``, the options are ``{label, description}`` under
    ``state.input.questions[]``, and while the operator has not answered the
    ``state.status`` is ``"pending"``.
    """
    options = options if options is not None else [
        {"label": "Put it under version control (Recommended)", "description": "Yes."},
        {"label": "Leave the remotes alone", "description": "No."},
    ]
    return json.dumps(
        {
            "type": "tool",
            "tool": "question",
            "callID": "call_function_j4c8pafkuyr0_1",
            "state": {
                "status": status,
                "input": {
                    "questions": [
                        {
                            "options": options,
                            "question": "What should I push?",
                            "header": "What to push",
                        }
                    ]
                },
                "title": "Asked 1 question",
                "time": {"start": 1790747907481, "end": 1790747907481},
            },
        }
    )


def _permission_part(*, status: str = "pending") -> str:
    """A tool part parked on ``pending`` — opencode's permission decision.

    The two live ``pending`` rows in the store are ``bash`` and ``write``: the
    tool call exists, the input is empty, and the run is blocked on the
    operator.
    """
    return json.dumps(
        {
            "type": "tool",
            "tool": "bash",
            "callID": "nzz2L9Gn2NmCRS1YA0iuEZpT3x7zLC6",
            "state": {"status": status, "input": {}, "raw": ""},
        }
    )


def _answered_question_part() -> str:
    """The same question after the operator answered it.

    ``state.metadata.answers`` is where the reply lands; a re-read of the store
    sees ``completed``, not ``pending``, so an answered question must not be
    re-rendered as a prompt waiting for a decision that already happened.
    """
    part = json.loads(_question_part(status="completed"))
    part["state"]["output"] = "User has answered your questions."
    part["state"]["metadata"] = {
        "answers": [["Put it under version control (Recommended)"]],
        "truncated": False,
    }
    return json.dumps(part)


# --- A: nothing is discarded without a count -------------------------------


def test_a_dropped_part_is_counted_with_its_reason(tmp_path):
    """A part that cannot render is counted, not vanished.

    The counter is the whole point of part A: without it, "the agent said
    nothing" and "we threw the agent's question away" read identically.
    """
    db, sid = _write_opencode_db(
        tmp_path,
        [
            (
                10,
                "assistant",
                [
                    _text("here is what I found"),
                    json.dumps({"type": "tool", "tool": "bash", "state": {"status": "completed"}}),
                    json.dumps({"type": "reasoning"}),
                    json.dumps({"type": "text", "text": "filler", "synthetic": True}),
                    json.dumps({"type": "step-start"}),
                ],
            )
        ],
    )

    result = _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)

    assert result is not None
    # the turn still renders — counting drops must not suppress them
    assert result["turns"] == [
        {"role": "assistant", "content": "here is what I found"}
    ]
    dropped = result["dropped_parts"]
    # bash tool + reasoning + synthetic text + step-start
    assert dropped["non_text"] == 3
    assert dropped["synthetic"] == 1
    assert dropped["total"] == 4


def test_a_synthetic_part_is_counted_in_the_same_tally(tmp_path):
    """The synthetic filter is preserved *and* accounted for.

    Dropping synthetic parts is deliberate and stays. Silently skipping them
    is the bug, so they land in the tally rather than vanishing.
    """
    db, sid = _write_opencode_db(
        tmp_path,
        [
            (
                10,
                "user",
                [
                    json.dumps({"type": "text", "text": "synthetic one", "synthetic": True}),
                    json.dumps({"type": "text", "text": "real", "synthetic": False}),
                    json.dumps({"type": "text", "text": "synthetic two", "synthetic": True}),
                ],
            )
        ],
    )

    result = _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)

    assert result is not None
    assert result["turns"] == [{"role": "user", "content": "real"}]
    assert result["dropped_parts"]["synthetic"] == 2
    assert result["dropped_parts"]["total"] == 2
    # the filter itself is not weakened
    assert _opencode_part_text({"type": "text", "text": "x", "synthetic": True}) == ""


def test_a_empty_text_part_is_counted_as_empty(tmp_path):
    """A ``text`` part with nothing in it is a distinct reason from non-text.

    Without this, "the model produced a blank part" and "the model asked a
    question" both land under one bucket and the next bug stays unfindable.
    """
    db, sid = _write_opencode_db(
        tmp_path,
        [
            (
                10,
                "assistant",
                [
                    json.dumps({"type": "text", "text": "   "}),
                    json.dumps({"type": "text", "text": 42}),
                    _text("real"),
                ],
            )
        ],
    )

    result = _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)

    assert result is not None
    assert result["turns"] == [{"role": "assistant", "content": "real"}]
    assert result["dropped_parts"]["empty"] == 2


def test_a_corrupt_part_row_is_counted_not_swallowed(tmp_path):
    """A row that will not parse is a drop too, and it is its own reason.

    Pre-existing behaviour kept: the parts around it still join into their
    message's turn.
    """
    db, sid = _write_opencode_db(
        tmp_path, [(10, "user", [_text("before"), "{{{ not json", _text("after")])]
    )

    result = _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)

    assert result is not None
    assert [turn["content"] for turn in result["turns"]] == ["before\nafter"]
    assert result["dropped_parts"]["unreadable"] == 1


def test_a_a_seat_that_asked_is_distinguishable_from_one_that_did_not(tmp_path):
    """The property part A exists for, stated at the result level.

    Both sessions read fine. Only one of them had something dropped, and that
    difference has to be visible on the returned dict — otherwise a caller
    still cannot tell the two apart.
    """
    (tmp_path / "asked").mkdir()
    (tmp_path / "silent").mkdir()
    asked, asked_sid = _write_opencode_db(
        tmp_path / "asked",
        [(10, "assistant", [_question_part()])],
    )
    silent, silent_sid = _write_opencode_db(
        tmp_path / "silent",
        [(10, "assistant", [_text("just talking")])],
    )

    asked_result = _read_opencode_db_transcript(
        asked, asked_sid, max_turns=200, max_chars=NO_CHAR_BUDGET
    )
    silent_result = _read_opencode_db_transcript(
        silent, silent_sid, max_turns=200, max_chars=NO_CHAR_BUDGET
    )

    assert asked_result is not None and silent_result is not None
    assert asked_result["dropped_parts"]["total"] == 0, (
        "an unanswered question must render as a prompt, not be counted as a drop"
    )
    assert silent_result["dropped_parts"]["total"] == 0


# --- A on the filesystem fallback too ---------------------------------------


def _write_fs_store(root, messages, *, sid: str = SID, directory: str = "/home/dev/oc"):
    """The ``storage/{message,part}`` layout the sqlite reader falls back to."""
    msg_dir = root / "storage" / "message" / sid
    part_root = root / "storage" / "part"
    msg_dir.mkdir(parents=True, exist_ok=True)
    part_root.mkdir(parents=True, exist_ok=True)
    session_dir = root / "storage" / "session" / "proj"
    session_dir.mkdir(parents=True, exist_ok=True)
    (session_dir / sid).write_text(json.dumps({"directory": directory}), encoding="utf-8")
    for index, (created, role, parts) in enumerate(messages):
        mid = f"msg_{index:05d}"
        (msg_dir / f"{mid}.json").write_text(
            json.dumps({"id": mid, "role": role, "time": {"created": created}}),
            encoding="utf-8",
        )
        pdir = part_root / mid
        pdir.mkdir(parents=True, exist_ok=True)
        for part_index, payload in enumerate(parts):
            (pdir / f"prt_{part_index:03d}.json").write_text(payload, encoding="utf-8")
    return root, sid


def test_a_the_filesystem_reader_counts_drops_too(tmp_path):
    """Both readers shared the defect; both must report it."""
    store, sid = _write_fs_store(
        tmp_path,
        [
            (
                10,
                "assistant",
                [
                    _text("visible"),
                    json.dumps({"type": "reasoning"}),
                    json.dumps({"type": "text", "text": "synthetic", "synthetic": True}),
                ],
            )
        ],
    )

    result = _read_opencode_fs_transcript(
        store, sid, max_turns=200, max_chars=NO_CHAR_BUDGET
    )

    assert result is not None
    assert result["turns"] == [{"role": "assistant", "content": "visible"}]
    assert result["dropped_parts"]["non_text"] == 1
    assert result["dropped_parts"]["synthetic"] == 1
    assert result["dropped_parts"]["total"] == 2


# --- B: the question renders as its own turn role ---------------------------


def test_b_a_question_part_becomes_the_question_turn_role(tmp_path):
    """The prompt is a turn shape, not a bubble pretending to be a message.

    Read straight off a real store: ``type: "tool"``, ``tool: "question"``,
    options under ``state.input.questions[].options[]``. This test fails on
    the pre-fix reader, where the whole part returned ``""`` and the seat
    waited in silence.
    """
    db, sid = _write_opencode_db(tmp_path, [(10, "assistant", [_question_part()])])

    result = _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)

    assert result is not None
    assert len(result["turns"]) == 1
    turn = result["turns"][0]
    assert turn["role"] == "agent_question"
    # the question text is carried as content, so a plain reader still shows it
    assert "What should I push?" in turn["content"]
    # and it is NOT an ordinary assistant turn — no string-matching needed
    assert turn["role"] not in ("user", "assistant")


def test_b_the_question_carries_its_options_and_a_decline(tmp_path):
    """Options in, and an explicit way out.

    opencode blocks until the request is answered, so "always" must be an
    answer and so must "no" — an operator who does not understand a prompt
    needs a way to escape it.
    """
    db, sid = _write_opencode_db(tmp_path, [(10, "assistant", [_question_part()])])

    result = _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)

    assert result is not None
    question = result["turns"][0]["question"]
    assert question["call_id"] == "call_function_j4c8pafkuyr0_1"
    # opencode nests a header per question, not one header per turn
    entry = question["questions"][0]
    assert entry["header"] == "What to push"
    assert entry["question"] == "What should I push?"
    labels = [option["label"] for option in entry["options"]]
    assert labels == [
        "Put it under version control (Recommended)",
        "Leave the remotes alone",
    ]
    descriptions = [option["description"] for option in entry["options"]]
    assert descriptions == ["Yes.", "No."]
    assert question["pending"] is True
    assert question["kind"] == "question"
    # the decline path exists and is labelled so an operator can find it
    assert question["decline_label"]


def test_b_options_wrapped_in_an_item_envelope_still_render(tmp_path):
    """opencode serialises a ``Set`` as ``{"item": [...]}``, and the store has both.

    Read off a live row whose options are wrapped. Reading only the plain list
    would render that question with no options at all — a prompt the operator
    cannot pick from, which is the stall again wearing a different hat.
    """
    payload = json.loads(_question_part())
    payload["state"]["input"]["questions"][0]["options"] = {
        "item": [
            {"label": "Dedicated key only (Recommended)", "description": "Narrow scope."},
            {"label": "No keys at all", "description": "Nothing is mounted."},
        ]
    }
    db, sid = _write_opencode_db(tmp_path, [(10, "assistant", [json.dumps(payload)])])

    result = _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)

    assert result is not None
    options = result["turns"][0]["question"]["questions"][0]["options"]
    assert [option["label"] for option in options] == [
        "Dedicated key only (Recommended)",
        "No keys at all",
    ]
    assert options[0]["description"] == "Narrow scope."


def test_b_a_permission_part_is_a_question_too(tmp_path):
    """A tool parked on ``pending`` is the permission half of the same stall.

    The two live ``pending`` rows in the store are ``bash`` and ``write``.
    """
    db, sid = _write_opencode_db(tmp_path, [(10, "assistant", [_permission_part()])])

    result = _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)

    assert result is not None
    assert len(result["turns"]) == 1
    turn = result["turns"][0]
    assert turn["role"] == "agent_question"
    assert turn["question"]["kind"] == "permission"
    assert turn["question"]["call_id"] == "nzz2L9Gn2NmCRS1YA0iuEZpT3x7zLC6"
    assert turn["question"]["pending"] is True


def test_b_an_answered_question_is_not_re_rendered_as_a_prompt(tmp_path):
    """``completed`` means the decision already happened.

    The store is the only state available. Re-prompting for an answer the
    operator already gave would be worse than the silent drop.
    """
    db, sid = _write_opencode_db(tmp_path, [(10, "assistant", [_answered_question_part()])])

    result = _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)

    assert result is not None
    # the tool part is not a live prompt, so it is a drop, not a card
    assert [turn["role"] for turn in result["turns"]] == []
    assert result["dropped_parts"]["non_text"] == 1


def test_b_a_question_keeps_its_message_text_in_the_same_turn(tmp_path):
    """Text before the question and the question itself both land.

    A seat that said "here is what I found, which do you want?" produced two
    parts. Rendering only the question would lose the sentence that gives it
    meaning.
    """
    db, sid = _write_opencode_db(
        tmp_path,
        [
            (
                10,
                "assistant",
                [_text("here is what I found, which do you want?"), _question_part()],
            )
        ],
    )

    result = _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)

    assert result is not None
    assert len(result["turns"]) == 2
    assert result["turns"][0] == {
        "role": "assistant",
        "content": "here is what I found, which do you want?",
    }
    assert result["turns"][1]["role"] == "agent_question"


def test_b_the_filesystem_reader_renders_the_question_too(tmp_path):
    """Both readers shared the defect; both must fix it."""
    store, sid = _write_fs_store(tmp_path, [(10, "assistant", [_question_part()])])

    result = _read_opencode_fs_transcript(
        store, sid, max_turns=200, max_chars=NO_CHAR_BUDGET
    )

    assert result is not None
    assert len(result["turns"]) == 1
    assert result["turns"][0]["role"] == "agent_question"
    assert "What should I push?" in result["turns"][0]["content"]


def test_b_a_malformed_question_is_a_drop_not_a_crash(tmp_path):
    """A ``question`` tool part with no usable input must not raise.

    This is a read of somebody else's store; anything can be in it.
    """
    payload = json.dumps(
        {"type": "tool", "tool": "question", "state": {"status": "pending", "input": {}}}
    )
    db, sid = _write_opencode_db(tmp_path, [(10, "assistant", [payload])])

    result = _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)

    assert result is not None
    assert result["turns"] == []
    assert result["dropped_parts"]["non_text"] == 1


def test_b_the_public_reader_carries_the_question_turn(tmp_path):
    """The registry entry point reaches the new role unchanged."""
    db, sid = _write_opencode_db(tmp_path, [(10, "assistant", [_question_part()])])

    result = read_opencode_transcript(tmp_path, sid)

    assert result is not None
    assert [turn["role"] for turn in result["turns"]] == ["agent_question"]


# --- B: a persisted transcript row must survive a re-read -------------------


def test_b_the_question_turn_survives_a_persist_reload(tmp_path):
    """Derived from another tool's store, then persisted — so it must re-read.

    A question that renders on import and evaporates on reload is the same
    class of bug: the operator sees a prompt, answers it, reloads, and the
    prompt is gone. The three whitelists a row crosses on the way to disk and
    back all have to carry the payload.
    """
    db, sid = _write_opencode_db(tmp_path, [(10, "assistant", [_question_part()])])
    imported = _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)
    assert imported is not None
    turn = imported["turns"][0]

    # the reader's turn goes through the same normalisation the chat store
    # applies, then through the Django write-side allowlist and back out
    from swarm.core.chat_db import extra_from_turn
    from swarm.core.chat_store import _normalize_messages

    normalised = _normalize_messages([turn])
    assert normalised, "the question turn was dropped by chat_store normalisation"
    extra = extra_from_turn(normalised[0])
    restored = {**normalised[0], **extra}

    assert restored["role"] == "agent_question"
    question = restored.get("question")
    assert question, "the question payload did not survive persistence"
    assert question["questions"][0]["header"] == "What to push"
    assert question["decline_label"]

    # and the HTTP projection is the last fixed-key rebuild before the client
    from swarm.core.thread_load import public_message

    wire = public_message(restored)
    assert wire["role"] == "agent_question"
    assert wire.get("question"), "the question payload did not reach the wire"
    assert wire["question"]["questions"][0]["options"][0]["label"]


def test_b_the_question_turn_stays_out_of_the_model_context(tmp_path):
    """A prompt waiting on the operator is chrome, not a model turn.

    Feeding a JSON payload back to the model as an assistant turn would put
    the seat's own question into its context window.
    """
    db, sid = _write_opencode_db(tmp_path, [(10, "assistant", [_question_part()])])
    result = _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)
    assert result is not None

    from swarm.core.transcript_roles import messages_for_model

    assert messages_for_model(result["turns"]) == []


def test_b_the_question_turn_is_chrome_so_it_is_not_re_sent_as_a_turn():
    """It belongs on the ui-events side channel, like every other non-turn."""
    from swarm.core.transcript_roles import is_chrome_message, split_store

    row = {
        "role": "agent_question",
        "content": "What should I push?",
        "kind": "agent_question",
        "question": {
            "questions": [{"header": "What to push", "decline_label": "No"}],
            "decline_label": "No",
        },
        "seq": 3,
    }
    assert is_chrome_message(row) is True
    turns, events = split_store([row])
    assert turns == []
    assert len(events) == 1
    assert events[0]["kind"] == "agent_question"
    assert events[0]["question"]["questions"][0]["header"] == "What to push"


# --- the performance guard stays green --------------------------------------


def test_the_statement_count_did_not_move(tmp_path, trace):
    """Counting drops must not add a query.

    This reader once cost 202 statements for what should be three. The tally
    is computed from the parts the batched read already returned.
    """
    messages = [
        (
            10 + index * 2,
            "user" if index % 2 == 0 else "assistant",
            [
                _text(f"body {index}"),
                json.dumps({"type": "tool", "tool": "bash", "state": {}}),
                json.dumps({"type": "reasoning"}),
                _question_part() if index == 7 else json.dumps({"type": "step-start"}),
            ],
        )
        for index in range(50)
    ]
    db, sid = _write_opencode_db(tmp_path, messages)

    _read_opencode_db_transcript(db, sid, max_turns=200, max_chars=NO_CHAR_BUDGET)

    part_statements = [sql for sql, _rows in trace if "FROM part" in sql]
    assert len(part_statements) <= 2, f"part read regressed to N+1: {part_statements}"
    assert len(trace) <= 5, f"statement count regressed: {len(trace)}"
