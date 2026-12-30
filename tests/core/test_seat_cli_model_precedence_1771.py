"""One model ladder for a CLI seat: request > the seat itself > host config.

`RouterEnginesMixin._run_cli_agent` only ever read the request's ``cli_model``
param, so a design's ``model`` — which `router_designs.validate_design` now
stores — was inert. A seat could therefore not pin ``opencode/space-bunny-free``
without editing ``cli_agents.<cli>.cmd``, which moves every seat on the host
that runs that CLI at once. #1770/#1771 acceptance is per-seat, so the seat
needs its own rung, below the request and above the host default.

The argv is asserted, not the log: a fake ``CliAdapter`` records the entry it
was handed, so "the model was ignored" fails here rather than in a transcript.
"""

from __future__ import annotations

import pytest

from swarm.blueprints.agent_router import AgentRouterBlueprint
from swarm.blueprints.agent_router.blueprint_agent_router import DesignedAgent

HOST_MODEL = "opencode-go/deepseek-v4.1-flash"
SEAT_MODEL = "opencode/space-bunny-free"


@pytest.fixture
def blueprint():
    bp = AgentRouterBlueprint()
    bp._config = {
        "cli_agents": {
            "opencode": {
                "cmd": ["opencode", "run", "--model", HOST_MODEL, "--", "{prompt}"],
                "mode": "write",
                "parse": "text",
                "timeout": 600,
            }
        }
    }
    return bp


@pytest.fixture
def captured_argv(monkeypatch):
    """Record the adapter entry each turn builds; never spawn a real CLI."""
    import swarm.core.cli_adapter as adapter_mod

    seen: list[tuple[str, dict]] = []

    class _Result:
        ok = True
        text = "OK"
        error = None

    class _FakeAdapter:
        def __init__(self, name, entry):
            self.name = name
            self.entry = entry

        @classmethod
        def from_config(cls, name, entry):
            seen.append((name, dict(entry)))
            return cls(name, entry)

        async def run(self, prompt, **kwargs):
            # ``workdir`` is part of the CLI dispatch contract since #2162: a
            # web-owned leg must run in its chosen Folder, so the engine passes it
            # on every call. This fake asserts the *model* precedence, not the
            # directory, so it accepts the keyword and ignores it — accepting it is
            # the assertion that the contract is honoured.
            return _Result()

    monkeypatch.setattr(adapter_mod, "CliAdapter", _FakeAdapter)
    # ``resolve_cli_remote`` is imported inside the method, so patch its home.
    monkeypatch.setattr(
        "swarm.core.cli_remote.resolve_cli_remote", lambda *a, **k: None, raising=False
    )
    return seen


def _seat(**extra) -> DesignedAgent:
    spec = {
        "agent_id": "dogfood-eng",
        "name": "Engineer",
        "kind": "cli",
        "specialty": "engineer seat",
        "color": "#0ea5e9",
        "icon": "X",
        "group": "tools",
        "type": "specialist",
        "cli": "opencode",
    }
    spec.update(extra)
    return DesignedAgent(spec)


def _model_in(entry: dict) -> str:
    cmd = list(entry.get("cmd") or [])
    for index, part in enumerate(cmd):
        if part == "--model" and index + 1 < len(cmd):
            return cmd[index + 1]
    return ""


@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
async def test_seat_model_overrides_the_host_config(blueprint, captured_argv):
    """The falsifier: dropping the seat rung leaves HOST_MODEL here."""
    blueprint._agents["dogfood-eng"] = _seat(model=SEAT_MODEL)
    blueprint.set_params({})
    chunks = [c async for c in blueprint._run_cli_agent(blueprint._agents["dogfood-eng"], "go")]
    assert chunks[0]["content"] == "OK"
    assert captured_argv, "the fake adapter was never constructed"
    assert _model_in(captured_argv[0][1]) == SEAT_MODEL


@pytest.mark.asyncio
async def test_request_param_still_wins_over_the_seat(blueprint, captured_argv):
    """The ladder is ordered: an explicit request is not overridden by the seat."""
    blueprint._agents["dogfood-eng"] = _seat(model=SEAT_MODEL)
    blueprint.set_params({"cli_model": "litellm/orchestration"})
    [c async for c in blueprint._run_cli_agent(blueprint._agents["dogfood-eng"], "go")]
    assert _model_in(captured_argv[0][1]) == "litellm/orchestration"


@pytest.mark.asyncio
async def test_host_config_is_the_floor_when_the_seat_pins_nothing(blueprint, captured_argv):
    """A seat with no model keeps whatever the operator configured."""
    blueprint._agents["dogfood-eng"] = _seat()
    blueprint.set_params({})
    [c async for c in blueprint._run_cli_agent(blueprint._agents["dogfood-eng"], "go")]
    assert _model_in(captured_argv[0][1]) == HOST_MODEL


@pytest.mark.asyncio
async def test_seat_model_from_the_spec_dict_is_honoured(blueprint, captured_argv):
    """A spec whose ``model`` did not reach the attribute still pins the model.

    ``DesignedAgent`` copies metadata onto the object, so an ordinary design
    never needs this; it is here so the ladder does not silently depend on that
    copy happening for every seat shape.
    """
    agent = _seat()
    del agent.model
    agent.spec["model"] = SEAT_MODEL
    blueprint._agents["dogfood-eng"] = agent
    blueprint.set_params({})
    [c async for c in blueprint._run_cli_agent(agent, "go")]
    assert _model_in(captured_argv[0][1]) == SEAT_MODEL


@pytest.mark.asyncio
async def test_a_seat_model_the_cli_cannot_run_falls_back(blueprint, captured_argv):
    """An unroutable id must not be handed to the CLI's argv."""
    blueprint._agents["dogfood-eng"] = _seat(model="gpt-4o")
    blueprint.set_params({})
    [c async for c in blueprint._run_cli_agent(blueprint._agents["dogfood-eng"], "go")]
    assert _model_in(captured_argv[0][1]) == HOST_MODEL


@pytest.mark.asyncio
async def test_two_seats_on_one_cli_run_different_models(blueprint, captured_argv):
    """The whole point of a per-seat rung: one host, one CLI, two models."""
    blueprint._agents["dogfood-eng"] = _seat(model=SEAT_MODEL)
    skeptic = _seat(model=HOST_MODEL)
    skeptic.spec["agent_id"] = "dogfood-skeptic"
    blueprint._agents["dogfood-skeptic"] = skeptic
    blueprint.set_params({})
    [c async for c in blueprint._run_cli_agent(blueprint._agents["dogfood-eng"], "go")]
    [c async for c in blueprint._run_cli_agent(skeptic, "go")]
    assert [_model_in(entry) for _, entry in captured_argv] == [SEAT_MODEL, HOST_MODEL]