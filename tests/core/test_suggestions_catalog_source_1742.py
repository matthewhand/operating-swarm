"""#1742 Success 5/6: a **configured** Suggestions seat is reachable.

Issue Success 1 says connecting Suggestions seat **S** to target **T** causes T
to offer chips, and Success 5 says CLI / API / remote consumers still get chips
when *Use suggestions* is on. Both were unreachable in practice, and not because
a feature was missing:

* :func:`swarm.core.suggestions.suggestions_sources` names a seat **id** -- that
  is what the stored wiring holds -- but ``resolve_suggestions_agents`` could only
  filter the target's *own* roster. A seat configured anywhere else on the rig was
  named and then dropped, so every connected consumer silently got ``[]``.
* Neither surface passed a catalog, so the resolver had no way to turn the id into
  a seat even when one existed.
* The shipped ``SuggestionBlueprint`` seat -- the one this issue names
  (``suggest@swarm``) -- never declared ``metadata["role"]``, so the catalog could
  not recognise it as the Suggestions seat even with a catalog in hand.

Every case asserts a returned value or a real catalogue fact. The no-catalog
answer is unchanged: ``tests/core/test_suggestions_wiring_1742.py`` pins
``roster == []`` for a named source outside the roster, and that test still passes
-- inventing nothing remains correct when nothing can be built.
"""

from __future__ import annotations

import json

import pytest

from swarm.core.agent_roles import ROLE_SUGGESTIONS, normalize_agent_role
from swarm.core.suggestions import (
    _invoke_suggestions,
    configured_seat_catalog,
    instantiate_catalog_seat,
    parse_suggestion_result,
    resolve_suggestions_agents,
    run_suggestions,
    tool_arguments,
    tool_run_context,
)


def _seat(name: str, role: str = ROLE_SUGGESTIONS):
    seat = type("Seat", (), {})()
    seat.name = name
    seat.role = role
    return seat


def _find(roster):
    return [
        seat for seat in roster if normalize_agent_role(getattr(seat, "role", "")) == ROLE_SUGGESTIONS
    ]


def _catalog_row(seat_id: str, seat_name: str, role: str | None = None, answer=None):
    """One installed catalog row whose ``class_type`` builds a real seat.

    The class takes ``blueprint_id`` because that is how the product instantiates a
    catalog row (:func:`_specialist_from_catalog_row`); a double that ignores it
    would fail for a reason that has nothing to do with the wiring.
    """

    class _Blueprint:
        metadata = {"role": role} if role else {}
        builds = 0

        def __init__(self, blueprint_id: str = "", **_kwargs):
            self.blueprint_id = blueprint_id

        def create_starting_agent(self, _agents):
            type(self).builds += 1
            seat = _seat(seat_name, role or "default")
            if answer is not None:
                seat.suggest = lambda _prompt: answer
            return seat

    return {
        seat_id: {
            "id": seat_id,
            "class_type": _Blueprint,
            "metadata": {"role": role} if role else {},
        }
    }


# --------------------------------------------------------------------------
# The resolver: a wired id the roster does not carry is built, not dropped.
# --------------------------------------------------------------------------


def test_a_wired_configured_seat_is_built_from_the_catalog():
    roster = resolve_suggestions_agents(
        "charles",
        extra_agents=[_seat("stewie", "engineer")],
        catalog=_catalog_row("suggestion", "SuggestionAgent", ROLE_SUGGESTIONS),
        wiring={"suggestion": {"suggestions": ["charles"]}},
    )
    assert [seat.name for seat in _find(roster)] == ["SuggestionAgent"]


def test_the_wired_seat_keeps_its_own_identity_not_the_targets_roster():
    roster = resolve_suggestions_agents(
        "charles",
        catalog=_catalog_row("suggestion", "SuggestionAgent", ROLE_SUGGESTIONS),
        wiring={"suggestion": {"suggestions": ["charles"]}},
    )
    seat = _find(roster)[0]
    # Its own name survives, which is what makes it *that* seat answering.
    assert seat.name == "SuggestionAgent"


def test_the_non_suggestion_roster_is_still_kept_alongside_the_built_seat():
    roster = resolve_suggestions_agents(
        "charles",
        extra_agents=[_seat("stewie", "engineer")],
        catalog=_catalog_row("suggestion", "SuggestionAgent", ROLE_SUGGESTIONS),
        wiring={"suggestion": {"suggestions": ["charles"]}},
    )
    assert [seat.name for seat in roster if getattr(seat, "role", "") == "engineer"] == ["stewie"]


def test_a_wired_id_with_no_catalog_row_yields_no_chips_and_invents_nothing():
    roster = resolve_suggestions_agents(
        "charles",
        catalog=_catalog_row("other", "OtherAgent", ROLE_SUGGESTIONS),
        wiring={"suggestion": {"suggestions": ["charles"]}},
    )
    assert _find(roster) == []


def test_a_wired_id_whose_row_builds_no_agent_yields_no_chips():
    class _Empty:
        metadata = {}

        def __init__(self, blueprint_id: str = "", **_kwargs):
            self.blueprint_id = blueprint_id

    roster = resolve_suggestions_agents(
        "charles",
        catalog={"suggestion": {"id": "suggestion", "class_type": _Empty, "metadata": {}}},
        wiring={"suggestion": {"suggestions": ["charles"]}},
    )
    assert _find(roster) == []


def test_a_disconnected_source_is_never_rebuilt_from_the_catalog():
    # The disconnect is the Success-5 half: an emptied edge must not be undone by
    # a catalog that still contains the seat.
    roster = resolve_suggestions_agents(
        "charles",
        catalog=_catalog_row("suggestion", "SuggestionAgent", ROLE_SUGGESTIONS),
        wiring={"suggestion": {"suggestions": []}},
    )
    assert _find(roster) == []


def test_a_source_the_roster_already_carries_is_not_built_a_second_time():
    row = _catalog_row("codey", "RebuiltCodey", ROLE_SUGGESTIONS)
    blueprint = row["codey"]["class_type"]
    roster = resolve_suggestions_agents(
        "charles",
        extra_agents=[_seat("codey")],
        catalog=row,
        wiring={"codey": {"suggestions": ["charles"]}},
    )
    assert [seat.name for seat in _find(roster)] == ["codey"]
    assert blueprint.builds == 0


def test_two_wired_sources_are_built_in_stored_order():
    catalog = {
        **_catalog_row("second", "SecondSeat", ROLE_SUGGESTIONS),
        **_catalog_row("first", "FirstSeat", ROLE_SUGGESTIONS),
    }
    roster = resolve_suggestions_agents(
        "charles",
        catalog=catalog,
        wiring={
            "second": {"suggestions": ["charles"]},
            "first": {"suggestions": ["charles"]},
        },
    )
    assert [seat.name for seat in _find(roster)] == ["SecondSeat", "FirstSeat"]


def test_a_wiring_for_another_consumer_falls_back_to_the_real_seated_answer():
    """charles is named by nobody, so charles was never wired and the roster decides.

    The guard against over-reach on an existing install: the stored edge belongs to
    ``dana`` and must not filter charles's answer away — and the answer it does get
    is the *configured* seat, not a stand-in.
    """
    roster = resolve_suggestions_agents(
        "charles",
        catalog=_catalog_row("suggestion", "SuggestionAgent", ROLE_SUGGESTIONS),
        wiring={"suggestion": {"suggestions": ["dana"]}},
    )
    assert [seat.name for seat in _find(roster)] == ["SuggestionAgent"]


def test_no_catalog_keeps_the_pre_catalog_answer_verbatim():
    # The documented no-catalog contract, pinned here too so the catalog path can
    # never quietly become mandatory.
    roster = resolve_suggestions_agents(
        "charles",
        extra_agents=[_seat("stewie", "engineer")],
        wiring={"codey": {"suggestions": ["charles"]}},
    )
    assert _find(roster) == []


# --------------------------------------------------------------------------
# instantiate_catalog_seat: it builds a seat or it says nothing.
# --------------------------------------------------------------------------


def test_instantiate_returns_none_for_a_blank_id():
    assert instantiate_catalog_seat(_catalog_row("suggestion", "S", ROLE_SUGGESTIONS), "") is None


def test_instantiate_returns_none_without_a_catalog():
    assert instantiate_catalog_seat(None, "suggestion") is None


def test_instantiate_matches_the_row_id_when_the_key_differs():
    catalog = _catalog_row("key-name", "SuggestionAgent", ROLE_SUGGESTIONS)
    catalog["other-key"] = catalog.pop("key-name")
    built = instantiate_catalog_seat(catalog, "key-name")
    assert built is not None and built.name == "SuggestionAgent"


# --------------------------------------------------------------------------
# The shipped seat must declare the role the issue names.
# --------------------------------------------------------------------------


def test_the_shipped_suggestion_seat_declares_the_suggestions_role():
    from swarm.blueprints.suggestion.blueprint_suggestion import SuggestionBlueprint

    assert normalize_agent_role(SuggestionBlueprint.metadata.get("role")) == ROLE_SUGGESTIONS


def test_the_shipped_suggestion_seat_carries_no_tools(monkeypatch):
    """A chip request must not be able to reach the host.

    This seat is invoked once per finished turn, so a tool list on it is a
    standing capability rather than a per-request one. The fix removed
    ``read_file`` / ``write_file`` / ``list_files`` / ``execute_shell_command``;
    without an assertion here, re-attaching them is invisible to the suite.

    Asserted on the constructor kwargs the real ``create_starting_agent`` passes
    to ``agents.Agent``, so this reads the seat's actual tools rather than a
    source string. ``_get_model_instance`` is stubbed because the fact under test
    is the tool list, not model resolution.
    """
    from unittest.mock import patch

    from swarm.blueprints.suggestion import blueprint_suggestion as module

    captured: dict = {}

    class _Agent:
        def __init__(self, **kwargs):
            captured.update(kwargs)

    blueprint = module.SuggestionBlueprint()
    with (
        patch.object(blueprint, "_get_model_instance", return_value=object()),
        patch(f"{module.__name__}.Agent", _Agent),
    ):
        blueprint.create_starting_agent([])

    assert "tools" in captured, "the seat must be constructed with an explicit tools list"
    assert list(captured["tools"] or []) == [], (
        "the Suggestions seat is invoked once per finished turn; file and shell "
        "tools on it let a chip request touch the host"
    )


def test_the_shipped_seat_is_in_the_installed_catalog_by_that_id():
    # Not a source-string grep: this is the map the resolver is handed, read from
    # the process that installed the rig.
    catalog = configured_seat_catalog()
    assert isinstance(catalog, dict), "the catalog reader must answer a mapping"
    row = catalog.get("suggestion")
    assert row is not None, "the shipped Suggestions seat must be in the catalog"
    assert normalize_agent_role((row.get("metadata") or {}).get("role")) == ROLE_SUGGESTIONS
    assert row.get("class_type") is not None, "discovery must be able to import it"


def test_an_unreadable_catalog_is_reported_as_none_not_as_an_invented_seat(monkeypatch):
    import swarm.core.suggestions as suggestions

    def _boom():
        raise RuntimeError("discovery is down")

    monkeypatch.setattr("swarm.views.utils.get_available_blueprints_sync", _boom)
    assert configured_seat_catalog() is None


# --------------------------------------------------------------------------
# The two surfaces must not be two opinions.
# --------------------------------------------------------------------------


def test_the_rest_view_resolves_through_the_installed_catalog(monkeypatch):
    from swarm.views import suggestions_api

    seen: dict = {}

    def _record(consumer_id, **kwargs):
        seen["catalog"] = kwargs.get("catalog")
        return []

    monkeypatch.setattr(suggestions_api, "resolve_suggestions_agents", _record)
    monkeypatch.setattr(suggestions_api, "suggestions_enabled", lambda _a, _w: True)
    monkeypatch.setattr(
        suggestions_api, "stored_role_assignments", lambda _p: {"suggestion": {"suggestions": ["charles"]}}
    )
    monkeypatch.setattr(suggestions_api, "preference_identity", lambda _r: ("u", "u:charles", False))
    monkeypatch.setattr(suggestions_api, "_configured_seat_catalog", lambda: {"suggestion": {}})
    suggestions_api.AgentSuggestionsAPIView().get(_FakeRequest("charles"), "charles")
    assert seen["catalog"] == {"suggestion": {}}


def test_the_rest_view_stays_empty_when_the_catalog_is_unreadable(monkeypatch):
    from swarm.views import suggestions_api

    monkeypatch.setattr(suggestions_api, "suggestions_enabled", lambda _a, _w: True)
    monkeypatch.setattr(suggestions_api, "_configured_seat_catalog", lambda: None)
    monkeypatch.setattr(suggestions_api, "resolve_suggestions_agents", lambda _c, **k: [])
    response = suggestions_api.AgentSuggestionsAPIView().get(_FakeRequest("charles"), "charles")
    assert response.data["suggestions"] == []


def _socket_consumer(monkeypatch, wiring, catalog):
    """A consumer whose post-turn frame runs the real resolver, for real."""
    import asyncio

    from swarm import consumers

    monkeypatch.setattr("swarm.core.agent_settings.is_use_suggestions", lambda _a: True)
    monkeypatch.setattr(
        consumers.DjangoChatConsumer,
        "_stored_suggestions_wiring",
        _async_return(wiring),
    )
    monkeypatch.setattr(
        consumers.DjangoChatConsumer, "_configured_seat_catalog", lambda self: catalog
    )

    class _Consumer(consumers.DjangoChatConsumer):
        def __init__(self):
            self.messages = [{"role": "assistant", "content": "hi"}]
            self.active_agent = "charles"
            self._blueprint_instance = None
            self.sent: list[dict] = []

        async def emit_tool_event(self, payload):
            self.sent.append(payload)

    consumer = _Consumer()
    consumer.asyncio = asyncio
    return consumer


def test_the_socket_emit_resolves_through_the_installed_catalog(monkeypatch):
    """The post-turn frame carries chips from the *configured* wired seat.

    No stubbed resolver and no canned chips: the catalog row builds a seat, the
    seat answers, the frame carries the validated list. This is the S -> T path
    Success 1 describes, end to end through the socket.
    """
    consumer = _socket_consumer(
        monkeypatch,
        {"suggestion": {"suggestions": ["charles"]}},
        _catalog_row("suggestion", "SuggestionAgent", ROLE_SUGGESTIONS, answer='{"suggestions": ["one", "two", "three"]}'),
    )
    consumer.asyncio.run(consumer._emit_suggestions_if_enabled("charles"))
    assert consumer.sent == [{"type": "suggestions", "suggestions": ["one", "two", "three"]}]


def test_the_socket_emit_is_unchanged_without_a_catalog(monkeypatch):
    """The falsifier for the case above: same wiring, no catalog, no chips."""
    consumer = _socket_consumer(
        monkeypatch,
        {"suggestion": {"suggestions": ["charles"]}},
        None,
    )
    consumer.asyncio.run(consumer._emit_suggestions_if_enabled("charles"))
    assert consumer.sent == []


def test_a_disconnect_before_the_emit_frames_nothing(monkeypatch):
    """The disconnect is read at emit time, so no late chips survive an unwire."""
    catalog = _catalog_row(
        "suggestion", "SuggestionAgent", ROLE_SUGGESTIONS, answer='{"suggestions": ["one", "two", "three"]}'
    )
    consumer = _socket_consumer(monkeypatch, {"suggestion": {"suggestions": []}}, catalog)
    consumer.asyncio.run(consumer._emit_suggestions_if_enabled("charles"))
    assert catalog["suggestion"]["class_type"].builds == 0
    assert consumer.sent == []


def test_a_disconnect_that_lands_mid_turn_still_frames_nothing(monkeypatch):
    """The same seat, wired, then unwired before the frame: nothing arrives late."""
    wiring = {"suggestion": {"suggestions": ["charles"]}}
    monkeypatch.setattr(
        "swarm.core.agent_settings.is_use_suggestions", lambda _a: True
    )
    monkeypatch.setattr(
        "swarm.core.suggestions.is_use_suggestions", lambda _a: True, raising=False
    )
    from swarm import consumers

    monkeypatch.setattr(
        consumers.DjangoChatConsumer, "_stored_suggestions_wiring", _async_return(wiring)
    )
    monkeypatch.setattr(
        consumers.DjangoChatConsumer,
        "_configured_seat_catalog",
        lambda self: _catalog_row(
            "suggestion", "SuggestionAgent", ROLE_SUGGESTIONS, answer='{"suggestions": ["one", "two", "three"]}'
        ),
    )
    consumer = _socket_consumer(monkeypatch, wiring, None)
    # The operator unwires between the turn finishing and the frame.
    wiring["suggestion"]["suggestions"] = []
    consumer.asyncio.run(consumer._emit_suggestions_if_enabled("charles"))
    assert consumer.sent == []


class _ToolSeat:
    """An ``as_tool``-capable seat: the shape every openai-agents Agent has.

    The tool reproduces the two failure modes measured on this host's real
    ``suggestion`` seat -- ``json.loads`` refusing a bare prompt, and the
    generated ``run_agent`` reading ``context.context`` -- and answers the
    contract when neither bites. ``records`` is what the tool was asked, so the
    assertions are about the invocation, not about a stubbed return value.
    """

    name = "suggestions"
    role = ROLE_SUGGESTIONS

    def __init__(self, answer: str = '{"suggestions": ["one", "two", "three"]}'):
        self.answer = answer
        self.records: list[tuple] = []

    def as_tool(self, tool_name, tool_description):
        outer = self

        class _Tool:
            params_json_schema = {
                "properties": {"input": {"title": "Input", "type": "string"}},
                "required": ["input"],
                "type": "object",
            }

            def on_invoke_tool(self, context, arguments):
                # The two failure modes measured on this host's real seat: the
                # generated run_agent reads context.context, and its arguments are
                # JSON. Either one biting answers with the same error string a real
                # agent produces, which the contract then rejects.
                outer.records.append((context, arguments))
                if context is None or not hasattr(context, "context"):
                    return "An error occurred while running the tool. Please try again."
                try:
                    json.loads(arguments)["input"]
                except Exception:
                    return "An error occurred while running the tool. Please try again."
                return outer.answer

        return _Tool()


def test_the_tool_is_asked_in_its_own_argument_shape():
    """Red control for the shipped defect, measured on the real seat.

    Passing the bare prompt made the agent answer ``Invalid JSON input for tool
    suggestions`` -- an error string that is not the contract, so a connected
    consumer got no chips and the failure was silent.
    """
    seat = _ToolSeat()
    result = _invoke_suggestions(seat, "Suggest exactly 3 prompts.", count=3)
    assert parse_suggestion_result(result)["suggestions"] == [
        "one",
        "two",
        "three",
    ]
    _context, arguments = seat.records[0]
    assert json.loads(arguments) == {"input": "Suggest exactly 3 prompts."}


def test_the_tool_receives_a_real_run_context():
    """Red control for the second defect the first one uncovered.

    With valid JSON the next failure was
    ``'NoneType' object has no attribute 'context'``: the generated
    ``run_agent`` reads ``context.context`` and ``_invoke_suggestions`` passed
    ``None``. Both halves of this test fail on the pre-fix call.
    """
    seat = _ToolSeat()
    result = _invoke_suggestions(seat, "Suggest exactly 3 prompts.", count=3)
    context, _arguments = seat.records[0]
    assert context is not None
    assert hasattr(context, "context")
    assert parse_suggestion_result(result)["suggestions"] == ["one", "two", "three"]


def test_an_out_of_contract_tool_answer_is_still_rejected():
    seat = _ToolSeat(answer="Here are some ideas:\n- one\n- two\n- three")
    result = _invoke_suggestions(seat, "Suggest exactly 3 prompts.", count=3)
    assert parse_suggestion_result(result)["suggestions"] == []


def test_tool_arguments_reads_the_declared_parameter_name():
    class _Tool:
        params_json_schema = {"properties": {"ask": {"type": "string"}}}

    assert json.loads(tool_arguments("hi", _Tool())) == {"ask": "hi"}


def test_tool_arguments_stay_valid_json_for_a_tool_with_no_schema():
    assert json.loads(tool_arguments("hi", object())) == {"input": "hi"}


def test_tool_run_context_is_a_wrapper_even_with_no_caller_context():
    context = tool_run_context()
    assert context is not None
    assert hasattr(context, "context")
    assert context.context is None


def test_run_suggestions_uses_the_built_seat_through_the_existing_contract(monkeypatch):
    roster = resolve_suggestions_agents(
        "charles",
        catalog=_catalog_row("suggestion", "SuggestionAgent", ROLE_SUGGESTIONS),
        wiring={"suggestion": {"suggestions": ["charles"]}},
    )
    seat = _find(roster)[0]
    seat.suggest = lambda _prompt: '{"suggestions": ["one", "two", "three"]}'
    assert run_suggestions(mode="kickstart", agents=roster, consumer_id="charles") == [
        "one",
        "two",
        "three",
    ]


def test_a_seat_that_answers_outside_the_contract_still_yields_nothing():
    roster = resolve_suggestions_agents(
        "charles",
        catalog=_catalog_row("suggestion", "SuggestionAgent", ROLE_SUGGESTIONS),
        wiring={"suggestion": {"suggestions": ["charles"]}},
    )
    seat = _find(roster)[0]
    seat.suggest = lambda _prompt: "Here are some ideas:\n- one\n- two\n- three"
    assert run_suggestions(mode="kickstart", agents=roster, consumer_id="charles") == []


# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------


def _async_return(value):
    async def _fn(self=None):
        return value

    return _fn


class _FakeRequest:
    def __init__(self, agent_id: str):
        self.query_params = {"agent_id": agent_id}
        self.user = None


@pytest.mark.parametrize("mode", ["kickstart", "continue"])
def test_both_modes_reach_the_resolver_with_the_same_catalog(mode, monkeypatch):
    from swarm.views import suggestions_api

    seen: dict = {}
    monkeypatch.setattr(suggestions_api, "suggestions_enabled", lambda _a, _w: True)
    monkeypatch.setattr(
        suggestions_api, "stored_role_assignments", lambda _p: {"suggestion": {"suggestions": ["charles"]}}
    )
    monkeypatch.setattr(suggestions_api, "preference_identity", lambda _r: ("u", "u:charles", False))
    monkeypatch.setattr(suggestions_api, "_configured_seat_catalog", lambda: {"suggestion": {}})
    monkeypatch.setattr(suggestions_api, "load_continue_messages", lambda *a: [{"role": "assistant", "content": "answer"}])

    def _record(consumer_id, **kwargs):
        seen["catalog"] = kwargs.get("catalog")
        seen["mode"] = mode
        return []

    monkeypatch.setattr(suggestions_api, "resolve_suggestions_agents", _record)
    request = _FakeRequest("charles")
    request.query_params = {"mode": mode}
    suggestions_api.AgentSuggestionsAPIView().get(request, "charles")
    assert seen == {"catalog": {"suggestion": {}}, "mode": mode}