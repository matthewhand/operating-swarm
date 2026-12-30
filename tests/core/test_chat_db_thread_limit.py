"""``GET /chat/thread/`` bounds the ``ChatMessage`` read in SQL, not in Python.

``?limit=50`` was honoured, but only after every row for the conversation had
been fetched, projected through ``turn_from_row``, and sliced. The page
contract — ``limit``, ``before``, ``has_more``, ``next_cursor`` — already
existed and already worked; the bound simply was not pushed down to the query,
so the pagination was a rounding step on a cost already paid.

What these tests pin:

* the read that fetches ``ChatMessage`` rows carries a ``LIMIT`` and the rows
  it materialises are bounded (not just the returned list);
* the page is the *newest* window, in ascending order;
* ``has_more`` and the cursor are right at the page-size boundary, including
  when the row count is not a multiple of the page;
* walking every page equals the unbounded read, element for element — no gaps,
  no duplicates, for row counts that are not multiples of the page size;
* a conversation whose rows are not all ``seq``-stamped, or whose ``seq``
  values are not unique, falls back to the unbounded read rather than paging
  on a key that would skip or repeat turns;
* every caller that passes no limit still gets the whole transcript.
"""

from __future__ import annotations

import json
import re
from datetime import datetime, timedelta, timezone

import pytest
from django.contrib.auth import get_user_model
from django.test import Client
from django.test.utils import CaptureQueriesContext
from django.db import connection

from swarm.core.chat_db import (
    THREAD_PAGE_LIMIT_MAX,
    load_db_thread,
    load_db_thread_page,
)
from swarm.core.thread_load import load_thread
from swarm.models import ChatConversation, ChatMessage

BIG = 3_000


@pytest.fixture
def user(db):
    return get_user_model().objects.create_user(username="limit-op", password="pw")


@pytest.fixture
def client(user):
    http = Client()
    assert http.login(username="limit-op", password="pw")
    return http


def _seed(user, count, *, agent="codey", stamped=True, seq_offset=0, agent_id=None):
    """A conversation with ``count`` turns, ``seq`` stamped in insert order.

    ``stamped=False`` leaves some rows without a ``seq`` — the shape a
    conversation that predates ``seq`` has, and the one the ordering in
    :func:`chat_db.load_db_thread` treats specially.
    """
    cid = f"agt-{agent}-{count}-{stamped}-{seq_offset}"
    chat = ChatConversation.objects.create(
        conversation_id=cid, student=user, agent_id=agent_id or ""
    )
    base = datetime(2026, 1, 1, tzinfo=timezone.utc)
    rows = []
    for index in range(count):
        extra = {}
        if stamped or index % 2 == 0:
            extra["seq"] = seq_offset + index
        rows.append(
            ChatMessage(
                conversation=chat,
                sender="user" if index % 2 == 0 else "assistant",
                content=f"m{index:05d}",
                timestamp=base + timedelta(seconds=index),
                extra=extra,
            )
        )
    ChatMessage.objects.bulk_create(rows)
    return chat, cid



def _message_sql(captured) -> list[str]:
    return [
        entry["sql"]
        for entry in captured.captured_queries
        if "swarm_chatmessage" in entry["sql"].lower()
    ]


# --- the bound --------------------------------------------------------------


@pytest.mark.django_db
def test_bounded_read_puts_a_limit_in_the_query(user):
    """The pinning assertion: LIMIT in the SQL *and* fewer rows materialised.

    Both halves matter. A ``LIMIT`` that does not reduce rows means the wrong
    query; rows that did not shrink means the slice was applied somewhere other
    than the database.
    """
    _chat, cid = _seed(user, BIG)

    with CaptureQueriesContext(connection) as captured:
        loaded = load_db_thread(user, cid, limit=50)

    sql = _message_sql(captured)
    assert sql, "no ChatMessage query was captured"
    assert any("LIMIT" in text.upper() for text in sql), sql
    assert loaded is not None
    turns, _events = loaded
    assert len(turns) == 50


@pytest.mark.django_db
def test_bounded_read_materialises_far_fewer_rows_than_the_store(user, monkeypatch):
    """Rows the ORM hands to Python are the cost, not the returned length.

    A fix that fetches everything and slices in Python would pass the previous
    test; this one counts the rows instead.
    """
    from django.db.models.query import ModelIterable, QuerySet

    _chat, cid = _seed(user, BIG)

    materialised = []
    original_iter = QuerySet.__iter__

    def track_message_rows(queryset):
        for row in original_iter(queryset):
            if queryset.model is ChatMessage and queryset._iterable_class is ModelIterable:
                materialised.append(row.pk)
            yield row

    monkeypatch.setattr(QuerySet, "__iter__", track_message_rows)

    unbounded = load_db_thread(user, cid)
    assert len(materialised) == BIG
    materialised.clear()
    bounded = load_db_thread_page(user, cid, limit=50, agent_id="")
    assert 0 < len(materialised) <= 51, (
        f"a 50-turn page materialised {len(materialised)} ChatMessage rows; "
        "the SQL bound must precede projection, including at most one lookahead row"
    )

    assert unbounded is not None and bounded is not None
    assert len(unbounded[0]) == BIG
    assert bounded.bounded is True
    assert len(bounded.turns) == 50
    # The page is a genuine slice of the transcript, not a re-read of it.
    assert [turn["content"] for turn in bounded.turns] == [
        turn["content"] for turn in unbounded[0][-50:]
    ]


@pytest.mark.django_db
def test_default_callers_are_still_unbounded(user):
    """``limit=None`` means everything. No existing caller changes behaviour."""
    _chat, cid = _seed(user, 200)

    loaded = load_db_thread(user, cid)

    assert loaded is not None
    turns, _events = loaded
    assert len(turns) == 200


@pytest.mark.django_db
def test_page_does_not_invent_rows_for_an_empty_conversation(user):
    _seed(user, 3)
    chat = ChatConversation.objects.create(conversation_id="agt-empty", student=user)

    page = load_db_thread_page(user, "agt-empty", limit=50, agent_id="")

    assert page is not None
    assert page.turns == []
    assert page.has_more is False
    assert page.next_cursor == ""


# --- direction --------------------------------------------------------------


@pytest.mark.django_db
def test_limit_returns_the_newest_page_in_ascending_order(user):
    """The test that catches a backwards fix.

    ``order_by("timestamp")[:n]`` returns the *oldest* n and passes every
    other assertion in this file, which is exactly why it is here.
    """
    _chat, cid = _seed(user, 10)

    page = load_db_thread_page(user, cid, limit=3, agent_id="")

    assert page is not None
    assert [turn["content"] for turn in page.turns] == ["m00007", "m00008", "m00009"]
    assert page.has_more is True
    assert page.next_cursor == "7"


# --- has_more at the boundary ----------------------------------------------


@pytest.mark.parametrize(
    ("count", "expected_has_more", "expected_cursor"),
    [
        (49, False, ""),
        (50, False, ""),
        (51, True, "1"),
        (200, True, "150"),
    ],
)
@pytest.mark.django_db
def test_has_more_is_right_at_the_page_boundary(user, count, expected_has_more, expected_cursor):
    """The 50/51 boundary is where an off-by-one in ``limit + 1`` shows up."""
    _chat, cid = _seed(user, count)

    page = load_db_thread_page(user, cid, limit=50, agent_id="")

    assert page is not None
    assert len(page.turns) == min(count, 50)
    assert page.has_more is expected_has_more
    assert page.next_cursor == expected_cursor


@pytest.mark.django_db
def test_next_cursor_is_the_seq_of_the_oldest_turn_on_the_page(user):
    _chat, cid = _seed(user, 120)

    page = load_db_thread_page(user, cid, limit=7, agent_id="")

    assert page is not None
    assert page.next_cursor == str(page.turns[0]["seq"])


# --- round trip -------------------------------------------------------------


@pytest.mark.parametrize("count", [49, 50, 51, 200, 1_000])
@pytest.mark.django_db
def test_paging_walks_back_to_the_unbounded_read(user, count):
    """The property the client actually depends on.

    Concatenating every page must equal the unbounded read, element for
    element. Counts that straddle the page size and are not multiples of it are
    the ones that catch a boundary bug.
    """
    _chat, cid = _seed(user, count, agent=f"trip{count}")

    whole = load_thread(user, f"trip{count}", requested_cid=cid, limit=None)
    assert len(whole.turns) == count

    seen: list[dict] = []
    cursor = None
    for _ in range(count + 5):
        page = load_thread(
            user, f"trip{count}", requested_cid=cid, limit=17, before=cursor
        )
        seen = list(page.turns) + seen
        if not page.has_more:
            assert page.next_cursor == ""
            break
        cursor = page.next_cursor
    else:  # pragma: no cover - safety net
        raise AssertionError("paging did not terminate")

    assert seen == list(whole.turns)
    assert len(seen) == len({turn.get("seq") for turn in seen}) == count


@pytest.mark.django_db
def test_paging_keeps_every_turn_when_the_count_is_not_a_multiple(user):
    """No data loss at a page boundary, stated once more on the real loader."""
    _chat, cid = _seed(user, 2_003, agent="ragged")

    whole = load_thread(user, "ragged", requested_cid=cid, limit=None)
    seen: list[dict] = []
    cursor = None
    for _ in range(2_010):
        page = load_thread(user, "ragged", requested_cid=cid, limit=50, before=cursor)
        seen = list(page.turns) + seen
        if not page.has_more:
            break
        cursor = page.next_cursor
    else:  # pragma: no cover - safety net
        raise AssertionError("paging did not terminate")

    assert len(seen) == 2_003
    assert seen == list(whole.turns)


@pytest.mark.django_db
def test_before_without_a_limit_returns_the_older_tail(user):
    _chat, cid = _seed(user, 100, agent="tail")

    page = load_db_thread_page(user, cid, before=5, agent_id="")

    assert page is not None
    assert [turn["content"] for turn in page.turns] == [
        f"m{index:05d}" for index in range(5)
    ]
    assert page.has_more is False
    assert page.next_cursor == ""


# --- the mixed / duplicate-seq fallback -------------------------------------


@pytest.mark.django_db
def test_unstamped_rows_fall_back_to_the_unbounded_read(user):
    """A conversation with no single ordering key is not paged in SQL.

    ``load_db_thread`` orders by ``seq`` only when *every* row has one, and
    otherwise falls back to the list index — two different orderings. Paging
    on the wrong one skips or repeats turns, so the read stays unbounded and
    ``paginate_thread`` remains the page definition.
    """
    _chat, cid = _seed(user, 120, agent="mixed", stamped=False)

    page = load_db_thread_page(user, cid, limit=10, agent_id="")

    assert page is not None
    assert page.bounded is False
    assert len(page.turns) == 120

    paged = load_thread(user, "mixed", requested_cid=cid, limit=10)
    assert [turn["content"] for turn in paged.turns] == [f"m{index:05d}" for index in range(110, 120)]
    assert paged.has_more is True


@pytest.mark.django_db
def test_duplicate_seq_values_fall_back_to_the_unbounded_read(user):
    """Two rows sharing a ``seq`` would make a ``seq < cursor`` bound skip one."""
    _chat, cid = _seed(user, 40, agent="dup", seq_offset=0)
    # Collapse seqs so rows 5 and 6 both carry 5.
    rows = list(ChatMessage.objects.filter(conversation__conversation_id=cid).order_by("timestamp", "id"))
    rows[6].extra = {"seq": 5}
    rows[6].save(update_fields=["extra"])

    page = load_db_thread_page(user, cid, limit=10, agent_id="")

    assert page is not None
    assert page.bounded is False
    assert len(page.turns) == 40


@pytest.mark.django_db
def test_the_fallback_still_pages_correctly(user):
    """Unbounded read plus ``paginate_thread`` is still a correct walk."""
    _chat, cid = _seed(user, 77, agent="fallback", stamped=False)

    whole = load_thread(user, "fallback", requested_cid=cid, limit=None)
    seen: list[dict] = []
    cursor = None
    for _ in range(90):
        page = load_thread(user, "fallback", requested_cid=cid, limit=25, before=cursor)
        seen = list(page.turns) + seen
        if not page.has_more:
            break
        cursor = page.next_cursor
    else:  # pragma: no cover - safety net
        raise AssertionError("paging did not terminate")

    assert seen == list(whole.turns)
    assert len(seen) == 77


# --- events -----------------------------------------------------------------


@pytest.mark.django_db
@pytest.mark.parametrize("limit", [1, 2, 7, 50, 60, 61, 200])
def test_page_events_match_the_paginate_thread_window(user, limit):
    """The SQL-side event window must agree with the single page definition.

    ``paginate_thread`` is the contract; the bounded read is an optimisation
    inside it. If the two ever disagree about which events belong to a page,
    chrome detaches from its turns across a page boundary — so the same input
    is run through both and compared element for element.
    """
    from swarm.core.thread_load import paginate_thread

    _chat, cid = _seed(user, 60, agent="events")
    ChatConversation.objects.filter(conversation_id=cid).update(
        ui_events=[
            {"role": "status", "content": f"e{index}", "seq": index}
            for index in range(60)
        ]
    )

    whole = load_db_thread(user, cid)
    assert whole is not None
    all_turns, all_events = whole
    assert len(all_events) == 60

    expected_turns, expected_events, expected_more, expected_cursor = paginate_thread(
        all_turns, all_events, limit=limit
    )

    page = load_db_thread_page(user, cid, limit=limit, agent_id="")

    assert page is not None
    assert page.turns == expected_turns
    assert page.events == expected_events
    assert page.has_more is expected_more
    assert page.next_cursor == expected_cursor


@pytest.mark.django_db
def test_page_events_under_a_before_cursor_match_too(user):
    """The same parity, one page into the walk rather than at the tail."""
    from swarm.core.thread_load import paginate_thread

    _chat, cid = _seed(user, 60, agent="events2")
    ChatConversation.objects.filter(conversation_id=cid).update(
        ui_events=[
            {"role": "status", "content": f"e{index}", "seq": index}
            for index in range(60)
        ]
    )
    whole = load_db_thread(user, cid)
    assert whole is not None
    all_turns, all_events = whole

    for limit, before in ((7, None), (7, "40"), (3, "20"), (1, "59")):
        expected_turns, expected_events, expected_more, expected_cursor = paginate_thread(
            all_turns, all_events, limit=limit, before=before
        )
        page = load_db_thread_page(
            user, cid, limit=limit, before=before, agent_id=""
        )
        assert page is not None
        assert page.turns == expected_turns, f"turns differ at {limit}/{before}"
        assert page.events == expected_events, f"events differ at {limit}/{before}"
        assert page.has_more is expected_more
        assert page.next_cursor == expected_cursor


@pytest.mark.django_db
def test_page_events_are_windowed_not_the_whole_array(user):
    _chat, cid = _seed(user, 300, agent="win")
    ChatConversation.objects.filter(conversation_id=cid).update(
        ui_events=[{"role": "status", "content": f"e{index}", "seq": index} for index in range(300)]
    )

    page = load_db_thread_page(user, cid, limit=10, agent_id="")

    assert page is not None
    assert 0 < len(page.events) < 300
    assert all(isinstance(event, dict) for event in page.events)


# --- validation -------------------------------------------------------------


@pytest.mark.django_db
@pytest.mark.parametrize("bad", ["abc", "", "-5", "0", None])
def test_an_unusable_limit_reads_everything(user, bad):
    """A caller-supplied limit never escapes validation into the query."""
    _chat, cid = _seed(user, 80, agent=f"bad{abs(hash(str(bad)))%97}")

    page = load_db_thread_page(user, cid, limit=bad, agent_id="")

    assert page is not None
    assert page.bounded is False
    assert len(page.turns) == 80


@pytest.mark.django_db
def test_an_oversized_limit_is_capped_in_the_query(user):
    """A caller cannot ask the database for an arbitrarily large page.

    ``has_more`` already makes the client walk, so a huge limit buys nothing;
    letting it reach the query would un-bound the read it was meant to bound.
    """
    _chat, cid = _seed(user, 200, agent="huge")

    with CaptureQueriesContext(connection) as captured:
        page = load_db_thread_page(user, cid, limit=10**9, agent_id="")

    assert page is not None
    assert page.bounded is True
    assert len(page.turns) == 200
    assert page.has_more is False
    limits = [
        int(match)
        for text in _message_sql(captured)
        for match in re.findall(r"LIMIT (\d+)", text, re.IGNORECASE)
    ]
    assert limits, _message_sql(captured)
    assert max(limits) <= THREAD_PAGE_LIMIT_MAX + 1


@pytest.mark.django_db
def test_an_unusable_before_reads_everything(user):
    _chat, cid = _seed(user, 60, agent="badbefore")

    page = load_db_thread_page(user, cid, before="not-a-seq", agent_id="")

    assert page is not None
    assert page.bounded is False
    assert len(page.turns) == 60


# --- strict / metadata safety ----------------------------------------------


@pytest.mark.django_db
def test_the_strict_metadata_path_is_unaffected(user):
    """``strict=True`` exists so a save can refuse to publish an empty snapshot.

    A bounded read returning nothing for a non-empty conversation would make
    that save wipe metadata, so the strict caller must stay unbounded.
    """
    from swarm.core import chat_store
    from swarm.core.chat_db import django_transcript_record

    chat, cid = _seed(user, 30, agent="strict")
    chat.agent_id = "strict"
    chat.save(update_fields=["agent_id"])

    record = django_transcript_record(
        chat_store.user_key_for(user), "strict", conversation_id=cid
    )

    assert record is not None
    assert len(record["messages"]) == 30


@pytest.mark.django_db
def test_a_trashed_or_missing_conversation_is_still_none(user):
    _seed(user, 5)
    chat = ChatConversation.objects.create(
        conversation_id="agt-gone", student=user, trashed_at=datetime.now(timezone.utc)
    )
    _ = chat

    assert load_db_thread_page(user, "agt-gone", limit=10, agent_id="") is None
    assert load_db_thread_page(user, "never-existed", limit=10, agent_id="") is None
    assert load_db_thread(user, "never-existed") is None


@pytest.mark.django_db
def test_a_foreign_seat_still_reads_as_missing(user):
    _chat, cid = _seed(user, 20, agent="owned", agent_id="owned")

    assert load_db_thread_page(user, cid, limit=10, agent_id="other") is None


# --- view level -------------------------------------------------------------


@pytest.mark.django_db
def test_the_endpoint_returns_one_bounded_page(client, user):
    _chat, cid = _seed(user, BIG, agent="viewy")

    resp = client.get(f"/chat/thread/?agent=viewy&conversation_id={cid}&limit=50")

    assert resp.status_code == 200
    body = resp.json()
    assert [row["content"] for row in body["messages"]] == [
        f"m{index:05d}" for index in range(BIG - 50, BIG)
    ]
    assert body["has_more"] is True
    assert body["cursor"] == str(BIG - 50)


@pytest.mark.django_db
def test_the_endpoint_walks_every_page_back_to_the_whole_thread(client, user):
    _chat, cid = _seed(user, 1_234, agent="viewwalk")

    whole = client.get(f"/chat/thread/?agent=viewwalk&conversation_id={cid}").json()
    assert len(whole["messages"]) == 1_234

    seen: list[str] = []
    cursor = ""
    for _ in range(1_240):
        url = f"/chat/thread/?agent=viewwalk&conversation_id={cid}&limit=50"
        if cursor:
            url += f"&before={cursor}"
        body = client.get(url).json()
        seen = [row["content"] for row in body["messages"]] + seen
        if not body["has_more"]:
            assert body["cursor"] == ""
            break
        cursor = body["cursor"]
    else:  # pragma: no cover - safety net
        raise AssertionError("paging did not terminate")

    assert seen == [row["content"] for row in whole["messages"]]
    assert len(seen) == len(set(seen)) == 1_234


@pytest.mark.django_db
def test_the_endpoint_body_stays_small_for_a_bounded_page(client, user):
    """The end-to-end guard: 3 000 turns in, a 50-turn body out."""
    _chat, cid = _seed(user, BIG, agent="slim")

    resp = client.get(f"/chat/thread/?agent=slim&conversation_id={cid}&limit=50")

    assert resp.status_code == 200
    body = json.dumps(resp.json())
    assert len(resp.json()["messages"]) == 50
    assert len(body) < 64 * 1024, f"bounded body was {len(body)} bytes"
    full = client.get(f"/chat/thread/?agent=slim&conversation_id={cid}")
    assert len(json.dumps(full.json())) > len(body)


@pytest.mark.django_db
def test_the_append_path_is_never_bounded_by_limit(client, user):
    """Older turns must survive a POST that also carries ``?limit``.

    The pushdown is on the GET path only. An append that honoured ``?limit``
    would write back a truncated view of the thread and delete the rest.
    """
    from swarm.core import chat_store

    cid = chat_store.conversation_id_for(user, "appendy")
    chat_store.save(
        chat_store.user_key_for(user),
        "appendy",
        [{"role": "user" if i % 2 == 0 else "assistant", "content": f"m{i}"} for i in range(40)],
        conversation_id=cid,
    )

    resp = client.post(
        "/chat/thread/?agent=appendy&limit=2",
        data=json.dumps({"message": {"role": "user", "content": "new tail"}}),
        content_type="application/json",
    )

    assert resp.status_code == 200
    assert resp.json()["messages"][-1]["content"] == "new tail"
    record = chat_store.load(chat_store.user_key_for(user), "appendy")
    assert record is not None
    assert len(record["messages"]) == 41
    assert [row["content"] for row in record["messages"]][:2] == ["m0", "m1"]
