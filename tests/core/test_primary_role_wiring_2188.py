"""#2188: the Primary seat **owns** Support's create / inbox / lifecycle tooling.

#2057 gave ``primary`` Support's job under a new name. #2075 landed the two
**authority flags** (``can_manage_agent_lifecycle``, ``can_manage_topology``) and
recorded the wiring as undone; #2115 moved neither. Those flags are a role
*string* in, a boolean out — so a seat can satisfy them and still be handed no
tools, and nothing pinned that.

Two things stopped the Primary seat from receiving its own tooling:

1. **The role the wiring asked about was a declaration.** Each of the three
   runtime contexts built its ``caller_role`` from
   :func:`~swarm.core.team_isolation.role_of_member` (the roster/design row) plus
   the blueprint's metadata, and never asked the canonical owner that already
   decides the rail badge. A Primary seat whose roster row said ``default`` — or
   that sat in no roster at all, which is the shipped seat — resolved to
   ``default`` and was given no ``create_agent``, no archive tools, no section
   ACL, and the team-scoped inbox.
2. **The mailbox-wide inbox scope had two copies of its own predicate**, and
   ``primary`` was in neither. So even with the role resolved, ``list_agents``
   reported only the caller's own team.

These cases pin the **wiring**, which is what #2075 left undone: they go through
the same ``context_from_runtime`` entry points ``chat_views`` and
``stubs_mixin`` call for every run, and assert on the tool names and the reachable
peer ids those contexts hand the seat. They do not re-assert the role flags
#2075 already pinned.
"""

from __future__ import annotations

import pytest

from swarm.core import agent_settings, team_rosters
from swarm.core.agent_lifecycle import (
    ARCHIVE_TOOL_NAME,
    CREATE_TOOL_NAME,
    LifecycleContext,
    LifecycleStores,
    context_from_runtime as lifecycle_context,
)
from swarm.core.agent_mailbox import MailboxContext, context_from_runtime as mailbox_context
from swarm.core.agent_mailbox_acl import is_allow_all_role, resolve_acl_policy
from swarm.core.agent_roles import seat_role_for_wiring
from swarm.core.cos_topology import TopologyContext, context_from_runtime as topology_context

PRIMARY_SEAT = "os-bot"
OUTSIDER = "zed"
TEAMMATE = "ada"
CREATE_NAMES = {
    CREATE_TOOL_NAME,
    ARCHIVE_TOOL_NAME,
    "restore_agent",
    "list_archived_agents",
}


def _tool_names(tools) -> set[str]:
    return {
        str(getattr(tool, "name", None) or getattr(tool, "__name__", "") or "")
        for tool in tools
    }


@pytest.fixture(autouse=True)
def stores(tmp_path, monkeypatch):
    """Disposable settings, roster and library stores.

    ``role_of_member`` reads the composition store and the role owner reads the
    settings store; a test that let either fall through would be asserting against
    the developer's own install rather than against the wiring.
    """
    monkeypatch.setenv("SWARM_CONFIG_DIR", str(tmp_path / "config"))
    monkeypatch.setenv(agent_settings.ENV_SETTINGS_PATH, str(tmp_path / "agent_settings.json"))
    monkeypatch.setenv("SWARM_ROUTER_DESIGNS", str(tmp_path / "router_designs.json"))
    monkeypatch.setattr("swarm.core.activity_log.emit_activity", lambda **_kw: None)
    team_rosters.reset_team_rosters({})
    agent_settings.reset_agent_settings_cache()
    yield
    team_rosters.reset_team_rosters(None)
    agent_settings.reset_agent_settings_cache()


def _rosters(*, role: str = "default", seat: str = PRIMARY_SEAT) -> dict[str, dict[str, object]]:
    """One roster whose member row declares *role* — the row the old seam read."""
    return {
        "office": {
            "id": "office",
            "name": "office",
            "members": [
                {"id": seat, "kind": "api", "role": role, "source": "openai:gpt"},
                {"id": TEAMMATE, "kind": "api", "role": "engineer", "source": "openai:gpt"},
            ],
        }
    }


def _lifecycle_stores() -> LifecycleStores:
    return LifecycleStores(library={"installed": [], "custom": []}, rosters={})


# --------------------------------------------------------------------------
# 1. the role the wiring asks about is the canonical owner's answer
# --------------------------------------------------------------------------


def test_a_primary_seat_in_no_roster_is_still_primary_for_the_wiring(stores):
    """The shipped seat's own shape: a Primary seat that is in no roster.

    ``role_of_member`` finds nothing and answers ``default``, which is why the
    seat that absorbed Support's tooling received none of it.
    """
    agent_settings.update_profile(PRIMARY_SEAT, {"role": "primary"})

    assert seat_role_for_wiring(PRIMARY_SEAT, declared="default") == "primary"
    ctx = lifecycle_context(
        caller_id=PRIMARY_SEAT, params={}, blueprint=None, stores=_lifecycle_stores()
    )
    assert ctx.caller_role == "primary"


def test_a_primary_seat_whose_roster_row_says_default_gets_the_tools(stores):
    """The realistic gap: the seat holds the role, the roster row does not."""
    agent_settings.update_profile(PRIMARY_SEAT, {"role": "primary"})
    team_rosters.reset_team_rosters(_rosters(role="default"))

    ctx = lifecycle_context(
        caller_id=PRIMARY_SEAT, params={}, blueprint=None, stores=_lifecycle_stores()
    )

    assert ctx.caller_role == "primary"
    attached = _tool_names(ctx.tool_objects())
    assert CREATE_NAMES <= attached, f"Primary seat was handed {sorted(attached)}"


def test_the_section_acl_wiring_reads_the_same_owner(stores):
    """Topology is the third seam; it must not answer differently."""
    agent_settings.update_profile(PRIMARY_SEAT, {"role": "primary"})

    ctx: TopologyContext = topology_context(caller_id=PRIMARY_SEAT, params={}, blueprint=None)

    assert ctx.caller_role == "primary"
    assert ctx.tool_objects(), "Primary seat got no section / talk-ACL tools"


def test_an_ordinary_worker_row_is_still_ordinary(stores):
    """The control: nothing widened. An engineer seat gets no lifecycle tools."""
    agent_settings.update_profile(TEAMMATE, {"role": "engineer"})
    team_rosters.reset_team_rosters(_rosters(role="default", seat=TEAMMATE))

    ctx = lifecycle_context(
        caller_id=TEAMMATE, params={}, blueprint=None, stores=_lifecycle_stores()
    )

    assert ctx.caller_role == "engineer"
    assert not (CREATE_NAMES & _tool_names(ctx.tool_objects()))


# --------------------------------------------------------------------------
# 2. a cleared role loses the tooling again — the wiring fails toward the owner
# --------------------------------------------------------------------------


def test_a_cleared_role_drops_the_tools_even_when_the_roster_row_claims_them(stores):
    """The falsifier for "the wiring follows the owner".

    The roster row still stamps ``support`` — the strongest lifecycle role there
    is — while the seat's own record was emptied in the Agent Editor. If the
    wiring read the row, that seat would keep ``create_agent`` after the operator
    removed the role, which is the same two-owner split the rail already fixed.
    """
    team_rosters.reset_team_rosters(_rosters(role="support"))
    assert seat_role_for_wiring(PRIMARY_SEAT, declared="support") == "support"

    agent_settings.update_profile(PRIMARY_SEAT, {"role": ""})

    assert seat_role_for_wiring(PRIMARY_SEAT, declared="support") == "default"
    ctx = lifecycle_context(
        caller_id=PRIMARY_SEAT, params={}, blueprint=None, stores=_lifecycle_stores()
    )
    assert ctx.caller_role == "default"
    assert not (CREATE_NAMES & _tool_names(ctx.tool_objects()))


def test_a_seat_that_never_decided_keeps_its_declared_role(stores):
    """The other direction: the reconciliation must not take the role away.

    An install created before the canonical owner existed has only declarations,
    and a wiring that asked the owner and ignored the answer would strip a
    working Support seat of its tools.
    """
    team_rosters.reset_team_rosters(_rosters(role="support"))
    agent_settings.reset_agent_settings_cache()

    ctx = lifecycle_context(
        caller_id=PRIMARY_SEAT, params={}, blueprint=None, stores=_lifecycle_stores()
    )

    assert ctx.caller_role == "support"
    assert CREATE_NAMES <= _tool_names(ctx.tool_objects())


def test_a_roster_level_chief_of_staff_designation_is_authority_not_a_role(stores):
    """``chief_of_staff_id`` names a seat; it does not stamp its role.

    Reconciling must not read that designation as a profile role and let a
    recorded ``engineer`` overwrite it.
    """
    team_rosters.reset_team_rosters(
        {
            "office": {
                "id": "office",
                "name": "office",
                "chief_of_staff_id": PRIMARY_SEAT,
                "members": [{"id": PRIMARY_SEAT, "kind": "api", "role": "default", "source": "openai:gpt"}],
            }
        }
    )
    agent_settings.update_profile(PRIMARY_SEAT, {"role": "engineer"})

    assert seat_role_for_wiring(PRIMARY_SEAT, declared="chief_of_staff") == "chief_of_staff"
    ctx = lifecycle_context(
        caller_id=PRIMARY_SEAT, params={}, blueprint=None, stores=_lifecycle_stores()
    )
    assert ctx.caller_role == "chief_of_staff"


def test_an_unreadable_role_store_degrades_to_the_declaration(stores, monkeypatch):
    """A broken settings store must not silently strip a seat's tools.

    Failing closed here would take away working tooling with no operator action
    and no message, which is a worse wrong answer than answering from the row the
    caller already had.
    """

    def _unreadable(_agent_id: str) -> dict:
        raise OSError("settings store is unreadable")

    agent_settings.update_profile(PRIMARY_SEAT, {"role": "primary"})
    monkeypatch.setattr(agent_settings, "raw_settings", _unreadable)

    assert seat_role_for_wiring(PRIMARY_SEAT, declared="support") == "support"


# --------------------------------------------------------------------------
# 3. the inbox: one predicate, and Primary is in it
# --------------------------------------------------------------------------


def test_primary_is_a_mailbox_wide_role(stores):
    """Support's inbox scope, inherited — and stated once, not twice."""
    from swarm.core.agent_mailbox import _is_allow_all_role

    assert is_allow_all_role("primary") is True
    assert _is_allow_all_role("primary") is True, "the private copy drifted from the owner"
    assert is_allow_all_role("engineer") is False
    assert resolve_acl_policy(PRIMARY_SEAT, "primary").policy.allow_all is True


def test_a_primary_seat_reaches_a_same_kind_peer_outside_its_team(stores):
    """The reach itself, not the flag: an out-of-team same-kind peer is visible.

    Before the move a Primary seat's ``list_agents`` saw only its own team and
    its relationship edges, so it could not do the mailbox-wide job it absorbed.
    """
    agent_settings.update_profile(PRIMARY_SEAT, {"role": "primary"})
    team_rosters.reset_team_rosters(_rosters(role="default"))
    ctx: MailboxContext = mailbox_context(
        caller_id=PRIMARY_SEAT,
        params={},
        blueprint=None,
        rosters={
            **_rosters(role="default"),
            "other": {
                "id": "other",
                "name": "other",
                "members": [{"id": OUTSIDER, "kind": "api", "role": "engineer", "source": "openai:gpt"}],
            },
        },
    )

    assert ctx.caller_role == "primary"
    reachable = ctx.discoverable_ids()
    assert OUTSIDER in reachable, "the Primary seat cannot reach an out-of-team peer"


def test_an_ordinary_worker_seat_still_only_reaches_its_own_team(stores):
    """The control for the reach: an engineer seat must not widen to match."""
    agent_settings.update_profile(TEAMMATE, {"role": "engineer"})
    ctx: MailboxContext = mailbox_context(
        caller_id=TEAMMATE,
        params={},
        blueprint=None,
        rosters={
            **_rosters(role="default", seat=TEAMMATE),
            "other": {
                "id": "other",
                "name": "other",
                "members": [{"id": OUTSIDER, "kind": "api", "role": "engineer", "source": "openai:gpt"}],
            },
        },
    )

    assert ctx.caller_role == "engineer"
    assert OUTSIDER not in ctx.discoverable_ids()


def test_the_peer_catalog_labels_a_peer_with_its_recorded_role(stores):
    """A peer the owner says is Primary is labelled Primary in ``list_agents``.

    The peer catalog resolved roles from the roster row alone, so ``list_agents``
    could report ``default`` for a seat the rail badges as Primary — two answers
    for one seat, which is the property #2170 removed from the rail.
    """
    agent_settings.update_profile(OUTSIDER, {"role": "primary"})
    rosters = {
        **_rosters(role="default"),
        "other": {
            "id": "other",
            "name": "other",
            "members": [{"id": OUTSIDER, "kind": "api", "role": "default", "source": "openai:gpt"}],
        },
    }
    ctx: MailboxContext = mailbox_context(
        caller_id=TEAMMATE, params={}, blueprint=None, rosters=rosters
    )

    assert ctx.catalog()[OUTSIDER].role == "primary"


# --------------------------------------------------------------------------
# 4. the roles registry is still the only place a role is described
# --------------------------------------------------------------------------


def test_the_reconciler_is_reachable_through_the_compatibility_hub(stores):
    """``agent_roles`` is the shim every call site imports from, so it exports it."""
    from swarm.core import agent_roles

    assert "seat_role_for_wiring" in agent_roles.__all__
    assert agent_roles.seat_role_for_wiring is seat_role_for_wiring


def test_an_empty_caller_id_is_not_asked_about(stores):
    """A context built for no seat must not read the store for seat ``""``."""
    assert seat_role_for_wiring("", declared="primary") == "primary"
    assert seat_role_for_wiring(None, declared="cos") == "chief_of_staff"


def test_lifecycle_context_is_the_dataclass_the_seam_returns(stores):
    """The type the runtime actually stores, asserted so the seam cannot drift."""
    agent_settings.update_profile(PRIMARY_SEAT, {"role": "primary"})
    ctx = lifecycle_context(
        caller_id=PRIMARY_SEAT, params={}, blueprint=None, stores=_lifecycle_stores()
    )
    assert isinstance(ctx, LifecycleContext)
    assert not isinstance(ctx, TopologyContext)
