"""#2195 — ``swarm-cli session last-message`` / ``session dump``.

The chat store already persists every turn as ``{role, content, ts, seq}`` on
each record. Before this ticket the CLI exposed only the record's
``message_count``, so a script could learn that two turns exist and not what
either of them said. These two commands read the rows that are already there;
neither creates a store, a cache, or a second source of truth.

The properties asserted here, and why each one is asserted rather than
described:

* **the newest turn, not the oldest** — the failure this fixes is a script that
  reads the answer to the question it just asked. A ``messages[0]`` or
  ``messages[-1]`` slip is invisible in the output shape and fatal in the use.
* **the default is the most recent session for the agent**, so the common case
  is two words. A command that required ``--session`` would be correct and
  useless for the automation half of interface-parity.md.
* **empty history is a stated refusal, not an empty success** — exit 1 with a
  sentence, so a script can tell "no turns yet" from "a turn whose content is
  the empty string".
* **``--json`` emits the stored keys verbatim** — ``{role, content, ts, seq}``
  with no renaming, so the CLI and the WebUI read one record shape.

Plan: docs/qa/ (no separate plan file; the store row shape is the contract)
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


def _seed(user_key, agent_id, messages, session_id=""):
    """Persist real turns through the product's own writer, not a hand-made file."""
    path = chat_store.save(
        user_key,
        agent_id,
        messages,
        session_id=session_id or None,
    )
    assert path is not None
    return path


def _json(result):
    assert result.exit_code == 0, result.stdout
    return json.loads(result.stdout)


# --- the original failure: the answer to the question just asked -------------

def test_last_message_reads_the_newest_turn_not_the_oldest(chat_dir):
    _seed(
        "u1",
        "codey",
        [
            {"role": "user", "content": "first question"},
            {"role": "assistant", "content": "first answer"},
            {"role": "user", "content": "second question"},
            {"role": "assistant", "content": "second answer"},
        ],
    )

    result = runner.invoke(swarm_cli.app, ["session", "last-message", "codey", "--json"])

    row = _json(result)["message"]
    assert row["role"] == "assistant"
    assert row["content"] == "second answer", (
        "the newest turn is the one a script asked for; returning messages[0] "
        "or messages[-2] is the defect this command exists to remove"
    )


def test_dump_returns_every_turn_in_order(chat_dir):
    _seed(
        "u1",
        "codey",
        [
            {"role": "user", "content": "q1"},
            {"role": "assistant", "content": "a1"},
            {"role": "user", "content": "q2"},
        ],
    )

    result = runner.invoke(swarm_cli.app, ["session", "dump", "codey", "--json"])

    payload = _json(result)
    assert [row["content"] for row in payload["messages"]] == ["q1", "a1", "q2"]
    assert payload["message_count"] == 3


# --- the stored row shape, not a renamed one --------------------------------

def test_json_carries_the_stored_keys_verbatim(chat_dir):
    """Emit the stored row, do not re-shape it.

    Measured, not assumed: `chat_store.save` persists ``{role, content, seq}``,
    and the *turn* path additionally stamps ``ts`` — so ``ts`` is genuinely
    optional and an exact-equality assertion on it would be false. What must
    hold is that whatever the store holds comes back unchanged, which is the
    property that keeps the CLI and ``/chat/thread/`` on one record shape.
    """
    _seed("u1", "codey", [{"role": "assistant", "content": "a1"}])
    stored = chat_store.load("u1", "codey")["messages"][-1]

    row = _json(
        runner.invoke(swarm_cli.app, ["session", "last-message", "codey", "--json"])
    )["message"]

    assert set(row) == set(stored), (
        "the command must not rename, add to, or drop a stored key; "
        f"stored={sorted(stored)} emitted={sorted(row)}"
    )
    assert {"role", "content", "seq"} <= set(row)
    assert row["seq"] == 0


def test_a_stored_timestamp_is_passed_through_not_recomputed(chat_dir):
    """A row the turn path wrote keeps its own ``ts``; the CLI does not stamp one."""
    path = chat_dir / "active" / "u1" / "codey.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(
            {
                "schema": 2,
                "agent_id": "codey",
                "user_key": "u1",
                "conversation_id": "",
                "session_id": "",
                "created_at": "2026-10-05T00:00:00Z",
                "updated_at": "2026-10-05T00:00:00Z",
                "messages": [
                    {
                        "role": "assistant",
                        "content": "stamped",
                        "seq": 7,
                        "ts": "2026-10-04T23:59:11.000000+00:00",
                    }
                ],
                "ui_events": [],
                "cli_sessions": {},
            }
        ),
        encoding="utf-8",
    )

    row = _json(
        runner.invoke(swarm_cli.app, ["session", "last-message", "codey", "--json"])
    )["message"]

    assert row["ts"] == "2026-10-04T23:59:11.000000+00:00"
    assert row["seq"] == 7


def test_both_commands_agree_on_the_same_record(chat_dir):
    """One owner for "which row is newest": the two commands cannot disagree."""
    _seed(
        "u1",
        "codey",
        [
            {"role": "user", "content": "q1"},
            {"role": "assistant", "content": "the final answer"},
        ],
    )

    last = _json(
        runner.invoke(swarm_cli.app, ["session", "last-message", "codey", "--json"])
    )["message"]
    dumped = _json(runner.invoke(swarm_cli.app, ["session", "dump", "codey", "--json"]))

    assert dumped["messages"][-1] == last


# --- defaulting: the most recent session for that agent ---------------------

def test_the_default_is_the_most_recent_session_not_the_first(chat_dir):
    import time

    # Two DISTINCT records for one agent, so "which record" is a real question.
    # Seeding twice without a session id would overwrite one file and leave a
    # single record, and then any ordering — including a reversed one — would
    # pass. That is exactly the hole mutation M6 walked through.
    _seed("u1", "codey", [{"role": "assistant", "content": "older session"}], session_id="old")
    time.sleep(1.1)  # the store stamps updated_at at second resolution
    _seed("u1", "codey", [{"role": "assistant", "content": "newer session"}], session_id="new")

    payload = _json(
        runner.invoke(swarm_cli.app, ["session", "last-message", "codey", "--json"])
    )
    row = payload["message"]

    assert row["content"] == "newer session", (
        "defaulting to the first record would answer a stale question silently"
    )
    assert payload["session_id"] == "new"


def test_session_selects_one_record_when_asked(chat_dir):
    import time

    # Distinct records, and the NON-default one is written LAST, so ignoring
    # --session returns "second" instead of "first". Writing them the other way
    # round would let a command that ignored the flag pass.
    _seed("u1", "codey", [{"role": "assistant", "content": "first"}], session_id="one")
    time.sleep(1.1)
    _seed("u1", "codey", [{"role": "assistant", "content": "second"}], session_id="two")

    payload = _json(
        runner.invoke(
            swarm_cli.app,
            ["session", "last-message", "codey", "--session", "one", "--json"],
        )
    )

    assert payload["message"]["content"] == "first"
    assert payload["session_id"] == "one"


def test_user_key_narrows_the_record_searched(chat_dir):
    import time

    # u1's record is written last, so ignoring --user-key returns "mine".
    _seed("u2", "codey", [{"role": "assistant", "content": "theirs"}])
    time.sleep(1.1)
    _seed("u1", "codey", [{"role": "assistant", "content": "mine"}])

    payload = _json(
        runner.invoke(
            swarm_cli.app,
            ["session", "last-message", "codey", "--user-key", "u2", "--json"],
        )
    )

    assert payload["message"]["content"] == "theirs"
    assert payload["user_key"] == "u2"


# --- refusals: stated, and distinguishable ---------------------------------

def test_an_unknown_agent_is_a_refusal_with_a_nonzero_exit(chat_dir):
    result = runner.invoke(swarm_cli.app, ["session", "last-message", "nobody", "--json"])

    assert result.exit_code == 1
    assert "nobody" in result.stdout


def test_a_record_with_no_turns_is_a_refusal_not_an_empty_success(chat_dir):
    """``exit 0`` with a null message would let a script send an empty turn."""
    _seed("u1", "codey", [{"role": "assistant", "content": "a1"}])
    chat_store.save("u1", "codey", [])

    result = runner.invoke(swarm_cli.app, ["session", "last-message", "codey", "--json"])

    assert result.exit_code == 1
    assert "no messages" in result.stdout.lower()


def test_dump_of_no_turns_is_also_a_refusal(chat_dir):
    _seed("u1", "codey", [])

    result = runner.invoke(swarm_cli.app, ["session", "dump", "codey", "--json"])

    assert result.exit_code == 1


def test_nothing_is_written_to_the_store_by_either_command(chat_dir):
    """Read-only: neither command may touch the record it read.

    Byte comparison alone is not enough here, and mutation M7 proved it:
    ``chat_store.save`` with an unchanged message list writes **byte-identical**
    content (it does not bump ``updated_at`` when nothing changed), so a
    command that wrote the record back would pass a before/after byte check.
    The mtime is what actually distinguishes "did not write" from "wrote the
    same bytes", so both are asserted.
    """
    import os

    path = _seed("u1", "codey", [{"role": "user", "content": "q"}, {"role": "assistant", "content": "a"}])
    before_bytes = path.read_text(encoding="utf-8")
    before_mtime = os.stat(path).st_mtime_ns

    # Asserted exit 0 first: with the commands missing this test would compare
    # two identical files and pass, which is how a read-only claim becomes
    # vacuous exactly when the code it describes does not exist yet.
    last = runner.invoke(swarm_cli.app, ["session", "last-message", "codey", "--json"])
    assert last.exit_code == 0, last.stdout
    dumped = runner.invoke(swarm_cli.app, ["session", "dump", "codey", "--json"])
    assert dumped.exit_code == 0, dumped.stdout

    assert path.read_text(encoding="utf-8") == before_bytes
    assert os.stat(path).st_mtime_ns == before_mtime, (
        "the record was rewritten; an identical byte count is not the same as "
        "not writing, because chat_store.save is idempotent for unchanged rows"
    )


# --- plain output: still readable without a terminal parser -----------------

def test_plain_output_names_the_agent_role_and_text(chat_dir):
    _seed("u1", "codey", [{"role": "assistant", "content": "hello there"}])

    result = runner.invoke(swarm_cli.app, ["session", "last-message", "codey"])

    assert result.exit_code == 0, result.stdout
    assert "codey" in result.stdout
    assert "assistant" in result.stdout
    assert "hello there" in result.stdout


def test_dump_plain_output_has_one_line_per_turn(chat_dir):
    _seed(
        "u1",
        "codey",
        [
            {"role": "user", "content": "q1"},
            {"role": "assistant", "content": "a1"},
        ],
    )

    result = runner.invoke(swarm_cli.app, ["session", "dump", "codey"])

    assert result.exit_code == 0, result.stdout
    header, *turn_lines = [ln for ln in result.stdout.splitlines() if ln.strip()]
    assert header.startswith("codey")
    assert len(turn_lines) == 2
    assert "[0] user: q1" in turn_lines[0]
    assert "[1] assistant: a1" in turn_lines[1]


def test_a_multi_line_answer_does_not_hide_the_turn_after_it(chat_dir):
    """A counted answer is many lines; the next turn must still be findable.

    Printed raw, the answer's own lines interleave with the transcript's and the
    reader cannot tell where one turn ends. The prefix goes on the first line
    and continuation lines are indented under it, so the boundary survives.
    """
    _seed(
        "u1",
        "codey",
        [
            {"role": "user", "content": "count to three"},
            {"role": "assistant", "content": "1\n2\n3"},
            {"role": "user", "content": "and now?"},
        ],
    )

    result = runner.invoke(swarm_cli.app, ["session", "dump", "codey"])

    assert result.exit_code == 0, result.stdout
    out = result.stdout
    # The third turn's prefix is on its own line, not buried in the answer body.
    assert "\n  [2] user: and now?" in out
    assert "\n    2\n    3" in out, "continuation lines are indented under the prefix"
    # Every turn prefix is present, in order.
    assert out.index("[0] user:") < out.index("[1] assistant:") < out.index("[2] user:")


def test_last_message_plain_keeps_a_multi_line_answer_intact(chat_dir):
    _seed(
        "u1",
        "codey",
        [
            {"role": "user", "content": "count to three"},
            {"role": "assistant", "content": "1\n2\n3"},
        ],
    )

    result = runner.invoke(swarm_cli.app, ["session", "last-message", "codey"])

    assert result.exit_code == 0, result.stdout
    assert "[1] assistant: 1" in result.stdout
    assert "\n    2\n    3" in result.stdout


# --- --limit, so a long transcript does not have to be printed whole --------

def test_limit_takes_the_newest_rows_not_the_oldest(chat_dir):
    _seed(
        "u1",
        "codey",
        [
            {"role": "user", "content": "q1"},
            {"role": "assistant", "content": "a1"},
            {"role": "user", "content": "q2"},
            {"role": "assistant", "content": "a2"},
        ],
    )

    payload = _json(
        runner.invoke(swarm_cli.app, ["session", "dump", "codey", "--limit", "2", "--json"])
    )

    assert [row["content"] for row in payload["messages"]] == ["q2", "a2"]
    assert payload["message_count"] == 4, "the full count stays the full count"
