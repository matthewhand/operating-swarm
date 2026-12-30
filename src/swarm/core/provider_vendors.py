"""The vendor catalogue — the single source of truth for who serves a model.

Why this module exists
----------------------
Five hand-maintained vendor lists had grown apart: the backend's chat-provider
frozenset, the SPA's profile-provider options, the in-chat preset pills, the two
provider-icon tables, and the model-palette prefix table. Each was edited by
hand, each disagreed with the others, and "add a vendor" meant five edits with
nothing objecting when one was missed.

Everything vendor-shaped is now derived from :data:`VENDORS` below. Adding a
vendor is one edit *here*; ``llm_provider.OPENAI_CHAT_PROVIDERS``,
``llm_provider.PROVIDER_DEFAULTS``, ``llm_route_probe``'s label table, and
``GET /v1/providers/catalog/`` (which the SPA reads) all follow from it.
``tests/core/test_provider_vendors.py`` asserts that no other module in
``src/swarm`` declares a second list — by AST, not by substring.

Icon ownership (from #1813)
----------------------------
``icon_key`` names a glyph in
``webui/frontend/src/components/icons/ProviderIcons.tsx``. A provider icon is
legal on **provider chrome only** — the composer routing pill, the composer
picker's provider rows, provider rows in settings, the provider nav section. It
must never be auto-derived for an agent avatar: avatars are blob-theme only. A
vendor with no recognisable public mark declares ``icon_key="api"`` and must
also declare ``icon_note`` saying why; the test enforces that pairing, so
"silently generic" cannot come back.

Nothing here is a secret. ``api_key_env_hint`` is an environment variable
**name** — the credential reference OpenRig stores — never a value.
"""

from __future__ import annotations

from dataclasses import dataclass

#: The two model types. Declared here, not imported: this module is the bottom
#: of the vendor dependency graph and ``llm_provider`` re-exports them, so the
#: registry can derive the chat-provider set from vendor rows without a cycle.
MODEL_TYPE_CHAT = "chat"
MODEL_TYPE_CATEGORIZER = "categorizer"
MODEL_TYPES: tuple[str, ...] = (MODEL_TYPE_CHAT, MODEL_TYPE_CATEGORIZER)

#: Groups are presentation, not capability. ``cloud`` needs a reachable vendor
#: endpoint; ``local`` is a gateway the operator runs themselves.
GROUP_CLOUD = "cloud"
GROUP_LOCAL = "local"
GROUPS: tuple[str, ...] = (GROUP_CLOUD, GROUP_LOCAL)

#: The glyph a vendor falls back to when it has no mark of its own. Also the
#: value the SPA renders when handed a slug nobody declared, so an undeclared
#: vendor is a generic gateway mark and never a broken image or an empty box.
ICON_FALLBACK = "api"


@dataclass(frozen=True)
class VendorSpec:
    """One vendor: who it is, how to reach it, and which glyph names it.

    ``model_prefixes`` is the *fallback* grouping signal for the model palette,
    consulted only when a model carries no owning vendor. When the profile
    records its own ``provider``, that provider wins — a vLLM-served
    ``llama-3.1-70b`` is grouped under the configured vendor, not under Ollama,
    which is why the prefixes live in data rather than in a prefix-scanning
    table in the renderer.
    """

    key: str
    label: str
    icon_key: str
    group: str = GROUP_CLOUD
    #: Chat Completions over the OpenAI SDK + ``base_url``. False means the
    #: vendor needs its own adapter, so chat resolution can never select it.
    openai_chat: bool = False
    #: Only ever serves categorizer (gate) models.
    categorizer_only: bool = False
    #: Requires a credential. A vendor without one is a local gateway the
    #: operator runs; it is not offered where the question is "which API key".
    needs_key: bool = True
    default_base_url: str = ""
    #: Environment variable whose **value** is the credential. A name, never a secret.
    api_key_env_hint: str = ""
    #: Environment variable holding ``default_base_url``, when the endpoint is
    #: operator-specific rather than a public vendor URL (System1).
    base_url_env: str = ""
    #: Opt in to ``llm_provider.PROVIDER_DEFAULTS`` — the endpoint the resolver
    #: may *fill in* when a profile names this vendor but carries no
    #: ``base_url`` / key of its own. Separate from ``default_base_url``, which
    #: is what the SPA's preset pills display: many vendors have a public URL an
    #: operator may well enter explicitly, and auto-injecting one is a routing
    #: decision this registry must not make by accident.
    engine_defaults: bool = False
    model_prefixes: tuple[str, ...] = ()
    #: Other spellings of the **vendor id** that must route identically, so the
    #: routing sets derived here contain only canonical keys. Stored profiles
    #: really do carry these — ``lite-llm`` names LiteLLM while
    #: ``openai_compatible`` names the generic compatible transport.
    routing_aliases: tuple[str, ...] = ()
    #: Display spellings a *brand mark* may be keyed on — ``claude``, ``gpt``,
    #: ``grok``. Presentation only, and deliberately **not** routing aliases:
    #: these are model names, and letting ``provider: "gpt"`` select the OpenAI
    #: adapter would be a routing decision rather than an alias.
    brand_aliases: tuple[str, ...] = ()
    #: Model-palette position. Data, not a table in the renderer: the palette
    #: sorts known vendors by this, and everything else alphabetically after.
    #: ``None`` means "not a heading the palette puts first".
    palette_order: int | None = None
    #: Shown in Settings so a generic glyph reads as a stated decision.
    icon_note: str = ""
    #: False for a row that resolves a *brand* but is never offered as a
    #: choice — a model family, or a seat product with no inference endpoint.
    #: Enforced: a disabled row may not declare a ``default_base_url``, since
    #: there is nothing for a caller to connect to. These rows exist so an icon
    #: and a label have one home, not so a picker can list them.
    enabled: bool = True

    @property
    def model_types(self) -> tuple[str, ...]:
        if self.categorizer_only:
            return (MODEL_TYPE_CATEGORIZER,)
        return (MODEL_TYPE_CHAT,)

    def as_dict(self) -> dict[str, object]:
        """The wire shape. Env *names* and presentation only — no credentials."""
        return {
            "key": self.key,
            "label": self.label,
            "icon_key": self.icon_key,
            "group": self.group,
            "needs_key": self.needs_key,
            "openai_chat": self.openai_chat,
            "model_types": list(self.model_types),
            "default_base_url": self.default_base_url,
            "api_key_env_hint": self.api_key_env_hint,
            "model_prefixes": list(self.model_prefixes),
            "aliases": [*self.routing_aliases, *self.brand_aliases],
            "palette_order": self.palette_order,
            "enabled": self.enabled,
        }


#: **The** vendor list. Add a vendor here and nowhere else.
VENDORS: tuple[VendorSpec, ...] = (
    VendorSpec(
        key="openai",
        label="OpenAI",
        icon_key="openai",
        openai_chat=True,
        default_base_url="https://api.openai.com/v1",
        api_key_env_hint="OPENAI_API_KEY",
        model_prefixes=("gpt-", "chatgpt", "o1", "o3", "o4"),
        palette_order=0,
        routing_aliases=("open-ai", "open_ai"),
        brand_aliases=("gpt", "chatgpt"),
    ),
    VendorSpec(
        key="anthropic",
        label="Anthropic",
        icon_key="anthropic",
        default_base_url="https://api.anthropic.com/v1",
        api_key_env_hint="ANTHROPIC_API_KEY",
        model_prefixes=("claude-",),
        palette_order=1,
        routing_aliases=("anthropic_api",),
        brand_aliases=("claude",),
    ),
    VendorSpec(
        key="gemini",
        label="Gemini",
        icon_key="google",
        # Served by its own API, not the OpenAI-compatible path, so
        # `openai_chat` stays off and chat resolution never selects it by
        # accident. Reached through a gateway here, which is why the model
        # palette heads it beside the other cloud vendors.
        default_base_url="https://generativelanguage.googleapis.com/v1beta/openai",
        api_key_env_hint="GEMINI_API_KEY",
        model_prefixes=("gemini-", "gemma-"),
        palette_order=2,
        # `google` / `vertex` are the same vendor under other spellings; a
        # stored profile really does carry them.
        routing_aliases=("google", "google_ai", "google-ai", "vertex", "vertex_ai", "vertex-ai"),
    ),
    VendorSpec(
        key="azure",
        label="Azure OpenAI",
        icon_key="openai",
        openai_chat=True,
        needs_key=False,
        api_key_env_hint="AZURE_OPENAI_API_KEY",
        routing_aliases=("azure_openai", "azure-openai", "azure_openai_gpt", "azure-openai-gpt"),
    ),
    VendorSpec(
        key="litellm",
        label="LiteLLM",
        icon_key="litellm",
        openai_chat=True,
        needs_key=False,
        api_key_env_hint="LITELLM_API_KEY",
        routing_aliases=(
            "lite_llm",
            "lite-llm",
            "litellm_proxy",
        ),
    ),
    VendorSpec(
        key="openai_compat",
        label="OpenAI compatible",
        icon_key=ICON_FALLBACK,
        openai_chat=True,
        api_key_env_hint="OPENAI_COMPAT_API_KEY",
        base_url_env="OPENAI_COMPAT_API_BASE",
        routing_aliases=("openai_compatible", "openai-compatible"),
        icon_note="Generic OpenAI-compatible API, including self-hosted gateways.",
    ),
    VendorSpec(
        key="groq",
        label="Groq",
        icon_key="groq",
        openai_chat=True,
        default_base_url="https://api.groq.com/openai/v1",
        api_key_env_hint="GROQ_API_KEY",
        model_prefixes=("groq-",),
    ),
    VendorSpec(
        key="together",
        label="Together AI",
        icon_key="groq",
        openai_chat=True,
        default_base_url="https://api.together.xyz/v1",
        api_key_env_hint="TOGETHER_API_KEY",
        routing_aliases=("togetherai", "together-ai", "together_ai"),
    ),
    VendorSpec(
        key="openrouter",
        label="OpenRouter",
        icon_key="openrouter",
        openai_chat=True,
        default_base_url="https://openrouter.ai/api/v1",
        api_key_env_hint="OPENROUTER_API_KEY",
    ),
    VendorSpec(
        key="xai",
        label="xAI",
        icon_key="xai",
        openai_chat=True,
        default_base_url="https://api.x.ai/v1",
        api_key_env_hint="XAI_API_KEY",
        model_prefixes=("grok",),
        palette_order=3,
        brand_aliases=("grok",),
    ),
    VendorSpec(
        key="ollama",
        label="Ollama",
        icon_key="ollama",
        group=GROUP_LOCAL,
        openai_chat=True,
        needs_key=False,
        default_base_url="http://localhost:11434/v1",
        api_key_env_hint="OLLAMA_API_KEY",
        model_prefixes=("llama",),
        palette_order=6,
    ),
    VendorSpec(
        key="deepseek",
        label="DeepSeek",
        icon_key="deepseek",
        openai_chat=True,
        default_base_url="https://api.deepseek.com/v1",
        api_key_env_hint="DEEPSEEK_API_KEY",
        model_prefixes=("deepseek",),
        palette_order=4,
    ),
    VendorSpec(
        key="fireworks",
        label="Fireworks",
        icon_key="groq",
        openai_chat=True,
        default_base_url="https://api.fireworks.ai/inference/v1",
        api_key_env_hint="FIREWORKS_API_KEY",
        routing_aliases=("fireworks_ai", "fireworks-ai"),
    ),
    VendorSpec(
        # Mistral exposes an OpenAI-compatible Chat Completions API at its own
        # endpoint — reuse the OpenAI SDK path, no new adapter.
        key="mistral",
        label="Mistral",
        icon_key="mistral",
        openai_chat=True,
        default_base_url="https://api.mistral.ai/v1",
        api_key_env_hint="MISTRAL_API_KEY",
        engine_defaults=True,
        model_prefixes=("mistral",),
        palette_order=5,
        routing_aliases=("mistralai", "mistral-ai", "mistral_ai"),
        brand_aliases=("mixtral", "codestral"),
    ),
    VendorSpec(
        key="lmstudio",
        label="LM Studio",
        icon_key="ollama",
        group=GROUP_LOCAL,
        openai_chat=True,
        needs_key=False,
        default_base_url="http://localhost:1234/v1",
        api_key_env_hint="LMSTUDIO_API_KEY",
        routing_aliases=("lm_studio", "lm-studio"),
    ),
    VendorSpec(
        key="vllm",
        label="vLLM",
        icon_key="groq",
        group=GROUP_LOCAL,
        openai_chat=True,
        needs_key=False,
        default_base_url="http://localhost:8000/v1",
        api_key_env_hint="VLLM_API_KEY",
    ),
    VendorSpec(
        key="openwebui",
        label="OpenWebUI",
        icon_key="openwebui",
        group=GROUP_LOCAL,
        openai_chat=True,
        needs_key=False,
        default_base_url="http://localhost:3000/api/v1",
        api_key_env_hint="OPENWEBUI_API_KEY",
        routing_aliases=("open_webui", "open-webui"),
    ),
    VendorSpec(
        key="localai",
        label="LocalAI",
        # No mark of its own: LocalAI is a self-hosted OpenAI-compatible server,
        # so the OpenAI rosette would claim a brand it does not own, and a
        # bespoke glyph for a project most operators meet once is noise.
        icon_key=ICON_FALLBACK,
        group=GROUP_LOCAL,
        openai_chat=True,
        needs_key=False,
        default_base_url="http://localhost:8080/v1",
        api_key_env_hint="LOCALAI_API_KEY",
        routing_aliases=("local_ai", "local-ai"),
        icon_note="Self-hosted OpenAI-compatible server; the generic gateway glyph is deliberate.",
    ),
    VendorSpec(
        key="privategpt",
        label="PrivateGPT",
        icon_key=ICON_FALLBACK,
        group=GROUP_LOCAL,
        needs_key=False,
        default_base_url="http://localhost:8080/v1",
        api_key_env_hint="PRIVATEGPT_API_KEY",
        routing_aliases=("private-gpt", "private_gpt"),
        icon_note="Self-hosted PrivateGPT RAG/LLM server; the generic gateway glyph is deliberate.",
    ),
    VendorSpec(
        key="bedrock",
        label="AWS Bedrock",
        # Reached through the LiteLLM gateway, so the mark that renders is the
        # gateway's rather than AWS's. Stated, so a generic glyph reads as a
        # decision rather than a missing entry.
        icon_key=ICON_FALLBACK,
        needs_key=False,
        api_key_env_hint="AWS_BEDROCK_API_KEY",
        routing_aliases=("aws_bedrock", "aws-bedrock", "amazon_bedrock", "amazon-bedrock"),
        icon_note="Reached through the LiteLLM gateway; the generic gateway glyph is deliberate.",
    ),
    VendorSpec(
        key="meta",
        label="Meta",
        icon_key="meta",
        # A model family, not an endpoint OpenRig talks to. The row exists so
        # `llama-…` has a brand and a label in one place instead of a second
        # brand-alias table in the renderer; `enabled=False` keeps it out of
        # every picker, where choosing "Meta" would promise a URL it has none of.
        enabled=False,
        api_key_env_hint="",
        brand_aliases=("llama", "meta-llama", "meta_llama"),
    ),
    VendorSpec(
        key="opencode",
        label="OpenCode",
        icon_key="opencode",
        # The coding agent seats, not an inference vendor. Same reasoning as
        # `meta`: the routing pill needs its mark, no picker should offer it.
        enabled=False,
        api_key_env_hint="",
        brand_aliases=("opencode-go", "opencode_go"),
    ),
    VendorSpec(
        key="system1",
        label="System1",
        icon_key=ICON_FALLBACK,
        categorizer_only=True,
        needs_key=False,
        # The System1 Service owns reachability; Open Swarm records only the type
        # and the env *names*. Endpoint and key stay `${VAR}` placeholders so no
        # credential can land in swarm_config.json from this module.
        default_base_url="${SYSTEM1_BASE_URL}",
        base_url_env="SYSTEM1_BASE_URL",
        api_key_env_hint="SYSTEM1_API_KEY",
        engine_defaults=True,
        routing_aliases=("system-1", "system_1", "system1-service"),
        icon_note="The System1 Service owns reachability and credentials; OpenRig records only the type.",
    ),
)

_BY_KEY: dict[str, VendorSpec] = {spec.key: spec for spec in VENDORS}

_ROUTING_ALIASES: dict[str, str] = {
    alias: spec.key for spec in VENDORS for alias in spec.routing_aliases
}
_BRAND_ALIASES: dict[str, str] = {
    alias: spec.key for spec in VENDORS for alias in spec.brand_aliases
}


def vendor_keys() -> frozenset[str]:
    """Every declared vendor key."""
    return frozenset(_BY_KEY)


def chat_provider_keys() -> frozenset[str]:
    """Canonical keys of every vendor that speaks Chat Completions.

    Keys only, never routing aliases: membership is tested against an
    already-normalised provider string, so an alias resolves *through*
    :func:`normalize_vendor` first. Listing aliases here too would make the set
    a second place to spell a vendor name.
    """
    return frozenset(spec.key for spec in VENDORS if spec.openai_chat)


def categorizer_only_keys() -> frozenset[str]:
    """Canonical keys of vendors that only ever serve gate models."""
    return frozenset(spec.key for spec in VENDORS if spec.categorizer_only)


def enabled_vendors() -> tuple[VendorSpec, ...]:
    return tuple(spec for spec in VENDORS if spec.enabled)


def vendor(key: str | None) -> VendorSpec | None:
    """Resolve a key, routing alias, or brand alias to its vendor, else ``None``.

    Brand aliases resolve here and **not** in :func:`normalize_vendor`: an icon
    lookup wants a brand, so ``provider: "gpt"`` is enough to find one, while
    routing deliberately refuses to treat a model name as a vendor id.
    """
    raw = (key or "").strip().lower()
    if not raw:
        return None
    canonical = _ROUTING_ALIASES.get(raw) or _BRAND_ALIASES.get(raw) or raw
    return _BY_KEY.get(canonical)


def normalize_vendor(key: str | None) -> str:
    """Lower / strip a vendor slug through its *routing* aliases. Never guesses."""
    raw = (key or "").strip().lower()
    if not raw:
        return ""
    return _ROUTING_ALIASES.get(raw, raw)


def vendor_label(key: str | None) -> str:
    """Human name for a vendor slug. An unknown slug renders as itself.

    Dropping an unrecognised vendor would understate the pool, and this module
    must not err in that direction, so a slug nobody declared is normalised
    rather than hidden.
    """
    raw = (key or "").strip().lower()
    if not raw:
        return ""
    found = vendor(raw)
    return found.label if found else raw.replace("_", "-")


def vendor_icon_key(key: str | None) -> str:
    """The glyph key for a vendor, or :data:`ICON_FALLBACK` when it has none.

    The fallback is a *stated* value, not an accident: every caller renders a
    real component from it, so an undeclared slug becomes a generic gateway mark
    and never a broken image or an empty box.
    """
    found = vendor(key)
    return found.icon_key if found else ICON_FALLBACK


def vendor_env_hint(key: str | None) -> str:
    """The conventional environment variable *name* for a vendor. Never a value."""
    found = vendor(key)
    return found.api_key_env_hint if found else ""


def vendor_group(key: str | None) -> str:
    """Cloud / local, or cloud for an unknown slug (never a third bucket)."""
    found = vendor(key)
    return found.group if found else GROUP_CLOUD


def catalog_payload() -> dict[str, object]:
    """The wire shape of ``GET /v1/providers/catalog/``.

    Publishes the icon fallback and the model-type axis so a client has to
    invent neither.
    """
    return {
        "object": "provider_vendor_catalog",
        "vendors": [spec.as_dict() for spec in VENDORS],
        "icon_fallback": ICON_FALLBACK,
        "groups": list(GROUPS),
        "model_types": list(MODEL_TYPES),
    }
