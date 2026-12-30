"""harness_fleet — instant, LLM-free health/status for your agentic harnesses.

Why this exists
---------------
The fleet of agentic harnesses (hermes, nemohermes, HA-driven agents,
inference servers…) lives on several LAN boxes. Answering "is everything up?"
should not require an LLM loop or SSH hopping. This blueprint probes each
registered endpoint synchronously — TCP connect + optional HTTP health check —
and returns a deterministic report in well under a second per host.

Usage (OpenAI-compatible)
-------------------------
    {"model": "harness_fleet",
     "messages": [{"role": "user", "content": "status"}]}

Grammar (first word of the message, else ``status``):
    status|check        -> probe every registered harness
    check <name>        -> probe one harness by inventory name
    list                -> show the inventory without probing
Structured params also work: ``{"op": "check", "name": "my-remote"}``.

Inventory
---------
Inventory comes from explicitly configured remotes and optional operator
entries in ``harness_fleet.entries``. Registration without a real endpoint is
UNKNOWN, not a failed network probe. There are no built-in host addresses.
"""

from __future__ import annotations

import ipaddress
import logging
import socket
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit
from typing import Any, ClassVar

from swarm.blueprints.common import cli_fusion_support as support
from swarm.core.blueprint_base import BlueprintBase
from swarm.core import remotes

logger = logging.getLogger(__name__)

_DEFAULT_TIMEOUT_S = 3.0

# Test/documentation IPs are never service discovery. Keep them UNKNOWN.
_DOCUMENTATION_IPV4 = tuple(ipaddress.ip_network(net) for net in (
    "192.0.2.0/24", "198.51.100.0/24", "203.0.113.0/24",
))


def _placeholder_host(host: str) -> bool:
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return not host
    return address.is_unspecified or any(address in net for net in _DOCUMENTATION_IPV4)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    # A status probe must not follow a configured server's redirect to another
    # host. The 3xx response itself already proves reachability.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_UP = frozenset({200, 201, 202, 204, 301, 302, 307, 308})
_AUTH = frozenset({401, 403})


class HarnessFleetBlueprint(BlueprintBase):
    """Fast, read-only fleet health reporter (no LLM)."""

    metadata: ClassVar[dict[str, Any]] = {
        "name": "harness_fleet",
        "title": "Harness Fleet Manager (instant, no LLM)",
        "description": (
            "Health/status for the agentic harness fleet (hermes, nemohermes, "
            "home assistant, ollama…). TCP + HTTP probes, deterministic "
            "report. Inventory extendable via harness_fleet.entries in config."
        ),
        "version": "0.1.0",
        "author": "Operating Swarm Team",
        "tags": ["fleet", "health", "ops", "tools"],
        "required_mcp_servers": [],
        "env_vars": [],
    }

    def __init__(self, blueprint_id: str = "harness_fleet", config=None, config_path=None, **kwargs):
        super().__init__(blueprint_id, config=config, config_path=config_path, **kwargs)
        self._params: dict[str, Any] = {}

    def set_params(self, params: dict[str, Any] | None) -> None:
        self._params = dict(params or {})

    # ------------------------------------------------------------------ #
    # Inventory                                                          #
    # ------------------------------------------------------------------ #

    def _fleet(self) -> dict[str, dict[str, Any]]:
        """Use the configured remote source of truth, never catalog defaults.

        Explicit fleet entries can extend or override registrations. The old
        ``builtins: false`` remains a compatibility opt-out of automatic remote
        registration. Neither ``builtins: true`` nor an absent flag can resurrect
        a deployment-specific host table.
        """
        config = self._config if isinstance(self._config, dict) else {}
        cfg_fleet = config.get("harness_fleet") or {}
        if not isinstance(cfg_fleet, dict):
            cfg_fleet = {}
        include_remotes = cfg_fleet.get("include_configured_remotes", cfg_fleet.get("builtins", True)) is not False
        fleet: dict[str, dict[str, Any]] = {}
        if include_remotes:
            for rid in remotes.configured_remote_ids(config):
                try:
                    spec = remotes.load_remote(rid, config)
                    evidence = spec.provenance.get("base_url", {})
                    parsed = urlsplit(spec.base_url)
                    host = parsed.hostname or ""
                    valid = (
                        evidence.get("kind") in {"from_env", "forced", "overrides_env", "from_config"}
                        and parsed.scheme in {"http", "https"}
                        and not parsed.username and not parsed.password
                        and not parsed.query and not parsed.fragment
                        and not _placeholder_host(host)
                        and not remotes.is_placeholder_base_url(spec.base_url)
                    )
                    if not valid:
                        fleet[rid] = {"kind": spec.kind, "endpoint_tbd": True}
                        continue
                    health_path = spec.health_path
                    if (
                        not isinstance(health_path, str)
                        or not health_path.startswith("/")
                        or health_path.startswith("//")
                        or "?" in health_path or "#" in health_path
                    ):
                        fleet[rid] = {"kind": spec.kind, "endpoint_tbd": True}
                        continue
                    # Do not log/expose auth data. This is unauthenticated reachability,
                    # not a claim about the remote's actual ability to execute tasks.
                    fleet[rid] = {
                        "kind": spec.kind,
                        "host": host,
                        "port": parsed.port or (443 if parsed.scheme == "https" else 80),
                        "scheme": parsed.scheme,
                        "health_path": parsed.path.rstrip("/") + health_path,
                        "auth_expected": bool(spec.api_key_env or spec.session_cookie_env),
                    }
                except (remotes.RemoteError, TypeError, ValueError):
                    fleet[rid] = {"kind": "remote", "endpoint_tbd": True}
        entries_cfg = cfg_fleet.get("entries") or {}
        if isinstance(entries_cfg, dict):
            for name, spec in entries_cfg.items():
                if isinstance(spec, dict):
                    # An explicit full endpoint replaces any derived unknown.
                    merged = dict(fleet.get(name, {}))
                    merged.update(spec)
                    if spec.get("host") and spec.get("port") and "endpoint_tbd" not in spec:
                        merged.pop("endpoint_tbd", None)
                    fleet[name] = merged
        return fleet

    @staticmethod
    def _last_user_text(messages: list[dict[str, Any]]) -> str:
        for m in reversed(messages or []):
            if (m.get("role") or "user") == "user" and m.get("content"):
                return str(m["content"]).strip()
        return support.render_prompt(messages).strip()

    def _parse(self, messages: list[dict[str, Any]]) -> tuple[str, str]:
        """Return (op, name) from structured params or message grammar."""
        params = dict(self._params)
        if params.get("op"):
            return str(params["op"]).lower(), str(params.get("name") or "")
        text = self._last_user_text(messages)
        parts = text.split()
        head = (parts[0].lower() if parts else "status").rstrip(":")
        if head in ("list", "ls"):
            return "list", ""
        if head in ("check", "probe"):
            return "check", (parts[1] if len(parts) > 1 else "").lower()
        return "status", ""

    # ------------------------------------------------------------------ #
    # Probing                                                            #
    # ------------------------------------------------------------------ #

    def _tcp_probe(self, host: str, port: int, timeout: float) -> float | None:
        """Return connect latency in ms, or None if unreachable."""
        start = time.monotonic()
        try:
            with socket.create_connection((host, port), timeout=timeout):
                return round((time.monotonic() - start) * 1000)
        except OSError:
            return None

    def _http_status(self, host: str, port: int, path: str, timeout: float, scheme: str = "http") -> int | None:
        address = f"[{host}]" if ":" in host else host
        url = f"{scheme}://{address}:{port}{path}"
        try:
            req = urllib.request.Request(url, method="GET")
            # Bypass proxy env vars (http_proxy etc.) — fleet hosts are LAN
            # endpoints that proxies on this box may refuse or mangle.
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
            with opener.open(req, timeout=timeout) as resp:
                return resp.status
        except urllib.error.HTTPError as e:
            return e.code
        except (urllib.error.URLError, TimeoutError, OSError):
            return None

    def _classify(self, entry: dict[str, Any], timeout: float) -> tuple[str, str]:
        if entry.get("endpoint_tbd"):
            return "UNKNOWN", str(entry.get("note") or "endpoint not configured yet")

        host, port = str(entry.get("host") or ""), int(entry.get("port") or 0)
        if _placeholder_host(host) or not 0 < port <= 65535:
            return "UNKNOWN", "entry missing real host/port"
        scheme = str(entry.get("scheme") or "http")
        if scheme not in {"http", "https"}:
            return "UNKNOWN", "unsupported endpoint scheme"

        latency = self._tcp_probe(host, port, timeout)
        if latency is None:
            return "DOWN", f"tcp {host}:{port} refused/timed out"

        detail = f"tcp {latency}ms"
        health_path = entry.get("health_path")
        if not health_path:
            return "UP", detail

        code = self._http_status(host, port, str(health_path), timeout, scheme=scheme)
        if code in _UP:
            return "UP", f"{detail} · http {code} on {health_path}"
        if code in _AUTH and entry.get("auth_expected"):
            return "UP", f"{detail} · http {code} (auth required, expected)"
        if code is not None:
            return "DEGRADED", f"{detail} · http {code} on {health_path}"
        return "DEGRADED", f"{detail} · http probe failed on {health_path}"

    # ------------------------------------------------------------------ #
    # Reporting                                                          #
    # ------------------------------------------------------------------ #

    def _render_list(self, fleet: dict[str, dict[str, Any]]) -> str:
        lines = ["Harness fleet inventory:", ""]
        width = max((len(n) for n in fleet), default=4)
        if not fleet:
            return "Harness fleet inventory:\n\nNo configured harnesses. Add an explicit remote or fleet entry."
        for name, entry in sorted(fleet.items()):
            where = (
                "endpoint TBD"
                if entry.get("endpoint_tbd")
                else f"{entry.get('host')}:{entry.get('port')}"
            )
            note = str(entry.get("note") or "")
            suffix = f" — {note}" if note else ""
            lines.append(f"  {name:<{width}}  {where}  ({entry.get('kind', '?')}){suffix}")
        return "\n".join(lines)

    def _render_report(
        self,
        results: list[tuple[str, str, str]],
        elapsed_ms: int,
    ) -> str:
        if not results:
            return "No configured harnesses. Add an explicit remote or fleet entry."
        order = {"UP": 0, "DEGRADED": 1, "DOWN": 2, "UNKNOWN": 3}
        icon = {"UP": "✓", "DEGRADED": "~", "DOWN": "✗", "UNKNOWN": "?"}
        rows = sorted(results, key=lambda r: (order[r[1]], r[0]))
        width = max(len(r[0]) for r in results) if results else 4
        counts: dict[str, int] = {}
        for _, state, _ in results:
            counts[state] = counts.get(state, 0) + 1
        summary = ", ".join(f"{counts[s]} {s}" for s in ("UP", "DEGRADED", "DOWN", "UNKNOWN") if s in counts)

        lines = [f"Fleet status ({summary}) — probed in {elapsed_ms}ms", ""]
        lines.extend(
            f"  {icon[state]} {name:<{width}}  {state:<8}  {detail}"
            for name, state, detail in rows
        )
        return "\n".join(lines)

    # ------------------------------------------------------------------ #
    # Entry point                                                        #
    # ------------------------------------------------------------------ #

    async def run(self, messages: list[dict[str, Any]], **kwargs) -> Any:
        op, name = self._parse(messages)
        timeout = float(self._params.get("timeout_s") or _DEFAULT_TIMEOUT_S)
        fleet = self._fleet()

        if op == "list":
            yield support.message_chunk(
                self._render_list(fleet), final=True,
                meta=support.backend_meta(["harness_fleet"]),
            )
            return

        targets = fleet
        if op == "check":
            if not name or name not in fleet:
                known = ", ".join(sorted(fleet))
                hint = f"Unknown harness '{name}'. Known: {known}" if name else "Usage: `check <name>`."
                yield support.message_chunk(hint, final=True,
                                            meta=support.backend_meta(["harness_fleet"]))
                return
            targets = {name: fleet[name]}

        start = time.monotonic()
        results: list[tuple[str, str, str]] = []
        for entry_name, entry in sorted(targets.items()):
            try:
                state, detail = self._classify(entry, timeout)
            except Exception as e:  # never let one bad entry kill the report
                logger.warning("probe failed for %s: %s", entry_name, e)
                state, detail = "UNKNOWN", f"probe error: {e}"
            results.append((entry_name, state, detail))
        elapsed = round((time.monotonic() - start) * 1000)

        yield support.message_chunk(
            self._render_report(results, elapsed), final=True,
            meta=support.backend_meta(["harness_fleet"]),
        )
