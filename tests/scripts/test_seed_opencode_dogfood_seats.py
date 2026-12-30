"""Opt-in Engineer + Skeptic seed writes the design owner and nothing else (#1771).

The live Space Bunny reply is a separate prove. This file owns the seed:

* a dry run validates and leaves both stores empty;
* a real run persists ``dogfood-eng`` / ``dogfood-skeptic`` with their roles
  and the pinned CLI model, and decides those roles in the canonical store;
* a second run does not insert a duplicate row;
* a Chief of Staff (or other refused) role writes nothing;
* a model the CLI cannot run writes nothing;
* the example roster id is not a default demo seed.

Dropping ``role`` from ``SEAT_SPECS`` makes
``test_a_real_run_persists_both_seats_and_their_roles`` fail: the reloaded
row has no ``role`` key. That is the red falsifier for the badge.
"""

from __future__ import annotations

import importlib.util
import subprocess
from pathlib import Path

import httpx
import pytest

from swarm.core.agent_settings import reset_agent_settings_cache, seat_role_decision
from swarm.core.handoff_graph import DEMO_ROSTER_IDS
from swarm.core.router_designs import load_designs

_SEED_PATH = Path(__file__).resolve().parents[2] / "scripts" / "seed_opencode_dogfood_seats.py"


def _seed():
    spec = importlib.util.spec_from_file_location("seed_opencode_dogfood_seats", _SEED_PATH)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load {_SEED_PATH}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def stores(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_ROUTER_DESIGNS", str(tmp_path / "router_designs.json"))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    reset_agent_settings_cache()
    # A seed that dials a provider or a CLI fails the test instead of running.
    def _boom(*_args, **_kwargs):
        raise AssertionError("the seed must not perform I/O beyond the design stores")

    monkeypatch.setattr(httpx.Client, "send", _boom)
    monkeypatch.setattr(subprocess, "run", _boom)
    return tmp_path


def test_the_example_roster_is_not_force_seeded():
    assert "demo-opencode-dogfood" not in DEMO_ROSTER_IDS


def test_a_dry_run_writes_nothing(stores):
    written = _seed().apply_seed(dry_run=True)
    assert [row["agent_id"] for row in written] == ["dogfood-eng", "dogfood-skeptic"]
    assert written[0]["role"] == "engineer"
    assert written[1]["role"] == "skeptic"
    assert all(row["model"] == "opencode/space-bunny-free" for row in written)
    assert load_designs() == []
    assert not (stores / "router_designs.json").exists()
    assert seat_role_decision("dogfood-eng") is None


def test_a_real_run_persists_both_seats_and_their_roles(stores):
    module = _seed()
    module.apply_seed(dry_run=False)
    module.apply_seed(dry_run=False)
    stored = {row["agent_id"]: row for row in load_designs()}
    assert (stores / "router_designs.json").is_file()
    assert set(stored) == {"dogfood-eng", "dogfood-skeptic"}
    assert stored["dogfood-eng"]["role"] == "engineer"
    assert stored["dogfood-skeptic"]["role"] == "skeptic"
    assert stored["dogfood-eng"]["cli"] == "opencode"
    assert stored["dogfood-skeptic"]["model"] == "opencode/space-bunny-free"
    assert seat_role_decision("dogfood-eng") == "engineer"
    assert seat_role_decision("dogfood-skeptic") == "skeptic"
    assert all(spec["role"] not in {"chief_of_staff", "support"} for spec in module.SEAT_SPECS)


def test_a_refused_role_writes_nothing(stores):
    module = _seed()
    poisoned = [dict(row) for row in module.SEAT_SPECS]
    poisoned[0]["role"] = "chief_of_staff"
    with pytest.raises(ValueError, match="refusing to seed role chief_of_staff"):
        module.apply_seed(poisoned, dry_run=False)
    assert load_designs() == []
    assert not (stores / "router_designs.json").exists()
    assert seat_role_decision("dogfood-eng") is None


def test_a_model_the_cli_cannot_run_writes_nothing(stores):
    module = _seed()
    bad = {
        "agent_id": "dogfood-eng",
        "name": "Engineer",
        "kind": "cli",
        "cli": "opencode",
        "role": "engineer",
        "model": "gpt-4o",
    }
    with pytest.raises(ValueError, match="is not a model the opencode CLI can run"):
        module.apply_seed([bad], dry_run=False)
    assert load_designs() == []
    assert not (stores / "router_designs.json").exists()
    assert seat_role_decision("dogfood-eng") is None


def test_the_cli_entrypoint_dry_run_exits_zero(stores, capsys):
    assert _seed().main(["--dry-run"]) == 0
    out = capsys.readouterr().out
    assert "provider calls: 0" in out
    assert "dogfood-eng role=engineer" in out
    assert "dogfood-skeptic role=skeptic" in out
    assert not (stores / "router_designs.json").exists()
    assert load_designs() == []
