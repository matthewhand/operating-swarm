"""Exact live session selection in the opt-in terminal view."""

from __future__ import annotations

import asyncio
from unittest.mock import Mock
from uuid import uuid4

import pytest

from swarm.tui import client, omp_live

AGENT = "cli_agent"
ORIGIN = "http://localhost:8000"
B = omp_live.Binding("sid-b", "conv-b")
A = omp_live.Binding("sid-a", "conv-a")


def receipt(body, **changes):
    return {
        "id": str(uuid4()), "kind": "cli", "native_provider": "omp",
        "request_id": body["request_id"], "agent_id": AGENT,
        "conversation_id": "conv-b", "status": "queued", **changes,
    }


@pytest.mark.parametrize("change", [
    {"id": None}, {"id": "same"}, {"conversation_id": "first"},
    {"agent_id": "elsewhere"}, {"kind": "other"}, {"native_provider": "pi"},
    {"request_id": "another"}, {"status": "completed", "output_text": ""},
])
def test_refuse_malformed_or_unrelated_receipt_and_no_replay(monkeypatch, change):
    submit = Mock(side_effect=lambda body, **_kw: receipt(body, **change))
    monkeypatch.setattr(client, "create_native_chat_job", submit)
    turn = omp_live.Turn(AGENT, ORIGIN, B)
    with pytest.raises(client.SwarmApiError):
        turn.submit("test")
    with pytest.raises(client.SwarmApiError):
        turn.submit("test")
    submit.assert_called_once()
    assert not turn.reply


@pytest.mark.parametrize("row", [
    {"id": "sid-b", "conversation_id": "other"},
    {"id": "other", "conversation_id": "conv-b"},
    {"id": "sid-a"}, {"id": " ", "conversation_id": "conv-a"},
])
def test_refuse_ambiguous_picker(monkeypatch, row):
    monkeypatch.setattr(client, "list_live_omp_sessions", Mock(return_value=[
        {"id": "sid-b", "conversation_id": "conv-b"}, row,
    ]))
    with pytest.raises(client.SwarmApiError):
        omp_live.available(AGENT, ORIGIN)


def test_reopen_rejects_default_thread(monkeypatch):
    monkeypatch.setattr(client, "fetch_thread", Mock(return_value=client.AgentThread(AGENT, "default", [])))
    with pytest.raises(client.SwarmApiError):
        omp_live.transcript(AGENT, ORIGIN, B)


def test_reject_changed_poll_target(monkeypatch):
    accepted = {}

    def submit(body, **_kwargs):
        accepted.update(receipt(body))
        return accepted

    monkeypatch.setattr(client, "create_native_chat_job", submit)
    turn = omp_live.Turn(AGENT, ORIGIN, B)
    turn.submit("test")
    for change in ({"id": str(uuid4())}, {"conversation_id": "conv-a"}):
        monkeypatch.setattr(client, "fetch_chat_job", Mock(return_value={
            **accepted, "status": "completed", "output_text": "wrong", **change,
        }))
        with pytest.raises(client.SwarmApiError):
            turn.check()
        assert not turn.reply


@pytest.mark.parametrize("provider", ["omp", "pi"])
@pytest.mark.parametrize("case", ["success", "lost-submit", "lost-poll", "stale", "delayed-history"])
@pytest.mark.asyncio
async def test_interactive_selection_draft_isolation_and_reopen(monkeypatch, case, provider):
    pytest.importorskip("textual")
    from textual.widgets import Input, Select, Static

    from swarm.tui.omp_app import LiveOmpApp

    a = omp_live.Binding("sid-a", "conv-a", provider, "a" * 64 if provider == "pi" else "")
    b = omp_live.Binding("sid-b", "conv-b", provider, "b" * 64 if provider == "pi" else "")
    accepted, calls, reads = {}, [], []
    history_ready = False
    def submit(body, **kwargs):
        calls.append(body)
        assert kwargs["base_url"] == ORIGIN
        if case == "stale":
            raise client.SwarmApiStatusError("Unavailable", status=404)
        accepted.update(receipt(body, native_provider=provider))
        if case == "lost-submit":
            raise client.SwarmApiError("Response unavailable")
        return accepted

    def poll(job, **_kwargs):
        reads.append(job)
        if case == "lost-poll" and len(reads) == 1:
            raise client.SwarmApiError("Poll unavailable")
        return {**accepted, "status": "completed", "output_text": "answer-B"}

    def thread(*, agent, conversation_id, base_url):
        assert base_url == ORIGIN
        rows = []
        if conversation_id == b.conversation_id:
            rows.append(client.ThreadMessage("assistant", "answer-B"))
            if accepted and (case != "delayed-history" or history_ready):
                rows.append(client.ThreadMessage("assistant", "answer-B", message_id=accepted["id"].replace("-", "")))
        return client.AgentThread(agent, conversation_id, rows)

    monkeypatch.setattr(omp_live, "available", lambda *_: [a, b])
    monkeypatch.setattr(client, "create_native_chat_job", submit)
    monkeypatch.setattr(client, "fetch_chat_job", poll)
    monkeypatch.setattr(client, "fetch_thread", thread)
    app = LiveOmpApp(AGENT, ORIGIN, provider)
    async with app.run_test(size=(98, 26)) as pilot:
        async def settle():
            await pilot.pause()
            for _ in range(60):
                if not app.busy:
                    return
                await asyncio.sleep(0.025)
            pytest.fail("terminal did not settle")
        await settle()
        picker, composer = app.query_one(Select), app.query_one(Input)
        assert composer.disabled and not app.current
        picker.value = b
        await settle()
        assert app.current == b and not composer.disabled
        await pilot.press("h", "i", "enter")
        await settle()
        assert len(calls) == 1
        assert calls[0] == {
            "agent_id": AGENT, "native_session_id": "sid-b", "provider": provider,
            **({"expected_binding_tag": b.tag} if provider == "pi" else {}),
            "expected_conversation_id": "conv-b", "request_id": calls[0]["request_id"],
            "input": "hi",
        }
        if case != "success":
            assert composer.value == "hi"
        history_ready = True
        await pilot.press("ctrl+r")
        await settle()
        if case in ("lost-submit", "stale"):
            assert composer.value == "hi" and not reads
            assert composer.disabled == (case == "lost-submit")
        else:
            assert composer.value == "" and not composer.disabled
            assert "answer-B" in str(app.query_one("#messages", Static).renderable)
            assert reads == [accepted["id"]] * (2 if case == "lost-poll" else 1)
        picker.value = a
        await settle()
        assert not composer.value and "answer-B" not in str(app.query_one("#messages", Static).renderable)
        composer.value = "draft-A"
        picker.value = b
        await settle()
        assert composer.value == ("hi" if case in ("lost-submit", "stale") else "")
        assert len(calls) == 1


def test_live_terminal_requires_explicit_seat_and_no_other_mode(monkeypatch):
    import typer

    from swarm.tui import cli

    no_terminal = Mock(side_effect=AssertionError("unexpected app launch"))
    monkeypatch.setattr(cli, "_require_terminal", no_terminal)
    for kwargs in ({}, {"agent": " "}, {"agent": AGENT, "once": True},
                   {"agent": AGENT, "as_json": True}, {"agent": AGENT, "acpx_session": "other"}):
        with pytest.raises(typer.BadParameter):
            cli.tui_cmd(live_omp=True, **kwargs)
        with pytest.raises(typer.BadParameter):
            cli.tui_cmd(live_pi=True, **kwargs)
    with pytest.raises(typer.BadParameter):
        cli.tui_cmd(live_pi=True, live_omp=True, agent=AGENT)
    no_terminal.assert_not_called()


@pytest.mark.parametrize("state", ["failed", "cancelled", "interrupted"])
@pytest.mark.asyncio
async def test_terminal_failure_reopens_history_and_keeps_the_draft(monkeypatch, state):
    pytest.importorskip("textual")
    from textual.widgets import Input, Select, Static

    from swarm.tui.omp_app import LiveOmpApp

    accepted = {}

    def submit(body, **_kwargs):
        accepted.update(receipt(body))
        return accepted

    def poll(*_args, **_kwargs):
        return {**accepted, "status": state, "error": "Capacity unavailable"}

    submitter, reader = Mock(side_effect=submit), Mock(side_effect=poll)
    history = Mock(return_value=client.AgentThread(AGENT, "conv-b", [client.ThreadMessage("user", "earlier")]))
    monkeypatch.setattr(omp_live, "available", lambda *_: [B])
    monkeypatch.setattr(client, "create_native_chat_job", submitter)
    monkeypatch.setattr(client, "fetch_chat_job", reader)
    monkeypatch.setattr(client, "fetch_thread", history)
    app = LiveOmpApp(AGENT, ORIGIN)
    async with app.run_test(size=(110, 28)) as pilot:
        await pilot.pause()
        app.query_one(Select).value = B
        await pilot.pause()
        await pilot.press("h", "i", "enter")
        await pilot.pause()
        composer = app.query_one(Input)
        notice = str(app.query_one("#notice", Static).renderable)
        assert state in notice and accepted["id"] in notice and "Capacity unavailable" in notice
        assert composer.value == "hi"
        await pilot.press("ctrl+r")
        await pilot.pause()
        assert "earlier" in str(app.query_one("#messages", Static).renderable)
        assert composer.value == "hi"
        assert composer.disabled == (state == "interrupted")
        submitter.assert_called_once()
        reader.assert_called_once()
        assert history.call_count >= 3
        await pilot.press("ctrl+q")
        assert not app.is_running
