"""Per-CLI turn locks stay on the rail id; the transcript seat stays cli_agent.

Two host CLIs selected with ``?cli=`` share the ``cli_agent`` blueprint. Their
turns must not queue on one lock, and the seat recorded for the transcript
must remain ``cli_agent`` — that is the id the chat socket writes, and a
hydrate under ``<cli>_agent`` reads as a different seat.
"""

from __future__ import annotations

import json
from unittest.mock import AsyncMock, MagicMock

from swarm.consumers import DjangoChatConsumer


def _consumer() -> DjangoChatConsumer:
    consumer = DjangoChatConsumer()
    consumer.messages = []
    consumer.ui_events = []
    consumer.user = MagicMock()
    consumer.user.is_authenticated = True
    consumer.conversation_id = "cli-seat-lock"
    consumer.default_blueprint = None
    consumer.active_agent = None
    consumer.send = AsyncMock()
    return consumer


def _turn_agent_ids(consumer: DjangoChatConsumer) -> list[str]:
    ids: list[str] = []
    for call in consumer.send.await_args_list:
        raw = call.kwargs.get("text_data")
        if raw is None and call.args:
            raw = call.args[0]
        if not isinstance(raw, str):
            continue
        payload = json.loads(raw)
        if payload.get("type") == "turn_started":
            ids.append(str(payload.get("agent_id") or ""))
    return ids


async def test_distinct_cli_params_lock_apart_and_keep_the_blueprint_seat():
    consumer = _consumer()
    seen: list[tuple[str, str]] = []

    async def body(_text, _message, blueprint_id, params):
        seen.append((str(blueprint_id or ""), str(consumer.active_agent or "")))
        assert (params or {}).get("cli")

    consumer._run_chat_turn_body = body

    await consumer._run_serialised_chat_turn(
        {"blueprint": "cli_agent", "message": "a", "params": {"cli": "codex"}},
        "a",
    )
    await consumer._run_serialised_chat_turn(
        {"blueprint": "cli_agent", "message": "b", "params": {"cli": " claude "}},
        "b",
    )

    assert _turn_agent_ids(consumer) == ["codex_agent", "claude_agent"]
    assert seen == [("cli_agent", "cli_agent"), ("cli_agent", "cli_agent")]
    assert (
        consumer._agent_locks["codex_agent"]
        is not consumer._agent_locks["claude_agent"]
    )


async def test_missing_cli_and_other_blueprints_stay_on_their_own_seat():
    consumer = _consumer()

    async def body(_text, _message, _blueprint_id, _params):
        return None

    consumer._run_chat_turn_body = body

    await consumer._run_serialised_chat_turn(
        {"blueprint": "cli_agent", "message": "plain", "params": {"cli": "  "}},
        "plain",
    )
    await consumer._run_serialised_chat_turn(
        {"blueprint": "software_dev", "message": "other", "params": {"cli": "codex"}},
        "other",
    )

    assert _turn_agent_ids(consumer) == ["cli_agent", "software_dev"]
