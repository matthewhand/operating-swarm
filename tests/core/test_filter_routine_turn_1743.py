"""#1743 — a scheduled routine firing runs the rig's filter seats too.

The cross-transport seam
(:mod:`swarm.core.filter_turn`) was wired into the websocket turn, the
OpenAI-compatible API (non-streaming and SSE), ``/v1/responses`` (sync, SSE and
the async worker) and durable background jobs. ``core/routine_jobs.py`` was the
one remaining transport that drives a named seat and publishes its answer:
``run_routine_agent_job`` resolved ``agent_id``, appended the firing's briefing to
the webhook conversation and persisted whatever came back. A rig that declared a
``filter_in``/``filter_out`` seat was therefore reported as filtered and was not —
on the path a schedule takes with no human watching.

Two things make this path worth its own file rather than a line in the seam
suite. It persists through its own owner (``_persist_turn`` into
``chat_store``/Django), and its output has an **external side effect**:
``run_open_pr_if_enabled`` posts the reply to a real forge. A verdict that lands
after the Open-PR hook has fired has not protected anything, so the gate has to
sit between the turn and that hook.

The falsifier for each property
-------------------------------
* delete the ``gate_turn_input`` call in ``run_routine_agent_job`` →
  ``test_a_blocked_routine_prompt_never_runs_the_seat`` passes with the seat
  driven;
* move the ``gate_turn_output`` call below ``run_open_pr_if_enabled`` (or delete
  it) → ``test_a_withheld_routine_reply_is_never_posted_to_a_forge`` fails;
* make the gate ask a rig with no filter seat →
  ``test_a_rig_with_no_filter_seat_is_unchanged`` fails.

Not claimed: anything about a categorizer's accuracy, or that the webhook
conversation is the canonical user transcript — it is the routine's own
conversation, owned by ``chat_store``; this file asserts only that withheld text
reaches neither it nor a forge.
"""

from __future__ import annotations

import asyncio

import pytest

from swarm.core import routines as store
from swarm.core.agent_roles import ROLE_FILTER_IN, ROLE_FILTER_OUT
from swarm.core.filter_turn import FilterBlocked

REPLY = "Fixed the flaky test by pinning the clock."
PROMPT = "The nightly run went red. Investigate and fix."

#: One rig holding a seat per filter role plus the engineer the routine is
#: addressed to, so ``filter_in@swarm`` / ``filter_out@swarm`` resolve by
#: membership rather than by dictionary order.
ROSTERS = {
    "swarm": {
        "id": "swarm",
        "name": "swarm",
        "blueprint_id": "swarm-bp",
        "members": [
            {"id": "gate_in", "kind": "api", "role": ROLE_FILTER_IN},
            {"id": "gate_out", "kind": "api", "role": ROLE_FILTER_OUT},
            {"id": "impl", "kind": "api", "role": "engineer"},
        ],
        "wires": {"handoff": True, "as_tool": True},
    },
    # The state of every install that has not configured a filter.
    "plain": {
        "id": "plain",
        "name": "plain",
        "blueprint_id": "plain-bp",
        "members": [{"id": "plain_worker", "kind": "api", "role": "engineer"}],
        "wires": {"handoff": True, "as_tool": True},
    },
}

SECTIONS = {"schema": 1, "sections": [], "membership": {}}
FILTER_ENV = ("SWARM_FILTER_IN_DECISION", "SWARM_FILTER_OUT_DECISION", "SYSTEM1_BASE_URL")

SEAT = "impl"
#: The engineer of the rig that declares no filter seat — the state of every
#: install that has not configured one.
PLAIN_SEAT = "plain_worker"
CONVERSATION = "conv-github-issue-1743"


class Seat:
    """A blueprint whose ``agents`` map is what ``turn_filter_seats`` reads.

    It yields plain text chunks because that is the shape
    ``routine_jobs._chunk_text`` reads; a dict with ``messages`` would parse as
    empty text and quietly turn these cases into tests about nothing.
    """

    def __init__(self, *seat_ids: str, parts: tuple[str, ...] = (REPLY,)):
        self.agents = {ident: object() for ident in seat_ids}
        self.runs: list[list[dict]] = []
        self._parts = parts

    async def run(self, messages, stream=False, **kwargs):
        del stream, kwargs
        self.runs.append([dict(row) for row in messages])
        for part in self._parts:
            yield part


@pytest.fixture
def routine(tmp_path, monkeypatch):
    """Isolate the routine store and point it at one fake seat.

    ``routine.address_plain_rig()`` re-addresses the firing at the engineer of a
    rig that declares no filter seat, which is the state of every install that
    has not configured one. It rebuilds the seat rather than mutating it: the seat
    map is read at call time, so editing it after the blueprint was handed out
    would prove nothing about the shape a real seat has.

    Note what this is **not**: a seat map with the filter seats removed while the
    roster still declares them. That state is ``filter_not_bound``, and A-124
    withholds the turn on purpose.
    """
    from swarm.core import routine_jobs

    monkeypatch.setenv("SWARM_AGENT_ROUTINES_PATH", str(tmp_path / "agent_routines.json"))
    monkeypatch.setenv("GITHUB_WEBHOOK_SECRET", "test-github-webhook-secret")
    store.reset_routines_cache()
    store.set_instruction_runner(None)
    store.set_live_instruction_runner(None)

    state: dict[str, Seat] = {"seat": Seat(SEAT, "gate_in", "gate_out")}

    async def _blueprint(agent_id, params=None):
        del agent_id, params
        return state["seat"]

    monkeypatch.setattr(routine_jobs, "get_blueprint_instance", _blueprint)

    persisted: list[tuple] = []
    monkeypatch.setattr(
        routine_jobs, "_persist_turn", lambda *args: persisted.append(args) or None
    )
    monkeypatch.setattr(
        routine_jobs, "_report_turn_usage", lambda *a, **k: "0 tokens (test)"
    )

    from swarm.core import routine_tools

    posted: list[dict] = []

    def _open_pr(tools, reply="", **context):
        posted.append({"tools": list(tools or []), "reply": reply, **context})
        return {"number": 1, "title": "PR", "url": "https://forge.invalid/pull/1"}

    monkeypatch.setattr(routine_tools, "run_open_pr_if_enabled", _open_pr)
    monkeypatch.setattr(
        routine_tools, "format_open_pr_note", lambda result: f"opened {result['number']}"
    )

    class _Rig:
        """Holds the seat actually wired, plus the recorders under assertion."""

        def __init__(self) -> None:
            self.jobs = routine_jobs
            self.conversation = CONVERSATION
            self.posted = posted
            self.persisted = persisted
            self.seat_id = SEAT

        @property
        def seat(self) -> Seat:
            return state["seat"]

        def address_plain_rig(self) -> None:
            self.seat_id = PLAIN_SEAT
            state["seat"] = Seat(PLAIN_SEAT)

    return _Rig()


@pytest.fixture
def stores(monkeypatch):
    from swarm.core import agent_sections, team_rosters

    monkeypatch.setattr(agent_sections, "load_sections", lambda *a, **k: SECTIONS)
    monkeypatch.setattr(team_rosters, "load_team_rosters", lambda *a, **k: ROSTERS)
    for name in FILTER_ENV:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    return ROSTERS


@pytest.fixture
def answer(monkeypatch):
    """Install the seat answer the classifier seam would have produced.

    Role-specific on purpose: with both roles blocking, the input gate raises
    first and an output-only regression would hide behind it.
    """
    from swarm.core import filter_dispatch

    asked: list[tuple[str, str, str]] = []

    def install(value):
        async def seat_answer(role, subject, policy):
            asked.append((role, subject, policy))
            if isinstance(value, dict) and role in value:
                chosen = value[role]
            else:
                chosen = {"allow": True}
            return dict(chosen)

        monkeypatch.setattr(filter_dispatch, "live_filter_seat_answer", seat_answer)
        return asked

    return install


def _fire(routine, **kwargs):
    return asyncio.run(
        routine.jobs.run_routine_agent_job(
            routine.seat_id,
            PROMPT,
            conversation_id=routine.conversation,
            tools=["open_pull_request"],
            **kwargs,
        )
    )


# --- the properties ----------------------------------------------------------


def test_a_blocked_routine_prompt_never_runs_the_seat(routine, stores, answer):
    """A blocked filter-in costs no model call, no tool call and no row."""
    asked = answer({ROLE_FILTER_IN: {"allow": False, "reason": "production"}})

    with pytest.raises(FilterBlocked) as refusal:
        _fire(routine)

    assert "production" in str(refusal.value)
    assert routine.seat.runs == [], "the seat was driven despite a withheld prompt"
    assert routine.posted == [], "a routine tool ran with a withheld prompt"
    assert routine.persisted == [], "a withheld turn was persisted"
    assert [role for role, _s, _p in asked] == [ROLE_FILTER_IN]


def test_a_withheld_routine_reply_is_never_posted_to_a_forge(routine, stores, answer):
    """filter-out blocks: no persistence, and nothing reaches the Open-PR hook."""
    asked = answer(
        {
            ROLE_FILTER_IN: {"allow": True},
            ROLE_FILTER_OUT: {"allow": False, "reason": "internal detail"},
        }
    )

    with pytest.raises(FilterBlocked) as refusal:
        _fire(routine)

    assert "internal detail" in str(refusal.value)
    assert routine.posted == [], "a withheld reply was handed to the forge hook"
    assert routine.persisted == [], "a withheld reply reached the conversation"
    assert ROLE_FILTER_OUT in [role for role, _s, _p in asked]


def test_an_allowed_routine_reply_is_persisted_and_posted_unchanged(
    routine, stores, answer
):
    """The seam is inert for a rig that allows: established behaviour stands."""
    answer({"allow": True})

    reply = _fire(routine)

    assert REPLY in reply
    assert len(routine.seat.runs) == 1
    # The hook receives the model's text, not the note this runner appends after
    # it — which is also why the gate sits above the hook rather than below it.
    assert routine.posted and routine.posted[0]["reply"] == REPLY
    assert len(routine.persisted) == 1
    assert routine.persisted[0][-1] == reply


def test_a_rig_with_no_filter_seat_is_unchanged(routine, stores, answer):
    """No declared filter seat: the turn runs and nothing is asked."""
    routine.address_plain_rig()
    asked = answer({"allow": False, "reason": "would block if it were asked"})

    reply = _fire(routine)

    assert REPLY in reply
    assert len(routine.seat.runs) == 1
    assert asked == [], "a filter was consulted on a rig that declares none"
    assert len(routine.persisted) == 1
