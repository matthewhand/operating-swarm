"""Unit tests for the PrivateGPT RAG + /v1/messages adapter."""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest
from agents import Agent, ModelSettings, Runner
from agents.items import ModelResponse
from agents.models.interface import ModelTracing
from openai.types.responses import (
    ResponseCompletedEvent,
    ResponseCreatedEvent,
    ResponseOutputMessage,
    ResponseOutputText,
    ResponseTextDeltaEvent,
)

from swarm.core.llm_assist import default_chat, tiny_chat
from swarm.core.llm_provider import is_privategpt_provider, privategpt_client_kwargs
from swarm.core.privategpt_client import (
    PrivateGPTMessagesModel,
    async_create_message,
    create_message,
    normalize_privategpt_base_url,
    semantic_search,
)
from swarm.utils.llm_stream import stream_with_fallback


def test_normalize_privategpt_base_url():
    assert normalize_privategpt_base_url("http://localhost:8080") == "http://localhost:8080/v1"
    assert normalize_privategpt_base_url("http://localhost:8080/") == "http://localhost:8080/v1"
    assert normalize_privategpt_base_url("http://localhost:8080/v1") == "http://localhost:8080/v1"
    assert normalize_privategpt_base_url("http://localhost:8080/v1/") == "http://localhost:8080/v1"
    assert normalize_privategpt_base_url("  ") == ""


def test_is_privategpt_provider():
    for alias in ("privategpt", "PrivateGPT", "private-gpt", "private_gpt"):
        assert is_privategpt_provider(alias) is True
    for other in (None, "", "openai", "litellm", "ollama", "anthropic"):
        assert is_privategpt_provider(other) is False


def test_privategpt_client_kwargs_validates_url_and_allows_empty_key():
    kwargs = privategpt_client_kwargs(
        {
            "provider": "privategpt",
            "base_url": "http://localhost:8080/v1",
            "api_key": "",
            "model": "auto",
            "collection": "team_docs",
        }
    )
    assert kwargs == {
        "base_url": "http://localhost:8080/v1",
        "api_key": "",
        "model": "auto",
        "collection": "team_docs",
    }

    minimal = privategpt_client_kwargs(
        {
            "provider": "private-gpt",
            "base_url": "https://pgpt.internal.example",
            "api_key": "${PRIVATEGPT_API_KEY}",
        }
    )
    assert minimal == {
        "base_url": "https://pgpt.internal.example",
        "api_key": "",
        "model": "auto",
        "collection": None,
    }

    for bad_url in ("", "ftp://localhost:8080", "http://user:pass@localhost:8080", "not-a-url"):
        with pytest.raises(ValueError, match="base_url"):
            privategpt_client_kwargs({"base_url": bad_url})


def test_semantic_search_posts_expected_payload_and_extracts_sources(monkeypatch):
    captured: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(
            {
                "method": request.method,
                "url": str(request.url),
                "headers": dict(request.headers),
                "body": json.loads(request.content.decode()),
            }
        )
        return httpx.Response(
            200,
            json={
                "content": [
                    {"type": "text", "text": "ignored summary"},
                    {
                        "type": "source",
                        "sources": [
                            {"file_name": "arch.md", "text": "Use PrivateGPT /v1/messages."},
                            {"artifact": "runbook.pdf", "text": "Port 8080 default."},
                        ],
                    },
                ]
            },
        )

    transport = httpx.MockTransport(handler)
    real_client = httpx.Client
    monkeypatch.setattr(
        httpx,
        "Client",
        lambda **kw: real_client(transport=transport, **kw),
    )

    sources = semantic_search(
        "http://localhost:8080/",
        "how does auth work?",
        collection="docs",
        limit=3,
        api_key="pgpt-secret",
    )

    assert len(captured) == 1
    assert captured[0]["method"] == "POST"
    assert captured[0]["url"] == "http://localhost:8080/v1/tools/semantic-search"
    assert captured[0]["headers"]["authorization"] == "Bearer pgpt-secret"
    assert captured[0]["body"] == {
        "query": "how does auth work?",
        "context_filter": {"collection": "docs"},
        "limit": 3,
    }
    assert sources == [
        {"file_name": "arch.md", "text": "Use PrivateGPT /v1/messages."},
        {"artifact": "runbook.pdf", "text": "Port 8080 default."},
    ]


def test_create_message_with_rag_injection(monkeypatch):
    requests_seen: list[tuple[str, dict[str, Any]]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode())
        requests_seen.append((str(request.url), body))
        if request.url.path.endswith("/tools/semantic-search"):
            return httpx.Response(
                200,
                json={
                    "content": [
                        {
                            "type": "source",
                            "source": {
                                "file_name": "policy.md",
                                "artifact": "sec-v2",
                                "text": "Rotate keys every 90 days.",
                            },
                        }
                    ]
                },
            )
        return httpx.Response(
            200,
            json={
                "content": [
                    {"type": "thinking", "thinking": "internal"},
                    {"type": "text", "text": "Rotate keys "},
                    {"type": "text", "text": "every 90 days."},
                ]
            },
        )

    transport = httpx.MockTransport(handler)
    real_client = httpx.Client
    monkeypatch.setattr(
        httpx,
        "Client",
        lambda **kw: real_client(transport=transport, **kw),
    )

    reply = create_message(
        "http://localhost:8080",
        model="auto",
        messages=[
            {"role": "system", "content": "Be concise."},
            {"role": "user", "content": "What is the key rotation policy?"},
        ],
        system="You are a security assistant.",
        max_tokens=256,
        collection="security_docs",
    )

    assert reply == "Rotate keys every 90 days."
    assert len(requests_seen) == 2
    assert requests_seen[0][0] == "http://localhost:8080/v1/tools/semantic-search"
    msg_url, msg_body = requests_seen[1]
    assert msg_url == "http://localhost:8080/v1/messages"
    assert msg_body["model"] == "auto"
    assert msg_body["max_tokens"] == 256
    assert msg_body["stream"] is False
    assert msg_body["messages"] == [
        {"role": "user", "content": "What is the key rotation policy?"}
    ]
    assert "policy.md / sec-v2" in msg_body["system"]
    assert "Rotate keys every 90 days." in msg_body["system"]
    assert "You are a security assistant." in msg_body["system"]
    assert "Be concise." in msg_body["system"]


@pytest.mark.asyncio
async def test_async_create_message_and_stream_with_fallback(monkeypatch):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={"content": [{"type": "text", "text": "Async PrivateGPT reply"}]},
        )

    transport = httpx.MockTransport(handler)
    real_async_client = httpx.AsyncClient
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kw: real_async_client(transport=transport, **kw),
    )

    direct = await async_create_message(
        "http://localhost:8080/v1",
        messages=[{"role": "user", "content": "hi"}],
    )
    assert direct == "Async PrivateGPT reply"

    chunks: list[str] = []

    async def on_chunk(chunk: str) -> None:
        chunks.append(chunk)

    streamed = await stream_with_fallback(
        None,
        model="auto",
        messages=[{"role": "user", "content": "hi"}],
        on_chunk=on_chunk,
        profile={
            "provider": "privategpt",
            "base_url": "http://localhost:8080/v1",
            "api_key": "",
            "model": "auto",
        },
    )
    assert streamed == "Async PrivateGPT reply"
    assert chunks == ["Async PrivateGPT reply"]


def test_tiny_chat_and_default_chat_dispatch_to_privategpt(monkeypatch):
    pgpt_profile = {
        "provider": "privategpt",
        "base_url": "http://localhost:8080/v1",
        "api_key": "",
        "model": "auto",
        "collection": "kb",
    }
    fake_config = {
        "settings": {"default_llm_profile": "pgpt-local"},
        "llm": {"profiles": {"pgpt-local": pgpt_profile}},
    }

    calls: list[dict[str, Any]] = []

    def fake_create_message(base_url: str, **kwargs: Any) -> str:
        calls.append({"base_url": base_url, **kwargs})
        return "Dispatched via PrivateGPT"

    monkeypatch.setattr("swarm.core.llm_task_routing.load_swarm_config", lambda: fake_config)
    monkeypatch.setattr("swarm.core.llm_assist._resolve_assist_route", lambda: ("pgpt-local", "auto"))
    monkeypatch.setattr("swarm.core.privategpt_client.create_message", fake_create_message)

    tiny_reply = tiny_chat([{"role": "user", "content": "hello"}])
    assert tiny_reply == "Dispatched via PrivateGPT"
    assert len(calls) == 1
    assert calls[0]["base_url"] == "http://localhost:8080/v1"
    assert calls[0]["collection"] == "kb"

    monkeypatch.setattr("swarm.core.llm_environment.openai_compat_env_configured", lambda: False)
    default_reply = default_chat([{"role": "user", "content": "hello default"}])
    assert default_reply == "Dispatched via PrivateGPT"
    assert len(calls) == 2


@pytest.mark.asyncio
async def test_privategpt_messages_model_get_response_and_stream(monkeypatch):
    seen: list[dict[str, Any]] = []

    async def fake_async_create_message(base_url: str, **kwargs: Any) -> str:
        seen.append({"base_url": base_url, **kwargs})
        return "Use swarm_config.example.json."

    monkeypatch.setattr("swarm.core.privategpt_client.async_create_message", fake_async_create_message)

    model = PrivateGPTMessagesModel(
        model="auto",
        base_url="http://localhost:8080/v1",
        api_key="pgpt-key",
        collection="operating_swarm",
    )

    resp = await model.get_response(
        system_instructions="Answer concisely.",
        input="What is the template filename?",
        model_settings=ModelSettings(),
        tools=[],
        output_schema=None,
        handoffs=[],
        tracing=ModelTracing.DISABLED,
    )
    assert isinstance(resp, ModelResponse)
    assert resp.response_id == "resp_privategpt"
    assert len(resp.output) == 1
    msg = resp.output[0]
    assert isinstance(msg, ResponseOutputMessage)
    assert msg.id == "msg_privategpt"
    assert msg.role == "assistant"
    assert msg.status == "completed"
    assert len(msg.content) == 1
    assert isinstance(msg.content[0], ResponseOutputText)
    assert msg.content[0].text == "Use swarm_config.example.json."

    assert seen[0] == {
        "base_url": "http://localhost:8080/v1",
        "model": "auto",
        "messages": [{"role": "user", "content": "What is the template filename?"}],
        "system": "Answer concisely.",
        "api_key": "pgpt-key",
        "collection": "operating_swarm",
    }

    events = [
        ev
        async for ev in model.stream_response(
            system_instructions="Be brief.",
            input=[
                {"role": "developer", "content": "Only facts."},
                {"role": "user", "content": [{"type": "input_text", "text": "Hi"}]},
                {
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "Hello"}],
                },
                {"role": "user", "content": [{"type": "input_text", "text": "Template?"}]},
            ],
            model_settings=ModelSettings(),
            tools=[],
            output_schema=None,
            handoffs=[],
            tracing=ModelTracing.DISABLED,
        )
    ]
    assert seen[1]["messages"] == [
        {"role": "system", "content": "Only facts."},
        {"role": "user", "content": "Hi"},
        {"role": "assistant", "content": "Hello"},
        {"role": "user", "content": "Template?"},
    ]
    assert isinstance(events[0], ResponseCreatedEvent)
    deltas = [ev for ev in events if isinstance(ev, ResponseTextDeltaEvent)]
    assert len(deltas) == 1
    assert deltas[0].delta == "Use swarm_config.example.json."
    assert isinstance(events[-1], ResponseCompletedEvent)
    assert events[-1].response.output_text == "Use swarm_config.example.json."

    agent = Agent(name="PrivateGPTTestAgent", model=model, instructions="Be helpful.")
    run_res = await Runner.run(agent, "What is the template filename?")
    assert run_res.final_output == "Use swarm_config.example.json."

    streamed = Runner.run_streamed(agent, "What is the template filename?")
    streamed_events = [ev async for ev in streamed.stream_events()]
    assert streamed_events
    assert streamed.final_output == "Use swarm_config.example.json."


def test_blueprint_base_and_chatbot_get_model_instance_return_privategpt_model():
    from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
    from swarm.core.blueprint_base import BlueprintBase

    class _BaseBlueprint(BlueprintBase):
        async def run(self, messages, **kwargs):  # noqa: ARG002
            yield {"messages": [{"role": "assistant", "content": "ok"}]}

    pgpt_config = {
        "llm": {
            "pgpt": {
                "provider": "privategpt",
                "base_url": "http://localhost:8080/v1",
                "model": "auto",
                "collection": "operating_swarm",
            }
        },
        "settings": {"default_llm_profile": "pgpt"},
    }

    for bp_cls in (_BaseBlueprint, ChatbotBlueprint):
        bp = bp_cls(blueprint_id="pgpt-test", config=pgpt_config)
        model = bp._get_model_instance("pgpt")
        assert isinstance(model, PrivateGPTMessagesModel)
        assert model.model == "auto"
        assert model.base_url == "http://localhost:8080/v1"
        assert model.api_key == ""
        assert model.collection == "operating_swarm"
        # Cache hit for unchanged profile
        assert bp._get_model_instance("pgpt") is model

        # Changing collection invalidates the cache key
        bp.config["llm"]["pgpt"]["collection"] = "other_collection"
        updated = bp._get_model_instance("pgpt")
        assert isinstance(updated, PrivateGPTMessagesModel)
        assert updated is not model
        assert updated.collection == "other_collection"


def test_generate_autocomplete_dispatches_to_privategpt(monkeypatch):
    from types import SimpleNamespace

    from swarm.core.llm_autocomplete import generate_autocomplete

    pgpt_profile = {
        "provider": "privategpt",
        "base_url": "http://localhost:8080/v1",
        "api_key": "",
        "model": "auto",
        "collection": "kb",
    }
    fake_config = {"llm": {"profiles": {"pgpt-local": pgpt_profile}}}
    calls: list[dict[str, Any]] = []

    def fake_create_message(base_url: str, **kwargs: Any) -> str:
        calls.append({"base_url": base_url, **kwargs})
        return "hello world and more"

    monkeypatch.delenv("PYTEST_CURRENT_TEST", raising=False)
    monkeypatch.setattr("swarm.core.llm_task_routing.load_swarm_config", lambda: fake_config)
    monkeypatch.setattr(
        "swarm.core.llm_task_routing.resolve_autocomplete_model",
        lambda config=None: SimpleNamespace(profile="pgpt-local"),
    )
    monkeypatch.setattr(
        "swarm.core.llm_task_routing.get_profile_dict", lambda name, config=None: dict(pgpt_profile)
    )
    monkeypatch.setattr("swarm.core.llm_task_routing.model_id_for_profile", lambda n, c=None: "auto")
    monkeypatch.setattr("swarm.core.privategpt_client.create_message", fake_create_message)

    text, duration = generate_autocomplete("hello world", max_tokens=100, timeout=2.0)
    assert text == "and more"
    assert duration >= 0
    assert len(calls) == 1
    assert calls[0]["base_url"] == "http://localhost:8080/v1"
    assert calls[0]["collection"] == "kb"
    assert calls[0]["max_tokens"] == 64
    assert calls[0]["timeout"] == 2.0
    assert calls[0]["messages"][1]["content"].startswith("Prefix: hello world")
