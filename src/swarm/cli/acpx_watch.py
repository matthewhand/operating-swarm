"""Build a passive ACPX watch and select displayable assistant text."""

import os
import re
import shutil
import unicodedata
from pathlib import Path

_MAX_RECORD = 1024 * 1024
_SELECTOR = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\Z")
_COMMAND = re.compile(r"(/(?:[A-Za-z0-9_.-]+/)*[A-Za-z0-9_.-]+) acp(?: --stdio)?\Z")
_RESULTS = {"completed", "cancelled", "failed"}


class _SafeText:
    """Drop terminal controls, including sequences split over text chunks."""

    def __init__(self) -> None:
        self.state = "text"

    def feed(self, text: str) -> str:
        out = []
        for ch in text:
            n = ord(ch)
            if self.state == "text":
                if ch == "\x1b":
                    self.state = "esc"
                elif n == 0x9B:
                    self.state = "csi"
                elif n in (0x90, 0x98, 0x9D, 0x9E, 0x9F):
                    self.state = "string"
                elif ch in "\n\t" or unicodedata.category(ch) not in {"Cc", "Cf", "Cs"}:
                    out.append(ch)
            elif self.state == "esc":
                if ch == "[":
                    self.state = "csi"
                elif ch in "]PX^_":
                    self.state = "string"
                elif not 0x20 <= n <= 0x2F:
                    self.state = "text"
            elif self.state == "csi":
                if ch == "\x1b":
                    self.state = "esc"
                elif 0x40 <= n <= 0x7E:
                    self.state = "text"
            elif self.state == "string":
                if ch in "\x07\x9c":
                    self.state = "text"
                elif ch == "\x1b":
                    self.state = "string_esc"
            elif ch in "\\\x07\x9c":
                self.state = "text"
            elif ch != "\x1b":
                self.state = "string"
        return "".join(out)


def _object(value: object) -> dict:
    return value if isinstance(value, dict) else {}


def _assistant_text(event: dict, expected_session_id: str | None) -> str | None:
    msg = _object(event.get("message"))
    if (
        msg.get("jsonrpc") != "2.0"
        or msg.get("method") != "session/update"
        or "id" in msg
    ):
        return None
    params = _object(msg.get("params"))
    if (
        expected_session_id is not None
        and params.get("sessionId") != expected_session_id
    ):
        return None
    update = _object(params.get("update"))
    if update.get("sessionUpdate") != "agent_message_chunk":
        return None
    content = _object(update.get("content"))
    text = content.get("text")
    if content.get("type") == "text" and isinstance(text, str):
        return text
    return None


def watch_argv(
    cwd: Path,
    adapter: str | None,
    name: str,
    binary: Path | None = None,
    *,
    agent_command: str | None = None,
) -> list[str]:
    """Build a passive watch invocation at the selected owner cwd."""

    if not _SELECTOR.fullmatch(name):
        raise ValueError(
            "Provide a simple session name (letters, digits, dot, dash, underscore)."
        )
    if (adapter is None) == (agent_command is None):
        raise ValueError("Select exactly one of --acpx-agent or --acpx-agent-command.")
    if adapter is not None:
        if not _SELECTOR.fullmatch(adapter):
            raise ValueError("Provide a simple adapter name.")
        selector = [adapter]
    else:
        match = _COMMAND.fullmatch(agent_command or "")
        if match is None or any(part in (".", "..") for part in Path(match[1]).parts):
            raise ValueError(
                "--acpx-agent-command must be an absolute executable followed by 'acp' or 'acp --stdio'."
            )
        executable = Path(match[1])
        if not executable.is_file() or not os.access(executable, os.X_OK):
            raise ValueError("--acpx-agent-command must refer to a trusted executable.")
        selector = ["--agent", agent_command]
    if not cwd.is_absolute() or not cwd.is_dir():
        raise ValueError("Provide the existing session's absolute working directory.")
    if binary is None:
        found = shutil.which("acpx")
        if not found:
            raise ValueError(
                "ACPX is not on PATH; supply a trusted absolute --acpx-bin."
            )
        binary = Path(found).absolute()
    if (
        not binary.is_absolute()
        or not binary.is_file()
        or not os.access(binary, os.X_OK)
    ):
        raise ValueError("--acpx-bin must be an absolute path to a trusted executable.")
    return [str(binary), "--format", "json", *selector, "sessions", "watch", "-s", name]
