"""#1790 — a conversation id belongs to exactly one seat.

The blank half is in the SPA, which this change does not own. It was filed
against ``webui/frontend/src/pages/ChatPage.tsx``: under ``newChatPerTask`` the
browser's ``threadKey`` is a stale closure, so the hydration effect for the newly
selected agent writes that agent's transcript into
``threads[<the previous agent's conversation id>]`` and the next render reads an
empty slot.

The backend half is real and irreversible, and it is what these tests pin.
``GET``/``POST /chat/thread/`` take ``agent`` and ``conversation_id`` from the
same request and never checked that they agree, so:

* the hydrate answered with the *other* seat's transcript, labelled with this
  seat's ``agent_id``; and
* the append then wrote this seat's turn into the other seat's canonical
  ``ChatMessage`` rows.

Under ``newChatPerTask`` every rail click mints a fresh conversation id, so a
stale id was always exactly one conversation behind — and it always named a real
thread, so the corruption had somewhere to land.

The three candidate layers were probed separately: the cache file layout files
one file per ``(agent, conversation)`` correctly, and the in-memory websocket
cache is keyed by ``(user, conversation)`` and inherits whatever id it is given.
Neither loses anything on its own. The **per-thread key derivation** — the
conversation id a request is allowed to resolve — is the layer at fault, and
that is where the fix is: ``ChatConversation.agent_id`` is the durable binding,
and it is now consulted on both the read and the single-message write.
"""

from __future__ import annotations

import json

import pytest
from django.contrib.auth import get_user_model
from django.test import Client

from swarm.core import agent_settings as settings_store
from swarm.core import chat_store, cli_sessions
from swarm.core.chat_repository import append_message
from swarm.core.thread_load import load_thread
from swarm.models import ChatMessage

AGENT_A = "codey"
AGENT_B = "stewie"


@pytest.fixture(autouse=True)
def _reset_agent_settings():
    settings_store.reset_agent_settings_cache()
    yield
    settings_store.reset_agent_settings_cache()


@pytest.fixture
def user(db, tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chats"))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    return get_user_model().objects.create_user(username="seat-op", password="pw")


@pytest.fixture
def client(user):
    c = Client()
    c.force_login(user)
    return c


def _hydrate(client, agent: str, cid: str = "") -> dict:
    url = f"/chat/thread/?agent={agent}"
    if cid:
        url += f"&conversation_id={cid}"
    resp = client.get(url)
    assert resp.status_code == 200, resp.content[:400]
    return resp.json()


def _send(client, agent: str, cid: str, role: str, text: str):
    return client.post(
        f"/chat/thread/?agent={agent}",
        data=json.dumps(
            {"conversation_id": cid, "message": {"role": role, "content": text}}
        ),
        content_type="application/json",
    )


def _rows(cid: str) -> list[str]:
    return list(
        ChatMessage.objects.filter(conversation__conversation_id=cid)
        .order_by("timestamp", "id")
        .values_list("content", flat=True)
    )


def _two_seated_threads(client, user):
    """A's task thread with two turns, then B's task thread with two turns."""
    settings_store.update_settings(AGENT_A, {"new_chat_per_task": True})
    settings_store.update_settings(AGENT_B, {"new_chat_per_task": True})
    cid_a = _hydrate(client, AGENT_A)["conversation_id"]
    _send(client, AGENT_A, cid_a, "user", "A question")
    _send(client, AGENT_A, cid_a, "assistant", "A answer")
    cid_b = _hydrate(client, AGENT_B)["conversation_id"]
    _send(client, AGENT_B, cid_b, "user", "B question")
    _send(client, AGENT_B, cid_b, "assistant", "B answer")
    assert cid_a != cid_b
    return cid_a, cid_b


# --------------------------------------------------------------------------- #
# Read side: another seat's transcript must not hydrate this seat
# --------------------------------------------------------------------------- #


@pytest.mark.django_db
def test_hydrating_a_seat_with_another_seats_conversation_id_returns_nothing(
    client, user
):
    cid_a, cid_b = _two_seated_threads(client, user)
    assert _rows(cid_a) == ["A question", "A answer"]

    payload = _hydrate(client, AGENT_B, cid_a)

    assert [m.get("content") for m in payload["messages"]] == [], (
        "seat B was hydrated with seat A's transcript"
    )
    assert [t.get("content") for t in payload["turns"]] == []


@pytest.mark.django_db
def test_the_reverse_direction_is_refused_too(client, user):
    cid_a, cid_b = _two_seated_threads(client, user)

    payload = _hydrate(client, AGENT_A, cid_b)

    assert [m.get("content") for m in payload["messages"]] == [], (
        "seat A was hydrated with seat B's transcript"
    )


@pytest.mark.django_db
def test_each_seat_still_sees_its_own_transcript_after_the_switch(client, user):
    """The refusal must not be a blanket blank: each seat keeps its own."""
    cid_a, cid_b = _two_seated_threads(client, user)

    # The stale read first.
    _hydrate(client, AGENT_B, cid_a)
    # Then each seat asks for itself again.
    a_again = _hydrate(client, AGENT_A, cid_a)
    b_again = _hydrate(client, AGENT_B, cid_b)

    assert [m.get("content") for m in a_again["messages"]] == ["A question", "A answer"]
    assert [m.get("content") for m in b_again["messages"]] == ["B question", "B answer"]


@pytest.mark.django_db
def test_load_thread_refuses_a_foreign_conversation_id(user):
    """The guard is in the shared loader, not in one HTTP view."""
    cid_a = chat_store.conversation_id_for(user, AGENT_A)
    append_message(user, AGENT_A, cid_a, {"role": "user", "content": "A only"})

    assert load_thread(user, AGENT_A, requested_cid=cid_a).turns[0]["content"] == "A only"
    foreign = load_thread(user, AGENT_B, requested_cid=cid_a)
    assert foreign.turns == [], "the shared loader served another seat's transcript"


# --------------------------------------------------------------------------- #
# Write side: the irreversible half
# --------------------------------------------------------------------------- #


@pytest.mark.django_db
def test_appending_to_another_seats_conversation_is_refused(client, user):
    cid_a, cid_b = _two_seated_threads(client, user)
    assert _rows(cid_a) == ["A question", "A answer"]

    resp = _send(client, AGENT_B, cid_a, "user", "B leak")

    assert resp.status_code == 409, resp.content[:400]
    assert _rows(cid_a) == ["A question", "A answer"], (
        "seat B's turn landed in seat A's canonical rows"
    )
    assert _rows(cid_b) == ["B question", "B answer"]
    assert "B leak" not in _rows(cid_a)


@pytest.mark.django_db
def test_the_repository_refuses_a_cross_seat_append(user):
    """The funnel itself, with no HTTP layer in the way."""
    cid_a = chat_store.conversation_id_for(user, AGENT_A)
    append_message(user, AGENT_A, cid_a, {"role": "user", "content": "A only"})

    assert append_message(user, AGENT_B, cid_a, {"role": "user", "content": "leak"}) is None
    assert _rows(cid_a) == ["A only"]


@pytest.mark.django_db
def test_a_ui_event_cannot_cross_seats_either(user):
    from swarm.core.chat_repository import append_ui_event

    cid_a = chat_store.conversation_id_for(user, AGENT_A)
    append_message(user, AGENT_A, cid_a, {"role": "user", "content": "A only"})
    append_ui_event(user, AGENT_A, cid_a, {"role": "status", "content": "A chrome"})

    assert append_ui_event(user, AGENT_B, cid_a, {"role": "status", "content": "leak"}) is None
    from swarm.models import ChatConversation

    assert ChatConversation.objects.get(conversation_id=cid_a).ui_events == [
        {"role": "status", "content": "A chrome"}
    ]


@pytest.mark.django_db
def test_both_seats_keep_their_history_after_a_switch_round_trip(client, user):
    """The issue's scenario end to end: A, B, stale id, then A again."""
    cid_a, cid_b = _two_seated_threads(client, user)

    # The browser asks for B while still holding A's id, and then posts to it.
    _hydrate(client, AGENT_B, cid_a)
    _send(client, AGENT_B, cid_a, "user", "B leak")
    # …and B also gets hydrated against B's own id.
    _hydrate(client, AGENT_B, cid_b)
    # Going back to A.
    back_to_a = _hydrate(client, AGENT_A, cid_a)

    assert [m.get("content") for m in back_to_a["messages"]] == ["A question", "A answer"], (
        "returning to seat A showed a different agent's messages"
    )
    assert _rows(cid_a) == ["A question", "A answer"]
    assert _rows(cid_b) == ["B question", "B answer"]


# --------------------------------------------------------------------------- #
# What must NOT regress
# --------------------------------------------------------------------------- #


@pytest.mark.django_db
def test_a_row_with_no_recorded_agent_still_accepts_writes(user):
    """An empty binding must not refuse — plenty of rows predate the column."""
    from swarm.models import ChatConversation

    cid = "legacy-thread-without-an-agent"
    ChatConversation.objects.create(conversation_id=cid, student=user, agent_id="")
    row = append_message(user, AGENT_A, cid, {"role": "user", "content": "still mine"})
    assert row is not None
    assert _rows(cid) == ["still mine"]


@pytest.mark.django_db
def test_a_routed_turn_may_still_join_the_conversation_it_was_handed(client, user):
    """A CoS handoff names a different agent on purpose.

    That is the write path the socket drives (``sync_transcript`` /
    ``replace_thread`` from a hop), and it is deliberately *not* gated on the
    seat binding — otherwise routing an agent into a teammate's thread would
    be impossible. This pins that the guard did not spread to it.
    """
    from swarm.core.chat_repository import sync_transcript

    cid = chat_store.conversation_id_for(user, AGENT_A)
    append_message(user, AGENT_A, cid, {"role": "user", "content": "CoS asks"})
    inserted = sync_transcript(
        user,
        cid,
        [
            {"role": "user", "content": "CoS asks"},
            {"role": "assistant", "content": "specialist answer", "seq": 1},
        ],
        agent_id=AGENT_B,
    )
    assert inserted == 1
    assert _rows(cid) == ["CoS asks", "specialist answer"]


@pytest.mark.django_db
def test_the_cache_file_layout_still_files_one_file_per_seat_thread(client, user):
    """Layer 1: the layout is not the fault and must stay as it is."""
    cid_a, cid_b = _two_seated_threads(client, user)
    root = chat_store.store_dir() / "active"
    files = sorted(p.name for p in root.rglob("*.json"))
    assert files == [
        f"{AGENT_A}__{cid_a}.json",
        f"{AGENT_B}__{cid_b}.json",
    ], files
    # …and the single layout rule answers per thread, not per agent.
    key = chat_store.user_key_for(user)
    assert cli_sessions.thread_session_id(key, AGENT_A, cid_a) == cid_a
    assert cli_sessions.thread_session_id(key, AGENT_B, cid_b) == cid_b
    assert chat_store.load(key, AGENT_A, conversation_id=cid_a)["messages"][0]["content"] == (
        "A question"
    )
    assert chat_store.load(key, AGENT_B, conversation_id=cid_b)["messages"][0]["content"] == (
        "B question"
    )


@pytest.mark.django_db
def test_reuse_mode_keeps_its_deterministic_conversation(client, user):
    """Off-mode: one conversation per (user, agent), unchanged."""
    a = _hydrate(client, AGENT_A)
    b = _hydrate(client, AGENT_B)
    assert a["conversation_id"] == chat_store.conversation_id_for(user, AGENT_A)
    assert b["conversation_id"] == chat_store.conversation_id_for(user, AGENT_B)
    assert a["new_chat_per_task"] is False
