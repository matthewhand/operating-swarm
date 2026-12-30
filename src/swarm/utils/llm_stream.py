"""streaming with an honest non-stream fallback.

the upstream gateway's ``orchestration`` route intermittently never
sends response **headers** for ``stream=True`` requests while the same route
answers non-stream in under a second. per-phase read deadline turns
that stall into a ~45s failure — honest, but needless when a retry without
streaming succeeds immediately.

:func:`stream_with_fallback` is the shared seam: try streaming; if the
failure happens in the *headers* phase (no chunk was ever received), retry
once — against a configured fallback gateway as a stream (default
``SWARM_LLM_FALLBACK_BASE_URL``, empty disables it), otherwise against the
same client non-streaming. A failure after chunks flowed (mid-stream drop)
is **not** retried — partial delivery already happened, so the caller must
see the error instead of a duplicated reply.

Only header-phase transport failures (timeouts, connect errors) fall back;
HTTP errors (4xx/5xx raised at request time) are the route's honest answer
and propagate unchanged. A fallback gateway that rejects the request before
any byte (e.g. 401) is non-fatal: the reply degrades to the primary
non-stream path exactly as if no fallback were configured.

The header phase is independently bounded by ``SWARM_LLM_STREAM_HEADER_TIMEOUT_S``
(:func:`swarm.utils.env_utils.get_llm_stream_header_timeout_s`, default 20s) so
the degrade happens promptly instead of waiting out the longer per-chunk read
deadline. Chunks after the first are governed only by the client's read timeout
, so a slow but healthy stream is never prematurely aborted.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable, Mapping
from typing import Any

import openai

from swarm.core.cache_usage2419 import extract_cache_usage
from swarm.core.chat_cache_usage import CacheObservation, safe_model_id

logger = logging.getLogger(__name__)

OnChunk = Callable[[str], Awaitable[None]]
# ``primary_client, fallback_base_url -> fallback client or None``.
FallbackClientFactory = Callable[[Any, str], Any | None]

_HEADER_PHASE_ERRORS: tuple[type[BaseException], ...] = (
    openai.APITimeoutError,
    openai.APIConnectionError,
)
_STREAM_ATTEMPT_ERRORS: tuple[type[BaseException], ...] = (
    *_HEADER_PHASE_ERRORS,
    TimeoutError,
)


class _HeaderPhaseStall(Exception):
    """No chunk arrived before the bounded header deadline (safe to retry)."""


class _StreamState:
    """Per-attempt delivery status and provider-reported cache usage."""

    __slots__ = ("received_any", "cache_tokens", "response_model")

    def __init__(self) -> None:
        self.received_any = False
        self.cache_tokens: int | None = None
        self.response_model: str | None = None

    def record_usage(self, response: Any) -> None:
        count = extract_cache_usage(response).get("cached_input_tokens")
        if count is not None:
            self.cache_tokens = count
        model = safe_model_id(getattr(response, "model", None))
        if model is not None:
            self.response_model = model


async def close_stream(stream: Any) -> None:
    """Release a stream without treating a cleanup error as a dispatch error."""
    if stream is None:
        return
    close = getattr(stream, "close", None)
    if callable(close):
        try:
            result = close()
            if asyncio.iscoroutine(result):
                await result
        except Exception as exc:  # noqa: BLE001 - cleanup must never mask the turn
            logger.debug("stream close failed (%s)", type(exc).__name__)
        return
    aclose = getattr(stream, "aclose", None)
    if callable(aclose):
        try:
            await aclose()
        except Exception as exc:  # noqa: BLE001 - cleanup must never mask the turn
            logger.debug("stream aclose failed (%s)", type(exc).__name__)


async def _stream_once(
    create: Callable[..., Awaitable[Any]],
    *,
    model: str,
    messages: list[dict[str, Any]],
    on_chunk: OnChunk | None,
    header_timeout: float,
    create_kwargs: dict[str, Any],
    state: _StreamState,
    collect_usage: bool = False,
) -> str:
    """One streaming attempt. Raises :class:`_HeaderPhaseStall` pre-first-byte."""
    parts: list[str] = []
    stream = None
    try:
        # Bound the header phase (request start + first chunk). After the first
        # chunk we stop wrapping in wait_for: the client's per-chunk read
        # deadline governs, so a healthy slow generation is not cut off.
        stream = await asyncio.wait_for(
            create(model=model, messages=messages, stream=True, **create_kwargs),
            timeout=header_timeout,
        )
        iterator = stream.__aiter__()
        try:
            chunk = await asyncio.wait_for(iterator.__anext__(), timeout=header_timeout)
        except StopAsyncIteration:
            return "".join(parts)
        while True:
            if collect_usage:
                state.record_usage(chunk)
            choices = getattr(chunk, "choices", None) or []
            if choices:
                delta = getattr(choices[0].delta, "content", None)
                if delta:
                    state.received_any = True
                    parts.append(delta)
                    if on_chunk is not None:
                        await on_chunk(delta)
            try:
                chunk = await iterator.__anext__()
            except StopAsyncIteration:
                break
        return "".join(parts)
    except _STREAM_ATTEMPT_ERRORS as exc:
        if state.received_any:
            # Mid-stream transport drop after partial delivery: do not retry.
            raise
        raise _HeaderPhaseStall(str(exc)) from exc
    finally:
        await close_stream(stream)


def _default_fallback_client(primary: Any, base_url: str) -> Any | None:
    """Build an ``AsyncOpenAI`` on ``base_url`` reusing the primary's auth."""
    api_key = getattr(primary, "api_key", None)
    if not api_key:
        return None
    from swarm.utils.env_utils import llm_http_timeout

    return openai.AsyncOpenAI(
        api_key=api_key, base_url=base_url, timeout=llm_http_timeout()
    )


def _build_fallback_client(
    primary: Any,
    factory: FallbackClientFactory | None,
) -> Any | None:
    """Fallback client when ``SWARM_LLM_FALLBACK_BASE_URL`` is set, else ``None``."""
    from swarm.utils.env_utils import get_llm_fallback_base_url

    base_url = get_llm_fallback_base_url()
    if not base_url:
        return None
    build = factory or _default_fallback_client
    try:
        return build(primary, base_url)
    except Exception:  # noqa: BLE001 - a bad fallback must not break the reply
        logger.warning("could not build fallback LLM client", exc_info=True)
        return None


async def stream_with_fallback(
    client: Any,
    *,
    model: str,
    messages: list[dict[str, Any]],
    on_chunk: OnChunk | None = None,
    allow_gateway_fallback: bool = True,
    fallback_client_factory: FallbackClientFactory | None = None,
    provider: str | None = None,
    profile: Mapping[str, Any] | None = None,
    on_cache_usage: Callable[[CacheObservation], None] | None = None,
    request_stream_usage: bool = False,
    **create_kwargs: Any,
) -> str:
    """Stream a completion; fall back on a header-phase stall.

    Returns the full reply text. ``on_chunk`` (when given) receives each
    streamed delta — and exactly one whole-reply chunk on the non-stream
    fallback path — so callers can render progressively without knowing
    which path ran. The reply is delivered exactly once. The optional cache
    callback observes the completed attempt only. Request a streaming usage
    frame only when the primary endpoint supports that option.

    With ``allow_gateway_fallback=False``, a header stall retries non-streaming
    on the original client without constructing a client for another gateway.

    ``fallback_client_factory`` is injectable for tests; it receives
    ``(primary_client, base_url)`` and returns a fallback client or ``None``.
    """
    from swarm.core.llm_provider import is_privategpt_provider, privategpt_client_kwargs

    resolved_provider = (
        provider
        or (profile.get("provider") if isinstance(profile, Mapping) else None)
        or getattr(client, "provider", None)
        or getattr(client, "_provider", None)
    )
    if is_privategpt_provider(resolved_provider):
        from swarm.core.privategpt_client import async_create_message

        if isinstance(profile, Mapping):
            pgpt_kwargs = privategpt_client_kwargs(profile)
            base_url = pgpt_kwargs["base_url"]
            api_key = pgpt_kwargs["api_key"]
            collection = pgpt_kwargs["collection"]
            pgpt_model = model or pgpt_kwargs["model"]
        else:
            base_url = str(
                getattr(client, "base_url", None)
                or create_kwargs.pop("base_url", "")
                or ""
            )
            api_key = str(
                getattr(client, "api_key", None)
                or create_kwargs.pop("api_key", "")
                or ""
            )
            collection = getattr(client, "collection", None) or create_kwargs.pop(
                "collection", None
            )
            pgpt_model = model or "auto"
        max_tokens = int(create_kwargs.get("max_tokens", 1024))
        timeout = float(
            create_kwargs.get("timeout", getattr(client, "timeout", 60.0) or 60.0)
        )
        text = await async_create_message(
            base_url,
            model=pgpt_model,
            messages=messages,
            max_tokens=max_tokens,
            api_key=api_key,
            collection=collection,
            timeout=timeout,
        )
        if on_chunk is not None and text:
            await on_chunk(text)
        return text

    from swarm.utils.env_utils import get_llm_stream_header_timeout_s

    header_timeout = get_llm_stream_header_timeout_s()

    def publish_usage(state: _StreamState, *, is_fallback: bool = False) -> None:
        if on_cache_usage is not None:
            requested = safe_model_id(model)
            observation = CacheObservation(
                cached_input_tokens=state.cache_tokens,
                model=state.response_model or requested,
                gateway="fallback" if is_fallback else "primary",
            )
            if requested is not None:
                observation["requested_model"] = requested
            if state.response_model is not None:
                observation["reported_model"] = state.response_model
            on_cache_usage(observation)

    primary_kwargs = create_kwargs
    if request_stream_usage:
        primary_kwargs = {**create_kwargs, "stream_options": {"include_usage": True}}

    # --- attempt 1: streaming against the primary gateway ---
    primary_state = _StreamState()
    try:
        text = await _stream_once(
            client.chat.completions.create,
            model=model,
            messages=messages,
            on_chunk=on_chunk,
            header_timeout=header_timeout,
            create_kwargs=primary_kwargs,
            state=primary_state,
            collect_usage=on_cache_usage is not None,
        )
        publish_usage(primary_state)
        return text
    except _HeaderPhaseStall as exc:
        logger.warning(
            "streaming stalled in headers phase (%s); retrying fallback/non-stream for model=%s",
            type(exc.__cause__).__name__ if exc.__cause__ else exc,
            model,
        )
    # (HTTP and mid-stream failures propagate from the try above.)

    # --- attempt 2: streaming against the configured fallback gateway ---
    fallback_client = (
        _build_fallback_client(client, fallback_client_factory) if allow_gateway_fallback else None
    )
    if fallback_client is not None:
        fallback_state = _StreamState()
        try:
            text = await _stream_once(
                fallback_client.chat.completions.create,
                model=model,
                messages=messages,
                on_chunk=on_chunk,
                header_timeout=header_timeout,
                create_kwargs=create_kwargs,
                state=fallback_state,
                collect_usage=on_cache_usage is not None,
            )
            publish_usage(fallback_state, is_fallback=True)
            return text
        except _HeaderPhaseStall as exc:
            logger.warning(
                "fallback stream stalled in headers phase (%s); retrying non-stream for model=%s",
                type(exc.__cause__).__name__ if exc.__cause__ else exc,
                model,
            )
        except Exception:
            if fallback_state.received_any:
                # Mid-stream drop on the fallback: partial delivery, never retry.
                raise
            logger.warning(
                "fallback stream failed before first byte; retrying non-stream for model=%s",
                model,
                exc_info=True,
            )

    # --- attempt 3: non-stream against the original client/base_url ---
    resp = await client.chat.completions.create(
        model=model, messages=messages, stream=False, **create_kwargs
    )
    choices = getattr(resp, "choices", None) or []
    text = ""
    if choices:
        text = getattr(choices[0].message, "content", None) or ""
    if on_chunk is not None and text:
        await on_chunk(text)
    if on_cache_usage is not None:
        state = _StreamState()
        state.record_usage(resp)
        publish_usage(state)
    return text
