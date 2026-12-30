import asyncio
import base64
import hashlib
import json
import os
import socket
import sys
import threading
import uuid
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest

pytest.importorskip("textual")

from textual.widgets import Input, Static

from swarm.tui.acpx_seat import (
    AcpxAcknowledgementUnknown,
    AcpxSeat,
    AcpxSeatError,
    AcpxTranscript,
)
from swarm.tui.app import TuiApp
from swarm.tui.client import RailSeat


def frame(seat, seq, kind, request, **fields):
    cursor = (
        base64.urlsafe_b64encode(json.dumps([seat.record_id, seq]).encode())
        .decode()
        .rstrip("=")
    )
    return {"cursor": cursor, "type": kind, "requestId": request, **fields}


def message(seat, seq, request, text, kind="agent_message_chunk", native=None):
    return frame(
        seat,
        seq,
        "message",
        request,
        message={
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": native or seat.native_id,
                "update": {
                    "sessionUpdate": kind,
                    "content": {"type": "text", "text": text},
                },
            },
        },
    )


@pytest.fixture
def seat(tmp_path):
    seat = AcpxSeat(
        tmp_path,
        "demo",
        str(uuid.uuid4()),
        "native-demo",
        "example-model",
        "Agent",
        (),
        tmp_path,
        False,
        "fixture acp",
    )
    sessions = tmp_path / ".acpx" / "sessions"
    sessions.mkdir(parents=True)
    (sessions / f"{seat.record_id}.json").write_text(
        json.dumps(
            {
                "acpx_record_id": seat.record_id,
                "acp_session_id": seat.native_id,
                "agent_command": seat.agent_command,
                "name": seat.name,
                "cwd": str(seat.cwd),
                "closed": False,
            }
        )
    )
    return seat


class FakeOwner:
    """A controlled stand-in for the ACPX owner, including admission and turn order."""

    def __init__(self, seat, mode):
        self.mode = mode
        self.active = "A"
        self.pending = []
        self.order = ["A started"]
        self.wire = []
        self.generation = 7
        home_key = hashlib.sha256(os.fsencode(seat.home)).hexdigest()[:10]
        key = hashlib.sha256(seat.record_id.encode()).hexdigest()[:24]
        self.dir = Path("/tmp") / f"acpx-{home_key}"
        self.dir.mkdir(mode=0o700)
        self.endpoint = self.dir / f"{key}.sock"
        self.server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.server.bind(str(self.endpoint))
        self.server.listen()
        self.server.settimeout(2)
        leases = seat.home / ".acpx" / "queues"
        leases.mkdir()
        (leases / f"{key}.lock").write_text(
            json.dumps(
                {
                    "sessionId": "other-record"
                    if mode == "wrong-session"
                    else seat.record_id,
                    "pid": os.getpid(),
                    "socketPath": str(self.endpoint),
                    "ownerGeneration": self.generation,
                    "sessionWatch": True,
                }
            )
        )

    def accept_once(self):
        with self.server.accept()[0] as client, client.makefile("rb") as reader:
            request = json.loads(reader.readline())
            self.wire.append(request)
            ack = {
                "type": "error" if self.mode == "rejected" else "accepted",
                "ownerGeneration": request["ownerGeneration"],
                "requestId": "wrong-request"
                if self.mode == "wrong-ack"
                else request["requestId"],
            }
            if self.mode in {"accept", "lost-ack"}:
                assert self.active == "A"
                self.pending.append(request["requestId"])
                self.order.append("B queued")
            if self.mode != "lost-ack":
                client.sendall(json.dumps(ack).encode() + b"\n")

    def finish_a(self):
        assert self.active == "A" and len(self.pending) == 1
        self.order.append("A completed")
        self.active = self.pending.pop(0)
        self.order.append("B started")
        return self.active

    def close(self):
        self.server.close()
        self.endpoint.unlink()
        self.dir.rmdir()


def shown(app, selector):
    return str(app.query_one(selector, Static).renderable)


@pytest.mark.skipif(
    not sys.platform.startswith("linux"), reason="Linux ACPX owner credentials"
)
@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["accept", "wrong-session", "rejected", "wrong-ack"])
async def test_tui_acpx_drafts_and_queue_owner(seat, mode, monkeypatch):
    events = asyncio.Queue()
    detached = asyncio.Event()

    async def watch(_seat):
        try:
            while True:
                yield await events.get()
        finally:
            detached.set()

    monkeypatch.setattr(AcpxSeat, "events", watch)
    owner = FakeOwner(seat, mode)
    thread = None
    if mode != "wrong-session":
        thread = threading.Thread(target=owner.accept_once, daemon=True)
        thread.start()
    try:
        app = TuiApp([RailSeat(seat.record_id, seat.project, "cli", "acpx")], acpx=seat)
        async with app.run_test(size=(112, 32)) as pilot:
            await events.put(frame(seat, 1, "turn_started", "A"))
            await events.put(message(seat, 2, "A", "First reply"))
            for _ in range(50):
                await pilot.pause(0.02)
                if shown(app, "#acpx-status") == "Working":
                    break
            assert shown(app, "#acpx-status") == "Working"
            assert "First reply" in shown(app, "#chat-body")
            composer = app.query_one("#composer", Input)
            composer.value = "B follow-up"
            await pilot.press("enter")
            for _ in range(50):
                await pilot.pause(0.02)
                if not app._acpx_sending:
                    break
            assert not app._acpx_sending

            if mode != "accept":
                assert composer.value == "B follow-up"
                expected = "Awaiting confirmation" if mode == "wrong-ack" else "Working"
                assert shown(app, "#acpx-status") == expected
                assert "accepted by ACPX" not in shown(app, "#acpx-notice")
                assert not owner.pending
                if mode == "wrong-session":
                    assert not owner.wire
                if mode == "rejected":
                    thread.join(timeout=2)
                    owner.mode = "accept"
                    thread = threading.Thread(target=owner.accept_once, daemon=True)
                    thread.start()
                    await pilot.press("enter")
                    for _ in range(50):
                        await pilot.pause(0.02)
                        if not app._acpx_sending:
                            break
                    assert not composer.value
                    assert len(owner.wire) == 2 and len(owner.pending) == 1
                    assert owner.wire[0]["requestId"] != owner.wire[1]["requestId"]
                return

            assert not composer.value
            assert shown(app, "#acpx-notice") == "Follow-up accepted by ACPX."
            assert owner.order == ["A started", "B queued"]
            assert owner.active == "A"
            request = owner.wire[0]
            assert request["type"] == "submit_prompt"
            assert request["message"] == "B follow-up"
            assert request["ownerGeneration"] == owner.generation
            assert request["permissionMode"] == "deny-all"
            assert request["nonInteractivePermissions"] == "deny"
            assert request["promptRetries"] == 0
            assert request["waitForCompletion"] is False
            assert request["resumePolicy"] == "same-session-only"
            await pilot.pause(0.1)
            assert shown(app, "#acpx-status") == "Queued"
            await events.put(message(seat, 3, "A", " continues"))
            seq = 4
            await events.put(
                frame(seat, seq, "turn_result", "A", result={"status": "completed"})
            )
            request_id = owner.finish_a()
            await events.put(frame(seat, seq + 1, "turn_started", request_id))
            await events.put(message(seat, seq + 2, request_id, "Second reply"))
            for _ in range(50):
                await pilot.pause(0.02)
                if "Second reply" in shown(app, "#chat-body"):
                    break
            assert shown(app, "#acpx-status") == "Working"
            assert "First reply continues" in shown(app, "#chat-body")
            assert shown(app, "#chat-body").index("Turn completed") < shown(
                app, "#chat-body"
            ).index("Second reply")
            assert owner.order == ["A started", "B queued", "A completed", "B started"]
            await pilot.press("ctrl+q")
        assert detached.is_set()
        assert owner.active == request_id
        assert len(owner.wire) == 1
    finally:
        if thread is not None:
            thread.join(timeout=2)
        owner.close()


@pytest.mark.skipif(
    not sys.platform.startswith("linux"), reason="Linux ACPX owner credentials"
)
@pytest.mark.asyncio
async def test_lost_ack_blocks_resubmission_until_the_same_turn_is_seen(
    seat, monkeypatch
):
    events = asyncio.Queue()

    async def watch(_seat):
        while True:
            yield await events.get()

    monkeypatch.setattr(AcpxSeat, "events", watch)
    owner = FakeOwner(seat, "lost-ack")
    thread = threading.Thread(target=owner.accept_once, daemon=True)
    thread.start()
    try:
        app = TuiApp([RailSeat(seat.record_id, seat.project, "cli", "acpx")], acpx=seat)
        async with app.run_test(size=(112, 32)) as pilot:
            await events.put(frame(seat, 1, "turn_started", "A"))
            composer = app.query_one("#composer", Input)
            composer.value = "B follow-up"
            await pilot.press("enter")
            for _ in range(50):
                await pilot.pause(0.02)
                if not app._acpx_sending:
                    break
            assert not app._acpx_sending
            assert "acknowledgement unknown" in shown(app, "#acpx-notice")
            assert len(owner.wire) == len(owner.pending) == 1
            request_id = owner.wire[0]["requestId"]
            assert composer.value == "B follow-up"
            await events.put(
                frame(seat, 2, "turn_result", "A", result={"status": "completed"})
            )
            await pilot.press("enter")
            assert not app._acpx_sending, (
                "Unknown admission must not open another connection."
            )
            assert composer.value == "B follow-up"
            assert len(owner.wire) == len(owner.pending) == 1
            assert shown(app, "#acpx-status") == "Awaiting confirmation"
            assert owner.finish_a() == request_id
            await events.put(frame(seat, 3, "turn_started", request_id))
            # Reconciliation clears the draft immediately. The transcript
            # and status widgets repaint together on the next refresh tick.
            for _ in range(50):
                await pilot.pause(0.02)
                if (
                    not composer.value
                    and "You\nB follow-up" in shown(app, "#chat-body")
                    and shown(app, "#acpx-status") == "Working"
                ):
                    break
            assert not composer.value
            assert "confirmed" in shown(app, "#acpx-notice")
            assert shown(app, "#acpx-status") == "Working"
            assert shown(app, "#chat-body").count("You\nB follow-up") == 1
            assert "Awaiting confirmation" not in shown(app, "#acpx-status")
    finally:
        thread.join(timeout=2)
        owner.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("watch_first", [False, True])
@pytest.mark.parametrize("accepted", [False, True])
@pytest.mark.parametrize("edited", [False, True])
async def test_unknown_ack_retains_prompt_and_edited_draft(
    seat, monkeypatch, watch_first, edited, accepted
):
    events = asyncio.Queue()
    received = asyncio.Event()
    entered = threading.Event()
    release = threading.Event()
    calls = []

    async def watch(_seat):
        while True:
            event = await events.get()
            received.set()
            yield event

    def uncertain_submit(_seat, draft, *, request_id=None):
        request_id = request_id or "B"
        calls.append((draft, request_id))
        entered.set()
        assert release.wait(3), "The controlled admission must be released."
        if accepted:
            return request_id
        raise AcpxAcknowledgementUnknown(
            request_id, "Follow-up acknowledgement unknown."
        )

    monkeypatch.setattr(AcpxSeat, "events", watch)
    monkeypatch.setattr(AcpxSeat, "submit", uncertain_submit)
    app = TuiApp([RailSeat(seat.record_id, seat.project, "cli", "acpx")], acpx=seat)
    try:
        async with app.run_test(size=(112, 32)) as pilot:
            await events.put(frame(seat, 1, "turn_started", "A"))
            await pilot.pause()
            await events.put(
                frame(seat, 2, "turn_result", "A", result={"status": "completed"})
            )
            await pilot.pause()
            received.clear()
            composer = app.query_one("#composer", Input)
            composer.value = "B follow-up"
            await pilot.press("enter")
            assert await asyncio.to_thread(entered.wait, 1)
            request_id = calls[0][1]
            assert request_id
            if edited:
                composer.value = "A new draft"
            if watch_first:
                await events.put(frame(seat, 3, "turn_started", request_id))
                await asyncio.wait_for(received.wait(), 1)
                await pilot.pause(0.02)
                assert request_id in app._acpx.observed
            release.set()
            for _ in range(50):
                await pilot.pause(0.02)
                if not app._acpx_sending:
                    break
            assert not app._acpx_sending
            if not watch_first:
                expected = "Accepted" if accepted else "Awaiting confirmation"
                assert app._acpx is not None and app._acpx.status == expected
                # Submission completes before the timer refreshes the widget.
                for _ in range(50):
                    if shown(app, "#acpx-status") == expected:
                        break
                    await pilot.pause(0.02)
                assert shown(app, "#acpx-status") == expected
                expected_draft = (
                    "A new draft" if edited else ("" if accepted else "B follow-up")
                )
                assert composer.value == expected_draft
                if not accepted:
                    await pilot.press("enter")
                    assert calls == [("B follow-up", request_id)]
                await events.put(frame(seat, 3, "turn_started", request_id))
            for _ in range(50):
                await pilot.pause(0.02)
                if (
                    app._acpx_unresolved is None
                    and "You\nB follow-up" in shown(app, "#chat-body")
                    and shown(app, "#acpx-status") == "Working"
                ):
                    break
            assert app._acpx_unresolved is None
            assert composer.value == ("A new draft" if edited else "")
            body = shown(app, "#chat-body")
            assert body.count("You\nB follow-up") == 1
            assert body.index("You\nB follow-up") < body.rindex(seat.agent)
            assert shown(app, "#acpx-status") == "Working"
            assert calls == [("B follow-up", request_id)]
    finally:
        release.set()


def test_unknown_admission_is_distinct_from_acceptance(seat):
    transcript = AcpxTranscript(seat)
    transcript.await_confirmation("B", "B follow-up")
    assert transcript.status == "Awaiting confirmation"
    assert transcript.pending == {}
    assert transcript.ingest(frame(seat, 1, "turn_started", "B"))
    assert transcript.body.count("You\nB follow-up") == 1
    assert not transcript.unconfirmed
    assert transcript.status == "Working"
    assert not transcript.ingest(frame(seat, 1, "turn_started", "B"))
    assert transcript.body.count("You\nB follow-up") == 1


def test_acpx_state_and_transcript_are_record_bound(seat):
    transcript = AcpxTranscript(seat)
    assert transcript.status == "Watching"
    assert transcript.ingest(frame(seat, 1, "turn_started", "A"))
    assert not transcript.ingest(
        message(seat, 2, "A", "THOUGHT", kind="agent_thought_chunk")
    )
    assert not transcript.ingest(message(seat, 3, "A", "TOOL", kind="tool_call"))
    assert not transcript.ingest(message(seat, 4, "A", "WRONG NATIVE", native="other"))
    assert transcript.ingest(message(seat, 5, "A", "Literal [red] α\x1b["))
    assert transcript.ingest(message(seat, 6, "A", "31mβ"))
    assert not transcript.ingest(
        frame(seat, 7, "turn_result", "unrelated", result={"status": "completed"})
    )
    assert not transcript.ingest(message(seat, 6, "A", "DUPLICATE"))
    assert transcript.ingest(
        frame(seat, 8, "turn_result", "A", result={"status": "completed"})
    )
    transcript.accept("A", "Draft")
    assert transcript.status == "Idle"
    assert not transcript.pending
    assert "Literal [red] αβ" in transcript.body
    for hidden in ("THOUGHT", "TOOL", "WRONG NATIVE", "DUPLICATE", "\x1b"):
        assert hidden not in transcript.body
    event = frame(seat, 9, "turn_started", "B")
    event["cursor"] = "bad"
    with pytest.raises(AcpxSeatError, match="identity"):
        transcript.ingest(event)


@pytest.mark.asyncio
@pytest.mark.parametrize("disconnect_first", [True, False])
async def test_lost_ack_with_disconnected_watch_never_retries(
    seat, monkeypatch, disconnect_first
):
    disconnect = asyncio.Event()
    sent = threading.Event()
    release = threading.Event()
    attempts = []

    async def watch(_seat):
        yield frame(seat, 1, "turn_started", "previous")
        await disconnect.wait()

    def uncertain(_seat, draft, *, request_id):
        attempts.append((request_id, draft))
        sent.set()
        assert release.wait(5)
        raise AcpxAcknowledgementUnknown(request_id, "Waiting for confirmation")

    monkeypatch.setattr(AcpxSeat, "events", watch)
    monkeypatch.setattr(AcpxSeat, "submit", uncertain)
    app = TuiApp([RailSeat(seat.record_id, seat.agent, "cli", "acpx")], acpx=seat)
    try:
        async with app.run_test(size=(76, 24)) as pilot:
            composer = app.query_one("#composer", Input)
            composer.value = "One follow-up"
            await pilot.press("enter")
            assert await asyncio.to_thread(sent.wait, 2)
            composer.value = "Edited draft"
            for step in (disconnect_first, not disconnect_first):
                if step:
                    disconnect.set()
                else:
                    release.set()
                for _ in range(60):
                    await pilot.pause(0.02)
                    if not (app._acpx.available if step else app._acpx_sending):
                        break
            assert not app._acpx.available and not app._acpx_sending
            await pilot.pause(0.1)
            assert shown(app, "#acpx-status") == "Blocked"
            assert "disconnected" in shown(app, "#acpx-notice").lower()
            await pilot.press("enter")
            assert "disconnected" in shown(app, "#acpx-notice").lower()
            assert "may have been accepted" in shown(app, "#acpx-notice")
            assert "Waiting" not in shown(app, "#acpx-notice")
            assert composer.value == "Edited draft"
            assert len(attempts) == 1
    finally:
        release.set()


@pytest.mark.asyncio
async def test_read_only_watch_detaches_without_submitting(seat, monkeypatch):
    seat = replace(seat, read_only=True)
    with pytest.raises(AcpxSeatError, match="read-only"):
        seat.submit("blocked")
    detached = asyncio.Event()

    async def watch(_seat):
        try:
            yield frame(seat, 1, "turn_started", "A")
            await asyncio.Event().wait()
        finally:
            detached.set()

    monkeypatch.setattr(AcpxSeat, "events", watch)
    app = TuiApp([RailSeat(seat.record_id, seat.agent, "cli", "acpx")], acpx=seat)
    async with app.run_test() as pilot:
        assert app.query_one("#composer", Input).disabled
        await pilot.press("ctrl+q")
        await asyncio.wait_for(detached.wait(), 2)


@pytest.mark.asyncio
async def test_ctrl_q_still_quits_ordinary_tui(monkeypatch):
    app = TuiApp([])
    exits = []
    async with app.run_test() as pilot:
        monkeypatch.setattr(app, "exit", lambda: exits.append(True))
        await pilot.press("ctrl+q")
        assert exits == [True]


@pytest.mark.skipif(
    not sys.platform.startswith("linux"), reason="Linux ACPX attachment"
)
@pytest.mark.parametrize("command", ["", "    ", None])
def test_attach_rejects_missing_command_before_external_lookup(
    seat, monkeypatch, command
):
    record = seat.home / ".acpx" / "sessions" / f"{seat.record_id}.json"
    data = json.loads(record.read_text())
    data["agent_command"] = command
    record.write_text(json.dumps(data))
    monkeypatch.setattr(Path, "home", lambda: seat.home)
    monkeypatch.setattr(
        "subprocess.run", lambda *_args, **_kw: pytest.fail("unexpected external lookup")
    )
    with pytest.raises(AcpxSeatError, match="scope"):
        AcpxSeat.attach(
            seat.cwd,
            seat.name,
            seat.record_id,
            Path(sys.executable),
            "test",
            None,
            False,
        )


@pytest.mark.skipif(
    not sys.platform.startswith("linux"), reason="Linux ACPX attachment"
)
def test_attach_pins_command_and_rechecks_before_dispatch(seat, monkeypatch):
    record = seat.home / ".acpx" / "sessions" / f"{seat.record_id}.json"
    data = json.loads(record.read_text())
    data["agent_command"] = "fixture acp"
    record.write_text(json.dumps(data))
    monkeypatch.setattr(Path, "home", lambda: seat.home)
    calls = []

    def inspect(args, **kwargs):
        assert kwargs["cwd"] == seat.cwd
        assert kwargs["check"] is True
        calls.append(args)
        if args[1:] == ["--version"]:
            return SimpleNamespace(stdout=b"0.22.0\n")
        assert args[3:] == ["test", "sessions", "show", seat.name]
        return SimpleNamespace(
            stdout=json.dumps(
                {
                    "acpxRecordId": seat.record_id,
                    "acpSessionId": seat.native_id,
                }
            )
        )

    monkeypatch.setattr("subprocess.run", inspect)
    attached = AcpxSeat.attach(
        seat.cwd, seat.name, seat.record_id, Path(sys.executable), "test", None, False
    )
    assert len(calls) == 2
    assert attached.watch_args[3:] == ("test", "sessions", "watch", "-s", seat.name)
    data["agent_command"] = "changed acp"
    record.write_text(json.dumps(data))
    with pytest.raises(AcpxSeatError, match="session changed"):
        attached.submit("Do not send")


@pytest.mark.asyncio
async def test_matching_turn_before_owner_error_prevents_duplicate_draft(
    seat, monkeypatch
):
    events = asyncio.Queue()
    requests = []
    started = threading.Event()
    observed = threading.Event()

    async def watch(_seat):
        yield await events.get()
        observed.set()
        await asyncio.Event().wait()

    def submit(_seat, draft, *, request_id):
        assert draft == "One prompt"
        requests.append(request_id)
        started.set()
        assert observed.wait(5)
        raise AcpxSeatError("Owner error after matching start")

    monkeypatch.setattr(AcpxSeat, "events", watch)
    monkeypatch.setattr(AcpxSeat, "submit", submit)
    app = TuiApp([RailSeat(seat.record_id, seat.agent, "cli", "acpx")], acpx=seat)
    async with app.run_test() as pilot:
        composer = app.query_one("#composer", Input)
        composer.value = "One prompt"
        await pilot.press("enter")
        assert await asyncio.to_thread(started.wait, 2)
        await events.put(frame(seat, 1, "turn_started", requests[0]))
        for _ in range(60):
            await pilot.pause(0.02)
            if not app._acpx_sending:
                break
        assert not composer.value
        assert "confirmed" in shown(app, "#acpx-notice")
        assert app._acpx.body.count("You\nOne prompt") == 1
        await pilot.press("enter")
        assert len(requests) == 1
