/**
 * pi-operating-swarm — #1081 Phase 2 prototype.
 *
 * A Pi extension package that plugs Swarm's context, delegation seam, and
 * (Phase 3) Belay approval barrier into the Pi harness lifecycle.
 *
 * pi-agent-core's extension surface is under active upstream development;
 * to keep this prototype typecheck-clean without pinning a moving target,
 * the hook/tool shapes are declared locally as minimal structural types
 * (`PiLike`). When the upstream API stabilises, swap `PiLike` for the real
 * imports — the body logic is what Phase 3 will build on.
 *
 * Those declared types are a guess, not a copy. Re-checked 2026-10-01 against
 * the shipped docs of the pi build Swarm resolves (0.85.1): upstream registers
 * hooks as `pi.on("tool_call", handler)` and hands the handler `event.input`
 * (the mutable tool arguments), `event.toolName` and `event.toolCallId`, where
 * this file declares `pi.onToolCall(handler)` over `event.toolName` /
 * `event.args`. `registerTool` was not checked. The gap is inert today because
 * nothing routes a seat through here, and it becomes load-bearing the moment
 * one does — so read README.md before trusting the barrier.
 */

/** Minimal structural types mirroring the Pi extension surface we use. */
export interface PiLike {
  registerTool(tool: PiToolLike): void
  onTurnStart(hook: (event: PiTurnEventLike) => void): void
  onToolCall(hook: (event: PiToolEventLike) => void): void
  onTurnEnd(hook: (event: PiTurnEventLike) => void): void
}

export interface PiToolLike {
  name: string
  description: string
  parameters: Record<string, unknown>
  execute(args: Record<string, unknown>): Promise<string>
}

export interface PiTurnEventLike {
  turnId?: string
  agentId?: string
}

export interface PiToolEventLike {
  toolName: string
  turnId?: string
  args?: Record<string, unknown>
}

/** Swarm-side context injected when the seat spawns the Pi child. */
export interface SwarmContext {
  agentId: string
  conversationId: string
  /**
   * Phase 3 (Belay ToolGate): called before a tool executes. The callable is
   * the RPC bridge to Swarm's REQ-55 `belay_tool_gate` — it resolves with
   * `{ approved: true }` to allow, and throws (or resolves otherwise) to
   * deny. When absent, the gate is **fail-closed**: every tool call denies.
   *
   * No implementation of this bridge exists yet, and the record it was going
   * to travel on (`belay_gate_request`) is not in Pi's protocol — see
   * README.md. Wiring one is Phase 3's remaining work; until then nothing
   * supplies it, so the fail-closed branch below is the only reachable path.
   */
  belayGate?: (payload: {
    tool: string
    arguments?: Record<string, unknown>
  }) => Promise<{ approved: boolean; verdict?: string }>
  /** Phase 2 tap: mirror events into the Swarm WS stream. */
  emit?: (event: Record<string, unknown>) => void
}

export function swarmStatusTool(ctx: SwarmContext): PiToolLike {
  return {
    name: 'swarm_status',
    description:
      'Report the Operating Swarm seat context this Pi process serves (agent id, conversation id).',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      return JSON.stringify({ agentId: ctx.agentId, conversationId: ctx.conversationId })
    },
  }
}

export function swarmDelegateTool(ctx: SwarmContext): PiToolLike {
  return {
    name: 'swarm_delegate',
    description:
      'Delegate a task to another Operating Swarm seat (placeholder seam — returns the request envelope; routing lands with #1097 concurrency).',
    parameters: {
      type: 'object',
      properties: {
        targetAgentId: { type: 'string' },
        task: { type: 'string' },
      },
      required: ['targetAgentId', 'task'],
      additionalProperties: false,
    },
    async execute(args) {
      return JSON.stringify({
        status: 'queued-for-phase-4',
        from: ctx.agentId,
        conversation: ctx.conversationId,
        ...args,
      })
    },
  }
}

/**
 * Extension entry: registers Swarm tools and lifecycle taps on a Pi-like host.
 * `onToolCall` is deliberately the only gate-shaped hook — Phase 3 wires the
 * Belay ToolGate here and denies before execution.
 */
export function registerSwarmExtension(pi: PiLike, ctx: SwarmContext): void {
  pi.registerTool(swarmStatusTool(ctx))
  pi.registerTool(swarmDelegateTool(ctx))

  pi.onTurnStart((event) => {
    ctx.emit?.({ kind: 'swarm_turn_start', ...event })
  })

  pi.onToolCall(async (event) => {
    ctx.emit?.({ kind: 'swarm_tool_call', ...event })
    // Phase 3 — Belay ToolGate (fail-closed): the child is meant to ask the
    // Swarm parent over the `belay_gate_request` control channel and the parent
    // answers via REQ-55 `belay_tool_gate`. That record is not in Pi's
    // published protocol and no bridge supplies the callable, so in practice
    // this always throws — which is the fail-closed outcome, not a working
    // gate. No parent gate wired → every tool denies; a gate that *errors* is
    // also a denial — fail-closed by contract.
    if (!ctx.belayGate) {
      throw new Error(
        `Belay denied tool '${event.toolName}' (no gate wired — fail-closed)`,
      )
    }
    let verdict: { approved: boolean; verdict?: string }
    try {
      verdict = await ctx.belayGate({ tool: event.toolName, arguments: event.args })
    } catch (err) {
      verdict = { approved: false, verdict: err instanceof Error ? err.message : String(err) }
    }
    if (!verdict.approved) {
      throw new Error(
        `Belay denied tool '${event.toolName}'${verdict.verdict ? ` (${verdict.verdict})` : ''}`,
      )
    }
  })

  pi.onTurnEnd((event) => {
    ctx.emit?.({ kind: 'swarm_turn_end', ...event })
  })
}
