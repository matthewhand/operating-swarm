import logging
import os
from collections.abc import AsyncGenerator
from typing import Any

from openai import AsyncOpenAI

from swarm.blueprints.common import unavailable_seat as unavailable
from swarm.core.kind_bases import TeamKindBase

logger = logging.getLogger(__name__)


class DynamicTeamBlueprint(TeamKindBase):
    """
    Minimal dynamic team blueprint that proxies user messages to the configured
    LLM profile via OpenAI-compatible Chat Completions and yields a single final
    assistant message.

    The blueprint_id is the team name/slug and is used as the `model` value in
    external OpenAI API clients when calling our `/v1/chat/completions`.
    """

    metadata = {
        "name": "dynamic-team",
        "description": "A dynamically-registered team using a configured LLM profile",
        "abbreviation": None,
    }

    async def run(self, messages: list[dict[str, Any]], **kwargs: Any) -> AsyncGenerator[dict[str, Any], None]:
        # Deterministic path for tests / SWARM_TEST_MODE — no LLM profile or
        # network required (smoke-matrix hermeticity; matches chatbot/moa).
        if os.environ.get("SWARM_TEST_MODE"):
            raw = messages[-1].get("content", "") if messages else ""
            user_text = raw if isinstance(raw, str) else str(raw)
            yield {"messages": [{"role": "assistant", "content": f"You said: {user_text}"}]}
            return

        profile_name = self.llm_profile_name
        profile = self.get_llm_profile(profile_name)

        base_url = profile.get("base_url")
        model_name = profile.get("model")

        if not base_url or not model_name:
            missing = "base_url" if not base_url else "model"
            logger.error("DynamicTeamBlueprint missing %s in llm profile '%s'", missing, profile_name)
            # Previously this returned a "Configuration error: …" *sentence* as
            # the assistant bubble, which is indistinguishable from an answer in
            # a chat transcript. It is a failed turn, so it now says so through
            # the shared refusal and marks the seat broken.
            yield unavailable.cannot_answer_chunk(
                self.blueprint_id or "dynamic-team",
                why=f"{missing} is missing for LLM profile '{profile_name}'",
                remedy=(
                    "configure the profile in Settings → LLM profiles (model + "
                    "base URL), or point `llm_profile` at one that is"
                ),
                backends=[self.blueprint_id or "dynamic-team"],
            )
            return

        from swarm.core.llm_provider import (
            is_privategpt_provider,
            privategpt_client_kwargs,
            profile_client_kwargs,
        )

        if is_privategpt_provider(profile.get("provider")):
            from swarm.core.privategpt_client import async_create_message

            try:
                text = (
                    await async_create_message(**privategpt_client_kwargs(profile), messages=messages) or ""
                ).strip()
            except Exception as e:
                logger.exception("Dynamic team PrivateGPT call failed: %s", e)
                yield unavailable.cannot_answer_chunk(
                    self.blueprint_id or "dynamic-team",
                    why=f"the model turn raised {type(e).__name__}: {str(e)[:200]}",
                    remedy=f"check LLM profile '{profile_name}' (Settings → LLM profiles)",
                    backends=[self.blueprint_id or "dynamic-team"],
                )
                return
            yield {
                "messages": [
                    {
                        "role": "assistant",
                        "content": text
                        or f"[DynamicTeam] empty completion from model={model_name!r} profile={profile_name!r}.",
                    }
                ]
            }
            return

        client = AsyncOpenAI(**profile_client_kwargs(profile))
        stream = bool(kwargs.get("stream"))
        try:
            if stream:
                # Stream tokens; yield incremental content chunks
                async with client.chat.completions.stream(model=model_name, messages=messages) as s:
                    async for event in s:
                        try:
                            # openai v1 stream yields chunks with .choices[0].delta.content
                            delta = getattr(event, "choices", [None])[0]
                            content = getattr(getattr(delta, "delta", None), "content", None)
                            if content:
                                yield {"messages": [{"role": "assistant", "content": content}]}
                        except Exception:
                            # Ignore malformed chunks; continue
                            continue
                # No explicit final aggregation here; ChatCompletionsView handles [DONE]
                return
            else:
                # Non-streaming single-shot
                resp = await client.chat.completions.create(model=model_name, messages=messages, stream=False)
                text = (resp.choices[0].message.content or "").strip()
                if not text:
                    text = (
                        f"[DynamicTeam] empty completion from model={model_name!r} "
                        f"profile={profile_name!r}. Check Settings → LLM profiles / gateway."
                    )
                yield {"messages": [{"role": "assistant", "content": text}]}
        except Exception as e:
            logger.exception("Dynamic team LLM call failed: %s", e)
            yield unavailable.cannot_answer_chunk(
                self.blueprint_id or "dynamic-team",
                why=f"the model turn raised {type(e).__name__}: {str(e)[:200]}",
                remedy=(
                    f"check LLM profile '{profile_name}' (Settings → LLM "
                    f"profiles) — its base URL and model must be reachable"
                ),
                backends=[self.blueprint_id or "dynamic-team"],
            )
