"""Spawn and kill-tree for CLI children.

One module owns process-group semantics so call sites never touch POSIX-only
``os.getpgid`` / ``os.killpg`` / ``os.setsid``:

* POSIX — ``start_new_session=True`` (setsid) at spawn, ``os.killpg`` at kill
  (SIGTERM, then SIGKILL).
* Windows — ``CREATE_NEW_PROCESS_GROUP`` at spawn, ``taskkill /T /F`` at kill
  (the pid and every child it spawned).
"""

from __future__ import annotations

import asyncio
import os
import signal
import subprocess
import sys
import threading
from typing import Any

# Win32 CREATE_NEW_PROCESS_GROUP. The stdlib exposes this only on Windows;
# keep the numeric value so tests can assert it on any host.
CREATE_NEW_PROCESS_GROUP = 0x00000200

# Force-kill *pid* and every process it spawned. Order matches `taskkill /T /F`.
TASKKILL_TREE = ("taskkill", "/T", "/F", "/PID")
# A stuck taskkill must not wedge rail Terminate. The process may still be dying.
TASKKILL_TIMEOUT_S = 10

# Already-exited races and taskkill/signal failures. Missing POSIX attributes
# are not swallowed — Windows takes the taskkill branch instead.
PROCESS_GROUP_ERRORS = (ProcessLookupError, OSError)


def on_windows() -> bool:
    """True on native Windows. Tests monkeypatch ``sys.platform``."""
    return sys.platform == "win32"


def spawn_kwargs() -> dict[str, Any]:
    """kwargs for ``asyncio.create_subprocess_exec`` / ``subprocess.Popen``.

    POSIX detaches a new session so a later process-group signal reaches the
    child and its descendants. Windows rejects ``start_new_session`` (CPython
    raises ``ValueError``). A new process group keeps the parent's console
    Ctrl+C off this child. ``taskkill /T`` walks the parent-pid tree; that
    walk, not the process group, is the Windows tree boundary.
    """
    if on_windows():
        flag = int(getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", CREATE_NEW_PROCESS_GROUP))
        return {"creationflags": flag}
    return {"start_new_session": True}


def group_id(pid: int) -> int:
    """Process-group id for *pid*.

    POSIX: the session set up at spawn. Windows has no POSIX process groups;
    the spawn pid is the root ``taskkill /T`` walks.
    """
    pid_i = int(pid)
    if on_windows():
        return pid_i
    return int(os.getpgid(pid_i))


def kill_tree(pid: int, sig: int | None = None) -> None:
    """Kill *pid* and its descendants.

    POSIX resolves the live pid's process group and signals it (default
    SIGTERM). ``os.getpgid`` fails once that pid has exited, so a group
    whose leader is already gone has to be signaled with :func:`signal_group`
    and the group id captured earlier. Windows ignores *sig* and runs
    ``taskkill /T /F /PID``. Refuses pid <= 1.
    """
    pid_i = int(pid)
    if pid_i <= 1:
        raise ProcessLookupError(f"refusing to signal pid {pid_i}")
    if on_windows():
        _taskkill_tree(pid_i)
        return
    signal_group(os.getpgid(pid_i), sig)


def signal_group(pgid: int, sig: int | None = None) -> None:
    """Signal process group *pgid* even when its leader pid is already gone.

    POSIX uses ``os.killpg``. Windows treats *pgid* as the spawn pid
    (:func:`group_id` returns that pid) and runs ``taskkill /T /F``.
    Refuses a group id <= 1.
    """
    pgid_i = int(pgid)
    if pgid_i <= 1:
        raise ProcessLookupError(f"refusing to signal pgid {pgid_i}")
    if on_windows():
        _taskkill_tree(pgid_i)
        return
    sig_i = int(signal.SIGTERM if sig is None else sig)
    os.killpg(pgid_i, sig_i)


def _taskkill_tree(pid: int) -> None:
    try:
        completed = subprocess.run(
            [*TASKKILL_TREE, str(pid)],
            check=False,
            capture_output=True,
            timeout=TASKKILL_TIMEOUT_S,
        )
    except subprocess.TimeoutExpired as exc:
        raise OSError(f"taskkill timed out for pid {pid}") from exc
    # 0 = killed. 128 = already gone. Anything else is a real failure.
    code = int(getattr(completed, "returncode", 1))
    if code in (0, 128):
        return
    err = getattr(completed, "stderr", b"") or b""
    if isinstance(err, bytes):
        err = err.decode("utf-8", "replace")
    raise OSError(code, str(err).strip() or f"taskkill failed for pid {pid}")


def termination_signals() -> tuple[int, ...]:
    """Signals for a POSIX escalate. Windows is a single taskkill, so one entry.

    SIGKILL is omitted when the host does not define it, or when it aliases
    SIGTERM.
    """
    term = int(signal.SIGTERM)
    if on_windows():
        return (term,)
    kill = getattr(signal, "SIGKILL", None)
    if kill is None or int(kill) == term:
        return (term,)
    return (term, int(kill))


async def create_subprocess_exec(
    *program_args: str | bytes | os.PathLike[str] | os.PathLike[bytes],
    stdin: Any = None,
    stdout: Any = None,
    stderr: Any = None,
    limit: int = 65536,
    **kwargs: Any,
) -> Any:
    """Spawn an async subprocess, including under Windows ``SelectorEventLoop``.

    Daphne/Twisted installs ``WindowsSelectorEventLoopPolicy`` globally on
    Windows, where ``asyncio.create_subprocess_exec`` raises
    ``NotImplementedError``. On POSIX and on Windows ``ProactorEventLoop`` this
    delegates straight to ``asyncio.create_subprocess_exec``. On a Windows
    selector loop it wraps ``subprocess.Popen`` with executor-backed async
    streams so streaming, timeout, and ``terminate_subprocess`` all work.
    """
    if not on_windows():
        return await asyncio.create_subprocess_exec(
            *program_args,
            stdin=stdin,
            stdout=stdout,
            stderr=stderr,
            limit=limit,
            **kwargs,
        )
    loop = asyncio.get_running_loop()
    if isinstance(loop, getattr(asyncio, "ProactorEventLoop", ())):
        return await asyncio.create_subprocess_exec(
            *program_args,
            stdin=stdin,
            stdout=stdout,
            stderr=stderr,
            limit=limit,
            **kwargs,
        )
    return _ThreadedSubprocess(
        list(program_args),
        stdin=stdin,
        stdout=stdout,
        stderr=stderr,
        limit=limit,
        loop=loop,
        **kwargs,
    )


class _ThreadedStreamReader:
    """Async reader facade over a ``Popen`` binary pipe."""

    def __init__(self, stream: Any, loop: asyncio.AbstractEventLoop, limit: int) -> None:
        self._stream = stream
        self._loop = loop
        self._limit = max(1, int(limit or 65536))
        self._buffer = bytearray()
        self._eof = False
        # The caller may write stdin before it reads. A background pump keeps
        # the OS pipe from filling and blocking that write. The cap is the
        # backpressure point; readers notify the pump when they free space.
        self._pipe = bytearray()
        self._pipe_eof = stream is None
        self._pipe_error: BaseException | None = None
        self._pipe_cond = threading.Condition()
        self._pipe_cap = max(self._limit, 8 * 1024 * 1024)
        self._closed = False
        if stream is not None:
            threading.Thread(
                target=self._pump, name="swarm-subprocess-pipe", daemon=True
            ).start()

    def _pump(self) -> None:
        # Use read1() when available: BufferedReader.read(65536) blocks until
        # 64KB or EOF, deadlocking interactive JSON-RPC/ACP/OMP handshakes.
        read_once = getattr(self._stream, "read1", None) or self._stream.read
        try:
            while True:
                if self._closed:
                    with self._pipe_cond:
                        self._pipe_eof = True
                        self._pipe_cond.notify_all()
                    return
                chunk = read_once(65536) or b""
                with self._pipe_cond:
                    while chunk and not self._closed and len(self._pipe) >= self._pipe_cap:
                        self._pipe_cond.wait()
                    if self._closed:
                        self._pipe_eof = True
                        self._pipe_cond.notify_all()
                        return
                    if not chunk:
                        self._pipe_eof = True
                        self._pipe_cond.notify_all()
                        return
                    self._pipe.extend(chunk)
                    self._pipe_cond.notify_all()
        except BaseException as exc:
            with self._pipe_cond:
                if not self._closed:
                    self._pipe_error = exc
                self._pipe_eof = True
                self._pipe_cond.notify_all()
        finally:
            self._close_stream()

    def _close_stream(self) -> None:
        stream = self._stream
        if stream is not None:
            try:
                stream.close()
            except OSError:
                pass

    def close(self) -> None:
        """Wake any parked pump/reader threads and close the underlying pipe."""
        with self._pipe_cond:
            self._closed = True
            self._pipe_eof = True
            self._pipe_cond.notify_all()
        self._close_stream()

    def _read_chunk_sync(self, n: int) -> bytes:
        if self._stream is None and not self._pipe:
            return b""
        if n < 0:
            # Drain incrementally so the pump never deadlocks at _pipe_cap.
            chunks: list[bytes] = []
            with self._pipe_cond:
                while True:
                    if self._pipe:
                        chunks.append(bytes(self._pipe))
                        self._pipe.clear()
                        self._pipe_cond.notify_all()
                    if self._pipe_eof or self._pipe_error is not None:
                        error = self._pipe_error
                        break
                    self._pipe_cond.wait()
            if error is not None and not chunks:
                raise error
            return b"".join(chunks)
        with self._pipe_cond:
            while not self._pipe and not self._pipe_eof and self._pipe_error is None:
                self._pipe_cond.wait()
            if self._pipe_error is not None and not self._pipe:
                raise self._pipe_error
            if not self._pipe:
                return b""
            take = n if n > 0 else len(self._pipe)
            out = bytes(self._pipe[:take])
            del self._pipe[: len(out)]
            self._pipe_cond.notify_all()
            return out

    def _readline_sync(self) -> bytes:
        if self._stream is None and not self._pipe:
            return b""
        # Accumulate into a local buffer so a line >= _pipe_cap drains the
        # bounded pipe instead of deadlocking the pump thread.
        acc = bytearray()
        with self._pipe_cond:
            while True:
                idx = self._pipe.find(b"\n")
                if idx != -1:
                    acc.extend(self._pipe[: idx + 1])
                    del self._pipe[: idx + 1]
                    self._pipe_cond.notify_all()
                    return bytes(acc)
                if self._pipe:
                    acc.extend(self._pipe)
                    self._pipe.clear()
                    self._pipe_cond.notify_all()
                if self._pipe_eof or self._pipe_error is not None:
                    error = self._pipe_error
                    if error is not None and not acc:
                        raise error
                    return bytes(acc)
                self._pipe_cond.wait()

    async def read(self, n: int = -1) -> bytes:
        if n == 0:
            return b""
        if n < 0:
            rest = await self._loop.run_in_executor(None, self._read_chunk_sync, -1)
            data = bytes(self._buffer) + rest
            self._buffer.clear()
            self._eof = True
            return data
        if self._buffer:
            out = bytes(self._buffer[:n])
            del self._buffer[:n]
            return out
        return await self._loop.run_in_executor(None, self._read_chunk_sync, n)

    async def readline(self) -> bytes:
        if self._buffer:
            idx = self._buffer.find(b"\n")
            if idx != -1:
                out = bytes(self._buffer[: idx + 1])
                del self._buffer[: idx + 1]
                return out
            rest = await self._loop.run_in_executor(None, self._readline_sync)
            out = bytes(self._buffer) + rest
            self._buffer.clear()
            if not rest:
                self._eof = True
            return out
        line = await self._loop.run_in_executor(None, self._readline_sync)
        if not line:
            self._eof = True
        return line

    async def readuntil(self, separator: bytes = b"\n") -> bytes:
        if not separator:
            raise ValueError("Separator should be at least one-byte string")
        while True:
            idx = self._buffer.find(separator)
            if idx != -1:
                end = idx + len(separator)
                if end > self._limit:
                    raise asyncio.LimitOverrunError(
                        "Separator is found, but chunk is longer than limit", idx
                    )
                out = bytes(self._buffer[:end])
                del self._buffer[:end]
                return out
            if len(self._buffer) > self._limit:
                raise asyncio.LimitOverrunError(
                    "Separator is not found, and chunk exceed the limit",
                    len(self._buffer),
                )
            chunk = await self._loop.run_in_executor(None, self._read_chunk_sync, 65536)
            if not chunk:
                partial = bytes(self._buffer)
                self._buffer.clear()
                self._eof = True
                raise asyncio.IncompleteReadError(partial, None)
            self._buffer.extend(chunk)

    async def readexactly(self, n: int) -> bytes:
        if n < 0:
            raise ValueError("readexactly size can not be less than zero")
        if n == 0:
            return b""
        while len(self._buffer) < n:
            chunk = await self._loop.run_in_executor(
                None, self._read_chunk_sync, max(65536, n - len(self._buffer))
            )
            if not chunk:
                partial = bytes(self._buffer)
                self._buffer.clear()
                self._eof = True
                raise asyncio.IncompleteReadError(partial, n)
            self._buffer.extend(chunk)
        out = bytes(self._buffer[:n])
        del self._buffer[:n]
        return out


class _ThreadedStreamWriter:
    """Async writer facade over a ``Popen`` binary stdin pipe."""

    def __init__(self, stream: Any, loop: asyncio.AbstractEventLoop) -> None:
        self._stream = stream
        self._loop = loop
        self._pending = bytearray()
        self._closed = False

    def write(self, data: bytes) -> None:
        if self._closed or self._stream is None:
            return
        self._pending.extend(data)

    async def drain(self) -> None:
        if self._closed or self._stream is None or not self._pending:
            return
        payload = bytes(self._pending)
        self._pending.clear()

        def _write() -> None:
            self._stream.write(payload)
            self._stream.flush()

        await self._loop.run_in_executor(None, _write)

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self._stream is None:
            return
        try:
            if self._pending:
                self._stream.write(bytes(self._pending))
                self._pending.clear()
            self._stream.flush()
        except OSError:
            pass
        try:
            self._stream.close()
        except OSError:
            pass

    def is_closing(self) -> bool:
        return self._closed

    async def wait_closed(self) -> None:
        return None


class _ThreadedSubprocess:
    """Minimal ``asyncio.subprocess.Process`` adapter backed by ``Popen``."""

    def __init__(
        self,
        program_args: list[Any],
        *,
        stdin: Any,
        stdout: Any,
        stderr: Any,
        limit: int,
        loop: asyncio.AbstractEventLoop,
        **kwargs: Any,
    ) -> None:
        self._loop = loop
        self._proc = subprocess.Popen(
            program_args,
            stdin=stdin,
            stdout=stdout,
            stderr=stderr,
            **kwargs,
        )
        self.stdin = (
            _ThreadedStreamWriter(self._proc.stdin, loop)
            if self._proc.stdin is not None
            else None
        )
        self.stdout = (
            _ThreadedStreamReader(self._proc.stdout, loop, limit)
            if self._proc.stdout is not None
            else None
        )
        self.stderr = (
            _ThreadedStreamReader(self._proc.stderr, loop, limit)
            if self._proc.stderr is not None
            else None
        )

    @property
    def pid(self) -> int:
        return int(self._proc.pid)

    @property
    def returncode(self) -> int | None:
        return self._proc.poll()

    async def wait(self) -> int:
        return int(await self._loop.run_in_executor(None, self._proc.wait))

    async def communicate(
        self, input: bytes | None = None
    ) -> tuple[bytes | None, bytes | None]:
        """Feed *input* and drain stdout/stderr through the threaded pipe readers.

        Delegating to ``self._proc.communicate()`` would race with the
        ``_ThreadedStreamReader`` pump threads already draining the same OS pipes.
        """
        async def _feed_stdin() -> None:
            if self.stdin is None:
                return
            try:
                if input:
                    self.stdin.write(input)
                    await self.stdin.drain()
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            finally:
                self.stdin.close()

        async def _drain(reader: _ThreadedStreamReader | None) -> bytes | None:
            if reader is None:
                return None
            return await reader.read()

        _, out, err = await asyncio.gather(
            _feed_stdin(),
            _drain(self.stdout),
            _drain(self.stderr),
        )
        await self.wait()
        return out, err

    def send_signal(self, sig: int) -> None:
        self._proc.send_signal(sig)

    def terminate(self) -> None:
        self._proc.terminate()

    def kill(self) -> None:
        self._proc.kill()


def _close_threaded_readers(proc: Any) -> None:
    for name in ("stdout", "stderr"):
        reader = getattr(proc, name, None)
        closer = getattr(reader, "close", None)
        if callable(closer):
            try:
                closer()
            except Exception:
                pass


async def terminate_subprocess(proc: Any, *, grace: float) -> None:
    """Stop a CLI child and its tree.

    POSIX: process-group SIGTERM, wait up to *grace*, then SIGKILL (using the
    captured *pgid* so grandchildren are still signaled if the leader exited).
    Windows: ``taskkill /T /F`` once (off the event loop), then wait up to
    *grace* for the pipe to close.
    """
    if getattr(proc, "returncode", None) is not None:
        _close_threaded_readers(proc)
        return
    pid = int(getattr(proc, "pid", 0) or 0)
    if pid <= 1:
        _close_threaded_readers(proc)
        return
    try:
        pgid = group_id(pid)
    except PROCESS_GROUP_ERRORS:
        _close_threaded_readers(proc)
        return
    if pgid <= 1:
        _close_threaded_readers(proc)
        return
    try:
        for sig in termination_signals():
            try:
                if on_windows():
                    await asyncio.to_thread(kill_tree, pid, sig)
                else:
                    await asyncio.to_thread(signal_group, pgid, sig)
            except PROCESS_GROUP_ERRORS:
                return
            try:
                await asyncio.wait_for(proc.wait(), timeout=grace)
                return
            except TimeoutError:
                continue
    finally:
        _close_threaded_readers(proc)
