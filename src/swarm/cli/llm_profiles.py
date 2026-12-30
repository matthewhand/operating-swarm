"""``os-cli llm-profiles`` — what the server last checked about each connection.

Why this exists
---------------
A stored provider connection's last check became **persisted server state** in
``/v1/llm-profiles/``'s rows: each connection record carries the bounded verdict
``{state, checked_at, reason}`` that ``POST /v1/llm-profiles/test/`` wrote, and
``stale`` when the configuration moved since. The Settings pane reads it, so a
reload keeps the answer.

An unattended reader had no equivalent. ``os-cli config`` edits the local
``swarm_config.json`` — a *different* store from the one the verdict lives in,
and the interface-parity contract says the two must never be presented as the
same operation — so "is the connection I checked five minutes ago still the one
the server agrees with?" had exactly one answer before this: read a web page.
``list`` is that answer over the same endpoint the pane reads.

What it deliberately is not
---------------------------
* **Not a second probe.** Nothing here measures a provider. A check is
  ``POST /v1/llm-profiles/test/``; ``test`` sends exactly that request and
  prints exactly its answer. The probe's ``ok``/``broken`` vocabulary and the
  persisted verdicts have one owner, ``swarm.core.llm_profile_probe``, and this
  file reads them.
* **Not a second store.** ``list`` issues one GET and prints what came back;
  ``test`` issues one POST carrying only a record id and prints the server's own
  measurement; ``create`` / ``update`` / ``delete`` issue the one POST or DELETE
  the Settings pane itself saves and removes through, and print the payload the
  endpoint answered with. None of them writes a config file, keeps a cache or
  invents a verdict; ``health`` in the JSON is the server's own value, which is
  what makes the output comparable with the WebUI and with the file on disk.
* **Not a second validator.** Nothing here re-checks what a record may say. The
  merge rules, the credential-reference carry-forward, the contradiction refusals
  and the 409s belong to ``swarm.core.llm_task_routing`` and
  ``llm_connection_policy``, which can see the whole stored config; a client-side
  copy could only disagree with them. The only refusals made here are the ones
  that cost no request — an unreadable ``--file``, a contradictory pair of flags,
  and the ``model`` the endpoint states it requires.
* **Not a re-shaped schema.** ``--json`` is the server payload verbatim. This
  module has no opinion about which row matters, so it cannot disagree with
  the endpoint about one.

Exit classes (interface-parity §3). The numbers are the ones published in
``docs/CLI_RESOURCE_PARITY.md`` by the ``team-rosters`` / ``chat-jobs`` resource
commands, reused here on purpose: one operator-facing table, not one per
command group. ``2`` is also Typer's own usage error, so a bad flag and a
missing value land in the same class — both mean the command line was wrong
before any request was made. ``6`` is the class the contract asks for under
*unsuccessful execution*: ``test`` ran, the server answered, and the answer was
that the connection did not check out.
"""

from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import typer

from swarm.tui.client import (
    LLM_PROFILE_PROBE_PATH,
    LLM_PROFILES_PATH,
    SwarmApiError,
    SwarmApiStatusError,
    delete_llm_profile,
    fetch_llm_profiles,
    llm_profile_path,
    probe_llm_profile,
    upsert_llm_profile,
)

app = typer.Typer(
    help="Configured provider/model connections, as the server publishes them.",
    add_completion=False,
)

EXIT_OK = 0
EXIT_USAGE = 2
EXIT_AUTH = 3
EXIT_REJECTED = 4
EXIT_UNAVAILABLE = 5
#: ``test`` is the one command here whose *success* is not the absence of an
#: error. A probe that failed is HTTP 200 with ``ok: false``: the request was
#: accepted, the server measured the connection, and the measurement was
#: negative. Collapsing that into ``4`` would tell a script the server refused
#: the request, which is false, and would make "the API is broken" and "this
#: provider key is wrong" indistinguishable at the exit status. Interface-parity
#: §3 names this class separately ("unsuccessful execution"), and the number
#: matches the table the ``team-rosters`` / ``chat-jobs`` commands already
#: publish. See ``A-1831-032``.
EXIT_NOT_SUCCEEDED = 6

#: Published in ``--help`` and in the parity docs so a script reads the contract
#: instead of guessing. Keep the two in step.
EXIT_CLASSES: dict[int, str] = {
    EXIT_OK: "ok",
    EXIT_USAGE: "usage: the command line was wrong; no request was made",
    EXIT_AUTH: "auth: the server needs credentials, or rejected the ones sent",
    EXIT_REJECTED: "rejected: the server understood and refused the request",
    EXIT_UNAVAILABLE: "unavailable: the server could not answer at all",
    EXIT_NOT_SUCCEEDED: "not_succeeded: the check ran and did not pass",
}

#: The statuses that mean "your credentials", not "your request".
_AUTH_STATUSES = frozenset({401, 403})

#: The two row collections the payload uses: pickable connections, then the
#: connections an operator switched off. Both are connection *records*, and a
#: switched-off connection keeps its verdict — being switched off is
#: configuration, not health — so a health read must not drop either half.
_ROW_KEYS = ("profiles", "disabled_profiles")

_NOTHING = "-"


def _exit_for_status(status: int) -> int:
    if status in _AUTH_STATUSES:
        return EXIT_AUTH
    if 400 <= status < 500:
        return EXIT_REJECTED
    return EXIT_UNAVAILABLE


def _fail(message: str, code: int) -> None:
    """One diagnostic line on stderr, then the documented exit class.

    The message comes from the shared client, which names the origin, the
    status and the env-var *names* — never a token, never a response body.
    """
    typer.echo(f"{message} (exit {code}: {EXIT_CLASSES.get(code, 'unknown')})", err=True)
    raise typer.Exit(code=code)


def _succeeded(payload: dict[str, Any]) -> bool:
    """Did the check the server just ran actually pass?

    Read off the probe's own ``ok``, which ``llm_profile_probe._result`` sets:
    ``True`` for a reachable connection, ``False`` for a hard error. A ``warn``
    (reachable, model not on the provider) stays ``True`` on purpose — it is not
    ``broken`` — so this returns ``True`` for it and the row's ``state`` still
    says ``warn`` in the output.

    Anything the server did not label is treated as *not* succeeding. A script
    that asked "is this connection healthy" and got an answer it cannot read
    must not be handed exit 0; that is the whole reason this class exists.
    """
    return payload.get("ok") is True


def _connection_rows(payload: dict[str, Any]) -> list[dict[str, Any]]:
    """The rows that are connection records, each with its published verdict.

    A row qualifies by carrying a ``health`` object. That is the endpoint's own
    discriminator rather than a rule invented here: the catalog also lists each
    profile's model ids as rows of their own, and one probe of a connection
    says nothing about whether a particular upstream model id is served, so
    those rows publish no verdict and must not inherit one.

    Sorted by ``id`` so two runs against the same payload diff cleanly; the
    server's own order is stable but is not this command's contract.
    """
    rows: list[dict[str, Any]] = []
    for key in _ROW_KEYS:
        for row in payload.get(key) or []:
            if isinstance(row, dict) and isinstance(row.get("health"), dict):
                rows.append(row)
    return sorted(rows, key=lambda row: str(row.get("id") or ""))


def _checked_at_text(health: dict[str, Any]) -> str:
    """Epoch milliseconds as UTC ISO-8601, or ``-`` for a row never checked.

    The stored value is an integer from the server's own clock, and it stays
    that way on purpose: a command that reformatted it into "5m ago" would be
    asserting a second reading of the clock, and would make the output
    irreproducible. Age is the caller's arithmetic.
    """
    raw = health.get("checked_at")
    if not isinstance(raw, (int, float)) or isinstance(raw, bool) or raw <= 0:
        return _NOTHING
    try:
        stamp = datetime.fromtimestamp(raw / 1000, tz=timezone.utc)
    except (OverflowError, OSError, ValueError):
        return _NOTHING
    return stamp.isoformat().replace("+00:00", "Z")


def _render_human(payload: dict[str, Any]) -> None:
    rows = _connection_rows(payload)
    typer.echo(f"Connection checks as the server published them ({LLM_PROFILES_PATH}):")
    if not rows:
        typer.echo(
            "No stored connection reported a check. A connection appears here "
            "once it is saved; \"not_checked\" means it has never been checked."
        )
        return
    widths = [
        max(len("id"), *(len(str(row.get("id") or "")) for row in rows)),
        max(len("state"), *(len(str((row["health"] or {}).get("state") or "")) for row in rows)),
        max(len("checked_at (UTC)"), *(len(_checked_at_text(row["health"])) for row in rows)),
    ]
    header = (
        f"{'id':<{widths[0]}}  {'state':<{widths[1]}}  {'checked_at (UTC)':<{widths[2]}}  reason"
    )
    typer.echo(header)
    for row in rows:
        health = row["health"]
        state = str(health.get("state") or "")
        reason = str(health.get("reason") or "")
        marks = []
        if row.get("enabled") is False:
            # Printed because a disabled connection still carries a verdict, and
            # "disabled" is the reason an operator should expect it not to be
            # routed to — it is not a health statement about the provider.
            marks.append("switched off")
        if health.get("state") == "stale":
            marks.append("the connection changed after that check")
        suffix = f"  ({'; '.join(marks)})" if marks else ""
        typer.echo(
            f"{str(row.get('id') or ''):<{widths[0]}}  "
            f"{state:<{widths[1]}}  "
            f"{_checked_at_text(health):<{widths[2]}}  "
            f"{reason or _NOTHING}{suffix}"
        )
    typer.echo(
        f"{len(rows)} connection(s). state describes the last check of that "
        "connection; \"stale\" is not a failure, it means the check no longer "
        "describes what is configured."
    )


#: Rendered under ``llm-profiles list --help``. A script reads the contract from
#: ``--help`` rather than from a document that can drift away from the code.
_HELP_EPILOG = "\n".join(
    [
        "Verdict states (server vocabulary, read here and never renamed):",
        "  ok / warn / error  the last check of this connection found that",
        "  not_checked        this connection has never been checked",
        "  stale              the connection was edited after that check, so the",
        "                     check no longer describes what is configured",
        "",
        "Exit classes:",
        *[f"  {code}  {text}" for code, text in sorted(EXIT_CLASSES.items())],
    ]
)


@app.command("list", epilog=_HELP_EPILOG)
def list_profiles(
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
            "Emit the server's /v1/llm-profiles/ payload verbatim on stdout. "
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
    """List stored provider connections and the verdict of their last check.

    One authenticated GET of /v1/llm-profiles/ — the same endpoint, and the same
    rows, that the Settings → Providers pane reads. Nothing is written and no
    provider is contacted.

    With --json, stdout is that payload unchanged. An automation consumer reads
    profiles[] and disabled_profiles[], and the health object on each connection
    record: ok / warn / error for the last check, not_checked when there has
    never been one, stale when the connection was edited after it.
    """
    del no_input  # the guarantee is structural: nothing below reads stdin
    try:
        payload = fetch_llm_profiles(
            base_url=base_url or None,
            timeout=timeout,
        )
    except SwarmApiStatusError as exc:
        _fail(str(exc), _exit_for_status(exc.status))
    except SwarmApiError as exc:
        # No status: a refused connection, or an answer that was not the JSON
        # object this command needs. Either way the server did not answer.
        _fail(str(exc), EXIT_UNAVAILABLE)
    if as_json:
        # The payload, unchanged. Every field the endpoint publishes is here,
        # including the connection rows' `health`, and nothing was added: a
        # key this command invented would be a second contract to keep.
        typer.echo(json.dumps(payload, indent=2))
        return
    _render_human(payload)


#: Rendered under ``llm-profiles test --help``. The probe's own vocabulary, plus
#: the one fact that decides the exit status and is otherwise easy to miss.
_PROBE_HELP_EPILOG = "\n".join(
    [
        "Verdict states (server vocabulary, read here and never renamed):",
        "  ok / warn / error  the last check of this connection found that",
        "  not_checked        this connection has never been checked",
        "  stale              the connection was edited after that check, so the",
        "                     check no longer describes what is configured",
        "",
        "Exit classes:",
        *[f"  {code}  {text}" for code, text in sorted(EXIT_CLASSES.items())],
        "",
        "A failed check is exit 6, not 4: the request was accepted and the",
        "server measured the connection. Exit 4 means the server refused the",
        "request. Use `llm-profiles list` to read the verdict back after this.",
    ]
)


@app.command("test", epilog=_PROBE_HELP_EPILOG)
def test_profile(
    profile_id: str = typer.Argument(
        ...,
        metavar="PROFILE_ID",
        help=(
            "The stored connection to check, as `llm-profiles list` prints its "
            "id. The server resolves the record itself; this command never "
            "sends a base URL, a credential or a model."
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
        60.0,
        "--timeout",
        help=(
            "Seconds to wait for the one POST this command makes. The default "
            "is longer than list's because this request waits on the provider, "
            "not only on the swarm-api."
        ),
    ),
    as_json: bool = typer.Option(
        False,
        "--json",
        help=(
            "Emit the server's /v1/llm-profiles/test/ payload verbatim on "
            "stdout. Diagnostics, if any, go to stderr."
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
    """Check one stored connection now, over the same endpoint the row button uses.

    One authenticated POST of `/v1/llm-profiles/test/` carrying nothing but the
    record id. The server reads the stored base URL, credential reference and
    model, probes them, and persists the verdict onto the record — so this is
    the write side of what `list` reads, and after it a reload (or a `list`)
    keeps the answer.

    With --json, stdout is the server's payload unchanged, including
    `health_persisted`: whether the verdict reached the record is a separate
    fact from whether the check passed, and a script has to be able to see it.

    Exit 0 when the check passed, 6 when it ran and did not pass, 4 when the
    server refused the request (including an id that is not stored), 3 for auth
    and 5 when the server could not be reached. Stdout is empty on every
    nonzero exit except the measured 6, whose payload *is* the answer.
    """
    del no_input  # the guarantee is structural: nothing below reads stdin
    wanted = str(profile_id or "").strip()
    if not wanted:
        # Measured, not assumed: with an empty id the endpoint takes its
        # *unsaved* branch, probes nothing that was configured and answers 200
        # with `ok: false, error_class: invalid, "base URL is required"`. Exit
        # 6 plus "base URL is required" would describe a server problem for what
        # is a blank argument, and would send the operator to look at a
        # connection that was never touched. Usage, refused before the request.
        _fail(
            "PROFILE_ID is empty. Name the stored connection to check, as "
            "`os-cli llm-profiles list` prints its id.",
            EXIT_USAGE,
        )
    try:
        payload = probe_llm_profile(
            wanted,
            base_url=base_url or None,
            timeout=timeout,
        )
    except SwarmApiStatusError as exc:
        _fail(str(exc), _exit_for_status(exc.status))
    except SwarmApiError as exc:
        # No status: a refused connection, or an answer that was not the JSON
        # object this command needs. Either way the server did not answer.
        _fail(str(exc), EXIT_UNAVAILABLE)
    if as_json:
        typer.echo(json.dumps(payload, indent=2))
    else:
        _render_probe_human(profile_id, payload)
    if not _succeeded(payload):
        # Raised after stdout is complete, because the measurement is the answer
        # and throwing it away to print an exit code would be a worse lie.
        raise typer.Exit(code=EXIT_NOT_SUCCEEDED)


def _render_probe_human(profile_id: str, payload: dict[str, Any]) -> None:
    """The server's own measurement, with the one thing it does not say added.

    ``state``, ``error_class``, ``hint``, ``checked_at`` and
    ``health_persisted`` are all the server's words, read from the payload and
    never renamed or recomputed. The line this adds is about *persistence*,
    which the payload reports but does not explain: a reader who sees
    ``health_persisted: false`` needs to know that the measurement above is
    real and the *remembered* part is not, or they will either re-check forever
    or trust a verdict that will not survive a reload.
    """
    state = str(payload.get("state") or _NOTHING)
    typer.echo(f"Check of stored connection {profile_id!r} ({LLM_PROFILE_PROBE_PATH}):")
    typer.echo(f"state         {state}")
    typer.echo(f"checked_at    {_checked_at_text(payload)}")
    error_class = str(payload.get("error_class") or "")
    hint = str(payload.get("hint") or "")
    typer.echo(f"reason        {error_class or _NOTHING}  {hint}".rstrip())
    if payload.get("health_persisted") is True:
        typer.echo(
            "remembered    yes — the verdict is on the record, so `llm-profiles "
            "list` reports it and a reload keeps it"
        )
    elif payload.get("health_persisted") is False:
        typer.echo(
            "remembered    no — this run measured the connection but did not "
            "store the verdict; the measurement above is still real"
        )
    else:
        typer.echo(
            "remembered    unknown — the server did not say; treat the verdict "
            "above as this run's answer only"
        )


# --- the write side --------------------------------------------------------
#
# `create` / `update` / `delete` bind the endpoints the Settings → Providers pane
# already writes through: `POST /v1/llm-profiles/` (the named upsert that owns
# credentials and connection fields) and `DELETE /v1/llm-profiles/<id>/`. Both
# answers are the endpoint's own payload, and every refusal keeps the exit
# classes above, so `4` still means "the server understood and refused" — which
# is what a `409` on a connection something still names is.


def _base_url_option() -> Any:
    # `None` first, name second, deliberately. `typer.Option("--base-url", ...)`
    # — the shape `routines._base_url_option` uses — leaves this command's
    # *default* as the literal string "--base-url" on the Typer version this
    # repository pins, so an invocation without the flag aimed the request at
    # `--base-url/v1/llm-profiles/` and reported "missing an http:// protocol"
    # instead of using SWARM_API_BASE. Named explicitly, the default is None and
    # the origin ladder is the shared client's. `test_the_origin_flag_defaults
    #_to_nothing` pins it.
    return typer.Option(
        None,
        "--base-url",
        help=(
            "swarm-api origin. Default: SWARM_API_BASE, then the loopback "
            "default. The Bearer token is read from API_AUTH_TOKEN or "
            "SWARM_API_KEY (variable names only). This is the *OS* origin: the "
            "connection's own provider endpoint is --provider-base-url."
        ),
    )


def _timeout_option() -> Any:
    return typer.Option(
        15.0,
        "--timeout",
        help=(
            "Seconds to wait for the one request this command makes. The "
            "connection's own request timeout is a stored field, reachable "
            "through --file, because one flag cannot mean two waits."
        ),
    )


def _json_option(path: str) -> Any:
    return typer.Option(
        False,
        "--json",
        help=(
            f"Emit the server's {path} payload verbatim on stdout. Diagnostics, "
            "if any, go to stderr."
        ),
    )


def _no_input_option() -> Any:
    return typer.Option(
        False,
        "--no-input",
        help=(
            "Declaration, not a mode: this command never reads stdin and never "
            "prompts, so it already runs with stdin closed. Accepted so an "
            "unattended script can state the guarantee."
        ),
    )


def _file_option(action: str) -> Any:
    return typer.Option(
        None,
        "--file",
        help=(
            f"A JSON object holding the {action} body to send, or '-' to read "
            "it from stdin. Explicit flags win over the file for the same key. "
            "Refused together with --no-input. Use this for the stored fields "
            "with no flag of their own (timeout, description, intelligence, "
            "speed, cost, context_length, …)."
        ),
    )


def _read_body(source: str | None, *, no_input: bool) -> dict[str, Any]:
    """The ``--file`` payload: a JSON **object**, or a usage error.

    Same three refusals, reported separately, as ``routines._read_body``: a path
    that does not exist is a wrong path, a file that does not parse is a wrong
    file, and a document that parses to an array or a string is a wrong
    document. None of them is a server problem, so none of them spends a
    request.
    """
    if not source:
        return {}
    if source == "-":
        if no_input:
            _fail("--file - reads stdin, which --no-input forbids.", EXIT_USAGE)
        raw = sys.stdin.read()
        origin = "<stdin>"
    else:
        path = Path(source)
        if not path.is_file():
            _fail(f"--file {source} is not a readable file.", EXIT_USAGE)
        raw = path.read_text(encoding="utf-8")
        origin = source
    try:
        payload = json.loads(raw)
    except ValueError as exc:
        _fail(
            f"--file {origin} is not valid JSON ({exc.__class__.__name__}).",
            EXIT_USAGE,
        )
    if not isinstance(payload, dict):
        _fail(
            f"--file {origin} must hold one JSON object, not a "
            f"{type(payload).__name__}.",
            EXIT_USAGE,
        )
    return payload


def _model_ids(raw: str | None) -> list[str] | None:
    """``--model-ids`` as the endpoint's list, or ``None`` when absent.

    Split on commas and trimmed, and an empty entry dropped rather than stored:
    ``--model-ids ""`` is how an operator clears the allowlist, and the empty
    list is how that is said. Whether a *cleared* allowlist is legal is the
    server's answer — ``llm_connection_policy`` owns that rule, and this does not
    pre-empt it.
    """
    if raw is None:
        return None
    return [entry.strip() for entry in raw.split(",") if entry.strip()]


def _write_body(
    file_source: str | None,
    *,
    no_input: bool,
    model: str | None,
    provider: str | None,
    provider_base_url: str | None,
    api_key_env: str | None,
    model_type: str | None,
    model_ids: str | None,
    prefix_id: str | None,
    enable: bool,
    disable: bool,
    set_default: bool,
    require_change: bool,
) -> dict[str, Any]:
    """Assemble the request body from ``--file`` and the explicit flags.

    Flags win over ``--file`` for the same key: that is the ordinary reading of
    a command line, and the reverse would let the file silently override
    something the operator just typed.

    Nothing is validated here — the record's owner
    (``core.llm_task_routing.persist_named_llm_profile``) is the only validator
    that can see the whole stored config, and it already answers a
    contradictory record with a ``code``. What *is* refused here is a request
    that cannot mean anything: an empty body, and the absent ``model`` the
    endpoint states it requires. Both cost one line of diagnostic instead of a
    round trip, and neither replaces a server rule — see ``_MODEL_REQUIRED_NOTE``.
    """
    body = _read_body(file_source, no_input=no_input)
    for key, value in (
        ("model", model),
        ("provider", provider),
        ("base_url", provider_base_url),
        # The write-side spelling of a credential *reference*: a client names the
        # environment variable, never a key. There is deliberately no `--api-key`
        # here — a secret in argv is a secret in shell history and in every
        # transcript of the command line.
        ("api_key_env", api_key_env),
        ("model_type", model_type),
        ("prefix_id", prefix_id),
    ):
        if value is not None:
            body[key] = value
    ids = _model_ids(model_ids)
    if ids is not None:
        body["model_ids"] = ids
    if enable and disable:
        _fail(
            "--enable and --disable contradict each other; pass the one the "
            "connection should end up in.",
            EXIT_USAGE,
        )
    if enable:
        body["enabled"] = True
    elif disable:
        body["enabled"] = False
    if set_default:
        body["set_default"] = True
    if require_change and not body:
        _fail(
            "nothing to change: pass --model / --provider / --provider-base-url "
            "/ --api-key-env / --model-type / --model-ids / --prefix-id / "
            "--enable / --disable / --set-default, or --file.",
            EXIT_USAGE,
        )
    if not str(body.get("model") or "").strip():
        _fail(_MODEL_REQUIRED_NOTE, EXIT_USAGE)
    return body


#: Why this command asks for ``--model`` itself. The endpoint's store requires
#: it (``persist_named_llm_profile`` answers 400 ``bad_payload`` without one) and
#: it is the one public field the server does *not* carry forward from the stored
#: row — every other field it merges. So this command states the requirement
#: rather than guessing it: it does not read the row first and send the model it
#: found, because ``llm_task_routing`` resolves a profile id that can also be a
#: model alias, and a read-then-write here could write back *another* record's
#: model while reporting the id the operator named. Pass the model you mean, or
#: put it in ``--file``.
_MODEL_REQUIRED_NOTE = (
    "a connection record needs its model: pass --model (or put `model` in "
    "--file). The server requires it too — this command states the requirement "
    "instead of sending a body the store will refuse, and it does not read the "
    "stored row to guess, because the id you named may resolve to a different "
    "record."
)


def _send_write(
    profile_id: str,
    body: dict[str, Any],
    *,
    base_url: str | None,
    timeout: float,
) -> dict[str, Any]:
    """POST the upsert, or turn its failure into the documented exit class.

    One place, so ``create`` and ``update`` cannot drift into disagreeing about
    what a 409 means. The message is the shared client's: the origin (inline
    credentials stripped), the status, the env-var *names*, and the server's own
    sentence for a 400 or 409 — which is how "still referenced by 2 entries"
    and "would claim a model id another connection already publishes" reach an
    unattended caller without this module re-deriving either.
    """
    payload = dict(body)
    payload["id"] = profile_id
    try:
        return upsert_llm_profile(
            payload,
            base_url=base_url or None,
            timeout=timeout,
        )
    except SwarmApiStatusError as exc:
        _fail(str(exc), _exit_for_status(exc.status))
    except SwarmApiError as exc:
        # No status: a refused connection, or an answer that was not the JSON
        # object this command needs. Either way the server did not answer.
        _fail(str(exc), EXIT_UNAVAILABLE)
    raise AssertionError("unreachable: _fail always raises")  # pragma: no cover


def _render_write_human(profile_id: str, sent: list[str]) -> None:
    """What was sent, and where the answer lives. Nothing the server did not say.

    The endpoint's whole collection comes back, and so does ``persisted_to``;
    both belong to ``--json``, which prints the payload verbatim. A human line
    that echoed a filesystem path out of a response would be one more thing to
    redact before a transcript is published.
    """
    typer.echo(f"Wrote connection {profile_id!r} (POST {LLM_PROFILES_PATH}):")
    typer.echo(f"sent         {', '.join(sent) if sent else _NOTHING}")
    typer.echo(
        "read back    os-cli llm-profiles list --json — the same rows the "
        "Settings pane reads"
    )


#: Named in ``delete``'s own ``--json`` help. The literal path is used instead of
#: a formatted row id so the help text cannot print an id the caller did not type.
LLM_PROFILE_DELETE_PATH_TEXT = "/v1/llm-profiles/<id>/"

#: Rendered under ``llm-profiles create/update/delete --help``. The stored
#: fields in the server's own spellings, then the exit table every command in
#: this group publishes.
_WRITE_HELP_EPILOG = "\n".join(
    [
        "The stored fields, in the server's own spellings:",
        "  --model            required by the store; the model id this",
        "                     connection serves",
        "  --provider         vendor key (openai, anthropic, litellm, …)",
        "  --provider-base-url  the connection's own endpoint (JSON `base_url`)",
        "  --api-key-env      the NAME of the env var holding the credential",
        "                     (JSON `api_key_env`); never a key, and no flag",
        "                     here can send one",
        "  --model-type       chat | categorizer; the server normalises it and",
        "                     derives it from the provider when omitted",
        "  --model-ids        comma-separated upstream ids this connection may",
        "                     serve (JSON `model_ids`)",
        "  --prefix-id        model id prefix (JSON `prefix_id`)",
        "  --enable/--disable switch the connection on or off (JSON `enabled`)",
        "  --set-default      also make it the default chat model",
        "Anything else the record publishes — timeout, description,",
        "intelligence, speed, cost, context_length — comes from --file.",
        "",
        "Exit classes:",
        *[f"  {code}  {text}" for code, text in sorted(EXIT_CLASSES.items())],
        "A 409 is exit 4, not 5: the server refused on purpose and nothing was",
        "deleted — a connection something still names, or a model id another",
        "connection already claims. Repoint the dependents, then retry.",
    ]
)


@app.command("create", epilog=_WRITE_HELP_EPILOG)
def create_profile(
    profile_id: str = typer.Argument(
        metavar="PROFILE_ID",
        help=(
            "Id for the new connection, as it will be stored and as "
            "`llm-profiles list` prints it. The server stores it verbatim."
        ),
    ),
    model: str = typer.Option(
        None, "--model", help="Model id this connection serves. Required; see --help."
    ),
    provider: str = typer.Option(
        None, "--provider", help="Vendor key, e.g. openai or litellm."
    ),
    provider_base_url: str = typer.Option(
        None,
        "--provider-base-url",
        help=(
            "This connection's own endpoint (the record's `base_url`). NOT the "
            "OS origin, which is --base-url. Omitted means the record keeps "
            "whatever is stored, or inherits the vendor default server-side."
        ),
    ),
    api_key_env: str = typer.Option(
        None,
        "--api-key-env",
        help=(
            "Name of the environment variable holding this connection's "
            "credential, e.g. ACME_API_KEY. The value is never sent, stored or "
            "printed; the server stores the name and resolves it itself."
        ),
    ),
    model_type: str = typer.Option(
        None,
        "--model-type",
        help="chat or categorizer. The server normalises the vocabulary.",
    ),
    model_ids: str = typer.Option(
        None,
        "--model-ids",
        help="Comma-separated upstream model ids this connection may serve.",
    ),
    prefix_id: str = typer.Option(
        None, "--prefix-id", help="Model id prefix published by this connection."
    ),
    disable: bool = typer.Option(
        False,
        "--disable",
        help="Store the connection switched off (JSON `enabled: false`).",
    ),
    set_default: bool = typer.Option(
        False,
        "--set-default",
        help="Also make this the default chat model. A categorizer is refused.",
    ),
    file: str = _file_option("create"),
    base_url: str | None = _base_url_option(),
    timeout: float = _timeout_option(),
    as_json: bool = _json_option(LLM_PROFILES_PATH),
    no_input: bool = _no_input_option(),
) -> None:
    """Store one new provider/model connection, through the endpoint Settings saves through.
    One authenticated `POST /v1/llm-profiles/` — the named upsert that owns
    credentials, the endpoint and the connection fields, so the WebUI form and
    this command cannot disagree about what a save means. `--set-default` is the
    one flag that also changes the default chat model; the server refuses it for a
    categorizer.
    The credential travels as an environment variable *name*
    (`--api-key-env`), never as a key: there is no flag here that can put a
    secret in a command line.
    With --json, stdout is the server's payload unchanged: the whole connection
    collection as it stands after the write, plus `persisted_to`. Read a single
    record back with `llm-profiles list --json`.
    Exit 0 when stored, 2 for a command line the store could not use (no
    `--model`, an unreadable `--file`, `--file -` together with `--no-input`),
    4 when the server refused — including 409 for a model id another connection
    already claims — 3 for auth and 5 when the server could not be reached.
    """
    body = _write_body(
        file,
        no_input=no_input,
        model=model,
        provider=provider,
        provider_base_url=provider_base_url,
        api_key_env=api_key_env,
        model_type=model_type,
        model_ids=model_ids,
        prefix_id=prefix_id,
        enable=False,
        disable=disable,
        set_default=set_default,
        require_change=False,
    )
    payload = _send_write(profile_id, body, base_url=base_url, timeout=timeout)
    if as_json:
        typer.echo(json.dumps(payload, indent=2))
        return
    _render_write_human(profile_id, sorted(body))


@app.command("update", epilog=_WRITE_HELP_EPILOG)
def update_profile(
    profile_id: str = typer.Argument(
        metavar="PROFILE_ID",
        help="The stored connection to change, as `llm-profiles list` prints it.",
    ),
    model: str = typer.Option(
        None, "--model", help="Model id this connection serves. Required; see --help."
    ),
    provider: str = typer.Option(
        None, "--provider", help="Vendor key, e.g. openai or litellm."
    ),
    provider_base_url: str = typer.Option(
        None,
        "--provider-base-url",
        help=(
            "This connection's own endpoint (the record's `base_url`). NOT the "
            "OS origin, which is --base-url."
        ),
    ),
    api_key_env: str = typer.Option(
        None,
        "--api-key-env",
        help=(
            "Name of the environment variable holding this connection's "
            "credential. Omitted keeps the stored reference — an omitted "
            "credential is never a cleared one."
        ),
    ),
    model_type: str = typer.Option(
        None, "--model-type", help="chat or categorizer."
    ),
    model_ids: str = typer.Option(
        None,
        "--model-ids",
        help="Comma-separated upstream model ids; empty clears the allowlist.",
    ),
    prefix_id: str = typer.Option(
        None, "--prefix-id", help="Model id prefix published by this connection."
    ),
    enable: bool = typer.Option(
        False,
        "--enable",
        help=(
            "Switch the connection on (JSON `enabled: true`). This is the "
            "whole of `enable`; the endpoint has one write for the record, so "
            "there is no second spelling of switching one off."
        ),
    ),
    disable: bool = typer.Option(
        False, "--disable", help="Switch the connection off (JSON `enabled: false`)."
    ),
    set_default: bool = typer.Option(
        False,
        "--set-default",
        help="Also make this the default chat model. A categorizer is refused.",
    ),
    file: str = _file_option("update"),
    base_url: str | None = _base_url_option(),
    timeout: float = _timeout_option(),
    as_json: bool = _json_option(LLM_PROFILES_PATH),
    no_input: bool = _no_input_option(),
) -> None:
    """Change one stored connection, or switch it off and on again.
    The same authenticated `POST /v1/llm-profiles/` as `create`: the endpoint has
    one write for a named record and addresses it by `id`, so this command differs
    only in what it *requires* — at least one field to change, and the `model` the
    store needs. Everything you do not name is carried forward by the server from
    the stored row, including the credential reference and the last check's
    verdict.

    `--disable` / `--enable` are the switch: `os-cli llm-profiles update ID
    --model M --disable` is the whole operation. Switching a connection off is
    configuration, not health — its stored verdict stays exactly where it was, and
    `llm-profiles list` still reports it.

    With --json, stdout is the server's payload unchanged after the write. Exit 0
    when stored, 2 for a command line the store could not use, 4 when the server
    refused (409 included), 3 for auth, 5 unreachable.
    """
    body = _write_body(
        file,
        no_input=no_input,
        model=model,
        provider=provider,
        provider_base_url=provider_base_url,
        api_key_env=api_key_env,
        model_type=model_type,
        model_ids=model_ids,
        prefix_id=prefix_id,
        enable=enable,
        disable=disable,
        set_default=set_default,
        require_change=True,
    )
    payload = _send_write(profile_id, body, base_url=base_url, timeout=timeout)
    if as_json:
        typer.echo(json.dumps(payload, indent=2))
        return
    _render_write_human(profile_id, sorted(body))


@app.command("delete", epilog=_WRITE_HELP_EPILOG)
def delete_profile(
    profile_id: str = typer.Argument(
        metavar="PROFILE_ID",
        help="The stored connection to remove, as `llm-profiles list` prints it.",
    ),
    assume_yes: bool = typer.Option(
        False,
        "--yes",
        help=(
            "Required. This removes the stored record, and an unattended caller "
            "cannot answer a prompt — this command never prompts, in any mode."
        ),
    ),
    base_url: str | None = _base_url_option(),
    timeout: float = _timeout_option(),
    as_json: bool = _json_option(LLM_PROFILE_DELETE_PATH_TEXT),
    no_input: bool = _no_input_option(),
) -> None:
    """Remove one stored connection over DELETE /v1/llm-profiles/<id>/.
    Irreversible, and it takes the record's last-check verdict with it, so it
    requires `--yes`. Nothing is printed on success beyond the confirmation line
    and, with `--json`, the server's own `{id, deleted, persisted_to}` record.

    The server's guard is intact and is not this command's to relax: a connection
    something still names — the default chat model, a task class, a library entry
    — is refused with **409** and the list of dependents, and **nothing is
    deleted**. That is exit 4, with the server's sentence, so a script can tell
    "refused because it is in use" from "the server is unreachable".

    A connection that is not there is **not** silently ignored: the server's 404
    is reported as exit 4, so "removed" and "was never there" stay distinct.
    """
    del no_input  # the guarantee is structural: nothing below reads stdin
    if not assume_yes:
        _fail(
            f"delete removes the stored connection {profile_id!r} and its last "
            "check; pass --yes to confirm (this command never prompts).",
            EXIT_USAGE,
        )
    path = llm_profile_path(profile_id)
    try:
        payload = delete_llm_profile(
            profile_id,
            base_url=base_url or None,
            timeout=timeout,
        )
    except SwarmApiStatusError as exc:
        _fail(str(exc), _exit_for_status(exc.status))
    except SwarmApiError as exc:
        _fail(str(exc), EXIT_UNAVAILABLE)
    if as_json:
        # The server's record, verbatim: it already names the id, that it
        # deleted, and where it wrote. Nothing is synthesised for a 204-shaped
        # answer, because this endpoint publishes one.
        typer.echo(json.dumps(payload, indent=2))
        return
    typer.echo(f"Deleted connection {payload.get('id') or profile_id} (DELETE {path}).")


__all__ = [
    "EXIT_CLASSES",
    "app",
    "create_profile",
    "delete_profile",
    "list_profiles",
    "test_profile",
    "update_profile",
]
