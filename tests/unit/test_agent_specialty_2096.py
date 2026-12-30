"""#2096 — an agent's ``specialty`` survives the settings store's allowlist.

``_ALLOWED_KEYS`` is ``frozenset(DEFAULTS)``, and the store's READ path walks
that allowlist rather than the stored body: ``public_settings`` starts from
``DEFAULTS`` and copies across only keys the allowlist names. So a key that is
written but never registered is not an error anywhere on the way back — it is a
value that has quietly stopped existing, with a 200 in the log to say nothing
went wrong.

That silent read is what these assertions are about. The round trip is checked
after a cache reset and against the JSON on disk, never against the dict the
write call returned (``_merge_and_persist`` hands back the merged row, which
would report a value the store never kept), and the pair of tests
``test_a_specialty_written_through_the_patch_path_comes_back_on_a_cold_read``
and ``test_a_key_outside_the_allowlist_is_invisible_on_read`` exist as a pair
on purpose: the second is what stops the first from being satisfied by a store
that discarded everything.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from swarm.core import agent_settings as store


@pytest.fixture
def settings_file(tmp_path, monkeypatch):
    """An isolated settings file, with the process cache dropped either side."""
    path = tmp_path / "agent_settings.json"
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(path))
    store.reset_agent_settings_cache()
    yield path
    store.reset_agent_settings_cache()


class _FakeRequest:
    """The smallest request `_payload` touches: an optional ``user``."""

    user = None


def test_a_specialty_written_through_the_patch_path_comes_back_on_a_cold_read(settings_file):
    """Write, then read through a cache that shares nothing with the write.

    Without ``reset_agent_settings_cache`` the read is answered from the same
    in-process dict the write left behind, so a key that never reached the file
    would still read back and the assertion would be vacuous.
    """
    store.update_settings("codey", {"specialty": "Assists with general coding tasks"})

    store.reset_agent_settings_cache()

    assert store.get_settings("codey")["specialty"] == "Assists with general coding tasks"
    assert store.stored_specialty("codey") == "Assists with general coding tasks"


def test_a_key_outside_the_allowlist_is_invisible_on_read(settings_file):
    """The counter-test, and the actual failure mode this file rules out.

    A key is put on disk by hand rather than through the store, because the
    store refuses one — loudly, which is not the interesting case. A value
    sitting in the file that the allowlist does not name simply does not come
    back through the public row, and that is what makes the round trip above a
    measurement rather than a tautology.
    """
    settings_file.parent.mkdir(parents=True, exist_ok=True)
    settings_file.write_text(
        json.dumps(
            {
                "schema": store.SCHEMA,
                "agents": {"codey": {"purposes": "written but never registered"}},
            }
        ),
        encoding="utf-8",
    )
    store.reset_agent_settings_cache()

    assert "purposes" not in store.get_settings("codey")
    # Still on disk, still unread: nothing rewrote the operator's file to make
    # the field go away, which is why this is a visibility bug and not a
    # deletion.
    store.reset_agent_settings_cache()
    assert json.loads(settings_file.read_text(encoding="utf-8"))["agents"]["codey"] == {
        "purposes": "written but never registered"
    }


def test_the_specialty_is_in_the_file_on_disk_not_just_in_the_merged_row(settings_file):
    """`update_settings` returns the merged row, not the filtered store."""
    store.update_settings("codey", {"specialty": "Runs the nightly reconciliation"})

    on_disk = json.loads(settings_file.read_text(encoding="utf-8"))
    assert on_disk["agents"]["codey"]["specialty"] == "Runs the nightly reconciliation"


def test_the_specialty_is_a_single_line_however_it_arrives():
    """Newlines, carriage returns, tabs and runs of spaces all collapse.

    The stored value and the rendered value have to be the same string: this is
    pasted into a routing prompt once per candidate, so a paragraph saved here
    would arrive as a block that broke the list it was meant to be one row of.
    """
    pasted = "  Assists the user\nwith\tcoding   and review\r\nof migrations  "
    assert store.normalize_specialty(pasted) == (
        "Assists the user with coding and review of migrations"
    )


def test_the_specialty_is_clipped_to_the_same_ceiling_the_router_uses():
    """One line is not enough on its own — a single line can still be an essay.

    The ceiling is read from ``router_designs`` rather than restated as a bare
    number, because the point of the assertion is that two spellings of one
    concept cannot drift: if that module's cap moves, this test fails instead
    of the two quietly disagreeing about how long a routing signal may be.
    """
    router_source = Path(store.__file__).with_name("router_designs.py").read_text(
        encoding="utf-8"
    )
    assert '"specialty": str(raw.get("specialty") or "").strip()[:' in router_source, (
        "router_designs no longer clips an agent's specialty, so the ceiling this "
        "test pins the store to has moved"
    )
    assert store.MAX_SPECIALTY == 160, (
        "the store's specialty ceiling must match router_designs' so the value a "
        "routing prompt can carry is the same whichever wrote it"
    )

    essay = "word " * 200
    clipped = store.normalize_specialty(essay)
    assert len(clipped) == store.MAX_SPECIALTY
    assert "\n" not in clipped


def test_an_absent_specialty_reads_empty_rather_than_raising(settings_file):
    """Optional, and nothing gates on it.

    Routing falls back to the system instruction when this is empty, so an
    agent that has never had a specialty written is a normal agent — not one
    whose settings row fails to load, and not one a caller has to special-case.
    """
    assert store.stored_specialty("never-configured") == ""
    assert store.get_settings("never-configured")["specialty"] == ""


def test_an_unregistered_specialty_name_is_refused_rather_than_swallowed(tmp_path):
    """The write side of the same allowlist fails loudly.

    A misspelled field must not read back as a success; the editor would
    report "Saved" and nothing would be stored.
    """
    monkey = pytest.MonkeyPatch()
    try:
        monkey.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
        store.reset_agent_settings_cache()
        with pytest.raises(ValueError, match="Unknown agent setting"):
            store.update_settings("codey", {"purpose": "the name the editor must not send"})
    finally:
        store.reset_agent_settings_cache()
        monkey.undo()


def test_the_settings_payload_publishes_it_outside_profile(settings_file):
    """The editor reads settings GET, so an unpublished field cannot be filled.

    And it is deliberately not smuggled inside `profile`: that section is the
    multi-line storefront blurb, a different field with a different shape, and a
    reader must not have to guess which of the two to ask a seat for.
    """
    from swarm.views.agent_settings_api import _payload

    store.update_settings("codey", {"specialty": "Answers questions about the ledger"})

    payload = _payload("codey", store.get_settings("codey"), _FakeRequest())
    assert payload["specialty"] == "Answers questions about the ledger"
    assert "specialty" not in json.dumps(payload["profile"])