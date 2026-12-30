"""``os-cli llm-profiles create / update / delete`` — the CLI write binding.

The WebUI Settings pane already saves and removes a connection through
``POST /v1/llm-profiles/`` and ``DELETE /v1/llm-profiles/<id>/``; before this,
an unattended caller could read a connection (``list``) and cause a check
(``test``) but could not store, change or remove one. The parity contract names
the missing spelling (``interface-parity.md`` §2: ``os-cli llm-profiles update
ID``), and this file pins the binding that answers it.

What is proved here, and what each shape can honestly claim:

* **The body is the endpoint's body.** Every field travels under the server's own
  spelling (``base_url``, ``api_key_env``, ``model_ids``, ``prefix_id``,
  ``enabled``, ``set_default``), and ``--file`` carries anything with no flag of
  its own. A renamed field would be a second schema for the Settings form and the
  CLI to disagree about.
* **The credential is a reference, never a value.** There is no flag that can put
  a key on a command line — asserted structurally, from the registered options,
  not from a help substring.
* **The exit class is the load-bearing part.** ``2`` is a command line the store
  could not use and spends no request; ``4`` is the server refusing on purpose,
  409 included, with the server's own sentence; ``5`` is no answer at all. A
  refused delete that printed ``5`` would tell a script the swarm-api is down when
  the truth is that a default model still points at the record.
* **Nothing is validated twice.** ``model_type`` and every other field travel as
  typed: the record's owner is the only validator that can see the whole stored
  config, and a client-side copy could only disagree with it.
* **``delete`` never prompts.** It requires ``--yes`` and makes no request without
  it, in every mode, so ``--no-input`` is a true declaration.

Limits, stated here so nothing above over-claims:

* the transport is **stubbed** at ``upsert_llm_profile`` / ``delete_llm_profile``;
  the request bodies, the exit classes and the rendered output are what is under
  test, not the server;
* no live deployment, no provider, no paid model call and no credential is used
  or printed anywhere in this file. The only bearer is the literal fixture value.
* the real entrypoint against a real Django server that persisted the rows itself
  is ``tests/cli/test_llm_profiles_write_cli_subprocess.py``.
"""

from __future__ import annotations

import json
import re

import pytest
from typer.testing import CliRunner

from swarm.cli import llm_profiles as module
from swarm.core.swarm_cli import app
from swarm.tui.client import SwarmApiError, SwarmApiStatusError

runner = CliRunner()

TOKEN = "fixture-token-not-a-real-key"

STORED = {
    "object": "llm_profiles",
    "profiles": [{"id": "acme", "object": "llm_profile", "model": "acme-model"}],
    "disabled_profiles": [],
    "persisted_to": "state/swarm_config.json",
}

DELETED = {"id": "acme", "deleted": True, "persisted_to": "state/swarm_config.json"}

IN_USE = {
    "error": (
        "LLM profile 'acme' is still referenced by 1 configuration entry. "
        "Repoint or remove them first — nothing was deleted."
    ),
    "code": "profile_in_use",
    "profile": "acme",
    "dependents": [{"source": "settings", "key": "default_llm_profile"}],
}


def _refusal(status: int, payload: dict) -> SwarmApiStatusError:
    return SwarmApiStatusError(
        f"API error {status} at http://swarm-api.test/v1/llm-profiles/ "
        f"— server said: {payload['error']}",
        status=status,
    )


@pytest.fixture
def writes(monkeypatch):
    """Record what the command asked the shared client to send, and answer it.

    One fixture for both verbs so ``create``/``update``/``delete`` are pinned
    against the same seam: a body assembled by the command, a verb and path
    chosen by the transport.
    """
    calls: list[dict] = []

    def install(*, upsert=STORED, delete=DELETED, error: Exception | None = None):
        def fake_upsert(body, **kwargs):
            calls.append({"verb": "upsert", "body": body, **kwargs})
            if error is not None:
                raise error
            return upsert

        def fake_delete(profile_id, **kwargs):
            calls.append({"verb": "delete", "profile_id": profile_id, **kwargs})
            if error is not None:
                raise error
            return delete

        monkeypatch.setattr(module, "upsert_llm_profile", fake_upsert)
        monkeypatch.setattr(module, "delete_llm_profile", fake_delete)
        return calls

    return install


def _run(args: list[str], **kwargs):
    return runner.invoke(app, ["llm-profiles", *args], **kwargs)


def _options(result) -> list[str]:
    """The option tokens a help screen registered, without their values.

    Read structurally because the property is structural: *no registered option
    may be spelled like a raw credential*. A substring assertion over the help
    text would pass on prose that merely mentions the word.
    """
    return re.findall(r"(--[a-z][a-z0-9-]*)", result.stdout.replace("│", " "))


def _registered_default(flag: str) -> object:
    """The default Click actually holds for ``flag``, read off the command.

    Not read off the help text: the defect this pins was invisible in prose and
    visible only in the registered parameter — a command whose ``--base-url``
    *default* is the literal string ``"--base-url"`` aims its request at
    ``--base-url/v1/llm-profiles/`` when the flag is omitted.
    """
    from typer.main import get_command

    group = get_command(app).commands["llm-profiles"]
    for command in group.commands.values():
        for param in command.params:
            if flag in getattr(param, "opts", []):
                return param.default
    raise AssertionError(f"{flag} is not a registered option of llm-profiles")


@pytest.mark.parametrize("verb", ["create", "update", "delete"])
def test_the_origin_flag_defaults_to_nothing_so_the_environment_wins(verb, writes):
    """Not the flag's *name* as its default — measured after this was wrong."""
    writes()
    assert _registered_default("--base-url") in (None, "")


@pytest.mark.parametrize("verb", ["create", "update", "delete"])
def test_no_write_command_publishes_a_flag_as_its_own_default(verb, writes):
    writes()
    result = _run([verb, "--help"])
    assert "[default: --" not in result.stdout.replace("│", " ")


# --- create ----------------------------------------------------------------


def test_create_stores_the_record_through_the_named_upsert(writes):
    calls = writes()
    result = _run(
        [
            "create",
            "acme",
            "--model",
            "acme-model",
            "--provider",
            "openai",
            "--provider-base-url",
            "https://provider.example.test/v1",
            "--api-key-env",
            "ACME_API_KEY",
            "--json",
            "--no-input",
        ]
    )

    assert result.exit_code == 0, result.stderr
    assert calls[0]["verb"] == "upsert"
    assert calls[0]["body"] == {
        "id": "acme",
        "model": "acme-model",
        "provider": "openai",
        "base_url": "https://provider.example.test/v1",
        "api_key_env": "ACME_API_KEY",
    }
    assert json.loads(result.stdout) == STORED


def test_json_is_the_server_payload_verbatim(writes):
    writes()
    result = _run(["create", "acme", "--model", "m", "--json"])
    assert result.exit_code == 0, result.stderr
    assert json.loads(result.stdout).keys() == STORED.keys()
    # Machine mode carries no escape codes: a script must be able to parse it.
    assert "\x1b" not in result.stdout


def test_human_output_names_the_record_and_where_to_read_it_back(writes):
    writes()
    result = _run(["create", "acme", "--model", "m", "--provider", "openai"])
    assert result.exit_code == 0, result.stderr
    assert "acme" in result.stdout
    assert "POST /v1/llm-profiles/" in result.stdout
    assert "llm-profiles list" in result.stdout


def test_no_registered_flag_can_carry_a_raw_credential(writes):
    """Structural: the option table has no bare ``--api-key`` to fill in later."""
    writes()
    options = _options(_run(["create", "--help"]))
    assert "--api-key-env" in options
    assert "--api-key" not in options


def test_the_origin_flag_and_the_connection_endpoint_flag_are_not_the_same_flag(writes):
    calls = writes()
    result = _run(
        [
            "create",
            "acme",
            "--model",
            "m",
            "--provider-base-url",
            "https://provider.example.test/v1",
            "--base-url",
            "http://swarm-api.test:8000",
            "--json",
        ]
    )

    assert result.exit_code == 0, result.stderr
    assert calls[0]["base_url"] == "http://swarm-api.test:8000"
    assert calls[0]["body"]["base_url"] == "https://provider.example.test/v1"


def test_a_model_is_required_and_costs_no_request(writes):
    """The store states it requires one; this command says so before sending."""
    calls = writes()
    result = _run(["create", "acme", "--provider", "openai"])

    assert result.exit_code == module.EXIT_USAGE
    assert calls == []
    assert "--model" in result.stderr
    assert result.stdout == ""


def test_a_connection_may_be_stored_switched_off(writes):
    calls = writes()
    result = _run(["create", "acme", "--model", "m", "--disable", "--json"])

    assert result.exit_code == 0, result.stderr
    assert calls[0]["body"]["enabled"] is False


# --- update ----------------------------------------------------------------


def test_update_sends_only_what_it_was_asked_to_change(writes):
    calls = writes()
    result = _run(["update", "acme", "--model", "acme-model", "--prefix-id", "acme-", "--json"])

    assert result.exit_code == 0, result.stderr
    assert calls[0]["body"] == {"id": "acme", "model": "acme-model", "prefix_id": "acme-"}


def test_disabling_a_connection_is_the_whole_switch_off(writes):
    """``update ID --disable``: the endpoint has one write for the record."""
    calls = writes()
    result = _run(["update", "acme", "--model", "acme-model", "--disable", "--json"])

    assert result.exit_code == 0, result.stderr
    assert calls[0]["body"]["enabled"] is False


def test_enabling_a_connection_is_the_same_write(writes):
    calls = writes()
    result = _run(["update", "acme", "--model", "acme-model", "--enable", "--json"])

    assert result.exit_code == 0, result.stderr
    assert calls[0]["body"]["enabled"] is True


def test_enable_and_disable_together_are_a_usage_error_and_cost_no_request(writes):
    calls = writes()
    result = _run(["update", "acme", "--model", "m", "--enable", "--disable"])

    assert result.exit_code == module.EXIT_USAGE
    assert calls == []
    assert "--enable" in result.stderr


def test_update_with_nothing_to_change_is_refused(writes):
    """A write carrying nothing records an activity and changes no state."""
    calls = writes()
    result = _run(["update", "acme"])

    assert result.exit_code == module.EXIT_USAGE
    assert calls == []
    assert "nothing to change" in result.stderr


def test_the_allowlist_is_sent_as_the_endpoints_list(writes):
    calls = writes()
    result = _run(
        ["update", "acme", "--model", "m", "--model-ids", "a, b ,c", "--json"]
    )

    assert result.exit_code == 0, result.stderr
    assert calls[0]["body"]["model_ids"] == ["a", "b", "c"]


def test_an_empty_allowlist_is_sent_as_the_empty_list(writes):
    """How a *cleared* allowlist is said; whether that is legal is the server's."""
    calls = writes()
    result = _run(["update", "acme", "--model", "m", "--model-ids", "", "--json"])

    assert result.exit_code == 0, result.stderr
    assert calls[0]["body"]["model_ids"] == []


def test_a_typed_model_type_travels_unvalidated(writes):
    """No second validator: the record's owner normalises or refuses it."""
    calls = writes()
    result = _run(["update", "acme", "--model", "m", "--model-type", "nonsense", "--json"])

    assert result.exit_code == 0, result.stderr
    assert calls[0]["body"]["model_type"] == "nonsense"


def test_set_default_is_opt_in(writes):
    calls = writes()
    _run(["update", "acme", "--model", "m", "--set-default", "--json"])
    assert calls[0]["body"]["set_default"] is True

    calls.clear()
    _run(["update", "acme", "--model", "m", "--json"])
    assert "set_default" not in calls[0]["body"]


# --- --file ----------------------------------------------------------------


def test_a_file_document_is_the_body_and_flags_win_for_the_same_key(writes, tmp_path):
    document = tmp_path / "profile.json"
    document.write_text(
        json.dumps(
            {
                "model": "from-file",
                "provider": "litellm",
                "timeout": 42,
                "description": "kept from the file",
            }
        )
    )
    calls = writes()
    result = _run(
        [
            "update",
            "acme",
            "--file",
            str(document),
            "--model",
            "from-the-flag",
            "--json",
        ]
    )

    assert result.exit_code == 0, result.stderr
    assert calls[0]["body"] == {
        "id": "acme",
        "model": "from-the-flag",
        "provider": "litellm",
        "timeout": 42,
        "description": "kept from the file",
    }


def test_a_missing_file_is_a_usage_error(writes, tmp_path):
    calls = writes()
    result = _run(["create", "acme", "--file", str(tmp_path / "absent.json")])

    assert result.exit_code == module.EXIT_USAGE
    assert calls == []
    assert "not a readable file" in result.stderr


def test_a_file_that_is_not_json_is_a_usage_error(writes, tmp_path):
    document = tmp_path / "profile.json"
    document.write_text("{not json")
    calls = writes()
    result = _run(["create", "acme", "--file", str(document)])

    assert result.exit_code == module.EXIT_USAGE
    assert calls == []
    assert "not valid JSON" in result.stderr


def test_a_file_that_is_not_an_object_is_a_usage_error(writes, tmp_path):
    document = tmp_path / "profile.json"
    document.write_text("[1, 2]")
    calls = writes()
    result = _run(["create", "acme", "--file", str(document)])

    assert result.exit_code == module.EXIT_USAGE
    assert calls == []
    assert "one JSON object" in result.stderr


def test_stdin_is_refused_with_no_input(writes):
    """``--no-input`` is a guarantee, so the one stdin path is closed with it."""
    calls = writes()
    result = _run(["create", "acme", "--model", "m", "--file", "-", "--no-input"])

    assert result.exit_code == module.EXIT_USAGE
    assert calls == []
    assert "--no-input" in result.stderr


# --- delete ----------------------------------------------------------------


def test_delete_removes_the_named_record_and_prints_the_servers_own_record(writes):
    calls = writes()
    result = _run(["delete", "acme", "--yes", "--json", "--no-input"])

    assert result.exit_code == 0, result.stderr
    assert calls[0]["verb"] == "delete"
    assert calls[0]["profile_id"] == "acme"
    assert json.loads(result.stdout) == DELETED


def test_delete_without_yes_is_refused_before_any_request(writes):
    calls = writes()
    result = _run(["delete", "acme"])

    assert result.exit_code == module.EXIT_USAGE
    assert calls == []
    assert "--yes" in result.stderr
    assert result.stdout == ""


def test_delete_human_output_names_the_record_and_the_path(writes):
    writes()
    result = _run(["delete", "acme", "--yes"])
    assert result.exit_code == 0, result.stderr
    assert "acme" in result.stdout
    assert "/v1/llm-profiles/acme/" in result.stdout


# --- refusals --------------------------------------------------------------


def test_a_refused_upsert_is_exit_four_with_the_servers_sentence(writes):
    """409 included: nothing malformed, and the server chose to refuse."""
    writes(error=_refusal(409, IN_USE))
    result = _run(["update", "acme", "--model", "m", "--json"])

    assert result.exit_code == module.EXIT_REJECTED
    assert result.stdout == ""
    assert "still referenced" in result.stderr
    assert f"exit {module.EXIT_REJECTED}" in result.stderr


def test_a_refused_delete_says_nothing_was_deleted(writes):
    writes(error=_refusal(409, IN_USE))
    result = _run(["delete", "acme", "--yes"])

    assert result.exit_code == module.EXIT_REJECTED
    assert "nothing was deleted" in result.stderr


def test_a_refused_credential_env_name_is_the_servers_too(writes):
    writes(error=_refusal(400, {"error": "api_key_env must be an environment variable name."}))
    result = _run(["create", "acme", "--model", "m", "--api-key-env", "not a name"])

    assert result.exit_code == module.EXIT_REJECTED
    assert "environment variable name" in result.stderr


def test_a_missing_record_is_distinct_from_a_refused_one(writes):
    writes(error=_refusal(404, {"error": "profile not found"}))
    result = _run(["delete", "never-stored", "--yes"])

    assert result.exit_code == module.EXIT_REJECTED
    assert "404" in result.stderr


def test_auth_failures_are_exit_three_on_every_verb(writes):
    for args in (
        ["create", "acme", "--model", "m"],
        ["update", "acme", "--model", "m"],
        ["delete", "acme", "--yes"],
    ):
        writes(error=_refusal(401, {"error": "auth required"}))
        result = _run(args)
        assert result.exit_code == module.EXIT_AUTH, (args, result.stderr)


def test_a_server_error_is_exit_five_and_an_unreachable_one_too(writes):
    writes(error=_refusal(500, {"error": "boom"}))
    assert _run(["delete", "acme", "--yes"]).exit_code == module.EXIT_UNAVAILABLE

    writes(error=SwarmApiError("API unreachable at http://x: refused"))
    assert _run(["delete", "acme", "--yes"]).exit_code == module.EXIT_UNAVAILABLE


def test_the_token_travels_in_a_header_and_never_in_a_body(writes, monkeypatch):
    """The credential is a *reference*; the process's own token is not in the body."""
    monkeypatch.setenv("API_AUTH_TOKEN", TOKEN)
    calls = writes()
    result = _run(["create", "acme", "--model", "m", "--api-key-env", "ACME_API_KEY", "--json"])

    assert result.exit_code == 0, result.stderr
    assert calls[0]["body"]["api_key_env"] == "ACME_API_KEY"
    assert TOKEN not in json.dumps(calls[0]["body"])
    assert TOKEN not in result.stdout


def test_an_auth_diagnostic_names_the_variable_and_not_its_value(writes, monkeypatch):
    monkeypatch.setenv("API_AUTH_TOKEN", TOKEN)
    writes(error=SwarmApiStatusError("API auth failed (401) at x", status=401))
    result = _run(["delete", "acme", "--yes"])

    assert result.exit_code == module.EXIT_AUTH
    assert TOKEN not in result.stderr


# --- the published contract ------------------------------------------------


@pytest.mark.parametrize("verb", ["create", "update", "delete"])
def test_every_write_command_publishes_the_same_exit_table(verb, writes):
    writes()
    result = _run([verb, "--help"])

    assert result.exit_code == 0, result.stderr
    for code in (0, 2, 3, 4, 5):
        assert f"{code}  " in result.stdout
    for flag in ("--base-url", "--timeout", "--json", "--no-input"):
        assert flag in result.stdout
    assert "API_AUTH_TOKEN" in result.stdout
    assert "SWARM_API_BASE" in result.stdout


def test_the_write_help_names_every_field_it_will_send(writes):
    writes()
    stdout = _run(["create", "--help"]).stdout

    for flag in (
        "--model",
        "--provider",
        "--provider-base-url",
        "--api-key-env",
        "--model-type",
        "--model-ids",
        "--prefix-id",
        "--set-default",
        "--file",
    ):
        assert flag in stdout


def test_the_switch_is_documented_on_the_command_that_performs_it(writes):
    writes()
    stdout = _run(["update", "--help"]).stdout

    assert "--disable" in stdout
    assert "--enable" in stdout
    assert "Switch the connection off" in stdout
