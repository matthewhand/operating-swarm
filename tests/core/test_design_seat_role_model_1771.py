"""A designer-created seat keeps its role and its harness model (#1770/#1771).

`POST /v1/agents/design/` is the documented seat-creation path. It accepted a
`role` and a `model` in the body, stored neither, and answered 201 — so the one
place an operator could seed an OpenRig BA / Engineer / Skeptic badge or pin a
free-tier CLI model was also the one place that silently discarded both.

Each test here fails on the pre-fix code:

* `role` is absent from the persisted spec, so the rail badge is empty.
* `model` is absent from the persisted spec, so a CLI seat runs whatever
  `cli_agents.<cli>.cmd` happens to carry for the whole host.

The CLI model's own ladder (request param > seat > configured entry) is covered
in `test_seat_cli_model_precedence.py`; this file owns the persistence half.
"""

from __future__ import annotations

import pytest

from swarm.core.router_designs import (
    delete_design,
    load_designs,
    upsert_design,
    validate_design,
)


@pytest.fixture
def designs_file(tmp_path, monkeypatch):
    path = tmp_path / "router_designs.json"
    monkeypatch.setenv("SWARM_ROUTER_DESIGNS", str(path))
    return path


def _cli(agent_id: str, **extra):
    payload = {
        "kind": "cli",
        "name": agent_id.replace("-", " ").title(),
        "cli": "opencode",
    }
    payload.update(extra)
    return payload


def test_validate_design_keeps_the_role_it_was_given():
    """The falsifier: returning ``spec["role"] = ""`` here fails the assertion."""
    for wanted in ("engineer", "skeptic"):
        spec = validate_design(_cli("seat-%s" % wanted, role=wanted))
        assert spec["role"] == wanted


def test_validate_design_canonicalises_a_role_alias():
    """``reviewer`` is an alias of ``skeptic``; the durable store stores the id."""
    spec = validate_design(_cli("seat-alias", role="reviewer"))
    assert spec["role"] == "skeptic"


def test_validate_design_rejects_an_unknown_role():
    """A slug nobody registered must be refused, not stored as a badge."""
    with pytest.raises(ValueError, match="known agent role"):
        validate_design(_cli("seat-bogus", role="chief-of-stuff"))


def test_validate_design_defaults_role_to_absent_not_empty_string():
    """No role in the body means no key, so the profile rung stays reachable.

    Storing ``role: ""`` would look like a decision and shadow the durable
    profile owner that ``GET /v1/agents/`` falls back to.
    """
    spec = validate_design(_cli("seat-plain"))
    assert "role" not in spec


def test_validate_design_keeps_a_runnable_cli_model():
    """``opencode/space-bunny-free`` is CLI-runnable, so it must be storable."""
    spec = validate_design(_cli("seat-model", model="opencode/space-bunny-free"))
    assert spec["model"] == "opencode/space-bunny-free"


def test_validate_design_refuses_a_model_the_cli_cannot_run():
    """A bare id resolves to opencode's app-only tier; refuse it at create."""
    with pytest.raises(ValueError, match="is not a model the opencode CLI can run"):
        validate_design(_cli("seat-bad-model", model="gpt-4o"))


def test_validate_design_error_names_a_legal_alternative():
    """A refusal the operator cannot act on is not an error message."""
    with pytest.raises(ValueError) as excinfo:
        validate_design(_cli("seat-bad-model", model="gpt-4o"))
    message = str(excinfo.value)
    assert "opencode/space-bunny-free" in message
    assert "Leave the field empty" in message


def test_remote_model_is_not_given_the_cli_rule():
    """A remote seat's model is its own namespace; the CLI ladder must not claim it."""
    spec = validate_design({
        "kind": "remote",
        "name": "Herdr",
        "framework": "herdr",
        "model": "default",
    })
    assert spec["model"] == "default"


def test_upsert_persists_role_and_model_across_a_reload(designs_file):
    """The falsifier: storing them only on the returned spec fails the reload."""
    for agent_id, role, model in (
        ("dogfood-ba", "", "opencode/space-bunny-free"),
        ("dogfood-eng", "engineer", "opencode/space-bunny-free"),
        ("dogfood-skeptic", "skeptic", "opencode/space-bunny-free"),
    ):
        upsert_design(_cli(agent_id, role=role, model=model))

    assert designs_file.is_file()
    stored = {row["agent_id"]: row for row in load_designs()}
    assert stored["dogfood-eng"]["role"] == "engineer"
    assert stored["dogfood-skeptic"]["role"] == "skeptic"
    assert "role" not in stored["dogfood-ba"]
    for agent_id in ("dogfood-ba", "dogfood-eng", "dogfood-skeptic"):
        assert stored[agent_id]["model"] == "opencode/space-bunny-free"


def test_upsert_role_update_overwrites_in_place(designs_file):
    """Re-seeding a seat is an upsert, not a second row with a stale badge."""
    upsert_design(_cli("dogfood-skeptic", role="engineer"))
    upsert_design(_cli("dogfood-skeptic", role="skeptic"))
    rows = [row for row in load_designs() if row["agent_id"] == "dogfood-skeptic"]
    assert len(rows) == 1
    assert rows[0]["role"] == "skeptic"


def test_delete_still_removes_the_seeded_row(designs_file):
    """Seeding a badge must not make a seat undeletable."""
    upsert_design(_cli("dogfood-eng", role="engineer"))
    assert delete_design("dogfood-eng") is True
    assert load_designs() == []