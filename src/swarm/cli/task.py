"""``os-cli task`` — one explicit one-shot command for "ask this seat one thing".

Why this exists
---------------
The tasking surfaces were split across four commands with four mental models
(``os launch`` for a blueprint, ``os moa`` for a panel, ``os chat`` for the
interactive TUI, ``os remotes operate`` for a remote), and nothing in ``--help``
said which one drives a **local CLI agent**. A cron job wants exactly one thing:
"run this prompt through this seat and give me the answer, or give me a named
refusal." This command is that one verb, over the owners that already exist.

It adds no new execution path
-----------------------------
Every seat kind runs through the owner it already had:

===============  ==================================================================
seat kind        route taken
===============  ==================================================================
CLI (``--target-type cli``)       ``POST /v1/chat/completions`` with the recipe
                                  ``agent_kind.resolve_chat_blueprint_id`` returns and
                                  ``params.cli`` naming the harness — the same request
                                  the WebUI and curl make.
blueprint                          the same endpoint with ``model`` = the blueprint id.
``--durable``                      ``POST /v1/chat/jobs/`` through the existing
                                  ``create_chat_job`` binding, and its receipt through the
                                  existing ``chat-jobs`` reader.
remote                            **refused**, by name. A remote harness owns its own
                                  execution; ``swarm.core.remotes.operate`` is the owner
                                  and ``os remotes operate`` remains the verb for it. A
                                  one-shot command that pretended otherwise would be a
                                  second, thinner remote protocol.
===============  ==================================================================

Acceptance is never a completion
--------------------------------
interface-parity §3: *"Successful submission returns a receipt and reports
acceptance. ``--wait`` returns success only on successful terminal
completion."* So this command has one hard rule:

* without ``--durable``, the response **is** the completion, and the answer is
  printed;
* with ``--durable`` and no ``--wait``, the output is a **receipt** — ``job_id``,
  ``status``, ``completed: false`` and **no** ``message`` key at all. A caller
  reading ``data["message"]`` gets a ``KeyError``, which is the correct outcome:
  the work has not produced an answer yet;
* with ``--durable --wait``, the receipt is polled to a terminal state and only
  ``completed`` produces a ``message`` and exit 0. ``failed``/``cancelled``/
  ``interrupted`` exit :data:`~swarm.cli.llm_profiles.EXIT_NOT_SUCCEEDED`.

The same rule guards the non-durable path against a *server*-side acceptance:
``/v1/chat/completions`` can answer ``202`` with ``choices: []`` and a
``poll_url`` if it is ever asked for ``background``. This command never asks for
it, but it still checks, because an empty ``choices`` list must never be printed
as an answer with exit 0.

Automation
----------
``--no-input`` runs with closed stdin and refuses to read a prompt from it.
``--json`` prints exactly one JSON document on stdout with no escape codes,
spinners or log lines; diagnostics go to stderr. Exit classes are the published
:data:`~swarm.cli.llm_profiles.EXIT_CLASSES` table, not a second set (see
``A-121``).

Write gating
------------
``os moa`` never lets a panel participant write, and only ``--act`` /
``--act-write`` lets a single owner write. The same rules, applied to a one-shot
task: **a task is read-only unless ``--write`` is given**, ``--workdir``
requires ``--write``, and ``--write`` against a catalog seat whose declared
``mode`` is ``readonly`` is refused. That reading of ``MODE`` is the one
``A-119`` states: it is the catalog's declared posture for the harness, and it is
what the caller asked for, not a claim that the adapter enforces it.
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path
from typing import Any

import typer

from swarm.cli.llm_profiles import (
    EXIT_CLASSES,
    EXIT_NOT_SUCCEEDED,
    EXIT_OK,
    EXIT_REJECTED,
    EXIT_UNAVAILABLE,
    EXIT_USAGE,
    _fail,
)

#: The catalog ``mode`` value that means "this harness's own invocation must not
#: modify things", so ``--write`` against it is refused. Read off the catalog
#: dataclass default vocabulary rather than invented here.
READONLY_CATALOG_MODE = "readonly"

_HELP_EPILOG = "\n".join(
    [
        "Target resolution (--target-type auto, the default):",
        "  cli        the id is a CLI catalog agent. model =",
        "             agent_kind.resolve_chat_blueprint_id(agent) (cli_agent for a",
        "             catalog seat), params.cli = the catalog name.",
        "  blueprint  the id is a blueprint recipe id. model = that id, verbatim.",
        "  remote     NOT SUPPORTED here, and refused by name: a remote harness owns",
        "             its own execution. Use `os remotes operate <id> <op> --prompt`.",
        "  Pass --target-type to force one and fail closed on a mismatch, so a script",
        "  cannot silently change seats because a name was reused.",
        "",
        "Session continuity:",
        "  --session / --conversation pin the canonical conversation the turn runs",
        "  in, so the answer lands in history the other surfaces read. Without one,",
        "  the server picks and session_id is reported as null rather than invented.",
        "",
        "  --native-session-id selects an exact bound CLI native ID. Use --provider",
        "  when the seat ID does not identify a provider. Requires SWARM_SESSION_FILE.",
        "  The command waits for the answer unless --durable requests a receipt.",
        "",
        "Durability (--durable):",
        "  Requires a session credential (SWARM_SESSION_FILE). A static token",
        "  authenticates as the anonymous token principal, which owns no",
        "  conversation, so /v1/chat/jobs/ refuses it (exit 3) — measured, not assumed.",
        "  Requires a conversation that already exists: the route answers 404",
        "  \"Conversation not found.\" for an id nothing has created yet, so a",
        "  durable task can continue canonical history but cannot open it. Open the",
        "  thread in the WebUI or over REST first, or use the stateless path below.",
        "  submits through /v1/chat/jobs/ and prints a RECEIPT: job_id, status and",
        "  completed:false, with NO message key. --wait polls the same receipt to a",
        "  terminal state and only completed prints an answer and exits 0;",
        "  failed/cancelled/interrupted exit "
        f"{EXIT_NOT_SUCCEEDED}. The job_id is printed either way so a bounded",
        "  client can reconnect instead of submitting the work again.",
        "",
        "Write gating:",
        "  read-only by default. --write opts this one task into a write;",
        "  --workdir (the workspace a writing seat may use) requires --write;",
        "  --write against a catalog seat whose mode is 'readonly' is refused with",
        f"  exit {EXIT_REJECTED}.",
        "",
        "Credentials (read from the environment, never from argv):",
        "  SWARM_API_BASE / --base-url   the origin to talk to",
        "  API_AUTH_TOKEN                a static token (token principal; owns no",
        "                                 conversation, so a pinned --session is",
        "                                 refused rather than silently ignored)",
        "  SWARM_SESSION_FILE            a private session file exported from a real",
        "                                 sign-in. When set it REPLACES the token.",
        "                                 docs/AUTH.md has the export:",
        "                                 scripts/export_cli_session.py",
        "",
        "Exit classes:",
        *[f"  {code}  {text}" for code, text in sorted(EXIT_CLASSES.items())],
    ]
)


def _fail_usage(message: str) -> None:
    _fail(message, EXIT_USAGE)


def read_prompt(
    prompt: str | None,
    *,
    prompt_file: str | None,
    no_input: bool,
) -> str:
    """The one prompt, from exactly one source, or a usage refusal.

    Three sources exist (flag, ``--prompt-file``, stdin) and a request assembled
    from a blend of them is a turn the operator did not write. ``--no-input``
    refuses stdin outright, which is what makes the command safe to run from cron
    with a closed stdin: a missing prompt is an error, never a hang.
    """
    supplied = [
        name
        for name, value in (("--prompt", prompt), ("--prompt-file", prompt_file))
        if value is not None
    ]
    if len(supplied) > 1:
        _fail_usage(f"give the prompt once: {supplied[0]} and {supplied[1]} both carry it.")
    if prompt_file is not None:
        if no_input:
            _fail_usage("--no-input refuses to read a prompt from stdin; --prompt-file is fine.")
        try:
            text = Path(prompt_file).read_text(encoding="utf-8")
        except OSError as exc:
            _fail_usage(f"--prompt-file {prompt_file} is not readable: {exc.strerror}.")
        return text
    if prompt is not None:
        if prompt == "":
            _fail_usage("--prompt is empty; there is nothing to ask.")
        return prompt
    if no_input:
        _fail_usage("--no-input refuses to read a prompt from stdin; pass --prompt.")
    if sys.stdin is None or sys.stdin.isatty():
        _fail_usage(
            "no prompt: pass --prompt TEXT, --prompt-file PATH, or pipe the "
            "prompt on stdin (not available with --no-input)."
        )
    text = sys.stdin.read()
    if not text.strip():
        _fail_usage("stdin was closed with no prompt on it.")
    return text


def resolve_target(agent: str, target_type: str) -> dict[str, Any]:
    """Decide which seat kind ``--agent`` names, through the existing resolvers.

    No string matching of its own: ``agent_kind.resolve_chat_blueprint_id`` is
    the one owner of "which recipe runs this seat's turn", and
    ``cli_catalog.cli_from_rail_id`` is the one owner of "is this a catalog CLI,
    and under which name". Re-deriving either here is how two commands end up
    disagreeing about which seat a name means.
    """
    from swarm.core.agent_kind import resolve_chat_blueprint_id
    from swarm.core.cli_catalog import cli_from_rail_id

    cli = cli_from_rail_id(agent)
    if cli:
        kind, model = "cli", resolve_chat_blueprint_id(agent)
    elif resolve_chat_blueprint_id(agent) == "remote_harness" or agent.strip().lower().startswith(
        "remote:"
    ):
        kind, model = "remote", "remote_harness"
    else:
        kind, model = "blueprint", resolve_chat_blueprint_id(agent)

    if target_type != "auto" and kind != target_type:
        _fail_usage(
            f"--agent {agent!r} resolves to a {kind} seat, but --target-type "
            f"{target_type} was declared. Refusing rather than running a different seat."
        )
    if kind == "remote":
        _fail_usage(
            f"--agent {agent!r} is a remote harness, which owns its own execution. "
            "A one-shot server-owned task cannot run it; use "
            f"`os remotes operate {agent} <op> --prompt ...`."
        )
    return {"agent": agent, "type": kind, "model": model, "cli": cli}


def catalog_mode(agent: str, config_path: str | None) -> str | None:
    """The catalog's declared posture for this CLI agent, or None if unknown.

    Read through the same ``CliAdapterRegistry`` ``os cli-agents`` renders, so
    ``os task --write`` cannot disagree with the table an operator read a
    moment earlier.
    """
    if not agent:
        return None
    from swarm.core.cli_adapter import CliAdapterRegistry
    from swarm.core.config_loader import find_config_file, load_config

    cfg_file = find_config_file(specific_path=config_path)
    config = load_config(cfg_file) if cfg_file else {}
    for descriptor in CliAdapterRegistry.from_config(config).discover():
        if descriptor.name == agent:
            return descriptor.mode
    return None


def build_body(
    target: dict[str, Any],
    prompt: str,
    *,
    session: str | None,
    conversation: str | None,
    cwd: str | None,
    workdir: str | None,
    write: bool,
) -> dict[str, Any]:
    """The request the endpoint already documents — no renamed fields."""
    params: dict[str, Any] = {}
    if target["type"] == "cli" and target.get("cli"):
        params["cli"] = target["cli"]
    conversation_id = conversation or session or ""
    if conversation_id:
        params["conversation_id"] = conversation_id
    if cwd:
        params["cwd"] = cwd
    if workdir:
        params["workdir"] = workdir
    if write:
        # The seat is told explicitly that this turn may write. There is no
        # server flag of that name; the write gate for `os task` is the CLI's,
        # and the workspace below is what it grants. Recorded in the register.
        params["allow_write"] = True
    return {
        "model": target["model"],
        "messages": [{"role": "user", "content": prompt}],
        "params": params,
    }


def answer_from_payload(
    payload: dict[str, Any],
    target: dict[str, Any],
    *,
    session_id: str | None,
    job_id: str | None = None,
) -> dict[str, Any]:
    """The one JSON document ``--json`` prints for a **completed** turn.

    An acceptance is not this shape. See the module docstring.
    """
    choices = payload.get("choices") or []
    message = (choices[0].get("message") if choices else None) or {}
    return {
        "target": {
            "agent": target["agent"],
            "type": target["type"],
            "model": target["model"],
            "params_cli": target.get("cli"),
        },
        "job_id": job_id,
        "session_id": session_id,
        "request_id": payload.get("id"),
        "message": message,
        "finish_reason": choices[0].get("finish_reason") if choices else None,
        "system_fingerprint": payload.get("system_fingerprint"),
        "usage": payload.get("usage"),
        "completed": True,
    }


def receipt_document(
    receipt: dict[str, Any],
    target: dict[str, Any],
    *,
    session_id: str | None,
) -> dict[str, Any]:
    """The acceptance shape — deliberately **without** a ``message`` key.

    ``message: null`` would be a trap: a caller doing
    ``payload["message"]["content"]`` would raise on the ``None`` deep inside a
    comprehension instead of failing on the missing key, and a caller doing
    ``if payload.get("message")`` would read "no answer yet" correctly but only
    by luck. Absence of the key is the honest, greppable signal, and
    ``completed: false`` says the same thing in one place.
    """
    return {
        "target": {
            "agent": target["agent"],
            "type": target["type"],
            "model": target["model"],
            "params_cli": target.get("cli"),
        },
        "job_id": receipt.get("job_id") or receipt.get("id"),
        "session_id": session_id,
        "status": receipt.get("status"),
        "completed": False,
        "poll": f"os chat-jobs show {receipt.get('job_id') or receipt.get('id')}",
        "note": (
            "Accepted, not completed. The answer arrives in this receipt's "
            "output_text once the worker finished; re-read it with the command "
            "in `poll`."
        ),
    }


def run_task(
    *,
    agent: str,
    prompt: str,
    target_type: str = "auto",
    native_session_id: str | None = None,
    expected_conversation_id: str | None = None,
    expected_binding_tag: str | None = None,
    provider: str | None = None,
    request_id: str | None = None,
    session: str | None = None,
    conversation: str | None = None,
    cwd: str | None = None,
    workdir: str | None = None,
    write: bool = False,
    durable: bool = False,
    wait: bool = False,
    wait_timeout: float = 600.0,
    config_path: str | None = None,
    base_url: str | None = None,
    token: str | None = None,
    as_json: bool = False,
) -> int:
    """Do the work. Returns an exit class; never raises for an expected refusal."""
    pinned = expected_conversation_id is not None or expected_binding_tag is not None
    if pinned and (
        not native_session_id or provider != "pi" or not expected_conversation_id or not expected_binding_tag
    ):
        _fail_usage("Pi binding checks require --provider pi, --native-session-id, "
                    "--expected-conversation-id and --expected-binding-tag together.")
    if native_session_id is not None:
        if not native_session_id.strip():
            _fail_usage("--native-session-id requires a non-empty id.")
        if session is not None or conversation is not None:
            _fail_usage("--native-session-id cannot be combined with --session or --conversation.")
        if target_type not in ("auto", "cli"):
            _fail_usage("--native-session-id requires a CLI seat.")
        if write or workdir is not None:
            _fail_usage("Explicit native tasks use the bound workspace and accept neither --write nor --workdir.")
        if wait and not durable:
            _fail_usage("--wait requires --durable. Native tasks already wait by default.")
        import math
        from uuid import UUID

        if not math.isfinite(wait_timeout) or wait_timeout < 0:
            _fail_usage("--wait-timeout must be finite and non-negative.")
        body = {"agent_id": agent, "native_session_id": native_session_id, "input": prompt}
        if pinned:
            body.update(expected_conversation_id=expected_conversation_id, expected_binding_tag=expected_binding_tag)
        if request_id is not None:
            try:
                body["request_id"] = str(UUID(request_id))
            except ValueError:
                _fail_usage("--request-id must be a UUID.")
        if provider is not None:
            body["provider"] = provider
        if cwd is not None:
            body["cwd"] = cwd
        return _run_durable(
            body, {"agent": agent, "type": "cli", "model": "cli_agent"}, session_id=None,
            wait=not durable or wait, wait_timeout=wait_timeout, base_url=base_url,
            token=token, as_json=as_json, native=True,
        )
    if provider is not None or request_id is not None:
        option = "--provider" if provider is not None else "--request-id"
        _fail_usage(f"{option} requires --native-session-id.")

    target = resolve_target(agent, target_type)
    session_id = conversation or session or None

    if workdir and not write:
        _fail_usage(
            "--workdir is a write workspace and requires --write. A read-only task "
            "uses --cwd for context."
        )
    if wait and not durable:
        _fail_usage("--wait only means something with --durable; without it the "
                    "answer is already in this command's output.")
    if write:
        if target["type"] != "cli":
            _fail_usage(
                f"--write is a local-CLI capability and --agent {agent!r} resolved to "
                f"a {target['type']} seat; nothing here grants a blueprint write."
            )
        mode = catalog_mode(target.get("cli") or agent, config_path)
        if mode == READONLY_CATALOG_MODE:
            _fail(
                f"--write refused: the CLI catalog declares {agent!r} as "
                f"mode={READONLY_CATALOG_MODE}, so this harness's own invocation must "
                "not modify things. Drop --write, or pick a seat the catalog does not "
                "declare readonly.",
                EXIT_REJECTED,
            )

    body = build_body(
        target,
        prompt,
        session=session,
        conversation=conversation,
        cwd=cwd,
        workdir=workdir,
        write=write,
    )

    if durable:
        return _run_durable(
            body,
            target,
            session_id=session_id,
            wait=wait,
            wait_timeout=wait_timeout,
            base_url=base_url,
            token=token,
            as_json=as_json,
        )
    return _run_once(
        body,
        target,
        session_id=session_id,
        base_url=base_url,
        token=token,
        as_json=as_json,
    )


def _run_once(
    body: dict[str, Any],
    target: dict[str, Any],
    *,
    session_id: str | None,
    base_url: str | None,
    token: str | None,
    as_json: bool,
) -> int:
    from swarm.tui.client import (
        SwarmApiError,
        SwarmApiStatusError,
        create_chat_completion,
    )

    try:
        payload = create_chat_completion(
            body, base_url=base_url, token=token, timeout=180.0
        )
    except SwarmApiStatusError as exc:
        _fail(str(exc), _exit_class_for_status(exc.status))
        raise
    except SwarmApiError as exc:
        _fail(str(exc), EXIT_UNAVAILABLE)
        raise

    choices = payload.get("choices") or []
    status = str(payload.get("status") or "").lower()
    if not choices or status in {"queued", "in_progress", "accepted"}:
        # The endpoint can accept a turn and answer with a handle instead of a
        # completion. This command never asks for that, but if the server ever
        # answers this way on its own, printing an empty message with exit 0
        # would be a lie, so it is refused with the handle it was given.
        _fail(
            "the server accepted the request instead of answering it: "
            f"status={status or '(unset)'!r} id={payload.get('id')!r} "
            f"poll_url={payload.get('poll_url')!r}, choices={len(choices)}. "
            "Re-read that handle; nothing has produced an answer yet.",
            EXIT_NOT_SUCCEEDED,
        )

    document = answer_from_payload(payload, target, session_id=session_id)
    if as_json:
        typer.echo(json.dumps(document, indent=2, sort_keys=True))
        return EXIT_OK
    content = document["message"].get("content")
    if isinstance(content, str):
        typer.echo(content.rstrip("\n"))
    elif content is not None:
        typer.echo(json.dumps(content, indent=2))
    typer.echo(
        f"[{target['type']} seat {target['agent']} · "
        f"{document['finish_reason'] or 'unknown'} · "
        f"session {session_id or '(server-chosen)'}]",
        err=True,
    )
    return EXIT_OK


def _run_durable(
    body: dict[str, Any],
    target: dict[str, Any],
    *,
    session_id: str | None,
    wait: bool,
    wait_timeout: float,
    base_url: str | None,
    token: str | None,
    as_json: bool,
    native: bool = False,
) -> int:
    """Submit through the existing durable binding; never a second queue."""
    import uuid

    from swarm.tui.client import (
        SwarmApiError,
        SwarmApiStatusError,
        create_chat_job,
        create_native_chat_job,
        fetch_chat_job,
    )

    submit = dict(body) if native else {
        "conversation_id": body["params"].get("conversation_id")
        or f"task-{uuid.uuid4().hex[:12]}",
        "agent_id": target["agent"],
        "model": target["model"],
        "input": body["messages"][0]["content"],
        "params": body["params"],
    }
    request_id = submit.setdefault("request_id", str(uuid.uuid4()))
    retry = (
        f"Request {request_id}. To recover an uncertain submit, repeat the identical "
        f"native task with --request-id {request_id}."
    ) if native else ""
    try:
        create = create_native_chat_job if native else create_chat_job
        receipt = create(submit, base_url=base_url, token=token, timeout=60.0)
    except SwarmApiStatusError as exc:
        if native and exc.status >= 500:
            typer.echo(retry, err=True)
        _fail(str(exc), _exit_class_for_status(exc.status))
        raise
    except (SwarmApiError, KeyboardInterrupt) as exc:
        if native:
            typer.echo(retry, err=True)
        if isinstance(exc, KeyboardInterrupt):
            raise
        _fail(str(exc), EXIT_UNAVAILABLE)
        raise

    job_id = str(receipt.get("job_id") or receipt.get("id") or "")
    if not job_id:
        if native:
            typer.echo(retry, err=True)
        _fail(
            "the server accepted the submission but returned no job id, so it cannot "
            "be re-read; treat the work as untracked rather than as answered.",
            EXIT_NOT_SUCCEEDED,
        )

    if native:
        try:
            job_id = str(uuid.UUID(job_id))
        except ValueError:
            typer.echo(retry, err=True)
            _fail("The native task receipt returned an invalid job ID.", EXIT_NOT_SUCCEEDED)
    command = "oswarm" if native else "os"
    reattach = f"Job {job_id}, request {request_id}. Re-read it with `{command} chat-jobs show {job_id}`."
    if native:
        session_id = str(receipt.get("conversation_id") or "")
        native_provider = receipt.get("native_provider")
        if (
            not session_id or receipt.get("agent_id") != target["agent"]
            or ("expected_conversation_id" in body and session_id != body["expected_conversation_id"])
            or receipt.get("kind") != "cli"
            or receipt.get("request_id") != request_id
            or not isinstance(native_provider, str) or not native_provider
            or ("provider" in body and native_provider != body["provider"])
        ):
            typer.echo(reattach, err=True)
            _fail("The server returned a mismatched native task receipt.", EXIT_NOT_SUCCEEDED)
        target = {**target, "cli": native_provider}

    if not wait:
        document = receipt_document(receipt, target, session_id=session_id)
        if native:
            document["request_id"] = request_id
            document["poll"] = f"oswarm chat-jobs show {job_id}"
        if as_json:
            typer.echo(json.dumps(document, indent=2, sort_keys=True))
        else:
            typer.echo(f"Accepted, not completed. job_id {job_id} status {receipt.get('status')}.")
            typer.echo(
                reattach,
                err=True,
            )
        return EXIT_OK

    # --wait reuses the chat-jobs reader and its own terminal-state vocabulary.
    from swarm.cli.chat_jobs import ACTIVE_STATUSES, SUCCESS_STATUS

    deadline = time.monotonic() + wait_timeout
    current = receipt
    status = str(current.get("status") or "").lower()
    legacy_remaining = wait_timeout
    while not native or status in ACTIVE_STATUSES:
        remaining = deadline - time.monotonic()
        if native and remaining <= 0:
            typer.echo(reattach, err=True)
            _fail(f"bounded --wait expired while job {job_id} was still {status}", EXIT_UNAVAILABLE)
        try:
            current = fetch_chat_job(
                job_id, base_url=base_url, token=token,
                timeout=min(30.0, remaining) if native else 30.0,
            )
        except SwarmApiStatusError as exc:
            typer.echo(reattach, err=True)
            _fail(str(exc), _exit_class_for_status(exc.status))
            raise
        except (SwarmApiError, KeyboardInterrupt) as exc:
            typer.echo(reattach, err=True)
            if isinstance(exc, KeyboardInterrupt):
                raise
            _fail(str(exc), EXIT_UNAVAILABLE)
            raise
        if native and (
            str(current.get("id") or current.get("job_id") or "") != job_id
            or current.get("conversation_id") != session_id
            or current.get("agent_id") != target["agent"]
            or current.get("kind") != "cli"
            or current.get("request_id") != request_id
            or current.get("native_provider") != target["cli"]
        ):
            typer.echo(reattach, err=True)
            _fail("The server returned a mismatched native task receipt.", EXIT_NOT_SUCCEEDED)
        status = str(current.get("status") or "").lower()
        if status not in ACTIVE_STATUSES:
            break
        if not native and legacy_remaining <= 0:
            typer.echo(reattach, err=True)
            _fail(f"bounded --wait expired while job {job_id} was still {status}", EXIT_UNAVAILABLE)
        legacy_remaining -= 1.0
        sleep_for = deadline - time.monotonic() if native else legacy_remaining
        try:
            time.sleep(min(1.0, max(sleep_for, 0.0)))
        except KeyboardInterrupt:
            typer.echo(reattach, err=True)
            raise

    if status != SUCCESS_STATUS:
        document = {
            "target": {"agent": target["agent"], "type": target["type"]},
            "job_id": job_id,
            "status": status,
            "completed": False,
            **({
                "session_id": session_id, "request_id": request_id,
                "poll": f"oswarm chat-jobs show {job_id}",
            } if native else {}),
            "error": current.get("error"),
        }
        if as_json:
            typer.echo(json.dumps(document, indent=2, sort_keys=True))
        else:
            if native:
                typer.echo(reattach, err=True)
            typer.echo(
                f"job {job_id} finished {status}, not {SUCCESS_STATUS}: "
                f"{current.get('error') or '(no reason given)'}",
                err=True,
            )
        return EXIT_NOT_SUCCEEDED

    completed = answer_from_payload(
        {
            "id": f"chatjob-{job_id}",
            "choices": [
                {
                    "message": {
                        "role": "assistant",
                        "content": str(current.get("output_text") or ""),
                    },
                    "finish_reason": SUCCESS_STATUS,
                }
            ],
            "system_fingerprint": current.get("kind"),
        },
        target,
        session_id=session_id,
        job_id=job_id,
    )
    if native:
        completed["request_id"] = request_id
    if as_json:
        typer.echo(json.dumps(completed, indent=2, sort_keys=True))
    else:
        typer.echo(str(completed["message"]["content"]).rstrip("\n"))
        typer.echo(
            f"[{target['type']} seat {target['agent']} · completed · "
            f"job {job_id} · session {session_id or '(server-chosen)'}]",
            err=True,
        )
    return EXIT_OK


def _exit_class_for_status(status: int) -> int:
    """Map an HTTP status onto the published exit table, not a second opinion."""
    from swarm.cli.llm_profiles import _exit_for_status

    return _exit_for_status(status)


def register(app: typer.Typer) -> None:
    """Attach ``os task`` to the main CLI as one command, not a command group.

    A one-shot verb has no sub-actions; making it a Typer group would force
    ``os task run --agent …`` and every recipe in the issue would be wrong.
    """

    @app.command(name="task", epilog=_HELP_EPILOG)
    def task(  # noqa: PLR0913 - a CLI command's flags are its interface
        agent: str = typer.Option(
            ..., "--agent", "-a", help="CLI agent id, or blueprint name."
        ),
        prompt: str = typer.Option(
            None, "--prompt", "-p", help="The prompt. Omit to read stdin."
        ),
        prompt_file: str = typer.Option(
            None, "--prompt-file", help="Read the prompt from this file."
        ),
        target_type: str = typer.Option(
            "auto",
            "--target-type",
            help="auto (default), cli, or blueprint. Forces the seat kind, or refuses.",
        ),
        expected_conversation_id: str = typer.Option(
            None, "--expected-conversation-id", help="Require this conversation from the selected Pi row.",
        ),
        expected_binding_tag: str = typer.Option(
            None, "--expected-binding-tag", help="Require the workspace binding from the same Pi row.",
        ),
        native_session_id: str = typer.Option(
            None, "--native-session-id",
            help="Resume this exact native ID already bound to an owned CLI conversation.",
        ),
        provider: str = typer.Option(
            None, "--provider",
            help="Exact configured CLI provider for --native-session-id (defaults to the seat's provider).",
        ),
        request_id: str = typer.Option(
            None, "--request-id",
            help="Reuse this UUID with the same native task to recover a submit safely.",
        ),
        session: str = typer.Option(
            None, "--session", help="Continue this canonical conversation."
        ),
        conversation: str = typer.Option(
            None, "--conversation", help="Alias of --session, spelled as REST spells it."
        ),
        cwd: str = typer.Option(
            None, "--cwd", help="Read-only working directory for the seat's context."
        ),
        workdir: str = typer.Option(
            None, "--workdir", help="Write workspace. Requires --write."
        ),
        write: bool = typer.Option(
            False, "--write", help="Let this one task write (the os moa --act rule)."
        ),
        durable: bool = typer.Option(
            False,
            "--durable",
            help="Submit through /v1/chat/jobs/ and print a receipt instead of an answer.",
        ),
        wait: bool = typer.Option(
            False, "--wait", help="With --durable, poll the receipt to a terminal state."
        ),
        wait_timeout: float = typer.Option(
            600.0, "--wait-timeout", help="Bound for --wait, in seconds."
        ),
        config: str = typer.Option(
            None, "--config", "-c", help="Config path, for reading a CLI seat's mode."
        ),
        base_url: str = typer.Option(
            None, "--base-url", help="Origin to talk to (default SWARM_API_BASE)."
        ),
        token: str = typer.Option(
            None, "--token", help="Static API token. Prefer the environment."
        ),
        no_input: bool = typer.Option(
            False, "--no-input", help="Never read stdin; a missing prompt is exit 2."
        ),
        as_json: bool = typer.Option(
            False, "--json", help="Emit exactly one JSON document on stdout."
        ),
    ) -> None:
        """Run one prompt through one seat and print the answer (or a refusal).

        ``os launch`` tasks a blueprint with pre/listen/post composition, ``os
        moa`` runs a read-only panel then a determination, ``os chat`` is the
        interactive TUI and ``os remotes operate`` drives a remote harness. This
        is the one unambiguous one-shot verb: one seat, one prompt, one answer.
        """
        code = run_task(
            agent=agent,
            prompt=read_prompt(prompt, prompt_file=prompt_file, no_input=no_input),
            target_type=target_type,
            native_session_id=native_session_id,
            expected_conversation_id=expected_conversation_id,
            expected_binding_tag=expected_binding_tag,
            provider=provider,
            request_id=request_id,
            session=session,
            conversation=conversation,
            cwd=cwd,
            workdir=workdir,
            write=write,
            durable=durable,
            wait=wait,
            wait_timeout=wait_timeout,
            config_path=config,
            base_url=base_url,
            token=token,
            as_json=as_json,
        )
        # The exit class is a return value so the body stays testable without a
        # process; the command boundary is the only place that turns it into a
        # status. Raising nothing here would report every terminal state as 0.
        if code:
            raise typer.Exit(code=code)

    return None
