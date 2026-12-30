"""Decision-routed roster sends: the dispatch seam, the real dispatcher, and refusals.

A roster may store an optional ``decision`` block
(``docs/architecture/turn-routing-and-consensus.md``, "Routed group"). A
whole-roster send then names **one** eligible member instead of fanning out.
This file pins the properties that make that safe, and the ones that make it
refuse instead of guess:

* the selection is a member id from an immutable snapshot taken for the turn,
  validated against a finite allowlist -- never an index into a roster that may
  have been reordered;
* the **real** dispatcher then runs exactly that member, and nobody else;
* a refusal dispatches nothing and states its reason: unreachable service,
  timeout, HTTP error, unparseable answer, a foreign id, two ids, an unusable
  chat model, a roster that moved underneath the decision, and the
  ``sequential`` + ``decision`` combination;
* a configured decision **service** that fails never falls back to the chat
  model -- the operator named a service;
* sends that are not decision routes are untouched: an unconfigured roster, a
  send that already names a member, and an unknown roster all pass straight
  through to the existing dispatch path.

The measured facts behind the abstention-head behaviour are recorded in
``decision-model-live-consumer-proof-result.md``: a live service named the
correct member at p=0.9363 while its own separate abstention head read 0.6401,
and a candidate implementation discarded the correct pick for crossing an
uncalibrated constant. So there is no score threshold in this path at all, and
``test_a_confident_in_allowlist_pick_survives_the_abstention_head`` says so.
"""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest

from swarm.core import decision_routing as dr
from swarm.core import team_roster_executor as ex
from swarm.core.team_rosters import normalize_roster, serialize_roster

SERVICE = "https://decision.example.invalid"


def _member(member_id: str, **over: Any) -> dict[str, Any]:
    row = {
        "id": member_id,
        "name": member_id.replace("-", " ").title(),
        "kind": "blueprint",
        "role": "default",
        "source": f"blueprint:{member_id}",
        "description": f"{member_id} handles its own desk",
    }
    row.update(over)
    return row


def _roster(roster_id: str = "support", *, decision: Any = None, **over: Any) -> dict[str, Any]:
    entry: dict[str, Any] = {
        "id": roster_id,
        "name": "Support",
        "members": [_member("order-desk"), _member("billing-desk"), _member("scheduler")],
    }
    if decision is not None:
        entry["decision"] = decision
    entry.update(over)
    return entry


def _service_body(choice: Any, **extra: Any) -> dict[str, Any]:
    """A live-shaped decision-service answer (see the proof result §2.1)."""
    answer: dict[str, Any] = {
        "type": "choice",
        "choice": choice,
        "probabilities": {"order-desk": 0.0438, "billing-desk": 0.9363, "scheduler": 0.0199},
        "confidence": 0.7483,
    }
    answer.update(extra)
    return {"model": "decision-model", "answers": {"responder": answer}}


# --- Configuration ---------------------------------------------------------


class TestDecisionConfig:
    def test_absent_block_means_off(self):
        assert dr.normalize_decision_config(None) == {"signal": "off"}
        assert dr.normalize_decision_config({}) == {"signal": "off"}

    def test_service_requires_an_explicit_endpoint(self):
        with pytest.raises(dr.DecisionConfigError):
            dr.normalize_decision_config({"signal": "service"})

    @pytest.mark.parametrize(
        "endpoint",
        [
            "ftp://decision.invalid",
            "https://user:secret@decision.invalid",
            "https://decision.invalid?token=x",
            "decision.invalid",
            "",
        ],
    )
    def test_endpoint_must_be_a_plain_http_url(self, endpoint):
        with pytest.raises(dr.DecisionConfigError):
            dr.normalize_decision_config({"signal": "service", "endpoint": endpoint})

    def test_unknown_signal_and_unknown_key_are_refused(self):
        with pytest.raises(dr.DecisionConfigError):
            dr.normalize_decision_config({"signal": "router"})
        with pytest.raises(dr.DecisionConfigError):
            # A typo must not read as "off" and silently restore the fan-out.
            dr.normalize_decision_config({"signal": "llm", "endpont": SERVICE})

    def test_trailing_slash_is_trimmed_so_the_path_is_not_doubled(self):
        config = dr.normalize_decision_config(
            {"signal": "service", "endpoint": f"{SERVICE}/", "timeout_s": 4}
        )
        assert config["endpoint"] == SERVICE
        assert config["timeout_s"] == 4.0

    @pytest.mark.parametrize("timeout", [0.0, 0.1, 61.0, "soon"])
    def test_timeout_is_bounded(self, timeout):
        with pytest.raises(dr.DecisionConfigError):
            dr.normalize_decision_config(
                {"signal": "service", "endpoint": SERVICE, "timeout_s": timeout}
            )

    def test_llm_signal_needs_no_endpoint(self):
        assert dr.normalize_decision_config({"signal": "llm"}) == {"signal": "llm"}

    def test_public_config_answers_who_answers_this_roster(self):
        public = dr.public_decision_config({"signal": "service", "endpoint": SERVICE})
        assert public["signal"] == "service"
        assert public["endpoint_configured"] is True
        assert public["invalid"] is False
        # The value never leaves the store: serialize_roster also feeds the
        # workspace library, org packs and the marketplace catalog.
        assert "endpoint" not in public
        assert SERVICE not in json.dumps(public)
        assert dr.public_decision_config(None) == {
            "signal": "off",
            "invalid": False,
            "endpoint_configured": False,
        }
        assert dr.public_decision_config({"signal": "nope"})["invalid"] is True


class TestRosterStoresTheBlock:
    def test_normalize_keeps_a_valid_block_and_drops_an_off_one(self):
        routed = normalize_roster(_roster(decision={"signal": "llm"}))
        assert routed["decision"] == {"signal": "llm"}
        assert "decision" not in normalize_roster(_roster())

    def test_normalize_refuses_an_invalid_block_rather_than_storing_it(self):
        with pytest.raises(ValueError):
            normalize_roster(_roster(decision={"signal": "service"}))

    def test_upsert_persists_the_block_so_it_survives_a_reload(self, tmp_path, monkeypatch):
        from swarm.core import team_rosters as store

        # The store keeps an in-process registry cache, so a reload assertion
        # that never clears it would pass against memory rather than disk.
        # `team_rosters_path` is redirected at tmp_path first, so the forced
        # reload reads and the upsert writes this test's own file.
        monkeypatch.setattr(store, "team_rosters_path", lambda: tmp_path / "team_rosters.json")
        store.reset_team_rosters(None)
        try:
            store.upsert_roster(_roster(decision={"signal": "llm"}))
            store.reset_team_rosters(None)  # force the reload from disk
            assert store.get_roster("support")["decision"] == {"signal": "llm"}
            # A roster with no block stores no block, exactly as before.
            store.upsert_roster(_roster(roster_id="plain"))
            store.reset_team_rosters(None)
            assert "decision" not in store.get_roster("plain")
        finally:
            store.reset_team_rosters(None)

    def test_serialized_roster_publishes_the_effective_signal(self):
        payload = serialize_roster(_roster(decision={"signal": "llm"}))
        assert payload["decision"] == {
            "signal": "llm",
            "invalid": False,
            "endpoint_configured": False,
        }

    def test_a_serialized_roster_carries_no_configured_address(self):
        payload = serialize_roster(
            _roster(decision={"signal": "service", "endpoint": SERVICE})
        )
        assert payload["decision"]["endpoint_configured"] is True
        assert SERVICE not in json.dumps(payload)


# --- Snapshot --------------------------------------------------------------


class TestSnapshot:
    def test_duplicate_member_ids_collapse_to_the_first_declared_row(self):
        snapshot = dr.build_snapshot(
            [_member("billing-desk"), _member("billing-desk", source="blueprint:other")]
        )
        assert snapshot.member_ids == ("billing-desk",)
        assert snapshot.duplicate_member_ids == ("billing-desk",)

    def test_duplicate_display_names_do_not_collapse(self):
        snapshot = dr.build_snapshot([_member("a", name="Support"), _member("b", name="Support")])
        assert snapshot.member_ids == ("a", "b")

    def test_past_the_input_budget_it_refuses_instead_of_dropping_the_tail(self):
        with pytest.raises(dr.DecisionConfigError):
            dr.build_snapshot([_member(f"m{i}") for i in range(4)], max_candidates=3)

    def test_criteria_are_keyed_by_durable_member_ids(self):
        snapshot = dr.build_snapshot([_member("billing-desk"), _member("order-desk")])
        assert set(snapshot.criteria()) == {"billing-desk", "order-desk"}
        assert "Billing Desk" in snapshot.criteria()["billing-desk"]

    def test_request_asks_exactly_one_closed_set_question(self):
        snapshot = dr.build_snapshot([_member("billing-desk")])
        request = dr.build_request(snapshot, "refund my double charge")
        assert set(request) == {"state", "questions"}
        assert set(request["questions"]) == {dr.RESPONDER_QID}
        question = request["questions"][dr.RESPONDER_QID]
        assert question["type"] == "choice"
        assert set(question["criteria"]) == {"billing-desk"}
        assert request["state"] == "refund my double charge"


# --- The configured decision service ---------------------------------------


class TestServiceSignal:
    @pytest.fixture
    def snapshot(self):
        return dr.build_snapshot(
            [_member("order-desk"), _member("billing-desk"), _member("scheduler")]
        )

    async def test_an_in_allowlist_choice_selects_that_member(self, snapshot):
        seen: list[dict[str, Any]] = []

        async def call(payload, endpoint, timeout_s):
            seen.append({"payload": payload, "endpoint": endpoint, "timeout_s": timeout_s})
            return _service_body("billing-desk")

        outcome = await dr.decide_responder(
            snapshot, "refund my double charge", dr.normalize_decision_config(
                {"signal": "service", "endpoint": SERVICE}
            ),
            service_call=call,
        )
        assert outcome.status == dr.STATUS_SELECTED
        assert outcome.member_id == "billing-desk"
        assert outcome.label == "Billing Desk"
        assert outcome.signal == dr.SIGNAL_USED_SERVICE
        assert seen[0]["endpoint"] == SERVICE
        # The request is the finite allowlist, addressed to the measured path.
        assert set(seen[0]["payload"]["questions"]["responder"]["criteria"]) == set(
            snapshot.member_ids
        )

    async def test_a_confident_in_allowlist_pick_survives_the_abstention_head(self, snapshot):
        """The live probe's material finding, pinned as the behaviour.

        A separate abstention head reading above any plausible threshold must not
        discard a decisive in-allowlist pick, and this path has no threshold to
        move. The head is recorded so the operator can still see it.
        """

        async def call(payload, endpoint, timeout_s):
            body = _service_body("billing-desk")
            body["answers"]["abstain"] = {"type": "noul", "noul": 0.6401, "confidence": 0.6401}
            return body

        outcome = await dr.decide_responder(
            snapshot,
            "refund my double charge",
            dr.normalize_decision_config({"signal": "service", "endpoint": SERVICE}),
            service_call=call,
        )
        assert outcome.status == dr.STATUS_SELECTED
        assert outcome.member_id == "billing-desk"
        assert outcome.facts["service_abstention_head"] == 0.6401
        # The service's own confidence is recorded and never ranked on.
        assert outcome.facts["service_reported_confidence"] == 0.7483

    async def test_a_foreign_id_is_refused_and_named(self, snapshot):
        async def call(payload, endpoint, timeout_s):
            return _service_body("c9")

        outcome = await dr.decide_responder(
            snapshot, "hello", dr.normalize_decision_config(
                {"signal": "service", "endpoint": SERVICE}
            ),
            service_call=call,
        )
        assert outcome.status == dr.STATUS_REFUSED
        assert outcome.code == dr.CODE_UNKNOWN_ID
        assert outcome.facts["rejected_member_id"] == "c9"
        assert "c9" not in outcome.reason

    async def test_two_named_members_are_ambiguous_not_a_pick(self, snapshot):
        async def call(payload, endpoint, timeout_s):
            return _service_body(["billing-desk", "order-desk"])

        outcome = await dr.decide_responder(
            snapshot, "hello", dr.normalize_decision_config(
                {"signal": "service", "endpoint": SERVICE}
            ),
            service_call=call,
        )
        assert outcome.status == dr.STATUS_REFUSED
        assert outcome.code == dr.CODE_AMBIGUOUS

    @pytest.mark.parametrize(
        "body",
        [
            {},
            {"answers": []},
            {"answers": {}},
            {"answers": {"responder": {"type": "choice"}}},
            {"answers": {"other": {"type": "choice", "choice": "billing-desk"}}},
            ["not", "an", "object"],
        ],
    )
    async def test_an_unusable_body_is_malformed_not_a_guess(self, snapshot, body):
        async def call(payload, endpoint, timeout_s):
            return body

        outcome = await dr.decide_responder(
            snapshot, "hello", dr.normalize_decision_config(
                {"signal": "service", "endpoint": SERVICE}
            ),
            service_call=call,
        )
        assert outcome.status == dr.STATUS_REFUSED
        assert outcome.code == dr.CODE_MALFORMED

    async def test_a_timeout_refuses_with_the_configured_bound_in_the_reason(self, snapshot):
        async def call(payload, endpoint, timeout_s):
            raise TimeoutError("too slow")

        outcome = await dr.decide_responder(
            snapshot, "hello", dr.normalize_decision_config(
                {"signal": "service", "endpoint": SERVICE, "timeout_s": 3}
            ),
            service_call=call,
        )
        assert outcome.status == dr.STATUS_REFUSED
        assert outcome.code == dr.CODE_TIMEOUT
        assert "3" in outcome.reason

    async def test_an_unreachable_service_is_refused(self, snapshot):
        async def call(payload, endpoint, timeout_s):
            raise httpx.ConnectError("connection refused")

        outcome = await dr.decide_responder(
            snapshot, "hello", dr.normalize_decision_config(
                {"signal": "service", "endpoint": SERVICE}
            ),
            service_call=call,
        )
        assert outcome.status == dr.STATUS_REFUSED
        assert outcome.code == dr.CODE_TRANSPORT

    async def test_an_error_status_is_refused_as_an_error_not_a_transport_fault(self, snapshot):
        async def call(payload, endpoint, timeout_s):
            raise dr._ServiceHTTPError(422)

        outcome = await dr.decide_responder(
            snapshot, "hello", dr.normalize_decision_config(
                {"signal": "service", "endpoint": SERVICE}
            ),
            service_call=call,
        )
        assert outcome.status == dr.STATUS_REFUSED
        assert outcome.code == dr.CODE_HTTP

    async def test_a_refused_service_never_falls_back_to_the_chat_model(
        self, snapshot, monkeypatch
    ):
        # A usable chat model IS available here, so the only reason the chat
        # model is not consulted is the documented rule: an explicitly
        # configured service that fails does not fall back.
        _route_chat_model(monkeypatch)
        llm_calls: list[Any] = []

        async def service_call(payload, endpoint, timeout_s):
            raise TimeoutError("too slow")

        async def llm_select(prompt, ids, model, schema_enforced):
            llm_calls.append((prompt, ids, model, schema_enforced))
            return "billing-desk"

        outcome = await dr.decide_responder(
            snapshot, "hello", dr.normalize_decision_config(
                {"signal": "service", "endpoint": SERVICE}
            ),
            service_call=service_call,
            llm_select=llm_select,
        )
        assert outcome.status == dr.STATUS_REFUSED
        assert llm_calls == []

    async def test_no_refusal_reason_carries_the_configured_address(self, snapshot):
        async def call(payload, endpoint, timeout_s):
            raise TimeoutError("too slow")

        outcome = await dr.decide_responder(
            snapshot, "hello", dr.normalize_decision_config(
                {"signal": "service", "endpoint": SERVICE}
            ),
            service_call=call,
        )
        assert "decision.example.invalid" not in outcome.reason


# --- The default chat-LLM path ---------------------------------------------


def _route_chat_model(monkeypatch, model: str = "seat-pick/model") -> None:
    """Point the LLM path at a resolved chat model, or at none."""
    import swarm.core.llm_task_routing as routing

    monkeypatch.setattr(routing, "load_swarm_config", lambda *a, **k: {"llm": {}})
    monkeypatch.setattr(
        routing,
        "resolve_chat_model",
        lambda *a, **k: type("Route", (), {"profile": "chat", "warning": ""})(),
    )
    monkeypatch.setattr(
        routing, "model_id_for_profile", lambda *a, **k: model
    )


class TestLlmSignal:
    @pytest.fixture
    def snapshot(self):
        return dr.build_snapshot([_member("billing-desk"), _member("order-desk")])

    async def test_schema_constrained_answer_selects_the_member(self, snapshot, monkeypatch):
        _route_chat_model(monkeypatch)
        seen: list[Any] = []

        async def select(prompt, ids, model, schema_enforced):
            seen.append({"ids": list(ids), "model": model, "schema_enforced": schema_enforced})
            return json.dumps({"member_id": "billing-desk"})

        outcome = await dr.decide_responder(
            snapshot, "refund", {"signal": "llm"}, llm_select=select
        )
        assert outcome.status == dr.STATUS_SELECTED
        assert outcome.member_id == "billing-desk"
        assert outcome.signal == dr.SIGNAL_USED_LLM_SCHEMA
        assert outcome.facts["schema_enforced"] is True
        assert seen[0]["schema_enforced"] is True
        # The closed set the model was offered is the snapshot's own ids.
        assert set(seen[0]["ids"]) == {"billing-desk", "order-desk"}

    async def test_instruction_fallback_only_when_the_schema_is_unsupported(
        self, snapshot, monkeypatch
    ):
        _route_chat_model(monkeypatch)
        attempts: list[bool] = []

        async def select(prompt, ids, model, schema_enforced):
            attempts.append(schema_enforced)
            if schema_enforced:
                raise RuntimeError("Unsupported parameter: 'response_format' is not supported")
            return json.dumps({"member_id": "order-desk"})

        outcome = await dr.decide_responder(
            snapshot, "where is my order", {"signal": "llm"}, llm_select=select
        )
        assert outcome.status == dr.STATUS_SELECTED
        assert outcome.member_id == "order-desk"
        assert attempts == [True, False]
        assert outcome.signal == dr.SIGNAL_USED_LLM_INSTRUCTION
        assert outcome.facts["schema_enforced"] is False

    async def test_another_model_failure_does_not_downgrade_to_instructions(
        self, snapshot, monkeypatch
    ):
        _route_chat_model(monkeypatch)
        attempts: list[bool] = []

        async def select(prompt, ids, model, schema_enforced):
            attempts.append(schema_enforced)
            raise RuntimeError("rate limit exceeded")

        outcome = await dr.decide_responder(
            snapshot, "hello", {"signal": "llm"}, llm_select=select
        )
        assert outcome.status == dr.STATUS_REFUSED
        assert outcome.code == dr.CODE_LLM_FAILED
        assert attempts == [True]

    async def test_a_foreign_or_absent_id_from_the_model_is_refused(self, snapshot, monkeypatch):
        _route_chat_model(monkeypatch)

        async def select(prompt, ids, model, schema_enforced):
            return json.dumps({"member_id": "not-a-member"})

        outcome = await dr.decide_responder(
            snapshot, "hello", {"signal": "llm"}, llm_select=select
        )
        assert outcome.status == dr.STATUS_REFUSED
        assert outcome.code == dr.CODE_UNKNOWN_ID

    async def test_prose_instead_of_the_object_is_refused(self, snapshot, monkeypatch):
        _route_chat_model(monkeypatch)

        async def select(prompt, ids, model, schema_enforced):
            return "I think the billing desk should handle it."

        outcome = await dr.decide_responder(
            snapshot, "hello", {"signal": "llm"}, llm_select=select
        )
        assert outcome.status == dr.STATUS_REFUSED
        assert outcome.code == dr.CODE_LLM_MALFORMED

    async def test_no_configured_chat_model_refuses_and_guesses_nobody(self, snapshot, monkeypatch):
        _route_chat_model(monkeypatch, model="default")

        async def select(prompt, ids, model, schema_enforced):
            raise AssertionError("the model must not be called")

        outcome = await dr.decide_responder(
            snapshot, "hello", {"signal": "llm"}, llm_select=select
        )
        assert outcome.status == dr.STATUS_REFUSED
        assert outcome.code == dr.CODE_NO_LLM

    def test_the_schema_is_a_closed_enum_of_snapshot_ids(self):
        schema = dr._response_schema(["a", "b"])
        assert schema["type"] == "json_schema"
        properties = schema["json_schema"]["schema"]["properties"]
        assert properties["member_id"]["enum"] == ["a", "b"]


# --- The dispatch seam and the real dispatcher -----------------------------


class _SelectedService:
    """A decision service that names one member, recorded for the assertions."""

    def __init__(self, choice: Any = "billing-desk") -> None:
        self.choice = choice
        self.calls = 0

    async def __call__(self, payload, endpoint, timeout_s):
        self.calls += 1
        return _service_body(self.choice)


class TestRoutedDispatch:
    @pytest.fixture
    def roster(self, monkeypatch):
        entry = _roster(decision={"signal": "service", "endpoint": SERVICE})
        monkeypatch.setattr(ex, "resolve_roster", lambda rid: entry if rid == "support" else None)
        return entry

    async def test_a_selected_member_is_what_the_dispatcher_runs(self, roster):
        service = _SelectedService()
        route = await ex.resolve_routed_target(
            "support", "all", "refund my double charge", service_call=service
        )
        assert route.status == ex.ROUTE_SELECTED
        assert route.target == "billing-desk"

        ran: list[str] = []

        async def run_member(blueprint_id, prompt, **_kwargs):
            ran.append(blueprint_id)
            return f"{blueprint_id} answered"

        with pytest.MonkeyPatch.context() as patch:
            patch.setattr(ex, "_run_blueprint_member", run_member)
            run = await ex.execute_roster("support", route.target, "refund my double charge")

        # The real dispatcher consumed the selected immutable member id, and
        # only that member ran.
        assert [r.member_id for r in run.results] == ["billing-desk"]
        assert ran == ["billing-desk"]

    async def test_the_routing_event_names_the_member_and_the_signal(self, roster):
        route = await ex.resolve_routed_target(
            "support", "all", "refund", service_call=_SelectedService()
        )
        text = route.event_text()
        assert "Billing Desk" in text
        assert "decision service" in text
        assert SERVICE not in text

    async def test_a_refusal_dispatches_nothing(self, roster):
        service = _SelectedService(choice="c9")
        route = await ex.resolve_routed_target(
            "support", "all", "refund", service_call=service
        )
        assert route.status == ex.ROUTE_REFUSED
        assert route.target == "all"
        assert route.decision is not None
        assert route.decision.status == dr.STATUS_REFUSED
        assert route.reason
        assert route.event_text() == ""

    async def test_sequential_relay_plus_decision_routing_refuses(self, monkeypatch):
        entry = _roster(
            decision={"signal": "service", "endpoint": SERVICE}, sequential=True
        )
        monkeypatch.setattr(ex, "resolve_roster", lambda rid: entry)
        service = _SelectedService()
        route = await ex.resolve_routed_target("support", "all", "refund", service_call=service)
        assert route.status == ex.ROUTE_REFUSED
        assert service.calls == 0
        assert "sequential" in route.reason

    async def test_a_roster_that_moved_under_the_decision_refuses(self, monkeypatch):
        entry = _roster(decision={"signal": "service", "endpoint": SERVICE})
        reads = {"n": 0}

        def resolve(rid):
            reads["n"] += 1
            if reads["n"] == 1:
                return entry
            # The operator repointed the selected member between the decision
            # and the dispatch. The decision must not be honoured.
            moved = {
                **entry,
                "members": [
                    _member(m["id"], source=f"cli:{m['id']}") for m in entry["members"]
                ],
            }
            return moved

        monkeypatch.setattr(ex, "resolve_roster", resolve)
        route = await ex.resolve_routed_target(
            "support", "all", "refund", service_call=_SelectedService()
        )
        assert route.status == ex.ROUTE_REFUSED
        assert "roster changed" in route.reason

    async def test_a_hand_edited_invalid_block_refuses_without_raising(self, monkeypatch):
        entry = _roster()
        entry["decision"] = {"signal": "service", "endpont": SERVICE}
        monkeypatch.setattr(ex, "resolve_roster", lambda rid: entry)

        async def never(*args, **kwargs):
            raise AssertionError("a misconfigured roster must not spend a decision call")

        route = await ex.resolve_routed_target(
            "support", "all", "refund", service_call=never, llm_select=never
        )
        assert route.status == ex.ROUTE_REFUSED
        assert "misconfigured" in route.reason

    async def test_an_explicit_member_target_is_the_operators_own_choice(self, roster):
        service = _SelectedService()

        async def never(*args, **kwargs):
            raise AssertionError("a member-targeted send must not consult a decision")

        route = await ex.resolve_routed_target(
            "support", "order-desk", "refund", service_call=never, llm_select=never
        )
        assert route.status == ex.ROUTE_PASSTHROUGH
        assert route.target == "order-desk"
        assert service.calls == 0

    async def test_an_unconfigured_roster_passes_straight_through(self, monkeypatch):
        entry = _roster()
        monkeypatch.setattr(ex, "resolve_roster", lambda rid: entry)

        async def never(*args, **kwargs):
            raise AssertionError("an unconfigured roster must not consult a decision")

        route = await ex.resolve_routed_target(
            "support", "all", "hello", service_call=never, llm_select=never
        )
        assert route.status == ex.ROUTE_PASSTHROUGH
        assert route.target == "all"
        assert route.decision is None

    async def test_an_unknown_roster_passes_straight_through_to_the_stub(self, monkeypatch):
        monkeypatch.setattr(ex, "resolve_roster", lambda rid: None)

        async def never(*args, **kwargs):
            raise AssertionError("an unknown roster must not consult a decision")

        route = await ex.resolve_routed_target(
            "no-such-roster", "all", "hello", service_call=never, llm_select=never
        )
        assert route.status == ex.ROUTE_PASSTHROUGH

    async def test_a_roster_with_nothing_runnable_passes_through(self, monkeypatch):
        entry = _roster(decision={"signal": "service", "endpoint": SERVICE})
        # A `herdr:` member has no runtime behind it here, so there is nothing
        # to choose between and the existing empty-run path stays in charge.
        entry["members"] = [_member("ghost", kind="herdr", source="herdr:ghost")]
        monkeypatch.setattr(ex, "resolve_roster", lambda rid: entry)

        async def never(*args, **kwargs):
            raise AssertionError("there is nothing to choose between")

        route = await ex.resolve_routed_target(
            "support", "all", "hello", service_call=never, llm_select=never
        )
        assert route.status == ex.ROUTE_PASSTHROUGH

    async def test_a_refused_route_reports_no_decision_publicly(self, roster):
        route = await ex.resolve_routed_target(
            "support", "all", "refund", service_call=_SelectedService(choice="c9")
        )
        public = route.public_dict()
        assert public["status"] == ex.ROUTE_REFUSED
        assert public["decision"]["code"] == dr.CODE_UNKNOWN_ID
        assert public["decision"]["member_id"] == ""


class TestFanOutIsUnchanged:
    """The non-decision paths must behave exactly as before this seam existed."""

    def test_a_multi_member_roster_still_fans_out(self, monkeypatch):
        entry = _roster()
        monkeypatch.setattr(ex, "resolve_roster", lambda rid: entry)
        assert ex.team_send_fans_out("support", "all") is True

    def test_the_selection_narrows_a_fan_out_to_one_member(self, monkeypatch):
        entry = _roster()
        monkeypatch.setattr(ex, "resolve_roster", lambda rid: entry)
        assert ex.team_send_fans_out("support", "billing-desk") is False

    async def test_a_concurrent_fan_out_still_runs_every_member(self, monkeypatch):
        entry = _roster()
        monkeypatch.setattr(ex, "resolve_roster", lambda rid: entry)
        ran: list[str] = []

        async def run_member(blueprint_id, prompt, **_kwargs):
            ran.append(blueprint_id)
            return f"{blueprint_id} answered"

        with pytest.MonkeyPatch.context() as patch:
            patch.setattr(ex, "_run_blueprint_member", run_member)
            run = await ex.execute_roster("support", "all", "everyone answers")

        assert sorted(ran) == ["billing-desk", "order-desk", "scheduler"]
        assert len(run.results) == 3

    async def test_a_sequential_relay_still_orders_its_members(self, monkeypatch):
        entry = _roster(sequential=True)
        monkeypatch.setattr(ex, "resolve_roster", lambda rid: entry)
        ran: list[str] = []

        async def run_member(blueprint_id, prompt, **_kwargs):
            ran.append(blueprint_id)
            return f"{blueprint_id} answered"

        with pytest.MonkeyPatch.context() as patch:
            patch.setattr(ex, "_run_blueprint_member", run_member)
            run = await ex.execute_roster("support", "all", "relay this")

        assert ran == ["order-desk", "billing-desk", "scheduler"]
        assert len(run.results) == 3