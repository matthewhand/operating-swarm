# REQ-1081: Pi agent harness — evaluation & decision record

**Issue:** #1081 · **Status:** Recommended (conditional) · **Prototype:** `src/swarm/core/pi_rpc_driver.py` + `tests/core/test_pi_rpc_driver.py`

## What Pi is

[Earendil's Pi](https://github.com/earendil-works/pi) (MIT) is a modular
agent harness in three npm packages:

| Package | Role |
|---|---|
| `@earendil-works/pi-ai` | Unified multi-provider LLM API (OpenAI, Anthropic, Google, …) |
| `@earendil-works/pi-agent-core` | Agent runtime: tool calling, state management |
| `@earendil-works/pi-coding-agent` | Interactive CLI; **runs headless `--mode rpc`** — long-lived subprocess, JSONL on stdio |

RPC mode (verified against `packages/coding-agent/docs/rpc.md` on `main`,
2026-09-23): stdin JSONL commands (`prompt`, `abort`, `get_state`,
`set_model`, `compact`, …), stdout `response` records correlated by
optional `id`, and a session event stream (`message_update` →
`assistantMessageEvent.text_delta`, `agent_end`, `agent_settled`).
Success response ≠ completion: the run finishes at `agent_settled`.
Framing is strict LF; a `readline`-style splitter is a documented hazard
(`readline` also splits on U+2028/U+2029) — split on bytes.

## What Operating Swarm would gain

The issue's motivation holds up on inspection. `ApiKindBase` carries
bespoke provider plumbing (streaming chunking, tool stdout/stderr
formatting, token accounting) that Pi already solves for the *coding*
seat shape:

- 75+ providers via `pi-ai` with one config surface
- Tool-call mechanics + diff/patch execution proven in a terminal agent
- Steering, queueing, compaction, retry — all first-class protocol
  events, matching Swarm's queued-send and compact features
- Process isolation per seat (one `pi --mode rpc` child per conversation)

## What Operating Swarm would keep

Orchestration, the rail, roles (incl. Belay), multi-seat coordination,
DB thread mirroring, and the WS surface stay ours. Pi replaces only the
per-seat inference/tool loop — exactly the `ApiKindBase` seam.

## Which Pi this is written against

The version of record is **whatever `host_cli_path()` resolves**, not whatever is
first on the ambient `PATH`. Those differ on a host with a Node CLI installed
twice: `swarm.utils.cli_path.extra_cli_path_dirs` scans the newest nvm prefix
*before* the static user bins, because the static copy is the stale one — see
`tests/core/test_cli_path_discovery.py`. The RPC driver resolves through it
(`default_pi_command`), as does every other CLI launch site in `swarm.core`.

Read as of 2026-10-01: `which_cli("pi")` resolved **0.85.1** from the newest
nvm prefix while bare `shutil.which("pi")` found **0.74.2** in a user bin. The
protocol notes above were verified against `docs/rpc.md` in the 0.85.1 tree. The
`cli_catalog.py` argv was derived from 0.74.2's help and every flag it uses is
still present and unchanged in 0.85.1 — but two of its comments described 0.74.2
as "the installed build", and one of those (`--approve`) became a trap on 0.85.1,
where the flag exists and means project trust rather than tool approval.

Two residual gaps, both deliberate rather than fixed here:

- **The Belay gate has no transport.** `pi_rpc_driver` reads a
  `belay_gate_request` record that Pi does not define — the string occurs
  nowhere in the published `docs/rpc.md`, and Pi's one documented child-to-host
  channel is `extension_ui_request` / `extension_ui_response`. Nothing in this
  tree writes the record either. Pi *does* document a blocking, fail-closed tool
  gate on its side (`pi.on("tool_call", …)`, with a handler error blocking the
  tool), so the policy is sound and only the wire is missing. Phase 3's
  remaining work is that wire, and until it exists nothing should read a passing
  `belay_gate_request` test as evidence the barrier closes.
- **"Newest" is ordered by node version directory, not by pi version.** Which
  install wins is decided by which nvm prefix sorts last, so a newer pi under an
  older node prefix would lose to an older pi under a newer one. That is a
  host-layout question, not something this record decides.

## Risks

1. **Permissions.** Pi ships no permission system ("runs with the
   permissions of the user and process that launched it"). Belay's
   `ToolGate` must therefore wire into Pi's **extension lifecycle hooks**
   (`onToolCall`) — Phase 3 — before any production use on a host with
   real credentials. Until then the driver is a *prototype* and must not
   back a routable seat.
2. **Node runtime.** Adds a Node dependency on the host (`pi` binary).
   Acceptable: the CLI seat kind already shells out to CLIs.
3. **Duplicated event models.** Pi events ≠ Swarm chunks. The driver
   defines the mapping table in one place; the UI keeps its existing
   chunk contract.
4. **Upstream pace.** Pi is fast-moving; pin a version per release and
   re-run the contract tests on upgrade.

## Decision

Proceed in phases, gated:

- **Phase 1 — this PR.** Headless Python RPC driver (spawn, strict
  framing, prompt/stream/abort/settle lifecycle) + unit tests with a
  fake `pi` subprocess. No routing changes; nothing can select it yet.
- **Phase 2.** `pi-operating-swarm` TypeScript extension (custom tools,
  lifecycle hooks) in its own package.
- **Phase 3.** Belay `ToolGate` wired as a Pi extension approval barrier;
  driver promoted from prototype once approvals cover every mutating tool.
- **Phase 4.** `PiAgentKind(ApiKindBase)` seat + rail UI + WS bridging.

Each later phase lands behind its own issue. Phase 1 alone changes no
runtime behaviour.
