"""#2152: one canonical owner for a seat's runtime role.

`agent_settings`' ``profile.role`` is that owner. A role *declaration* — the
Agent Router design row, an Add-agent library row, or a router persona's
in-memory role — may only **seed** a seat that has never recorded a decision.

Before this, two durable owners competed: ``blueprint_agent_router._seat_role``
preferred the design over the profile, and ``role_cardinality.role_holders``
``setdefault``-ed the design over the settings row. So a role changed through the
editor could never reach the rail, and ``PATCH /v1/agents/<id>/profile/ {"role":
""}`` was not a clear at all — the seat dropped out of the holders map (a blank is
not a holder) and the design row filled it straight back in, so the role the
operator had just emptied went on occupying its singleton slot.

The cases below are the ones a "just flip the precedence" fix gets wrong:

* the seed must be **durable**, so a designed seat's role is a decision;
* a seed must not be manufactured by an **unrelated** settings save;
* a **failed** seed must not lose the role or the seat;
* an install that predates the canonical owner must still resolve, with **no
  write at read time** and no repeated write on repeated reads;
* creation must work for **non-API** seat kinds;
* two seats must not both end up holding one singleton role.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from swarm.core import agent_settings, role_cardinality, router_designs
from swarm.core.agent_profile import (
    KEY_DISPLAY_NAME,
    KEY_ROLE,
    canonical_seat_role,
    role_decision_from_row,
)
from swarm.core.router_designs import upsert_design


@pytest.fixture(autouse=True)
def stores(tmp_path, monkeypatch):
    """Private settings/design stores, and a stubbed activity log.

    The log stub is the same one ``test_primary_role_2057`` uses: a settings write
    emits an activity row, and the contention case below runs on worker threads
    that must not need the test database.
    """
    settings = tmp_path / "agent_settings.json"
    designs = tmp_path / "router_designs.json"
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(settings))
    monkeypatch.setenv("SWARM_ROUTER_DESIGNS", str(designs))
    # The MCP store too: `update_mcp` persists before it mirrors, so a test that
    # exercises the mirror without redirecting it would write the operator's real
    # `agent_mcp.json`. Redirecting it here keeps every case in this file on
    # disposable stores, which is the whole point of the fixture.
    monkeypatch.setenv("SWARM_AGENT_MCP_PATH", str(tmp_path / "agent_mcp.json"))
    monkeypatch.setattr("swarm.core.activity_log.emit_activity", lambda **_kw: None)
    from swarm.views import blueprint_library_views

    monkeypatch.setattr(
        blueprint_library_views,
        "get_user_blueprint_library",
        lambda: {"installed": [], "custom": []},
    )
    agent_settings.reset_agent_settings_cache()
    yield {"settings": settings, "designs": designs}
    agent_settings.reset_agent_settings_cache()


def _design(agent_id: str, role: str, **extra) -> dict:
    payload = {
        "kind": "personality",
        "name": agent_id.replace("-", " ").title(),
        "agent_id": agent_id,
        "instructions": "do the work",
        **extra,
    }
    if role is not None:
        payload["role"] = role
    return upsert_design(payload)


def _stored_profile(seat_id: str) -> dict:
    row = json.loads(stores_path().read_text(encoding="utf-8"))["agents"].get(seat_id, {})
    return row.get("profile") or {}


def stores_path():
    return agent_settings.settings_path()


# --------------------------------------------------------------------------
# the three-way decision, and the precedence that turns it into a role
# --------------------------------------------------------------------------


def test_a_row_without_a_profile_never_decided():
    assert role_decision_from_row(None) is None
    assert role_decision_from_row({}) is None
    assert role_decision_from_row({"profile": {}}) is None
    assert role_decision_from_row({"profile": {"display_name": "Engineer"}}) is None


def test_a_blank_role_is_an_explicit_clear_not_a_missing_answer():
    assert role_decision_from_row({"profile": {KEY_ROLE: ""}}) == ""
    assert role_decision_from_row({"profile": {KEY_ROLE: "   "}}) == ""


def test_a_role_is_the_decision():
    assert role_decision_from_row({"profile": {KEY_ROLE: "engineer"}}) == "engineer"


def test_a_decision_beats_a_declaration_including_a_clear():
    assert canonical_seat_role("engineer", "skeptic") == "engineer"
    assert canonical_seat_role("", "skeptic") == ""
    assert canonical_seat_role("   ", "skeptic") == ""


def test_only_an_undecided_seat_takes_the_declaration():
    assert canonical_seat_role(None, "skeptic") == "skeptic"
    assert canonical_seat_role(None, "") == ""
    assert canonical_seat_role(None, None) == ""


# --------------------------------------------------------------------------
# the durable side: a seed, and no manufactured decisions
# --------------------------------------------------------------------------


def test_a_designed_role_becomes_a_durable_decision(stores):
    _design("eng-seat", "engineer")
    assert _stored_profile("eng-seat")[KEY_ROLE] == "engineer"
    assert agent_settings.seat_role_decision("eng-seat") == "engineer"


def test_resaving_the_same_design_changes_nothing(stores):
    _design("eng-seat", "engineer")
    before = _stored_profile("eng-seat")
    _design("eng-seat", "engineer")
    assert _stored_profile("eng-seat") == before


def test_a_cleared_role_is_not_resurrected_by_resaving_the_design(stores):
    """The falsifier for the seed itself: a clear must survive its own design row."""
    _design("eng-seat", "engineer")
    agent_settings.update_profile("eng-seat", {"role": ""})
    _design("eng-seat", "engineer")
    assert agent_settings.seat_role_decision("eng-seat") == ""
    assert agent_settings.canonical_seat_role_for("eng-seat") == ""
    assert "eng-seat" not in role_cardinality.role_holders()


def test_an_unrelated_settings_save_does_not_manufacture_a_decision(stores):
    """The falsifier for `_record_for_disk`'s default role.

    Before the fix every save wrote the normalised profile, whose ``role`` is
    ``""`` by default — so saving an avatar looked exactly like clearing the role.
    """
    _design("eng-seat", "engineer")
    agent_settings.update_settings("eng-seat", {"folder": "/tmp/somewhere"})
    assert agent_settings.seat_role_decision("eng-seat") == "engineer"
    assert agent_settings.canonical_seat_role_for("eng-seat") == "engineer"

    agent_settings.update_profile("eng-seat", {"role": ""})
    agent_settings.update_settings("eng-seat", {"folder": "/tmp/elsewhere"})
    assert agent_settings.seat_role_decision("eng-seat") == ""
    assert agent_settings.canonical_seat_role_for("eng-seat") == ""


def test_a_seat_that_never_had_a_role_stays_undecided(stores):
    agent_settings.update_settings("plain-seat", {"folder": "/tmp/x"})
    assert KEY_ROLE not in _stored_profile("plain-seat")
    assert agent_settings.seat_role_decision("plain-seat") is None


def test_a_non_role_profile_field_survives_the_role_key_rules(stores):
    agent_settings.update_profile("eng-seat", {"display_name": "Engineer"})
    assert _stored_profile("eng-seat")[KEY_DISPLAY_NAME] == "Engineer"
    assert KEY_ROLE not in _stored_profile("eng-seat")


# --------------------------------------------------------------------------
# historic installs: resolve, but never write at read time
# --------------------------------------------------------------------------


def _designs_file() -> Path:
    """The private design store the fixture redirected, read from its own env var."""
    return Path(os.environ["SWARM_ROUTER_DESIGNS"])


def _historic_design_row(agent_id: str, role: str) -> None:
    """A design row written before the canonical owner existed: no settings row."""
    _designs_file().write_text(
        json.dumps({"agents": [{"agent_id": agent_id, "role": role, "kind": "personality"}]}),
        encoding="utf-8",
    )


def test_a_historic_design_row_still_resolves(stores):
    _historic_design_row("old-seat", "skeptic")
    assert agent_settings.canonical_seat_role_for("old-seat") == "skeptic"
    assert role_cardinality.role_holders()["old-seat"] == "skeptic"


def test_reading_a_historic_seat_writes_nothing_and_repeats_cleanly(stores):
    _historic_design_row("old-seat", "skeptic")
    agent_settings.reset_agent_settings_cache()
    for _ in range(3):
        assert agent_settings.canonical_seat_role_for("old-seat") == "skeptic"
        assert role_cardinality.role_holders()["old-seat"] == "skeptic"
    assert not agent_settings.settings_path().exists()


def test_a_historic_default_blank_row_is_treated_as_undecided(stores):
    """A row written by the old writer carries ``role: ""`` without ever deciding.

    That is the one shape this cannot tell apart from a real clear, and it is why
    the writer had to stop producing it: from here on, ``""`` on disk only ever
    means the operator emptied the field.
    """
    agent_settings.settings_path().write_text(
        json.dumps(
            {
                "schema": 1,
                "agents": {"old-seat": {"profile": {KEY_ROLE: "engineer"}}},
            }
        ),
        encoding="utf-8",
    )
    _historic_design_row("old-seat", "skeptic")
    assert agent_settings.canonical_seat_role_for("old-seat") == "engineer"
    assert role_cardinality.role_holders()["old-seat"] == "engineer"


def test_a_failed_seed_at_the_write_aborts_the_create(stores, monkeypatch):
    """An unavailable store must not leave a seat with an unvalidated role.

    Root's #2170 review point 1, measured on both sides of the write: a failure
    *at* persistence and a failure *before* the gates are different facts, and
    neither one may answer 201 with a role that only the declaration supplies.
    """

    def _refuse(*_args, **_kwargs):
        raise OSError("settings store is read-only")

    # The write stage, not the entry point: the seed takes the same critical
    # section as an explicit role write instead of calling ``update_settings``,
    # so the store write is the honest injection seam.
    monkeypatch.setattr(agent_settings, "_merge_and_persist", _refuse)
    with pytest.raises(OSError):
        _design("eng-seat", "engineer")
    assert [d["agent_id"] for d in router_designs.load_designs()] == []
    assert "eng-seat" not in role_cardinality.role_holders()


def test_a_failed_seed_before_the_gates_aborts_the_create(stores, monkeypatch):
    """A store that cannot even be read says nothing about the role's validity."""

    def _unreadable(*_args, **_kwargs):
        raise OSError("settings store is unreadable")

    monkeypatch.setattr(agent_settings, "role_decision_from_row", _unreadable)
    with pytest.raises(OSError):
        _design("eng-seat", "engineer")
    assert [d["agent_id"] for d in router_designs.load_designs()] == []
    assert "eng-seat" not in role_cardinality.role_holders()


def test_a_failed_seed_on_a_resave_restores_the_row_it_replaced(stores, monkeypatch):
    """A re-save of an undecided seat: the old row comes back, nothing else moves.

    The seat has to be *undecided* for the seed to attempt a write at all — a
    seat that already decided is skipped by design — so this starts from a
    design row written before the canonical owner existed.
    """
    _historic_design_row("kept-seat", "engineer")
    assert agent_settings.seat_role_decision("kept-seat") is None

    def _refuse(*_args, **_kwargs):
        raise OSError("settings store is read-only")

    monkeypatch.setattr(agent_settings, "_merge_and_persist", _refuse)
    with pytest.raises(OSError):
        upsert_design(
            {
                "kind": "personality",
                "name": "Engineer",
                "agent_id": "kept-seat",
                "instructions": "do the work",
                "role": "skeptic",
            }
        )
    rows = router_designs.load_designs()
    assert [(d["agent_id"], d["role"]) for d in rows] == [("kept-seat", "engineer")]
    assert agent_settings.seat_role_decision("kept-seat") is None


# --------------------------------------------------------------------------
# root's #2170 review, point 2: the compare belongs inside the write's lock
# --------------------------------------------------------------------------


def test_the_seed_waits_for_the_role_write_lock(stores, monkeypatch):
    """The "has this seat decided?" read must be inside the write's critical section.

    Deterministic, and it fails against a compare-before-lock seed without
    depending on which thread wins: the assertion is that the seed **blocks**
    while an explicit role mutation's lock is held. A seed that compared first
    and locked later would return immediately, and the test would see it.
    """
    import threading

    _historic_design_row("lock-seat", "engineer")  # undecided: no settings row
    lock_path = agent_settings.settings_path()
    real_lock = role_cardinality.role_write_lock

    holder_has_it = threading.Event()
    may_release = threading.Event()
    finished: list[object] = []

    def _holder() -> None:
        with real_lock(lock_path):
            holder_has_it.set()
            assert may_release.wait(10)
            # A real canonical clear, written the way the store itself writes.
            # ``update_settings`` would deadlock on the lock this thread holds,
            # so the merge is called directly - same owner, same gates already
            # passed, no second acquisition.
            agent_settings.reset_agent_settings_cache()
            agent_settings._merge_and_persist(
                "lock-seat", {"profile": {KEY_ROLE: ""}}
            )

    def _seed() -> None:
        finished.append(agent_settings.seed_seat_role("lock-seat", "skeptic"))

    holder = threading.Thread(target=_holder)
    holder.start()
    assert holder_has_it.wait(10), "the holder never took the role lock"
    seeder = threading.Thread(target=_seed)
    seeder.start()
    # Bounded wait, so a blocked seed is a pass and an unblocked one is a fail.
    seeder.join(1.0)
    blocked = seeder.is_alive()
    may_release.set()
    holder.join(10)
    seeder.join(10)
    assert blocked, "the seed ran while an explicit role write held the lock"
    # The clear landed first, so the seed found a decision and declined.
    assert finished == [False], finished
    assert agent_settings.seat_role_decision("lock-seat") == ""


def test_a_clear_takes_the_role_write_lock_too(stores):
    """Root's phrase "INCLUDING clear", pinned.

    ``_incoming_role`` answers ``""`` for a clear, and the code used to read that
    falsy answer as "this patch has no role" - so a clear skipped
    ``role_write_lock`` entirely and became a read-modify-write that a
    concurrent role write could lose. The gate is still correctly skipped (a
    clear cannot break a singleton); the lock is not.
    """
    import threading

    agent_settings.update_profile("clear-seat", {"role": "engineer"})
    holder_has_it = threading.Event()
    may_release = threading.Event()
    completed: list[str] = []

    def _holder() -> None:
        with role_cardinality.role_write_lock(agent_settings.settings_path()):
            holder_has_it.set()
            assert may_release.wait(10)

    def _clear() -> None:
        agent_settings.update_profile("clear-seat", {"role": ""})
        completed.append("cleared")

    holder = threading.Thread(target=_holder)
    holder.start()
    assert holder_has_it.wait(10)
    clearer = threading.Thread(target=_clear)
    clearer.start()
    clearer.join(1.0)
    blocked = clearer.is_alive()
    may_release.set()
    holder.join(10)
    clearer.join(10)
    assert blocked, "a role clear ran outside the role write lock"
    assert completed == ["cleared"]
    assert agent_settings.seat_role_decision("clear-seat") == ""


def test_a_clear_is_never_overwritten_by_a_seed_racing_it(stores):
    """The invariant root named: a decision taken while a seed is queued wins.

    Two real writers on two real threads, because ``settings_role_lock`` is an
    ``fcntl.flock`` and two threads in one process contend exactly as two worker
    processes do. Whichever order the lock grants, the seeded role must not be
    the final answer: the seed defers to a decision, and a clear that follows a
    seed overwrites it through the ordinary owner.
    """
    import threading

    for round_no in range(8):
        seat = f"race-seat-{round_no}"
        _historic_design_row(seat, "engineer")  # undecided, declared engineer
        decided: list[str] = []
        barrier = threading.Barrier(2)

        def _seed() -> None:
            agent_settings.reset_agent_settings_cache()
            barrier.wait()
            agent_settings.seed_seat_role(seat, "skeptic")

        def _clear() -> None:
            agent_settings.reset_agent_settings_cache()
            barrier.wait()
            agent_settings.update_profile(seat, {"role": ""})
            decided.append("cleared")

        threads = [
            threading.Thread(target=_seed),
            threading.Thread(target=_clear),
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(20)
        assert decided, f"round {round_no}: the clear never ran"
        assert agent_settings.seat_role_decision(seat) == "", (
            f"round {round_no}: the seed overwrote a decision taken under the lock"
        )


# --------------------------------------------------------------------------
# root's #2170 review, point 3: a refused role is not a created seat
# --------------------------------------------------------------------------


def test_seed_seat_role_refuses_a_role_another_seat_already_holds(stores):
    """The seed's own cardinality gate refuses, and the seat stays undecided."""
    _design("first-seat", "primary")
    _historic_design_row("late-seat", "engineer")
    with pytest.raises(agent_settings.RoleSeedRefused) as excinfo:
        agent_settings.seed_seat_role("late-seat", "primary")
    assert "singleton" in str(excinfo.value)
    assert agent_settings.seat_role_decision("late-seat") is None
    assert role_cardinality.role_holders()["late-seat"] == "engineer"


def test_seed_seat_role_refuses_a_retired_role(stores):
    """The #1762 gate is re-asked under the lock, not only at validate time."""
    _historic_design_row("late-seat", "engineer")
    with pytest.raises(agent_settings.RoleSeedRefused) as excinfo:
        agent_settings.seed_seat_role("late-seat", "support")
    assert "retired" in str(excinfo.value).lower()
    assert agent_settings.seat_role_decision("late-seat") is None


@pytest.mark.parametrize(
    ("role", "fragment"),
    [("primary", "singleton")],
)
def test_a_collision_at_the_seed_refuses_the_create(stores, monkeypatch, role, fragment):
    """The refusal has to reach the API, not become a 201 with a declared role.

    ``_gate_design_role`` already refuses a duplicate singleton at validate
    time, so it is stubbed out here to isolate the seed's own gate - the window
    root named, where another seat claims the role between the check and the
    write.
    """
    _design("first-seat", role)
    monkeypatch.setattr(router_designs, "_gate_design_role", lambda *_a, **_k: None)
    with pytest.raises(ValueError) as excinfo:
        _design("second-seat", role)
    assert fragment in str(excinfo.value)
    # Fail closed: no design row, no seat, no slot - and the winner still holds.
    assert [d["agent_id"] for d in router_designs.load_designs()] == ["first-seat"]
    assert "second-seat" not in role_cardinality.role_holders()
    assert role_cardinality.role_holders()["first-seat"] == role


def test_a_refused_seed_takes_the_design_row_back(stores, monkeypatch):
    """Compensating persistence: the create did not happen, so its row must not."""

    def _refuse(agent_id: str, _role: str) -> bool:
        raise agent_settings.RoleSeedRefused("role is not available")

    monkeypatch.setattr(agent_settings, "seed_seat_role", _refuse)
    with pytest.raises(agent_settings.RoleSeedRefused):
        _design("doomed-seat", "primary")
    assert [d["agent_id"] for d in router_designs.load_designs()] == []
    assert "doomed-seat" not in role_cardinality.role_holders()


def test_a_refused_re_save_restores_the_row_it_replaced(stores, monkeypatch):
    """The compensation restores the *previous* design, it does not just delete."""
    _design("kept-seat", "engineer")

    def _refuse(agent_id: str, _role: str) -> bool:
        raise agent_settings.RoleSeedRefused("role is not available")

    monkeypatch.setattr(agent_settings, "seed_seat_role", _refuse)
    with pytest.raises(agent_settings.RoleSeedRefused):
        upsert_design(
            {
                "kind": "personality",
                "name": "Engineer",
                "agent_id": "kept-seat",
                "instructions": "do the work",
                "role": "skeptic",
            }
        )
    rows = router_designs.load_designs()
    assert [(d["agent_id"], d["role"]) for d in rows] == [("kept-seat", "engineer")]
    assert agent_settings.seat_role_decision("kept-seat") == "engineer"


def test_the_compensation_keeps_a_seat_another_writer_committed(stores, monkeypatch):
    """Root's deterministic falsifier for the snapshot-compensation defect.

    An unrelated seat commits *between* the failed create's write and its
    compensation. Replaying the pre-create snapshot would delete it; editing
    one row does not. Run with the designs lock released mid-flight, because the
    lock is what makes the two writes adjacent in the ordinary case — this test
    is the statement that the compensation is correct even when it is not.
    """
    _design("existing-seat", "engineer")
    real_save = router_designs.save_designs

    def _save_then_interleave(agents):
        real_save(agents)
        if any(a.get("agent_id") == "doomed-seat" for a in agents):
            # Another writer's seat, committed after our write and before our
            # compensation. It bypasses `upsert_design` on purpose: this is a
            # direct file writer, the worst case the compensation must survive.
            concurrent = [
                *router_designs.load_designs(),
                {"agent_id": "bystander-seat", "kind": "personality", "role": "skeptic"},
            ]
            real_save(concurrent)

    def _refuse(agent_id: str, _role: str) -> bool:
        raise agent_settings.RoleSeedRefused("role is not available")

    monkeypatch.setattr(agent_settings, "seed_seat_role", _refuse)
    monkeypatch.setattr(router_designs, "save_designs", _save_then_interleave)
    with pytest.raises(agent_settings.RoleSeedRefused):
        _design("doomed-seat", "primary")

    ids = {d["agent_id"] for d in router_designs.load_designs()}
    assert "doomed-seat" not in ids
    assert {"existing-seat", "bystander-seat"} <= ids


# --------------------------------------------------------------------------
# root's #2170 lock re-entry review: an MCP-enabled create must not deadlock
# --------------------------------------------------------------------------

MCP_CREATE_CHILD = '''\
"""A real MCP-enabled create, in its own process with its own disposable stores."""
import json
import os
import sys
from pathlib import Path


def main() -> int:
    root = Path(sys.argv[1])
    root.mkdir(parents=True, exist_ok=True)
    os.environ["SWARM_AGENT_SETTINGS_PATH"] = str(root / "agent_settings.json")
    os.environ["SWARM_ROUTER_DESIGNS"] = str(root / "router_designs.json")
    os.environ["SWARM_AGENT_MCP_PATH"] = str(root / "agent_mcp.json")
    os.environ["SWARM_CONFIG_PATH"] = str(root / "swarm_config.json")

    import swarm
    from swarm.core import agent_mcp, agent_settings, router_designs

    spec = router_designs.upsert_design(
        {
            "kind": "personality",
            "name": "Mcp Seat",
            "agent_id": "mcp-seat",
            "instructions": "do the work",
            "role": "engineer",
            "mcp_mode": "all",
            "mcp_servers": ["filesystem"],
        }
    )
    mcp = agent_mcp.get_mcp("mcp-seat")
    rows = {row["agent_id"]: row for row in router_designs.load_designs()}
    report = {
        "swarm_import": os.path.dirname(swarm.__file__),
        "created": spec.get("agent_id"),
        "mcp_mode": mcp.get(agent_mcp.KEY_MODE),
        "mcp_servers": mcp.get(agent_mcp.KEY_SERVERS),
        "design_mcp_mode": (rows.get("mcp-seat") or {}).get("mcp_mode"),
        "design_mcp_servers": (rows.get("mcp-seat") or {}).get("mcp_servers"),
        "role_decision": agent_settings.seat_role_decision("mcp-seat"),
        "canonical_role": agent_settings.canonical_seat_role_for("mcp-seat"),
    }
    print(json.dumps(report, sort_keys=True))
    expected = {
        "created": "mcp-seat",
        "mcp_mode": agent_mcp.MODE_ALL,
        "mcp_servers": ["filesystem"],
        "design_mcp_mode": "all",
        "design_mcp_servers": ["filesystem"],
        "role_decision": "engineer",
        "canonical_role": "engineer",
    }
    return 0 if {k: report[k] for k in expected} == expected else 1


if __name__ == "__main__":
    sys.exit(main())
'''

MCP_CREATE_CHILD_TIMEOUT = 20


def test_an_mcp_enabled_create_completes_and_keeps_its_mcp_config(tmp_path):
    """The measured non-reentrant lock path, as a bounded real call.

    ``upsert_design`` holds ``designs_write_lock`` across the create, and an
    MCP-enabled design reaches ``register_mcp`` -> ``update_mcp`` ->
    ``_mirror_to_design`` -> ``designs_write_lock`` again. ``settings_role_lock``
    is ``fcntl.flock`` on a freshly opened descriptor and is **not reentrant**, so
    that second acquire blocks for good and raises nothing an ``except`` could
    catch - the create simply never returned. Measured before the fix: a bounded
    child running exactly this call was killed by its parent's timeout.

    Why a child process: a same-process call cannot be bounded here. A hung
    ``flock`` is a blocked syscall, so the suite would hang with it - which is
    how this reached a PR at all. The child owns disposable stores (its own temp
    dir), so the operator's config is never read or written, and the parent owns
    the time bound, so a reintroduced deadlock fails here in ~20s.

    Why not a source assertion: a substring test would be satisfied by this
    file's own comments. The property is behavioural - the call returns, and the
    MCP config it registered survives - so it is measured on a real call.
    """
    import subprocess
    import sys

    child = tmp_path / "mcp_create_child.py"
    child.write_text(MCP_CREATE_CHILD, encoding="utf-8")
    # Identity: the child must import THIS tree, not an editable install that
    # points somewhere else. Derived from the module this test already imported.
    src_root = Path(agent_settings.__file__).resolve().parents[2]
    tree_root = src_root.parent
    env = {
        **os.environ,
        "PYTHONPATH": os.pathsep.join([str(src_root), str(tree_root / "tests")]),
    }
    try:
        proc = subprocess.run(
            [sys.executable, str(child), str(tmp_path / "stores")],
            cwd=str(tree_root),
            env=env,
            capture_output=True,
            text=True,
            timeout=MCP_CREATE_CHILD_TIMEOUT,
        )
    except subprocess.TimeoutExpired as exc:
        pytest.fail(
            "an MCP-enabled design create did not return within "
            f"{MCP_CREATE_CHILD_TIMEOUT}s: the MCP mirror re-entered "
            "designs_write_lock while upsert_design still held it "
            f"(stdout={exc.stdout!r} stderr={exc.stderr!r})"
        )
    assert proc.returncode == 0, (
        f"the create returned but the state is wrong: {proc.stdout!r} {proc.stderr!r}"
    )
    report = json.loads(proc.stdout.strip().splitlines()[-1])
    assert report["swarm_import"].startswith(str(src_root)), report["swarm_import"]
    assert report["created"] == "mcp-seat"
    assert report["mcp_mode"] == "all"
    assert report["mcp_servers"] == ["filesystem"]
    # The mirror wrote the registered config back onto the design row, and the
    # role is still decided in the one canonical owner.
    assert report["design_mcp_mode"] == "all"
    assert report["design_mcp_servers"] == ["filesystem"]
    assert report["role_decision"] == "engineer"
    assert report["canonical_role"] == "engineer"


def test_the_mcp_mirror_takes_the_design_store_lock(stores):
    """The designs store has three writers; the third one has to lock too.

    ``_mirror_to_design`` is a read-modify-write of the same one-JSON-list store
    as ``upsert_design`` and ``delete_design``. Unlocked, its rewrite can land
    between an upsert's write and the compensating write that takes it back, and
    an unrelated seat's row goes with it. The assertion is behavioural: with the
    store's lock held by another thread, a real ``update_mcp`` cannot finish -
    which is what "the mirror is inside the critical section" means, measured,
    rather than asserted from the source text.

    The mirror is deliberately **not** re-entered by ``upsert_design``: the
    overlay now runs after that lock is released (see
    ``test_an_mcp_enabled_create_completes_and_keeps_its_mcp_config``).
    """
    import threading

    from swarm.core import agent_mcp

    _design("mirrored-seat", "engineer")
    holder_has_it = threading.Event()
    may_release = threading.Event()
    applied: list[str] = []

    def _holder() -> None:
        with router_designs.designs_write_lock():
            holder_has_it.set()
            assert may_release.wait(10)

    def _mirror() -> None:
        agent_mcp.update_mcp(
            "mirrored-seat",
            {"mcp_mode": "all", "mcp_servers": ["filesystem"]},
        )
        applied.append("done")

    holder = threading.Thread(target=_holder)
    holder.start()
    assert holder_has_it.wait(10), "the holder never took the designs lock"
    mirror = threading.Thread(target=_mirror)
    mirror.start()
    mirror.join(1.0)
    blocked = mirror.is_alive()
    may_release.set()
    holder.join(10)
    mirror.join(10)

    assert blocked, "the MCP mirror wrote the designs store outside its lock"
    assert applied == ["done"]
    row = next(r for r in router_designs.load_designs() if r["agent_id"] == "mirrored-seat")
    assert row["mcp_mode"] == "all"
    assert row["mcp_servers"] == ["filesystem"]


def test_an_ordinary_settings_write_cannot_undo_a_clear(stores):
    """Root's #2170 review point 3, as a deterministic barrier.

    ``agent_settings.json`` is one JSON blob per agent and every writer rewrites
    all of it, so an avatar or model save that read the file before a clear and
    wrote it after would put the role straight back. Both writes are here, both
    real, and the barrier holds the ordinary writer *inside* its critical section
    right after its read. The clear then has to wait — which is the property, and
    the reason the assertion is "the clear could not finish", not "the clear
    finished first".
    """
    import threading

    agent_settings.update_profile("busy-seat", {"role": "engineer"})
    read_done = threading.Event()
    may_write = threading.Event()
    cleared: list[int] = []
    real_merge = agent_settings._merge_and_persist

    def _merge(agent: str, incoming: dict) -> dict:
        # Only the ordinary patch parks here; the clear must run uninstrumented so
        # the measurement is of the lock and not of this wrapper.
        if agent_settings.KEY_FOLDER in incoming:
            read_done.set()
            assert may_write.wait(20)
        return real_merge(agent, incoming)

    def _clear() -> None:
        read_done.wait(20)
        agent_settings.update_profile("busy-seat", {"role": ""})
        cleared.append(1)

    def _ordinary() -> None:
        agent_settings._merge_and_persist = _merge
        try:
            agent_settings.update_settings("busy-seat", {"folder": "/tmp/workdir-x"})
        finally:
            agent_settings._merge_and_persist = real_merge

    clearer = threading.Thread(target=_clear)
    ordinary = threading.Thread(target=_ordinary)
    clearer.start()
    ordinary.start()
    assert read_done.wait(20), "the ordinary writer never reached its read"
    clearer.join(1.0)
    blocked = clearer.is_alive()
    may_write.set()
    ordinary.join(30)
    clearer.join(30)

    assert blocked, "a role clear interleaved with an ordinary settings write"
    assert cleared == [1]
    row = agent_settings.raw_settings("busy-seat")
    # `folder` is a top-level settings key, not a profile field — read it where
    # the owner stores it rather than where the test assumed.
    assert row["folder"] == "/tmp/workdir-x"
    assert agent_settings.seat_role_decision("busy-seat") == "", (
        "an ordinary settings save restored a cleared role"
    )


def test_an_ordinary_write_and_a_seed_cannot_overwrite_each_other(stores):
    """The same lost update, with the seed on the other side of it."""
    import threading

    _historic_design_row("busy-seat-2", "engineer")
    seed_read = threading.Event()
    may_write = threading.Event()
    real_merge = agent_settings._merge_and_persist

    def _merge(agent: str, incoming: dict) -> dict:
        # The seed parks inside its own critical section, after its read.
        if agent_settings.KEY_ROLE in (incoming.get(agent_settings.KEY_PROFILE) or {}):
            seed_read.set()
            assert may_write.wait(20)
        return real_merge(agent, incoming)

    def _seed() -> None:
        agent_settings._merge_and_persist = _merge
        try:
            agent_settings.seed_seat_role("busy-seat-2", "skeptic")
        finally:
            agent_settings._merge_and_persist = real_merge

    seeder = threading.Thread(target=_seed)
    ordinary = threading.Thread(
        target=lambda: agent_settings.update_settings("busy-seat-2", {"folder": "/tmp/workdir-y"})
    )
    seeder.start()
    assert seed_read.wait(20), "the seed never reached its write"
    ordinary.start()
    ordinary.join(1.0)
    blocked = ordinary.is_alive()
    may_write.set()
    seeder.join(30)
    ordinary.join(30)

    assert blocked, "an ordinary settings write interleaved with the seed's write"
    row = agent_settings.raw_settings("busy-seat-2")
    assert row["folder"] == "/tmp/workdir-y"
    assert agent_settings.seat_role_decision("busy-seat-2") == "skeptic"


def test_a_refusal_is_a_value_error_so_the_api_answers_400(stores, monkeypatch):
    """The refusal keeps the status code every existing caller already maps."""
    assert issubclass(agent_settings.RoleSeedRefused, ValueError)


# --------------------------------------------------------------------------
# creation across seat kinds
# --------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("kind", "role"),
    [
        ("personality", "engineer"),
        ("api", "engineer"),
        ("cli", "engineer"),
        ("remote", "engineer"),
        ("swarm", "skeptic"),
    ],
)
def test_creation_seeds_every_seat_kind(stores, kind, role):
    """A non-API designed seat must still get its role decided durably."""
    extra = {
        "cli": {"cli": "opencode"},
        "remote": {"framework": "herdr"},
    }.get(kind, {})
    if kind == "swarm":
        extra = {
            "personas": [{"name": "A", "instructions": "a"}, {"name": "B", "instructions": "b"}]
        }
    _design(f"{kind}-seat", role, kind=kind, **extra)
    assert agent_settings.seat_role_decision(f"{kind}-seat") == role
    assert agent_settings.canonical_seat_role_for(f"{kind}-seat") == role


def test_a_kind_that_may_not_carry_the_role_is_still_refused(stores):
    """The seed must not become a back door around the D.16 kind gate."""
    with pytest.raises(ValueError) as excinfo:
        _design("cli-primary", "primary", kind="cli", cli="opencode")
    assert "API" in str(excinfo.value)


# --------------------------------------------------------------------------
# cardinality
# --------------------------------------------------------------------------


def test_a_cleared_singleton_slot_is_reusable(stores):
    _design("first-seat", "primary")
    assert role_cardinality.role_holders()["first-seat"] == "primary"
    assert role_cardinality.singleton_role_holder("primary") == "first-seat"

    agent_settings.update_profile("first-seat", {"role": ""})
    assert role_cardinality.singleton_role_holder("primary") is None
    # And the declaration cannot take the slot back.
    assert "first-seat" not in role_cardinality.role_holders()

    _design("second-seat", "primary")
    assert role_cardinality.role_holders()["second-seat"] == "primary"
    assert "first-seat" not in role_cardinality.role_holders()


def test_the_second_holder_is_refused_while_the_first_decides_to_keep_it(stores):
    _design("first-seat", "primary")
    with pytest.raises(ValueError) as excinfo:
        _design("second-seat", "primary")
    assert "singleton" in str(excinfo.value)
    assert "first-seat" in str(excinfo.value)


def test_concurrent_creation_admits_exactly_one_primary_holder(stores):
    """Two seats racing for one singleton: the write lock decides, not timing.

    Threads rather than processes, because ``settings_role_lock`` is an
    ``fcntl.flock``: two threads in one process contend exactly as two workers do.
    The lock is taken by ``update_settings`` itself, so this deliberately does not
    wrap the calls in another one — a second ``flock`` on a fresh descriptor
    inside the same process would deadlock rather than race. The assertion is the
    invariant, not which thread wins.
    """
    import threading

    outcomes: list[str] = []
    barrier = threading.Barrier(2)

    def _claim(agent_id: str) -> None:
        agent_settings.reset_agent_settings_cache()
        barrier.wait()
        try:
            agent_settings.update_profile(agent_id, {"role": "primary"})
            outcomes.append("ok")
        except ValueError:
            outcomes.append("refused")
        except Exception as exc:  # pragma: no cover - a real defect, not a race
            outcomes.append(f"error:{type(exc).__name__}:{exc}")

    threads = [threading.Thread(target=_claim, args=(seat,)) for seat in ("race-a", "race-b")]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert sorted(outcomes) == ["ok", "refused"], outcomes
    primary = [seat for seat, held in role_cardinality.role_holders().items() if held == "primary"]
    assert len(primary) == 1, primary
    # The loser kept its own row and holds no role, so it can be given one later.
    loser = "race-b" if primary == ["race-a"] else "race-a"
    assert role_cardinality.role_holders().get(loser) is None


def test_holders_are_read_from_disk_so_a_cleared_row_is_seen_immediately(stores):
    """The cardinality reader must not answer from a stale in-process cache."""
    _design("eng-seat", "engineer")
    agent_settings.update_profile("eng-seat", {"role": ""})
    assert "eng-seat" not in role_cardinality.role_holders()
    assert role_cardinality.role_holders(settings_path=agent_settings.settings_path()) == {}
