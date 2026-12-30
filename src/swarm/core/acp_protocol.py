"""Thin ACP JSON-RPC client over stdio.

Used for ``initialize``, ``session/new`` (with ``mcpServers``), prompt
streaming, ``session/cancel``, and ``session/close`` — the calls acpx does
not expose as a long-lived session we can inspect in tests.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import time
from collections.abc import AsyncIterator, Callable
from typing import Any

from swarm.core.acp_permissions import decide_permission_outcome
from swarm.core.proc import create_subprocess_exec, spawn_kwargs

logger = logging.getLogger(__name__)

PROTOCOL_VERSION = 1
METHOD_NOT_FOUND = -32601
INVALID_PARAMS = -32602
FS_READ_MAX_BYTES = 256 * 1024


class AcpProtocolError(RuntimeError):
    """JSON-RPC / transport failure talking to an ACP agent."""


class AcpStdioClient:
    """Newline-delimited JSON-RPC 2.0 over a child process stdio pair."""

    def __init__(
        self,
        argv: list[str],
        *,
        cwd: str | None = None,
        extra_env: dict[str, str] | None = None,
        approve_all: bool = False,
        approve_reads: bool = True,
        workdir: str | None = None,
        on_usage_update: Callable[[dict[str, Any]], Any] | None = None,
    ) -> None:
        self.argv = list(argv)
        self.cwd = cwd
        self.extra_env = dict(extra_env or {})
        self.approve_all = bool(approve_all)
        self.approve_reads = bool(approve_reads)
        self.workdir = workdir or cwd
        self._on_usage_update = on_usage_update
        self._usage_prompts = {}
        self._proc: asyncio.subprocess.Process | None = None
        self._next_id = 1
        self._pending: dict[int, asyncio.Future[Any]] = {}
        self._updates: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self._agent_requests: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self._reader_task: asyncio.Task[None] | None = None
        self._stderr_task: asyncio.Task[None] | None = None
        self._serve_task: asyncio.Task[None] | None = None
        self._write_lock: asyncio.Lock | None = None
        self.stderr = ""
        # A timed-out prompt keeps emitting. The process may still be
        # running, but those bytes are not the next turn's reply.
        self.retired = False

    async def start(self) -> None:
        if self._proc is not None:
            return
        env = os.environ.copy()
        env.update(self.extra_env)
        self._write_lock = asyncio.Lock()
        self._proc = await create_subprocess_exec(
            *self.argv,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=self.cwd,
            env=env,
            **spawn_kwargs(),
        )
        self._reader_task = asyncio.create_task(self._read_stdout())
        self._stderr_task = asyncio.create_task(self._read_stderr())
        self._serve_task = asyncio.create_task(self._serve_agent_requests())

    async def _read_stderr(self) -> None:
        assert self._proc is not None and self._proc.stderr is not None
        chunks: list[bytes] = []
        try:
            while True:
                blob = await self._proc.stderr.read(4096)
                if not blob:
                    break
                chunks.append(blob)
        except (asyncio.CancelledError, OSError):
            pass
        self.stderr = b"".join(chunks).decode("utf-8", errors="replace")

    async def _read_stdout(self) -> None:
        assert self._proc is not None and self._proc.stdout is not None
        buf = b""
        try:
            while True:
                blob = await self._proc.stdout.read(4096)
                if not blob:
                    break
                buf += blob
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    self._dispatch_line(line.decode("utf-8", errors="replace"))
        except (asyncio.CancelledError, OSError):
            pass
        finally:
            for fut in self._pending.values():
                if not fut.done():
                    fut.set_exception(AcpProtocolError("ACP agent closed stdout"))
            self._pending.clear()

    def _dispatch_line(self, line: str) -> None:
        text = line.strip()
        if not text:
            return
        try:
            msg = json.loads(text)
        except json.JSONDecodeError:
            logger.debug("ACP non-JSON line: %s", text[:200])
            return
        if not isinstance(msg, dict):
            return
        if "id" in msg and ("result" in msg or "error" in msg):
            fut = self._pending.pop(msg["id"], None)
            if fut is None or fut.done():
                return
            if "error" in msg:
                err = msg["error"]
                detail = err.get("message") if isinstance(err, dict) else err
                fut.set_exception(AcpProtocolError(str(detail)))
            else:
                fut.set_result(msg.get("result"))
            return
        if msg.get("method") and "id" in msg:
            # Agent → client request. Must be answered or session/prompt hangs.
            self._agent_requests.put_nowait(msg)
            return
        if msg.get("method"):
            usage_payload = _usage_from_update(msg)
            if usage_payload is not None and self._on_usage_update is not None:
                try:
                    # The reader task can predate this turn on a pooled client.
                    # Bind reports by the actual in-flight native prompt.
                    from swarm.core.dispatch_usage import active_leg

                    token = active_leg.set(self._usage_prompts.get(usage_payload.get("sessionId")))
                    try:
                        self._on_usage_update(usage_payload)
                    finally:
                        active_leg.reset(token)
                except Exception:
                    logger.debug("ACP usage_update callback failed", exc_info=True)
            self._updates.put_nowait(msg)

    async def _write_message(self, payload: dict[str, Any]) -> None:
        await self.start()
        assert self._proc is not None and self._proc.stdin is not None
        lock = self._write_lock or asyncio.Lock()
        self._write_lock = lock
        async with lock:
            self._proc.stdin.write((json.dumps(payload) + "\n").encode("utf-8"))
            await self._proc.stdin.drain()

    async def _serve_agent_requests(self) -> None:
        try:
            while True:
                msg = await self._agent_requests.get()
                await self._answer_agent_request(msg)
        except asyncio.CancelledError:
            return

    async def _answer_agent_request(self, msg: dict[str, Any]) -> None:
        method = str(msg.get("method") or "")
        req_id = msg.get("id")
        params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
        if method == "session/request_permission":
            outcome = decide_permission_outcome(
                params,
                approve_all=self.approve_all,
                approve_reads=self.approve_reads,
            )
            await self._reply(req_id, result={"outcome": outcome})
            return
        if method in {"fs/read_text_file", "fs/readTextFile"}:
            result, error = self._read_text_file_confined(params)
            if error is not None:
                await self._reply(req_id, error=error)
            else:
                await self._reply(req_id, result=result)
            return
        await self._reply(
            req_id,
            error={
                "code": METHOD_NOT_FOUND,
                "message": f"Method not found: {method}",
            },
        )

    def _read_text_file_confined(
        self, params: dict[str, Any]
    ) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
        raw_path = str(params.get("path") or "")
        root_s = str(self.workdir or self.cwd or "").strip()
        if not raw_path:
            return None, {"code": INVALID_PARAMS, "message": "fs/read_text_file needs path"}
        if not root_s:
            return None, {
                "code": INVALID_PARAMS,
                "message": "fs/read_text_file is confined to the session workdir",
            }
        from pathlib import Path

        try:
            root = Path(root_s).resolve()
            target = Path(raw_path)
            if not target.is_absolute():
                target = (root / target).resolve()
            else:
                target = target.resolve()
            target.relative_to(root)
        except (OSError, ValueError):
            return None, {
                "code": INVALID_PARAMS,
                "message": "path is outside the session workdir",
            }
        if not target.is_file():
            return None, {"code": INVALID_PARAMS, "message": "file not found"}
        try:
            with target.open("rb") as handle:
                raw = handle.read(FS_READ_MAX_BYTES + 1)
        except OSError as exc:
            return None, {"code": INVALID_PARAMS, "message": str(exc)}
        if len(raw) > FS_READ_MAX_BYTES:
            return None, {
                "code": INVALID_PARAMS,
                "message": "file exceeds size cap",
            }
        text = raw.decode("utf-8", errors="replace")
        line_no = params.get("line")
        limit = params.get("limit")
        if line_no is not None or limit is not None:
            rows = text.splitlines(keepends=True)
            try:
                start = max(int(line_no) - 1, 0) if line_no is not None else 0
            except (TypeError, ValueError):
                start = 0
            try:
                end = start + max(int(limit), 0) if limit is not None else len(rows)
            except (TypeError, ValueError):
                end = len(rows)
            text = "".join(rows[start:end])
        return {"content": text, "text": text}, None

    async def _reply(
        self,
        req_id: Any,
        *,
        result: Any = None,
        error: dict[str, Any] | None = None,
    ) -> None:
        payload: dict[str, Any] = {"jsonrpc": "2.0", "id": req_id}
        if error is not None:
            payload["error"] = error
        else:
            payload["result"] = result
        await self._write_message(payload)

    async def request(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        *,
        timeout: float = 30.0,
    ) -> Any:
        await self.start()
        req_id = self._next_id
        self._next_id += 1
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[Any] = loop.create_future()
        self._pending[req_id] = fut
        payload: dict[str, Any] = {"jsonrpc": "2.0", "id": req_id, "method": method}
        if params is not None:
            payload["params"] = params
        await self._write_message(payload)
        try:
            return await asyncio.wait_for(fut, timeout=timeout)
        except TimeoutError as exc:
            self._pending.pop(req_id, None)
            raise AcpProtocolError(f"{method} timed out after {timeout}s") from exc

    async def notify(self, method: str, params: dict[str, Any] | None = None) -> None:
        payload: dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            payload["params"] = params
        await self._write_message(payload)

    async def initialize(self, timeout: float = 4.0) -> dict[str, Any]:
        result = await self.request(
            "initialize",
            {
                "protocolVersion": PROTOCOL_VERSION,
                "clientCapabilities": {"fs": {"readTextFile": True}, "terminal": False},
                "clientInfo": {"name": "open-swarm", "version": "acp-adapter"},
            },
            timeout=timeout,
        )
        if not isinstance(result, dict):
            raise AcpProtocolError("initialize returned a non-object")
        return result

    async def session_new(
        self,
        *,
        cwd: str | None = None,
        mcp_servers: list[dict[str, Any]] | None = None,
        timeout: float = 15.0,
    ) -> str:
        resolved_cwd = str(cwd or self.workdir or self.cwd or os.getcwd()).strip()
        if not resolved_cwd:
            resolved_cwd = os.getcwd()
        params: dict[str, Any] = {"cwd": resolved_cwd}
        if mcp_servers is not None:
            params["mcpServers"] = mcp_servers
        result = await self.request("session/new", params, timeout=timeout)
        if not isinstance(result, dict) or not result.get("sessionId"):
            raise AcpProtocolError("session/new did not return sessionId")
        return str(result["sessionId"])

    async def session_prompt(
        self,
        session_id: str,
        text: str,
        *,
        timeout: float = 180.0,
    ) -> AsyncIterator[str]:
        from swarm.core.dispatch_usage import active_leg

        leg = active_leg.get()
        if leg is not None:
            self._usage_prompts[session_id] = leg
        try:
            async for chunk in self._stream_prompt(session_id, text, timeout=timeout):
                yield chunk
        finally:
            if leg is not None and self._usage_prompts.get(session_id) is leg:
                self._usage_prompts.pop(session_id, None)

    async def _stream_prompt(self, session_id: str, text: str, *, timeout: float) -> AsyncIterator[str]:
        if self.retired:
            raise AcpProtocolError(
                "session/prompt refused on a client retired after a timeout"
            )
        await self.start()
        req_id = self._next_id
        self._next_id += 1
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[Any] = loop.create_future()
        self._pending[req_id] = fut
        payload = {
            "jsonrpc": "2.0",
            "id": req_id,
            "method": "session/prompt",
            "params": {
                "sessionId": session_id,
                "prompt": [{"type": "text", "text": text}],
            },
        }
        await self._write_message(payload)
        deadline = time.monotonic() + timeout
        while not fut.done():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                self._pending.pop(req_id, None)
                if not fut.done():
                    fut.cancel()
                # Retire before cancel returns. A caller that asks
                # ``has_live_session`` while this write is in flight must
                # already see that the pooled child is not reusable.
                self.retired = True
                with contextlib.suppress(AcpProtocolError, OSError, RuntimeError):
                    await self.notify("session/cancel", {"sessionId": session_id})
                raise AcpProtocolError(f"session/prompt timed out after {timeout}s")
            await self._drain_agent_requests()
            try:
                notice = await asyncio.wait_for(
                    self._updates.get(), timeout=min(0.05, remaining)
                )
            except TimeoutError:
                continue
            chunk = _text_from_update(notice)
            if chunk:
                yield chunk
        if fut.exception() is not None:
            raise fut.exception()  # type: ignore[misc]
        while not self._updates.empty():
            notice = self._updates.get_nowait()
            chunk = _text_from_update(notice)
            if chunk:
                yield chunk
        leftover = _text_from_result(fut.result())
        if leftover:
            yield leftover

    async def _drain_agent_requests(self) -> None:
        while True:
            try:
                msg = self._agent_requests.get_nowait()
            except asyncio.QueueEmpty:
                return
            await self._answer_agent_request(msg)

    async def session_cancel(self, session_id: str) -> None:
        try:
            await self.request("session/cancel", {"sessionId": session_id}, timeout=5.0)
        except AcpProtocolError:
            await self.notify("session/cancel", {"sessionId": session_id})

    def is_alive(self) -> bool:
        if self.retired:
            return False
        proc = self._proc
        return proc is not None and proc.returncode is None

    def abandon(self) -> None:
        """Detach from a child whose event loop is gone. Never await."""
        proc = self._proc
        self._proc = None
        task = self._reader_task
        self._reader_task = None
        err_task = self._stderr_task
        self._stderr_task = None
        serve_task = self._serve_task
        self._serve_task = None
        for pending in (task, err_task, serve_task):
            if pending is not None:
                pending.cancel()
        if proc is None:
            return
        if proc.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                proc.kill()
        for fut in list(self._pending.values()):
            if not fut.done():
                fut.cancel()
        self._pending.clear()

    async def session_close(self, session_id: str) -> None:
        try:
            await self.request("session/close", {"sessionId": session_id}, timeout=5.0)
        except AcpProtocolError:
            logger.debug("session/close failed for %s", session_id, exc_info=True)

    async def close(self) -> None:
        proc = self._proc
        self._proc = None
        if self._reader_task:
            self._reader_task.cancel()
            self._reader_task = None
        if self._stderr_task:
            self._stderr_task.cancel()
            self._stderr_task = None
        if self._serve_task:
            self._serve_task.cancel()
            self._serve_task = None
        if proc is None:
            return
        if proc.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                proc.terminate()
            try:
                await asyncio.wait_for(proc.wait(), timeout=2.0)
            except (TimeoutError, ProcessLookupError, RuntimeError):
                with contextlib.suppress(ProcessLookupError):
                    proc.kill()
                with contextlib.suppress(TimeoutError, ProcessLookupError, RuntimeError):
                    await asyncio.wait_for(proc.wait(), timeout=1.0)


def _text_from_update(msg: dict[str, Any]) -> str:
    params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
    update = params.get("update") if isinstance(params.get("update"), dict) else {}
    content = update.get("content")
    if isinstance(content, dict) and content.get("type") == "text":
        return str(content.get("text") or "")
    if isinstance(update.get("text"), str):
        return update["text"]
    return ""


def _text_from_result(result: Any) -> str:
    if isinstance(result, dict) and isinstance(result.get("text"), str):
        return result["text"]
    return ""


def _usage_from_update(msg: dict[str, Any]) -> dict[str, Any] | None:
    """Extract an ACP ``usage_update`` notification payload if present."""
    method = str(msg.get("method") or "")
    params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
    if method == "usage_update":
        return dict(params)
    update = params.get("update") if isinstance(params.get("update"), dict) else {}
    kind = str(update.get("sessionUpdate") or update.get("type") or "")
    if kind != "usage_update":
        return None
    payload = dict(update)
    if not payload.get("sessionId") and params.get("sessionId"):
        payload["sessionId"] = params["sessionId"]
    return payload
