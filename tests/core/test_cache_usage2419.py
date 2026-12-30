import json
from types import SimpleNamespace
from unittest.mock import patch
from pathlib import Path

import httpx
import pytest
from openai import OpenAI, AsyncOpenAI, RateLimitError
from helpers.model_replay import Replay, key

from swarm.core.cache_usage2419 import extract_cache_usage


@pytest.fixture
def no_live_model_transport(monkeypatch):
    def blocked(*_a, **_kw):
        raise AssertionError("Live model transport forbidden in replay test.")
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", blocked)
    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", blocked)


def test_openai_cached_usage_is_measured_not_guessed():
    payload = SimpleNamespace(usage=SimpleNamespace(
        prompt_tokens=1000, completion_tokens=40,
        prompt_tokens_details=SimpleNamespace(cached_tokens=768)))
    measured = extract_cache_usage(payload)
    assert measured == {
        "status": "reported",
        "input_tokens": 1000,
        "output_tokens": 40,
        "cached_input_tokens": 768,
        "cache_write_input_tokens": None,
        "original_conversation_cache_reused": "unverified",
    }


def test_anthropic_usage_measured_with_cache_write():
    response = {"usage": {
        "input_tokens": 450, "output_tokens": 25,
        "cache_read_input_tokens": 350,
        "cache_creation_input_tokens": 75}}
    actual = extract_cache_usage(response)
    assert actual["cached_input_tokens"] == 350
    assert actual["cache_write_input_tokens"] == 75
    assert actual["original_conversation_cache_reused"] == "unverified"


def test_gemini_metadata_and_absent_response():
    actual = extract_cache_usage({"usage_metadata": {
        "prompt_token_count": 1200, "candidates_token_count": 38,
        "cached_content_token_count": 600}})
    assert (actual["input_tokens"], actual["cached_input_tokens"],
            actual["output_tokens"]) == (1200, 600, 38)
    assert extract_cache_usage({}) == {"status": "not_reported"}


def test_invalid_values_do_not_invent_cache_hits():
    actual = extract_cache_usage({"usage": {
        "input_tokens": True, "cache_read_input_tokens": -10,
        "output_tokens": "100"}})
    assert actual["input_tokens"] is None
    assert actual["cached_input_tokens"] is None
    assert actual["output_tokens"] is None


def test_llm_summarizer_callback_from_replayed_sdk_without_network(no_live_model_transport):
    from swarm.core.chat_compact import llm_summarize_items
    replay = Replay.from_file(Path(__file__).parents[1] / "fixtures/model-replay/compact.json")
    captured = []
    with OpenAI(api_key="fixture-key", base_url="https://model.invalid/v1",
                http_client=httpx.Client(transport=replay.transport(), trust_env=False),
                max_retries=0) as client, \
         patch("swarm.core.chat_compact.resolve_compact_model", return_value="fixture-model"), \
         patch("swarm.utils.env_utils.openai_client_kwargs", return_value={}), \
         patch("openai.OpenAI", return_value=client):
        output = llm_summarize_items(
            [{"kind": "message", "role": "user", "content": "synthetic"}],
            usage_callback=captured.append,
        )
    assert output == "synthetic summary"
    assert len(captured) == 1
    assert captured[0]["cached_input_tokens"] == 0
    assert captured[0]["original_conversation_cache_reused"] == "unverified"
    replay.assert_consumed()


@pytest.mark.asyncio
async def test_replay_stream_tool_result_and_quota_error(no_live_model_transport):
    fixture_dir = Path(__file__).parents[1] / "fixtures/model-replay"
    replay = Replay.from_file(fixture_dir / "local-tool-turn.json")
    # Independently construct the original synthetic request. Reading request
    # bodies from the cassette would replay the fixture but not test drift.
    base = dict(model="fixture-local-model", messages=[dict(
        role="user", content="Use fixture_lookup exactly once to obtain a color. "
                             "After the tool result, answer only with the returned color.")],
        seed=17, temperature=0, max_tokens=96)
    lookup = dict(type="function", function=dict(
        name="fixture_lookup", description="Return a fixed synthetic color",
        parameters=dict(type="object", properties={}, additionalProperties=False)))
    initial = {**base, "tools": [lookup],
               "tool_choice": {"type": "function", "function": {"name": "fixture_lookup"}},
               "stream": True}
    async with AsyncOpenAI(api_key="fixture-key", base_url="https://model.invalid/v1",
                         http_client=httpx.AsyncClient(transport=replay.transport(), trust_env=False),
                         max_retries=0) as client:
        stream = await client.chat.completions.create(**initial)
        chunks = [c async for c in stream]
        tool_calls = [t for c in chunks for choice in c.choices for t in (choice.delta.tool_calls or [])]
        assert len(chunks) > 2
        call_id = "".join(t.id or "" for t in tool_calls)
        arguments = "".join(t.function.arguments or "" for t in tool_calls)
        name = "".join(t.function.name or "" for t in tool_calls)
        assert call_id and json.loads(arguments) == {} and name == "fixture_lookup"
        # Feed the tool call actually parsed by the SDK into the next SDK
        # request; the cassette must match it without copying its input.
        result = {**base, "messages": [*base["messages"], dict(
            role="assistant", tool_calls=[dict(id=call_id, type="function",
            function=dict(name=name, arguments=arguments))]), dict(
            role="tool", tool_call_id=call_id, content="BLUE")]}
        reply = await client.chat.completions.create(**result)
        assert reply.choices[0].message.content.strip().upper() == "BLUE"
        with pytest.raises(Exception):
            await client.chat.completions.create(**{**initial, "seed": 999})
    replay.assert_consumed(expected_misses=1)

    # Transport errors are explicit synthetic fixtures, not a claim of live quota.
    quota = Replay.from_file(fixture_dir / "quota.json")
    async with AsyncOpenAI(api_key="fixture-key", base_url="https://model.invalid/v1",
                         http_client=httpx.AsyncClient(transport=quota.transport(), trust_env=False),
                         max_retries=0) as client:
        with pytest.raises(RateLimitError):
            await client.chat.completions.create(**quota.fixture_requests[0])
    quota.assert_consumed()


def test_replay_request_identity_covers_model_settings_and_tool_schema():
    replay = Replay.from_file(Path(__file__).parents[1] / "fixtures/model-replay/local-tool-turn.json")
    body = replay.fixture_requests[0]
    identity = key("/v1/chat/completions", body, replay.version)
    assert identity == key("/v1/chat/completions", dict(reversed(list(body.items()))), replay.version)
    for changed in ({**body, "model": "other"}, {**body, "seed": 19},
                    {**body, "tools": []}, {**body, "prompt_cache_key": "other"}):
        assert identity != key("/v1/chat/completions", changed, replay.version)
    assert identity != key("/v1/chat/completions", body, "different-version")
