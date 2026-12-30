# Blueprints Overview

Discoverable `BlueprintBase` packages under this tree (OpenAI-compatible `model`
ids). Blueprints are **CLI/API only** — they do not ship a webpage; the
Grok-like WebUI is product chrome. Vocabulary:
[docs/GLOSSARY.md](../../../docs/GLOSSARY.md) (Blueprint vs `/v1/teams`
**LLM-profile alias**). Status evidence:
[FEATURE_STATUS.md](../../../FEATURE_STATUS.md) §9.

Shared helpers live in `common/` (not a blueprint). Empty husk directories without
`blueprint_*.py` were deleted — do not restore.

## Class Taxonomy Hierarchy (#2405 / ADR-005)

All blueprints subclass `BlueprintBase` (direct or via first-class harness bases):

```
BlueprintBase (swarm.core.blueprint_base)
├── CliBlueprint / CliKindBase       (kind: "cli")    — Native CLI execution & sessions
├── AcpBlueprint                     (kind: "acp")    — Agent Client Protocol (JSON-RPC 2.0)
├── RemoteBlueprint / RemoteKindBase (kind: "remote") — Gateway to remote agents/protocols
├── ApiBlueprint / ApiKindBase       (kind: "api")    — Swarm-side direct API / openai-agents
└── TeamBlueprint / TeamKindBase     (kind: "team")   — Multi-agent team coordination
```

## Teaching examples (REQ-920 / #539)

`example_*` directories are the **SDK teaching bundle**: one minimal,
heavily-commented recipe per extension point. Read them before writing a
blueprint; the full interface reference is the Blueprint SDK docs
(REQ-921 / #540).

| Example | Base | Teaches |
|---|---|---|
| `example_api_minimal` | `ApiBlueprint` | smallest recipe that answers a turn; kind-base `run()` does the work |
| `example_cli_minimal` | `CliBlueprint` | the "which CLI, which model" binding; native sessions |
| `example_remote_minimal` | `RemoteBlueprint` | binding one registered harness; honest DOWN reporting |
| `example_cli_provider_agy` | `CliBlueprint` | provider-locked CLIs: documenting a backend exclusion (agy is Gemini-only, no orchestration) |
| `example_cli_provider_omp` | `CliBlueprint` | provider surface: sessions, status line, honest slash commands (opencode/qwen/pi follow the same pattern) |
| `example_team_orchestrator` | `TeamBlueprint` | coordinating sub-agents by **role**, not hard-coded ids |
| `example_advisor_tool` | `ApiBlueprint` | exposing a specialist as a tool via `as_tool()` (the advisor pattern) |

Every example: states its base, each hook it overrides **and why**, and
what it deliberately does not do. They load and are inspectable with zero
credentials; each docstring says what they need to actually run. Examples
never set `rail: true` — they appear in the catalog/library, not on the
rail.

## Two workflow families

See **[docs/SWARM_WORKFLOWS.md](../../../docs/SWARM_WORKFLOWS.md)**.

| Model | What it is | Write policy | Entry points |
|-------|------------|--------------|--------------|
| **A. Orchestrated consensus (MoA)** | Subagents opine; orchestrator decides | Subagents **read-only**; orchestrator acts | `moa/`, `moa_orchestrator/`, `hybrid_moa/`, `swarm-cli moa`, `swarm.core.moa` |
| **B. Persona / agent-as-tool swarm** | Coordinator switches specialists via `openai-agents` | Specialists **read/write** tools | Most other dirs below (codey, rue_code, geese, zeus, …) |

Legacy name **CLI Fusion** still appears as blueprint/alias ids (`cli_fusion`,
`cli_ensemble`, …); prefer **MoA** for read-only consensus ([GLOSSARY](../../../docs/GLOSSARY.md)).

## Discoverable packages (2026-08-18)

Canonical directory names (each has `blueprint_<name>.py`). Discovery also
registers aliases (e.g. `moa` ← `cli_fusion` / `ensemble`; `dynamic_team` ←
`dynamic-team`; `hybrid_moa` ← `moa_hybrid`).

### 1:1 Concrete Seat Harnesses (Issue #2405)

Direct subclasses of `CliBlueprint`, `RemoteBlueprint`, and `TeamBlueprint`:

| Blueprint | Base Class | Harness Target / Purpose |
|---|---|---|
| `agy` | `CliBlueprint` | Native Gemini CLI harness |
| `grok` | `CliBlueprint` | Native Grok CLI harness |
| `opencode` | `CliBlueprint` | Native OpenCode CLI harness |
| `codex` | `CliBlueprint` | Native Codex CLI harness |
| `hermes` | `RemoteBlueprint` | Remote Hermes harness |
| `openmousbot` | `RemoteBlueprint` | Remote OpenMousBot harness |
| `rakazo` | `RemoteBlueprint` | Remote Rakazo harness |
| `nested_swarm` | `RemoteBlueprint` | Remote Nested Swarm instance |
| `channel_team` | `TeamBlueprint` | Dynamic multi-agent collaboration room (runtime `add_member`/`remove_member`) |
| `roster_team` | `TeamBlueprint` | Polymorphic runner for stored team rosters (`team_rosters.json`) |

### MoA / hybrid / orchestration

| Dir | Notes |
|-----|--------|
| `moa` | Read-only mixture-of-agents; aliases include `cli_fusion`, `cli_ensemble`, `ensemble`, `fusion`, `mixture_of_agents` |
| `moa_orchestrator` | MoA then scripted team path; aliases `moa-orch`, `agents_moa` |
| `hybrid_moa` | Hybrid consensus; aliases `moa_hybrid`, `hybrid-consensus` |
| `hybrid_team` / `hybrid_swarm` | Hybrid team / swarm variants |
| `cli_agent` / `cli_map` / `cli_orchestrator` / `cli_pipeline` / `cli_planner` / `cli_recurse` / `cli_roundtable` | CLI-wrapping strategy family |
| `fs_introspect` | Filesystem introspection demo |

### Persona demos & utilities

| Dir | Notes |
|-----|--------|
| `support` | Onboarding (`role=support`); default Chat + top-of-sidebar |
| `gate` | Stub `role=gate` marker (approval classifier; `submit_gate_verdict`) |
| `skeptic` | Stub `role=skeptic` marker (retry check; `submit_skeptic_verdict`) |
| `chatbot` | Minimal single-agent chat |
| `suggestion` | Structured JSON suggestion (`suggestion` CLI) |
| `codey` | Coding workflow (`codey` CLI) |
| `software_dev` | CoS / engineer / skeptic team via openai-agents as-tool (REQ-36; Issue #348). |
| `sdlc_handoff` | Forced BA→Engineer→Tester handoff graph + circular skeptic variant (REQ-156; Issue #564). API only. |
| `rue_code` | Multi-agent code workflow |
| `jeeves` | MCP-aware butler demo |
| `geese` | Multi-agent writing/research |
| `zeus` | Large software-dev coordination (`zeus` CLI) |
| `stewie` | WordPress/MCP-oriented demo |
| `poets` | Poet swarm (`poets_cli.py`) |
| `chucks_angels` | Minimal experimental coordination |
| `dynamic_team` | Backing implementation for `/v1/teams` **LLM-profile aliases** (not a multi-agent builder) |

## Removed / do not expect on disk

Former stubs, dead husks, and culled toy blueprints:
- **Culled in #2405 (Blueprint Consolidation):** `persona_council`, `gawd` (superseded by `zeus`), `whiskeytango_foxtrot` (tools tested on `jeeves`), `cli_ensemble` (aliased to `moa`), `cli_fusion` (aliased to `moa`).
- **Earlier stubs removed:** EchoCraft, BurntNoodles, NebulaShellz, MissionImprobable, WhingeSurf, Gaggle, MonkaiMagic, Omniplex, Dilbot, UnapologeticPress, flock, digitalbutlers, messenger. Historical mentions elsewhere are archival only.

## Configuration & running

- Config: `swarm_config.json` (`llm` profiles, `mcpServers`, optional
  `blueprints` overrides) — [CONFIGURATION.md](../../../CONFIGURATION.md) /
  [docs/SWARM_CONFIG.md](../../../docs/SWARM_CONFIG.md).
- Dev run: `uv run python src/swarm/blueprints/<dir>/blueprint_<dir>.py --instruction "…"`
  (or `swarm-cli launch <id>` / OpenAI client `model: "<id>"`).
- Flags: `--debug`, `--quiet`, `--config-path`, `--profile`, `--markdown` /
  `--no-markdown`.
