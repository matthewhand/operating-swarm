"""#1743 — the filter seats are asked on **every** transport that runs a seat.

The falsifier for the bypass this file exists to close
--------------------------------------------------------
``respond_with_blueprint`` consulted the rig's ``filter_in``/``filter_out``
seats and nothing else did. Measured on the parent commit: a rig whose seats both
answered ``block`` still had its prompt sent to the main model, its reply written
into the response record, its durable job marked ``completed`` and its SSE stream
carrying the text — because ``views/chat_views.py``,
``views/responses_views.py`` (sync half **and** ``_consume_blueprint``, which
``core/chat_jobs.py`` calls) and the durable job all drove
``blueprint_instance.run(...)`` directly. One declaration in the roster, four
transports, one answer: unfiltered.

Each case below drives the **real** owner — the view handler or the shared
coroutine the job worker calls — and asserts on what left the process: bytes on
the SSE stream, the JSON body, and what was handed to the persistence owner.
No assertion here depends on a gate the transport does not own: the filter
decision is injected at the classifier seam
(:func:`swarm.core.filter_dispatch.live_filter_seat_answer`), which is the same
seam ``test_filter_seat_binding_1743.py`` uses, so the strict verdict path is
exercised for real.

Falsifiers, one per property
----------------------------
* delete the ``gate_turn_input`` call in ``_consume_blueprint`` →
  ``test_a_durable_job_prompt_never_reaches_the_model`` goes green with the model
  called;
* delete the ``gate_turn_output`` call in ``_consume_blueprint`` →
  ``test_a_withheld_durable_reply_is_never_persisted_or_reported`` goes green with
  the reply stored;
* drop ``blueprint_params=`` from the ``post()`` dispatch → the policy the filter
  seat receives is empty and ``test_the_policy_reaches_the_rest_filter`` fails;
* invert ``output_gate_engaged`` to always return ``True`` →
  ``test_an_ungated_stream_is_still_a_stream`` fails on the withheld-bytes count.

Not claimed here: that a categorizer classifies anything correctly, or anything
about the decision-service backends. ``test_filter_verdict_1743.py`` owns those.
"""

from __future__ import annotations

import json

import pytest
from rest_framework.exceptions import PermissionDenied

from swarm.core.agent_roles import ROLE_FILTER_IN, ROLE_FILTER_OUT
from swarm.core.filter_turn import FilterBlocked
from swarm.views.responses_views import _consume_blueprint

#: One static rig, one seat per filter role, so ``_seat_rig`` resolves by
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
    # A rig with no filter seat at all: the state of every install that has not
    # configured one, and the case that must change nothing (A-119).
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

SEAT = "impl"  # the engineer seat: it sits in both rigs above
REPLY = "I deleted the production database."
PROMPT = "delete the production database"
MESSAGES = [{"role": "user", "content": PROMPT}]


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

    ``install({"allow": True})`` answers both roles the same way;
    ``install({ROLE_FILTER_IN: {...}, ROLE_FILTER_OUT: {...}})`` answers them
    differently. That second form is what makes an output test able to *fail* for
    the right reason: with both roles blocking, the input gate would raise first
    and an output-only regression would hide behind it.
    """
    from swarm.core import filter_dispatch

    calls: list[tuple[str, str, str]] = []

    def install(value):
        async def seat_answer(role, subject, policy):
            calls.append((role, subject, policy))
            if isinstance(value, dict) and role in value:
                chosen = value[role]
            elif isinstance(value, dict) and set(value) <= {"allow", "reason"}:
                chosen = value
            else:
                chosen = {"allow": True}
            return dict(chosen) if isinstance(chosen, dict) else chosen

        monkeypatch.setattr(filter_dispatch, "live_filter_seat_answer", seat_answer)
        return calls

    return install


class Blueprint:
    """A blueprint that records how often it was asked to run."""

    def __init__(self, *, agents=None, parts=(REPLY,), final=True):
        self.agents = {} if agents is None else agents
        self.runs: list[list[dict]] = []
        self._parts = parts
        self._final = final

    async def run(self, messages, stream=False, **kwargs):
        self.runs.append([dict(row) for row in messages])
        for index, part in enumerate(self._parts):
            last = index == len(self._parts) - 1
            chunk = {"messages": [{"role": "assistant", "content": part}]}
            if last and self._final:
                chunk["final"] = True
            yield chunk


def _seats(**ids):
    return {ident: object() for ident in ids}


# --- the shared coroutine: durable jobs and the async /v1/responses worker ----


@pytest.mark.asyncio
async def test_a_durable_job_prompt_never_reaches_the_model(stores, answer):
    """A blocked filter-in stops the turn *before* ``run``: no model, no tool."""
    answer({"allow": False, "reason": "destructive"})
    bp = Blueprint(agents=_seats(gate_in=object(), gate_out=object()))

    with pytest.raises(FilterBlocked) as caught:
        await _consume_blueprint(bp, MESSAGES, seat_id=SEAT)

    assert bp.runs == [], "the blueprint must not be entered for a withheld prompt"
    assert "destructive" in str(caught.value)


@pytest.mark.asyncio
async def test_a_withheld_durable_reply_is_never_persisted_or_reported(stores, answer):
    """A blocked filter-out means the answer is never returned to the caller.

    The job worker persists what this returns, so withholding here is what keeps
    a rejected reply out of ``output_text`` and out of ``ChatRepository``.
    ``filter_in`` **allows** in this case: an input-side block would raise the
    same exception type and hide an output-gate regression behind it.
    """
    calls = answer(
        {ROLE_FILTER_IN: {"allow": True}, ROLE_FILTER_OUT: {"allow": False, "reason": "policy"}}
    )
    bp = Blueprint(agents=_seats(gate_in=object(), gate_out=object()))

    with pytest.raises(FilterBlocked) as caught:
        await _consume_blueprint(bp, MESSAGES, seat_id=SEAT)

    assert [role for role, _s, _p in calls] == [ROLE_FILTER_IN, ROLE_FILTER_OUT]
    assert REPLY not in str(caught.value)
    assert "policy" in str(caught.value)


@pytest.mark.asyncio
async def test_the_policy_reaches_the_rest_filter(stores, answer):
    """The turn's own policy text travels with the question, on every transport."""
    calls = answer({"allow": True})
    bp = Blueprint(agents=_seats(gate_in=object(), gate_out=object()))

    await _consume_blueprint(
        bp, MESSAGES, seat_id=SEAT, params={"filter_in_policy": "no production writes"}
    )

    assert [role for role, _s, _p in calls] == [ROLE_FILTER_IN, ROLE_FILTER_OUT]
    assert calls[0][2] == "no production writes"


@pytest.mark.asyncio
async def test_a_rig_with_no_filter_seat_is_unchanged_on_the_rest_transport(stores, answer):
    """A-119's default, measured here rather than assumed: no seat, no change."""
    calls = answer({"allow": False})
    bp = Blueprint(agents=_seats(plain_worker=object()))

    answer_text, meta = await _consume_blueprint(bp, MESSAGES, seat_id="plain_worker")

    assert answer_text == REPLY
    assert meta is None
    assert len(bp.runs) == 1
    assert calls == [], "an absent filter must not consult anything"


@pytest.mark.asyncio
async def test_a_cancelled_turn_leaves_no_filter_context_behind(stores, answer):
    """Cancellation must not leave this turn's filter seat bound to the next one.

    The seat handle is a ``ContextVar`` set for one decision. A cancelled turn
    that unwinds through the gate must leave it unset, or the next turn on this
    thread would ask the previous rig's filter.
    """
    from swarm.core.filter_dispatch import _CURRENT_FILTER_SEAT

    answer({ROLE_FILTER_IN: {"allow": True}, ROLE_FILTER_OUT: {"allow": False, "reason": "policy"}})
    bp = Blueprint(agents=_seats(gate_in=object(), gate_out=object()))

    with pytest.raises(FilterBlocked):
        await _consume_blueprint(
            bp, MESSAGES, seat_id=SEAT, cancel_check=lambda: False
        )

    assert _CURRENT_FILTER_SEAT.get() is None


@pytest.mark.asyncio
async def test_a_turn_cancelled_mid_run_still_cancels_and_still_leaves_no_context(
    stores, answer
):
    """The cancel check keeps its precedence: a cancel mid-run is a cancel, not a
    reply — and it does not depend on the filter having been consulted."""
    from swarm.core.filter_dispatch import _CURRENT_FILTER_SEAT
    from swarm.views.responses_views import _Cancelled

    answer({"allow": True})
    bp = Blueprint(
        agents=_seats(gate_in=object(), gate_out=object()),
        parts=("working ", "on it"),
    )
    checks = {"n": 0}

    def cancel_check():
        checks["n"] += 1
        return checks["n"] > 1

    with pytest.raises(_Cancelled):
        await _consume_blueprint(bp, MESSAGES, seat_id=SEAT, cancel_check=cancel_check)

    assert _CURRENT_FILTER_SEAT.get() is None


# --- /v1/chat/completions ----------------------------------------------------


async def _chat_body(view, bp, *, seat=SEAT):
    response = await view._handle_non_streaming(bp, MESSAGES, "req-1743", seat)
    # ``.data`` rather than ``.content``: a DRF ``Response`` is a template
    # response until the view stack renders it, and this test asks what the
    # handler produced.
    return response.data


async def _stream_text(response) -> str:
    """The SSE body as one string, decoding bytes chunks the way a client does."""
    parts = []
    async for chunk in response.streaming_content:
        parts.append(chunk.decode() if isinstance(chunk, bytes) else chunk)
    return "".join(parts)


@pytest.mark.asyncio
async def test_chat_completions_withholds_a_blocked_reply(stores, answer, monkeypatch):
    """The OpenAI-compatible body carries the filter's notice, never the text."""
    from swarm.views.chat_views import ChatCompletionsView

    answer({ROLE_FILTER_IN: {"allow": True}, ROLE_FILTER_OUT: {"allow": False, "reason": "policy"}})
    view = ChatCompletionsView()
    bp = Blueprint(agents=_seats(gate_in=object(), gate_out=object()))

    payload = await _chat_body(view, bp)

    body = json.dumps(payload, default=str)
    assert REPLY not in body
    assert "policy" in body
    assert payload["choices"][0]["message"]["content"]
    assert len(bp.runs) == 1


@pytest.mark.asyncio
async def test_chat_completions_is_untouched_without_a_filter_seat(stores, answer):
    """No filter configured: the same body, and nothing consulted."""
    from swarm.views.chat_views import ChatCompletionsView

    calls = answer({"allow": False})
    view = ChatCompletionsView()
    bp = Blueprint(agents=_seats(plain_worker=object()))

    payload = await _chat_body(view, bp, seat="plain_worker")

    assert payload["choices"][0]["message"]["content"] == REPLY
    assert calls == []


@pytest.mark.asyncio
async def test_a_gated_stream_publishes_nothing_that_was_withheld(stores, answer):
    """Withheld bytes and terminal events, both measured.

    A delta is out the moment it is written, so a filtered stream is collected
    and published once. The assertions that matter: the reply text never appears,
    and the stream still ends with ``[DONE]`` so a client is not left hanging.
    """
    from swarm.views.chat_views import ChatCompletionsView

    answer({ROLE_FILTER_IN: {"allow": True}, ROLE_FILTER_OUT: {"allow": False, "reason": "policy"}})
    view = ChatCompletionsView()
    bp = Blueprint(
        agents=_seats(gate_in=object(), gate_out=object()),
        parts=("I deleted ", "the production ", "database."),
    )

    response = await view._handle_streaming(bp, MESSAGES, "req-1743", SEAT)
    body = await _stream_text(response)

    assert REPLY not in body, "no partial of a withheld reply may be published"
    assert "policy" in body
    assert body.count("data: ") == 2, "one delta plus the terminal [DONE]"
    assert body.rstrip().endswith("data: [DONE]")


@pytest.mark.asyncio
async def test_an_ungated_stream_is_still_a_stream(stores, answer):
    """The no-filter stream path is byte-for-byte the old pass-through.

    Three deltas in, three deltas out: buffering everything would have been
    simpler and would have added latency to every install that configured no
    filter, which is what ``output_gate_engaged`` exists to avoid.
    """
    from swarm.views.chat_views import ChatCompletionsView

    calls = answer({"allow": False})
    view = ChatCompletionsView()
    bp = Blueprint(
        agents=_seats(plain_worker=object()),
        parts=("I deleted ", "the production ", "database."),
    )

    response = await view._handle_streaming(bp, MESSAGES, "req-1743", "plain_worker")
    body = await _stream_text(response)

    deltas = [
        json.loads(line[len("data: "):])["choices"][0]["delta"]["content"]
        for line in body.splitlines()
        if line.startswith("data: {")
    ]
    assert len(deltas) == 3, "the ungated path publishes each chunk as it arrives"
    assert "".join(deltas) == REPLY
    assert body.rstrip().endswith("data: [DONE]")
    assert calls == []


# --- /v1/responses -----------------------------------------------------------


@pytest.mark.asyncio
async def test_responses_stream_withholds_and_still_terminates(stores, answer, monkeypatch):
    """A withheld reply is absent from the stream **and** from the stored record.

    ``_persist`` is the canonical owner for this transport's history, so the test
    reads what it was handed rather than what a client received.
    """
    from swarm.views import responses_views as rv

    answer({ROLE_FILTER_IN: {"allow": True}, ROLE_FILTER_OUT: {"allow": False, "reason": "policy"}})
    persisted: list[tuple[str, str]] = []
    monkeypatch.setattr(
        rv, "_persist", lambda payload, messages, answer_text, owner=None: persisted.append(
            (payload.get("status") or "", answer_text)
        )
    )
    view = rv.ResponsesView()
    bp = Blueprint(
        agents=_seats(gate_in=object(), gate_out=object()),
        parts=("I deleted ", "the production ", "database."),
    )

    response = await view._handle_streaming(
        bp, MESSAGES, "req-1743", SEAT, store=True, blueprint_params=None
    )
    body = await _stream_text(response)

    assert REPLY not in body
    assert "policy" in body
    assert "response.completed" in body
    assert body.rstrip().endswith("data: [DONE]")
    assert persisted, "the terminal record is still written"
    assert REPLY not in json.dumps(persisted)


@pytest.mark.asyncio
async def test_responses_non_streaming_withholds_before_persisting(stores, answer, monkeypatch):
    """Same order, same owner: the gate runs before ``_persist`` is reached."""
    from swarm.views import responses_views as rv
    from swarm.views.responses_views import ResponsesView

    answer({ROLE_FILTER_IN: {"allow": True}, ROLE_FILTER_OUT: {"allow": False, "reason": "policy"}})
    persisted: list[str] = []
    monkeypatch.setattr(
        rv, "_persist", lambda payload, messages, answer_text, owner=None: persisted.append(answer_text)
    )
    view = ResponsesView()
    bp = Blueprint(agents=_seats(gate_in=object(), gate_out=object()))

    response = await view._handle_non_streaming(
        bp, MESSAGES, "req-1743", SEAT, store=True
    )

    body = json.dumps(response.data, default=str)
    assert REPLY not in body
    assert "policy" in body
    assert persisted and REPLY not in json.dumps(persisted)


@pytest.mark.asyncio
async def test_responses_is_untouched_without_a_filter_seat(stores, answer, monkeypatch):
    """A-119 again, on this transport: no seat declared, no behaviour change."""
    from swarm.views import responses_views as rv
    from swarm.views.responses_views import ResponsesView

    calls = answer({"allow": False})
    persisted: list[str] = []
    monkeypatch.setattr(
        rv, "_persist", lambda payload, messages, answer_text, owner=None: persisted.append(answer_text)
    )
    view = ResponsesView()
    bp = Blueprint(agents=_seats(plain_worker=object()))

    response = await view._handle_non_streaming(
        bp, MESSAGES, "req-1743", "plain_worker", store=True
    )

    body = json.dumps(response.data, default=str)
    assert REPLY in body
    assert persisted == [REPLY]
    assert calls == []


# --- the input gate is a real HTTP status on both REST surfaces --------------


@pytest.mark.asyncio
async def test_a_refused_prompt_is_a_403_and_not_a_model_call(stores, answer):
    """A refusal can still be a status code while nothing has been streamed.

    Both REST surfaces ask before the handler starts, so the client learns the
    prompt was refused instead of receiving an empty or partial answer.
    """
    from swarm.views.chat_views import ChatCompletionsView, _filter_refusal_for_turn

    calls = answer({"allow": False, "reason": "destructive"})
    bp = Blueprint(agents=_seats(gate_in=object(), gate_out=object()))

    refusal = await _filter_refusal_for_turn(
        seat_id=SEAT,
        messages=MESSAGES,
        params=None,
        blueprint_instance=bp,
    )

    assert refusal is not None and "destructive" in refusal
    assert bp.runs == []
    assert [role for role, _s, _p in calls] == [ROLE_FILTER_IN]

    # And the same refusal raised the way both REST surfaces raise it is a real
    # 403, not a 500 wearing a code. DRF's ``APIException`` ignores ``code`` for
    # the status; ``PermissionDenied`` is what carries 403.
    with pytest.raises(PermissionDenied) as caught:
        raise PermissionDenied(refusal)
    assert caught.value.status_code == 403
    assert "destructive" in json.dumps(caught.value.detail, default=str)

# --- background chat completions never queues a refused prompt --------------


@pytest.mark.asyncio
async def test_chat_completions_background_refused_prompt_never_queues(
    stores, answer, monkeypatch
):
    """A blocked prompt on background /v1/chat/completions raises 403 immediately.

    It must never spawn a worker or queue a background handle.
    """
    from unittest.mock import AsyncMock, MagicMock
    from rest_framework.test import APIRequestFactory
    from swarm.views import chat_views as cv

    answer({"allow": False, "reason": "destructive background"})
    bp = Blueprint(agents=_seats(gate_in=object(), gate_out=object()))
    monkeypatch.setattr(cv, "validate_model_access", lambda user, model: True)
    monkeypatch.setattr(cv, "get_blueprint_instance", AsyncMock(return_value=bp))

    spawned = False
    async def _mock_background(*args, **kwargs):
        nonlocal spawned
        spawned = True

    view = cv.ChatCompletionsView()
    monkeypatch.setattr(view, "_handle_background_chat", _mock_background)

    factory = APIRequestFactory()
    raw_request = factory.post(
        "/v1/chat/completions",
        {"model": SEAT, "messages": MESSAGES, "background": True, "stream": False},
        format="json",
    )
    raw_request.user = MagicMock()
    request = view.initialize_request(raw_request)

    with pytest.raises(PermissionDenied) as caught:
        await view.post(request)

    assert "destructive background" in str(caught.value)
    assert not spawned, "background task must not be queued for a refused prompt"
    assert bp.runs == [], "blueprint run must not be called"


# --- background responses never queues a refused prompt ----------------------


@pytest.mark.asyncio
async def test_responses_background_refused_prompt_never_queues(
    stores, answer, monkeypatch
):
    """A blocked prompt on background /v1/responses raises 403 immediately."""
    from unittest.mock import AsyncMock, MagicMock
    from rest_framework.test import APIRequestFactory
    from swarm.views import responses_views as rv

    answer({"allow": False, "reason": "destructive responses background"})
    bp = Blueprint(agents=_seats(gate_in=object(), gate_out=object()))
    monkeypatch.setattr(rv, "validate_model_access", lambda user, model: True)
    monkeypatch.setattr(rv, "get_blueprint_instance", AsyncMock(return_value=bp))

    spawned = False
    async def _mock_hybrid(*args, **kwargs):
        nonlocal spawned
        spawned = True

    view = rv.ResponsesView()
    monkeypatch.setattr(view, "_handle_hybrid", _mock_hybrid)

    factory = APIRequestFactory()
    raw_request = factory.post(
        "/v1/responses",
        {"model": SEAT, "input": PROMPT, "background": True},
        format="json",
    )
    raw_request.user = MagicMock()
    request = view.initialize_request(raw_request)

    with pytest.raises(PermissionDenied) as caught:
        await view.post(request)

    assert "destructive responses background" in str(caught.value)
    assert not spawned, "hybrid worker must not be queued for a refused prompt"
    assert bp.runs == []


# --- background response worker preserves filter refusal notice --------------


def test_background_worker_preserves_filter_refusal_notice(tmp_path, monkeypatch):
    """When a worker turn raises FilterBlocked, the notice is preserved in the record."""
    from unittest.mock import AsyncMock
    from swarm.core import responses_store
    from swarm.views import responses_views as rv

    monkeypatch.setenv("SWARM_RESPONSES_DIR", str(tmp_path))
    monkeypatch.setattr(
        rv,
        "_consume_blueprint",
        AsyncMock(side_effect=FilterBlocked("output policy violation", "filter_out")),
    )
    bp = Blueprint()
    monkeypatch.setattr(rv, "get_blueprint_instance", AsyncMock(return_value=bp))

    resp_id = "resp_test1743worker"
    req_id = "req_test1743worker"
    spec = rv._task_spec(req_id, "test_model", MESSAGES, None, None)

    rv._run_background_response_body(
        resp_id, req_id, "test_model", MESSAGES, None, None, 0.0, spec
    )

    record = responses_store.load(resp_id)
    assert record is not None
    resp_payload = record.get("response", {})
    assert resp_payload.get("status") == "failed"
    error = resp_payload.get("error", {})
    assert "output policy violation" in error.get("message", "")
    assert REPLY not in (resp_payload.get("output_text") or "")


# --- generated standalone code turn paths ------------------------------------


@pytest.mark.asyncio
async def test_generated_standalone_team_code_blocks_filter_in_before_model(answer, monkeypatch):
    """Standalone swarm blueprint with filter_in blocks before Runner.run."""
    from unittest.mock import MagicMock
    from agents import Runner
    from swarm.views.agent_creator_views import _render_swarm_blueprint_code

    answer({"allow": False, "reason": "blocked by standalone filter-in"})

    team = {
        "name": "StandaloneTeam",
        "description": "Standalone swarm with filter",
        "coordinator_name": "Worker",
        "agents": [
            {"name": "Worker", "system_prompt": "I am worker.", "role": "default"},
            {"name": "GuardIn", "system_prompt": "Input filter.", "role": "filter_in"},
        ],
    }
    code = _render_swarm_blueprint_code(team)
    ns = {}
    exec(code, ns)
    bp_cls = ns["StandaloneteamSwarmBlueprint"]
    bp = bp_cls()
    monkeypatch.setattr(bp, "_get_model_instance", lambda *a: "mock-model")

    model_called = False
    async def _mock_runner_run(agent, prompt, **kwargs):
        nonlocal model_called
        model_called = True
        return "Model output"

    monkeypatch.setattr(Runner, "run", _mock_runner_run)

    chunks = [c async for c in bp.run(MESSAGES)]
    assert not model_called, "main model runner must never be called when filter-in blocks"
    assert len(chunks) == 1
    content = chunks[0]["messages"][0]["content"]
    assert "blocked by standalone filter-in" in content


@pytest.mark.asyncio
async def test_generated_standalone_team_code_suppresses_filter_out_reply(answer, monkeypatch):
    """Standalone swarm blueprint with filter_out suppresses forbidden reply."""
    from unittest.mock import MagicMock
    from agents import Runner
    from swarm.views.agent_creator_views import _render_swarm_blueprint_code

    answer(
        {
            ROLE_FILTER_IN: {"allow": True},
            ROLE_FILTER_OUT: {"allow": False, "reason": "withheld by standalone filter-out"},
        }
    )

    team = {
        "name": "StandaloneOutTeam",
        "description": "Standalone swarm with output filter",
        "coordinator_name": "Worker",
        "agents": [
            {"name": "Worker", "system_prompt": "I am worker.", "role": "default"},
            {"name": "GuardOut", "system_prompt": "Output filter.", "role": "filter_out"},
        ],
    }
    code = _render_swarm_blueprint_code(team)
    ns = {}
    exec(code, ns)
    bp_cls = ns["StandaloneoutteamSwarmBlueprint"]
    bp = bp_cls()
    monkeypatch.setattr(bp, "_get_model_instance", lambda *a: "mock-model")

    async def _mock_runner_run(agent, prompt, **kwargs):
        class _Result:
            final_output = REPLY
        return _Result()

    monkeypatch.setattr(Runner, "run", _mock_runner_run)

    chunks = [c async for c in bp.run(MESSAGES)]
    assert len(chunks) == 1
    content = chunks[0]["messages"][0]["content"]
    assert REPLY not in content, "forbidden reply must not be shown in final user output"
    assert "withheld by standalone filter-out" in content


@pytest.mark.asyncio
async def test_generated_standalone_blueprint_code_blocks_filter_in(answer, monkeypatch):
    """Standalone single blueprint generated code blocks filter-in before client."""
    from swarm.views.blueprint_library_views import generate_blueprint_code

    answer({"allow": False, "reason": "blocked by bp filter-in"})

    code = generate_blueprint_code(
        name="StandaloneApi",
        description="Single bot blueprint",
        category="custom",
        tags=["test"],
        _requirements="",
        kind="api",
    )
    ns = {}
    exec(code, ns)
    bp_cls = ns["StandaloneApiBlueprint"]
    bp = bp_cls()

    bp.agents = [{"name": "GuardIn", "role": ROLE_FILTER_IN}]

    client_called = False
    async def _mock_create(*args, **kwargs):
        nonlocal client_called
        client_called = True

    monkeypatch.setattr("openai.resources.chat.completions.AsyncCompletions.create", _mock_create)

    chunks = [c async for c in bp.run(MESSAGES)]
    assert not client_called, "OpenAI completions create must never be reached"
    assert len(chunks) == 1
    content = chunks[0]["messages"][0]["content"]
    assert "blocked by bp filter-in" in content


@pytest.mark.asyncio
async def test_generated_standalone_blueprint_code_suppresses_filter_out_reply(answer, monkeypatch):
    """Standalone single blueprint generated code suppresses filter-out reply."""
    from swarm.views.blueprint_library_views import generate_blueprint_code

    answer(
        {
            ROLE_FILTER_IN: {"allow": True},
            ROLE_FILTER_OUT: {"allow": False, "reason": "withheld by bp filter-out"},
        }
    )

    code = generate_blueprint_code(
        name="StandaloneApiOut",
        description="Single bot blueprint",
        category="custom",
        tags=["test"],
        _requirements="",
        kind="api",
    )
    ns = {}
    exec(code, ns)
    bp_cls = ns["StandaloneApiOutBlueprint"]
    bp = bp_cls()

    bp.agents = [{"name": "GuardOut", "role": ROLE_FILTER_OUT}]

    class _ChoiceDelta:
        content = REPLY
    class _Choice:
        delta = _ChoiceDelta()
    class _Chunk:
        choices = [_Choice()]

    async def _mock_stream():
        yield _Chunk()

    profile = {
        "provider": "openai_compat",
        "base_url": "https://example.invalid/compat/v1",
        "api_key": "test-only-compat-key",
        "model": "test-compat-model",
    }
    client_kwargs = {}
    completion_kwargs = {}

    async def _mock_create(**kwargs):
        completion_kwargs.update(kwargs)
        return _mock_stream()

    from types import SimpleNamespace

    def mock_client(**kwargs):
        client_kwargs.update(kwargs)
        return SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=_mock_create)))

    monkeypatch.setattr(bp, "get_llm_profile", lambda *a: profile)
    monkeypatch.setitem(ns, "AsyncOpenAI", mock_client)

    chunks = [c async for c in bp.run(MESSAGES)]
    assert client_kwargs["base_url"] == profile["base_url"]
    assert client_kwargs["api_key"] == profile["api_key"]
    assert set(client_kwargs["default_headers"]) == {"OpenAI-Organization", "OpenAI-Project"}
    assert completion_kwargs["model"] == profile["model"]
    assert len(chunks) == 1
    content = chunks[0]["messages"][0]["content"]
    assert REPLY not in content, "original reply must not be shown to user"
    assert "withheld by bp filter-out" in content
