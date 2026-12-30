"""Parse measured cache usage from provider SDK response shapes, without inference.

No API calls, network access, or price assumptions occur in this module.
These are *response-reported* counters, not verified shared-prefix cache hits.
"""
from __future__ import annotations
from typing import Any

def _field(obj: Any, key: str) -> Any:
    if isinstance(obj, dict):
        return obj.get(key)
    return getattr(obj, key, None)

def _count(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return None
    return value

def extract_cache_usage(response: Any) -> dict[str, Any]:
    """Return only provider-reported token counters; never log request bodies.

    OpenAI-compatible gateways expose OpenAI-style fields even when the
    upstream is another vendor, so the response shape must not be used as a
    provider identity or evidence of a shared cache.
    """
    usage = _field(response, "usage") or _field(response, "usage_metadata")
    if usage is None:
        return {"status": "not_reported"}
    input_n = _count(_field(usage, "prompt_tokens"))
    if input_n is None:
        input_n = _count(_field(usage, "input_tokens"))
    if input_n is None:
        input_n = _count(_field(usage, "prompt_token_count"))
    output_n = _count(_field(usage, "completion_tokens"))
    if output_n is None:
        output_n = _count(_field(usage, "output_tokens"))
    if output_n is None:
        output_n = _count(_field(usage, "candidates_token_count"))

    prompt_details = _field(usage, "prompt_tokens_details")
    read_n = _count(_field(prompt_details, "cached_tokens"))
    if read_n is None:
        read_n = _count(_field(usage, "cache_read_input_tokens"))
    if read_n is None:
        read_n = _count(_field(usage, "cached_content_token_count"))
    write_n = _count(_field(usage, "cache_creation_input_tokens"))

    return {
        "status": "reported",
        "input_tokens": input_n,
        "output_tokens": output_n,
        "cached_input_tokens": read_n,
        "cache_write_input_tokens": write_n,
        # Cache reads might be measured for the *compaction* prompt, but this
        # never proves the original chat provider's prefix was reused.
        "original_conversation_cache_reused": "unverified",
    }
