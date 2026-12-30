"""Per-CLI ACP launch commands, probe classification, and acpx pin.

Launch argv points at **local** binaries (acpx ``agents.<name>.command``),
never npx defaults. Capability is decided by an ``initialize`` handshake
elsewhere — this module only names the command and the static raw/adapter
rows the catalog can show before a handshake lands.
"""

from __future__ import annotations

from typing import Any

from swarm.core.cli_catalog import which_cli

# Pinned acpx version for host installs and opt-in Docker builds.
PINNED_ACPX_VERSION = "0.20.0"

ACP_LAUNCH: dict[str, list[str]] = {
    "grok": ["grok", "agent", "stdio"],
    "gemini": ["gemini", "--acp"],
    "qwen": ["qwen", "--acp"],
    "opencode": ["opencode", "acp"],
    "omp": ["omp", "acp"],
    "goose": ["goose", "acp"],
    "claude": ["claude-agent-acp"],
    "codex": ["codex-acp"],
    "pi": ["pi-acp"],
}

RAW_ONLY_CLIS: frozenset[str] = frozenset({"agy", "kilocode", "ocr"})

# Adapter binaries that are not the catalog CLI itself.
ACP_ADAPTER_BINS: dict[str, str] = {
    "claude": "claude-agent-acp",
    "codex": "codex-acp",
    "pi": "pi-acp",
}

# Known transport holes when a handshake has not run yet.
KNOWN_NO_SSE: frozenset[str] = frozenset({"opencode", "goose"})
NO_MCP_CLIS: frozenset[str] = frozenset({"goose"})
NO_LOAD_SESSION_CLIS: frozenset[str] = frozenset({"goose"})

ACP_PROBE_STATUSES = frozenset({"acp", "raw", "adapter_missing"})


def acp_launch_command(name: str) -> list[str] | None:
    """Local ACP argv for ``name``, or None when the CLI is raw-only / unknown."""
    key = (name or "").strip().lower()
    if not key or key in RAW_ONLY_CLIS:
        return None
    cmd = ACP_LAUNCH.get(key)
    return list(cmd) if cmd else None


def acp_launch_readiness(
    name: str,
    agent_cmd: list[str] | None = None,
) -> dict[str, Any]:
    """Whether this CLI can be spawned as an ACP agent on this host."""
    import os

    key = (name or "").strip().lower()
    launch = list(agent_cmd) if agent_cmd else acp_launch_command(key)
    if key in RAW_ONLY_CLIS or not launch:
        return {
            "ok": False,
            "reason": f"{key or name} has no ACP launch command (raw print mode only)",
            "warning": "",
        }
    adapter_bin = ACP_ADAPTER_BINS.get(key)
    if adapter_bin and agent_cmd is None and which_cli(adapter_bin) is None:
        return {
            "ok": False,
            "reason": f"{adapter_bin} is not installed",
            "warning": adapter_missing_warning(key),
        }
    exe = launch[0]
    if os.path.sep in exe:
        present = os.path.isfile(exe)
    else:
        present = which_cli(exe) is not None
    if not present:
        warning = adapter_missing_warning(key) if adapter_bin else ""
        return {
            "ok": False,
            "reason": f"{exe} is not on PATH",
            "warning": warning,
        }
    return {"ok": True, "reason": "", "warning": ""}


def acpx_missing_message() -> str:
    """User-facing, actionable text when acpx is not on PATH."""
    return (
        f"acpx is not installed. ACP sessions need acpx {PINNED_ACPX_VERSION} "
        f"(npm install -g acpx@{PINNED_ACPX_VERSION}). Install it where "
        "Operating Swarm runs, or rebuild with --build-arg INSTALL_ACPX=true. "
        "auto mode falls back to raw "
        "print-mode (CliAdapter) until acpx is available."
    )


def adapter_missing_warning(name: str) -> str:
    key = (name or "").strip().lower()
    binary = ACP_ADAPTER_BINS.get(key)
    if key == "pi":
        return (
            "pi needs pi-acp (the ACP adapter) installed on PATH. "
            "The pi CLI itself is not an ACP server. Install pi-acp, "
            "or set this seat to raw print mode."
        )
    if binary:
        return (
            f"{key} needs the {binary} adapter on PATH for ACP. "
            f"Install {binary} or set this seat to raw print mode."
        )
    return ""


def probe_status_for(
    name: str,
    *,
    handshake: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Static + optional handshake row for the CLI catalog / seat settings."""
    key = (name or "").strip().lower()
    launch = acp_launch_command(key)
    row: dict[str, Any] = {
        "name": key,
        "launch": launch,
        "status": "raw",
        "reason": "",
        "warning": "",
        "loadSession": None,
        "mcpCapabilities": {},
        "sessionCapabilities": {},
        "probed": False,
    }
    if key in RAW_ONLY_CLIS or launch is None:
        row["status"] = "raw"
        row["reason"] = "CLI has no ACP launch command (raw print mode only)"
        return row

    adapter_bin = ACP_ADAPTER_BINS.get(key)
    if adapter_bin and which_cli(adapter_bin) is None:
        row["status"] = "adapter_missing"
        row["warning"] = adapter_missing_warning(key)
        row["reason"] = f"{adapter_bin} is not installed"
        return row

    exe = launch[0]
    if which_cli(exe) is None:
        row["status"] = "raw"
        row["reason"] = f"{exe} is not on PATH"
        if adapter_bin:
            row["status"] = "adapter_missing"
            row["warning"] = adapter_missing_warning(key)
        return row

    row["status"] = "acp"
    row["reason"] = "ACP launch command is present"
    if key in NO_LOAD_SESSION_CLIS:
        row["loadSession"] = False
        row["reason"] = "goose has no loadSession; a fresh session per conversation"
    if handshake:
        row["probed"] = True
        row["loadSession"] = handshake.get("loadSession")
        row["mcpCapabilities"] = dict(handshake.get("mcpCapabilities") or {})
        row["sessionCapabilities"] = dict(handshake.get("sessionCapabilities") or {})
        if handshake.get("ok") is False:
            row["status"] = "raw"
            row["reason"] = str(handshake.get("error") or "initialize handshake failed")
    return row


def acp_probe_payload(
    names: list[str] | None = None,
    *,
    handshakes: dict[str, dict[str, Any]] | None = None,
) -> dict[str, dict[str, Any]]:
    """``GET /v1/cli-agents/`` ``acp`` map: status per CLI."""
    from swarm.core.cli_catalog import catalog_names

    keys = list(names) if names is not None else list(catalog_names())
    if "goose" not in keys:
        keys.append("goose")
    cached = handshakes or {}
    return {name: probe_status_for(name, handshake=cached.get(name)) for name in keys}


def filter_mcp_servers(
    servers: Any,
    capabilities: Any | None = None,
    *,
    cli_name: str = "",
) -> dict[str, dict[str, Any]]:
    """Drop transports the agent did not advertise (e.g. opencode has no sse)."""
    from swarm.core.cli_mcp import normalize_mcp_servers

    normalized = normalize_mcp_servers(servers)
    name = (cli_name or "").strip().lower()
    if name in NO_MCP_CLIS:
        return {}
    mcp_caps: dict[str, Any] = {}
    if capabilities is not None:
        raw = getattr(capabilities, "mcp_capabilities", None)
        if raw is None and isinstance(capabilities, dict):
            raw = capabilities.get("mcpCapabilities") or capabilities.get("mcp_capabilities")
        if isinstance(raw, dict):
            mcp_caps = raw
    allow_sse = True
    allow_http = True
    if mcp_caps:
        if "sse" in mcp_caps:
            allow_sse = bool(mcp_caps.get("sse"))
        if "http" in mcp_caps:
            allow_http = bool(mcp_caps.get("http"))
    elif name in KNOWN_NO_SSE:
        allow_sse = False
    out: dict[str, dict[str, Any]] = {}
    for key, spec in normalized.items():
        transport = str(spec.get("type") or "").strip().lower()
        if spec.get("url"):
            if transport == "sse" and not allow_sse:
                continue
            if transport in {"http", "streamable-http", "streamable_http"} and not allow_http:
                continue
            if transport == "sse" and name in KNOWN_NO_SSE:
                continue
        out[key] = spec
    return out


def _nv_pairs(raw: Any) -> list[dict[str, str]]:
    """Serialize ACP env/headers maps as ``[{name, value}]`` arrays."""
    if isinstance(raw, dict):
        return [{"name": str(k), "value": str(v)} for k, v in raw.items()]
    if isinstance(raw, list):
        out: list[dict[str, str]] = []
        for item in raw:
            if isinstance(item, dict) and "name" in item and "value" in item:
                out.append({"name": str(item["name"]), "value": str(item["value"])})
        return out
    return []


def mcp_servers_for_session(
    servers: Any,
    capabilities: Any | None = None,
    *,
    cli_name: str = "",
) -> list[dict[str, Any]]:
    """ACP ``session/new`` ``mcpServers`` array. Secrets stay in env/headers."""
    filtered = filter_mcp_servers(servers, capabilities, cli_name=cli_name)
    rows: list[dict[str, Any]] = []
    for name, spec in filtered.items():
        entry: dict[str, Any] = {"name": name}
        if spec.get("command"):
            entry["command"] = spec["command"]
            entry["args"] = list(spec.get("args") or [])
            entry["env"] = _nv_pairs(spec.get("env"))
        elif spec.get("url"):
            entry["url"] = spec["url"]
            if spec.get("type"):
                entry["type"] = spec["type"]
            entry["headers"] = _nv_pairs(spec.get("headers"))
        else:
            continue
        rows.append(entry)
    return rows
