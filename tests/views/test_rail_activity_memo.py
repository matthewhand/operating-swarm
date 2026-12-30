"""The three catalog endpoints a rail mount loads together share one walk.

``/v1/blueprints/``, ``/v1/remotes/`` and ``/v1/team-rosters/`` each called
``chat_store.rail_activity_summaries`` over the same tree, so every rail mount
read and parsed the user's whole chat history three times to fill one activity
line per row. The sweep is memoised now, which makes the endpoints agree by
construction — and an agreement they can only keep if the memo is invalid.

The cost assertion counts the bytes the store hands the sweep. It is not a
latency assertion: wall-clock thresholds are the flake this suite has shipped
before, and "how much came off the disk" is the claim that actually matters.
"""

from __future__ import annotations

import threading
from contextlib import contextmanager, suppress
from pathlib import Path

import pytest
from rest_framework.test import APIClient

from swarm.core import chat_store


@pytest.fixture
def api_client(db, django_user_model):
    client = APIClient()
    user = django_user_model.objects.create_user(username="rail-memo")
    client.force_login(user)
    client.user_key = chat_store.user_key_for(user)
    return client

@pytest.fixture(autouse=True)
def _clean_rail_memo():
    # ``getattr`` so a build without the memo runs these tests and fails on
    # the read count rather than in setup — which is the only way the
    # before/after proof of the first test means anything.
    reset = getattr(chat_store, "reset_rail_activity_cache", None)
    if reset is not None:
        reset()
    yield
    if reset is not None:
        reset()


@contextmanager
def counted_store_reads():
    """Count the transcript bytes the rail sweep pulls while the block runs."""
    original = chat_store._read_json
    totals = {"reads": 0, "bytes": 0}

    def read_json(path):
        with suppress(OSError):
            totals["bytes"] += Path(path).stat().st_size
        totals["reads"] += 1
        return original(path)

    chat_store._read_json = read_json
    try:
        yield totals
    finally:
        chat_store._read_json = original


def seed(base: Path, agent_id: str, text: str, *, user_key: str = "u0") -> Path:
    path = chat_store._active_path(user_key, agent_id, chat_store.store_dir(base_dir=base))
    assert path is not None
    path.parent.mkdir(parents=True, exist_ok=True)
    record = chat_store.empty_record(user_key=user_key, agent_id=agent_id)
    # Backdated: ``save()`` stamps its own instant at one-second resolution,
    # so a record seeded "now" would be indistinguishable from one written by
    # the mid-test ``save()`` below and the assertion could not tell them
    # apart.
    record["updated_at"] = "2020-01-01T00:00:00Z"
    record["messages"] = [{"role": "assistant", "content": text, "ts": "2020-01-01T00:00:00Z"}]
    chat_store._atomic_write(path, record)
    return path


def test_the_three_endpoints_read_the_store_once(api_client, tmp_path, monkeypatch):
    """One rail mount, one walk — the claim, measured at the HTTP boundary.

    Before the memo this was three full passes: 108 transcript reads and
    three times the store in bytes for 12 seats with 3 sessions each. It is
    12 reads now, and the byte count is one third of the store.
    """
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chats"))
    base = tmp_path / "chats"
    for seat in range(12):
        for session in range(3):
            seed(
                base,
                f"seat{seat}" if session == 0 else f"seat{seat}__conv{session}",
                "x" * 4_000, user_key=api_client.user_key,
            )
    store_bytes = sum(p.stat().st_size for p in (base / "active" / api_client.user_key).glob("*.json"))

    with counted_store_reads() as totals:
        for url in ("/v1/blueprints/", "/v1/remotes/", "/v1/team-rosters/"):
            response = api_client.get(url)
            assert response.status_code == 200
            assert response["Cache-Control"] == "private, no-store"

    assert totals["reads"] == 12, f"one full read per seat, got {totals['reads']}"
    assert totals["bytes"] < store_bytes / 2


def test_the_three_endpoints_agree_on_last_message_at(api_client, tmp_path, monkeypatch):
    """A memo is only safe if the three callers read the same value.

    One real row per catalog, each stamped from the store, then a turn lands
    between two reads of the rail's three endpoints. A stale cache shows up
    here before anything else: one endpoint answers from a snapshot the other
    two have already moved past, and the rail shows two different instants
    for the same seat.
    """
    from swarm.core.remotes import RemoteSpec

    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chats"))
    base = tmp_path / "chats"
    spec = RemoteSpec(
        id="trueforge",
        title="TrueForge box",
        host_label="box",
        base_url="http://198.51.100.36:8791",
        source="config",
    )
    monkeypatch.setattr(
        "swarm.views.remotes_api.remotes_core.load_all_remotes", lambda: {"trueforge": spec}
    )
    monkeypatch.setattr(
        "swarm.views.remotes_api.remotes_core.list_configured_remotes", lambda: [spec]
    )
    monkeypatch.setattr(
        "swarm.views.remotes_api.remotes_core.list_team_members", lambda: []
    )
    monkeypatch.setattr(
        "swarm.views.team_rosters_api.load_team_rosters",
        lambda: {"demo-team": {"id": "demo-team", "name": "Demo Team", "members": []}},
    )
    for stem in ("support", "remote-trueforge", "team-demo-team"):
        seed(base, stem, "y" * 2_000, user_key=api_client.user_key)

    def instants():
        blueprints = {
            row["id"]: row.get("last_message_at")
            for row in api_client.get("/v1/blueprints/").json()["data"]
        }
        remotes = {
            row["id"]: row.get("last_message_at")
            for row in api_client.get("/v1/remotes/").json()["data"]
        }
        rosters = {
            row["id"]: row.get("last_message_at")
            for row in api_client.get("/v1/team-rosters/").json()["data"]
        }
        return blueprints.get("support"), remotes.get("trueforge"), rosters.get("demo-team")

    before = instants()
    assert all(before), f"every seeded catalog row should be stamped: {before}"
    assert instants() == before, "a second mount must not move any of them"

    # A turn lands between two reads of the rail's three endpoints.
    chat_store.save(
        api_client.user_key, "support", [{"role": "assistant", "content": "brand new", "ts": "2026-12-28T21:00:00Z"}],
        base_dir=base, mirror_db=False,
    )
    after = instants()
    assert after[0] != before[0], "the written seat moved on the next mount"
    assert after[1] == before[1] and after[2] == before[2], (
        "and nothing else did — a memo that invalidated too eagerly would be "
        "indistinguishable from one that never reused anything"
    )
    assert chat_store.rail_activity_summaries(base_dir=base, user_key=api_client.user_key)["support"]["text"] == (
        "brand new"
    ), "and the store itself agrees, so the endpoints are not lagging it"


def test_a_concurrent_rail_mount_agrees_with_itself(tmp_path, monkeypatch):
    """Several rail mounts at once, as a reload storm produces.

    The memo is shared by every request thread, so the first one in walks and
    the rest read what it published. Asserted on agreement between threads —
    not on how long anything took.
    """
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path / "chats"))
    base = tmp_path / "chats"
    for seat in range(4):
        seed(base, f"seat{seat}", "z" * 1_000)

    expected = chat_store.rail_activity_summaries(base_dir=base, user_key="u0")
    seen: list[dict] = []
    failures: list[BaseException] = []
    barrier = threading.Barrier(6)

    def worker() -> None:
        try:
            barrier.wait(timeout=10)
            for _ in range(10):
                seen.append(chat_store.rail_activity_summaries(base_dir=base, user_key="u0"))
        except BaseException as exc:  # noqa: BLE001 - asserted below
            failures.append(exc)

    threads = [threading.Thread(target=worker) for _ in range(6)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert not failures, failures
    assert len(seen) == 60
    assert all(row == expected for row in seen)
