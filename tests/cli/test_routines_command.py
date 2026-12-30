"""``os-cli routines`` — the unattended surface of a seat's routines.

What this pins is the *contract a script depends on*, not the wording of a block:

* ``--json`` is the server's payload **verbatim** for every verb, including the
  collection wrapper and the dry run's ``preview``. No key added, none dropped. A
  command that reshaped the answer would own a second schema, and the WebUI and
  the CLI could then disagree about when a routine fires.
* ``pause``/``resume`` send **exactly** ``{"active": false}`` / ``{"active":
  true}`` — one field, decided by the server. They are not a local toggle layered
  on a read, because the store refuses to arm a routine that still has an unfilled
  ``{{fill_in}}`` slot and only its answer is authoritative.
* ``update`` sends only the keys it was given, so saving an instruction cannot
  clear the name or the trigger. And it has **no way to retarget a seat**: the
  store's whitelist has no ``agent_id``, so a body naming it is a 400 the CLI
  reports rather than a move it performs.
* ``delete`` and ``run`` require ``--yes`` *before* any request. ``run`` is the
  one command that spends a real model turn; ``test`` is the server's dry run and
  must stay the operation automation reaches for.
* every malformed-input refusal happens **before** a request is made, and every
  server refusal arrives as one stderr line with a documented exit class read off
  the HTTP status. No refusal quotes the token, the origin's inline credentials,
  or the whole response body.
* a refusal leaves stdout **empty**, so a script parsing stdout sees nothing at
  all rather than half an answer.
* stdin is read only by ``--file -``, and ``--no-input`` refuses that — so the
  flag is a real guarantee instead of decoration.

The transport is stubbed at the ``swarm.tui.client`` functions here: these tests
are about the command. The client has its own coverage in
``tests/tui/test_client_routines.py``, and the real entrypoint against a
disposable real Django API has ``test_routines_cli_subprocess.py``.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from typer.testing import CliRunner

from swarm.cli import routines as module
from swarm.core.swarm_cli import app
from swarm.tui.client import SwarmApiError, SwarmApiStatusError

runner = CliRunner()

TOKEN = "fixture-token-not-a-real-key"

AGENT = "worker"
OTHER_AGENT = "other-seat"
RID = "r-1"
OTHER_RID = "r-2"


def _routine(
    *,
    routine_id: str = RID,
    agent_id: str = AGENT,
    name: str = "Nightly triage",
    active: bool = True,
    pending_fill: bool = False,
    fill_in_keys: list[str] | None = None,
    instruction: str = "Review open PRs",
    description: str = "",
    model: str = "",
    trigger: dict | None = None,
    history: list[dict] | None = None,
    next_run: str | None = None,
    when_to_run: str = "When a PR merges in a GitHub repo…",
) -> dict:
    """A row in the endpoint's own shape (``views/routines_api._routine_payload``)."""
    return {
        "object": "routine",
        "agent_id": agent_id,
        "id": routine_id,
        "slug": "",
        "name": name,
        "description": description,
        "instruction": instruction,
        "job": instruction,
        "active": active,
        "enabled": active,
        "pending_fill": pending_fill,
        "fill_in_keys": list(fill_in_keys or []),
        "model": model,
        "trigger": trigger
        if trigger is not None
        else {"kind": "github_pr_merged", "owner_repo": "", "event": "merged", "actor": "anyone"},
        "tools": [],
        "tools_explicit": False,
        "memories": None,
        "history": list(history or []),
        "next_run": next_run,
        "when_to_run": when_to_run,
    }


def _collection(*rows: dict) -> dict:
    return {"object": "routine_list", "agent_id": AGENT, "routines": list(rows)}


class _Served:
    """What the stubs answer with, and what they were asked for.

    ``body`` is recorded per call so a test can assert the **request** — which
    fields a verb sent, and which it refused to invent — rather than only the
    printed answer.
    """

    def __init__(self) -> None:
        self.calls: list[dict] = []
        self.payload: dict = _routine()
        self.rows: list[dict] = [_routine()]
        self.error: Exception | None = None
        self.deleted = True

    def install(
        self,
        payload: dict | None = None,
        *,
        rows: list[dict] | None = None,
        error: Exception | None = None,
    ) -> None:
        if payload is not None:
            self.payload = payload
        if rows is not None:
            self.rows = rows
        self.error = error


def _record(state: _Served, op: str, *args, **kwargs):
    state.calls.append({"op": op, "args": args, **kwargs})
    if state.error is not None:
        raise state.error
    if op == "list":
        return _collection(*state.rows)
    if op == "delete":
        return None
    return state.payload


@pytest.fixture
def served(monkeypatch):
    state = _Served()

    def _fetch_routines(agent_id, **kwargs):
        return _record(state, "list", agent_id, **kwargs)

    def _fetch_routine(agent_id, routine_id, **kwargs):
        return _record(state, "get", agent_id, routine_id, **kwargs)

    def _create(agent_id, body, **kwargs):
        return _record(state, "create", agent_id, body=body, **kwargs)

    def _patch(agent_id, routine_id, body, **kwargs):
        return _record(state, "patch", agent_id, routine_id, body=body, **kwargs)

    def _delete(agent_id, routine_id, **kwargs):
        return _record(state, "delete", agent_id, routine_id, **kwargs)

    def _test_run(agent_id, routine_id, **kwargs):
        return _record(state, "test_run", agent_id, routine_id, **kwargs)

    def _run_now(agent_id, routine_id, **kwargs):
        return _record(state, "run_now", agent_id, routine_id, **kwargs)

    monkeypatch.setattr(module, "fetch_routines", _fetch_routines)
    monkeypatch.setattr(module, "fetch_routine", _fetch_routine)
    monkeypatch.setattr(module, "create_routine", _create)
    monkeypatch.setattr(module, "patch_routine", _patch)
    monkeypatch.setattr(module, "delete_routine", _delete)
    monkeypatch.setattr(module, "test_run_routine", _test_run)
    monkeypatch.setattr(module, "run_now_routine", _run_now)
    return state


def _run(*args: str, **kwargs):
    return runner.invoke(app, ["routines", *args], **kwargs)


# --- registration and naming -------------------------------------------------


def test_the_command_group_is_registered_under_the_resource_own_name():
    """`os-cli skills` is a local directory scan, not `GET /v1/skills/`, so it
    never named this resource and must not be made to."""
    names = {group.name or command.name for group in app.registered_groups for command in [group]}
    assert "routines" in names
    assert "skills" not in names
    result = _run("--help")
    assert result.exit_code == 0
    assert "routines" in result.stdout


@pytest.mark.parametrize(
    "verb",
    ["list", "show", "create", "update", "pause", "resume", "delete", "test", "run"],
)
def test_every_verb_of_the_contract_is_registered(verb):
    """Asserted on the registered names rather than the help text, so a rename
    cannot leave a passing test behind. These are the endpoint's own methods
    under interface-parity §2's verb list plus its two explicit actions."""
    from typer.main import get_command

    assert verb in get_command(module.app).commands


def test_the_verbs_match_the_endpoints_they_bind():
    """Each verb names the REST operation it is, so a reader of `--help` can map
    it to the endpoint without reading this file.

    Read per verb rather than from the group summary: the summary is rendered by
    ``rich``, which wraps at the terminal width, and a wrapped path would fail a
    substring assertion for a reason that has nothing to do with the command.
    """
    expectations = {
        "list": "GET /v1/agents/<id>/routines/",
        "show": "GET /v1/agents/<id>/routines/<rid>/",
        "create": "POST /v1/agents/<id>/routines/",
        "update": "PATCH /v1/agents/<id>/routines/<rid>/",
        "delete": "DELETE /v1/agents/<id>/routines/<rid>/",
        "test": "test-run",
        "run": "run-now",
    }
    for verb, expected in expectations.items():
        result = _run(verb, "--help", env={"COLUMNS": "400"})
        assert result.exit_code == 0, verb
        assert expected in " ".join(result.stdout.split()), verb


def test_the_exit_table_in_help_excludes_the_class_this_group_cannot_return():
    """`llm_profiles` also publishes 6 ("the check ran and did not pass"), which
    no routine operation can produce. Advertising a code a script could never
    observe is worse than not advertising it.

    The check is structural — it reads the same filtered list the epilog is built
    from — rather than a substring, which would also pass on a comment.
    """
    assert module._OWN_EXIT_CLASSES == [
        f"  {code}  {text}"
        for code, text in sorted(module.EXIT_CLASSES.items())
        if code
        in (module.EXIT_OK, module.EXIT_USAGE, module.EXIT_AUTH, module.EXIT_REJECTED, module.EXIT_UNAVAILABLE)
    ]
    assert "6" not in module._OWN_EXIT_CLASSES[0].split()[0]
    result = _run("list", "--help")
    assert result.exit_code == 0
    assert "unavailable: the server could not answer at all" in result.stdout


# --- verbatim output ---------------------------------------------------------


def test_list_json_is_the_servers_collection_verbatim(served):
    served.install(rows=[_routine()])
    result = _run("list", AGENT, "--json", "--no-input")
    assert result.exit_code == 0
    assert result.stderr == ""
    printed = json.loads(result.stdout)
    assert printed == _collection(_routine())
    assert printed["object"] == "routine_list"


def test_list_json_adds_no_key_of_its_own(served):
    """The strongest form of "verbatim": the printed object has exactly the
    server's keys, not the server's keys plus a summary — which would be a second
    schema a script could come to depend on."""
    served.install(rows=[_routine()])
    printed = json.loads(_run("list", AGENT, "--json").stdout)
    assert set(printed) == set(_collection(_routine()))


def test_show_json_is_the_servers_row_verbatim(served):
    served.install(_routine())
    result = _run("show", AGENT, RID, "--json", "--no-input")
    assert result.exit_code == 0
    assert result.stderr == ""
    assert json.loads(result.stdout) == served.payload


def test_the_dry_run_json_keeps_the_servers_preview_object(served):
    """`preview` is where the server says what did *not* happen. Dropping it
    would turn a dry run into an unqualified answer."""
    served.install({**served.payload, "object": "routine_dry_run", "dry_run": True, "preview": {"dry_run": True, "side_effects": "none", "prompt": "Review open PRs"}})
    result = _run("test", AGENT, RID, "--json")
    assert result.exit_code == 0
    printed = json.loads(result.stdout)
    assert printed["preview"]["side_effects"] == "none"
    assert printed["dry_run"] is True


# --- the human block says what it means --------------------------------------


def test_an_armed_routine_is_described_in_words_not_just_a_boolean(served):
    served.install(_routine(active=True))
    result = _run("show", AGENT, RID)
    assert result.exit_code == 0
    assert "active        yes" in result.stdout
    assert "armed: its trigger can fire it" in result.stdout


def test_a_paused_routine_says_paused(served):
    """The property that matters: a reader must not have to know that `false`
    means "will not fire"."""
    served.install(_routine(active=False))
    result = _run("show", AGENT, RID)
    assert result.exit_code == 0
    assert "active        no" in result.stdout
    assert "paused: its trigger will not fire it" in result.stdout
    assert "armed: its trigger can fire it" not in result.stdout


def test_an_empty_history_is_never_reported_as_a_success(served):
    """`history` is the only place an outcome is persisted. An empty list means
    no run has been recorded, which is a different sentence from "it worked"."""
    served.install(_routine(history=[]))
    result = _run("show", AGENT, RID)
    assert result.exit_code == 0
    assert "no run has been recorded" in result.stdout
    assert "status=success" not in result.stdout


def test_a_recorded_run_is_reported_with_its_own_status(served):
    served.install(
        _routine(
            history=[
                {
                    "id": "h-1",
                    "ran_at": "2026-10-03T10:00:00Z",
                    "status": "error",
                    "source": "run_now",
                }
            ]
        )
    )
    result = _run("show", AGENT, RID)
    assert result.exit_code == 0
    assert "status=error" in result.stdout
    assert "source=run_now" in result.stdout


def test_a_pending_fill_routine_names_the_slots_that_block_arming(served):
    served.install(_routine(pending_fill=True, fill_in_keys=["owner_repo"]))
    result = _run("show", AGENT, RID)
    assert result.exit_code == 0
    assert "unfilled: owner_repo" in result.stdout
    assert "refuses to arm it until fill-ins are supplied" in result.stdout


def test_the_human_block_prints_the_servers_own_when_to_run(served):
    """The human row has to answer "when does this fire?" without a reader
    translating a trigger block, and the sentence must be the *server's*, not
    this module's re-description of the trigger.

    Pinned because the mutation that removed this line from `_render_row` left
    all 113 tests in this area green: `--help` documents `when_to_run` as part of
    the human vocabulary (``_HELP_EPILOG``), but no assertion read it back.
    """
    served.install(
        _routine(when_to_run="When a PR merges in acme/widgets…"),
        rows=[_routine(when_to_run="When a PR merges in acme/widgets…")],
    )
    shown = _run("show", AGENT, RID)
    assert shown.exit_code == 0
    assert "when_to_run" in shown.stdout
    assert "When a PR merges in acme/widgets…" in shown.stdout

    listed = _run("list", AGENT)
    assert listed.exit_code == 0
    assert "when_to_run" in listed.stdout
    assert "When a PR merges in acme/widgets…" in listed.stdout


def test_a_missing_when_to_run_prints_the_servers_placeholder_not_a_blank(served):
    """`when_to_run` is the server's summary, so this command has none of its
    own. An absent one is stated, not rendered as an empty line a reader could
    take for a blank schedule."""
    served.install(_routine(when_to_run=""))
    result = _run("show", AGENT, RID)
    assert result.exit_code == 0
    assert "when_to_run   -" in result.stdout


def test_an_empty_list_says_what_to_do_next_rather_than_printing_nothing(served):
    served.install(rows=[])
    result = _run("list", AGENT)
    assert result.exit_code == 0
    assert "No routines stored for this seat" in result.stdout
    assert "routines create" in result.stdout


def test_the_human_block_says_it_is_a_summary(served):
    """Otherwise a reader could believe the block is the whole record."""
    served.install(_routine())
    assert "--json prints every stored field unchanged" in _run("show", AGENT, RID).stdout
    assert "--json prints every stored field unchanged" in _run("list", AGENT).stdout


def test_the_dry_run_block_prints_the_servers_own_no_side_effects_statement(served):
    """The server's `side_effects` and `note`, not this module's adjective for
    them — the sentence a reader relies on must be the one the store owns."""
    served.install(
        {
            **served.payload,
            "object": "routine_dry_run",
            "dry_run": True,
            "preview": {
                "dry_run": True,
                "side_effects": "none",
                "note": "Dry-run preview. No messages sent, no PRs merged, instruction not executed.",
                "would_run_if_triggered": True,
                "model": "acme-model",
                "prompt": "Review open PRs",
                "trigger_match": {"summary": "When a PR merges in a GitHub repo…"},
            },
        }
    )
    result = _run("test", AGENT, RID)
    assert result.exit_code == 0
    assert "side_effects  none" in result.stdout
    assert "Dry-run preview. No messages sent, no PRs merged, instruction not executed." in result.stdout
    assert "would_run     yes" in result.stdout
    assert "prompt        Review open PRs" in result.stdout


# --- the requests ------------------------------------------------------------


def test_list_makes_exactly_one_get_for_the_named_seat(served):
    served.install(rows=[_routine()])
    result = _run("list", "chat:row-7", "--json", "--base-url", "http://origin.test")
    assert result.exit_code == 0
    assert [call["op"] for call in served.calls] == ["list"]
    assert served.calls[0]["args"] == ("chat:row-7",)
    assert served.calls[0]["base_url"] == "http://origin.test"


def test_show_sends_both_identifiers_and_neither_as_a_flag(served):
    """`agent_id` is the collection path and the routine id is the row: both are
    positional, per interface-parity §2, so a caller cannot pass one and be
    silently served the other."""
    served.install(_routine())
    result = _run("show", AGENT, RID, "--json")
    assert result.exit_code == 0
    assert served.calls[0]["args"] == (AGENT, RID)


def test_create_sends_only_what_was_asked_for(served):
    served.install(_routine())
    result = _run("create", AGENT, "--name", "Nightly triage", "--json")
    assert result.exit_code == 0
    assert served.calls[0]["body"] == {"name": "Nightly triage"}
    assert json.loads(result.stdout) == served.payload


def test_create_reads_a_whole_trigger_from_a_file(served):
    """The contract's own guidance: a nested request is one JSON document, not a
    dozen flags that can only approximate it."""
    served.install(_routine())
    body = {
        "name": "Sweep",
        "instruction": "Triage",
        "trigger": {"kind": "interval", "every_seconds": 900, "channel": "#ops"},
    }
    file_path = _write_json(body)
    result = _run("create", AGENT, "--file", str(file_path), "--json")
    assert result.exit_code == 0
    assert served.calls[0]["body"] == body


def test_explicit_flags_win_over_the_file_for_the_same_key(served):
    """The ordinary reading of a command line. The reverse would let a file
    silently override something the operator just typed."""
    served.install(_routine())
    file_path = _write_json({"name": "From file", "description": "kept"})
    result = _run("create", AGENT, "--file", str(file_path), "--name", "Typed", "--json")
    assert result.exit_code == 0
    assert served.calls[0]["body"] == {"name": "Typed", "description": "kept"}


def test_allow_duplicate_is_absent_unless_asked_for(served):
    """The store's duplicate refusal (#1316) is the default; a deliberate copy
    is the exception and must be an explicit ask."""
    served.install(_routine())
    _run("create", AGENT, "--name", "Nightly triage", "--json")
    assert "allow_duplicate" not in served.calls[0]["body"]
    _run("create", AGENT, "--name", "Nightly triage", "--allow-duplicate", "--json")
    assert served.calls[1]["body"]["allow_duplicate"] is True


def test_update_sends_a_merge_not_a_replace(served):
    """The endpoint is a per-field merge; sending a whole row would let this
    command clear a field it never mentioned."""
    served.install(_routine())
    result = _run("update", AGENT, RID, "--instruction", "Review merged PRs", "--json")
    assert result.exit_code == 0
    assert served.calls[0]["body"] == {"instruction": "Review merged PRs"}


def test_update_has_no_flag_that_could_retarget_a_saved_seat(served):
    """A-060's read-only seat is a *server* contract: `agent_id` is not in the
    patch whitelist. The CLI must offer no way to ask for it, so the shape of the
    command cannot drift into a move the store would answer with 400.

    Only **options** are collected. The seat is a positional *argument* on every
    verb — that is the collection path, not a settable field — so including
    argument names here would make this test pass or fail for the wrong reason.
    """
    from typer.main import get_command

    opts: set[str] = set()
    option_names: set[str] = set()
    argument_names: set[str] = set()
    for verb in ("create", "update", "pause", "resume", "delete", "test", "run"):
        command = get_command(module.app).commands[verb]
        for param in command.params:
            if type(param).__name__ == "TyperArgument":
                argument_names.add(param.name)
                continue
            option_names.add(param.name)
            opts.update(param.opts)
    assert "--agent-id" not in opts
    assert "--seat" not in opts
    assert "--move-to" not in opts
    assert "--to-agent" not in opts
    # The seat and the routine id are paths, so they are always positional.
    assert "agent_id" in argument_names
    assert "agent_id" not in option_names
    assert "routine_id" in argument_names
    assert "routine_id" not in option_names
    # And the flags that do exist are the flat body fields the store accepts.
    assert "--instruction" in opts
    assert "--name" in opts
    assert "--file" in opts


def test_pause_sends_only_the_active_field(served):
    served.install(_routine(active=False))
    result = _run("pause", AGENT, RID, "--json")
    assert result.exit_code == 0
    assert served.calls[0]["op"] == "patch"
    assert served.calls[0]["body"] == {"active": False}


def test_resume_sends_only_the_active_field(served):
    served.install(_routine(active=True))
    result = _run("resume", AGENT, RID, "--json")
    assert result.exit_code == 0
    assert served.calls[0]["body"] == {"active": True}


def test_pause_does_not_need_to_read_the_row_first(served):
    """A read-then-write would be a lost update waiting for a second writer: the
    server merges `active` under its own store lock."""
    served.install(_routine(active=False))
    result = _run("pause", AGENT, RID, "--json")
    assert result.exit_code == 0
    assert [call["op"] for call in served.calls] == ["patch"]


@pytest.mark.parametrize(
    ("verb", "requested"),
    [("pause", False), ("resume", True)],
)
def test_a_server_that_stored_the_other_state_is_not_reported_as_success(
    served, verb, requested
):
    """The command prints the **stored** row, so a 200 that disagrees with the
    request has to be a failure rather than a claim.

    It cannot happen against this store — it merges under its own lock and answers
    from the row it wrote — which is exactly why it is worth pinning: the printed
    state is the property a script branches on, and "it said ok" is not the same
    answer as "the row holds what I asked for".
    """
    served.install(_routine(active=not requested))
    result = _run(verb, AGENT, RID, "--json")
    assert result.exit_code == module.EXIT_REJECTED
    assert "The server stored active=" in result.stderr


def test_delete_sends_exactly_the_delete(served):
    result = _run("delete", AGENT, RID, "--yes", "--json")
    assert result.exit_code == 0
    assert [call["op"] for call in served.calls] == ["delete"]
    assert served.calls[0]["args"] == (AGENT, RID)


def test_delete_json_names_only_what_the_status_already_established(served):
    """The endpoint answers 204 No Content. The machine record must therefore
    carry no routine fields — nothing here read the row first, and inventing a
    body the server never sent would be a claim it never made."""
    result = _run("delete", AGENT, RID, "--yes", "--json")
    assert result.exit_code == 0
    assert json.loads(result.stdout) == {
        "object": "routine_deleted",
        "agent_id": AGENT,
        "routine_id": RID,
        "deleted": True,
    }


def test_test_calls_the_dry_run_and_never_the_live_fire(served):
    """The one property that makes unattended use safe: `test` must not be able
    to reach `run-now`, which spends a real turn."""
    served.install({**served.payload, "dry_run": True, "preview": {"side_effects": "none"}})
    result = _run("test", AGENT, RID, "--json")
    assert result.exit_code == 0
    assert [call["op"] for call in served.calls] == ["test_run"]


def test_run_requires_yes_and_then_sends_the_live_fire(served):
    served.install(_routine())
    result = _run("run", AGENT, RID, "--yes", "--json")
    assert result.exit_code == 0
    assert [call["op"] for call in served.calls] == ["run_now"]


def test_run_without_yes_makes_no_request(served):
    """A real model turn is spent by this call, and an unattended caller cannot
    answer a prompt. So the refusal has to happen locally."""
    result = _run("run", AGENT, RID)
    assert result.exit_code == module.EXIT_USAGE
    assert served.calls == []
    assert "routines test" in result.stderr


def test_delete_without_yes_makes_no_request(served):
    """It takes the row's history with it and there is no undelete."""
    result = _run("delete", AGENT, RID)
    assert result.exit_code == module.EXIT_USAGE
    assert served.calls == []
    assert "recorded history" in result.stderr


# --- refusals ----------------------------------------------------------------


def test_a_refused_credential_is_the_auth_class_and_stdout_stays_empty(served):
    served.install(error=SwarmApiStatusError("API auth failed (403)", status=403))
    result = _run("list", AGENT, "--json")
    assert result.exit_code == module.EXIT_AUTH
    assert result.stdout == ""
    assert "exit 3: auth" in result.stderr


def test_a_server_that_cannot_answer_is_the_unavailable_class(served):
    served.install(error=SwarmApiError("API unreachable at http://origin.test/v1/..."))
    result = _run("list", AGENT, "--json")
    assert result.exit_code == module.EXIT_UNAVAILABLE
    assert result.stdout == ""
    assert "exit 5: unavailable" in result.stderr


def test_an_absent_routine_is_the_rejected_class_not_a_silent_success(served):
    """`delete` is where "already gone" and "never existed" have to stay
    different answers."""
    served.install(error=SwarmApiStatusError('API error 404 — server said: Routine not found.', status=404))
    result = _run("delete", AGENT, "no-such-routine", "--yes", "--json")
    assert result.exit_code == module.EXIT_REJECTED
    assert result.stdout == ""
    assert "Routine not found." in result.stderr


def test_the_servers_own_refusal_sentence_reaches_the_operator(served):
    """The unfilled-fill_ins refusal names the slots. A status code alone is not
    actionable, so the reason the server sent must survive the hop."""
    served.install(
        error=SwarmApiStatusError(
            "API error 400 — server said: Cannot enable while fill-ins remain: owner_repo.",
            status=400,
        )
    )
    result = _run("resume", AGENT, RID)
    assert result.exit_code == module.EXIT_REJECTED
    assert "Cannot enable while fill-ins remain: owner_repo." in result.stderr


def test_a_refusal_never_quotes_the_token_or_the_whole_body(served, monkeypatch):
    """The credential is in the environment, and a diagnostic is what lands in a
    terminal scrollback and in any transcript pasted from it. The refusal must
    therefore not carry it — and must not carry the body either, since a routine
    row holds an instruction and a memory document."""
    monkeypatch.setenv("API_AUTH_TOKEN", TOKEN)
    served.install(
        error=SwarmApiStatusError(
            "API auth failed (401) — the Bearer token sent is not accepted. "
            "Set API_AUTH_TOKEN or SWARM_API_KEY (env-var names only).",
            status=401,
        )
    )
    result = _run("show", AGENT, RID, "--json")
    assert result.exit_code == module.EXIT_AUTH
    assert TOKEN not in result.stderr
    assert TOKEN not in result.stdout
    assert "Traceback" not in result.stderr
    # The variable *name* is what an operator needs; the value is not.
    assert "API_AUTH_TOKEN" in result.stderr


def test_a_refusal_stays_one_line(served):
    """A CLI diagnostic is not a transcript: the exit class follows on the same
    line so a script reading stderr sees the reason and the code together."""
    served.install(error=SwarmApiStatusError("API error 400 — server said: nope.", status=400))
    result = _run("update", AGENT, RID, "--name", "x")
    assert result.exit_code == module.EXIT_REJECTED
    assert len(result.stderr.strip().splitlines()) == 1


# --- stdin is only read by --file - -----------------------------------------


@pytest.mark.parametrize(
    ("verb", "stored_active"),
    [
        ("list", True),
        ("show", True),
        ("pause", False),
        ("resume", True),
        ("test", True),
    ],
)
def test_the_reading_verbs_never_read_stdin_even_without_the_flag(
    served, monkeypatch, verb, stored_active
):
    """`--no-input` is a declaration; the guarantee has to hold without it.

    ``pause`` is answered with an already-paused row, which is what a real store
    returns for it — a stub that answered with an armed row would fail this test
    for a reason that has nothing to do with stdin.
    """

    class Exploding:
        def read(self, *_args):
            raise AssertionError("stdin was read")

    monkeypatch.setattr(module.sys, "stdin", Exploding())
    if verb == "list":
        served.install(rows=[_routine(active=stored_active)])
    else:
        served.install(_routine(active=stored_active))
    args = (AGENT,) if verb == "list" else (AGENT, RID)
    result = _run(verb, *args, "--json")
    assert result.exit_code == 0, (verb, result.stderr)
    assert served.calls, verb


def test_file_dash_is_refused_under_no_input(served):
    result = _run("create", AGENT, "--file", "-", "--no-input")
    assert result.exit_code == module.EXIT_USAGE
    assert served.calls == []
    assert "--no-input forbids" in result.stderr


def test_file_dash_is_the_only_way_stdin_is_read(served):
    """And it is read exactly once, as one JSON object — not line by line and not
    after a prompt."""
    served.install(_routine())
    result = _run(
        "create", AGENT, "--file", "-", "--json", input='{"name": "From stdin"}'
    )
    assert result.exit_code == 0, result.stderr
    assert served.calls[0]["body"] == {"name": "From stdin"}


# --- malformed input is refused before any request ---------------------------


@pytest.mark.parametrize(
    ("argv", "reason"),
    [
        (("create", AGENT, "--file", "/nonexistent/routine.json"), "not a readable file"),
        (("update", AGENT, RID, "--file", "/nonexistent/routine.json"), "not a readable file"),
    ],
)
def test_a_missing_file_is_a_usage_error_not_a_server_problem(served, argv, reason):
    result = _run(*argv)
    assert result.exit_code == module.EXIT_USAGE
    assert served.calls == []
    assert reason in result.stderr


def test_a_file_that_is_not_json_is_a_usage_error(served, tmp_path):
    bad = tmp_path / "routine.json"
    bad.write_text("{not json", encoding="utf-8")
    result = _run("create", AGENT, "--file", str(bad))
    assert result.exit_code == module.EXIT_USAGE
    assert served.calls == []
    assert "not valid JSON" in result.stderr


def test_a_file_that_is_not_an_object_is_a_usage_error(served, tmp_path):
    """A JSON array parses; it is still the wrong document for a request body,
    and saying so is cheaper than a server round trip."""
    bad = tmp_path / "routine.json"
    bad.write_text('["name"]', encoding="utf-8")
    result = _run("create", AGENT, "--file", str(bad))
    assert result.exit_code == module.EXIT_USAGE
    assert served.calls == []
    assert "must hold one JSON object" in result.stderr


def test_update_with_nothing_to_change_is_a_usage_error(served):
    """A `PATCH {}` writes nothing while still recording an activity event, and
    a script that meant to change something should hear about it."""
    result = _run("update", AGENT, RID)
    assert result.exit_code == module.EXIT_USAGE
    assert served.calls == []
    assert "nothing to change" in result.stderr


def test_create_with_nothing_to_create_is_a_usage_error(served):
    result = _run("create", AGENT)
    assert result.exit_code == module.EXIT_USAGE
    assert served.calls == []
    assert "nothing to create" in result.stderr


def test_the_environment_origin_is_used_when_no_flag_is_given(monkeypatch, served):
    """The precedence, at the seam a declaration mistake would break."""
    monkeypatch.setenv("SWARM_API_BASE", "http://from-env.test")
    served.install(rows=[_routine()])
    result = _run("list", AGENT, "--json")
    assert result.exit_code == 0
    assert served.calls[0]["base_url"] is None


def test_the_origin_option_defaults_to_empty_not_to_its_own_flag_name():
    """A regression pin for a real defect that shipped in the sibling module:
    `typer.Option("--base-url", ...)` can pass the flag string as the option's
    *default*, which `resolve_base_url` would then treat as a truthy origin and
    send every request to `--base-url/v1/...`. Asserted on the registered click
    parameter, so it fails the instant a declaration regresses."""
    from typer.main import get_command

    for name in get_command(module.app).commands:
        command = get_command(module.app).commands[name]
        base_url = next((p for p in command.params if p.name == "base_url"), None)
        assert base_url is not None, name
        assert base_url.default == "", name
        assert base_url.opts == ["--base-url"], name


# --- small local helpers -----------------------------------------------------


def _write_json(payload: dict) -> Path:
    import tempfile

    handle = tempfile.NamedTemporaryFile(
        "w", suffix=".json", delete=False, encoding="utf-8"
    )
    json.dump(payload, handle)
    handle.close()
    return Path(handle.name)
