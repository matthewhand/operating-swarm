"""Optional one-shot local auxiliary timer decision; never selects tools or args."""
from __future__ import annotations

import ipaddress
import math
import re
from dataclasses import dataclass, field
from urllib.parse import urlsplit


@dataclass(frozen=True)
class LocalTimerDecision:
    after_seconds: float
    model: str
    base_url: str
    api_key: str = field(repr=False)

    async def decide(self, tool_name: str, elapsed: float) -> bool:
        from openai import AsyncOpenAI
        import httpx
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", tool_name):
            return False
        # The only context is a declared detach-safe tool name and duration.
        # No prompts, arguments, output, user identity or ambient SDK fallback.
        async with httpx.AsyncClient(trust_env=False, follow_redirects=False, timeout=5) as transport:
            async with AsyncOpenAI(base_url=self.base_url, api_key=self.api_key,
                                   max_retries=0, timeout=5, http_client=transport) as client:
                response = await client.chat.completions.create(
                    model=self.model, temperature=0, max_tokens=16,
                    messages=[
                        {"role":"system","content":"Decide whether to let an explicitly detach-safe long-running tool continue in background. Reply exactly BACKGROUND or FOREGROUND. Stay FOREGROUND if unsure."},
                        {"role":"user","content":f"Tool: {tool_name}. Elapsed seconds: {round(elapsed,1)}."},
                    ],
                )
        return bool(response.choices and (response.choices[0].message.content or "").strip() == "BACKGROUND")


def configured_timer_decision(config):
    """Resolve only an explicitly configured existing local auxiliary profile.

    Operator must attest the endpoint is direct local inference, not a gateway
    with hosted fallback. Numeric loopback, no redirects or ambient proxy.
    Absent, invalid or unapproved configuration means no classifier.
    """
    from swarm.core.llm_task_routing import stored_task_map, TASK_CLASS_AUXILIARY, iter_llm_profiles
    from swarm.core.config_loader import get_resolved_llm_profile
    from swarm.core.llm_provider import profile_client_kwargs
    settings = (config or {}).get("settings") or {}
    policy = settings.get("background_tool_decision") if isinstance(settings, dict) else None
    if not isinstance(policy, dict) or policy.get("enabled") is not True or policy.get("direct_local_endpoint") is not True:
        return None
    profile_id = policy.get("profile")
    if not profile_id or profile_id != stored_task_map(config).get(TASK_CLASS_AUXILIARY):
        return None
    profile = next((p for name,p in iter_llm_profiles(config) if name == profile_id), None)
    if not isinstance(profile, dict):
        return None
    try:
        resolved = get_resolved_llm_profile({"llm":{"selected":profile}}, "selected")
        if resolved.get("provider") != "openai_compat":
            return None
        kwargs = profile_client_kwargs(resolved)
        url = urlsplit(kwargs["base_url"])
        if url.username or url.password or not ipaddress.ip_address(url.hostname).is_loopback:
            return None
        if url.scheme not in ("http","https") or url.query or url.fragment:
            return None
        seconds = float(policy.get("after_seconds", 30))
        if not math.isfinite(seconds) or not 5 <= seconds <= 300:
            return None
        model = resolved.get("model")
        if not isinstance(model,str) or not model.strip() or "${" in model:
            return None
        return LocalTimerDecision(seconds, model, kwargs["base_url"], kwargs["api_key"])
    except (TypeError, ValueError, KeyError, AttributeError):
        return None
