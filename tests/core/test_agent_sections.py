"""Issue #219 — persisted rail section store."""

from __future__ import annotations

import pytest

from swarm.core.agent_sections import (
    STORE_NAME,
    UNASSIGNED_SECTION_ID,
    empty_store,
    find_section,
    membership_map,
    normalize_store,
    reset_sections_cache,
    sections_path,
)


@pytest.fixture(autouse=True)
def _isolate(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_AGENT_SECTIONS_PATH", str(tmp_path / STORE_NAME))
    reset_sections_cache()
    yield
    reset_sections_cache()


def test_store_path_is_sections_json_not_teams():
    path = sections_path()
    assert path.name == STORE_NAME
    assert path.name != "teams.json"


def test_normalize_drops_unassigned_and_archived_membership():
    payload = normalize_store(
        {
            "sections": [
                {"id": UNASSIGNED_SECTION_ID, "name": "nope"},
                {"id": "sec_a", "name": "Review"},
                {"id": "sec_b", "name": "Old", "archived": True},
            ],
            "membership": {
                "pat": "sec_a",
                "lee": UNASSIGNED_SECTION_ID,
                "ivy": "sec_b",
                "ghost": "sec_missing",
            },
        }
    )
    ids = {row["id"] for row in payload["sections"]}
    assert UNASSIGNED_SECTION_ID not in ids
    assert payload["membership"] == {"pat": "sec_a"}
    assert find_section("sec_a", payload)["name"] == "Review"
    assert membership_map(payload)["pat"] == "sec_a"


def test_empty_store_shape():
    store = empty_store()
    assert store["schema"] == 1
    assert store["sections"] == []
    assert store["membership"] == {}


def test_normalize_store_and_public_section_folder_handling():
    from swarm.core.agent_sections import public_section

    # Whitespace folder is treated as unset in public_section
    sec = {"id": "sec_1", "folder": "   "}
    assert "folder" not in public_section(sec)

    # Valid folder is trimmed
    sec_valid = {"id": "sec_1", "folder": "  /work/dir  "}
    assert public_section(sec_valid)["folder"] == "/work/dir"

    # Normalize store drops unassigned/empty section ids and trims folders
    normalized = normalize_store({
        "sections": [
            {"id": "   ", "name": "bad"},
            {"id": " sec_1 ", "name": "Work", "folder": "  /work/dir  "},
        ],
        "membership": {" coder ": " sec_1 "},
    })
    assert normalized["sections"] == [
        {
            "id": "sec_1",
            "name": "Work",
            "archived": False,
            "archived_at": None,
            "internal_only": False,
            "folder": "/work/dir",
        }
    ]
    assert normalized["membership"] == {"coder": "sec_1"}

