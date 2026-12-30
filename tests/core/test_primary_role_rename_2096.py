"""#2096 — `support` is now `primary`, as a ROLE, and the seat id did not move.

Three things this file pins, each with the falsifier that would go red if the
property broke:

1. **The seat carries the canonical role.** ``support_agent_spec()`` and the
   bundled blueprint's metadata both declare ``role="primary"``. The falsifier is
   :func:`test_the_seat_id_did_not_move` — the two are different fields with
   different consequences, and a rename that conflated them would put a durable
   data migration inside a cosmetic change.

2. **Recognition is rename-proof.** The seat's *display name* is now
   ``Primary``, which is the operator's own edit in Settings. Nothing on this
   side recognised the seat by name to begin with, but the frontend did, and the
   cross-language contract below is what keeps the two sides agreeing: the role
   id the SPA recognises is the role id the registry declares.

3. **A stored ``support`` assignment keeps resolving.** The registry keeps the
   retired role registered precisely so an install that already assigned it is
   not silently re-labelled — badge, lifecycle tools, and the API-only
   seat-kind refusal all still answer for it. This is the whole content of the
   comment at ``roles/registry.py:99``, so it is asserted rather than trusted.

No secrets. No topology. GitHub-only.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from swarm.core.agent_roles import (
    ROLE_PRIMARY,
    ROLE_SUPPORT,
    can_manage_agent_lifecycle,
    is_retired_role,
    is_singleton_role,
    normalize_agent_role,
    role_badge_label,
)
from swarm.core.roles.registry import (
    API_ONLY_ROLE_IDS,
    RETIRED_ROLE_IDS,
    ROLE_REGISTRY,
    SINGLETON_ROLE_IDS,
    validate_role_for_kind,
)
from swarm.core.support_agent import SUPPORT_AGENT_ID, support_agent_spec

REPO_ROOT = Path(__file__).resolve().parents[2]
FRONTEND_SUPPORT_AGENT = REPO_ROOT / "webui" / "frontend" / "src" / "lib" / "supportAgent.ts"


# --------------------------------------------------------------------------- #
# 1. The seat carries the canonical role; the seat id did not move
# --------------------------------------------------------------------------- #


def test_the_seat_spec_declares_the_canonical_role() -> None:
    spec = support_agent_spec()
    assert spec["role"] == ROLE_PRIMARY
    # And it is the registry's own constant, not a re-spelling of it.
    assert ROLE_PRIMARY in ROLE_REGISTRY


def test_the_bundled_blueprint_declares_the_canonical_role() -> None:
    # The catalog row `/v1/blueprints/` serves for the seat. Its `role` is what
    # the SPA's `roleBadgeLabel` reads, so leaving it at the retired spelling
    # would badge the seat "Support" on a tree whose seat is called Primary.
    from swarm.blueprints.support.blueprint_support import SupportBlueprint

    assert SupportBlueprint.metadata["role"] == ROLE_PRIMARY
    # The BLUEPRINT id is a different namespace and is deliberately not renamed:
    # `discover_blueprints` keys on it and published blueprints reference it.
    assert SupportBlueprint.metadata["name"] == "support"


def test_the_seat_id_did_not_move() -> None:
    """The durable half of the distinction, asserted rather than assumed.

    The seat id keys stored role assignments, persisted chats and the protected
    seat set. Renaming a role is safe; renaming this is a data migration across
    rows this PR cannot see, and it was explicitly out of scope. If a future
    change moves it, this goes red and the migration has to be argued first.
    """
    assert SUPPORT_AGENT_ID == "starter-support"
    assert support_agent_spec()["agent_id"] == SUPPORT_AGENT_ID

    from swarm.core.agent_kind import STARTER_SUPPORT_BLUEPRINT_ID, STARTER_SUPPORT_RAIL_ID

    assert STARTER_SUPPORT_RAIL_ID == SUPPORT_AGENT_ID
    assert STARTER_SUPPORT_BLUEPRINT_ID == "support"


def test_the_default_seat_name_is_independent_of_its_role() -> None:
    assert support_agent_spec()["name"] == "OS Bot"
    assert support_agent_spec()["role"] == "primary"


# --------------------------------------------------------------------------- #
# 2. The cross-language contract
# --------------------------------------------------------------------------- #


def test_the_frontend_recognises_the_role_this_registry_declares() -> None:
    """Two languages cannot import each other, so the contract is a test.

    `supportAgent.ts` holds the SPA's own spelling list, and if it drifts from
    the registry the rename half-applies: the seat badges one way and is
    recognised another, with nothing raised on either side.
    """
    source = FRONTEND_SUPPORT_AGENT.read_text(encoding="utf-8")
    declared = re.search(r"export const PRIMARY_ROLE_ID = '([^']+)'", source)
    assert declared, "supportAgent.ts must declare the seat's role id"
    assert declared.group(1) == ROLE_PRIMARY

    spellings = re.search(
        r"export const PRIMARY_SEAT_ROLE_SPELLINGS: readonly string\[\] = \[(.*?)\n\]",
        source,
        re.S,
    )
    assert spellings, "supportAgent.ts must declare the spellings recognition accepts"
    listed = set(re.findall(r"'([^']+)'", spellings.group(1)))
    entries = [line.strip().rstrip(",") for line in spellings.group(1).splitlines() if line.strip()]
    # The canonical id is listed as the constant, not as a second literal —
    # that is the whole point of declaring it once.
    assert entries[0] == "PRIMARY_ROLE_ID"
    assert all(entry.startswith("'") for entry in entries[1:]), (
        f"the spelling list must carry nothing but role spellings, got {entries}"
    )
    # This seat's retired role has to be spelled the same way on both sides, or a
    # stored assignment stops being recognised on the SPA while still resolving
    # server-side — the silent half-rename.
    #
    # Scoped to `ROLE_SUPPORT` and not to every retired role: `chief_of_staff` is
    # also absorbed by `primary`, but a Chief-of-Staff seat is NOT this seat, and
    # treating its aliases as the hub's would make a CoS row render as Primary.
    for alias in getattr(ROLE_REGISTRY[ROLE_SUPPORT], "aliases", ()) or ():
        assert alias in listed, (
            f"{alias!r} is an alias of the retired role {ROLE_SUPPORT!r} server-side, so "
            f"the SPA has to recognise it too or a stored assignment goes quiet"
        )


def test_the_frontend_recognises_by_role_not_by_name() -> None:
    """The footgun itself, on the side that had it.

    `isSupportAgent` used to carry `agentName(agent) === 'support'`. Asserted
    structurally rather than by a substring over the whole file: the recogniser
    is located and its *body* is checked for a name comparison, because a
    substring assertion over a module would pass on a comment.
    """
    source = FRONTEND_SUPPORT_AGENT.read_text(encoding="utf-8")
    body = re.search(
        r"export function isSupportAgent\(agent: \{.*?\n\}\): boolean \{(.*?)\n\}",
        source,
        re.S,
    )
    assert body, "supportAgent.ts must export isSupportAgent"
    text = body.group(1)
    assert "isPrimarySeatRole(agent.role)" in text, (
        "recognition must resolve the seat's role, not its display name"
    )
    assert "agentName" not in text, (
        "recognition must not compare a display name: renaming the seat in "
        "Settings is exactly the edit that invalidates it"
    )


# --------------------------------------------------------------------------- #
# 3. A stored `support` assignment keeps resolving
# --------------------------------------------------------------------------- #


def test_a_stored_support_role_still_resolves_its_badge() -> None:
    stored = normalize_agent_role(ROLE_SUPPORT)
    assert stored == ROLE_SUPPORT, (
        "a stored `support` must normalise to ITSELF — mapping it onto `primary` "
        "is the silent re-labelling the registry's own comment forbids"
    )
    assert role_badge_label(ROLE_SUPPORT) == "Support"
    assert ROLE_SUPPORT in ROLE_REGISTRY
    assert ROLE_REGISTRY[ROLE_SUPPORT].badge == "Support"
    # And it is genuinely a different badge from the role that replaced it, or
    # "not re-labelled" and "re-labelled" would be indistinguishable.
    assert role_badge_label(ROLE_PRIMARY) not in ("", "Support")


def test_a_stored_support_role_still_resolves_its_lifecycle_tools() -> None:
    # REQ-154 authority. `primary` absorbed Support's create/archive/inbox
    # tooling; a seat that stored `support` before the rename must not lose it.
    assert can_manage_agent_lifecycle(ROLE_SUPPORT) is True
    assert can_manage_agent_lifecycle(ROLE_PRIMARY) is True


def test_a_stored_support_role_is_still_refused_on_a_non_api_seat() -> None:
    # #853's guarantee holds across the rename, on both spellings.
    for role in (ROLE_SUPPORT, "helper", ROLE_PRIMARY, "osbot"):
        assert validate_role_for_kind(role, "api") is None
        assert validate_role_for_kind(role, "blueprint") is None
        assert validate_role_for_kind(role, "cli") is not None
        assert validate_role_for_kind(role, "remote") is not None


def test_a_stored_support_role_is_still_retired_not_re_assignable() -> None:
    assert is_retired_role(ROLE_SUPPORT) is True
    assert is_retired_role("helper") is True
    assert is_retired_role(ROLE_PRIMARY) is False


def test_the_registry_rules_extend_rather_than_re_declare() -> None:
    """`primary` was already declared and already absorbed `support` (#2057).

    This asserts the rename did not quietly *re*-declare any of it: the seat
    carries the role the registry already had, and the registry's own sets are
    untouched by the rename.
    """
    assert ROLE_SUPPORT in API_ONLY_ROLE_IDS
    assert ROLE_PRIMARY in API_ONLY_ROLE_IDS
    assert SINGLETON_ROLE_IDS == frozenset({ROLE_PRIMARY})
    assert RETIRED_ROLE_IDS == frozenset({"support", "chief_of_staff"})
    assert is_singleton_role(ROLE_PRIMARY) is True


@pytest.mark.parametrize("role", [ROLE_SUPPORT, ROLE_PRIMARY, "helper", "osbot"])
def test_role_resolution_is_role_scoped_not_id_scoped(role: str) -> None:
    # `role@rig` must keep failing closed on ambiguity, which means it resolves
    # through the registry's rules rather than around them.
    assert ROLE_REGISTRY[normalize_agent_role(role)] is not None
