"""``os-cli llm-profiles list`` — an unattended reader of stored connections.

What this pins is the *contract an automation consumer depends on*, not the
wording of a table:

* ``--json`` is the server's payload **verbatim**. No key added, none dropped.
  A command that reshaped the answer would own a second schema, and the WebUI
  and the CLI could then disagree about what the last check found.
* stdout is the answer; a refusal is one line on stderr with a **documented
  exit class**, and no traceback. The classes come off the HTTP status, never
  off an error string.
* a refusal never quotes the token or the server's response body.
* stdin is never read, so ``--no-input`` is a true declaration rather than a
  flag that pretends to switch something off.

The transport is stubbed at ``fetch_llm_profiles`` here: these tests are about
the command. The client it calls has its own tests, and the real entrypoint
against a disposable localhost API has ``test_llm_profiles_cli_subprocess.py``.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone

import pytest
from typer.testing import CliRunner

from swarm.cli import llm_profiles as module
from swarm.core.swarm_cli import app
from swarm.tui.client import SwarmApiError, SwarmApiStatusError

runner = CliRunner()

TOKEN = "fixture-token-not-a-secret"

CHECKED_AT = 1758000000000


def _connection(
    profile_id: str,
    *,
    state: str = "ok",
    checked_at: int | None = CHECKED_AT,
    reason: str = "",
    enabled: bool = True,
) -> dict:
    """One row in the endpoint's own shape. ``health`` present = a record."""
    health: dict = {"state": state}
    if checked_at is not None:
        health["checked_at"] = checked_at
    if reason:
        health["reason"] = reason
    return {
        "id": profile_id,
        "object": "llm_profile",
        "source": "config",
        "model": f"{profile_id}-model",
        "enabled": enabled,
        "removable": True,
        "health": health,
    }


def _payload() -> dict:
    return {
        "object": "llm_profiles",
        "profiles": [
            _connection("acme"),
            # A per-model-id catalog row: no verdict of its own.
            {"id": "acme/categorizer", "object": "llm_profile", "source": "config"},
        ],
        "disabled_profiles": [
            _connection(
                "zeta",
                state="error",
                reason="auth",
                enabled=False,
            )
        ],
        "default_llm_profile": "acme",
    }


@pytest.fixture
def served(monkeypatch):
    """Answer the command from a fixed payload, or with a fixed failure."""
    calls: list[dict] = []

    def install(payload=None, error=None):
        def fake_fetch(**kwargs):
            calls.append(kwargs)
            if error is not None:
                raise error
            return payload if payload is not None else _payload()

        monkeypatch.setattr(module, "fetch_llm_profiles", fake_fetch)
        return calls

    return install


def _run(args: list[str], **kwargs):
    return runner.invoke(app, ["llm-profiles", *args], **kwargs)


# --- help is the contract ----------------------------------------------------


def test_help_names_the_states_and_the_exit_classes(served):
    served()
    result = _run(["list", "--help"])

    assert result.exit_code == 0, result.stderr
    for state in ("ok / warn / error", "not_checked", "stale"):
        assert state in result.stdout
    for code in (0, 2, 3, 4, 5):
        assert f"{code}  " in result.stdout
    for flag in ("--base-url", "--timeout", "--json", "--no-input"):
        assert flag in result.stdout
    assert "API_AUTH_TOKEN" in result.stdout
    assert "SWARM_API_BASE" in result.stdout


def test_the_group_is_registered_under_its_rest_resource_name():
    """``llm-profiles`` is the endpoint's own spelling, not a synonym."""
    result = runner.invoke(app, ["--help"])
    assert result.exit_code == 0
    assert "llm-profiles" in result.stdout


# --- machine output ----------------------------------------------------------


def test_json_is_the_server_payload_verbatim(served):
    payload = _payload()
    served(payload)

    result = _run(["list", "--json"])

    assert result.exit_code == 0, result.stderr
    assert json.loads(result.stdout) == payload
    # Verbatim means verbatim: the command adds nothing and drops nothing.
    assert json.loads(result.stdout).keys() == payload.keys()


def test_json_carries_each_connection_verdict_and_the_catalog_rows_too(served):
    served()
    result = _run(["list", "--json"])

    payload = json.loads(result.stdout)
    acme = next(row for row in payload["profiles"] if row["id"] == "acme")
    assert acme["health"]["state"] == "ok"
    assert acme["health"]["checked_at"] == CHECKED_AT
    zeta = next(row for row in payload["disabled_profiles"] if row["id"] == "zeta")
    assert zeta["health"] == {"state": "error", "checked_at": CHECKED_AT, "reason": "auth"}
    # The per-model-id row is published too; the command did not filter it away.
    assert any(row["id"] == "acme/categorizer" for row in payload["profiles"])


def test_a_switched_off_connection_keeps_its_verdict_in_the_output(served):
    """Enabling is configuration, not health, so its verdict is still readable."""
    served()
    payload = json.loads(_run(["list", "--json"]).stdout)

    assert payload["disabled_profiles"][0]["health"]["state"] == "error"


# --- human output ------------------------------------------------------------


def test_human_output_names_every_state_and_never_a_bare_ok(served):
    served()
    result = _run(["list"])

    assert result.exit_code == 0, result.stderr
    assert "ok" in result.stdout
    assert "error" in result.stdout
    assert "auth" in result.stdout


def test_human_output_shows_the_check_time_as_utc(served):
    """Derived from the stored epoch, so the assertion cannot drift from it."""
    served()
    result = _run(["list"])

    moment = datetime.fromtimestamp(CHECKED_AT / 1000, tz=timezone.utc)
    assert moment.isoformat().replace("+00:00", "Z") in result.stdout


def test_a_never_checked_connection_shows_no_time_at_all(served):
    served(
        {
            "object": "llm_profiles",
            "profiles": [
                _connection("acme"),
                _connection("beta", state="not_checked", checked_at=None),
            ],
            "disabled_profiles": [],
        }
    )

    result = _run(["list"])

    beta = next(line for line in result.stdout.splitlines() if line.startswith("beta"))
    assert beta.split()[2] == "-"
    assert "2025-" not in beta


def test_a_never_checked_connection_says_so(served):
    served(
        {
            "object": "llm_profiles",
            "profiles": [_connection("acme", state="not_checked", checked_at=None)],
            "disabled_profiles": [],
        }
    )

    result = _run(["list"])

    assert "not_checked" in result.stdout
    assert "2025-09-16" not in result.stdout


def test_human_output_hides_catalog_rows_that_have_no_verdict(served):
    """A row with no check of its own must not appear as an unchecked one."""
    served()
    result = _run(["list"])

    assert "acme/categorizer" not in result.stdout
    assert "2 connection(s)" in result.stdout


def test_a_stale_connection_is_neutral_rather_than_the_previous_verdict(served):
    served(
        {
            "object": "llm_profiles",
            "profiles": [_connection("acme", state="stale")],
            "disabled_profiles": [],
        }
    )

    result = _run(["list"])

    assert "stale" in result.stdout
    assert "the connection changed after that check" in result.stdout
    assert "auth" not in result.stdout


def test_human_output_is_sorted_by_id(served):
    served(
        {
            "object": "llm_profiles",
            "profiles": [_connection("zeta"), _connection("acme"), _connection("mike")],
            "disabled_profiles": [],
        }
    )

    result = _run(["list"])

    order = [line.split()[0] for line in result.stdout.splitlines() if line[:1] in "azm"]
    assert order == ["acme", "mike", "zeta"]


def test_a_server_with_no_connections_says_so_instead_of_printing_an_empty_table(served):
    served({"object": "llm_profiles", "profiles": [], "disabled_profiles": []})

    result = _run(["list"])

    assert result.exit_code == 0, result.stderr
    assert "No stored connection reported a check" in result.stdout


def test_an_unusable_timestamp_is_reported_as_absent_not_crashed(served):
    served(
        {
            "object": "llm_profiles",
            "profiles": [_connection("acme", checked_at=10**20)],
            "disabled_profiles": [],
        }
    )

    result = _run(["list"])

    assert result.exit_code == 0, result.stderr
    assert "ok" in result.stdout


# --- unattended operation ----------------------------------------------------


def test_the_command_never_reads_stdin(monkeypatch, served):
    served()

    class _Exploding:
        def read(self, *args, **kwargs):
            raise AssertionError("the command read stdin")

        def readline(self, *args, **kwargs):
            raise AssertionError("the command read stdin")

    monkeypatch.setattr("sys.stdin", _Exploding())

    result = _run(["list", "--json", "--no-input"])

    assert result.exit_code == 0, result.stderr


def test_no_input_is_accepted_without_claiming_to_change_anything(served):
    served()
    assert _run(["list", "--no-input"]).exit_code == 0
    assert _run(["list", "--json", "--no-input"]).exit_code == 0


def test_a_closed_stdin_run_is_the_default_shape(served):
    """No TTY, empty stdin, no prompt: the shape an unattended caller has."""
    served()

    result = _run(["list", "--json"], input="")

    assert result.exit_code == 0, result.stderr
    assert json.loads(result.stdout)["object"] == "llm_profiles"


# --- refusals: one stderr line, a documented exit class, nothing leaked ------


def test_a_missing_credential_is_the_auth_class(served, monkeypatch):
    monkeypatch.setenv("API_AUTH_TOKEN", TOKEN)
    served(error=SwarmApiStatusError("API auth required (401) — nope", status=401))

    result = _run(["list", "--json"])

    assert result.exit_code == 3
    assert result.stdout == ""
    assert result.stderr.strip().count("\n") == 0
    assert "exit 3: auth" in result.stderr
    assert TOKEN not in result.stderr


def test_a_rejected_token_is_the_auth_class_too(served):
    served(error=SwarmApiStatusError("API auth failed (403) — nope", status=403))

    assert _run(["list"]).exit_code == 3


def test_a_refused_request_is_the_rejected_class_not_the_auth_class(served):
    served(error=SwarmApiStatusError("API error 400 at http://x/v1/llm-profiles/", status=400))

    result = _run(["list", "--json"])

    assert result.exit_code == 4
    assert result.stdout == ""
    assert "exit 4: rejected" in result.stderr


def test_a_server_error_is_unavailable_rather_than_a_verdict_about_the_connection(served):
    served(error=SwarmApiStatusError("API error 500 at http://x/v1/llm-profiles/", status=500))

    result = _run(["list"])

    assert result.exit_code == 5
    assert "exit 5: unavailable" in result.stderr


def test_an_unreachable_server_is_unavailable_and_names_where_to_point_it(served):
    served(
        error=SwarmApiError(
            "API unreachable at http://x/v1/llm-profiles/: connection refused. "
            "Is the swarm-api running there? If not, set SWARM_API_BASE "
            "(default http://127.0.0.1:8000)."
        )
    )

    result = _run(["list"])

    assert result.exit_code == 5
    assert "SWARM_API_BASE" in result.stderr
    assert "Traceback" not in result.stderr


def test_an_answer_that_is_not_the_expected_object_is_unavailable(served):
    served(error=SwarmApiError("API returned a non-object at http://x/v1/llm-profiles/"))

    assert _run(["list", "--json"]).exit_code == 5


def test_a_wrong_flag_is_a_usage_error_and_makes_no_request(served):
    calls = served()

    result = _run(["list", "--json-lines"])

    assert result.exit_code == 2
    assert calls == []


def test_the_origin_and_timeout_reach_the_client(served):
    calls = served()

    _run(["list", "--json", "--base-url", "http://swarm-api.test:8000", "--timeout", "3.5"])

    assert calls[0]["base_url"] == "http://swarm-api.test:8000"
    assert calls[0]["timeout"] == 3.5