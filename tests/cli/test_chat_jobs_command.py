"""``os-cli chat-jobs`` command bodies: what a script can decide from the output.

These are the properties a *script* depends on and cannot infer from a help
screen — which exit class a terminal state produces, that acceptance is not
completion, that ``--json`` stdout is one document and nothing else, and that a
bounded wait reattaches by job id instead of re-sending.

The transport is stubbed here on purpose. What a *real* server and a *real*
child process do is proved separately in
``tests/cli/test_chat_jobs_cli_subprocess.py``; duplicating a server per exit
class would buy nothing this file does not already assert about the shape.

Limits, stated rather than implied
----------------------------------
* Nothing here contacts a seat. A stubbed receipt is a receipt; the durable
  lifecycle itself is proved by ``tests/views/test_chat_jobs_cli_durable.py``.
* The client's own HTTP behaviour — including the identity the server accepts —
  is exercised against a real server in the subprocess file, not here.
"""
from __future__ import annotations

import json

import pytest
from typer.testing import CliRunner

from swarm.cli import chat_jobs as cli
from swarm.core import chat_jobs as core

runner = CliRunner()

RECEIPT = {
    "id": "11111111-1111-4111-8111-111111111111",
    "request_id": "22222222-2222-4222-8222-222222222222",
    "conversation_id": "thread-1",
    "agent_id": "seat-1",
    "status": "queued",
    "cancel_requested": False,
    "output_text": "",
    "error": "",
    "kind": "cli",
}


def _receipt(**overrides):
    return {**RECEIPT, **overrides}


def test_the_waiting_set_is_the_services_own():
    """A rename in the service must fail here, not change what ``--wait`` waits for."""
    assert set(cli.ACTIVE_STATUSES) == set(core.ACTIVE)
    assert cli.SUCCESS_STATUS == "completed"


def test_accepted_work_exits_zero_and_is_not_reported_as_done(monkeypatch):
    sent = {}

    def create(body, **kwargs):
        sent.update(body)
        # The real endpoint echoes the request id it accepted; a stub that
        # returns a fixed one cannot show that the generated id was sent.
        return _receipt(request_id=body["request_id"])

    monkeypatch.setattr(cli, "create_chat_job", create)
    result = runner.invoke(cli.app, [
        "create", "--conversation-id", "thread-1", "--agent-id", "seat-1",
        "--model", "seat-1", "--input", "do the work", "--json",
    ])
    assert result.exit_code == 0, result.output
    receipt = json.loads(result.stdout)
    assert receipt["status"] == "queued"
    assert receipt["output_text"] == ""
    # The generated request id is what makes a later retry a re-read, so it must
    # have been sent — and be a real UUID, not a placeholder.
    assert sent["request_id"] == receipt["request_id"]
    assert sent["input"] == "do the work"


def test_human_output_says_accepted_not_completed(monkeypatch):
    monkeypatch.setattr(cli, "create_chat_job", lambda body, **kwargs: _receipt())
    result = runner.invoke(cli.app, [
        "create", "--conversation-id", "thread-1", "--agent-id", "seat-1",
        "--model", "seat-1", "--input", "do the work",
    ])
    assert result.exit_code == 0, result.output
    assert "Accepted." in result.output
    assert "status           queued" in result.output
    assert "kind             cli" in result.output


def test_wait_reports_completion_and_exits_zero(monkeypatch):
    reads = []

    def create(body, **kwargs):
        return _receipt(status="running")

    def fetch(job_id, **kwargs):
        reads.append(job_id)
        return _receipt(status="completed", output_text="the answer")

    monkeypatch.setattr(cli, "create_chat_job", create)
    monkeypatch.setattr(cli, "fetch_chat_job", fetch)
    monkeypatch.setattr(cli.time, "sleep", lambda seconds: None)
    result = runner.invoke(cli.app, [
        "create", "--conversation-id", "thread-1", "--agent-id", "seat-1",
        "--model", "seat-1", "--input", "do the work", "--json", "--wait",
    ])
    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["status"] == "completed"
    assert reads == [RECEIPT["id"]]


@pytest.mark.parametrize("terminal", ["failed", "cancelled", "interrupted"])
def test_wait_reports_a_non_completion_as_its_own_exit_class(monkeypatch, terminal):
    monkeypatch.setattr(cli, "create_chat_job", lambda body, **kwargs: _receipt(status="running"))
    monkeypatch.setattr(
        cli, "fetch_chat_job",
        lambda job_id, **kwargs: _receipt(status=terminal, error="it did not work"),
    )
    monkeypatch.setattr(cli.time, "sleep", lambda seconds: None)
    result = runner.invoke(cli.app, [
        "create", "--conversation-id", "thread-1", "--agent-id", "seat-1",
        "--model", "seat-1", "--input", "do the work", "--json", "--wait",
    ])
    assert result.exit_code == cli.EXIT_NOT_SUCCEEDED
    assert terminal in result.stderr
    # The receipt still reaches stdout: a script gets the machine fact and the
    # exit class, and neither replaces the other.
    assert json.loads(result.stdout)["status"] == terminal


def test_an_expired_wait_is_unavailable_and_names_the_job(monkeypatch):
    """The bound must reattach, not re-send: the job id is the whole point."""
    monkeypatch.setattr(cli, "create_chat_job", lambda body, **kwargs: _receipt(status="running"))
    monkeypatch.setattr(cli, "fetch_chat_job", lambda job_id, **kwargs: _receipt(status="running"))
    monkeypatch.setattr(cli.time, "sleep", lambda seconds: None)
    result = runner.invoke(cli.app, [
        "create", "--conversation-id", "thread-1", "--agent-id", "seat-1",
        "--model", "seat-1", "--input", "do the work", "--json",
        "--wait", "--timeout", "0",
    ])
    assert result.exit_code == cli.EXIT_UNAVAILABLE
    assert RECEIPT["id"] in result.stderr
    assert "reattach" in result.stderr


def test_json_mode_prints_exactly_one_document(monkeypatch):
    monkeypatch.setattr(cli, "create_chat_job", lambda body, **kwargs: _receipt())
    result = runner.invoke(cli.app, [
        "create", "--conversation-id", "thread-1", "--agent-id", "seat-1",
        "--model", "seat-1", "--input", "do the work", "--json",
    ])
    assert "\x1b" not in result.stdout
    # One document, and nothing around it: decoding the whole stream is
    # the property a consumer depends on, so it is asserted that way.
    assert json.loads(result.stdout) == _receipt()
    assert result.stdout == json.dumps(_receipt(), indent=2) + "\n"


def test_structured_input_from_a_file_is_sent_verbatim(monkeypatch):
    sent = {}
    monkeypatch.setattr(
        cli, "create_chat_job",
        lambda body, **kwargs: (sent.update(body), _receipt(request_id=body["request_id"]))[1],
    )
    result = runner.invoke(cli.app, ["create", "--file", "-", "--json"], input=json.dumps({
        "request_id": "33333333-3333-4333-8333-333333333333",
        "conversation_id": "thread-1", "agent_id": "seat-1", "model": "seat-1",
        "input": "from a file", "params": {"model": "seat-1", "variant": "skeptic_loop"},
    }))
    assert result.exit_code == 0, result.output
    assert sent["params"] == {"model": "seat-1", "variant": "skeptic_loop"}
    assert sent["request_id"] == "33333333-3333-4333-8333-333333333333"


def test_params_is_a_json_object_or_a_usage_error(tmp_path):
    path = tmp_path / "params.json"
    path.write_text('["not", "an", "object"]')
    for value, fragment in (
        ("[1, 2]", "JSON **object**"),
        ("{not json", "not valid JSON"),
        ("@/nonexistent/path.json", "not a readable file"),
    ):
        result = runner.invoke(cli.app, [
            "create", "--conversation-id", "thread-1", "--agent-id", "seat-1",
            "--model", "seat-1", "--input", "x", "--params", value,
        ])
        assert result.exit_code == cli.EXIT_USAGE, value
        assert fragment in result.stderr
    result = runner.invoke(cli.app, [
        "create", "--conversation-id", "thread-1", "--agent-id", "seat-1",
        "--model", "seat-1", "--input", "x", "--params", f"@{path}",
    ])
    assert result.exit_code == cli.EXIT_USAGE
    assert "JSON **object**" in result.stderr


@pytest.mark.parametrize("args", [
    ["create", "--agent-id", "seat-1", "--model", "seat-1", "--input", "x"],
    ["create", "--conversation-id", "thread-1", "--model", "seat-1", "--input", "x"],
    ["create", "--conversation-id", "thread-1", "--agent-id", "seat-1", "--input", "x"],
    ["create", "--conversation-id", "thread-1", "--agent-id", "seat-1", "--model", "seat-1"],
    ["create", "--conversation-id", "t", "--agent-id", "a", "--model", "m", "--input", " "],
    # A body assembled from some flags and some file would be a request the
    # operator did not write; the command refuses rather than merging them.
    ["create", "--conversation-id", "t", "--input", "x", "--file", "-"],
])
def test_an_incomplete_request_is_a_usage_error_and_spends_no_request(monkeypatch, args):
    called = []
    monkeypatch.setattr(cli, "create_chat_job", lambda *a, **k: called.append(a))
    result = runner.invoke(cli.app, [*args, "--json"], input="{}")
    assert result.exit_code == cli.EXIT_USAGE, result.output
    assert result.stdout == ""
    assert called == []


def test_a_missing_flag_never_reaches_the_transport(monkeypatch):
    called = []
    monkeypatch.setattr(cli, "create_chat_job", lambda *a, **k: called.append(a))
    result = runner.invoke(cli.app, ["create", "--conversation-id", "thread-1"])
    assert result.exit_code == cli.EXIT_USAGE
    assert result.stdout == ""
    assert called == []


def test_cancel_reports_a_request_not_a_stop(monkeypatch):
    monkeypatch.setattr(
        cli, "cancel_chat_job",
        lambda job_id, **kwargs: _receipt(status="running", cancel_requested=True),
    )
    result = runner.invoke(cli.app, ["cancel", RECEIPT["id"]])
    assert result.exit_code == 0, result.output
    assert "Stop requested" in result.output
    assert "status           running" in result.output
    assert "cancel_requested true" in result.output


def test_list_reports_an_empty_collection_as_a_real_answer(monkeypatch):
    monkeypatch.setattr(cli, "fetch_chat_jobs", lambda *a, **k: {"jobs": []})
    result = runner.invoke(cli.app, ["list", "--conversation-id", "thread-1"])
    assert result.exit_code == 0, result.output
    assert "No background work recorded" in result.output


def test_list_prints_one_row_per_receipt(monkeypatch):
    monkeypatch.setattr(cli, "fetch_chat_jobs", lambda *a, **k: {
        "jobs": [_receipt(), _receipt(id="44444444-4444-4444-8444-444444444444", status="failed")],
    })
    result = runner.invoke(cli.app, ["list", "--conversation-id", "thread-1"])
    assert result.exit_code == 0, result.output
    assert "queued  kind=cli" in result.output
    assert "failed  kind=cli" in result.output


def test_show_reattaches_to_one_receipt(monkeypatch):
    seen = []
    monkeypatch.setattr(cli, "fetch_chat_job", lambda job_id, **kwargs: seen.append(job_id) or _receipt())
    result = runner.invoke(cli.app, ["show", RECEIPT["id"], "--json"])
    assert result.exit_code == 0, result.output
    assert seen == [RECEIPT["id"]]
    assert json.loads(result.stdout)["id"] == RECEIPT["id"]


def test_no_input_forbids_stdin_without_waiting():
    result = runner.invoke(cli.app, ["create", "--file", "-", "--no-input"])
    assert result.exit_code == cli.EXIT_USAGE
    assert "--no-input forbids" in result.stderr


def test_help_names_the_four_operations_and_the_exit_classes():
    result = runner.invoke(cli.app, ["--help"])
    assert result.exit_code == 0
    for verb in ("create", "list", "show", "cancel"):
        assert verb in result.output
    create_help = runner.invoke(cli.app, ["create", "--help"])
    assert "Exit classes:" in create_help.output
    assert "interrupted" in create_help.output