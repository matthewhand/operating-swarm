"""AGY picker metadata should never require transcript hydration."""

import sqlite3
from contextlib import closing
from uuid import uuid4

from swarm.core import cli_session_stores as stores


def _session(root, prompt):
    sid = str(uuid4())
    text = prompt.encode()
    assert len(text) < 125
    payload = b"\x9a\x01" + bytes([len(text) + 2, 18, len(text)]) + text
    with closing(sqlite3.connect(root / f"{sid}.db")) as db:
        db.execute(
            "CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)"
        )
        db.executemany(
            "INSERT INTO steps VALUES(?,?,?)",
            [
                (0, 15, b"private assistant output"),
                (1, 14, b"unstructured private metadata"),
                (2, 14, payload),
                (3, 14, payload.replace(b"First", b"Later")),
            ],
        )
        db.commit()
    return sid


def test_native_then_first_structured_user_only(tmp_path):
    root = tmp_path / "conversations"
    root.mkdir()
    a = _session(root, "Sensitive body")
    b = _session(root, "First  prompt\nwith spaces")
    c = _session(root, "First fallback")
    with closing(sqlite3.connect(tmp_path / "conversation_summaries.db")) as db:
        db.execute(
            "CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT)"
        )
        db.executemany(
            "INSERT INTO conversation_summaries VALUES(?,?)",
            [
                (a, " Native\n" + "x" * 500),
                (b, b),
                (str(uuid4()), "unrelated"),
            ],
        )
        db.commit()
    rows = {r["id"]: r for r in stores.list_agy_conversations(root)}
    assert rows[a]["title"] == "Native " + "x" * 113
    assert rows[b]["title"] == "First prompt with spaces"
    assert rows[c]["title"] == "First fallback"
    assert all(not r["snippet"] for r in rows.values())


def test_bounded_reads_and_activity_skips_sqlite(tmp_path, monkeypatch):
    for i in range(70):
        (tmp_path / f"{i}.db").touch()
    calls = []
    connect = sqlite3.connect

    def track(url, **kwargs):
        calls.append(url)
        assert "mode=ro" in url and kwargs["timeout"] == 0
        return connect(url, **kwargs)

    monkeypatch.setattr(sqlite3, "connect", track)
    fast = stores.list_agy_conversations(tmp_path, with_titles=False)
    assert len(fast) == 70 and not calls
    rows = stores.list_agy_conversations(tmp_path)
    assert len(calls) == 50
    assert [(r["id"], r["updated_at"]) for r in rows] == [
        (r["id"], r["updated_at"]) for r in fast
    ]
    assert all(not r["title"] for r in rows)


def test_linked_or_corrupt_store_never_borrows_content(tmp_path):
    root = tmp_path / "conversations"
    root.mkdir()
    sid = _session(tmp_path, "Another user's content")
    (root / f"{sid}.db").symlink_to(tmp_path / f"{sid}.db")
    (root / "broken.db").write_bytes(b"not sqlite")
    (tmp_path / "conversation_summaries.db").write_bytes(b"invalid")
    rows = stores.list_agy_conversations(root)
    assert any(r["id"] == "broken" for r in rows)
    assert all(not r["title"] for r in rows)


def test_oversize_and_non_user_content_is_not_a_title(tmp_path):
    sid = _session(tmp_path, "Never surface this assistant message")
    with closing(sqlite3.connect(tmp_path / f"{sid}.db")) as db:
        db.execute("UPDATE steps SET step_type = 15")
        db.execute("INSERT INTO steps VALUES (4, 14, zeroblob(65537))")
        db.execute("INSERT INTO steps VALUES (5, 14, ?)", (b"private data " * 10,))
        db.commit()
    assert stores.list_agy_conversations(tmp_path)[0]["title"] == ""


def test_picker_redacts_credential_shapes_from_native_titles_and_fallback_prompts(tmp_path):
    root = tmp_path / "conversations"
    root.mkdir()
    native = _session(root, "First fallback")
    fallback = _session(root, "Inspect token=synthetic-secret-value")
    with closing(sqlite3.connect(tmp_path / "conversation_summaries.db")) as db:
        db.execute("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT)")
        db.execute("INSERT INTO conversation_summaries VALUES(?,?)", (native, "Connect with Bearer synthetic-secret-value"))
        db.commit()
    rows = {row["id"]: row["title"] for row in stores.list_agy_conversations(root)}
    assert rows[native] == "Connect with [redacted]"
    assert rows[fallback] == "Inspect [redacted]"
