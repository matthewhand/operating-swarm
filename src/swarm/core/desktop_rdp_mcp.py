#!/usr/bin/env python3
"""desktop-rdp: a stdio MCP server providing remote desktop control via RDP.

Provides remote desktop visibility and control for a target Windows PC on the LAN,
matching the shape and security posture of desktop-x11.

Tools (always):
  - display_info: resolution, surface name, connection status, feature flags.
  - screenshot: capture current remote desktop screen as PNG with inline bytes.

Tools (opt-in via SWARM_RDP_ALLOW_INPUT=1):
  - input_click: move pointer and click at (x, y).
  - input_type: type text into the active remote window/session.
  - input_key: send key combination chords (e.g. 'ctrl+esc', 'Return').

Tools (opt-in via SWARM_RDP_ALLOW_CMD=1):
  - run_command: non-visual fallback command runner over SSH / WinRM port.

Security & Credential Invariants:
  - Account passwords live in a mode-0600 file or environment secret.
  - Passwords and secrets are STRICTLY REDACTED from all tool outputs, exceptions,
    transcripts, and log files.
  - Fail-closed: input tools and command runner are completely absent from the
    tool catalog unless explicitly enabled via environment flags.
"""
from __future__ import annotations

import base64
import json
import logging
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import time
from abc import ABC, abstractmethod
from typing import Any

logger = logging.getLogger(__name__)

SERVER_NAME = "desktop-rdp"
TRUTHY = {"1", "true", "t", "yes", "y", "on"}


def get_surface() -> str:
    import platform

    val = sys.modules.get(__name__, None)
    if val is not None and "SURFACE" in val.__dict__:
        return str(val.__dict__["SURFACE"])
    return os.environ.get("SWARM_RDP_SURFACE") or f"desktop-rdp@{platform.node()}"


def get_allow_input() -> bool:
    val = sys.modules.get(__name__, None)
    if val is not None and "ALLOW_INPUT" in val.__dict__:
        return bool(val.__dict__["ALLOW_INPUT"])
    return os.environ.get("SWARM_RDP_ALLOW_INPUT", "").strip().lower() in TRUTHY


def get_allow_cmd() -> bool:
    val = sys.modules.get(__name__, None)
    if val is not None and "ALLOW_CMD" in val.__dict__:
        return bool(val.__dict__["ALLOW_CMD"])
    return os.environ.get("SWARM_RDP_ALLOW_CMD", "").strip().lower() in TRUTHY


def get_shot_dir() -> str:
    val = sys.modules.get(__name__, None)
    if val is not None and "SHOT_DIR" in val.__dict__:
        return str(val.__dict__["SHOT_DIR"])
    return os.environ.get("SWARM_RDP_SHOT_DIR", "/tmp/swarm-surfaces")


def get_log_path() -> str | None:
    val = sys.modules.get(__name__, None)
    if val is not None and "LOG" in val.__dict__:
        return str(val.__dict__["LOG"]) if val.__dict__["LOG"] else None
    return os.environ.get("SWARM_RDP_LOG")


def get_driver_mode() -> str:
    val = sys.modules.get(__name__, None)
    if val is not None and "DRIVER_MODE" in val.__dict__:
        return str(val.__dict__["DRIVER_MODE"]).strip().lower()
    return os.environ.get("SWARM_RDP_DRIVER", "auto").strip().lower()


def __getattr__(name: str) -> Any:
    if name == "SURFACE":
        return get_surface()
    if name == "ALLOW_INPUT":
        return get_allow_input()
    if name == "ALLOW_CMD":
        return get_allow_cmd()
    if name == "SHOT_DIR":
        return get_shot_dir()
    if name == "LOG":
        return get_log_path()
    if name == "DRIVER_MODE":
        return get_driver_mode()
    raise AttributeError(f"module '{__name__}' has no attribute '{name}'")


SHOT_WARNING = (
    "SCREEN CONTENT: the image is whatever is on the remote display, including anything "
    "open in the session. Do not forward it anywhere the user did not authorize."
)


def _load_password() -> str:
    """Load RDP password from mode-600 file or environment variable."""
    pass_file = os.environ.get("SWARM_RDP_PASS_FILE") or os.environ.get("SWARM_RDP_PASSWORD_FILE")
    if pass_file:
        path = os.path.expanduser(pass_file)
        if not os.path.exists(path):
            raise FileNotFoundError(f"RDP_PASS_FILE_NOT_FOUND: {path}")
        # Enforce secure permissions (owner only)
        if os.name == "nt":
            from pathlib import Path

            from swarm.tui.session_auth import is_private_to_owner

            if not is_private_to_owner(Path(path)):
                raise PermissionError(
                    f"RDP_INSECURE_PERMISSIONS: {path} is not restricted to owner only"
                )
        else:
            st = os.stat(path)
            mode = stat.S_IMODE(st.st_mode)
            if mode & 0o077 != 0:
                raise PermissionError(
                    f"RDP_INSECURE_PERMISSIONS: {path} has mode {oct(mode)}; must be 0600 (owner only)"
                )
        with open(path, "r", encoding="utf-8") as f:
            return f.read().strip()
    return os.environ.get("SWARM_RDP_PASSWORD", "")


def redact(text: str, password: str | None = None) -> str:
    """Redact secret strings and password patterns from text."""
    if not text:
        return text
    pw = password if password is not None else _load_password()
    result = text
    if pw:
        result = result.replace(pw, "[REDACTED]")
    # Redact obvious password args or tokens
    result = re.sub(r'(/p:)[^\s/]+', r'\1[REDACTED]', result)
    result = re.sub(r'(--password\s+)[^\s]+', r'\1[REDACTED]', result)
    result = re.sub(r'(password=)[^\s&,]+', r'\1[REDACTED]', result, flags=re.I)
    return result


def _log(name: str, args: dict[str, Any], ok: bool, note: str = "") -> None:
    log_file = get_log_path()
    if not log_file:
        return
    try:
        os.makedirs(os.path.dirname(os.path.abspath(log_file)), exist_ok=True)
        pw = _load_password()
        clean_args = {k: redact(str(v), pw) for k, v in args.items()}
        clean_note = redact(note, pw)
        with open(log_file, "a", encoding="utf-8") as f:
            f.write(
                json.dumps({
                    "ts": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                    "surface": get_surface(),
                    "tool": name,
                    "args": clean_args,
                    "ok": ok,
                    "note": clean_note,
                }) + "\n"
            )
    except OSError:
        pass


class RdpDriver(ABC):
    """Abstract driver interface for RDP operations."""

    @abstractmethod
    def display_info(self) -> dict[str, Any]:
        """Return display information."""
        ...

    @abstractmethod
    def screenshot(self, filename: str | None) -> tuple[dict[str, Any], bytes]:
        """Capture screenshot and return (metadata, png_bytes)."""
        ...

    @abstractmethod
    def input_click(self, x: int, y: int, button: int = 1, double_click: bool = False) -> dict[str, Any]:
        """Click at remote coordinates."""
        ...

    @abstractmethod
    def input_type(self, text: str) -> dict[str, Any]:
        """Type text into remote session."""
        ...

    @abstractmethod
    def input_key(self, keys: str) -> dict[str, Any]:
        """Send key chord(s)."""
        ...

    @abstractmethod
    def run_command(self, command: str, timeout: float = 15.0) -> dict[str, Any]:
        """Run non-visual fallback command."""
        ...


class MockRdpDriver(RdpDriver):
    """Synthetic RDP driver for unit testing and headless validation."""

    def __init__(self, width: int = 1920, height: int = 1080) -> None:
        self.width = width
        self.height = height
        self.host = os.environ.get("SWARM_RDP_HOST", "127.0.0.1")
        self.port = int(os.environ.get("SWARM_RDP_PORT", "3389"))
        self.clicks: list[dict[str, Any]] = []
        self.typed: list[str] = []
        self.keys: list[str] = []

    def display_info(self) -> dict[str, Any]:
        return {
            "surface": get_surface(),
            "host": self.host,
            "port": self.port,
            "dimensions": f"{self.width}x{self.height}",
            "driver": "mock",
            "connected": True,
            "input_enabled": get_allow_input(),
            "command_enabled": get_allow_cmd(),
        }

    def _generate_png(self) -> bytes:
        """Create a valid PNG image for screenshot returns."""
        try:
            from PIL import Image, ImageDraw
            img = Image.new("RGB", (self.width, self.height), color=(30, 60, 100))
            draw = ImageDraw.Draw(img)
            # Draw mock taskbar at bottom
            draw.rectangle([0, self.height - 40, self.width, self.height], fill=(20, 20, 20))
            # Draw start button
            draw.rectangle([10, self.height - 35, 70, self.height - 5], fill=(0, 120, 215))
            # Text watermark
            draw.text((self.width // 2 - 100, self.height // 2), f"RDP Surface: {get_surface()}", fill=(200, 200, 200))
            import io
            buf = io.BytesIO()
            img.save(buf, format="PNG")
            return buf.getvalue()
        except ImportError:
            # Fallback 1x1 valid PNG
            return (
                b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
                b"\x08\x06\x00\x00\x00\x1f\x15c4\x00\x00\x00\rIDATx\x9cc`\x00\x00\x00"
                b"\x02\x00\x01H\xaf\xa4q\x00\x00\x00\x00IEND\xaeB`\x82"
            )

    def screenshot(self, filename: str | None) -> tuple[dict[str, Any], bytes]:
        shot_dir = get_shot_dir()
        os.makedirs(shot_dir, exist_ok=True)
        name = filename or f"{get_surface().replace('@', '_')}-{time.strftime('%Y%m%d-%H%M%S')}.png"
        name = os.path.basename(name)
        if not name.endswith(".png"):
            name += ".png"
        path = os.path.join(shot_dir, name)
        data = self._generate_png()
        with open(path, "wb") as f:
            f.write(data)
        meta = {
            "surface": get_surface(),
            "host": self.host,
            "path": path,
            "bytes": len(data),
            "dimensions": f"{self.width}x{self.height}",
            "driver": "mock",
            "warning": SHOT_WARNING,
        }
        return meta, data

    def input_click(self, x: int, y: int, button: int = 1, double_click: bool = False) -> dict[str, Any]:
        self.clicks.append({"x": x, "y": y, "button": button, "double": double_click})
        return {
            "surface": get_surface(),
            "clicked": [x, y],
            "button": button,
            "double_click": double_click,
            "driver": "mock",
        }

    def input_type(self, text: str) -> dict[str, Any]:
        self.typed.append(text)
        return {
            "surface": get_surface(),
            "typed_chars": len(text),
            "driver": "mock",
        }

    def input_key(self, keys: str) -> dict[str, Any]:
        self.keys.append(keys)
        return {
            "surface": get_surface(),
            "keys": keys,
            "driver": "mock",
        }

    def run_command(self, command: str, timeout: float = 15.0) -> dict[str, Any]:
        return {
            "surface": get_surface(),
            "command": redact(command),
            "exit_code": 0,
            "stdout": f"[mock stdout for: {redact(command)}]",
            "stderr": "",
            "driver": "mock",
        }


class FreeRdpDriver(RdpDriver):
    """Live RDP driver wrapping FreeRDP (xfreerdp) and X11 tools."""

    def __init__(self) -> None:
        self.host = os.environ.get("SWARM_RDP_HOST")
        if not self.host:
            raise ValueError("RDP_NO_HOST: SWARM_RDP_HOST environment variable is required")
        self.port = int(os.environ.get("SWARM_RDP_PORT", "3389"))
        self.user = os.environ.get("SWARM_RDP_USER", "Administrator")
        self.password = _load_password()
        self.domain = os.environ.get("SWARM_RDP_DOMAIN")
        self.width = int(os.environ.get("SWARM_RDP_WIDTH", "1920"))
        self.height = int(os.environ.get("SWARM_RDP_HEIGHT", "1080"))
        self.window_title = f"FreeRDP-{get_surface().replace('@', '_')}"
        self._proc: subprocess.Popen[str] | None = None

    def _ensure_session(self) -> None:
        """Ensure xfreerdp process is running and connected."""
        if self._proc is not None and self._proc.poll() is None:
            return
        if not shutil.which("xfreerdp"):
            raise RuntimeError("RDP_NO_FREERDP: xfreerdp binary not found on PATH")

        cmd = [
            "xfreerdp",
            f"/v:{self.host}:{self.port}",
            f"/u:{self.user}",
            f"/size:{self.width}x{self.height}",
            f"/t:{self.window_title}",
            "/cert:ignore",
            "+auto-reconnect",
            "/from-stdin:force",
        ]
        if self.domain:
            cmd.append(f"/d:{self.domain}")

        env = dict(os.environ)
        if "DISPLAY" not in env:
            env["DISPLAY"] = ":0"

        from swarm.core.proc import spawn_kwargs

        # Spawn xfreerdp and pipe password over stdin securely
        self._proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
            **spawn_kwargs(),
        )
        if self._proc.stdin and self.password:
            try:
                self._proc.stdin.write(self.password + "\n")
                self._proc.stdin.flush()
            except BrokenPipeError:
                pass

        # Give connection brief moment to establish
        time.sleep(1.0)
        if self._proc.poll() is not None:
            err = self._proc.stderr.read() if self._proc.stderr else ""
            raise RuntimeError(f"RDP_CONNECT_FAILED: xfreerdp exited with {self._proc.returncode}: {redact(err)[:200]}")

    def _find_window_id(self) -> str | None:
        """Find X11 window ID for the FreeRDP session."""
        if not shutil.which("xdotool"):
            return None
        try:
            out = subprocess.check_output(
                ["xdotool", "search", "--name", self.window_title],
                text=True,
                stderr=subprocess.DEVNULL,
            ).strip()
            ids = out.split()
            return ids[-1] if ids else None
        except Exception:
            return None

    def display_info(self) -> dict[str, Any]:
        return {
            "surface": get_surface(),
            "host": self.host,
            "port": self.port,
            "dimensions": f"{self.width}x{self.height}",
            "driver": "freerdp",
            "connected": bool(self._proc and self._proc.poll() is None),
            "input_enabled": get_allow_input(),
            "command_enabled": get_allow_cmd(),
        }

    def screenshot(self, filename: str | None) -> tuple[dict[str, Any], bytes]:
        self._ensure_session()
        shot_dir = get_shot_dir()
        os.makedirs(shot_dir, exist_ok=True)
        name = filename or f"{get_surface().replace('@', '_')}-{time.strftime('%Y%m%d-%H%M%S')}.png"
        name = os.path.basename(name)
        if not name.endswith(".png"):
            name += ".png"
        path = os.path.join(shot_dir, name)

        wid = self._find_window_id()
        if wid and shutil.which("import"):
            subprocess.run(["import", "-window", wid, path], check=True, timeout=10)
        elif wid and shutil.which("scrot"):
            subprocess.run(["scrot", "-u", path], check=True, timeout=10)
        elif shutil.which("scrot"):
            subprocess.run(["scrot", "-o", path], check=True, timeout=10)
        else:
            raise RuntimeError("RDP_NO_GRABBER: install scrot or imagemagick (import)")

        with open(path, "rb") as f:
            data = f.read()

        meta = {
            "surface": get_surface(),
            "host": self.host,
            "path": path,
            "bytes": len(data),
            "dimensions": f"{self.width}x{self.height}",
            "driver": "freerdp",
            "warning": SHOT_WARNING,
        }
        return meta, data

    def input_click(self, x: int, y: int, button: int = 1, double_click: bool = False) -> dict[str, Any]:
        self._ensure_session()
        if not shutil.which("xdotool"):
            raise RuntimeError("RDP_NO_XDOTOOL: install xdotool for input")
        wid = self._find_window_id()
        btn_arg = str(button)
        if wid:
            subprocess.run(["xdotool", "windowactivate", "--sync", wid], check=True)
            subprocess.run(["xdotool", "mousemove", "--window", wid, str(x), str(y)], check=True)
            click_cmd = ["xdotool", "click", "--repeat", "2" if double_click else "1", btn_arg]
            subprocess.run(click_cmd, check=True)
        else:
            subprocess.run(["xdotool", "mousemove", "--sync", str(x), str(y), "click", btn_arg], check=True)

        return {
            "surface": get_surface(),
            "clicked": [x, y],
            "button": button,
            "double_click": double_click,
            "driver": "freerdp",
        }

    def input_type(self, text: str) -> dict[str, Any]:
        self._ensure_session()
        if not shutil.which("xdotool"):
            raise RuntimeError("RDP_NO_XDOTOOL: install xdotool for input")
        wid = self._find_window_id()
        if wid:
            subprocess.run(["xdotool", "windowactivate", "--sync", wid], check=True)
            time.sleep(0.2)
        subprocess.run(["xdotool", "type", "--delay", "40", "--", text], check=True)
        return {
            "surface": get_surface(),
            "typed_chars": len(text),
            "driver": "freerdp",
        }

    def input_key(self, keys: str) -> dict[str, Any]:
        self._ensure_session()
        if not shutil.which("xdotool"):
            raise RuntimeError("RDP_NO_XDOTOOL: install xdotool for input")
        if not re.fullmatch(r"[A-Za-z0-9_+ ]{1,64}", keys):
            raise RuntimeError("RDP_BAD_KEYS: keys must be standard chord names like ctrl+s or Escape")
        wid = self._find_window_id()
        if wid:
            subprocess.run(["xdotool", "windowactivate", "--sync", wid], check=True)
        subprocess.run(["xdotool", "key", *keys.split()], check=True)
        return {
            "surface": get_surface(),
            "keys": keys,
            "driver": "freerdp",
        }

    def run_command(self, command: str, timeout: float = 15.0) -> dict[str, Any]:
        cmd_port = int(os.environ.get("SWARM_RDP_CMD_PORT", "22"))
        clean_cmd = redact(command, self.password)
        ssh_cmd = [
            "ssh",
            "-o", "BatchMode=yes",
            "-o", "StrictHostKeyChecking=no",
            "-p", str(cmd_port),
            f"{self.user}@{self.host}",
            command,
        ]
        try:
            p = subprocess.run(ssh_cmd, capture_output=True, text=True, timeout=timeout)
            return {
                "surface": get_surface(),
                "command": clean_cmd,
                "exit_code": p.returncode,
                "stdout": redact(p.stdout, self.password),
                "stderr": redact(p.stderr, self.password),
                "driver": "freerdp",
            }
        except subprocess.TimeoutExpired:
            return {
                "surface": get_surface(),
                "command": clean_cmd,
                "exit_code": 124,
                "stdout": "",
                "stderr": "Command timed out",
                "driver": "freerdp",
            }


def get_driver() -> RdpDriver:
    """Factory selecting driver based on environment and host availability."""
    mode = get_driver_mode()
    if mode == "mock":
        return MockRdpDriver()
    if mode == "freerdp":
        return FreeRdpDriver()
    # "auto": prefer FreeRDP if host configured and binary present; else Mock
    if os.environ.get("SWARM_RDP_HOST") and shutil.which("xfreerdp"):
        try:
            return FreeRdpDriver()
        except Exception:
            return MockRdpDriver()
    return MockRdpDriver()


def _s(props: dict[str, Any], req: list[str] | None = None) -> dict[str, Any]:
    return {"type": "object", "properties": props, "required": req or [], "additionalProperties": False}


TOOLS: list[tuple[str, str, dict[str, Any], Any, str]] = [
    # (name, description, schema, func, category)
    # category: 'core', 'input', 'command'
    (
        "display_info",
        "Display remote desktop status, dimensions, target host and feature flags.",
        _s({}),
        lambda drv, args: (drv.display_info(), None),
        "core",
    ),
    (
        "screenshot",
        "Capture the remote Windows RDP display as PNG (saved under SWARM_RDP_SHOT_DIR, returned inline). " + SHOT_WARNING,
        _s({
            "filename": {"type": "string", "description": "Optional file name (basename only)."},
            "inline": {"type": "boolean", "description": "Return the image block inline (default true)."},
        }),
        lambda drv, args: drv.screenshot(args.get("filename")),
        "core",
    ),
    (
        "input_click",
        "Move pointer and click at absolute remote (x, y). Requires SWARM_RDP_ALLOW_INPUT=1.",
        _s({
            "x": {"type": "integer", "description": "X coordinate in pixels"},
            "y": {"type": "integer", "description": "Y coordinate in pixels"},
            "button": {"type": "integer", "description": "1 left, 2 middle, 3 right (default 1)"},
            "double_click": {"type": "boolean", "description": "Perform double-click (default false)"},
        }, ["x", "y"]),
        lambda drv, args: (
            drv.input_click(int(args["x"]), int(args["y"]), int(args.get("button", 1)), bool(args.get("double_click", False))),
            None,
        ),
        "input",
    ),
    (
        "input_type",
        "Type text into the remote desktop active window. Requires SWARM_RDP_ALLOW_INPUT=1.",
        _s({
            "text": {"type": "string", "description": "Text to type into the remote session"},
        }, ["text"]),
        lambda drv, args: (drv.input_type(str(args["text"])), None),
        "input",
    ),
    (
        "input_key",
        "Send key combination chord (e.g. 'ctrl+esc', 'Return', 'alt+F4'). Requires SWARM_RDP_ALLOW_INPUT=1.",
        _s({
            "keys": {"type": "string", "description": "Key chord name(s), e.g. 'ctrl+esc', 'Return'"},
        }, ["keys"]),
        lambda drv, args: (drv.input_key(str(args["keys"])), None),
        "input",
    ),
    (
        "run_command",
        "Run non-visual fallback command over SSH / WinRM port. Requires SWARM_RDP_ALLOW_CMD=1.",
        _s({
            "command": {"type": "string", "description": "Command string to run remotely"},
            "timeout": {"type": "number", "description": "Timeout in seconds (default 15.0)"},
        }, ["command"]),
        lambda drv, args: (drv.run_command(str(args["command"]), float(args.get("timeout", 15.0))), None),
        "command",
    ),
]


def active_tools() -> list[tuple[str, str, dict[str, Any], Any, str]]:
    """Filter tools based on allow-input and allow-cmd flags."""
    res = []
    allow_in = get_allow_input()
    allow_cmd = get_allow_cmd()
    for t in TOOLS:
        cat = t[4]
        if cat == "core":
            res.append(t)
        elif cat == "input" and allow_in:
            res.append(t)
        elif cat == "command" and allow_cmd:
            res.append(t)
    return res


def main() -> int:
    from mcp import types
    from mcp.server import Server
    from mcp.server.stdio import stdio_server
    import anyio

    driver = get_driver()
    tools = active_tools()
    print(
        f"desktop-rdp starting: surface={get_surface()} input={get_allow_input()} cmd={get_allow_cmd()} "
        f"tools={[t[0] for t in tools]}",
        file=sys.stderr,
    )
    server: Any = Server(SERVER_NAME)
    table = {t[0]: t for t in tools}

    @server.list_tools()
    async def _lt() -> list[types.Tool]:
        return [types.Tool(name=n, description=d, inputSchema=s) for n, d, s, _, _ in active_tools()]

    @server.call_tool()
    async def _ct(name: str, arguments: dict[str, Any] | None) -> list[Any]:
        args = arguments or {}
        if name not in table:
            _log(name, args, False, "unknown or disabled")
            raise ValueError(f"RDP_TOOL_UNAVAILABLE: {name} (check SWARM_RDP_ALLOW_INPUT / SWARM_RDP_ALLOW_CMD)")
        try:
            meta, img = table[name][3](driver, args)
        except Exception as exc:
            err_msg = redact(str(exc))
            _log(name, args, False, err_msg[:200])
            raise ValueError(err_msg) from exc

        _log(name, args, True, meta.get("path", ""))
        blocks: list[Any] = [types.TextContent(type="text", text=json.dumps(meta, indent=1))]
        if img is not None and args.get("inline", True):
            blocks.append(types.ImageContent(type="image", data=base64.b64encode(img).decode(), mimeType="image/png"))
        return blocks

    async def run() -> None:
        async with stdio_server() as (r, w):
            await server.run(r, w, server.create_initialization_options())

    anyio.run(run)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
