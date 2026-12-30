"""``os-cli agent-settings`` — the chip count half (#1742).

The count is a second per-agent setting on the row this command already owns, so
these cases pin the three things parity actually turns on:

* **the request** — ``--suggestions-count`` sends exactly that key and nothing
  else, so the per-field merge cannot be turned into a replace by adding a flag;
* **the printed answer** — the human block names the number the **server**
  returned, with the bounds read from the contract's own owner, so a CLI that
  disagrees with the validator about what 3-4 means is visible in the output;
* **the refusals** — the one combination that would silently drop the count
  (``--unset-default-model`` returns the model pair alone) is refused before any
  request, and a non-numeric value is Typer's own class 2.

The transport is stubbed exactly as in ``test_agent_settings_command``; the real
entrypoint against a disposable API is that file's subprocess suite.
"""

from __future__ import annotations

import json

import pytest
from typer.testing import CliRunner

from swarm.cli import agent_settings as module
from swarm.core.suggestions import MAX_SUGGESTIONS, MIN_SUGGESTIONS
from swarm.core.swarm_cli import app

runner = CliRunner()

AGENT = "worker"


def _settings(*, suggestions_count: int = MIN_SUGGESTIONS) -> dict:
    """A row in the endpoint's own shape, with the count the server kept."""
    return {
        "object": "agent_settings",
        "agent_id": AGENT,
        "new_chat_per_task": False,
        "use_suggestions": True,
        "suggestions_count": suggestions_count,
        "folder": "",
        "default_model_provider": "acme",
        "default_model": "acme-model",
        "default_model_resolution": {
            "default_model_provider": "acme",
            "default_model": "acme-model",
            "source": "agent",
            "explicit": True,
            "inherited": False,
            "configured": True,
            "dangling": False,
            "problems": [],
        },
        "command_allowlist": {"allow": [], "deny": [], "ask": []},
        "mcp_tool_grants": [],
    }


class _Served:
    def __init__(self) -> None:
        self.calls: list[dict] = []
        self.payload: dict = _settings()

    def install(self, payload: dict | None = None) -> None:
        self.payload = payload if payload is not None else _settings()


@pytest.fixture
def served(monkeypatch):
    state = _Served()

    def _fetch(agent_id, **kwargs):
        state.calls.append({"op": "get", "agent_id": agent_id, **kwargs})
        return state.payload

    def _patch(agent_id, body, **kwargs):
        state.calls.append({"op": "patch", "agent_id": agent_id, "body": body, **kwargs})
        return state.payload

    monkeypatch.setattr(module, "fetch_agent_settings", _fetch)
    monkeypatch.setattr(module, "patch_agent_settings", _patch)
    return state


def _run(*args: str):
    return runner.invoke(app, ["agent-settings", *args])


# --- the request ---------------------------------------------------------


def test_the_count_flag_sends_exactly_that_key(served):
    served.install()
    result = _run("update", AGENT, "--suggestions-count", "4", "--json")
    assert result.exit_code == 0
    assert served.calls[0]["body"] == {"suggestions_count": 4}


def test_the_count_flag_leaves_the_model_pair_untouched(served):
    """Two settings, two flags: naming one must not send the other."""
    served.install()
    result = _run("update", AGENT, "--suggestions-count", "4", "--default-model", "acme-model")
    assert result.exit_code == 0
    assert served.calls[0]["body"] == {
        "suggestions_count": 4,
        "default_model": "acme-model",
    }


def test_a_count_is_sent_as_asked_and_the_server_answers_with_what_it_kept(served):
    """Not clamped client-side. The store owns the bounds; this prints its row."""
    served.install(_settings(suggestions_count=MAX_SUGGESTIONS))
    result = _run("update", AGENT, "--suggestions-count", "9")
    assert result.exit_code == 0
    assert served.calls[0]["body"] == {"suggestions_count": 9}
    assert f"chips         {MAX_SUGGESTIONS}" in result.stdout


def test_update_makes_exactly_one_patch(served):
    served.install()
    _run("update", AGENT, "--suggestions-count", "4")
    assert [call["op"] for call in served.calls] == ["patch"]


# --- the printed answer --------------------------------------------------


def test_the_human_block_names_the_stored_count(served):
    served.install(_settings(suggestions_count=MAX_SUGGESTIONS))
    result = _run("show", AGENT)
    assert result.exit_code == 0
    assert f"chips         {MAX_SUGGESTIONS} follow-up prompts per turn" in result.stdout


def test_the_human_block_names_the_bounds_from_the_contract(served):
    """Printed from the owner, so the CLI cannot drift from the validator."""
    served.install()
    result = _run("show", AGENT)
    assert f"contract {MIN_SUGGESTIONS}-{MAX_SUGGESTIONS}" in result.stdout


def test_json_is_the_server_payload_verbatim(served):
    """No reshaping: the row the WebUI reads is the row a script reads."""
    served.install(_settings(suggestions_count=MAX_SUGGESTIONS))
    result = _run("show", AGENT, "--json")
    assert result.exit_code == 0
    assert json.loads(result.stdout) == served.payload
    assert json.loads(result.stdout)["suggestions_count"] == MAX_SUGGESTIONS


def test_a_payload_without_the_count_still_renders(served):
    """An older server, or a hand-built row: the line must not raise."""
    payload = _settings()
    payload.pop("suggestions_count")
    served.install(payload)
    result = _run("show", AGENT)
    assert result.exit_code == 0
    assert "chips         - follow-up prompts per turn" in result.stdout


# --- refusals ------------------------------------------------------------


def test_unset_cannot_be_combined_with_the_count_and_makes_no_request(served):
    """The unset branch returns the model pair alone, so the count would be
    dropped in silence. Refusing beats dropping."""
    served.install()
    result = _run("update", AGENT, "--unset-default-model", "--suggestions-count", "4")
    assert result.exit_code == module.EXIT_USAGE
    assert served.calls == []
    assert "--suggestions-count" in result.stderr


def test_a_non_numeric_count_is_a_usage_error_and_makes_no_request(served):
    served.install()
    result = _run("update", AGENT, "--suggestions-count", "four")
    assert result.exit_code == module.EXIT_USAGE
    assert served.calls == []


def test_an_empty_update_is_still_refused(served):
    """The count is a flag like any other: naming nothing is still nothing."""
    served.install()
    result = _run("update", AGENT)
    assert result.exit_code == module.EXIT_USAGE
    assert served.calls == []


def test_the_count_flag_is_advertised_in_the_update_help(served):
    result = _run("update", "--help")
    assert result.exit_code == 0
    assert "--suggestions-count" in result.stdout