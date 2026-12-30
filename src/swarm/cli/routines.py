"""``os-cli routines`` — a seat's scheduled routines, through the server's own API.

Why this exists
---------------
Routines became a real product surface in #2129: the WebUI editor is reachable,
creation has a visible control, and pause / dry-run test / delete all have an
entry point. Every one of those operations goes to ``/v1/agents/<id>/routines/``
and the ``core.routines`` store that already existed.

None of it had a non-interactive surface. The parity inventory recorded row 15 of
the workflow matrix as **unavailable**: ``os-cli skills`` is a local directory
scan, a different catalog from ``GET /v1/skills/``, so it did not even name the
same resource. So an operator who wanted "list this seat's routines" or "pause
that one" from a script had to open a browser. These commands are that surface,
and they are a thin binding over the endpoints the WebUI already calls: one
store, one validator, one authorization path, no second resolver.

What it deliberately is not
---------------------------
* **Not a second store.** No routine is written to a local file. ``os-cli config``
  edits a local ``swarm_config.json``; a routine is a server row, and
  interface-parity §2 forbids presenting the two as one operation.
* **Not a second validator.** Nothing is checked before the send. The trigger
  grammar (``public_trigger``), the patch whitelist (``_apply_routine_patch``) and
  the "cannot enable while fill-ins remain" rule all live in ``core.routines``,
  and a CLI-side check could only disagree with them.
* **Not a second way to move a seat.** ``pause`` and ``resume`` are ``PATCH
  {"active": …}`` on the row URL — the same two merges the editor's Active/Paused
  control performs. ``update`` therefore *cannot* retarget a routine: the server
  answers 400 for ``agent_id``, which is A-060's read-only seat, and that refusal
  is reported verbatim rather than worked around. Create-then-delete is not
  offered either — it would drop the row's run history, and a CLI that quietly
  destroyed history to simulate a move would be worse than no CLI.
* **Not a way to spend a turn by accident.** ``test`` is the server's dry run
  (``test-run``), which appends no history and dispatches nothing.
  ``run`` is the live fire (``run-now``) and is the one command here that costs a
  real model turn, so it requires ``--yes`` and says so in ``--help``.

Argument spelling (interface-parity §2)
---------------------------------------
* Resource then action, like ``os-cli session list`` / ``session show``:
  ``list``, ``show``, ``create``, ``update``, ``pause``, ``resume``, ``delete``,
  plus the endpoint's own two actions ``test`` and ``run``.
* Path identifiers are positional; a body field becomes ``--kebab-case`` and keeps
  its JSON spelling on the wire.
* Complex bodies (a whole ``trigger``) come from ``--file`` / ``--file -`` rather
  than from a dozen flags — the contract's own guidance, and the only way a
  nested trigger can stay one object instead of a lossy flag encoding.
* ``agent_id`` is **not** a flag. It is the collection path, and it is the one
  identifier a caller must state rather than have inferred.

Exit classes (interface-parity §3) come from :mod:`swarm.cli.llm_profiles`,
which publishes the one table this lane reuses: ``0`` ok · ``2`` usage · ``3``
auth · ``4`` rejected · ``5`` unavailable · ``6`` the check ran and did not pass.
``6`` belongs to ``llm-profiles test`` alone — every command here either
happened, was refused, or never reached the server — so it is filtered out of the
``--help`` table rather than advertised as a code a script could never see.
``2`` is also Typer's own usage error, so a bad flag and a missing value land in
the same class: the command line was wrong before any request was made.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import typer

from swarm.cli.llm_profiles import (
    EXIT_AUTH,
    EXIT_CLASSES,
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
    create_routine,
    delete_routine,
    fetch_routine,
    fetch_routines,
    patch_routine,
    routine_path,
    routines_path,
    run_now_routine,
    test_run_routine,
)

app = typer.Typer(
    help="A seat's routines: when they fire, what they do, and whether they are armed.",
    add_completion=False,
)

_NOTHING = "-"

#: The classes *these* commands can return, filtered out of the shared table
#: rather than restated. ``llm_profiles`` also publishes 6, which is its ``test``
#: command's "the check ran and did not pass" — not a description any routine
#: operation can produce, and a documented code a script could never observe from
#: this group is worse than an undocumented one.
_OWN_EXIT_CLASSES = [
    f"  {code}  {text}"
    for code, text in sorted(EXIT_CLASSES.items())
    if code in (EXIT_OK, EXIT_USAGE, EXIT_AUTH, EXIT_REJECTED, EXIT_UNAVAILABLE)
]

#: ``active`` printed in the server's own word, which is also the word the WebUI
#: card shows. Not "enabled": ``public_routine`` publishes both, but the editor's
#: badge and the list filter both read ``active``, so that is the one a script
#: sees written next to the value.
_STATE_NOTES: dict[bool, str] = {
    True: "armed: its trigger can fire it",
    False: "paused: its trigger will not fire it",
}

_HELP_EPILOG = "\n".join(
    [
        "Trigger kinds (server vocabulary, core.routines -- never renamed):",
        "  github_pr_merged   fires when a PR merges in trigger.owner_repo",
        "  github_event       fires on a webhook event_type in owner_repo",
        "  interval           fires every trigger.every_seconds",
        "  cron               fires on trigger.cron",
        "  one_shot           fires once, at trigger.at",
        "  mailbox_message    fires when a mailbox message arrives",
        "",
        "Reading the answer:",
        "  active true        armed; the trigger can fire it",
        "  active false       paused; the trigger will not fire it",
        "  pending_fill true  a {{fill_in}} slot is still unfilled, so the",
        "                    server refuses to arm it until fill-ins are supplied",
        "  when_to_run        the server's own one-line summary of the trigger",
        "  history[]          recorded outcomes, newest first; empty means no run",
        "                    has been recorded, not that a run succeeded",
        "",
        "Exit classes:",
        *_OWN_EXIT_CLASSES,
    ]
)


def _text(value: Any) -> str:
    if value is None:
        return _NOTHING
    if isinstance(value, bool):
        return "yes" if value else "no"
    text = str(value).strip()
    return text or _NOTHING


def _routine_rows(payload: dict[str, Any]) -> list[dict[str, Any]]:
    """The routine records in a list payload, in the order the server sent them.

    Sorted by ``id`` so two runs against the same stored rows diff cleanly. The
    store's own order is stable but is not this command's contract, and a
    re-order here would be a second opinion about which routine comes first.
    """
    rows = [row for row in payload.get("routines") or [] if isinstance(row, dict)]
    return sorted(rows, key=lambda row: str(row.get("id") or ""))


def _render_row(row: dict[str, Any]) -> None:
    active = bool(row.get("active"))
    typer.echo(f"- {row.get('id') or _NOTHING}  {row.get('name') or _NOTHING}")
    typer.echo(f"    when_to_run   {_text(row.get('when_to_run'))}")
    typer.echo(f"    active        {_text(active)}  ({_STATE_NOTES[active]})")
    trigger = row.get("trigger") if isinstance(row.get("trigger"), dict) else {}
    typer.echo(f"    trigger.kind  {_text(trigger.get('kind'))}")
    typer.echo(f"    next_run      {_text(row.get('next_run'))}")
    if row.get("pending_fill"):
        keys = ", ".join(str(key) for key in row.get("fill_in_keys") or []) or _NOTHING
        typer.echo(
            f"    pending_fill  yes  (unfilled: {keys}) — the server refuses to arm "
            "it until fill-ins are supplied"
        )
    model = str(row.get("model") or "")
    if model:
        typer.echo(f"    model         {model}")
    history = [item for item in row.get("history") or [] if isinstance(item, dict)]
    if history:
        newest = history[0]
        typer.echo(
            f"    last run      {newest.get('ran_at') or _NOTHING}  "
            f"status={newest.get('status') or _NOTHING}  "
            f"source={newest.get('source') or _NOTHING}"
        )
    else:
        typer.echo("    last run      none recorded (no run has been recorded)")


def _render_list(payload: dict[str, Any], *, agent_id: str) -> None:
    rows = _routine_rows(payload)
    typer.echo(f"Routines for {agent_id}, as the server stores them ({routines_path(agent_id)}):")
    if not rows:
        typer.echo("No routines stored for this seat. `os-cli routines create` makes one.")
        return
    for row in rows:
        _render_row(row)
    armed = sum(1 for row in rows if row.get("active"))
    typer.echo(
        f"{len(rows)} routine(s), {armed} armed, {len(rows) - armed} paused. "
        "This is a summary; --json prints every stored field unchanged."
    )


def _render_one(row: dict[str, Any], *, agent_id: str, path: str) -> None:
    active = bool(row.get("active"))
    typer.echo(f"Routine as the server stores it ({path}):")
    _render_row(row)
    typer.echo(f"agent_id      {_text(row.get('agent_id') or agent_id)}")
    instruction = str(row.get("instruction") or "")
    typer.echo("instruction   " + (instruction if instruction else "(empty)"))
    description = str(row.get("description") or "")
    if description:
        typer.echo(f"description   {description}")
    typer.echo("This is a summary; --json prints every stored field unchanged.")


def _render_dry_run(row: dict[str, Any], *, path: str) -> None:
    """The dry run's own words, kept distinct from the row it describes.

    ``preview.side_effects`` and ``preview.note`` are the server's statement of
    what did *not* happen. Printing them next to the routine is the whole reason
    this command is safe to run unattended: the answer a script needs is "would
    this fire, and what would it send", not "it ran".
    """
    preview = row.get("preview") if isinstance(row.get("preview"), dict) else {}
    typer.echo(f"Dry run — nothing was sent, nothing ran ({path}):")
    _render_row(row)
    typer.echo(f"dry_run       {_text(row.get('dry_run'))}")
    typer.echo(f"side_effects  {_text(preview.get('side_effects'))}")
    match = preview.get("trigger_match")
    summary = match.get("summary") if isinstance(match, dict) else None
    typer.echo(f"trigger_match {_text(summary)}")
    typer.echo(f"would_run     {_text(preview.get('would_run_if_triggered'))}")
    typer.echo(f"model         {_text(preview.get('model'))}")
    typer.echo("prompt        " + (str(preview.get("prompt") or "") or "(empty)"))
    note = str(preview.get("note") or "")
    if note:
        typer.echo(f"note          {note}")


def _read_body(source: str | None, *, no_input: bool) -> dict[str, Any]:
    """The ``--file`` payload: a JSON **object**, or a usage error.

    Three failures reported separately, because a caller can act on each: a path
    that does not exist is a wrong path, a file that does not parse is a wrong
    file, and a document that parses to an array or a string is a wrong document.
    None of them is a server problem, so none of them spends a request.
    """
    if not source:
        return {}
    if source == "-":
        if no_input:
            _usage("--file - reads stdin, which --no-input forbids.")
        raw = sys.stdin.read()
        origin = "<stdin>"
    else:
        path = Path(source)
        if not path.is_file():
            _usage(f"--file {source} is not a readable file.")
        raw = path.read_text(encoding="utf-8")
        origin = source
    try:
        payload = json.loads(raw)
    except ValueError as exc:
        _usage(f"--file {origin} is not valid JSON ({exc.__class__.__name__}).")
    if not isinstance(payload, dict):
        _usage(
            f"--file {origin} must hold one JSON object, not a "
            f"{type(payload).__name__}."
        )
    return payload


def _usage(message: str) -> None:
    """A command-line problem: one line on stderr, and no request made."""
    typer.echo(f"{message} (exit {EXIT_USAGE}: {EXIT_CLASSES[EXIT_USAGE]})", err=True)
    raise typer.Exit(code=EXIT_USAGE)


def _base_url_option() -> Any:
    return typer.Option(
        "",
        "--base-url",
        help=(
            "swarm-api origin. Default: SWARM_API_BASE, then the loopback "
            "default. The Bearer token is read from API_AUTH_TOKEN or "
            "SWARM_API_KEY (variable names only)."
        ),
    )


def _json_option() -> Any:
    return typer.Option(
        False,
        "--json",
        help=(
            "Emit the server's payload verbatim on stdout. Diagnostics, if any, "
            "go to stderr."
        ),
    )


def _file_option(action: str) -> Any:
    return typer.Option(
        None,
        "--file",
        help=(
            f"A JSON object holding the {action} body to send, or '-' to read it "
            "from stdin. Explicit flags win over the file for the same key. "
            "Refused together with --no-input. Use this for a whole `trigger`."
        ),
    )


def _write_body(
    file_source: str | None,
    *,
    name: str | None,
    description: str | None,
    instruction: str | None,
    model: str | None,
    armed: bool | None,
    allow_duplicate: bool,
    no_input: bool,
    require_content: bool,
) -> dict[str, Any]:
    """Assemble the request body from ``--file`` and the explicit flags.

    Flags win over ``--file`` for the same key: that is the ordinary reading of a
    command line, and the reverse would let the file silently override something
    the operator just typed. Nothing is validated here — see the module docstring
    — but an empty body is refused, because a write that carries nothing records
    an activity event and changes no state, and a script that meant to change
    something should hear about it.
    """
    body = _read_body(file_source, no_input=no_input)
    for key, value in (
        ("name", name),
        ("description", description),
        ("instruction", instruction),
        ("model", model),
    ):
        if value is not None:
            body[key] = value
    if armed is not None:
        body["active"] = armed
    if allow_duplicate:
        # Sent only when asked for: the store's duplicate refusal (#1316) is the
        # default and a deliberate copy is the exception.
        body["allow_duplicate"] = True
    if not body:
        if require_content:
            _usage(
                "nothing to change: pass --name / --description / --instruction / "
                "--model / --active / --paused, or --file."
            )
        _usage("nothing to create: pass --name, or --file with the routine body.")
    return body


@app.command("list", epilog=_HELP_EPILOG)
def list_routines(
    agent_id: str = typer.Argument(
        ..., metavar="AGENT_ID", help="Seat whose routines to list, exactly as the API spells it."
    ),
    base_url: str = _base_url_option(),
    timeout: float = typer.Option(
        15.0, "--timeout", help="Seconds to wait for the one GET this command makes."
    ),
    as_json: bool = _json_option(),
    no_input: bool = typer.Option(
        False,
        "--no-input",
        help=(
            "Declaration, not a mode: this command never reads stdin and never "
            "prompts, so it already runs with stdin closed. Accepted so an "
            "unattended script can state the guarantee."
        ),
    ),
) -> None:
    """List one seat's routines over GET /v1/agents/<id>/routines/.

    The same endpoint and the same rows the calendar's Routines tab reads, so
    ``--json`` here and the browser cannot disagree about which routines exist or
    when each one fires. Nothing is written.
    """
    del no_input  # the guarantee is structural: nothing below reads stdin
    payload = _call(
        fetch_routines,
        agent_id,
        base_url=base_url or None,
        timeout=timeout,
    )
    _emit(payload, as_json=as_json, human=lambda: _render_list(payload, agent_id=agent_id))


@app.command("show", epilog=_HELP_EPILOG)
def show_routine(
    agent_id: str = typer.Argument(..., metavar="AGENT_ID", help="Seat that owns the routine."),
    routine_id: str = typer.Argument(..., metavar="ROUTINE_ID", help="Stored routine id."),
    base_url: str = _base_url_option(),
    timeout: float = typer.Option(
        15.0, "--timeout", help="Seconds to wait for the one GET this command makes."
    ),
    as_json: bool = _json_option(),
    no_input: bool = typer.Option(
        False,
        "--no-input",
        help=(
            "Declaration, not a mode: this command never reads stdin and never "
            "prompts, so it already runs with stdin closed."
        ),
    ),
) -> None:
    """Read one stored routine over GET /v1/agents/<id>/routines/<rid>/.

    The same read the editor opens with. ``history`` is the only place an outcome
    is persisted, so an empty ``history`` is reported as "no run recorded" and
    never as a success.
    """
    del no_input
    payload = _call(
        fetch_routine,
        agent_id,
        routine_id,
        base_url=base_url or None,
        timeout=timeout,
    )
    _emit(
        payload,
        as_json=as_json,
        human=lambda: _render_one(
            payload, agent_id=agent_id, path=routine_path(agent_id, routine_id)
        ),
    )


@app.command("create", epilog=_HELP_EPILOG)
def create(
    agent_id: str = typer.Argument(
        ..., metavar="AGENT_ID", help="Seat the routine acts as. It cannot be changed later."
    ),
    name: str | None = typer.Option(None, "--name", help="Routine name. Sent only when given."),
    description: str | None = typer.Option(
        None, "--description", help="One line of context. Sent only when given."
    ),
    instruction: str | None = typer.Option(
        None, "--instruction", help="What the routine tells the seat to do."
    ),
    model: str | None = typer.Option(
        None, "--model", help="Model profile id for the run. Sent only when given."
    ),
    active: bool | None = typer.Option(
        None,
        "--active/--paused",
        help=(
            "Arm the routine as created, or store it paused. Not given: the "
            "server's own default applies, and --paused is the safe unattended "
            "choice because an unfilled trigger is refused while armed."
        ),
    ),
    allow_duplicate: bool = typer.Option(
        False,
        "--allow-duplicate",
        help=(
            "Create a deliberate copy of an identical routine. Without it the "
            "server answers 409 and names the existing routine id."
        ),
    ),
    file: str | None = _file_option("create"),
    base_url: str = _base_url_option(),
    timeout: float = typer.Option(
        15.0, "--timeout", help="Seconds to wait for the one POST this command makes."
    ),
    as_json: bool = _json_option(),
    no_input: bool = typer.Option(
        False,
        "--no-input",
        help=(
            "Declaration, except that --file - is then refused: nothing else "
            "reads stdin and nothing prompts."
        ),
    ),
) -> None:
    """Create a routine over POST /v1/agents/<id>/routines/.

    ``--name`` alone creates the server's default trigger, so the smallest useful
    unattended call is one flag. A whole ``trigger`` (kind, owner/repo, interval,
    cron, filters) comes from ``--file``, because nesting it in flags would be a
    lossy second encoding of one JSON object.

    The seat is a positional argument and cannot be retargeted afterwards: the
    server answers 400 for ``agent_id`` on a routine PATCH, so a routine's seat is
    fixed at creation. A duplicate — same name, instruction and trigger, compared
    case- and whitespace-insensitively — is refused with 409 and the existing
    routine's id on stderr (exit 4); ``--allow-duplicate`` is the documented way
    to insist.
    """
    body = _write_body(
        file,
        name=name,
        description=description,
        instruction=instruction,
        model=model,
        armed=active,
        allow_duplicate=allow_duplicate,
        no_input=no_input,
        require_content=False,
    )
    payload = _call(
        create_routine,
        agent_id,
        body,
        base_url=base_url or None,
        timeout=timeout,
    )
    _emit(
        payload,
        as_json=as_json,
        human=lambda: _render_one(
            payload, agent_id=agent_id, path=routines_path(agent_id)
        ),
    )


@app.command("update", epilog=_HELP_EPILOG)
def update(
    agent_id: str = typer.Argument(..., metavar="AGENT_ID", help="Seat that owns the routine."),
    routine_id: str = typer.Argument(..., metavar="ROUTINE_ID", help="Stored routine id."),
    name: str | None = typer.Option(None, "--name", help="New name. Sent only when given."),
    description: str | None = typer.Option(
        None, "--description", help="New description. Sent only when given."
    ),
    instruction: str | None = typer.Option(
        None, "--instruction", help="New instruction. Sent only when given."
    ),
    model: str | None = typer.Option(None, "--model", help="New model profile id."),
    active: bool | None = typer.Option(
        None,
        "--active/--paused",
        help="Arm or pause. Prefer the `pause` / `resume` verbs: they send only this field.",
    ),
    file: str | None = _file_option("update"),
    base_url: str = _base_url_option(),
    timeout: float = typer.Option(
        15.0, "--timeout", help="Seconds to wait for the one PATCH this command makes."
    ),
    as_json: bool = _json_option(),
    no_input: bool = typer.Option(
        False,
        "--no-input",
        help=(
            "Declaration, except that --file - is then refused: nothing else "
            "reads stdin and nothing prompts."
        ),
    ),
) -> None:
    """Change one stored routine over PATCH /v1/agents/<id>/routines/<rid>/.

    A per-field merge, not a replace: only the keys given are sent, so saving an
    instruction cannot clear the name or the trigger. ``--file`` carries
    everything the store accepts, including ``trigger``, ``tools``,
    ``memories`` and ``next_run``.

    **The seat cannot be retargeted here.** ``agent_id`` is not a field a routine
    PATCH accepts, so a body naming it is refused with the server's reason
    (exit 4) and nothing is written — the same read-only seat the editor shows.
    Changing which seat a routine acts as is a server contract decision, not a
    client flag; creating a replacement and deleting the old row would discard the
    run history, so this command does not offer it.
    """
    body = _write_body(
        file,
        name=name,
        description=description,
        instruction=instruction,
        model=model,
        armed=active,
        allow_duplicate=False,
        no_input=no_input,
        require_content=True,
    )
    payload = _call(
        patch_routine,
        agent_id,
        routine_id,
        body,
        base_url=base_url or None,
        timeout=timeout,
    )
    _emit(
        payload,
        as_json=as_json,
        human=lambda: _render_one(
            payload, agent_id=agent_id, path=routine_path(agent_id, routine_id)
        ),
    )


def _set_armed(
    agent_id: str,
    routine_id: str,
    armed: bool,
    *,
    base_url: str,
    timeout: float,
    as_json: bool,
) -> None:
    """``PATCH {"active": <bool>}`` and report the row as stored.

    One body, one field. ``pause`` and ``resume`` are deliberately not a local
    toggle layered on a read: the server decides whether the row *can* hold the
    new state (an unfilled ``{{fill_in}}`` is refused while armed), and only its
    answer is printed.
    """
    payload = _call(
        patch_routine,
        agent_id,
        routine_id,
        {"active": armed},
        base_url=base_url or None,
        timeout=timeout,
    )
    stored = bool(payload.get("active"))
    if stored is not armed:
        _fail(
            f"The server stored active={_text(stored)} for routine {routine_id} after "
            f"a request for active={_text(armed)}.",
            EXIT_REJECTED,
        )
    _emit(
        payload,
        as_json=as_json,
        human=lambda: _render_one(
            payload, agent_id=agent_id, path=routine_path(agent_id, routine_id)
        ),
    )


@app.command("pause", epilog=_HELP_EPILOG)
def pause(
    agent_id: str = typer.Argument(..., metavar="AGENT_ID", help="Seat that owns the routine."),
    routine_id: str = typer.Argument(..., metavar="ROUTINE_ID", help="Stored routine id."),
    base_url: str = _base_url_option(),
    timeout: float = typer.Option(
        15.0, "--timeout", help="Seconds to wait for the one PATCH this command makes."
    ),
    as_json: bool = _json_option(),
    no_input: bool = typer.Option(
        False,
        "--no-input",
        help="Declaration: this command never reads stdin and never prompts."
    ),
) -> None:
    """Stop a routine firing without deleting it: PATCH {"active": false}.

    The stored row, its trigger and its history are all kept, so ``resume`` puts
    it back exactly as it was. This is the editor's Paused control as one
    non-interactive call.
    """
    del no_input
    _set_armed(
        agent_id,
        routine_id,
        False,
        base_url=base_url,
        timeout=timeout,
        as_json=as_json,
    )


@app.command("resume", epilog=_HELP_EPILOG)
def resume(
    agent_id: str = typer.Argument(..., metavar="AGENT_ID", help="Seat that owns the routine."),
    routine_id: str = typer.Argument(..., metavar="ROUTINE_ID", help="Stored routine id."),
    base_url: str = _base_url_option(),
    timeout: float = typer.Option(
        15.0, "--timeout", help="Seconds to wait for the one PATCH this command makes."
    ),
    as_json: bool = _json_option(),
    no_input: bool = typer.Option(
        False,
        "--no-input",
        help="Declaration: this command never reads stdin and never prompts."
    ),
) -> None:
    """Arm a paused routine again: PATCH {"active": true}.

    The server refuses this while a ``{{fill_in}}`` slot is still unfilled, and
    says which slots on stderr (exit 4). That refusal is the feature: it is the
    same rule the editor shows, so a script cannot arm a routine that would run
    with a placeholder in it.
    """
    del no_input
    _set_armed(
        agent_id,
        routine_id,
        True,
        base_url=base_url,
        timeout=timeout,
        as_json=as_json,
    )


@app.command("delete", epilog=_HELP_EPILOG)
def delete(
    agent_id: str = typer.Argument(..., metavar="AGENT_ID", help="Seat that owns the routine."),
    routine_id: str = typer.Argument(..., metavar="ROUTINE_ID", help="Stored routine id."),
    assume_yes: bool = typer.Option(
        False,
        "--yes",
        help=(
            "Required. This removes the row and its recorded history, and an "
            "unattended caller cannot answer a prompt."
        ),
    ),
    base_url: str = _base_url_option(),
    timeout: float = typer.Option(
        15.0, "--timeout", help="Seconds to wait for the one DELETE this command makes."
    ),
    as_json: bool = _json_option(),
    no_input: bool = typer.Option(
        False,
        "--no-input",
        help="Declaration: this command never reads stdin and never prompts.",
    ),
) -> None:
    """Delete one routine over DELETE /v1/agents/<id>/routines/<rid>/.

    Irreversible, and it takes the row's ``history`` with it — there is no
    undelete — so it requires ``--yes``. Nothing is printed on success beyond the
    confirmation line: the endpoint answers ``204 No Content``, and inventing a
    body for it would be a claim the server never made.

    A routine that is not there is **not** silently ignored: the server's 404 is
    reported with exit 4, so a script can tell "removed" from "was never there".
    """
    del no_input
    if not assume_yes:
        _usage(
            "delete removes the routine and its recorded history; pass --yes to "
            "confirm (this command never prompts)."
        )
    _call(
        delete_routine,
        agent_id,
        routine_id,
        base_url=base_url or None,
        timeout=timeout,
    )
    if as_json:
        # A documented machine record for an endpoint that returns none. It names
        # only what the request and the status already established — no routine
        # fields, because the row is gone and nothing here read it first.
        typer.echo(
            json.dumps(
                {
                    "object": "routine_deleted",
                    "agent_id": agent_id,
                    "routine_id": routine_id,
                    "deleted": True,
                },
                indent=2,
            )
        )
        return
    typer.echo(f"Deleted routine {routine_id} from {agent_id}.")


@app.command("test", epilog=_HELP_EPILOG)
def test(
    agent_id: str = typer.Argument(..., metavar="AGENT_ID", help="Seat that owns the routine."),
    routine_id: str = typer.Argument(..., metavar="ROUTINE_ID", help="Stored routine id."),
    base_url: str = _base_url_option(),
    timeout: float = typer.Option(
        15.0, "--timeout", help="Seconds to wait for the one POST this command makes."
    ),
    as_json: bool = _json_option(),
    no_input: bool = typer.Option(
        False,
        "--no-input",
        help="Declaration: this command never reads stdin and never prompts."
    ),
) -> None:
    """Dry-run one routine over POST .../test-run/ — would it fire, and with what prompt.

    **No side effects.** Nothing is sent, no instruction runs, no history row is
    appended and no job is dispatched; the server answers ``dry_run: true`` with
    ``preview.side_effects`` and its own note, and both are printed. This is the
    editor's Test preview, so it is the operation automation may run freely.
    """
    del no_input
    payload = _call(
        test_run_routine,
        agent_id,
        routine_id,
        base_url=base_url or None,
        timeout=timeout,
    )
    _emit(
        payload,
        as_json=as_json,
        human=lambda: _render_dry_run(
            payload, path=f"{routine_path(agent_id, routine_id)}test-run/"
        ),
    )


@app.command("run", epilog=_HELP_EPILOG)
def run(
    agent_id: str = typer.Argument(..., metavar="AGENT_ID", help="Seat that owns the routine."),
    routine_id: str = typer.Argument(..., metavar="ROUTINE_ID", help="Stored routine id."),
    assume_yes: bool = typer.Option(
        False,
        "--yes",
        help=(
            "Required. This runs the instruction as the seat now: a real model "
            "turn, real tokens, and a history row recording the outcome."
        ),
    ),
    base_url: str = _base_url_option(),
    timeout: float = typer.Option(
        60.0,
        "--timeout",
        help="Seconds to wait for the POST and the turn it may start.",
    ),
    as_json: bool = _json_option(),
    no_input: bool = typer.Option(
        False,
        "--no-input",
        help="Declaration: this command never reads stdin and never prompts.",
    ),
) -> None:
    """Run one routine now over POST .../run-now/ — a live fire, at cost.

    Unlike ``test``, this executes: the instruction runs as the seat, real tokens
    are debited and the outcome is appended to ``history``. It requires
    ``--yes`` because the cost is real and an unattended caller cannot answer a
    prompt.

    A paused routine can still be run this way — the request is explicit, and the
    server owns whether a run is allowed; this command does not arm the row to do
    it. Detaching (a closed stdin, a timeout, a signal) is **not** a cancellation:
    the server owns the run once accepted, and a client that reported a cancelled
    fire it never observed would be inventing an outcome.
    """
    del no_input
    if not assume_yes:
        _usage(
            "run executes the routine's instruction as the seat now — real tokens "
            "and a recorded outcome. Pass --yes to confirm, or use `routines test` "
            "for a dry run with no side effects."
        )
    payload = _call(
        run_now_routine,
        agent_id,
        routine_id,
        base_url=base_url or None,
        timeout=timeout,
    )
    _emit(
        payload,
        as_json=as_json,
        human=lambda: _render_one(
            payload,
            agent_id=agent_id,
            path=f"{routine_path(agent_id, routine_id)}run-now/",
        ),
    )


def _call(operation, *args, **kwargs):
    """Run one client call and turn its failure into the documented exit class.

    One place, so ``list`` and ``run`` cannot drift into disagreeing about what a
    403 means. The message comes from the shared client: the origin (with any
    inline credentials removed), the status, the env-var *names*, and the
    server's own sentence for a 400 — which is how an unknown-field refusal and
    an unfilled-``fill_ins`` refusal name themselves without this module
    re-deriving either. No token and no whole response body is ever quoted.
    """
    try:
        return operation(*args, **kwargs)
    except SwarmApiStatusError as exc:
        _fail(str(exc), _exit_for_status(exc.status))
    except SwarmApiError as exc:
        # No status: a refused connection, or an answer that was not the JSON
        # object this command needs. Either way the server did not answer.
        _fail(str(exc), EXIT_UNAVAILABLE)
    raise AssertionError("unreachable: _fail always raises")  # pragma: no cover


def _emit(payload: dict[str, Any], *, as_json: bool, human) -> None:
    """``--json`` prints the server's payload, unchanged, and stops.

    Nothing is added to it and nothing is removed: every field the endpoint
    published is here, including the collection wrapper and ``preview``, and a
    key invented here would be a second contract to keep in step with the WebUI.
    The human block is a separate rendering of the same object, never a
    replacement for it.
    """
    if as_json:
        typer.echo(json.dumps(payload, indent=2))
        return
    human()


__all__ = [
    "app",
    "create",
    "delete",
    "list_routines",
    "pause",
    "resume",
    "run",
    "show_routine",
    "test",
    "update",
]
