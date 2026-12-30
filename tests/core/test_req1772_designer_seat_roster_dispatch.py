"""#1772: a roster member authored from a designer seat dispatches through that seat's CLI.

Measured before this repair, with no model call and no child process
(``roster_resolution_probe.py``): ``team_rosters._default_source`` writes
``cli:<member id>``, the designer stores a CLI seat under its own seat id, and
``CliAdapterRegistry.get`` looks the name up **literally**:

    member=dogfood-eng  dispatch=cli  target=dogfood-eng
      adapter=RAISES CliAdapterError: no CLI adapter named 'dogfood-eng';
      configured: ['agy','claude','codex','gemini','grok','kilocode','omp','opencode','pi','qwen']

So a roster built from designer seats raised on every CLI leg, while a roster that
spelled the CLI directly (``cli:opencode``) worked. The interactive chat turn never
had this problem because it reads the seat's configured ``cli`` off the loaded
agent; the roster path had no equivalent.

These tests drive the public executor entry point. No adapter is executed: the
registry is replaced with a recorder, so the assertions are about *which* adapter
a leg resolves to and which native-session identity it records.
"""
from __future__ import annotations

import asyncio
import os

import pytest

from swarm.core import team_roster_executor as ex

# Strict section-folder reads require pytest-django's isolated database.
pytestmark = pytest.mark.django_db

ROSTER_ID = "req1772-designer-roster"
ENGINEER = "req1772-engineer-seat"


@pytest.fixture(autouse=True)
def session_store(tmp_path, monkeypatch):
    """Redirect the chat-JSON store to a temp dir.

    ``cli_sessions`` writes through ``chat_store``, so the root is patched at that
    module rather than at ``cli_sessions``. Without this the test would read and
    write the operator's real session records.
    """
    base = tmp_path / "state"
    base.mkdir()
    monkeypatch.setenv("SWARM_CHAT_DIR", str(base))
    return base


@pytest.fixture(autouse=True)
def design_store(monkeypatch):
    """One designed CLI seat, isolated from the operator's real design file."""
    from swarm.core import router_designs

    designs = [
        {"agent_id": ENGINEER, "name": "Engineer", "kind": "cli", "cli": "opencode",
         "instructions": "", "specialty": ""},
        {"agent_id": "req1772-api-seat", "name": "Api", "kind": "api"},
    ]
    monkeypatch.setattr(router_designs, "load_designs", lambda: list(designs))
    return designs


class _Result:
    def __init__(self, text: str, session_id: str | None = None):
        self.ok = True
        self.text = text
        self.error = ""
        self.stderr = ""
        self.session_id = session_id


class _RecordingAdapter:
    def __init__(self, name: str, calls: list[tuple], *, resumable: bool = False):
        self.name = name
        self.calls = calls
        self._resumable = resumable

    def can_resume(self):  # the capability the resume path consults
        return self._resumable

    async def run(self, prompt, *, session_id=None, session_mode=None, **kwargs):
        self.calls.append((self.name, prompt, session_id, session_mode))
        return _Result(f"{self.name} answered", session_id=f"{self.name}-native-1")


@pytest.fixture
def recorder(monkeypatch):
    """A registry that answers for configured CLIs and raises for anything else.

    Returns a factory so one test can hand out a resumable ``opencode``: the
    harness's declared ability is what decides resume-vs-fork, so it has to be a
    parameter rather than a constant.
    """
    def make(*, resumable: bool = False) -> list[tuple]:
        calls: list[tuple] = []
        adapters = {
            name: _RecordingAdapter(name, calls, resumable=resumable)
            for name in ("opencode", "pi", "codex")
        }

        class _Registry:
            _adapters = adapters

            def names(self):
                return sorted(self._adapters)

            def get(self, name):
                try:
                    return self._adapters[name]
                except KeyError as exc:
                    raise RuntimeError(f"no CLI adapter named {name!r}") from exc

        import swarm.blueprints.common.cli_fusion_support as support

        monkeypatch.setattr(support, "build_registry", lambda config: _Registry())
        return calls

    # The factory is its own default: ``recorder()`` yields a fresh, non-resumable
    # registry; ``recorder(resumable=True)`` yields one whose harness declares it
    # can continue a native session.
    return make


def _roster():
    return {
        "id": ROSTER_ID,
        "name": "Designer seats",
        "members": [
            {"id": ENGINEER, "name": "Engineer", "kind": "cli", "role": "engineer",
             "source": f"cli:{ENGINEER}"},
            {"id": "pi", "name": "Pi", "kind": "cli", "role": "skeptic",
             "source": "cli:pi"},
        ],
    }


def test_a_designer_seat_id_resolves_to_the_seats_configured_cli(design_store, recorder):
    recorder()
    adapter, cli = ex._adapter_for_cli_member(ENGINEER, {})

    assert cli == "opencode", "the seat's own configured CLI, not its id"
    assert adapter.name == "opencode"


def test_a_member_naming_a_cli_directly_still_resolves_to_itself(design_store, recorder):
    recorder()
    adapter, cli = ex._adapter_for_cli_member("pi", {})

    assert cli == "pi"
    assert adapter.name == "pi"


def test_a_seat_whose_cli_is_not_configured_still_raises_the_adapter_message(
    design_store, recorder, monkeypatch
):
    recorder()
    design_store[0]["cli"] = "a-cli-this-host-does-not-have"

    with pytest.raises(Exception) as caught:
        ex._adapter_for_cli_member(ENGINEER, {})

    # The registry's own message survives, so the leg error names the adapter the
    # operator has to configure rather than the seat it came from.
    assert "a-cli-this-host-does-not-have" in str(caught.value)


def test_a_non_cli_design_is_not_treated_as_a_cli_seat(design_store, recorder):
    recorder()
    assert ex._configured_cli_for_seat("req1772-api-seat") is None
    assert ex._configured_cli_for_seat("no-such-seat") is None


def test_a_fan_out_runs_a_designer_seat_leg_through_its_own_cli(
    design_store, recorder, monkeypatch
):
    """The public executor runs the leg; only the roster store is patched."""
    calls = recorder()
    roster = _roster()
    monkeypatch.setattr(
        ex, "resolve_roster", lambda rid: roster if rid == ROSTER_ID else None
    )

    run = asyncio.run(
        ex.execute_roster(
            ROSTER_ID, "all", "Name one risk in a JSON cache.",
            config={"cli_agents": {}},
        )
    )

    statuses = {r.member_id: r.status for r in run.results}
    assert statuses == {ENGINEER: "done", "pi": "done"}, statuses

    used = sorted({name for name, _prompt, _sid, _mode in calls})
    assert used == ["opencode", "pi"], used
    assert ENGINEER not in used, "the leg ran under the seat id, not the adapter name"

    # Attribution stays on the member id even though the adapter is the CLI, so
    # the durable run registry still names the seat that did the work.
    assert {r.member_id for r in run.results} == {ENGINEER, "pi"}


def test_a_harness_that_cannot_resume_is_never_handed_a_stored_session(
    design_store, recorder, monkeypatch
):
    """A stored id is replayed only when the harness declares it can resume."""
    calls = recorder()
    owner = {"user_key": "u1", "agent_id": "seat-a", "conversation_id": "conv-1"}
    ex._remember_delegated_session("opencode", owner, "opencode-native-9", os.getcwd())

    adapter = _RecordingAdapter("opencode", calls, resumable=False)
    _adapter, resolved_cli = ex._adapter_for_cli_member(ENGINEER, {})
    assert ex._delegated_resume_id(resolved_cli, adapter, owner) is None


def test_a_resumable_harness_is_handed_the_stored_native_session(
    design_store, recorder, monkeypatch
):
    """The leg continues the thread's native session instead of forking it.

    This is the resume-vs-fork distinction the delegation contract asks for: the
    stored id is replayed under ``DELEGATED_CONTINUATION_MODE``, so the harness
    continues that one native thread rather than starting an orphan.
    """
    owner = {"user_key": "u1", "agent_id": "seat-a", "conversation_id": "conv-1"}
    ex._remember_delegated_session("opencode", owner, "opencode-native-7", os.getcwd())

    resumable_calls = recorder(resumable=True)
    adapter = _RecordingAdapter("opencode", resumable_calls, resumable=True)
    # The executor resolves the seat id to its CLI *before* this lookup, so the
    # stored id is found under the harness that owns it. Looking it up under the
    # raw seat id would find nothing and fork the session on every leg.
    _adapter, resolved_cli = ex._adapter_for_cli_member(ENGINEER, {})
    assert resolved_cli == "opencode"
    assert ex._delegated_resume_id(resolved_cli, adapter, owner) == "opencode-native-7"
    result = asyncio.run(
        ex._run_cli_member(ENGINEER, "continue", config={"cli_agents": {}}, owner=owner)
    )

    assert result == "opencode answered"
    name, _prompt, session_id, mode = resumable_calls[0]
    assert name == "opencode", resumable_calls[0]
    assert session_id == "opencode-native-7", resumable_calls[0]
    assert mode == ex.DELEGATED_CONTINUATION_MODE, resumable_calls[0]


def test_a_leg_with_no_owner_starts_a_fresh_native_session(
    design_store, recorder, monkeypatch
):
    """With no thread to continue, a leg is exactly what it was: one new session."""
    calls = recorder(resumable=True)
    asyncio.run(ex._run_cli_member(ENGINEER, "hello", config={"cli_agents": {}}))

    name, _prompt, session_id, mode = calls[0]
    assert name == "opencode"
    assert session_id is None, calls[0]
    assert mode == ex.DELEGATED_CONTINUATION_MODE, calls[0]