"""API host tools: bind SDK callables only to explicit owner/seat grants.

The legacy API blueprint's terminal flag defaults on, so that flag alone is
not an authority to activate formerly malformed raw host functions.
"""
from __future__ import annotations

import asyncio
import copy
import json
import logging
import shlex
import shutil
from pathlib import Path
from typing import Any

from swarm.core import command_allowlist

audit_logger = logging.getLogger("swarm.filesystem.audit")

DENIED = "DENIED: this host operation is not explicitly permitted for this owner and seat."
_FIXED_PATH = "/usr/bin:/bin"
_INTERPRETERS = {"sh", "bash", "dash", "zsh", "fish", "ksh", "csh", "tcsh", "sudo", "su",
                 "env", "printenv", "perl", "ruby", "node", "php", "busybox", "toybox"}


def _direct_grant(blueprint: Any) -> tuple[str, str, dict] | None:
    from swarm.core.chat_store import user_key_for
    from swarm.core.sandbox.vm_registry import current_bot_context
    from swarm.middleware import is_shared_preview_user

    ctx = current_bot_context()
    if not ctx or not ctx.browser_seat or not ctx.conversation_id:
        return None
    seat = ctx.browser_seat
    # The actual transport binds the resolved API seat id independently of
    # its implementation blueprint (api_agent uses the chatbot factory).
    # Use that server-owned seat, never an alias supplied by tool arguments.
    if str(blueprint.blueprint_id) not in (seat, "chatbot"):
        return None
    user = ctx.user
    if not (getattr(user, "is_authenticated", False) and getattr(user, "is_active", False)
            and getattr(user, "is_staff", False)) or is_shared_preview_user(user):
        return None
    owner = user_key_for(user)
    if owner == "u0" or ctx.owner_key != owner:
        return None
    grant = _configured_grant(blueprint.config, seat, owner)
    return (owner, seat, grant) if grant is not None else None


def _configured_grant(config: dict, seat: str, owner: str) -> dict | None:
    # Look only in server agent configuration for the exact browser seat.
    for section in ("agents", "api_agents"):
        seats = config.get(section)
        if not isinstance(seats, dict):
            continue
        entry = seats.get(seat)
        if isinstance(entry, dict) and "host_tools" in entry:
            grant = entry["host_tools"]
            if isinstance(grant, dict) and grant.get("owner_key") == owner:
                return grant
            return None
    return None


def _exact_argv(command: str, policy: command_allowlist.CommandPolicy) -> list[str] | None:
    try:
        argv = shlex.split(command)
    except ValueError:
        return None
    if not argv or not policy.active or any(c in command for c in (";", "|", "&", "<", ">", "`", "$", "\n", "\r")):
        return None
    verdict = command_allowlist.evaluate_command(command, policy=policy, tool_name="execute_shell_command_tool")
    if verdict.outcome != command_allowlist.OUTCOME_ALLOW:
        return None
    # The existing policy supports prefixes/wildcards; this raw host executor
    # is deliberately stricter. It executes only a literal full argv grant.
    for rule in policy.allow:
        if any(char in rule for char in ("*", "?", "[", "]")):
            continue
        try:
            if shlex.split(rule) == argv:
                break
        except ValueError:
            continue
    else:
        return None
    name = argv[0]
    if "/" in name or name in _INTERPRETERS or name.startswith("python"):
        return None
    executable = shutil.which(name, path=_FIXED_PATH)
    if not executable:
        return None
    return [executable, *argv[1:]]


class _CommandOutputLimit(RuntimeError):
    pass


async def _bounded_pipe(reader, limit: int) -> bytes:
    collected = bytearray()
    while chunk := await reader.read(min(8192, limit - len(collected) + 1)):
        if len(collected) + len(chunk) > limit:
            raise _CommandOutputLimit
        collected.extend(chunk)
    return bytes(collected)


async def _run_granted_command(argv: list[str]) -> str:
    from swarm.core import proc

    try:
        child = await proc.create_subprocess_exec(
            *argv, cwd="/", env={"PATH": _FIXED_PATH, "LANG": "C"},
            stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE, limit=8192, **proc.spawn_kwargs(),
        )
    except (OSError, ValueError):
        return "ERROR: the permitted command could not start."
    readers = [
        asyncio.create_task(_bounded_pipe(reader, 65536))
        for reader in (child.stdout, child.stderr)
    ]
    try:
        async with asyncio.timeout(10):
            stdout, stderr = await asyncio.gather(*readers)
            code = await child.wait()
    except (_CommandOutputLimit, TimeoutError, OSError, ValueError, asyncio.CancelledError) as exc:
        # The child was launched with its own process group. Its pid names the
        # group even if it exited before a descendant closed an inherited pipe.
        try:
            await asyncio.to_thread(proc.signal_group, child.pid, proc.termination_signals()[-1])
        except proc.PROCESS_GROUP_ERRORS:
            pass
        finally:
            for reader in readers:
                reader.cancel()
            await asyncio.gather(*readers, return_exceptions=True)
            try:
                await asyncio.wait_for(child.wait(), timeout=1)
            except TimeoutError:
                pass
        if isinstance(exc, asyncio.CancelledError):
            raise
        if isinstance(exc, _CommandOutputLimit):
            return "ERROR: the permitted command exceeded its output limit."
        if isinstance(exc, TimeoutError):
            return "ERROR: the permitted command timed out."
        return "ERROR: the permitted command did not complete."
    return f"Exit Code: {code}\n{stdout.decode('utf-8', errors='replace')}{stderr.decode('utf-8', errors='replace')}"


def scoped_host_tools(blueprint: Any) -> list[Any]:
    from agents import function_tool
    from channels.db import database_sync_to_async
    from swarm.core.coordination import active_direct_identity
    from swarm.core.readonly_host_tools import _authorized
    from swarm.core.filesystem_toolset import FilesystemError, FilesystemToolset
    from swarm.core.scoped_text_edit import TextEditConflict, edit_file_limit, inspect_edit, replace_text

    found = _direct_grant(blueprint)
    if not blueprint.enable_terminal_commands or found is None:
        return []
    from swarm.core.sandbox.vm_registry import current_bot_context
    owner, seat, grant = found
    grant = copy.deepcopy(grant)
    origin = current_bot_context()
    identity = (owner, seat, origin.conversation_id)
    if active_direct_identity() != identity:
        return []
    policy = command_allowlist.load_policy(seat)
    if not policy.active:
        return []

    def live_identity() -> bool:
        return current_bot_context() is origin and active_direct_identity() == identity

    def still_authorized() -> command_allowlist.CommandPolicy | None:
        from swarm.core.llm_task_routing import load_swarm_config

        if (
            not live_identity()
            or not blueprint.enable_terminal_commands
            or _direct_grant(blueprint) != (owner, seat, grant)
            or not _authorized(identity)
            or _configured_grant(load_swarm_config(), seat, owner) != grant
            or not live_identity()
        ):
            return None
        active = command_allowlist.load_policy(seat)
        return active if active.active else None

    def allows_tool(name: str, active: command_allowlist.CommandPolicy) -> bool:
        return command_allowlist.evaluate_tool_name(name, policy=active).outcome == command_allowlist.OUTCOME_ALLOW

    file_config = grant.get("filesystem")
    fs = None
    if isinstance(file_config, dict) and file_config.get("permission") in ("readonly", "readwrite"):
        roots = file_config.get("allowed_paths")
        if isinstance(roots, list) and roots and all(isinstance(p, str) and Path(p).is_absolute() for p in roots):
            fs = FilesystemToolset.from_config({"filesystem": file_config})

    @database_sync_to_async
    def filesystem_call(name: str, path: str, content: str = "") -> str:
        # Check inside the worker. A tool can wait in the executor while its
        # original turn retires or configuration changes.
        active = still_authorized()
        if active is None or not allows_tool(name, active) or fs is None or not live_identity():
            return DENIED
        try:
            if name == "read_file_tool":
                return fs.read(path)
            if name == "list_files_tool":
                return "\n".join(entry["name"] for entry in fs.list(path))
            fs.write(path, content)
            return "OK: file written"
        except (FilesystemError, OSError, ValueError):
            return DENIED

    async def read_file_tool(file_path: str) -> str:
        """Read a UTF-8 file from the explicitly granted workspace."""
        return await filesystem_call("read_file_tool", file_path)

    async def list_files_tool(directory: str) -> str:
        """List entries in the explicitly granted workspace."""
        return await filesystem_call("list_files_tool", directory)

    async def write_file_tool(file_path: str, content: str) -> str:
        """Write UTF-8 text only inside the explicitly granted writable workspace."""
        return await filesystem_call("write_file_tool", file_path, content)

    # The structured editor is separately opt-in: a generic wildcard policy
    # never grants these new operations. A configured whole-file cap is an
    # admin processing limit, not an expansion of the filesystem root.
    edit_cap = edit_file_limit(fs, file_config.get("max_edit_file_bytes")) if fs is not None else 0

    def exact_edit_allowed(name: str, active: command_allowlist.CommandPolicy) -> bool:
        return (
            fs is not None and fs.permission == "readwrite" and edit_cap > 0
            and name in active.allow and allows_tool(name, active)
            and live_identity()
        )

    @database_sync_to_async
    def inspect_scoped_edit(file_path: str, old_text: str) -> str:
        active = still_authorized()
        if active is None or not exact_edit_allowed("inspect_file_for_edit_tool", active):
            return DENIED
        try:
            result = inspect_edit(fs, file_path, old_text, cap=edit_cap)
            current = still_authorized()
            if current is None or not exact_edit_allowed("inspect_file_for_edit_tool", current):
                return DENIED
            audit_logger.info(
                "op=scoped_inspect_edit owner=%r seat=%r conversation=%r sha256=%s matches=%s",
                owner, seat, origin.conversation_id, result["sha256"], result["matches"],
            )
            return json.dumps(result)
        except TextEditConflict as exc:
            return f"ERROR: {exc}"
        except (FilesystemError, OSError, ValueError):
            return DENIED

    @database_sync_to_async
    def replace_scoped_edit(file_path: str, expected_sha256: str, old_text: str, new_text: str) -> str:
        active = still_authorized()
        if active is None or not exact_edit_allowed("replace_file_text_tool", active):
            return DENIED
        try:
            def authorized_to_commit() -> bool:
                current = still_authorized()
                return current is not None and exact_edit_allowed("replace_file_text_tool", current)

            result = replace_text(
                fs, file_path, expected_sha256, old_text, new_text,
                cap=edit_cap, authorize=authorized_to_commit,
            )
            audit_logger.info(
                "op=scoped_replace_text owner=%r seat=%r conversation=%r old_sha256=%s sha256=%s durable=%s",
                owner, seat, origin.conversation_id, result["old_sha256"], result["sha256"], result["durable"],
            )
            return json.dumps(result)
        except TextEditConflict as exc:
            return f"ERROR: {exc}"
        except (FilesystemError, OSError, ValueError):
            return DENIED


    async def inspect_file_for_edit_tool(file_path: str, old_text: str) -> str:
        """Check the unique exact old text and full file SHA256 before a scoped edit."""
        return await inspect_scoped_edit(file_path, old_text)

    async def replace_file_text_tool(file_path: str, expected_sha256: str, old_text: str, new_text: str) -> str:
        """Replace one unique exact text occurrence in a scoped file with its verified SHA256."""
        return await replace_scoped_edit(file_path, expected_sha256, old_text, new_text)

    async def execute_shell_command_tool(command: str) -> str:
        """Execute only a literal complete command in the seat's allowlist; no shell."""
        active = await database_sync_to_async(still_authorized)()
        argv = _exact_argv(command, active) if active is not None and grant.get("shell") is True else None
        if argv is None or not live_identity():
            return DENIED
        return await _run_granted_command(argv)

    tools = []
    if fs is not None:
        for fn in (read_file_tool, list_files_tool, write_file_tool):
            if fn is write_file_tool and fs.permission != "readwrite":
                continue
            if allows_tool(fn.__name__, policy):
                tools.append(function_tool(fn))
    for fn in (inspect_file_for_edit_tool, replace_file_text_tool):
        if exact_edit_allowed(fn.__name__, policy):
            tools.append(function_tool(fn))
    if grant.get("shell") is True and any(_exact_argv(rule, policy) is not None for rule in policy.allow):
        tools.append(function_tool(execute_shell_command_tool))
    return tools
