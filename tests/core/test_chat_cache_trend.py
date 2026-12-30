"""Wire-reported cache reads and private conversation history (#2674)."""

import asyncio
from types import SimpleNamespace

import pytest
from django.contrib.auth import get_user_model
from django.test import Client

from swarm.core.chat_cache_usage import (
    CACHE_HISTORY_LIMIT,
    CACHE_USAGE_KEY,
    cache_history,
)
from swarm.core.chat_repository import sync_transcript
from swarm.core.transcript_roles import messages_for_model
from swarm.models import ChatMessage
from swarm.serializers import ChatMessageSerializer
from swarm.utils.llm_stream import stream_with_fallback


def _event(count, model=None):
    return SimpleNamespace(
        model=model,
        usage=(
            {"prompt_tokens_details": {"cached_tokens": count}}
            if count is not None
            else {"prompt_tokens": 400}
        ),
        choices=[],
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("count", [1400, 0, None])
async def test_stream_uses_cache_reads_from_empty_choices_usage_chunk(count):
    requested = []

    async def create(**kwargs):
        requested.append(kwargs)

        async def chunks():
            yield SimpleNamespace(
                model="router-model",
                choices=[SimpleNamespace(delta=SimpleNamespace(content="answer"))],
            )
            yield _event(count, model="serving-model")

        return chunks()

    client = SimpleNamespace(
        chat=SimpleNamespace(completions=SimpleNamespace(create=create))
    )
    observed = []
    answer = await stream_with_fallback(
        client,
        model="requested-model",
        messages=[],
        on_cache_usage=observed.append,
        request_stream_usage=True,
    )
    assert answer == "answer"
    assert requested[0]["stream_options"] == {"include_usage": True}
    assert observed == [
        {
            "cached_input_tokens": count,
            "model": "serving-model",
            "requested_model": "requested-model",
            "reported_model": "serving-model",
            "gateway": "primary",
        }
    ]


@pytest.mark.asyncio
async def test_nonstream_fallback_publishes_only_completed_attempt(monkeypatch):
    monkeypatch.setattr(
        "swarm.utils.env_utils.get_llm_stream_header_timeout_s", lambda: 0.001
    )
    requests = []

    async def create(**kwargs):
        requests.append(kwargs)
        if kwargs["stream"]:

            async def stalled():
                await asyncio.Event().wait()
                yield _event(999)

            return stalled()
        return SimpleNamespace(
            model="serving-model",
            usage={"prompt_tokens_details": {"cached_tokens": 0}},
            choices=[SimpleNamespace(message=SimpleNamespace(content="fallback"))],
        )

    client = SimpleNamespace(
        chat=SimpleNamespace(completions=SimpleNamespace(create=create))
    )
    observed = []
    answer = await stream_with_fallback(
        client,
        model="requested-model",
        messages=[],
        on_cache_usage=observed.append,
        request_stream_usage=True,
        allow_gateway_fallback=False,
    )
    assert answer == "fallback"
    assert [request["stream"] for request in requests] == [True, False]
    assert "stream_options" not in requests[-1]
    assert observed == [
        {
            "cached_input_tokens": 0,
            "model": "serving-model",
            "requested_model": "requested-model",
            "reported_model": "serving-model",
            "gateway": "primary",
        }
    ]


def _turn(index, count, model, conversation="cache-trend-thread"):
    return {
        "role": "assistant",
        "content": f"reply {index}",
        "seq": index,
        CACHE_USAGE_KEY: {
            "cached_input_tokens": count,
            "model": model,
            "gateway": "primary",
            "conversation_id": conversation,
        },
    }


@pytest.mark.django_db
def test_conversation_reload_preserves_series_and_excludes_other_threads():
    user = get_user_model().objects.create_user(username="cache-trend-owner")
    other_user = get_user_model().objects.create_user(username="cache-trend-other")
    conversation = "cache-trend-thread"
    turns = [
        _turn(1, 400, "route-a"),
        _turn(2, 800, "route-a"),
        _turn(3, None, "route-a"),
        _turn(4, 0, "route-b"),
    ]
    sync_transcript(user, conversation, turns, agent_id="jeeves")
    stale = [
        {key: value for key, value in turn.items() if key != CACHE_USAGE_KEY}
        for turn in turns
    ]
    sync_transcript(user, conversation, stale, agent_id="jeeves")
    assert CACHE_USAGE_KEY not in messages_for_model(turns)[0]
    assert ChatMessage.objects.filter(conversation_id=conversation).count() == 4

    client = Client()
    client.force_login(user)
    response = client.get(
        "/chat/context-usage/", {"agent": "jeeves", "conversation_id": conversation}
    )
    assert response.status_code == 200
    observations = response.json()["cache_history"]
    assert [row["cached_input_tokens"] for row in observations] == [400, 800, None, 0]
    assert [row["model"] for row in observations] == [
        "route-a",
        "route-a",
        "route-a",
        "route-b",
    ]
    assert all("conversation_id" not in row for row in observations)

    client.force_login(other_user)
    response = client.get(
        "/chat/context-usage/", {"agent": "jeeves", "conversation_id": conversation}
    )
    assert response.json()["cache_history"] == []


def test_history_bounds_and_provenance():
    turns = [_turn(i, i, "route-a") for i in range(30)]
    turns.append(_turn(31, 99, "route-b", conversation="foreign-thread"))
    assert len(cache_history(turns, "cache-trend-thread")) == CACHE_HISTORY_LIMIT
    assert cache_history(turns, "cache-trend-thread")[-1]["cached_input_tokens"] == 29
    observation = turns[-1][CACHE_USAGE_KEY]
    assert ChatMessageSerializer().validate_extra(
        {CACHE_USAGE_KEY: observation, "seq": 4}
    ) == {"seq": 4}
    row = SimpleNamespace(extra={CACHE_USAGE_KEY: observation})
    assert ChatMessageSerializer(instance=row).validate_extra({"seq": 4}) == {
        CACHE_USAGE_KEY: observation,
        "seq": 4,
    }
