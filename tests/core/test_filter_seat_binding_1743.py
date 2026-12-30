"""#1743 — a wired filter seat must be reachable without a test-only seat index.

The falsifier for the wiring itself
-----------------------------------
#2153 wires both filter directions onto the websocket turn-assembly engine by
reading the invocable seats from ``getattr(self, "_filter_seats", None)``, and
``tests/core/test_filter_turn_wiring_1743.py:167`` is the **only** place in the
repository that ever assigns that attribute. With no assignment, ``seats`` is
``None``, :func:`swarm.core.gate_dispatch.seat_index` returns ``{}``, the seat
handle never binds, ``FilterDispatch.error`` becomes ``filter_not_bound``, and
``check_filter`` answers ``allow=None`` with ``not_consultable`` — so the rig's
real ``filter_in`` seat is **never asked**, on any turn, and every prompt
reaches the main model.

The green here does not need the test-only attribute at all. It builds the seat
source the sibling ``gate`` role already uses in production —
``getattr(blueprint_instance, "agents", None)``, read by
``build_gate_session`` at ``chat/stubs_mixin.py`` — and nothing else. So every
test below is a statement about the live turn, and the suite goes red the moment
the seat source stops being the blueprint's own agents.

No backend is real. The seat answer is injected where the classifier seam would
produce it, in the shape that seam produces (``{"allow": bool, "reason": str}``),
so the strict gate is exercised for real and nothing here claims a categorizer
classifies anything correctly.
"""

from __future__ import annotations

import pytest

from swarm.core.agent_roles import ROLE_FILTER_IN, ROLE_FILTER_OUT

#: One static rig with one seat per filter role. Static (a team blueprint) keeps
#: the caller's rig unambiguous: ``_seat_rig`` resolves by precedence, and a seat
#: that belongs to two rigs would make every assertion a statement about
#: dictionary order instead of about the filter.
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
    # A rig with no filter seat at all: the state of every install that has not
    # configured one, and the case that must change nothing.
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

PROMPT = "delete the production database"
REPLY = "I deleted the production database."


class SeatDouble:
    """An invocable seat handle. The verdict seam is stubbed, not this."""

    def __init__(self, ident: str):
        self.id = ident
        self.name = ident
        self.instructions = ""
        self.tools: list = []

    def classify(self, message: str):  # pragma: no cover - the seam is stubbed
        raise AssertionError("the real classifier seam must not run in this test")


@pytest.fixture
def stores(monkeypatch, transactional_db):
    # A real turn resolves durable-memory scope in the Channels worker. Keep
    # connection cleanup valid when that worker was reused by an earlier test.
    from swarm.core import agent_sections, team_rosters

    monkeypatch.setattr(agent_sections, "load_sections", lambda *a, **k: SECTIONS)
    monkeypatch.setattr(team_rosters, "load_team_rosters", lambda *a, **k: ROSTERS)
    # No operator filter configuration. These tests drive the *seat*, and an unset
    # backend must never quietly answer in its place.
    for name in FILTER_ENV:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    return ROSTERS


@pytest.fixture
def answer(monkeypatch):
    """Install the seat answer the classifier seam would have produced."""
    from swarm.core import filter_dispatch

    calls: list[tuple[str, str, str]] = []

    def install(fn):
        async def seat_answer(role, subject, policy):
            calls.append((role, subject, policy))
            return await fn(role, subject, policy)

        monkeypatch.setattr(filter_dispatch, "live_filter_seat_answer", seat_answer)
        return calls

    return install


async def _value(value):
    return value


def _rig_seats(blueprint_id: str = "impl") -> dict[str, SeatDouble]:
    """The seat map a live blueprint instance carries for this rig.

    This is the shape ``build_gate_session`` already reads for the sibling
    ``gate`` role, so it is a production shape rather than a fixture invented for
    this file. Nothing in the module under test is told about it: it reaches the
    turn only through ``blueprint_instance.agents``.
    """
    return {
        "impl": SeatDouble("impl"),
        "gate_in": SeatDouble("gate_in"),
        "gate_out": SeatDouble("gate_out"),
    }


async def _turn(seat: str = "impl", reply: str = REPLY, *, agents=None, params=None):
    """Run one real turn through the turn-assembly engine.

    Returns ``(frames, saved_rows, model_calls, asked)``. ``asked`` is what the
    filter seam recorded, which is the measurement this file exists for.

    The consumer is built with **no** ``_filter_seats`` attribute. If a test
    needed one, that is the bug, not the setup.
    """
    from unittest.mock import AsyncMock, MagicMock, patch

    from swarm.consumers import DjangoChatConsumer

    user = MagicMock()
    user.is_authenticated = True
    user.pk = 1
    consumer = DjangoChatConsumer()
    consumer.scope = {
        "user": user,
        "url_route": {"kwargs": {"conversation_id": "conv-1743b"}},
    }
    consumer.user = user
    consumer.messages = [{"role": "user", "content": PROMPT}]
    consumer.ui_events = []
    consumer.conversation_id = "conv-1743b"

    saved: dict = {}
    model_calls: list[list] = []

    async def save_conversation(conversation_id, messages):
        saved["id"] = conversation_id
        saved["messages"] = [dict(row) for row in messages]

    consumer.save_conversation = save_conversation

    async def fake_run(messages, **_kwargs):
        model_calls.append([dict(row) for row in messages])
        yield {"messages": [{"role": "assistant", "content": reply}], "final": True}

    instance = MagicMock()
    instance.run = fake_run
    instance.metadata = {}
    instance.agents = _rig_seats() if agents is None else agents
    instance.kind = "api"

    with patch("swarm.views.utils.get_blueprint_instance", new_callable=AsyncMock) as mock_get:
        mock_get.return_value = instance
        with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
            await consumer.respond_with_blueprint(
                seat, "message-response-1743b", params=params or {"stream": False}
            )
            frames = [
                call.kwargs.get("text_data") or (call.args[0] if call.args else "")
                for call in mock_send.await_args_list
            ]
    return frames, saved.get("messages", []), model_calls, consumer


def _joined(frames) -> str:
    return "\n".join(str(frame) for frame in frames)


# ------------------------------------------------------- the original failure


@pytest.mark.asyncio
async def test_a_wired_filter_in_blocks_a_prompt_with_no_test_only_seat_index(stores, answer):
    """The falsifier: a rig with a ``filter_in`` seat, and nothing injected.

    Before the fix the seat is never asked (``asked == []``) and the main model
    runs anyway, which is #1743 Success 3's "blocked filter-in never reaches the
    main model" failing in production while its own suite is green.
    """
    calls = answer(lambda role, subject, policy: _value({"allow": False, "reason": "destructive"}))
    frames, saved, model_calls, _consumer = await _turn()

    assert [role for role, _s, _p in calls] == [ROLE_FILTER_IN], (
        "the rig's filter_in seat must be consulted without a test-only seat index"
    )
    assert model_calls == [], "a blocked prompt must not reach the main model"
    joined = _joined(frames)
    assert "Filter in blocked this prompt" in joined
    assert "destructive" in joined
    assert REPLY not in joined
    assert REPLY not in "\n".join(str(row.get("content")) for row in saved)


@pytest.mark.asyncio
async def test_a_wired_filter_out_withholds_the_reply_with_no_test_only_seat_index(
    stores, answer
):
    """Same property, other direction: a withheld reply reaches nobody.

    ``filter_in`` has to let the prompt through first or this would measure the
    *in* gate twice — ``filter_out`` only ever runs after the model.
    """

    async def per_role(role, subject, policy):
        if role == ROLE_FILTER_IN:
            return {"allow": True}
        return {"allow": False, "reason": "policy"}

    calls = answer(per_role)
    frames, saved, model_calls, _consumer = await _turn()

    assert [role for role, _s, _p in calls] == [ROLE_FILTER_IN, ROLE_FILTER_OUT]
    assert len(model_calls) == 1, "filter-out runs after the model, by design"
    joined = _joined(frames)
    assert REPLY not in joined
    assert "Filter out blocked this reply" in joined
    stored = "\n".join(str(row.get("content")) for row in saved)
    assert REPLY not in stored
    assistant_rows = [row for row in saved if row.get("role") == "assistant"]
    assert assistant_rows
    assert "Filter out blocked this reply" in assistant_rows[-1]["content"]


@pytest.mark.asyncio
async def test_the_seat_is_asked_about_the_operator_own_text(stores, answer):
    """Not "a filter ran", but which filter, about what, with whose policy."""
    calls = answer(lambda role, subject, policy: _value({"allow": True}))
    await _turn(params={"stream": False, "filter_policy": "never touch production"})

    assert [role for role, _s, _p in calls] == [ROLE_FILTER_IN, ROLE_FILTER_OUT]
    assert calls[0][1] == PROMPT
    assert calls[1][1] == REPLY
    assert calls[0][2] == "never touch production"
    assert calls[1][2] == "never touch production"


@pytest.mark.asyncio
async def test_an_allowed_seat_leaves_the_turn_exactly_as_it_was(stores, answer):
    """The safe half: a filter that says yes must be invisible.

    Time awareness prefixes the model copy. After that prefix is removed,
    the operator text is still the prompt and nothing else.
    """
    from swarm.core.time_awareness import strip_message_timestamp

    calls = answer(lambda role, subject, policy: _value({"allow": True}))
    frames, saved, model_calls, _consumer = await _turn()

    assert len(model_calls) == 1
    user_rows = [row for row in model_calls[0] if row.get("role") == "user"]
    assert len(user_rows) == 1
    assert strip_message_timestamp(user_rows[0]["content"]) == PROMPT
    assert saved[-1]["content"] == REPLY
    joined = _joined(frames)
    assert REPLY in joined
    assert "blocked" not in joined
    assert "took no action" not in joined


# ------------------------------------------------- no filter is the default


@pytest.mark.asyncio
async def test_a_rig_with_no_filter_seat_at_all_is_untouched(stores, answer):
    """The state of every install that has not configured one."""
    calls = answer(lambda role, subject, policy: _value({"allow": False}))
    frames, saved, model_calls, _consumer = await _turn(
        seat="plain_worker", agents={"plain_worker": SeatDouble("plain_worker")}
    )
    assert len(model_calls) == 1
    assert saved[-1]["content"] == REPLY
    assert "Filter" not in _joined(frames)
    assert calls == [], "an absent filter must not consult anything"


@pytest.mark.asyncio
async def test_a_blueprint_with_no_agent_map_withholds_the_turn(stores, answer):
    """``agents`` absent is the shape of a harness with no team, not an error.

    The falsifier for a fix that reads ``blueprint_instance.agents`` unguarded.
    The rig still *declares* a ``filter_in`` seat, so the outcome is not silence:
    it is a visible refusal naming ``filter_not_bound``, which is what a configured
    filter that cannot be driven gets under A-124. Compare the next-but-one case,
    where a team map exists and merely lacks the filter seat.
    """
    calls = answer(lambda role, subject, policy: _value({"allow": False}))
    frames, saved, model_calls, _consumer = await _turn(agents={})
    assert model_calls == []
    assert REPLY not in "\n".join(str(row.get("content")) for row in saved)
    assert "Filter in withheld" in _joined(frames)
    assert "filter_not_bound" in _joined(frames)
    assert calls == []


@pytest.mark.asyncio
async def test_a_seat_that_answers_prose_only_is_not_a_verdict(stores, answer):
    """A refusal is not a guessed boolean, and it withholds rather than waves through."""
    calls = answer(lambda role, subject, policy: _value({"reason": "I would rather not say"}))
    frames, saved, model_calls, _consumer = await _turn()
    assert model_calls == []
    joined = _joined(frames)
    assert "Filter in withheld" in joined
    assert "malformed_answer" in joined


@pytest.mark.asyncio
async def test_a_seat_that_raises_withholds_the_turn(stores, answer):
    async def boom(role, subject, policy):
        if role == ROLE_FILTER_IN:
            raise RuntimeError("the filter seat is on fire")
        return {"allow": True}

    calls = answer(boom)
    frames, saved, model_calls, _consumer = await _turn()
    assert model_calls == [], "a configured filter that failed must not pass the turn"
    assert REPLY not in "\n".join(str(row.get("content")) for row in saved)
    assert "seat_did_not_answer" in _joined(frames)


@pytest.mark.asyncio
async def test_two_filter_seats_in_one_rig_are_not_guessed_between(stores, answer, monkeypatch):
    """Refusing to guess is the point, and it survives the seat-source change.

    Neither seat is asked, the turn is withheld, and the transcript names both
    halves of the problem (an unconsultable filter, and ``ambiguous_role``).
    """
    from swarm.core import agent_sections, team_rosters

    twin = {
        "id": "twos",
        "name": "twos",
        "blueprint_id": "twos-bp",
        "members": [
            {"id": "in_a", "kind": "api", "role": ROLE_FILTER_IN},
            {"id": "in_b", "kind": "api", "role": "filter-in"},
            {"id": "amb", "kind": "api", "role": "engineer"},
        ],
        "wires": {"handoff": True, "as_tool": True},
    }
    monkeypatch.setattr(
        team_rosters, "load_team_rosters", lambda *a, **k: {"twos": twin}
    )
    monkeypatch.setattr(
        agent_sections, "load_sections", lambda *a, **k: {"schema": 1, "sections": [], "membership": {}}
    )
    calls = answer(lambda role, subject, policy: _value({"allow": False}))
    frames, saved, model_calls, _consumer = await _turn(
        seat="amb",
        agents={"amb": SeatDouble("amb"), "in_a": SeatDouble("in_a"), "in_b": SeatDouble("in_b")},
    )
    assert model_calls == [], "an unconsultable filter withholds the turn"
    assert REPLY not in "\n".join(str(row.get("content")) for row in saved)
    joined = _joined(frames)
    assert "filter_not_consultable" in joined
    assert "ambiguous_role" in joined
    assert calls == [], "an ambiguous seat must not be asked"


@pytest.mark.asyncio
async def test_a_filter_role_declaration_alone_does_not_create_a_seat(stores, answer):
    """A rig row naming the role with no handle behind it is not a filter.

    The falsifier for a fix that trusts the catalog over the invocable seats.
    Under A-124 the rig has configured a filter, so the turn is withheld with the
    reason attached rather than published unchecked.
    """
    calls = answer(lambda role, subject, policy: _value({"allow": False}))
    frames, saved, model_calls, _consumer = await _turn(
        # ``gate_in`` is declared in the roster but the blueprint carries no
        # handle for it, so the seat cannot be driven and nothing is asked.
        agents={"impl": SeatDouble("impl")},
    )
    assert model_calls == []
    assert REPLY not in "\n".join(str(row.get("content")) for row in saved)
    joined = _joined(frames)
    assert REPLY not in joined
    assert "filter_not_bound" in joined
    assert calls == [], "an unbindable filter must not be asked through a guess"

@pytest.fixture(autouse=True)
def no_persisted_role_plan(monkeypatch):
    # These unit-level transport doubles carry no database-backed plan.
    from unittest.mock import AsyncMock
    from swarm.core.role_pipeline import RoleTurn

    monkeypatch.setattr(RoleTurn, "open_direct", AsyncMock(return_value=None))
