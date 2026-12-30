"""Stored UI events retain the same public shape across history pages."""

from datetime import datetime, timedelta, timezone

import pytest

from swarm.core.thread_load import load_thread
from swarm.models import ChatConversation, ChatMessage


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("limit", "before", "turn_seqs", "event_seqs", "has_more", "cursor"),
    [
        (None, None, [0, 2, 4, 6], [1, 3, 5], False, ""),
        (2, None, [4, 6], [5], True, "4"),
        (2, "4", [0, 2], [1, 3], False, ""),
    ],
    ids=["whole-thread", "newest-page", "before-cursor"],
)
def test_stored_model_role_events_are_normalized_without_changing_page_boundaries(
    test_user, monkeypatch, limit, before, turn_seqs, event_seqs, has_more, cursor
):
    # Legacy callers stored these directly, without a UI role, kind or timestamp.
    raw_events = [
        {"role": "assistant", "content": f"historical event {seq}", "seq": seq}
        for seq in [1, 3, 5]
    ]
    chat = ChatConversation.objects.create(
        conversation_id="stored-event-normalization",
        student=test_user,
        agent_id="history-reviewer",
        ui_events=raw_events,
    )
    timestamp = datetime(2026, 1, 1, tzinfo=timezone.utc)
    ChatMessage.objects.bulk_create(
        [
            ChatMessage(
                conversation=chat,
                sender="user",
                content=f"model turn {seq}",
                timestamp=timestamp + timedelta(seconds=seq),
                extra={"seq": seq},
            )
            for seq in [0, 2, 4, 6]
        ]
    )
    # Stabilize only the fallback clock, so comparison cannot mask absent stamps.
    monkeypatch.setattr(
        "swarm.core.transcript_roles.utc_now_iso", lambda: timestamp.isoformat()
    )

    loaded = load_thread(
        test_user,
        "history-reviewer",
        requested_cid=chat.conversation_id,
        limit=limit,
        before=before,
    )

    assert [row["seq"] for row in loaded.turns] == turn_seqs
    assert loaded.events == [
        {
            "role": "status",
            "content": f"historical event {seq}",
            "seq": seq,
            "kind": "status",
            "ts": timestamp.isoformat(),
        }
        for seq in event_seqs
    ]
    assert (loaded.has_more, loaded.next_cursor) == (has_more, cursor)
    chat.refresh_from_db()
    assert chat.ui_events == raw_events, "reading history must not rewrite stored events"
