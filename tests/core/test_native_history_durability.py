"""Remote history is durable across cold loads, failed cache refreshes and stale sockets."""
from unittest.mock import Mock

import pytest
from asgiref.sync import async_to_sync

from swarm.chat.conversations_mixin import ConversationsMixin
from swarm.consumers import IN_MEMORY_CONVERSATIONS, IN_MEMORY_UI_EVENTS, _conversation_cache_key
from swarm.core import chat_db, chat_repository, chat_store, remotes
from swarm.core.native_session_history import NativeHistoryUnavailable, first_turn_history, native_session_history
from swarm.models import ChatConversation

pytestmark = pytest.mark.django_db(transaction=True)
SEAT = "remote_harness"
CID = "remote-hermes-demo"
PARAMS = {"remote": "hermes", "session_id": "demo", "target": "demo", "op": "send"}


@pytest.fixture
def owner(tmp_path, monkeypatch, django_user_model):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    config = {"remotes": {"hermes": {"base_url": "https://example.invalid"}}}
    monkeypatch.setattr(remotes, "load_raw_config", lambda *args, **kwargs: (config, None))
    user = django_user_model.objects.create_user(username="remote-user")
    yield user
    drop_cache(user)


def drop_cache(owner):
    key = _conversation_cache_key(owner, CID)
    IN_MEMORY_CONVERSATIONS.pop(key, None)
    IN_MEMORY_UI_EVENTS.pop(key, None)


def socket(owner):
    consumer = ConversationsMixin()
    consumer.user = owner
    consumer.active_agent = consumer.default_blueprint = SEAT
    consumer.conversation_id = CID
    consumer.messages = async_to_sync(consumer.fetch_conversation)(CID)
    return consumer


def test_empty_disconnect_keeps_deliberate_clear(owner, monkeypatch):
    chat_repository.clear_thread(owner, CID, agent_id=SEAT)
    client = socket(owner)
    async_to_sync(client.save_conversation)(CID, [])
    async_to_sync(client.delete_conversation)(CID)
    read = Mock(return_value=[{"role": "assistant", "content": "before clear"}])
    monkeypatch.setattr("swarm.core.remote_impls.hermes.read_hermes_recent_turns", read)
    assert native_session_history(owner, "remote:hermes", CID, None) == []
    read.assert_not_called()
    assert ChatConversation.objects.get(pk=CID).context_meta["native_history_cleared"]


def test_cold_load_preserves_native_origin(owner):
    prefix = {"role": "assistant", "content": "imported", "native_prefix": True}
    chat_repository.sync_transcript(owner, CID, [prefix], agent_id=SEAT, session_id=CID)
    assert chat_db.load_db_thread(owner, CID)[0][0]["native_prefix"] is True
    record = chat_store.load(chat_store.user_key_for(owner), SEAT, conversation_id=CID, session_id=CID)
    assert record["messages"][0]["native_prefix"] is True


@pytest.mark.parametrize("already_cleared", [False, True])
def test_stale_disconnect_cannot_restore_a_previous_generation(owner, already_cleared):
    if already_cleared:
        chat_repository.clear_thread(owner, CID, agent_id=SEAT)
    client = socket(owner)
    async_to_sync(client.save_conversation)(CID, [{"role": "user", "content": "old"}])
    drop_cache(owner)
    stale = socket(owner)
    assert [row["content"] for row in stale.messages] == ["old"]
    chat_repository.clear_thread(owner, CID, agent_id=SEAT)
    drop_cache(owner)
    fresh = socket(owner)
    async_to_sync(fresh.save_conversation)(CID, [{"role": "user", "content": "new"}])
    async_to_sync(stale.save_conversation)(CID, stale.messages)
    assert [row["content"] for row in socket(owner).messages] == ["new"]
    drop_cache(owner)
    assert [row["content"] for row in socket(owner).messages] == ["new"]


@pytest.mark.parametrize("mode", ["hydrate", "import"])
def test_interrupted_clear_cannot_migrate_stale_json(owner, client, monkeypatch, mode):
    chat_repository.sync_transcript(owner, CID, [{"role": "user", "content": "old"}],
                                    agent_id=SEAT, session_id=CID)
    key = chat_store.user_key_for(owner)
    stale = chat_store.load(key, SEAT, session_id=CID, conversation_id=CID)
    assert stale["messages"][0]["content"] == "old"
    with monkeypatch.context() as patch:
        patch.setattr(chat_store, "save", Mock(side_effect=OSError("interrupted cache write")))
        with pytest.raises(OSError):
            chat_repository.clear_thread(owner, CID, agent_id=SEAT)
    drop_cache(owner)
    if mode == "import":
        assert not chat_db.mirror_json_record_to_django(key, SEAT, stale, user=owner)
    else:
        client.force_login(owner)
        probe = Mock(side_effect=AssertionError("cleared history must not be fetched"))
        monkeypatch.setattr("swarm.core.remote_impls.hermes.read_hermes_recent_turns", probe)
        for limit in (10, None):
            params = {"agent": "remote:hermes", "conversation_id": CID}
            if limit:
                params["limit"] = limit
            result = client.get("/chat/thread/", params)
            assert result.status_code == 200
            assert result.json()["messages"] == []
        probe.assert_not_called()
    assert not ChatConversation.objects.get(pk=CID).chat_messages.exists()


def test_first_turn_carries_the_entire_selected_history(owner, monkeypatch):
    rows = [{"role": "assistant", "content": str(i)} for i in range(46)]
    read = Mock(return_value=rows)
    monkeypatch.setattr("swarm.core.remote_impls.hermes.read_hermes_recent_turns", read)
    assert len(native_session_history(owner, "remote-hermes", CID, 12)) == 12
    full = first_turn_history(owner, CID, PARAMS)
    turns = [dict(item, native_prefix=True) for item in full]
    turns.append({"role": "user", "content": "new"})
    chat_repository.sync_transcript(owner, CID, turns, agent_id=SEAT, session_id=CID)
    drop_cache(owner)
    assert [row["content"] for row in socket(owner).messages] == [str(i) for i in range(46)] + ["new"]


def test_native_read_rechecks_ownership_after_network_wait(owner, monkeypatch, django_user_model):
    other = django_user_model.objects.create_user(username="different-user")

    def read(*args, **kwargs):
        ChatConversation.objects.update_or_create(
            conversation_id=CID, defaults={"student": other, "agent_id": SEAT},
        )
        return [{"role": "assistant", "content": "stale"}]

    monkeypatch.setattr("swarm.core.remote_impls.hermes.read_hermes_recent_turns", read)
    assert native_session_history(owner, "remote:hermes", CID, None) == []
    with pytest.raises(NativeHistoryUnavailable):
        first_turn_history(owner, CID, PARAMS)


def test_unknown_agent_prefix_is_not_a_remote(owner, monkeypatch):
    read = Mock(return_value=[{"role": "assistant", "content": "wrong agent"}])
    monkeypatch.setattr("swarm.core.remote_impls.hermes.read_hermes_recent_turns", read)
    assert native_session_history(owner, "custom:hermes", CID, None) == []
    read.assert_not_called()


def remote_socket(owner):
    from unittest.mock import AsyncMock

    from swarm.consumers import DjangoChatConsumer

    chat = DjangoChatConsumer()
    chat.user = owner
    chat.active_agent = chat.default_blueprint = SEAT
    chat.conversation_id = CID
    chat.messages = async_to_sync(chat.fetch_conversation)(CID)
    chat.send = AsyncMock()
    chat.send_error_message = AsyncMock()
    chat.respond_with_blueprint = AsyncMock()
    chat._emit_new_cli_session_notice = AsyncMock()
    chat._remote_ask_user_bridge = Mock(return_value=None)
    return chat


def submit(chat, params):
    async_to_sync(chat._run_chat_turn_body)({"client_send_id": "attempt"}, "new", SEAT, params)


def test_failed_commit_is_not_replayed_on_disconnect(owner, monkeypatch):
    read = Mock(return_value=[{"role": "assistant", "content": "before"}])
    monkeypatch.setattr("swarm.core.remote_impls.hermes.read_hermes_recent_turns", read)
    chat = remote_socket(owner)
    with monkeypatch.context() as patch:
        patch.setattr(chat_repository, "sync_transcript", Mock(side_effect=OSError("no storage")))
        submit(chat, PARAMS)
    chat.respond_with_blueprint.assert_not_awaited()
    chat.send_error_message.assert_awaited_once()
    assert chat.messages == [] and chat.ui_events == []
    async_to_sync(chat.save_conversation)(CID, chat.messages)
    drop_cache(owner)
    assert not ChatConversation.objects.get(pk=CID).chat_messages.exists()


def test_committed_send_survives_cache_export_failure(owner, monkeypatch):
    monkeypatch.setattr("swarm.core.remote_impls.hermes.read_hermes_recent_turns", Mock(return_value=[]))
    chat = remote_socket(owner)
    with monkeypatch.context() as patch:
        patch.setattr(chat_repository, "refresh_cache", Mock(side_effect=OSError("cache unavailable")))
        submit(chat, PARAMS)
    chat.respond_with_blueprint.assert_awaited_once()
    chat.send_error_message.assert_not_awaited()
    async_to_sync(chat.save_conversation)(CID, chat.messages)
    drop_cache(owner)
    assert [row["content"] for row in socket(owner).messages] == ["new"]


@pytest.mark.parametrize("failure", ["retired", "seat", "session", "target", "owner"])
def test_existing_remote_socket_refuses_changed_binding(owner, monkeypatch, django_user_model, failure):
    from django.utils.timezone import now

    chat_repository.sync_transcript(owner, CID, [{"role": "user", "content": "before"}], agent_id=SEAT)
    chat = remote_socket(owner)
    params = dict(PARAMS)
    row = ChatConversation.objects.get(pk=CID)
    if failure == "retired":
        row.trashed_at = now()
    elif failure == "seat":
        row.agent_id = "another"
    elif failure == "owner":
        row.student = django_user_model.objects.create_user(username="other")
    elif failure == "target":
        params["target"] = "other"
    else:
        params.update(session_id="other", target="other")
    row.save()
    submit(chat, params)
    chat.respond_with_blueprint.assert_not_awaited()
    chat.send_error_message.assert_awaited_once()
    assert [turn["content"] for turn in chat.messages] == ["before"]
    assert list(row.chat_messages.values_list("content", flat=True)) == ["before"]


def test_remote_disconnect_does_not_take_another_seat(owner):
    ChatConversation.objects.create(conversation_id=CID, student=owner, agent_id="other")
    chat = socket(owner)
    async_to_sync(chat.save_conversation)(CID, [])
    async_to_sync(chat.delete_conversation)(CID)
    assert ChatConversation.objects.get(pk=CID).agent_id == "other"


def test_cache_mirror_cannot_reanimate_a_cleared_generation(owner):
    chat_repository.sync_transcript(owner, CID, [{"role": "user", "content": "old"}], agent_id=SEAT, session_id=CID)
    key = chat_store.user_key_for(owner)
    stale = chat_store.load(key, SEAT, session_id=CID, conversation_id=CID)
    chat_repository.clear_thread(owner, CID, agent_id=SEAT)
    assert chat_repository.persist_from_cache_record(key, SEAT, stale)
    assert not ChatConversation.objects.get(pk=CID).chat_messages.exists()


@pytest.mark.parametrize("raw_seat", [None, "remote:hermes", "remote-hermes"])
def test_idle_native_tab_cannot_overwrite_a_clear(owner, raw_seat):
    chat_repository.sync_transcript(owner, CID, [{"role": "user", "content": "before"}], agent_id=SEAT)
    tab = ConversationsMixin()
    tab.user = owner
    tab.active_agent = tab.default_blueprint = raw_seat
    tab.conversation_id = CID
    tab.messages = async_to_sync(tab.fetch_conversation)(CID)
    assert [r["content"] for r in tab.messages] == ["before"]
    chat_repository.clear_thread(owner, CID, agent_id=SEAT)
    async_to_sync(tab.save_conversation)(CID, tab.messages)
    drop_cache(owner)
    row = ChatConversation.objects.get(pk=CID)
    assert row.agent_id == SEAT and not row.chat_messages.exists()
    assert row.context_meta["native_history_cleared"]


@pytest.mark.parametrize("raw_seat", ["remote:openwebui", "remote-openwebui"])
def test_idle_wrong_remote_cannot_change_seat(owner, raw_seat):
    chat_repository.sync_transcript(owner, CID, [{"role": "user", "content": "before"}], agent_id=SEAT)
    tab = ConversationsMixin()
    tab.user = owner
    tab.active_agent = tab.default_blueprint = raw_seat
    tab.conversation_id = CID
    tab.messages = async_to_sync(tab.fetch_conversation)(CID)
    assert not tab.messages
    assert async_to_sync(tab.save_conversation)(CID, tab.messages) is False
    row = ChatConversation.objects.get(pk=CID)
    assert row.agent_id == SEAT
    assert list(row.chat_messages.values_list("content", flat=True)) == ["before"]


@pytest.mark.parametrize("omitted", ["op", "remote", "", None])
def test_implicit_native_fields_do_not_bypass_prefix(owner, monkeypatch, omitted):
    read = Mock(return_value=[{"role": "assistant", "content": "earlier"}])
    monkeypatch.setattr("swarm.core.remote_impls.hermes.read_hermes_recent_turns", read)
    chat = remote_socket(owner)
    params = {**PARAMS, "name": "hermes"}
    if omitted:
        del params[omitted]
    else:
        params["remote"] = omitted
    submit(chat, params)
    chat.respond_with_blueprint.assert_awaited_once()
    read.assert_called_once()
    assert [turn["content"] for turn in chat.messages] == ["earlier", "new"]


@pytest.mark.parametrize("changes", [
    {"session_id": None, "target": "elsewhere"},
    {"session_id": "", "new_session": True},
    {"remote": "openwebui", "session_id": None},
    {"remote": "other", "session_id": "demo"},
    {"remote": "hermes", "session_id": "demo", "session": "elsewhere"},
])
def test_native_reconnect_cannot_redirect_existing_transcript(owner, changes):
    chat_repository.sync_transcript(owner, CID, [{"role": "user", "content": "before"}], agent_id=SEAT)
    chat = remote_socket(owner)
    submit(chat, {**PARAMS, **changes})
    chat.respond_with_blueprint.assert_not_awaited()
    chat.send_error_message.assert_awaited_once()
    assert [turn["content"] for turn in chat.messages] == ["before"]


def test_reconnect_with_only_matching_target_preserves_history(owner, monkeypatch):
    read = Mock(return_value=[{"role": "assistant", "content": "earlier"}])
    monkeypatch.setattr("swarm.core.remote_impls.hermes.read_hermes_recent_turns", read)
    chat = remote_socket(owner)
    submit(chat, {"remote": "hermes", "target": "demo"})
    read.assert_called_once()
    assert chat.respond_with_blueprint.await_args.kwargs["params"]["session_id"] == "demo"
    assert [turn["content"] for turn in chat.messages] == ["earlier", "new"]


def test_reconnect_cannot_reinterpret_hyphenated_session_as_named_instance(owner, monkeypatch):
    from swarm.core.native_session_history import composer_route

    cid = "remote-hermes-west-demo"
    config = {"remotes": {"hermes": {}, "hermes-west": {"kind": "hermes"}}}
    monkeypatch.setattr(remotes, "load_raw_config", lambda: (config, None))
    read = Mock(return_value=[])
    monkeypatch.setattr("swarm.core.remote_impls.hermes.read_hermes_recent_turns", read)
    chat = remote_socket(owner)
    chat.conversation_id = cid
    chat.messages = async_to_sync(chat.fetch_conversation)(cid)
    submit(chat, {**PARAMS, "target": "west-demo", "session_id": "west-demo"})
    chat.respond_with_blueprint.assert_awaited_once()
    assert ChatConversation.objects.get(pk=cid).context_meta["native_remote_id"] == "hermes"
    assert composer_route.get() is None
    other = remote_socket(owner)
    other.conversation_id = cid
    other.messages = async_to_sync(other.fetch_conversation)(cid)
    submit(other, {**PARAMS, "remote": "hermes-west"})
    other.respond_with_blueprint.assert_not_awaited()
    other.send_error_message.assert_awaited_once()
    assert read.call_count == 1


def test_native_named_instance_requires_authenticated_user_before_normalization(monkeypatch):
    from swarm.core.native_session_history import NativeHistoryUnavailable, check_native_binding

    monkeypatch.setattr("swarm.core.remotes.load_raw_config", lambda: ({}, None))
    route = {"remote": "hermes_demo", "session_id": "synthetic"}
    with pytest.raises(NativeHistoryUnavailable):
        check_native_binding("remote-hermes_demo-synthetic", route, user=None)
    assert route == {"remote": "hermes_demo", "session_id": "synthetic"}


def test_selected_openmuse_task_native_history_is_owner_checked(owner, monkeypatch, client):
    cid = "remote-openmuse-task-one"
    cfg = {"remotes": {"openmuse": {"kind":"openmuse", "base_url":"http://example.invalid"}}}
    monkeypatch.setattr(remotes, "load_raw_config", lambda *a, **kw: (cfg, None))
    read = Mock(return_value=[{"role":"user","content":"original"},{"role":"assistant","content":"reply"}])
    monkeypatch.setattr("swarm.core.remote_impls.openmuse.read_openmuse_recent_turns", read, raising=False)
    client.force_login(owner)
    res = client.get("/chat/thread/", {"agent":"remote:openmuse","conversation_id":cid})
    assert res.status_code == 200
    assert [row["content"] for row in res.json()["messages"]] == ["original","reply"]
    read.assert_called_once_with("openmuse","task-one",timeout=12.0,strict=True)
    chat_repository.clear_thread(owner,cid,agent_id=SEAT)
    read.reset_mock()
    res = client.get("/chat/thread/", {"agent":"remote:openmuse","conversation_id":cid})
    assert res.status_code == 200 and res.json()["messages"] == []
    read.assert_not_called()


def test_openmuse_failed_native_read_is_visible_not_blank(owner, monkeypatch, client):
    cid = "remote-openmuse-task-one"
    cfg = {"remotes": {"openmuse": {"kind":"openmuse","base_url":"http://example.invalid"}}}
    monkeypatch.setattr(remotes, "load_raw_config", lambda *a, **kw: (cfg,None))
    monkeypatch.setattr("swarm.core.remote_impls.openmuse.read_openmuse_recent_turns",
        Mock(side_effect=remotes.RemoteError("offline")), raising=False)
    client.force_login(owner)
    res = client.get("/chat/thread/", {"agent":"remote:openmuse","conversation_id":cid})
    assert res.status_code == 502
    assert res.json()["error"] == "openmuse_history_unavailable"


@pytest.mark.parametrize("kind,module", [("openmuse","openmuse"),("trueforge","trueforge")])
def test_remote_task_and_expert_first_turn_seed_exact_native_history(owner, monkeypatch, kind, module):
    cid = "remote-"+kind+"-native-1"
    cfg = {"remotes": {kind: {"kind":kind,"base_url":"http://example.invalid"}}}
    monkeypatch.setattr(remotes, "load_raw_config", lambda *a, **kw: (cfg,None))
    reader = Mock(return_value=[{"role":"user","content":"original"},
                                {"role":"assistant","content":"reply"}])
    monkeypatch.setattr(f"swarm.core.remote_impls.{module}.read_{module}_recent_turns", reader)
    rows = first_turn_history(owner,cid,{"remote":kind,"session_id":"native-1","target":"native-1","op":"send"})
    assert [r["content"] for r in rows] == ["original","reply"]
    reader.assert_called_once_with(kind,"native-1",timeout=12.0,strict=True)


@pytest.mark.parametrize("kind", ["openmuse","trueforge"])
def test_shared_preview_cannot_read_native_task_or_expert_history(owner, monkeypatch, django_user_model, client, kind):
    preview = django_user_model.objects.create_user(username="swarm-anon-preview")
    cfg = {"remotes": {kind: {"kind":kind,"base_url":"http://example.invalid"}}}
    monkeypatch.setattr(remotes,"load_raw_config",lambda *a, **kw:(cfg,None))
    reader = Mock(side_effect=AssertionError("shared preview must not read native history"))
    monkeypatch.setattr(f"swarm.core.remote_impls.{kind}.read_{kind}_recent_turns",reader)
    client.force_login(preview)
    result = client.get("/chat/thread/",{"agent":f"remote:{kind}","conversation_id":f"remote-{kind}-native"})
    assert result.status_code in (200,403)
    if result.status_code == 200:
        assert result.json()["messages"] == []
    reader.assert_not_called()


@pytest.mark.parametrize("kind", ["openmuse", "trueforge"])
def test_cached_native_history_requires_private_owner_and_exact_instance(owner, monkeypatch, client, kind):
    instance = f"{kind}-west"
    cid = f"remote-{instance}-native"
    config = {"remotes": {
        instance: {"kind": kind, "base_url": "http://example.invalid"},
        f"{kind}-east": {"kind": kind, "base_url": "http://example.invalid"},
    }}
    monkeypatch.setattr(remotes, "load_raw_config", lambda *args, **kwargs: (config, None))
    chat_repository.sync_transcript(owner, cid, [{"role": "user", "content": "Owned cached turn"}],
                                    agent_id=SEAT, session_id=cid)
    ChatConversation.objects.filter(pk=cid).update(context_meta={"native_remote_id": instance})
    client.force_login(owner)
    path = "/chat/thread/"
    exact = {"agent": f"remote:{instance}", "conversation_id": cid}
    response = client.get(path, exact)
    assert response.status_code == 200
    assert response.json()["messages"][0]["content"] == "Owned cached turn"
    assert client.get(path, {**exact, "agent": f"remote:{kind}-east"}).status_code == 409

    from swarm import middleware
    monkeypatch.setattr(middleware, "is_shared_preview_user", lambda user: user.pk == owner.pk)
    for agent in (exact["agent"], SEAT):
        denied = client.get(path, {**exact, "agent": agent})
        assert denied.status_code == 403
        assert "Owned cached turn" not in denied.content.decode()
