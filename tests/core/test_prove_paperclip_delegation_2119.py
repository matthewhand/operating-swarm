"""#2119 — the correlation proof has to be able to fail.

`scripts/prove_paperclip_delegation_2119.py` exists to say "OS and the instance agree on
every correlated id". That claim is worthless unless the comparison can be made to print
`DIFF`, so this file has two halves, and which half can prove what is the finding from
this leaf rather than a detail:

**Half 1 — the falsifier.** ``correlate()`` takes two views as arguments, so a
disagreement is expressible and each field can be broken one at a time.

**Half 2 — the shipped script end to end** against a loopback Paperclip: transport,
credential refusal, and the comment rules that decide whether a worker's answer is real.

The split exists because a single loopback instance **cannot** falsify the correlation. Both
sides of that comparison read the same server, so they agree by construction however wrong
the extraction is. An earlier version of this file wrote ten "disagreement" tests that drove
one instance, and every one of them was green against a script whose company check did not
exist — they proved the server echoed itself, not that the comparison compares. A comment
in the script now records that, so the trap is not re-entered quietly.
"""

from __future__ import annotations

import importlib.util
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "scripts" / "prove_paperclip_delegation_2119.py"

# The capture this file encodes: the real task of 2026-10-06.
REAL_TASK = "aafaf670-bdee-4329-9739-c9d1368c24cb"
REAL_RUN = "8f71b210-848c-42da-9c6a-b6127c8d80b3"
REAL_WORKER = "ecab93f1-8611-4082-8ab8-0f84bcfb8fc6"
REAL_COMPANY = "cb1d3e41-8aad-4c3c-b291-16cf7b002a96"
REAL_IDENT = "OSI-23"
REAL_RESULT = "PONG-2119"
TOKEN = "test-board-token-value-not-a-real-credential"

#: Every field the script claims to check. A check that is dropped from ``correlate()``
#: must make this set mismatch, or "no disagreement" could just mean "no check".
EXPECTED_LABELS = {
    "task id", "identifier", "assignee", "status", "company",
    "run count", "run ids", "result text",
}


def _load_script():
    spec = importlib.util.spec_from_file_location("prove_paperclip_delegation_2119", SCRIPT)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _run(**over: Any) -> dict[str, Any]:
    row = {
        "run_id": REAL_RUN,
        "status": "succeeded",
        "agent_id": REAL_WORKER,
        "started_at": "2026-10-06T01:18:42.226Z",
        "finished_at": "2026-10-06T01:18:54.196Z",
    }
    row.update(over)
    return row


def _os_view(**over: Any) -> dict[str, Any]:
    """What OS's shipped bridge produced, as printed in section A of the script."""
    view = {
        "task_id": REAL_TASK,
        "identifier": REAL_IDENT,
        "assignee_agent_id": REAL_WORKER,
        "company_id": REAL_COMPANY,
        "status": "done",
        "runs": [_run()],
        "result": REAL_RESULT,
        "result_available": True,
        "terminal": True,
        "state": "result",
        "task_ref": f"paperclip:issue:{REAL_TASK}",
        "identifier_": None,
    }
    view.update(over)
    return view


def _rest_view(**over: Any) -> dict[str, Any]:
    """What the instance itself says, as printed in section B."""
    view = {
        "task_id": REAL_TASK,
        "identifier": REAL_IDENT,
        "assignee_agent_id": REAL_WORKER,
        "company_id": REAL_COMPANY,
        "status": "done",
        "runs": [_run()],
        "agent_result_text": REAL_RESULT,
    }
    view.update(over)
    return view


def _disagreements(os_view: dict[str, Any], rest_view: dict[str, Any]) -> list[str]:
    return [label for label, _l, _r, agrees in _load_script().correlate(os_view, rest_view) if not agrees]


# ==========================================================================
# half 1 — the falsifier: one field wrong must be caught, alone
# ==========================================================================


def test_two_identical_views_agree_on_every_field() -> None:
    rows = _load_script().correlate(_os_view(), _rest_view())
    assert [label for label, _l, _r, agrees in rows if not agrees] == []
    # Every claimed field must actually be checked, or a dropped check is invisible.
    assert {label for label, _l, _r, _a in rows} == EXPECTED_LABELS


@pytest.mark.parametrize(
    ("os_key", "rest_key", "label"),
    [
        ("task_id", "task_id", "task id"),
        ("identifier", "identifier", "identifier"),
        ("assignee_agent_id", "assignee_agent_id", "assignee"),
        ("status", "status", "status"),
        ("company_id", "company_id", "company"),
    ],
)
def test_each_identity_field_detects_its_own_disagreement_alone(os_key, rest_key, label) -> None:
    rows = _load_script().correlate(_os_view(**{os_key: "OS-SAYS-ONE"}), _rest_view(**{rest_key: "REST-SAYS-ANOTHER"}))
    bad = [name for name, _a, _b, agrees in rows if not agrees]
    assert bad == [label], f"expected only {label!r} to disagree, got {bad}"


def test_a_result_text_disagreement_is_caught_alone() -> None:
    rows = _load_script().correlate(_os_view(result="PONG-FROM-OS"), _rest_view(agent_result_text="PONG-FROM-REST"))
    assert [name for name, _a, _b, agrees in rows if not agrees] == ["result text"]


def test_an_absent_field_on_one_side_is_never_equal_to_a_value_on_the_other() -> None:
    """`None` vs a real value must not read as agreement -- the truthiness trap."""
    assert _disagreements(_os_view(identifier=None), _rest_view()) == ["identifier"]
    assert _disagreements(_os_view(), _rest_view(identifier=None)) == ["identifier"]
    # Two absent fields agree, which is true and proves nothing.
    assert _disagreements(_os_view(identifier=None), _rest_view(identifier=None)) == []


def test_a_missing_run_on_one_side_is_a_disagreement_not_a_pass() -> None:
    """A manually projected status carries no run. That is the execution tell."""
    assert "run count" in _disagreements(_os_view(), _rest_view(runs=[]))
    assert "run ids" in _disagreements(_os_view(), _rest_view(runs=[]))
    assert "run count" in _disagreements(_os_view(runs=[]), _rest_view())
    assert "run ids" in _disagreements(_os_view(runs=[]), _rest_view())


def test_a_differing_run_id_set_is_caught_while_the_count_still_agrees() -> None:
    other = _run(run_id="99999999-0000-0000-0000-000000000000")
    bad = _disagreements(_os_view(runs=[other]), _rest_view())
    assert bad == ["run ids"], "same count, different ids: only the id set may fail"


def test_an_extra_run_on_one_side_is_caught() -> None:
    two = [_run(), _run(run_id="99999999-0000-0000-0000-000000000000")]
    bad = _disagreements(_os_view(runs=two), _rest_view())
    assert set(bad) == {"run count", "run ids"}


def test_run_id_comparison_is_order_insensitive() -> None:
    a = _os_view(runs=[_run(run_id="aaa"), _run(run_id="bbb")])
    b = _rest_view(runs=[_run(run_id="bbb"), _run(run_id="aaa")])
    assert _disagreements(a, b) == [], "ordering is not a disagreement"


def test_a_disagreeing_view_never_yields_an_all_ok_row_set() -> None:
    """The shape a broken comparison would produce: every row green."""
    rows = _load_script().correlate(_os_view(status="queued"), _rest_view(status="done"))
    assert any(not row[3] for row in rows), "a status disagreement produced no failed row"


# ==========================================================================
# half 2 — the shipped script, end to end, against a loopback instance
# ==========================================================================


class _Instance:
    def __init__(self, issue, runs, comments, token: str):
        self.issue, self.runs, self.comments, self.token = issue, runs, comments, token
        self.seen: list[str] = []
        #: Rows served for the Nth and later ``/api/issues/<id>`` GETs.
        #:
        #: A loopback instance that answers every request identically cannot express the
        #: two failures this file has to pin: OS's bridge and the script's own REST read
        #: hitting *different* rows, or one of them 404ing while the other succeeds. Both
        #: are real -- a reference that resolves somewhere else, and a task deleted between
        #: two reads -- and both are what makes an end-to-end comparison meaningful at all.
        self.issue_after_first: Any = None
        self.issue_404_after_first = False
        self._issue_gets = 0

    def handler(self):
        instance = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                instance.seen.append(self.path)
                if self.headers.get("Authorization") != f"Bearer {instance.token}":
                    self._send(401, {"error": "Unauthorized"})
                    return
                path = self.path
                if path.endswith("/comments"):
                    self._send(200, instance.comments)
                elif path.endswith("/runs"):
                    self._send(200, instance.runs)
                else:
                    instance._issue_gets += 1
                    if instance._issue_gets > 1 and instance.issue_404_after_first:
                        self._send(404, {"error": "Not found"})
                    elif instance._issue_gets > 1 and instance.issue_after_first is not None:
                        self._send(200, instance.issue_after_first)
                    elif instance.issue is None or path != f"/api/issues/{instance.issue['id']}":
                        self._send(404, {"error": "Not found"})
                    else:
                        self._send(200, instance.issue)

            def _send(self, code: int, payload: Any) -> None:
                raw = json.dumps(payload).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def log_message(self, *args: Any) -> None:  # noqa: ARG002 - silence
                return

        return Handler


@pytest.fixture
def instance(tmp_path, monkeypatch):
    creds = tmp_path / "credentials"
    creds.mkdir()
    (creds / "board-integration-token.txt").write_text(TOKEN, encoding="utf-8")
    (creds / "demo-company-id.txt").write_text(REAL_COMPANY, encoding="utf-8")
    monkeypatch.setenv("PC_ROOT", str(tmp_path))
    started: list[ThreadingHTTPServer] = []

    def build(issue="default", runs="default", comments="default", token: str = TOKEN):
        inst = _Instance(
            _issue() if issue == "default" else issue,
            _rest_runs() if runs == "default" else runs,
            _rest_comments() if comments == "default" else comments,
            token,
        )
        server = ThreadingHTTPServer(("127.0.0.1", 0), inst.handler())
        started.append(server)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        return inst, f"http://127.0.0.1:{server.server_address[1]}"

    yield build

    for server in started:
        server.shutdown()
        server.server_close()


def _issue(**over: Any) -> dict[str, Any]:
    row = {
        "id": REAL_TASK,
        "identifier": REAL_IDENT,
        "assigneeAgentId": REAL_WORKER,
        "companyId": REAL_COMPANY,
        "status": "done",
        "title": "probe",
        "createdAt": "2026-10-06T01:18:42Z",
        "completedAt": "2026-10-06T01:18:52Z",
    }
    row.update(over)
    return row


def _rest_runs(**over: Any) -> list[dict[str, Any]]:
    row = {
        "runId": REAL_RUN,
        "status": "succeeded",
        "agentId": REAL_WORKER,
        "startedAt": "2026-10-06T01:18:42.226Z",
        "finishedAt": "2026-10-06T01:18:54.196Z",
    }
    row.update(over)
    return [row]


def _rest_comments(**over: Any) -> list[dict[str, Any]]:
    return [_agent_comment(**over)]


def _agent_comment(**over: Any) -> dict[str, Any]:
    """One comment row. `_rest_comments` wraps it so a case can pass a whole list."""
    row = {
        "id": "c1",
        "createdAt": "2026-10-06T01:18:54.200Z",
        "authorType": "agent",
        "authorAgentId": REAL_WORKER,
        "createdByRunId": REAL_RUN,
        "issueId": REAL_TASK,
        "body": REAL_RESULT,
    }
    row.update(over)
    return row


def _run_case(base_url: str, task: str = f"paperclip:issue:{REAL_TASK}") -> int:
    return _load_script().main(["--task", task, "--base-url", base_url])


def test_the_script_exits_zero_on_a_fully_agreeing_instance(instance, capsys) -> None:
    _inst, base_url = instance()
    code = _run_case(base_url)
    out = capsys.readouterr().out
    assert code == 0, out
    assert "PASS: OS and the instance agree on every correlated id." in out
    assert "DIFF" not in out
    # Every claimed field printed an ``ok`` row.
    for label in EXPECTED_LABELS:
        assert f"ok    {label}:" in out, label


def test_the_script_states_what_it_did_not_prove(instance, capsys) -> None:
    """Agreement is not execution. The script must keep saying so."""
    _inst, base_url = instance()
    assert _run_case(base_url) == 0
    out = capsys.readouterr().out
    assert "not proved by this script" in out
    assert "projected" in out
    assert "run_count=1" in out
    assert REAL_RESULT in out


def test_a_system_acknowledgement_is_not_read_as_the_worker_answer(instance, capsys) -> None:
    """Paperclip writes `authorType: system` notes on the very same route."""
    _inst, base_url = instance(
        comments=[
            _agent_comment(id="s1", createdAt="2026-10-06T01:19:00Z", authorType="system",
                           body="RESULT not recorded"),
            _agent_comment(),
        ]
    )
    assert _run_case(base_url) == 0
    out = capsys.readouterr().out
    assert f'"agent_result_text": "{REAL_RESULT}"' in out
    assert "RESULT not recorded" not in out


def test_a_deleted_agent_comment_is_not_the_current_record(instance, capsys) -> None:
    """The DELETED one is the latest, so "last agent comment wins" cannot rescue it.

    Ordering the deleted comment *after* the live one made this test pass whether or not
    the deletion filter existed -- the surviving comment answered either way. F7 caught it.
    """
    _inst, base_url = instance(
        comments=[
            _agent_comment(id="live", createdAt="2026-10-06T01:18:54.200Z", body=REAL_RESULT),
            _agent_comment(id="gone", createdAt="2026-10-06T01:30:00Z",
                           body="retracted answer", deletedAt="2026-10-06T01:31:00Z"),
        ]
    )
    assert _run_case(base_url) == 0
    out = capsys.readouterr().out
    assert f'"agent_result_text": "{REAL_RESULT}"' in out
    assert "retracted answer" not in out


def test_the_latest_agent_comment_wins_when_several_exist(instance, capsys) -> None:
    _inst, base_url = instance(
        comments=[
            _agent_comment(id="old", createdAt="2026-10-06T01:00:00Z", body="first answer"),
            _agent_comment(id="new", createdAt="2026-10-06T01:18:54.200Z"),
        ]
    )
    assert _run_case(base_url) == 0
    out = capsys.readouterr().out
    assert "first answer" not in out


def test_a_disagreement_makes_the_script_exit_one_and_name_the_field(instance, capsys) -> None:
    """The end-to-end verdict, and the falsifier F11 deleted.

    A single instance cannot make OS's DTO and the raw REST disagree about a field they
    both read from the same row -- that is the trap this file documents. What it *can* do
    is make them disagree about a field OS does not surface: the script's REST view carries
    ``identifier`` from the issue row, and the issue row here names a different issue than
    the one OS's bridge found, which happens whenever a task reference resolves to a row
    whose id differs from the requested id. The script must then exit 1 and name it.
    """
    inst, base_url = instance()
    # OS's read (the first GET) gets the real task; the script's own REST read (the second)
    # gets a row for a DIFFERENT task: a reference that resolves somewhere unexpected.
    inst.issue_after_first = _issue(id="someone-elses-task")
    code = _run_case(base_url)
    out = capsys.readouterr().out
    assert code == 1, out
    assert "DIFF" in out
    assert "FAIL:" in out
    assert "task id" in out.split("FAIL:")[1]


def test_an_unreadable_task_is_reported_as_unreadable_not_as_a_disagreement(instance, capsys) -> None:
    """F13's target: a REST read that failed must not fall through into the comparison.

    Without the guard the empty view is correlated against a populated one, so every field
    reads as a ``DIFF`` and the failure names the wrong thing -- it says the two sides
    disagree when in fact one of them was never read.
    """
    inst, base_url = instance()
    # OS's read succeeds; the script's own REST read 404s -- the task was removed, or the
    # reference never resolved, between two reads seconds apart.
    inst.issue_404_after_first = True
    code = _run_case(base_url)
    out = capsys.readouterr().out
    assert code == 1, out
    # It must name the failed read, and must not pretend to have compared anything.
    assert "instance answered 404" in out
    assert "== C. correlation ==" not in out
    assert "DIFF" not in out


def test_an_empty_comment_body_is_not_an_answer(instance, capsys) -> None:
    _inst, base_url = instance(
        comments=[_agent_comment(body="   "), _agent_comment()]
    )
    assert _run_case(base_url) == 0
    assert f'"agent_result_text": "{REAL_RESULT}"' in capsys.readouterr().out


def test_an_unknown_task_is_a_failure_not_an_empty_pass(instance, capsys) -> None:
    _inst, base_url = instance(issue=None)
    code = _run_case(base_url, task="paperclip:issue:00000000-dead-0000-beef-000000000000")
    out = capsys.readouterr().out
    assert code == 1, out
    assert "FAIL" in out


def test_a_refused_credential_is_a_failure_not_a_transport_blur(instance, capsys) -> None:
    """A 401 means the claim is unverified. It must never exit 0."""
    _inst, base_url = instance(token="the-real-one")
    creds = Path(os.environ["PC_ROOT"]) / "credentials" / "board-integration-token.txt"
    creds.write_text("wrong-token", encoding="utf-8")
    code = _run_case(base_url)
    out = capsys.readouterr().out
    assert code == 1, out
    assert "FAIL" in out
    assert "auth" in out.lower()


def test_a_dead_instance_is_a_failure(instance, capsys) -> None:
    _inst, base_url = instance()
    port = base_url.rsplit(":", 1)[1]
    code = _run_case(f"http://127.0.0.1:{port}".replace(port, "1"))
    assert code == 1
    assert "FAIL" in capsys.readouterr().out


def test_the_script_never_prints_the_credential_value(instance, capsys) -> None:
    _inst, base_url = instance()
    assert _run_case(base_url) == 0
    out = capsys.readouterr().out
    assert TOKEN not in out
    assert "board-integration-token.txt" in out


def test_a_missing_credential_directory_says_so_instead_of_exiting_clean(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("PC_ROOT", str(tmp_path / "nothing-here"))
    with pytest.raises(SystemExit) as excinfo:
        _load_script().main(["--task", f"paperclip:issue:{REAL_TASK}", "--base-url", "http://127.0.0.1:1"])
    assert "cannot verify anything" in str(excinfo.value)


def test_an_empty_task_argument_is_refused_without_a_request(instance, capsys) -> None:
    inst, base_url = instance()
    assert _load_script().main(["--task", "   ", "--base-url", base_url]) == 1
    assert "no task id" in capsys.readouterr().out
    assert inst.seen == [], "an empty task id must not produce any request"


def test_a_bare_task_id_reaches_the_same_task_as_the_namespaced_ref(instance) -> None:
    inst, base_url = instance()
    assert _run_case(base_url, task=REAL_TASK) == 0
    assert f"/api/issues/{REAL_TASK}" in inst.seen
