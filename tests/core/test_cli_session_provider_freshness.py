"""The provider-store freshness an operator needs on a session list.

An operator looking at a CLI session list has to tell three cases apart, and
the row list alone cannot: a provider that never had sessions, a provider
whose store stopped persisting, and a provider with recent work. An empty
``sessions`` array and a store full of month-old rows are the same JSON.

``provider_store_freshness`` reports what the provider's own store says about
its newest thread — the newest persisted stamp and its age — as additive fields
on the existing ``cli_session_list`` payload. Nothing here filters, reorders,
re-reads the store, or invents a row, and no staleness threshold is invented:
the age is a measurement, not a verdict.

The store is synthetic and lives in ``tmp_path``. Codex's real store is opened
read-only by the code under test and is never copied or asserted against.
"""

from __future__ import annotations

import sqlite3
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from rest_framework.test import APIClient

from swarm.core import agent_settings as settings_store
from swarm.core.cli_session_select import list_cli_sessions

FRESH_KEYS = frozenset(
    {
        "provider_listed_sessions",
        "provider_newest_at",
        "provider_newest_age_seconds",
    }
)

#: Every key the payload carried before the observation was added. Asserting the
#: full set — not a subset — is what proves the change is purely additive.
PRE_EXISTING_KEYS = frozenset(
    {
        "object",
        "agent_id",
        "cli",
        "can_list",
        "list_capability",
        "sessions",
        "recent",
        "empty_reason",
        "warning",
        "activity_sot",
    }
)

#: A codex store row's own key set. The observation must not reach into rows.
CODEX_ROW_KEYS = frozenset(
    {
        "id",
        "title",
        "snippet",
        "updated_at",
        "cwd",
        "source",
        "history_mode",
        "attachment",
        "continuation",
    }
)


def _iso(moment: datetime) -> str:
    return moment.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _codex_store(root: Path, stamps: dict[str, str]) -> Path:
    """Build a synthetic ``state_1.sqlite`` with one thread per stamp."""
    path = root / "state_1.sqlite"
    con = sqlite3.connect(str(path))
    con.execute("CREATE TABLE threads (id TEXT, title TEXT, updated_at TEXT, archived TEXT)")
    con.executemany(
        "INSERT INTO threads (id, title, updated_at, archived) VALUES (?, ?, ?, '0')",
        [(sid, f"thread {sid}", stamp) for sid, stamp in stamps.items()],
    )
    con.commit()
    con.close()
    for suffix in ("-wal", "-shm"):
        sidecar = Path(str(path) + suffix)
        if sidecar.exists():
            sidecar.unlink()
    return path


@pytest.fixture
def codex_home(tmp_path, monkeypatch):
    """Point the codex store walker at a synthetic store, never the real one."""
    store = tmp_path / "codex-home"
    store.mkdir()
    monkeypatch.setenv("SWARM_CODEX_HOME", str(store))
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chats"))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    settings_store.reset_agent_settings_cache()
    try:
        yield store
    finally:
        settings_store.reset_agent_settings_cache()


def _list(tmp_path: Path) -> dict:
    return list_cli_sessions(
        "u0",
        "cli_agent",
        "codex",
        base_dir=tmp_path,
        with_titles=False,
    )


# --------------------------------------------------------------------------- #
# The observation itself
# --------------------------------------------------------------------------- #


@pytest.mark.django_db
def test_reports_the_store_s_newest_persisted_thread_and_its_age(codex_home, tmp_path):
    # The exact case the field exists for: rows are present, but the newest one
    # the store persisted is 22 hours old. A session list that only carries rows
    # reads like a working provider.
    now = datetime.now(tz=UTC)
    _codex_store(
        codex_home,
        {
            "11111111-1111-1111-1111-111111111111": _iso(now - timedelta(days=9)),
            "22222222-2222-2222-2222-222222222222": _iso(now - timedelta(hours=22)),
            "33333333-3333-3333-3333-333333333333": _iso(now - timedelta(hours=30)),
        },
    )
    payload = _list(tmp_path)

    assert payload["provider_listed_sessions"] == 3
    assert payload["provider_newest_at"] == _iso(now - timedelta(hours=22))
    age = payload["provider_newest_age_seconds"]
    assert isinstance(age, int)
    assert 22 * 3600 <= age <= 22 * 3600 + 60


@pytest.mark.django_db
def test_a_freshly_persisted_store_reports_a_small_age(codex_home, tmp_path):
    # The age must come from the stamp, not from a constant. If it were a fixed
    # number, a store written 30 seconds ago would look 22 hours stale.
    now = datetime.now(tz=UTC)
    _codex_store(
        codex_home,
        {"44444444-4444-4444-4444-444444444444": _iso(now - timedelta(seconds=30))},
    )
    payload = _list(tmp_path)

    assert payload["provider_newest_age_seconds"] <= 120


@pytest.mark.django_db
def test_an_empty_store_is_empty_not_stale(codex_home, tmp_path):
    # The stale/empty distinction. Zero rows, no newest stamp, and no invented
    # age: the payload has to say "I have nothing" instead of "my newest is
    # 22 hours old".
    _codex_store(codex_home, {})
    payload = _list(tmp_path)

    assert payload["can_list"] is True
    assert payload["provider_listed_sessions"] == 0
    assert payload["provider_newest_at"] is None
    assert payload["provider_newest_age_seconds"] is None
    assert payload["sessions"] == []
    assert payload["empty_reason"] == "No sessions found"


@pytest.mark.django_db
def test_rows_the_store_cannot_date_report_the_stamp_without_an_age(codex_home, tmp_path):
    # A store that stamps rows in a shape we cannot parse must not produce a
    # fabricated age. Reporting the stamp and admitting the age is unknown is
    # the honest reading of the same data.
    _codex_store(codex_home, {"55555555-5555-5555-5555-555555555555": "not-a-timestamp"})
    payload = _list(tmp_path)

    assert payload["provider_listed_sessions"] == 1
    assert payload["provider_newest_at"] == "not-a-timestamp"
    assert payload["provider_newest_age_seconds"] is None


@pytest.mark.django_db
def test_a_provider_that_cannot_list_reports_no_store_freshness(codex_home, tmp_path):
    # `can_list=False` means the provider store was not read. The freshness
    # fields are then the same shape as an empty listing, so a dated row has
    # to be sitting in the store: a lister that still ran would report the
    # count and the stamp. Clearing `list_store` is that condition. A catalog
    # nickname is not. Claude was the previous stand-in, and an empty project
    # directory now lists (`can_list` true, zero rows). Kilocode is paste-only
    # only until a list argv is verified, which is the same trap.
    now = datetime.now(tz=UTC)
    stamp = _iso(now - timedelta(hours=1))
    _codex_store(
        codex_home,
        {"77777777-7777-7777-7777-777777777777": stamp},
    )
    payload = list_cli_sessions(
        "u0",
        "cli_agent",
        "codex",
        base_dir=tmp_path,
        with_titles=False,
        config={"cli_agents": {"codex": {"list_store": ""}}},
    )

    assert payload["can_list"] is False
    assert payload["list_capability"] == "paste-only"
    assert payload["provider_listed_sessions"] == 0
    assert payload["provider_newest_at"] is None
    assert payload["provider_newest_age_seconds"] is None
    assert payload["sessions"] == []
    assert payload["empty_reason"] == "This CLI can't list sessions"


# --------------------------------------------------------------------------- #
# The observation must not change the listing
# --------------------------------------------------------------------------- #


@pytest.mark.django_db
def test_the_field_is_additive_and_leaves_the_listing_untouched(codex_home, tmp_path):
    # Two claims in one measurement, because either alone is easy to fake: the
    # payload gained exactly three keys and lost none, and every listed row is
    # byte-identical to what the store walker produced.
    now = datetime.now(tz=UTC)
    _codex_store(
        codex_home,
        {
            "11111111-1111-1111-1111-111111111111": _iso(now - timedelta(hours=22)),
            "22222222-2222-2222-2222-222222222222": _iso(now - timedelta(days=3)),
        },
    )
    payload = _list(tmp_path)

    assert set(payload) == PRE_EXISTING_KEYS | FRESH_KEYS
    assert [row["id"] for row in payload["sessions"]] == [
        "11111111-1111-1111-1111-111111111111",
        "22222222-2222-2222-2222-222222222222",
    ]
    for row in payload["sessions"]:
        assert set(row) == CODEX_ROW_KEYS
    assert payload["object"] == "cli_session_list"
    assert payload["cli"] == "codex"
    assert payload["activity_sot"] == "provider"
    assert payload["empty_reason"] is None


@pytest.mark.django_db
def test_the_count_is_the_providers_own_rows_not_the_merged_cap(codex_home, tmp_path):
    # `sessions` is merged with swarm recents and capped at 50, so it cannot
    # answer "is the provider store itself empty". The count has to be the
    # provider's own row total or the stale/empty distinction collapses again
    # at scale.
    now = datetime.now(tz=UTC)
    _codex_store(
        codex_home,
        {f"session-{n:04d}": _iso(now - timedelta(hours=n + 1)) for n in range(60)},
    )
    payload = _list(tmp_path)

    assert payload["provider_listed_sessions"] == 60
    assert len(payload["sessions"]) == 50


# --------------------------------------------------------------------------- #
# The field has to survive the REST boundary an operator actually reads
# --------------------------------------------------------------------------- #


@pytest.mark.django_db
def test_the_rest_listing_carries_the_observation(codex_home):
    now = datetime.now(tz=UTC)
    _codex_store(
        codex_home, {"66666666-6666-6666-6666-666666666666": _iso(now - timedelta(hours=22))}
    )
    response = APIClient().get("/v1/cli-sessions/?agent=cli_agent&cli=codex&titles=0")

    assert response.status_code == 200
    body = response.json()
    assert set(body) == PRE_EXISTING_KEYS | FRESH_KEYS
    assert body["cli"] == "codex"
    assert body["provider_listed_sessions"] == 1
    assert body["provider_newest_at"] == _iso(now - timedelta(hours=22))
    assert 22 * 3600 <= body["provider_newest_age_seconds"] <= 22 * 3600 + 60
