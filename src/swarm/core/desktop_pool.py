"""Desktop Pool MCP Hub client, config schema, and turn-scoped lease lifecycle.

Communicates with the mcp-gateway multi-desktop pool hub over Streamable HTTP
(JSON-RPC POST /mcp). Keeps the hub Bearer token strictly server-side and tags
every request with per-agent X-Agent-Id: oswarm:<agent_id>.
"""

from __future__ import annotations

import asyncio
import base64
import contextvars
import json
import logging
import os
import re
import tempfile
import threading
import time
import urllib.error
import urllib.request
from collections import OrderedDict
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Callable, Mapping

logger = logging.getLogger(__name__)

KEY_DESKTOP_POOL = "desktop_pool"

MODE_OFF = "off"
MODE_FIXED = "fixed"
MODE_AUTO = "auto"
VALID_MODES = frozenset({MODE_OFF, MODE_FIXED, MODE_AUTO})
VALID_DRIVERS = frozenset({"", "vnc", "rdp", "adb"})

DEFAULT_DESKTOP_POOL_URL = "http://127.0.0.1:8865/mcp"
DEFAULT_TOKEN_FILE = "~/.config/desktop-pool-mcp/hub.token"
DEFAULT_TTL_SECONDS = 300
MIN_TTL_SECONDS = 10
MAX_TTL_SECONDS = 3600
MAX_RESPONSE_BYTES = 16 * 1024 * 1024

DESKTOP_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")

DESKTOP_POOL_TOOLS = frozenset({
    "list_desktops",
    "claim_desktop",
    "claim_any_idle",
    "release_desktop",
    "desktop_info",
    "screenshot",
    "mouse_move",
    "click",
    "scroll",
    "type_text",
    "key_press",
})

DESKTOP_POOL_LEASE_TOOLS = frozenset({
    "claim_desktop",
    "claim_any_idle",
    "release_desktop",
})

DESKTOP_PINNED_TOOLS = frozenset({
    "desktop_info",
    "screenshot",
    "mouse_move",
    "click",
    "scroll",
    "type_text",
    "key_press",
})


class DesktopPoolError(Exception):
    """Raised when a desktop-pool hub request or config operation fails."""

    def __init__(self, message: str, *, code: str = "desktop_pool_error", status: int = 502):
        super().__init__(message)
        self.code = code
        self.status = status


def validate_desktop_id(value: Any) -> str:
    if not isinstance(value, str):
        raise ValueError("desktop_id must be a string matching ^[A-Za-z0-9._-]{1,64}$.")
    clean = value.strip()
    if not DESKTOP_ID_RE.match(clean):
        raise ValueError("desktop_id must match ^[A-Za-z0-9._-]{1,64}$.")
    return clean


def strip_bearer_prefix(token: str) -> str:
    """Normalize a raw token or Bearer-prefixed token to the raw token value."""
    val = str(token or "").strip()
    if val.lower().startswith("bearer "):
        return val[7:].strip()
    return val


def empty_desktop_pool_config() -> dict[str, Any]:
    return {
        "mode": MODE_OFF,
        "desktop_ids": [],
        "driver": "",
        "os": "",
        "ttl_seconds": DEFAULT_TTL_SECONDS,
    }


def normalize_desktop_pool_config(raw: Any) -> dict[str, Any]:
    """Validate and normalize per-agent desktop_pool configuration."""
    if raw is None:
        return empty_desktop_pool_config()
    if not isinstance(raw, Mapping):
        raise ValueError("desktop_pool must be an object.")

    mode = str(raw.get("mode") or MODE_OFF).strip().lower()
    if mode not in VALID_MODES:
        raise ValueError(f"desktop_pool.mode must be one of {sorted(VALID_MODES)}.")

    raw_ids = raw.get("desktop_ids")
    desktop_ids: list[str] = []
    if raw_ids is not None:
        if not isinstance(raw_ids, list):
            raise ValueError("desktop_pool.desktop_ids must be a list of strings.")
        seen: set[str] = set()
        for item in raw_ids:
            if not isinstance(item, str):
                raise ValueError("desktop_pool.desktop_ids entries must be strings.")
            val = validate_desktop_id(item)
            if val not in seen:
                seen.add(val)
                desktop_ids.append(val)

    if mode == MODE_FIXED and not desktop_ids:
        raise ValueError("desktop_pool.desktop_ids must contain at least one desktop id when mode is 'fixed'.")

    driver = str(raw.get("driver") or "").strip().lower()
    if driver not in VALID_DRIVERS:
        raise ValueError("desktop_pool.driver must be one of '', 'vnc', 'rdp', 'adb'.")

    os_val = raw.get("os")
    if os_val is not None and not isinstance(os_val, str):
        raise ValueError("desktop_pool.os must be a string.")
    os_filter = str(os_val or "").strip()[:120]

    raw_ttl = raw.get("ttl_seconds", DEFAULT_TTL_SECONDS)
    if raw_ttl is None or raw_ttl == "":
        ttl_seconds = DEFAULT_TTL_SECONDS
    elif isinstance(raw_ttl, bool):
        raise ValueError("desktop_pool.ttl_seconds must be an integer, not a boolean.")
    else:
        try:
            ttl_seconds = int(raw_ttl)
        except (TypeError, ValueError) as exc:
            raise ValueError("desktop_pool.ttl_seconds must be an integer.") from exc
        ttl_seconds = max(MIN_TTL_SECONDS, min(ttl_seconds, MAX_TTL_SECONDS))

    return {
        "mode": mode,
        "desktop_ids": desktop_ids,
        "driver": driver,
        "os": os_filter,
        "ttl_seconds": ttl_seconds,
    }


def format_agent_header(agent_id: str) -> str:
    raw = _CONTROL_CHARS_RE.sub("", str(agent_id or "system")).strip() or "system"
    if raw.startswith("oswarm:"):
        return raw[:128]
    return f"oswarm:{raw}"[:128]


def _resolve_hub_settings(config: Mapping[str, Any] | None = None) -> tuple[str, str]:
    url, token, _, _ = _hub_connection(config)
    return url, token


def _base_hub_settings(config: Mapping[str, Any] | None = None) -> tuple[str, str]:
    """Return (hub_url, raw_bearer_token) without ever logging the token."""
    url = _env_hub_url()
    token = strip_bearer_prefix(os.environ.get("DESKTOP_POOL_TOKEN") or "")

    if not url or not token:
        try:
            from swarm.core.mcp_plugins import load_mcp_servers, swarm_config

            cfg = config if isinstance(config, Mapping) else swarm_config()
            spec = load_mcp_servers(cfg).get("desktop-pool")
            if isinstance(spec, Mapping):
                if not url and spec.get("url"):
                    url = str(spec["url"]).strip()
                if not token and isinstance(spec.get("headers"), Mapping):
                    auth_raw = str(spec["headers"].get("Authorization") or "").strip()
                    inner = strip_bearer_prefix(auth_raw)
                    if inner.startswith("${") and inner.endswith("}"):
                        token = strip_bearer_prefix(os.environ.get(inner[2:-1]) or "")
                    # A literal in a saved definition is not a credential source.
                    # Outside a placeholder only the token file may supply a fallback.
        except Exception:
            pass

    if not token:
        token_file = (os.environ.get("DESKTOP_POOL_TOKEN_FILE") or DEFAULT_TOKEN_FILE).strip()
        try:
            p = Path(token_file).expanduser()
            if p.is_file():
                token = strip_bearer_prefix(p.read_text(encoding="utf-8"))
        except OSError:
            pass

    return (url or DEFAULT_DESKTOP_POOL_URL), token


def is_desktop_pool_server(spec: Mapping[str, Any]) -> bool:
    """Match strictly on desktop-pool server identity, never on bare tool names."""
    name = str(spec.get("name") or "").strip().lower()
    if name == "desktop-pool":
        return True
    if str(spec.get("preset") or "").strip().lower() == "desktop-pool":
        return True
    spec_url = str(spec.get("url") or "").strip().rstrip("/")
    if spec_url:
        hub_url, _ = _resolve_hub_settings()
        if hub_url and spec_url == hub_url.strip().rstrip("/"):
            return True
    return False


RpcTransport = Callable[[str, dict[str, Any], dict[str, str], float], dict[str, Any]]


def _default_rpc_transport(
    url: str,
    payload: dict[str, Any],
    headers: dict[str, str],
    timeout: float,
) -> dict[str, Any]:
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={k: v for k, v in headers.items() if k.lower() != "authorization"},
        method="POST",
    )
    # urllib copies ordinary request headers when following a redirect.
    if headers.get("Authorization"):
        req.add_unredirected_header("Authorization", headers["Authorization"])
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw_bytes = resp.read(MAX_RESPONSE_BYTES + 1)
            if len(raw_bytes) > MAX_RESPONSE_BYTES:
                raise DesktopPoolError(
                    "Desktop pool hub response exceeded maximum allowed size.",
                    code="desktop_pool_response_too_large",
                    status=502,
                )
            raw = raw_bytes.decode("utf-8")
            return json.loads(raw) if raw else {}
    except DesktopPoolError:
        raise
    except urllib.error.HTTPError as exc:
        logger.warning("Desktop pool hub HTTP error: status=%s", exc.code)
        if exc.code in (401, 403):
            raise DesktopPoolError(
                f"Desktop pool hub rejected authentication ({exc.code}).",
                code="desktop_pool_unauthorized",
                status=502,
            ) from exc
        raise DesktopPoolError(
            f"Desktop pool hub returned HTTP {exc.code}.",
            code="desktop_pool_http_error",
            status=502,
        ) from exc
    except Exception as exc:
        logger.warning("Desktop pool hub transport failure: %s", type(exc).__name__)
        raise DesktopPoolError(
            "Desktop pool hub is currently unreachable.",
            code="desktop_pool_unreachable",
            status=502,
        ) from exc


def _parse_tool_text_result(rpc_response: Mapping[str, Any]) -> tuple[dict[str, Any], bool]:
    if "error" in rpc_response and isinstance(rpc_response["error"], Mapping):
        msg = str(rpc_response["error"].get("message") or "RPC error")
        raise DesktopPoolError(msg, code="desktop_pool_rpc_error", status=502)
    result = rpc_response.get("result")
    if not isinstance(result, Mapping):
        raise DesktopPoolError("Malformed MCP response from desktop pool hub.", code="desktop_pool_bad_response")
    is_error = bool(result.get("isError"))
    content = result.get("content") or []
    text_blob = ""
    for item in content:
        if isinstance(item, Mapping) and item.get("type") == "text":
            text_blob = str(item.get("text") or "")
            break
    parsed: dict[str, Any] = {}
    if text_blob:
        try:
            obj = json.loads(text_blob)
            if isinstance(obj, dict):
                parsed = obj
            else:
                parsed = {"value": obj}
        except json.JSONDecodeError:
            parsed = {"raw": text_blob}
    return parsed, is_error


class DesktopPoolClient:
    """Server-side client for the mcp-gateway desktop-pool Streamable HTTP hub."""

    def __init__(
        self,
        *,
        url: str | None = None,
        bearer_token: str | None = None,
        timeout: float = 10.0,
        transport: RpcTransport | None = None,
        config: Mapping[str, Any] | None = None,
    ):
        if bearer_token is not None and (transport is None or transport is _default_rpc_transport):
            raise ValueError("Explicit credentials require a custom transport.")
        resolved_url, resolved_token = _resolve_hub_settings(config)
        self.url = (url or resolved_url).strip()
        if self.url != resolved_url:
            resolved_token = ""
        self._bearer_token = resolved_token if bearer_token is None else strip_bearer_prefix(bearer_token)
        self.timeout = float(timeout)
        self._transport = transport or _default_rpc_transport
        self._req_id = 0
        self._lock = threading.Lock()

    def _next_id(self) -> int:
        with self._lock:
            self._req_id += 1
            return self._req_id

    def _headers(self, agent_id: str) -> dict[str, str]:
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "X-Agent-Id": format_agent_header(agent_id),
        }
        if self._bearer_token:
            headers["Authorization"] = f"Bearer {self._bearer_token}"
        return headers

    def _call_tool_raw(
        self,
        tool_name: str,
        arguments: Mapping[str, Any] | None = None,
        *,
        agent_id: str = "system",
    ) -> dict[str, Any]:
        payload = {
            "jsonrpc": "2.0",
            "id": self._next_id(),
            "method": "tools/call",
            "params": {
                "name": tool_name,
                "arguments": dict(arguments or {}),
            },
        }
        return self._transport(self.url, payload, self._headers(agent_id), self.timeout)

    def list_desktops(self, *, agent_id: str = "system") -> dict[str, Any]:
        resp = self._call_tool_raw("list_desktops", {}, agent_id=agent_id)
        parsed, is_error = _parse_tool_text_result(resp)
        if is_error:
            raise DesktopPoolError(str(parsed.get("error") or "list_desktops failed"))
        return parsed

    def claim(
        self,
        desktop_id: str,
        *,
        agent_id: str,
        ttl_seconds: int = DEFAULT_TTL_SECONDS,
    ) -> dict[str, Any]:
        did = validate_desktop_id(desktop_id)
        resp = self._call_tool_raw(
            "claim_desktop",
            {"desktop": did, "ttl_seconds": int(ttl_seconds)},
            agent_id=agent_id,
        )
        parsed, is_error = _parse_tool_text_result(resp)
        if is_error or not parsed.get("ok"):
            raise DesktopPoolError(
                str(parsed.get("error") or f"Failed to claim desktop '{did}'"),
                code="desktop_pool_claim_failed",
                status=409,
            )
        return parsed

    def claim_any_idle(
        self,
        *,
        agent_id: str,
        candidates: list[str] | None = None,
        driver: str | None = None,
        os_filter: str | None = None,
        ttl_seconds: int = DEFAULT_TTL_SECONDS,
    ) -> dict[str, Any]:
        args: dict[str, Any] = {"ttl_seconds": int(ttl_seconds)}
        if candidates:
            args["candidates"] = [validate_desktop_id(c) for c in candidates]
        if driver:
            args["driver"] = str(driver).strip().lower()
        if os_filter:
            args["os"] = str(os_filter).strip()
        resp = self._call_tool_raw("claim_any_idle", args, agent_id=agent_id)
        parsed, is_error = _parse_tool_text_result(resp)
        if is_error or not parsed.get("ok"):
            raise DesktopPoolError(
                str(parsed.get("error") or "no_idle_desktop"),
                code=str(parsed.get("error") or "no_idle_desktop"),
                status=409,
            )
        return parsed

    def renew(
        self,
        desktop_id: str,
        *,
        agent_id: str,
        ttl_seconds: int = DEFAULT_TTL_SECONDS,
    ) -> dict[str, Any]:
        """Renew an existing lease held by agent_id (idempotent claim_desktop)."""
        return self.claim(desktop_id, agent_id=agent_id, ttl_seconds=ttl_seconds)

    def release(self, desktop_id: str, *, agent_id: str) -> dict[str, Any]:
        did = validate_desktop_id(desktop_id)
        resp = self._call_tool_raw("release_desktop", {"desktop": did}, agent_id=agent_id)
        parsed, is_error = _parse_tool_text_result(resp)
        if is_error:
            raise DesktopPoolError(
                str(parsed.get("error") or f"Failed to release desktop '{did}'"),
                code="desktop_pool_release_failed",
                status=409,
            )
        return parsed

    def screenshot(
        self,
        desktop_id: str,
        *,
        agent_id: str = "system",
        max_width: int | None = 1280,
    ) -> dict[str, Any]:
        did = validate_desktop_id(desktop_id)
        args: dict[str, Any] = {"desktop": did}
        if max_width is not None:
            args["max_width"] = max(160, min(int(max_width), 2560))
        resp = self._call_tool_raw("screenshot", args, agent_id=agent_id)
        parsed, is_error = _parse_tool_text_result(resp)
        if is_error:
            raise DesktopPoolError(
                str(parsed.get("error") or f"Failed to capture screenshot for '{did}'"),
                code="desktop_pool_screenshot_failed",
                status=502,
            )
        result = resp.get("result") or {}
        image_b64 = ""
        mime_type = "image/png"
        for item in result.get("content") or []:
            if isinstance(item, Mapping) and item.get("type") == "image":
                image_b64 = str(item.get("data") or "")
                mime_type = str(item.get("mimeType") or "image/png")
                break
        if len(image_b64) > _FRAME_CACHE_MAX_IMAGE_CHARS:
            raise DesktopPoolError("Screenshot exceeds frame limit.", code="desktop_pool_response_too_large")
        if not image_b64:
            raise DesktopPoolError("Screenshot response contained no image data.", code="desktop_pool_no_image")
        return {
            "desktop": did,
            "meta": parsed,
            "lease": parsed.get("lease"),
            "image_base64": image_b64,
            "mime_type": mime_type,
        }


# ---------------------------------------------------------------- Turn-scoped lease lifecycle


@dataclass
class ActiveDesktopLease:
    agent_id: str
    desktop_id: str
    ttl_seconds: int
    client: DesktopPoolClient
    lease: dict[str, Any] = field(default_factory=dict)
    last_renewed_at: float = field(default_factory=time.monotonic)
    _renew_lock: threading.Lock = field(default_factory=threading.Lock, repr=False, compare=False)

    def renew_if_needed(self, *, now: float | None = None) -> bool:
        """Thread-safe renewal once 1/3 of TTL (bounded to [3s, TTL/2]) has elapsed."""
        with self._renew_lock:
            ts = time.monotonic() if now is None else now
            threshold = min(max(3.0, float(self.ttl_seconds) / 3.0), float(self.ttl_seconds) * 0.5)
            if (ts - self.last_renewed_at) < threshold:
                return False
            res = self.client.renew(self.desktop_id, agent_id=self.agent_id, ttl_seconds=self.ttl_seconds)
            self.lease = res.get("lease") or self.lease
            self.last_renewed_at = ts
            return True


_CURRENT_LEASE: contextvars.ContextVar[ActiveDesktopLease | None] = contextvars.ContextVar(
    "oswarm_desktop_pool_lease",
    default=None,
)
_ACTIVE_LEASES_LOCK = threading.Lock()
_ACTIVE_LEASES_BY_AGENT: dict[str, list[ActiveDesktopLease]] = {}


def current_desktop_lease() -> ActiveDesktopLease | None:
    return _CURRENT_LEASE.get()


def active_lease_for_agent(agent_id: str) -> ActiveDesktopLease | None:
    key = str(agent_id or "").strip()
    with _ACTIVE_LEASES_LOCK:
        leases = _ACTIVE_LEASES_BY_AGENT.get(key)
        return leases[-1] if leases else None


class DesktopPoolTurnLease:
    """Async context manager acquiring a turn-scoped desktop lease and releasing in finally."""

    def __init__(
        self,
        agent_id: str,
        *,
        config: Mapping[str, Any] | None = None,
        client: DesktopPoolClient | None = None,
        release_timeout: float = 5.0,
    ):
        self.agent_id = str(agent_id or "").strip()
        self.config = normalize_desktop_pool_config(config) if config is not None else None
        self._client = client
        self._release_timeout = float(release_timeout)
        self.active: ActiveDesktopLease | None = None
        self._token: contextvars.Token[ActiveDesktopLease | None] | None = None

    def _resolve_config(self) -> dict[str, Any]:
        if self.config is not None:
            return self.config
        if not self.agent_id:
            return empty_desktop_pool_config()
        from swarm.core.agent_settings import get_desktop_pool

        return get_desktop_pool(self.agent_id)

    def _acquire_sync(self, cancelled: threading.Event) -> ActiveDesktopLease | None:
        cfg = self._resolve_config()
        mode = cfg["mode"]
        if mode == MODE_OFF or not self.agent_id or cancelled.is_set():
            return None

        client = self._client or DesktopPoolClient()
        ttl = cfg["ttl_seconds"]
        ids = cfg["desktop_ids"]

        if mode == MODE_FIXED:
            if not ids:
                raise DesktopPoolError(
                    "desktop_pool mode is 'fixed' but no desktop_ids are configured.",
                    code="desktop_pool_no_desktops",
                    status=400,
                )
            last_err: Exception | None = None
            res: dict[str, Any] | None = None
            for did in ids:
                if cancelled.is_set():
                    return None
                try:
                    res = client.claim(did, agent_id=self.agent_id, ttl_seconds=ttl)
                    break
                except DesktopPoolError as exc:
                    last_err = exc
            if res is None:
                raise last_err or DesktopPoolError("Failed to claim any configured fixed desktop.", status=409)
        else:
            res = client.claim_any_idle(
                agent_id=self.agent_id,
                candidates=ids or None,
                driver=cfg["driver"] or None,
                os_filter=cfg["os"] or None,
                ttl_seconds=ttl,
            )

        # Do not publish or release a lease based on an unverified hub response.
        try:
            leased_id = validate_desktop_id(res.get("desktop") if isinstance(res, Mapping) else None)
            if mode == MODE_FIXED and leased_id != did:
                raise ValueError("fixed desktop mismatch")
            if ids and leased_id not in ids:
                raise ValueError("desktop outside candidate list")
            lease_ttl = int(res.get("ttl_seconds") or ttl)
            lease_meta = dict(res.get("lease") or {})
        except (TypeError, ValueError, OverflowError) as exc:
            raise DesktopPoolError(
                "Hub returned an invalid desktop lease.", code="desktop_pool_bad_response", status=502
            ) from exc
        if cancelled.is_set():
            try:
                client.release(leased_id, agent_id=self.agent_id)
            except Exception:
                logger.warning("Failed to release cancelled desktop-pool lease '%s'", leased_id, exc_info=True)
            return None

        return ActiveDesktopLease(
            agent_id=self.agent_id,
            desktop_id=leased_id,
            ttl_seconds=lease_ttl,
            client=client,
            lease=lease_meta,
        )

    async def __aenter__(self) -> ActiveDesktopLease | None:
        cancelled = threading.Event()
        acquire_task = asyncio.ensure_future(asyncio.to_thread(self._acquire_sync, cancelled))
        try:
            lease = await acquire_task
        except BaseException:
            cancelled.set()
            def _release_late(fut: asyncio.Future[ActiveDesktopLease | None]) -> None:
                if fut.cancelled():
                    return
                try:
                    late = fut.result()
                except Exception:
                    return
                if late is not None:
                    def _release_in_background(late_lease: ActiveDesktopLease = late) -> None:
                        try:
                            late_lease.client.release(late_lease.desktop_id, agent_id=late_lease.agent_id)
                        except Exception:
                            logger.warning(
                                "Failed to release late desktop-pool lease '%s' for agent '%s' after cancellation",
                                late_lease.desktop_id,
                                late_lease.agent_id,
                                exc_info=True,
                            )

                    threading.Thread(target=_release_in_background, daemon=True).start()
            acquire_task.add_done_callback(_release_late)
            raise

        self.active = lease
        if lease is not None:
            self._token = _CURRENT_LEASE.set(lease)
            with _ACTIVE_LEASES_LOCK:
                _ACTIVE_LEASES_BY_AGENT.setdefault(self.agent_id, []).append(lease)
        return lease

    async def __aexit__(self, exc_type, exc, tb) -> None:
        lease = self.active
        self.active = None
        if self._token is not None:
            try:
                _CURRENT_LEASE.reset(self._token)
            except ValueError:
                _CURRENT_LEASE.set(None)
            self._token = None
        if lease is not None:
            with _ACTIVE_LEASES_LOCK:
                bucket = _ACTIVE_LEASES_BY_AGENT.get(self.agent_id)
                if bucket:
                    _ACTIVE_LEASES_BY_AGENT[self.agent_id] = [item for item in bucket if item is not lease]
                    if not _ACTIVE_LEASES_BY_AGENT[self.agent_id]:
                        _ACTIVE_LEASES_BY_AGENT.pop(self.agent_id, None)
            release_task = asyncio.ensure_future(
                asyncio.to_thread(lease.client.release, lease.desktop_id, agent_id=lease.agent_id)
            )
            try:
                await asyncio.wait_for(asyncio.shield(release_task), timeout=self._release_timeout)
            except asyncio.CancelledError:
                try:
                    await asyncio.wait_for(asyncio.shield(release_task), timeout=self._release_timeout)
                except BaseException:
                    logger.warning(
                        "Failed to release desktop-pool lease '%s' for agent '%s' during cancellation",
                        lease.desktop_id,
                        lease.agent_id,
                        exc_info=True,
                    )
                raise
            except Exception:
                logger.warning(
                    "Failed to release desktop-pool lease '%s' for agent '%s'",
                    lease.desktop_id,
                    lease.agent_id,
                    exc_info=True,
                )


# ---------------------------------------------------------------- Agent-consumed screenshot frame cache
#
# When an agent calls desktop-pool/screenshot during a turn, the exact frame it
# consumed is recorded here so the UI preview can show that same frame instead of
# issuing a separate live capture. In-memory, per-process, thread-safe, bounded.

FRAME_SOURCE_AGENT = "agent_tool"
FRAME_SOURCE_LIVE = "live_capture"

_FRAME_CACHE_MAX_ENTRIES = 64
_FRAME_CACHE_MAX_IMAGE_CHARS = 12 * 1024 * 1024
_ALLOWED_FRAME_MIMES = frozenset({"image/png", "image/jpeg", "image/webp"})


@dataclass
class AgentScreenshotFrame:
    image_base64: str
    mime_type: str
    desktop_id: str
    agent_id: str
    captured_at: str
    captured_ts: float
    width: int | None = None
    height: int | None = None
    lease: dict[str, Any] | None = None


_FRAME_CACHE_LOCK = threading.Lock()
_FRAMES_BY_AGENT_DESKTOP: OrderedDict[tuple[str, str], AgentScreenshotFrame] = OrderedDict()
_LATEST_FRAME_BY_AGENT: dict[str, AgentScreenshotFrame] = {}
_LATEST_FRAME_BY_DESKTOP: dict[str, AgentScreenshotFrame] = {}


def _normalize_frame_agent(agent_id: Any) -> str:
    raw = _CONTROL_CHARS_RE.sub("", str(agent_id or "")).strip()
    if raw.startswith("oswarm:"):
        raw = raw[len("oswarm:"):].strip()
    return raw


def utc_iso(ts: float | None = None) -> str:
    """ISO-8601 UTC timestamp with a trailing Z."""
    moment = datetime.fromtimestamp(time.time() if ts is None else ts, tz=UTC)
    return moment.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _int_or_none(value: Any) -> int | None:
    try:
        if value is None or isinstance(value, bool):
            return None
        n = int(value)
        return n if n > 0 else None
    except (TypeError, ValueError):
        return None


def image_dimensions(image_base64: str) -> tuple[int | None, int | None]:
    """Best-effort width/height from PNG / JPEG / WebP headers (no decoding libs)."""
    try:
        head = base64.b64decode(image_base64[:8192], validate=False)
    except Exception:
        return None, None
    try:
        if head[:8] == b"\x89PNG\r\n\x1a\n" and len(head) >= 24:
            return int.from_bytes(head[16:20], "big"), int.from_bytes(head[20:24], "big")
        if head[:2] == b"\xff\xd8":
            i = 2
            while i + 9 < len(head):
                if head[i] != 0xFF:
                    i += 1
                    continue
                marker = head[i + 1]
                if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
                    i += 2
                    continue
                seg_len = int.from_bytes(head[i + 2:i + 4], "big")
                if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                    return int.from_bytes(head[i + 7:i + 9], "big"), int.from_bytes(head[i + 5:i + 7], "big")
                i += 2 + max(seg_len, 2)
        if head[:4] == b"RIFF" and head[8:12] == b"WEBP" and len(head) >= 30:
            chunk = head[12:16]
            if chunk == b"VP8X":
                return 1 + int.from_bytes(head[24:27], "little"), 1 + int.from_bytes(head[27:30], "little")
            if chunk == b"VP8 ":
                return int.from_bytes(head[26:28], "little") & 0x3FFF, int.from_bytes(head[28:30], "little") & 0x3FFF
            if chunk == b"VP8L":
                b = head[21:25]
                w = 1 + (((b[1] & 0x3F) << 8) | b[0])
                h = 1 + (((b[3] & 0x0F) << 10) | (b[2] << 2) | ((b[1] & 0xC0) >> 6))
                return w, h
    except Exception:
        pass
    return None, None


def _block_get(block: Any, key: str) -> Any:
    if isinstance(block, Mapping):
        return block.get(key)
    return getattr(block, key, None)


def _coerce_json_obj(text: Any) -> dict[str, Any]:
    if not isinstance(text, str) or not text.strip():
        return {}
    try:
        obj = json.loads(text)
    except (json.JSONDecodeError, ValueError):
        return {}
    return obj if isinstance(obj, dict) else {}


def extract_screenshot_frame(result: Any) -> dict[str, Any] | None:
    """Defensively pull a screenshot image out of an MCP tool result.

    Accepts MCP ``CallToolResult`` objects or plain dicts, with image content
    blocks (``type: image`` + ``data`` + ``mimeType``) and/or JSON text payloads
    carrying ``image_base64`` / ``data`` / ``mime_type`` / ``desktop`` / ``width``
    / ``height``. Returns None for errors or when no image is present.
    """
    if result is None:
        return None
    if isinstance(result, Mapping) and isinstance(result.get("result"), Mapping) and "content" not in result:
        result = result["result"]
    if _block_get(result, "isError") or _block_get(result, "is_error"):
        return None

    meta: dict[str, Any] = {}
    image_b64 = ""
    mime = ""

    structured = _block_get(result, "structuredContent")
    if isinstance(structured, Mapping):
        meta.update(structured)

    content = _block_get(result, "content")
    if isinstance(content, (list, tuple)):
        for block in content:
            btype = str(_block_get(block, "type") or "")
            if btype == "text":
                parsed = _coerce_json_obj(_block_get(block, "text"))
                if parsed:
                    if parsed.get("ok") is False or parsed.get("error"):
                        return None
                    for k, v in parsed.items():
                        meta.setdefault(k, v)
            elif btype == "image" and not image_b64:
                data = _block_get(block, "data")
                if isinstance(data, (bytes, bytearray)):
                    data = base64.b64encode(bytes(data)).decode("ascii")
                if isinstance(data, str) and data.strip():
                    image_b64 = data.strip()
                    mime = str(_block_get(block, "mimeType") or _block_get(block, "mime_type") or "")

    if not image_b64:
        for key in ("image_base64", "image", "data", "png_base64"):
            val = meta.get(key)
            if isinstance(val, str) and len(val) > 32 and not val.lstrip().startswith("{"):
                image_b64 = val.strip()
                break
    if not image_b64 and isinstance(result, Mapping):
        val = result.get("image_base64")
        if isinstance(val, str) and val.strip():
            image_b64 = val.strip()
            for k in ("desktop", "desktop_id", "width", "height", "mime_type", "lease"):
                if k in result:
                    meta.setdefault(k, result[k])
    if not image_b64:
        return None
    if image_b64.startswith("data:") and "," in image_b64:
        header, image_b64 = image_b64.split(",", 1)
        if not mime and header.startswith("data:") and ";" in header:
            mime = header[5:].split(";", 1)[0]
    if len(image_b64) > _FRAME_CACHE_MAX_IMAGE_CHARS:
        return None
    mime = (mime or str(meta.get("mime_type") or meta.get("mimeType") or "image/png")).lower().strip()
    if mime == "image/jpg":
        mime = "image/jpeg"
    if mime not in _ALLOWED_FRAME_MIMES:
        return None

    desktop = meta.get("desktop")
    if isinstance(desktop, Mapping):
        desktop = desktop.get("id")
    desktop = desktop or meta.get("desktop_id")
    width = _int_or_none(meta.get("width"))
    height = _int_or_none(meta.get("height"))
    if width is None or height is None:
        dw, dh = image_dimensions(image_b64)
        width = width or dw
        height = height or dh
    lease = meta.get("lease") if isinstance(meta.get("lease"), Mapping) else None
    return {
        "image_base64": image_b64,
        "mime_type": mime,
        "desktop": str(desktop).strip() if isinstance(desktop, str) and desktop.strip() else None,
        "width": width,
        "height": height,
        "lease": dict(lease) if lease else None,
    }


def record_agent_screenshot(
    *,
    agent_id: Any,
    desktop_id: Any,
    image_base64: str,
    mime_type: str = "image/png",
    width: int | None = None,
    height: int | None = None,
    lease: Mapping[str, Any] | None = None,
    captured_ts: float | None = None,
) -> AgentScreenshotFrame | None:
    agent = _normalize_frame_agent(agent_id)
    try:
        desktop = validate_desktop_id(desktop_id)
    except ValueError:
        return None
    if not image_base64 or len(image_base64) > _FRAME_CACHE_MAX_IMAGE_CHARS:
        return None
    ts = time.time() if captured_ts is None else float(captured_ts)
    if width is None or height is None:
        dw, dh = image_dimensions(image_base64)
        width = width or dw
        height = height or dh
    frame = AgentScreenshotFrame(
        image_base64=image_base64,
        mime_type=mime_type or "image/png",
        desktop_id=desktop,
        agent_id=agent,
        captured_at=utc_iso(ts),
        captured_ts=ts,
        width=width,
        height=height,
        lease=dict(lease) if isinstance(lease, Mapping) else None,
    )
    with _FRAME_CACHE_LOCK:
        key = (agent, desktop)
        _FRAMES_BY_AGENT_DESKTOP[key] = frame
        _FRAMES_BY_AGENT_DESKTOP.move_to_end(key)
        if agent:
            _LATEST_FRAME_BY_AGENT[agent] = frame
        _LATEST_FRAME_BY_DESKTOP[desktop] = frame
        while len(_FRAMES_BY_AGENT_DESKTOP) > _FRAME_CACHE_MAX_ENTRIES:
            old_key, old_frame = _FRAMES_BY_AGENT_DESKTOP.popitem(last=False)
            if _LATEST_FRAME_BY_AGENT.get(old_key[0]) is old_frame:
                _LATEST_FRAME_BY_AGENT.pop(old_key[0], None)
            if _LATEST_FRAME_BY_DESKTOP.get(old_key[1]) is old_frame:
                _LATEST_FRAME_BY_DESKTOP.pop(old_key[1], None)
    return frame


def record_agent_tool_screenshot(
    result: Any,
    *,
    agent_id: Any,
    desktop_hint: Any = None,
) -> AgentScreenshotFrame | None:
    """Parse an MCP desktop-pool/screenshot result and cache it. Never raises."""
    try:
        parsed = extract_screenshot_frame(result)
        if not parsed:
            return None
        desktop = parsed.get("desktop") or desktop_hint
        return record_agent_screenshot(
            agent_id=agent_id,
            desktop_id=desktop,
            image_base64=parsed["image_base64"],
            mime_type=parsed["mime_type"],
            width=parsed.get("width"),
            height=parsed.get("height"),
            lease=parsed.get("lease"),
        )
    except Exception:
        logger.debug("Failed to cache agent desktop-pool screenshot", exc_info=True)
        return None


def lookup_agent_screenshot(
    *,
    agent_id: Any = None,
    desktop_id: Any = None,
) -> AgentScreenshotFrame | None:
    """Find a cached agent frame.

    - agent + desktop: exact (agent, desktop) frame.
    - agent only: latest frame consumed by that agent.
    - desktop only: latest agent frame for that desktop (any agent).
    """
    agent = _normalize_frame_agent(agent_id)
    desktop = str(desktop_id or "").strip()
    with _FRAME_CACHE_LOCK:
        if agent and desktop:
            return _FRAMES_BY_AGENT_DESKTOP.get((agent, desktop))
        if agent:
            return _LATEST_FRAME_BY_AGENT.get(agent)
        if desktop:
            return _LATEST_FRAME_BY_DESKTOP.get(desktop)
    return None


def clear_agent_screenshot_cache() -> None:
    with _FRAME_CACHE_LOCK:
        _FRAMES_BY_AGENT_DESKTOP.clear()
        _LATEST_FRAME_BY_AGENT.clear()
        _LATEST_FRAME_BY_DESKTOP.clear()


def agent_frame_payload(frame: AgentScreenshotFrame) -> dict[str, Any]:
    return {
        "desktop": frame.desktop_id,
        "desktop_id": frame.desktop_id,
        "image_base64": frame.image_base64,
        "mime_type": frame.mime_type,
        "meta": {
            k: v
            for k, v in (("width", frame.width), ("height", frame.height))
            if v is not None
        },
        "lease": frame.lease,
        "source": FRAME_SOURCE_AGENT,
        "captured_at": frame.captured_at,
        "agent_id": frame.agent_id or None,
        "width": frame.width,
        "height": frame.height,
    }


# ---------------------------------------------------------------- desktop-x11 coexistence

DESKTOP_X11_SERVER = "desktop-x11"


def desktop_pool_enabled_for_agent(agent_id: Any) -> bool:
    """True when the agent's saved desktop_pool mode is fixed or auto."""
    agent = str(agent_id or "").strip()
    if not agent:
        return False
    try:
        from swarm.core.agent_settings import get_desktop_pool

        mode = str(get_desktop_pool(agent).get("mode") or MODE_OFF).strip().lower()
    except Exception:
        return False
    return mode in (MODE_FIXED, MODE_AUTO)


def servers_shadowed_by_desktop_pool(agent_id: Any) -> frozenset[str]:
    """MCP servers whose tools must not attach while desktop-pool is enabled."""
    return frozenset({DESKTOP_X11_SERVER}) if desktop_pool_enabled_for_agent(agent_id) else frozenset()


def strip_desktop_x11_from_agent_mcp(agent_id: Any) -> bool:
    """Remove desktop-x11 from an agent's saved MCP servers / tool grants. Returns True if changed."""
    agent = str(agent_id or "").strip()
    if not agent:
        return False
    try:
        from swarm.core import agent_mcp

        record = agent_mcp.get_mcp(agent)
        servers = list(record.get(agent_mcp.KEY_SERVERS) or [])
        tools = dict(record.get(agent_mcp.KEY_TOOLS) or {})
        new_servers = [s for s in servers if str(s).strip().lower() != DESKTOP_X11_SERVER]
        x11_keys = [k for k in tools if str(k).strip().lower() == DESKTOP_X11_SERVER]
        if len(new_servers) == len(servers) and not x11_keys:
            return False
        for k in x11_keys:
            tools.pop(k, None)
        # An omitted grant means all enabled tools. Keep an explicit empty
        # grant when removing the last permitted server or tool-map entry.
        if not tools and (x11_keys or not new_servers):
            tools["desktop-pool"] = []
        agent_mcp.update_mcp(agent, {agent_mcp.KEY_SERVERS: new_servers, agent_mcp.KEY_TOOLS: tools})
        logger.info("desktop-pool enabled for '%s': removed desktop-x11 from its MCP servers/tool grants", agent)
        return True
    except Exception:
        logger.warning("Could not remove desktop-x11 from MCP settings for '%s'", agent, exc_info=True)
        return False


# ---------------------------------------------------------------- UI-saved hub connection settings
#
# Operators can set the hub URL and bearer token from Settings -> Desktop pool.
# Saved values live under the app config root (outside git) and take precedence
# over DESKTOP_POOL_URL / DESKTOP_POOL_HUB_URL and DESKTOP_POOL_TOKEN. They are
# read on every call, so changes apply without a server restart.

SETTINGS_SOURCE_SETTINGS = "settings"
SETTINGS_SOURCE_ENV = "env"
SETTINGS_SOURCE_NONE = "none"
_SAVED_SETTINGS_FILE = "desktop_pool_settings.json"
_SAVED_TOKEN_FILE = "desktop_pool_hub.token"
_MASK_CHAR = "\u2022"


def _saved_settings_dir() -> Path:
    from swarm.core.paths import get_user_config_dir_for_swarm

    return get_user_config_dir_for_swarm()


def saved_hub_settings_path() -> Path:
    return _saved_settings_dir() / _SAVED_SETTINGS_FILE


def saved_hub_token_path() -> Path:
    return _saved_settings_dir() / _SAVED_TOKEN_FILE


def _write_private_file(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, filename = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    tmp = Path(filename)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def _settings_lock():
    from filelock import FileLock

    return FileLock(str(saved_hub_settings_path()) + ".lock", timeout=5, mode=0o600)


def _hub_connection(config=None) -> tuple[str, str, str, str]:
    """Resolve one consistent snapshot, with credentials bound to their endpoint."""
    base, default_token = _base_hub_settings(config)
    if not (saved_hub_settings_path().exists() or saved_hub_token_path().exists()):
        return base, default_token, "", ""
    with _settings_lock():
        metadata = _read_settings_metadata()
        saved_url = str(metadata.get("hub_url") or "").strip()
        saved_token = read_saved_hub_token()
        url = saved_url or base
        if saved_token:
            if metadata.get("token_endpoint", saved_url) != url:
                saved_token = ""
        token = saved_token or (default_token if url == base else "")
        return url, token, saved_url, saved_token


def _read_settings_metadata() -> dict[str, Any]:
    # A token-only record predates endpoint binding. It can be replaced
    # or cleared but must not be sent to an inferred destination.
    try:
        data = json.loads(saved_hub_settings_path().read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (FileNotFoundError, ValueError):
        return {}


def read_saved_hub_url() -> str:
    return str(_read_settings_metadata().get("hub_url") or "").strip()


def read_saved_hub_token() -> str:
    try:
        p = saved_hub_token_path()
        if not p.is_file():
            return ""
        return strip_bearer_prefix(p.read_text(encoding="utf-8"))
    except OSError:
        return ""


def validate_hub_url(value: Any) -> str:
    url = str(value or "").strip()
    if not url:
        return ""
    from urllib.parse import urlsplit

    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise ValueError("hub_url must be an http:// or https:// URL.")
    if parts.query or parts.fragment or parts.port == 0 or any(c.isspace() for c in url):
        raise ValueError("Use a hub endpoint without query parameters, fragments or spaces.")
    if parts.username is not None or parts.password is not None:
        raise ValueError("hub_url must not contain credentials.")
    if len(url) > 2048 or _CONTROL_CHARS_RE.search(url):
        raise ValueError("hub_url is invalid.")
    return url


def validate_hub_token(value: str) -> str:
    token = strip_bearer_prefix(value)
    if len(token) > 4096 or _CONTROL_CHARS_RE.search(token) or any(c.isspace() for c in token):
        raise ValueError("token must be a single-line bearer token.")
    return token


def save_hub_settings(
    *,
    hub_url: str | None = None,
    token: str | None = None,
    clear_token: bool = False,
) -> None:
    """Validate the entire draft before changing either private file."""
    url = validate_hub_url(hub_url) if hub_url is not None else None
    credential = validate_hub_token(token) if token is not None else None
    if not isinstance(clear_token, bool) or (clear_token and token is not None):
        raise ValueError("Use a boolean clear_token without a replacement token.")
    base, _ = _base_hub_settings()
    settings_path, token_path = saved_hub_settings_path(), saved_hub_token_path()
    settings_path.parent.mkdir(parents=True, exist_ok=True)
    with _settings_lock():
        previous = settings_path.read_text(encoding="utf-8") if settings_path.exists() else "{}"
        metadata = _read_settings_metadata()
        old_url = metadata.get("hub_url") or ""
        new_url = old_url if url is None else url
        target = new_url or base
        old_token = token_path.read_text(encoding="utf-8") if token_path.exists() else ""
        if clear_token:
            credential = ""
        if credential is None:
            if old_token and metadata.get("token_endpoint", old_url) != target:
                raise ValueError("Enter a new token or clear the saved token when changing hubs.")
            credential = old_token.strip()
        record = {"hub_url": new_url, "token_endpoint": target if credential else ""}
        # Drop the old credential before changing endpoints. An interrupted
        # transition can leave a missing credential, never a cross-hub one.
        try:
            if old_token:
                token_path.unlink()
            _write_private_file(settings_path, json.dumps(record) + "\n")
            if credential:
                _write_private_file(token_path, credential + "\n")
        except OSError:
            if settings_path.exists() and settings_path.read_text(encoding="utf-8") != previous:
                _write_private_file(settings_path, previous)
            if old_token and not token_path.exists():
                _write_private_file(token_path, old_token)
            raise


def mask_token(token: str) -> str:
    tok = str(token or "")
    if not tok:
        return ""
    if len(tok) <= 8:
        return _MASK_CHAR * 8
    return _MASK_CHAR * 8 + tok[-4:]


def _env_hub_url() -> str:
    return (os.environ.get("DESKTOP_POOL_URL") or os.environ.get("DESKTOP_POOL_HUB_URL") or "").strip()


def describe_hub_settings(config: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """Effective hub connection plus where each value comes from (never the raw token)."""
    eff_url, eff_token, saved_url, saved_token = _hub_connection(config)
    if saved_url:
        url_source = SETTINGS_SOURCE_SETTINGS
    elif _env_hub_url() or (eff_url and eff_url != DEFAULT_DESKTOP_POOL_URL):
        url_source = SETTINGS_SOURCE_ENV
    else:
        url_source = SETTINGS_SOURCE_NONE
    if saved_token:
        token_source = SETTINGS_SOURCE_SETTINGS
    elif eff_token:
        token_source = SETTINGS_SOURCE_ENV
    else:
        token_source = SETTINGS_SOURCE_NONE
    return {
        "hub_url": eff_url,
        "saved_hub_url": saved_url or None,
        "default_hub_url": DEFAULT_DESKTOP_POOL_URL,
        "url_source": url_source,
        "has_token": bool(eff_token),
        "token_preview": mask_token(eff_token),
        "token_source": token_source,
        "saved_token": bool(saved_token),
    }


def apply_saved_hub_connection(spec: Mapping[str, Any]) -> dict[str, Any]:
    """Return a runtime-only spec. A turn stays on the hub that issued its lease."""
    lease = current_desktop_lease()
    if lease is not None:
        url = lease.client.url
        authorization = lease.client._headers(lease.agent_id).get("Authorization")
    else:
        url, token, saved_url, _ = _hub_connection()
        # Discovery accepts draft specs. An edited URL cannot establish where
        # the existing environment or token-file credential belongs.
        draft = str(spec.get("url") or "").strip()
        if draft and draft != url and not (saved_url or _env_hub_url()):
            url, token = draft, ""
        authorization = f"Bearer {token}" if token else None
    headers = {k: v for k, v in (spec.get("headers") or {}).items() if k.lower() != "authorization"}
    if authorization:
        headers["Authorization"] = authorization
    return {**spec, "url": url, "headers": headers}
