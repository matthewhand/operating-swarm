"""The Primary role (OS Bot) and its singleton cardinality.

What this pins
--------------

1. **The role exists** — ``primary`` in the registry, badge/label ``OS Bot``,
   aliases that resolve, and an ``api``/``blueprint`` seat-kind restriction it
   shares with Support through one declared set (not a second literal).
2. **It is a role, not a fifth kind.** The four first-class kinds are declared
   in ``kind_bases.py`` and each stamps a ``kind``; ``primary`` stamps none and
   rides on a kind instead. That is asserted against the kinds module rather
   than against a literal, so adding a fifth kind does not silently make this
   test wrong.
3. **The singleton actually holds on the durable store** — the first write
   lands, the second is refused *and names the incumbent*, the refusal leaves
   the store untouched, re-saving an unrelated field on the incumbent is not
   a second assignment, and clearing the role hands the seat over.
4. **A second attempt under contention** gets one winner, not two.
5. **Absence is a state, not a silent fallback** — with no holder,
   ``primary@rig`` reports ``unknown_role`` and nothing re-creates one.
6. **Retirement** — Support and CoS stay registered (an existing install keeps
   resolving) but leave the assignable catalog.
7. **Identity is resolved before it is compared** — a seat storing the retired
   ``support`` and a second seat holding ``primary`` cannot both validate, the
   stored spelling is never rewritten, a CoS seat stays a CoS rather than
   becoming a hub, and the SPA's served copy of the absorption map is the
   registry's map.

Assertions are on registry contents, store contents, exceptions and HTTP
statuses. None of them is a substring match against source text.
"""

from __future__ import annotations

import contextlib
import json
import re
import threading
from pathlib import Path

import pytest

#: Both stylesheets that render an agent role badge. The server-rendered
#: sidepane and the SPA each own a copy, and a colour added to only one of
#: them is a badge that renders uncoloured for whoever is looking at the other.
#: ``test_req9_role_wiring`` already checks the *presence* of every role's
#: `data-role` selector in both; this checks the value each one resolves to.
DJANGO_CSS = (
    Path(__file__).resolve().parents[2]
    / "src"
    / "swarm"
    / "static"
    / "css"
    / "rest_mode_style.css"
)
SPA_CSS = Path(__file__).resolve().parents[2] / "webui" / "frontend" / "src" / "index.css"

#: The SPA's copy of ``ABSORBED_ROLE_IDS``. Two languages cannot import each
#: other, so this file is the served copy of a registry declaration and the copy
#: is compared against it as parsed data.
SPA_ABSORBED_ROLES = (
    Path(__file__).resolve().parents[2]
    / "webui"
    / "frontend"
    / "src"
    / "lib"
    / "roleAbsorbedRoles.json"
)

PRIMARY = "primary"
API_SEAT = "codey"
OTHER_SEAT = "stewie"


@pytest.fixture(autouse=True)
def _isolated_settings(tmp_path, monkeypatch):
    """Keep both durable stores inside tmp; never touch a real config dir.

    The blueprint library is a *second* place a seat's role can be recorded
    (custom Add-agent rows carry their own ``role``), and the cardinality
    reader consults both — so the singleton has to be exercised with neither
    pointing at the developer's own config.
    """
    from swarm.core import agent_settings
    from swarm.views import blueprint_library_views

    monkeypatch.setenv(agent_settings.ENV_SETTINGS_PATH, str(tmp_path / "agent_settings.json"))
    monkeypatch.setattr(
        blueprint_library_views,
        "get_user_blueprint_library",
        lambda: {"installed": [], "custom": []},
    )
    # The activity log writes a Django row on every settings write. Stubbed so
    # the contention test can run on worker threads without needing the test
    # database (and so it cannot leak a committed row into later tests).
    monkeypatch.setattr("swarm.core.activity_log.emit_activity", lambda **_kw: None)
    agent_settings.reset_agent_settings_cache()
    yield
    agent_settings.reset_agent_settings_cache()


def _seed_stored_role(path, seat_id: str, role: str) -> None:
    """Give *seat_id* the stored role *role*, the way an older version wrote it.

    Written straight into ``agent_settings.json`` because the settings API
    refuses a *new* retired-role assignment — so a seat carrying ``support`` can
    only exist on an install that predates the rename, and the configuration this
    closes can only be reproduced by writing what that install would hold.
    """
    target = Path(path)
    raw = json.loads(target.read_text(encoding="utf-8")) if target.is_file() else {}
    agents = raw.setdefault("agents", {})
    row = agents.setdefault(seat_id, {})
    row.setdefault("profile", {})["role"] = role
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(raw), encoding="utf-8")


def _catalog_for(*extra: tuple[str, str]):
    """A rig catalog built from the same durable store the write path uses.

    Reading the store rather than hand-writing a fixture is what keeps the
    resolver and the cardinality gate asserted against one source; two
    fixtures could agree by accident.
    """
    from swarm.core import agent_settings
    from swarm.core.rig_addresses import build_rig_catalog

    agents = {
        seat: {
            "id": seat,
            "role": agent_settings.get_settings(seat)["profile"]["role"],
            "sections": ["rig"],
        }
        for seat in (API_SEAT,)
    }
    for seat, role in extra:
        agents[seat] = {"id": seat, "role": role, "sections": ["rig"]}
    return build_rig_catalog(agents, sections={"sections": [{"id": "rig", "name": "rig"}]})


# ------------------------------------------------------------------ 1. exists


def test_primary_is_registered_under_its_canonical_id():
    from swarm.core.roles.registry import get_role

    role = get_role(PRIMARY)
    assert role is not None
    assert role.id == PRIMARY


def test_primary_badge_and_label_are_the_role_name():
    # Role wording is independent of the default seat's product name.
    from swarm.core.agent_roles import ROLE_BADGE_LABELS, role_badge_label

    assert ROLE_BADGE_LABELS[PRIMARY] == "Primary"
    assert role_badge_label("primary") == "Primary"
    assert role_badge_label("os_bot") == "Primary"
    assert "grok" not in (ROLE_BADGE_LABELS[PRIMARY] or "").lower()


def test_primary_aliases_all_resolve_to_the_canonical_id():
    from swarm.core.agent_roles import normalize_agent_role

    for spelling in ("primary", "os_bot", "os-bot", "osbot", "OS Bot", "Primary"):
        assert normalize_agent_role(spelling) == PRIMARY


def test_primary_is_served_by_the_roles_endpoint_shape():
    from swarm.core.agent_roles import get_canonical_role_descriptors

    descriptor = next(d for d in get_canonical_role_descriptors() if d["name"] == PRIMARY)
    assert descriptor["label"] == "Primary"
    assert descriptor["css_class"] == "os-agent-role-primary"
    # Routed work is *implemented*, not intercepted or parsed.
    assert descriptor["mechanism"] == "implement"


def test_primary_shares_the_api_only_seat_kind_set_with_support():
    from swarm.core.roles.registry import (
        API_ONLY_ROLE_IDS,
        SUPPORT_ROLE_SEAT_KINDS,
        validate_role_for_kind,
    )

    # One declared set, not two `role == "x"` branches. If a second API-only
    # role is added, this fails until it is added to the set too.
    assert {"support", "primary"} == API_ONLY_ROLE_IDS
    # The set of seat kinds Primary accepts is *exactly* Support's — so
    # "shares the restriction" is a measured fact, not a comment.
    kinds = ("api", "blueprint", "cli", "remote")
    assert {
        kind for kind in kinds if validate_role_for_kind(PRIMARY, kind) is None
    } == set(SUPPORT_ROLE_SEAT_KINDS)


def test_an_alias_spelling_does_not_walk_past_the_api_only_restriction():
    # `helper` is Support and `osbot` is Primary. A gate that compared against
    # the canonical ids only would let both through on the spelling, which is
    # the same hole the singleton had.
    from swarm.core.roles.registry import validate_role_for_kind

    for spelling in ("helper", "osbot", "os-bot", "os_bot"):
        assert validate_role_for_kind(spelling, "cli") is not None
        assert validate_role_for_kind(spelling, "remote") is not None
    # And an unrestricted role is still unrestricted under its alias.
    assert validate_role_for_kind("reviewer", "cli") is None


def test_primary_is_refused_on_a_team_or_chat_seat():
    from swarm.core.roles.registry import (
        TEAM_CHAT_ROLE_KIND_ERROR,
        validate_role_for_kind,
    )

    assert validate_role_for_kind(PRIMARY, "team") == TEAM_CHAT_ROLE_KIND_ERROR
    assert validate_role_for_kind(PRIMARY, "chat") == TEAM_CHAT_ROLE_KIND_ERROR


# ------------------------------------------------------------- 2. a role, not a kind


def test_primary_declares_no_seat_kind_and_inherits_a_role_sub_base():
    from swarm.core.roles.adapters import PrimaryRole
    from swarm.core.roles.base import Role, SupervisorRole

    role = PrimaryRole()
    # A kind is stamped as a ClassVar on a KindBase subclass; a role has no
    # such declaration, which is exactly why it can ride on any of the four.
    assert not hasattr(role, "kind")
    assert isinstance(role, SupervisorRole)
    assert isinstance(role, Role)
    assert not hasattr(role, "seat_capabilities")


def test_the_four_first_class_kinds_are_unchanged_by_this_role():
    # The invariant this role must not erode: still exactly four kind bases,
    # all under KindBase. Read from the module rather than restated, so this
    # reports the real count if a future change moves it.
    from swarm.core import kind_bases

    bases = [
        getattr(kind_bases, name)
        for name in kind_bases.KIND_BASE_NAMES
        if hasattr(kind_bases, name)
    ]
    assert len(bases) == 4
    assert all(issubclass(base, kind_bases.KindBase) for base in bases)
    assert set(kind_bases.KIND_BASE_NAMES) == {
        "ApiKindBase",
        "CliKindBase",
        "RemoteKindBase",
        "TeamKindBase",
    }
    # And no role declares one of them as its own kind.
    from swarm.core.roles.registry import ROLE_REGISTRY

    assert not [role_id for role_id, role in ROLE_REGISTRY.items() if hasattr(role, "kind")]


def test_primary_badge_colour_is_declared_in_both_stylesheets():
    # The server-rendered sidepane and the SPA each ship their own copy of the
    # role badge. A colour added to only one renders as the unstyled default
    # for whoever is looking at the other, and the failure is invisible in the
    # surface the author had open — so both are asserted here, and the SPA one
    # through its token rather than a hex.
    django = DJANGO_CSS.read_text(encoding="utf-8")
    spa = SPA_CSS.read_text(encoding="utf-8")
    for sheet, text in (("django", django), ("spa", spa)):
        rule = re.search(
            r"\.os-agent-role-badge\[data-role=\"primary\"\]\s*\{([^}]*)\}", text
        )
        assert rule is not None, f"no primary badge rule in the {sheet} sheet"
        assert "--os-role-primary" in rule.group(1), sheet
    # Each sheet declares its own value: they never load together, so the NAME
    # is the shared vocabulary and the value is each sheet's business.
    assert "--os-role-primary:" in django
    assert spa.count("--os-role-primary:") == 2  # dark in :root, light in the override


def test_role_colour_does_not_reach_a_rail_row_in_either_stylesheet():
    # AGENTS.md: role colour belongs only on `.os-agent-role-badge`. Asked as
    # "which rules actually APPLY the token as a colour", so the `:root`
    # declaration of the token is not counted — declaring it is not painting a
    # row, and treating those two as the same thing made this fail for a reason
    # that had nothing to do with role colour.
    for sheet, text in (
        ("django", DJANGO_CSS.read_text(encoding="utf-8")),
        ("spa", SPA_CSS.read_text(encoding="utf-8")),
    ):
        # The prelude is matched to ONE line. A greedy `[^{}]+` starts at the
        # top of the file and swallows the leading comment block.
        consumers = re.findall(
            r"(?m)^\s*([^\n{}]+)\{([^}]*color:\s*var\(--os-role-primary\)[^}]*)\}",
            text,
        )
        assert consumers, f"the {sheet} sheet never applies the token"
        for prelude, _body in consumers:
            assert prelude.strip() == '.os-agent-role-badge[data-role="primary"]', (
                sheet,
                prelude.strip(),
            )


# ------------------------------------------------------- 3. cardinality: the store


def test_first_primary_is_accepted_and_lands_in_the_store():
    from swarm.core.agent_settings import get_settings, update_settings

    assert update_settings(API_SEAT, {"profile": {"role": "primary"}})["profile"]["role"] == PRIMARY
    assert get_settings(API_SEAT)["profile"]["role"] == PRIMARY


def test_second_primary_is_refused_and_names_the_incumbent():
    from swarm.core.agent_settings import update_settings

    update_settings(API_SEAT, {"profile": {"role": "primary"}})
    with pytest.raises(ValueError) as excinfo:
        update_settings(OTHER_SEAT, {"profile": {"role": "primary"}})
    message = str(excinfo.value)
    assert API_SEAT in message
    assert "Primary" in message


def test_an_alias_spelling_cannot_smuggle_a_second_primary_in():
    # The store and the API both accept `os_bot`. If only the canonical id
    # were checked, this would quietly produce two primaries.
    from swarm.core.agent_settings import update_settings

    update_settings(API_SEAT, {"profile": {"role": "os_bot"}})
    with pytest.raises(ValueError) as excinfo:
        update_settings(OTHER_SEAT, {"profile": {"role": "primary"}})
    assert API_SEAT in str(excinfo.value)


def test_a_refused_second_primary_leaves_the_store_exactly_as_it_was():
    # A refusal that half-applied would be worse than no refusal at all: the
    # loser would appear to hold the role in the UI and the store would not
    # agree.
    from swarm.core.agent_settings import get_settings, update_settings

    update_settings(API_SEAT, {"profile": {"role": "primary"}})
    before = get_settings(OTHER_SEAT)
    with pytest.raises(ValueError):
        update_settings(OTHER_SEAT, {"profile": {"role": "primary"}})
    assert get_settings(OTHER_SEAT) == before
    assert get_settings(API_SEAT)["profile"]["role"] == PRIMARY


def test_an_unrelated_field_save_on_the_incumbent_is_not_a_second_assignment():
    # The seat that already holds Primary must stay editable — refusing this
    # would make a mislabelled seat permanently unfixable.
    from swarm.core.agent_settings import get_settings, update_settings

    update_settings(API_SEAT, {"profile": {"role": "primary"}})
    out = update_settings(API_SEAT, {"new_chat_per_task": True})
    assert out["new_chat_per_task"] is True
    assert get_settings(API_SEAT)["profile"]["role"] == PRIMARY


def test_clearing_primary_hands_the_seat_over():
    from swarm.core.agent_settings import get_settings, update_settings

    update_settings(API_SEAT, {"profile": {"role": "primary"}})
    update_settings(API_SEAT, {"profile": {"role": ""}})
    assert get_settings(API_SEAT)["profile"]["role"] == ""
    assert update_settings(OTHER_SEAT, {"profile": {"role": "primary"}})["profile"]["role"] == PRIMARY
    assert get_settings(API_SEAT)["profile"]["role"] == ""


def test_non_singleton_roles_are_never_cardinality_checked():
    # Two Skeptics is a supported configuration; the gate must not have
    # leaked into the general role write.
    from swarm.core.agent_settings import update_settings

    update_settings(API_SEAT, {"profile": {"role": "skeptic"}})
    assert update_settings(OTHER_SEAT, {"profile": {"role": "skeptic"}})["profile"]["role"] == "skeptic"


def test_a_custom_seat_row_holding_primary_counts_as_the_incumbent():
    # Add-agent seats carry their own role in the blueprint library, which is a
    # different store from agent settings. One OS Bot has to mean one across
    # both, or the singleton is per-store rather than per-install.
    from swarm.core import agent_settings
    from swarm.views import blueprint_library_views

    blueprint_library_views.get_user_blueprint_library = lambda: {
        "installed": [],
        "custom": [{"id": "recipe_bot", "name": "Recipe", "role": "primary"}],
    }
    try:
        with pytest.raises(ValueError) as excinfo:
            agent_settings.update_settings(API_SEAT, {"profile": {"role": "primary"}})
        assert "recipe_bot" in str(excinfo.value)
    finally:
        agent_settings.reset_agent_settings_cache()


def test_singleton_read_side_reports_the_holder_and_the_exclusion():
    from swarm.core.agent_settings import update_settings
    from swarm.core.role_cardinality import singleton_role_holder

    assert singleton_role_holder("primary") is None
    update_settings(API_SEAT, {"profile": {"role": "primary"}})
    assert singleton_role_holder("primary") == API_SEAT
    # Excluding the seat itself is what lets the picker render Primary as
    # "current" on the seat that already holds it.
    assert singleton_role_holder("primary", exclude_agent_id=API_SEAT) is None
    # A non-singleton role has no holder to report, so the picker is not made
    # to reason about a question that does not apply.
    assert singleton_role_holder("skeptic") is None


# ------------------------------------------------- 4. a second attempt, raced


def test_two_concurrent_first_claims_produce_exactly_one_winner(monkeypatch):
    """The read, the decision and the write must share one critical section.

    Made deterministic rather than probabilistic. A plain "two threads at once"
    race passed with the lock *removed* — the GIL and the size of the window
    let one thread's write land before the other looked, so the test asserted
    nothing about mutual exclusion. Here both threads are held inside the
    decision until either a second one arrives or a short bound expires:

    * lock held — the second thread cannot enter, the wait times out, one
      writer wins and the other is refused;
    * lock absent — both read "nobody holds it", both proceed, two winners.

    The bounded wait is what makes the first case terminate: a barrier a
    correct implementation can never satisfy would deadlock rather than
    report.
    """
    from swarm.core import agent_settings, role_cardinality

    real_role_holders = role_cardinality.role_holders
    rendezvous = threading.Barrier(2, timeout=2.0)

    def pausing_role_holders(**kwargs):
        holders = real_role_holders(**kwargs)
        # Alone in the section is the lock working; the timeout is what turns
        # "cannot be satisfied" into a report instead of a deadlock.
        with contextlib.suppress(threading.BrokenBarrierError):
            rendezvous.wait()
        return holders

    monkeypatch.setattr(role_cardinality, "role_holders", pausing_role_holders)

    seats = ["seat_one", "seat_two"]
    results: list[str] = []
    errors: list[BaseException] = []

    def claim(seat: str) -> None:
        try:
            agent_settings.update_settings(seat, {"profile": {"role": "primary"}})
        except BaseException as exc:  # noqa: BLE001 - recorded, asserted below
            errors.append(exc)
        else:
            results.append(seat)

    threads = [threading.Thread(target=claim, args=(seat,)) for seat in seats]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert not any(t.is_alive() for t in threads), "a claim thread deadlocked on the lock"
    assert len(results) == 1, (results, errors)
    assert len(errors) == 1, (results, errors)
    assert isinstance(errors[0], ValueError), errors
    # The refusal names the winner, so the loser learns which seat to clear.
    loser = seats[0] if results == [seats[1]] else seats[1]
    assert results[0] in str(errors[0])
    assert loser not in str(errors[0])
    # Exactly one seat on disk, and it is the one that reported success.
    agent_settings.reset_agent_settings_cache()
    holders = [
        seat
        for seat in seats
        if agent_settings.get_settings(seat)["profile"]["role"] == PRIMARY
    ]
    assert holders == results


def test_the_write_lock_is_released_so_the_next_claim_is_not_deadlocked():
    # A lock leaked by an exception path would wedge every later role write on
    # this install. The refusals above raise, so the release is exercised here.
    from swarm.core.agent_settings import update_settings

    update_settings(API_SEAT, {"profile": {"role": "primary"}})
    with pytest.raises(ValueError):
        update_settings(OTHER_SEAT, {"profile": {"role": "primary"}})
    with pytest.raises(ValueError):
        update_settings("seat_three", {"profile": {"role": "primary"}})
    # A non-singleton role on a fourth seat still writes, proving the store is
    # not wedged rather than merely answering from a cache.
    assert update_settings("seat_four", {"profile": {"role": "gate"}})["profile"]["role"] == "gate"


# -------------------------------------------- 5. absence is a state, not a fallback


def test_with_no_holder_primary_at_rig_reports_unknown_role():
    # A "primary" that can be permanently absent is a different product from
    # one that is always present. Nothing auto-creates a seat here — the honest
    # answer is the resolver's existing no-match error, not a substituted seat.
    from swarm.core.rig_addresses import ERROR_UNKNOWN_ROLE, resolve_rig_address

    resolved = resolve_rig_address("primary@rig", active_rig="rig", catalog=_catalog_for())
    assert resolved.ok is False
    assert resolved.error == ERROR_UNKNOWN_ROLE
    assert resolved.agent_id == ""


def test_primary_at_rig_resolves_to_the_single_holder():
    from swarm.core.agent_settings import update_settings
    from swarm.core.rig_addresses import resolve_rig_address

    update_settings(API_SEAT, {"profile": {"role": "primary"}})
    catalog = _catalog_for((OTHER_SEAT, "engineer"))
    resolved = resolve_rig_address("primary@rig", active_rig="rig", catalog=catalog)
    assert resolved.ok is True
    assert resolved.agent_id == API_SEAT
    assert resolved.role == PRIMARY


def test_clearing_the_role_makes_primary_at_rig_unknown_again():
    # The deletion question answered explicitly: nothing re-creates the seat,
    # so the address reports no-match rather than resolving to a substitute.
    from swarm.core.agent_settings import update_settings
    from swarm.core.rig_addresses import ERROR_UNKNOWN_ROLE, resolve_rig_address

    update_settings(API_SEAT, {"profile": {"role": "primary"}})
    update_settings(API_SEAT, {"profile": {"role": ""}})
    resolved = resolve_rig_address("primary@rig", active_rig="rig", catalog=_catalog_for())
    assert resolved.error == ERROR_UNKNOWN_ROLE


# ------------------------------------------------------------- 6. retirement


def test_retired_roles_stay_registered_so_existing_installs_keep_resolving():
    # Unregistering would silently re-label every seat that still carries one.
    from swarm.core.agent_roles import normalize_agent_role, role_badge_label
    from swarm.core.roles.registry import ROLE_REGISTRY, get_role

    assert get_role("support") is not None
    assert get_role("chief_of_staff") is not None
    assert normalize_agent_role("cos") == "chief_of_staff"
    assert normalize_agent_role("helper") == "support"
    assert role_badge_label("cos") == "CoS"
    assert "support" in ROLE_REGISTRY


def test_retired_roles_are_not_offered_for_a_new_assignment():
    from swarm.core.agent_roles import ASSIGNABLE_ROLES, CANONICAL_ROLES
    from swarm.core.roles.registry import is_retired_role

    # Alias spellings resolve too — `cos` is a retired role, not an unknown one.
    assert is_retired_role("support") is True
    assert is_retired_role("cos") is True
    assert is_retired_role("helper") is True
    assert is_retired_role("primary") is False
    assert "support" not in ASSIGNABLE_ROLES
    assert "chief_of_staff" not in ASSIGNABLE_ROLES
    # Retired ⊂ canonical: nothing is dropped from resolution, only from the
    # catalog a picker offers.
    assert set(ASSIGNABLE_ROLES) < set(CANONICAL_ROLES)
    assert PRIMARY in ASSIGNABLE_ROLES


def test_primary_is_the_only_singleton_role():
    """Corrected premise, recorded here rather than quietly dropped.

    This used to assert ``is_singleton_role("support") is False`` and
    ``validate_role_cardinality("support", ...) is None``. Both encoded the defect
    A-176 exists to close: ``support`` is the retired spelling of ``primary``, so
    treating it as a different, non-singleton role let a support seat and a
    primary seat both pass the one check whose entire subject is uniqueness.
    ``support`` is now resolved before the comparison, so it is a singleton role
    and a support seat is an incumbent — which is what the loop below asserts for
    the roles that really are not singletons.
    """
    from swarm.core.agent_roles import validate_role_cardinality
    from swarm.core.roles.registry import SINGLETON_ROLE_IDS, is_singleton_role

    assert {PRIMARY} == SINGLETON_ROLE_IDS
    for role in ("engineer", "skeptic", "gate", "default", ""):
        assert is_singleton_role(role) is False
        assert validate_role_cardinality(role, assignee_id="a", holders={"b": "primary"}) is None
    # The retired spelling of the hub is the hub. Both directions, because
    # "support is not primary" was true of the stored *label* and false of the
    # role: `support` is refused for a *new* assignment precisely because it is
    # the role Primary already is.
    for spelling in ("support", "helper", PRIMARY, "osbot", "os_bot", "os-bot"):
        assert is_singleton_role(spelling) is True
        assert validate_role_cardinality(
            spelling, assignee_id="a", holders={"b": "support"}
        ) is not None


def test_primary_inherited_support_and_cos_authority():
    # The hub consolidation is only real if the authority moved with it.
    from swarm.core.agent_roles import (
        can_manage_agent_lifecycle,
        can_manage_topology,
        is_primary_role,
    )

    assert is_primary_role("osbot") is True
    assert is_primary_role("engineer") is False
    assert can_manage_agent_lifecycle("primary") is True
    assert can_manage_topology("primary") is True


# ------------------------------ 7. identity is resolved before it is compared


def test_the_absorption_map_is_declared_once_and_the_spa_copy_is_the_same_map():
    """Backend/frontend parity, asserted as data.

    Two languages cannot import each other, so the SPA reads a served copy of the
    registry's map. "A copy" is only honest while the two cannot disagree, so
    they are compared here **as parsed data**: an edit on either side without the
    other turns this red, rather than leaving a reviewer to notice that two
    literals drifted. No source text is read and no frontend dependency is
    needed to run it.
    """
    from swarm.core.roles.registry import ABSORBED_ROLE_IDS

    served = json.loads(SPA_ABSORBED_ROLES.read_text(encoding="utf-8"))
    assert served == ABSORBED_ROLE_IDS, (
        f"{SPA_ABSORBED_ROLES.name} no longer matches ABSORBED_ROLE_IDS in "
        "src/swarm/core/roles/registry.py. The registry is the declaration; this "
        f"copy is {served!r} and the registry says {ABSORBED_ROLE_IDS!r}."
    )


def test_the_absorption_map_only_maps_a_retired_role_onto_a_live_one():
    """Structural, so adding a role to it cannot quietly mean something else."""
    from swarm.core.roles.registry import (
        ABSORBED_ROLE_IDS,
        RETIRED_ROLE_IDS,
        ROLE_REGISTRY,
        resolve_role_identity,
    )

    assert ABSORBED_ROLE_IDS, "the map is the mechanism this decision is about"
    for absorbed, absorber in ABSORBED_ROLE_IDS.items():
        assert absorbed in ROLE_REGISTRY, absorbed
        assert absorbed in RETIRED_ROLE_IDS, absorbed
        assert absorber in ROLE_REGISTRY, absorber
        assert absorber not in RETIRED_ROLE_IDS, absorber
        # Resolution must actually reach the absorber from the retired spelling
        # and from every alias of it, or the entry documents an intention.
        for spelling in (absorbed, *(ROLE_REGISTRY[absorbed].aliases or ())):
            assert resolve_role_identity(spelling) == absorber, spelling


def test_a_seat_holding_support_blocks_a_second_primary_on_the_real_store():
    """The reproducing regression, end to end through the durable write.

    The store file is seeded directly because a *new* ``support`` assignment is
    refused by design. That refusal is also the reason the two seats can only ever
    meet on an install that already had a support seat before the rename, which
    is exactly the configuration this closes.
    """
    from swarm.core import agent_settings
    from swarm.core.agent_settings import get_settings, settings_path, update_settings

    _seed_stored_role(settings_path(), API_SEAT, "support")
    agent_settings.reset_agent_settings_cache()

    with pytest.raises(ValueError) as excinfo:
        update_settings(OTHER_SEAT, {"profile": {"role": PRIMARY}})
    assert API_SEAT in str(excinfo.value)

    # The refusal left both seats as they were, and the incumbent still *reads*
    # as Support: resolution is read-time, so nothing migrates a stored spelling
    # as a side effect of refusing a write.
    agent_settings.reset_agent_settings_cache()
    assert get_settings(API_SEAT)["profile"]["role"] == "support"
    assert get_settings(OTHER_SEAT)["profile"]["role"] != PRIMARY

    # And the refusal is about identity, not a blanket ban: clearing the seat that
    # holds the hub hands the role over, so legitimate configuration still lands.
    update_settings(API_SEAT, {"profile": {"role": ""}})
    assert update_settings(OTHER_SEAT, {"profile": {"role": PRIMARY}})["profile"]["role"] == PRIMARY


def test_the_read_side_reports_a_support_seat_as_the_holder_of_the_hub():
    """The picker's question, answered the way the write will answer it.

    Offering Primary on a second seat while this returns ``None`` is how the
    editor would advertise a configuration the API refuses, so the read side and
    the write side have to resolve identity the same way.
    """
    from swarm.core import agent_settings, role_cardinality

    _seed_stored_role(agent_settings.settings_path(), API_SEAT, "support")
    agent_settings.reset_agent_settings_cache()

    assert role_cardinality.singleton_role_holder(PRIMARY) == API_SEAT
    assert role_cardinality.singleton_role_holder(PRIMARY, exclude_agent_id=API_SEAT) is None
    assert role_cardinality.reject_duplicate_singleton_role(PRIMARY, OTHER_SEAT) is not None


def test_a_chief_of_staff_seat_is_its_own_role_and_does_not_block_a_primary():
    """A-177: absorption of machinery is not identity.

    The second half is the over-correction the decision's falsifier names. Read
    only the comment above ``RETIRED_ROLE_IDS`` and CoS looks like a synonym for
    Primary; resolve it into the hub and a CoS seat becomes a second hub, answers
    as one, and inherits a singleton it never had.
    """
    from swarm.core.agent_roles import (
        ROLE_BADGE_LABELS,
        can_manage_agent_lifecycle,
        can_manage_topology,
    )
    from swarm.core.roles.registry import (
        ABSORBED_ROLE_IDS,
        RETIRED_ROLE_IDS,
        get_role,
        is_singleton_role,
        resolve_role_identity,
        validate_role_cardinality,
    )

    cos = "chief_of_staff"
    # Retired, still registered, still resolving as a CoS rather than as a hub.
    assert cos in RETIRED_ROLE_IDS
    assert cos not in ABSORBED_ROLE_IDS
    assert get_role(cos) is not None
    for spelling in (cos, "cos", "chief", "chief-of-staff"):
        assert resolve_role_identity(spelling) == cos, spelling
        assert is_singleton_role(spelling) is False, spelling
    # Not the hub: it is not an incumbent, and it does not inherit the singleton.
    assert (
        validate_role_cardinality(PRIMARY, assignee_id="a", holders={"b": cos}) is None
    )
    # The machinery it shares is still shared, and its own badge is still its own.
    assert can_manage_topology("cos") is True
    assert can_manage_agent_lifecycle("cos") is True
    assert ROLE_BADGE_LABELS[cos] == "CoS"


def test_every_spelling_of_the_hub_answers_the_singleton_the_same_way():
    """The matrix the SPA runs too, read from the registry's own declarations.

    Parity between the two languages is not two literals agreeing by review: it is
    this loop on one side and the same vocabulary in ``primaryRole2057.test.ts``
    on the other, with the served copy compared above. Perturb either side's
    resolution and one of the two goes red.
    """
    from swarm.core.agent_roles import normalize_agent_role
    from swarm.core.roles.registry import ROLE_REGISTRY, is_singleton_role

    spellings = {PRIMARY, *(ROLE_REGISTRY[PRIMARY].aliases or ()), *(ROLE_REGISTRY["support"].aliases or ())}
    assert all(is_singleton_role(spelling) for spelling in spellings), spellings
    # And none of them is *renamed*: normalization maps a spelling onto a
    # registered role, and `support` is still registered under its own name, so a
    # stored seat keeps reading as Support. That is the no-rewrite half, and it is
    # why identity cannot simply be `normalize_agent_role`.
    assert normalize_agent_role("support") == "support"
    assert normalize_agent_role("helper") == "support"
    assert normalize_agent_role("osbot") == PRIMARY


# -------------------------------------------------------- the API refuses it too


def test_profile_http_patch_refuses_a_second_primary(api_client) -> None:
    from swarm.core.agent_settings import update_settings

    update_settings(API_SEAT, {"profile": {"role": "primary"}})
    response = api_client.patch(
        f"/v1/agents/{OTHER_SEAT}/profile/",
        {"role": "primary"},
        format="json",
    )
    assert response.status_code == 400, response.content
    assert API_SEAT.encode() in response.content


def test_settings_http_patch_refuses_a_second_primary(api_client) -> None:
    from swarm.core.agent_settings import update_settings

    update_settings(API_SEAT, {"profile": {"role": "primary"}})
    response = api_client.patch(
        f"/v1/agents/{OTHER_SEAT}/settings/",
        {"profile": {"role": "primary"}},
        format="json",
    )
    assert response.status_code == 400, response.content
    assert API_SEAT.encode() in response.content


def test_first_primary_over_http_is_a_200(api_client) -> None:
    # Non-regression guard on the same endpoint: the gate must not have closed
    # the profile API for the role that is supposed to exist.
    response = api_client.patch(
        f"/v1/agents/{API_SEAT}/profile/",
        {"role": "primary"},
        format="json",
    )
    assert response.status_code == 200, response.content
    assert response.json()["role"] == PRIMARY


def test_roles_endpoint_lists_primary(api_client) -> None:
    response = api_client.get("/v1/roles/")
    assert response.status_code == 200, response.content
    names = [row["name"] for row in response.json()["data"]]
    assert PRIMARY in names
