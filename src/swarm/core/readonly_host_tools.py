"""One bounded, operator-only native read tool; never an arbitrary shell.

The Chatbot factory attaches it only under its existing terminal permission.
The SDK still validates ownership and exact command policy at invocation, so
a preview account or an untrusted tool argument cannot obtain host identity.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import subprocess
from pathlib import Path

from agents.tool import FunctionTool
from channels.db import database_sync_to_async


def _authorized(identity):
    from django.db.models import Q
    from swarm.models import ChatConversation

    if not identity or not re.fullmatch(r"u[1-9][0-9]*", identity[0]):
        return False
    return (
        ChatConversation.objects.filter(
            pk=identity[2],
            student_id=int(identity[0][1:]),
            student__is_active=True,
            agent_id=identity[1],
            room__isnull=True,
            trashed_at__isnull=True,
            purged_at__isnull=True,
        )
        .filter(Q(student__is_staff=True) | Q(student__is_superuser=True))
        .exists()
    )


def _hostname_path():
    if os.name == "nt":
        root = Path(os.environ.get("SystemRoot", r"C:\Windows"))
        candidate = root / "System32" / "hostname.exe"
        return (
            str(candidate) if candidate.is_absolute() and candidate.is_file() else None
        )
    # No PATH, shell, model-provided executable or command line.
    return next(
        (
            path
            for path in ("/usr/bin/hostname", "/bin/hostname")
            if Path(path).is_file()
        ),
        None,
    )


async def _invoke(_ctx, args):
    from swarm.core.coordination import active_direct_identity
    from swarm.core import command_allowlist

    if json.loads(args) != {}:
        raise ValueError("read_host_name accepts no arguments.")
    identity = active_direct_identity()
    if not await database_sync_to_async(_authorized)(identity):
        raise PermissionError(
            "Host identity requires an authenticated owner-operator conversation."
        )
    for verdict in (
        command_allowlist.evaluate_tool_name("read_host_name", agent_id=identity[1]),
        command_allowlist.evaluate_command(
            "hostname", agent_id=identity[1], tool_name="read_host_name"
        ),
    ):
        if verdict.outcome != command_allowlist.OUTCOME_ALLOW:
            raise PermissionError(
                "Hostname command is not explicitly permitted by the active command policy."
            )
    path = _hostname_path()
    if path is None:
        raise RuntimeError("Native hostname executable is unavailable.")
    env = {"LANG": "C", "LC_ALL": "C"}
    if os.name == "nt":
        # The Windows loader needs SystemRoot; never pass unrelated credentials.
        env = {"SystemRoot": str(Path(path).parent.parent)}
    child = await asyncio.create_subprocess_exec(
        path, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, env=env
    )
    try:
        stdout, stderr = await asyncio.wait_for(child.communicate(), timeout=3)
    except (TimeoutError, asyncio.CancelledError):
        if child.returncode is None:
            child.kill()
        await child.wait()
        raise
    return subprocess.CompletedProcess(
        [path],
        child.returncode,
        stdout.decode("utf-8", "replace"),
        stderr.decode("utf-8", "replace"),
    )


def read_host_name_tool():
    tool = FunctionTool(
        name="read_host_name",
        description="Read the local host name using the fixed native hostname command (owner-operator and terminal permission required). No arguments. Read-only; supports a background receipt.",
        params_json_schema={
            "type": "object",
            "properties": {},
            "additionalProperties": False,
        },
        on_invoke_tool=_invoke,
    )
    # Explicit per-tool registry metadata, not a heuristic by tool name.
    tool.backgroundable = True
    tool.background_decision_opt_in = (
        False  # bounded command is shorter than the optional timer
    )
    return tool
