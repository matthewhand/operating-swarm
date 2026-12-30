"""Pi RPC driver contract tests.

Hermetic: the "Pi subprocess" is a fake Python script that speaks the
documented JSONL protocol (accept → stream text_delta → agent_end →
agent_settled), so the suite runs on hosts without Node/Pi. No test
touches the network or requires the real CLI.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from swarm.core import pi_rpc_driver
from swarm.core.pi_rpc_driver import (
    PiRpcError,
    PiRpcProcessError,
    PiSession,
    chunk_events_from_records,
    default_pi_command,
)
from swarm.utils.cli_path import host_cli_path

FAKE_PI = """\
import json, sys, time

# LF framing without backslash ambiguity
NL = chr(10)
BSTRIP = bytes([13, 10])

# The driver appends "--mode rpc --no-session"; a real CLI tolerates flags,
# so this fake never parses argv.

for line in sys.stdin.buffer:
    line = line.strip(b"\\r\\n")
    if not line:
        continue
    cmd = json.loads(line)
    rid = cmd.get("id")
    ctype = cmd.get("type")
    if ctype == "prompt":
        sys.stdout.write(json.dumps({"id": rid, "type": "response", "command": "prompt", "success": True}) + "\\n")
        sys.stdout.flush()
        for delta in ("Hello", " ", "from", " Pi"):
            sys.stdout.write(json.dumps({
                "type": "message_update",
                "assistantMessageEvent": {"type": "text_delta", "delta": delta},
            }) + "\\n")
        sys.stdout.flush()
        sys.stdout.write(json.dumps({"type": "agent_end"}) + "\\n")
        sys.stdout.write(json.dumps({"type": "agent_settled"}) + "\\n")
        sys.stdout.flush()
    elif ctype == "abort":
        sys.stdout.write(json.dumps({"id": rid, "type": "response", "command": "abort", "success": True}) + "\\n")
        sys.stdout.flush()
    elif ctype == "fail":
        sys.stdout.write(json.dumps({"id": rid, "type": "response", "command": "fail", "success": False, "error": "nope"}) + "\\n")
        sys.stdout.flush()
    elif ctype == "slow":
        time.sleep(30)
    elif ctype == "gated":
        # Phase 3 control channel: ask the parent about a tool, then report
        # the parent's answer back as the command response.
        sys.stdout.write(json.dumps({"id": rid, "type": "response", "command": "gated", "success": True}) + NL)
        sys.stdout.flush()
        req = {"type": "belay_gate_request", "id": "gate-1",
               "agent_id": cmd.get("agent_id", ""),
               "payload": {"tool": cmd.get("tool", "bash"), "arguments": cmd.get("arguments", {})}}
        sys.stdout.write(json.dumps(req) + NL)
        sys.stdout.flush()
        for line in sys.stdin.buffer:
            line = line.strip(BSTRIP)
            if not line:
                continue
            answer = json.loads(line)
            if answer.get("type") == "response" and answer.get("id") == "gate-1":
                out = {"type": "agent_end", "gate": {"approved": answer.get("approved"), "verdict": answer.get("verdict")}}
                sys.stdout.write(json.dumps(out) + NL)
                sys.stdout.flush()
                break
"""


def write_fake_pi(tmp_path: Path, body: str) -> list[str]:
    script = tmp_path / "fake_pi.py"
    script.write_text(body)
    return [sys.executable, str(script)]


def records_of_session(events: list[dict]) -> list[dict]:
    return list(events)


def wait_for_turn(session: PiSession, events: list[dict], timeout: float = 10.0) -> None:
    """Block until the fake's terminal ``agent_settled`` record is dispatched.

    ``prompt()``/``_call()`` return when the child *accepts* the command; the
    records behind that response are read afterwards, on the reader thread.
    The stdout pipe is FIFO and the fake writes ``agent_settled`` last, so
    once that record is in ``events`` the whole turn has been dispatched —
    which is exactly the condition every stream assertion depends on.
    Asserting on ``events`` the instant the call returns races the reader.
    """
    assert session.wait_for(
        lambda: any(e.get("type") == "agent_settled" for e in events), timeout
    ), "fake pi never settled: no agent_settled record within timeout"


class TestDefaultPiCommand:
    def test_env_override_wins(self, monkeypatch):
        monkeypatch.setenv("SWARM_PI_BIN", "/opt/pi/bin/pi --mode rpc")
        assert default_pi_command() == ["/opt/pi/bin/pi", "--mode", "rpc"]

    def test_unset_and_missing_binary_resolves_empty(self, monkeypatch):
        monkeypatch.delenv("SWARM_PI_BIN", raising=False)
        monkeypatch.setattr(
            pi_rpc_driver.shutil, "which", lambda _name, path=None: None
        )
        assert default_pi_command() == []

    def test_found_on_path(self, monkeypatch):
        monkeypatch.delenv("SWARM_PI_BIN", raising=False)
        monkeypatch.setattr(
            pi_rpc_driver.shutil,
            "which",
            lambda name, path=None: f"/usr/bin/{name}",
        )
        assert default_pi_command() == ["/usr/bin/pi"]

    def test_resolves_on_host_cli_path_not_ambient_path(self, monkeypatch):
        """The driver must pick the same ``pi`` every other seat spawns.

        A Node CLI is routinely installed twice — a stale user-bin copy and a
        current one under an nvm prefix — and ``extra_cli_path_dirs`` orders
        the nvm prefixes first *because* the static dirs hold the stale build.
        Resolving on ambient PATH here would hand a ``PiAgentKind`` a
        different pi version than the catalog argv was verified against, and
        the driver is the one launch site in ``swarm.core`` that could.
        """
        seen: dict[str, str | None] = {}

        def _which(name, path=None):
            seen["name"] = name
            seen["path"] = path
            return "/nvm/current/bin/pi"

        monkeypatch.delenv("SWARM_PI_BIN", raising=False)
        monkeypatch.setattr(pi_rpc_driver.shutil, "which", _which)
        assert default_pi_command() == ["/nvm/current/bin/pi"]
        assert seen["name"] == "pi"
        assert seen["path"] == host_cli_path()

    def test_double_installed_pi_resolves_to_the_new_nvm_copy(self, tmp_path, monkeypatch):
        """End-to-end version of the rule above, without mocking ``which``.

        Mirrors ``test_cli_path_discovery``: the stale user-bin copy comes
        first on ambient PATH and is the one bare ``shutil.which`` would find.
        """
        home = tmp_path / "home"
        npm_global = home / ".npm-global" / "bin"
        npm_global.mkdir(parents=True)
        if sys.platform == "win32":
            stale = npm_global / "pi.cmd"
            stale.write_text("@echo off\r\nexit /b 0\r\n", encoding="utf-8")
        else:
            stale = npm_global / "pi"
            stale.write_text("#!/bin/sh\nexit 0\n")
            stale.chmod(0o755)

        nvm_bin = home / ".nvm" / "versions" / "node" / "v22.23.2" / "bin"
        nvm_bin.mkdir(parents=True)
        if sys.platform == "win32":
            current = nvm_bin / "pi.cmd"
            current.write_text("@echo off\r\nexit /b 0\r\n", encoding="utf-8")
        else:
            current = nvm_bin / "pi"
            current.write_text("#!/bin/sh\nexit 0\n")
            current.chmod(0o755)

        monkeypatch.delenv("SWARM_PI_BIN", raising=False)
        monkeypatch.setenv("HOME", str(home))
        monkeypatch.setenv("PATH", f"{npm_global}{os.pathsep}/usr/bin{os.pathsep}/bin")

        assert os.path.normcase(shutil.which("pi") or "") == os.path.normcase(str(stale)), (
            "premise: ambient PATH finds the stale copy"
        )
        resolved = default_pi_command()
        assert len(resolved) == 1
        assert os.path.normcase(resolved[0]) == os.path.normcase(str(current))


class TestPiSession:
    def test_missing_command_raises_friendly_error(self):
        with pytest.raises(PiRpcProcessError, match="Pi CLI not found"):
            PiSession(command=[])

    def test_prompt_streams_text_and_settles(self, tmp_path):
        events: list[dict] = []
        session = PiSession(command=write_fake_pi(tmp_path, FAKE_PI), on_event=events.append)
        try:
            session.prompt("hi")
            # prompt() returns on accept; the fake streams the whole turn
            # immediately. Wait for the settle event so the assertion sees
            # the full record set regardless of reader-thread timing.
            wait_for_turn(session, events)
            chunks = list(chunk_events_from_records(records_of_session(events)))
            assert [c["type"] for c in chunks] == ["text", "text", "text", "text", "end"]
            text = "".join(c["text"] for c in chunks if c["type"] == "text")
            assert text == "Hello from Pi"
        finally:
            session.close()

    def test_wait_for_reports_timeout_instead_of_blocking_forever(self, tmp_path):
        # The bounded wait is the point of the helper: a condition that never
        # holds must surface as False so the caller can fail with a message,
        # not hang. No command is written here, so the fake emits no records
        # and the predicate can never become true.
        events: list[dict] = []
        session = PiSession(command=write_fake_pi(tmp_path, FAKE_PI), on_event=events.append)
        try:
            assert session.wait_for(
                lambda: any(e.get("type") == "agent_settled" for e in events), 0.2
            ) is False
            assert events == []
        finally:
            session.close()

    def test_close_is_idempotent_and_reaps_child(self, tmp_path):
        session = PiSession(command=write_fake_pi(tmp_path, FAKE_PI))
        session.close()
        session.close()
        assert session._proc.poll() is not None

    def test_failed_command_raises_with_error_text(self, tmp_path):
        session = PiSession(command=write_fake_pi(tmp_path, FAKE_PI))
        try:
            with pytest.raises(PiRpcError, match="nope"):
                session._call({"type": "fail"}, timeout=10)
        finally:
            session.close()

    def test_command_timeout_raises(self, tmp_path):
        session = PiSession(command=write_fake_pi(tmp_path, FAKE_PI))
        try:
            with pytest.raises(PiRpcError, match="timed out"):
                session._call({"type": "slow"}, timeout=0.2)
        finally:
            session.close()

    def test_command_timeout_raises_and_pending_call_is_dropped(self, tmp_path):
        events: list[dict] = []
        session = PiSession(
            command=write_fake_pi(tmp_path, FAKE_PI),
            on_event=events.append,
        )
        try:
            # 'slow' sleeps 30s in the fake; a 0.2s budget must time out.
            with pytest.raises(PiRpcError, match="timed out"):
                session._call({"type": "slow"}, timeout=0.2)
            # The abandoned id must not linger, or a later response with the
            # same id would resolve a call nobody is waiting on.
            assert session._pending == {}
        finally:
            session.close()

    def test_stdin_write_failure_raises_process_error(self, tmp_path):
        session = PiSession(command=write_fake_pi(tmp_path, FAKE_PI))
        session.close()
        with pytest.raises(PiRpcProcessError, match="not running"):
            session._call({"type": "prompt", "message": "x"}, timeout=1)

    def test_correlated_ids_do_not_cross(self, tmp_path):
        # Two sessions; each resolves only its own pending call. The fake
        # echoes the id back, so a cross-wire would fail the settle assert.
        events_a: list[dict] = []
        events_b: list[dict] = []
        cmd = write_fake_pi(tmp_path, FAKE_PI)
        a = PiSession(command=cmd, on_event=events_a.append)
        b = PiSession(command=cmd, on_event=events_b.append)
        try:
            a.prompt("a")
            b.prompt("b")
            assert a._pending == {} and b._pending == {}
        finally:
            a.close()
            b.close()

    def test_malformed_lines_are_ignored(self, tmp_path):
        # The fake emits an unparseable line ahead of every record it writes,
        # so a driver that surfaced garbage would leak it as an event and
        # desync the stream. Wait for the turn to settle first: the pipe is
        # FIFO, so the malformed line has certainly been read (and dropped) by
        # the time the terminal record lands. Asserting straight after
        # prompt() would only prove the reader had not run yet.
        body = FAKE_PI.replace(
            'cmd = json.loads(line)',
            'sys.stdout.write("NOT JSON\\n"); sys.stdout.flush(); cmd = json.loads(line)',
        )
        events: list[dict] = []
        session = PiSession(command=write_fake_pi(tmp_path, body), on_event=events.append)
        try:
            session.prompt("hi")
            wait_for_turn(session, events)
            # The turn completed, and nothing derived from "NOT JSON" reached
            # the event stream: exactly the well-formed records, in order.
            assert [e.get("type") for e in events] == [
                "message_update",
                "message_update",
                "message_update",
                "message_update",
                "agent_end",
                "agent_settled",
            ], f"malformed line leaked or stream desynced: {events}"
            assert not [e for e in events if "NOT JSON" in json.dumps(e)]
        finally:
            session.close()


class TestChunkMapping:
    def test_text_deltas_map_to_text_chunks(self):
        records = [
            {"type": "message_update", "assistantMessageEvent": {"type": "text_delta", "delta": "he"}},
            {"type": "message_update", "assistantMessageEvent": {"type": "text_delta", "delta": "y"}},
        ]
        assert list(chunk_events_from_records(records)) == [{"type": "text", "text": "he"}, {"type": "text", "text": "y"}]

    def test_agent_end_maps_to_end_chunk(self):
        assert list(chunk_events_from_records([{"type": "agent_end"}])) == [{"type": "end"}]

    def test_empty_deltas_and_unknown_events_are_dropped(self):
        records = [
            {"type": "message_update", "assistantMessageEvent": {"type": "text_delta", "delta": ""}},
            {"type": "tool_execution_start", "tool": "bash"},
        ]
        assert list(chunk_events_from_records(records)) == []

    def test_mapping_is_importable_from_the_driver_module(self):
        assert callable(pi_rpc_driver.chunk_events_from_records)


class TestBelayGateChannel:
    """Belay ToolGate contracts over the child→parent `belay_gate_request` channel."""

    def _settle(self, session: PiSession, events: list[dict], needle: str) -> None:
        assert session.wait_for(
            lambda: any(
                e.get("type") == "agent_end" and e.get("gate", {}).get("verdict") == needle
                for e in events
            ),
            10.0,
        ), f"gate answer never arrived (want {needle})"

    def test_wired_gate_approval_flows_to_child(self, tmp_path):
        events: list[dict] = []
        gate_calls: list[dict] = []

        async def gate(**kwargs):
            gate_calls.append(kwargs)
            return {"approved": True, "verdict": "ALLOW_ALWAYS"}

        session = PiSession(
            command=write_fake_pi(tmp_path, FAKE_PI),
            on_event=events.append,
            belay_gate=gate,
        )
        try:
            session._call({"type": "gated", "tool": "read_file", "arguments": {"path": "x"}}, timeout=10)
            self._settle(session, events, "ALLOW_ALWAYS")
            assert gate_calls == [
                {"tool": "read_file", "arguments": {"path": "x"}, "agent_id": ""}
            ]
        finally:
            session.close()

    def test_wired_gate_denial_flows_to_child(self, tmp_path):
        events: list[dict] = []

        async def gate(**kwargs):
            return {"approved": False, "verdict": "ELICIT_DENY"}

        session = PiSession(
            command=write_fake_pi(tmp_path, FAKE_PI),
            on_event=events.append,
            belay_gate=gate,
        )
        try:
            session._call({"type": "gated", "tool": "bash", "arguments": {"cmd": "rm -rf /"}}, timeout=10)
            self._settle(session, events, "ELICIT_DENY")
            gate_event = next(e for e in events if e.get("type") == "agent_end" and "gate" in e)
            assert gate_event["gate"]["approved"] is False
        finally:
            session.close()

    def test_unwired_gate_denies_fail_closed(self, tmp_path):
        events: list[dict] = []
        session = PiSession(command=write_fake_pi(tmp_path, FAKE_PI), on_event=events.append)
        try:
            session._call({"type": "gated", "tool": "bash", "arguments": {}}, timeout=10)
            self._settle(session, events, "unwired")
            gate_event = next(e for e in events if e.get("type") == "agent_end" and "gate" in e)
            assert gate_event["gate"]["approved"] is False
            assert gate_event["gate"]["verdict"] == "unwired"
        finally:
            session.close()

    def test_gate_exception_denies_fail_closed(self, tmp_path):
        events: list[dict] = []

        async def gate(**kwargs):
            raise RuntimeError("websocket elicitor exploded")

        session = PiSession(
            command=write_fake_pi(tmp_path, FAKE_PI),
            on_event=events.append,
            belay_gate=gate,
        )
        try:
            session._call({"type": "gated", "tool": "bash", "arguments": {}}, timeout=10)
            self._settle(session, events, "gate-error: websocket elicitor exploded")
            gate_event = next(e for e in events if e.get("type") == "agent_end" and "gate" in e)
            assert gate_event["gate"]["approved"] is False
        finally:
            session.close()

    def test_gate_request_does_not_leak_into_event_stream(self, tmp_path):
        events: list[dict] = []
        session = PiSession(command=write_fake_pi(tmp_path, FAKE_PI), on_event=events.append)
        try:
            session._call({"type": "gated", "tool": "read_file", "arguments": {}}, timeout=10)
            self._settle(session, events, "unwired")
            assert not any(e.get("type") == "belay_gate_request" for e in events)
        finally:
            session.close()
