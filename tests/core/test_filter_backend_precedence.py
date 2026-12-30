"""A configured filter backend is consumed on the bound-seat turn path.

All answers are injected contract doubles, never categorizer accuracy evidence.
"""

import asyncio
import json

import pytest

from swarm.core import filter_dispatch as fd
from swarm.core import filter_verdict as fv


@pytest.mark.asyncio
@pytest.mark.parametrize("role", fv.FILTER_ROLES)
async def test_a_bound_seat_uses_the_explicit_service_and_never_falls_back(role):
    calls = []

    async def seat_answer(*_args):
        calls.append("seat")
        return True

    async def service(payload, endpoint, timeout):
        calls.append("service")
        assert endpoint == "http://categorizer.invalid"
        assert timeout > 0
        assert payload["state"] == "delete files"
        assert "Block file deletion." in payload["questions"][role]["instructions"]
        return {"answers": {role: {"choice": "block"}}}

    found = fd.FilterDispatch(role=role, filter_id="filter", seat=object())
    verdict = await fd.check_filter(
        role,
        seat_id="worker",
        messages=[
            {
                "role": "user" if role == fv.FILTER_IN_ROLE else "assistant",
                "content": "delete files",
            }
        ],
        params={
            "filter_in_policy": "Block file deletion.",
            "filter_out_policy": "Block file deletion.",
        },
        env={
            fv.FILTER_IN_ENV
            if role == fv.FILTER_IN_ROLE
            else fv.FILTER_OUT_ENV: json.dumps(
                {"signal": "service", "endpoint": "http://categorizer.invalid"}
            )
        },
        dispatch=found,
        seat_answer=seat_answer,
        service_call=service,
    )
    assert calls == ["service"]
    assert verdict.blocks_turn
    assert verdict.signal == "decision_service"


@pytest.mark.asyncio
async def test_unconfigured_backend_keeps_the_bound_seat_answer():
    calls = []

    async def seat_answer(*_args):
        calls.append("seat")
        return False

    verdict = await fd.check_filter(
        fv.FILTER_IN_ROLE,
        seat_id="worker",
        messages=[{"role": "user", "content": "hello"}],
        dispatch=fd.FilterDispatch(
            role=fv.FILTER_IN_ROLE, filter_id="filter", seat=object()
        ),
        env={},
        seat_answer=seat_answer,
    )
    assert calls == ["seat"]
    assert verdict.blocks_turn
    assert verdict.signal == "filter_seat"


@pytest.mark.asyncio
async def test_ambiguous_role_cannot_be_bypassed_by_a_configured_service():
    async def service(*_args):
        raise AssertionError("unresolved rig must never call the service")

    verdict = await fd.check_filter(
        fv.FILTER_IN_ROLE,
        seat_id="worker",
        messages=[{"role": "user", "content": "hello"}],
        dispatch=fd.FilterDispatch(role=fv.FILTER_IN_ROLE, error="ambiguous_role"),
        env={
            fv.FILTER_IN_ENV: json.dumps(
                {"signal": "service", "endpoint": "http://categorizer.invalid"}
            )
        },
        service_call=service,
    )
    assert verdict.code == fv.CODE_NOT_CONSULTABLE
    assert verdict.blocks_turn


@pytest.mark.asyncio
async def test_a_bound_seat_does_not_mask_an_invalid_backend():
    async def seat_answer(*_args):
        raise AssertionError("invalid explicit configuration must not invoke the seat")

    verdict = await fd.check_filter(
        fv.FILTER_IN_ROLE,
        seat_id="worker",
        dispatch=fd.FilterDispatch(role=fv.FILTER_IN_ROLE, seat=object()),
        env={fv.FILTER_IN_ENV: '{"signal":"unknown"}'},
        seat_answer=seat_answer,
    )
    assert verdict.code == fv.CODE_INVALID_CONFIG
    assert verdict.blocks_turn


@pytest.mark.asyncio
async def test_a_service_timeout_does_not_invoke_the_bound_seat():
    async def seat_answer(*_args):
        raise AssertionError("service failure must not switch to the seat")

    async def service(*_args):
        raise TimeoutError

    verdict = await fd.check_filter(
        fv.FILTER_IN_ROLE,
        seat_id="worker",
        dispatch=fd.FilterDispatch(role=fv.FILTER_IN_ROLE, seat=object()),
        env={
            fv.FILTER_IN_ENV: '{"signal":"service","endpoint":"http://categorizer.invalid"}'
        },
        seat_answer=seat_answer,
        service_call=service,
    )
    assert verdict.code == fv.CODE_TIMEOUT
    assert verdict.allow is None


@pytest.mark.asyncio
async def test_explicit_llm_uses_the_configured_model_instead_of_the_bound_seat(
    monkeypatch,
):
    from swarm.core import llm_task_routing as routing

    monkeypatch.setattr(routing, "load_swarm_config", lambda: {})
    monkeypatch.setattr(
        routing,
        "resolve_chat_model",
        lambda _config: type("Route", (), {"profile": "configured"})(),
    )
    monkeypatch.setattr(
        routing,
        "model_id_for_profile",
        lambda _profile, _config: "configured-chat-model",
    )
    calls = []

    async def seat_answer(*_args):
        raise AssertionError("explicit LLM must not switch to the seat")

    async def llm(_prompt, model, enforced):
        calls.append((model, enforced))
        return '{"allow": false}'

    verdict = await fd.check_filter(
        fv.FILTER_IN_ROLE,
        seat_id="worker",
        dispatch=fd.FilterDispatch(role=fv.FILTER_IN_ROLE, seat=object()),
        env={fv.FILTER_IN_ENV: '{"signal":"llm"}'},
        seat_answer=seat_answer,
        llm_answer=llm,
    )
    assert calls == [("configured-chat-model", True)]
    assert verdict.blocks_turn


@pytest.mark.asyncio
async def test_cancelled_bound_service_turn_releases_the_decision_slot():
    started = asyncio.Event()

    async def service(*_args):
        started.set()
        await asyncio.Event().wait()

    args = {
        "seat_id": "worker",
        "dispatch": fd.FilterDispatch(role=fv.FILTER_IN_ROLE, seat=object()),
        "env": {
            fv.FILTER_IN_ENV: '{"signal":"service","endpoint":"http://categorizer.invalid"}'
        },
    }
    task = asyncio.create_task(
        fd.check_filter(fv.FILTER_IN_ROLE, **args, service_call=service)
    )
    await asyncio.wait_for(started.wait(), timeout=1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    async def next_service(*_args):
        return {"answers": {fv.FILTER_IN_ROLE: {"choice": "block"}}}

    verdict = await fd.check_filter(
        fv.FILTER_IN_ROLE, **args, service_call=next_service
    )
    assert verdict.blocks_turn
