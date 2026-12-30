"""Android device control over ``adb`` — the device half of the rig.

This module is the *only* place that shells out to ``adb``. It is deliberately
framework-free (no Django, no MCP SDK) so it can be exercised against a fake
``adb`` on ``PATH`` and so the MCP layer above it stays a thin translation.

Three properties are load-bearing and each one exists because the alternative
is a bug an operator cannot see:

**The serial is resolved, never guessed.** ``adb shell`` with no ``-s`` targets
whichever device ``adb`` happens to prefer, and prints nothing about it. Two
attached devices is the normal state of a rig with a phone and a tablet, so the
wrong-device write looks exactly like a device that ignored the input. So a
serial is taken from the call, else from ``SWARM_ADB_SERIAL``, else from the
single attached device — and if none of those resolve, the call is refused with
the list of what *is* attached. There is no fourth branch that picks one.

**``shell`` is an allowlist of read-only command shapes, fail-closed.** An agent
that can run arbitrary ``adb shell`` is arbitrary code execution on the device,
so this is not a shell — it is a set of specific probes. Destructive operations
are a separate, separately gated surface (see ``adb_mcp_server``), and a handful
of them (notably ``adb root``) are refused unconditionally.

**Screenshots and UI dumps are screen contents.** Whatever the user has open is
in them. That belongs in the tool description the agent reads, not only here.

Device addressing is configuration, never code: the serial comes from
``SWARM_ADB_SERIAL`` and the binary from ``SWARM_ADB_BIN``, so nothing in this
file, its tests or its documentation names a device.
"""

from __future__ import annotations

import os
import re
import shlex
import subprocess
import xml.etree.ElementTree as ET
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol

from swarm.utils.env_utils import env_flag

# --- Configuration -----------------------------------------------------------
ENV_ADB_BIN = "SWARM_ADB_BIN"
ENV_ADB_SERIAL = "SWARM_ADB_SERIAL"
ENV_ADB_ALLOW_MUTATE = "SWARM_ADB_ALLOW_MUTATE"

DEFAULT_ADB_BIN = "adb"

#: How long any single adb invocation may take. A wedged device must not wedge
#: the agent turn that called it, and adb's own default (infinite) does not.
ADB_TIMEOUT_S = 30.0
#: ``uiautomator dump`` waits for the UI to go idle; a permanently animating
#: screen can exceed the generic timeout.
UI_DUMP_TIMEOUT_S = 60.0
#: ``pm install`` of a large APK over a slow transport is legitimately slow.
INSTALL_TIMEOUT_S = 300.0

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"

#: ``input text`` injects one argument through the IME-less input pipeline, so
#: only the shell-quoted single-token form survives; ``%s`` is the device's own
#: convention for a space inside that token.
DEVICE_SPACE = "%s"

# --- Errors ------------------------------------------------------------------


class AdbError(Exception):
    """Safe-to-surface adb failure."""

    code = "ADB_ERROR"


class AdbUnavailable(AdbError):
    """The ``adb`` binary is missing or not runnable."""

    code = "ADB_UNAVAILABLE"


class SerialUnresolved(AdbError):
    """No unambiguous device to act on. Never replaced with a guess."""

    code = "ADB_SERIAL_UNRESOLVED"


class CommandDenied(AdbError):
    """A command fell outside the allowlist for the surface that was called."""

    code = "ADB_COMMAND_DENIED"

    def __init__(self, message: str, *, rule: str = "") -> None:
        super().__init__(message)
        self.rule = rule


class InvalidArgument(AdbError):
    """Agent-supplied argument outside the shape the tool accepts."""

    code = "ADB_INVALID_ARGUMENT"


# --- Process plumbing ---------------------------------------------------------


@dataclass(frozen=True)
class AdbInvocation:
    """One finished ``adb`` call. ``argv`` is kept so tests and failures can
    assert on the command that actually ran, not on a description of it."""

    argv: tuple[str, ...]
    returncode: int
    stdout: bytes
    stderr: str

    @property
    def ok(self) -> bool:
        return self.returncode == 0

    def out_text(self, limit: int = 20_000) -> str:
        return self.stdout[:limit].decode("utf-8", "replace")


class AdbRunner(Protocol):
    """The one seam tests replace with a fake ``adb``."""

    def run(self, argv: Sequence[str], *, timeout: float) -> AdbInvocation: ...


class SubprocessAdbRunner:
    """Runs ``adb`` directly — no shell anywhere on the path.

    Passing an argv list means neither the host nor the device ever sees a shell
    to re-parse ``;``, ``|`` or ``$``. The device *does* still get a shell for
    ``adb shell`` payloads, which is why the command allowlist below rejects
    those characters in the payload itself.
    """

    def run(self, argv: Sequence[str], *, timeout: float) -> AdbInvocation:
        from swarm.core.proc import spawn_kwargs

        try:
            proc = subprocess.run(  # noqa: S603 - argv list, no shell
                list(argv),
                stdin=subprocess.DEVNULL,
                capture_output=True,
                timeout=timeout,
                check=False,
                **spawn_kwargs(),
            )
        except FileNotFoundError as exc:
            raise AdbUnavailable(
                f"{argv[0]!r} is not on PATH. Install Android platform-tools, or set "
                f"{ENV_ADB_BIN} to the binary."
            ) from exc
        except subprocess.TimeoutExpired as exc:
            raise AdbError(
                f"adb timed out after {timeout:g}s: {' '.join(argv)}"
            ) from exc
        return AdbInvocation(
            argv=tuple(argv),
            returncode=proc.returncode,
            stdout=proc.stdout or b"",
            stderr=(proc.stderr or b"").decode("utf-8", "replace").strip(),
        )


# --- Devices -----------------------------------------------------------------


@dataclass(frozen=True)
class Device:
    """One row of ``adb devices -l``."""

    serial: str
    state: str
    model: str = ""
    product: str = ""
    device: str = ""
    transport_id: str = ""

    @property
    def usable(self) -> bool:
        return self.state == "device"

    def as_dict(self) -> dict[str, Any]:
        return {
            "serial": self.serial,
            "state": self.state,
            "model": self.model,
            "product": self.product,
            "device": self.device,
            "transport_id": self.transport_id,
            "usable": self.usable,
        }


@dataclass(frozen=True)
class ResolvedDevice:
    """Which device a call is bound to, and *why* — the ``why`` is part of the
    answer the agent gets, because "which phone did that?" is unanswerable
    afterwards otherwise."""

    device: Device
    source: str

    def as_dict(self) -> dict[str, Any]:
        return {"serial": self.device.serial, "model": self.device.model, "resolved_from": self.source}


#: Where a serial came from, in the order the resolver tries them.
SOURCE_ARGUMENT = "argument"
SOURCE_CONFIGURED = "configured-default"
SOURCE_SOLE = "sole-attached-device"


def parse_devices(output: str) -> list[Device]:
    """Parse ``adb devices -l``. Header line and blank lines are skipped; a
    trailing ``*`` daemon chatter line is ignored because it has no state."""
    devices: list[Device] = []
    for raw in output.splitlines():
        line = raw.strip()
        if not line or line.lower().startswith("list of devices"):
            continue
        if line.startswith("*"):  # adb server start/stop chatter
            continue
        parts = line.split()
        if len(parts) < 2:
            continue
        serial, state = parts[0], parts[1]
        extra: dict[str, str] = {}
        for token in parts[2:]:
            key, sep, value = token.partition(":")
            if sep:
                extra[key] = value
        devices.append(
            Device(
                serial=serial,
                state=state,
                model=extra.get("model", ""),
                product=extra.get("product", ""),
                device=extra.get("device", ""),
                transport_id=extra.get("transport_id", ""),
            )
        )
    return devices


def resolve_device(
    requested: str | None,
    devices: Sequence[Device],
    configured_default: str = "",
) -> ResolvedDevice:
    """Bind a call to exactly one device, or refuse.

    Refusal is the interesting branch. ``adb`` would pick one; we do not, because
    the resulting failure is indistinguishable from a device that ignored the
    agent, and it lands on whichever device happened to be first in adb's list.
    """
    wanted = (requested or "").strip()
    if wanted:
        for device in devices:
            if device.serial == wanted:
                return ResolvedDevice(device=device, source=SOURCE_ARGUMENT)
        # An explicit serial that is not attached is a typo, and adb says so
        # clearly ("device '...' not found") — pass it through rather than
        # second-guessing the caller.
        return ResolvedDevice(device=Device(serial=wanted, state="unknown"), source=SOURCE_ARGUMENT)

    default = (configured_default or "").strip()
    if default:
        for device in devices:
            if device.serial == default:
                return ResolvedDevice(device=device, source=SOURCE_CONFIGURED)
        return ResolvedDevice(device=Device(serial=default, state="unknown"), source=SOURCE_CONFIGURED)

    usable = [d for d in devices if d.usable]
    if len(usable) == 1:
        return ResolvedDevice(device=usable[0], source=SOURCE_SOLE)
    if not usable:
        raise SerialUnresolved(
            "No Android device is attached. Attach one, then call list_devices."
        )
    attached = ", ".join(d.serial for d in usable)
    raise SerialUnresolved(
        f"{len(usable)} devices are attached ({attached}) and this call named none. "
        "adb would silently pick one, so this server refuses instead. Pass "
        "serial=<the one you mean>, or set "
        f"{ENV_ADB_SERIAL} to pin the default. Call list_devices to see them."
    )


# --- The shell allowlist ------------------------------------------------------

#: Characters that a device-side shell would interpret. adb hands ``shell``
#: payloads to the device's shell, so a payload containing these is not a
#: command, it is a program. Splitting alone does not help — ``shlex`` puts
#: ``a;rm -rf /`` in one token with the ``;`` attached.
_SHELL_METACHARS = frozenset(";|&$`<>\n\r\\")

#: Checked before the allowlist so the refusal *names the operation* rather than
#: reporting "not allowlisted" for something an operator clearly tried to do.
_DENIED_TOKENS = frozenset(
    {
        "rm",
        "rmdir",
        "reboot",
        "install",
        "uninstall",
        "push",
        "root",
        "remount",
        "unroot",
        "disable-verity",
        "enable-verity",
        "delete",
        "format",
        "dd",
        "mount",
        "umount",
        "setenforce",
    }
)

#: A command whose first N tokens are exactly these. ``("settings", "get")``
#: rather than ``("settings",)`` because ``settings put`` rewrites device state
#: and shares a prefix with the read.
READ_ONLY_PREFIXES: tuple[tuple[str, ...], ...] = (
    ("getprop",),
    ("dumpsys",),
    ("settings", "get"),
    ("pm", "list"),
    ("pm", "path"),
    ("logcat", "-d"),
    ("cat",),
    ("ls",),
    ("stat",),
    ("df",),
    ("id",),
    ("date",),
)

#: Read-only only when the command has *no* further tokens. ``wm size`` prints
#: the display size; ``wm size 720x1280`` rewrites it. Same binary, same verb,
#: opposite effect — which is why arity, not the name, decides.
READ_ONLY_EXACT: tuple[tuple[str, ...], ...] = (
    ("wm", "size"),
    ("wm", "density"),
    ("service", "list"),
    ("cmd", "uimode"),  # only valid bare; prints night mode
    ("am", "get-current-user"),
)


def split_command(command: str) -> list[str]:
    """Tokenize an agent-supplied command, rejecting anything a shell would chew."""
    text = (command or "").strip()
    if not text:
        raise InvalidArgument("empty command")
    if any(ch in _SHELL_METACHARS for ch in text):
        raise CommandDenied(
            "command contains a shell metacharacter (; | & $ ` < > \\ or a newline). "
            "adb shell payloads reach the device's shell, so this server refuses to "
            "write one.",
            rule="metacharacter",
        )
    try:
        tokens = shlex.split(text)
    except ValueError as exc:
        raise InvalidArgument(f"could not parse command: {exc}") from exc
    if not tokens:
        raise InvalidArgument("empty command")
    for token in tokens:
        if any(ch in _SHELL_METACHARS for ch in token):
            raise CommandDenied(
                f"argument {token!r} contains a shell metacharacter.",
                rule="metacharacter",
            )
    return tokens


def authorize_shell(command: str) -> list[str]:
    """Return the argv for an allowlisted read-only device command, or refuse.

    Fail-closed: anything not matched is refused, so widening the allowlist is
    an explicit edit here rather than a consequence of an unhandled shape.
    """
    tokens = split_command(command)
    for token in tokens:
        if token in _DENIED_TOKENS:
            raise CommandDenied(
                f"{token!r} is a mutating or privilege-changing operation and is not "
                "reachable through this tool. Use the dedicated mutation tool if the "
                "server was started with mutation enabled.",
                rule=f"denied-token:{token}",
            )
    for allowed in READ_ONLY_PREFIXES:
        if tuple(tokens[: len(allowed)]) == allowed:
            return tokens
    for allowed in READ_ONLY_EXACT:
        if tuple(tokens) == allowed:
            return tokens
    raise CommandDenied(
        f"{tokens[0]!r} is not a read-only command this server runs. Allowed shapes: "
        f"{_describe_allowlist()}",
        rule="not-allowlisted",
    )


def _describe_allowlist() -> str:
    prefixes = [" ".join(p) for p in READ_ONLY_PREFIXES]
    exact = [" ".join(p) + " (exactly)" for p in dict.fromkeys(READ_ONLY_EXACT)]
    return ", ".join(prefixes + exact)


# --- UI dump ------------------------------------------------------------------

_BOUNDS_RE = re.compile(r"\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]")
DEFAULT_UI_NODES = 400

#: Kept because an agent needs these to decide whether a node is worth acting on,
#: and because ``clickable``/``scrollable`` are the only signal in the tree that
#: says how to operate it.
_NODE_FIELDS = ("text", "content-desc", "resource-id", "class", "package", "bounds")


def _node_from_element(el: ET.Element) -> dict[str, Any]:
    bounds = el.get("bounds", "")
    node: dict[str, Any] = {field_name: el.get(field_name, "") for field_name in _NODE_FIELDS}
    match = _BOUNDS_RE.fullmatch(bounds.strip())
    if match:
        left, top, right, bottom = (int(g) for g in match.groups())
        node["bounds"] = [left, top, right, bottom]
        node["size"] = [right - left, bottom - top]
        node["center"] = [(left + right) // 2, (top + bottom) // 2]
    for flag in ("clickable", "scrollable", "focusable", "enabled", "selected", "checked", "focused"):
        node[flag] = el.get(flag) == "true"
    return node


def _is_reportable(node: dict[str, Any]) -> bool:
    """Keep nodes an agent could act on. A real screen dumps hundreds of
    anonymous layout frames; forwarding them all is how a tool blows an agent's
    context on nothing."""
    if node["text"] or node["content-desc"] or node["resource-id"]:
        return True
    return any(node.get(flag) for flag in ("clickable", "scrollable", "focusable"))


def parse_ui_hierarchy(xml_text: str, limit: int = DEFAULT_UI_NODES) -> dict[str, Any]:
    """Flatten a uiautomator dump into a compact node list.

    ElementTree, not a regex: the payload is XML with entities and attribute
    quoting, and a hand-rolled parser here would be a bug with a regex's
    reputation. Attribute *values* are unescaped by the parser, which is the
    reason text like ``Tom & Jerry`` survives.

    The dump is not pure XML. Android appends its own
    ``UI hierchary dumped to: /dev/tty`` status line to the same stream, and
    where it lands is a build detail — measured on Android 12 it comes *after*
    the document, so a leading-line trim alone leaves trailing junk that is a
    ``ParseError``. Both ends are cut to the document element.
    """
    text = xml_text.strip()
    start = text.find("<?xml")
    if start == -1:
        start = text.find("<hierarchy")
    if start == -1:
        raise AdbError(f"uiautomator dump produced no XML: {text[:200]!r}")
    closing = "</hierarchy>"
    end = text.rfind(closing)
    text = text[start : end + len(closing)] if end != -1 else text[start:]
    try:
        root = ET.fromstring(text)
    except ET.ParseError as exc:
        tail = text[-200:]
        raise AdbError(f"could not parse uiautomator XML ({exc}); tail: {tail}") from exc

    nodes: list[dict[str, Any]] = []
    total = 0
    for el in root.iter("node"):
        total += 1
        node = _node_from_element(el)
        if _is_reportable(node):
            nodes.append(node)
        if len(nodes) >= limit:
            break
    return {
        "nodes": nodes,
        "returned": len(nodes),
        "scanned": total,
        "truncated": total > len(nodes) and len(nodes) >= limit,
    }


# --- Result shape -------------------------------------------------------------


@dataclass(frozen=True)
class ToolResult:
    """What a tool returns, before any MCP translation.

    ``data`` is the machine-readable payload (always JSON-serialisable),
    ``lines`` are the sentences an agent reads first, and ``image`` carries a
    screenshot as ``(bytes, format)`` when there is one. Keeping the bytes here
    rather than in the MCP layer is what lets the device layer be tested without
    the MCP SDK installed at all.
    """

    data: dict[str, Any]
    lines: tuple[str, ...] = ()
    image: tuple[bytes, str] | None = None

    def text(self) -> str:
        """Render as text for a transport that cannot carry images."""
        import json

        if not self.lines:
            return json.dumps(self.data, indent=2, sort_keys=True)
        body = json.dumps(self.data, indent=2, sort_keys=True)
        return "\n".join(self.lines) + "\n" + body


# --- Argument shapes ----------------------------------------------------------

_PACKAGE_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$")
_KEYEVENT_NAME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]*$")
#: Generous bound on screen coordinates: every shipping Android panel is well
#: under this, and an unbounded integer is a way to send an agent's tap into
#: negative coordinate space where the tool silently does nothing.
MAX_COORD = 10_000
MAX_DURATION_MS = 10_000


def _int_arg(value: Any, name: str, *, low: int, high: int) -> int:
    if isinstance(value, bool):
        # bool is an int subclass, so True would silently become a tap at (1, 0).
        raise InvalidArgument(f"{name} must be an integer, got {value!r}")
    if isinstance(value, float) and not value.is_integer():
        # int(1.5) is 1, which sends the press somewhere the agent did not ask for.
        raise InvalidArgument(f"{name} must be a whole number, got {value!r}")
    try:
        number = int(value)
    except (TypeError, ValueError) as exc:
        raise InvalidArgument(f"{name} must be an integer, got {value!r}") from exc
    if not low <= number <= high:
        raise InvalidArgument(f"{name} must be between {low} and {high}, got {number}")
    return number


def _require_package(value: Any) -> str:
    package = str(value or "").strip()
    if not _PACKAGE_RE.match(package):
        raise InvalidArgument(
            f"package must look like com.example.app, got {package!r}"
        )
    return package


def _require_keyevent(value: Any) -> str:
    key = str(value or "").strip()
    if key.upper().startswith("KEYCODE_"):
        if not _KEYEVENT_NAME_RE.match(key):
            raise InvalidArgument(f"key event name {key!r} is not a KEYCODE_ name")
        return key
    return str(_int_arg(key, "key_code", low=0, high=0xFFFF))


# --- The device ---------------------------------------------------------------


@dataclass
class AdbDevice:
    """A configured adb target. Injection is the test seam: ``runner`` and
    ``env`` are the only two things a test has to replace, and neither touches
    the logic under test."""

    env: Mapping[str, str] = field(default_factory=lambda: os.environ)
    runner: AdbRunner = field(default_factory=SubprocessAdbRunner)
    timeout: float = ADB_TIMEOUT_S

    @property
    def adb_bin(self) -> str:
        return str(self.env.get(ENV_ADB_BIN) or DEFAULT_ADB_BIN).strip() or DEFAULT_ADB_BIN

    @property
    def configured_serial(self) -> str:
        return str(self.env.get(ENV_ADB_SERIAL) or "").strip()

    @property
    def mutation_enabled(self) -> bool:
        return env_flag(ENV_ADB_ALLOW_MUTATE, False, env=self.env)

    # -- plumbing ----------------------------------------------------------

    def _run(self, args: Sequence[str], *, timeout: float | None = None) -> AdbInvocation:
        return self.runner.run(
            [self.adb_bin, *args],
            timeout=self.timeout if timeout is None else timeout,
        )

    def devices(self) -> list[Device]:
        invocation = self._run(["devices", "-l"])
        if not invocation.ok:
            raise AdbError(f"adb devices failed: {invocation.stderr or invocation.out_text()}")
        return parse_devices(invocation.out_text())

    def resolve(self, requested: str | None = None) -> ResolvedDevice:
        return resolve_device(requested, self.devices(), self.configured_serial)

    def _device_argv(self, requested: str | None) -> tuple[ResolvedDevice, list[str]]:
        resolved = self.resolve(requested)
        return resolved, ["-s", resolved.device.serial]

    def _checked(self, invocation: AdbInvocation, what: str) -> AdbInvocation:
        if not invocation.ok:
            raise AdbError(
                f"{what} failed (exit {invocation.returncode}): "
                f"{invocation.stderr or invocation.out_text(2000)}"
            )
        return invocation

    # -- read-only tools ---------------------------------------------------

    def list_devices(self) -> ToolResult:
        devices = self.devices()
        rows = [d.as_dict() for d in devices]
        configured = self.configured_serial
        data: dict[str, Any] = {
            "devices": rows,
            "count": len(rows),
            "usable": [d.serial for d in devices if d.usable],
            "configured_default": configured,
            ENV_ADB_SERIAL: configured,
        }
        if configured:
            data["note"] = (
                f"A call with no serial uses {ENV_ADB_SERIAL}={configured}. "
                "Any other serial must be passed explicitly."
            )
        elif len([d for d in devices if d.usable]) > 1:
            data["note"] = (
                "More than one device is usable. A call with no serial is REFUSED "
                "rather than guessed; pass serial= or set "
                f"{ENV_ADB_SERIAL}."
            )
        lines = tuple(
            f"{d.serial}  {d.state}  {d.model or 'unknown model'}" for d in devices
        ) or ("no devices attached",)
        return ToolResult(data=data, lines=lines)

    def display_info(self, serial: str | None = None) -> ToolResult:
        resolved, target = self._device_argv(serial)
        reads = {
            "size": self._checked(
                self._run([*target, "shell", "wm", "size"]), "wm size"
            ).out_text(),
            "density": self._checked(
                self._run([*target, "shell", "wm", "density"]), "wm density"
            ).out_text(),
            "sdk": self._checked(
                self._run([*target, "shell", "getprop", "ro.build.version.sdk"]), "getprop sdk"
            ).out_text(),
            "release": self._checked(
                self._run([*target, "shell", "getprop", "ro.build.version.release"]),
                "getprop release",
            ).out_text(),
        }
        data = {"device": resolved.as_dict(), **reads}
        lines = (
            f"display: {reads['size'].strip() or 'unknown'}  "
            f"density: {reads['density'].strip() or 'unknown'}",
            f"android {reads['release'].strip()} (sdk {reads['sdk'].strip()})",
            "Coordinates from screencap and ui_dump are physical pixels; divide by "
            "density/160 to get CSS px.",
        )
        return ToolResult(data=data, lines=lines)

    def screencap(self, serial: str | None = None) -> ToolResult:
        resolved, target = self._device_argv(serial)
        # exec-out, not `adb shell screencap -p`: the shell variant converts LF to
        # CRLF and the PNG decoder rejects the result.
        invocation = self._checked(
            self._run([*target, "exec-out", "screencap", "-p"], timeout=self.timeout),
            "screencap",
        )
        png = invocation.stdout
        if not png.startswith(PNG_MAGIC):
            preview = invocation.out_text(200) or invocation.stderr or "<empty>"
            raise AdbError(f"screencap did not return a PNG (got: {preview})")
        data = {
            "device": resolved.as_dict(),
            "bytes": len(png),
            "format": "png",
        }
        lines = (
            f"{len(png)} byte PNG from {resolved.device.serial}",
            "Screen contents: whatever is on the device display right now, including "
            "anything the user has open. Do not forward it anywhere the user did not "
            "ask for.",
        )
        return ToolResult(data=data, lines=lines, image=(png, "png"))

    def ui_dump(self, serial: str | None = None, limit: int = DEFAULT_UI_NODES) -> ToolResult:
        resolved, target = self._device_argv(serial)
        invocation = self._run(
            [*target, "exec-out", "uiautomator", "dump", "/dev/tty"],
            timeout=UI_DUMP_TIMEOUT_S,
        )
        xml_text = invocation.out_text()
        if not invocation.ok and "<hierarchy" not in xml_text:
            raise AdbError(
                f"uiautomator dump failed: {invocation.stderr or xml_text[:500]}"
            )
        parsed = parse_ui_hierarchy(xml_text, limit=_int_arg(limit, "limit", low=1, high=2000))
        data = {"device": resolved.as_dict(), **parsed}
        lines = (f"{parsed['returned']} nodes from {resolved.device.serial}",)
        if parsed["truncated"]:
            lines = lines + (
                f"truncated at {parsed['returned']} of {parsed['scanned']}; raise limit "
                "or dump a narrower screen",
            )
        return ToolResult(data=data, lines=lines)

    def shell(self, command: str, serial: str | None = None) -> ToolResult:
        resolved, target = self._device_argv(serial)
        tokens = authorize_shell(command)
        invocation = self._checked(
            self._run([*target, "shell", *tokens]), f"shell {' '.join(tokens)}"
        )
        stdout = invocation.out_text()
        data = {
            "device": resolved.as_dict(),
            "command": " ".join(tokens),
            "stdout": stdout,
            "truncated": len(stdout) >= 20_000,
        }
        return ToolResult(data=data, lines=(f"$ {' '.join(tokens)}",))

    # -- input tools -------------------------------------------------------

    def input_tap(
        self,
        x: int,
        y: int,
        serial: str | None = None,
        duration_ms: int = 1200,
    ) -> ToolResult:
        """Press at a point.

        The default is a **long** press, not a tap, and that default is measured
        rather than taste: on the primary target a plain ``input tap`` was
        observed to do nothing useful while a ~1200ms press at the same
        coordinate landed. A plain tap is still available (``duration_ms=0``)
        because elsewhere a long press opens a context menu.
        """
        resolved, target = self._device_argv(serial)
        px = _int_arg(x, "x", low=0, high=MAX_COORD)
        py = _int_arg(y, "y", low=0, high=MAX_COORD)
        duration = _int_arg(duration_ms, "duration_ms", low=0, high=MAX_DURATION_MS)
        if duration == 0:
            tokens = ["input", "tap", str(px), str(py)]
            kind = "tap"
        else:
            # swipe to the same point: that is how adb expresses "press and hold".
            tokens = ["input", "swipe", str(px), str(py), str(px), str(py), str(duration)]
            kind = f"{duration}ms press"
        self._checked(self._run([*target, "shell", *tokens]), f"input {kind}")
        data = {"device": resolved.as_dict(), "x": px, "y": py, "kind": kind, "sent": True}
        return ToolResult(
            data=data,
            lines=(f"{kind} at ({px}, {py}) on {resolved.device.serial}",),
        )

    def input_text(self, text: str, serial: str | None = None) -> ToolResult:
        """Insert a string into whatever currently has focus.

        ``input text`` is the adb analogue of ``Input.insertText``: the string is
        injected as input rather than synthesised one key event per character.
        The DOM route is the trap — ``execCommand('insertText')`` no-ops silently
        in Chrome on Android, and the symptom is a field that looks broken rather
        than a call that failed, so the failure has to be made loud here.

        Two device limits are refused instead of half-performed: a space has to
        travel as ``%s`` (handled), and characters outside ASCII cannot be
        injected at all, so they are rejected with the offending characters named
        rather than dropped on the floor.
        """
        resolved, target = self._device_argv(serial)
        payload = str(text or "")
        if not payload:
            raise InvalidArgument("text is empty")
        unsupported = sorted({ch for ch in payload if ord(ch) > 127})
        if unsupported:
            raise InvalidArgument(
                "adb cannot inject non-ASCII characters: "
                f"{''.join(unsupported)!r}. Type ASCII, or use input_keyevent."
            )
        escaped = payload.replace(" ", DEVICE_SPACE)
        self._checked(
            self._run([*target, "shell", "input", "text", escaped]), "input text"
        )
        data = {
            "device": resolved.as_dict(),
            "characters": len(payload),
            "sent": True,
        }
        return ToolResult(
            data=data,
            lines=(
                f"inserted {len(payload)} characters into the focused field on "
                f"{resolved.device.serial}",
                "Nothing confirms the field accepted them; ui_dump afterwards is the "
                "only way to know.",
            ),
        )

    def input_keyevent(self, key_code: Any, serial: str | None = None) -> ToolResult:
        resolved, target = self._device_argv(serial)
        key = _require_keyevent(key_code)
        self._checked(
            self._run([*target, "shell", "input", "keyevent", key]), "input keyevent"
        )
        data = {"device": resolved.as_dict(), "key_code": key, "sent": True}
        return ToolResult(
            data=data, lines=(f"sent {key} to {resolved.device.serial}",)
        )

    def app_launch(self, package: str, serial: str | None = None) -> ToolResult:
        """Launch an app's launcher activity.

        ``monkey`` is normally the tool for this, but as a general command it
        accepts a dozen other verbs — including a fuzzer's worth of flags. Here
        it is a fixed four-token shape built from a validated package name, so
        no agent-supplied flag can reach it.
        """
        resolved, target = self._device_argv(serial)
        pkg = _require_package(package)
        tokens = [
            "monkey",
            "-p",
            pkg,
            "-c",
            "android.intent.category.LAUNCHER",
            "1",
        ]
        self._checked(self._run([*target, "shell", *tokens]), f"launch {pkg}")
        data = {"device": resolved.as_dict(), "package": pkg, "launched": True}
        return ToolResult(data=data, lines=(f"launched {pkg} on {resolved.device.serial}",))

    # -- mutation tools (absent unless explicitly enabled) -------------------

    def app_install(self, apk_path: str, serial: str | None = None) -> ToolResult:
        self._require_mutation()
        resolved, target = self._device_argv(serial)
        path = Path(str(apk_path or "").strip())
        if not path.is_file():
            raise InvalidArgument(f"no such file on this machine: {path}")
        invocation = self._run(
            [*target, "install", "-r", str(path)], timeout=INSTALL_TIMEOUT_S
        )
        self._checked(invocation, "install")
        data = {
            "device": resolved.as_dict(),
            "package": path.name,
            "installed": True,
            "output": invocation.out_text(2000),
        }
        return ToolResult(data=data, lines=(f"installed {path.name}",))

    def app_uninstall(self, package: str, serial: str | None = None) -> ToolResult:
        self._require_mutation()
        resolved, target = self._device_argv(serial)
        pkg = _require_package(package)
        self._checked(self._run([*target, "uninstall", pkg]), "uninstall")
        data = {"device": resolved.as_dict(), "package": pkg, "uninstalled": True}
        return ToolResult(
            data=data, lines=(f"uninstalled {pkg} from {resolved.device.serial}",)
        )

    def device_reboot(self, serial: str | None = None) -> ToolResult:
        self._require_mutation()
        resolved, target = self._device_argv(serial)
        # Deliberately no ``_checked``: reboot exits before it can report, and a
        # non-zero here would be reported as a failure that did not happen.
        self._run([*target, "reboot"])
        data = {"device": resolved.as_dict(), "rebooting": True}
        return ToolResult(data=data, lines=("reboot requested",))

    def _require_mutation(self) -> None:
        if not self.mutation_enabled:
            raise CommandDenied(
                "This server was not started with mutation enabled. Start it with "
                f"{ENV_ADB_ALLOW_MUTATE}=1 to expose install/uninstall/reboot.",
                rule="mutation-disabled",
            )
