"""One-shot default-LLM helpers: quickstarts and BlueprintBase class drafts."""

from __future__ import annotations

import json
import os
import re
from typing import Any

from swarm.core.blueprint_spec import BLUEPRINT_AGENT_BRIEF, BLUEPRINT_INTERFACE
from swarm.core.model_text import sanitize_model_text

QUICKSTART_KEYS = ("A", "B", "C", "D")


def fallback_quickstarts(name: str) -> list[dict[str, str]]:
    agent = (name or "this agent").strip() or "this agent"
    return [
        {
            "key": "A",
            "label": f"Explain {agent}",
            "prompt": (
                f"Explain who you are as {agent}, how Operating Swarm uses you, "
                "and how I should talk to you."
            ),
        },
        {
            "key": "B",
            "label": "Customise experience",
            "prompt": (
                f"Help me customise {agent}: hide extra agents, pick CLI vs API "
                "vs remote, and set a default LLM."
            ),
        },
        {
            "key": "C",
            "label": "Install CLI",
            "prompt": (
                f"Does {agent} need a host CLI (grok/agy)? How do I install and "
                "select it from this sidebar?"
            ),
        },
        {
            "key": "D",
            "label": "Connect remote",
            "prompt": (
                f"How do I connect {agent} to a remote team like Hermes, "
                "OpenMausBot, or DeepSeek Harness?"
            ),
        },
    ]


def parse_quickstarts_payload(text: str, *, name: str = "") -> list[dict[str, str]]:
    """Accept a JSON list or {quickstarts: [...]} from an LLM reply."""
    cleaned = sanitize_model_text(text or "")
    blob = _extract_json(cleaned)
    items: list[Any] = []
    if isinstance(blob, list):
        items = blob
    elif isinstance(blob, dict):
        raw = blob.get("quickstarts") or blob.get("prompts") or blob.get("items")
        if isinstance(raw, list):
            items = raw
    out: list[dict[str, str]] = []
    for idx, item in enumerate(items[:4]):
        if not isinstance(item, dict):
            continue
        label = str(item.get("label") or item.get("title") or "").strip()[:80]
        prompt = str(item.get("prompt") or item.get("text") or "").strip()[:500]
        if not label or not prompt:
            continue
        key = str(item.get("key") or QUICKSTART_KEYS[idx])[:1].upper()
        out.append({"key": key or QUICKSTART_KEYS[idx], "label": label, "prompt": prompt})
    if len(out) == 4:
        return out
    return fallback_quickstarts(name)


def generate_quickstarts(name: str, system_prompt: str) -> list[dict[str, str]]:
    """Rewrite the four onboarding pills for this agent via the default LLM."""
    fallback = fallback_quickstarts(name)
    if os.getenv("PYTEST_CURRENT_TEST") and os.getenv("SWARM_LLM_ASSIST") != "1":
        return fallback
    user = (
        "Rewrite these four onboarding quickstarts for the agent below. "
        "Return ONLY JSON: {\"quickstarts\": [{\"key\":\"A\",\"label\":\"...\",\"prompt\":\"...\"}, ...]}\n"
        "Exactly four items. Labels ≤ 40 chars. Prompts are first-person questions I type to the agent.\n"
        f"Agent name: {name}\n"
        f"System prompt / purpose:\n{system_prompt or '(none)'}\n"
        "Themes to keep, rewritten for this agent: "
        "(A) explain the product/agent, (B) customise the experience, "
        "(C) install/use a CLI, (D) connect a remote like Hermes."
    )
    try:
        text = default_chat(
            [
                {"role": "system", "content": "You write short JSON UI copy. No markdown."},
                {"role": "user", "content": user},
            ],
            max_tokens=700,
        )
    except Exception:
        return fallback
    return parse_quickstarts_payload(text, name=name)


def generate_blueprint_class(
    *,
    name: str,
    description: str,
    requirements: str,
    category: str = "ai_assistants",
    tags: list[str] | None = None,
) -> str | None:
    """Ask the default LLM for a BlueprintBase subclass. None if it cannot."""
    if os.getenv("PYTEST_CURRENT_TEST") and os.getenv("SWARM_LLM_ASSIST") != "1":
        return None
    tag_list = tags or []
    user = (
        f"{BLUEPRINT_AGENT_BRIEF}\n\n"
        "Interface spec (must follow):\n"
        f"{BLUEPRINT_INTERFACE}\n\n"
        "Author a complete Python module for this team. Return ONLY Python "
        "(no markdown fences if possible).\n"
        f"Name: {name}\n"
        f"Description: {description}\n"
        f"Category: {category}\n"
        f"Tags: {', '.join(tag_list)}\n"
        f"Requirements:\n{requirements or '(none)'}\n"
        "Must: subclass ApiKindBase (default) or CliKindBase / RemoteKindBase "
        "(BlueprintBase only if you must), class-level metadata with name/title/"
        "description/version, async def run(self, messages, **kwargs) that yields "
        '{"messages": [{"role": "assistant", "content": "..."}]}. '
        "Use get_llm_profile / AsyncOpenAI if you need a model. No asyncio.run, "
        "no if __name__ == '__main__'."
    )
    try:
        text = default_chat(
            [
                {"role": "system", "content": "You write production Python for Operating Swarm blueprints."},
                {"role": "user", "content": user},
            ],
            max_tokens=1800,
        )
    except Exception:
        return None
    code = extract_python(text)
    if not code or "async def run" not in code:
        return None
    if not any(
        name in code
        for name in ("ApiKindBase", "CliKindBase", "RemoteKindBase", "BlueprintBase")
    ):
        return None
    return code


def extract_python(text: str) -> str:
    cleaned = sanitize_model_text(text or "")
    fence = re.search(r"```(?:python)?\s*([\s\S]*?)```", cleaned, re.I)
    if fence:
        cleaned = fence.group(1)
    return cleaned.strip()


def default_chat(
    messages: list[dict[str, str]],
    *,
    max_tokens: int = 800,
    timeout: float = 45.0,
) -> str:
    """Sync chat.completions against the operator default LiteLLM/OpenAI profile."""
    from openai import OpenAI

    from swarm.core.llm_environment import openai_compat_env_configured
    from swarm.utils.env_utils import get_llm_base_url, get_llm_model, openai_client_kwargs

    if openai_compat_env_configured():
        kwargs = openai_client_kwargs()
        kwargs["timeout"] = timeout
    else:
        resolved_default: dict[str, Any] | None = None
        try:
            from swarm.core.config_loader import get_resolved_llm_profile
            from swarm.core.llm_task_routing import load_swarm_config

            config = load_swarm_config()
            default_profile = str(
                (config.get("settings") or {}).get("default_llm_profile") or ""
            ).strip()
            resolved_default = get_resolved_llm_profile(
                config, default_profile or None, allow_missing=True
            )
        except Exception:
            resolved_default = None

        if isinstance(resolved_default, dict):
            from swarm.core.grok_route_policy import refuse_grok_api_route
            refuse_grok_api_route(default_profile, resolved_default.get("provider"), resolved_default.get("model"), resolved_default.get("base_url"))
            from swarm.core.llm_provider import (
                is_privategpt_provider,
                privategpt_client_kwargs,
            )

            if is_privategpt_provider(resolved_default.get("provider")):
                from swarm.core.privategpt_client import create_message

                pgpt_kwargs = privategpt_client_kwargs(resolved_default)
                content = create_message(
                    pgpt_kwargs["base_url"],
                    model=pgpt_kwargs["model"],
                    messages=messages,
                    max_tokens=max_tokens,
                    api_key=pgpt_kwargs["api_key"],
                    collection=pgpt_kwargs["collection"],
                    timeout=timeout,
                )
                return sanitize_model_text(content)

        kwargs = {
            "api_key": os.getenv("LITELLM_API_KEY") or os.getenv("OPENAI_API_KEY") or "ollama",
            "timeout": timeout,
        }
        base_url = get_llm_base_url()
        if base_url:
            kwargs["base_url"] = base_url
    model = get_llm_model() or "auxiliary"
    from swarm.core.grok_route_policy import refuse_grok_api_route
    refuse_grok_api_route(model, kwargs.get("base_url"))
    client = OpenAI(**kwargs)
    resp = client.chat.completions.create(
        model=model,
        messages=messages,
        max_tokens=max_tokens,
        temperature=0.4,
    )
    content = (resp.choices[0].message.content or "") if resp.choices else ""
    return sanitize_model_text(content)


def _resolve_assist_route() -> tuple[str, str]:
    """(profile_id, model_id) for tiny-class assist calls.

    Resolution order: the ``tiny`` task override, then ``auxiliary``, then the
    API default — a configured-but-missing 'tiny' slug must never 404 when the
    auxiliary override or plain default can serve the call.
    """
    from swarm.core.llm_task_routing import (
        TASK_CLASS_AUXILIARY,
        get_profile_dict,
        load_swarm_config,
        model_id_for_profile,
        resolve_tiny_model,
        stored_task_map,
    )

    # Env overrides self-load config inside the resolver; check them first so
    # a host without a readable swarm config still honours SWARM_TINY_MODEL.
    try:
        route = resolve_tiny_model(None)
    except Exception:
        route = None
    if route is not None and route.source == "env":
        # Env overrides (SWARM_TINY_MODEL etc.) name a model id directly,
        # not a catalog profile — trust it as-is.
        return route.profile, route.profile

    config: dict[str, Any] | None = None
    try:
        config = load_swarm_config()
    except Exception:
        config = None

    def _known(profile_id: str) -> bool:
        return bool(get_profile_dict(profile_id, config))

    if config:
        route = resolve_tiny_model(config)
        from swarm.core.llm_task_routing import is_grok_profile
        from swarm.core.grok_route_policy import BLOCKED_PROFILE, GrokRouteRequiresExplicitSelection, MESSAGE
        if route.profile == BLOCKED_PROFILE:
            raise GrokRouteRequiresExplicitSelection(MESSAGE)
        if route.source != "env" and route.override_on and _known(route.profile):
            model = model_id_for_profile(route.profile, config)
            if model:
                return route.profile, model

        stored = stored_task_map(config)
        aux_profile = stored.get(TASK_CLASS_AUXILIARY) or ""
        if aux_profile and is_grok_profile(aux_profile, config):
            raise GrokRouteRequiresExplicitSelection(MESSAGE)
        if aux_profile and _known(aux_profile):
            model = model_id_for_profile(aux_profile, config)
            if model:
                return aux_profile, model

        default_profile = str(
            (config.get("settings") or {}).get("default_llm_profile") or ""
        ).strip()
        if default_profile and is_grok_profile(default_profile, config):
            raise GrokRouteRequiresExplicitSelection(MESSAGE)
        if default_profile and _known(default_profile):
            model = model_id_for_profile(default_profile, config)
            if model:
                return default_profile, model

    return "tiny", "tiny"


def tiny_chat(
    messages: list[dict[str, str]],
    *,
    max_tokens: int = 200,
    temperature: float = 0.3,
    timeout: float = 30.0,
) -> str:
    """Sync chat.completions using the tiny→auxiliary→default chain."""
    from openai import OpenAI

    from swarm.core.config_loader import get_resolved_llm_profile
    from swarm.core.llm_provider import profile_client_kwargs
    from swarm.core.llm_task_routing import get_profile_dict
    from swarm.utils.env_utils import openai_client_kwargs

    profile_id, model = _resolve_assist_route()

    config: dict[str, Any] | None = None
    try:
        from swarm.core.llm_task_routing import load_swarm_config

        config = load_swarm_config()
    except Exception:
        config = None
    profile = get_profile_dict(profile_id, config) if config else None

    if profile and isinstance(profile, dict):
        from swarm.core.llm_provider import (
            is_privategpt_provider,
            privategpt_client_kwargs,
        )

        resolved = get_resolved_llm_profile({"llm": {"selected": profile}}, "selected")
        if isinstance(resolved, dict) and is_privategpt_provider(resolved.get("provider")):
            from swarm.core.privategpt_client import create_message

            pgpt_kwargs = privategpt_client_kwargs(resolved)
            content = create_message(
                pgpt_kwargs["base_url"],
                model=model or pgpt_kwargs["model"],
                messages=messages,
                max_tokens=max_tokens,
                api_key=pgpt_kwargs["api_key"],
                collection=pgpt_kwargs["collection"],
                timeout=timeout,
            )
            return sanitize_model_text(content)
        kwargs = profile_client_kwargs(resolved)
    else:
        kwargs = openai_client_kwargs()
    kwargs["timeout"] = timeout
    client = OpenAI(**kwargs)
    resp = client.chat.completions.create(
        model=model or "tiny",
        messages=messages,
        max_tokens=max_tokens,
        temperature=temperature,
    )
    content = (resp.choices[0].message.content or "") if resp.choices else ""
    return sanitize_model_text(content)


#: A generated title is a NAME, not a summary. The operator asked for "as few
#: words as possible", and the rail has one line to draw it on: three is the
#: target, five is the ceiling. The deterministic fallback is four words, so
#: anything longer than that is the model having ignored the prompt — which is
#: why the cap below is enforced here and not only asked for in the prompt.
TITLE_WORD_MAX = 5
#: The same bound ``agent_sessions.TITLE_MAX`` clips to, kept here so the
#: sanitiser is whole on its own and a caller cannot reach a shape the column
#: would have to truncate.
TITLE_CHAR_MAX = 80

#: Wrapping the model keeps putting around its answer. Stripped repeatedly,
#: because a model that quotes a quoted title produces two layers.
_TITLE_WRAPPERS = "\"'`*_“”‘’"

#: Punctuation a title ends with when the model was nearly right. A full stop is
#: a sentence mark; a name is not a sentence.
_TITLE_TAIL = ".,:;!·-–—"

_ALNUM_TITLE = re.compile(r"[A-Za-z0-9]")

#: Function words a clip leaves hanging: ``Deploy the billing service **to**``.
#: A trailing preposition is the one artefact truncation reliably produces, and
#: it reads as a broken label. Removed ONLY when the clip is what created it —
#: "Talk to Grok" is a three-word title that ends in a preposition on purpose,
#: and trimming it there would leave the single word "Talk".
_DANGLING_TAIL_WORDS = frozenset(
    {
        "a", "an", "and", "as", "at", "but", "by", "for", "from", "in", "into",
        "nor", "of", "on", "onto", "or", "over", "per", "so", "than", "the",
        "to", "up", "via", "with", "yet",
    }
)


def canonical_title(raw: str | None, fallback: str = "") -> str:
    """Reduce a model's title attempt to something a rail row can carry.

    The prompt asks for a short noun phrase, and a model that ignores the ask
    must not get to decide what the row in the rail says. Four habits are
    removed, each because it breaks a real surface rather than because it looks
    untidy:

    * **extra lines** — a title is drawn on one row, and the stored string is
      also a tooltip and an accessible name, so an explanatory second sentence
      is rendered verbatim in all three;
    * **wrapping quotes and markdown** — the visible text would carry glyphs
      the operator never typed;
    * **word count over :data:`TITLE_WORD_MAX`** — this is the one the prompt
      alone cannot enforce, and it is the failure the operator reported. The
      clip takes the LEADING words because a noun phrase's head comes first:
      ``Deploy the billing service…`` truncated still names the thing, while its
      tail does not;
    * **non-words** — a reply that is nothing but markup or punctuation is not
      a name, and is replaced by ``fallback`` rather than stored.

    ``fallback`` is the deterministic opener-derived name, so an unusable
    answer degrades to something still derived from the conversation instead of
    to an empty title the picker would render as a blank row.
    """
    text = sanitize_model_text(raw or "")
    # First non-empty line only: a model that adds a lead-in or a note below
    # must not turn the row's name into two lines.
    for line in text.splitlines():
        line = line.strip()
        if line:
            text = line
            break
    else:
        text = ""

    # Wrappers, to a fixed point — each pass strictly shrinks the string, so a
    # bounded loop terminates even on adversarial nesting.
    for _ in range(3):
        stripped = text.strip().strip(_TITLE_WRAPPERS).strip()
        if stripped == text:
            break
        text = stripped

    # Sentence punctuation and any leftover wrapping, then split on ANY
    # whitespace. The split is what collapses the gaps — "Billing  service"
    # and "Billing\tservice" both become two words — so there is deliberately
    # no earlier collapse here. An earlier `" ".join(text.split())` was a
    # second answer to the same question, and deleting it changed nothing,
    # which is how it was found: the join below already does it.
    text = text.strip(_TITLE_WRAPPERS).strip(_TITLE_TAIL).strip()

    words = text.split()
    if len(words) > TITLE_WORD_MAX:
        words = words[:TITLE_WORD_MAX]
        while len(words) > 1 and words[-1].lower() in _DANGLING_TAIL_WORDS:
            words.pop()
    text = " ".join(words)
    if len(text) > TITLE_CHAR_MAX:
        text = text[:TITLE_CHAR_MAX].rstrip()

    if text and _ALNUM_TITLE.search(text):
        return text
    return fallback.strip() or ""


def generate_session_title(messages: list[dict[str, Any]]) -> str:
    """Name a conversation from its opening turns, in as few words as possible."""
    first_user = ""
    for msg in messages or []:
        role = msg.get("role") or msg.get("sender")
        if role == "user":
            first_user = str(msg.get("content") or msg.get("text") or "").strip()
            if first_user:
                break

    if not first_user:
        return "New Conversation"

    fallback = " ".join(first_user.split()[:4]).capitalize() or "New Conversation"
    if os.getenv("PYTEST_CURRENT_TEST") and os.getenv("SWARM_LLM_ASSIST") != "1":
        return canonical_title(fallback, fallback)

    prompt = (
        "Name this conversation in as few words as possible: a short noun phrase "
        f"of at most {TITLE_WORD_MAX} words, never a sentence and never a summary.\n"
        "Return ONLY the name, with no quotes, no markdown and no trailing punctuation.\n\n"
        f"User message: {first_user[:500]}"
    )
    try:
        title = tiny_chat(
            [
                {
                    "role": "system",
                    "content": (
                        "You name conversations in as few words as possible — a short "
                        "noun phrase, never a sentence."
                    ),
                },
                {"role": "user", "content": prompt},
            ],
            max_tokens=30,
            temperature=0.3,
        )
        return canonical_title(title, fallback)
    except Exception:
        return canonical_title(fallback, fallback)


def generate_commit_message(diff: str) -> str:
    """Generate a conventional commit message from git diff."""
    trimmed = (diff or "").strip()
    if not trimmed:
        return "chore: update code"

    fallback = "chore: update code changes"
    if os.getenv("PYTEST_CURRENT_TEST") and os.getenv("SWARM_LLM_ASSIST") != "1":
        return fallback

    prompt = (
        "Generate a conventional git commit message (e.g. 'feat: ...', 'fix: ...', 'refactor: ...') for this diff.\n"
        "Return ONLY the commit message with a short imperative subject line (<72 chars), and optional brief bullet points.\n"
        "No markdown code fences or quotes.\n\n"
        f"Diff:\n{trimmed[:4000]}"
    )
    try:
        msg = tiny_chat(
            [
                {"role": "system", "content": "You write concise conventional git commit messages."},
                {"role": "user", "content": prompt},
            ],
            max_tokens=150,
            temperature=0.2,
        )
        cleaned = msg.strip().strip('"\'`').strip()
        return cleaned if cleaned else fallback
    except Exception:
        return fallback


def enhance_user_prompt(prompt: str) -> str:
    """Expand and refine user prompt draft to make it clearer and more effective."""
    trimmed = (prompt or "").strip()
    if not trimmed:
        return prompt

    if os.getenv("PYTEST_CURRENT_TEST") and os.getenv("SWARM_LLM_ASSIST") != "1":
        return f"{trimmed} (enhanced)"

    system_prompt = (
        "You are an expert prompt engineer. Improve and expand the following user prompt draft to make it clearer, "
        "more specific, detailed, and effective for an AI assistant while strictly preserving the user's original intent, "
        "tone, and constraints. Return ONLY the enhanced prompt draft with no introductions, explanations, or quotes."
    )
    try:
        enhanced = tiny_chat(
            [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": trimmed},
            ],
            max_tokens=600,
            temperature=0.4,
        )
        cleaned = enhanced.strip().strip('"\'`').strip()
        return cleaned if cleaned else trimmed
    except Exception:
        return trimmed
def draft_system_instruction(
    *,
    name: str = "",
    brief: str = "",
    current: str = "",
) -> tuple[str, str]:
    """AI-assisted system-instruction drafting for the agent popup.

    Returns ``(status, draft)`` where status is ``"success"`` when the default
    LLM produced the draft and ``"fallback"`` when a heuristic template was
    used because no LLM was reachable. Never raises.
    """
    agent = (name or "this agent").strip() or "this agent"
    brief = (brief or "").strip()
    current = (current or "").strip()
    if not brief and not current:
        brief = f"a general-purpose assistant named {agent}"
    messages = [
        {
            "role": "system",
            "content": (
                "You write system instructions for AI agents. Reply with the "
                "instruction text only — no preamble, no code fences, no quotes. "
                "Keep it under 120 words, concrete and behavioural."
            ),
        },
        {
            "role": "user",
            "content": (
                f"Agent name: {agent}\n"
                + (f"What the agent should do: {brief}\n" if brief else "")
                + (f"Current instruction to improve:\n{current}\n" if current else "")
                + "Write the improved system instruction."
            ),
        },
    ]
    try:
        draft = default_chat(messages, max_tokens=400, timeout=30.0).strip()
    except Exception:
        draft = ""
    if not draft:
        role_bit = f" — {brief}" if brief else ""
        draft = (
            f"You are {agent}{role_bit}. Be concise and concrete. "
            "When unsure, ask one clarifying question before acting."
        )
        return "fallback", draft
    return "success", draft


def _extract_json(text: str) -> Any:
    blob = text.strip()
    fence = re.search(r"```(?:json)?\s*([\s\S]*?)```", blob, re.I)
    if fence:
        blob = fence.group(1).strip()
    try:
        return json.loads(blob)
    except json.JSONDecodeError:
        start = blob.find("{")
        start_list = blob.find("[")
        if start_list != -1 and (start == -1 or start_list < start):
            start = start_list
        if start == -1:
            return None
        try:
            return json.loads(blob[start:])
        except json.JSONDecodeError:
            return None
