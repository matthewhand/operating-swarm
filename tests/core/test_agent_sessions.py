"""REQ-105: Django-backed sessions scoped to one agent."""

from django.contrib.auth import get_user_model

from swarm.core import chat_store
from swarm.core.agent_sessions import (
    DEFAULT_TITLE,
    NEW_TITLE,
    create_empty_session,
    ensure_default_session,
    list_agent_sessions,
    persist_allocated_session,
    title_and_snippet,
)
from swarm.core.chat_compact import compact_backlog
from swarm.models import ConversationSummary


def _user(db, name="sess-op"):
    return get_user_model().objects.create_user(username=name, password="pw")


def test_title_and_snippet_ignore_status_lines():
    title, snippet = title_and_snippet(
        [
            {"role": "status", "content": "Connecting…"},
            {"role": "user", "content": "first question about bees"},
            {"role": "assistant", "content": "bees make honey"},
        ]
    )
    assert title.startswith("first question")
    assert snippet == "bees make honey"


def test_default_session_migrates_existing_transcript(db, tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    user = _user(db)
    cid = chat_store.conversation_id_for(user, "codey")
    chat_store.save(
        chat_store.user_key_for(user),
        "codey",
        [{"role": "user", "content": "remember this"}, {"role": "assistant", "content": "ok"}],
        conversation_id=cid,
    )
    row = ensure_default_session(user, "codey")
    assert row.conversation_id == cid
    assert row.agent_id == "codey"
    assert row.title == "remember this"
    assert row.snippet == "ok"
    listed = list_agent_sessions(user, "codey")
    assert [item.conversation_id for item in listed] == [cid]


def test_create_n_sessions_lists_only_that_agent(db, tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    user = _user(db)
    ensure_default_session(user, "codey")
    a = create_empty_session(user, "codey", title="Notes")
    b = create_empty_session(user, "codey", title="Later")
    other = create_empty_session(user, "stewie", title="Other")
    ids = {row.conversation_id for row in list_agent_sessions(user, "codey")}
    assert a.conversation_id in ids
    assert b.conversation_id in ids
    assert other.conversation_id not in ids
    assert all(row.agent_id == "codey" for row in list_agent_sessions(user, "codey"))
    empty = create_empty_session(user, "codey")
    assert empty.title == NEW_TITLE
    assert empty.snippet == ""


def test_scale_out_allocate_appears_in_picker(db, tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    user = _user(db, "scale-op")
    persist_allocated_session(user, "worker", "task-1-worker-alpha", empty=True)
    persist_allocated_session(user, "worker", "task-1-worker-beta", empty=True)
    ids = {row.conversation_id for row in list_agent_sessions(user, "worker")}
    assert "task-1-worker-alpha" in ids
    assert "task-1-worker-beta" in ids


def test_compact_does_not_leak_across_sessions(db, tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    user = _user(db, "compact-sess")
    first = create_empty_session(user, "jeeves", title="Alpha")
    second = create_empty_session(user, "jeeves", title="Beta")
    messages = [
        {"role": "user", "content": "alpha question"},
        {"role": "assistant", "content": "alpha answer"},
    ]
    row, _raw = compact_backlog(
        user=user,
        conversation_id=first.conversation_id,
        agent_id="jeeves",
        messages=messages,
        summarizer=lambda items, **_kwargs: "LLM digest of the compacted range.",
    )
    assert ConversationSummary.objects.filter(conversation_id=first.conversation_id).exists()
    assert not ConversationSummary.objects.filter(conversation_id=second.conversation_id).exists()

    # The summary is bound to the compacted conversation, not merely "some
    # conversation". A filter that matched one row while the row was attached
    # to the other would satisfy the two assertions above.
    assert row.conversation.conversation_id == first.conversation_id
    assert row.body == "LLM digest of the compacted range."

    # The last line here used to be `assert DEFAULT_TITLE or first.title`.
    # `or` returns its first operand, and `DEFAULT_TITLE` is a non-empty
    # string constant ("Session 1"), so the expression was a constant truth
    # value: it could not fail, and it asserted nothing about `first` at all
    # -- the name it read was never evaluated. Replaced with the property the
    # line was reaching for: compacting one session leaves both sessions'
    # identities alone.
    #
    # Nothing else in this file asserted that an explicit `title=` survives
    # `create_empty_session`, so this is new coverage, not a restatement.
    # (`test_schedule_session_retitle_skips_non_default_titles` below covers
    # the *other* half of the same contract: that a curated title is not
    # overwritten by a later retitle pass.)
    first.refresh_from_db()
    second.refresh_from_db()
    assert first.title == "Alpha", f"compaction rewrote the title to {first.title!r}"
    assert second.title == "Beta", f"the sibling session's title became {second.title!r}"
    assert first.agent_id == second.agent_id == "jeeves"
    assert first.conversation_id != second.conversation_id
    assert ConversationSummary.objects.filter(conversation=first).count() == 1
    assert ConversationSummary.objects.filter(conversation=second).count() == 0


def test_default_title_is_a_renderable_label(db, tmp_path, monkeypatch):
    """`DEFAULT_TITLE` stays a non-empty stored sentinel, distinct from `NEW_TITLE`.

    `get_or_create_session` stores `title or DEFAULT_TITLE`, so an empty
    constant writes an empty title. The picker no longer renders that sentinel
    as the visible name; the stored value still has to be a real label so the
    retitle gate can tell a defaulted row from a new empty one.
    """
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    user = _user(db, "default-title")
    row = create_empty_session(user, "jeeves", title="")
    assert row.title, "create_empty_session stored an empty title for an untitled session"
    assert row.title == NEW_TITLE, (
        f"an untitled session should fall back to NEW_TITLE, got {row.title!r}"
    )
    assert DEFAULT_TITLE.strip(), (
        "DEFAULT_TITLE must be a visible stored sentinel; get_or_create_session "
        "writes it verbatim when a session has no title yet"
    )
    assert DEFAULT_TITLE != NEW_TITLE, (
        "a new empty session and a defaulted one must be distinguishable, or "
        "#731's retitle gate cannot tell them apart"
    )


def test_picker_labels_come_from_canonical_messages_without_a_write(db, tmp_path, monkeypatch):
    """Placeholder rows must not share one title, and listing must not restamp them.

    The picker used to render every untitled conversation as "Session 1".
    A stored user line is the name; an assistant-only thread uses its first
    line; a row with no message text gets a stable id suffix. The stored
    title and ``updated_at`` stay put — opening the list is not activity.
    """
    from datetime import timedelta

    from django.utils import timezone

    from swarm.core.agent_sessions import session_to_dict
    from swarm.models import ChatConversation, ChatMessage

    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    user = _user(db, "labels-2324")
    empty = ChatConversation.objects.create(
        student=user,
        conversation_id="sess-labels-aaaaaa",
        agent_id="jeeves",
        title=DEFAULT_TITLE,
        snippet="",
    )
    named = ChatConversation.objects.create(
        student=user,
        conversation_id="sess-labels-bbbbbb",
        agent_id="jeeves",
        title=DEFAULT_TITLE,
        snippet="",
    )
    assistant_only = ChatConversation.objects.create(
        student=user,
        conversation_id="sess-labels-cccccc",
        agent_id="jeeves",
        title=NEW_TITLE,
        snippet="",
    )
    curated = ChatConversation.objects.create(
        student=user,
        conversation_id="sess-labels-dddddd",
        agent_id="jeeves",
        title="Orchard notes",
        snippet="kept preview",
    )
    past = timezone.now() - timedelta(days=2)
    ChatConversation.objects.filter(pk=empty.pk).update(updated_at=past, created_at=past)
    ChatMessage.objects.create(conversation=named, sender="user", content="plan the orchard visit")
    ChatMessage.objects.create(
        conversation=assistant_only, sender="assistant", content="the greenhouse is ready"
    )
    ChatMessage.objects.create(conversation=curated, sender="user", content="different opener")
    ChatMessage.objects.create(
        conversation=curated, sender="assistant", content="should not replace the preview", produced_by="other-seat"
    )

    empty.refresh_from_db()
    named.refresh_from_db()
    assistant_only.refresh_from_db()
    curated.refresh_from_db()
    stamps = {
        row.conversation_id: (row.updated_at, row.title, row.snippet)
        for row in (empty, named, assistant_only, curated)
    }

    first = list_agent_sessions(user, "jeeves", include_default=False)
    second = list_agent_sessions(user, "jeeves", include_default=False)
    assert [row.conversation_id for row in first] == [row.conversation_id for row in second]
    assert len(first) == 4

    presented = {row.conversation_id: session_to_dict(row) for row in first}
    assert presented["sess-labels-bbbbbb"]["title"] == "plan the orchard visit"
    assert presented["sess-labels-cccccc"]["title"] == "the greenhouse is ready"
    assert presented["sess-labels-dddddd"]["title"] == "Orchard notes"
    assert presented["sess-labels-dddddd"]["snippet"] == "kept preview"
    empty_title = presented["sess-labels-aaaaaa"]["title"]
    assert empty_title != DEFAULT_TITLE
    assert empty_title != presented["sess-labels-bbbbbb"]["title"]
    assert "aaaaaa" in empty_title
    assert presented["sess-labels-aaaaaa"]["updated_at"] != presented["sess-labels-bbbbbb"]["updated_at"]
    assert presented["sess-labels-aaaaaa"]["empty"] is True
    assert presented["sess-labels-bbbbbb"]["empty"] is False

    for row in (empty, named, assistant_only, curated):
        row.refresh_from_db()
        updated_at, title, snippet = stamps[row.conversation_id]
        assert row.updated_at == updated_at
        assert row.title == title
        assert row.snippet == snippet
        assert row.chat_messages.filter(produced_by="other-seat").count() == (
            1 if row.conversation_id == curated.conversation_id else 0
        )

    opened = len(list_agent_sessions(user, "jeeves"))
    assert len(list_agent_sessions(user, "jeeves")) == opened


# ---- #731: session retitling via tiny/auxiliary override chain ----

def test_schedule_session_retitle_skips_non_default_titles(db, monkeypatch):
    """Sessions already carrying a curated title are never retitled."""
    from swarm.core import agent_sessions
    from swarm.models import ChatConversation

    chat = ChatConversation.objects.create(
        student=_user(db, "retitle-owner-a"),
        conversation_id="agt-jeeves-731a",
        title="Quarterly planning",
        agent_id="jeeves",
    )
    scheduled = []
    monkeypatch.setattr(agent_sessions, "_schedule_background_task", lambda fn: scheduled.append(fn))

    agent_sessions.schedule_session_retitle(chat)
    assert scheduled == []  # curated title → no work scheduled


def test_schedule_session_retitle_schedules_for_default_titles(db, monkeypatch):
    from swarm.core import agent_sessions
    from swarm.models import ChatConversation

    owner = _user(db, "retitle-owner-b")
    for title in ("", "Session 1", "New session"):
        chat = ChatConversation.objects.create(
            student=owner,
            conversation_id=f"agt-jeeves-731-{abs(hash(title)) % 99999}",
            title=title,
            agent_id="jeeves",
        )
        scheduled = []
        monkeypatch.setattr(agent_sessions, "_schedule_background_task", lambda fn: scheduled.append(fn))
        agent_sessions.schedule_session_retitle(chat)
        assert len(scheduled) == 1, f"title={title!r} should schedule a retitle"


def test_perform_session_retitle_uses_tiny_chain_and_persists(db, monkeypatch):
    """The retitle pass generates via the tiny chain and writes a clipped title."""
    from swarm.core import agent_sessions
    from swarm.models import ChatConversation

    chat = ChatConversation.objects.create(
        student=_user(db, "retitle-owner-c"),
        conversation_id="agt-jeeves-731c",
        title="",
        agent_id="jeeves",
    )

    captured = {}
    def fake_generate_session_title(messages):
        captured["messages"] = messages
        return "Philosophers Chat Plan"

    monkeypatch.setattr(
        "swarm.core.llm_assist.generate_session_title", fake_generate_session_title
    )

    agent_sessions.perform_session_retitle(
        chat.conversation_id,
        messages=[{"role": "user", "content": "lets plan the philosophers chat"}],
    )

    chat.refresh_from_db()
    assert chat.title == "Philosophers Chat Plan"
    assert captured["messages"][0]["role"] == "user"


def test_schedule_session_retitle_treats_raw_truncation_as_uncurated(db, monkeypatch):
    """touch_session stamps the first-line truncation — that is still raw."""
    from swarm.core import agent_sessions
    from swarm.models import ChatConversation

    messages = [{"role": "user", "content": "hey help me debug the flask app startup"}]
    raw_title, _ = agent_sessions.title_and_snippet(messages)

    chat = ChatConversation.objects.create(
        student=_user(db, "retitle-owner-d"),
        conversation_id="agt-jeeves-731d",
        title=raw_title,  # what touch_session just stamped
        agent_id="jeeves",
    )
    scheduled = []
    monkeypatch.setattr(agent_sessions, "_schedule_background_task", lambda fn: scheduled.append(fn))
    agent_sessions.schedule_session_retitle(chat, messages=messages)
    assert len(scheduled) == 1, "raw truncation title must still be retitled"


def test_history_reuses_replacement_and_protects_explicit_sessions(db, tmp_path, monkeypatch):
    import uuid
    from django.utils import timezone
    from swarm.core.agent_sessions import get_or_create_session, session_to_dict

    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    user = _user(db)
    retired = ensure_default_session(user, "alpha")
    retired.purged_at = timezone.now()
    retired.save()
    replacement = ensure_default_session(user, "alpha")
    assert replacement.pk != retired.pk
    assert all(ensure_default_session(user, "alpha").pk == replacement.pk for _ in range(4))
    blank = get_or_create_session(user, str(uuid.uuid4()), agent_id="alpha")
    assert session_to_dict(blank)["unused_browser_session"]
    assert not session_to_dict(blank, active_ids=[blank.pk])["unused_browser_session"]
    assert not session_to_dict(create_empty_session(user, "alpha"))["unused_browser_session"]
    from swarm.models import ChatJob

    job = ChatJob.objects.create(
        owner=user, conversation=blank, request_id=uuid.uuid4(), model="test", lease_expires_at=timezone.now(),
    )
    assert not session_to_dict(blank)["unused_browser_session"]
    job.delete()
    uncertain = get_or_create_session(user, "abcd1234-abcdefghij", agent_id="alpha")
    assert not session_to_dict(uncertain)["unused_browser_session"]
    blank.title = "Keep me"
    assert not session_to_dict(blank)["unused_browser_session"]


def test_history_get_is_read_only_on_new_seat(api_client, db, tmp_path, monkeypatch):
    from swarm.models import ChatConversation

    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    user = _user(db)
    api_client.force_authenticate(user=user)
    for _ in range(3):
        response = api_client.get("/v1/agents/codey/sessions/")
        assert response.status_code == 200
        assert response.json()["sessions"] == []
    assert not ChatConversation.objects.filter(student=user).exists()


def test_project_read_reopens_unpersisted_replacement(api_client, db, tmp_path, monkeypatch):
    from django.utils import timezone
    from swarm.models import ChatConversation

    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    user = _user(db)
    user.is_staff = True
    user.save(update_fields=["is_staff"])
    api_client.force_authenticate(user=user)
    retired = ensure_default_session(user, "project-agy")
    retired.purged_at = timezone.now()
    retired.save()
    url = "/v1/agents/project-agy/sessions/"
    address = api_client.get(url).json()["default_conversation_id"]
    assert address and address != retired.pk
    assert api_client.get(url, {"conversation_id": address}).json()["conversation_id"] == address
    assert not ChatConversation.objects.filter(conversation_id=address).exists()
    assert api_client.get(url, {"conversation_id": retired.pk}).status_code == 404
    ChatConversation.objects.create(
        conversation_id=address, student=user, agent_id="project-agy", purged_at=timezone.now(),
    )
    next_address = api_client.get(url).json()["default_conversation_id"]
    assert next_address and next_address not in {address, retired.pk}
    assert api_client.get(url).json()["default_conversation_id"] == next_address
    assert not ChatConversation.objects.filter(conversation_id=next_address).exists()
    assert api_client.get(url, {"conversation_id": address}).status_code == 404
