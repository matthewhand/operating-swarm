"""Mixed CLI rosters: a Codex lead dispatching to agy, opencode and grok seats.

The point of these is that dispatch goes through the OS's own owner —
``team_roster_executor.execute_roster`` → ``build_registry`` →
``CliAdapter.run`` — and not through a script that shells out to the CLIs.
Each seat keeps its own adapter configuration, its own member identity in the
durable run registry, and its own cancellation.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from swarm.core import team_roster_executor as ex

# Real cwd resolution uses the isolated preferences database.
pytestmark = [pytest.mark.asyncio, pytest.mark.django_db]

ROSTER_ID = "mixed-cli-roster"
MEMBERS = ["codex", "agy", "opencode", "grok"]


def _roster(members, **extra):
    return {"id": ROSTER_ID, "name": "Mixed CLI", "members": members, **extra}


def _cli_member(name, *, display=None, role="default"):
    return {
        "id": name,
        "name": display or name.title(),
        "kind": "cli",
        "role": role,
        "source": f"cli:{name}",
    }


def _mixed_roster():
    return _roster(
        [
            _cli_member("codex", display="Codex Lead", role="engineer"),
            _cli_member("agy"),
            _cli_member("opencode"),
            _cli_member("grok"),
        ],
        chief_of_staff_id="codex",
        chief_of_staff_instructions=(
            "Compare the other seats' markers and report the odd one out."
        ),
    )


@pytest.fixture(autouse=True)
def roster(monkeypatch):
    """Put one mixed CLI team in the store for every test in this module."""
    stored = _mixed_roster()
    monkeypatch.setattr(
        ex, "resolve_roster", lambda rid: stored if rid == ROSTER_ID else None
    )
    return stored


# --------------------------------------------------------------------------- #
# Membership: real identities and harness configuration survive
# --------------------------------------------------------------------------- #


def test_a_mixed_roster_resolves_every_cli_member(roster):
    members = ex.resolve_members_for_target(roster, "all")
    assert [m["id"] for m in members] == MEMBERS
    # Every member's real identity and its harness source are preserved, so the
    # UI and the run registry can name the seat that answered.
    assert [m["name"] for m in members] == [
        "Codex Lead",
        "Agy",
        "Opencode",
        "Grok",
    ]
    assert [m["source"] for m in members] == [f"cli:{name}" for name in MEMBERS]
    assert members[0]["role"] == "engineer"


def test_every_mixed_member_is_runnable_and_dispatches_as_a_cli_seat(roster):
    targets = [ex.dispatch_target(m) for m in ex.runnable_members(roster, "all")]
    assert targets == [("cli", name) for name in MEMBERS]


def test_more_than_one_cli_member_is_a_fan_out():
    assert ex.team_send_fans_out(ROSTER_ID, "all") is True


def test_normalizing_the_member_does_not_rewrite_its_harness(roster):
    from swarm.core.team_rosters import normalize_member

    member = normalize_member(roster["members"][1])
    assert member["id"] == "agy"
    assert member["kind"] == "cli"
    assert member["source"] == "cli:agy"


# --------------------------------------------------------------------------- #
# Dispatch: through the adapter registry, not a shell script
# --------------------------------------------------------------------------- #


class _RecordingRegistry:
    """Stands in for ``CliAdapterRegistry``; records the adapter it handed out."""

    def __init__(self, config=None):
        self.config = config or {}
        self.requested: list[str] = []
        self.adapters: dict[str, object] = {}
        self.ran: list[tuple[str, str, str | None]] = []
        self.owners: list[dict[str, str] | None] = []
        self.started: list[str] = []

    def get(self, name):
        self.requested.append(name)
        return self.adapters[name]

    @classmethod
    def from_config(cls, config):
        return cls(config)


def _make_registry(reply) -> _RecordingRegistry:
    """A registry whose adapters call ``reply(name)`` — a str or an awaitable.

    ``reply`` returns the CLI's reply text; the adapter wraps it in the real
    :class:`CliResult` the executor parses, so the executor's own success and
    failure handling is under test rather than bypassed.
    """
    from swarm.core.cli_adapter import CliResult
    from swarm.core.cli_run_registry import current_run_owner

    registry = _RecordingRegistry()

    for name in MEMBERS:

        async def _run(_prompt, _name=name, **kwargs):
            registry.started.append(_name)
            registry.ran.append((_name, _prompt, kwargs.get("brief")))
            registry.owners.append(current_run_owner())
            outcome = reply(_name)
            if asyncio.iscoroutine(outcome) or isinstance(outcome, asyncio.Future):
                outcome = await outcome
            text = str(outcome or "")
            if not text.strip():
                return CliResult(name=_name, ok=False, text="", error="CLI returned no reply")
            return CliResult(name=_name, ok=True, text=text)

        registry.adapters[name] = SimpleNamespace(name=name, run=_run)

    return registry


async def _raise(message: str):
    raise RuntimeError(message)


def _await_gate(gate: asyncio.Event, text: str):
    async def _wait():
        await gate.wait()
        return text

    return _wait()


def _registry_of(monkeypatch, reply) -> _RecordingRegistry:
    """Route ``build_registry`` to a fresh recording registry."""
    registry = _make_registry(reply)

    def _build_registry(config):
        # One registry per member dispatch, but the SAME registry: recording
        # every name it was asked for is how the test proves each seat really
        # went through the adapter layer.
        registry.config = config or {}
        return registry

    monkeypatch.setattr(
        "swarm.blueprints.common.cli_fusion_support.build_registry", _build_registry
    )
    return registry


@pytest.fixture(autouse=True)
def registry_calls(monkeypatch):
    """Route ``build_registry`` to a registry whose members answer a marker.

    Autouse so no test can dispatch with the real adapter registry by forgetting
    to ask for it. Tests that want different behaviour patch over it.
    """
    return _registry_of(
        monkeypatch, lambda name: f"{name} answered: marker-{name}"
    )


async def test_every_cli_seat_is_dispatched_through_the_adapter_registry(registry_calls):
    run = await ex.execute_roster(ROSTER_ID, "all", "Report marker", config={})

    assert [r.member_id for r in run.results] == MEMBERS
    assert [r.kind for r in run.results] == ["cli"] * 4
    assert all(r.ok for r in run.results)
    assert sorted(registry_calls.requested) == sorted(MEMBERS)
    # The fan-out is concurrent, so completion order is not roster order; every
    # seat still ran exactly once.
    assert sorted(name for name, _p, _b in registry_calls.ran) == sorted(MEMBERS)


async def test_each_seat_answers_with_its_own_text():
    run = await ex.execute_roster(ROSTER_ID, "all", "Report marker", config={})
    by_id = {r.member_id: r.text for r in run.results}
    assert by_id["codex"] == "codex answered: marker-codex"
    assert by_id["grok"] == "grok answered: marker-grok"
    # The aggregation keeps every worker's answer attributable to it, and the
    # chief of staff is marked as such rather than silently promoted.
    assert "Codex Lead (Chief of Staff):\ncodex answered: marker-codex" in run.combined
    assert "Grok:\ngrok answered: marker-grok" in run.combined


async def test_the_lead_gets_the_chief_of_staff_brief(registry_calls, roster):
    # The brief rides in the member's own prompt, which is how a CLI seat
    # receives it; a worker is not the chief of staff and must not get it.
    await ex.execute_roster(ROSTER_ID, "all", "Report marker", config={})
    prompts = {name: prompt for name, prompt, _brief in registry_calls.ran}
    brief = roster["chief_of_staff_instructions"]
    assert prompts["codex"] == f"{brief}\n\nReport marker"
    assert prompts["agy"] == "Report marker"


async def test_each_worker_runs_under_its_own_member_identity(registry_calls):
    # Every worker's child process used to register under the team, so the
    # durable run registry could not say which seat produced a run.
    await ex.execute_roster(ROSTER_ID, "all", "Report marker", config={})
    agents = [owner["agent_id"] for owner in registry_calls.owners if owner]
    assert agents == MEMBERS


async def test_a_worker_inherits_the_conversation_and_user_of_the_turn(registry_calls):
    from swarm.core.cli_run_registry import bind_run_owner, reset_run_owner

    token = bind_run_owner(
        {"user_key": "u-77", "agent_id": "team", "conversation_id": "conv-9"}
    )
    try:
        await ex.execute_roster(ROSTER_ID, "all", "Report marker", config={})
    finally:
        reset_run_owner(token)
    for owner in registry_calls.owners:
        assert owner is not None
        assert owner["user_key"] == "u-77"
        assert owner["conversation_id"] == "conv-9"
    # The turn's own identity is not leaked onto the workers.
    assert "team" not in [o["agent_id"] for o in registry_calls.owners]


async def test_the_turn_owner_is_restored_inside_each_leg():
    # The owner is rebound for the dispatch, so anything the same leg does after
    # it — the status event, the streamed block — must see the turn's owner
    # again, not the worker's. Each leg runs in its own task, so the parent's
    # contextvar alone would hide a missing restore.
    from swarm.core.cli_run_registry import bind_run_owner, reset_run_owner

    observed: list[str | None] = []

    async def _on_leg_text(_fragment, _result):
        from swarm.core.cli_run_registry import current_run_owner

        owner = current_run_owner()
        observed.append(owner["agent_id"] if owner else None)

    token = bind_run_owner(
        {"user_key": "u1", "agent_id": "team", "conversation_id": "c1"}
    )
    try:
        await ex.execute_roster(
            ROSTER_ID, "all", "Report marker", config={}, on_leg_text=_on_leg_text
        )
    finally:
        reset_run_owner(token)

    assert sorted(observed) == ["team"] * len(MEMBERS)


# --------------------------------------------------------------------------- #
# Per-member failures stay attributed and never fail the roster
# --------------------------------------------------------------------------- #


async def test_one_unconfigured_seat_does_not_take_the_roster_down(monkeypatch):
    # build_registry raises for a name that is not in cli_agents. The roster
    # must survive it and say which seat was missing.
    def _build_registry(_config):
        registry = _make_registry(lambda name: f"{name} answered")
        del registry.adapters["agy"]
        return registry

    monkeypatch.setattr(
        "swarm.blueprints.common.cli_fusion_support.build_registry", _build_registry
    )
    run = await ex.execute_roster(ROSTER_ID, "all", "Report marker", config={})

    by_id = {r.member_id: r for r in run.results}
    assert by_id["agy"].ok is False
    assert "agy" in by_id["agy"].error
    assert all(by_id[name].ok for name in ("codex", "opencode", "grok"))
    assert run.any_ok is True


async def test_a_worker_error_never_reaches_the_others(monkeypatch):
    registry = _registry_of(
        monkeypatch,
        lambda name: (_raise("opencode refused the prompt") if name == "opencode" else "answered"),
    )
    run = await ex.execute_roster(ROSTER_ID, "all", "Report marker", config={})
    by_id = {r.member_id: r for r in run.results}
    assert by_id["opencode"].ok is False
    assert by_id["opencode"].status == "error"
    assert "refused" in by_id["opencode"].error
    assert by_id["codex"].ok and by_id["grok"].ok
    # The failing seat was attempted, not skipped: it is missing from the
    # answers, not from the roster.
    assert sorted(name for name, _p, _b in registry.ran) == sorted(MEMBERS)


# --------------------------------------------------------------------------- #
# Cancellation: per member, and never a competing writer
# --------------------------------------------------------------------------- #


async def test_cancelling_one_member_mid_flight_stops_only_that_leg(monkeypatch):
    gate = asyncio.Event()
    registry = _registry_of(monkeypatch, lambda name: _await_gate(gate, f"{name} answered"))
    cancel = ex.FanOutCancel()

    async def _cancel_grok_once_running() -> None:
        while "grok" not in registry.started:
            await asyncio.sleep(0)
        cancel.cancel("grok")
        gate.set()

    _task, run = await asyncio.gather(
        _cancel_grok_once_running(),
        ex.execute_roster(ROSTER_ID, "all", "Report marker", config={}, cancel=cancel),
    )
    by_id = {r.member_id: r for r in run.results}
    assert by_id["grok"].status == "cancelled"
    assert by_id["grok"].ok is False
    assert by_id["grok"].text == ""  # a cancelled leg publishes no partial answer
    assert by_id["codex"].ok and by_id["agy"].ok and by_id["opencode"].ok
    assert "grok" in registry.started  # it had begun; it was stopped, not skipped


async def test_cancelling_every_member_publishes_nothing(monkeypatch):
    gate = asyncio.Event()
    registry = _registry_of(monkeypatch, lambda name: _await_gate(gate, f"{name} answered"))
    cancel = ex.FanOutCancel()

    async def _cancel_all_once_running() -> None:
        while len(registry.started) < len(MEMBERS):
            await asyncio.sleep(0)
        cancel.cancel_all()
        gate.set()

    _task, run = await asyncio.gather(
        _cancel_all_once_running(),
        ex.execute_roster(ROSTER_ID, "all", "Report marker", config={}, cancel=cancel),
    )
    assert all(r.status == "cancelled" for r in run.results)
    assert run.any_ok is False
    assert run.combined == ""


async def test_cancelling_an_unknown_leg_changes_nothing():
    cancel = ex.FanOutCancel()
    # A cancel for a leg this send does not have is ignored, not a fan-out abort.
    assert cancel.cancel("not-a-member") is False
    run = await ex.execute_roster(
        ROSTER_ID, "all", "Report marker", config={}, cancel=cancel
    )
    assert all(r.ok for r in run.results)


# --------------------------------------------------------------------------- #
# Harness configuration is the adapter's own, per seat
# --------------------------------------------------------------------------- #


def test_each_catalog_seat_declares_its_own_cmd_and_adapter():
    from swarm.core import cli_catalog
    from swarm.core.cli_adapter import CliAdapter

    for name in MEMBERS:
        entry = cli_catalog.catalog_entry(name)
        assert entry["cmd"][0] == name
        adapter = CliAdapter.from_config(name, entry)
        assert adapter.name == name
        assert adapter.config.cmd == entry["cmd"]


async def test_the_resolved_config_is_handed_to_the_registry(monkeypatch):
    # Per-seat harness configuration (model pin, mcp servers, cwd) lives in the
    # config, so the executor must pass the config it resolved — not a bare name.
    seen: list[dict] = []

    def _build_registry(config):
        seen.append(config or {})
        return _make_registry(lambda name: f"{name} answered")

    monkeypatch.setattr(
        "swarm.blueprints.common.cli_fusion_support.build_registry", _build_registry
    )
    run = await ex.execute_roster(
        ROSTER_ID, "all", "Report marker", config={"cli_agents": {"codex": {"timeout": 5}}}
    )
    assert run.any_ok is True
    assert seen and all(isinstance(entry, dict) for entry in seen)
