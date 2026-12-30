"""REQ-156: sdlc_handoff blueprint wires example graph edges."""

from __future__ import annotations

import pytest

from swarm.blueprints.common.unavailable_seat import NO_MODEL_TURN_LEAD
from swarm.blueprints.sdlc_handoff.blueprint_sdlc_handoff import SdlcHandoffBlueprint
from swarm.core.blueprint_discovery import discover_blueprints
from swarm.core.handoff_graph import (
    PIPELINE_GRAPH_ID,
    SKEPTIC_LOOP_GRAPH_ID,
    live_edges,
)


async def _collect(gen):
    return [c async for c in gen]


def _final(chunks):
    for c in chunks:
        msgs = c.get("messages") if isinstance(c, dict) else None
        if msgs and msgs[0].get("content"):
            return msgs[0]["content"]
    return None


async def _ask(bp, content, params=None):
    if params:
        merged = dict(bp._params)
        merged.update(params)
        bp.set_params(merged)
    return _final(await _collect(bp.run([{"role": "user", "content": content}])))


def test_sdlc_handoff_is_discoverable():
    found = discover_blueprints("src/swarm/blueprints")
    assert "sdlc_handoff" in found
    assert "sdlc-handoff" in found
    meta = found["sdlc_handoff"]["metadata"]
    assert "handoff" in (meta.get("description") or "").lower()


def test_pipeline_variant_wires_one_way_edges():
    bp = SdlcHandoffBlueprint(config={"llm": {}, "sdlc_handoff": {"variant": "pipeline"}})
    graph = bp.graph()
    assert graph.id == PIPELINE_GRAPH_ID
    agents = bp._build_agents()
    edges = live_edges(agents, channel="handoff")
    assert edges == {("ba", "engineer"), ("engineer", "tester")}
    assert ("ba", "tester") not in edges
    assert graph.outgoing("tester", channel="handoff") == ()


def test_skeptic_loop_variant_wires_punt_back():
    bp = SdlcHandoffBlueprint(
        config={"llm": {}, "sdlc_handoff": {"variant": "skeptic_loop"}}
    )
    graph = bp.graph()
    assert graph.id == SKEPTIC_LOOP_GRAPH_ID
    agents = bp._build_agents()
    edges = live_edges(agents, channel="handoff")
    assert ("skeptic", "engineer") in edges
    assert ("tester", "skeptic") in edges
    assert ("ba", "tester") not in edges


@pytest.mark.asyncio
async def test_run_prints_pipeline_edges(monkeypatch):
    monkeypatch.setenv("SWARM_TEST_MODE", "1")
    bp = SdlcHandoffBlueprint(config={"llm": {}})
    out = await _ask(bp, "graph")
    assert "ba -> engineer" in out
    assert "engineer -> tester" in out
    assert "ba -> tester" not in out
    assert "CLI and remote" in out


@pytest.mark.asyncio
async def test_run_variant_switch_prints_skeptic_edge(monkeypatch):
    monkeypatch.setenv("SWARM_TEST_MODE", "1")
    bp = SdlcHandoffBlueprint(config={"llm": {}})
    out = await _ask(bp, "variant skeptic_loop")
    assert "skeptic -> engineer" in out
    assert "circular-skeptic" in out


def _profile_config():
    return {
        "llm": {
            "local": {
                "provider": "openai",
                "model": "auxiliary",
                "base_url": "http://198.51.100.30:8000/v1",
                "api_key": "test-key",
            }
        },
        "settings": {"default_llm_profile": "local"},
    }


class _FakeRunner:
    """Answers the graph run, or fails it the way an unreachable provider would.

    The seat used to call ``AsyncOpenAI.chat.completions.create`` directly, so
    these two tests drove it through a fake provider client. The seat now runs its
    declared graph through ``Runner.run`` and reaches the provider that way, so the
    fake moved with it — the requirement each test protects is unchanged, only the
    seam it is exercised at.
    """

    output: str | None = None
    error: Exception | None = None
    seen: list[dict] = []

    @classmethod
    def reset(cls, *, output=None, error=None):
        cls.output = output
        cls.error = error
        cls.seen = []

    @classmethod
    async def run(cls, starting_agent, *args, **kwargs):
        cls.seen.append({"agent": getattr(starting_agent, "name", None)})
        if cls.error is not None:
            raise cls.error
        return type("_Result", (), {"final_output": cls.output, "last_agent": None})()


def _install_runner(monkeypatch, *, output=None, error=None):
    _FakeRunner.reset(output=output, error=error)
    monkeypatch.setattr(
        "swarm.blueprints.sdlc_handoff.blueprint_sdlc_handoff.Runner",
        _FakeRunner,
    )
    return _FakeRunner


@pytest.mark.asyncio
async def test_ba_chat_calls_saved_profile_not_echo(monkeypatch):
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    _install_runner(monkeypatch, output="Acceptance criteria: user can log in.")
    bp = SdlcHandoffBlueprint(config=_profile_config())
    bp.set_params({"target": "ba"})
    user = "Write a user story for login unique-ba-echo-probe"
    out = await _ask(bp, user)
    assert out == "Acceptance criteria: user can log in."
    assert user not in out
    assert "falling back to echo" not in out
    # The saved profile is still what answers: the model on the seat, and the
    # client it was built from, both come from the configured profile.
    model = bp._build_agents()["ba"].model
    assert getattr(model, "model", None) == "auxiliary"
    client = getattr(model, "_client", None)
    assert "198.51.100.30" in str(getattr(client, "base_url", ""))


@pytest.mark.asyncio
async def test_ba_chat_unreachable_llm_is_honest_error_not_echo(monkeypatch):
    """An unreachable provider must name the failure, not answer something.

    The requirement is unchanged from when this test was written — never echo,
    never "falling back to echo" — but the *shape* of the honest error is now the
    shared refusal (:mod:`swarm.blueprints.common.unavailable_seat`) rather than a
    bespoke sentence, so a failed turn reads the same on every seat.
    """
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    _install_runner(monkeypatch, error=RuntimeError("connection refused"))
    bp = SdlcHandoffBlueprint(config=_profile_config())
    probe = "unique-ba-echo-probe-unreachable"
    out = await _ask(bp, probe)
    assert probe not in out
    assert "falling back to echo" not in out.lower()
    assert out.startswith(NO_MODEL_TURN_LEAD)
    assert "connection refused" in out


def _pgpt_config():
    return {
        "llm": {
            "pgpt": {
                "provider": "privategpt",
                "model": "auto",
                "base_url": "http://198.51.100.31:8001",
                "api_key": "",
            }
        },
        "settings": {"default_llm_profile": "pgpt"},
    }


def test_graph_model_works_with_privategpt_profile(monkeypatch):
    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    bp = SdlcHandoffBlueprint(config=_pgpt_config())
    model_name, kwargs = bp._llm_client_kwargs()
    assert model_name == "auto"
    assert kwargs["base_url"] == "http://198.51.100.31:8001"
    assert bp._graph_model() is not None


@pytest.mark.asyncio
async def test_dynamic_team_run_privategpt_profile(monkeypatch):
    from swarm.blueprints.dynamic_team.blueprint_dynamic_team import DynamicTeamBlueprint

    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    seen = {}

    async def fake_create(**kw):
        seen.update(kw)
        return "  pgpt says hi  "

    monkeypatch.setattr("swarm.core.privategpt_client.async_create_message", fake_create)
    bp = DynamicTeamBlueprint(blueprint_id="t", config=_pgpt_config())
    msgs = [{"role": "user", "content": "hi"}]
    chunks = await _collect(bp.run(msgs))
    assert chunks == [{"messages": [{"role": "assistant", "content": "pgpt says hi"}]}]
    assert seen["base_url"] == "http://198.51.100.31:8001"
    assert seen["messages"] == msgs
