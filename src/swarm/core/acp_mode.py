"""Per-seat ACP mode: auto (default) | acp | raw."""

from __future__ import annotations

import logging
from typing import Any

from swarm.core.acp_launch import (
    PINNED_ACPX_VERSION,
    acp_launch_readiness,
    acpx_missing_message,
)
from swarm.core.cli_adapter import CliAdapter

logger = logging.getLogger(__name__)

ACP_MODES: tuple[str, ...] = ("auto", "acp", "raw")


def normalize_acp_mode(raw: Any) -> str:
    value = str(raw or "auto").strip().lower()
    return value if value in ACP_MODES else "auto"


def acpx_is_available(acpx_bin: str = "acpx") -> bool:
    from swarm.core.cli_catalog import which_cli

    return which_cli(acpx_bin) is not None


def resolve_seat_adapter(
    cli: CliAdapter,
    *,
    mode: str = "auto",
    conversation_id: str = "",
    user_key: str = "",
    seat_id: str = "",
    acpx_available: bool | None = None,
    capable: bool | None = None,
    capability_error: str = "",
    agent_cmd: list[str] | None = None,
    extra_env: dict[str, str] | None = None,
    mcp_servers: dict[str, Any] | None = None,
    swarm_config: dict[str, Any] | None = None,
    runtime_notice: dict[str, str] | None = None,
) -> tuple[Any, str]:
    """Pick AcpAdapter or the given CliAdapter. Never mutates CliAdapter.

    Returns ``(adapter, reason)``. ``raw`` always returns ``cli``.
    ``auto`` falls back to ``cli`` when acpx is missing, the CLI is raw-only,
    the launch/adapter binary is absent, or the handshake failed.
    """
    from swarm.core.acp_adapter import AcpAdapter

    chosen_mode = normalize_acp_mode(mode)
    have_acpx = acpx_is_available() if acpx_available is None else bool(acpx_available)
    is_capable = True if capable is None else bool(capable)

    if chosen_mode == "raw":
        reason = "mode=raw; using CliAdapter print path"
        logger.info("%s: %s", cli.name, reason)
        return cli, reason

    if not have_acpx:
        reason = acpx_missing_message()
        if chosen_mode == "auto":
            logger.warning("%s: auto → raw (%s)", cli.name, reason)
            return cli, reason
        logger.error("%s: mode=acp but acpx is missing: %s", cli.name, reason)
        adapter = AcpAdapter.from_cli(
            cli,
            conversation_id=conversation_id,
            user_key=user_key,
            seat_id=seat_id,
            agent_cmd=agent_cmd,
            acpx_bin=None,
            extra_env=extra_env,
            mcp_servers=mcp_servers,
            missing_acpx=reason,
        )
        return adapter, reason

    ready = acp_launch_readiness(cli.name, agent_cmd=agent_cmd)
    if not ready["ok"]:
        reason = str(ready.get("warning") or ready.get("reason") or "ACP launch is not available")
        if ready.get("warning") and runtime_notice is not None:
            runtime_notice["acp_user_notice"] = str(ready["warning"])
        if chosen_mode == "auto":
            logger.warning("%s: auto → raw (%s)", cli.name, reason)
            return cli, reason
        logger.error("%s: mode=acp but launch is unavailable: %s", cli.name, reason)
        adapter = AcpAdapter.from_cli(
            cli,
            conversation_id=conversation_id,
            user_key=user_key,
            seat_id=seat_id,
            agent_cmd=agent_cmd,
            extra_env=extra_env,
            mcp_servers=mcp_servers,
            capability_error=reason,
        )
        return adapter, reason

    if not is_capable:
        reason = capability_error or "ACP initialize handshake failed"
        if chosen_mode == "auto":
            logger.info("%s: auto → raw (%s)", cli.name, reason)
            return cli, reason
        logger.error("%s: mode=acp but handshake failed: %s", cli.name, reason)
        adapter = AcpAdapter.from_cli(
            cli,
            conversation_id=conversation_id,
            user_key=user_key,
            seat_id=seat_id,
            agent_cmd=agent_cmd,
            extra_env=extra_env,
            mcp_servers=mcp_servers,
            capability_error=reason,
        )
        return adapter, reason

    reason = f"mode={chosen_mode}; using AcpAdapter (acpx {PINNED_ACPX_VERSION})"
    logger.info("%s: %s", cli.name, reason)
    adapter = AcpAdapter.from_cli(
        cli,
        conversation_id=conversation_id,
        user_key=user_key,
        seat_id=seat_id,
        agent_cmd=agent_cmd,
        extra_env=extra_env,
        mcp_servers=mcp_servers,
        swarm_config=swarm_config,
    )
    return adapter, reason


def bind_runtime_adapter(
    cli: CliAdapter,
    *,
    params: dict[str, Any] | None = None,
    config: dict[str, Any] | None = None,
    conversation_id: str | None = None,
    default_agent: str = "cli_agent",
) -> Any:
    """Resolve ACP vs raw for one CLI seat. Existing CliAdapter is unchanged.

    Always walks the real resolver. Tests inject acpx presence via
    ``acpx_is_available`` — this function does not short-circuit on pytest.
    """
    if not isinstance(cli, CliAdapter):
        return cli
    if params is None:
        params = {}
    cfg = config or {}
    name = cli.name
    entry = ((cfg.get("cli_agents") or {}).get(name) or {})
    if not isinstance(entry, dict):
        entry = {}
    mode = normalize_acp_mode(
        params.get("acp_mode") or entry.get("acp_mode") or entry.get("cli_mode") or "auto"
    )
    cid = str(
        conversation_id
        if conversation_id is not None
        else params.get("conversation_id")
        or ""
    )
    mcp = entry.get("mcp_servers") or entry.get("mcpServers")
    have_acpx = acpx_is_available()
    capable = True
    cap_error = ""
    ready = acp_launch_readiness(name)
    # In auto mode, do not bypass an explicitly overridden executable (for
    # example a wrapper script or test shim) with host acpx, while still
    # surfacing any launcher availability warning.
    configured_cmd = entry.get("cmd")
    if mode == "auto" and isinstance(configured_cmd, (list, tuple)) and configured_cmd:
        import os
        from pathlib import PureWindowsPath

        raw_bin = str(configured_cmd[0] or "").strip()
        if raw_bin:
            base = PureWindowsPath(raw_bin).name.lower()
            for suffix in (".exe", ".cmd", ".bat"):
                if base.endswith(suffix):
                    base = base[: -len(suffix)]
            expected = name.strip().lower()
            from swarm.core.cli_catalog import catalog_entry, which_cli

            cat = catalog_entry(expected) or {}
            cat_cmd = cat.get("cmd")
            cat_names = {expected}
            cat_exe = expected
            if isinstance(cat_cmd, (list, tuple)) and cat_cmd:
                cat_exe = str(cat_cmd[0] or "").strip() or expected
                cat_base = PureWindowsPath(cat_exe).name.lower()
                for suffix in (".exe", ".cmd", ".bat"):
                    if cat_base.endswith(suffix):
                        cat_base = cat_base[: -len(suffix)]
                if cat_base:
                    cat_names.add(cat_base)
            is_custom = base not in cat_names
            if not is_custom and ("/" in raw_bin or "\\" in raw_bin):
                resolved_cat = which_cli(cat_exe)
                if not resolved_cat:
                    is_custom = True
                else:
                    try:
                        is_custom = os.path.normcase(
                            os.path.realpath(raw_bin)
                        ) != os.path.normcase(os.path.realpath(resolved_cat))
                    except OSError:
                        is_custom = True
            if is_custom:
                if ready.get("warning"):
                    params["acp_user_notice"] = str(ready["warning"])
                logger.info(
                    "CLI seat %s runtime: mode=auto; keeping CliAdapter for custom cmd %r",
                    name,
                    raw_bin,
                )
                return cli
    # acpx absence already selects raw. Probing here would spawn the agent
    # and then throw the handshake away.
    if mode != "raw" and have_acpx and ready.get("ok"):
        try:
            from swarm.core.acp_capability import probe_acp_capability_sync

            caps = probe_acp_capability_sync(name)
            capable = bool(caps.ok)
            cap_error = str(caps.error or "")
        except Exception as exc:
            capable = False
            cap_error = str(exc)
    notice: dict[str, str] = {}
    if mode != "raw" and ready.get("warning"):
        notice["acp_user_notice"] = str(ready["warning"])
    from swarm.core.cli_sessions import resolve_thread

    scope = resolve_thread(params, default_agent=default_agent) if name == "omp" else None
    user_key, seat_id = scope or ("", "")
    adapter, reason = resolve_seat_adapter(
        cli,
        mode=mode,
        conversation_id=cid,
        user_key=user_key,
        seat_id=seat_id,
        acpx_available=have_acpx,
        capable=capable,
        capability_error=cap_error,
        mcp_servers=mcp if isinstance(mcp, dict) else None,
        swarm_config=cfg,
        runtime_notice=notice,
    )
    if notice.get("acp_user_notice"):
        params["acp_user_notice"] = notice["acp_user_notice"]
    if reason:
        logger.info("CLI seat %s runtime: %s", name, reason)
    return adapter
