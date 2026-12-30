# Swarm Configuration Guide

Canonical configuration reference. Consolidated from root `CONFIGURATION.md` on 2026-10-03.

Values in the environment-variable tables are the **software defaults** used when a variable is unset (see `src/swarm/settings.py`). They are not a deployment map. Do not add a fleet address or a vendor model id to examples.


Ownership of `.env` vs XDG `swarm_config.json` vs Django (what is live SoT
after boot, what WebUI writes, Docker volumes) is decided in
**[ADR-002](../adr/002-config-ownership.md)** (REQ-145 / #541; #776 Full
coverage addendum). Settings owns every **non-secret** product key in
`swarm_config.json`. Secrets and bind/deploy flags stay env-only. Inventory:
`GET /v1/config-ownership/`. Example file:
[`swarm_config.example.json`](../../swarm_config.example.json) (sibling #775 may
move it). A future Windows desktop zip (not shipped) must set these paths
explicitly — [ADR-003](../adr/003-desktop-packaging.md) (REQ-151 / #554).

## Quickstart: Configuring Swarm

Swarm supports both interactive and manual configuration. The recommended way to set up and manage your config is via the `os-cli`, which provides commands to initialize, edit, and validate your configuration interactively. However, you can also hand-edit the config JSON if you prefer full control or need to automate deployment.

- **CLI (`os-cli config`):**
  - `os-cli config list [--section llm|mcpServers|remotes]` — view profiles / MCP servers / remotes.
  - `os-cli config init [--force]` — write a default `swarm_config.json` (refuses to overwrite unless `--force`). The committed template is [`swarm_config.example.json`](../../swarm_config.example.json).
  - `os-cli config add --section llm|mcpServers|remotes --name <name> --json '<...>'` — add a profile, MCP server, or remote entry.
  - `os-cli config remove --section … --name …` — remove an entry.
  - There is **no** `os-cli configure`, `list-config`, or `set` command; use `config` as above or edit JSON.
- **Remote harnesses (`os-cli remotes`):** persist + probe + operate Hermes / OMB / Rakazo. See [docs/REMOTE_HARNESSES.md](../REMOTE_HARNESSES.md). Local computer-control adaptation (browser vs Docker sandbox vs host via placed remotes; SaaS deferred) is [ADR-007](../adr/007-local-computer-control.md) (REQ-189 / #645).
- **Manual:**
  - Edit `~/.config/swarm/swarm_config.json` directly (or wherever your config is located).

---

## 1. Config File Location and Discovery

**Recommended location:** `~/.config/swarm/swarm_config.json` (XDG Base Directory
Spec — overridable with `XDG_CONFIG_HOME`).

The repository ships [`swarm_config.example.json`](../../swarm_config.example.json)
as the copy-paste template (no secrets, no operator LAN hosts). A checkout-local
`swarm_config.json` is gitignored — copy the example, or run
`os-cli config init` to write the XDG file.

Config is resolved in this order:

1. `SWARM_CONFIG_PATH` (explicit absolute path) — wins if set and the file exists.
2. **XDG**: `~/.config/swarm/swarm_config.json` (or `$XDG_CONFIG_HOME/swarm/…`).
3. `./swarm_config.json` in the current working directory.

So dropping a config at `~/.config/swarm/swarm_config.json` is enough — both
`os-cli` and the API server (`os-api` / uvicorn ASGI) pick it up
with no environment variable. Set `SWARM_CONFIG_PATH` only when you want to point
at a non-standard path explicitly. (`os-cli` additionally does an upward
directory search for a project-local `swarm_config.json`.)

- **If missing:** When `OPENAI_COMPAT_*` is configured, runtime routing uses an in-memory generic default profile. Otherwise the existing OpenAI initialization path applies. `os-cli config init` still writes the OpenAI template; it does not copy environment credentials into JSON.

> Paths and all environment variables (`SWARM_CONFIG_PATH`, `SWARM_RESPONSES_DIR`,
> server/auth/feature flags, provider keys) are consolidated in one place:
> **[Environment Variables](#environment-variables)** below. Auth & trust model
> (Bearer vs session, WS, Explorer bridge, workdir, blueprint sandbox):
> **[docs/AUTH.md](../AUTH.md)**.

---

## 2. Example Config Structure

```json
{
  "llm": {
    "default": {
      "provider": "openai",
      "model": "${LLM_MODEL}",
      "api_key": "${OPENAI_API_KEY}",
      "base_url": "${LLM_BASE_URL}",
      "pricing": { "prompt": 0.000005, "completion": 0.000015, "unit": "per_token" }
    },
    "worker": {
      "provider": "openrouter",
      "model": "${LLM_MODEL}",
      "api_key": "${OPENROUTER_API_KEY}",
      "base_url": "${LLM_BASE_URL}",
      "pricing": { "prompt": 0.000001, "completion": 0.000002, "unit": "per_token" }
    },
    "envvars_only": {
      "provider": "${LLM_PROVIDER}",
      "model": "${LLM_MODEL}",
      "api_key": "${LLM_API_KEY}",
      "base_url": "${LLM_BASE_URL}",
      "pricing": {
        "prompt": "${LLM_PROMPT_COST}",
        "completion": "${LLM_COMPLETION_COST}",
        "unit": "${LLM_COST_UNIT}"
      }
    }
  },
  "settings": {
    "default_llm_profile": "default",
    "override_per_task": false,
    "task_llm_profiles": {
      "orchestration": "default",
      "auxiliary": "worker",
      "delegation": "default"
    }
  },
  "blueprints": {
    "rue_code": { "default_model": "${LLM_MODEL}" },
    "geese": { "default_model": "${LLM_MODEL}" }
  },
  "mcpServers": {
    "main": {
      "url": "${MCP_SERVER_URL}",
      "api_key": "${MCP_API_KEY}",
      "description": "Primary local MCP server"
    },
    "cloud": {
      "url": "https://mcp.example.com",
      "api_key": "${MCP_CLOUD_KEY}",
      "description": "Cloud backup MCP server"
    }
  }
}
```

---

### Separate provider connections

Keep OpenAI and compatible services in separate namespaces:

| Connection | Provider | Environment variables |
|---|---|---|
| OpenAI | `openai` | `OPENAI_MODEL`, `OPENAI_API_KEY`, optional `OPENAI_BASE_URL` |
| Generic compatible service | `openai_compat` | `OPENAI_COMPAT_MODEL`, `OPENAI_COMPAT_API_BASE`, `OPENAI_COMPAT_API_KEY` |
| Legacy LiteLLM connection | `litellm` | `LITELLM_MODEL`, `LITELLM_BASE_URL`, `LITELLM_API_KEY` (or `LITELLM_MASTER_KEY`) |

The generic triple is a Swarm convention, not an OpenAI SDK feature. Setting
any member, even an empty one, selects that family for **environment-only**
clients. Set all three to nonempty values. An incomplete bundle disables
environment-only inference and records a startup warning. Explicitly configured
named profiles are still available. The environment-only connection never
borrows a model, endpoint, or key from OpenAI or LiteLLM. Generic requests omit
ambient OpenAI organization and project headers. The generic key also stays
separate from Agents SDK tracing. Use the full API base required by the service,
including any path prefix. Put authentication in the separate key field.
To keep the legacy environment-only behavior, leave
all three generic variables unset.

For simultaneous services, use named profiles. The names below are profile
labels; model IDs, endpoints, and credentials come from your environment:

```json
{
  "llm": {
    "openai-main": {
      "provider": "openai",
      "model": "${OPENAI_MODEL}",
      "api_key": "${OPENAI_API_KEY}"
    },
    "compatible-main": {
      "provider": "openai_compat",
      "model": "${OPENAI_COMPAT_MODEL}",
      "base_url": "${OPENAI_COMPAT_API_BASE}",
      "api_key": "${OPENAI_COMPAT_API_KEY}"
    },
    "compatible-second": {
      "provider": "openai_compat",
      "model": "${SECOND_SERVICE_MODEL}",
      "base_url": "${SECOND_SERVICE_API_BASE}",
      "api_key": "${SECOND_SERVICE_API_KEY}"
    }
  },
  "settings": {"default_llm_profile": "compatible-main"}
}
```

Explicit profile fields and `${VAR}` references win over ambient defaults,
including in a profile named `default`. OpenAI, generic-compatible, and LiteLLM
profiles fill missing fields from their own family only. A profile with an
explicit endpoint different from that family's environment endpoint must
also supply its own model and key. An explicit null, blank value, or unresolved
reference does not authorize borrowing a default. SDK client construction
rejects missing or unresolved endpoints and keys. For a service without
authentication, supply an explicit nonsecret dummy key. The keyless Ollama
preset supplies a dummy key when its own optional key is absent.

An unchanged OpenAI profile from older `os-cli config init` files used a null
`base_url`. Swarm resolves that stock profile to the official OpenAI API in
memory. For a modified profile, set the intended endpoint explicitly or omit
the field to use the current provider default.

Vendor defaults follow the same rule: Mistral only supplies its implicit key
at its official endpoint, and System1 only supplies its implicit key at its
configured default endpoint. A custom endpoint can still use an explicitly
configured key or ${VAR} reference.

**Migration:** global `LITELLM_*` values no longer overwrite named OpenAI or
other explicit connections. A named LiteLLM profile must use
`provider: "litellm"` and its own values or references. The aliases `openai_compatible`
and `openai-compatible` now mean `openai_compat`, not LiteLLM; change the
provider to `litellm` if you want LiteLLM-family defaults, or keep explicit
references to the intended variables. Existing `${LITELLM_*}` references
remain valid even on a generic-compatible profile.

Auxiliary task routes that select only a model ID still use the environment-only
connection; this change does not add per-task provider routing.

The legacy WebSocket default can use `SWARM_LLM_FALLBACK_BASE_URL` to retry
streaming against a gateway that accepts the primary credential. The generic
default skips that setting and retries non-streaming on its original connection.

## 3. Key Features

- **Model profiles by name:** Each key under `llm` is a profile name. The provider model id belongs in that profile's `model` field. This guide does not list vendor model ids.
- **Cost Tracking:** `pricing` section per model, used for cost estimation/reporting.
- **Environment Variables:** Use `${ENVVAR}` for any value.
- **Per-Blueprint Model Overrides:** `blueprints` section allows each blueprint to specify a `default_model`.
- **Agent/Task Overrides:** Blueprints themselves can choose models per agent/task.
- **MCP Servers:** The `mcpServers` section defines available MCP servers, their endpoints, and credentials.
- **Remote harnesses:** The `remotes` section stores `base_url` + auth for Hermes, OpenMausBot, Rakazo, and nested open-swarm (`swarm`). CLI `os-cli remotes set|health|operate|team|place|unplace`; REST `/v1/remotes/` and `/v1/agent-team/`. `agent_team.members` is the handoff Team roster (not `/v1/teams/` Profiles). Nested swarm ships a loopback stub; v1 refuses that stub when it is this process's listen URL. Do not record a gateway address in this guide. Full map: [docs/REMOTE_HARNESSES.md](../REMOTE_HARNESSES.md).
- **CLI Agent Fusion:** A `cli_agents` section wraps your installed agentic CLIs (grok/agy/claude/gemini/codex/opencode/pi) as subagents, with `cli_fusion` / `cli_map` / `cli_orchestrator` blocks composing them. The section starts **empty** until you add (Settings one-click or `os-cli cli-agents --init --write`). Startup / `GET /v1/cli-agents/` discovers those binaries on PATH without an auth check and lists them as suggestions. Calling the API with `model: "cli_fusion"` (consensus across CLIs) or `model: "cli_map"` (many agents, each one CLI) runs them. Full reference in **[docs/CLI_FUSION.md](../CLI_FUSION.md)** and the deploy runbook **[docs/DEPLOYMENT.md](../DEPLOYMENT.md)**.
- **Per-task override (REQ-43):** `settings.override_per_task` plus `settings.task_llm_profiles` map task classes (`orchestration` / `auxiliary` / `delegation`, plus the #858/#859/#860 slots `tiny` / `compaction` / `autocomplete`) to any connected model id. Those names are roles, not required slugs. SPA Settings auto-picks three models when the user never opens the picker. Live CLI catalogs come from sibling REQ-44 (`{cli, models}`) when that helper is merged; until then auto-pick stubs on `/v1/models` + fixtures and does not scrape CLI `--help`. Off = everything uses Default.
- **Session labelling (#731):** session retitling/labels are a lightweight background summarisation task routed through the `tiny` override, then `auxiliary`, then the API default — list session labelling alongside code summary as an auxiliary responsibility.
- **Fallbacks:**
  - If a **named** model/profile is requested and missing, the system logs a **warning** and falls back to `settings.default_llm_profile` (else `default`). This is never silent.
  - Unspecified profile (no name requested) quietly uses the documented default chain — that quiet path is intentional.
  - With no config, runtime routing can use the generic environment-only default described above; `config init` writes the OpenAI template.

---

## 4. How Loading Works

1. **Locate and load** `swarm_config.json` (prefer XDG, fallback to cwd/project).
2. **Substitute environment variables** for any `${...}` values.
3. **Select the active LLM profile** from `settings.default_llm_profile`, unless overridden by a blueprint (`llm_profile` / `default_model`) or CLI/`DEFAULT_LLM`.
4. **Blueprints:**
    - Use their own `default_model` / `llm_profile` if set in config.
    - May specify a model per agent/task within their own logic.
5. **If a requested model/profile is missing:**
    - Resolution (`_resolve_llm_profile` / runtime): **warning** + fall back to `settings.default_llm_profile` or `default`.
    - Active profile property (`BlueprintBase.llm_profile`): **raises** a clear error (fail-loud for callers that need a real profile).
    - Optional lookup (`get_llm_profile(name)`): **warning** + empty dict `{}`.

---

## 5. CLI vs Manual Configuration

- The `os-cli` is the recommended tool for config tasks:
  - `os-cli config init` / `config list` / `config add` / `config remove` (LLM profiles and MCP servers)
  - `os-cli moa-init` (merge default Mixture-of-Agents config block)
  - `os-cli cli-agents --init [--write]` (wire CLI fusion/MoA over installed CLIs)
- Manual editing of `swarm_config.json` is fully supported for power users and automation.

---

## 6. Security & Redaction

Operator-facing auth/trust (API Bearer, Django session, websockets, Session
Explorer bridge, workdir confinement, user-blueprint AST sandbox, CSRF / prod
CSP) is documented in **[docs/AUTH.md](../AUTH.md)**.

- All sensitive config values (API keys, tokens) are redacted in logs.
- Never log full secrets.

`swarm.utils.redact.redact_sensitive_data` walks dicts/lists recursively and
masks any value whose **key** matches a sensitive name (e.g. `api_key`,
`password`, `token`, `secret`). Details:

- **Case-insensitive** key matching (`API_KEY`, `Password` are caught).
- **Type-agnostic** — a sensitive value is masked even if it isn't a string
  (ints, bools, or a nested dict/list stored under a secret key are masked
  wholesale, never passed through).
- By default the value is replaced with `[REDACTED]`. Pass `reveal_chars=N` to
  keep the first/last `N` characters for debugging (`abc…hij`); values too short
  to reveal safely are fully masked.

---

## 7. Troubleshooting

- **Missing config:** Configure the generic environment-only triple, or use `os-cli config init` and select a named profile.
- **Missing / typo model profile:** Warning printed, then fallback to `settings.default_llm_profile` or `default` (check logs for `LLM profile '…' not found`). The `llm_profile` property raises instead of returning empty data.
- **Missing API key or endpoint:** Model client construction fails before a request. Resolve the named profile's `${VAR}` references; another provider's key is not a fallback.
- **Incomplete generic environment:** Environment-only inference stays unavailable until you fill all three `OPENAI_COMPAT_*` variables. Unset all three to use legacy environment-only settings.
- **Cost not shown:** Add `pricing` section to the model profile.

---

## 8. Extending & Testing

- Add new models/providers by updating the `llm` section.
- Use envvars for secrets and endpoints.
- Add/override MCP servers as needed.
- Tests should cover config loading, env substitution, fallback logic, and cost reporting.

---

## 9. Memory (experimental)

Blueprints can opt in to persistent, cross-conversation memory. **mem0 is the default and currently the only working backend.** Install its dependency via the `memory` extra:

```sh
uv sync --extra memory   # this checkout; published extra is os-core[memory]
```

### Config Shape

Add a `memory` block either per blueprint (under `blueprints.<id>`, checked first) or at the top level of the config (applies to all blueprints):

```json
{
  "blueprints": {
    "my_blueprint": {
      "memory": {
        "backend": "mem0",
        "user_id": "alice",
        "limit": 5,
        "config": { "vector_store": { "provider": "qdrant" } }
      }
    }
  }
}
```

Keys (all optional except `backend`):

| Key       | Description |
|-----------|-------------|
| `backend` | `"mem0"` is the only implemented backend. Empty/`"none"` disables memory; unknown names log a warning and disable. **Required** — without it the block is ignored. |
| `user_id` | Default user id for memory search/storage when a run doesn't pass one (default: `"default"`). |
| `limit`   | Max memory snippets returned per search (default: `5`). |
| `config`  | Dict passed verbatim to `mem0.Memory.from_config(...)` (vector store, LLM, etc. — see mem0 docs). Omit to use mem0's defaults. |

**Custom OpenAI-compatible endpoint (e.g. LiteLLM):** mem0 accepts a base-URL
override per component via the `config` block (forwarded verbatim):

```json
"memory": {
  "backend": "mem0",
  "config": {
    "llm":      {"provider": "openai", "config": {"model": "${LLM_MODEL}", "openai_base_url": "${LITELLM_BASE_URL}", "api_key": "${LITELLM_API_KEY}"}},
    "embedder": {"provider": "openai", "config": {"model": "${EMBEDDING_MODEL}", "openai_base_url": "${LITELLM_BASE_URL}", "api_key": "${LITELLM_API_KEY}"}}
  }
}
```

Note: the endpoint must also proxy an **embeddings** model — mem0 needs one
for its vector store, not just a chat model.

### Behavior

- **Pre-run retrieval:** before each `run()`, the latest user message is used to search memory; any hits are prepended as a single system message (`"Relevant memories from previous conversations: ..."`).
- **Post-run storage:** after the run, the input messages plus the assistant's output are stored under `user_id`. The injected memory system message is not re-stored.
- **Strict no-op when unconfigured:** with no `memory` block (or no `backend` key), `run()` is untouched and behavior is byte-for-byte identical to before.
- **Graceful degradation:** if `backend: "mem0"` is set but the `mem0ai` package is not installed, a warning is logged and the blueprint continues without memory — nothing raises.
- **Error isolation:** memory search/storage failures are logged as warnings and never break a run.

### Status

This integration is covered by unit tests using fake in-memory backends; it has **not yet been validated end-to-end against a live mem0 instance**. The `langmem` and `papr` backends are placeholders: selecting them in config logs a warning and disables memory, and instantiating their classes directly raises `NotImplementedError`.

---

## Environment Variables

The canonical reference. [`.env.example`](../../.env.example) is the copy-paste
template; this table explains what each variable does. Secrets belong in the
environment / `.env`, never in `swarm_config.json` (reference them with
`${VAR}`).

### Config & state paths

| Variable | Purpose | Default |
|---|---|---|
| `SWARM_CONFIG_PATH` | Explicit path to `swarm_config.json` (wins over discovery). | unset → XDG-first discovery (see [§1](#1-config-file-location-and-discovery)) |
| `SWARM_CONFIG_FORCE_ENV` | Recovery: env wins over persisted non-secret topology (Settings fields become read-only). | unset (off) |
| `SWARM_<ENV>_OVERRIDE` | Per-key force-env (e.g. `SWARM_DEFAULT_LLM_OVERRIDE=1`, `SWARM_HERMES_BASE_URL_OVERRIDE=1`). | unset |
| `XDG_CONFIG_HOME` | Base for the config dir (`…/swarm/swarm_config.json`, `teams.json` aliases, `team_rosters.json` composition). | `~/.config` |
| `SWARM_RESPONSES_DIR` | Where `/v1/responses` stores records for `previous_response_id` chaining and `GET`/`DELETE`. | `$XDG_DATA_HOME/swarm/responses` (i.e. `~/.local/share/swarm/responses`) |
| `SWARM_RESPONSES_SYNC_TIMEOUT` | Default seconds a `/v1/responses` request waits inline before auto-escalating to a queued handle (per-request override: `max_wait_seconds`). Unset = fully-blocking sync. | unset |
| `SWARM_RESPONSES_MAX_AGE_DAYS` | Optional retention for `swarm.core.responses_store.prune_expired()` (terminal records only; skips `queued`/`in_progress`). **Not applied automatically** — call the helper or cron it. Unset / ≤0 = prune no-op when age omitted. | unset |
| `SWARM_CHAT_DIR` | Per-agent SPA chat JSON store (`active/<user>/<agent>.json` + `trash/`). Used to restore Chat after reload / agent switch. Retention UI is Settings-only. | `$SWARM_USER_DATA_DIR/chats` (platformdirs if unset) |
| `SWARM_ATTACHMENTS_DIR` | Composer file-attach bytes (REQ-38). Metadata is Django `ChatAttachment`; paths are `{user_key}/{uuid}` only. | `$SWARM_USER_DATA_DIR/attachments` |
| `SWARM_CHAT_MAX_AGE_DAYS` | Auto-**move to trash** (never hard-delete) inactive agent chats older than this many days when Settings loads. `0` disables. Empty trash is a manual Settings action. | `90` |
| `SWARM_ARCHIVED_AGENT_RETENTION_DAYS` | Days an Support/CoS-archived rail seat stays recoverable before `manage.py purge_archived_agents --apply` hard-deletes it (REQ-154). Unstamped rows are skipped unless `--include-unstamped`. **Chats are not deleted by this job** — they still follow `SWARM_CHAT_MAX_AGE_DAYS`. `<=0` = treat archived rows as immediately due. | `30` |
| `SWARM_RUNTIME_MODE` | Where **this app** is running (SPA runtime banner). `bare-metal` (dedicated harness, no container), `sandbox-home` (compose with `$HOME` / `SWARM_SANDBOX_ROOT` mapped), `sandbox-isolated` (compose without that tree). Missing / unrecognized → **unknown** (never fake a green sandbox). This is **not** the browser-control or computer-control provider ([ADR-007](../adr/007-local-computer-control.md)). Compose: `docker-compose.yml` defaults `sandbox-home`; `docker-compose.dev.yml` also defaults sandbox-home. | unset → unknown |
| `SWARM_CHROME_CDP` | Optional Chrome DevTools URL for Playwright **attach** (`Browser (this machine)`). Launch is used when unset. | unset |
| `XDG_DATA_HOME` | Base for state data (responses store). | `~/.local/share` |
| `SWARM_WORKSPACES_DIR` / `WORKSPACES_DIR` | Root for per-request `params.workdir` / `params.cwd` and `os-cli moa --workdir` / `--cwd`. Relative paths resolve here; absolute paths outside this root are rejected unless unrestricted (below). | `$XDG_DATA_HOME/…/swarm/workspaces` (via `SWARM_USER_DATA_DIR` / platformdirs) |
| `ALLOW_UNRESTRICTED_WORKDIR` | When `true`/`1`/`yes`, allow absolute workdirs outside `SWARM_WORKSPACES_DIR` (local CLI power users writing under `/tmp/…` or a repo checkout). Keep **off** for API servers. | `false` |
| `SWARM_SOFTWARE_DEV_WORKDIR` | Default **local** workdir for `software_dev` file tools when `params.workdir` / `cwd` is unset. This is the **API-host filesystem** — a path that only exists on another host is invisible. | `$PWD/.software_dev_ws` |
| `SWARM_SOFTWARE_DEV_REMOTE_WORKDIR` | Optional SSH remote tree (`user@host:path` or `ssh://user@host/path`). Same as `params.remote_workdir`. | unset (local FS) |
| `SWARM_SOFTWARE_DEV_SSH_HOST` / `_SSH_USER` / `_SSH_PORT` | SSH target when the remote path is bare (or to override a URL). Refuses to guess a host. | unset |
| `SWARM_SOFTWARE_DEV_SSH_IDENTITY` | Value is a key **file path** (not key material). `params.ssh_identity_env` names this variable. Never paste a private key. | unset |
| `SWARM_BLUEPRINT_PATHS` | Extra blueprint roots scanned **in addition** to the bundled set (os.pathsep-separated). The user data blueprints dir is included **only when** `SWARM_ALLOW_USER_BLUEPRINT_DISCOVERY=true` (default off). Bundled blueprints win on name collision. | unset |

### Server, security & auth

| Variable | Purpose | Default |
|---|---|---|
| `DJANGO_SECRET_KEY` | Django secret. **Required in production** (server refuses to start without it). | dev only: fixed insecure fallback |
| `DJANGO_DEBUG` | Debug mode (verbose errors, DEBUG logging, relaxed auth). Keep **off** in prod. | `false` |
| `DJANGO_ALLOWED_HOSTS` | Comma-separated allowed hosts (whitespace-trimmed, empties dropped). **Required in production.** In debug, `*` is prepended so the configured Host and websocket Origin work. | dev: `${DJANGO_ALLOWED_HOSTS}` (debug also prepends `*`) |
| `SWARM_ALLOW_ANONYMOUS` | Auth-free preview user. Unset: auto-on for DEBUG + LAN/loopback (HTTP session + websocket). `1` force on (any IP); `0` force off. Never implicit in pytest or production. | unset (debug LAN) |
| `DJANGO_CSRF_TRUSTED_ORIGINS` | Comma-separated trusted origins for CSRF on mutating routes (whitespace-trimmed, empties dropped). Must include scheme, host, and port. Add each UI origin when it is not the debug default. | `${DJANGO_CSRF_TRUSTED_ORIGINS}` |
| `API_AUTH_TOKEN` | Bearer token OpenAI clients present to the API. Primary when set. **Required in production** (`DEBUG=False`) unless `SWARM_ALLOW_NO_AUTH=true` — server refuses to start without any token. | none |
| `SWARM_API_KEY` | Legacy alias for `API_AUTH_TOKEN` (used if the latter is unset). | none |
| `API_AUTH_TOKENS` / `SWARM_API_KEYS` | Optional comma-separated list of additional (or sole) accepted Bearer secrets. Merged with the single-token vars; each key maps to a distinct ownership principal (`token:<sha256-prefix>`). When API auth is on, Session Explorer also shows those token-owned sessions to a logged-in Django operator (REST IDOR stays same-principal). | none |
| `ENABLE_API_AUTH` | **Django setting** (not an env toggle): auto-on when any API auth token is set at startup. Require auth on `/v1/*` (including `/v1/models` and `/v1/blueprints`). Also enables the Session Explorer operator bridge for token-owned rows. | on iff token(s) set |
| `SWARM_SECURE_COOKIES` | When `DEBUG=False`, force `SESSION_COOKIE_SECURE` / `CSRF_COOKIE_SECURE`. Default **on** in production; set `false` for HTTP-only staging. (No effect when `DEBUG=True` — cookies stay non-Secure for local HTTP.) | prod: true |
| `DJANGO_X_FRAME_OPTIONS` | Env override for `X_FRAME_OPTIONS`, read **only** when `DEBUG=False`. `XFrameOptionsMiddleware` is always installed; Django’s default is already `DENY` in debug and prod. | `DENY` |
| `SWARM_CSP` | When `DEBUG=False`, enable `Content-Security-Policy` via `ContentSecurityPolicyMiddleware` (`script-src 'self'`; `style-src 'self'` — operator CSS in `static/css/operator.css`, no `'unsafe-inline'`; vendored Bootstrap/Prism/FA; no CDN). Set `false` to omit the header. | prod: on |
| `SWARM_ALLOW_NO_AUTH` | Allow booting in production **without** a token (warns) — for when an external OAuth proxy / API gateway already gates access. | `false` |
| `ALLOW_TESTUSER_AUTOLOGIN` | Dev-only auto-login (debug only, random password). | `false` |
| `HOST` / `PORT` | Bind address and port for the server. | `${HOST}` / `${PORT}` |
| `SWARM_UVICORN_WORKERS` | uvicorn worker count. Prefer **1** — inflight limits are process-local; cancel is filesystem-shared when workers share `SWARM_RESPONSES_DIR`. | `1` |
| `SWARM_ENFORCE_SINGLE_WORKER` | When true (default), refuse `SWARM_UVICORN_WORKERS` &gt; 1 at app startup. | `true` |
| `SWARM_ALLOW_USER_BLUEPRINT_DISCOVERY` | When true, scan user blueprint dirs (exec_module). Default off so creator saves are write-only. | `false` |
| `SWARM_USER_BLUEPRINT_SANDBOX` | AST safety gate before `exec_module` for user/community blueprint roots (and creator save validation). Set `false` only to opt out. | `true` |

### Database (REQ-123 / #508)

Durable default is **local Postgres in docker compose**. Cloud operators
point at any Postgres with `DATABASE_URL`. **Neon is test/CI/experiments
only** (free-tier always-on ~day 17). Short guide:
[docs/DATABASE.md](../DATABASE.md).

| Variable | Purpose | Default |
|---|---|---|
| `DATABASE_URL` | Wins. Postgres DSN (`postgres://` or `postgresql://`). Compose sets `${DATABASE_URL}` for its database service. Do not copy that value into docs or issues. | compose: `${DATABASE_URL}`; else unset → SQLite |
| `POSTGRES_HOST` / `POSTGRES_PORT` / `POSTGRES_DB` / `POSTGRES_USER` / `POSTGRES_PASSWORD` | Discrete knobs when `DATABASE_URL` is empty. | compose: `${POSTGRES_HOST}` / `${POSTGRES_PORT}` / `${POSTGRES_DB}` / `${POSTGRES_USER}` / `${POSTGRES_PASSWORD}` |
| `DJANGO_DATABASE` | If `postgres` / `postgresql` without URL/host, startup **fails fast** (exit 78). `sqlite` is documentary. | unset |
| `DJANGO_DB_NAME` / `SQLITE_DB_PATH` | SQLite file when Postgres is not configured (desktop, tiny native demos). | `<user data dir>/db.sqlite3` via `get_user_data_dir_for_swarm()` (never `/tmp`). Pytest uses an isolated temp file. |
| `SWARM_SKIP_DB_HEALTH` | Skip the startup Postgres connect check. Emergency only. | unset (check on) |

Unreachable Postgres or a Neon quota/compute error **exits 78** with a
clear, redacted message — see
docs/RUNBOOK_NEON_QUOTA_CRASH_LOOP.md.

### Feature flags

| Variable | Purpose | Default |
|---|---|---|
| `ENABLE_WEBUI` | Serve the web UI (`/` prefers SPA when built; canonical operator UI is Django trailing-slash pages — bare `/teams`→`/teams/launch/`, `/blueprints`→`/blueprint-library/`, etc.). Teams admin / blueprint library / sessions / settings need a login session; login POST is CSRF-protected. | on |
| `SWARM_RUNTIME` | REQ-45 isolation mode announced to the app: `bare-metal` (no container), `sandbox-home` (compose with `$HOME` / `SWARM_SANDBOX_ROOT` mapped), `sandbox-isolated` (compose, no home map). Base `docker-compose.yml` defaults to `sandbox-home`. Missing = unknown, not a fake green. | compose: `sandbox-home`; else unset |
| `ENABLE_ADMIN` | Mount the Django admin. | off |
| `ENABLE_GITHUB_MARKETPLACE` | GitHub-topics blueprint discovery (`/marketplace/github/…`). Upstream GitHub failures return **429/502**, not an empty 200. Client `org`/`topic` must match `GITHUB_MARKETPLACE_ORG_ALLOWLIST` / `GITHUB_MARKETPLACE_TOPICS` when those lists are non-empty (else **400**); empty org allowlist means unscoped open search. | off |
| `ENABLE_MCP_SERVER` | Aspirational MCP-server mode — warns loudly; see [docs/mcp_server_mode.md](../mcp_server_mode.md). | off |
| `SWARM_ADB_SERIAL` | Device the bundled adb MCP server binds bare calls to. Never guessed; see [docs/adb_device_mcp.md](../adb_device_mcp.md). | unset |
| `SWARM_ADB_BIN` | `adb` binary for that server, when it is not on `PATH`. | `adb` |
| `SWARM_ADB_ALLOW_MUTATE` | Adds `app_install` / `app_uninstall` / `device_reboot` to the adb MCP server. Fail-closed; does not widen `shell`. | off |

### Behavior & diagnostics

| Variable | Purpose | Default |
|---|---|---|
| `SWARM_TEST_MODE` | Deterministic, network-free blueprint output (testing). | off |
| `DJANGO_LOG_LEVEL` / `LOGLEVEL` | Log verbosity. | `INFO` |
| `STATEFUL_CHAT_ID_PATH` | `\|\|`-separated JMESPath expressions used to extract the chat/session id from an incoming request payload (first non-empty match wins). | `metadata.channelInfo.channelId`, `metadata.userInfo.userId`, … |
| `SWARM_TRUNCATION_MODE` | Context truncation strategy when trimming message history to fit the token budget: `pairs` (sophisticated — keeps assistant/tool call pairs intact) or `simple` (most-recent only). Unknown values fall back to `simple`. | `pairs` |
| `SWARM_TRUEFORGE_TIMEOUT` | TrueForge send/poll budget in seconds. Values **above** 180 raise the cap. A positive value **at or below** 180 is raised to 180: a one-token session resume measured 46–59s ([#1307](https://github.com/matthewhand/open-swarm-private/issues/1307)), so a 90s cap leaves too little slack. An explicit per-call timeout (and `remotes.<id>.timeout` when this var is unset) is not floored. Health and list probes stay on the short operate timeout. | unset → 180s |
| `SWARM_REQUEST_LOG` | One structured `[REQUEST]` line per HTTP request (method, normalised path, status, client, user, bytes, duration) in the journal. Set to `off`/`0`/`false` to silence it; the `[RATE_LIMIT_WINDOW]` / `[RATE_LIMIT_SUMMARY]` throttle lines are unaffected either way. | on |

### Speech (REQ-77)

Composer microphone and assistant read-aloud default to the **OS/browser**
implementation (`SpeechRecognition` / `speechSynthesis`). Settings → Speech
can opt each of STT and TTS into a custom OpenAI-compatible endpoint
(`/v1/audio/transcriptions`, `/v1/audio/speech`). Fields: base URL, model id,
**api-key env name only**. Empty custom URL never guesses a host. Persist stores
`${STT_API_KEY}` / `${TTS_API_KEY}` placeholders — never a live token.

| Variable | Purpose | Default |
|---|---|---|
| `STT_API_KEY` | Value for the custom transcription env name (if you opt in). | unset |
| `TTS_API_KEY` | Value for the custom speech env name (if you opt in). | unset |
| `SPEECH_STT_BASE_URL` / `SPEECH_TTS_BASE_URL` | Optional env override for a custom audio base URL. Empty = no host. | unset |
| `SPEECH_STT_SOURCE` / `SPEECH_TTS_SOURCE` | `system` (default) or `custom`. Custom is unused until a base URL is set. | `system` |
| `TTS_ENDPOINT_PRIMARY` | Read-aloud endpoint tried first. May be off-host. | unset |
| `TTS_ENDPOINT_FALLBACK` | Read-aloud endpoint used only when the primary does not answer at selection time. | unset |
| `TTS_MODEL` | Model slug passed to whichever read-aloud endpoint is chosen. | unset |
| `TTS_PROBE_TIMEOUT_S` | Seconds for the selection-time reachability check. Clamped short on purpose. | `2` |
| `TTS_SYNTH_TIMEOUT_S` | Seconds for one synthesis request. Independent of the probe. | `30` |

Read-aloud resolution is an **ordered, closed list**: the primary, then the
fallback, then nothing. Reachability is probed per request, not at config time.
When no configured endpoint answers, the request fails — it does not fall back
to the browser/OS voice or to any provider not named above, because a silent
switch to a cloud voice would reverse the reason the endpoints were configured.
Per agent, `tts_endpoint_primary` / `tts_endpoint_fallback` in
`agent_settings.json` override the global pair when the agent's speech mode is
`endpoint`.

**Pointing at a self-hosted worker.** Any OpenAI-compatible worker will do — the
Breeze-TTS worker has been run against this path end to end. Name its base URL
explicitly after reading it off the worker, rather than discovering it by
scanning ports:

```bash
docker inspect <container> --format '{{.HostConfig.NetworkMode}} {{json .Config.Cmd}}'
docker logs <container> | grep -i 'uvicorn running on'
```

A worker on the host network (`NetworkMode=host`) publishes no port mapping, so
the listen address is only in the process itself — the worker's own port variable
(Breeze-TTS uses `8017`) or its startup log. Set that base in the gitignored
`.env`; this table and `.env.example` ship empty examples only and never a host.

Two things to expect from a worker rather than a cloud API:

- **The reachability probe may be answered with `405`.** The probe is a `GET` on
  the speech path and a worker routes `POST` there, so "method not allowed" is a
  healthy answer. It is treated as up. Reading it as down would declare a working
  local voice broken and hand the request to the fallback.
- **Refusals carry the diagnosis.** A worker refuses with an OpenAI-shaped
  `{"error": {"message", "type"}}` envelope — a model with no weights on disk
  answers `503` and says so. The message is surfaced rather than the raw
  envelope, and names which configured endpoint refused, so the two-endpoint case
  is diagnosable. A worker that answers the probe and *then* refuses is not
  re-probed against the other endpoint: refusing is not the same as being down.

`GET/PATCH /v1/speech/`, `POST /v1/speech/transcribe/`, `POST /v1/speech/speak/`.
Missing/DOWN is an honest info line, and the speech payload carries `problems`
so a refused or unreachable endpoint name is never reported as "nothing
configured". Tests stub system APIs and HTTP.

### Provider credentials & integrations

Model/provider keys and service endpoints — `OPENAI_API_KEY`, `OPENAI_BASE_URL`,
`OPENAI_COMPAT_MODEL`, `OPENAI_COMPAT_API_BASE`, `OPENAI_COMPAT_API_KEY`,
`ANTHROPIC_API_KEY`, `GEMINI_API_KEY` / `GOOGLE_API_KEY`, `OPENROUTER_API_KEY`,
`LITELLM_*`, `OLLAMA_BASE_URL`, plus MCP/tool keys (`BRAVE_API_KEY`,
`GITHUB_TOKEN`, `QDRANT_*`, …) — are listed with inline guidance in
[`.env.example`](../../.env.example). Reference them in `swarm_config.json` via
`${VAR}`.

> **Note for CLI agents:** wrapped CLIs (`claude`, `gemini`, `grok`, …) carry
> **their own** authentication — Operating Swarm never reads or stores it. These
> provider keys are only for `llm` profiles and MCP tool servers.

---

## 10. Herdr members (REQ-21)

Persisted Herdr connections (`kind=herdr`) live in the Django database
(Compose Postgres, or SQLite when `DATABASE_URL` is unset). Do **not**
point this feature at Neon. Empty `remote` means
this host — `herdr` with no `--remote` (unix sockets under `~/.config/herdr/`).
When `remote` is set, every call is `herdr --remote <value> …`.

CRUD: `/v1/herdr-agents/`. Discover live panes: `/v1/herdr-agents/discover/`
(`herdr agent list` + `herdr workspace list`). Operator UI: `/settings/` and
`/teams/#herdr-members`. Wrapper: `swarm.herdr.HerdrClient`. Full notes:
[docs/HERDR.md](../HERDR.md) (not Hermes/OMB/Rakazo; cloud CI must mock `herdr`).

**REQ-64 remotes kind + REQ-100 SSH shape:** add `herdr` in Settings. This is
**not** an HTTP remote like OpenMousBot / Hermes / Rakazo.

* Local: `os-cli remotes set herdr --herdr-mode local` (a loopback URL only
  when you choose that). Operating Swarm talks to Herdr on this host; no SSH.
* Remote: `os-cli remotes set herdr --herdr-mode ssh --ssh-host <host>
  --ssh-user <user> --ssh-identity-env HERDR_SSH_IDENTITY`. Health / list /
  send / interrogate go over SSH to that Herdr host, then to Herdr’s CLIs.
  Identity is an env-var *name* (path), never a private key.

Missing SSH config is a clear error — not a silent other-host. Tests stub SSH
(and leftover loopback HTTP). No tokens or guessed hosts in the repo.

---

For more, see the main [README.md](../../README.md) or run `os-cli --help`.
