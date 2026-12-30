"""Cached ACP ``initialize`` handshake. Never greps ``--help``."""

from __future__ import annotations

import asyncio
import logging
import os
import threading
import time
from dataclasses import dataclass, field
from typing import Any

from swarm.core import acp_launch as acp_launch_mod
from swarm.core.acp_launch import ACP_LAUNCH, acp_launch_command

logger = logging.getLogger(__name__)

HANDSHAKE_TTL_SEC = 300.0


@dataclass
class AcpCapabilities:
    ok: bool
    load_session: bool = False
    mcp_capabilities: dict[str, bool] = field(default_factory=dict)
    session_capabilities: dict[str, Any] = field(default_factory=dict)
    protocol_version: Any = None
    error: str = ""
    agent_name: str = ""

    def as_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "loadSession": self.load_session,
            "mcpCapabilities": dict(self.mcp_capabilities),
            "sessionCapabilities": dict(self.session_capabilities),
            "protocolVersion": self.protocol_version,
            "error": self.error,
            "agent": self.agent_name,
        }


@dataclass
class _CacheEntry:
    caps: AcpCapabilities
    fingerprint: str
    cached_at: float


_CACHE: dict[str, _CacheEntry] = {}


def clear_capability_cache() -> None:
    _CACHE.clear()


def _binary_path(name: str, agent_cmd: list[str] | None) -> str:
    argv = list(agent_cmd or acp_launch_command(name) or [])
    if not argv:
        return ""
    exe = str(argv[0] or "")
    if os.path.sep in exe:
        return exe
    return acp_launch_mod.which_cli(exe) or exe


def _launch_file(raw: str, *, resolve_bare: bool) -> str | None:
    """A path or the argv0 binary. Subcommand words are not launch files."""
    if os.path.sep in raw or (os.altsep and os.altsep in raw) or os.path.isfile(raw):
        return raw
    if not resolve_bare:
        return None
    return acp_launch_mod.which_cli(raw) or raw


def binary_fingerprint(name: str, agent_cmd: list[str] | None = None) -> str:
    """``path:mtime`` for launch files so a replace busts the cache.

    Only argv0 and tokens that are already paths are files. A later word
    such as ``agent`` or ``stdio`` is a subcommand; resolving it on PATH
    would pin the cache to an unrelated binary that happens to share the name.
    """
    argv = list(agent_cmd or acp_launch_command(name) or [])
    if not argv:
        return _binary_path(name, agent_cmd) + ":0"
    parts: list[str] = []
    for index, item in enumerate(argv):
        path = _launch_file(str(item or ""), resolve_bare=index == 0)
        if path is None:
            continue
        mtime = 0.0
        try:
            if path and os.path.isfile(path):
                mtime = os.path.getmtime(path)
        except OSError:
            mtime = 0.0
        parts.append(f"{path}:{mtime}")
    return "|".join(parts) if parts else _binary_path(name, agent_cmd) + ":0"


def cache_key(
    name: str,
    agent_cmd: list[str] | None,
    extra_env: dict[str, str] | None = None,
) -> str:
    cmd = " ".join(agent_cmd or acp_launch_command(name) or [])
    env_part = ""
    if extra_env:
        interesting = {
            key: extra_env[key]
            for key in sorted(extra_env)
            if key.startswith("ACP_FAKE_") or key == "ACP_FAKE_FAIL_INIT"
        }
        if interesting:
            import json

            env_part = "|" + json.dumps(interesting, sort_keys=True)
    return f"{(name or '').strip().lower()}|{cmd}{env_part}"


def _cached_entry(key: str, fingerprint: str, *, use_cache: bool) -> AcpCapabilities | None:
    if not use_cache:
        return None
    entry = _CACHE.get(key)
    if entry is None:
        return None
    if entry.fingerprint != fingerprint:
        return None
    if time.monotonic() - entry.cached_at >= HANDSHAKE_TTL_SEC:
        return None
    return entry.caps


def _store(key: str, fingerprint: str, caps: AcpCapabilities) -> AcpCapabilities:
    _CACHE[key] = _CacheEntry(
        caps=caps, fingerprint=fingerprint, cached_at=time.monotonic()
    )
    return caps


def cache_handshake_for_tests(
    name: str,
    caps: AcpCapabilities,
    *,
    agent_cmd: list[str] | None = None,
) -> None:
    """Install a handshake row tests can read back through the catalog."""
    key = cache_key(name, agent_cmd)
    _store(key, binary_fingerprint(name, agent_cmd), caps)


async def probe_acp_capability(
    name: str,
    *,
    agent_cmd: list[str] | None = None,
    extra_env: dict[str, str] | None = None,
    timeout: float = 4.0,
    use_cache: bool = True,
) -> AcpCapabilities:
    """Spawn the ACP launch command, send ``initialize``, cache the result."""
    key = cache_key(name, agent_cmd, extra_env)
    fingerprint = binary_fingerprint(name, agent_cmd)
    cached = _cached_entry(key, fingerprint, use_cache=use_cache)
    if cached is not None:
        return cached
    argv = list(agent_cmd or acp_launch_command(name) or [])
    if not argv:
        caps = AcpCapabilities(ok=False, error=f"{name} has no ACP launch command")
        return _store(key, fingerprint, caps)
    from swarm.core.acp_protocol import AcpStdioClient

    client = AcpStdioClient(argv, extra_env=extra_env)
    try:
        result = await client.initialize(timeout=timeout)
        agent_caps = result.get("agentCapabilities") or {}
        mcp = agent_caps.get("mcpCapabilities") or {}
        caps = AcpCapabilities(
            ok=True,
            load_session=bool(agent_caps.get("loadSession")),
            mcp_capabilities={
                str(k): bool(v) for k, v in mcp.items() if isinstance(v, (bool, int))
            },
            session_capabilities=dict(agent_caps.get("sessionCapabilities") or {}),
            protocol_version=result.get("protocolVersion"),
            agent_name=str((result.get("agentInfo") or {}).get("name") or name),
        )
    except Exception as exc:
        logger.info("ACP initialize handshake failed for %s: %s", name, exc)
        caps = AcpCapabilities(ok=False, error=str(exc))
    finally:
        await client.close()
    return _store(key, fingerprint, caps)


def probe_acp_capability_sync(
    name: str,
    *,
    agent_cmd: list[str] | None = None,
    extra_env: dict[str, str] | None = None,
    timeout: float = 4.0,
    use_cache: bool = True,
) -> AcpCapabilities:
    """Sync wrapper for bind/catalog. Uses a worker thread when a loop is running."""

    async def _run() -> AcpCapabilities:
        return await probe_acp_capability(
            name,
            agent_cmd=agent_cmd,
            extra_env=extra_env,
            timeout=timeout,
            use_cache=use_cache,
        )

    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(_run())

    holder: list[AcpCapabilities] = []
    errors: list[BaseException] = []

    def _thread() -> None:
        try:
            holder.append(asyncio.run(_run()))
        except BaseException as exc:  # noqa: BLE001 — surface any probe failure
            errors.append(exc)

    worker = threading.Thread(target=_thread, name=f"acp-probe-{name}", daemon=True)
    worker.start()
    worker.join(timeout=float(timeout) + 2.0)
    if worker.is_alive():
        return AcpCapabilities(ok=False, error=f"ACP handshake timed out for {name}")
    if errors:
        return AcpCapabilities(ok=False, error=str(errors[0]))
    if holder:
        return holder[0]
    return AcpCapabilities(ok=False, error=f"ACP handshake produced no result for {name}")


def cached_handshake(name: str) -> dict[str, Any] | None:
    cmd = acp_launch_command(name)
    key = cache_key(name, cmd)
    fingerprint = binary_fingerprint(name, cmd)
    caps = _cached_entry(key, fingerprint, use_cache=True)
    return caps.as_dict() if caps is not None else None


def _launch_binary_exists(name: str) -> bool:
    path = _binary_path(name, None)
    return bool(path and os.path.isfile(path))


def probe_installed_handshakes(
    names: list[str] | None = None,
    *,
    timeout: float = 4.0,
) -> dict[str, dict[str, Any]]:
    """Probe CLIs whose launch binary is a real file. Others use the cache.

    Catalog tests mock ``which_cli`` to a non-file path so this never spawns
    every catalog CLI; presence is injected, not inferred from pytest.
    """
    from swarm.core.cli_catalog import catalog_names

    keys = list(names) if names is not None else list(catalog_names())
    out: dict[str, dict[str, Any]] = {}
    for name in keys:
        if not acp_launch_command(name):
            cached = cached_handshake(name)
            if cached:
                out[name] = cached
            continue
        if _launch_binary_exists(name):
            caps = probe_acp_capability_sync(name, timeout=timeout)
            out[name] = caps.as_dict()
            continue
        cached = cached_handshake(name)
        if cached:
            out[name] = cached
    return out


# Imported by catalog docs / tests that list known ACP names.
KNOWN_ACP_NAMES: tuple[str, ...] = tuple(sorted(ACP_LAUNCH))
