"""Paperclip as a first-class ``remote`` — task delegation, no chat fiction.

Hermetic: a loopback router stands in for the installed instance. No live
Paperclip, no model, no wakeup, no heartbeat. Every wire fact asserted here
was read from the *installed* instance's live ``GET /api/openapi.json``
(696 paths, 200 OK); the router replays only the routes this bridge binds.

The properties under test are the ones a task bridge can get wrong while
still looking healthy:

* a task id never becomes a native session id;
* an acceptance receipt is never dressed up as an answer;
* a missing result is reported as missing, not synthesised from a title;
* a foreign company, a rejected credential and an unknown task stay
  distinguishable, because the operator's next action differs for each;
* a 2xx that names no task is *not* success, because a blind retry would
  duplicate it;
* cancelling distinguishes "OS stopped observing" from "upstream confirmed".
"""

from __future__ import annotations

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest

from swarm.core import remotes as remotes_core
from swarm.core.remote_harness import (
    REMOTE_IMPL_IDS,
    capabilities_for,
    implementation_catalog,
    is_remote_impl_id,
    normalize_impl_id,
)
from swarm.core.remote_impls.paperclip import (
    PAPERCLIP_TASK_PREFIX,
    _paperclip_cancel_task,
    _paperclip_health,
    _paperclip_list,
    _paperclip_send,
    _paperclip_task,
    paperclip_task_id_of,
    paperclip_task_ref,
)
from swarm.remotes.registry import REMOTE_ADAPTER_REGISTRY, create_remote_adapter

KEY = "pcp_board_test_key_not_a_real_credential"
COMPANY = "cb1d3e41-8aad-4c3c-b291-16cf7b002a96"
FOREIGN = "00000000-0000-4000-8000-0000000000ff"
TASK = "3f0c1a52-9d84-4f0e-9c4a-1a2b3c4d5e6f"
RUN = "8a7b6c5d-4e3f-2a1b-9c8d-7e6f5a4b3c2d"
BEARER = "Bearer " + KEY


class _Router(BaseHTTPRequestHandler):
    """Route table plus a call log. ``sequence`` lets a route answer
    differently on each call so a state transition can be exercised.

    ``hangs`` models the case a route table otherwise cannot: the request
    *was* received — so the remote may already have accepted it — and then no
    answer ever comes back. The handler reads the body, records the call and
    returns without writing a response, so the client observes its own timeout
    rather than a status anybody chose."""

    routes: dict[tuple[str, str], Any] = {}
    sequence: dict[tuple[str, str], list[Any]] = {}
    hangs: set[tuple[str, str]] = set()
    hang_seconds: float = 1.5
    calls: list[tuple[str, str, Any]] = []
    auth_headers: list[str] = []

    def _respond(self, method: str) -> None:
        path = self.path.split("?", 1)[0]
        self.auth_headers.append(self.headers.get("Authorization") or "")
        length = int(self.headers.get("Content-Length") or 0)
        body = None
        if length > 0:
            raw = self.rfile.read(length).decode("utf-8")
            try:
                body = json.loads(raw)
            except ValueError:
                body = raw
        self.calls.append((method, path, body))
        if (method, path) in self.hangs:
            time.sleep(self.hang_seconds)
            self.close_connection = True
            return
        queued = self.sequence.get((method, path))
        if queued:
            status, payload = queued.pop(0)
        else:
            entry = self.routes.get((method, path))
            if entry is None:
                status, payload = 404, {"error": "no route in router"}
            else:
                status, payload = entry
        if isinstance(payload, (dict, list)):
            blob = json.dumps(payload).encode("utf-8")
            ctype = "application/json"
        else:
            blob = str(payload).encode("utf-8")
            ctype = "text/plain"
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(blob)))
        self.end_headers()
        self.wfile.write(blob)

    def do_GET(self) -> None:  # noqa: N802
        self._respond("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._respond("POST")

    def do_PATCH(self) -> None:  # noqa: N802
        self._respond("PATCH")

    def log_message(self, *args: Any) -> None:  # silence the router
        return


@pytest.fixture
def router():
    _Router.routes = {}
    _Router.sequence = {}
    _Router.hangs = set()
    _Router.hang_seconds = 1.5
    _Router.calls = []
    _Router.auth_headers = []
    # Threaded, so one connection that goes silent on purpose does not block
    # the next request — a lost create response is followed by a retry.
    server = ThreadingHTTPServer(("127.0.0.1", 0), _Router)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    _Router.base_url = f"http://127.0.0.1:{server.server_port}"
    try:
        yield _Router
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def _spec(router, **over: Any):
    fields: dict[str, Any] = {
        "id": "paperclip",
        "title": "Paperclip",
        "host_label": "local fixture",
        "base_url": router.base_url,
        "api_key": KEY,
        "api_key_env": "PAPERCLIP_TEST_KEY",
        "kind": "paperclip",
        "company_id": COMPANY,
    }
    # overrides replace defaults; passing company_id="" must be possible
    fields.update(over)
    return remotes_core.RemoteSpec(**fields)


def _ok(*, agents: list | None = None, issues: list | None = None, task: dict | None = None,
        runs: list | None = None, active: Any = None, health: Any = None,
        comments: Any = None) -> None:
    _Router.routes[("GET", "/api/health")] = (200, health if health is not None else {"status": "ok"})
    _Router.routes[("GET", f"/api/companies/{COMPANY}/agents")] = (200, agents if agents is not None else [])
    _Router.routes[("GET", f"/api/companies/{COMPANY}/issues")] = (
        200,
        {"issues": issues} if issues is not None else [],
    )
    if task is not None:
        _Router.routes[("GET", f"/api/issues/{task.get('id', TASK)}")] = (200, task)
    _Router.routes[("GET", f"/api/issues/{TASK}/runs")] = (200, {"runs": runs or []})
    _Router.routes[("GET", f"/api/issues/{TASK}/active-run")] = (
        active if active is not None else (404, {"error": "no active run"})
    )
    _Router.routes[("POST", f"/api/heartbeat-runs/{RUN}/cancel")] = (200, {"ok": True})
    if comments is not None:
        _Router.routes[("GET", f"/api/issues/{TASK}/comments")] = (200, comments)


# --------------------------------------------------------------------------
# catalog / capability shape


def test_paperclip_is_a_remote_implementation_not_a_fifth_kind() -> None:
    assert "paperclip" in REMOTE_IMPL_IDS
    assert "paperclip" in remotes_core.REMOTE_KIND_IDS
    assert normalize_impl_id("paperclipai") == "paperclip"
    assert normalize_impl_id("paper-clip") == "paperclip"
    assert is_remote_impl_id("paperclip")
    # one row in the same catalog every other harness uses, user_kind remote
    row = next(r for r in implementation_catalog() if r["id"] == "paperclip")
    assert row["kind"] == "remote"
    assert row["impl"] == "paperclip"
    assert "paperclip" in REMOTE_ADAPTER_REGISTRY


def test_task_capability_is_declared_and_sessions_is_not() -> None:
    caps = capabilities_for("paperclip")
    assert caps.tasks is True
    assert caps.sessions is False
    assert caps.agents is True
    assert caps.routines is False
    assert caps.elicit_questions is False
    # published: a client must be able to act on it
    assert caps.as_dict()["tasks"] is True
    assert caps.as_dict()["sessions"] is False


def test_no_other_harness_gained_the_task_axis() -> None:
    for impl in REMOTE_IMPL_IDS:
        if impl == "paperclip":
            continue
        assert capabilities_for(impl).tasks is False, impl


# --------------------------------------------------------------------------
# health


def test_health_probes_the_documented_route(router) -> None:
    _ok()
    spec = _spec(router)
    result = _paperclip_health(spec)
    assert result.ok is True
    assert result.state == "UP"
    assert result.http_status == 200
    assert ("GET", "/api/health", None) in router.calls
    # never the spec's default /health, which this instance does not serve
    assert not any(path == "/health" for _method, path, _b in router.calls)


def test_health_without_a_credential_is_still_a_reachable_server(router) -> None:
    _ok(health={"status": "ok"})
    result = _paperclip_health(_spec(router, api_key=""))
    assert result.ok is True
    assert result.state == "UP"
    # liveness needs no credential, and no malformed one is sent
    assert router.auth_headers == [""]


def test_health_reports_unreachable_without_claiming_a_verdict(router) -> None:
    spec = _spec(router)
    spec.base_url = "http://127.0.0.1:1"
    result = _paperclip_health(spec, timeout=0.5)
    assert result.ok is False
    assert result.state == "DOWN"


def test_health_separates_a_reachable_but_unauthenticated_server(router) -> None:
    _Router.routes[("GET", "/api/health")] = (401, {"error": "Unauthorized"})
    result = _paperclip_health(_spec(router))
    # the server answered, so "unreachable" would be false
    assert result.ok is True
    assert result.state == "DEGRADED"
    assert result.http_status == 401


# --------------------------------------------------------------------------
# list: workers for agent selection, tasks under tasks (never sessions)


def test_list_publishes_workers_and_tasks_under_their_own_keys(router) -> None:
    _ok(
        agents=[{"id": "worker-1", "name": "Reviewer", "role": "reviewer", "status": "active"}],
        issues=[{"id": TASK, "title": "Review the bridge", "status": "backlog", "identifier": "OSI-7", "issueNumber": 7}],
    )
    result = _paperclip_list(_spec(router), 5.0)
    assert result.ok is True
    assert [a["id"] for a in result.data["agents"]] == ["worker-1"]
    assert result.data["tasks"][0]["task_id"] == TASK
    assert result.data["tasks"][0]["task_ref"] == PAPERCLIP_TASK_PREFIX + TASK
    assert result.data["tasks"][0]["terminal"] is False
    # Paperclip's own operator-facing handle travels with the uuid
    assert result.data["tasks"][0]["identifier"] == "OSI-7"
    assert result.data["tasks"][0]["issue_number"] == 7
    # a task is not a resumable conversation
    assert "sessions" not in result.data
    assert result.data["task_unit"] == "paperclip_issue"


def test_list_omits_tasks_with_no_usable_id(router) -> None:
    _ok(agents=[{"name": "no id"}, {"id": "worker-1"}], issues=[{"title": "orphan"}, {"id": TASK}])
    result = _paperclip_list(_spec(router), 5.0)
    assert [a["id"] for a in result.data["agents"]] == ["worker-1"]
    assert [t["task_id"] for t in result.data["tasks"]] == [TASK]


def test_list_reports_a_foreign_company_as_a_scope_problem_not_an_auth_one(router) -> None:
    _Router.routes[("GET", f"/api/companies/{FOREIGN}/agents")] = (
        403,
        {"error": "User does not have access to this company"},
    )
    result = _paperclip_list(_spec(router, company_id=FOREIGN), 5.0)
    assert result.ok is False
    assert result.gap == "paperclip_company_forbidden"
    # the server's own words are quoted, not replaced by a guess
    assert result.detail == "User does not have access to this company"


def test_list_reports_a_rejected_credential_as_an_auth_problem(router) -> None:
    _Router.routes[("GET", f"/api/companies/{COMPANY}/agents")] = (401, {"error": "Unauthorized"})
    result = _paperclip_list(_spec(router), 5.0)
    assert result.ok is False
    assert result.gap == "paperclip_auth_required"
    assert result.action["field"] == "api_key_env"


def test_list_without_company_scope_never_guesses(router) -> None:
    result = _paperclip_list(_spec(router, company_id=""), 5.0)
    assert result.ok is False
    assert result.gap == "paperclip_company_required"
    assert router.calls == []


def test_list_without_a_credential_never_sends_a_bearer(router) -> None:
    result = _paperclip_list(_spec(router, api_key=""), 5.0)
    assert result.ok is False
    assert result.gap == "paperclip_auth_required"
    assert router.calls == []


def test_list_keeps_worker_discovery_and_says_when_the_task_list_failed(router) -> None:
    _ok(agents=[{"id": "worker-1", "name": "Reviewer"}])
    _Router.routes[("GET", f"/api/companies/{COMPANY}/issues")] = (500, {"error": "boom"})
    result = _paperclip_list(_spec(router), 5.0)
    # an empty task list would be indistinguishable from an empty company
    assert result.ok is False
    assert [a["id"] for a in result.data["agents"]] == ["worker-1"]
    assert result.data["tasks"] == []
    assert "No task list is shown rather than an empty one" in result.detail


def test_list_filters_rows_by_query(router) -> None:
    _ok(
        agents=[{"id": "worker-1", "name": "Alpha"}, {"id": "worker-2", "name": "Beta"}],
        issues=[{"id": TASK, "title": "Alpha task"}],
    )
    result = _paperclip_list(_spec(router), 5.0, query="alpha")
    assert [a["id"] for a in result.data["agents"]] == ["worker-1"]
    assert len(result.data["tasks"]) == 1


# --------------------------------------------------------------------------
# send: one task, a real reference, no fabricated answer


def test_send_creates_one_task_and_reports_a_receipt_not_an_answer(router) -> None:
    _ok()
    _Router.routes[("POST", f"/api/companies/{COMPANY}/issues")] = (
        201,
        {"id": TASK, "title": "Review the bridge", "status": "backlog", "assigneeAgentId": ""},
    )
    result = _paperclip_send(_spec(router), "Review the bridge", 5.0)
    assert result.ok is True
    data = result.data
    assert data["task_id"] == TASK
    assert data["task_ref"] == PAPERCLIP_TASK_PREFIX + TASK
    assert data["receipt_only"] is True
    # no chat fiction: no reply text, and above all no session id
    assert data["text"] == ""
    assert data["response"] == ""
    assert "session_id" not in data
    # a fresh create says so, and names the correlation it carried upstream
    assert data["task_created"] is True
    assert data["replayed"] is False
    assert data["deduplication_reason"] == ""
    assert data["idempotency_key"].startswith("swarm:")
    # exactly one create, carrying identity (idempotencyKey + the title guard
    # switched off) and the whole prompt as the description
    posts = [c for c in router.calls if c[0] == "POST"]
    assert len(posts) == 1
    sent = posts[0][2]
    assert sent["title"] == "Review the bridge"
    assert sent["description"] == "Review the bridge"
    assert sent["allowDuplicate"] is True
    assert sent["idempotencyKey"] == data["idempotency_key"]


def test_send_assigns_an_explicit_worker(router) -> None:
    _ok()
    _Router.routes[("POST", f"/api/companies/{COMPANY}/issues")] = (
        201,
        {"id": TASK, "status": "backlog", "assigneeAgentId": "worker-1"},
    )
    result = _paperclip_send(_spec(router), "do it", 5.0, target="worker-1")
    assert result.ok is True
    assert result.data["assignee_agent_id"] == "worker-1"
    body = [c for c in router.calls if c[0] == "POST"][0][2]
    assert body["assigneeAgentId"] == "worker-1"
    assert body["title"] == "do it"


def test_send_never_wakes_or_assigns_on_its_own(router) -> None:
    """No assignee, no inference: OS must not trigger a wakeup/heartbeat."""
    _ok()
    _Router.routes[("POST", f"/api/companies/{COMPANY}/issues")] = (201, {"id": TASK, "status": "backlog"})
    _paperclip_send(_spec(router), "review only", 5.0)
    touched = [path for _method, path, _b in router.calls]
    assert not any("wakeup" in path or "heartbeat" in path for path in touched)
    assert not any("checkout" in path for path in touched)


def test_send_rejects_a_malformed_worker_target_instead_of_dropping_it(router) -> None:
    _ok()
    result = _paperclip_send(_spec(router), "do it", 5.0, target="../../etc/passwd")
    assert result.ok is False
    assert result.gap == "paperclip_worker_invalid"
    assert router.calls == []


def test_send_without_a_prompt_creates_nothing(router) -> None:
    result = _paperclip_send(_spec(router), "   ", 5.0)
    assert result.ok is False
    assert result.gap == "paperclip_prompt_required"
    assert router.calls == []


def test_two_prompts_sharing_a_200_char_prefix_are_not_the_same_task(router) -> None:
    """The original defect: identity was the truncated title, so the server's
    recent-open-title guard aliased two different submissions onto one task while
    the receipt still read like a new one. Two prompts, one 200-char prefix, two
    keys -- and the title guard is off, so the server cannot alias them.
    """
    _ok()
    prefix = "R" * 200
    _Router.routes[("POST", f"/api/companies/{COMPANY}/issues")] = (
        201,
        {"id": TASK, "status": "backlog"},
    )
    first = _paperclip_send(_spec(router), f"{prefix} alpha", 5.0)
    second = _paperclip_send(_spec(router), f"{prefix} beta", 5.0)
    assert first.ok is True and second.ok is True
    keys = {c[2]["idempotencyKey"] for c in router.calls if c[0] == "POST"}
    assert len(keys) == 2, keys
    # the display label is still the shared prefix; identity is not
    titles = {c[2]["title"] for c in router.calls if c[0] == "POST"}
    assert titles == {prefix}
    assert all(c[2]["allowDuplicate"] is True for c in router.calls if c[0] == "POST")


def test_identical_resubmission_carries_one_key_so_a_retry_replays(router) -> None:
    """A retry is the same delegation, so it must not be able to duplicate it."""
    _ok()
    _Router.routes[("POST", f"/api/companies/{COMPANY}/issues")] = (
        201,
        {"id": TASK, "status": "backlog"},
    )
    first = _paperclip_send(_spec(router), "same work", 5.0)
    again = _paperclip_send(_spec(router), "same work", 5.0)
    assert first.data["idempotency_key"] == again.data["idempotency_key"]
    # a different remote seat is a different delegation, not an alias
    other = _paperclip_send(_spec(router, id="paperclip-2"), "same work", 5.0)
    assert other.data["idempotency_key"] != first.data["idempotency_key"]


def test_a_deduplicated_create_is_reported_as_a_replay_not_a_second_task(router) -> None:
    """The server answers a deduplicated create with 200 + `deduplicated`; OS
    must not present that as a task it created.
    """
    _ok()
    _Router.routes[("POST", f"/api/companies/{COMPANY}/issues")] = (
        200,
        {
            "id": TASK,
            "status": "backlog",
            "deduplicated": True,
            "deduplicationReason": "idempotency_key",
        },
    )
    result = _paperclip_send(_spec(router), "already submitted", 5.0)
    assert result.ok is True
    assert result.data["task_id"] == TASK
    assert result.data["replayed"] is True
    assert result.data["task_created"] is False
    assert result.data["deduplication_reason"] == "idempotency_key"
    assert "EXISTING task" in result.detail
    assert "No new task was created" in result.detail
    assert result.http_status == 200


def test_send_refuses_to_claim_success_when_the_created_task_cannot_be_named(router) -> None:
    """A 2xx naming no task is unconfirmed, and a blind retry duplicates it."""
    _ok()
    _Router.routes[("POST", f"/api/companies/{COMPANY}/issues")] = (201, {"message": "queued"})
    result = _paperclip_send(_spec(router), "do it", 5.0)
    assert result.ok is False
    assert result.gap == "paperclip_task_unconfirmed"
    assert "do not retry blindly" in result.detail


def test_send_refuses_a_non_object_create_body(router) -> None:
    _ok()
    _Router.routes[("POST", f"/api/companies/{COMPANY}/issues")] = (201, "queued")
    result = _paperclip_send(_spec(router), "do it", 5.0)
    assert result.ok is False
    assert result.gap == "paperclip_task_unconfirmed"


def test_send_reports_a_rejected_submission_honestly(router) -> None:
    _ok()
    _Router.routes[("POST", f"/api/companies/{FOREIGN}/issues")] = (
        403,
        {"error": "User does not have access to this company"},
    )
    result = _paperclip_send(_spec(router, company_id=FOREIGN), "do it", 5.0)
    assert result.ok is False
    assert result.gap == "paperclip_company_forbidden"


def test_send_without_company_scope_creates_nothing(router) -> None:
    result = _paperclip_send(_spec(router, company_id=""), "do it", 5.0)
    assert result.ok is False
    assert result.gap == "paperclip_company_required"
    assert router.calls == []


# --------------------------------------------------------------------------
# the create response that never arrived: outcome unconfirmed, not refused
#
# #2119's own direction: "Wakeup idempotency does not prove issue creation is
# idempotent: test timeout after remote acceptance." The old behaviour routed a
# status-less create through ``_classify`` and reported ``paperclip_unreachable``
# — the same answer as a dead host, carrying neither the fact that the task may
# already exist upstream nor the key that makes a safe retry a replay.


def test_a_create_whose_answer_never_arrived_is_unconfirmed_not_refused(router) -> None:
    _Router.hangs.add(("POST", f"/api/companies/{COMPANY}/issues"))
    result = _paperclip_send(_spec(router), "ship the thing", 0.4)
    # The request really did leave: the router logged it before going silent.
    assert [c[:2] for c in router.calls] == [("POST", f"/api/companies/{COMPANY}/issues")]
    assert result.ok is False
    # NOT "unreachable": that word would tell the operator nothing was created.
    assert result.gap == "paperclip_task_unconfirmed"
    assert result.gap != "paperclip_unreachable"
    assert result.http_status is None


def test_an_unconfirmed_create_says_so_and_names_the_replay_key(router) -> None:
    _Router.hangs.add(("POST", f"/api/companies/{COMPANY}/issues"))
    result = _paperclip_send(_spec(router), "ship the thing", 0.4)
    assert "UNCONFIRMED" in result.detail
    # It must not claim the task does not exist, and it must not claim one does.
    assert "may exist" in result.detail
    assert result.data["outcome_unconfirmed"] is True
    assert result.data["task_created"] is False
    assert result.data["replayed"] is False
    assert result.data["receipt_only"] is True
    # The key that upstream already holds is the only safe retry handle, so it
    # has to survive onto the failure receipt.
    sent_key = router.calls[0][2]["idempotencyKey"]
    assert result.data["idempotency_key"] == sent_key
    assert sent_key in result.detail
    # No task reference may be invented, or the next read would 404 as a
    # "missing" task that was in fact created.
    assert "task_id" not in result.data
    assert "task_ref" not in result.data


def test_resubmitting_the_same_prompt_after_a_lost_response_replays(router) -> None:
    """The property the unconfirmed receipt promises, end to end through the wire."""
    create = ("POST", f"/api/companies/{COMPANY}/issues")
    _Router.hangs.add(create)
    first = _paperclip_send(_spec(router), "ship the thing", 0.4)
    _Router.hangs.discard(create)
    # Upstream kept ``(companyId, idempotencyKey)`` and replays the original
    # issue instead of creating a second task.
    _Router.routes[create] = (
        200,
        {
            "id": TASK,
            "identifier": "OSI-77",
            "status": "open",
            "deduplicated": True,
            "deduplicationReason": "idempotencyKey",
        },
    )
    second = _paperclip_send(_spec(router), "ship the thing", 0.4)
    assert second.ok is True
    assert router.calls[0][2]["idempotencyKey"] == router.calls[1][2]["idempotencyKey"]
    assert second.data["idempotency_key"] == first.data["idempotency_key"]
    # One task exists, not two — and the receipt says so rather than implying a
    # fresh delegation.
    assert second.data["task_id"] == TASK
    assert second.data["task_created"] is False
    assert second.data["replayed"] is True
    assert [c[0] for c in router.calls] == ["POST", "POST"]


def test_a_rewritten_prompt_after_a_lost_response_is_a_different_submission(router) -> None:
    """The other half: the unconfirmed hint must not make every retry a replay."""
    create = ("POST", f"/api/companies/{COMPANY}/issues")
    _Router.hangs.add(create)
    _paperclip_send(_spec(router), "ship the thing", 0.4)
    _Router.hangs.discard(create)
    _paperclip_send(_spec(router), "ship the thing, with a different scope", 0.4)
    assert router.calls[0][2]["idempotencyKey"] != router.calls[1][2]["idempotencyKey"]


def test_a_refused_create_is_still_a_refusal_not_an_unconfirmed_outcome(router) -> None:
    """A real HTTP status is a real answer; only a *missing* status is unknown."""
    _Router.routes[("POST", f"/api/companies/{COMPANY}/issues")] = (400, {"error": "bad request"})
    result = _paperclip_send(_spec(router), "ship the thing", 5.0)
    assert result.ok is False
    assert result.gap == "paperclip_error"
    assert result.gap != "paperclip_task_unconfirmed"


def test_the_unconfirmed_gap_hint_does_not_say_paperclip_rejected_it() -> None:
    """The hint is the operator's only cue when the detail is collapsed."""
    from swarm.blueprints.remote_harness.blueprint_remote_harness import (
        _GAP_HINTS,
    )

    hint = _GAP_HINTS["paperclip_task_unconfirmed"].lower()
    assert "unconfirmed" in hint
    for wrong in ("rejected", "refused", "failed"):
        assert wrong not in hint
    assert "duplicate" in hint


# --------------------------------------------------------------------------
# task read: status mapping, and a missing result stays missing


def test_task_read_reports_submitted_not_running_and_no_result(router) -> None:
    _ok(task={"id": TASK, "title": "Review the bridge", "status": "backlog", "identifier": "OSI-7"})
    result = _paperclip_task(_spec(router), PAPERCLIP_TASK_PREFIX + TASK, 5.0)
    assert result.ok is True
    assert result.data["status"] == "backlog"
    assert result.data["identifier"] == "OSI-7"
    assert result.data["state"] == "submitted"
    assert result.data["result"] == ""
    assert result.data["result_available"] is False
    # the receipt is explicitly not an answer
    assert "not completion" in result.detail


def test_task_read_reports_a_running_external_run(router) -> None:
    _ok(
        task={"id": TASK, "status": "in_progress"},
        runs=[{"runId": RUN, "status": "running", "agentId": "worker-1"}],
    )
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.data["state"] == "running"
    assert result.data["runs"][0]["run_id"] == RUN
    assert result.data["result_available"] is False


def test_task_read_reports_a_recorded_result_verbatim(router) -> None:
    _ok(
        task={"id": TASK, "status": "done", "resultSummary": "Reviewed: no blocking findings."},
        runs=[{"runId": RUN, "status": "succeeded", "finishedAt": "2026-10-03T00:00:00Z"}],
    )
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.data["state"] == "result"
    assert result.data["result"] == "Reviewed: no blocking findings."
    assert result.data["terminal"] is True


def test_task_read_does_not_invent_a_result_from_a_terminal_title(router) -> None:
    """A backlog title is the prompt, not an answer."""
    _ok(task={"id": TASK, "title": "Reply with exactly: OK", "status": "backlog"})
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.data["result"] == ""
    assert result.data["result_available"] is False


def test_failed_issue_reports_failure_without_a_result(router) -> None:
    _ok(task={"id": TASK, "status": "failed"}, runs=[])
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.data["state"] == "failed"
    assert result.data["terminal"] is True
    assert result.data["result_available"] is False


@pytest.mark.parametrize("status,payload", [(503, {}), (200, {"runs": [{"status": "running"}]})])
def test_task_read_keeps_unavailable_runs_distinct_from_empty_runs(router, status, payload) -> None:
    _ok(task={"id": TASK, "status": "in_progress"})
    router.routes[("GET", f"/api/issues/{TASK}/runs")] = (status, payload)
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.ok and result.data["status"] == "in_progress"
    assert result.data["state"] == "unknown"
    assert result.data["runs_available"] is False
    assert result.data["active_run"] == result.data["result"] == ""
    assert "Run history is unavailable" in result.detail


# --------------------------------------------------------------------------
# a cancelled or failed execution, on the live board's own row shape
#
# The original failure was measured live on 2026-10-04 against task
# de45b4d1-…: `--op cancel-task` was accepted (HTTP 200, run cc091261-… named),
# the run row became `status: cancelled` with `errorCode: cancelled`, and the
# ISSUE row stayed `status: in_progress` with `cancelledAt: null`. OS derived
# its state from run rows and the issue status only, so the read answered
# `submitted` — "It is accepted and not executing yet" — for a task that had
# run for six minutes and been cancelled. The lifecycle is on the run row.
# --------------------------------------------------------------------------

#: The run row exactly as `GET /api/issues/<id>/runs` answered after the cancel.
LIVE_CANCELLED_RUN = {
    "runId": "cc091261-474f-4c2c-95cf-93e971a590f8",
    "runtimeMode": "legacy",
    "status": "cancelled",
    "agentId": "ecab93f1-8611-4082-8ab8-0f84bcfb8fc6",
    "adapterType": "opencode_local",
    "startedAt": "2026-10-04T17:16:38.309Z",
    "finishedAt": "2026-10-04T17:22:41.361Z",
    "errorCode": "cancelled",
    "resultJson": {"stopReason": "cancelled", "timeoutFired": False},
    "livenessState": "failed",
    "livenessReason": "Run ended with cancelled (cancelled)",
}


def test_a_cancelled_run_reads_cancelled_and_not_never_started(router) -> None:
    """The exact live pair: issue `in_progress`, one cancelled run."""
    _ok(
        task={"id": TASK, "status": "in_progress", "identifier": "OSI-20"},
        runs=[LIVE_CANCELLED_RUN],
    )
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.data["state"] == "cancelled"
    # Upstream's own status is passed through untouched; OS does not rewrite it.
    assert result.data["status"] == "in_progress"
    assert result.data["terminal"] is False
    assert "not executing yet" not in result.detail
    assert "cancelled" in result.detail
    assert LIVE_CANCELLED_RUN["runId"] in result.detail


def test_a_cancellation_request_is_not_a_confirmed_stop(router) -> None:
    _ok(task={"id": TASK, "status": "in_progress"},
        runs=[{**LIVE_CANCELLED_RUN, "status": "cancel_requested"}])
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.data["state"] == "cancel_requested"
    assert result.data["status"] == "in_progress"
    assert result.data["terminal"] is False
    assert "stop is still unconfirmed" in result.detail


def test_a_failed_run_reads_failed_and_names_the_run(router) -> None:
    _ok(
        task={"id": TASK, "status": "in_progress"},
        runs=[{**LIVE_CANCELLED_RUN, "status": "failed", "errorCode": "adapter_error"}],
    )
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.data["state"] == "failed"
    assert "in failure" in result.detail
    assert LIVE_CANCELLED_RUN["runId"] in result.detail


def test_the_newest_run_decides_the_state_not_the_first_one(router) -> None:
    """A retry supersedes the attempt it retried, in either list order.

    Both rows are finished, so the decision cannot be borrowed from "is a run
    active" — only the newest row can answer. Mutation M4 (take the first row)
    reads `failed` here instead of `cancelled`.
    """
    older_failed = {
        **LIVE_CANCELLED_RUN,
        "runId": "run-older",
        "status": "failed",
        "startedAt": "2026-10-04T10:00:00.000Z",
        "finishedAt": "2026-10-04T10:04:00.000Z",
    }
    newer_cancelled = {
        **LIVE_CANCELLED_RUN,
        "runId": "run-newer",
        "status": "cancelled",
        "startedAt": "2026-10-04T11:00:00.000Z",
        "finishedAt": "2026-10-04T11:05:00.000Z",
    }
    _ok(task={"id": TASK, "status": "in_progress"}, runs=[older_failed, newer_cancelled])
    assert _paperclip_task(_spec(router), TASK, 5.0).data["state"] == "cancelled"

    _ok(task={"id": TASK, "status": "in_progress"}, runs=[newer_cancelled, older_failed])
    assert _paperclip_task(_spec(router), TASK, 5.0).data["state"] == "cancelled"


def test_an_active_run_still_outranks_a_finished_earlier_one(router) -> None:
    """The documented order, kept honest: a live run is `running`."""
    older_cancelled = {
        **LIVE_CANCELLED_RUN,
        "runId": "run-older",
        "startedAt": "2026-10-04T10:00:00.000Z",
        "finishedAt": "2026-10-04T10:04:00.000Z",
    }
    running_now = {
        **LIVE_CANCELLED_RUN,
        "runId": "run-live",
        "status": "running",
        "startedAt": "2026-10-04T11:00:00.000Z",
        "finishedAt": "",
    }
    _ok(task={"id": TASK, "status": "in_progress"}, runs=[older_cancelled, running_now])
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.data["state"] == "running"
    assert result.data["result_available"] is False


def test_a_run_row_with_no_start_time_never_displaces_one_that_has(router) -> None:
    undated = {**LIVE_CANCELLED_RUN, "runId": "run-undated", "startedAt": "", "finishedAt": ""}
    dated = {
        **LIVE_CANCELLED_RUN,
        "runId": "run-dated",
        "status": "failed",
        "startedAt": "2026-10-04T11:00:00.000Z",
        "finishedAt": "2026-10-04T11:02:00.000Z",
    }
    _ok(task={"id": TASK, "status": "in_progress"}, runs=[dated, undated])
    # The undated row is listed last and would win a naive `>=` on an empty
    # string; a real timestamp is the only thing OS can order by.
    assert _paperclip_task(_spec(router), TASK, 5.0).data["state"] == "failed"


def test_cancelled_issue_never_promotes_old_progress_or_a_stale_summary(router) -> None:
    _ok(
        task={"id": TASK, "status": "cancelled", "resultSummary": "Old output"},
        runs=[{"runId": RUN, "status": "succeeded", "finishedAt": "2026-10-04T16:19:02.540Z"}],
        comments=[_agent_comment("Starting work", "2026-10-04T16:19:01.000Z")],
    )
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.data["state"] == "cancelled"
    assert result.data["terminal"] is True
    assert result.data["result_available"] is False
    assert ("GET", f"/api/issues/{TASK}/comments") not in router.calls
    assert ("GET", f"/api/heartbeat-runs/{RUN}") not in router.calls


def test_old_issue_summary_does_not_overrule_cancelled_execution(router) -> None:
    _ok(
        task={"id": TASK, "status": "in_progress", "resultSummary": "Old output"},
        runs=[LIVE_CANCELLED_RUN],
    )
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.data["status"] == "in_progress"
    assert result.data["state"] == "cancelled"
    assert result.data["terminal"] is False
    assert result.data["result"] == result.data["active_run"] == ""


def test_the_acceptance_receipt_names_the_route_that_actually_works(router) -> None:
    """Copying the hint used to produce `'' is not a Paperclip task reference`.

    Measured live: `--op task -p <ref>` and `--op task <ref>` both reach the
    harness with an empty reference, because the task reference travels in
    `--target` (docs/architecture/paperclip-remote-bridge.md). A hint printed in
    the receipt has to be the route the CLI accepts.
    """
    _ok(issues=[{"id": TASK, "title": "Review the bridge", "status": "todo"}])
    _Router.routes[("POST", f"/api/companies/{COMPANY}/issues")] = (
        201,
        {"id": TASK, "status": "todo", "assigneeAgentId": ""},
    )
    result = _paperclip_send(_spec(router), "Review the bridge", 5.0)
    assert result.data["next_op"] == f"task --target {PAPERCLIP_TASK_PREFIX}{TASK}"
    assert f"--op task --target {PAPERCLIP_TASK_PREFIX}{TASK}" in result.detail


def test_the_cancel_receipt_names_the_same_route(router) -> None:
    _ok(task={"id": TASK, "status": "in_progress"}, active=(200, {"runId": RUN}))
    result = _paperclip_cancel_task(_spec(router), PAPERCLIP_TASK_PREFIX + TASK, 5.0)
    assert f"--op task --target {PAPERCLIP_TASK_PREFIX}{TASK}" in result.detail


# --------------------------------------------------------------------------
# where a worker's answer actually lives
#
# Fixtures below are the *live* shapes read from the installed instance on
# 2026-10-04, not invented ones: a terminal issue whose row carried
# ``workProducts: []``/``goal: null``/``executionState: null`` and no
# ``resultSummary``, beside a comments route holding an ``authorType: "agent"``
# row with the reply in ``body``. See
# mobile-2119-raw-terminal-1791128575.json.

AGENT_AUTHOR = "ecab93f1-8611-4082-8ab8-0f84bcfb8fc6"
_TERMINAL_ISSUE = {
    "id": TASK,
    "identifier": "OSI-18",
    "status": "done",
    "completedAt": "2026-10-04T16:19:16.662Z",
    "title": "OS2165-RAW: reply with exactly one line RESULT OS2165-RAW",
    "description": "OS2165-RAW: reply with exactly one line RESULT OS2165-RAW",
    "workProducts": [],
    "goal": None,
    "executionState": None,
    "successfulRunHandoff": {"state": "resolved", "required": False,
                             "hasLiveContinuation": False},
}


def _agent_comment(body: str, created_at: str, **over: Any) -> dict[str, Any]:
    row = {
        "id": "96da000f-df7a-4a56-8e68-ab2cc61476ca",
        "issueId": TASK,
        "authorType": "agent",
        "authorAgentId": AGENT_AUTHOR,
        "authorUserId": None,
        "createdByRunId": RUN,
        "body": body,
        "createdAt": created_at,
        "deletedAt": None,
    }
    row.update(over)
    return row


def test_task_read_reports_the_agents_recorded_comment_as_the_result(router) -> None:
    """The worker's own reply is a comment; the issue row has no result column."""
    _ok(
        task=dict(_TERMINAL_ISSUE),
        runs=[{"runId": RUN, "status": "succeeded", "finishedAt": "2026-10-04T16:19:02.540Z"}],
        comments=[
            _agent_comment("RESULT OS2165-RAW-1791128575", "2026-10-04T16:19:02.557Z"),
            {"id": "96da000f-df7a-4a56-8e68-ab2cc61476ce", "issueId": TASK,
             "authorType": "system", "authorAgentId": None,
             "createdByRunId": RUN,
             "body": "Paperclip needs a disposition before this issue can continue.",
             "createdAt": "2026-10-04T16:19:02.611Z", "deletedAt": None},
        ],
    )
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.data["state"] == "result"
    assert result.data["result"] == "RESULT OS2165-RAW-1791128575"
    assert result.data["result_available"] is True
    assert result.data["terminal"] is True
    # the system acknowledgement is not the answer
    assert "needs a disposition" not in result.data["result"]


def test_task_read_prefers_the_latest_agent_comment(router) -> None:
    _ok(
        task=dict(_TERMINAL_ISSUE),
        runs=[{"runId": RUN, "status": "succeeded", "finishedAt": "2026-10-04T16:19:02.540Z"}],
        comments=[
            _agent_comment("first pass", "2026-10-04T16:19:02.000Z"),
            _agent_comment("final answer", "2026-10-04T16:19:09.000Z"),
            _agent_comment("Wrong run", "2026-10-04T16:19:10.000Z", createdByRunId="other"),
            _agent_comment("Wrong issue", "2026-10-04T16:19:11.000Z", issueId="other"),
        ],
    )
    assert _paperclip_task(_spec(router), TASK, 5.0).data["result"] == "final answer"


def test_task_read_ignores_a_deleted_agent_comment(router) -> None:
    """A withdrawn comment is no longer the current record."""
    _ok(
        task=dict(_TERMINAL_ISSUE),
        runs=[{"runId": RUN, "status": "succeeded", "finishedAt": "2026-10-04T16:19:02.540Z"}],
        comments=[
            _agent_comment("withdrawn", "2026-10-04T16:19:02.000Z",
                           deletedAt="2026-10-04T16:19:30.000Z"),
        ],
    )
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.data["result"] == ""
    assert result.data["state"] == "terminal_no_result"


def test_task_read_never_treats_only_system_comments_as_the_result(router) -> None:
    _ok(
        task=dict(_TERMINAL_ISSUE),
        runs=[{"runId": RUN, "status": "succeeded", "finishedAt": "2026-10-04T16:19:02.540Z"}],
        comments=[
            {"id": "c1", "issueId": TASK, "authorType": "system", "authorAgentId": None,
             "createdByRunId": RUN, "body": "Paperclip needs a disposition.",
             "createdAt": "2026-10-04T16:19:02.611Z", "deletedAt": None},
            {"id": "c2", "issueId": TASK, "authorType": "user", "authorUserId": "someone",
             "body": "operator note", "createdAt": "2026-10-04T16:19:03.000Z",
             "deletedAt": None},
        ],
    )
    assert _paperclip_task(_spec(router), TASK, 5.0).data["result"] == ""


def test_task_read_keeps_the_issue_row_result_when_there_is_one(router) -> None:
    """The comment route is a fallback, not a replacement."""
    _ok(
        task={**_TERMINAL_ISSUE, "resultSummary": "Reviewed: no blocking findings."},
        runs=[{"runId": RUN, "status": "succeeded", "finishedAt": "2026-10-04T16:19:02.540Z"}],
        comments=[_agent_comment("comment body", "2026-10-04T16:19:09.000Z")],
    )
    assert _paperclip_task(_spec(router), TASK, 5.0).data["result"] == (
        "Reviewed: no blocking findings."
    )


def test_task_read_survives_a_board_that_refuses_the_comments_route(router) -> None:
    """The status is already known; a 403 on comments must not fail the read."""
    _ok(task=dict(_TERMINAL_ISSUE),
        runs=[{"runId": RUN, "status": "succeeded", "finishedAt": "2026-10-04T16:19:02.540Z"}])
    router.routes[("GET", f"/api/issues/{TASK}/comments")] = (403, {"error": "forbidden"})
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.ok is True
    assert result.data["status"] == "done"
    assert result.data["terminal"] is True
    assert result.data["result"] == ""
    assert result.data["state"] == "terminal_no_result"


def test_a_running_task_reads_no_result_from_a_comment(router) -> None:
    """Work in progress is not an answer, whatever the worker has already said."""
    _ok(
        task={**_TERMINAL_ISSUE, "status": "in_progress", "completedAt": None},
        runs=[{"runId": RUN, "status": "running", "finishedAt": None}],
        comments=[_agent_comment("still working", "2026-10-04T16:19:02.557Z")],
    )
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.data["terminal"] is False
    assert result.data["state"] == "running"
    assert result.data["result"] == ""
    assert result.data["result_available"] is False


def test_task_read_refuses_a_stale_reference_that_resolves_to_another_task(router) -> None:
    """Paperclip answered for a different id; reporting it would misattribute."""
    _ok()
    other = "99999999-9999-4999-8999-999999999999"
    _Router.routes[("GET", f"/api/issues/{TASK}")] = (
        200,
        {"id": other, "status": "done", "resultSummary": "another task's answer"},
    )
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.ok is False
    assert result.gap == "paperclip_task_mismatch"
    assert result.data is None
    # the other task's recorded result must not leak into this answer
    assert "another task's answer" not in result.detail


def test_task_read_says_only_what_a_bare_issue_403_proves(router) -> None:
    """A non-company-scoped 403 is *some* refusal; claiming company scope is a guess."""
    _ok()
    _Router.routes[("GET", f"/api/issues/{TASK}")] = (403, {"error": "forbidden"})
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.ok is False
    assert result.gap == "paperclip_forbidden"


# --------------------------------------------------------------------------
# the run's own record, of which the issue row and the comment are projections
#
# Measured on the installed instance twice. 2026-10-04: run ``cef4bd9f``
# finished ``succeeded`` with ``resultJson.stopReason == "completed"`` and
# ``resultJson.summary == "RESULT OS2165-FREE-1791128575"`` while the issue row
# carried ``result: null`` with no ``resultSummary`` and the comments route was
# empty -- so ``_paperclip_task`` answered ``terminal_no_result`` for a worker
# that had in fact answered. 2026-10-05: a run that failed carries **no**
# ``summary`` key at all (``stopReason: "adapter_failed"``). Reading the run
# record is what stops the projection's arrival time deciding the verdict.

_RUN_ANSWERED_RUN = "cef4bd9f-6ca3-4025-94e7-3b60bb08d2ef"
_RUN_FAILED_RUN = "29f3075a-9c38-45a8-a8b8-623a63dfe851"


def _run_record(status: str, summary: str | None, **over: Any) -> dict[str, Any]:
    """The literal body ``GET /api/heartbeat-runs/<id>`` returned, both ways."""
    result_json: dict[str, Any] = {
        "timeoutFired": False, "timeoutSource": "default",
        "timeoutConfigured": False, "effectiveTimeoutSec": 0, "stderr": "",
    }
    if summary is None:
        result_json["stopReason"] = "adapter_failed"
        result_json["conversationContinuation"] = "continue_conversation_v1"
    else:
        result_json["stopReason"] = "completed"
        result_json["stdout"] = json.dumps(
            {"type": "text", "sessionID": "ses_ef84ea04effe11dn8JaIzeeGfp",
             "part": {"type": "text", "text": summary}}) + "\n"
        result_json["summary"] = summary
        result_json["presentationDecision"] = {
            "schema": "paperclip.run_presentation_decision.v1",
            "commentId": "cca36844-9fdc-4c04-a1cc-85dcd36d09de",
            "reasonCodes": ["legacy_adapter_summary_compatibility",
                            "resolved_response_materialized"],
            "chosenSource": "adapter_final_response", "commentAction": "create",
            "sourceEventId": None, "resolverVersion": "1",
            "activityDisposition": "collapse"}
    row = {
        "runId": _RUN_ANSWERED_RUN, "status": status, "errorCode": None,
        "logBytes": None, "runtimeMode": "legacy",
        "startedAt": "2026-10-04T16:13:44.575Z",
        "finishedAt": "2026-10-04T16:13:50.058Z", "resultJson": result_json,
    }
    row.update(over)
    return row


def test_a_terminal_task_reads_the_answers_the_run_itself_recorded(router) -> None:
    """The live 2026-10-04 pair: a succeeded run holding the worker's reply, an
    issue row with no result column, and no agent comment to read it from."""
    _ok(
        task={**_TERMINAL_ISSUE, "result": None, "resultSummary": None},
        runs=[
            {"runId": _RUN_FAILED_RUN, "status": "failed",
             "startedAt": "2026-10-04T16:13:50.133Z",
             "finishedAt": "2026-10-04T16:14:11.900Z"},
            {"runId": _RUN_ANSWERED_RUN, "status": "succeeded",
             "startedAt": "2026-10-04T16:13:44.575Z",
             "finishedAt": "2026-10-04T16:13:50.058Z"},
        ],
        comments=[],
    )
    router.routes[("GET", f"/api/heartbeat-runs/{_RUN_ANSWERED_RUN}")] = (
        200, _run_record("succeeded", "RESULT OS2165-FREE-1791128575"))
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.ok is True
    assert result.data["terminal"] is True
    assert result.data["state"] == "result"
    assert result.data["result"] == "RESULT OS2165-FREE-1791128575"
    assert result.data["result_available"] is True
    # the newer failed retry is not the record of the answer, and is not asked
    assert ("GET", f"/api/heartbeat-runs/{_RUN_FAILED_RUN}") not in router.calls


def test_done_issue_requires_exact_run_detail_and_excludes_prefinish_progress(router) -> None:
    _ok(
        task=dict(_TERMINAL_ISSUE),
        runs=[{"runId": _RUN_ANSWERED_RUN, "status": "succeeded",
               "finishedAt": "2026-10-04T16:13:50.058Z"}],
        comments=[_agent_comment("Preparing", "2026-10-04T16:13:49.000Z",
                                 createdByRunId=_RUN_ANSWERED_RUN)],
    )
    route = ("GET", f"/api/heartbeat-runs/{_RUN_ANSWERED_RUN}")
    for detail in (
        _run_record("succeeded", "Wrong run", runId="other"),
        _run_record("cancelled", "Wrong status"),
    ):
        router.routes[route] = (200, detail)
        assert _paperclip_task(_spec(router), TASK, 5.0).data["state"] == "terminal_no_result"
    router.routes[route] = (200, _run_record("succeeded", "Recorded answer"))
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.data["result"] == "Recorded answer"
    assert result.data["result_source"] == "run_summary"
    assert result.data["result_run"] == _RUN_ANSWERED_RUN


def test_the_agents_comment_still_outranks_the_runs_own_record(router) -> None:
    """A later run may rewrite the answer; the board's comment is what a
    reviewer reads, so it keeps precedence over the run's first record."""
    _ok(
        task=dict(_TERMINAL_ISSUE),
        runs=[{"runId": _RUN_ANSWERED_RUN, "status": "succeeded",
               "startedAt": "2026-10-04T16:13:44.575Z",
               "finishedAt": "2026-10-04T16:13:50.058Z"}],
        comments=[_agent_comment("final answer", "2026-10-04T16:19:09.000Z", createdByRunId=_RUN_ANSWERED_RUN)],
    )
    router.routes[("GET", f"/api/heartbeat-runs/{_RUN_ANSWERED_RUN}")] = (
        200, _run_record("succeeded", "RESULT OS2165-FREE-1791128575"))
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.data["result"] == "final answer"
    assert ("GET", f"/api/heartbeat-runs/{_RUN_ANSWERED_RUN}") not in router.calls


def test_a_failed_run_is_never_asked_for_text(router) -> None:
    """A run that failed carries no ``summary``; asking it would be a wasted
    call and, if a future run ever wrote one, a fabricated answer."""
    _ok(
        task=dict(_TERMINAL_ISSUE),
        runs=[{"runId": _RUN_FAILED_RUN, "status": "failed",
               "startedAt": "2026-10-04T16:13:50.133Z",
               "finishedAt": "2026-10-04T16:14:11.900Z"}],
        comments=[],
    )
    router.routes[("GET", f"/api/heartbeat-runs/{_RUN_FAILED_RUN}")] = (
        200, _run_record("failed", None, runId=_RUN_FAILED_RUN))
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.data["state"] == "terminal_no_result"
    assert result.data["result"] == ""
    assert result.data["result_available"] is False
    assert ("GET", f"/api/heartbeat-runs/{_RUN_FAILED_RUN}") not in router.calls


def test_a_running_task_never_reads_an_earlier_runs_record_as_its_result(router) -> None:
    """Work still executing has not produced its answer yet, whatever a
    previous completed attempt left behind."""
    _ok(
        task={**_TERMINAL_ISSUE, "status": "in_progress", "completedAt": None},
        runs=[
            {"runId": _RUN_ANSWERED_RUN, "status": "succeeded",
             "startedAt": "2026-10-04T16:13:44.575Z",
             "finishedAt": "2026-10-04T16:13:50.058Z"},
            {"runId": "0a5def11-e225-4da9-821d-da356720dd4f", "status": "running",
             "startedAt": "2026-10-05T02:52:33.960Z", "finishedAt": None},
        ],
        comments=[],
    )
    router.routes[("GET", f"/api/heartbeat-runs/{_RUN_ANSWERED_RUN}")] = (
        200, _run_record("succeeded", "RESULT OS2165-FREE-1791128575"))
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.data["terminal"] is False
    assert result.data["state"] == "running"
    assert result.data["result"] == ""
    assert result.data["result_available"] is False
    assert ("GET", f"/api/heartbeat-runs/{_RUN_ANSWERED_RUN}") not in router.calls


def test_the_run_record_is_a_fallback_and_never_fails_the_read(router) -> None:
    """The status is already known; a board that refuses the run route leaves
    the previous behaviour rather than failing the read."""
    _ok(
        task=dict(_TERMINAL_ISSUE),
        runs=[{"runId": _RUN_ANSWERED_RUN, "status": "succeeded",
               "startedAt": "2026-10-04T16:13:44.575Z",
               "finishedAt": "2026-10-04T16:13:50.058Z"}],
        comments=[],
    )
    router.routes[("GET", f"/api/heartbeat-runs/{_RUN_ANSWERED_RUN}")] = (
        403, {"error": "forbidden"})
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.ok is True
    assert result.data["status"] == "done"
    assert result.data["terminal"] is True
    assert result.data["state"] == "terminal_no_result"
    assert result.data["result"] == ""


def test_a_run_record_with_no_result_json_reads_no_text(router) -> None:
    """A bare run row is not a result. ``stdout`` alone is the raw event
    stream, not the worker's answer, so it is never rendered as one."""
    _ok(
        task=dict(_TERMINAL_ISSUE),
        runs=[{"runId": _RUN_ANSWERED_RUN, "status": "succeeded",
               "startedAt": "2026-10-04T16:13:44.575Z",
               "finishedAt": "2026-10-04T16:13:50.058Z"}],
        comments=[],
    )
    router.routes[("GET", f"/api/heartbeat-runs/{_RUN_ANSWERED_RUN}")] = (
        200, {"runId": _RUN_ANSWERED_RUN, "status": "succeeded", "resultJson": None})
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.data["state"] == "terminal_no_result"
    assert result.data["result"] == ""


def test_a_blank_run_summary_is_not_an_answer(router) -> None:
    """Whitespace is not a reply; trimming must not manufacture one."""
    _ok(
        task=dict(_TERMINAL_ISSUE),
        runs=[{"runId": _RUN_ANSWERED_RUN, "status": "succeeded",
               "startedAt": "2026-10-04T16:13:44.575Z",
               "finishedAt": "2026-10-04T16:13:50.058Z"}],
        comments=[],
    )
    router.routes[("GET", f"/api/heartbeat-runs/{_RUN_ANSWERED_RUN}")] = (
        200, _run_record("succeeded", "   \n  "))
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.data["result"] == ""
    assert result.data["state"] == "terminal_no_result"


def test_task_read_reports_an_unknown_task_as_not_found(router) -> None:
    _ok()
    _Router.routes[("GET", f"/api/issues/{TASK}")] = (404, {"error": "Issue not found"})
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.ok is False
    assert result.gap == "paperclip_not_found"


def test_task_read_reports_a_malformed_body_as_a_failure(router) -> None:
    _ok()
    _Router.routes[("GET", f"/api/issues/{TASK}")] = (200, {"unexpected": "shape"})
    result = _paperclip_task(_spec(router), TASK, 5.0)
    assert result.ok is False
    assert result.gap == "paperclip_malformed_response"


def test_task_read_rejects_a_traversal_shaped_reference_before_any_request(router) -> None:
    _ok()
    result = _paperclip_task(_spec(router), "paperclip:issue:../../../etc/passwd", 5.0)
    assert result.ok is False
    assert result.gap == "paperclip_task_invalid"
    assert router.calls == []


def test_task_read_without_company_scope_reads_nothing(router) -> None:
    _ok(task={"id": TASK, "status": "backlog"})
    result = _paperclip_task(_spec(router, company_id=""), TASK, 5.0)
    assert result.ok is False
    assert result.gap == "paperclip_company_required"
    assert router.calls == []


def test_task_ref_helpers_roundtrip_and_reject() -> None:
    assert paperclip_task_ref(TASK) == PAPERCLIP_TASK_PREFIX + TASK
    assert paperclip_task_id_of(PAPERCLIP_TASK_PREFIX + TASK) == TASK
    assert paperclip_task_id_of(TASK) == TASK
    assert paperclip_task_id_of("") == ""
    assert paperclip_task_id_of("paperclip:issue:short") == ""
    assert paperclip_task_id_of("paperclip:issue:" + "x" * 200) == ""
    # already namespaced input is not double-prefixed
    assert paperclip_task_ref(PAPERCLIP_TASK_PREFIX + TASK) == PAPERCLIP_TASK_PREFIX + TASK


# --------------------------------------------------------------------------
# cancellation: local observation stopped is not upstream cancelled


def test_cancel_with_no_active_run_is_not_a_confirmed_cancellation(router) -> None:
    _ok()
    result = _paperclip_cancel_task(_spec(router), TASK, 5.0)
    assert result.ok is False
    assert result.gap == "paperclip_no_active_run"
    assert result.data["local_observation_stopped"] is True
    assert result.data["external_cancellation_confirmed"] is False


def test_cancel_requests_upstream_cancellation_of_the_active_run(router) -> None:
    _ok(active=(200, {"runId": RUN, "status": "running"}))
    result = _paperclip_cancel_task(_spec(router), TASK, 5.0)
    assert result.ok is True
    assert result.data["run_id"] == RUN
    assert result.data["external_cancellation_requested"] is True
    # a request receipt is not confirmation
    assert result.data["external_cancellation_confirmed"] is False
    assert ("POST", f"/api/heartbeat-runs/{RUN}/cancel", None) in router.calls


def test_cancel_refuses_when_the_active_run_response_names_no_run(router) -> None:
    _ok(active=(200, {"status": "running"}))
    result = _paperclip_cancel_task(_spec(router), TASK, 5.0)
    assert result.ok is False
    assert result.gap == "paperclip_malformed_response"
    assert not any(path.endswith("/cancel") for _m, path, _b in router.calls)


def test_cancel_reports_an_upstream_refusal(router) -> None:
    _ok(active=(200, {"runId": RUN, "status": "running"}))
    _Router.routes[("POST", f"/api/heartbeat-runs/{RUN}/cancel")] = (400, {"error": "run already finished"})
    result = _paperclip_cancel_task(_spec(router), TASK, 5.0)
    assert result.ok is False
    assert "run already finished" in result.detail


def test_cancel_rejects_a_malformed_reference_before_any_request(router) -> None:
    _ok()
    result = _paperclip_cancel_task(_spec(router), "not a task", 5.0)
    assert result.ok is False
    assert result.gap == "paperclip_task_invalid"
    assert router.calls == []


# --------------------------------------------------------------------------
# operate() routing: task verbs only where the harness declares tasks


def _configured_config(router) -> dict:
    return {
        "remotes": {
            "paperclip": {
                "kind": "paperclip",
                "base_url": router.base_url,
                "api_key_env": "PAPERCLIP_TEST_KEY",
                "company_id": COMPANY,
            }
        }
    }


def test_operate_routes_task_and_cancel_task_to_the_harness(router, monkeypatch) -> None:
    _ok(task={"id": TASK, "status": "backlog"})
    monkeypatch.setattr(remotes_core, "is_configured", lambda rid, config=None: True)
    monkeypatch.setattr(remotes_core, "load_remote", lambda rid, config=None: _spec(router))
    read = remotes_core.operate("paperclip", "task", target=TASK, config=_configured_config(router))
    assert read.ok is True
    assert read.data["task_id"] == TASK
    cancelled = remotes_core.operate("paperclip", "cancel-task", target=TASK, config=_configured_config(router))
    assert cancelled.data["local_observation_stopped"] is True


def test_operate_unknown_op_offers_task_verbs_only_to_a_task_harness(monkeypatch) -> None:
    spec = remotes_core.RemoteSpec(
        id="hermes", title="Hermes", host_label="local", base_url="http://127.0.0.1:1", kind="hermes"
    )
    monkeypatch.setattr(remotes_core, "is_configured", lambda rid, config=None: True)
    monkeypatch.setattr(remotes_core, "load_remote", lambda rid, config=None: spec)
    unknown = remotes_core.operate("hermes", "wat", config={})
    assert unknown.ok is False
    assert "task" not in unknown.detail
    assert remotes_core._unknown_operate_detail("paperclip", "wat") != unknown.detail
    assert "task/cancel-task" in remotes_core._unknown_operate_detail("paperclip", "wat")


def test_operate_refuses_task_verbs_on_a_harness_without_the_capability(monkeypatch) -> None:
    """A non-task harness must not be handed a task-shaped result."""
    spec = remotes_core.RemoteSpec(
        id="hermes", title="Hermes", host_label="local", base_url="http://127.0.0.1:1", kind="hermes"
    )
    monkeypatch.setattr(remotes_core, "is_configured", lambda rid, config=None: True)
    monkeypatch.setattr(remotes_core, "load_remote", lambda rid, config=None: spec)
    result = remotes_core.operate("hermes", "task", target="whatever", config={})
    assert result.ok is False
    assert result.data is None


def test_adapter_is_the_only_new_registration_point(router) -> None:
    adapter = create_remote_adapter(_spec(router))
    assert type(adapter).__name__ == "PaperclipAdapter"
    assert adapter.kind == "paperclip"


def test_reviewed_run_cannot_cancel_a_replacement(router):
    from swarm.core.remote_impls.paperclip import reviewed_run

    _ok(active=(200, {"runId": RUN, "status": "running"}))
    token = reviewed_run.set("earlier")
    try:
        result = _paperclip_cancel_task(_spec(router), TASK, 5.0)
    finally:
        reviewed_run.reset(token)
    assert not result.ok and result.gap == "paperclip_run_changed"
    assert not any(method == "POST" for method, _, _ in router.calls)


@pytest.mark.parametrize("body", [{"issues": {}}, [{"companyId": FOREIGN, "id": TASK}], [{"title": "no ref"}]])
def test_invalid_board_is_unavailable_instead_of_empty(router, body):
    _ok()
    _Router.routes[("GET", f"/api/companies/{COMPANY}/issues")] = (200, body)
    result = _paperclip_list(_spec(router), 5.0)
    assert not result.ok and not result.data["tasks"]

def test_assignment_state_distinguishes_agent_user_unassigned_and_unknown():
    from swarm.core.remote_impls.paperclip import paperclip_task_row
    base={"id":TASK,"status":"backlog"}
    assert paperclip_task_row(base)["assignment_state"]=="unknown"
    assert paperclip_task_row({**base,"assigneeAgentId":None,"assigneeUserId":None})["assignment_state"]=="unassigned"
    assert paperclip_task_row({**base,"assigneeAgentId":"worker"})["assignment_state"]=="agent"
    assert paperclip_task_row({**base,"assigneeUserId":"user"})["assignment_state"]=="user"
