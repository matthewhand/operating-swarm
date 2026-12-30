"""#601 — rail activity instants.

The rail's right slot (unread dot > time > badge, #501) defaulted to a
timestamp no row could supply for remotes and teams: the server never sent
one. ``chat_store.rail_activity_index`` is the source that actually knows —
the newest ``updated_at`` across every persisted thread for the requesting
user, keyed by store stem. Team threads persist under ``team-<id>`` (the
SPA's ``teamThreadId``); remote seats under ``remote-<id>`` (the ``:``
slugs to ``-`` in ``normalize_agent_id``).
"""

from swarm.core import chat_store


def _seed(tmp_path, agent_id: str, updated_at: str):
    """Persist a thread record carrying a known updated_at.

    save() stamps updated_at itself and has no backdate knob, so the test
    writes the record JSON through save()'s own helpers.
    """
    path = chat_store._active_path("u0", agent_id, chat_store.store_dir(base_dir=tmp_path))
    assert path is not None
    path.parent.mkdir(parents=True, exist_ok=True)
    record = chat_store.empty_record(user_key="u0", agent_id=agent_id)
    record["updated_at"] = updated_at
    record["messages"] = [
        {"role": "user", "content": f"hello {agent_id}"},
        {"role": "assistant", "content": f"hi {agent_id}"},
    ]
    chat_store._atomic_write(path, record)


def test_activity_index_reads_iso_updated_at(tmp_path):
    _seed(tmp_path, "remote-trueforge", "2026-09-18T10:00:00+00:00")
    index = chat_store.rail_activity_index(base_dir=tmp_path, user_key="u0")
    assert index["remote-trueforge"] == "2026-09-18T10:00:00+00:00"


def test_activity_index_takes_newest_across_sessions(tmp_path):
    _seed(tmp_path, "team-demo", "2026-09-18T09:00:00+00:00")
    _seed(tmp_path, "team-demo__s2", "2026-09-18T11:30:00+00:00")
    index = chat_store.rail_activity_index(base_dir=tmp_path, user_key="u0")
    assert index["team-demo"] == "2026-09-18T11:30:00+00:00"


def test_activity_index_user_key_scopes_results(tmp_path):
    _seed(tmp_path, "remote-omb", "2026-09-18T08:00:00+00:00")
    assert "remote-omb" in chat_store.rail_activity_index(base_dir=tmp_path, user_key="u0")
    assert chat_store.rail_activity_index(base_dir=tmp_path, user_key="u7") == {}


def test_activity_index_no_store_returns_empty(tmp_path):
    assert chat_store.rail_activity_index(base_dir=tmp_path, user_key="u0") == {}


def test_activity_summaries_carry_snippet_and_time(tmp_path):
    """#844: summaries add the newest human-visible message text per seat."""
    _seed(tmp_path, "remote-trueforge", "2026-09-18T10:00:00+00:00")
    sums = chat_store.rail_activity_summaries(base_dir=tmp_path, user_key="u0")
    row = sums["remote-trueforge"]
    assert row["at"] == "2026-09-18T10:00:00+00:00"
    assert "hi remote-trueforge" in row["text"]


def test_activity_summaries_skip_chrome_tail(tmp_path):
    """#844: the snippet is the newest non-chrome turn, not status chrome."""
    path = chat_store._active_path("u0", "api-seat", chat_store.store_dir(base_dir=tmp_path))
    path.parent.mkdir(parents=True, exist_ok=True)
    record = chat_store.empty_record(user_key="u0", agent_id="api-seat")
    record["updated_at"] = "2026-09-18T12:00:00+00:00"
    record["messages"] = [
        {"role": "user", "content": "real question"},
        {"role": "assistant", "content": "real answer"},
        {"role": "status", "content": "running tools…"},
    ]
    chat_store._atomic_write(path, record)
    sums = chat_store.rail_activity_summaries(base_dir=tmp_path, user_key="u0")
    assert "running tools" not in sums["api-seat"]["text"]
    assert sums["api-seat"]["text"].startswith("real")


def test_activity_summaries_cap_and_flatten_text(tmp_path):
    """#844: snippets are single-line and bounded for rail rendering."""
    path = chat_store._active_path("u0", "big", chat_store.store_dir(base_dir=tmp_path))
    path.parent.mkdir(parents=True, exist_ok=True)
    record = chat_store.empty_record(user_key="u0", agent_id="big")
    record["updated_at"] = "2026-09-18T13:00:00+00:00"
    record["messages"] = [{"role": "assistant", "content": "x" * 500 + "\n" + "y" * 500}]
    chat_store._atomic_write(path, record)
    sums = chat_store.rail_activity_summaries(base_dir=tmp_path, user_key="u0")
    text = sums["big"]["text"]
    assert "\n" not in text
    assert len(text) <= 200


def test_catalog_age_matches_the_selected_turn_and_not_a_later_save(tmp_path):
    path = chat_store._active_path("u0", "reply", chat_store.store_dir(base_dir=tmp_path))
    path.parent.mkdir(parents=True, exist_ok=True)
    record = chat_store.empty_record(user_key="u0", agent_id="reply")
    record["updated_at"] = "2026-12-29T02:00:00Z"
    record["messages"] = [
        {"role": "user", "content": "question", "ts": "2026-12-28T21:00:00Z"},
        {"role": "assistant", "content": "answer", "ts": "2026-12-28T21:01:00Z"},
        {"role": "status", "content": "rewritten", "ts": "2026-12-29T02:00:00Z"},
    ]
    chat_store._atomic_write(path, record)
    summary = chat_store.rail_activity_summaries(base_dir=tmp_path, user_key="u0")["reply"]
    assert summary["at"] == record["updated_at"]  # rank compatibility
    assert summary["event_at"] == "2026-12-28T21:01:00Z"
    payload = {}
    chat_store.stamp_rail_activity(payload, summary)
    assert payload["last_message"] == "answer"
    assert payload["last_message_at"] == "2026-12-28T21:01:00Z"


def test_old_reply_without_event_timestamp_keeps_preview_but_not_age(tmp_path):
    _seed(tmp_path, "old", "2026-12-28T21:00:00Z")
    summary = chat_store.rail_activity_summaries(base_dir=tmp_path, user_key="u0")["old"]
    payload = {}
    chat_store.stamp_rail_activity(payload, summary)
    assert payload["last_message"] == "hi old"
    assert payload["last_message_at"] == ""


def test_rail_event_time_uses_provider_then_receipt_and_refuses_insert_time():
    from types import SimpleNamespace
    from datetime import datetime, timezone
    from swarm.core.chat_db import extra_from_turn, turn_from_row
    from swarm.core.thread_load import public_message

    provider = "2026-12-28T21:00:00Z"
    receipt = "2026-12-28T21:02:00Z"
    assert chat_store._rail_turn_instant({"ts": provider, "received_at": receipt}) == provider
    assert chat_store._rail_turn_instant({"rail_time_unknown": True, "ts": provider, "received_at": receipt}) == receipt
    assert chat_store._rail_turn_instant({"rail_time_unknown": True, "ts": provider}) == ""
    assert chat_store._rail_turn_instant({"ts": "2026-12-28T21:00:00"}) == ""

    row = SimpleNamespace(sender="assistant", content="old", extra={}, timestamp=datetime.now(timezone.utc))
    restored = turn_from_row(row)
    assert restored["rail_time_unknown"] is True
    assert public_message(restored)["rail_time_unknown"] is True
    assert chat_store._rail_turn_instant(restored) == ""
    normalized = chat_store._normalize_messages([restored])[0]
    assert normalized["rail_time_unknown"] is True
    assert extra_from_turn(normalized)["rail_time_unknown"] is True

    row.extra = extra_from_turn({"ts": provider, "received_at": receipt})
    restored = turn_from_row(row)
    assert chat_store._rail_turn_instant(restored) == provider
    normalized = chat_store._normalize_messages([restored])[0]
    assert normalized["received_at"] == receipt
    assert public_message(normalized)["received_at"] == receipt
    assert chat_store._rail_turn_instant(normalized) == provider
