"""``os-cli agent-settings`` — one agent's own settings, as the server stores them.

Why this exists
---------------
The per-agent default model has a server-side home: the ``default_model`` /
``default_model_provider`` pair on ``/v1/agents/<id>/settings/``, resolved by
:func:`swarm.core.agent_model_default.resolve_agent_model_default` and published
back on every read as ``default_model_resolution``. The WebUI writes it from
Edit Agent. Nothing else could reach it — in particular ``os-cli config`` edits
the *local* ``swarm_config.json``, a different store, and the interface-parity
contract says the two must never be presented as the same operation.

So the operation existed on the server and had no non-interactive surface. These
two commands are that surface, and they are a thin binding over the existing
endpoint: no second store, no second resolver, no second validation.

What it deliberately is not
---------------------------
* **Not a model resolver.** ``default_model_resolution`` — ``source``,
  ``explicit``, ``inherited``, ``dangling``, ``problems`` — is printed exactly
  as :meth:`AgentModelResolution.public_dict` published it. Recomputing the
  ladder here would give the CLI an opinion that could disagree with the one the
  WebUI and the dispatcher use.
* **Not a catalog.** Which models exist is ``os-cli llm-profiles list``. This
  command never asks a provider anything and never validates an id against a
  catalogue, because ``validate_agent_default`` deliberately accepts an id that
  no longer resolves and reports it as a *dangling* default instead.
* **Not a validation layer.** No field is checked before the send. The settings
  store validates the model pair against the *merged* row, which is the only
  place that knows what the other half currently holds.
* **Not a full replace.** ``PATCH`` merges the keys it carries. ``update`` sends
  only what was asked for, so it cannot destroy an unrelated field.

Two settings are writable here, both of them per-agent rows the server owns:
the default model pair, and — since #1742 — ``suggestions_count``, the number of
follow-up chips a seat asks for. The count is sent **as asked**: the store owns
the 3-4 bounds and this command prints the row the server returned after the
merge, so ``--suggestions-count 9`` answers with the 4 that was kept rather than
a client-side guess about what the store would do. The bounds are printed from
:mod:`swarm.core.suggestions`, the one place they exist, so this file cannot
drift from the validator.

Exit classes (interface-parity §3) come from :mod:`swarm.cli.llm_profiles`,
which publishes the one table this lane uses: ``0`` ok · ``2`` usage · ``3``
auth · ``4`` rejected · ``5`` unavailable. ``2`` is also Typer's own usage error,
so a bad flag and a missing value land in the same class — both mean the command
line was wrong before any request was made.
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
from swarm.core.agent_model_default import (
    DEFAULT_MODEL_KEY,
    DEFAULT_MODEL_PROVIDER_KEY,
    SOURCE_AGENT,
    SOURCE_INSTALLATION,
    SOURCE_PREFERENCES,
    SOURCE_TASK,
    SOURCE_UNSET,
)
from swarm.core.agent_settings import KEY_SUGGESTIONS_COUNT
from swarm.core.suggestions import MAX_SUGGESTIONS, MIN_SUGGESTIONS
from swarm.tui.client import (
    AGENT_SETTINGS_PATH,
    SwarmApiError,
    SwarmApiStatusError,
    agent_settings_path,
    fetch_agent_settings,
    patch_agent_settings,
)

app = typer.Typer(
    help="One agent's own settings, including its default model.",
    add_completion=False,
)

_NOTHING = "-"

#: What each rung of the server's ladder means, in the server's own vocabulary
#: (``agent_model_default.MODEL_SOURCES``). Printed because ``source: agent`` on
#: its own does not tell an operator whether a model was chosen or inherited —
#: and presenting a fallback with the confidence of a choice is the mistake
#: ``default_model_resolution.explicit`` exists to prevent.
_SOURCE_NOTES: dict[str, str] = {
    SOURCE_AGENT: "chosen for this agent",
    SOURCE_PREFERENCES: "inherited from the per-agent dropdown preference",
    SOURCE_TASK: "inherited from the task binding",
    SOURCE_INSTALLATION: "inherited from the installation default",
    SOURCE_UNSET: "no default is configured; nothing in the ladder named a model",
}

#: The classes *this* command can return, filtered out of the shared table
#: rather than restated. ``llm_profiles`` also publishes 6, which is its
#: ``test`` command's "the check ran and did not pass" — a class that cannot
#: describe a settings read or write, because both either happened or were
#: refused. Printing the whole table here would advertise an exit code a script
#: could never observe from ``show`` or ``update``, and a documented code that
#: never appears is worse than an undocumented one.
_OWN_EXIT_CLASSES = [
    f"  {code}  {text}"
    for code, text in sorted(EXIT_CLASSES.items())
    if code in (EXIT_OK, EXIT_USAGE, EXIT_AUTH, EXIT_REJECTED, EXIT_UNAVAILABLE)
]

_HELP_EPILOG = "\n".join(
    [
        "Where a default model comes from (server vocabulary, read here and",
        "never renamed — agent_model_default.MODEL_SOURCES):",
        *[f"  {source:<13}{note}" for source, note in _SOURCE_NOTES.items()],
        "",
        "Reading the answer:",
        "  source agent / explicit yes    this agent's own default, chosen here",
        "  source inherited               a fallback, not a choice for this agent",
        "  dangling yes                   the winning id is not a configured",
        "                                model profile; read problems[]",
        "",
        "Exit classes:",
        *_OWN_EXIT_CLASSES,
    ]
)


def _resolution(payload: dict[str, Any]) -> dict[str, Any]:
    """The published resolution, or an empty one if the server sent none.

    Read defensively on purpose: a payload without the object must still print
    something a reader can act on rather than raising deep inside rendering.
    """
    value = payload.get("default_model_resolution")
    return value if isinstance(value, dict) else {}


def _text(value: Any) -> str:
    if value is None:
        return _NOTHING
    if isinstance(value, bool):
        return "yes" if value else "no"
    text = str(value).strip()
    return text or _NOTHING


def _render(payload: dict[str, Any], *, agent_id: str) -> None:
    """The stored default, and which rung answered.

    A summary on purpose: ``--json`` is the complete row (every field the
    endpoint publishes, unchanged), and this block is the part an operator
    reading a terminal is actually asking about. Stating that here means the
    summary can never be mistaken for the whole record.
    """
    resolution = _resolution(payload)
    provider = resolution.get(DEFAULT_MODEL_PROVIDER_KEY) or payload.get(
        DEFAULT_MODEL_PROVIDER_KEY
    )
    model = resolution.get(DEFAULT_MODEL_KEY) or payload.get(DEFAULT_MODEL_KEY)
    source = str(resolution.get("source") or SOURCE_UNSET)
    problems = [str(item) for item in resolution.get("problems") or []]

    typer.echo(f"Agent settings as the server stored them ({agent_settings_path(agent_id)}):")
    typer.echo(f"agent_id      {_text(payload.get('agent_id') or agent_id)}")
    typer.echo(f"model         provider={_text(provider)}  model={_text(model)}")
    typer.echo(f"source        {source}  ({_SOURCE_NOTES.get(source, 'a rung this build does not name')})")
    typer.echo(
        "flags         "
        + "  ".join(
            f"{flag}={_text(resolution.get(flag))}"
            for flag in ("configured", "explicit", "inherited", "dangling")
        )
    )
    typer.echo(
        "problems      " + ("; ".join(problems) if problems else "none")
    )
    # #1742. The bounds are printed from the contract's own owner rather than
    # restated here, so this line cannot go stale against the validator: what
    # the server stored is the number after "chips", and the range beside it is
    # the range that number was clamped into.
    typer.echo(
        f"chips         {_text(payload.get(KEY_SUGGESTIONS_COUNT))} follow-up prompts per turn "
        f"(contract {MIN_SUGGESTIONS}-{MAX_SUGGESTIONS}; "
        "use_suggestions decides whether they appear at all)"
    )
    typer.echo(
        "This is a summary. --json prints the complete stored row exactly as the "
        "server returned it."
    )


def _read_body(source: str | None, *, no_input: bool) -> dict[str, Any]:
    """The ``--file`` payload: a JSON **object**, or a usage error.

    Three separate failures are reported separately on purpose, because a
    caller can act on each: a path that does not exist is a wrong path, a file
    that does not parse is a wrong file, and a document that parses to an array
    or a string is a wrong document. None of them is a server problem, so none
    of them spends a request.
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


def _update_body(
    *,
    file_source: str | None,
    provider: str | None,
    model: str | None,
    suggestions_count: int | None,
    unset: bool,
    no_input: bool,
) -> dict[str, Any]:
    """Assemble the PATCH body from ``--file`` and the explicit flags.

    Flags win over ``--file`` for the same key: that is the ordinary reading of
    a command line, and the reverse would make the file silently override
    something the operator just typed. Nothing is validated here — see the module
    docstring — but an empty body is refused, because a ``PATCH {}`` writes
    nothing while still recording an activity event, and a script that meant to
    change something should hear about it.
    """
    body = _read_body(file_source, no_input=no_input)
    if unset:
        if provider is not None or model is not None:
            _usage(
                "--unset-default-model clears the pair; it cannot be combined with "
                "--default-model-provider or --default-model."
            )
        # The unset branch returns the pair alone, so a count asked for on the
        # same command line would be dropped without a word. Refusing is the
        # honest answer; silently ignoring it is how a script believes it set
        # something it did not.
        if suggestions_count is not None:
            _usage(
                "--unset-default-model returns the model pair alone; it cannot be "
                "combined with --suggestions-count. Send them as two commands."
            )
        if file_source:
            _usage("--unset-default-model clears the pair; it cannot be combined with --file.")
        # Both halves, always. The store validates the pair, and a provider with
        # no model is refused — so clearing the model alone would be a 400, not
        # a reset. An unset default is the *pair* being empty.
        return {DEFAULT_MODEL_PROVIDER_KEY: "", DEFAULT_MODEL_KEY: ""}
    if provider is not None:
        body[DEFAULT_MODEL_PROVIDER_KEY] = provider
    if model is not None:
        body[DEFAULT_MODEL_KEY] = model
    if suggestions_count is not None:
        # Sent as asked, not clamped here. The store owns the 3-4 bounds, so
        # clamping twice would be a second owner; and because ``update`` prints
        # the row the server returned *after* the merge, an ask of 5 comes back
        # as the 4 that was stored, which is a better answer than a client-side
        # guess about what the store would have done.
        body[KEY_SUGGESTIONS_COUNT] = int(suggestions_count)
    if not body:
        _usage(
            "nothing to change: pass --default-model-provider / --default-model, "
            "--suggestions-count, --unset-default-model, or --file."
        )
    return body


def _emit(payload: dict[str, Any], *, agent_id: str, as_json: bool) -> None:
    if as_json:
        # The server's payload, unchanged. Every field the endpoint publishes is
        # here, including ``default_model_resolution``, and nothing was added: a
        # key invented here would be a second contract to keep in step.
        typer.echo(json.dumps(payload, indent=2))
        return
    _render(payload, agent_id=agent_id)


def _call(operation, *args, **kwargs):
    """Run one client call and turn its failure into the documented exit class.

    One place, so ``show`` and ``update`` cannot drift into disagreeing about
    what a 403 means. The message comes from the shared client: the origin (with
    any inline credentials removed), the status, the env-var *names*, and the
    server's own sentence for a 400. No token and no response body is quoted.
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


@app.command("show", epilog=_HELP_EPILOG)
def show_settings(
    agent_id: str = typer.Argument(
        ..., metavar="AGENT_ID", help="Agent id, exactly as the API spells it."
    ),
    base_url: str = typer.Option(
        "",
        "--base-url",
        help=(
            "swarm-api origin. Default: SWARM_API_BASE, then the loopback "
            "default. The Bearer token is read from API_AUTH_TOKEN or "
            "SWARM_API_KEY (variable names only)."
        ),
    ),
    timeout: float = typer.Option(
        15.0, "--timeout", help="Seconds to wait for the one GET this command makes."
    ),
    as_json: bool = typer.Option(
        False,
        "--json",
        help=(
            "Emit the server's settings payload verbatim on stdout. "
            "Diagnostics, if any, go to stderr."
        ),
    ),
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
    """Read one agent's stored settings over GET /v1/agents/<id>/settings/.

    The same endpoint and the same payload the Edit Agent surface reads, so
    ``--json`` here and the browser cannot disagree about what an agent's
    default model is or which rung supplied it. Nothing is written.
    """
    del no_input  # the guarantee is structural: nothing below reads stdin
    payload = _call(
        fetch_agent_settings,
        agent_id,
        base_url=base_url or None,
        timeout=timeout,
    )
    _emit(payload, agent_id=agent_id, as_json=as_json)
    raise typer.Exit(code=EXIT_OK)


@app.command("update", epilog=_HELP_EPILOG)
def update_settings(
    agent_id: str = typer.Argument(
        ..., metavar="AGENT_ID", help="Agent id, exactly as the API spells it."
    ),
    default_model_provider: str | None = typer.Option(
        None,
        "--default-model-provider",
        help=(
            "Provider half of this agent's default. Sent only when given; the "
            "store merges it with whatever the model half already holds."
        ),
    ),
    default_model: str | None = typer.Option(
        None,
        "--default-model",
        help=(
            "Model half of this agent's default, i.e. a configured profile id. "
            "Sent only when given."
        ),
    ),
    unset_default_model: bool = typer.Option(
        False,
        "--unset-default-model",
        help=(
            "Clear this agent's own default, so the resolution falls back to "
            "the next rung the server can answer from. Clears both halves, "
            "because the pair is validated together."
        ),
    ),
    suggestions_count: int | None = typer.Option(
        None,
        "--suggestions-count",
        help=(
            "#1742: how many follow-up chips this seat asks for per turn. The "
            "store clamps into the contract and prints the row it stored, so an "
            "ask outside the range comes back as the number that was kept."
        ),
    ),
    file: str | None = typer.Option(
        None,
        "--file",
        help=(
            "A JSON object holding the settings fields to send, or '-' to read "
            "it from stdin. Explicit flags win over the file for the same key. "
            "Refused together with --no-input."
        ),
    ),
    base_url: str = typer.Option(
        "",
        "--base-url",
        help=(
            "swarm-api origin. Default: SWARM_API_BASE, then the loopback "
            "default. The Bearer token is read from API_AUTH_TOKEN or "
            "SWARM_API_KEY (variable names only)."
        ),
    ),
    timeout: float = typer.Option(
        15.0, "--timeout", help="Seconds to wait for the one PATCH this command makes."
    ),
    as_json: bool = typer.Option(
        False,
        "--json",
        help=(
            "Emit the server's settings payload verbatim on stdout. "
            "Diagnostics, if any, go to stderr."
        ),
    ),
    no_input: bool = typer.Option(
        False,
        "--no-input",
        help=(
            "Declaration, except that --file - is then refused: nothing else "
            "reads stdin and nothing prompts."
        ),
    ),
) -> None:
    """Write one agent's settings over PATCH /v1/agents/<id>/settings/.

    A per-field merge, not a replace: only the keys given are sent, so saving a
    model cannot clear the folder, the allowlist or anything else this command
    never mentions. The printed row is the row **after** the merge, which is
    what makes ``update`` then ``show`` a real round trip.

    Validation is the server's: an id that is not a configured profile is
    accepted and reported as ``dangling``, and a provider without a model is
    refused with the reason on stderr (exit 4).
    """
    body = _update_body(
        file_source=file,
        provider=default_model_provider,
        model=default_model,
        suggestions_count=suggestions_count,
        unset=unset_default_model,
        no_input=no_input,
    )
    payload = _call(
        patch_agent_settings,
        agent_id,
        body,
        base_url=base_url or None,
        timeout=timeout,
    )
    _emit(payload, agent_id=agent_id, as_json=as_json)
    raise typer.Exit(code=EXIT_OK)


__all__ = [
    "AGENT_SETTINGS_PATH",
    "EXIT_CLASSES",
    "app",
    "show_settings",
    "update_settings",
]
