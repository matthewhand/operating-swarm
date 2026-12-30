"""Regression tests for #2766: timestamps, team target forwarding, and omb/pair."""

from __future__ import annotations

from unittest.mock import MagicMock, patch

import pytest

from swarm.core import native_session_history as nsh
from swarm.core import remotes  # noqa: F401 — initializes remote_impls before hermes import
from swarm.core.team_roster_executor import _run_remote_member, remote_leg_target


def test_native_history_preserves_original_timestamps() -> None:
    sample_rows = [
        {"role": "user", "text": "hello", "timestamp": "2026-12-01T10:00:00Z"},
        {"role": "assistant", "text": "hi", "created_at": "2026-12-01T10:00:05Z"},
        {"role": "user", "text": "no ts here"},
    ]
    with (
        patch("swarm.models.ChatConversation") as mock_conv,
        patch.object(nsh, "_may_import", return_value=True),
        patch(
            "swarm.core.remote_impls.hermes.read_hermes_recent_turns",
            return_value=sample_rows,
        ),
        patch("swarm.core.remotes.kind_of_instance", return_value="hermes"),
        patch("swarm.core.remotes.load_raw_config", return_value=({}, None)),
    ):
        mock_conv.objects.filter.return_value.first.return_value = None
        rows = nsh.native_session_history(
            MagicMock(is_authenticated=True),
            "remote:nemohermes",
            "remote-nemohermes-abc",
            None,
        )
    assert rows[0]["ts"] == "2026-12-01T10:00:00Z"
    assert rows[1]["ts"] == "2026-12-01T10:00:05Z"
    assert rows[2]["ts"]  # fallback populated


@pytest.mark.asyncio
async def test_team_roster_forwards_target_and_session_id() -> None:
    captured: dict = {}

    def fake_operate(remote_id: str, op: str, **kwargs):
        captured["remote_id"] = remote_id
        captured["op"] = op
        captured["kwargs"] = kwargs
        return MagicMock(ok=True, detail="ok", data={"text": "done"})

    with patch("swarm.core.remotes.operate", side_effect=fake_operate):
        await _run_remote_member(
            "rakazo",
            "check status",
            target="bot-alpha",
            session_id="sess-42",
        )
    assert captured["remote_id"] == "rakazo"
    assert captured["op"] == "send"
    assert captured["kwargs"]["target"] == "bot-alpha"
    assert captured["kwargs"]["session_id"] == "sess-42"


def test_omb_pair_uses_body_kwarg() -> None:
    import pathlib

    src = pathlib.Path("src/swarm/views/remotes_api.py").read_text()
    idx = src.find('f"{base_url}/api/auth/pair"')
    assert idx != -1
    snippet = src[idx : idx + 220]
    assert "body={" in snippet
    assert "json={" not in snippet


def test_remote_leg_target_is_the_member_only_for_rakazo() -> None:
    member = {"id": "bot-alpha"}
    with patch("swarm.core.remotes.kind_of_instance", return_value="rakazo"):
        assert remote_leg_target(member, "remote-1") == "bot-alpha"
        assert remote_leg_target({"id": "remote-1"}, "remote-1") == ""
        assert remote_leg_target({"id": ""}, "remote-1") == ""
    with patch("swarm.core.remotes.kind_of_instance", return_value="omb"):
        assert remote_leg_target(member, "remote-1") == ""
    with patch("swarm.core.remotes.kind_of_instance", side_effect=RuntimeError("down")):
        assert remote_leg_target(member, "remote-1") == ""
