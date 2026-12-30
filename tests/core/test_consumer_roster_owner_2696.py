"""Consumer-owned roster dispatch with fake adapters and real session metadata."""
# Imported pytest fixtures intentionally retain their names.
# ruff: noqa: F811
import asyncio
import json
from contextlib import asynccontextmanager
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from swarm.consumers import DjangoChatConsumer
from swarm.core import cli_sessions, team_rosters
from swarm.core import team_roster_executor as ex
from swarm.core.cli_run_registry import bind_run_owner, current_run_owner, reset_run_owner
from tests.core.test_mixed_cli_roster_dispatch import _registry_of
from tests.test_consumers import consumer, mock_scope, mock_user  # noqa: F401

pytestmark = [pytest.mark.asyncio, pytest.mark.django_db(transaction=True)]
CLI_NAMES = ("codex", "agy")
AMBIENT = {"user_key": "u900", "agent_id": "ambient-seat", "conversation_id": "ambient-thread"}


def frame(team="team-a", target="all"):
    return json.dumps({
        "message": f"marker-{team}", "blueprint": team,
        "params": {"team": team, "target": target, "user_key": "u999",
                   "agent_id": "caller-selected-owner", "conversation_id": "caller-selected-thread"},
    })


async def receive_in_owned_context(chat, payload):
    """Inspect restoration in the SAME task that called receive()."""
    token = bind_run_owner(dict(AMBIENT))
    try:
        try:
            await chat.receive(payload)
        finally:
            assert current_run_owner() == AMBIENT
    finally:
        reset_run_owner(token)


@pytest.fixture
def rig(consumer, monkeypatch):
    from swarm.blueprints.common import cli_fusion_support

    def make_chat(pk=101, conversation="owner-thread", chat=None):
        chat = chat or DjangoChatConsumer()
        chat.user = SimpleNamespace(pk=pk, is_authenticated=True)
        chat.scope = {"user": chat.user, "url_route": {"kwargs": {"conversation_id": conversation}}}
        chat.conversation_id = conversation
        chat.messages = []
        chat.ui_events = []
        chat.default_blueprint = None
        chat.active_agent = ""
        chat._apply_company_route = AsyncMock(side_effect=lambda blueprint, params: (blueprint, params))
        for name in ("send", "close", "_persist_composer_send", "_emit_new_cli_session_notice",
                     "save_conversation", "respond_with_roster_run", "respond_with_team_stub",
                     "send_error_message"):
            monkeypatch.setattr(chat, name, AsyncMock())
        for name in ("respond_with_blueprint", "respond_with_default_model"):
            monkeypatch.setattr(chat, name, AsyncMock(side_effect=AssertionError("unexpected non-roster dispatch")))
        return chat

    monkeypatch.setattr("swarm.consumers.render_to_string", lambda *args, **kwargs: "<div></div>")
    monkeypatch.setattr("swarm.demo.is_demo_mode", lambda: False)
    monkeypatch.setattr("swarm.consumers.swarm_allow_anonymous", lambda *_: False)
    rosters = {
        team: {"id": team, "name": team, "members": [
            {"id": name, "name": name, "kind": "cli", "role": "default", "source": f"cli:{name}"}
            for name in CLI_NAMES
        ]}
        for team in ("team-a", "team-b")
    }
    monkeypatch.setattr(ex, "resolve_roster", rosters.get)
    monkeypatch.setattr(team_rosters, "resolve_roster", rosters.get)
    monkeypatch.setattr(ex, "_load_config", lambda _: {})

    @asynccontextmanager
    async def no_workspace(_member_id):
        yield None

    monkeypatch.setattr(cli_fusion_support, "async_cli_turn_workdir", no_workspace)
    state = SimpleNamespace(chat=make_chat(chat=consumer), make_chat=make_chat,
                            reply=lambda name: f"reply-{name}")
    registry = _registry_of(monkeypatch, lambda name: state.reply(name))
    for name, adapter in registry.adapters.items():
        original = adapter.run

        async def run(*args, _original=original, _name=name, **kwargs):
            result = await _original(*args, **kwargs)
            return replace(result, session_id=f"native-{_name}")

        adapter.run = run
    state.registry = registry
    return state


def stored(team, cli, user="u101", conversation="owner-thread"):
    return cli_sessions.get_cli_session(user, team, cli, conversation_id=conversation)


def assert_finished(chat):
    assert chat._fan_out_handles() == {}
    assert getattr(chat, "active_turns", {}) == {}
    chat.respond_with_team_stub.assert_not_awaited()
    chat.respond_with_blueprint.assert_not_awaited()
    chat.respond_with_default_model.assert_not_awaited()


async def test_receive_binds_each_leg_and_persists_under_the_team(rig):
    await receive_in_owned_context(rig.chat, frame())
    assert len(rig.registry.ran) == 2
    assert {item[0] for item in rig.registry.ran} == set(CLI_NAMES)
    assert {(o["user_key"], o["agent_id"], o["conversation_id"]) for o in rig.registry.owners} == {
        ("u101", name, "owner-thread") for name in CLI_NAMES
    }
    for name in CLI_NAMES:
        assert stored("team-a", name) == f"native-{name}"
        assert stored("team-b", name) is None
        assert stored(f"team-a#{name}", name) is None
    rig.chat.respond_with_roster_run.assert_awaited_once()
    assert_finished(rig.chat)


async def test_same_socket_keeps_each_admitted_seat_after_an_await(rig):
    entered, release = asyncio.Event(), asyncio.Event()

    async def persist_gate():
        if rig.chat._current_turn().agent_id == "team-a#codex":
            entered.set()
            await release.wait()

    rig.chat._persist_composer_send.side_effect = persist_gate
    first = asyncio.create_task(receive_in_owned_context(rig.chat, frame("team-a", "codex")))
    try:
        await asyncio.wait_for(entered.wait(), timeout=3)
        await asyncio.wait_for(receive_in_owned_context(rig.chat, frame("team-b", "agy")), timeout=3)
        assert rig.chat.active_agent == "team-b"
        assert rig.registry.started == ["agy"]
    finally:
        release.set()
        await asyncio.wait_for(first, timeout=3)
    assert set(rig.registry.started) == {"codex", "agy"}
    assert stored("team-a", "codex") == "native-codex"
    assert stored("team-b", "agy") == "native-agy"
    assert stored("team-b", "codex") is None
    assert stored("team-a#codex", "codex") is None
    assert_finished(rig.chat)


async def test_overlapping_users_and_conversations_keep_separate_owners(rig):
    other = rig.make_chat(pk=202, conversation="other-thread")
    entered, release = asyncio.Event(), asyncio.Event()

    async def hold(_name):
        if len(rig.registry.started) == 4:
            entered.set()
        await release.wait()
        return "fixture answer"

    rig.reply = hold
    tasks = [asyncio.create_task(receive_in_owned_context(chat, frame()))
             for chat in (rig.chat, other)]
    try:
        await asyncio.wait_for(entered.wait(), timeout=3)
        assert len(rig.registry.ran) == 4
    finally:
        release.set()
        await asyncio.wait_for(asyncio.gather(*tasks), timeout=3)
    assert {(o["user_key"], o["agent_id"], o["conversation_id"]) for o in rig.registry.owners} == {
        (user, name, thread) for user, thread in (("u101", "owner-thread"), ("u202", "other-thread"))
        for name in CLI_NAMES
    }
    for chat in (rig.chat, other):
        assert_finished(chat)


@pytest.mark.parametrize("gap", ["ownerless", "anonymous", "conversation", "seat"])
async def test_unresolved_identity_never_reaches_an_adapter(rig, gap):
    payload = json.loads(frame())
    if gap == "ownerless":
        rig.chat.user.pk = None
    elif gap == "anonymous":
        rig.chat.user.is_authenticated = False
    elif gap == "conversation":
        rig.chat.conversation_id = ""
    else:
        payload.pop("blueprint")
        rig.chat.active_agent = ""
    await receive_in_owned_context(rig.chat, json.dumps(payload))
    assert rig.registry.started == []
    rig.chat.respond_with_roster_run.assert_not_awaited()
    if gap == "anonymous":
        rig.chat.close.assert_awaited_once()
    else:
        rig.chat.send_error_message.assert_awaited()
    assert_finished(rig.chat)


async def test_member_failure_restores_the_calling_task_owner(rig):
    async def fail(_name):
        raise RuntimeError("synthetic adapter failure")
    rig.reply = fail
    await receive_in_owned_context(rig.chat, frame())
    assert set(rig.registry.started) == set(CLI_NAMES)
    assert all(o["user_key"] == "u101" for o in rig.registry.owners)
    assert_finished(rig.chat)


async def test_cancelled_receive_restores_its_own_context_and_handles(rig):
    entered, never_release = asyncio.Event(), asyncio.Event()
    async def hold(_name):
        entered.set()
        await never_release.wait()
        return "must not publish"
    rig.reply = hold
    task = asyncio.create_task(receive_in_owned_context(rig.chat, frame()))
    try:
        await asyncio.wait_for(entered.wait(), timeout=3)
        assert rig.registry.started
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=3)
    rig.chat.respond_with_roster_run.assert_not_awaited()
    assert_finished(rig.chat)


@pytest.mark.parametrize("cancel", [False, True])
async def test_failed_denial_delivery_leaves_no_handle(rig, cancel):
    rig.chat.conversation_id = ""
    rig.chat.send_error_message.side_effect = (
        asyncio.CancelledError() if cancel else RuntimeError("socket closed")
    )
    if cancel:
        with pytest.raises(asyncio.CancelledError):
            await receive_in_owned_context(rig.chat, frame())
    else:
        await receive_in_owned_context(rig.chat, frame())
    assert rig.registry.started == []
    assert_finished(rig.chat)


@pytest.mark.parametrize("matching", [True, False])
async def test_browser_roster_without_blueprint_uses_only_its_team_thread(rig, matching):
    # The browser sends params.team and subscribes to team-<id>. It has no
    # connection or message blueprint, including after a reload.
    conversation = "team-team-a" if matching else "team-team-b"
    chat = rig.make_chat(conversation=conversation)
    chat.active_agent = "stale"
    payload = json.loads(frame())
    payload.pop("blueprint")
    payload.update(kind="chat.send", conversationId=conversation)
    await receive_in_owned_context(chat, json.dumps(payload))

    if matching:
        assert len(rig.registry.ran) == len(CLI_NAMES)
        chat.respond_with_roster_run.assert_awaited_once()
        for name in CLI_NAMES:
            assert stored(conversation, name, conversation=conversation) == f"native-{name}"
            assert stored("stale", name, conversation=conversation) is None
    else:
        assert rig.registry.started == []
        chat.respond_with_roster_run.assert_not_awaited()
        chat.send_error_message.assert_awaited()
    assert_finished(chat)


@pytest.mark.parametrize("target", ["departed", "codex,departed"])
async def test_missing_recipient_never_retargets_or_fakes_an_answer(rig, target):
    await receive_in_owned_context(rig.chat, frame(target=target))
    assert not rig.registry.ran
    rig.chat.send_error_message.assert_awaited_once()
    assert "recipient" in rig.chat.send_error_message.await_args.args[1].lower()
    rig.chat.respond_with_roster_run.assert_not_awaited()
    assert_finished(rig.chat)


async def test_deleted_roster_never_echoes_a_direct_request(rig):
    await receive_in_owned_context(rig.chat, frame(team="removed", target="codex"))
    assert not rig.registry.ran
    rig.chat.send_error_message.assert_awaited_once()
    assert "recipient" in rig.chat.send_error_message.await_args.args[1].lower()
    assert_finished(rig.chat)


@pytest.mark.parametrize("block", [False, True])
async def test_receive_checks_actual_leg_quota_before_dispatch(rig, monkeypatch, block):
    from swarm.core import usage_guardrails as guard

    name = CLI_NAMES[-1]
    rule = guard.ProviderQuotaLimit(
        provider_id=name, soft_warning=0, fanout_hard_stop=0 if block else 50,
    )
    monkeypatch.setattr(guard, "get_quota_limits", lambda: ({name: rule}, None))
    await receive_in_owned_context(rig.chat, frame())
    if block:
        assert not rig.registry.ran
        rig.chat.send_error_message.assert_awaited_once()
        assert name in rig.chat.send_error_message.await_args.args[1]
        rig.chat.respond_with_roster_run.assert_not_awaited()
    else:
        assert len(rig.registry.ran) == 2
        assert any(f"Provider {name} nearing limit" in str(call) for call in rig.chat.send.await_args_list)
    assert_finished(rig.chat)


async def test_socket_shared_session_cap_rolls_back_both_legs(rig, monkeypatch, tmp_path):
    from swarm.core import usage_guardrails as guard
    from swarm.core.usage_store import estimate_text

    monkeypatch.setenv("SWARM_USAGE_DB", str(tmp_path / "usage.sqlite"))
    guard.set_quota_limits(session_limit=guard.SessionQuotaLimit(
        max_tokens=2 * estimate_text("marker-team-a"),
    ))
    await receive_in_owned_context(rig.chat, frame())
    assert not rig.registry.ran
    rig.chat.send_error_message.assert_awaited_once()
    assert "token limit" in rig.chat.send_error_message.await_args.args[1]
    assert guard.get_default_ledger().session_totals("owner-thread")["tokens"] == 0
    assert_finished(rig.chat)


@pytest.mark.parametrize("seat", [None, "example-seat"])
async def test_interactive_socket_debits_once_and_rejects_replay(rig, monkeypatch, tmp_path, seat):
    from swarm.core import usage_guardrails as guard

    monkeypatch.setenv("SWARM_USAGE_DB", str(tmp_path / "usage.sqlite"))
    chat = rig.chat

    async def answer(*_args, **_kwargs):
        chat.messages.append({"role": "assistant", "content": "synthetic answer"})

    respond = AsyncMock(side_effect=answer)
    if seat is None:
        chat.respond_with_default_model = respond
    else:
        chat.respond_with_blueprint = respond
    for _ in range(2):
        await chat._run_chat_turn_body(
            {"client_send_id": "one"}, "synthetic question", seat, {"provider": "sample"},
        )
    respond.assert_awaited_once()
    chat.send_error_message.assert_awaited_once()
    assert "already admitted" in chat.send_error_message.await_args.args[1]
    chat._persist_composer_send.assert_awaited_once()
    ledger = guard.get_default_ledger()
    assert ledger.provider_totals("sample")["tokens"] > 0
    assert ledger.session_totals("owner-thread")["tokens"] == ledger.provider_totals("sample")["tokens"]
