"""A PR-review webhook routine is gated on a configured skeptic seat.

Review-only is the default. Applying fixes or opening a PR needs authority the
operator configured explicitly, and every failure mode — no skeptic seat, two
skeptic seats, the wrong seat, a bad target, a cancellation, missing
credentials — refuses instead of dispatching.
"""

from __future__ import annotations

import pytest

from swarm.core import pr_review_routine as prr

EVENT_TYPE = "pull_request.opened"


def _routine(**over):
    routine = {
        "id": "r-1",
        "slug": "github_pr_reviewer",
        "name": "GitHub PR Reviewer",
        "active": True,
        "trigger": {"kind": "github_event", "event_type": EVENT_TYPE, "owner_repo": "org/repo"},
        "tools": [],
    }
    routine.update(over)
    return routine


def _event(**over):
    event = {"owner_repo": "org/repo", "number": 42, "event_type": EVENT_TYPE}
    event.update(over)
    return event


ASSIGNMENTS = {"skeptic-seat": {"skeptic": ["a11y"]}}


def _capability(**over):
    payload = {
        "wired": True,
        "gh_available": True,
        "token_env_set": True,
        "can_live": True,
        "reasons": [],
        "auto_merge": False,
    }
    payload.update(over)
    return payload


@pytest.fixture(autouse=True)
def credentials(monkeypatch):
    """Replace the live PR capability probe so only the gate under test bites."""
    from swarm.core import routine_tools

    def _install(probe=None, **over):
        monkeypatch.setattr(
            routine_tools,
            "open_pr_capability",
            probe or (lambda: _capability(**over)),
        )

    _install()
    return _install





# --------------------------------------------------------------------------- #
# Which routines are PR reviews at all
# --------------------------------------------------------------------------- #


def test_the_two_pr_review_presets_are_recognised():
    from swarm.core import routines

    presets = {p["key"]: p for p in routines.routine_presets()}
    assert prr.is_pr_review_routine(presets["github_pr_reviewer"]) is True
    assert prr.is_pr_review_routine(presets["ocr_code_review"]) is True


def test_the_issue_solver_preset_is_not_a_pr_review():
    from swarm.core import routines

    presets = {p["key"]: p for p in routines.routine_presets()}
    assert prr.is_pr_review_routine(presets["github_issue_solver"]) is False


@pytest.mark.parametrize(
    "routine",
    [
        _routine(trigger={"kind": "interval", "seconds": 60}),
        _routine(trigger={"kind": "github_event", "event_type": "issues.opened"}),
        _routine(slug="daily_digest", role="default"),
        {},
        None,
    ],
)
def test_non_review_routines_are_left_alone(routine):
    assert prr.is_pr_review_routine(routine) is False


def test_a_non_review_routine_is_not_gated_at_all():
    # A daily digest must not need a skeptic seat to run.
    digest = {
        "id": "r-9",
        "slug": "daily_digest",
        "trigger": {"kind": "interval", "seconds": 60},
    }
    assert prr.review_delivery_gate("anyone", digest, _event()) is None


# --------------------------------------------------------------------------- #
# The gate, on the happy path
# --------------------------------------------------------------------------- #


def test_a_configured_skeptic_seat_is_allowed_to_review():
    gate = prr.review_delivery_gate(
        "skeptic-seat", _routine(), _event(), assignments=ASSIGNMENTS
    )
    assert gate is not None
    assert gate.proceed is True
    assert gate.error == ""


def test_the_skeptic_seat_is_resolved_by_role_assignment():
    assert prr.resolve_skeptic_seat(ASSIGNMENTS) == "skeptic-seat"
    assert prr.skeptic_providers(ASSIGNMENTS) == ["skeptic-seat"]


# --------------------------------------------------------------------------- #
# Fail closed: role
# --------------------------------------------------------------------------- #


def test_no_role_assignments_refuses():
    gate = prr.review_delivery_gate("skeptic-seat", _routine(), _event(), assignments={})
    assert gate.proceed is False
    assert "exactly one seat" in gate.error


def test_two_skeptic_seats_refuse_rather_than_guess():
    gate = prr.review_delivery_gate(
        "skeptic-seat",
        _routine(),
        _event(),
        assignments={"a": {"skeptic": ["x"]}, "b": {"skeptic": ["y"]}},
    )
    assert gate.proceed is False
    assert "found 2" in gate.error


def test_a_routine_owned_by_another_seat_refuses():
    gate = prr.review_delivery_gate(
        "developer-seat", _routine(), _event(), assignments=ASSIGNMENTS
    )
    assert gate.proceed is False
    assert "not owned by the skeptic seat" in gate.error


def test_a_role_that_is_not_skeptic_does_not_count():
    assignments = {"dev": {"engineer": ["a"]}}
    gate = prr.review_delivery_gate("dev", _routine(), _event(), assignments=assignments)
    assert gate.proceed is False


def test_a_malformed_assignment_map_is_refused():
    assert prr.skeptic_providers({"a": "not-a-map"}) == []
    assert prr.skeptic_providers("not-a-map") == []
    with pytest.raises(ValueError):
        prr.resolve_skeptic_seat({"a": {"skeptic": "not-a-list"}})


def test_an_unreadable_preference_store_fails_closed():
    def _unavailable():
        raise RuntimeError("django is not ready")

    prr.set_role_assignment_loader(_unavailable)
    try:
        with pytest.raises(ValueError, match="role assignments are unavailable"):
            prr.load_role_assignments()
    finally:
        prr.set_role_assignment_loader(None)


def test_no_assignment_at_all_refuses_the_gate():
    prr.set_role_assignment_loader(lambda: {})
    try:
        gate = prr.review_delivery_gate("skeptic-seat", _routine(), _event())
    finally:
        prr.set_role_assignment_loader(None)
    # No assignment is not "assume the caller owns it".
    assert gate.proceed is False
    assert "exactly one seat" in gate.error


def test_a_throwing_loader_refuses_the_gate_rather_than_raising():
    def _unavailable():
        raise RuntimeError("the preference store is down")

    prr.set_role_assignment_loader(_unavailable)
    try:
        gate = prr.review_delivery_gate("skeptic-seat", _routine(), _event())
    finally:
        prr.set_role_assignment_loader(None)
    assert gate.proceed is False
    assert gate.error == "role assignments are unavailable"


def test_a_loader_that_returns_a_non_mapping_fails_closed():
    prr.set_role_assignment_loader(lambda: ["not-a-map"])
    try:
        with pytest.raises(ValueError, match="unavailable"):
            prr.load_role_assignments()
    finally:
        prr.set_role_assignment_loader(None)


# --------------------------------------------------------------------------- #
# Fail closed: target, cancellation, credentials, merge
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize("event", [_event(number=None), _event(number=0), _event(owner_repo="")])
def test_an_invalid_target_refuses(event):
    gate = prr.review_delivery_gate(
        "skeptic-seat", _routine(), event, assignments=ASSIGNMENTS
    )
    assert gate.proceed is False
    assert "owner_repo or number" in gate.error


def test_a_cancelled_routine_refuses():
    for marker in ({"cancel_requested": True}, {"cancelled": True}):
        gate = prr.review_delivery_gate(
            "skeptic-seat", _routine(**marker), _event(), assignments=ASSIGNMENTS
        )
        assert gate.proceed is False
        assert "cancelled" in gate.error
    gate = prr.review_delivery_gate(
        "skeptic-seat", _routine(), _event(cancelled=True), assignments=ASSIGNMENTS
    )
    assert gate.proceed is False


def test_missing_credentials_refuse(credentials):
    credentials(token_env_set=False, can_live=False, reasons=["no token"])
    gate = prr.review_delivery_gate(
        "skeptic-seat", _routine(), _event(), assignments=ASSIGNMENTS
    )
    assert gate.proceed is False
    assert "credentials are missing" in gate.error


def test_an_uncheckable_capability_refuses(credentials):
    def _boom():
        raise RuntimeError("no gh on PATH")

    credentials(probe=_boom)
    gate = prr.review_delivery_gate(
        "skeptic-seat", _routine(), _event(), assignments=ASSIGNMENTS
    )
    assert gate.proceed is False
    assert "could not be checked" in gate.error


def test_merge_privilege_refuses(credentials):
    credentials(auto_merge=True)
    gate = prr.review_delivery_gate(
        "skeptic-seat", _routine(), _event(), assignments=ASSIGNMENTS
    )
    assert gate.proceed is False
    assert "merge privilege" in gate.error


# --------------------------------------------------------------------------- #
# Review-only by default; write authority must be explicit
# --------------------------------------------------------------------------- #


def test_the_write_tool_is_dropped_without_explicit_authority():
    tools = ["read_file", prr.OPEN_PR_TOOL, "memories"]
    assert prr.review_tools(tools, write_authority=False) == ["read_file", "memories"]


def test_the_write_tool_is_kept_only_with_explicit_authority():
    tools = ["read_file", prr.OPEN_PR_TOOL]
    assert prr.review_tools(tools, write_authority=True) == tools


def test_no_authority_is_not_the_same_as_true():
    assert prr.review_tools([prr.OPEN_PR_TOOL], write_authority=None) == []
    assert prr.review_tools([prr.OPEN_PR_TOOL], write_authority=0) == []


def test_a_pr_trigger_never_defaults_the_write_tool_on():
    from swarm.core.routine_tools import default_tools_for_trigger

    trigger = {"kind": "github_event", "event_type": EVENT_TYPE, "owner_repo": "org/repo"}
    assert default_tools_for_trigger(trigger) == []
    # An issue trigger does default it on — which is why the reviewer must not
    # inherit the issue solver's tools.
    assert "open_pull_request" in default_tools_for_trigger(
        {"kind": "github_event", "event_type": "issues.opened"}
    )


def test_the_two_pr_review_presets_declare_no_write_tool():
    from swarm.core import routines

    for preset in routines.routine_presets():
        if prr.is_pr_review_routine(preset):
            assert prr.OPEN_PR_TOOL not in (preset.get("tools") or [])
