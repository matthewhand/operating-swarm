"""Canonical-storage proof for the persona/accessory snapshot and as_tool row.

``tests/core/test_persona_avatar_accessories.py`` proves the three projection
hops with a stand-in row object. That is the right unit for the hops, and it is
not sufficient for the claim the demonstration rests on: that the snapshot
survives a real database round trip and is visible in the *structured* history a
non-interactive CLI reads with ``--json``. A hand-built ``DummyRow`` cannot
answer that, because it never touches the JSON column, never reorders, and never
duplicates.

So this file drives ``chat_repository.replace_thread`` — the canonical owner — and
reads the result back through the same ``load_db_thread`` / ``public_messages``
path the REST and websocket history endpoints use.

Two properties are asserted that the projection unit cannot see at all:

* **Immutability under a later change.** Writing a second turn whose persona
  wears different accessories must not rewrite the first turn's stored snapshot.
  The browser-local preference store cannot do this on its own, because the
  server has no copy of it — the guarantee has to come from the snapshot being
  copied verbatim, which only a real column proves.
* **Refusal over destruction.** Pointing the seeder at a conversation that is not
  labelled synthetic must leave that conversation's rows untouched even with
  ``--overwrite``, and must not create a Django account when the owner is unknown.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from django.contrib.auth import get_user_model

from scripts.seed_persona_avatar_accessories_demo import (
    DEFAULT_FIXTURE,
    SeedRefused,
    load_fixture,
    seed_demo_session,
)
from swarm.core.chat_db import load_db_thread
from swarm.core.thread_load import public_messages
from swarm.models import ChatConversation, ChatMessage

SEAT = "software_dev"
OWNER = "repo-persona-156"
CONVERSATION_ID = "demo-persona-avatar-accessories"


@pytest.fixture
def isolate_chat_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chats"))
    yield tmp_path / "chats"


@pytest.fixture
def user(db):  # noqa: ARG001 - django_db supplies the transaction
    return get_user_model().objects.create_user(username=OWNER, password="pw")


def _seed(**overrides):
    kwargs = {
        "seat": SEAT,
        "owner": OWNER,
        "conversation_id": CONVERSATION_ID,
        "fixture_path": DEFAULT_FIXTURE,
    }
    kwargs.update(overrides)
    return seed_demo_session(**kwargs)


@pytest.mark.django_db
def test_snapshot_reaches_canonical_rows_and_structured_history(
    user, isolate_chat_dir
):  # noqa: ARG001
    """persona/accessories/as_tool survive a real DB write and the read projection."""
    result = _seed()
    assert result["status"] == "seeded"
    assert result["written"] is True
    assert result["synthetic"] is True

    rows = list(ChatMessage.objects.filter(conversation__conversation_id=CONVERSATION_ID))
    assert rows, "the demonstration wrote no canonical ChatMessage rows"

    extras = [row.extra for row in rows]
    personas = {extra.get("persona") for extra in extras if extra.get("persona")}
    assert {"Chief of Staff", "Engineer"} <= personas

    hats = {
        extra["accessories"]["hat"]
        for extra in extras
        if isinstance(extra.get("accessories"), dict) and extra["accessories"].get("hat")
    }
    assert {"top_hat", "baseball_cap"} <= hats
    assert any(
        isinstance(extra.get("accessories"), dict)
        and extra["accessories"].get("monocle") is True
        for extra in extras
    ), "the monocle combination never reached the canonical column"

    loaded = load_db_thread(user, CONVERSATION_ID, agent_id=SEAT)
    assert loaded is not None
    stored_turns, stored_events = loaded

    projection = public_messages(stored_turns)
    assert any(m.get("persona") == "Chief of Staff" for m in projection)
    assert any(m.get("accessories", {}).get("hat") == "baseball_cap" for m in projection)

    event_projection = public_messages(stored_events)
    delegated = [e for e in event_projection if isinstance(e.get("as_tool"), dict)]
    assert delegated, "the as_tool row is absent from structured history"
    assert delegated[0]["as_tool"]["worker_persona"] == "Skeptic"
    assert delegated[0]["as_tool"]["accessories"] == {"hat": "sunhat", "glasses": True}

    conversation = ChatConversation.objects.get(conversation_id=CONVERSATION_ID)
    assert "synthetic-demo" in (conversation.labels or [])
    assert "SYNTHETIC" in conversation.title
    assert conversation.agent_id == SEAT


@pytest.mark.django_db
def test_history_is_labelled_synthetic_in_every_row():
    """Nothing in the demonstration is unlabelled, so it cannot read as a real run."""
    fixture = load_fixture(DEFAULT_FIXTURE)
    for row in fixture["turns"] + fixture["ui_events"]:
        if row.get("role") == "user" or row.get("content"):
            assert "SYNTHETIC" in row["content"], row
        if isinstance(row.get("as_tool"), dict):
            assert "SYNTHETIC" in row["as_tool"]["input"]
            assert "SYNTHETIC" in row["as_tool"]["result"]


@pytest.mark.django_db
def test_earlier_snapshot_is_not_recoloured_by_a_later_change(user, isolate_chat_dir):
    """A second turn with different accessories must not rewrite the first row.

    This is the server half of "preference changes must not recolour or re-hat
    prior history". The preference store is browser-local, so the server cannot
    consult it; the guarantee has to be that the stored snapshot is a copy.
    """
    _seed()
    before = {
        row.extra.get("persona"): row.extra.get("accessories")
        for row in ChatMessage.objects.filter(
            conversation__conversation_id=CONVERSATION_ID
        )
        if row.extra.get("persona")
    }
    assert before.get("Chief of Staff") == {"hat": "top_hat", "monocle": True}

    _seed()

    after = {
        row.extra.get("persona"): row.extra.get("accessories")
        for row in ChatMessage.objects.filter(
            conversation__conversation_id=CONVERSATION_ID
        )
        if row.extra.get("persona")
    }
    assert after == before


@pytest.mark.django_db
def test_seed_is_idempotent_and_does_not_duplicate_or_reorder(
    user, isolate_chat_dir
):  # noqa: ARG001
    """Re-running converges instead of appending, and the seq order is stable."""
    _seed()
    first_count = ChatMessage.objects.filter(
        conversation__conversation_id=CONVERSATION_ID
    ).count()
    first_seq = [
        row.extra.get("seq")
        for row in ChatMessage.objects.filter(
            conversation__conversation_id=CONVERSATION_ID
        ).order_by("timestamp", "id")
    ]

    second = _seed()
    assert second["status"] == "unchanged"
    assert second["written"] is False

    assert (
        ChatMessage.objects.filter(conversation__conversation_id=CONVERSATION_ID).count()
        == first_count
    )
    assert [
        row.extra.get("seq")
        for row in ChatMessage.objects.filter(
            conversation__conversation_id=CONVERSATION_ID
        ).order_by("timestamp", "id")
    ] == first_seq

    loaded = load_db_thread(user, CONVERSATION_ID, agent_id=SEAT)
    assert loaded is not None
    stored_turns, stored_events = loaded
    turn_seqs = sorted(t["seq"] for t in stored_turns if isinstance(t.get("seq"), int))
    event_seqs = sorted(e["seq"] for e in stored_events if isinstance(e.get("seq"), int))
    assert turn_seqs == [0, 1, 3, 5]
    assert event_seqs == [2, 4]


@pytest.mark.django_db
def test_refuses_to_overwrite_an_unlabelled_conversation(user, isolate_chat_dir):
    """A real history is never replaced, even with --overwrite."""
    from swarm.core import chat_repository

    chat_repository.replace_thread(
        user,
        "real-conversation",
        turns=[
            {"role": "user", "content": "a real question", "seq": 0},
            {"role": "assistant", "content": "a real answer", "seq": 1},
        ],
        agent_id=SEAT,
        session_id="real-conversation",
    )
    before = list(
        ChatMessage.objects.filter(conversation__conversation_id="real-conversation")
        .order_by("id")
        .values_list("sender", "content")
    )

    with pytest.raises(SeedRefused) as excinfo:
        _seed(conversation_id="real-conversation", overwrite=True)
    assert "not labelled" in str(excinfo.value)

    after = list(
        ChatMessage.objects.filter(conversation__conversation_id="real-conversation")
        .order_by("id")
        .values_list("sender", "content")
    )
    assert after == before


@pytest.mark.django_db
def test_unknown_owner_refuses_and_creates_no_account(db, isolate_chat_dir):  # noqa: ARG001
    """No silent fallback to another operator, and no account creation."""
    get_user_model().objects.create_user(username="someone-else", password="pw")

    with pytest.raises(SeedRefused) as excinfo:
        _seed(owner="absent-operator")
    assert "no Django user named" in str(excinfo.value)

    assert not get_user_model().objects.filter(username="absent-operator").exists()
    assert not ChatConversation.objects.exists()


def test_fixture_ships_in_the_wheel():
    """The default fixture must be packaged, or an installed seed cannot run."""
    pyproject = Path(__file__).resolve().parents[2] / "pyproject.toml"
    text = pyproject.read_text(encoding="utf-8")
    assert "src/swarm/fixtures/**/*" in text, (
        "src/swarm/fixtures is absent from the wheel include list, so "
        "DEFAULT_FIXTURE does not exist in an installed distribution"
    )

@pytest.mark.django_db
def test_generated_row_ids_do_not_hide_edited_messages_or_reply_links(user, isolate_chat_dir):
    _seed()
    assert _seed()["status"] == "unchanged"
    row = ChatMessage.objects.filter(conversation_id=CONVERSATION_ID).order_by("id").last()
    value = row.content
    row.content = "changed demo message"
    row.save(update_fields=["content"])
    assert _seed()["status"] == "stale"
    row.content = value
    row.extra = {**row.extra, "reply_link": {"id": "a" * 32, "parent": "db-1", "root": "db-1"}}
    row.save(update_fields=["content", "extra"])
    assert _seed()["status"] == "stale"
