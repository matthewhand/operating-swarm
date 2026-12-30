"""A durable role reaches the rail, and exactly one owner decides it (#1771).

`GET /v1/agents/` is the rail and header feed, and the WebUI's `agentRole()`
resolves the badge from its `role` field. One owner decides that value:

* the **canonical owner** — ``agent_settings``' ``profile.role``, written by the
  editor's `PATCH /v1/agents/<id>/profile/` and seeded once at design-create time;
* a **declaration** — the design row (`POST /v1/agents/design/`), the Add-agent
  library row, or a router persona's in-memory role — which is a *seed* for a
  seat that has never recorded a decision, and nothing else.

The earlier version of this file asserted the opposite precedence ("the design
wins"), which is the defect: a role changed or cleared through the editor could
never reach the rail or role cardinality. Those cases are kept here as the
falsifier for this ordering.
"""

from __future__ import annotations

import json

import pytest

from swarm.blueprints.agent_router import AgentRouterBlueprint
from swarm.core.router_designs import upsert_design


@pytest.fixture
def designs_file(tmp_path, monkeypatch):
    """A private designs store, so the rail is built the way production builds it."""
    path = tmp_path / "router_designs.json"
    monkeypatch.setenv("SWARM_ROUTER_DESIGNS", str(path))
    return path


@pytest.fixture
def settings_file(tmp_path, monkeypatch):
    """The canonical owner's own store, so the rail reads a real durable row.

    ``agent_settings`` caches the parsed store per process, so a row left by an
    earlier test would answer for this one — including a *cleared* role, which is
    exactly the answer the falsifier is about. The cache is dropped on both sides,
    which is the convention every role test in the tree already follows.
    """
    from swarm.core import agent_settings

    path = tmp_path / "agent_settings.json"
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(path))
    agent_settings.reset_agent_settings_cache()
    yield path
    agent_settings.reset_agent_settings_cache()


def _seed(agent_id: str, role: str | None = None) -> None:
    payload = {
        "kind": "cli",
        "name": agent_id.replace("-", " ").title(),
        "agent_id": agent_id,
        "cli": "opencode",
    }
    if role is not None:
        payload["role"] = role
    upsert_design(payload)


def _decide(agent_id: str, role: str) -> None:
    """Record a role decision through the canonical owner, as the editor does."""
    from swarm.core.agent_settings import update_profile

    update_profile(agent_id, {"role": role})


def _rail_role(blueprint: AgentRouterBlueprint, agent_id: str) -> str:
    """The rail's own answer, read through ``get_agent_info()``.

    Deliberately not the private helper: pre-fix this raises ImportError at
    collection, which is not the same evidence as an assertion failing on the
    behaviour.
    """
    return blueprint.get_agent_info()["agents"][agent_id]["role"]


def test_the_canonical_owner_wins_over_the_design(designs_file, settings_file):
    """The falsifier: a design-first precedence empties this.

    This is the case the earlier version of this file asserted the other way
    round. The editor's durable write has to be the answer, or a role changed in
    one browser is invisible in every client that reads the rail.
    """
    _seed("dogfood-skeptic", "skeptic")
    _decide("dogfood-skeptic", "engineer")
    assert _rail_role(AgentRouterBlueprint(), "dogfood-skeptic") == "engineer"


def test_a_cleared_role_empties_the_badge(designs_file, settings_file):
    """The falsifier for the defect itself: emptying the field really empties it."""
    _seed("dogfood-skeptic", "skeptic")
    _decide("dogfood-skeptic", "engineer")
    _decide("dogfood-skeptic", "")
    assert _rail_role(AgentRouterBlueprint(), "dogfood-skeptic") == ""


def test_a_design_only_role_is_reported(designs_file, settings_file):
    """The falsifier: reading only the canonical owner drops the seeded badge."""
    _seed("dogfood-skeptic", "skeptic")
    assert _rail_role(AgentRouterBlueprint(), "dogfood-skeptic") == "skeptic"


def test_a_profile_only_role_is_reported(designs_file, settings_file):
    """A seat with no design row still shows a role decided in the editor."""
    _seed("dogfood-eng")
    _decide("dogfood-eng", "engineer")
    assert _rail_role(AgentRouterBlueprint(), "dogfood-eng") == "engineer"


def test_no_role_anywhere_is_an_empty_badge_not_an_error(designs_file, settings_file):
    """An ordinary worker seat must still read as no badge."""
    _seed("dogfood-ba")
    assert _rail_role(AgentRouterBlueprint(), "dogfood-ba") == ""


def test_the_agent_attribute_is_read_when_no_owner_has_decided(designs_file, settings_file):
    """A stub agent carries the role on itself rather than in a store."""

    class _Stub:
        kind = "cli"
        name = "Gate"
        specialty = "gate"
        color = "#6366f1"
        icon = "X"
        group = "tools"
        type = "specialist"
        agent_type = "cli"
        cli = "opencode"
        role = "gate"
        metadata: dict = {}
        personas: list = []
        mcp_mode = "off"
        mcp_servers: list = []

    bp = _stub_agents(AgentRouterBlueprint(), {"gate": _Stub()})
    assert _rail_role(bp, "gate") == "gate"


def test_the_agent_attribute_does_not_override_a_decision(designs_file, settings_file):
    """The in-memory role is a seed too, so a clear still wins over it."""

    class _Stub:
        kind = "cli"
        name = "Gate"
        specialty = "gate"
        color = "#6366f1"
        icon = "X"
        group = "tools"
        type = "specialist"
        agent_type = "cli"
        cli = "opencode"
        role = "gate"
        metadata: dict = {}
        personas: list = []
        mcp_mode = "off"
        mcp_servers: list = []

    _decide("gate", "")
    bp = _stub_agents(AgentRouterBlueprint(), {"gate": _Stub()})
    assert _rail_role(bp, "gate") == ""


def _stub_agents(blueprint: AgentRouterBlueprint, rows: dict) -> AgentRouterBlueprint:
    """Serve exactly *rows* from the rail, skipping the disk reload."""
    blueprint.load_designed_agents = lambda **_kwargs: None  # type: ignore[method-assign]
    blueprint._agents.update(rows)
    return blueprint


def test_an_unreadable_role_store_degrades_to_no_badge(designs_file, settings_file, monkeypatch):
    """A store read that raises must not 500 the whole rail."""
    import swarm.core.agent_settings as settings_mod

    def _boom(agent_id: str) -> dict:
        raise OSError("role store unavailable")

    monkeypatch.setattr(settings_mod, "raw_settings", _boom)
    _seed("dogfood-eng")
    assert _rail_role(AgentRouterBlueprint(), "dogfood-eng") == ""


@pytest.mark.django_db
def test_the_profile_write_shows_up_on_the_rail(client, tmp_path, monkeypatch):
    """End-to-end through the HTTP routes, not the helper in isolation."""
    from swarm.core import agent_settings

    monkeypatch.setenv("SWARM_ROUTER_DESIGNS", str(tmp_path / "router_designs.json"))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    agent_settings.reset_agent_settings_cache()

    created = client.post(
        "/v1/agents/design/",
        data=json.dumps({
            "kind": "cli",
            "name": "Skeptic",
            "agent_id": "dogfood-skeptic",
            "cli": "opencode",
            "role": "skeptic",
            "model": "opencode/space-bunny-free",
        }),
        content_type="application/json",
    )
    assert created.status_code == 201, created.content
    assert created.json()["agent"]["role"] == "skeptic"
    assert created.json()["agent"]["model"] == "opencode/space-bunny-free"

    # A seat created with no role, then given one through the profile owner.
    plain = client.post(
        "/v1/agents/design/",
        data=json.dumps({
            "kind": "cli",
            "name": "Engineer",
            "agent_id": "dogfood-eng",
            "cli": "opencode",
        }),
        content_type="application/json",
    )
    assert plain.status_code == 201, plain.content

    patched = client.patch(
        "/v1/agents/dogfood-eng/profile/",
        data=json.dumps({"role": "engineer"}),
        content_type="application/json",
    )
    assert patched.status_code == 200, patched.content
    assert patched.json()["profile"]["role"] == "engineer"

    rail = client.get("/v1/agents/")
    assert rail.status_code == 200
    agents = rail.json()["data"]["agents"]
    assert agents["dogfood-skeptic"]["role"] == "skeptic"
    assert agents["dogfood-eng"]["role"] == "engineer"


@pytest.mark.django_db
def test_the_required_falsifier_sequence_over_http(client, tmp_path, monkeypatch):
    """Create a designed role -> PATCH another -> PATCH empty -> re-read.

    Every read below is **independent**: the rail through HTTP, the canonical
    resolver, and role cardinality read from their own owners. The old design
    role must never reappear at any of them, and the slot the seat used to hold
    must be reusable by another seat.
    """
    designs = tmp_path / "router_designs.json"
    settings = tmp_path / "agent_settings.json"
    monkeypatch.setenv("SWARM_ROUTER_DESIGNS", str(designs))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(settings))

    from swarm.core import agent_settings

    agent_settings.reset_agent_settings_cache()

    assert client.post(
        "/v1/agents/design/",
        data=json.dumps({
            "kind": "personality",
            "name": "Skeptic",
            "agent_id": "dogfood-skeptic",
            "role": "skeptic",
            "instructions": "review the diff",
        }),
        content_type="application/json",
    ).status_code == 201

    assert client.patch(
        "/v1/agents/dogfood-skeptic/profile/",
        data=json.dumps({"role": "engineer"}),
        content_type="application/json",
    ).status_code == 200

    cleared = client.patch(
        "/v1/agents/dogfood-skeptic/profile/",
        data=json.dumps({"role": ""}),
        content_type="application/json",
    )
    assert cleared.status_code == 200, cleared.content
    assert cleared.json()["profile"]["role"] == ""

    def _rail() -> str:
        feed = client.get("/v1/agents/")
        assert feed.status_code == 200
        return feed.json()["data"]["agents"]["dogfood-skeptic"]["role"]

    def _resolved() -> str:
        from swarm.core.agent_settings import canonical_seat_role_for, reset_agent_settings_cache

        reset_agent_settings_cache()
        return canonical_seat_role_for("dogfood-skeptic")

    def _holders() -> dict[str, str]:
        from swarm.core import role_cardinality

        return role_cardinality.role_holders()

    assert _rail() == ""
    assert _resolved() == ""
    assert "dogfood-skeptic" not in _holders()

    # The slot the seat vacated is reusable: a singleton role nobody holds.
    assert client.post(
        "/v1/agents/design/",
        data=json.dumps({
            "kind": "personality",
            "name": "Second Skeptic",
            "agent_id": "dogfood-skeptic-2",
            "role": "skeptic",
            "instructions": "also review",
        }),
        content_type="application/json",
    ).status_code == 201
    assert _holders()["dogfood-skeptic-2"] == "skeptic"
    assert "dogfood-skeptic" not in _holders()

    # And the design row still holds the old role, which is now only a
    # declaration for a seat that has never decided: proof the fallback is
    # consulted, and that it is not what the cleared seat reads.
    stored = json.loads(designs.read_text(encoding="utf-8"))
    old = next(row for row in stored["agents"] if row["agent_id"] == "dogfood-skeptic")
    assert old["role"] == "skeptic"
    assert _rail() == ""