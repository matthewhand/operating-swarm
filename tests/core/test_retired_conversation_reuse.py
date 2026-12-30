"""A retired conversation id must never be handed back as a live one.

Five defects in one subsystem shared a single cause: the derived ``chat_store``
JSON cache was allowed to decide things the Django database owns. The Django
rows are canonical, the file is a cache, and a ``purged_at`` tombstone is a
durable statement that an id is finished. These tests pin the rule that makes
all of that hold together:

    **Retirement is a property of the conversation id, not of who is asking,
    and not of how the id was derived.**

Two ways that rule was broken, both reachable:

*Re-derivation.* ``new_chat_per_task`` mints ``task-<pk>-<agent>-<task_id>``
for a named task, which is fully deterministic — every run of
``deploy-staging`` derives the same id. Once the operator empties the trash
(or merely archives) that thread, the id is retired: every write is refused
and the read path hides it. The next run of the task was handed the same id,
so it ran to completion with every turn silently dropped and an empty screen
and no error anywhere. The allocation is a deliberate *create*, so it has to
mint a fresh id. It must not un-retire the old one.

*The wrong copy of the truth.* The write funnels gated retirement on
``thread_is_trashed``, which is scoped to ``student=user`` and therefore
answers "is *my* copy retired" — ``False`` for a row whose ``student`` is
unset or has drifted, even though the row itself is retired forever. A
retired row could then be written to, and ``get_or_create_session`` would
hand it a new owner and a live-looking title on the way in. The decision has
to be made once, on the row, by the write path that is about to write.

The other direction matters just as much. Every "hand back a usable id" fix
here mints; none of them resurrect. ``tests/core/test_issue1721_purged_thread_no_resurrection.py``
is the guard for that and is deliberately not modified — an un-hiding fix
would be a data-integrity regression wearing a bugfix's clothes.
"""

from __future__ import annotations

import json

import pytest
from django.contrib.auth import get_user_model
from django.test import Client
from django.utils import timezone

from swarm.core import agent_sessions, chat_repository, chat_store, session_policy
from swarm.models import ChatConversation, ChatMessage

AGENT = "grok"
TASK = "deploy-staging"


@pytest.fixture
def user(db):
    return get_user_model().objects.create_user(username="retire-op", password="pw")


@pytest.fixture
def client(user):
    c = Client()
    c.login(username="retire-op", password="pw")
    return c


@pytest.fixture
def chat_per_task(monkeypatch):
    """Pin ``new_chat_per_task`` for one test, and return the setter.

    ``agent_settings.update_settings`` *persists*, so a test that turns the
    mode on leaks it into the next one — and an off-mode test then silently
    takes the on-mode branch and passes for the wrong reason. That is not
    hypothetical: the reuse-mode reuse test passed against a reverted hunk
    until this fixture existed. Both module bindings are patched because
    ``session_policy`` imports the predicate at module scope while
    ``chat_store`` resolves it per call.
    """
    state = {"on": False}

    def _is(agent_id) -> bool:
        return bool(state["on"] and (agent_id or "").strip())

    monkeypatch.setattr("swarm.core.session_policy.is_new_chat_per_task", _is)
    monkeypatch.setattr("swarm.core.agent_settings.is_new_chat_per_task", _is)
    return lambda flag: state.update(on=bool(flag))


def _rows(cid: str) -> list[str]:
    return list(
        ChatMessage.objects.filter(conversation__conversation_id=cid)
        .order_by("timestamp", "id")
        .values_list("content", flat=True)
    )


def _retire(user, cid: str, *, purge: bool) -> None:
    """Archive (soft) or empty-from-trash (hard), the operator's own two verbs."""
    chat_repository.archive_agent(user, AGENT)
    if purge:
        chat_repository.empty_trash(user)


def _assert_usable(user, cid: str, text: str) -> None:
    """A handed-back id has to accept a turn and read it back."""
    assert chat_repository.append_message(user, AGENT, cid, {"role": "user", "content": text}), (
        f"the allocation handed back {cid!r}, which refuses every write"
    )
    assert _rows(cid) == [text], f"the turn did not land in {cid!r}: {_rows(cid)}"
    from swarm.core.chat_db import load_db_thread

    loaded = load_db_thread(user, cid)
    assert loaded is not None, f"{cid!r} reads back as missing"
    assert [turn["content"] for turn in loaded[0]] == [text]


# --------------------------------------------------------------------------- #
# A named task re-derives its id every run. A retired one must not be reused.
# --------------------------------------------------------------------------- #


@pytest.mark.django_db
def test_a_named_task_is_not_handed_back_a_purged_id(user, chat_per_task):
    chat_per_task(True)
    first = session_policy.allocate_task_session(user, AGENT, task_id=TASK)
    chat_repository.append_message(
        user, AGENT, first.conversation_id, {"role": "user", "content": "run the deploy"}
    )
    _retire(user, first.conversation_id, purge=True)

    second = session_policy.allocate_task_session(user, AGENT, task_id=TASK)
    assert second.conversation_id != first.conversation_id, (
        "the retired id was handed back; every turn this run writes is dropped"
    )
    _assert_usable(user, second.conversation_id, "run it again")
    # The hard delete stands: the old thread is still gone, still retired.
    assert _rows(first.conversation_id) == []
    assert ChatConversation.objects.get(conversation_id=first.conversation_id).purged_at is not None


@pytest.mark.django_db
def test_a_named_task_is_not_handed_back_an_archived_id(user, chat_per_task):
    """A soft delete is a retirement too, and it has no undo the task can reach.

    "Restore" is the operator's action in Settings; a task re-running on its
    own cannot perform it, and the id it derives is the same one. Handing it
    back means the task's transcript goes nowhere.
    """
    chat_per_task(True)
    first = session_policy.allocate_task_session(user, AGENT, task_id=TASK)
    _retire(user, first.conversation_id, purge=False)

    second = session_policy.allocate_task_session(user, AGENT, task_id=TASK)
    assert second.conversation_id != first.conversation_id
    _assert_usable(user, second.conversation_id, "after the archive")


@pytest.mark.django_db
def test_a_live_named_task_still_reuses_its_id(user, chat_per_task):
    """Non-regression guard: nothing retires, nothing changes.

    Task reuse is the feature. The retired-id check must not turn every named
    task into a fresh thread.
    """
    chat_per_task(True)
    first = session_policy.allocate_task_session(user, AGENT, task_id=TASK)
    second = session_policy.allocate_task_session(user, AGENT, task_id=TASK)
    assert first.conversation_id == second.conversation_id


@pytest.mark.django_db
def test_reuse_mode_does_not_hand_back_a_purged_default_id(user, chat_per_task):
    """The reuse-mode default id is derived, not random, so it is reused too.

    Drive the allocate endpoint, which is the reachable shape: it reports
    ``session.conversation_id``, so a view that ignored the row's id would
    hand the operator a dead thread even with the substitution in place.
    """
    chat_per_task(False)
    default_cid = chat_store.conversation_id_for(user, AGENT)
    chat_repository.append_message(user, AGENT, default_cid, {"role": "user", "content": "hello"})
    _retire(user, default_cid, purge=True)

    allocated = _allocate(client_for(user), AGENT)
    assert allocated["conversation_id"] != default_cid, allocated
    assert allocated["id"] == allocated["conversation_id"], (
        "the endpoint reported two different ids"
    )
    _assert_usable(user, allocated["conversation_id"], "reuse mode after a purge")
    assert _rows(default_cid) == []


@pytest.mark.django_db
def test_the_allocate_endpoint_does_not_report_a_retired_id(user, chat_per_task):
    chat_per_task(True)
    first = session_policy.allocate_task_session(user, AGENT, task_id=TASK)
    _retire(user, first.conversation_id, purge=True)

    allocated = _allocate(client_for(user), AGENT, task_id=TASK)
    assert allocated["conversation_id"] != first.conversation_id, allocated
    _assert_usable(user, allocated["conversation_id"], "typed after the endpoint")
    assert _rows(first.conversation_id) == []


# --------------------------------------------------------------------------- #
# "New session" is a deliberate create; it must not be handed a tombstone.
# --------------------------------------------------------------------------- #


@pytest.mark.django_db
def test_a_new_session_request_naming_a_purged_id_gets_a_usable_one(user):
    cid = "sess-1-grok-abcdef123456"
    chat_repository.append_message(user, AGENT, cid, {"role": "user", "content": "SECRET"})
    _retire(user, cid, purge=True)

    row = agent_sessions.create_empty_session(user, AGENT, conversation_id=cid)
    assert row.conversation_id != cid, (
        "a deliberate create was handed a retired id: the operator gets a New "
        "session they cannot type into"
    )
    _assert_usable(user, row.conversation_id, "typed into the new session")
    assert _rows(cid) == [], "the hard delete was undone"


@pytest.mark.django_db
def test_a_new_session_request_does_not_stamp_the_tombstone(user):
    """The tombstone must come out of this byte-identical.

    A ``New session`` title written onto a row the operator emptied from the
    trash is the resurrection ``purge`` exists to prevent, one field at a time.
    """
    cid = "sess-1-grok-abcdef123456"
    chat_repository.append_message(user, AGENT, cid, {"role": "user", "content": "SECRET"})
    _retire(user, cid, purge=True)
    before = ChatConversation.objects.get(conversation_id=cid)
    snapshot = (before.title, before.snippet, list(before.labels), before.updated_at)

    agent_sessions.create_empty_session(user, AGENT, conversation_id=cid, title="New session")

    after = ChatConversation.objects.get(conversation_id=cid)
    assert (after.title, after.snippet, list(after.labels), after.updated_at) == snapshot
    assert after.purged_at is not None


# --------------------------------------------------------------------------- #
# The write path must ask the row, not the caller's copy of it.
# --------------------------------------------------------------------------- #


@pytest.mark.django_db
def test_a_write_is_refused_when_the_row_is_retired_whoever_asks(user):
    """``thread_is_trashed`` is scoped to ``student=user`` and cannot answer this.

    A ``ChatConversation.student`` is nullable, so a row can be retired and
    carry no owner — the shape an ownerless background import leaves behind.
    The ownership-scoped pre-check then reports "not trashed" and the write
    funnels used to go on to insert into a hard-deleted thread.
    """
    other = get_user_model().objects.create_user(username="retire-other", password="pw")
    stamp = timezone.now()
    conv = ChatConversation.objects.create(
        conversation_id="conv-ownerless-retired",
        student=None,
        agent_id=AGENT,
        trashed_at=stamp,
        purged_at=stamp,
    )

    assert chat_repository.thread_is_trashed(user, conv.conversation_id) is False, (
        "precondition: the ownership-scoped check cannot see this row"
    )
    assert agent_sessions.conversation_id_is_retired(conv.conversation_id) is True

    assert chat_repository.append_message(
        user, AGENT, conv.conversation_id, {"role": "user", "content": "HIJACK"}
    ) is None
    assert chat_repository.sync_transcript(
        user, conv.conversation_id, [{"role": "user", "content": "HIJACK"}], agent_id=AGENT
    ) == 0
    assert chat_repository.append_ui_event(
        user, AGENT, conv.conversation_id, {"role": "status", "content": "chrome"}
    ) is None

    conv.refresh_from_db()
    assert _rows(conv.conversation_id) == [], "a hard-deleted thread accepted new rows"
    assert conv.student_id is None, "a tombstone was handed a new owner"
    assert conv.ui_events == [], "a tombstone's chrome was replaced"
    assert other.pk != user.pk


@pytest.mark.django_db
def test_get_or_create_session_does_not_claim_a_retired_row(user):
    cid = "sess-1-grok-abcdef123456"
    chat_repository.append_message(user, AGENT, cid, {"role": "user", "content": "SECRET"})
    _retire(user, cid, purge=True)
    before = ChatConversation.objects.get(conversation_id=cid)

    agent_sessions.get_or_create_session(
        user, cid, agent_id=AGENT, title="Whatever", student=None
    )

    after = ChatConversation.objects.get(conversation_id=cid)
    assert after.title == before.title
    assert after.snippet == before.snippet
    assert after.agent_id == before.agent_id
    assert after.purged_at == before.purged_at


@pytest.mark.django_db
def test_a_stale_write_after_a_purge_is_a_defined_refusal(client, user):
    """Non-regression guard for the report's own reproduction.

    The browser holds a conversation id across a Settings purge (the same
    stale-state shape as the cross-seat switch). That turn cannot be stored —
    the thread is gone — but it must be a *refusal the client can see*, not a
    200 that pretends it landed, and not a 500.
    """
    cid = "sess-1-grok-abcdef123456"
    _send(client, cid, ("SECRET", "reply"))
    client.post("/settings/chats/action/", {"action": "archive", "agent_id": AGENT})
    client.post("/settings/chats/action/", {"action": "empty_trash"})

    stale = client.post(
        f"/chat/thread/?agent={AGENT}",
        data=json.dumps({"conversation_id": cid, "message": {"role": "user", "content": "again"}}),
        content_type="application/json",
    )
    assert stale.status_code == 409, stale.content
    assert _rows(cid) == [], "a retired thread accepted a composer turn"

    read = client.get(f"/chat/thread/?agent={AGENT}&conversation_id={cid}")
    assert read.status_code == 200
    assert read.json()["session_missing"] is True
    assert read.json()["messages"] == []


def client_for(user) -> Client:
    c = Client()
    c.login(username=user.username, password="pw")
    return c


def _allocate(client, agent: str, task_id: str | None = None) -> dict:
    body = {"task_id": task_id} if task_id else {}
    resp = client.post(
        f"/v1/agents/{agent}/sessions/",
        data=json.dumps(body),
        content_type="application/json",
    )
    assert resp.status_code == 200, resp.content
    return resp.json()


def _send(client, cid: str, texts: tuple[str, ...], agent: str = AGENT):
    for role, text in zip(("user", "assistant") * len(texts), texts):
        resp = client.post(
            f"/chat/thread/?agent={agent}",
            data=json.dumps({"conversation_id": cid, "message": {"role": role, "content": text}}),
            content_type="application/json",
        )
        assert resp.status_code == 200, resp.content


# --------------------------------------------------------------------------- #
# The file is a cache: ``session_id`` picks the file, ``conversation_id``
# is only recorded inside it. Nothing here may change which file a caller
# writes to — the point is to pin the contract that keeps it that way.
# --------------------------------------------------------------------------- #


@pytest.mark.django_db
def test_session_id_picks_the_file_and_conversation_id_does_not(user, tmp_path, monkeypatch):
    key = chat_store.user_key_for(user)
    base = tmp_path / "chats"
    monkeypatch.setenv(chat_store.ENV_CHAT_DIR, str(base))
    agent = "layout-invariant"
    default_cid = chat_store.conversation_id_for(user, agent)
    other_cid = "conv-layout-invariant-777777"

    # A caller that resolved its own thread's stem writes its own file.
    stem = chat_store.session_stem_for_conversation(key, agent, other_cid, base_dir=base)
    chat_store.save(
        key,
        agent,
        [{"role": "user", "content": "mine"}],
        conversation_id=other_cid,
        session_id=stem,
        base_dir=base,
        mirror_db=False,
    )
    assert (base / "active" / key / f"{agent}__{other_cid}.json").is_file()
    assert not (base / "active" / key / f"{agent}.json").exists(), (
        "a stamped conversation_id pulled the write onto the default file"
    )

    # The same conversation_id with no session_id is the default file, and
    # stamping it does not move the write. This is the documented meaning of
    # the empty session_id, not an accident.
    chat_store.save(
        key,
        agent,
        [{"role": "user", "content": "default turn"}],
        conversation_id=default_cid,
        base_dir=base,
        mirror_db=False,
    )
    assert (base / "active" / key / f"{agent}.json").is_file()
    assert json.loads((base / "active" / key / f"{agent}.json").read_text())["conversation_id"] == (
        default_cid
    )
    # …and the other conversation's transcript is still its own.
    mine = json.loads((base / "active" / key / f"{agent}__{other_cid}.json").read_text())
    assert [m["content"] for m in mine["messages"]] == ["mine"]
