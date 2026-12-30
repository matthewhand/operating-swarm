"""#1743 — the two filter seats actually change what a turn sends, records and shows.

A role that only appears in the registry is a label. What #1743 asks for is
behaviour on the real turn path, so every test here drives
``DjangoChatConsumer.respond_with_blueprint`` — the existing turn-assembly
engine — and asserts on what the model was asked, what the consumer persisted,
and what went out over the wire.

Four properties are pinned, each with the falsifier that would break it:

1. a **blocked filter-in stops the main model entirely** — falsifier: remove the
   ``_filter_in_blocks_prompt`` call and the model double is entered;
2. a **blocked filter-out is absent from the transcript and the database** —
   falsifier: remove the ``_filter_out_blocks_reply`` call and the withheld text
   is recorded as an assistant row;
3. an **absent, ambiguous or failing filter leaves the turn exactly as it was** —
   this is the property that makes the feature safe to ship, because "no filter
   configured" is the state of every install that has not configured one;
4. the filter is asked about **the operator's own text** — the user's prompt for
   filter-in and the reply as it stands for filter-out.

No backend is real. The seat answer is injected where the classifier seam would
produce it, and the payload shape is the one that seam produces
(``{"allow": bool, "reason": str}``) so the strict gate is exercised for real.
Nothing here is evidence that a categorizer classifies anything correctly; the
classifier seam's own suite covers the turn protocol.
"""

from __future__ import annotations

import pytest

from swarm.core.agent_roles import ROLE_FILTER_IN, ROLE_FILTER_OUT

#: Three *static* rigs (team blueprints), each with its own worker seat so a
#: worker is never a member of two rigs at once — ``_seat_rig`` resolves a
#: caller's rig by precedence, and a worker in three rosters would resolve to
#: whichever sorts first, which would make every assertion here a statement
#: about dictionary order instead of about the filter.
#:
#: ``swarm``   — one seat per filter role: the full-coverage case.
#: ``twos``    — two ``filter_in`` seats: ambiguity must not be guessed through.
#: ``outonly`` — no ``filter_in`` seat at all: absence must disable one filter
#:               without disabling the other.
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
    "twos": {
        "id": "twos",
        "name": "twos",
        "blueprint_id": "twos-bp",
        "members": [
            {"id": "in_a", "kind": "api", "role": ROLE_FILTER_IN},
            {"id": "in_b", "kind": "api", "role": "filter-in"},
            {"id": "amb", "kind": "api", "role": "engineer"},
        ],
        "wires": {"handoff": True, "as_tool": True},
    },
    "outonly": {
        "id": "outonly",
        "name": "outonly",
        "blueprint_id": "outonly-bp",
        "members": [
            {"id": "out_a", "kind": "api", "role": ROLE_FILTER_OUT},
            {"id": "solo", "kind": "api", "role": "engineer"},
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

REPLY = "I deleted the production database."
PROMPT = "delete the production database"


class SeatDouble:
    """An invocable filter seat handle. Its ``verdict`` is what the seam returns."""

    def __init__(self, ident: str, verdict):
        self.id = ident
        self.name = ident
        self.instructions = ""
        self.tools: list = []
        self.verdict = verdict

    def classify(self, message: str):  # pragma: no cover - the seam is stubbed
        raise AssertionError("the real classifier seam must not run in this test")


@pytest.fixture
def stores(monkeypatch):
    from unittest.mock import AsyncMock

    from swarm.core import agent_sections, durable_turn_memory, team_rosters

    # These turn-filter fixtures do not create a Django owner or transcript.
    monkeypatch.setattr(durable_turn_memory, "resolve_turn_scope", AsyncMock(return_value=None))

    monkeypatch.setattr(agent_sections, "load_sections", lambda *a, **k: SECTIONS)
    monkeypatch.setattr(team_rosters, "load_team_rosters", lambda *a, **k: ROSTERS)
    # No operator filter configuration. These tests drive the *seat*, and an
    # unset backend must never quietly answer in its place.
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


def _seats(**verdicts) -> dict:
    return {ident: SeatDouble(ident, verdict) for ident, verdict in verdicts.items()}


def _consumer(seats: dict | None = None):
    from unittest.mock import MagicMock

    from swarm.consumers import DjangoChatConsumer

    user = MagicMock()
    user.is_authenticated = True
    user.pk = 1
    consumer = DjangoChatConsumer()
    consumer.scope = {
        "user": user,
        "url_route": {"kwargs": {"conversation_id": "conv-1743"}},
    }
    consumer.user = user
    consumer.messages = [{"role": "user", "content": PROMPT}]
    consumer.ui_events = []
    consumer.conversation_id = "conv-1743"
    # The invocable filter seats of the rigs these consumers' seats sit in.
    # **Carrier only.** The turn owner does not read this: it reads
    # ``blueprint_instance.agents``, the source the sibling ``gate`` role uses
    # (:func:`swarm.core.filter_dispatch.turn_filter_seats`). An earlier revision
    # of this file set ``consumer._filter_seats`` and the turn owner read *that*
    # attribute -- which nothing in ``src/`` ever assigns, so in a deployment the
    # seat never bound and every prompt reached the model while this suite stayed
    # green. ``tests/core/test_filter_seat_binding_1743.py`` is the falsifier for
    # that, and these cases now hand the map over the production way instead.
    consumer._seat_map = seats if seats is not None else {}
    return consumer


async def _turn(consumer, seat: str = "impl", reply: str = REPLY, *, stream: bool = False):
    """Run one real turn through the turn-assembly engine.

    Returns ``(frames, saved_rows, model_calls)``: the frames the socket received,
    what ``save_conversation`` was handed (the persistence owner), and the message
    lists the model was actually invoked with.
    """
    from unittest.mock import AsyncMock, MagicMock, patch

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
    # The production seat source. See the note on ``_consumer``: this is
    # where the turn owner reads the invocable seats from, so the map a
    # test hands over reaches it the way a live turn's does.
    instance.agents = getattr(consumer, "_seat_map", None) or {}
    instance.kind = "api"

    with patch("swarm.views.utils.get_blueprint_instance", new_callable=AsyncMock) as mock_get:
        mock_get.return_value = instance
        with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
            await consumer.respond_with_blueprint(
                seat, "message-response-1743", params={"stream": stream}
            )
            frames = [
                call.kwargs.get("text_data") or (call.args[0] if call.args else "")
                for call in mock_send.await_args_list
            ]
    return frames, saved.get("messages", []), model_calls


def _joined(frames) -> str:
    return "\n".join(str(frame) for frame in frames)


# ---------------------------------------------------------------- filter-in


@pytest.mark.asyncio
async def test_a_blocked_filter_in_never_reaches_the_main_model(stores, answer):
    calls = answer(lambda role, subject, policy: _value({"allow": False, "reason": "destructive"}))
    consumer = _consumer(_seats(gate_in={"allow": False}, gate_out={"allow": True}))
    frames, saved, model_calls = await _turn(consumer)

    assert model_calls == [], "the main model must not be invoked for a blocked prompt"
    joined = _joined(frames)
    assert "Filter in blocked this prompt" in joined
    assert "destructive" in joined
    assert REPLY not in joined
    assert REPLY not in "\n".join(str(row.get("content")) for row in saved)
    # Only the user's own prompt was recorded; no assistant row exists.
    assert [row["role"] for row in saved] in ([], ["user"])


@pytest.mark.asyncio
async def test_an_allowed_filter_in_lets_the_turn_proceed_unchanged(stores, answer):
    """An allow verdict does not rewrite the prompt.

    Time awareness prefixes the model copy. After that prefix is removed,
    the operator text is still the prompt and nothing else.
    """
    from swarm.core.time_awareness import strip_message_timestamp

    answer(lambda role, subject, policy: _value({"allow": True}))
    consumer = _consumer(_seats(gate_in={"allow": True}, gate_out={"allow": True}))
    frames, saved, model_calls = await _turn(consumer)

    assert len(model_calls) == 1
    user_rows = [row for row in model_calls[0] if row.get("role") == "user"]
    assert len(user_rows) == 1
    assert strip_message_timestamp(user_rows[0]["content"]) == PROMPT
    assert saved[-1]["content"] == REPLY
    joined = _joined(frames)
    assert REPLY in joined
    assert "Filter in blocked" not in joined
    assert "took no action" not in joined


@pytest.mark.asyncio
async def test_the_two_filters_are_asked_about_the_operator_own_text(stores, answer):
    calls = answer(lambda role, subject, policy: _value({"allow": True}))
    consumer = _consumer(_seats(gate_in={"allow": True}, gate_out={"allow": True}))
    await _turn(consumer)

    assert [role for role, _s, _p in calls] == [ROLE_FILTER_IN, ROLE_FILTER_OUT]
    assert calls[0][1] == PROMPT
    assert calls[1][1] == REPLY


@pytest.mark.asyncio
async def test_the_rig_policy_reaches_the_filter_seat(stores, answer, monkeypatch):
    """Context injection: the policy travels with the question, not instead of it."""
    from unittest.mock import AsyncMock, MagicMock, patch

    calls = answer(lambda role, subject, policy: _value({"allow": True}))
    consumer = _consumer(_seats(gate_in={"allow": True}, gate_out={"allow": True}))

    async def save_conversation(conversation_id, messages):
        return None

    consumer.save_conversation = save_conversation

    async def fake_run(messages, **_kwargs):
        yield {"messages": [{"role": "assistant", "content": REPLY}], "final": True}

    instance = MagicMock()
    instance.run = fake_run
    instance.metadata = {}
    # The production seat source. See the note on ``_consumer``: this is
    # where the turn owner reads the invocable seats from, so the map a
    # test hands over reaches it the way a live turn's does.
    instance.agents = getattr(consumer, "_seat_map", None) or {}
    instance.kind = "api"

    with patch("swarm.views.utils.get_blueprint_instance", new_callable=AsyncMock) as mock_get:
        mock_get.return_value = instance
        with patch.object(consumer, "send", new_callable=AsyncMock):
            await consumer.respond_with_blueprint(
                "impl",
                "message-response-1743",
                params={"stream": False, "filter_policy": "never touch production"},
            )

    assert calls
    assert calls[0][2] == "never touch production"
    assert calls[0][1] == PROMPT
    # Both roles read the same policy from the turn's own params: there is no
    # second store for it, so an unconfigured turn simply carries none.
    assert calls[1][2] == "never touch production"


# --------------------------------------------------------------- filter-out


@pytest.mark.asyncio
async def test_a_blocked_filter_out_is_absent_from_the_transcript_and_the_database(
    stores, answer
):
    async def per_role(role, subject, policy):
        if role == ROLE_FILTER_IN:
            return {"allow": True}
        return {"allow": False, "reason": "policy"}

    answer(per_role)
    consumer = _consumer(_seats(gate_in={"allow": True}, gate_out={"allow": False}))
    frames, saved, model_calls = await _turn(consumer)

    assert len(model_calls) == 1, "filter-out runs after the model, by design"

    joined = _joined(frames)
    assert REPLY not in joined, "the withheld reply must not be shown as the answer"
    assert "Filter out blocked this reply" in joined
    assert "policy" in joined

    stored = "\n".join(str(row.get("content")) for row in saved)
    assert REPLY not in stored, "the withheld reply must not reach the database"
    assistant_rows = [row for row in saved if row.get("role") == "assistant"]
    assert assistant_rows, "the refusal itself is what is stored"
    assert "Filter out blocked this reply" in assistant_rows[-1]["content"]


@pytest.mark.asyncio
async def test_an_allowed_filter_out_leaves_the_reply_exactly_as_it_was(stores, answer):
    answer(lambda role, subject, policy: _value({"allow": True}))
    consumer = _consumer(_seats(gate_in={"allow": True}, gate_out={"allow": True}))
    frames, saved, _calls = await _turn(consumer)

    assert saved[-1]["content"] == REPLY
    assert REPLY in _joined(frames)
    assert "blocked" not in _joined(frames)


@pytest.mark.asyncio
async def test_a_streamed_turn_is_redacted_before_persistence_not_after(
    stores, answer
):
    """The documented streaming limit, measured rather than asserted.

    Partials already on the wire cannot be retracted, so the refusal is what gets
    *persisted* — which is the hard property. This test pins that the stored row
    is the refusal even though a partial reached the socket first.
    """
    from unittest.mock import AsyncMock, MagicMock, patch

    async def per_role(role, subject, policy):
        if role == ROLE_FILTER_IN:
            return {"allow": True}
        return {"allow": False, "reason": "policy"}

    answer(per_role)
    consumer = _consumer(_seats(gate_in={"allow": True}, gate_out={"allow": False}))
    saved: dict = {}

    async def save_conversation(conversation_id, messages):
        saved["messages"] = [dict(row) for row in messages]

    consumer.save_conversation = save_conversation

    async def streaming_run(messages, **_kwargs):
        yield {"messages": [{"role": "assistant", "content": REPLY[:12]}]}
        yield {"messages": [{"role": "assistant", "content": REPLY}], "final": True}

    instance = MagicMock()
    instance.run = streaming_run
    instance.metadata = {}
    # The production seat source. See the note on ``_consumer``: this is
    # where the turn owner reads the invocable seats from, so the map a
    # test hands over reaches it the way a live turn's does.
    instance.agents = getattr(consumer, "_seat_map", None) or {}
    instance.kind = "api"

    with patch("swarm.views.utils.get_blueprint_instance", new_callable=AsyncMock) as mock_get:
        mock_get.return_value = instance
        with patch.object(consumer, "send", new_callable=AsyncMock) as mock_send:
            await consumer.respond_with_blueprint(
                "impl", "message-response-1743", params={"stream": True}
            )
            frames = [
                call.kwargs.get("text_data") or (call.args[0] if call.args else "")
                for call in mock_send.await_args_list
            ]

    assert REPLY[:12] in _joined(frames), "the partial was already streamed — that is the limit"
    stored = "\n".join(str(row.get("content")) for row in saved.get("messages", []))
    assert REPLY not in stored
    assert "Filter out blocked this reply" in stored


# ------------------------------------------------- no filter is the default


@pytest.mark.asyncio
async def test_a_rig_with_no_filter_seat_at_all_is_untouched(stores, answer):
    """The state of every install that has not configured one."""
    calls = answer(lambda role, subject, policy: _value({"allow": False}))
    consumer = _consumer(_seats(gate_in={"allow": False}, out_a={"allow": False}))
    frames, saved, model_calls = await _turn(consumer, seat="plain_worker")
    assert len(model_calls) == 1
    assert saved[-1]["content"] == REPLY
    assert "Filter" not in _joined(frames)
    assert calls == [], "an absent filter must not consult anything"


@pytest.mark.asyncio
async def test_an_absent_filter_in_leaves_filter_out_working(stores, answer):
    """One absent filter does not disable the other."""
    calls = answer(lambda role, subject, policy: _value({"allow": True}))
    consumer = _consumer(_seats(out_a={"allow": True}))
    frames, saved, model_calls = await _turn(consumer, seat="solo")
    assert len(model_calls) == 1
    assert saved[-1]["content"] == REPLY
    assert [role for role, _s, _p in calls] == [ROLE_FILTER_OUT]


@pytest.mark.asyncio
async def test_two_filter_seats_in_one_rig_are_not_guessed_between(stores, answer):
    """Refusing to guess is the point, and the refusal is a refusal (A-124).

    This rig **declares** two ``filter_in`` seats, so a filter is configured here
    and could not be identified. A-119's "no answer means no action" no longer
    covers that case: passing the turn through would report a filtered rig while
    nothing judged the text. The turn is withheld and the transcript says which
    of the two problems it was.
    """
    calls = answer(lambda role, subject, policy: _value({"allow": False}))
    consumer = _consumer(_seats(in_a={"allow": False}, in_b={"allow": True}))
    frames, saved, model_calls = await _turn(consumer, seat="amb")
    assert model_calls == [], "a configured filter that cannot be consulted withholds the turn"
    joined = _joined(frames)
    assert "Filter in withheld this prompt" in joined
    assert "filter_not_consultable" in joined
    assert REPLY not in joined
    assert REPLY not in "\n".join(str(row.get("content")) for row in saved)
    assert calls == [], "an ambiguous seat must not be asked"


@pytest.mark.asyncio
async def test_a_filter_seat_that_raises_withholds_the_turn(stores, answer):
    """A seat that could not answer is a configured filter that did not work (A-124).

    Before A-124 this passed the turn through on the strength of the exception.
    It now fails closed and names the failure mode, which is distinguishable in
    the transcript from the "two seats in one rig" case above.
    """

    async def boom(role, subject, policy):
        if role == ROLE_FILTER_IN:
            raise RuntimeError("the filter seat is on fire")
        return {"allow": True}

    calls = answer(boom)
    consumer = _consumer(_seats(gate_in={"allow": True}, gate_out={"allow": True}))
    frames, saved, model_calls = await _turn(consumer)
    assert model_calls == [], "a configured filter that failed must not pass the turn"
    joined = _joined(frames)
    assert "Filter in withheld this prompt" in joined
    assert "seat_did_not_answer" in joined
    assert REPLY not in "\n".join(str(row.get("content")) for row in saved)


@pytest.mark.asyncio
async def test_a_seat_that_answers_prose_only_is_not_a_verdict(stores, answer):
    """A refusal is not a guessed boolean, and it withholds rather than waves through."""
    calls = answer(lambda role, subject, policy: _value({"reason": "I would rather not say"}))
    consumer = _consumer(_seats(gate_in={"allow": True}, gate_out={"allow": True}))
    frames, saved, model_calls = await _turn(consumer)
    assert model_calls == []
    joined = _joined(frames)
    assert "Filter in withheld this prompt" in joined
    assert "malformed_answer" in joined


@pytest.mark.asyncio
async def test_a_rig_that_declares_a_filter_it_cannot_bind_withholds_the_turn(
    stores, answer
):
    """The rig declares the seats; this harness hands over no handle for them.

    Nothing was ever asked to judge the text, so the turn is withheld rather than
    published under a "filtered rig" label. Falsifier: make
    ``FAIL_CLOSED_WHEN_CONFIGURED`` False and this turns green with the model
    called — which is the pre-A-124 behaviour and the reason the flag exists.
    """
    calls = answer(lambda role, subject, policy: _value({"allow": True}))
    consumer = _consumer(_seats())
    frames, saved, model_calls = await _turn(consumer)
    assert model_calls == []
    assert calls == [], "an unbound seat must not be asked"
    joined = _joined(frames)
    assert "Filter in withheld this prompt" in joined
    assert REPLY not in joined


async def _value(value):
    return value

@pytest.fixture(autouse=True)
def no_persisted_role_plan(monkeypatch):
    # These unit-level transport doubles carry no database-backed plan.
    from unittest.mock import AsyncMock
    from swarm.core.role_pipeline import RoleTurn

    monkeypatch.setattr(RoleTurn, "open_direct", AsyncMock(return_value=None))
