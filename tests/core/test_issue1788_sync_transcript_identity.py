"""#1788 — ``sync_transcript`` must match turns by identity, not by position.

``chat_repository.sync_transcript`` paired the caller's list with the stored
``ChatMessage`` rows by array index (``existing[index]``). Position is not an
identity: any list that is shifted relative to the database — culled from the
front, filtered, prepended, or a socket snapshot taken before a concurrent
append — points index 0 at the wrong row, and because the content then differed
the "in-place update" rewrote a real historical message with an unrelated turn.
Irreversible, and reachable from ordinary input.

The fix matches on the per-turn identity the codebase already stamps (``seq``),
with ``(ts, sender)`` and then ``(sender, content)`` as progressively weaker
proofs, and appends anything it cannot identify. Every test below is a
misalignment shape: the assertion is always that the *stored* rows a real user
already had are still there, byte for byte.
"""

from __future__ import annotations

import pytest
from django.contrib.auth import get_user_model

from swarm.core import chat_store
from swarm.core.chat_repository import append_message, clear_thread, sync_transcript
from swarm.models import ChatMessage

AGENT = "codey"


@pytest.fixture
def user(db):
    return get_user_model().objects.create_user(username="sync-op", password="pw")


@pytest.fixture(autouse=True)
def _isolate_chat_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chats"))


def _rows(cid: str) -> list[tuple[str, str]]:
    """Every stored turn as ``(sender, content)``, in read-back order."""
    return [
        (row.sender, row.content)
        for row in ChatMessage.objects.filter(conversation__conversation_id=cid).order_by(
            "timestamp", "id"
        )
    ]


def _ts(n: int) -> str:
    return f"2026-01-01T00:00:{n:02d}Z"


def _seed(user, cid: str) -> None:
    """Three turns with the stamps a real transcript carries."""
    for index, (role, text) in enumerate(
        [("user", "q1"), ("assistant", "a1"), ("user", "q2")]
    ):
        append_message(
            user,
            AGENT,
            cid,
            {"role": role, "content": text, "ts": _ts(index), "seq": index},
        )


# --------------------------------------------------------------------------- #
# The issue's own shapes
# --------------------------------------------------------------------------- #


@pytest.mark.django_db
def test_a_filtered_list_does_not_overwrite_the_row_it_skipped(user):
    """Index 1 pointed at ``a1`` while the turn was really ``q2``.

    That is the corruption: ``a1`` was rewritten to say ``q2`` and the reply
    the model gave was gone.
    """
    cid = chat_store.conversation_id_for(user, AGENT)
    _seed(user, cid)
    assert _rows(cid) == [("user", "q1"), ("assistant", "a1"), ("user", "q2")]

    sync_transcript(
        user,
        cid,
        [
            {"role": "user", "content": "q1", "ts": _ts(0), "seq": 0},
            {"role": "user", "content": "q2", "ts": _ts(2), "seq": 2},
        ],
        agent_id=AGENT,
    )

    assert _rows(cid) == [("user", "q1"), ("assistant", "a1"), ("user", "q2")], (
        "a filtered list rewrote a historical row it never mentioned"
    )


@pytest.mark.django_db
def test_a_culled_front_does_not_shift_every_row_forward(user):
    """A culled window: the caller's list starts at what was index 1."""
    cid = chat_store.conversation_id_for(user, AGENT)
    _seed(user, cid)

    sync_transcript(
        user,
        cid,
        [
            {"role": "assistant", "content": "a1", "ts": _ts(1), "seq": 1},
            {"role": "user", "content": "q2", "ts": _ts(2), "seq": 2},
            {"role": "assistant", "content": "a2", "ts": _ts(3), "seq": 3},
        ],
        agent_id=AGENT,
    )

    assert _rows(cid) == [
        ("user", "q1"),
        ("assistant", "a1"),
        ("user", "q2"),
        ("assistant", "a2"),
    ]


@pytest.mark.django_db
def test_a_prepended_turn_does_not_overwrite_index_zero(user):
    """A summary injected at the head: index 0 would have eaten ``q1``.

    The assertion is the whole ordered row list, not "these three survive".
    Index matching turns ``[q1, a1, q2]`` into ``[summary, q1, a1]`` with
    ``q2`` re-inserted, and a membership check cannot see that the rows
    underneath moved.
    """
    cid = chat_store.conversation_id_for(user, AGENT)
    _seed(user, cid)
    seeded = dict(
        ChatMessage.objects.filter(conversation__conversation_id=cid).values_list(
            "content", "id"
        )
    )
    q1_id = seeded["q1"]
    a1_id = seeded["a1"]
    q2_id = seeded["q2"]

    sync_transcript(
        user,
        cid,
        [
            # A compaction summary: prepended to the list, and it carries no
            # ``ts`` of its own, so it must be stored as a new turn rather than
            # matched onto whatever happens to sit at index 0.
            {"role": "system", "content": "summary of earlier turns", "seq": 0},
            {"role": "user", "content": "q1", "ts": _ts(0), "seq": 1},
            {"role": "assistant", "content": "a1", "ts": _ts(1), "seq": 2},
            {"role": "user", "content": "q2", "ts": _ts(2), "seq": 3},
        ],
        agent_id=AGENT,
    )

    assert _rows(cid) == [
        ("user", "q1"),
        ("assistant", "a1"),
        ("user", "q2"),
        ("system", "summary of earlier turns"),
    ]
    # Ordering alone cannot see this one, because the overwritten rows were
    # re-stamped and happen to land back in transcript order. What matters is
    # that each *row* still holds the message it was created for.
    kept = dict(
        ChatMessage.objects.filter(conversation__conversation_id=cid).values_list(
            "id", "content"
        )
    )
    assert kept[q1_id] == "q1"
    assert kept[a1_id] == "a1"
    assert kept[q2_id] == "q2"


@pytest.mark.django_db
def test_a_stale_socket_snapshot_cannot_rewrite_a_concurrent_writers_row(user):
    """Two tabs: the socket hydrated, the other tab appended, then it saves.

    ``seq`` is allocated from the writer's own in-memory list
    (``transcript_roles.next_seq`` is ``max + 1``), so the behind writer hands
    out a ``seq`` that already belongs to the other tab's row. Matching on that
    counter alone would overwrite the other tab's turn; the match is therefore
    only believed when the turn's own ``sender`` / ``ts`` do not disagree.
    """
    cid = chat_store.conversation_id_for(user, AGENT)
    append_message(
        user, AGENT, cid, {"role": "user", "content": "socket turn", "ts": _ts(0), "seq": 0}
    )
    # The socket's snapshot: it hydrated when only ``socket turn`` existed.
    snapshot = [{"role": "user", "content": "socket turn", "ts": _ts(0), "seq": 0}]
    # Another writer appends, taking seq 1.
    append_message(
        user, AGENT, cid, {"role": "user", "content": "other tab", "ts": _ts(1), "seq": 1}
    )
    # …and the behind socket now appends too, and lands on seq 1 as well.
    snapshot.append({"role": "assistant", "content": "my reply", "ts": _ts(2), "seq": 1})

    sync_transcript(user, cid, snapshot, agent_id=AGENT)

    rows = _rows(cid)
    assert ("user", "other tab") in rows, "the behind writer overwrote a concurrent row"
    assert ("assistant", "my reply") in rows, "the behind writer's own turn was lost"
    assert rows.count(("user", "other tab")) == 1


@pytest.mark.django_db
def test_a_stale_seq_never_gets_written_too(user):
    """A duplicated ``seq`` makes the read-back ordering ambiguous.

    ``load_db_thread`` sorts by ``seq`` when every turn has one, so two rows
    sharing a ``seq`` is a corrupt transcript. The inserted row therefore does
    not copy a ``seq`` that is already taken.
    """
    from swarm.core.chat_db import load_db_thread

    cid = chat_store.conversation_id_for(user, AGENT)
    append_message(user, AGENT, cid, {"role": "user", "content": "mine", "ts": _ts(0), "seq": 7})
    sync_transcript(
        user,
        cid,
        [{"role": "assistant", "content": "stale", "ts": _ts(1), "seq": 7}],
        agent_id=AGENT,
    )
    seqs = [
        row.extra.get("seq")
        for row in ChatMessage.objects.filter(conversation__conversation_id=cid)
    ]
    assert len([s for s in seqs if s is not None]) == len(set(s for s in seqs if s is not None))
    turns, _events = load_db_thread(user, cid)
    assert [t["content"] for t in turns] == ["mine", "stale"]


# --------------------------------------------------------------------------- #
# Unstamped rows / turns: the weaker tiers, and what they may write
# --------------------------------------------------------------------------- #


@pytest.mark.django_db
def test_legacy_rows_without_seq_match_on_their_timestamp(user):
    """Rows written before ``seq`` was stamped still take an in-place edit."""
    cid = chat_store.conversation_id_for(user, AGENT)
    append_message(user, AGENT, cid, {"role": "user", "content": "q1", "ts": _ts(0)})
    append_message(user, AGENT, cid, {"role": "assistant", "content": "a1", "ts": _ts(1)})
    row_id = ChatMessage.objects.get(conversation__conversation_id=cid, content="a1").id

    sync_transcript(
        user,
        cid,
        [
            {"role": "user", "content": "q1", "ts": _ts(0)},
            {"role": "assistant", "content": "a1 edited", "ts": _ts(1), "edited": True},
        ],
        agent_id=AGENT,
    )

    rows = list(ChatMessage.objects.filter(conversation__conversation_id=cid).order_by("id"))
    assert [r.content for r in rows] == ["q1", "a1 edited"]
    assert rows[1].id == row_id, "the edit replaced the row instead of updating it"
    assert rows[1].extra.get("edited") is True


@pytest.mark.django_db
def test_an_unidentifiable_turn_is_appended_not_guessed(user):
    """No ``seq``, no ``ts``, and no text twin: there is nothing to match on.

    Guessing by position is exactly the bug, so the turn is inserted. That is
    the only direction that cannot lose history.
    """
    cid = chat_store.conversation_id_for(user, AGENT)
    _seed(user, cid)

    sync_transcript(
        user,
        cid,
        [{"role": "user", "content": "brand new"}],
        agent_id=AGENT,
    )

    assert _rows(cid) == [
        ("user", "q1"),
        ("assistant", "a1"),
        ("user", "q2"),
        ("user", "brand new"),
    ]


@pytest.mark.django_db
def test_a_text_twin_match_never_rewrites_text(user):
    """The ``(sender, content)`` tier cannot change what a message says.

    That is what makes it safe on a seq-less snapshot: the match *asserts* the
    two already agree, so the write can only carry ``extra`` across.
    """
    cid = chat_store.conversation_id_for(user, AGENT)
    _seed(user, cid)
    # A culled, unstamped window: the only thing that ties "a1" to its row is
    # that the text matches.
    sync_transcript(user, cid, [{"role": "assistant", "content": "a1"}], agent_id=AGENT)

    assert _rows(cid) == [("user", "q1"), ("assistant", "a1"), ("user", "q2")], (
        "an unstamped match overwrote a row's text"
    )


@pytest.mark.django_db
def test_a_seq_less_stale_snapshot_does_not_duplicate_the_thread(user):
    """The pre-#1440 socket shape: a snapshot with no ``seq`` and no ``ts``.

    It must not append copies of turns the database already has.
    """
    cid = chat_store.conversation_id_for(user, AGENT)
    _append_texts(user, cid, ["one", "two", "three"])

    snapshot = [{"role": "user", "content": "one"}, {"role": "user", "content": "two"}]
    sync_transcript(user, cid, snapshot, agent_id=AGENT)

    assert _rows(cid) == [
        ("user", "one"),
        ("user", "two"),
        ("user", "three"),
    ], "a stale seq-less snapshot duplicated or truncated the thread"


def _append_texts(user, cid: str, texts: list[str]) -> None:
    for text in texts:
        append_message(user, AGENT, cid, {"role": "user", "content": text})


@pytest.mark.django_db
def test_repeated_identical_text_still_gets_one_row_per_turn(user):
    """A user really can send "ok" twice; the text tier must not merge them."""
    cid = chat_store.conversation_id_for(user, AGENT)
    for index in range(2):
        append_message(user, AGENT, cid, {"role": "user", "content": "ok", "ts": _ts(index)})
    append_message(user, AGENT, cid, {"role": "assistant", "content": "sure", "ts": _ts(2)})
    assert _rows(cid).count(("user", "ok")) == 2

    # Re-save the same three turns, unstamped (the seq-less caller shape).
    sync_transcript(
        user,
        cid,
        [
            {"role": "user", "content": "ok"},
            {"role": "assistant", "content": "sure"},
            {"role": "user", "content": "ok"},
        ],
        agent_id=AGENT,
    )

    assert _rows(cid) == [
        ("user", "ok"),
        ("user", "ok"),
        ("assistant", "sure"),
    ], "identical turns were merged or duplicated"


# --------------------------------------------------------------------------- #
# The behaviour that must not regress
# --------------------------------------------------------------------------- #


@pytest.mark.django_db
def test_an_in_place_edit_still_updates_and_keeps_the_primary_key(user):
    cid = chat_store.conversation_id_for(user, AGENT)
    _seed(user, cid)
    before = list(
        ChatMessage.objects.filter(conversation__conversation_id=cid).order_by("id")
    )
    ids = [r.id for r in before]

    inserted = sync_transcript(
        user,
        cid,
        [
            {"role": "user", "content": "q1", "ts": _ts(0), "seq": 0},
            {"role": "assistant", "content": "a1 REVISED", "ts": _ts(1), "seq": 1, "edited": True},
            {"role": "user", "content": "q2", "ts": _ts(2), "seq": 2},
        ],
        agent_id=AGENT,
    )

    assert inserted == 0
    rows = list(ChatMessage.objects.filter(conversation__conversation_id=cid).order_by("id"))
    assert [r.id for r in rows] == ids, "an edit moved a row's primary key"
    assert [r.content for r in rows] == ["q1", "a1 REVISED", "q2"]
    assert rows[1].extra.get("edited") is True


@pytest.mark.django_db
def test_a_re_save_of_the_same_transcript_writes_nothing(user):
    """The disconnect re-save: idempotent, and cheap."""
    from django.db import connection
    from django.test.utils import CaptureQueriesContext

    cid = chat_store.conversation_id_for(user, AGENT)
    turns = [
        {"role": "user", "content": "q1", "ts": _ts(0), "seq": 0},
        {"role": "assistant", "content": "a1", "ts": _ts(1), "seq": 1},
    ]
    assert sync_transcript(user, cid, turns, agent_id=AGENT) == 2

    with CaptureQueriesContext(connection) as ctx:
        assert sync_transcript(user, cid, turns, agent_id=AGENT) == 0
    writes = [
        q["sql"]
        for q in ctx.captured_queries
        if "SWARM_CHATMESSAGE" in q["sql"].upper()
        and q["sql"].strip().upper().startswith(("INSERT", "UPDATE", "DELETE"))
    ]
    assert writes == [], f"an unchanged re-save wrote to the database: {writes}"


@pytest.mark.django_db
def test_clear_thread_still_deletes_every_row(user):
    """``truncate`` is the one gate on deletion, and it must keep working."""
    cid = chat_store.conversation_id_for(user, AGENT)
    _seed(user, cid)
    assert len(_rows(cid)) == 3

    clear_thread(user, cid, agent_id=AGENT)
    assert _rows(cid) == []
    record = chat_store.load(chat_store.user_key_for(user), AGENT, conversation_id=cid)
    assert (record or {}).get("messages") == []


@pytest.mark.django_db
def test_truncate_deletes_the_rows_the_list_did_not_claim(user):
    """Identity, not a tail index, decides what ``truncate`` removes."""
    cid = chat_store.conversation_id_for(user, AGENT)
    _seed(user, cid)

    sync_transcript(
        user,
        cid,
        [{"role": "user", "content": "q2", "ts": _ts(2), "seq": 2}],
        agent_id=AGENT,
        truncate=True,
    )

    assert _rows(cid) == [("user", "q2")], "truncate kept a row it should have dropped"


@pytest.mark.django_db
def test_a_purged_or_trashed_thread_is_untouched(user):
    from swarm.core.chat_repository import archive_agent

    cid = chat_store.conversation_id_for(user, AGENT)
    _seed(user, cid)
    assert archive_agent(user, AGENT) is True

    assert sync_transcript(user, cid, [{"role": "user", "content": "ghost"}], agent_id=AGENT) == 0
    assert _rows(cid) == [("user", "q1"), ("assistant", "a1"), ("user", "q2")]
