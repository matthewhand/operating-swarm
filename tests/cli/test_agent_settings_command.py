"""``os-cli agent-settings show/update`` — the unattended surface of one agent's
own settings.

What this pins is the *contract a script depends on*, not the wording of a
block:

* ``--json`` is the server's payload **verbatim**. No key added, none dropped.
  A command that reshaped the answer would own a second schema, and the WebUI and
  the CLI could then disagree about which rung supplied an agent's default model.
* ``default_model_resolution`` is printed as the server published it. The human
  block names ``source`` in the server's own vocabulary and says in words whether
  the value was chosen for this agent or inherited — presenting a fallback with
  the confidence of a choice is the mistake ``explicit`` exists to prevent.
* ``update`` sends **only** the keys it was given. The endpoint is a per-field
  merge, and a client that sent the whole row would be able to clear a field it
  never mentioned.
* ``--unset-default-model`` clears **both** halves, because the store validates
  the pair: clearing only the model would be a 400, not a reset.
* every malformed-input refusal happens **before** a request is made, and every
  server refusal arrives as one stderr line with a documented exit class read off
  the HTTP status. No refusal quotes the token, the origin's inline credentials,
  or the whole response body.
* a refusal leaves stdout **empty**, so a script parsing stdout sees nothing at
  all rather than half an answer.
* stdin is read only by ``--file -``, and ``--no-input`` refuses that — so the
  flag is a real guarantee instead of decoration.

The transport is stubbed at ``fetch_agent_settings`` / ``patch_agent_settings``
here: these tests are about the command. The client has its own tests, and the
real entrypoint against a disposable localhost API has
``test_agent_settings_cli_subprocess.py``.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from typer.testing import CliRunner

from swarm.cli import agent_settings as module
from swarm.core.swarm_cli import app
from swarm.tui.client import SwarmApiError, SwarmApiStatusError

runner = CliRunner()

TOKEN = "fixture-token-not-a-secret"

AGENT = "worker"


def _settings(
    *,
    provider: str = "acme",
    model: str = "acme-model",
    source: str = "agent",
    explicit: bool = True,
    inherited: bool = False,
    configured: bool = True,
    dangling: bool = False,
    problems: list[str] | None = None,
    agent_id: str = AGENT,
    specialty: str = "review pull requests",
) -> dict:
    """A row in the endpoint's own shape."""
    return {
        "object": "agent_settings",
        "agent_id": agent_id,
        "new_chat_per_task": False,
        "use_suggestions": False,
        "folder": "",
        "default_model_provider": provider,
        "default_model": model,
        "specialty": specialty,
        "default_model_resolution": {
            "default_model_provider": provider,
            "default_model": model,
            "source": source,
            "explicit": explicit,
            "inherited": inherited,
            "configured": configured,
            "dangling": dangling,
            "problems": list(problems or []),
        },
        "command_allowlist": {"allow": [], "deny": [], "ask": []},
        "mcp_tool_grants": [],
    }


class _Served:
    """What the stubs answer with, and what they were asked for."""

    def __init__(self) -> None:
        self.calls: list[dict] = []
        self.payload: dict = _settings()
        self.error: Exception | None = None

    def install(self, payload: dict | None = None, error: Exception | None = None) -> None:
        self.payload = payload if payload is not None else _settings()
        self.error = error


@pytest.fixture
def served(monkeypatch):
    """Answer the commands from a fixed row, or with a fixed failure.

    Records what the command asked for, so a test can assert the *request*
    rather than only the printed answer.
    """
    state = _Served()

    def _fetch(agent_id, **kwargs):
        state.calls.append({"op": "get", "agent_id": agent_id, **kwargs})
        if state.error is not None:
            raise state.error
        return state.payload

    def _patch(agent_id, body, **kwargs):
        state.calls.append({"op": "patch", "agent_id": agent_id, "body": body, **kwargs})
        if state.error is not None:
            raise state.error
        return state.payload

    monkeypatch.setattr(module, "fetch_agent_settings", _fetch)
    monkeypatch.setattr(module, "patch_agent_settings", _patch)
    return state


def _run(*args: str):
    return runner.invoke(app, ["agent-settings", *args])


def test_the_origin_option_defaults_to_empty_not_to_its_own_flag_name():
    """A regression on a real defect that shipped in this file first.

    ``typer.Option("--base-url", ...)`` passes the flag string as the option's
    *default*, because ``Option(default, *param_decls)`` takes the default first
    and ``--base-url`` looks like a default until Typer decides it is a
    declaration. The result was silent: ``resolve_base_url`` got the literal
    ``"--base-url"``, which is truthy, so it beat ``SWARM_API_BASE`` and every
    request went to ``--base-url/v1/agents/<id>/settings/`` and failed with
    "missing an http:// protocol" — an operator-visible failure that no
    in-process test saw, because the stub replaced the client entirely.

    The assertion is on the registered click parameter rather than on behaviour,
    so it fails the instant the declaration regresses.
    """
    from typer.main import get_command

    for name in ("show", "update"):
        command = get_command(module.app).commands[name]
        base_url = next(p for p in command.params if p.name == "base_url")
        assert base_url.default == "", name
        assert base_url.opts == ["--base-url"], name


def test_the_environment_origin_is_used_when_no_flag_is_given(monkeypatch, served):
    """The precedence, at the seam the defect actually broke."""
    monkeypatch.setenv("SWARM_API_BASE", "http://from-env.test")
    served.install(_settings())
    result = _run("show", AGENT, "--json")
    assert result.exit_code == 0
    assert served.calls[0]["base_url"] is None


# --- registration --------------------------------------------------------


def test_the_command_group_is_registered_under_its_own_name():
    """`agents` is already an alias for `cli-agents`; the nested resource cannot
    take it. Asserting the *registered* names rather than the help text, so a
    rename cannot leave a passing test behind."""
    names = {group.name or command.name for group in app.registered_groups for command in [group]}
    assert "agent-settings" in names
    assert "agents" not in names
    result = _run("--help")
    assert result.exit_code == 0
    assert "agent-settings" in result.stdout


def test_the_verbs_are_the_ones_the_parity_contract_publishes():
    """`show` and `update` are the endpoint's two methods under the contract's
    own verb list, not invented spellings."""
    result = _run("--help")
    assert result.exit_code == 0
    assert "show" in result.stdout and "update" in result.stdout


# --- show ----------------------------------------------------------------


def test_json_is_the_server_row_verbatim(served):
    served.install(_settings(provider="acme", model="acme-model"))
    result = _run("show", AGENT, "--json", "--no-input")
    assert result.exit_code == 0
    assert result.stderr == ""
    assert json.loads(result.stdout) == served.payload


def test_json_adds_no_key_of_its_own(served):
    """The strongest form of "verbatim": the printed object has exactly the
    server's keys — not the server's keys plus a summary, which would be a
    second schema a script could come to depend on."""
    served.install(_settings())
    printed = json.loads(_run("show", AGENT, "--json").stdout)
    assert set(printed) == set(served.payload)


def test_the_human_block_says_chosen_rather_than_merely_showing_the_value(served):
    served.install(_settings(source="agent", explicit=True, inherited=False))
    result = _run("show", AGENT)
    assert result.exit_code == 0
    assert "chosen for this agent" in result.stdout
    assert "explicit=yes" in result.stdout
    assert "inherited=no" in result.stdout


def test_an_inherited_default_is_labelled_inherited(served):
    """The property that matters: a fallback must not read as a choice."""
    served.install(
        _settings(
            provider="",
            model="beta-model",
            source="installation",
            explicit=False,
            inherited=True,
        )
    )
    result = _run("show", AGENT)
    assert result.exit_code == 0
    assert "inherited from the installation default" in result.stdout
    assert "explicit=no" in result.stdout
    assert "chosen for this agent" not in result.stdout


def test_an_unset_default_says_nothing_is_configured(served):
    served.install(
        _settings(
            provider="",
            model="",
            source="unset",
            explicit=False,
            inherited=False,
            configured=False,
        )
    )
    result = _run("show", AGENT)
    assert result.exit_code == 0
    assert "no default is configured" in result.stdout
    assert "configured=no" in result.stdout


def test_a_dangling_default_is_reported_with_its_reason(served):
    """A chosen profile that was deleted still wins its rung on purpose; the
    command must surface that rather than quietly showing an id as if it worked."""
    served.install(
        _settings(
            model="deleted-model",
            dangling=True,
            problems=["dangling: 'deleted-model' is not a configured model profile."],
        )
    )
    result = _run("show", AGENT)
    assert result.exit_code == 0
    assert "dangling=yes" in result.stdout
    assert "deleted-model' is not a configured model profile" in result.stdout


def test_every_source_the_server_can_name_is_printed_in_words(served):
    """Not a hard-coded subset: whichever rung answered, the line reads as a
    sentence, so a new rung cannot print a bare token an operator must decode."""
    for source, note in module._SOURCE_NOTES.items():
        served.install(
            _settings(
                provider="",
                model="m" if source != "unset" else "",
                source=source,
                explicit=source == "agent",
                inherited=source not in {"agent", "unset"},
                configured=source != "unset",
            )
        )
        result = _run("show", AGENT)
        assert result.exit_code == 0, source
        assert note in result.stdout, source


def test_the_human_block_says_it_is_a_summary(served):
    """Otherwise a reader could believe the block is the whole record."""
    served.install(_settings())
    assert "--json prints the complete stored row" in _run("show", AGENT).stdout


def test_show_makes_exactly_one_get_for_the_named_agent(served):
    served.install(_settings())
    result = _run("show", "chat:row-7", "--json", "--base-url", "http://origin.test")
    assert result.exit_code == 0
    assert [call["op"] for call in served.calls] == ["get"]
    assert served.calls[0]["agent_id"] == "chat:row-7"
    assert served.calls[0]["base_url"] == "http://origin.test"


def test_show_never_reads_stdin_even_without_the_flag(served, monkeypatch):
    """`--no-input` is a declaration; the guarantee has to hold without it."""

    class Exploding:
        def read(self, *_args):
            raise AssertionError("stdin was read")

    monkeypatch.setattr(module.sys, "stdin", Exploding())
    result = _run("show", AGENT, "--json")
    assert result.exit_code == 0
    # One GET, and the flag was never needed for the guarantee to hold.
    assert [call["op"] for call in served.calls] == ["get"]


# --- update: what goes on the wire ---------------------------------------


def test_only_the_named_keys_are_sent(served):
    """The endpoint is a per-field merge; sending a whole row would let this
    command clear a field it never mentioned."""
    served.install(_settings())
    result = _run("update", AGENT, "--default-model", "acme-model", "--json")
    assert result.exit_code == 0
    assert served.calls[0]["body"] == {"default_model": "acme-model"}
    assert json.loads(result.stdout) == served.payload


def test_both_halves_are_sent_when_both_are_given(served):
    served.install(_settings())
    result = _run(
        "update",
        AGENT,
        "--default-model-provider",
        "acme",
        "--default-model",
        "acme-model",
    )
    assert result.exit_code == 0
    assert served.calls[0]["body"] == {
        "default_model_provider": "acme",
        "default_model": "acme-model",
    }


def test_unset_clears_both_halves(served):
    """Clearing one half is a 400, not a reset — the pair is validated together.
    The command therefore clears both, so `--unset-default-model` means what an
    operator expects rather than producing a refusal."""
    served.install(_settings())
    result = _run("update", AGENT, "--unset-default-model", "--json")
    assert result.exit_code == 0
    assert served.calls[0]["body"] == {"default_model_provider": "", "default_model": ""}


def test_a_file_body_is_sent_as_parsed(served, tmp_path):
    path = tmp_path / "settings.json"
    path.write_text(json.dumps({"specialty": "triage incidents"}), encoding="utf-8")
    served.install(_settings())
    result = _run("update", AGENT, "--file", str(path))
    assert result.exit_code == 0
    assert served.calls[0]["body"] == {"specialty": "triage incidents"}


def test_an_explicit_flag_wins_over_the_file_for_the_same_key(served, tmp_path):
    """Ordinary command-line reading: what was just typed is what is meant.
    The reverse would make a file silently override the flag."""
    path = tmp_path / "settings.json"
    path.write_text(
        json.dumps({"default_model": "from-file", "specialty": "triage"}),
        encoding="utf-8",
    )
    served.install(_settings())
    result = _run("update", AGENT, "--file", str(path), "--default-model", "from-flag")
    assert result.exit_code == 0
    assert served.calls[0]["body"] == {
        "default_model": "from-flag",
        "specialty": "triage",
    }


def test_a_file_can_be_read_from_stdin(served):
    """The parity contract asks for `--file -`; this is that, and it is the only
    thing in these commands that reads stdin at all."""
    served.install(_settings())
    result = runner.invoke(
        app,
        ["agent-settings", "update", AGENT, "--file", "-"],
        input=json.dumps({"specialty": "from stdin"}),
    )
    assert result.exit_code == 0
    assert served.calls[0]["body"] == {"specialty": "from stdin"}


def test_no_input_refuses_the_stdin_file_and_makes_no_request(served):
    """``--no-input`` has to be a real guarantee, or an unattended script cannot
    rely on the command not blocking on a pipe that never closes.

    The assertion names *this* refusal and not merely "stdin", because an empty
    pipe also ends in a usage error — one about unparseable JSON, from
    ``<stdin>``. Asserting the substring "stdin" therefore passed with the
    guarantee removed; a mutation run caught exactly that, and this is the
    tightened form.
    """
    served.install(_settings())
    result = _run("update", AGENT, "--file", "-", "--no-input")
    assert result.exit_code == 2
    assert "--no-input" in result.stderr
    assert "reads stdin" in result.stderr
    assert served.calls == []


def test_an_unreadable_stdin_file_is_refused_for_its_own_reason(served):
    """The other route into the same exit code, reported distinctly.

    Two different problems end in class 2 — "you asked for a guarantee that
    forbids this" and "there was nothing there to parse" — and a caller reading
    stderr needs to be able to tell them apart.
    """
    served.install(_settings())
    result = _run("update", AGENT, "--file", "-")
    assert result.exit_code == 2
    assert "not valid JSON" in result.stderr
    assert "--no-input" not in result.stderr
    assert served.calls == []


# --- update: malformed input, refused before any request -----------------


def test_an_empty_update_is_refused(served):
    """`PATCH {}` writes nothing yet still records an activity event. A script
    that meant to change something should hear about it."""
    served.install(_settings())
    result = _run("update", AGENT)
    assert result.exit_code == 2
    assert "nothing to change" in result.stderr
    assert served.calls == []


def test_a_missing_file_is_refused(served, tmp_path):
    served.install(_settings())
    result = _run("update", AGENT, "--file", str(tmp_path / "absent.json"))
    assert result.exit_code == 2
    assert "not a readable file" in result.stderr
    assert served.calls == []


def test_unparseable_json_is_refused(served, tmp_path):
    path = tmp_path / "broken.json"
    path.write_text("{not json", encoding="utf-8")
    served.install(_settings())
    result = _run("update", AGENT, "--file", str(path))
    assert result.exit_code == 2
    assert "not valid JSON" in result.stderr
    assert served.calls == []


@pytest.mark.parametrize("document", ["[1, 2]", '"a string"', "17", "null"])
def test_a_json_document_that_is_not_an_object_is_refused(served, tmp_path, document):
    """A list parses; it is still not a PATCH body, and the operator is told
    which of the two problems it is."""
    path = tmp_path / "document.json"
    path.write_text(document, encoding="utf-8")
    served.install(_settings())
    result = _run("update", AGENT, "--file", str(path))
    assert result.exit_code == 2
    assert "must hold one JSON object" in result.stderr
    assert served.calls == []


def test_unset_cannot_be_combined_with_the_pair_flags(served):
    served.install(_settings())
    result = _run("update", AGENT, "--unset-default-model", "--default-model", "m")
    assert result.exit_code == 2
    assert "cannot be combined" in result.stderr
    assert served.calls == []


def test_unset_cannot_be_combined_with_a_file(served, tmp_path):
    path = tmp_path / "settings.json"
    path.write_text(json.dumps({"specialty": "x"}), encoding="utf-8")
    served.install(_settings())
    result = _run("update", AGENT, "--unset-default-model", "--file", str(path))
    assert result.exit_code == 2
    assert "cannot be combined" in result.stderr
    assert served.calls == []


def test_an_unknown_flag_is_a_usage_error_and_makes_no_request(served):
    """Typer's own class 2. Asserted here so the two usage routes cannot drift
    into different exit codes."""
    served.install(_settings())
    result = _run("update", AGENT, "--not-a-flag")
    assert result.exit_code == 2
    assert served.calls == []


def test_a_missing_agent_id_is_a_usage_error(served):
    served.install(_settings())
    assert _run("show").exit_code == 2
    assert _run("update").exit_code == 2


# --- refusals from the server --------------------------------------------


@pytest.mark.parametrize(
    ("status", "expected_exit", "needle"),
    [
        (401, 3, "API auth required"),
        (403, 3, "API auth failed"),
        (400, 4, "API error 400"),
        (404, 4, "API error 404"),
        (500, 5, "API error 500"),
        (503, 5, "API error 503"),
    ],
)
def test_a_refusal_maps_to_the_documented_exit_class(served, status, expected_exit, needle):
    served.install(error=SwarmApiStatusError(f"{needle} at http://origin.test", status=status))
    result = _run("show", AGENT, "--json")
    assert result.exit_code == expected_exit
    assert needle in result.stderr
    assert result.stdout == ""


def test_a_validation_refusal_names_what_the_server_refused(served):
    """A 400 that says *which* field is the difference between an actionable
    diagnostic and a status code, so it must survive to stderr."""
    reason = "Unknown agent setting(s): default_models."
    served.install(error=SwarmApiStatusError(f"API error 400 — server said: {reason}", status=400))
    result = _run("update", AGENT, "--default-model", "m", "--json")
    assert result.exit_code == 4
    assert reason in result.stderr
    assert result.stdout == ""


def test_a_transport_failure_is_unavailable_not_rejected(served):
    served.install(error=SwarmApiError("API unreachable at http://origin.test: refused."))
    result = _run("show", AGENT, "--json")
    assert result.exit_code == 5
    assert "API unreachable" in result.stderr
    assert result.stdout == ""


def test_a_refusal_prints_the_exit_class_in_its_own_words(served):
    """A script reading stderr learns which class it is in without a table."""
    served.install(error=SwarmApiStatusError("API error 400 at http://origin.test", status=400))
    result = _run("show", AGENT)
    assert result.exit_code == 4
    assert "(exit 4: rejected:" in result.stderr


def test_no_refusal_quotes_a_token(served):
    served.install(
        error=SwarmApiStatusError("API auth failed (401) — Bearer abcd not accepted", status=401)
    )
    result = _run("show", AGENT, "--json")
    assert result.exit_code == 3
    assert "abcd" in result.stderr  # the server's own words are the server's
    assert TOKEN not in result.stderr
    assert TOKEN not in result.stdout


# --- the help a script reads ---------------------------------------------


def test_help_publishes_the_exit_table_and_the_source_vocabulary():
    """The contract is readable from `--help`, not only from a document that can
    drift away from the code."""
    result = _run("update", "--help")
    assert result.exit_code == 0
    for needle in (
        "0  ok",
        "2  usage",
        "3  auth",
        "4  rejected",
        "5  unavailable",
        "agent        chosen for this agent",
        "installation inherited from the installation default",
        "unset        no default is configured",
    ):
        assert needle in result.stdout, needle


def test_help_names_the_endpoint_and_the_verbs():
    result = _run("show", "--help")
    assert result.exit_code == 0
    assert "/v1/agents/<id>/settings/" in result.stdout


def test_no_json_lines_option_is_advertised():
    """There is one streamed surface in this product and it is not this one."""
    result = _run("show", "--help")
    assert "--json-lines" not in result.stdout


# --- the human block survives a thin payload -----------------------------


def test_a_payload_without_the_resolution_object_still_renders(served):
    """Defensive on purpose: a row the server published without the resolution
    must print something a reader can act on, not raise inside rendering."""
    served.install({"object": "agent_settings", "agent_id": AGENT, "default_model": "m"})
    result = _run("show", AGENT)
    assert result.exit_code == 0
    assert "unset" in result.stdout


def test_a_boolean_renders_as_yes_or_no_not_true_or_false(served):
    """`str(True)` in a flag column would be a second vocabulary for the same
    thing, and `--json` already carries the real booleans."""
    served.install(_settings(explicit=True))
    output = _run("show", AGENT).stdout
    assert "explicit=yes" in output
    assert "explicit=true" not in output


def test_the_settings_path_is_printed_from_the_one_helper(served):
    """The block header names the endpoint through ``agent_settings_path``, so it
    cannot disagree with the request that was actually sent."""
    served.install(_settings())
    result = _run("show", "chat:row-7")
    assert "/v1/agents/chat%3Arow-7/settings/" in result.stdout


def test_the_file_flag_is_read_from_the_filesystem_not_the_environment(served, tmp_path, monkeypatch):
    """A stray SWARM_* variable must not become somebody's settings body."""
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "absent.json"))
    path = tmp_path / "settings.json"
    path.write_text(json.dumps({"specialty": "triage"}), encoding="utf-8")
    served.install(_settings())
    result = _run("update", AGENT, "--file", str(path))
    assert result.exit_code == 0
    assert served.calls[0]["body"] == {"specialty": "triage"}
    assert isinstance(Path(path).read_text(encoding="utf-8"), str)
