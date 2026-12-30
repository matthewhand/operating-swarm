# Developer guide

Current guide for people changing Operating Swarm. Reconciled on 2026-10-03
from root `DEVELOPMENT.md`, `docs/DEVELOPER.md`, and `docs/DEVELOPER_GUIDE.md`.
Those paths are relocation pages. This file is the one to update.

Product pitch stays in [README.md](../../README.md) and [VISION.md](../VISION.md).
Commands for operators: [user guide](../guides/user-guide.md).
Config keys and environment variables: [configuration reference](../reference/configuration.md).
Vocabulary: [glossary](../GLOSSARY.md).
Blueprint hook contract: [Blueprint SDK](../sdk/BLUEPRINT_SDK.md).
Required gates: [Contributing guide](../../CONTRIBUTING.md).

No secrets. No deployment inventory. Do not add bind addresses, hostnames, or
vendor model ids here.

---

## Why openai-agents (and four kind bases)

openai-agents lets us **define any workflow** with handoff / as-tool edges.
LLM-only freestyle cannot reliably enforce topology.

- **Forced sequence** — BA → Engineer → Tester because each agent has
  **only one handoff** to the next. BA cannot skip to Tester.
- **Circular / punt-back** — the last Skeptic can hand off back to Engineer.

**Limit:** that graph runs **inside `ApiKindBase` seats**. We cannot inject
openai-agents into **CLI** or **Remote** harnesses — those stay native.
**API** (true inference, or a recipe that still classifies as `api`) is where
chat-completions and the graph live. **Team** is the fourth kind base
(`TeamKindBase`, `kind=team`): roster coordination, not a Blueprint subtype
and not a fifth label beside the hierarchy.

```mermaid
flowchart LR
  BA[BA] --> Eng[Engineer]
  Eng --> Test[Tester]
```

```mermaid
flowchart LR
  BA[BA] --> Eng[Engineer]
  Eng --> Test[Tester]
  Test --> Sk[Skeptic]
  Sk --> Eng
```

```mermaid
flowchart TB
  User[User task] --> OS[Operating Swarm]
  OS --> CLI[CLI]
  OS --> API[API]
  OS --> Remote[Remote]
  OS --> Team[Team]
  API --> Graph[openai-agents graph]
  CLI --> NativeCLI[native CLI session]
  Remote --> NativeRemote[native remote harness]
```

The TUI rail still groups seats under the labels CLI / API / Blueprint / Remote
and files `team` under Blueprint (`src/swarm/tui/client.py`). Those labels are
not extra classes.

Worked configs, Mode A/B demo names, and tests that lock the edges:
internal reference omitted from source export
(REQ-156 / [#564](https://github.com/matthewhand/open-swarm/issues/564)).
Showoff naming: internal reference omitted from source export.
Diagram gallery: [docs/diagrams/](../diagrams/README.md).

## Kind bases vs grouping names

Support and new recipes should subclass `ApiKindBase`, `CliKindBase`,
`RemoteKindBase`, or `TeamKindBase` from `src/swarm/core/kind_bases.py`.
`base_class_for_kind` maps `api`, `cli`, `remote`, and `team` onto those
classes. Unknown kinds fall back to `BlueprintBase`, the low-level parent.
Do not invent another harness beside those four.

[ADR-005](../adr/005-kind-bases.md) (REQ-159 / [#570](https://github.com/matthewhand/open-swarm/issues/570))
records the kind-base templates. Its title still says three bases;
`TeamKindBase` is the fourth class in the file.
[ADR-006](../adr/006-api-vs-blueprint-kinds.md) discusses splitting a true
inference seat from programmatic recipes and a target name `BlueprintKindBase`.
That ADR does not replace the four classes. Do not rename runtime kinds to
match older prose. Until that split lands, classifiers may still say `api`
for recipes.

Grouping behaviour is a different taxonomy, declared once in
`src/swarm/core/grouping.py`: `section`, `concurrent_group`,
`sequential_group`, and `nested_group`, plus the surfaces that are not
groupings (`remote_host`, `profile_alias`, `member_palette`,
`delegated_task`, `delegation_brief`, `cross_group_consult`). A group chat
is a concurrent roster, not a third rig family. Names and the relation each
name takes over are in that module and in the [glossary](../GLOSSARY.md).
Do not spend a name the taxonomy already owns.

---

## Package layout

```
.
├── src/swarm/                 # Django app + framework core
│   ├── core/                  # CLI, API launcher, discovery, kind bases, grouping
│   ├── views/                 # /v1/* and operator pages
│   └── blueprints/            # Bundled Blueprint recipes
├── webui/frontend/            # React SPA (rail + chat). dist/ is gitignored
├── tests/                     # pytest (keyless via SWARM_TEST_MODE)
├── docs/                      # This tree: guides, ADRs, SDK, evidence
├── docker-compose.yml         # API + baked SPA + local Postgres
└── pyproject.toml             # Package metadata (distribution name os-core)
```

There is no root `setup.py`. Blueprint discovery lives in
`swarm.core.blueprint_discovery`. The old `swarm.extensions.blueprint` import
path was removed. `manage.py` stays at the repository root.
XDG config and environment variables:
[configuration reference](../reference/configuration.md).

---

## Dev setup, tests, CI

Use **this worktree's own** environment. From the checkout:

```bash
uv sync --all-extras
```

Do not reuse another worktree's `.venv`. Its editable install imports a
different tree.

- Python **>= 3.12** (`requires-python` in `pyproject.toml`).
- Node **>= 24** when you build or test the frontend (`engines` in
  `webui/frontend/package.json`).

The required gates are the five in [Contributing guide](../../CONTRIBUTING.md). Run them
in this worktree. A subset is not a substitute. This guide does not cite a
pass count, and a workflow file is not evidence that a job ran.

```bash
uv run --no-sync pytest          # whole tree, no -x, no subset
cd webui/frontend
npm test                          # whole vitest suite
npm run type-check                # tsc --noEmit
npm run build                     # vite build + bundle budget
npm run measure:ci                # after build, only for rail/composer/chat chrome/CSS
```

`npm run measure:ci` is run by hand. AGENTS.md records that the Actions
workflow which contains it is dark. Do not treat a dark job as executed.

Tests run keyless via `SWARM_TEST_MODE`. A collection `ImportError` is a
failure. Contributor checklist: [CONTRIBUTING.md](../../CONTRIBUTING.md).
Conventional commits: `feat(webui):`, `docs:`, `test:`, …

Older notes that pinned Python 3.10–3.11, Node 22, `uv run pytest <path>` as
the gate, or a disabled `golden-journey` job are withdrawn. Read the workflow
file and AGENTS.md before repeating them.

---

## Tech stack

Checked against `pyproject.toml` and `webui/frontend/package.json`.

| Component | Role | Where |
|---|---|---|
| Python >= 3.12 | Framework, blueprints, CLI, API | `src/swarm/`, `pyproject.toml` |
| Django >= 4.2, < 6 and DRF | `/v1/*`, operator templates, auth, ORM | `src/swarm/settings.py`, `src/swarm/views/` |
| Django Channels | Websocket chat over ASGI | `src/swarm/asgi.py`, `src/swarm/consumers.py` |
| TypeScript, React 18, React Router 7 | SPA | `webui/frontend/` |
| Vite 8, Tailwind CSS 4, DaisyUI 5 | SPA build and styling | `webui/frontend/package.json` |
| TanStack Query 5 | SPA server state | `webui/frontend/src/` |
| openai-agents | Handoff / as-tool graphs on `ApiKindBase` | blueprint implementations |
| Typer | `oswarm` (preferred), `os-cli` / `os` (legacy) | `src/swarm/core/swarm_cli.py` |
| uv | Environment for this checkout | `uv.lock` |
| pytest | Whole-tree gate in AGENTS.md | `tests/` |

---

## Core architecture

`oswarm`, `os-cli` and `os` are one Typer app (`swarm.core.swarm_cli:app`). `os-api`
is `swarm.core.swarm_api:main`. There is no `swarm-cli` or `swarm-api`
script.

- **Kind bases** and **grouping names** are above. Do not collapse them.
- **Blueprints** are `BlueprintBase` recipes, normally via a kind base:
  agents, tools, MCP requirements, coordination. They are CLI/API only.
  They do not ship a webpage.
- **Configuration** is `swarm_config.json` plus environment variables for
  secrets. Template: `swarm_config.example.json`. A checkout-local
  `swarm_config.json` is gitignored.
- **`os-api`** exposes an OpenAI-compatible HTTP API (`/v1/models`,
  `/v1/chat/completions`, `/v1/responses`). Authentication is static API
  tokens. See [AUTH.md](../AUTH.md).

---

## Blueprint development

- **Inheritance:** subclass the kind base from `swarm.core.kind_bases`.
  Do not import `swarm.extensions.blueprint` (removed).
- **Metadata:** a `metadata` mapping with at least `title` and `description`.
  That mapping is the source for splash, catalog, and docs.
  CLI entry points may show a splash. API responses must not emit splash or
  ANSI. See [BLUEPRINT_SPLASH.md](../BLUEPRINT_SPLASH.md).
- **Run:** implement `run` (often async) with the openai-agents SDK when the
  seat is an API-kind graph.
- **Config:** `self.config`, `self.get_llm_profile("profile_name")`. A named
  miss warns and returns an empty mapping for the optional lookup. See the
  configuration reference.
- **MCP:** declare requirements in metadata. Running servers are
  `self.mcp_servers["server_name"]` when the blueprint starts them.
- **CLI flags:** `os-cli launch` forwards `--message` and the hook flags.
  Blueprint-specific arguments belong on the blueprint executable or its
  module entry point.
- **Wizard:** `os-cli wizard` writes an `ApiKindBase` file
  (`base_class_for_kind("api")`). It does not create a `TeamKindBase` seat
  or a `/v1/teams` profile alias.

Authoring detail: [technical blueprint guide](../technical/blueprint_guide.md)
and the [SDK](../sdk/BLUEPRINT_SDK.md).

Never hardcode secrets. Name environment variables and document them in the
configuration reference.

### MCP servers

Defined under `mcpServers` in `swarm_config.json` (`command`, `args`, `env`,
`cwd`, or a URL field). `BlueprintBase` starts and stops required MCP
subprocesses for a CLI or direct run. A long-lived API process may not use
that same lifecycle. Agents call tools through openai-agents.

---

## Command-line interface and HTTP API

Entry points in `[project.scripts]`:

| Script | Object |
|---|---|
| `oswarm` | `swarm.core.swarm_cli:app` (preferred) |
| `os-cli` | the same app (legacy compatibility) |
| `os` | the same app |
| `os-api` | `swarm.core.swarm_api:main` |

Install from this checkout with `uv sync --all-extras`. The published
distribution name is `os-core`. Legacy `open-swarm` on PyPI is a deprecation
alias.

Commands implemented on the Typer app include `list`, `compile` (`install`
and `install-executable` are aliases), `launch`, `add`, `delete`
(`uninstall` aliases `delete --binary`), `session`, `config`, `wizard`,
`moa`, `moa-init`, `cli-agents` (`agents` aliases it), `list-models`,
`skills`, `remotes`, `teamai-import`, `tui`, and `chat` (same handler as
`tui`). Authoritative usage is `oswarm --help`. Task-oriented examples are
the [user guide](../guides/user-guide.md).

`os-api` is the Django ASGI application. Prefer the deployment docs for
how to run it: [DEPLOYMENT.md](../DEPLOYMENT.md). Core views include
`ChatCompletionsView` (`/v1/chat/completions`) and the responses view
described below. Blueprint discovery for the API uses
`settings.BLUEPRINT_DIRECTORY`, which is not the CLI's XDG directory.
Production refuses to start without `API_AUTH_TOKEN` (or the legacy
`SWARM_API_KEY`) unless `SWARM_ALLOW_NO_AUTH=true`.

### Directory structure (XDG)

`platformdirs` paths, Linux defaults:

- Config: `~/.config/swarm/swarm_config.json` (override `SWARM_CONFIG_PATH`)
- User blueprint sources: `~/.local/share/swarm/blueprints/`
- Compiled executables: `~/.local/share/swarm/bin/` (put it on `PATH`)
- PyInstaller cache: `~/.cache/swarm/`
- Chat store: under the user data dir, `chats/active/<user_key>/<agent_id>.json`
  plus `trash/`. Override with `SWARM_CHAT_DIR`. `os-cli session list` reads
  `cli_sessions` on those records.

There is no `~/.cache/swarm/sessions`. A CLI's own session store is read by
`swarm.core.cli_session_stores` and `swarm.core.cli_session_select`.

---

## Gateway vs workers

The API process is the gateway: `swarm.core.swarm_api` starts uvicorn on
`swarm.asgi:application`. Default is one uvicorn worker
(`SWARM_UVICORN_WORKERS=1`; `swarm.core.concurrency.resolved_uvicorn_workers`
refuses more unless `SWARM_ENFORCE_SINGLE_WORKER` is false). Inflight slots
for async work are process-local (`SWARM_MAX_INFLIGHT`). Long `/v1/responses`
jobs run in a daemon thread (`_spawn_worker` in `swarm.views.responses_views`),
not extra uvicorn workers. The blueprint then calls host CLI adapters or
REST/LLM profiles.

```mermaid
flowchart TB
  subgraph clients [Clients]
    C[Client]
  end
  subgraph gateway [API gateway]
    CH[Chat view]
    RV[Responses view]
    ST[File store]
  end
  subgraph workers [Workers]
    DW[Daemon worker]
    BP[Blueprint run]
    CLI[CLI adapters]
    LLM[REST LLM]
  end
  C --> CH
  C --> RV
  RV --> ST
  RV --> DW
  CH --> BP
  DW --> BP
  BP --> CLI
  BP --> LLM
```

---

## Request sequence

`POST /v1/responses` (`ResponsesView.post` in `swarm.views.responses_views`):
authenticate, resolve the blueprint from `model`, persist a queued record
(`swarm.core.responses_store`), spawn the daemon worker, then return 200 if
the wait window hits completion or 202 to poll. `GET /v1/responses/{id}`
reads the store. Chat `background:true` reuses the same worker
(`ChatCompletionsView._handle_background_chat`).

```mermaid
sequenceDiagram
    participant Client
    participant Gateway
    participant FileStore
    participant Worker
    participant Blueprint

    Client->>Gateway: POST /v1/responses
    Gateway->>Gateway: auth and load blueprint
    Gateway->>FileStore: save queued record
    Gateway->>Worker: spawn daemon thread
    alt wait is zero
        Gateway-->>Client: 202 queued handle
    else wait window
        Gateway-->>Client: 200 done or 202 poll
    end
    Worker->>FileStore: set in_progress
    Worker->>Blueprint: run messages
    Blueprint-->>Worker: output
    Worker->>FileStore: completed or failed
    Client->>Gateway: GET /v1/responses/id
    Gateway->>FileStore: load record
    FileStore-->>Gateway: status and output
    Gateway-->>Client: JSON body
```

Async response notes: [ASYNC_RESPONSES.md](../ASYNC_RESPONSES.md).

### Blueprint initialization (CLI or direct run)

```mermaid
sequenceDiagram
    participant User
    participant swarm_cli
    participant BlueprintBase
    participant ConfigLoader
    participant MCPSessionManager

    User->>swarm_cli: os-cli launch name --message "..."
    swarm_cli->>BlueprintBase: Instantiate
    BlueprintBase->>ConfigLoader: Load swarm_config.json
    ConfigLoader-->>BlueprintBase: LLM and MCP definitions
    alt Blueprint requires MCP servers
        BlueprintBase->>MCPSessionManager: Start configured subprocesses
        MCPSessionManager-->>BlueprintBase: Running servers
    end
    BlueprintBase->>BlueprintBase: run
    BlueprintBase-->>User: results
    BlueprintBase->>MCPSessionManager: Stop subprocesses
```

### Chat completions

```mermaid
sequenceDiagram
    actor Client as HTTPClient
    participant APIServer as Django
    participant ChatCompletionsView
    participant BlueprintInstance
    participant Runner as openai-agents

    Client->>APIServer: POST /v1/chat/completions
    APIServer->>ChatCompletionsView: dispatch
    ChatCompletionsView->>BlueprintInstance: run(messages)
    BlueprintInstance->>Runner: agent logic
    alt streaming
        ChatCompletionsView-->>Client: SSE
    else buffered
        ChatCompletionsView-->>Client: JSON
    end
```

### Handoff to a remote harness

Interactive copy of this flow:
handoff sequence diagram.

```mermaid
sequenceDiagram
    autonumber
    actor User as Client
    participant Router as API gateway
    participant Specialist as Blueprint
    participant Remote as Remote harness

    User->>Router: POST /v1/chat/completions
    Router->>Specialist: handoff
    Specialist->>Remote: agent as tool
    Remote-->>Specialist: result
    Specialist-->>Router: response
    Router-->>User: SSE or JSON
```

---

## Frontend rebuild

`webui/frontend/dist/` is gitignored. After pulling SPA changes:

```bash
make frontend
# or: ./scripts/build_frontend.sh
```

Node >= 24. Tests that capture `/` and `/chat` need a built `dist/`.

### SPA preview

`./scripts/start_spa_preview.sh` serves the built SPA for visual QA.
`SPA_PREVIEW_HOST` and `SPA_PREVIEW_PORT` select the bind. Do not record a
deployment's address in this guide. Build the frontend first.

---

## Dated history (git evidence)

Real dates only (git), carried forward from `docs/DEVELOPER.md`. The
changelog `0.1.0` row dated 2024-01-01 is not a tag and is omitted. The
README keeps one-liners; this table is the evidence. It is history, not a
status board and not a pass count.

```mermaid
gantt
    title Operating Swarm git history
    dateFormat YYYY-MM-DD
    axisFormat %Y-%m
    section Start
    Initial commit           :milestone, 2024-12-21, 0d
    Django REST API          :2024-12-26, 2025-01-04
    section Releases
    Tag 0.0.1                :milestone, 2026-02-20, 0d
    React Web UI             :milestone, 2026-04-04, 0d
    v0.3 MoA                 :2026-06-11, 2026-06-12
    v0.4 CLI fusion          :2026-06-16, 2026-06-17
    v0.5 responses           :2026-06-18, 2026-06-19
    section Later
    Worker gates             :milestone, 2026-07-22, 0d
    ADR-001 Django UI        :2026-08-18, 2026-08-24
```

| Date | What | Evidence |
|---|---|---|
| 2024-12-21 | Initial commit | git root commit |
| 2024-12-26 | Django REST API | commit `c3a092c4` |
| 2026-02-20 | Tag 0.0.1 | git tag (no GitHub Release, no PyPI `0.0.1`) |
| 2026-04-04 | React Web UI | commit `9077902b` |
| 2026-06-11 | v0.3.0 MoA | tag `v0.3.0` |
| 2026-06-16 | CLI fusion | commit `976cbd49` |
| 2026-06-18 | `/v1/responses` | commit `50492380` |
| 2026-06-19 | v0.5.4 | tag `v0.5.4` — last published PyPI / GitHub Release recorded in the previous developer notes |
| 2026-07-22 | Worker gates | commit `ff014180` — `main` only, as recorded then |
| 2026-08-18 | ADR-001 | commit `3d870d62` — `main` only, as recorded then |
| 2026-09 | Four-kind lock + WebUI-first README | [ADR-006](../adr/006-api-vs-blueprint-kinds.md), [#785](https://github.com/matthewhand/open-swarm/pull/785) / [#791](https://github.com/matthewhand/open-swarm/issues/791) |

The 2026-09 row describes the README lock of that date (CLI / API / Blueprint / Remote).
The class hierarchy in `kind_bases.py` today is `api`, `cli`, `remote`, and `team`.

Superseded plans and point-in-time audits live under internal reference omitted from source export.
They are evidence, not setup instructions.
