"""Tests for Persona Avatar Accessories persistence and projection (REQ-156).

Verifies the three-hop whitelist invariant (chat_db, chat_store, thread_load),
immutable historical snapshot preservation, and empty/invalid metadata fallbacks.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from swarm.core.chat_db import _TURN_EXTRA_KEYS, extra_from_turn, turn_from_row
from swarm.core.chat_store import _normalize_messages
from swarm.core.thread_load import public_message
from scripts.seed_persona_avatar_accessories_demo import (
    DEFAULT_FIXTURE,
    load_fixture,
    seed_demo_session,
)


class DummyRow:
    """Mock ChatMessage model row."""

    def __init__(
        self,
        sender: str = "assistant",
        content: str = "",
        extra: dict[str, Any] | None = None,
        produced_by: str = "",
        speaker_agent_id: str = "",
    ):
        self.sender = sender
        self.content = content
        self.extra = extra or {}
        self.produced_by = produced_by
        self.speaker_agent_id = speaker_agent_id
        self.timestamp = None


def test_turn_extra_keys_includes_accessories_and_persona():
    """Verify read-side allowlist _TURN_EXTRA_KEYS includes required fields."""
    assert "persona" in _TURN_EXTRA_KEYS
    assert "accessories" in _TURN_EXTRA_KEYS
    assert "as_tool" in _TURN_EXTRA_KEYS


def test_extra_from_turn_persistence():
    """extra_from_turn preserves persona, accessories, and as_tool."""
    turn = {
        "role": "assistant",
        "content": "Work underway",
        "persona": "Engineer",
        "accessories": {"hat": "baseball_cap", "glasses": True},
        "as_tool": {
            "type": "as_tool",
            "worker_persona": "Skeptic",
            "status": "done",
            "accessories": {"hat": "sunhat", "monocle": True},
        },
    }
    extra = extra_from_turn(turn)
    assert extra["persona"] == "Engineer"
    assert extra["accessories"] == {"hat": "baseball_cap", "glasses": True}
    assert extra["as_tool"]["worker_persona"] == "Skeptic"
    assert extra["as_tool"]["accessories"] == {"hat": "sunhat", "monocle": True}


def test_turn_from_row_restores_accessories():
    """turn_from_row reads persona and accessories off row.extra."""
    row = DummyRow(
        sender="assistant",
        content="Here is the deliverable",
        extra={
            "persona": "Chief of Staff",
            "accessories": {"hat": "top_hat", "monocle": True},
        },
        produced_by="software_dev",
        speaker_agent_id="software_dev",
    )
    turn = turn_from_row(row)
    assert turn["role"] == "assistant"
    assert turn["content"] == "Here is the deliverable"
    assert turn["persona"] == "Chief of Staff"
    assert turn["accessories"] == {"hat": "top_hat", "monocle": True}
    assert turn["produced_by"] == "software_dev"
    assert turn["speaker_agent_id"] == "software_dev"


def test_chat_store_normalize_messages_preserves_accessories():
    """chat_store._normalize_messages whitelist retains persona and accessories."""
    messages = [
        {
            "role": "assistant",
            "content": "Designing feature",
            "persona": "Designer",
            "accessories": {"hat": "sunhat", "glasses": True},
            "as_tool": {
                "type": "as_tool",
                "worker_persona": "Reviewer",
                "status": "done",
            },
        }
    ]
    normalized = _normalize_messages(messages)
    assert len(normalized) == 1
    assert normalized[0]["persona"] == "Designer"
    assert normalized[0]["accessories"] == {"hat": "sunhat", "glasses": True}
    assert normalized[0]["as_tool"]["worker_persona"] == "Reviewer"


def test_thread_load_public_message_projects_accessories():
    """thread_load.public_message projects persona and accessories to client."""
    item = {
        "role": "assistant",
        "content": "Final verdict",
        "persona": "Skeptic",
        "accessories": {"hat": "top_hat"},
        "as_tool": {
            "type": "as_tool",
            "worker_persona": "AuditBot",
        },
    }
    proj = public_message(item)
    assert proj["role"] == "assistant"
    assert proj["persona"] == "Skeptic"
    assert proj["accessories"] == {"hat": "top_hat"}
    assert proj["as_tool"]["worker_persona"] == "AuditBot"


def test_three_hop_roundtrip():
    """Test full cycle: extra_from_turn -> turn_from_row -> normalize -> public_message."""
    turn_in = {
        "role": "assistant",
        "content": "Full pipeline test",
        "persona": "Engineer",
        "accessories": {"hat": "baseball_cap", "glasses": True, "monocle": False},
        "as_tool": {
            "type": "as_tool",
            "worker_persona": "Skeptic",
            "status": "done",
        },
    }

    # Hop 1: Django DB write
    extra = extra_from_turn(turn_in)
    row = DummyRow(sender=turn_in["role"], content=turn_in["content"], extra=extra)

    # Hop 2: Django DB read
    turn_out = turn_from_row(row)
    assert turn_out["accessories"] == turn_in["accessories"]
    assert turn_out["persona"] == turn_in["persona"]

    # Hop 3: JSON cache normalization
    cached = _normalize_messages([turn_out])[0]
    assert cached["accessories"] == turn_in["accessories"]
    assert cached["persona"] == turn_in["persona"]

    # Hop 4: HTTP / WS projection
    wire = public_message(cached)
    assert wire["accessories"] == turn_in["accessories"]
    assert wire["persona"] == turn_in["persona"]
    assert wire["as_tool"] == turn_in["as_tool"]


def test_immutable_historical_snapshot():
    """Historical turns keep their recorded accessories even if active persona has different ones."""
    turn_turn1 = {
        "role": "assistant",
        "content": "Manager note",
        "persona": "Manager",
        "accessories": {"hat": "top_hat", "monocle": True},
    }
    turn_turn2 = {
        "role": "assistant",
        "content": "Engineer note",
        "persona": "Engineer",
        "accessories": {"hat": "baseball_cap"},
    }

    pub1 = public_message(turn_turn1)
    pub2 = public_message(turn_turn2)

    assert pub1["accessories"] == {"hat": "top_hat", "monocle": True}
    assert pub2["accessories"] == {"hat": "baseball_cap"}
    # Historical turn 1 was not updated or overridden by turn 2's persona
    assert pub1["accessories"] != pub2["accessories"]


def test_empty_and_invalid_metadata_fallbacks():
    """Invalid or empty metadata should not crash and should fall back safely."""
    # None accessories
    assert "accessories" not in extra_from_turn({"accessories": None})
    assert "accessories" not in public_message({"accessories": None})
    assert "accessories" not in _normalize_messages([{"accessories": None}])[0]

    # Non-dict accessories (e.g. string or list)
    assert "accessories" not in extra_from_turn({"accessories": "top_hat"})
    assert "accessories" not in public_message({"accessories": ["top_hat"]})

    # Whitespace-only persona
    assert "persona" not in extra_from_turn({"persona": "   "})
    assert "persona" not in public_message({"persona": "   "})


def test_demo_fixture_and_seed_dry_run():
    """Verify demo fixture content and dry-run seed execution."""
    assert DEFAULT_FIXTURE.is_file()
    fixture = load_fixture(DEFAULT_FIXTURE)
    assert fixture["seat"] == "software_dev"
    assert fixture["conversation_id"] == "demo-persona-avatar-accessories"
    turns = fixture["turns"]
    events = fixture["ui_events"]

    # Ensure manager with top hat
    manager_turn = next(t for t in turns if t.get("persona") == "Chief of Staff")
    assert manager_turn["accessories"]["hat"] == "top_hat"
    assert manager_turn["accessories"]["monocle"] is True

    # Ensure handoff event
    handoff_event = next(e for e in events if "handoff:" in e.get("content", ""))
    assert "Chief of Staff" in handoff_event["content"]
    assert "Engineer" in handoff_event["content"]

    # Ensure implementer with baseball cap
    implementer_turn = next(t for t in turns if t.get("persona") == "Engineer")
    assert implementer_turn["accessories"]["hat"] == "baseball_cap"

    # Ensure as_tool delegated action by reviewer in ribbon sunhat + glasses
    as_tool_event = next(e for e in events if e.get("as_tool"))
    as_tool = as_tool_event["as_tool"]
    assert as_tool["worker_persona"] == "Skeptic"
    assert as_tool["accessories"]["hat"] == "sunhat"
    assert as_tool["accessories"]["glasses"] is True

    # Dry-run test
    res = seed_demo_session(
        seat="software_dev",
        owner="admin",
        conversation_id="demo-persona-avatar-accessories",
        fixture_path=DEFAULT_FIXTURE,
        dry_run=True,
    )
    assert res["status"] == "dry-run"
    assert res["url_path"] == "/chat?agent=software_dev&session=demo-persona-avatar-accessories"


def test_scope_validation_seat_vs_persona():
    """Real role@rig seat messages (without persona) never receive accessories."""
    seat_turn = {
        "role": "assistant",
        "content": "Real seat message",
        "accessories": {"hat": "top_hat", "glasses": True},
    }
    # No persona -> accessories stripped
    assert "accessories" not in extra_from_turn(seat_turn)
    assert "accessories" not in public_message(seat_turn)
    assert "accessories" not in _normalize_messages([seat_turn])[0]

    # With persona -> accessories preserved
    persona_turn = {
        "role": "assistant",
        "content": "Internal persona message",
        "persona": "Engineer",
        "accessories": {"hat": "baseball_cap"},
    }
    assert extra_from_turn(persona_turn).get("accessories") == {"hat": "baseball_cap"}
    assert public_message(persona_turn).get("accessories") == {"hat": "baseball_cap"}
    assert _normalize_messages([persona_turn])[0].get("accessories") == {"hat": "baseball_cap"}


def test_malformed_accessories_fallback():
    """Invalid hat styles and invalid field types are safely stripped."""
    malformed = {
        "persona": "Engineer",
        "accessories": {
            "hat": "pirate_tricorn",  # Invalid hat
            "glasses": "maybe",       # Invalid boolean
            "monocle": True,          # Valid
        },
    }
    extra = extra_from_turn(malformed)
    assert extra["accessories"] == {"monocle": True}
    assert "hat" not in extra["accessories"]

    # All invalid fields -> accessories omitted completely
    all_invalid = {
        "persona": "Engineer",
        "accessories": {
            "hat": "fedora",
            "unknown": 123,
        },
    }
    assert "accessories" not in extra_from_turn(all_invalid)

