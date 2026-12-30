"""The PR-review gate is wired into webhook delivery, not merely defined.

A gate nothing calls is a comment. These drive the real
``routines._deliver_github_event`` path and assert that a refusal is recorded
as a refusal — no session spawned, no live job dispatched — and that an allowed
review runs review-only.
"""

from __future__ import annotations

import pytest

from swarm.core import pr_review_routine as prr
from swarm.core import routines as store

EVENT_TYPE = "pull_request.opened"
OWNER_REPO = "owner/repo"
AGENT = "skeptic-seat"
OTHER_AGENT = "codey"
ANY_AGENT = "anyone"


@pytest.fixture(autouse=True)
def _isolate_routines(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_AGENT_ROUTINES_PATH", str(tmp_path / "agent_routines.json"))
    monkeypatch.setenv("SWARM_ROUTINES_LIVE", "1")
    store.reset_routines_cache()
    store.set_instruction_runner(None)
    yield
    prr.set_role_assignment_loader(None)
    store.reset_routines_cache()


@pytest.fixture(autouse=True)
def _credentials(monkeypatch):
    """A wired, credentialed PR capability, so only the gate under test bites."""
    from swarm.core import routine_tools

    monkeypatch.setattr(
        routine_tools,
        "open_pr_capability",
        lambda: {
            "wired": True,
            "gh_available": True,
            "token_env_set": True,
            "can_live": True,
            "reasons": [],
            "auto_merge": False,
        },
    )


@pytest.fixture
def spawns(monkeypatch):
    """Record session spawns and live dispatches instead of performing them."""
    seen: dict[str, list] = {"sessions": [], "live": []}

    def _record_session(agent_id, conversation_id, prompt):
        seen["sessions"].append((agent_id, conversation_id, prompt))

    def _record_live(agent_id, conversation_id, _prompt, routine, github_event=None):
        del github_event
        seen["live"].append(
            (agent_id, conversation_id, list(routine.get("tools") or []))
        )

    monkeypatch.setattr(store, "spawn_github_event_session", _record_session)
    monkeypatch.setattr(store, "_dispatch_live_job", _record_live)
    return seen


def _pr_payload(number: int = 42):
    return {
        "action": "opened",
        "number": number,
        "pull_request": {
            "number": number,
            "title": "Add webhook routines",
            "body": "Wire GitHub events to agents.",
            "html_url": f"https://github.com/{OWNER_REPO}/pull/{number}",
            "diff_url": f"https://github.com/{OWNER_REPO}/pull/{number}.diff",
            "user": {"login": "mona"},
            "labels": [{"name": "ready"}],
            "base": {"ref": "main"},
            "head": {"ref": "feat/webhooks"},
        },
        "repository": {"full_name": OWNER_REPO},
        "sender": {"login": "mona"},
    }


def _make_reviewer(agent: str = AGENT, **over):
    payload = {
        "slug": "github_pr_reviewer",
        "name": "GitHub PR Reviewer",
        "instruction": "Review the diff and post a verdict.",
        "trigger": {
            "kind": "github_event",
            "event_type": EVENT_TYPE,
            "owner_repo": OWNER_REPO,
        },
    }
    payload.update(over)
    return store.create_routine(agent, payload)


def _write_store_verbatim(agent: str, row: dict) -> None:
    """Put a stored row in place exactly as given.

    ``create_routine`` always marks an incoming ``tools`` list as an explicit
    operator choice, so the *inexplicit* case cannot be built through the API.
    """
    import json

    store.routines_path().write_text(
        json.dumps({"schema": 2, "agents": {agent: [row]}}), encoding="utf-8"
    )
    store.reset_routines_cache()


def _assign(skeptic: str = AGENT) -> None:
    prr.set_role_assignment_loader(lambda: {skeptic: {"skeptic": ["a11y"]}})


def _issue_payload(number: int = 17):
    return {
        "action": "opened",
        "issue": {
            "number": number,
            "title": "Flaky login",
            "body": "Repro on main.",
            "html_url": f"https://github.com/{OWNER_REPO}/issues/{number}",
            "user": {"login": "octocat"},
            "labels": [{"name": "bug"}],
        },
        "repository": {"full_name": OWNER_REPO},
        "sender": {"login": "octocat"},
    }


def _event():
    return store.parse_github_webhook_event(_pr_payload(), event_header="pull_request")


def _deliver(payload=None):
    return store._deliver_github_event(
        store.parse_github_webhook_event(
            payload if payload is not None else _pr_payload(),
            event_header="pull_request",
        )
    )


def _deliver_issues():
    return store._deliver_github_event(
        store.parse_github_webhook_event(_issue_payload(), event_header="issues")
    )


def test_a_pr_opened_event_parses_to_the_review_shape():
    event = store.parse_github_webhook_event(_pr_payload(), event_header="pull_request")
    assert event["event_type"] == EVENT_TYPE
    assert event["owner_repo"] == OWNER_REPO
    assert event["number"] == 42


# --------------------------------------------------------------------------- #
# A refused review spawns nothing and is recorded as refused
# --------------------------------------------------------------------------- #


def test_a_review_owned_by_another_seat_is_refused(spawns):
    _make_reviewer(AGENT)
    _assign(skeptic=OTHER_AGENT)  # the skeptic role belongs to somebody else
    fired = _deliver()

    assert spawns["sessions"] == []
    assert spawns["live"] == []
    assert len(fired) == 1
    assert fired[0]["refused"] is True
    assert fired[0]["reason"]
    assert fired[0]["agent_id"] == AGENT
    # A refusal is a visible error row, never a silent drop.
    history = fired[0]["routine"]["history"]
    assert history[0]["status"] == store.HISTORY_STATUS_ERROR
    assert history[0]["error"] == fired[0]["reason"]


def test_a_review_with_no_skeptic_assignment_is_refused(spawns):
    _make_reviewer(AGENT)
    prr.set_role_assignment_loader(lambda: {})
    fired = _deliver()

    assert spawns["sessions"] == [] and spawns["live"] == []
    assert fired[0]["refused"] is True
    assert "exactly one seat" in fired[0]["reason"]


def test_two_skeptic_seats_refuse_rather_than_guess(spawns):
    _make_reviewer(AGENT)
    prr.set_role_assignment_loader(
        lambda: {AGENT: {"skeptic": ["a11y"]}, OTHER_AGENT: {"skeptic": ["perf"]}}
    )
    fired = _deliver()

    assert spawns["sessions"] == [] and spawns["live"] == []
    assert fired[0]["refused"] is True
    assert "found 2" in fired[0]["reason"]


# --------------------------------------------------------------------------- #
# An allowed review runs, review-only
# --------------------------------------------------------------------------- #


def test_an_allowed_review_dispatches_review_only(spawns):
    _make_reviewer(AGENT)
    _assign()
    fired = _deliver()

    assert len(spawns["sessions"]) == 1
    assert spawns["sessions"][0][0] == AGENT
    assert len(spawns["live"]) == 1
    agent_id, _conversation_id, tools = spawns["live"][0]
    assert agent_id == AGENT
    assert prr.OPEN_PR_TOOL not in tools
    assert fired and "refused" not in fired[0]


def test_an_explicitly_authorized_write_tool_is_kept(spawns):
    _make_reviewer(AGENT, tools=[prr.OPEN_PR_TOOL], tools_explicit=True)
    _assign()
    _deliver()

    _agent, _conversation_id, tools = spawns["live"][0]
    assert tools == [prr.OPEN_PR_TOOL]


def test_a_write_tool_on_a_row_that_never_recorded_a_choice_is_stripped(spawns):
    # A stored tools list normally *is* the operator's explicit choice, so the
    # flag is what distinguishes it. When the row says the choice was never
    # made, the reviewer stays review-only.
    _write_store_verbatim(
        AGENT,
        {
            "id": "r-inexplicit",
            "slug": "github_pr_reviewer",
            "name": "GitHub PR Reviewer",
            "instruction": "Review the diff.",
            "active": True,
            "tools": [prr.OPEN_PR_TOOL],
            "tools_explicit": False,
            "trigger": {
                "kind": "github_event",
                "event_type": EVENT_TYPE,
                "owner_repo": OWNER_REPO,
            },
            "history": [],
        },
    )
    _assign()
    _deliver()

    _agent, _conversation_id, tools = spawns["live"][0]
    assert prr.OPEN_PR_TOOL not in tools


# --------------------------------------------------------------------------- #
# Everything else keeps behaving
# --------------------------------------------------------------------------- #


def test_a_non_review_trigger_is_not_gated(spawns):
    _make_reviewer(
        OTHER_AGENT,
        trigger={"kind": "github_event", "event_type": "issues.opened", "owner_repo": OWNER_REPO},
    )
    prr.set_role_assignment_loader(lambda: {})
    fired = _deliver_issues()

    # No skeptic seat exists and the issue solver still runs: the gate is
    # scoped to PR review, not to webhooks in general.
    assert fired and "refused" not in fired[0]
    assert len(spawns["sessions"]) == 1


def test_a_pr_review_gate_leaves_an_issue_routine_untouched():
    routine = store.public_routine(
        {
            "id": "r-1",
            "slug": "github_issue_solver",
            "trigger": {
                "kind": "github_event",
                "event_type": "issues.opened",
                "owner_repo": OWNER_REPO,
            },
        }
    )
    assert prr.review_delivery_gate(ANY_AGENT, routine, _event()) is None


def test_a_delivery_for_another_repo_does_not_match(spawns):
    _make_reviewer(AGENT)
    _assign()
    payload = _pr_payload()
    payload["repository"]["full_name"] = "other/repo"
    fired = _deliver(payload)

    assert fired == []
    assert spawns["sessions"] == []


def test_an_inactive_review_routine_is_not_dispatched(spawns):
    created = _make_reviewer(AGENT)
    store.update_routine(AGENT, created["id"], {"active": False})
    assert store.get_routine(AGENT, created["id"])["active"] is False
    _assign()
    fired = _deliver()

    assert fired == []
    assert spawns["sessions"] == []
