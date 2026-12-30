"""HTTP client for PrivateGPT's Anthropic-compatible ``/v1/messages`` and RAG search."""

from __future__ import annotations

import logging
import time
from collections.abc import AsyncIterator, Iterable, Mapping
from typing import TYPE_CHECKING, Any

import httpx
from agents.items import ModelResponse, TResponseInputItem, TResponseStreamEvent
from agents.models.interface import Model, ModelTracing
from agents.usage import Usage
from openai.types.responses import (
    Response,
    ResponseCompletedEvent,
    ResponseContentPartAddedEvent,
    ResponseCreatedEvent,
    ResponseOutputItemAddedEvent,
    ResponseOutputItemDoneEvent,
    ResponseOutputMessage,
    ResponseOutputText,
    ResponseTextDeltaEvent,
)

if TYPE_CHECKING:
    from agents.agent_output import AgentOutputSchemaBase
    from agents.handoffs import Handoff
    from agents.model_settings import ModelSettings
    from agents.tool import Tool
    from openai.types.responses.response_prompt_param import ResponsePromptParam

logger = logging.getLogger(__name__)

_CHAT_ROLES = frozenset({"user", "assistant"})
_TEXT_BLOCK_TYPES = frozenset({"text", "input_text", "output_text"})


def normalize_privategpt_base_url(base_url: str) -> str:
    """Strip trailing slashes and ensure a single ``/v1`` suffix."""
    url = (base_url or "").strip().rstrip("/")
    if not url:
        return ""
    if url.endswith("/v1"):
        return url
    return f"{url}/v1"


def _auth_headers(api_key: str = "") -> dict[str, str]:
    token = (api_key or "").strip()
    if not token:
        return {}
    return {"Authorization": f"Bearer {token}"}


def _extract_sources(data: Any) -> list[dict[str, Any]]:
    """Extract source dicts from PrivateGPT ``content`` blocks where ``type == 'source'``."""
    if not isinstance(data, dict):
        return []
    content = data.get("content")
    if not isinstance(content, list):
        return []
    sources: list[dict[str, Any]] = []
    for item in content:
        if not isinstance(item, dict) or item.get("type") != "source":
            continue
        if isinstance(item.get("sources"), list):
            sources.extend(s for s in item["sources"] if isinstance(s, dict))
        elif isinstance(item.get("source"), dict):
            sources.append(item["source"])
        else:
            sources.append(item)
    return sources


def _extract_message_text(data: Any) -> str:
    """Join text from Anthropic-style ``content`` blocks where ``type == 'text'``."""
    if not isinstance(data, dict):
        return ""
    content = data.get("content")
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    parts: list[str] = []
    for block in content:
        if isinstance(block, dict) and block.get("type") == "text":
            text = block.get("text")
            if isinstance(text, str) and text:
                parts.append(text)
    return "".join(parts)


def _extract_content_text(content: Any, *, strip: bool = True) -> str:
    """Extract text from a string or list of text / Responses content parts."""
    if isinstance(content, str):
        return content.strip() if strip else content
    if isinstance(content, list):
        parts: list[str] = []
        for part in content:
            if isinstance(part, str):
                text = part.strip() if strip else part
                if text:
                    parts.append(text)
                continue
            item = part.model_dump() if hasattr(part, "model_dump") else part
            if isinstance(item, Mapping) and item.get("type") in _TEXT_BLOCK_TYPES:
                raw = item.get("text")
                if isinstance(raw, str):
                    text = raw.strip() if strip else raw
                    if text:
                        parts.append(text)
        return "\n".join(parts)
    return ""


def _message_text(content: Any) -> str:
    return _extract_content_text(content, strip=True)


def _input_to_messages(input_items: str | Iterable[Any]) -> list[dict[str, Any]]:
    """Convert ``openai-agents`` string or ResponseInputItem list to messages."""
    if isinstance(input_items, str):
        return [{"role": "user", "content": input_items}]

    messages: list[dict[str, Any]] = []
    for raw_item in input_items:
        if isinstance(raw_item, str):
            messages.append({"role": "user", "content": raw_item})
            continue
        item = raw_item.model_dump() if hasattr(raw_item, "model_dump") else raw_item
        if not isinstance(item, Mapping):
            continue
        role = str(item.get("role") or "").strip().lower()
        if role == "developer":
            role = "system"
        if role not in _CHAT_ROLES and role != "system":
            continue
        normalized = _extract_content_text(item.get("content"), strip=False)
        messages.append({"role": role, "content": normalized})
    return messages


def _prepare_anthropic_inputs(
    messages: list[dict[str, Any]],
    system: str | None,
) -> tuple[list[dict[str, Any]], str | None, str]:
    """Split system messages, keep user/assistant turns, and return last user query."""
    system_parts: list[str] = []
    if system and system.strip():
        system_parts.append(system.strip())

    filtered: list[dict[str, Any]] = []
    last_user_query = ""
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "").strip().lower()
        content = msg.get("content")
        if role == "system":
            text = _message_text(content)
            if text:
                system_parts.append(text)
        elif role in _CHAT_ROLES:
            filtered.append({"role": role, "content": content if content is not None else ""})
            if role == "user":
                text = _message_text(content)
                if text:
                    last_user_query = text

    merged_system = "\n\n".join(system_parts) if system_parts else None
    return filtered, merged_system, last_user_query


def _format_rag_context(sources: list[dict[str, Any]]) -> str:
    """Format retrieved PrivateGPT chunks with ``file_name`` / ``artifact`` labels."""
    blocks: list[str] = []
    for idx, src in enumerate(sources, start=1):
        if not isinstance(src, dict):
            continue
        text = str(
            src.get("text") or src.get("content") or src.get("page_content") or ""
        ).strip()
        if not text:
            continue
        file_name = str(src.get("file_name") or "").strip()
        artifact = str(src.get("artifact") or "").strip()
        label_parts = [p for p in (file_name, artifact) if p]
        label = " / ".join(label_parts) if label_parts else f"source-{idx}"
        blocks.append(f"[{label}]\n{text}")
    if not blocks:
        return ""
    return "Relevant context:\n" + "\n\n".join(blocks)


def _prepend_rag_to_system(system: str | None, sources: list[dict[str, Any]]) -> str | None:
    rag_context = _format_rag_context(sources)
    if not rag_context:
        return system
    if system:
        return f"{rag_context}\n\n{system}"
    return rag_context


def _build_messages_payload(
    *,
    model: str,
    max_tokens: int,
    messages: list[dict[str, Any]],
    system: str | None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "model": (model or "").strip() or "auto",
        "max_tokens": max_tokens,
        "messages": messages,
        "stream": False,
    }
    if system:
        payload["system"] = system
    return payload


def semantic_search(
    base_url: str,
    query: str,
    *,
    collection: str = "pgpt_collection",
    limit: int = 4,
    api_key: str = "",
    timeout: float = 15.0,
) -> list[dict[str, Any]]:
    """Query PrivateGPT ``POST {v1}/tools/semantic-search`` and return source dicts."""
    v1 = normalize_privategpt_base_url(base_url)
    url = f"{v1}/tools/semantic-search"
    payload = {
        "query": query,
        "context_filter": {"collection": collection},
        "limit": limit,
    }
    with httpx.Client(timeout=timeout) as client:
        resp = client.post(url, json=payload, headers=_auth_headers(api_key))
        resp.raise_for_status()
        return _extract_sources(resp.json())


async def async_semantic_search(
    base_url: str,
    query: str,
    *,
    collection: str = "pgpt_collection",
    limit: int = 4,
    api_key: str = "",
    timeout: float = 15.0,
) -> list[dict[str, Any]]:
    """Async equivalent of :func:`semantic_search` using ``httpx.AsyncClient``."""
    v1 = normalize_privategpt_base_url(base_url)
    url = f"{v1}/tools/semantic-search"
    payload = {
        "query": query,
        "context_filter": {"collection": collection},
        "limit": limit,
    }
    async with httpx.AsyncClient(timeout=timeout) as client:
        resp = await client.post(url, json=payload, headers=_auth_headers(api_key))
        resp.raise_for_status()
        return _extract_sources(resp.json())


def create_message(
    base_url: str,
    *,
    model: str = "auto",
    messages: list[dict[str, Any]],
    system: str | None = None,
    max_tokens: int = 1024,
    api_key: str = "",
    collection: str | None = None,
    timeout: float = 120.0,
) -> str:
    """Call PrivateGPT ``POST {v1}/messages`` with optional RAG context injection."""
    filtered_messages, merged_system, user_query = _prepare_anthropic_inputs(messages, system)
    coll = (collection or "").strip()
    if coll and user_query:
        try:
            sources = semantic_search(
                base_url,
                user_query,
                collection=coll,
                limit=2,
                api_key=api_key,
            )
            merged_system = _prepend_rag_to_system(merged_system, sources)
        except Exception:
            logger.warning("PrivateGPT semantic_search failed; continuing without RAG", exc_info=True)

    v1 = normalize_privategpt_base_url(base_url)
    url = f"{v1}/messages"
    payload = _build_messages_payload(
        model=model,
        max_tokens=max_tokens,
        messages=filtered_messages,
        system=merged_system,
    )
    with httpx.Client(timeout=timeout) as client:
        resp = client.post(url, json=payload, headers=_auth_headers(api_key))
        resp.raise_for_status()
        return _extract_message_text(resp.json())


async def async_create_message(
    base_url: str,
    *,
    model: str = "auto",
    messages: list[dict[str, Any]],
    system: str | None = None,
    max_tokens: int = 1024,
    api_key: str = "",
    collection: str | None = None,
    timeout: float = 120.0,
) -> str:
    """Async equivalent of :func:`create_message` using ``httpx.AsyncClient``."""
    filtered_messages, merged_system, user_query = _prepare_anthropic_inputs(messages, system)
    coll = (collection or "").strip()
    if coll and user_query:
        try:
            sources = await async_semantic_search(
                base_url,
                user_query,
                collection=coll,
                limit=2,
                api_key=api_key,
            )
            merged_system = _prepend_rag_to_system(merged_system, sources)
        except Exception:
            logger.warning("PrivateGPT semantic_search failed; continuing without RAG", exc_info=True)

    v1 = normalize_privategpt_base_url(base_url)
    url = f"{v1}/messages"
    payload = _build_messages_payload(
        model=model,
        max_tokens=max_tokens,
        messages=filtered_messages,
        system=merged_system,
    )
    async with httpx.AsyncClient(timeout=timeout) as client:
        resp = await client.post(url, json=payload, headers=_auth_headers(api_key))
        resp.raise_for_status()
        return _extract_message_text(resp.json())


class PrivateGPTMessagesModel(Model):
    """``openai-agents`` ``Model`` adapter backed by PrivateGPT ``/v1/messages``."""

    def __init__(
        self,
        model: str,
        base_url: str,
        api_key: str = "",
        collection: str | None = None,
    ) -> None:
        self.model = (model or "").strip() or "auto"
        self.base_url = base_url
        self.api_key = api_key
        self.collection = collection

    async def get_response(
        self,
        system_instructions: str | None,
        input: str | list[TResponseInputItem],
        model_settings: ModelSettings | None = None,  # noqa: ARG002
        tools: list[Tool] | None = None,  # noqa: ARG002
        output_schema: AgentOutputSchemaBase | None = None,  # noqa: ARG002
        handoffs: list[Handoff] | None = None,  # noqa: ARG002
        tracing: ModelTracing | None = None,  # noqa: ARG002
        *,
        previous_response_id: str | None = None,  # noqa: ARG002
        conversation_id: str | None = None,  # noqa: ARG002
        prompt: ResponsePromptParam | None = None,  # noqa: ARG002
    ) -> ModelResponse:
        messages = _input_to_messages(input)
        text = await async_create_message(
            self.base_url,
            model=self.model,
            messages=messages,
            system=system_instructions,
            api_key=self.api_key,
            collection=self.collection,
        )
        reply_text = text if isinstance(text, str) else str(text or "")
        msg = ResponseOutputMessage(
            id="msg_privategpt",
            type="message",
            role="assistant",
            status="completed",
            content=[
                ResponseOutputText(
                    type="output_text",
                    text=reply_text,
                    annotations=[],
                )
            ],
        )
        return ModelResponse(
            output=[msg],
            usage=Usage(),
            response_id="resp_privategpt",
        )

    async def stream_response(
        self,
        system_instructions: str | None,
        input: str | list[TResponseInputItem],
        model_settings: ModelSettings | None = None,
        tools: list[Tool] | None = None,
        output_schema: AgentOutputSchemaBase | None = None,
        handoffs: list[Handoff] | None = None,
        tracing: ModelTracing | None = None,
        *,
        previous_response_id: str | None = None,
        conversation_id: str | None = None,
        prompt: ResponsePromptParam | None = None,
    ) -> AsyncIterator[TResponseStreamEvent]:
        model_response = await self.get_response(
            system_instructions=system_instructions,
            input=input,
            model_settings=model_settings,
            tools=tools,
            output_schema=output_schema,
            handoffs=handoffs,
            tracing=tracing,
            previous_response_id=previous_response_id,
            conversation_id=conversation_id,
            prompt=prompt,
        )
        response_id = model_response.response_id or "resp_privategpt"
        base_response = Response(
            id=response_id,
            created_at=time.time(),
            model=self.model,
            object="response",
            output=[],
            parallel_tool_calls=False,
            tool_choice="none",
            tools=[],
            status="in_progress",
        )
        seq = 0
        yield ResponseCreatedEvent(
            response=base_response,
            sequence_number=seq,
            type="response.created",
        )
        seq += 1

        for output_index, item in enumerate(model_response.output):
            if not isinstance(item, ResponseOutputMessage):
                continue
            yield ResponseOutputItemAddedEvent(
                item=ResponseOutputMessage(
                    id=item.id,
                    content=[],
                    role="assistant",
                    type="message",
                    status="in_progress",
                ),
                output_index=output_index,
                sequence_number=seq,
                type="response.output_item.added",
            )
            seq += 1
            for content_index, part in enumerate(item.content):
                if not isinstance(part, ResponseOutputText):
                    continue
                yield ResponseContentPartAddedEvent(
                    content_index=content_index,
                    item_id=item.id,
                    output_index=output_index,
                    part=ResponseOutputText(
                        text="",
                        type="output_text",
                        annotations=[],
                    ),
                    sequence_number=seq,
                    type="response.content_part.added",
                )
                seq += 1
                if part.text:
                    yield ResponseTextDeltaEvent(
                        content_index=content_index,
                        delta=part.text,
                        item_id=item.id,
                        logprobs=[],
                        output_index=output_index,
                        sequence_number=seq,
                        type="response.output_text.delta",
                    )
                    seq += 1
            yield ResponseOutputItemDoneEvent(
                item=item,
                output_index=output_index,
                sequence_number=seq,
                type="response.output_item.done",
            )
            seq += 1

        completed_response = base_response.model_copy(
            update={
                "output": list(model_response.output),
                "status": "completed",
            }
        )
        yield ResponseCompletedEvent(
            response=completed_response,
            sequence_number=seq,
            type="response.completed",
        )


def cached_privategpt_model(
    cache: dict[Any, Any],
    profile_name: str,
    profile_data: Mapping[str, Any],
) -> PrivateGPTMessagesModel:
    """Validate PrivateGPT profile kwargs and return a cached ``PrivateGPTMessagesModel``."""
    from swarm.core.client_identity import client_identity
    from swarm.core.llm_provider import privategpt_client_kwargs

    pgpt_kwargs = privategpt_client_kwargs(profile_data)
    client_cache_key = client_identity(
        "privategpt", pgpt_kwargs["base_url"], "messages", pgpt_kwargs["api_key"]
    )
    model_cache_key = (
        profile_name,
        pgpt_kwargs["model"],
        client_cache_key,
        pgpt_kwargs.get("collection") or "",
    )
    if model_cache_key in cache:
        return cache[model_cache_key]
    model_instance = PrivateGPTMessagesModel(**pgpt_kwargs)
    cache[model_cache_key] = model_instance
    return model_instance
