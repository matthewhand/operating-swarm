"""Shared HTTP allowlist policy for probing CLI executables.

Both ``/v1/seats/health`` and ``/v1/cli-agents/test`` accept a CLI identifier
over HTTP. Limiting HTTP probes to catalog-defined or operator-configured
entries prevents arbitrary command execution and file-existence oracles while
still letting Settings verify real configured agent CLIs.
"""

from __future__ import annotations

import os
from typing import Any


def allowed_http_clis() -> set[str]:
    """Bare executable/catalog names that HTTP CLI probe endpoints may inspect."""
    from swarm.core import cli_catalog, llm_task_routing

    allowed: set[str] = set()
    for name, entry in cli_catalog.CATALOG.items():
        allowed.add(name)
        cmd = entry.get("cmd") if isinstance(entry, dict) else None
        if isinstance(cmd, list) and cmd and isinstance(cmd[0], str) and cmd[0].strip():
            allowed.add(cmd[0].strip())
    cfg = llm_task_routing.load_swarm_config()
    cli_agents = cfg.get("cli_agents") if isinstance(cfg, dict) else None
    if isinstance(cli_agents, dict):
        for name, entry in cli_agents.items():
            if isinstance(name, str) and name.strip():
                allowed.add(name.strip())
            cmd = entry.get("cmd") if isinstance(entry, dict) else None
            if isinstance(cmd, list) and cmd and isinstance(cmd[0], str) and cmd[0].strip():
                allowed.add(cmd[0].strip())
    return {
        item
        for item in allowed
        if "/" not in item and "\\" not in item and not item.startswith("-") and ".." not in item
    }


def safe_http_cli_name(value: Any, allowed: set[str] | None = None) -> str | None:
    """Return *value* if it is a safe bare CLI name in *allowed*, else ``None``."""
    if not isinstance(value, str):
        return None
    name = value.strip()
    if (
        not name
        or "\x00" in name
        or any(ord(ch) < 32 for ch in name)
        or "/" in name
        or "\\" in name
        or name.startswith("-")
        or ".." in name
    ):
        return None
    allow = allowed_http_clis() if allowed is None else allowed
    return name if name in allow else None


def is_safe_bare_cli_query(value: Any) -> bool:
    """True when *value* is a bare executable name (no path separators or traversal)."""
    if not isinstance(value, str):
        return False
    name = value.strip()
    if not name or name.startswith("-") or ".." in name:
        return False
    if "\x00" in name or any(ord(ch) < 32 for ch in name):
        return False
    return not ("/" in name or "\\" in name)


def resolve_allowed_http_cli_binary(raw_cli: Any) -> str | None:
    """Resolve an HTTP-supplied CLI target against the catalog/configured allowlist.

    Accepts ONLY:
    - a single bare CLI name present in ``allowed_http_clis()``, or
    - an exact executable path matching a discovered candidate for an
      allowlisted CLI name (from ``find_cli_candidates``).

    Rejects extra arguments, shell metacharacters, path traversal, and any
    arbitrary executable not in the allowlist.
    """
    from swarm.core.cli_driver import find_cli_candidates, split_cli_string

    if isinstance(raw_cli, list):
        tokens = [str(tok) for tok in raw_cli if str(tok).strip()]
    elif isinstance(raw_cli, str):
        tokens = split_cli_string(raw_cli.strip())
    else:
        return None

    if len(tokens) != 1:
        return None
    target = tokens[0].strip()
    if not target or target.startswith("-") or "\x00" in target:
        return None

    allowed = allowed_http_clis()
    if safe_http_cli_name(target, allowed) is not None:
        return target

    # Allow selecting an exact discovered candidate path for a known CLI name
    # (e.g. a user picking a specific npm/brew binary from Settings).
    if "/" in target or "\\" in target:
        norm_target = os.path.normcase(os.path.abspath(os.path.expanduser(target)))
        for name in sorted(allowed):
            for candidate in find_cli_candidates(name):
                if os.path.normcase(os.path.abspath(candidate)) == norm_target:
                    return candidate
    return None
