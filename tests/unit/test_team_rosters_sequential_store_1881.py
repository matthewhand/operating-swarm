"""The stored default for a roster's sequential-run flag.

Split from ``tests/core/test_team_roster_sequential_1881.py`` because these
are pure store normalisation — no event loop, so no ``asyncio`` marker.

Off is a decision, not an omission: a roster written before the flag existed
must keep fanning its members out concurrently when the operator upgrades.
"""

from swarm.core.team_rosters import normalize_roster, serialize_roster


def test_sequential_defaults_off_so_existing_rosters_are_untouched():
    """Absent → False. A roster that predates the flag must not change."""
    roster = normalize_roster({"id": "office", "name": "Office", "members": []})
    assert roster["sequential"] is False
    assert serialize_roster(roster)["sequential"] is False


def test_sequential_flag_is_coerced_to_a_bool():
    """Anything that is not a recognised truthy value means off."""
    cases = [
        (None, False),
        ("", False),
        (False, False),
        (0, False),
        ("false", False),
        ("off", False),
        ("maybe", False),
        (True, True),
        (1, True),
        ("true", True),
        ("yes", True),
    ]
    for raw, expected in cases:
        roster = normalize_roster(
            {"id": "office", "name": "Office", "members": [], "sequential": raw}
        )
        assert roster["sequential"] is expected, raw


def test_sequential_survives_the_public_serializer():
    stored = normalize_roster(
        {"id": "office", "name": "Office", "members": [], "sequential": True}
    )
    assert serialize_roster(stored)["sequential"] is True


def test_upsert_keeps_the_flag_in_the_persisted_document(tmp_path, monkeypatch):
    """``upsert_roster`` whitelists the keys it writes; this is the one.

    The whitelist is the difference between a setting that survives a reload
    and one that quietly reverts, so it is asserted where it is written.
    """
    from swarm.core import team_rosters as store

    cfg = tmp_path / "cfg"
    cfg.mkdir()
    monkeypatch.setattr(store, "get_user_config_dir_for_swarm", lambda: cfg)
    monkeypatch.setattr(store, "ensure_swarm_directories_exist", lambda: None)
    store.reset_team_rosters()

    stored = store.upsert_roster({"id": "squad", "name": "Squad", "members": [], "sequential": True})
    assert stored["sequential"] is True

    store.reset_team_rosters()
    reloaded = store.load_team_rosters()["squad"]
    assert reloaded["sequential"] is True
    store.reset_team_rosters()
