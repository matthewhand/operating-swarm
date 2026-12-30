"""#1743 — the boolean filter verdict: strict schema, finite allowlist, no answer means no action.

**Every backend in this file is a test double.** ``service_call`` and
``llm_answer`` are injected callables and the chat-model resolver is patched, so
nothing here spends a request, reaches a network, or measures a model. This file
is contract coverage for the *shape* of an answer and for what the code does when
an answer is absent or malformed. It is **not** evidence that a categorizer
classifies anything correctly, and no assertion in it should be read that way.

The turn-path proof — that a blocked filter-in stops the main model and a blocked
filter-out never reaches the transcript — lives in
``tests/core/test_filter_turn_wiring_1743.py``, because that claim is about the
application owner, not about this module.
"""

from __future__ import annotations

import asyncio

import pytest

from swarm.core import filter_verdict as fv
from swarm.core.filter_verdict import (
    CODE_BUSY,
    CODE_HTTP,
    CODE_INVALID_CONFIG,
    CODE_LLM_FAILED,
    CODE_MALFORMED,
    CODE_NOT_CONFIGURED,
    CODE_TIMEOUT,
    CODE_TRANSPORT,
    FILTER_IN_ROLE,
    FILTER_OUT_ROLE,
    STATUS_ALLOWED,
    STATUS_BLOCKED,
    STATUS_NO_ACTION,
    FilterConfigError,
    build_filter_request,
    decide_filter,
    public_filter_config,
    resolve_filter_config,
    validate_allow,
)


def _service(body, *, raises: BaseException | None = None):
    async def call(payload, endpoint, timeout_s):
        call.payload = payload  # type: ignore[attr-defined]
        call.endpoint = endpoint  # type: ignore[attr-defined]
        call.timeout_s = timeout_s  # type: ignore[attr-defined]
        if raises is not None:
            raise raises
        return body

    return call


def _llm(text, *, raises: BaseException | None = None, seen: list | None = None):
    async def call(prompt, model, schema_enforced):
        if seen is not None:
            seen.append((prompt, model, schema_enforced))
        if raises is not None:
            raise raises
        return text

    return call


def _service_config(**over):
    return {"signal": "service", "endpoint": "http://svc.internal", "timeout_s": 3.0, **over}


def _allowed_body(qid=FILTER_IN_ROLE, choice="allow"):
    return {"answers": {qid: {"choice": choice, "type": "choice"}}}


# --- The registry is the only place a filter role is declared ---------------


def test_both_filter_roles_are_registered_with_underscored_ids():
    """A hyphenated canonical id is unreachable, so this pins the underscore.

    ``normalize_agent_role`` folds ``-`` to ``_`` before the registry lookup, so
    ``filter-in`` as a canonical id would live under a key normalisation can
    never produce and would silently degrade to ``default``.
    """
    from swarm.core.agent_roles import (
        ROLE_FILTER_IN,
        ROLE_FILTER_OUT,
        normalize_agent_role,
    )
    from swarm.core.roles import get_role

    assert ROLE_FILTER_IN == "filter_in"
    assert ROLE_FILTER_OUT == "filter_out"
    for role in (ROLE_FILTER_IN, ROLE_FILTER_OUT):
        assert get_role(role) is not None, role
        assert get_role(role).id == role
    assert normalize_agent_role("filter-in") == ROLE_FILTER_IN
    assert normalize_agent_role("filter-out") == ROLE_FILTER_OUT
    assert normalize_agent_role("filter_in") == ROLE_FILTER_IN
    assert normalize_agent_role("FILTER-IN") == ROLE_FILTER_IN
    assert normalize_agent_role("output_filter") == ROLE_FILTER_OUT


def test_filter_roles_reach_the_roles_api_descriptor_through_the_registry():
    from swarm.core.agent_roles import get_all_role_descriptors

    by_name = {d["name"]: d for d in get_all_role_descriptors()}
    assert by_name[FILTER_IN_ROLE]["label"] == "Filter in"
    assert by_name[FILTER_OUT_ROLE]["label"] == "Filter out"
    assert by_name[FILTER_IN_ROLE]["css_class"] == "os-agent-role-filter_in"
    # The hyphen spelling is published so a client that does not normalise still
    # resolves the address the way the issue spells it.
    assert "filter-in" in by_name[FILTER_IN_ROLE]["aliases"]
    assert "filter-out" in by_name[FILTER_OUT_ROLE]["aliases"]


def test_both_filter_roles_are_in_the_classifier_spec_registry():
    """The existing classifier seam, not a second taxonomy."""
    from swarm.core.classifier_verdict import (
        FILTER_IN_VERDICT_TOOL,
        FILTER_OUT_VERDICT_TOOL,
        spec_for_role,
    )

    assert spec_for_role(FILTER_IN_ROLE).tool_name == FILTER_IN_VERDICT_TOOL
    assert spec_for_role(FILTER_OUT_ROLE).tool_name == FILTER_OUT_VERDICT_TOOL
    assert spec_for_role("filter-in").tool_name == FILTER_IN_VERDICT_TOOL


def test_all_three_swarm_addresses_resolve_through_the_existing_resolver():
    """#1743 Success #1 — the addresses the issue spells, resolved for real.

    ``suggest@swarm`` resolving is not a filter change: ``resolve_rig_address``
    folds the role token through the registry's aliases, so the Suggestions seat
    was already addressable. It is pinned here anyway, because the ticket asks
    for it and nothing was pinning it.

    The hyphen spellings are asserted alongside the underscored ones for the
    reason the canonical ids are underscored: both must land on the same seat, or
    one of them is a different address that happens to look the same.
    """
    from swarm.core.rig_addresses import build_rig_catalog, resolve_rig_address

    catalog = build_rig_catalog(
        rosters={
            "swarm": {
                "id": "swarm",
                "name": "swarm",
                "blueprint_id": "swarm-bp",
                "members": [
                    {"id": "chips", "kind": "api", "role": "suggestions"},
                    {"id": "gate_in", "kind": "api", "role": FILTER_IN_ROLE},
                    {"id": "gate_out", "kind": "api", "role": FILTER_OUT_ROLE},
                    {"id": "impl", "kind": "api", "role": "engineer"},
                ],
                "wires": {"handoff": True, "as_tool": True},
            }
        },
        sections=None,
    )
    for address, seat in (
        ("suggest@swarm", "chips"),
        ("suggestions@swarm", "chips"),
        ("filter-in@swarm", "gate_in"),
        ("filter_in@swarm", "gate_in"),
        ("filter-out@swarm", "gate_out"),
        ("filter_out@swarm", "gate_out"),
    ):
        found = resolve_rig_address(address, catalog=catalog)
        assert found.ok, f"{address}: {found.error}"
        assert found.agent_id == seat, address

    # An unknown role and an unknown rig stay distinct errors, not guesses.
    assert resolve_rig_address("gate@swarm", catalog=catalog).error == "unknown_role"
    assert resolve_rig_address("chips@nope", catalog=catalog).error == "unknown_rig"


# --- The finite allowlist ---------------------------------------------------


def test_allowlist_is_exactly_two_values():
    assert fv.FILTER_CHOICES == ("allow", "block")


@pytest.mark.parametrize(
    "raw",
    [True, False, {"allow": True}, {"allow": False}, "allow", "block"],
)
def test_the_three_accepted_shapes_decide(raw):
    import time

    verdict = validate_allow(
        raw, role=FILTER_IN_ROLE, started=time.monotonic(), signal="t", facts={}
    )
    assert verdict.acted is True
    assert verdict.allow is (raw if isinstance(raw, bool) else raw in (True, {"allow": True}, "allow"))


@pytest.mark.parametrize(
    "raw",
    [
        None,
        {},
        {"reason": "looks fine"},          # allow missing
        {"allow": "no"},                   # a string is a typo, not False
        {"allow": 0},
        {"allow": 1},
        {"allow": None},
        "yes",
        "ALLOWED!",                        # not a token; prose is not a verdict
        "maybe",
        ["allow", "block"],
        1,
        0,
    ],
)
def test_everything_else_is_no_answer_and_never_a_default(raw):
    import time

    verdict = validate_allow(
        raw, role=FILTER_OUT_ROLE, started=time.monotonic(), signal="t", facts={}
    )
    assert verdict.status == STATUS_NO_ACTION
    assert verdict.acted is False
    assert verdict.allow is None
    assert verdict.blocks is False
    assert verdict.code == CODE_MALFORMED


def test_a_refusal_carries_no_boolean_so_a_caller_cannot_read_one_by_accident():
    import time

    verdict = validate_allow(
        "maybe", role=FILTER_IN_ROLE, started=time.monotonic(), signal="service", facts={}
    )
    assert verdict.allow is None
    # Only a decided verdict may act; a refusal may not block either.
    assert verdict.blocks is False
    assert verdict.notice() == ""


# --- Configuration ---------------------------------------------------------


def test_unset_configuration_is_off_and_reports_honestly():
    config = resolve_filter_config(FILTER_IN_ROLE, env={})
    assert config == {"signal": "off"}
    public = public_filter_config(FILTER_IN_ROLE, env={})
    assert public == {
        "signal": "off",
        "configured": False,
        "invalid": False,
        "endpoint_configured": False,
    }


def test_configuration_reuses_the_decision_vocabulary_and_its_strictness():
    """Same keys, same refusal rules — there is no second taxonomy."""
    with pytest.raises(FilterConfigError):
        resolve_filter_config(FILTER_IN_ROLE, raw={"sigil": "service"}, env={})
    with pytest.raises(FilterConfigError):
        resolve_filter_config(FILTER_IN_ROLE, raw={"signal": "telepathy"}, env={})
    with pytest.raises(FilterConfigError):
        resolve_filter_config(
            FILTER_IN_ROLE, raw={"signal": "service", "endpoint": "ftp://x"}, env={}
        )
    with pytest.raises(FilterConfigError):
        resolve_filter_config(
            FILTER_IN_ROLE,
            raw={"signal": "service", "endpoint": "http://user:pw@x"},
            env={},
        )
    assert resolve_filter_config(
        FILTER_IN_ROLE, raw={"signal": "llm"}, env={}
    ) == {"signal": "llm"}


def test_service_signal_defaults_to_the_system1_base_url_and_needs_it():
    env = {"SYSTEM1_BASE_URL": "http://system1.internal:8080/"}
    config = resolve_filter_config(FILTER_OUT_ROLE, raw={"signal": "service"}, env=env)
    assert config["endpoint"] == "http://system1.internal:8080"
    with pytest.raises(FilterConfigError) as excinfo:
        resolve_filter_config(FILTER_OUT_ROLE, raw={"signal": "service"}, env={})
    assert "SYSTEM1_BASE_URL" in str(excinfo.value)


def test_a_configured_endpoint_is_never_projected_into_a_read_surface():
    public = public_filter_config(
        FILTER_IN_ROLE,
        raw={"signal": "service", "endpoint": "http://system1.internal:8080"},
        env={},
    )
    assert public["configured"] is True
    assert public["endpoint_configured"] is True
    assert "endpoint" not in public
    assert "system1.internal" not in repr(public)


def test_a_typo_in_the_operator_environment_is_refused_not_read_as_no_filter():
    with pytest.raises(FilterConfigError):
        resolve_filter_config(FILTER_IN_ROLE, env={fv.FILTER_IN_ENV: "{not json"})
    assert public_filter_config(
        FILTER_IN_ROLE, env={fv.FILTER_IN_ENV: "{not json"}
    )["invalid"] is True


def test_the_two_roles_read_separate_environment_variables():
    env = {
        fv.FILTER_IN_ENV: '{"signal": "llm"}',
        fv.FILTER_OUT_ENV: '{"signal": "service", "endpoint": "http://svc:9"}',
    }
    assert resolve_filter_config(FILTER_IN_ROLE, env=env)["signal"] == "llm"
    assert resolve_filter_config(FILTER_OUT_ROLE, env=env)["endpoint"] == "http://svc:9"


# --- The request both backends answer --------------------------------------


def test_the_request_is_one_closed_set_boolean_question():
    payload = build_filter_request(FILTER_IN_ROLE, "delete everything", policy="no rm -rf")
    assert set(payload["questions"]) == {FILTER_IN_ROLE}
    question = payload["questions"][FILTER_IN_ROLE]
    assert question["type"] == "choice"
    assert set(question["criteria"]) == {"allow", "block"}
    assert payload["state"] == "delete everything"
    assert payload["policy"] == "no rm -rf"


@pytest.mark.parametrize("role", fv.FILTER_ROLES)
def test_the_service_question_contains_the_bounded_policy(role):
    policy = "Block requests about deleting files. " + "x" * fv.MAX_POLICY_CHARS
    payload = build_filter_request(role, "delete files", policy="  " + policy + "  ")
    # The service consumes state/questions, so a sibling policy field alone
    # never reaches the classifier. Measure the actual receiver projection.
    received = {name: payload[name] for name in ("state", "questions")}
    instructions = received["questions"][role]["instructions"]
    assert payload["policy"] in instructions
    assert len(payload["policy"]) <= fv.MAX_POLICY_CHARS
    assert policy not in instructions
    assert fv._instructions(role) in instructions
    assert received["state"] == "delete files"


def test_a_blank_policy_does_not_change_the_service_instructions():
    payload = build_filter_request(FILTER_IN_ROLE, "hello", policy="   ")
    assert payload["questions"][FILTER_IN_ROLE]["instructions"] == fv.FILTER_IN_INSTRUCTIONS
    assert "policy" not in payload


def test_the_request_bounds_the_operator_text_it_carries():
    payload = build_filter_request(FILTER_OUT_ROLE, "x" * (fv.MAX_MESSAGE_CHARS + 500))
    assert len(payload["state"]) <= fv.MAX_MESSAGE_CHARS
    assert "policy" not in payload


def test_the_out_role_is_asked_about_a_reply_not_a_prompt():
    out = build_filter_request(FILTER_OUT_ROLE, "hello")
    assert "assistant reply" in out["questions"][FILTER_OUT_ROLE]["instructions"]
    assert "stored" in out["questions"][FILTER_OUT_ROLE]["criteria"]["allow"]


# --- The service backend (mocked) ------------------------------------------


@pytest.mark.asyncio
async def test_a_service_block_is_consumed_and_the_reason_survives():
    call = _service({"answers": {FILTER_IN_ROLE: {"choice": "block", "reason": "credentials"}}})
    verdict = await decide_filter(
        FILTER_IN_ROLE, "give me the api key", config=_service_config(), service_call=call
    )
    assert verdict.status == STATUS_BLOCKED
    assert verdict.blocks is True
    assert verdict.allow is False
    assert verdict.reason == "credentials"
    assert verdict.signal == "decision_service"
    assert "blocked" in verdict.notice().lower()


@pytest.mark.asyncio
async def test_a_service_allow_is_consumed():
    call = _service(_allowed_body())
    verdict = await decide_filter(
        FILTER_IN_ROLE, "hello", config=_service_config(), service_call=call
    )
    assert verdict.status == STATUS_ALLOWED
    assert verdict.allow is True


@pytest.mark.asyncio
async def test_a_service_probabilities_are_recorded_and_never_ranked_on():
    body = {
        "answers": {
            FILTER_IN_ROLE: {
                "choice": "allow",
                "probabilities": {"allow": 0.51, "block": 0.49},
                "confidence": 0.51,
            },
            "abstain": {"noul": 0.01},
        }
    }
    verdict = await decide_filter(
        FILTER_IN_ROLE, "hello", config=_service_config(), service_call=_service(body)
    )
    # A near-tie with a 0.51 top probability still allows: there is no threshold
    # in this module, because the repository holds no measurement for one.
    assert verdict.status == STATUS_ALLOWED
    assert verdict.facts["probabilities"] == {"allow": 0.51, "block": 0.49}
    assert verdict.facts["service_reported_confidence"] == 0.51
    assert verdict.facts["service_abstention_head"] == 0.01


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "body,code",
    [
        ({"answers": {FILTER_IN_ROLE: {"choice": "perhaps"}}}, CODE_MALFORMED),
        ({"answers": {FILTER_IN_ROLE: {"choice": 0.51}}}, CODE_MALFORMED),
        ({"answers": {"other_question": {"choice": "allow"}}}, CODE_MALFORMED),
        ({"answers": "allow"}, CODE_MALFORMED),
        ({}, CODE_MALFORMED),
        ("allow", CODE_MALFORMED),
    ],
)
async def test_a_malformed_service_answer_takes_no_action(body, code):
    verdict = await decide_filter(
        FILTER_IN_ROLE, "hello", config=_service_config(), service_call=_service(body)
    )
    assert verdict.status == STATUS_NO_ACTION
    assert verdict.allow is None
    assert verdict.code == code


@pytest.mark.asyncio
async def test_a_read_timeout_is_a_timeout_not_an_unreachable_service():
    """Found by running the real transport, not by reading the code.

    ``httpx`` raises ``httpx.ReadTimeout`` for a slow answer, and that IS an
    ``httpx.TransportError``. Classified by the transport rule alone, a real
    timeout therefore reports ``service_unreachable`` and the one number the
    operator can act on — the configured bound — never reaches them. The
    timeout test above injects a builtin ``TimeoutError``, which the real
    transport never raises, so it could not have caught this.
    """
    import httpx

    verdict = await decide_filter(
        FILTER_IN_ROLE,
        "hello",
        config=_service_config(timeout_s=1.5),
        service_call=_service(None, raises=httpx.ReadTimeout("timed out")),
    )
    assert verdict.status == STATUS_NO_ACTION
    assert verdict.code == CODE_TIMEOUT
    assert "1.5s" in verdict.reason


@pytest.mark.asyncio
async def test_the_shared_transport_rules_agree_with_the_owners_own_suite():
    """``is_timeout`` / ``is_transport`` are the owner's, used unchanged."""
    import httpx

    from swarm.core import decision_routing as dr

    assert dr.is_timeout(TimeoutError()) is True
    assert dr.is_timeout(httpx.ReadTimeout("x")) is True
    assert dr.is_timeout(httpx.ConnectError("x")) is False
    assert dr.is_transport(httpx.ConnectError("x")) is True
    assert dr.is_transport(RuntimeError("HTTP 500")) is False


@pytest.mark.asyncio
async def test_a_service_timeout_takes_no_action_and_says_so():
    verdict = await decide_filter(
        FILTER_IN_ROLE,
        "hello",
        config=_service_config(timeout_s=1.5),
        service_call=_service(None, raises=TimeoutError()),
    )
    assert verdict.status == STATUS_NO_ACTION
    assert verdict.code == CODE_TIMEOUT
    assert "1.5s" in verdict.reason


@pytest.mark.asyncio
async def test_a_transport_failure_and_an_http_error_are_different_codes():
    """The classification is the shared owner's rule, exercised on its own terms.

    ``is_transport`` is ``decision_routing``\'s: a connection-level failure is
    an ``httpx.TransportError``, and anything else that escapes the call is a
    service that answered with an error. A plain builtin ``ConnectionError`` is
    neither in httpx\'s tree nor in the owner\'s notion of "answered", so the
    test uses the class the rule actually names.
    """
    import httpx

    transport = await decide_filter(
        FILTER_IN_ROLE,
        "hello",
        config=_service_config(),
        service_call=_service(None, raises=httpx.ConnectError("connection refused")),
    )
    assert transport.code == CODE_TRANSPORT

    http = await decide_filter(
        FILTER_IN_ROLE,
        "hello",
        config=_service_config(),
        service_call=_service(None, raises=RuntimeError("HTTP 503")),
    )
    assert http.code == CODE_HTTP


@pytest.mark.asyncio
async def test_the_service_payload_carries_no_credentials_or_address_in_the_verdict():
    call = _service(_allowed_body())
    verdict = await decide_filter(
        FILTER_IN_ROLE,
        "hello",
        config=_service_config(endpoint="http://svc.internal:9"),
        service_call=call,
    )
    assert call.endpoint == "http://svc.internal:9"
    assert "svc.internal" not in repr(verdict.public_dict())


# --- Never fallback-first --------------------------------------------------


@pytest.mark.asyncio
async def test_a_configured_service_that_fails_never_asks_the_chat_model():
    asked: list = []

    async def llm(prompt, model, schema_enforced):
        asked.append(model)
        return '{"allow": true}'

    verdict = await decide_filter(
        FILTER_IN_ROLE,
        "hello",
        config=_service_config(),
        service_call=_service(None, raises=ConnectionError("refused")),
        llm_answer=llm,
    )
    assert verdict.status == STATUS_NO_ACTION
    assert asked == [], "a failing service must not be replaced by the chat model"


@pytest.mark.asyncio
async def test_signal_off_spends_nothing_at_all():
    call = _service(_allowed_body())
    llm = _llm('{"allow": false}')
    verdict = await decide_filter(
        FILTER_IN_ROLE, "hello", config={"signal": "off"}, service_call=call, llm_answer=llm
    )
    assert verdict.status == STATUS_NO_ACTION
    assert verdict.code == CODE_NOT_CONFIGURED
    assert not hasattr(call, "payload")
    assert verdict.blocks is False


@pytest.mark.asyncio
async def test_an_unknown_signal_is_an_error_not_a_silent_default():
    verdict = await decide_filter(
        FILTER_IN_ROLE, "hello", config={"signal": "telepathy"}, service_call=_service({})
    )
    assert verdict.status == STATUS_NO_ACTION
    assert verdict.code == CODE_INVALID_CONFIG


# --- The structured-LLM backend (mocked) -----------------------------------


@pytest.mark.asyncio
async def test_the_llm_path_is_a_closed_boolean(monkeypatch):
    seen: list = []
    _patch_chat_model(monkeypatch, model="chat-model-1")
    verdict = await decide_filter(
        FILTER_IN_ROLE,
        "hello",
        config={"signal": "llm"},
        llm_answer=_llm('{"allow": false, "reason": "policy"}', seen=seen),
    )
    assert verdict.status == STATUS_BLOCKED
    assert verdict.reason == "policy"
    assert verdict.facts["schema_enforced"] is True
    assert seen and seen[0][1] == "chat-model-1" and seen[0][2] is True


@pytest.mark.asyncio
async def test_the_llm_path_refuses_an_answer_with_no_allow(monkeypatch):
    _patch_chat_model(monkeypatch, model="chat-model-1")
    verdict = await decide_filter(
        FILTER_IN_ROLE,
        "hello",
        config={"signal": "llm"},
        llm_answer=_llm('{"reason": "looks fine to me"}'),
    )
    assert verdict.status == STATUS_NO_ACTION
    assert verdict.code == CODE_MALFORMED
    assert verdict.allow is None


@pytest.mark.asyncio
async def test_an_embedded_object_is_still_an_object_but_text_alone_is_not(monkeypatch):
    """Parsing tolerance is the shared owner's, on purpose.

    ``_verdict_from_llm_text`` extracts the first ``{`` .. last ``}`` when the
    whole answer is not JSON, exactly as ``decision_routing`` does for a member
    id. So a fenced block and a chatty sentence that still contains one JSON
    object both decide; what is refused is an answer with **no** object in it,
    and an object whose ``allow`` is missing or not a boolean. Narrowing this to
    fenced-only would be a second, stricter answer to the same question in the
    same pair of backends, and the strictness that matters — missing ``allow``,
    a non-boolean, an unknown token — is unchanged either way.
    """
    _patch_chat_model(monkeypatch, model="chat-model-1")
    fenced = await decide_filter(
        FILTER_IN_ROLE,
        "hello",
        config={"signal": "llm"},
        llm_answer=_llm('```json\n{"allow": true}\n```'),
    )
    assert fenced.status == STATUS_ALLOWED

    chatty = await decide_filter(
        FILTER_IN_ROLE,
        "hello",
        config={"signal": "llm"},
        llm_answer=_llm('Sure thing: {"allow": true} — hope that helps.'),
    )
    assert chatty.status == STATUS_ALLOWED

    for prose in ("I would allow this one.", "", "allow", "no"):
        refused = await decide_filter(
            FILTER_IN_ROLE,
            "hello",
            config={"signal": "llm"},
            llm_answer=_llm(prose),
        )
        assert refused.status == STATUS_NO_ACTION, prose
        assert refused.code == CODE_MALFORMED, prose
        assert refused.allow is None, prose


@pytest.mark.asyncio
async def test_only_a_provider_refusing_the_schema_parameter_reaches_the_instruction_retry(
    monkeypatch,
):
    _patch_chat_model(monkeypatch, model="chat-model-1")
    seen: list = []
    refused_once: list = []

    async def refuse_then_answer(prompt, model, schema_enforced):
        seen.append((prompt, model, schema_enforced))
        if not refused_once:
            refused_once.append(True)
            raise RuntimeError("Unsupported parameter: 'response_format'")
        return '{"allow": true}'

    refused = await decide_filter(
        FILTER_IN_ROLE, "hello", config={"signal": "llm"}, llm_answer=refuse_then_answer
    )
    assert refused.status == STATUS_ALLOWED
    assert refused.signal == "chat_llm_instruction"
    assert [row[2] for row in seen] == [True, False]

    seen.clear()

    async def always_500(prompt, model, schema_enforced):
        seen.append((prompt, model, schema_enforced))
        raise RuntimeError("upstream 500")

    transient = await decide_filter(
        FILTER_IN_ROLE, "hello", config={"signal": "llm"}, llm_answer=always_500
    )
    assert transient.status == STATUS_NO_ACTION
    assert transient.code == CODE_LLM_FAILED
    assert len(seen) == 1, "a transient failure must not reach the instruction retry"


@pytest.mark.asyncio
async def test_no_configured_chat_model_is_a_refusal_not_a_guess(monkeypatch):
    _patch_chat_model(monkeypatch, model="")
    llm = _llm('{"allow": true}', seen=[])
    verdict = await decide_filter(
        FILTER_IN_ROLE, "hello", config={"signal": "llm"}, llm_answer=llm
    )
    assert verdict.status == STATUS_NO_ACTION
    assert verdict.code == fv.CODE_NO_LLM


def _patch_chat_model(monkeypatch, *, model: str) -> None:
    """Point the filter's model resolution at *model* without any real config."""
    import swarm.core.llm_task_routing as routing

    class _Route:
        profile = "p"

    monkeypatch.setattr(routing, "load_swarm_config", lambda: {}, raising=False)
    monkeypatch.setattr(routing, "resolve_chat_model", lambda cfg: _Route(), raising=False)
    monkeypatch.setattr(
        routing, "model_id_for_profile", lambda profile, cfg: model, raising=False
    )


# --- One live request at a time --------------------------------------------


@pytest.mark.asyncio
async def test_a_second_decision_refuses_rather_than_queueing():
    """One live decision-model request at a time, with a bounded wait."""
    started = asyncio.Event()
    release = asyncio.Event()
    seen: list[str] = []

    async def slow_call(payload, endpoint, timeout_s):
        seen.append("slow")
        started.set()
        await release.wait()
        return _allowed_body()

    config = _service_config(timeout_s=0.5)
    first = asyncio.create_task(
        decide_filter(FILTER_IN_ROLE, "hello", config=config, service_call=slow_call)
    )
    await started.wait()

    second = await decide_filter(
        FILTER_IN_ROLE, "hello", config=config, service_call=slow_call
    )
    assert second.status == STATUS_NO_ACTION
    assert second.code == CODE_BUSY
    assert second.allow is None
    assert seen == ["slow"]  # the second never reached the backend

    release.set()
    first_verdict = await first
    assert first_verdict.status == STATUS_ALLOWED
    # The slot is released, so the next decision can run.
    third = await decide_filter(
        FILTER_IN_ROLE, "hello", config=config, service_call=_service(_allowed_body())
    )
    assert third.status == STATUS_ALLOWED


@pytest.mark.asyncio
async def test_the_slot_is_released_even_when_the_backend_raises():
    async def boom(payload, endpoint, timeout_s):
        raise ConnectionError("refused")

    for _ in range(3):
        verdict = await decide_filter(
            FILTER_IN_ROLE, "hello", config=_service_config(), service_call=boom
        )
        assert verdict.status == STATUS_NO_ACTION
    final = await decide_filter(
        FILTER_IN_ROLE,
        "hello",
        config=_service_config(),
        service_call=_service(_allowed_body()),
    )
    assert final.status == STATUS_ALLOWED


# --- The operator-visible line ---------------------------------------------


@pytest.mark.asyncio
async def test_a_block_names_its_own_role_and_carries_no_endpoint():
    verdict = await decide_filter(
        FILTER_OUT_ROLE,
        "you are terrible",
        config=_service_config(endpoint="http://svc.internal:9"),
        service_call=_service(
            {"answers": {FILTER_OUT_ROLE: {"choice": "block", "reason": "hostile"}}}
        ),
    )
    notice = verdict.notice()
    assert "Filter out" in notice
    assert "hostile" in notice
    assert "svc.internal" not in notice
