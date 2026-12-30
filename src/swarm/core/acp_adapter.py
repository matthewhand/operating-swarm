"""AcpAdapter — live ACP sessions beside unchanged CliAdapter print mode.

Session engine is a thin stdio JSON-RPC client so ``session/new`` can carry
Swarm ``mcpServers``, updates can stream, and ``session/cancel`` is a real
RPC. acpx is required in ``auto`` mode (clear error + raw fallback when it
is missing) and supplies the permission / launch argv policy.
"""

from __future__ import annotations

import asyncio
import logging
import os
import threading
import time
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from typing import Any

from swarm.core.acp_launch import (
    NO_LOAD_SESSION_CLIS,
    PINNED_ACPX_VERSION,
    acp_launch_command,
    acpx_missing_message,
    mcp_servers_for_session,
)
from swarm.core.acp_permissions import acpx_permission_flags, seat_requests_approve_all
from swarm.core.acp_protocol import AcpProtocolError, AcpStdioClient
from swarm.core.cli_adapter import CliAdapter, CliAgentConfig, CliResult, CliStreamChunk

logger = logging.getLogger(__name__)

DEFAULT_IDLE_TIMEOUT = 300.0

# OMP adds owner and seat to the conversation/CLI key. Pool mutations and
# OMP turn reservations share a threading lock across event loops.
_SessionKey = tuple[str, str, str, str]
_SESSIONS: dict[_SessionKey, LiveAcpSession] = {}
_OMP_TURNS: set[_SessionKey] = set()
_SESSION_GUARD = threading.Lock()


@dataclass
class LiveAcpSession:
    conversation_id: str
    cli_name: str
    session_id: str
    client: AcpStdioClient
    mcp_fingerprint: str
    last_used: float
    idle_timeout: float = DEFAULT_IDLE_TIMEOUT
    capabilities: Any | None = None
    loop: asyncio.AbstractEventLoop | None = field(default=None, repr=False)
    workspace: str | None = None


def _mcp_fingerprint(servers: Any) -> str:
    import json

    from swarm.core.cli_mcp import normalize_mcp_servers

    return json.dumps(normalize_mcp_servers(servers), sort_keys=True, default=str)


def _session_key(
    conversation_id: str, cli_name: str, *, user_key: str = "", seat_id: str = ""
) -> _SessionKey:
    name = (cli_name or "").strip().lower()
    owner = (user_key.strip(), seat_id.strip()) if name == "omp" else ("", "")
    return ((conversation_id or "").strip(), name, *owner)


def _omp_matches(session_id: str) -> list[tuple[_SessionKey, LiveAcpSession]]:
    """Caller holds the pool lock. A duplicate native ID is never routable."""
    return [
        (key, live) for key, live in _SESSIONS.items()
        if key[1] == "omp" and live.session_id == session_id
    ]


def omp_session_ids(user_key: str, seat_id: str) -> list[str]:
    """Snapshot identifiers only. Revalidate live ownership before each use."""
    with _SESSION_GUARD:
        return [
            live.session_id for key, live in _SESSIONS.items()
            if key[1:] == ("omp", user_key, seat_id) and all(key)
        ]


def owned_omp_workspace(
    user_key: str, seat_id: str, session_id: str,
) -> tuple[str, str] | None:
    """Inspect an existing live binding without starting or probing a client."""
    with _SESSION_GUARD:
        matches = _omp_matches(session_id)
        if len(matches) != 1:
            return None
        key, live = matches[0]
        if (
            not all(key) or key[2:] != (user_key, seat_id)
            or key in _OMP_TURNS or not live.workspace
            or live.loop is None or not live.loop.is_running()
            or not live.client.is_alive()
            or time.monotonic() - live.last_used >= live.idle_timeout
        ):
            return None
        return key[0], live.workspace


def _session_usable(live: LiveAcpSession, loop: asyncio.AbstractEventLoop) -> bool:
    if live.loop is not None and live.loop is not loop:
        return False
    return live.client.is_alive()


def _discard_client(client: AcpStdioClient) -> None:
    """Drop a client whose event loop is gone; never await its transports."""
    client.abandon()


def reset_sessions_for_tests() -> None:
    """Kill leftover children and empty the pool. Tests only."""
    with _SESSION_GUARD:
        leftover = list(_SESSIONS.values())
        _SESSIONS.clear()
        _OMP_TURNS.clear()
    for live in leftover:
        _discard_client(live.client)


async def close_conversation_session(
    conversation_id: str, cli_name: str, *, user_key: str = "", seat_id: str = ""
) -> None:
    """Close one conversation's ACP session for the given CLI and owner."""
    key = _session_key(conversation_id, cli_name, user_key=user_key, seat_id=seat_id)
    with _SESSION_GUARD:
        live = _SESSIONS.pop(key, None)
    if live is not None:
        await _close_pooled_session(live)


async def _close_pooled_session(live: LiveAcpSession) -> None:
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        _discard_client(live.client)
        return
    if (
        live.cli_name == "omp"
        and live.loop is not None
        and live.loop is not loop
        and live.loop.is_running()
    ):
        close = _close_pooled_session(live)
        try:
            pending = asyncio.run_coroutine_threadsafe(close, live.loop)
        except RuntimeError:
            close.close()
        else:
            await asyncio.wrap_future(pending)
            return
    if not _session_usable(live, loop):
        _discard_client(live.client)
        return
    try:
        await live.client.session_close(live.session_id)
    except (AcpProtocolError, OSError, RuntimeError):
        logger.debug("ACP session/close failed for %s", live.cli_name, exc_info=True)
    finally:
        await live.client.close()


async def close_all_sessions_for_conversation(conversation_id: str) -> None:
    cid = (conversation_id or "").strip()
    with _SESSION_GUARD:
        sessions = [_SESSIONS.pop(key) for key in list(_SESSIONS) if key[0] == cid]
    for live in sessions:
        await _close_pooled_session(live)


class AcpAdapter:
    """Duck-types CliAdapter.run / stream_run for CLI seats that prefer ACP."""

    def __init__(
        self,
        config: CliAgentConfig,
        *,
        conversation_id: str = "",
        user_key: str = "",
        seat_id: str = "",
        agent_cmd: list[str] | None = None,
        acpx_bin: str | None = "acpx",
        extra_env: dict[str, str] | None = None,
        idle_timeout: float = DEFAULT_IDLE_TIMEOUT,
        mcp_servers: dict[str, Any] | None = None,
        missing_acpx: str = "",
        capability_error: str = "",
        swarm_config: dict[str, Any] | None = None,
        exact_stop: threading.Event | None = None,
    ) -> None:
        self.exact_stop = exact_stop
        self.config = config
        self.conversation_id = conversation_id or ""
        self.user_key = user_key
        self.seat_id = seat_id
        self.agent_cmd = list(agent_cmd) if agent_cmd else acp_launch_command(config.name)
        self.acpx_bin = acpx_bin
        self.extra_env = dict(extra_env or {})
        self.idle_timeout = float(idle_timeout)
        self._mcp_servers = mcp_servers if mcp_servers is not None else (config.mcp_servers or {})
        self.missing_acpx = missing_acpx
        self.capability_error = capability_error
        self.swarm_config = swarm_config
        self.last_agent_argv: list[str] | None = None
        self.last_used = time.monotonic()
        self._prompt_session: LiveAcpSession | None = None
        self._call_env: dict[str, str] | None = None
        self.owns_acp_session = True
        self._last_session_fresh = True

    @property
    def name(self) -> str:
        return self.config.name

    def _pool_key(self) -> _SessionKey:
        return _session_key(
            self.conversation_id, self.name, user_key=self.user_key, seat_id=self.seat_id
        )

    def has_live_session(self) -> bool:
        """True only when the pooled session is reusable for the next turn.

        Idle expiry and an MCP fingerprint change both mean the next
        ``_ensure_session`` opens a fresh ``session/new``, so callers must
        send the full transcript. This check does not close the child.
        ``reap_idle`` does that when the turn actually starts, so a caller
        that only asks the question leaves the process in the pool.
        """
        if not (self.conversation_id or "").strip():
            return False
        key = self._pool_key()
        fingerprint = _mcp_fingerprint(self._resolve_mcp())
        now = time.monotonic()
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            loop = None
        with _SESSION_GUARD:
            live = _SESSIONS.get(key)
            if live is None or key in _OMP_TURNS:
                return False
            if now - live.last_used >= self.idle_timeout:
                return False
            usable = live.client.is_alive() if loop is None else _session_usable(live, loop)
            return bool(usable and live.mcp_fingerprint == fingerprint)

    def _seat_approve_all(self) -> bool:
        raw = None
        if isinstance(self.swarm_config, dict):
            entry = (self.swarm_config.get("cli_agents") or {}).get(self.name)
            if isinstance(entry, dict):
                raw = entry
        return seat_requests_approve_all(
            self.name, list(self.config.cmd or []), raw=raw
        )

    def _merged_env(self, extra_env: dict[str, str] | None) -> dict[str, str]:
        merged = dict(self.extra_env)
        if extra_env:
            merged.update({str(key): str(value) for key, value in extra_env.items()})
        return merged

    @classmethod
    def from_config(
        cls,
        name: str,
        raw: dict[str, Any],
        *,
        conversation_id: str = "",
        user_key: str = "",
        seat_id: str = "",
        agent_cmd: list[str] | None = None,
        acpx_bin: str | None = "acpx",
        extra_env: dict[str, str] | None = None,
        idle_timeout: float = DEFAULT_IDLE_TIMEOUT,
        mcp_servers: dict[str, Any] | None = None,
        missing_acpx: str = "",
        capability_error: str = "",
        swarm_config: dict[str, Any] | None = None,
    ) -> AcpAdapter:
        cli = CliAdapter.from_config(name, raw)
        return cls.from_cli(
            cli,
            conversation_id=conversation_id,
            user_key=user_key,
            seat_id=seat_id,
            agent_cmd=agent_cmd,
            acpx_bin=acpx_bin,
            extra_env=extra_env,
            idle_timeout=idle_timeout,
            mcp_servers=mcp_servers if mcp_servers is not None else raw.get("mcp_servers") or raw.get("mcpServers"),
            missing_acpx=missing_acpx,
            capability_error=capability_error,
            swarm_config=swarm_config,
        )

    @classmethod
    def from_cli(
        cls,
        cli: CliAdapter,
        *,
        conversation_id: str = "",
        user_key: str = "",
        seat_id: str = "",
        agent_cmd: list[str] | None = None,
        acpx_bin: str | None = "acpx",
        extra_env: dict[str, str] | None = None,
        idle_timeout: float = DEFAULT_IDLE_TIMEOUT,
        mcp_servers: dict[str, Any] | None = None,
        missing_acpx: str = "",
        capability_error: str = "",
        swarm_config: dict[str, Any] | None = None,
    ) -> AcpAdapter:
        return cls(
            cli.config,
            conversation_id=conversation_id,
            user_key=user_key,
            seat_id=seat_id,
            agent_cmd=agent_cmd,
            acpx_bin=acpx_bin,
            extra_env=extra_env,
            idle_timeout=idle_timeout,
            mcp_servers=mcp_servers if mcp_servers is not None else cli.config.mcp_servers,
            missing_acpx=missing_acpx,
            capability_error=capability_error,
            swarm_config=swarm_config,
        )

    def is_available(self) -> bool:
        from swarm.core.cli_catalog import which_cli

        if self.agent_cmd and (
            os.path.sep in self.agent_cmd[0] or which_cli(self.agent_cmd[0])
        ):
            return True
        launch = acp_launch_command(self.name)
        return bool(launch and which_cli(launch[0]))

    def set_mcp_servers(self, servers: dict[str, Any] | None) -> None:
        self._mcp_servers = servers or {}

    def session_policy(self) -> dict[str, Any]:
        return {
            "resume_argv": [],
            "can_resume": False,
            "resume_declared": True,
            "notes": "ACP session reuse is owned by AcpAdapter, not CLI --resume",
        }

    def can_resume(self) -> bool:
        return False

    @staticmethod
    def build_acpx_argv(
        name: str,
        *,
        prompt: str | None = None,
        cwd: str | None = None,
        session_name: str | None = None,
        approve_all: bool = False,
        mcp_config_path: str | None = None,
        action: str = "prompt",
        acpx_bin: str = "acpx",
    ) -> list[str]:
        """acpx argv for a named local agent. Secrets never appear here."""
        from swarm.core.moa.policy import assert_participant_name

        launch = acp_launch_command(name) or [assert_participant_name(name)]
        argv: list[str] = [acpx_bin, "--format", "json"]
        argv.extend(acpx_permission_flags(name, approve_all=approve_all))
        if cwd:
            argv.extend(["--cwd", cwd])
        if mcp_config_path:
            argv.extend(["--mcp-config", mcp_config_path])
        argv.extend(["--agent", " ".join(launch)])
        if session_name:
            argv.extend(["-s", session_name])
        if action == "cancel":
            argv.append("cancel")
        elif action == "close":
            argv.extend(["sessions", "close"])
        elif action == "sessions-new":
            argv.extend(["sessions", "new"])
        elif prompt is not None:
            argv.append(prompt)
        return argv

    async def run(
        self,
        prompt: str,
        *,
        workdir: str | None = None,
        extra_env: dict[str, str] | None = None,
        session_id: str | None = None,
        session_mode: str | None = None,
        run_owner: dict[str, str] | None = None,
    ) -> CliResult:
        stream = self.stream_run(
            prompt,
            workdir=workdir,
            extra_env=extra_env,
            session_id=session_id,
            session_mode=session_mode,
            run_owner=run_owner,
        )
        if self.name == "omp" and session_mode == "exact" and session_id:
            key = self._pool_key()
            with _SESSION_GUARD:
                live = _SESSIONS.get(key) if all(key) else None
            if (
                live is not None
                and live.session_id == session_id
                and live.loop is not None
                and live.loop is not asyncio.get_running_loop()
                and live.loop.is_running()
            ):
                return await self._collect_on_session_loop(key, live, live.loop, stream)
        return await self._collect_result(stream)

    async def _collect_on_session_loop(
        self,
        key: _SessionKey,
        live: LiveAcpSession,
        loop: asyncio.AbstractEventLoop,
        stream: AsyncIterator[CliStreamChunk],
    ) -> CliResult:
        # The stdio client and its per-session reservation belong to the loop
        # that opened it. A headless caller can submit there without moving it
        # or starting a replacement session.
        abandoned = threading.Event()

        async def collect() -> CliResult:
            with _SESSION_GUARD:
                current = _SESSIONS.get(key)
            if abandoned.is_set() or current is not live:
                return CliResult(
                    name=self.name, ok=False, text="",
                    error="Selected OMP session is no longer live",
                    prompt_started=False,
                )
            return await self._collect_result(stream)

        turn = collect()
        try:
            pending = asyncio.run_coroutine_threadsafe(turn, loop)
        except RuntimeError:
            turn.close()
            return CliResult(
                name=self.name, ok=False, text="",
                error="Selected OMP session loop is unavailable",
                prompt_started=False,
            )
        try:
            return await asyncio.wait_for(
                asyncio.wrap_future(pending), timeout=float(self.config.timeout or 180.0)
            )
        except TimeoutError:
            return CliResult(
                name=self.name, ok=False, text="",
                error="Timed out waiting for the selected OMP session loop",
                prompt_started=None,
            )
        finally:
            abandoned.set()

    async def _collect_result(self, stream: AsyncIterator[CliStreamChunk]) -> CliResult:
        result: CliResult | None = None
        async for chunk in stream:
            if chunk.final:
                result = chunk.result
        if result is None:
            return CliResult(
                name=self.name,
                ok=False,
                text="",
                error="ACP stream ended without a result",
            )
        return result

    async def stream_run(
        self,
        prompt: str,
        *,
        workdir: str | None = None,
        extra_env: dict[str, str] | None = None,
        session_id: str | None = None,
        session_mode: str | None = None,
        run_owner: dict[str, str] | None = None,  # noqa: ARG002
    ) -> AsyncIterator[CliStreamChunk]:
        key = self._pool_key()
        ephemeral = not key[0]
        mode = str(session_mode or "").strip().lower()
        omp = key[1] == "omp"
        exact = omp and (session_id is not None or mode == "exact")
        live: LiveAcpSession | None = None
        if self.missing_acpx and self.acpx_bin is None:
            yield CliStreamChunk(
                final=True,
                result=CliResult(
                    name=self.name,
                    ok=False,
                    text="",
                    error=self.missing_acpx or acpx_missing_message(),
                    prompt_started=False,
                ),
            )
            return
        if self.capability_error:
            yield CliStreamChunk(
                final=True,
                result=CliResult(
                    name=self.name, ok=False, text="", error=self.capability_error,
                    prompt_started=False,
                ),
            )
            return
        if not self.agent_cmd:
            yield CliStreamChunk(
                final=True,
                result=CliResult(
                    name=self.name,
                    ok=False,
                    text="",
                    error=f"{self.name} has no ACP launch command",
                    prompt_started=False,
                ),
            )
            return

        reserved = omp and not ephemeral
        busy = False
        if reserved:
            with _SESSION_GUARD:
                busy = key in _OMP_TURNS
                if not busy:
                    _OMP_TURNS.add(key)
        if busy:
            yield CliStreamChunk(
                final=True,
                result=CliResult(
                    name=self.name, ok=False, text="", error="OMP session is busy; retry this turn",
                    prompt_started=False,
                ),
            )
            return

        start = time.monotonic()
        prompt_began = False
        prompt_finished = False
        try:
            self._call_env = self._merged_env(extra_env)
            if exact:
                live = self._exact_session(key, session_id, mode, workdir)
                fresh = False
            else:
                live = await self._ensure_session(workdir, force_fresh=mode == "fresh")
                fresh = bool(self._last_session_fresh or ephemeral)
            self._prompt_session = live
            parts: list[str] = []
            timeout = float(self.config.timeout or 180.0)
            if exact and self.exact_stop is not None and self.exact_stop.is_set():
                raise AcpProtocolError("The selected OMP turn was stopped before dispatch")
            prompt_began = True
            async for delta in live.client.session_prompt(
                live.session_id, prompt, timeout=timeout
            ):
                if delta:
                    parts.append(delta)
                    yield CliStreamChunk(delta=delta)
            prompt_finished = True
            text = "".join(parts)
            live.last_used = time.monotonic()
            self.last_used = live.last_used
            result = CliResult(
                name=self.name,
                ok=True,
                text=text,
                returncode=0,
                duration=time.monotonic() - start,
                session_id=live.session_id,
                fresh_session=fresh,
            )
        except asyncio.CancelledError:
            if live is not None and not omp:
                await live.client.session_cancel(live.session_id)
            raise
        except (AcpProtocolError, OSError) as exc:
            result = CliResult(
                name=self.name,
                ok=False,
                text="",
                error=str(exc),
                duration=time.monotonic() - start,
                stderr=live.client.stderr if live is not None else "",
                prompt_started=None if prompt_began else False,
            )
        finally:
            self._prompt_session = None
            self._call_env = None
            if reserved:
                with _SESSION_GUARD:
                    if prompt_began and not prompt_finished and _SESSIONS.get(key) is live:
                        # An interrupted turn can still have unread updates on this client.
                        _SESSIONS.pop(key, None)
                    _OMP_TURNS.discard(key)
            if live is not None and (ephemeral or (omp and prompt_began and not prompt_finished)):
                if omp and not prompt_finished:
                    await live.client.close()
                else:
                    await self._shutdown_live(live)
        yield CliStreamChunk(final=True, result=result)

    def _exact_session(
        self, key: _SessionKey, session_id: str | None, mode: str, workdir: str | None = None
    ) -> LiveAcpSession:
        if not session_id or not all(key) or mode not in ("", "exact"):
            raise AcpProtocolError("An exact OMP turn requires a scoped live session ID and no new-session mode")
        loop = asyncio.get_running_loop()
        fingerprint = _mcp_fingerprint(self._resolve_mcp())
        with _SESSION_GUARD:
            live = _SESSIONS.get(key)
            if (
                live is not None
                and live.session_id == session_id
                and len(_omp_matches(session_id)) == 1
                and (not live.workspace or (
                    os.path.isdir(live.workspace) and os.path.realpath(live.workspace) == live.workspace
                ))
                and (not workdir or os.path.realpath(workdir) == live.workspace)
                and live.loop is loop
                and live.client.is_alive()
                and time.monotonic() - live.last_used < min(self.idle_timeout, live.idle_timeout)
                and live.mcp_fingerprint == fingerprint
            ):
                return live
        raise AcpProtocolError("Selected OMP session is not live for this conversation and seat")

    async def cancel(self) -> None:
        live = self._prompt_session
        if live is None and self.name != "omp":
            with _SESSION_GUARD:
                live = _SESSIONS.get(self._pool_key())
        if live is not None and _session_usable(live, asyncio.get_running_loop()):
            await live.client.session_cancel(live.session_id)

    async def close(self) -> None:
        await close_conversation_session(
            self.conversation_id, self.name, user_key=self.user_key, seat_id=self.seat_id
        )

    async def reap_idle(self) -> None:
        now = time.monotonic()
        loop = asyncio.get_running_loop()
        stale = []
        with _SESSION_GUARD:
            for key, live in list(_SESSIONS.items()):
                if key[1] == "omp":
                    if key in _OMP_TURNS:
                        continue
                    if live.loop is not loop and live.loop is not None and not live.loop.is_closed():
                        continue
                    timeout = live.idle_timeout if key != self._pool_key() else self.idle_timeout
                else:
                    timeout = self.idle_timeout
                if now - live.last_used >= timeout or not _session_usable(live, loop):
                    stale.append(_SESSIONS.pop(key))
        for live in stale:
            await _close_pooled_session(live)

    def _mcp_array(self, caps: Any) -> list[dict[str, Any]]:
        agent_caps = (caps or {}).get("agentCapabilities") if isinstance(caps, dict) else {}
        mcp = mcp_servers_for_session(
            self._resolve_mcp(),
            {
                "mcpCapabilities": (agent_caps or {}).get("mcpCapabilities") or {},
                "loadSession": (agent_caps or {}).get("loadSession"),
            },
            cli_name=self.name,
        )
        if self.name in NO_LOAD_SESSION_CLIS:
            return []
        return mcp

    async def _shutdown_live(self, live: LiveAcpSession) -> None:
        try:
            await live.client.session_close(live.session_id)
        except (AcpProtocolError, OSError, RuntimeError):
            logger.debug("ACP one-off session/close failed", exc_info=True)
        try:
            await live.client.close()
        except (AcpProtocolError, OSError, RuntimeError):
            logger.debug("ACP one-off client close failed", exc_info=True)

    async def _ensure_session(
        self, workdir: str | None, *, force_fresh: bool = False
    ) -> LiveAcpSession:
        await self.reap_idle()
        fingerprint = _mcp_fingerprint(self._resolve_mcp())
        loop = asyncio.get_running_loop()
        ephemeral = not (self.conversation_id or "").strip()
        if ephemeral:
            self._last_session_fresh = True
            return await self._spawn_session(workdir, fingerprint, loop, pool=False)

        key = self._pool_key()
        claimed: LiveAcpSession | None = None
        with _SESSION_GUARD:
            live = _SESSIONS.get(key)
            if live is not None and not _session_usable(live, loop):
                if key[1] == "omp" and live.loop is not loop and live.loop is not None and not live.loop.is_closed():
                    raise AcpProtocolError("OMP session belongs to a different runtime loop")
                _SESSIONS.pop(key, None)
                _discard_client(live.client)
                live = None
            reuse = (
                not force_fresh
                and live is not None
                and time.monotonic() - live.last_used < self.idle_timeout
                and live.mcp_fingerprint == fingerprint
            )
            if reuse and live is not None:
                live.last_used = time.monotonic()
                self.last_used = live.last_used
                self.last_agent_argv = list(live.client.argv)
                self._last_session_fresh = False
                return live
            if live is not None:
                # Claim exclusive ownership under the lock so a concurrent
                # turn cannot reopen the same client.
                claimed = _SESSIONS.pop(key, None)

        if claimed is not None:
            live = claimed
            try:
                await live.client.session_close(live.session_id)
                session_id = await live.client.session_new(
                    cwd=workdir, mcp_servers=self._mcp_array(live.capabilities)
                )
            except (AcpProtocolError, OSError, RuntimeError):
                logger.debug("ACP MCP reopen failed; closing client", exc_info=True)
                try:
                    await live.client.close()
                except (AcpProtocolError, OSError, RuntimeError):
                    logger.debug(
                        "ACP client close after MCP reopen failure", exc_info=True
                    )
            except BaseException:
                try:
                    await live.client.close()
                except (AcpProtocolError, OSError, RuntimeError):
                    logger.debug(
                        "ACP client close after MCP reopen failure", exc_info=True
                    )
                raise
            else:
                live.session_id = session_id
                live.workspace = os.path.realpath(workdir) if workdir else None
                live.mcp_fingerprint = fingerprint
                live.last_used = time.monotonic()
                with _SESSION_GUARD:
                    _SESSIONS[key] = live
                self.last_used = live.last_used
                self.last_agent_argv = list(live.client.argv)
                self._last_session_fresh = True
                return live

        spawned = await self._spawn_session(workdir, fingerprint, loop, pool=True)
        self._last_session_fresh = True
        return spawned

    def _handle_usage_update(self, payload: dict[str, Any]) -> None:
        """Ingest an ACP ``usage_update`` notification into the usage ledger (#2769)."""
        try:
            from swarm.core import usage_guardrails

            # The chat and job guards key the ledger by conversation. An ACP
            # session id is a different string; preferring it made every
            # session cap read an empty row. The agent session id stays in
            # the event metadata.
            session_id = str(self.conversation_id or payload.get("sessionId") or "")
            usage_guardrails.ingest_acp_usage_update(
                usage_guardrails.get_default_ledger(),
                str(self.name or "acp"),
                payload,
                session_id=session_id,
            )
        except Exception:
            logger.debug("Failed to ingest ACP usage_update", exc_info=True)

    async def _spawn_session(
        self,
        workdir: str | None,
        fingerprint: str,
        loop: asyncio.AbstractEventLoop,
        *,
        pool: bool,
    ) -> LiveAcpSession:
        client = AcpStdioClient(
            list(self.agent_cmd or []),
            cwd=workdir,
            extra_env=self._call_env if self._call_env is not None else dict(self.extra_env),
            approve_all=self._seat_approve_all(),
            approve_reads=True,
            workdir=workdir,
            on_usage_update=self._handle_usage_update,
        )
        self.last_agent_argv = list(client.argv)
        try:
            caps = await client.initialize()
            session_id = await client.session_new(
                cwd=workdir, mcp_servers=self._mcp_array(caps)
            )
        except BaseException:
            try:
                await client.close()
            except (AcpProtocolError, OSError, RuntimeError):
                logger.debug("ACP client close after spawn failure", exc_info=True)
            raise
        live = LiveAcpSession(
            conversation_id=self.conversation_id,
            cli_name=self.name,
            session_id=session_id,
            client=client,
            mcp_fingerprint=fingerprint,
            last_used=time.monotonic(),
            idle_timeout=self.idle_timeout,
            capabilities=caps,
            loop=loop,
            workspace=os.path.realpath(workdir) if workdir else None,
        )
        if pool:
            key = self._pool_key()
            with _SESSION_GUARD:
                _SESSIONS[key] = live
        self.last_used = live.last_used
        return live

    def _resolve_mcp(self) -> dict[str, Any]:
        if self._mcp_servers:
            return dict(self._mcp_servers)
        if self.swarm_config:
            try:
                from swarm.core.mcp_plugins import enabled_mcp_servers

                return enabled_mcp_servers(self.swarm_config)
            except Exception:
                logger.debug("swarm MCP lookup skipped", exc_info=True)
        return {}


__all__ = [
    "AcpAdapter",
    "DEFAULT_IDLE_TIMEOUT",
    "PINNED_ACPX_VERSION",
    "close_all_sessions_for_conversation",
    "close_conversation_session",
    "reset_sessions_for_tests",
    "seat_requests_approve_all",
]


def has_omp_conversation(user_key: str, seat_id: str, conversation_id: str) -> bool:
    """Disconnect must keep even a busy pool member's empty transcript."""
    key = _session_key(conversation_id, "omp", user_key=user_key, seat_id=seat_id)
    with _SESSION_GUARD:
        return all(key) and key in _SESSIONS
