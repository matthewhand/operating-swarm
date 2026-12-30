/**
 * #1827 — the backend vendor catalogue, as a fixture.
 *
 * Generated from `swarm.core.provider_vendors.catalog_payload()` (the same
 * payload `GET /v1/providers/catalog/` serves), so it cannot quietly disagree
 * with the single source. **Test data**: the app imports no vendor list, and
 * this file is imported only by tests.
 *
 * Regenerate with `probes/emit-vendor-fixture.py` after adding a vendor. The
 * frontend's own drift guard
 * (`lib/__tests__/vendorDriftGuard1827.test.ts`) is what fails when someone
 * adds a second list instead.
 */
import type { ProviderVendorCatalog } from '../../api/types'

export const VENDOR_CATALOG_FIXTURE: ProviderVendorCatalog =
{
  "object": "provider_vendor_catalog",
  "vendors": [
    {
      "key": "openai",
      "label": "OpenAI",
      "icon_key": "openai",
      "group": "cloud",
      "needs_key": true,
      "openai_chat": true,
      "model_types": [
        "chat"
      ],
      "default_base_url": "https://api.openai.com/v1",
      "api_key_env_hint": "OPENAI_API_KEY",
      "model_prefixes": [
        "gpt-",
        "chatgpt",
        "o1",
        "o3",
        "o4"
      ],
      "aliases": [
        "open-ai",
        "open_ai",
        "gpt",
        "chatgpt"
      ],
      "palette_order": 0,
      "enabled": true
    },
    {
      "key": "anthropic",
      "label": "Anthropic",
      "icon_key": "anthropic",
      "group": "cloud",
      "needs_key": true,
      "openai_chat": false,
      "model_types": [
        "chat"
      ],
      "default_base_url": "https://api.anthropic.com/v1",
      "api_key_env_hint": "ANTHROPIC_API_KEY",
      "model_prefixes": [
        "claude-"
      ],
      "aliases": [
        "anthropic_api",
        "claude"
      ],
      "palette_order": 1,
      "enabled": true
    },
    {
      "key": "gemini",
      "label": "Gemini",
      "icon_key": "google",
      "group": "cloud",
      "needs_key": true,
      "openai_chat": false,
      "model_types": [
        "chat"
      ],
      "default_base_url": "https://generativelanguage.googleapis.com/v1beta/openai",
      "api_key_env_hint": "GEMINI_API_KEY",
      "model_prefixes": [
        "gemini-",
        "gemma-"
      ],
      "aliases": [
        "google",
        "google_ai",
        "google-ai",
        "vertex",
        "vertex_ai",
        "vertex-ai"
      ],
      "palette_order": 2,
      "enabled": true
    },
    {
      "key": "azure",
      "label": "Azure OpenAI",
      "icon_key": "openai",
      "group": "cloud",
      "needs_key": false,
      "openai_chat": true,
      "model_types": [
        "chat"
      ],
      "default_base_url": "",
      "api_key_env_hint": "AZURE_OPENAI_API_KEY",
      "model_prefixes": [],
      "aliases": [
        "azure_openai",
        "azure-openai",
        "azure_openai_gpt",
        "azure-openai-gpt"
      ],
      "palette_order": null,
      "enabled": true
    },
    {
      "key": "litellm",
      "label": "LiteLLM",
      "icon_key": "litellm",
      "group": "cloud",
      "needs_key": false,
      "openai_chat": true,
      "model_types": [
        "chat"
      ],
      "default_base_url": "",
      "api_key_env_hint": "LITELLM_API_KEY",
      "model_prefixes": [],
      "aliases": [
        "lite_llm",
        "lite-llm",
        "litellm_proxy"
      ],
      "palette_order": null,
      "enabled": true
    },
    {
      "key": "openai_compat",
      "label": "OpenAI compatible",
      "icon_key": "api",
      "group": "cloud",
      "needs_key": true,
      "openai_chat": true,
      "model_types": [
        "chat"
      ],
      "default_base_url": "",
      "api_key_env_hint": "OPENAI_COMPAT_API_KEY",
      "model_prefixes": [],
      "aliases": [
        "openai_compatible",
        "openai-compatible"
      ],
      "palette_order": null,
      "enabled": true
    },
    {
      "key": "groq",
      "label": "Groq",
      "icon_key": "groq",
      "group": "cloud",
      "needs_key": true,
      "openai_chat": true,
      "model_types": [
        "chat"
      ],
      "default_base_url": "https://api.groq.com/openai/v1",
      "api_key_env_hint": "GROQ_API_KEY",
      "model_prefixes": [
        "groq-"
      ],
      "aliases": [],
      "palette_order": null,
      "enabled": true
    },
    {
      "key": "together",
      "label": "Together AI",
      "icon_key": "groq",
      "group": "cloud",
      "needs_key": true,
      "openai_chat": true,
      "model_types": [
        "chat"
      ],
      "default_base_url": "https://api.together.xyz/v1",
      "api_key_env_hint": "TOGETHER_API_KEY",
      "model_prefixes": [],
      "aliases": [
        "togetherai",
        "together-ai",
        "together_ai"
      ],
      "palette_order": null,
      "enabled": true
    },
    {
      "key": "openrouter",
      "label": "OpenRouter",
      "icon_key": "openrouter",
      "group": "cloud",
      "needs_key": true,
      "openai_chat": true,
      "model_types": [
        "chat"
      ],
      "default_base_url": "https://openrouter.ai/api/v1",
      "api_key_env_hint": "OPENROUTER_API_KEY",
      "model_prefixes": [],
      "aliases": [],
      "palette_order": null,
      "enabled": true
    },
    {
      "key": "xai",
      "label": "xAI",
      "icon_key": "xai",
      "group": "cloud",
      "needs_key": true,
      "openai_chat": true,
      "model_types": [
        "chat"
      ],
      "default_base_url": "https://api.x.ai/v1",
      "api_key_env_hint": "XAI_API_KEY",
      "model_prefixes": [
        "grok"
      ],
      "aliases": [
        "grok"
      ],
      "palette_order": 3,
      "enabled": true
    },
    {
      "key": "ollama",
      "label": "Ollama",
      "icon_key": "ollama",
      "group": "local",
      "needs_key": false,
      "openai_chat": true,
      "model_types": [
        "chat"
      ],
      "default_base_url": "http://localhost:11434/v1",
      "api_key_env_hint": "OLLAMA_API_KEY",
      "model_prefixes": [
        "llama"
      ],
      "aliases": [],
      "palette_order": 6,
      "enabled": true
    },
    {
      "key": "deepseek",
      "label": "DeepSeek",
      "icon_key": "deepseek",
      "group": "cloud",
      "needs_key": true,
      "openai_chat": true,
      "model_types": [
        "chat"
      ],
      "default_base_url": "https://api.deepseek.com/v1",
      "api_key_env_hint": "DEEPSEEK_API_KEY",
      "model_prefixes": [
        "deepseek"
      ],
      "aliases": [],
      "palette_order": 4,
      "enabled": true
    },
    {
      "key": "fireworks",
      "label": "Fireworks",
      "icon_key": "groq",
      "group": "cloud",
      "needs_key": true,
      "openai_chat": true,
      "model_types": [
        "chat"
      ],
      "default_base_url": "https://api.fireworks.ai/inference/v1",
      "api_key_env_hint": "FIREWORKS_API_KEY",
      "model_prefixes": [],
      "aliases": [
        "fireworks_ai",
        "fireworks-ai"
      ],
      "palette_order": null,
      "enabled": true
    },
    {
      "key": "mistral",
      "label": "Mistral",
      "icon_key": "mistral",
      "group": "cloud",
      "needs_key": true,
      "openai_chat": true,
      "model_types": [
        "chat"
      ],
      "default_base_url": "https://api.mistral.ai/v1",
      "api_key_env_hint": "MISTRAL_API_KEY",
      "model_prefixes": [
        "mistral"
      ],
      "aliases": [
        "mistralai",
        "mistral-ai",
        "mistral_ai",
        "mixtral",
        "codestral"
      ],
      "palette_order": 5,
      "enabled": true
    },
    {
      "key": "lmstudio",
      "label": "LM Studio",
      "icon_key": "ollama",
      "group": "local",
      "needs_key": false,
      "openai_chat": false,
      "model_types": [
        "chat"
      ],
      "default_base_url": "http://localhost:1234/v1",
      "api_key_env_hint": "LMSTUDIO_API_KEY",
      "model_prefixes": [],
      "aliases": [
        "lm_studio",
        "lm-studio"
      ],
      "palette_order": null,
      "enabled": true
    },
    {
      "key": "vllm",
      "label": "vLLM",
      "icon_key": "groq",
      "group": "local",
      "needs_key": false,
      "openai_chat": false,
      "model_types": [
        "chat"
      ],
      "default_base_url": "http://localhost:8000/v1",
      "api_key_env_hint": "VLLM_API_KEY",
      "model_prefixes": [],
      "aliases": [],
      "palette_order": null,
      "enabled": true
    },
    {
      "key": "openwebui",
      "label": "OpenWebUI",
      "icon_key": "openwebui",
      "group": "local",
      "needs_key": false,
      "openai_chat": false,
      "model_types": [
        "chat"
      ],
      "default_base_url": "http://localhost:3000/api/v1",
      "api_key_env_hint": "OPENWEBUI_API_KEY",
      "model_prefixes": [],
      "aliases": [
        "open_webui",
        "open-webui"
      ],
      "palette_order": null,
      "enabled": true
    },
    {
      "key": "localai",
      "label": "LocalAI",
      "icon_key": "api",
      "group": "local",
      "needs_key": false,
      "openai_chat": false,
      "model_types": [
        "chat"
      ],
      "default_base_url": "http://localhost:8080/v1",
      "api_key_env_hint": "LOCALAI_API_KEY",
      "model_prefixes": [],
      "aliases": [
        "local_ai",
        "local-ai"
      ],
      "palette_order": null,
      "enabled": true
    },
    {
      "key": "privategpt",
      "label": "PrivateGPT",
      "icon_key": "api",
      "group": "local",
      "needs_key": false,
      "openai_chat": false,
      "model_types": [
        "chat"
      ],
      "default_base_url": "http://localhost:8080/v1",
      "api_key_env_hint": "PRIVATEGPT_API_KEY",
      "model_prefixes": [],
      "aliases": [
        "private-gpt",
        "private_gpt"
      ],
      "palette_order": null,
      "enabled": true
    },
    {
      "key": "bedrock",
      "label": "AWS Bedrock",
      "icon_key": "api",
      "group": "cloud",
      "needs_key": false,
      "openai_chat": false,
      "model_types": [
        "chat"
      ],
      "default_base_url": "",
      "api_key_env_hint": "AWS_BEDROCK_API_KEY",
      "model_prefixes": [],
      "aliases": [
        "aws_bedrock",
        "aws-bedrock",
        "amazon_bedrock",
        "amazon-bedrock"
      ],
      "palette_order": null,
      "enabled": true
    },
    {
      "key": "meta",
      "label": "Meta",
      "icon_key": "meta",
      "group": "cloud",
      "needs_key": true,
      "openai_chat": false,
      "model_types": [
        "chat"
      ],
      "default_base_url": "",
      "api_key_env_hint": "",
      "model_prefixes": [],
      "aliases": [
        "llama",
        "meta-llama",
        "meta_llama"
      ],
      "palette_order": null,
      "enabled": false
    },
    {
      "key": "opencode",
      "label": "OpenCode",
      "icon_key": "opencode",
      "group": "cloud",
      "needs_key": true,
      "openai_chat": false,
      "model_types": [
        "chat"
      ],
      "default_base_url": "",
      "api_key_env_hint": "",
      "model_prefixes": [],
      "aliases": [
        "opencode-go",
        "opencode_go"
      ],
      "palette_order": null,
      "enabled": false
    },
    {
      "key": "system1",
      "label": "System1",
      "icon_key": "api",
      "group": "cloud",
      "needs_key": false,
      "openai_chat": false,
      "model_types": [
        "categorizer"
      ],
      "default_base_url": "${SYSTEM1_BASE_URL}",
      "api_key_env_hint": "SYSTEM1_API_KEY",
      "model_prefixes": [],
      "aliases": [
        "system-1",
        "system_1",
        "system1-service"
      ],
      "palette_order": null,
      "enabled": true
    }
  ],
  "icon_fallback": "api",
  "groups": [
    "cloud",
    "local"
  ],
  "model_types": [
    "chat",
    "categorizer"
  ]
}
