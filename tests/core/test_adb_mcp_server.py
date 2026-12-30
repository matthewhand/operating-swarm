"""The adb MCP server as an MCP server: handshake, catalogue, refusals.

A tool list that has never travelled over a protocol is a proposal, not a
server, so these tests launch the real process the way Operating Swarm will --
``python -m swarm.core.adb_mcp_server`` over stdio -- and drive it with the MCP
client SDK. ``adb`` is a fake executable on ``PATH``; no device is involved and
none is required.

The fake is a script rather than a mock because the property under test includes
that the *process* resolves and runs the binary: an injected runner proves the
logic, this proves the wiring.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import stat
import sys
from pathlib import Path

import pytest
from mcp import ClientSession, StdioServerParameters  # type: ignore
from mcp.client.stdio import stdio_client  # type: ignore

from swarm.core.adb_device import ENV_ADB_ALLOW_MUTATE, ENV_ADB_BIN, ENV_ADB_SERIAL
from swarm.core.adb_mcp_server import SERVER_NAME, dispatch, tool_specs

SERIAL_A = "fixture-device-a"
SERIAL_B = "fixture-device-b"

PNG_1PX = b"\x89PNG\r\n\x1a\n" + b"\x00\x00\x00\rIHDR" + b"\x00" * 40

UI_XML = (
    "<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>"
    '<hierarchy rotation="0">'
    '<node index="0" text="Sign in" content-desc="" resource-id="app:id/cta" '
    'class="android.widget.Button" package="app" bounds="[20,600][340,660]" '
    'clickable="true" scrollable="false" focusable="true" enabled="true" />'
    "</hierarchy>"
)

FAKE_ADB = '''#!/usr/bin/env python3
"""Fake adb: answers from a JSON fixture and records the argv it was given."""
import json
import os
import sys

with open(os.environ["FAKE_ADB_FIXTURE"], encoding="utf-8") as handle:
    fixture = json.load(handle)
args = sys.argv[1:]

with open(fixture["log"], "a", encoding="utf-8") as handle:
    handle.write(json.dumps(args) + "\\n")

# Strip the `-s <serial>` prefix the real adb accepts anywhere before the verb.
rest = list(args)
if rest[:1] == ["-s"]:
    rest = rest[2:]

if rest[:1] == ["devices"]:
    sys.stdout.write(fixture["devices"])
    sys.exit(0)

if rest[:2] == ["exec-out", "screencap"]:
    sys.stdout.flush()
    sys.stdout.buffer.write(bytes.fromhex(fixture["png_hex"]))
    sys.stdout.buffer.flush()
    sys.exit(0)

if rest[:2] == ["exec-out", "uiautomator"]:
    sys.stdout.write(fixture["ui_xml"])
    sys.exit(0)

if rest[:1] == ["install"]:
    sys.stdout.write("Success\\n")
    sys.exit(0)

# `adb shell <tokens...>`
if rest[:1] == ["shell"]:
    sys.stdout.write(fixture.get("shell_stdout", "") + "\\n")
    sys.exit(int(fixture.get("shell_exit", 0)))

sys.exit(0)
'''


@pytest.fixture
def adb_rig(tmp_path: Path):
    """A fake ``adb`` executable plus the fixture file it reads."""
    if sys.platform == "win32":
        script = tmp_path / "fake-adb.py"
        script.write_text(FAKE_ADB, encoding="utf-8")
        binary = tmp_path / "fake-adb.cmd"
        binary.write_text(
            f'@echo off\r\n"{sys.executable}" "{script}" %*\r\n', encoding="utf-8"
        )
    else:
        binary = tmp_path / "fake-adb"
        binary.write_text(FAKE_ADB, encoding="utf-8")
        binary.chmod(binary.stat().st_mode | stat.S_IEXEC | stat.S_IXGRP | stat.S_IXOTH)
    fixture_path = tmp_path / "fixture.json"
    log_path = tmp_path / "calls.jsonl"

    def build(**overrides: object) -> dict:
        payload = {
            "devices": (
                "List of devices attached\n"
                f"{SERIAL_A}           device model:FixtureA device:fixture_a transport_id:1\n"
                f"{SERIAL_B}           device model:FixtureB device:fixture_b transport_id:2\n"
            ),
            "png_hex": PNG_1PX.hex(),
            "ui_xml": UI_XML,
            "shell_stdout": "FixtureA\n",
            "shell_exit": 0,
            "log": str(log_path),
            **overrides,
        }
        fixture_path.write_text(json.dumps(payload), encoding="utf-8")
        return {"binary": str(binary), "fixture": str(fixture_path), "log": log_path}

    def calls() -> list[list[str]]:
        if not log_path.exists():
            return []
        return [
            json.loads(line)
            for line in log_path.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]

    build.calls = calls  # type: ignore[attr-defined]
    return build


def server_env(rig: dict, **extra: str) -> dict:
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": os.environ.get("HOME", "/root"),
        "PYTHONPATH": str(Path(__file__).resolve().parents[2] / "src"),
        "FAKE_ADB_FIXTURE": rig["fixture"],
        ENV_ADB_BIN: rig["binary"],
    }
    for key in ("SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP"):
        if key in os.environ:
            env[key] = os.environ[key]
    env.update(extra)
    return env


async def _session(rig: dict, **env_extra: str):
    """Launch the server and yield a connected session plus its tool list."""
    params = StdioServerParameters(
        command=sys.executable,
        args=["-m", "swarm.core.adb_mcp_server"],
        env=server_env(rig, **env_extra),
    )
    return params


class Session:
    def __init__(self, session: ClientSession) -> None:
        self._session = session

    async def tools(self):
        listed = await self._session.list_tools()
        return {tool.name: tool for tool in listed.tools}

    async def call(self, name: str, arguments: dict | None = None):
        return await self._session.call_tool(name, arguments or {})


async def drive(rig: dict, body, **env_extra: str):
    params = await _session(rig, **env_extra)
    async with stdio_client(params) as (read, write), ClientSession(read, write) as session:
        await session.initialize()
        return await body(Session(session))


def run(coro):
    if sys.platform == "win32":
        return asyncio.run(coro, loop_factory=asyncio.ProactorEventLoop)
    return asyncio.run(coro)


# --------------------------------------------------------------------------
# It is a real MCP server
# --------------------------------------------------------------------------


def test_handshake_and_tool_list_over_stdio(adb_rig):
    rig = adb_rig()

    tools = run(drive(rig, lambda s: s.tools()))

    assert SERVER_NAME
    assert "list_devices" in tools
    assert {"screencap", "ui_dump", "input_tap", "input_text", "input_keyevent"} <= set(tools)


def test_mutating_tools_are_absent_over_the_wire(adb_rig):
    rig = adb_rig()

    tools = run(drive(rig, lambda s: s.tools()))

    assert not [name for name in tools if name in {"app_install", "app_uninstall", "device_reboot"}]


def test_mutating_tools_appear_only_with_the_opt_in(adb_rig):
    rig = adb_rig()

    tools = run(
        drive(rig, lambda s: s.tools(), **{ENV_ADB_ALLOW_MUTATE: "1"})
    )

    assert {"app_install", "app_uninstall", "device_reboot"} <= set(tools)


def test_every_tool_declares_a_description_and_an_object_schema(adb_rig):
    rig = adb_rig()

    tools = run(drive(rig, lambda s: s.tools()))

    for name, tool in tools.items():
        assert tool.description, f"{name} has no description for the agent to read"
        assert tool.inputSchema["type"] == "object", f"{name} is not an object schema"
        assert tool.inputSchema["additionalProperties"] is False


# --------------------------------------------------------------------------
# The tools work end to end, against a fake binary on PATH
# --------------------------------------------------------------------------


def test_list_devices_returns_serial_and_model(adb_rig):
    rig = adb_rig()

    result = run(drive(rig, lambda s: s.call("list_devices")))

    text = _text(result)
    assert SERIAL_A in text
    assert SERIAL_B in text
    assert "FixtureA" in text
    assert not result.isError


def test_screencap_returns_an_image_content_block(adb_rig):
    rig = adb_rig()

    result = run(drive(rig, lambda s: s.call("screencap", {"serial": SERIAL_A})))

    images = [block for block in result.content if block.type == "image"]
    assert len(images) == 1
    assert images[0].mimeType == "image/png"
    assert base64.b64decode(images[0].data) == PNG_1PX


def test_screencap_reports_the_resolved_device(adb_rig):
    rig = adb_rig()

    result = run(
        drive(rig, lambda s: s.call("screencap", {"serial": SERIAL_B}), **{ENV_ADB_SERIAL: SERIAL_A})
    )

    text = _text(result)
    assert SERIAL_B in text
    assert "argument" in text
    # The explicitly named device is the one that ran, even though a different
    # one is the configured default.
    assert any(call == ["-s", SERIAL_B, "exec-out", "screencap", "-p"] for call in adb_rig.calls())
    assert not any(call[:3] == ["-s", SERIAL_A, "exec-out"] for call in adb_rig.calls())


def test_two_devices_and_no_serial_is_refused_over_the_wire(adb_rig):
    rig = adb_rig()

    result = run(drive(rig, lambda s: s.call("screencap")))

    assert result.isError
    text = _text(result)
    assert "ADB_SERIAL_UNRESOLVED" in text
    assert SERIAL_A in text and SERIAL_B in text
    # Nothing was screenshotted on a device nobody named.
    assert not any("screencap" in call for call in adb_rig.calls())


def test_a_configured_default_makes_the_call_unambiguous(adb_rig):
    rig = adb_rig()

    result = run(
        drive(rig, lambda s: s.call("screencap"), **{ENV_ADB_SERIAL: SERIAL_B})
    )

    assert not result.isError
    assert "configured-default" in _text(result)
    assert any(SERIAL_B in call for call in adb_rig.calls())


def test_a_refused_shell_command_never_reaches_the_device(adb_rig):
    rig = adb_rig()

    result = run(
        drive(rig, lambda s: s.call("shell", {"command": "rm -rf /sdcard", "serial": SERIAL_A}))
    )

    assert result.isError
    assert "ADB_COMMAND_DENIED" in _text(result)
    assert not any("shell" in call for call in adb_rig.calls())


def test_an_allowed_shell_command_runs_on_the_named_device(adb_rig):
    rig = adb_rig()

    result = run(
        drive(rig, lambda s: s.call("shell", {"command": "getprop ro.product.model", "serial": SERIAL_A}))
    )

    assert not result.isError
    assert "FixtureA" in _text(result)
    assert ["-s", SERIAL_A, "shell", "getprop", "ro.product.model"] in adb_rig.calls()


def test_input_tap_sends_a_long_press_by_default(adb_rig):
    rig = adb_rig()

    run(drive(rig, lambda s: s.call("input_tap", {"x": 180, "y": 630, "serial": SERIAL_A})))

    assert [
        "-s",
        SERIAL_A,
        "shell",
        "input",
        "swipe",
        "180",
        "630",
        "180",
        "630",
        "1200",
    ] in adb_rig.calls()


def test_input_text_spaces_are_transported(adb_rig):
    rig = adb_rig()

    run(drive(rig, lambda s: s.call("input_text", {"text": "hello world", "serial": SERIAL_A})))

    assert ["-s", SERIAL_A, "shell", "input", "text", "hello%sworld"] in adb_rig.calls()


def test_ui_dump_returns_a_tappable_node(adb_rig):
    rig = adb_rig()

    result = run(drive(rig, lambda s: s.call("ui_dump", {"serial": SERIAL_A})))

    assert not result.isError
    payload = json.loads(_json_from(_text(result)))
    assert payload["nodes"][0]["center"] == [180, 630]
    assert payload["nodes"][0]["text"] == "Sign in"


def test_app_launch_sends_the_fixed_shape(adb_rig):
    rig = adb_rig()

    run(drive(rig, lambda s: s.call("app_launch", {"package": "com.android.chrome", "serial": SERIAL_A})))

    assert [
        "-s",
        SERIAL_A,
        "shell",
        "monkey",
        "-p",
        "com.android.chrome",
        "-c",
        "android.intent.category.LAUNCHER",
        "1",
    ] in adb_rig.calls()


def test_an_unknown_argument_is_refused(adb_rig):
    rig = adb_rig()

    result = run(
        drive(rig, lambda s: s.call("input_tap", {"x": 1, "y": 1, "root": True, "serial": SERIAL_A}))
    )

    assert result.isError


def test_the_module_is_runnable_as_a_script(adb_rig):
    """``python -m`` is the documented launch; assert it is a real entry point
    rather than a module that only imports."""
    rig = adb_rig()
    import subprocess

    proc = subprocess.run(
        [sys.executable, "-m", "swarm.core.adb_mcp_server"],
        capture_output=True,
        text=True,
        timeout=30,
        input="",
        env=server_env(rig),
        cwd=str(Path(__file__).resolve().parents[2]),
        check=False,
    )

    # EOF on stdin is an immediate, clean shutdown; a crash would not be.
    assert proc.returncode == 0, proc.stderr[-2000:]


# --------------------------------------------------------------------------
# Helpers on the dispatch seam (the same path the MCP handler calls)
# --------------------------------------------------------------------------


def _text(result) -> str:
    return "\n".join(block.text for block in result.content if block.type == "text")


def _json_from(text: str) -> str:
    """Extract the trailing JSON object a tool result renders after its prose.

    :meth:`ToolResult.text` writes human lines first and ``json.dumps`` second,
    so the payload starts at the first line that is exactly ``{`` and ends at
    the matching brace. Scanning rather than regexping, because node text can
    itself contain braces.
    """
    start = text.index("\n{\n") + 1
    depth = 0
    in_string = False
    escaped = False
    for index in range(start, len(text)):
        char = text[index]
        if in_string:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
            continue
        if char == '"':
            in_string = True
        elif char in "{[":
            depth += 1
        elif char in "}]":
            depth -= 1
            if depth == 0:
                return text[start : index + 1]
    raise AssertionError("no JSON object in the response text")


class TestDispatch:
    def _device(self, **env: str):
        from swarm.core.adb_device import AdbDevice, AdbInvocation

        class Runner:
            def __init__(self) -> None:
                self.calls: list[tuple[str, ...]] = []
                self.timeouts: list[float] = []

            def run(self, argv, *, timeout: float):
                self.calls.append(tuple(argv))
                self.timeouts.append(timeout)
                joined = list(argv)
                if "screencap" in joined:
                    return AdbInvocation(tuple(argv), 0, PNG_1PX, "")
                return AdbInvocation(tuple(argv), 0, b"List of devices attached\n", "")

        runner = Runner()
        return AdbDevice(env=env, runner=runner), runner

    def test_dispatch_rejects_an_unknown_tool(self):
        device, _ = self._device()
        with pytest.raises(Exception) as excinfo:
            dispatch(device, "root", {})
        assert "no such tool" in str(excinfo.value)

    def test_dispatch_rejects_a_missing_required_argument(self):
        device, _ = self._device()
        with pytest.raises(Exception) as excinfo:
            dispatch(device, "input_tap", {"x": 1})
        assert "missing required argument" in str(excinfo.value)

    def test_dispatch_rejects_an_unexpected_argument(self):
        device, _ = self._device()
        with pytest.raises(Exception) as excinfo:
            dispatch(device, "list_devices", {"verbose": True})
        assert "unexpected argument" in str(excinfo.value)

    def test_the_catalogue_is_the_same_set_the_wire_exposes(self):
        device, _ = self._device()
        names = {spec.name for spec in tool_specs(device)}
        assert names == {
            "list_devices",
            "screencap",
            "ui_dump",
            "display_info",
            "input_tap",
            "input_text",
            "input_keyevent",
            "app_launch",
            "shell",
        }
