# pi-operating-swarm

Operating Swarm extension for the [Pi agent harness](https://github.com/earendil-works/pi)
(#1081 Phase 2 — prototype).

Registers Swarm-side tools and lifecycle hooks into Pi's extension host so a
`pi --mode rpc` child can act as a Swarm seat's inference/tool engine while
staying observable (and later, gateable) by Swarm:

- `swarm_status` tool — reports the seat's Swarm context (agent id, conversation)
- `swarm_delegate` tool — placeholder seam for inter-seat delegation (#1097 groundwork)
- `onTurnStart` / `onToolCall` / `onTurnEnd` hooks — event taps that mirror Pi
  activity into the Swarm event stream; `onToolCall` **is** the Phase-3 Belay
  ToolGate (landed): fail-closed approval barrier — unwired gate, gate error,
  or parent denial all reject the tool call before execution. The child asks
  the parent over the `belay_gate_request` control channel; the Python side
  answers through REQ-55 `belay_tool_gate` (`swarm.core.pi_belay_gate`).

Phase 3 landed; still nothing in Swarm routes a live seat through it yet —
see `docs/adr/pi-harness-evaluation.md` for the phased gate.

## The gate's wire is not Pi's, and the hook names are not Pi's either

Two things in the Phase 3 seam are assumed rather than verified, and both were
re-checked against the shipped `docs/` of the pi build Swarm actually resolves
(0.85.1, via `cli_catalog.which_cli`) on 2026-10-01. Read this before treating
the barrier as load-bearing.

1. **`belay_gate_request` does not exist upstream.** It occurs nowhere in the
   shipped `docs/rpc.md` (1618 lines). Pi's one documented child-to-host channel
   is the Extension UI sub-protocol: `extension_ui_request` out,
   `extension_ui_response` back, with dialog methods blocking until answered.
   Nothing in this repository writes a `belay_gate_request` either, so the
   parent reader in `pi_rpc_driver.py` is currently answered only by its own
   test. The fail-closed *behaviour* is right and worth keeping — Pi documents
   that a `tool_call` handler error blocks the tool — but it is not yet carried
   over a channel Pi has. Do not read a green `belay_gate_request` test as
   evidence that the barrier closes.

2. **`PiLike` below is a guess at the host surface.** Upstream registers with
   `pi.on("tool_call", handler)` and passes `event.input` (mutable tool
   arguments), `event.toolName` and `event.toolCallId`; this file declares
   `pi.onToolCall(handler)` with `event.toolName` / `event.args`. The types are
   declared locally on purpose so the prototype typechecks without pinning a
   moving target, but they are not the published shape and `registerTool` was
   not checked either. Swapping `PiLike` for the real imports is the first
   thing to do when a seat actually routes here.
