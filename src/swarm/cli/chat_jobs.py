"""``os-cli chat-jobs`` — durable background work as receipts and outcomes.

Why this exists
---------------
``/v1/chat/jobs/`` is server-owned work: the operator asks the service to own a
turn, the answer lands in canonical history whether or not the browser is still
there, and the receipt is where reconnecting, stopping and reading the outcome
already live. Before this command the only surfaces were the WebUI's background
panel and the raw endpoint, so a script could submit durable work but had no
non-interactive way to *observe* it — and interface-parity §2/§3 ask for exactly
that pair.

This is a thin binding over the existing endpoint: no second queue, no second
lifecycle, no local notion of "running". ``swarm.tui.client`` carries the same
identity rules as every other CLI call, and the exit classes are the table
:mod:`swarm.cli.llm_profiles` already publishes.

What it deliberately is not
---------------------------
* **Not a way to submit cheap work.** ``create`` spends a real turn on a real
  seat. Nothing here decides that is a good idea.
* **Not a substitute for the normal Send.** A live turn streams over the chat
  connection and stops with it; this path is for work that must survive the
  client.
* **Not a confirmation that work ran.** ``create`` returning **0** means the
  request was **accepted** and a receipt exists. Acceptance is not completion:
  the answer arrives in the receipt's ``output_text`` only once the worker
  finished. Only ``--wait`` (or a later ``show``) can tell you that, and only
  ``--wait`` turning the terminal state into an exit status is safe to script
  against — which is why the two are separate.
* **Not a cancel confirmation.** ``cancel`` reports that a stop was *requested*;
  ``cancel_requested: true`` in the receipt is not a stopped process.

Exit classes (interface-parity §3):

* ``0`` the command's own work succeeded;
* ``2`` usage — the command line was wrong, and no request was made;
* ``3`` auth — the server needs credentials, or rejected the ones sent;
* ``4`` rejected — the server understood and refused (including a seat that
  cannot own a durable turn);
* ``5`` unavailable — the server could not answer, or a bounded ``--wait``
  expired with the receipt still active;
* ``6`` not succeeded — under ``--wait`` the job reached a terminal state other
  than ``completed`` (failed, cancelled or interrupted).
"""

from __future__ import annotations

import json
import sys
import time
import uuid
from typing import Any

import typer

from swarm.cli.agent_settings import _read_body, _usage
from swarm.cli.llm_profiles import (
    EXIT_CLASSES,
    EXIT_NOT_SUCCEEDED,
    EXIT_OK,
    EXIT_REJECTED,
    EXIT_UNAVAILABLE,
    EXIT_USAGE,
    _exit_for_status,
    _fail,
)
from swarm.tui.client import (
    SwarmApiError,
    SwarmApiStatusError,
    active_credential,
    cancel_chat_job,
    create_chat_job,
    fetch_chat_job,
    fetch_chat_jobs,
)

app = typer.Typer(
    help="Submit durable chat work, then watch its receipt to a terminal state.",
    add_completion=False,
)

#: The statuses ``--wait`` polls past. Mirrors ``core.chat_jobs.ACTIVE`` and is
#: asserted against it by the owning test, so a rename in the service fails a
#: test rather than quietly changing what this command waits for.
ACTIVE_STATUSES = frozenset({"queued", "running"})

#: Only ``completed`` is success. A job that failed, was cancelled, or was
#: interrupted after a restart did not do the work, and a script must be able to
#: tell without parsing ``output_text``.
SUCCESS_STATUS = "completed"

_HELP_EPILOG = "\n".join(
    [
        "Credentials (read from the environment, never from argv):",
        "  SWARM_API_BASE        the origin to talk to; --base-url overrides it",
        "  API_AUTH_TOKEN        a static token (token principal; owns no conversation)",
        "  SWARM_SESSION_FILE    a private session file exported from a real sign-in.",
        "                        When set it REPLACES the token — the two are never",
        "                        sent together, because the service would answer as",
        "                        the anonymous token principal and ignore the cookie.",
        "                        Reads/writes obey Django CSRF and are bound to the",
        "                        origin recorded in the file. docs/AUTH.md has the",
        "                        export: scripts/export_cli_session.py",
        "",
        "Receipt vocabulary (the server's own, never renamed):",
        "  queued / running   accepted; the worker has not answered yet",
        "  completed          the worker answered; output_text is the answer",
        "  failed             dispatch or execution failed; error says why",
        "  cancelled          a stop was requested and the worker acknowledged it",
        "  interrupted        the worker stopped answering (restart, crash). The job",
        "                     was NOT replayed: it may already have acted outside",
        "                     this chat",
        "  kind               api or cli — the harness the server ran, and therefore",
        "                     whether a stop can reach a spawned process",
        "",
        "Exit classes:",
        *[f"  {code}  {text}" for code, text in sorted(EXIT_CLASSES.items())],
        "",
        "6 is this command's own class for the terminal states above: under --wait",
        "it means the work did not complete. Acceptance alone is 0.",
    ]
)


def _text(value: Any) -> str:
    if value is None:
        return ""
    return value if isinstance(value, str) else json.dumps(value)


#: One sentence this resource alone can add, because it alone knows why the
#: answer is what it is. ``/v1/chat/jobs/`` stores its receipt against a
#: conversation a signed-in user owns, and the static API token every other CLI
#: resource accepts authenticates as an anonymous caller — measured, not assumed:
#: the same token answers 200 on ``/v1/cli-agents/`` and 403 here. Without this
#: line the operator is told only that a credential was rejected, which is true
#: and useless; with it they are told which credential works and where it comes
#: from. It appends to the service's own sentence and never replaces it.
_TOKEN_LIMIT = (
    "Durable chat work belongs to a signed-in user's conversation, so a static "
    "API token is refused here. Run this command with a session credential for "
    "the user who owns the conversation."
)

#: The same sentence for a session that was offered and refused. Changing an API
#: token cannot fix it: the cookie is expired, revoked, or exported for another
#: origin. Appended to the service's own refusal, never substituted for it.
_SESSION_LIMIT = (
    "This command sent the browser session named by SWARM_SESSION_FILE and the "
    "service refused it: the session is expired, was signed out, or was "
    "exported for a different origin. Sign in again and re-export it (docs/"
    "AUTH.md, 'A CLI session credential'); unset SWARM_SESSION_FILE to go back "
    "to the static-token credential."
)


def _credential_limit() -> str:
    """Whichever of the two sentences matches the credential actually sent.

    Decided by asking the client's own resolver, not by inspecting the
    environment: the environment is what the operator set, and the resolver is
    what the request used. With no credential configured the token sentence is
    the right one — it is what names the way in.
    """
    return (
        _SESSION_LIMIT
        if active_credential().session is not None
        else _TOKEN_LIMIT
    )


def _call(operation, *args, **kwargs) -> dict[str, Any]:
    """Run one client call and turn its failure into a documented exit class.

    The shared helper, so this resource cannot drift into a second opinion about
    what a 403 means; the only addition is the sentence above, appended to — never
    substituted for — the service's own refusal.
    """
    try:
        return operation(*args, **kwargs)
    except SwarmApiStatusError as exc:
        message = f"{exc} {_credential_limit()}" if exc.status in (401, 403) else str(exc)
        _fail(message, _exit_for_status(exc.status))
    except SwarmApiError as exc:
        # No status: a refused connection, or an answer that was not the JSON
        # object this command needs. Either way the server did not answer.
        _fail(str(exc), EXIT_UNAVAILABLE)
    raise AssertionError("unreachable: _fail always raises")  # pragma: no cover


def _report(job: dict[str, Any], *, as_json: bool, note: str = "") -> None:
    """Print one receipt: the server's JSON in ``--json``, otherwise readable rows.

    Machine mode is exactly one JSON document on stdout and nothing else — the
    note and the rows go nowhere, so a consumer decodes the stream without
    filtering it.
    """
    if as_json:
        typer.echo(json.dumps(job, indent=2))
        return
    if note:
        typer.echo(note)
    typer.echo(f"job_id           {job.get('id') or '(none)'}")
    typer.echo(f"status           {job.get('status') or '(unknown)'}")
    typer.echo(f"kind             {job.get('kind') or '(not reported)'}")
    typer.echo(f"request_id       {job.get('request_id') or '(none)'}")
    typer.echo(f"conversation_id  {job.get('conversation_id') or '(none)'}")
    typer.echo(f"agent_id         {job.get('agent_id') or '(none)'}")
    typer.echo(f"cancel_requested {str(bool(job.get('cancel_requested'))).lower()}")
    answer = _text(job.get("output_text"))
    if answer:
        typer.echo("answer:")
        typer.echo(answer)
    error = _text(job.get("error"))
    if error:
        typer.echo("error:")
        typer.echo(error)


def _wait_for(job: dict[str, Any], *, timeout: float, base_url: str | None, poll: float = 2.0) -> dict[str, Any]:
    """Poll the receipt until it is terminal or the bound expires.

    Bounded and reattachable on purpose: on expiry the **last receipt** is
    returned so the caller still holds the job id and can reattach with
    ``chat-jobs show`` instead of submitting the work again. Re-submitting
    without the same ``request_id`` is a second turn, not a retry.
    """
    deadline = time.monotonic() + max(0.0, timeout)
    latest = job
    while _text(latest.get("status")) in ACTIVE_STATUSES:
        if time.monotonic() >= deadline:
            return latest
        time.sleep(poll)
        latest = fetch_chat_job(_text(latest.get("id")), base_url=base_url)
    return latest


def _exit_for_receipt(job: dict[str, Any], *, waited: bool) -> None:
    """Exit 0, or the class that describes what the receipt actually says.

    A job that is still active when the bound expires is *unavailable*, not
    failed: the server answered every question asked, and the answer was "not
    yet". The job id is quoted so the operator reattaches rather than re-sends.
    """
    if not waited:
        return
    status = _text(job.get("status"))
    if status == SUCCESS_STATUS:
        return
    if status in ACTIVE_STATUSES:
        _fail(
            f"the job is still {status} after the bounded wait; reattach with "
            f"`chat-jobs show {job.get('id')}` instead of submitting it again",
            EXIT_UNAVAILABLE,
        )
    _fail(f"job {job.get('id')} finished {status}", EXIT_NOT_SUCCEEDED)


def _params_option(raw: str | None, *, no_input: bool) -> dict[str, Any]:
    """``--params``: a JSON object, ``@file``, ``-`` for stdin, or nothing.

    ``--params ''`` is the documented way to say "no routing overrides", because
    an empty string and an absent flag must not be different requests.
    """
    if raw is None:
        return {}
    if not raw.strip():
        return {}
    if raw == "-":
        if no_input:
            _usage("--params - reads stdin, which --no-input forbids.")
        raw = sys.stdin.read()
    elif raw.startswith("@"):
        path = raw[1:]
        try:
            with open(path, encoding="utf-8") as handle:
                raw = handle.read()
        except OSError as exc:
            _usage(f"--params @{path} is not a readable file ({exc.__class__.__name__}).")
    try:
        parsed = json.loads(raw)
    except ValueError as exc:
        _usage(f"--params is not valid JSON ({exc.__class__.__name__}).")
    if not isinstance(parsed, dict):
        _usage("--params must be a JSON **object**; an array or a string is not a request body.")
    return parsed


def _submit_body(
    *,
    conversation_id: str,
    agent_id: str,
    model: str,
    text: str | None,
    file_source: str | None,
    request_id: str | None,
    params: dict[str, Any],
    no_input: bool,
) -> dict[str, Any]:
    """Assemble the request body, or a usage error.

    Either the four flags or ``--file`` carries it, never a half-and-half blend:
    a body assembled from some flags and some file would be a request the
    operator did not write, and the service would fingerprint and store *that*.
    """
    if file_source:
        if any([conversation_id, agent_id, model, text]):
            _usage(
                "--file carries the whole request; do not also pass "
                "--conversation-id/--agent-id/--model/--input."
            )
        if params:
            _usage("--params cannot be combined with --file; put params in the file.")
        body = _read_body(file_source, no_input=no_input)
        missing = [
            key for key in ("conversation_id", "agent_id", "model", "input")
            if not _text(body.get(key)).strip()
        ]
        if missing:
            _usage(f"--file is missing required key(s): {', '.join(missing)}.")
    else:
        missing = [
            name for name, value in (
                ("--conversation-id", conversation_id),
                ("--agent-id", agent_id),
                ("--model", model),
                ("--input", text),
            )
            if not (value or "").strip()
        ]
        if missing:
            _usage(f"a durable request needs {', '.join(missing)} (or --file).")
        body = {
            "conversation_id": conversation_id,
            "agent_id": agent_id,
            "model": model,
            "input": text,
        }
    body.setdefault("params", params)
    # Precedence: the flag, then whatever the file carried, then a generated id.
    # A caller's own ``request_id`` is never replaced — that id is what makes a
    # retry a re-read instead of a second turn, so overwriting it would silently
    # turn an idempotent resubmission into duplicate work.
    if request_id:
        body["request_id"] = request_id
    elif not str(body.get("request_id") or "").strip():
        # Generated here and printed back with the receipt: without it, a retry
        # after a lost receipt is a second turn rather than a re-read.
        body["request_id"] = str(uuid.uuid4())
    return body


@app.command("create", epilog=_HELP_EPILOG)
def create_job(
    conversation_id: str = typer.Option("", "--conversation-id", help="The conversation this turn belongs to."),
    agent_id: str = typer.Option("", "--agent-id", help="Seat id, exactly as the API spells it."),
    model: str = typer.Option("", "--model", help="Seat id the service resolves the turn against."),
    text: str = typer.Option("", "--input", help="The instruction to send."),
    file_source: str = typer.Option("", "--file", help="JSON request body; '-' reads stdin unless --no-input."),
    request_id: str = typer.Option("", "--request-id", help="Client-chosen UUID; reuse it to make a retry idempotent."),
    params: str = typer.Option("", "--params", help="Routing params as JSON, @file, or '-' for stdin."),
    base_url: str = typer.Option("", "--base-url", help="Server origin; otherwise SWARM_API_BASE."),
    wait: bool = typer.Option(False, "--wait", help="Poll to a terminal state before exiting."),
    timeout: float = typer.Option(900.0, "--timeout", min=0.0, help="Bound on --wait, in seconds."),
    as_json: bool = typer.Option(False, "--json", help="Emit the server's receipt unchanged and nothing else."),
    no_input: bool = typer.Option(False, "--no-input", help="Never prompt or read stdin."),
) -> None:
    """POST /v1/chat/jobs/ — accepted work, and (with --wait) its outcome."""
    body = _submit_body(
        conversation_id=conversation_id,
        agent_id=agent_id,
        model=model,
        text=text,
        file_source=file_source or None,
        request_id=request_id or None,
        params=_params_option(params or None, no_input=no_input),
        no_input=no_input,
    )
    job = _call(create_chat_job, body, base_url=base_url or None, timeout=30.0)
    accepted = f"Accepted. request_id {body['request_id']} — reuse it to re-read this receipt instead of re-sending."
    if wait:
        job = _wait_for(job, timeout=timeout, base_url=base_url or None)
    _report(job, as_json=as_json, note=accepted)
    _exit_for_receipt(job, waited=wait)


@app.command("list", epilog=_HELP_EPILOG)
def list_jobs(
    conversation_id: str = typer.Option(..., "--conversation-id", help="Conversation whose receipts to read."),
    request_id: str = typer.Option("", "--request-id", help="Narrow to one receipt, e.g. after a lost submit."),
    base_url: str = typer.Option("", "--base-url", help="Server origin; otherwise SWARM_API_BASE."),
    timeout: float = typer.Option(15.0, "--timeout", min=0.001),
    as_json: bool = typer.Option(False, "--json", help="Emit the server's collection unchanged."),
    no_input: bool = typer.Option(False, "--no-input", help="Never prompt or read stdin."),
) -> None:
    """GET /v1/chat/jobs/?conversation_id= — the receipts as stored.

    An empty list is a real answer and exit 0: it proves there is no background
    work recorded for that conversation, which is not the same as proving any
    work ran.
    """
    del no_input
    data = _call(
        fetch_chat_jobs,
        conversation_id,
        request_id=request_id or None,
        base_url=base_url or None,
        timeout=timeout,
    )
    if as_json:
        typer.echo(json.dumps(data, indent=2))
        return
    rows = data.get("jobs") if isinstance(data, dict) else None
    if not isinstance(rows, list):
        _usage("the server did not return a jobs collection.")
    if not rows:
        typer.echo("No background work recorded for this conversation.")
        return
    for job in rows:
        typer.echo(
            f"{job.get('id')}  {job.get('status')}  kind={job.get('kind') or '(not reported)'}"
        )


@app.command("show", epilog=_HELP_EPILOG)
def show_job(
    job_id: str = typer.Argument(..., metavar="JOB_ID", help="Receipt id from `create` or `list`."),
    base_url: str = typer.Option("", "--base-url", help="Server origin; otherwise SWARM_API_BASE."),
    wait: bool = typer.Option(False, "--wait", help="Poll to a terminal state before exiting."),
    timeout: float = typer.Option(900.0, "--timeout", min=0.0, help="Bound on --wait, in seconds."),
    read_timeout: float = typer.Option(15.0, "--read-timeout", min=0.001, help="Per-request timeout."),
    as_json: bool = typer.Option(False, "--json", help="Emit the server's receipt unchanged and nothing else."),
    no_input: bool = typer.Option(False, "--no-input", help="Never prompt or read stdin."),
) -> None:
    """GET /v1/chat/jobs/<id>/ — reattach to work that is already running.

    This is the reconnect path: the client that submitted durable work may be
    long gone, and the receipt is where the outcome is.
    """
    del no_input
    job = _call(fetch_chat_job, job_id, base_url=base_url or None, timeout=read_timeout)
    if wait:
        job = _wait_for(job, timeout=timeout, base_url=base_url or None)
    _report(job, as_json=as_json)
    _exit_for_receipt(job, waited=wait)


@app.command("cancel", epilog=_HELP_EPILOG)
def cancel(
    job_id: str = typer.Argument(..., metavar="JOB_ID", help="Receipt id to request a stop for."),
    base_url: str = typer.Option("", "--base-url", help="Server origin; otherwise SWARM_API_BASE."),
    timeout: float = typer.Option(15.0, "--timeout", min=0.001),
    as_json: bool = typer.Option(False, "--json", help="Emit the server's receipt unchanged and nothing else."),
    no_input: bool = typer.Option(False, "--no-input", help="Never prompt or read stdin."),
) -> None:
    """POST /v1/chat/jobs/<id>/cancel/ — request a stop.

    Exit 0 means the *request* was recorded. The receipt's ``status`` (or
    ``chat-jobs show``) is the confirmation. For a CLI job the request also
    reaches that job's own spawned process group, and the receipt's ``kind`` is
    what tells you the seat is one whose process could be stopped at all.
    """
    del no_input
    job = _call(cancel_chat_job, job_id, base_url=base_url or None, timeout=timeout)
    _report(job, as_json=as_json, note="Stop requested. The receipt's status is the confirmation.")


__all__ = [
    "ACTIVE_STATUSES",
    "EXIT_NOT_SUCCEEDED",
    "EXIT_OK",
    "EXIT_REJECTED",
    "EXIT_UNAVAILABLE",
    "EXIT_USAGE",
    "SUCCESS_STATUS",
    "app",
]