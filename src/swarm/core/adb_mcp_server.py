"""A stdio MCP server that puts a narrow adb surface in front of an agent.

Operating Swarm already speaks MCP as a *client*
(:mod:`swarm.extensions.mcp.mcp_client` consumes stdio servers listed under an
agent's ``mcp_servers``). This is the other end of that pipe, for a target that
did not have one: an Android device.

Why not ``adb shell`` and a done string
--------------------------------------
An agent handed unrestricted ``adb shell`` plus ``adb install`` can do anything
the person holding the phone can. That is not a power an agent harness should
hand out implicitly, so ``shell`` here is an **allowlist of read-only command
shapes** (:func:`swarm.core.adb_device.authorize_shell`), fail-closed, and the
mutating operations are a separate surface that is *absent* unless the operator
starts the server with ``SWARM_ADB_ALLOW_MUTATE=1``. ``adb root`` is refused
outright, because escalating the daemon is useful to an attacker and to nothing
this server is for.

The serial is never guessed. Every tool takes an optional ``serial``; absent
one, the resolver uses ``SWARM_ADB_SERIAL``, and failing that the single
attached device, and failing *that* (two devices) the call is refused rather
than pointed at whichever adb preferred. Every response carries which device it
bound to and how.

Running it::

    python -m swarm.core.adb_mcp_server

Attaching it to an agent is an ``mcp_servers`` entry — see
``docs/adb_device_mcp.md``.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

from swarm.core.adb_device import (
    ENV_ADB_ALLOW_MUTATE,
    ENV_ADB_SERIAL,
    AdbDevice,
    AdbError,
    ToolResult,
)

logger = logging.getLogger(__name__)

SERVER_NAME = "adb-device"


@dataclass(frozen=True)
class ToolSpec:
    """One MCP tool: the schema the agent sees, and the call behind it."""

    name: str
    description: str
    input_schema: dict[str, Any]
    handler: Callable[..., ToolResult]
    mutating: bool = False


_SERIAL_SCHEMA: dict[str, Any] = {
    "type": "string",
    "description": (
        "Device serial. Omit only when exactly one device is usable, or when the "
        "server was started with a configured default. With two devices attached "
        "and no serial, the call is refused rather than guessed."
    ),
}

_SCREENSHOT_WARNING = (
    "SCREEN CONTENT: the image is whatever is on the display right now, including "
    "anything the user has open. Do not forward it anywhere the user did not ask for."
)


def _schema(properties: Mapping[str, Any], required: list[str] | None = None) -> dict[str, Any]:
    return {
        "type": "object",
        "properties": dict(properties),
        "required": list(required or []),
        "additionalProperties": False,
    }


def _tool_specs(device: AdbDevice) -> tuple[ToolSpec, ...]:
    specs: list[ToolSpec] = [
        ToolSpec(
            name="list_devices",
            description=(
                "List attached Android devices with serial, state and model. Call this "
                "first whenever more than one device could be reachable: adb silently "
                "targets one device when several are attached, and picking the wrong "
                "one is indistinguishable from a device that ignored you."
            ),
            input_schema=_schema({}),
            handler=device.list_devices,
        ),
        ToolSpec(
            name="screencap",
            description=(
                "Capture the device screen and return it as a PNG image. This is the "
                "instrument for layout work: overflow, overlap, hit-target size and "
                "viewport height are all invisible to a DOM-level tool. "
                + _SCREENSHOT_WARNING
            ),
            input_schema=_schema({"serial": _SERIAL_SCHEMA}),
            handler=device.screencap,
        ),
        ToolSpec(
            name="ui_dump",
            description=(
                "Dump the accessibility/uiautomator tree. Use this to find an element by "
                "its text, content-description or resource-id rather than by guessing "
                "pixels; every actionable node carries its bounds and the centre point "
                "to pass to input_tap."
            ),
            input_schema=_schema(
                {
                    "serial": _SERIAL_SCHEMA,
                    "limit": {
                        "type": "integer",
                        "description": (
                            "Maximum nodes to return. Anonymous layout frames are "
                            "filtered out; raise this only if the screen is busy."
                        ),
                        "minimum": 1,
                        "maximum": 2000,
                    },
                }
            ),
            handler=device.ui_dump,
        ),
        ToolSpec(
            name="display_info",
            description=(
                "Report display size, density, Android version. Coordinates from "
                "screencap and ui_dump are physical pixels; divide by density/160 to "
                "get CSS pixels before comparing against a layout."
            ),
            input_schema=_schema({"serial": _SERIAL_SCHEMA}),
            handler=device.display_info,
        ),
        ToolSpec(
            name="input_tap",
            description=(
                "Press at a pixel coordinate. Defaults to a ~1200ms long press, which "
                "is what was measured to work on the primary target where a plain tap "
                "did nothing; pass duration_ms=0 for a plain tap where a long press "
                "would open a context menu."
            ),
            input_schema=_schema(
                {
                    "x": {"type": "integer", "description": "Pixel x.", "minimum": 0},
                    "y": {"type": "integer", "description": "Pixel y.", "minimum": 0},
                    "serial": _SERIAL_SCHEMA,
                    "duration_ms": {
                        "type": "integer",
                        "description": "Press duration; 0 means a plain tap.",
                        "minimum": 0,
                        "maximum": 10000,
                    },
                },
                required=["x", "y"],
            ),
            handler=device.input_tap,
        ),
        ToolSpec(
            name="input_text",
            description=(
                "Insert text into whatever currently has focus. ASCII only, and spaces "
                "are handled by the server. This cannot confirm the field accepted the "
                "text — verify with ui_dump if it matters. Non-ASCII input is rejected "
                "rather than silently dropped, because a partially-typed field looks "
                "like a broken implementation."
            ),
            input_schema=_schema(
                {"text": {"type": "string"}, "serial": _SERIAL_SCHEMA}, required=["text"]
            ),
            handler=device.input_text,
        ),
        ToolSpec(
            name="input_keyevent",
            description=(
                "Send a key by name (e.g. KEYCODE_ENTER) or code (e.g. 66). Use for "
                "submitting a field or dismissing a keyboard when tapping would hit the "
                "wrong target."
            ),
            input_schema=_schema(
                {
                    "key_code": {
                        "type": "string",
                        "description": "KEYCODE_ name or integer code.",
                    },
                    "serial": _SERIAL_SCHEMA,
                },
                required=["key_code"],
            ),
            handler=device.input_keyevent,
        ),
        ToolSpec(
            name="app_launch",
            description=(
                "Launch an installed app by package name (e.g. com.android.chrome). "
                "There is nothing to inspect or drive before the app is open, so this "
                "is usually the first call of a session."
            ),
            input_schema=_schema(
                {
                    "package": {"type": "string", "description": "Application id."},
                    "serial": _SERIAL_SCHEMA,
                },
                required=["package"],
            ),
            handler=device.app_launch,
        ),
        ToolSpec(
            name="shell",
            description=(
                "Run a read-only diagnostic command on the device and return its "
                "output. This is NOT a general shell: only allowlisted read-only "
                "command shapes run (getprop, dumpsys, pm list/path, settings get, "
                "logcat -d, cat, ls, stat, df, id, date, and wm size / wm density "
                "with no further arguments). Anything else — rm, install, reboot, push, "
                "root — is refused. Commands containing shell metacharacters are "
                "refused outright."
            ),
            input_schema=_schema(
                {
                    "command": {
                        "type": "string",
                        "description": "Allowlisted read-only command.",
                    },
                    "serial": _SERIAL_SCHEMA,
                },
                required=["command"],
            ),
            handler=device.shell,
        ),
    ]

    if device.mutation_enabled:
        # Present only when the operator opted in. An absent tool is a capability
        # an agent cannot discover; a denied tool is one it keeps retrying.
        specs.extend(
            [
                ToolSpec(
                    name="app_install",
                    description=(
                        "Install (or replace) a local APK. Present because this server "
                        "was started with mutation enabled."
                    ),
                    input_schema=_schema(
                        {
                            "apk_path": {"type": "string", "description": "Path on this machine."},
                            "serial": _SERIAL_SCHEMA,
                        },
                        required=["apk_path"],
                    ),
                    handler=device.app_install,
                    mutating=True,
                ),
                ToolSpec(
                    name="app_uninstall",
                    description="Uninstall a package by application id.",
                    input_schema=_schema(
                        {
                            "package": {"type": "string"},
                            "serial": _SERIAL_SCHEMA,
                        },
                        required=["package"],
                    ),
                    handler=device.app_uninstall,
                    mutating=True,
                ),
                ToolSpec(
                    name="device_reboot",
                    description="Reboot the device. The call returns before the device goes down.",
                    input_schema=_schema({"serial": _SERIAL_SCHEMA}),
                    handler=device.device_reboot,
                    mutating=True,
                ),
            ]
        )
    return tuple(specs)


def tool_specs(device: AdbDevice | None = None) -> tuple[ToolSpec, ...]:
    """The tool catalogue for a device configuration. Mutation tools appear only
    when :data:`~swarm.core.adb_device.ENV_ADB_ALLOW_MUTATE` says so."""
    return _tool_specs(device if device is not None else AdbDevice())


def dispatch(device: AdbDevice, name: str, arguments: Mapping[str, Any] | None = None) -> ToolResult:
    """Run one tool by name. Raises the device layer's error types unchanged —
    their messages are written to be shown to an agent as-is."""
    specs = {spec.name: spec for spec in _tool_specs(device)}
    spec = specs.get(name)
    if spec is None:
        raise AdbError(
            f"no such tool: {name}. Available: {', '.join(sorted(specs))}"
        )
    kwargs = dict(arguments or {})
    schema = spec.input_schema
    unexpected = sorted(set(kwargs) - set(schema.get("properties", {})))
    if unexpected:
        raise AdbError(f"{name}: unexpected argument(s): {', '.join(unexpected)}")
    missing = [key for key in schema.get("required", []) if key not in kwargs]
    if missing:
        raise AdbError(f"{name}: missing required argument(s): {', '.join(missing)}")
    return spec.handler(**kwargs)


def tool_result_content(result: ToolResult) -> list[Any]:
    """Translate a :class:`~swarm.core.adb_device.ToolResult` into MCP content
    blocks. Kept here rather than in the device layer so that layer stays
    importable without the MCP SDK."""
    from mcp import types  # type: ignore

    blocks: list[Any] = [types.TextContent(type="text", text=result.text())]
    if result.image is not None:
        import base64

        data, image_format = result.image
        blocks.append(
            types.ImageContent(
                type="image",
                data=base64.b64encode(data).decode("ascii"),
                mimeType=f"image/{image_format}",
            )
        )
    return blocks


def build_server(device: AdbDevice | None = None):
    """Build the low-level stdio MCP server.

    Low-level rather than FastMCP's decorator machinery because the schemas in
    :func:`_tool_specs` are hand-authored: an agent is owed a description on
    every property, and a schema inferred from a signature does not carry one.
    Registering the schema verbatim also means the catalogue above is the only
    place a tool shape is defined, instead of a signature in one file and a
    description in another.

    Imported lazily so a tree without the MCP SDK still imports this module and
    its catalogue cleanly.
    """
    from mcp import types  # type: ignore
    from mcp.server import Server  # type: ignore
    from mcp.server.stdio import stdio_server  # type: ignore

    target = device if device is not None else AdbDevice()
    server: Any = Server(SERVER_NAME)
    specs = _tool_specs(target)

    @server.list_tools()
    async def list_tools() -> list[Any]:
        return [
            types.Tool(name=spec.name, description=spec.description, inputSchema=spec.input_schema)
            for spec in specs
        ]

    @server.call_tool()
    async def call_tool(name: str, arguments: dict[str, Any] | None) -> list[Any]:
        try:
            result = dispatch(target, name, arguments)
        except AdbError as exc:
            # Raised so the SDK marks the result isError, but with the code in
            # the message: an agent that is refused has to be able to read *why*,
            # and a stable prefix makes a refusal greppable in a transcript.
            raise ValueError(f"{getattr(exc, 'code', 'ADB_ERROR')}: {exc}") from exc
        return tool_result_content(result)

    async def run_stdio() -> None:
        async with stdio_server() as (read_stream, write_stream):
            await server.run(read_stream, write_stream, server.create_initialization_options())

    # Exposed for tests and for `python -m`; `main()` calls this.
    server.run_stdio = run_stdio  # type: ignore[attr-defined]
    return server


def describe_configuration() -> dict[str, Any]:
    """What this process was configured with — for an operator reading a log."""
    device = AdbDevice()
    return {
        "server": SERVER_NAME,
        "adb_binary": device.adb_bin,
        ENV_ADB_SERIAL: device.configured_serial,
        ENV_ADB_ALLOW_MUTATE: device.mutation_enabled,
        "tools": [spec.name for spec in tool_specs(device)],
    }


def main() -> int:
    """stdio entry point: ``python -m swarm.core.adb_mcp_server``."""
    import sys

    # stderr is the only log channel: stdout is the MCP transport, and a log line
    # there corrupts the protocol stream.
    logging.basicConfig(level=logging.WARNING, stream=sys.stderr)
    logger.warning("adb MCP server starting: %s", describe_configuration())
    import anyio

    anyio.run(build_server().run_stdio)
    return 0


if __name__ == "__main__":  # pragma: no cover - process entry point
    raise SystemExit(main())
