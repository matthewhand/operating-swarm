"""``os-cli task`` — the properties a script depends on and cannot read off --help.

What is pinned here, and why each one is falsifiable:

* **seat resolution goes through the existing owners.** ``agent_kind`` decides
  the recipe and ``cli_catalog`` decides the harness name, so a test that
  hard-coded ``"cli_agent"`` would pass even if the owners were renamed.
* **acceptance is never printed as a completion.** A durable submit with no
  ``--wait`` returns **no** ``message`` key at all. This is the whole reason
  this command exists as its own file rather than a flag on ``launch``: a
  receipt that looks like an answer is the failure mode interface-parity §3
  names, and it is only observable if something asserts the key is *absent*.
* **a server-side acceptance is also refused.** ``/v1/chat/completions`` can
  answer ``202`` with ``choices: []`` and a ``poll_url``. The command never asks
  for that, and still refuses it rather than printing an empty message with
  exit 0.
* **write gating fails closed** on ``--workdir`` without ``--write`` and on
  ``--write`` against a catalog seat the catalog declares ``readonly``.
* **``--no-input`` never reads stdin**, so a cron run with a closed stdin is a
  named usage error rather than a hang.

The HTTP transport is stubbed, deliberately. What a *real* server and a *real*
child process do is proved separately against a live local server; a stub
receipt proves the shape a script reads, which is the property in question here.
The limits are the same as the ones this file states in its own docstring: it
does not prove a harness ran, and it does not claim to.
"""

from __future__ import annotations

import json

import pytest
import typer
from typer.testing import CliRunner

from swarm.cli import task as cli
from swarm.cli.llm_profiles import EXIT_CLASSES, EXIT_NOT_SUCCEEDED, EXIT_OK, EXIT_REJECTED, EXIT_USAGE

runner = CliRunner()


def _app() -> typer.Typer:
    """A fresh host app per test, so `register` is exercised and no state leaks.

    The real host is `swarm.core.swarm_cli.app`; a test must not reach into it,
    because one monkeypatched flag there would be visible to every other test in
    the tree. `register` is the only public seam, and it is what production
    calls, so the test calls it too.
    """
    host = typer.Typer()
    cli.register(host)
    return host

COMPLETION = {
    "id": "chatcmpl-11111111-1111-4111-8111-111111111111",
    "object": "chat.completion",
    "model": "cli_agent",
    "choices": [
        {
            "index": 0,
            "message": {"role": "assistant", "content": "OK"},
            "finish_reason": "stop",
        }
    ],
    "system_fingerprint": "cli_agent:agy",
    "usage": {"prompt_tokens": 4, "completion_tokens": 1, "total_tokens": 5},
}

ACCEPTANCE = {
    "id": "chatcmpl-22222222-2222-4222-8222-222222222222",
    "object": "chat.completion",
    "model": "cli_agent",
    "status": "queued",
    "choices": [],
    "poll_url": "/v1/responses/resp_22222222",
}

RECEIPT = {
    "id": "33333333-3333-4333-8333-333333333333",
    "request_id": "44444444-4444-4444-8444-444444444444",
    "conversation_id": "thread-1",
    "agent_id": "agy",
    "status": "queued",
    "cancel_requested": False,
    "output_text": "",
    "error": "",
    "kind": "cli",
}


def _receipt(**overrides):
    return {**RECEIPT, **overrides}


def _capture(monkeypatch, payload=None, *, raise_exc=None):
    """Stub the one binding this path uses and record the body it was handed."""
    seen: dict = {}

    def create_chat_completion(body, **kwargs):
        seen.update(body)
        if raise_exc is not None:
            raise raise_exc
        return json.loads(json.dumps(payload if payload is not None else COMPLETION))

    monkeypatch.setattr("swarm.tui.client.create_chat_completion", create_chat_completion)
    return seen


def _capture_jobs(monkeypatch, *, receipt=None, poll=None):
    submitted: dict = {}
    reads: list[str] = []

    def create_chat_job(body, **kwargs):
        submitted.update(body)
        return json.loads(json.dumps(receipt if receipt is not None else _receipt()))

    def fetch_chat_job(job_id, **kwargs):
        reads.append(job_id)
        return json.loads(json.dumps((poll or _receipt)(job_id)))

    monkeypatch.setattr("swarm.tui.client.create_chat_job", create_chat_job)
    monkeypatch.setattr("swarm.tui.client.fetch_chat_job", fetch_chat_job)
    monkeypatch.setattr(cli.time, "sleep", lambda seconds: None)
    return submitted, reads


# --- target resolution, through the owners -----------------------------------


def test_a_catalog_cli_resolves_to_the_recipe_its_own_resolver_names(monkeypatch):
    """Not `model: "cli_agent"` typed into the test — the owner's answer."""
    from swarm.core.agent_kind import resolve_chat_blueprint_id
    from swarm.core.cli_catalog import cli_from_rail_id

    assert cli_from_rail_id("agy") == "agy"
    seen = _capture(monkeypatch)
    result = runner.invoke(
        _app(),
        ["--agent", "agy", "--prompt", "Say OK in exactly one word", "--json"],
    )
    assert result.exit_code == EXIT_OK, result.output
    assert seen["model"] == resolve_chat_blueprint_id("agy")
    assert seen["params"]["cli"] == "agy"
    assert seen["messages"] == [{"role": "user", "content": "Say OK in exactly one word"}]


def test_a_blueprint_resolves_to_its_own_id_with_no_cli_param(monkeypatch):
    """A blueprint is not a harness; `params.cli` must not appear for one."""
    from swarm.core.agent_kind import resolve_chat_blueprint_id

    seen = _capture(monkeypatch)
    result = runner.invoke(_app(), ["--agent", "cli_fusion", "--prompt", "hi", "--json"])
    assert result.exit_code == EXIT_OK, result.output
    assert seen["model"] == resolve_chat_blueprint_id("cli_fusion")
    assert "cli" not in seen["params"]


def test_a_remote_seat_is_refused_by_name_with_the_verb_that_owns_it():
    """A remote harness owns its own execution; this command must not fake it."""
    result = runner.invoke(_app(), ["--agent", "hermes", "--prompt", "hi"])
    assert result.exit_code == EXIT_USAGE
    assert "remote" in result.stderr.lower()
    assert "os remotes operate" in result.stderr


def test_a_declared_target_type_that_does_not_match_fails_closed(monkeypatch):
    """A reused name must not silently change seats under a pinned script."""
    _capture(monkeypatch)
    result = runner.invoke(
        _app(),
        ["--agent", "agy", "--prompt", "hi", "--target-type", "blueprint"],
    )
    assert result.exit_code == EXIT_USAGE
    assert "resolves to a cli seat" in result.stderr
    assert "blueprint" in result.stderr


def test_the_reported_target_type_is_in_the_json_a_script_reads(monkeypatch):
    _capture(monkeypatch)
    cli_seat = json.loads(
        runner.invoke(_app(), ["--agent", "agy", "--prompt", "hi", "--json"]).stdout
    )
    assert cli_seat["target"] == {
        "agent": "agy",
        "type": "cli",
        "model": cli_seat["target"]["model"],
        "params_cli": "agy",
    }
    blueprint_seat = json.loads(
        runner.invoke(_app(), ["--agent", "cli_fusion", "--prompt", "hi", "--json"]).stdout
    )
    assert blueprint_seat["target"]["type"] == "blueprint"
    assert blueprint_seat["target"]["params_cli"] is None


# --- the completion shape -----------------------------------------------------


def test_a_completed_turn_reports_the_fields_the_issue_asked_for(monkeypatch):
    _capture(monkeypatch)
    result = runner.invoke(
        _app(), ["--agent", "agy", "--prompt", "hi", "--session", "thread-7", "--json"]
    )
    assert result.exit_code == EXIT_OK, result.output
    document = json.loads(result.stdout)
    assert document["message"] == {"role": "assistant", "content": "OK"}
    assert document["finish_reason"] == "stop"
    assert document["system_fingerprint"] == "cli_agent:agy"
    assert document["session_id"] == "thread-7"
    assert document["completed"] is True
    assert document["request_id"] == COMPLETION["id"]


def test_an_unpinned_session_is_reported_as_null_not_invented(monkeypatch):
    """A fabricated conversation id would send a later re-read to the wrong thread."""
    _capture(monkeypatch)
    document = json.loads(runner.invoke(_app(), ["--agent", "agy", "--prompt", "hi", "--json"]).stdout)
    assert document["session_id"] is None


def test_a_pinned_session_reaches_the_request(monkeypatch):
    seen = _capture(monkeypatch)
    runner.invoke(_app(), ["--agent", "agy", "--prompt", "hi", "--conversation", "thread-9", "--json"])
    assert seen["params"]["conversation_id"] == "thread-9"


def test_a_server_side_acceptance_is_never_printed_as_an_answer(monkeypatch):
    """202 + `choices: []` is a handle, not a reply. Exit 0 here would be a lie."""
    _capture(monkeypatch, payload=ACCEPTANCE)
    result = runner.invoke(_app(), ["--agent", "agy", "--prompt", "hi", "--json"])
    assert result.exit_code == EXIT_NOT_SUCCEEDED
    assert result.stdout.strip() == ""
    assert "accepted the request instead of answering it" in result.stderr
    assert "/v1/responses/resp_22222222" in result.stderr


def test_an_empty_completion_is_refused_rather_than_printed(monkeypatch):
    """Same rule with no status field: an empty choices list answers nothing."""
    _capture(monkeypatch, payload={**COMPLETION, "choices": []})
    result = runner.invoke(_app(), ["--agent", "agy", "--prompt", "hi", "--json"])
    assert result.exit_code == EXIT_NOT_SUCCEEDED
    assert result.stdout.strip() == ""


# --- acceptance is not completion --------------------------------------------


def test_a_durable_submit_prints_a_receipt_with_no_message_key(monkeypatch):
    """The single most important assertion in this file."""
    submitted, reads = _capture_jobs(monkeypatch)
    result = runner.invoke(
        _app(), ["--agent", "agy", "--prompt", "do it", "--session", "thread-1", "--durable", "--json"]
    )
    assert result.exit_code == EXIT_OK, result.output
    document = json.loads(result.stdout)
    assert "message" not in document
    assert document["completed"] is False
    assert document["status"] == "queued"
    assert document["job_id"] == RECEIPT["id"]
    assert document["session_id"] == "thread-1"
    assert "Accepted, not completed" in document["note"]
    assert reads == []
    # The generated request_id is what makes a retry a re-read, not a second turn.
    assert submitted["request_id"]
    assert submitted["input"] == "do it"


def test_a_durable_submit_reuses_the_existing_job_request(monkeypatch):
    """No second durable path: the body is the one /v1/chat/jobs/ documents."""
    submitted, _ = _capture_jobs(monkeypatch)
    runner.invoke(_app(), ["--agent", "agy", "--prompt", "do it", "--durable", "--json"])
    for key in ("conversation_id", "agent_id", "model", "input", "params", "request_id"):
        assert key in submitted, key
    assert submitted["agent_id"] == "agy"
    assert submitted["model"] == "cli_agent"


def test_a_human_durable_submit_says_accepted_not_completed(monkeypatch):
    _capture_jobs(monkeypatch)
    result = runner.invoke(_app(), ["--agent", "agy", "--prompt", "do it", "--durable"])
    assert result.exit_code == EXIT_OK, result.output
    assert "Accepted, not completed." in result.stdout
    assert RECEIPT["id"] in result.stdout


def test_wait_reports_the_answer_and_exits_zero(monkeypatch):
    _, reads = _capture_jobs(
        monkeypatch,
        receipt=_receipt(status="running"),
        poll=lambda job_id: _receipt(status="completed", output_text="the answer"),
    )
    result = runner.invoke(
        _app(), ["--agent", "agy", "--prompt", "do it", "--durable", "--wait", "--json"]
    )
    assert result.exit_code == EXIT_OK, result.output
    document = json.loads(result.stdout)
    assert document["completed"] is True
    assert document["message"]["content"] == "the answer"
    assert document["job_id"] == RECEIPT["id"]
    assert reads == [RECEIPT["id"]]


@pytest.mark.parametrize("terminal", ["failed", "cancelled", "interrupted"])
def test_wait_reports_a_non_completion_as_its_own_exit_class(monkeypatch, terminal):
    _capture_jobs(
        monkeypatch,
        receipt=_receipt(status="running"),
        poll=lambda job_id: _receipt(status=terminal, error="it did not work"),
    )
    result = runner.invoke(
        _app(), ["--agent", "agy", "--prompt", "do it", "--durable", "--wait", "--json"]
    )
    assert result.exit_code == EXIT_NOT_SUCCEEDED
    document = json.loads(result.stdout)
    assert document["completed"] is False
    assert document["status"] == terminal
    assert "message" not in document


def test_an_expired_wait_keeps_the_job_id_so_a_later_run_reconnects(monkeypatch):
    """A bounded wait must reattach, not re-send. The id is the whole point."""
    submitted, reads = _capture_jobs(
        monkeypatch, receipt=_receipt(status="running"), poll=lambda job_id: _receipt(status="running")
    )
    result = runner.invoke(
        _app(),
        ["--agent", "agy", "--prompt", "do it", "--durable", "--wait", "--wait-timeout", "0", "--json"],
    )
    assert result.exit_code == cli.EXIT_UNAVAILABLE
    assert RECEIPT["id"] in result.stderr
    assert reads == [RECEIPT["id"]]
    assert len(submitted) >= 1


def test_wait_without_durable_is_a_usage_refusal(monkeypatch):
    _capture(monkeypatch)
    result = runner.invoke(_app(), ["--agent", "agy", "--prompt", "hi", "--wait"])
    assert result.exit_code == EXIT_USAGE
    assert "--durable" in result.stderr


def test_a_submission_with_no_job_id_is_untracked_not_answered(monkeypatch):
    """No id means no way to re-read: that is not an answer, and not exit 0."""
    monkeypatch.setattr(
        "swarm.tui.client.create_chat_job", lambda body, **kwargs: {"status": "queued"}
    )
    result = runner.invoke(_app(), ["--agent", "agy", "--prompt", "do it", "--durable", "--json"])
    assert result.exit_code == EXIT_NOT_SUCCEEDED
    assert result.stdout.strip() == ""
    assert "untracked" in result.stderr


# --- write gating -------------------------------------------------------------


def test_a_write_workspace_without_write_is_refused(monkeypatch):
    _capture(monkeypatch)
    result = runner.invoke(
        _app(), ["--agent", "agy", "--prompt", "hi", "--workdir", "/tmp/x"]
    )
    assert result.exit_code == EXIT_USAGE
    assert "--write" in result.stderr


def test_write_against_a_readonly_catalog_seat_is_rejected(monkeypatch):
    """MODE is the catalog's declared posture; A-119 says read it that way."""
    _capture(monkeypatch)
    monkeypatch.setattr(cli, "catalog_mode", lambda agent, config_path: "readonly")
    result = runner.invoke(_app(), ["--agent", "agy", "--prompt", "hi", "--write"])
    assert result.exit_code == EXIT_REJECTED
    assert "readonly" in result.stderr


def test_write_against_a_write_capable_seat_is_allowed(monkeypatch):
    seen = _capture(monkeypatch)
    monkeypatch.setattr(cli, "catalog_mode", lambda agent, config_path: "write")
    result = runner.invoke(
        _app(),
        ["--agent", "agy", "--prompt", "hi", "--write", "--workdir", "/tmp/x", "--json"],
    )
    assert result.exit_code == EXIT_OK, result.output
    assert seen["params"]["allow_write"] is True
    assert seen["params"]["workdir"] == "/tmp/x"


def test_write_on_a_blueprint_seat_is_refused_because_it_grants_nothing(monkeypatch):
    """A blueprint write is not something this CLI can hand out."""
    _capture(monkeypatch)
    result = runner.invoke(_app(), ["--agent", "cli_fusion", "--prompt", "hi", "--write"])
    assert result.exit_code == EXIT_USAGE
    assert "blueprint" in result.stderr


# --- automation: stdin, one document, published exit classes ------------------


def test_a_prompt_is_read_from_stdin_when_no_flag_is_given(monkeypatch):
    seen = _capture(monkeypatch)
    result = runner.invoke(
        _app(), ["--agent", "agy", "--json"], input="piped prompt\n"
    )
    assert result.exit_code == EXIT_OK, result.output
    assert seen["messages"][0]["content"] == "piped prompt\n"


def test_no_input_refuses_to_read_stdin_and_names_the_flag(monkeypatch):
    """The cron case: closed stdin must be a usage error, never a hang."""
    _capture(monkeypatch)
    result = runner.invoke(_app(), ["--agent", "agy", "--no-input"], input="ignored\n")
    assert result.exit_code == EXIT_USAGE
    assert "--prompt" in result.stderr


def test_two_prompt_sources_are_a_usage_refusal(monkeypatch, tmp_path):
    """A turn assembled from a blend of sources is a turn nobody wrote."""
    _capture(monkeypatch)
    source = tmp_path / "p.txt"
    source.write_text("from the file", encoding="utf-8")
    result = runner.invoke(
        _app(),
        ["--agent", "agy", "--prompt", "from the flag", "--prompt-file", str(source)],
    )
    assert result.exit_code == EXIT_USAGE
    assert "once" in result.stderr


def test_an_unreadable_prompt_file_is_a_usage_refusal(monkeypatch, tmp_path):
    _capture(monkeypatch)
    result = runner.invoke(
        _app(), ["--agent", "agy", "--prompt-file", str(tmp_path / "absent.txt")]
    )
    assert result.exit_code == EXIT_USAGE
    assert "not readable" in result.stderr


def test_json_stdout_is_exactly_one_document_and_diagnostics_go_to_stderr(monkeypatch):
    _capture_jobs(monkeypatch)
    result = runner.invoke(
        _app(), ["--agent", "agy", "--prompt", "do it", "--durable", "--json"]
    )
    assert result.exit_code == EXIT_OK, result.output
    json.loads(result.stdout)  # one document, nothing before or after
    assert result.stdout.count("\n{") == 0
    assert "\x1b[" not in result.stdout


def test_every_refusal_uses_a_published_exit_class():
    """No private codes: a script reads EXIT_CLASSES, not this module's guesses."""
    assert set(EXIT_CLASSES) >= {
        EXIT_OK,
        EXIT_USAGE,
        EXIT_REJECTED,
        cli.EXIT_UNAVAILABLE,
        EXIT_NOT_SUCCEEDED,
    }


def test_a_durable_submit_to_a_conversation_that_does_not_exist_is_refused(monkeypatch):
    """Measured on a real server: `/v1/chat/jobs/` answers 404 for a new id.

    So a durable task can *continue* canonical history but cannot open it. The
    refusal is the server's own sentence, mapped onto the published "rejected"
    class — and stdout stays empty, so nothing reads as an answer.
    """
    from swarm.tui.client import SwarmApiStatusError

    def refuse(body, **kwargs):
        raise SwarmApiStatusError(
            "API error 404 at http://example.invalid/v1/chat/jobs/ — server said: "
            "Conversation not found.",
            status=404,
        )

    monkeypatch.setattr("swarm.tui.client.create_chat_job", refuse)
    result = runner.invoke(
        _app(),
        ["--agent", "agy", "--prompt", "hi", "--session", "never-created", "--durable", "--json"],
    )
    assert result.exit_code == EXIT_REJECTED
    assert result.stdout.strip() == ""
    assert "Conversation not found." in result.stderr


def test_the_completion_binding_never_asks_for_a_background_acceptance(monkeypatch):
    """Falsifies the hazard at its source, not only at the caller.

    `/v1/chat/completions` answers `background: true` with `202`, an empty
    `choices` and a `poll_url`. If this binding sent that flag, a caller that
    trusted the function name would print an empty answer with exit 0. The
    refusal in `_run_once` is the second line of defence; this is the first.
    """
    import httpx

    from swarm.tui import client as tui_client

    seen: dict = {}

    class _Response:
        status_code = 200

        @staticmethod
        def json():
            return json.loads(json.dumps(COMPLETION))

    def fake_perform(credential, transport, method, url, headers, *, timeout, body=None):
        seen.update({"method": method, "url": url, "body": body})
        return _Response()

    monkeypatch.setattr(tui_client, "_perform", fake_perform)
    monkeypatch.setattr(tui_client, "_resolve_credential", lambda token: tui_client.Credential(None))
    monkeypatch.setattr(tui_client, "_transport_for", lambda credential, base, timeout: None)
    payload = tui_client.create_chat_completion(
        {"model": "cli_agent", "messages": [{"role": "user", "content": "hi"}]},
        base_url="http://example.invalid",
    )
    assert payload["choices"][0]["message"]["content"] == "OK"
    assert seen["body"]["stream"] is False
    assert "background" not in seen["body"], (
        "a background:true chat completion returns an acceptance handle, not an answer; "
        "this binding must not be able to ask for one"
    )
    assert httpx is not None  # imported only so a future transport swap is noticed here

def test_native_id_uses_owned_route_and_canonical_receipt(monkeypatch):
    from unittest.mock import Mock

    receipt = _receipt(native_provider="agy")
    submit = Mock(return_value=receipt)
    poll = Mock(return_value={**receipt, "status": "completed", "output_text": "native answer"})
    legacy = Mock(side_effect=AssertionError("legacy task route was called"))
    monkeypatch.setattr("swarm.tui.client.create_native_chat_job", submit)
    monkeypatch.setattr("swarm.tui.client.fetch_chat_job", poll)
    monkeypatch.setattr("swarm.tui.client.create_chat_job", legacy)
    monkeypatch.setattr("swarm.tui.client.create_chat_completion", legacy)

    result = runner.invoke(_app(), [
        "--agent", "agy", "--provider", "agy", "--native-session-id", "native-b",
        "--prompt", "exact prompt", "--request-id", receipt["request_id"], "--json",
    ])
    assert result.exit_code == EXIT_OK, result.output
    document = json.loads(result.stdout)
    assert document["session_id"] == receipt["conversation_id"]
    assert document["request_id"] == receipt["request_id"]
    assert document["message"]["content"] == "native answer"
    assert document["target"]["params_cli"] == "agy"
    body = submit.call_args.args[0]
    assert body["native_session_id"] == "native-b"
    assert "conversation_id" not in body
    poll.assert_called_once()
    legacy.assert_not_called()


@pytest.mark.parametrize("flag", ["--session", "--conversation"])
def test_native_id_conflicts_with_canonical_target(flag):
    result = runner.invoke(_app(), [
        "--agent", "agy", "--native-session-id", "native-b", flag, "thread",
        "--prompt", "test",
    ])
    assert result.exit_code == EXIT_USAGE
    assert "cannot be combined" in result.stderr


def test_native_poll_timeout_keeps_receipt_and_never_resubmits(monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import Mock

    receipt = _receipt(native_provider="agy")
    elapsed = 0.0

    def poll(_job_id, *, timeout, **_kwargs):
        nonlocal elapsed
        assert 0 < timeout <= 0.5
        elapsed += timeout
        return receipt

    submit = Mock(return_value=receipt)
    fetch = Mock(side_effect=poll)
    monkeypatch.setattr("swarm.tui.client.create_native_chat_job", submit)
    monkeypatch.setattr("swarm.tui.client.fetch_chat_job", fetch)
    monkeypatch.setattr(cli, "time", SimpleNamespace(monotonic=lambda: elapsed, sleep=lambda _seconds: None))
    result = runner.invoke(_app(), [
        "--agent", "agy", "--native-session-id", "native-b", "--prompt", "exact",
        "--request-id", receipt["request_id"], "--wait-timeout", "0.5", "--json",
    ])

    assert result.exit_code == cli.EXIT_UNAVAILABLE, result.output
    assert receipt["id"] in result.stderr
    assert receipt["request_id"] in result.stderr
    assert "oswarm chat-jobs show" in result.stderr
    submit.assert_called_once()
    fetch.assert_called_once()


def test_native_poll_transport_error_keeps_accepted_ids(monkeypatch):
    from unittest.mock import Mock

    from swarm.tui.client import SwarmApiError

    receipt = _receipt(native_provider="agy")
    submit = Mock(return_value=receipt)
    monkeypatch.setattr("swarm.tui.client.create_native_chat_job", submit)
    monkeypatch.setattr(
        "swarm.tui.client.fetch_chat_job", Mock(side_effect=SwarmApiError("transport lost")),
    )
    result = runner.invoke(_app(), [
        "--agent", "agy", "--native-session-id", "native-b", "--prompt", "exact",
        "--request-id", receipt["request_id"], "--json",
    ])
    assert result.exit_code == cli.EXIT_UNAVAILABLE
    assert f"oswarm chat-jobs show {receipt['id']}" in result.stderr
    assert receipt["request_id"] in result.stderr
    submit.assert_called_once()


def test_native_uncertain_submit_reports_idempotency_id(monkeypatch):
    from unittest.mock import Mock

    from swarm.tui.client import SwarmApiError

    submit = Mock(side_effect=SwarmApiError("connection lost after submit"))
    monkeypatch.setattr("swarm.tui.client.create_native_chat_job", submit)
    result = runner.invoke(_app(), [
        "--agent", "agy", "--native-session-id", "native-b", "--prompt", "exact",
    ])

    assert result.exit_code == cli.EXIT_UNAVAILABLE
    submit.assert_called_once()
    assert f"--request-id {submit.call_args.args[0]['request_id']}" in result.stderr


def test_native_poll_refuses_mismatched_request_id(monkeypatch):
    from unittest.mock import Mock

    receipt = _receipt(native_provider="agy")
    monkeypatch.setattr("swarm.tui.client.create_native_chat_job", Mock(return_value=receipt))
    monkeypatch.setattr("swarm.tui.client.fetch_chat_job", Mock(return_value={
        **receipt, "request_id": receipt["id"], "status": "completed", "output_text": "wrong answer",
    }))
    result = runner.invoke(_app(), [
        "--agent", "agy", "--native-session-id", "native-b", "--prompt", "exact",
        "--request-id", receipt["request_id"], "--json",
    ])
    assert result.exit_code == EXIT_NOT_SUCCEEDED
    assert result.stdout == ""
    assert f"oswarm chat-jobs show {receipt['id']}" in result.stderr


def test_pi_script_forwards_and_requires_both_binding_pins(monkeypatch):
    from unittest.mock import Mock

    receipt = _receipt(native_provider="pi", agent_id="pi_agent")
    submit = Mock(return_value=receipt)
    poll = Mock(return_value={**receipt, "status": "completed", "output_text": "done"})
    monkeypatch.setattr("swarm.tui.client.create_native_chat_job", submit)
    monkeypatch.setattr("swarm.tui.client.fetch_chat_job", poll)
    args = [
        "--agent", "pi_agent", "--provider", "pi", "--native-session-id", "native-b",
        "--prompt", "hello", "--request-id", receipt["request_id"], "--json",
        "--expected-conversation-id", receipt["conversation_id"],
    ]
    assert runner.invoke(_app(), args).exit_code != EXIT_OK
    submit.assert_not_called()
    result = runner.invoke(_app(), [*args, "--expected-binding-tag", "b" * 64])
    assert result.exit_code == EXIT_OK, result.output
    body = submit.call_args.args[0]
    assert body["expected_conversation_id"] == receipt["conversation_id"]
    assert body["expected_binding_tag"] == "b" * 64
    submit.assert_called_once()


@pytest.mark.parametrize("flags", [[], ["--durable"]])
def test_pinned_pi_refuses_initial_receipt_for_different_conversation(monkeypatch, flags):
    from unittest.mock import Mock

    receipt = _receipt(native_provider="pi", agent_id="pi_agent")
    submit = Mock(return_value=receipt)
    poll = Mock(return_value={**receipt, "status": "completed", "output_text": "unrelated"})
    monkeypatch.setattr("swarm.tui.client.create_native_chat_job", submit)
    monkeypatch.setattr("swarm.tui.client.fetch_chat_job", poll)
    result = runner.invoke(_app(), [
        "--agent", "pi_agent", "--provider", "pi", "--native-session-id", "native-b",
        "--expected-conversation-id", "expected-b", "--expected-binding-tag", "b" * 64,
        "--prompt", "hello", "--request-id", receipt["request_id"], "--json", *flags,
    ])
    assert result.exit_code == EXIT_NOT_SUCCEEDED and "mismatched" in result.stderr
    poll.assert_not_called()
    submit.assert_called_once()
