"""#2195 — the canonical transcript reader through a **real child process**.

``test_session_canonical_history_2195.py`` proves the resolution, ownership and
page contract in-process. This file proves the two things only a separate process
can show:

* the CLI reaches the real database at all — ``swarm.core.swarm_cli`` never calls
  ``django.setup()``, so a reader that needed Django would fail here and only
  here, while every in-process test passed;
* the workflow **persists**: canonical rows written through
  ``ChatRepository``/``replace_db_thread`` in this process are what a *child*
  process reads back, so the answer came from the canonical store and not from an
  inherited fixture, a monkeypatched env var, or a warm cache.

The child gets this test's live database name through the documented
``DJANGO_DB_NAME`` override and a ``SWARM_CHAT_DIR`` under ``tmp_path``, so the
operator's own store and database are never touched.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
from django.contrib.auth import get_user_model


@pytest.fixture
def cli_env(tmp_path):
    """A child process pointed at **this test's** database and a temp chat store.

    The child must read the same database this process wrote, or "canonical
    persisted history" is being proved against nothing. So the live connection's
    name is handed over rather than a path invented here — pytest-django's test
    database is named per run, and a hardcoded one silently points the child at
    an empty file. ``DJANGO_DB_NAME`` is the documented override
    (``swarm.core.database_config.sqlite_name``).
    """
    from django.db import connection

    env = os.environ.copy()
    env["DJANGO_DB_NAME"] = str(connection.settings_dict["NAME"])
    env["SWARM_CHAT_DIR"] = str(tmp_path / "chats")
    env["XDG_CONFIG_HOME"] = str(tmp_path / "config")
    env["PYTHONPATH"] = str(Path(__file__).resolve().parents[2] / "src")
    return env


@pytest.fixture
def operator(db):
    return get_user_model().objects.create_superuser(
        username="canon-subprocess-op", email="op@example.invalid", password="pw"
    )


def invoke(env, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, "-m", "swarm.core.swarm_cli", "session", *args],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        env=env,
        timeout=120,
    )


def _seed(operator, conversation_id: str, turns) -> None:
    from swarm.core.chat_db import replace_db_thread

    replace_db_thread(operator, conversation_id, turns, agent_id="codey")


@pytest.mark.django_db(transaction=True)
def test_a_child_process_reads_canonical_rows_this_process_persisted(cli_env, operator):
    """The cross-process half of "reads canonical persisted history"."""
    turns = [
        {"role": "user", "content": "written by the parent process", "seq": 0},
        {"role": "assistant", "content": "and answered across a process boundary", "seq": 1},
    ]
    _seed(operator, "canon-subprocess", turns)

    result = invoke(cli_env, "last-message", "codey", "--json")
    assert result.returncode == 0, result.stdout + result.stderr
    payload = json.loads(result.stdout)
    assert payload["message"]["content"] == "and answered across a process boundary"
    assert payload["source"] == "django", (
        "the child answered from the canonical store, not from the JSON cache"
    )
    assert payload["conversation_id"] == "canon-subprocess"
    assert "\x1b" not in result.stdout, "machine mode must emit no escape codes"


@pytest.mark.django_db(transaction=True)
def test_a_child_process_pages_the_same_way_the_in_process_reader_does(cli_env, operator):
    turns = [{"role": "user", "content": f"q{index}", "seq": index} for index in range(5)]
    _seed(operator, "canon-subprocess-page", turns)

    first = invoke(cli_env, "dump", "codey", "--limit", "2", "--json")
    assert first.returncode == 0, first.stdout + first.stderr
    page = json.loads(first.stdout)
    assert [row["content"] for row in page["messages"]] == ["q3", "q4"]
    assert page["message_count"] == 5
    assert page["has_more"] is True

    second = invoke(cli_env, "dump", "codey", "--limit", "2", "--before", page["next_cursor"], "--json")
    assert second.returncode == 0, second.stdout + second.stderr
    older = json.loads(second.stdout)
    assert [row["content"] for row in older["messages"]] == ["q1", "q2"]


@pytest.mark.django_db(transaction=True)
def test_a_malformed_cursor_is_exit_two_in_a_child_process_too(cli_env, operator):
    _seed(operator, "canon-subprocess-usage", [{"role": "user", "content": "q", "seq": 0}])
    result = invoke(cli_env, "dump", "codey", "--before", "nope", "--json")
    assert result.returncode == 2, result.stdout + result.stderr
    assert result.stdout == "", "a usage error prints no document a script could parse"


@pytest.mark.django_db(transaction=True)
def test_another_accounts_conversation_is_not_readable_from_a_child_process(cli_env, operator):
    """Ownership is enforced in the process that actually touches the database."""
    stranger = get_user_model().objects.create_user(username="canon-subprocess-other", password="pw")
    from swarm.core.chat_db import replace_db_thread

    replace_db_thread(
        stranger, "canon-subprocess-theirs", [{"role": "assistant", "content": "theirs", "seq": 0}], agent_id="codey"
    )
    _seed(operator, "canon-subprocess-mine", [{"role": "assistant", "content": "mine", "seq": 0}])

    result = invoke(cli_env, "last-message", "codey", "--json")
    assert result.returncode == 0, result.stdout + result.stderr
    payload = json.loads(result.stdout)
    assert payload["message"]["content"] == "mine"
    assert payload["conversation_id"] == "canon-subprocess-mine"