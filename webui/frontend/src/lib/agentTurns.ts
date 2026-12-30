/**
 * ADR-017 PR-2 — the SPA-side turn registry.
 *
 * The server bookends every turn with `turn_started` / `turn_finished`
 * frames carrying `turn_id` + `agent_id` (#1113). This module is the pure
 * state layer:
 *
 * - `applyTurnFrame` folds a bookend into a snapshot (`turnId` → entry),
 *   so the UI can answer "which turn is this agent running right now?"
 * - `activeTurnFor` returns the live turn for an agent (insertion order —
 *   the server serialises turns per agent, so the latest entry wins).
 * - `stopLabelFor` names the button's contract: interrupt *that* turn.
 *
 * #1684 adds the *turn phase*: `AgentTurn.activeTool` is the tool call
 * currently in flight on that turn, folded from the live `tool_status`
 * frames the server already emits (`core/turn_phase.py`). It exists here
 * rather than on the message row for two reasons that both matter:
 *
 * 1. `docs/UI_DESIGN.md` §3 — the "Running" badge means *a tool call is in
 *    flight*, which is NOT the same state as the avatar's eye-dots ("waiting
 *    on a model response"). Mounting the badge off `isStreaming` is the bug
 *    that rule exists to prevent. The badge reads this field and only this
 *    field.
 * 2. The whole-SPA mux tap below sees EVERY conversation: an agent running in
 *    a chat you navigated away from still gets its phase recorded, so its
 *    rail/header chrome stays truthful.
 *
 * Three independent layers keep a badge from sticking on:
 *   1. the server emits a terminal `tool_status` before the turn ends;
 *   2. the `turn_finished` arm here clears `activeTool` unconditionally;
 *   3. `TOOL_STATUS_WATCHDOG_MS` bounds how long a badge can survive a
 *      socket that dies mid-tool. A badge that sticks on is worse than no
 *      badge, so the bound is deliberately the *cheapest* thing to lose.
 *
 * Display is intentionally not part of this module — bookends and tool
 * phases are protocol, not transcript. The working row reads the registry
 * only to scope its stop button and its badge.
 *
 * Conversation provenance
 * -----------------------
 * An entry also records WHICH conversation its turn belongs to, taken from the
 * envelope the frame arrived in rather than from anything invented here: the
 * whole-SPA mux tags every `spa.frame` with the `conversationId` it was
 * addressed to (`lib/spaSocket`'s `onSpaFrame` second argument), and a chat's
 * own socket path knows the conversation it subscribed to. Two readers need
 * different questions of the same store, and both are answerable from it:
 *
 *   - the rail and the chat header ask "is this SEAT busy anywhere?" —
 *     `isAgentTurnActive`, unchanged, and deliberately conversation-blind,
 *     because a background turn must animate chrome the operator is looking at;
 *   - a hydrate asks "is a turn running in THIS conversation?" —
 *     `isConversationTurnActive`, which is the difference between a seat's own
 *     turn and the same seat's NEXT turn in a different chat. Both attributes
 *     must hold on the SAME entry: a running turn of the seat in another
 *     conversation is not this conversation's work, and neither is another
 *     seat's turn that happens to be running here.
 *
 * Provenance is OPTIONAL on the way in and ABSENT means "not observed" — an
 * entry with no `conversationId` can never satisfy the conversation-scoped
 * question, because guessing a live turn from a matching seat is exactly the
 * false restoration this exists to prevent. Seat-scoped liveness is
 * unaffected, so nothing that reads only the seat is weakened by a frame that
 * arrived without an envelope.
 */

import { useEffect, useState } from 'react'
import { onSpaFrame } from './spaSocket'
import { agentIdCandidates, agentIdMatches } from './agentIdKeys'

/** A tool call currently in flight on a turn. */
export interface ActiveTool {
  /** The frame's opaque `id` (same key `ToolCallState` upserts on). */
  toolId: string
  /** The name the model saw — what the badge puts on screen. */
  name: string
  backgroundable?: boolean
}

export interface AgentTurn {
  turnId: string
  agentId: string
  state: 'running' | 'finished'
  /**
   * #1684: the tool call in flight on THIS turn, or `null`. Never derived
   * from transcript `streaming` — that flag means "waiting on a model
   * response" and is what animates the avatar's eye-dots.
   */
  activeTool: ActiveTool | null
  /** Concurrent foreground calls, present only when more than one is active. */
  activeTools?: ActiveTool[]
  /**
   * The conversation this turn was observed in, as the transport named it.
   *
   * Absent means the frame carried no conversation context — never "the
   * conversation it must have been". Read it through
   * {@link isConversationTurnActive}, which refuses rather than guesses.
   */
  conversationId?: string
  focusedSubmission?: string
}

export type TurnSnapshot = Record<string, AgentTurn>

export interface TurnBookendFrame {
  kind: 'turn_started' | 'turn_finished'
  turnId: string
  agentId: string
  focusedSubmission?: string
}

/**
 * #1684 — the turn-phase frame, shaped exactly like the parsed
 * `ChatWsEvent` of kind `tool_status` so it can be fed in verbatim.
 *
 * `turnId` is accepted but **not sent** by the live producer: the frame the
 * server builds carries `{type, id, name, status, agent_id}` only
 * (`swarm.tool_executor.emit_tool_status`), and demo replay
 * (`swarm/demo/scenarios.py`) omits nothing else either. The reducer
 * therefore resolves the target turn by `agentId` and must never assume a
 * `turnId` is present.
 */
export interface ToolPhaseFrame {
  kind: 'tool_status'
  id: string
  name: string
  status: string
  agentId?: string
  turnId?: string
  conversationId?: string
  backgroundable?: boolean
}

export type TurnFrame = TurnBookendFrame | ToolPhaseFrame

/**
 * #1684: how long a badge may survive without a terminal frame.
 *
 * Derived from the server, not guessed: `elicit_tool_approval` waits up to
 * 300s for a human decision (`consumers.py`), so a tool call can legitimately
 * stay in flight that long and the bound must clear it. The turn itself is
 * bounded at 600s (`core/agent_run_timeout.DEFAULT_AGENT_RUN_TIMEOUT_S`), so
 * this expires well before a wedged turn is ever declared dead server-side.
 */
export const TOOL_STATUS_WATCHDOG_MS = 330_000

/** Statuses that end a tool call. `allowed` is NOT terminal: the call runs. */
const TERMINAL_TOOL_STATUSES = new Set(['done', 'error', 'denied', 'backgrounded'])

export const AGENT_TURNS_EVENT = 'swarm:agent-turns'

let globalTurns: TurnSnapshot = {}
const listeners = new Set<(snapshot: TurnSnapshot) => void>()

interface ArmedWatchdog {
  toolId: string
  timer: ReturnType<typeof setTimeout>
}

/** turnId → the bound that expires a badge its socket never finished. */
const toolWatchdogs = new Map<string, ArmedWatchdog>()

function notifyListeners(): void {
  for (const listener of listeners) {
    try {
      listener(globalTurns)
    } catch {
      /* ignore listener errors */
    }
  }
  if (typeof window !== 'undefined' && window.dispatchEvent) {
    try {
      window.dispatchEvent(
        new CustomEvent(AGENT_TURNS_EVENT, { detail: globalTurns }),
      )
    } catch {
      /* window unavailable */
    }
  }
}

export function getTurnSnapshot(): TurnSnapshot {
  return globalTurns
}

export function resetTurnRegistry(): void {
  for (const armed of toolWatchdogs.values()) clearTimeout(armed.timer)
  toolWatchdogs.clear()
  globalTurns = {}
  notifyListeners()
}

// Id spellings live in `lib/agentIdKeys`, which also backs the running-card
// lookup. One rule, shared by `isAgentTurnActive` and the tool-phase reducer,
// so a badge can never resolve an agent differently than the row that owns it.
function runningTurnIdFor(snapshot: TurnSnapshot, agentIds: string[]): string | null {
  if (agentIds.length === 0) return null
  let found: string | null = null
  for (const turn of Object.values(snapshot)) {
    if (
      turn.state === 'running' &&
      agentIds.some((agentId) => agentIdMatches(agentId, turn.agentId))
    ) {
      found = turn.turnId
    }
  }
  return found
}

/**
 * #1684: fold one `tool_status` into the registry.
 *
 * Target resolution, in order: an explicit `turnId` that is still running,
 * then the agent's newest running turn. There is no third fallback and in
 * particular **no turn is invented** — a frame that cannot be attributed to a
 * live turn is dropped, because a phantom turn would animate avatars and
 * could never be finished.
 */
function foregroundCalls(turn: AgentTurn): ActiveTool[] {
  return turn.activeTools ?? (turn.activeTool ? [turn.activeTool] : [])
}

function withForegroundCalls(turn: AgentTurn, calls: ActiveTool[]): AgentTurn {
  const { activeTools: _prior, ...rest } = turn
  return {
    ...rest,
    activeTool: calls[calls.length - 1] ?? null,
    ...(calls.length > 1 ? { activeTools: calls } : {}),
  }
}

export function reduceToolPhaseFrame(prev: TurnSnapshot, frame: ToolPhaseFrame): TurnSnapshot {
  const candidates = agentIdCandidates(frame.agentId)
  const explicit = frame.turnId ? prev[frame.turnId] : undefined
  const scoped = frame.conversationId
    ? Object.values(prev).filter((turn) => turn.state === 'running' &&
        candidates.includes(turn.agentId) && turn.conversationId === frame.conversationId)
    : null
  const targetId = explicit?.state === 'running' && (!frame.conversationId || explicit.conversationId === frame.conversationId)
    ? explicit.turnId
    : scoped ? scoped[scoped.length - 1]?.turnId ?? null
      : runningTurnIdFor(prev, candidates)
  if (targetId === null) return prev
  const turn = prev[targetId]
  const calls = foregroundCalls(turn)
  const index = calls.findIndex((call) => call.toolId === frame.id)
  if (TERMINAL_TOOL_STATUSES.has(frame.status)) {
    if (index < 0) return prev
    return { ...prev, [targetId]: withForegroundCalls(turn, calls.filter((call) => call.toolId !== frame.id)) }
  }
  if (frame.status !== 'running') return prev
  const prior = index >= 0 ? calls[index] : undefined
  const active: ActiveTool = {
    toolId: frame.id,
    name: frame.name,
    ...(frame.backgroundable !== undefined ? { backgroundable: frame.backgroundable }
        : prior?.backgroundable !== undefined ? { backgroundable: prior.backgroundable } : {}),
  }
  if (prior?.name === active.name && prior.backgroundable === active.backgroundable) return prev
  const next = [...calls]
  if (index < 0) next.push(active)
  else next[index] = active
  return { ...prev, [targetId]: withForegroundCalls(turn, next) }
}

function reduceToolCleared(prev: TurnSnapshot, turnId: string, toolId: string): TurnSnapshot {
  const turn = prev[turnId]
  if (!turn) return prev
  const calls = foregroundCalls(turn)
  if (!calls.some((call) => call.toolId === toolId)) return prev
  return { ...prev, [turnId]: withForegroundCalls(turn, calls.filter((call) => call.toolId !== toolId)) }
}

function syncToolWatchdogs(next: TurnSnapshot): void {
  const activeKeys = new Set<string>()
  for (const turn of Object.values(next)) {
    for (const call of foregroundCalls(turn)) {
      const key = JSON.stringify([turn.turnId, call.toolId])
      activeKeys.add(key)
      if (toolWatchdogs.has(key)) continue
      toolWatchdogs.set(key, {
        toolId: call.toolId,
        timer: setTimeout(() => {
          toolWatchdogs.delete(key)
          recordToolCleared(turn.turnId, call.toolId)
        }, TOOL_STATUS_WATCHDOG_MS),
      })
    }
  }
  for (const [key, armed] of toolWatchdogs) {
    if (activeKeys.has(key)) continue
    clearTimeout(armed.timer)
    toolWatchdogs.delete(key)
  }
}

/**
 * The conversation id a frame was observed in, or `undefined`.
 *
 * Trimmed, because an envelope carrying a blank id names no conversation, and
 * an untrimmed id would have to be compared against a trimmed one to ever
 * match — a comparison that fails silently and reads as "not this
 * conversation".
 */
function observedConversationId(conversationId?: string | null): string | undefined {
  const id = typeof conversationId === 'string' ? conversationId.trim() : ''
  return id === '' ? undefined : id
}

export function reduceTurnFrame(
  prev: TurnSnapshot,
  frame: TurnFrame,
  conversationId?: string | null,
): TurnSnapshot {
  if (frame.kind === 'tool_status') return reduceToolPhaseFrame(prev, frame)
  if (frame.kind === 'turn_started') {
    // Idempotent: a re-delivered bookend must not wipe a tool that is in
    // flight right now (the registry is fed by two taps, see `useAgentTurns`).
    const existing = prev[frame.turnId]
    const observed = observedConversationId(conversationId)
    if (existing && existing.state === 'running' && existing.agentId === frame.agentId) {
      // …but a SECOND observation of the same running turn may only ever ADD
      // provenance, never replace it. Two taps reach this entry in an order
      // nothing guarantees, so an observation that arrived without a
      // conversation must be repairable by the one that carries one. A turn id
      // is minted once per turn, so two observations that DISAGREE cannot both
      // be right; the first one recorded stands, which also makes a redelivered
      // bookend a genuine no-op rather than a rewrite of a keyed snapshot.
      if (!observed || existing.conversationId) return prev
      return { ...prev, [frame.turnId]: { ...existing, conversationId: observed } }
    }
    return {
      ...prev,
      [frame.turnId]: {
        turnId: frame.turnId,
        agentId: frame.agentId,
        state: 'running',
        activeTool: null,
        ...(observed ? { conversationId: observed } : {}),
        ...(frame.focusedSubmission ? { focusedSubmission: frame.focusedSubmission } : {}),
      },
    }
  }
  const existing = prev[frame.turnId]
  if (!existing) return prev
  // #1684: never-stuck layer 2. `turn_finished` is the one frame that is
  // guaranteed for every turn, so it retires the badge regardless of whether
  // the tool's own terminal frame made it back.
  if (existing.state === 'finished' && !existing.activeTool) return prev
  return {
    ...prev,
    [frame.turnId]: { ...withForegroundCalls(existing, []), state: 'finished' },
  }
}

export function recordTurnFrame(
  frame: TurnFrame,
  conversationId?: string | null,
): TurnSnapshot {
  const next = reduceTurnFrame(globalTurns, frame, conversationId)
  syncToolWatchdogs(next)
  if (next === globalTurns) return globalTurns
  globalTurns = next
  notifyListeners()
  return globalTurns
}

/** #1684: the turn-phase recorder, beside `recordTurnFrame` for bookends. */
export function recordToolPhaseFrame(frame: ToolPhaseFrame): TurnSnapshot {
  return recordTurnFrame(frame)
}

function recordToolCleared(turnId: string, toolId: string): void {
  const next = reduceToolCleared(globalTurns, turnId, toolId)
  if (next === globalTurns) return
  globalTurns = next
  notifyListeners()
}

/**
 * Fold one frame — into `prev`, or into the global registry when called with a
 * frame alone.
 *
 * The frame-alone form deliberately takes NO conversation id. "Record this frame
 * knowing nothing about where it happened" is not a call anything should be able
 * to make by accident, and every real caller has either the envelope or the
 * subscription that names the conversation. A record made without one can still
 * answer the seat-scoped question and can never answer the conversation-scoped
 * one — which is the correct outcome, not a degraded one.
 */
export function applyTurnFrame(
  prev: TurnSnapshot,
  frame: TurnFrame,
  conversationId?: string | null,
): TurnSnapshot
export function applyTurnFrame(frame: TurnFrame): TurnSnapshot
export function applyTurnFrame(
  prevOrFrame: TurnSnapshot | TurnFrame,
  maybeFrame?: TurnFrame,
  conversationId?: string | null,
): TurnSnapshot {
  if (maybeFrame) {
    return reduceTurnFrame(prevOrFrame as TurnSnapshot, maybeFrame, conversationId)
  }
  return recordTurnFrame(prevOrFrame as TurnFrame)
}

/** Every live (running) turn in insertion order. */
export function runningTurns(snapshot: TurnSnapshot): AgentTurn[] {
  return Object.values(snapshot).filter((turn) => turn.state === 'running')
}

/** The live (running) turn an agent owns, if any. Last one wins. */
export function activeTurnFor(
  snapshot: TurnSnapshot,
  agentId: string,
): AgentTurn | null {
  let found: AgentTurn | null = null
  for (const turn of Object.values(snapshot)) {
    if (turn.state === 'running' && turn.agentId === agentId) found = turn
  }
  return found
}

/**
 * True when the agent has any turn in 'running' state in the given or global snapshot.
 *
 * Accepts every spelling of the id, so a team member asked about as `codey`
 * answers for a turn the server keyed `team:demo-team#codey`.
 */
export function isAgentTurnActive(
  agentId?: string | null,
  snapshot: TurnSnapshot = globalTurns,
): boolean {
  if (!agentId) return false
  return runningTurnIdFor(snapshot, agentIdCandidates(agentId)) !== null
}

/**
 * True when ONE running turn is both in `conversationId` and owned by `agentId`.
 *
 * The conversation-scoped question, and the reason it is not
 * `isAgentTurnActive`: a seat is busy in more than one conversation at a time
 * across a whole SPA, and "this seat is running something" says nothing about
 * whether the work belongs to the transcript on screen. The counterexample that
 * forces the distinction is a seat whose turn in conversation A has finished
 * while you were reading B, and which has already started its next turn in B —
 * the seat-level answer is true, and restoring A's abandoned streaming row
 * because of it resurrects a spinner that nothing can clear.
 *
 * Both attributes have to hold on the SAME entry. Conjoining two separate
 * lookups would fail in the same shape: a running turn of this seat in another
 * conversation, plus a running turn of another seat in this one, would satisfy
 * such a conjunction and mean nothing.
 *
 * Ids resolve exactly as they do everywhere else in this module — both sides
 * through `agentIdMatches`, so a member turn keyed `team:demo-team#codey`
 * answers for a transcript addressed to `codey`. The conversation id is
 * compared exactly: it is a server-minted conversation and the client holds no
 * second spelling of it to reconcile.
 *
 * An entry with no recorded `conversationId` cannot satisfy this. Absence is
 * not evidence about a conversation, and reading an unobserved turn as this
 * conversation's own is precisely the guess that must not be made.
 */
export function isConversationTurnActive(
  conversationId: string | null | undefined,
  agentId?: string | null,
  snapshot: TurnSnapshot = globalTurns,
): boolean {
  const observed = observedConversationId(conversationId)
  if (!observed || agentIdCandidates(agentId).length === 0) return false
  return Object.values(snapshot).some(
    (turn) =>
      turn.state === 'running' &&
      turn.conversationId === observed &&
      agentIdMatches(agentId, turn.agentId),
  )
}

/**
 * #1684: the tool call in flight on the agent's live turn, or `null`.
 *
 * Resolved through the same candidate list as `isAgentTurnActive`, so one
 * busy agent can never badge another and a prefixed id resolves identically
 * for the avatar, the badge, and the rail. A CLI/remote seat emits no
 * `tool_status` at all, so this correctly stays `null` there — the badge must
 * never be faked from `streaming`.
 */
export function activeToolFor(
  snapshot: TurnSnapshot,
  agentId?: string | null,
): ActiveTool | null {
  const candidates = agentIdCandidates(agentId)
  if (candidates.length === 0) return null
  let found: ActiveTool | null = null
  for (const turn of Object.values(snapshot)) {
    if (turn.state !== 'running' || !candidates.includes(turn.agentId)) continue
    if (turn.activeTool) found = turn.activeTool
  }
  return found
}

/** Exact conversation scope, never guess from a bare seat id. */
export function foregroundToolsForConversation(snapshot: TurnSnapshot, agentId?: string | null, conversationId?: string | null): ActiveTool[] {
  if (!conversationId) return []
  const candidates = agentIdCandidates(agentId)
  return Object.values(snapshot).filter((turn) => turn.state === 'running' &&
    candidates.includes(turn.agentId) && turn.conversationId === conversationId).flatMap(foregroundCalls)
}

export function useForegroundToolsForConversation(agentId?: string | null, conversationId?: string | null): ActiveTool[] {
  return foregroundToolsForConversation(useAgentTurns(), agentId, conversationId)
}

/** Subscribe to live turn changes. Returns unsubscribe callback. */
export function subscribeAgentTurns(
  handler: (snapshot: TurnSnapshot) => void,
): () => void {
  listeners.add(handler)
  return () => {
    listeners.delete(handler)
  }
}

let spaTapRefCount = 0
let spaTapSub: { release: () => void } | null = null

function acquireSpaTap(): () => void {
  if (spaTapRefCount === 0) {
    // One shared module-level tap instead of O(N) taps per mounted avatar/row.
    spaTapSub = onSpaFrame((event, conversationId) => {
      if (event.kind === 'turn_started' || event.kind === 'turn_finished') {
        recordTurnFrame(event, conversationId)
        return
      }
      if (event.kind === 'tool_status') {
        recordToolPhaseFrame(event)
      }
    })
  }
  spaTapRefCount += 1
  let released = false
  return () => {
    if (released) return
    released = true
    spaTapRefCount = Math.max(0, spaTapRefCount - 1)
    if (spaTapRefCount === 0) {
      spaTapSub?.release()
      spaTapSub = null
    }
  }
}

/** Reactive hook to read the global turn registry. */
export function useAgentTurns(): TurnSnapshot {
  const [snapshot, setSnapshot] = useState<TurnSnapshot>(() => getTurnSnapshot())
  useEffect(() => {
    const releaseTap = acquireSpaTap()
    setSnapshot(getTurnSnapshot())
    const unsubscribe = subscribeAgentTurns((next) => setSnapshot(next))
    return () => {
      releaseTap()
      unsubscribe()
    }
  }, [])
  return snapshot
}

/** Reactive hook to check if a specific agent currently has a live turn. */
export function useAgentTurnActive(agentId?: string | null): boolean {
  const turns = useAgentTurns()
  return isAgentTurnActive(agentId, turns)
}

/**
 * #1684: the agent's in-flight tool, reactively. This is the badge's only
 * input — see `docs/UI_DESIGN.md` §3 for why it must not be the `streaming`
 * flag the avatar eye-dots already use.
 */
export function useActiveToolForAgent(agentId?: string | null): ActiveTool | null {
  const turns = useAgentTurns()
  return activeToolFor(turns, agentId)
}

/** Copy for the row stop: it stops THIS turn, not the agent's whole queue. */
export function stopLabelFor(turn: AgentTurn | null): string {
  return turn
    ? `Stop this agent's generation (other turns keep running)`
    : `Stop generating`
}
