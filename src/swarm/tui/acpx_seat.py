"""Pinned client of an existing ACPX local session and its queue owner."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import socket
import stat
import struct
import subprocess
import sys
import uuid
from collections.abc import AsyncIterator
from contextlib import suppress
from dataclasses import dataclass, field
from pathlib import Path

from swarm.cli.acpx_watch import (
    _MAX_RECORD,
    _RESULTS,
    _assistant_text,
    _object,
    _SafeText,
    watch_argv,
)

# ACPX's local lease and submission frames are version-specific.
_QUEUE_VERSION = "0.22.0"
_TIMEOUT = 3
_MAX_DRAFT = 8192


class AcpxSeatError(ValueError):
    """A display-safe failure while attaching or submitting a follow-up."""


class AcpxAcknowledgementUnknown(AcpxSeatError):
    """The owner may have accepted this request despite an unusable reply."""

    def __init__(self, request_id: str, message: str):
        super().__init__(message)
        self.request_id = request_id


def _local_json(path: Path, limit: int = _MAX_RECORD) -> dict:
    try:
        with os.fdopen(
            os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb"
        ) as stream:
            metadata = os.fstat(stream.fileno())
            if not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != os.getuid():
                raise ValueError
            payload = stream.read(limit + 1)
        if len(payload) > limit:
            raise ValueError
        return _object(json.loads(payload))
    except (OSError, ValueError, RecursionError) as exc:
        raise AcpxSeatError(
            "ACPX session metadata or queue lease is unavailable."
        ) from exc


def _safe_label(value: object, fallback: str) -> str:
    if not isinstance(value, str):
        return fallback
    return " ".join(_SafeText().feed(value).split())[:160] or fallback


@dataclass(frozen=True)
class AcpxSeat:
    cwd: Path
    name: str
    record_id: str
    native_id: str
    model: str
    agent: str
    watch_args: tuple[str, ...]
    home: Path
    read_only: bool
    agent_command: str = field(repr=False)

    @classmethod
    def attach(
        cls,
        cwd: Path,
        name: str,
        record_id: str,
        binary: Path | None,
        adapter: str | None,
        agent_command: str | None,
        read_only: bool,
        cursor: str | None = None,
    ) -> AcpxSeat:
        try:
            if str(uuid.UUID(record_id)) != record_id:
                raise ValueError
        except ValueError as exc:
            raise AcpxSeatError("Provide the full ACPX record UUID.") from exc
        if not sys.platform.startswith("linux"):
            raise AcpxSeatError("The ACPX seat requires a local Linux session.")
        args = watch_argv(cwd, adapter, name, binary, agent_command=agent_command)
        # Preserve the user's adapter scope. The stream cursor independently
        # binds every lifecycle and transcript event to the immutable record.
        if cursor is not None:
            if not read_only or _cursor_sequence(cursor, record_id) is None:
                raise AcpxSeatError(
                    "A replay cursor must belong to this read-only ACPX record."
                )
            args.extend(("--cursor", cursor))
        home = Path.home()
        record = _local_json(home / ".acpx" / "sessions" / f"{record_id}.json")
        native = record.get("acp_session_id")
        command = record.get("agent_command")
        if (
            record.get("acpx_record_id") != record_id
            or record.get("name") != name
            or record.get("cwd") != str(cwd.resolve())
            or not isinstance(native, str)
            or not native
            or not isinstance(command, str)
            or not command.strip()
            or (agent_command is not None and command != agent_command)
            or record.get("closed") is not False
        ):
            raise AcpxSeatError(
                "ACPX record does not match the requested open session and scope."
            )

        if adapter is not None:
            try:
                scoped = _object(
                    json.loads(
                        subprocess.run(
                            [*args[:4], "sessions", "show", name],
                            cwd=cwd,
                            stdin=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                            stdout=subprocess.PIPE,
                            timeout=_TIMEOUT,
                            check=True,
                        ).stdout
                    )
                )
            except (
                OSError,
                ValueError,
                RecursionError,
                subprocess.SubprocessError,
            ) as exc:
                raise AcpxSeatError(
                    "ACPX adapter could not resolve the pinned session."
                ) from exc
            if (
                scoped.get("acpxRecordId") != record_id
                or scoped.get("acpSessionId") != native
            ):
                raise AcpxSeatError("ACPX adapter resolved to a different session.")

        if not read_only:
            try:
                version = (
                    subprocess.run(
                        [args[0], "--version"],
                        cwd=cwd,
                        stdin=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        stdout=subprocess.PIPE,
                        timeout=_TIMEOUT,
                        check=True,
                    )
                    .stdout.decode("ascii")
                    .strip()
                )
            except (OSError, subprocess.SubprocessError, UnicodeError) as exc:
                raise AcpxSeatError("Unable to verify the ACPX queue version.") from exc
            if version != _QUEUE_VERSION:
                raise AcpxSeatError(
                    f"ACPX queue steering requires {_QUEUE_VERSION}. Use --acpx-read-only."
                )
        return cls(
            cwd.resolve(),
            name,
            record_id,
            native,
            _safe_label(
                _object(record.get("acpx")).get("current_model_id"), "Unreported"
            ),
            _safe_label(Path(command.split()[0]).name, "ACPX"),
            tuple(args),
            home,
            read_only,
            command,
        )

    @property
    def project(self) -> str:
        return _safe_label(self.cwd.name, "Project")

    def _verify_record(self) -> None:
        record = _local_json(
            self.home / ".acpx" / "sessions" / f"{self.record_id}.json"
        )
        if (
            record.get("acpx_record_id") != self.record_id
            or record.get("acp_session_id") != self.native_id
            or record.get("cwd") != str(self.cwd)
            or record.get("name") != self.name
            or record.get("agent_command") != self.agent_command
            or record.get("closed") is not False
        ):
            raise AcpxSeatError(
                "ACPX session changed. Reopen the viewer before submitting."
            )

    def submit(self, text: str, *, request_id: str | None = None) -> str:
        """Submit once to the running owner. Never start, cancel, or replace a session."""
        if self.read_only:
            raise AcpxSeatError("This ACPX viewer is read-only.")
        if not text.strip() or len(text.encode("utf-8")) > _MAX_DRAFT:
            raise AcpxSeatError("Enter a follow-up up to 8192 UTF-8 bytes.")
        self._verify_record()
        key = hashlib.sha256(self.record_id.encode()).hexdigest()[:24]
        home_key = hashlib.sha256(os.fsencode(self.home)).hexdigest()[:10]
        endpoint = Path("/tmp") / f"acpx-{home_key}" / f"{key}.sock"
        lease = _local_json(self.home / ".acpx" / "queues" / f"{key}.lock", 65536)
        generation, pid = lease.get("ownerGeneration"), lease.get("pid")
        if (
            lease.get("sessionId") != self.record_id
            or lease.get("socketPath") != str(endpoint)
            or lease.get("sessionWatch") is not True
            or type(generation) is not int
            or generation <= 0
            or type(pid) is not int
            or pid <= 0
        ):
            raise AcpxSeatError("ACPX queue owner does not match the pinned session.")
        request_id = request_id or str(uuid.uuid4())
        request = {
            "type": "submit_prompt",
            "requestId": request_id,
            "ownerGeneration": generation,
            "message": text,
            "permissionMode": "deny-all",
            "nonInteractivePermissions": "deny",
            "resumePolicy": "same-session-only",
            "promptRetries": 0,
            "waitForCompletion": False,
        }
        sent = False
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                client.settimeout(_TIMEOUT)
                client.connect(str(endpoint))
                peer = client.getsockopt(
                    socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")
                )
                peer_pid, peer_uid, _ = struct.unpack("3i", peer)
                if (peer_pid, peer_uid) != (pid, os.getuid()):
                    raise AcpxSeatError("ACPX queue owner changed before submission.")
                self._verify_record()
                sent = True
                client.sendall(json.dumps(request).encode("utf-8") + b"\n")
                with client.makefile("rb") as reply:
                    line = reply.readline(8193)
                if len(line) > 8192 or not line.endswith(b"\n"):
                    raise ValueError
                ack = _object(json.loads(line))
        except (OSError, ValueError, RecursionError) as exc:
            if isinstance(exc, AcpxSeatError):
                raise
            if sent:
                raise AcpxAcknowledgementUnknown(
                    request_id,
                    "ACPX acknowledgement unknown. Waiting for the matching turn; draft kept.",
                ) from exc
            raise AcpxSeatError("ACPX queue owner is unavailable. Draft kept.") from exc
        if (
            ack.get("requestId") != request_id
            or type(ack.get("ownerGeneration")) is not int
            or ack.get("ownerGeneration") != generation
        ):
            raise AcpxAcknowledgementUnknown(
                request_id,
                "ACPX acknowledgement did not match. Waiting for the matching turn; draft kept.",
            )
        if ack.get("type") == "error":
            raise AcpxSeatError("ACPX did not accept the follow-up. Draft kept.")
        if ack.get("type") != "accepted":
            raise AcpxAcknowledgementUnknown(
                request_id,
                "ACPX acknowledgement unknown. Waiting for the matching turn; draft kept.",
            )
        return request_id

    async def events(self) -> AsyncIterator[dict]:
        """Only the passive watch client is a child of the viewer."""
        from swarm.core.proc import create_subprocess_exec

        process = await create_subprocess_exec(
            *self.watch_args,
            cwd=self.cwd,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            limit=_MAX_RECORD,
        )
        try:
            assert process.stdout is not None
            oversized = False
            while True:
                try:
                    line = await process.stdout.readuntil(b"\n")
                except asyncio.LimitOverrunError as exc:
                    await process.stdout.readexactly(exc.consumed)
                    oversized = True
                    continue
                except asyncio.IncompleteReadError:
                    break
                if oversized:
                    oversized = False
                    continue
                try:
                    event = _object(json.loads(line))
                except (ValueError, RecursionError):
                    continue
                if event:
                    yield event
        finally:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.terminate()
                try:
                    await asyncio.wait_for(process.communicate(), timeout=2)
                except TimeoutError:
                    if process.returncode is None:
                        with suppress(ProcessLookupError):
                            process.kill()
                    await process.communicate()


def _cursor_sequence(cursor: object, record_id: str) -> int | None:
    if not isinstance(cursor, str) or len(cursor) > 256:
        return None
    try:
        fields = json.loads(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
    except (ValueError, UnicodeError, RecursionError):
        return None
    if (
        isinstance(fields, list)
        and len(fields) == 2
        and fields[0] == record_id
        and type(fields[1]) is int
        and fields[1] >= 0
    ):
        return fields[1]
    return None


@dataclass
class AcpxTranscript:
    """Display-only state derived from ACPX receipts and correlated watch events."""

    seat: AcpxSeat
    body: str = ""
    sequence: int = 0
    active: str | None = None
    outcome: str | None = None
    available: bool = True
    pending: dict[str, str] = field(default_factory=dict)
    observed: set[str] = field(default_factory=set)
    unconfirmed: dict[str, str] = field(default_factory=dict)
    _safe: _SafeText = field(default_factory=_SafeText)

    @property
    def status(self) -> str:
        if not self.available:
            return "Blocked"
        if self.unconfirmed:
            return "Awaiting confirmation"
        if self.active is not None:
            return "Queued" if self.pending else "Working"
        if self.pending:
            return "Accepted"
        if self.outcome in {"completed", "cancelled"}:
            return "Idle"
        if self.outcome == "failed":
            return "Blocked"
        return "Watching"

    def _append(self, text: str) -> None:
        self.body = (self.body + text)[-48000:]

    def _note(self, text: str) -> None:
        self._append(f"\n\n{text}\n" if self.body else f"{text}\n")

    def accept(self, request_id: str, text: str) -> None:
        self.unconfirmed.pop(request_id, None)
        if request_id not in self.observed:
            self.pending[request_id] = _SafeText().feed(text)

    def await_confirmation(self, request_id: str, text: str) -> None:
        """Retain a dispatched prompt without claiming queue acceptance."""
        self.unconfirmed[request_id] = _SafeText().feed(text)

    def ingest(self, event: dict) -> bool:
        sequence = _cursor_sequence(event.get("cursor"), self.seat.record_id)
        if sequence is None:
            raise AcpxSeatError("ACPX watch record identity could not be verified.")
        if sequence <= self.sequence:
            return False
        self.sequence = sequence
        request, kind = event.get("requestId"), event.get("type")
        if not isinstance(request, str) or not request:
            return False
        if kind == "turn_started":
            self.active = request
            self.observed.add(request)
            submitted = self.pending.pop(request, None)
            uncertain = self.unconfirmed.pop(request, None)
            submitted = submitted or uncertain
            if submitted:
                self._note(f"You\n{submitted}")
            self._safe = _SafeText()
            self._note(self.seat.agent)
            return True
        if kind == "turn_result" and request == self.active:
            self.active = None
            result = _object(event.get("result")).get("status")
            self.outcome = (
                result if isinstance(result, str) and result in _RESULTS else None
            )
            if self.outcome:
                self._note(f"Turn {self.outcome}")
            return True
        if kind == "message" and request == self.active:
            text = _assistant_text(event, self.seat.native_id)
            if text is not None and (clean := self._safe.feed(text)):
                self._append(clean)
                return True
        return False
