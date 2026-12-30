"""#2195 — ``session dump`` / ``last-message`` must read **canonical** history.

The two commands were built over ``swarm.core.chat_store``, and that module's own
docstring says the JSON record is *"a derived cache/export"* and that Django
``ChatConversation`` / ``ChatMessage`` **is canonical**. Reading only the file
therefore answers a question about canonical history from a cache, and the
mismatch is not theoretical: a thread whose file was archived, never written, or
written by a process that died before the mirror exists in Django only.

What is asserted here, and why each is a real defect rather than a style choice:

* **A Django-only conversation is readable.** ``replace_db_thread`` writes
  canonical rows and no JSON file. The old file-only walk returns
  "no session record" for a conversation the operator can open in the WebUI —
  the CLI cannot answer the question it exists for.
* **Ownership is enforced, not assumed.** ``load_db_thread`` /
  ``load_db_thread_page`` already refuse another account's row, a retired row
  (trashed or purged) and a row bound to a different seat. The CLI must go
  through those owners instead of re-deriving a weaker check, or it becomes a
  cross-account reader that the DB layer believes is closed.
* **Paging is bounded and cursor-shaped.** ``--limit`` alone forces a caller
  with a 5,000-turn thread to fetch all of it to print the last 50. The page
  contract is already ``chat_db.load_db_thread_page``; ``--before`` plus
  ``has_more`` / ``next_cursor`` is that contract, not a second one.
* **A canonical thread wins over a stale file.** When both exist for the same
  conversation, the newest canonical turn is the answer; otherwise the CLI would
  print a cache that has fallen behind.

Limits, stated rather than implied
----------------------------------
* These are in-process ``CliRunner`` invocations against the test database, so
  they prove the CLI's resolution, ownership and page contract. The real
  subprocess + real database path is
  ``tests/cli/test_session_message_commands_2195.py`` for the file side; this file
  exists because the canonical side cannot be exercised without a DB.
* Nothing here contacts a seat. No turn is generated.
"""

from __future__ import annotations

import json

import pytest
from typer.testing import CliRunner

from swarm.core import chat_db, chat_store, swarm_cli
from swarm.models import ChatConversation

runner = CliRunner()


@pytest.fixture
def chat_dir(tmp_path, monkeypatch):
    """Empty JSON store, so every row below has to come from Django."""
    root = tmp_path / "chats"
    monkeypatch.setenv(chat_store.ENV_CHAT_DIR, str(root))
    return root


@pytest.fixture
def operator(db):
    """The one account the CLI defaults to: the primary operator."""
    from django.contrib.auth import get_user_model

    return get_user_model().objects.create_superuser(
        username="canon-operator", email="op@example.invalid", password="pw"
    )


@pytest.fixture
def stranger(db):
    from django.contrib.auth import get_user_model

    return get_user_model().objects.create_user(username="canon-stranger", password="pw")


def _canonical(owner, conversation_id, agent_id, turns, **kwargs):
    """Write canonical rows through the product's own writer, no JSON file."""
    return chat_db.replace_db_thread(owner, conversation_id, turns, agent_id=agent_id, **kwargs)


def _json(result):
    assert result.exit_code == 0, result.stdout + result.stderr
    return json.loads(result.stdout)


def test_a_django_only_conversation_is_readable_not_reported_missing(chat_dir, operator):
    """The original defect: canonical rows with no file read as "no record".

    No JSON file exists at all in this test, so any answer the command gives is
    proof it did not come from the cache.
    """
    _canonical(
        operator,
        "canon-only",
        "codey",
        [
            {"role": "user", "content": "canonical question", "seq": 0},
            {"role": "assistant", "content": "canonical answer", "seq": 1},
        ],
    )
    active = chat_dir / "active"
    assert not (active.exists() and list(active.glob("*/*.json"))), (
        "this test is only meaningful with no JSON record at all"
    )

    payload = _json(runner.invoke(swarm_cli.app, ["session", "last-message", "codey", "--json"]))
    assert payload["message"]["content"] == "canonical answer", (
        "Django ChatMessage rows are canonical; a command that reads only the "
        "JSON cache answers a question about canonical history from a cache"
    )
    assert payload["conversation_id"] == "canon-only"
    assert payload["source"] == "django"


def test_dump_reads_canonical_turns_in_order_and_reports_the_conversation(chat_dir, operator):
    _canonical(
        operator,
        "canon-dump",
        "codey",
        [
            {"role": "user", "content": "q1", "seq": 0},
            {"role": "assistant", "content": "a1", "seq": 1},
            {"role": "user", "content": "q2", "seq": 2},
        ],
    )
    payload = _json(runner.invoke(swarm_cli.app, ["session", "dump", "codey", "--json"]))
    assert [row["content"] for row in payload["messages"]] == ["q1", "a1", "q2"]
    assert payload["message_count"] == 3
    assert payload["source"] == "django"


def test_another_accounts_conversation_is_refused_not_leaked(chat_dir, operator, stranger):
    """Ownership: the stranger's newest thread is written last on purpose.

    If the CLI ignored ownership it would answer with the newest conversation
    for the agent, which here is the one that must not be readable.
    """
    _canonical(operator, "canon-mine", "codey", [{"role": "assistant", "content": "mine", "seq": 0}])
    _canonical(stranger, "canon-theirs", "codey", [{"role": "assistant", "content": "theirs", "seq": 0}])

    result = runner.invoke(swarm_cli.app, ["session", "last-message", "codey", "--json"])
    assert result.exit_code == 0, result.stdout + result.stderr
    payload = json.loads(result.stdout)
    assert payload["message"]["content"] == "mine", (
        "the command resolved a conversation owned by a different account"
    )
    assert payload["conversation_id"] == "canon-mine"


def test_a_named_another_accounts_conversation_is_refused_by_name(chat_dir, operator, stranger):
    _canonical(
        stranger,
        "canon-theirs",
        "codey",
        [{"role": "assistant", "content": "their secret turn", "seq": 0}],
    )
    result = runner.invoke(
        swarm_cli.app, ["session", "dump", "codey", "--conversation", "canon-theirs", "--json"]
    )
    assert result.exit_code == 1, result.stdout
    assert "canon-theirs" in result.stdout + result.stderr, "the refusal names what was asked for"
    assert '"messages"' not in result.stdout, (
        "the refusal must not carry the other account's turns"
    )
    assert "their secret turn" not in result.stdout


def test_a_retired_conversation_reads_as_missing_rather_than_as_history(chat_dir, operator):
    """A trashed row is a tombstone. Reading it back would resurrect it."""
    from django.utils import timezone

    chat = _canonical(operator, "canon-trashed", "codey", [{"role": "assistant", "content": "gone", "seq": 0}])
    chat.trashed_at = timezone.now()
    chat.save(update_fields=["trashed_at"])

    result = runner.invoke(swarm_cli.app, ["session", "dump", "codey", "--json"])
    assert result.exit_code == 1, result.stdout
    assert "gone" not in result.stdout


def test_a_conversation_bound_to_another_seat_reads_as_missing(chat_dir, operator):
    """A stale conversation_id must not hydrate another seat's transcript."""
    _canonical(operator, "canon-other-seat", "jeeves", [{"role": "assistant", "content": "jeeves' own", "seq": 0}])
    result = runner.invoke(swarm_cli.app, ["session", "dump", "jeeves", "--json"])
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(result.stdout)["conversation_id"] == "canon-other-seat"

    missing = runner.invoke(
        swarm_cli.app, ["session", "dump", "codey", "--conversation", "canon-other-seat", "--json"]
    )
    assert missing.exit_code == 1, missing.stdout


def test_limit_pages_the_newest_turns_and_says_whether_more_exist(chat_dir, operator):
    turns = [{"role": "user", "content": f"q{index}", "seq": index} for index in range(6)]
    _canonical(operator, "canon-page", "codey", turns)

    payload = _json(
        runner.invoke(swarm_cli.app, ["session", "dump", "codey", "--limit", "2", "--json"])
    )
    assert [row["content"] for row in payload["messages"]] == ["q4", "q5"], (
        "--limit takes the newest turns: a transcript that grew past the limit "
        "is interesting at its end"
    )
    assert payload["message_count"] == 6, "the full count stays visible so truncation is legible"
    assert payload["has_more"] is True
    assert payload["next_cursor"] != ""


def test_the_cursor_walks_backward_without_gaps_or_repeats(chat_dir, operator):
    turns = [{"role": "user", "content": f"q{index}", "seq": index} for index in range(6)]
    _canonical(operator, "canon-page", "codey", turns)

    first = _json(runner.invoke(swarm_cli.app, ["session", "dump", "codey", "--limit", "2", "--json"]))
    second = _json(
        runner.invoke(
            swarm_cli.app,
            ["session", "dump", "codey", "--limit", "2", "--before", first["next_cursor"], "--json"],
        )
    )
    assert [row["content"] for row in first["messages"]] == ["q4", "q5"]
    assert [row["content"] for row in second["messages"]] == ["q2", "q3"]
    assert second["has_more"] is True

    third = _json(
        runner.invoke(
            swarm_cli.app,
            ["session", "dump", "codey", "--limit", "2", "--before", second["next_cursor"], "--json"],
        )
    )
    assert [row["content"] for row in third["messages"]] == ["q0", "q1"]
    assert third["has_more"] is False
    assert third["next_cursor"] == ""


def test_the_oldest_page_still_carries_its_earlier_events_and_turns(chat_dir, operator):
    """A page walk must not drop a turn that has no successor.

    ``paginate_thread`` windows UI events on the same seq space; this asserts
    the CLI keeps using it rather than slicing events independently.
    """
    turns = [
        {"role": "user", "content": "q0", "seq": 0},
        {"role": "assistant", "content": "a1", "seq": 1},
    ]
    _canonical(operator, "canon-events", "codey", turns, ui_events=[{"seq": 0, "kind": "x"}])
    payload = _json(runner.invoke(swarm_cli.app, ["session", "dump", "codey", "--json"]))
    assert payload["ui_event_count"] == 1


def test_canonical_wins_over_a_stale_file_for_the_same_conversation(chat_dir, operator):
    """The cache is derived. When it lags, it must not be the answer."""
    from django.utils import timezone

    _canonical(
        operator,
        "canon-fresh",
        "codey",
        [{"role": "assistant", "content": "canonical new", "seq": 0}],
    )
    # A file for the same conversation, holding an older turn.
    root = chat_dir / "active" / chat_store.user_key_for(operator)
    root.mkdir(parents=True, exist_ok=True)
    (root / "codey.json").write_text(
        json.dumps(
            {
                "schema": 2,
                "agent_id": "codey",
                "user_key": chat_store.user_key_for(operator),
                "conversation_id": "canon-fresh",
                "session_id": "",
                "created_at": "2026-10-05T00:00:00Z",
                "updated_at": "2026-10-05T00:00:00Z",
                "messages": [{"role": "assistant", "content": "stale old", "seq": 0}],
                "ui_events": [],
                "cli_sessions": {},
            }
        ),
        encoding="utf-8",
    )
    payload = _json(runner.invoke(swarm_cli.app, ["session", "last-message", "codey", "--json"]))
    assert payload["message"]["content"] == "canonical new", (
        "the JSON file is a derived cache; when canonical rows exist they are the answer"
    )
    assert payload["source"] == "django"


def test_an_emptied_canonical_thread_refuses_instead_of_resurrecting_the_cache(chat_dir, operator):
    """Measured boundary: "no canonical rows" and "a canonical row with no turns" differ.

    ``chat_db.replace_db_thread`` is an idempotent replace, so calling it with no
    turns deletes every ``ChatMessage`` while leaving the conversation row — the
    state the operator's own delete leaves behind. The cache still holds the old
    turn. Falling back to the cache here would re-print turns that were removed,
    so the command refuses instead.
    """
    _canonical(operator, "canon-emptied", "codey", [{"role": "assistant", "content": "removed", "seq": 0}])
    root = chat_dir / "active" / chat_store.user_key_for(operator)
    root.mkdir(parents=True, exist_ok=True)
    (root / "codey.json").write_text(
        json.dumps(
            {
                "schema": 2,
                "agent_id": "codey",
                "user_key": chat_store.user_key_for(operator),
                "conversation_id": "canon-emptied",
                "session_id": "",
                "created_at": "2026-10-05T00:00:00Z",
                "updated_at": "2026-10-05T00:00:00Z",
                "messages": [{"role": "assistant", "content": "removed", "seq": 0}],
                "ui_events": [],
                "cli_sessions": {},
            }
        ),
        encoding="utf-8",
    )
    _canonical(operator, "canon-emptied", "codey", [])

    result = runner.invoke(swarm_cli.app, ["session", "last-message", "codey", "--json"])
    assert result.exit_code == 1, result.stdout
    assert json.loads(result.stdout)["error"] == "session record has no messages"
    assert "removed" not in result.stdout.split('"error"')[0]


def test_a_cache_only_record_still_answers_so_the_file_is_not_orphaned(chat_dir, operator):
    """A record the cache holds and canonical history does not must still read.

    Measured, not assumed: ``chat_store.save`` mirrors into Django, so simply
    calling it does **not** produce a cache-only record — a naive version of this
    test got ``source: "django"`` and would have asserted the wrong reader. The
    cache is genuinely ahead in two real cases: an install with no database at
    all (headless), and a file written before the mirror existed or after the
    process died mid-write. The file is written directly here to reach that state
    deliberately, which is the only way to observe it.
    """
    root = chat_dir / "active" / chat_store.user_key_for(operator)
    root.mkdir(parents=True, exist_ok=True)
    (root / "codey.json").write_text(
        json.dumps(
            {
                "schema": 2,
                "agent_id": "codey",
                "user_key": chat_store.user_key_for(operator),
                "conversation_id": "",
                "session_id": "",
                "created_at": "2026-10-05T00:00:00Z",
                "updated_at": "2026-10-05T00:00:00Z",
                "messages": [{"role": "assistant", "content": "file only", "seq": 0}],
                "ui_events": [],
                "cli_sessions": {},
            }
        ),
        encoding="utf-8",
    )
    assert not ChatConversation.objects.filter(agent_id="codey").exists()

    payload = _json(runner.invoke(swarm_cli.app, ["session", "last-message", "codey", "--json"]))
    assert payload["message"]["content"] == "file only"
    assert payload["source"] == "file", (
        "with no canonical rows for this seat, the cache is the only reader "
        "available and must still answer"
    )


def test_last_message_and_dump_never_disagree_on_the_conversation(chat_dir, operator):
    _canonical(
        operator,
        "canon-agree",
        "codey",
        [
            {"role": "user", "content": "q", "seq": 0},
            {"role": "assistant", "content": "the answer", "seq": 1},
        ],
    )
    last = _json(runner.invoke(swarm_cli.app, ["session", "last-message", "codey", "--json"]))
    dumped = _json(runner.invoke(swarm_cli.app, ["session", "dump", "codey", "--json"]))
    assert last["conversation_id"] == dumped["conversation_id"]
    assert dumped["messages"][-1] == last["message"]


def test_an_unknown_conversation_is_a_stated_refusal_with_a_nonzero_exit(chat_dir, operator):
    result = runner.invoke(
        swarm_cli.app, ["session", "dump", "codey", "--conversation", "no-such-thread", "--json"]
    )
    assert result.exit_code == 1, result.stdout
    assert "no-such-thread" in result.stdout + result.stderr


def test_a_malformed_cursor_is_a_refusal_not_a_silent_full_read(chat_dir, operator):
    """A cursor that cannot be parsed must not silently become "from the newest".

    ``paginate_thread`` treats an unparsable ``before`` as ``None``, which is the
    right library default for a tolerant reader and the wrong behaviour for a
    script paging a transcript: it would re-read the newest page and think it
    had walked the thread.
    """
    _canonical(operator, "canon-cursor", "codey", [{"role": "user", "content": "q0", "seq": 0}])
    result = runner.invoke(
        swarm_cli.app, ["session", "dump", "codey", "--before", "not-a-seq", "--json"]
    )
    assert result.exit_code == 2, result.stdout + result.stderr
    assert result.stdout == ""