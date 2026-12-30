"""Chrome mixed into `messages` must still be split out on the paged read.

The bounded thread read pages in SQL and then normalises the page, and the
normalisation is `split_store`: it moves chrome that was written into `messages`
into `events` and stamps `kind`, coerces a non-UI role to `status`, and fills `ts`.

The two parity tests in `test_chat_db_thread_limit.py` cannot catch a failure
there, and it is worth being explicit about why, because it is a shape that
repeats in this repository. They seed `ui_events` that are **already** in their
normalised form, so the only thing the split has to do is pass them through. And
they compare `load_db_thread_page` against `paginate_thread` applied to
`load_db_thread`'s output — so `split_store` runs on one side of the comparison
and not the other, and the two agree no matter what the split does.

What is untested is the case that actually occurs: a conversation written before
`ui_events` existed, where a hop marker sits in `messages`. That is the schema the
migration is for, and it is the shape a bounded read used to return raw.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

from swarm.core.thread_load import load_thread
from swarm.models import ChatConversation, ChatMessage

# `is_chrome_message` treats a content prefix as a session hop. A row shaped like
# this is chrome that was written into `messages` rather than `ui_events`.
HOP = "Messaged codey — carried 4 turns"


@pytest.mark.django_db
def test_a_paged_read_still_splits_hop_markers_out_of_messages(test_user):
    """A hop marker in `messages` must arrive as an event, not as a chat turn.

    Before the fix, the bounded branch returned the page's raw rows and discarded
    the split. Because the SPA sends a limit, that branch is the default path, so
    a hop marker came back with the sender's own role and no `kind` — and the
    client rendered status chrome as an assistant chat bubble.
    """
    chat = ChatConversation.objects.create(
        conversation_id="chrome-mixed-in", student=test_user, agent_id=""
    )
    base = datetime(2026, 1, 1, tzinfo=timezone.utc)
    rows = []
    for index in range(6):
        is_hop = index in (2, 4)
        rows.append(
            ChatMessage(
                conversation=chat,
                sender="assistant",
                content=HOP if is_hop else f"m{index:05d}",
                timestamp=base + timedelta(seconds=index),
                extra={"seq": index},
            )
        )
    ChatMessage.objects.bulk_create(rows)

    # The unbounded read is the reference: it has always split correctly.
    whole = load_thread(test_user, "chrome", requested_cid="chrome-mixed-in", limit=None)
    assert whole is not None
    assert [row["content"] for row in whole.turns] == [
        "m00000",
        "m00001",
        "m00003",
        "m00005",
    ]
    assert [row["content"] for row in whole.events] == [HOP, HOP]

    # The paged read must agree with it, at a limit that includes every hop.
    paged = load_thread(test_user, "chrome", requested_cid="chrome-mixed-in", limit=50)
    assert paged is not None
    assert [row["content"] for row in paged.turns] == [
        "m00000",
        "m00001",
        "m00003",
        "m00005",
    ]
    assert [row["content"] for row in paged.events] == [HOP, HOP]


@pytest.mark.django_db
def test_a_paged_read_normalises_chrome_it_returns(test_user):
    """The events a bounded read returns must carry the normalised shape.

    Splitting is not only about membership — `_as_event` stamps `kind`, coerces a
    role that is not UI-only to `status`, and fills `ts`. Returning the raw page
    rows skipped all three, so a hop row arrived looking like an ordinary turn
    with a sender role and nothing to tell the client it was chrome.
    """
    chat = ChatConversation.objects.create(
        conversation_id="chrome-shape", student=test_user, agent_id=""
    )
    base = datetime(2026, 1, 1, tzinfo=timezone.utc)
    ChatMessage.objects.bulk_create(
        [
            ChatMessage(
                conversation=chat,
                sender="assistant",
                content="m00000",
                timestamp=base,
                extra={"seq": 0},
            ),
            ChatMessage(
                conversation=chat,
                # Deliberately a model role on a chrome row: `_as_event` is what
                # coerces it, so if the split is skipped the bad role survives.
                sender="assistant",
                content=HOP,
                timestamp=base + timedelta(seconds=1),
                extra={"seq": 1},
            ),
        ]
    )

    paged = load_thread(test_user, "chrome", requested_cid="chrome-shape", limit=50)
    assert paged is not None

    assert len(paged.turns) == 1, "the hop marker leaked into the model turns"
    assert len(paged.events) == 1

    event = paged.events[0]
    assert event["content"] == HOP
    assert event["role"] == "status", "a chrome row must not keep a model role"
    assert event.get("kind"), "chrome must arrive stamped with its kind"
    assert event.get("ts"), "chrome must arrive with a timestamp"
