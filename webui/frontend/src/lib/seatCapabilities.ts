/**
 * #580 / #551 doctrine: a seat's session capability is **declared once** and
 * consumed by every surface that offers session affordances.
 *
 * The rail's context menu and the navbar's session switcher used two
 * independent expressions (`kind === 'api' || kind === 'cli' || isCli` vs
 * `isCliAgent && currentCli`), so an API seat was promised "Select session" /
 * "New session" by the rail while the navbar rendered no session control at
 * all. They cannot drift again when both consume `seatHasSessions`.
 *
 * Note the deliberate *absence* of `preferredChatCli`-style fallbacks: gating
 * an affordance on a value that may be **fabricated** for a seat that declares
 * none is not a safe predicate.
 */
import type { SeatKind } from './api/types'

/** Seat kinds that own swarm-side sessions today. */
const SESSION_CAPABLE_KINDS = new Set(['api', 'cli'])

/** #1374 — sibling turns may run in parallel; Running cards are offered. */
export const PARALLEL_FAN_OUT = 'parallel_fan_out' as const

export interface ParallelFanOutCapability {
  enabled: boolean
  reason: string
}

/**
 * #1374 Phase A — does this seat advertise parallel fan-out?
 *
 * Reads the published `seat_capabilities[kind].parallel_fan_out` row
 * (ADR-016). An absent payload never widens the seat: older backends that
 * do not publish the axis stay off, even for API/team kinds.
 */
/**
 * Which published kind row gates Running cards for the seat on screen.
 * A remote-backed team stays on the remote row (fan-out off): the turn
 * belongs to the remote provider, same as the composer menu's kind key.
 */
export function parallelFanOutKindFor(input: {
  teamId?: string | null
  isCli?: boolean
  isRemote?: boolean
  isRemoteBackedTeam?: boolean
}): SeatKind {
  if (input.teamId) return input.isRemoteBackedTeam ? 'remote' : 'team'
  if (input.isCli) return 'cli'
  if (input.isRemote || input.isRemoteBackedTeam) return 'remote'
  return 'api'
}

/** #2169 — may the operator stop this turn? Declared per kind (ADR-016). */
export const INTERRUPT = 'interrupt' as const

export interface InterruptCapability {
  enabled: boolean
  /**
   * What a stop actually does on this kind, published by the backend from
   * `kind_bases.INTERRUPT_*_EFFECT`. It is empty only when the backend has not
   * declared the axis, and `interruptControlTitle` substitutes the fallback.
   */
  reason: string
}

/**
 * The pre-#2169 description: true, and vaguer than it needed to be. It stays
 * as the fallback so a frontend deployed against an older backend renders
 * exactly what it rendered before.
 */
export const INTERRUPT_FALLBACK_REASON =
  "Stop this agent's generation (other turns keep running)"

/**
 * #2169 — what the Stop control is allowed to claim on this seat.
 *
 * The control has been on every streaming row since #1371, and the backend
 * declares what a stop does per kind: cooperative, and *different* per kind
 * (an API seat stops streaming, a CLI seat stops OS's reading, a remote seat
 * stops OS's polling). The published `reason` becomes the control's
 * accessible description, so the operator reads what stop really does instead
 * of a hard-interrupt fiction no code backs.
 *
 * The `enabled` default is deliberately `true`, unlike
 * {@link seatOffersParallelFanOut}. That axis gates a control that did not
 * exist, so "undeclared" must mean off; this one gates a control that already
 * works, and an older backend publishing nothing must never take it away. A
 * backend that *does* declare `enabled: false` is obeyed — that is a seat
 * author saying its turn cannot be stopped.
 */
export function seatOffersInterrupt(input: {
  kind?: string | null
  declared?: Record<string, { enabled?: boolean; reason?: string } | undefined> | null
}): InterruptCapability {
  const entry = input.declared?.[INTERRUPT]
  if (entry && typeof entry.enabled === 'boolean') {
    return { enabled: entry.enabled, reason: String(entry.reason || '') }
  }
  return { enabled: true, reason: INTERRUPT_FALLBACK_REASON }
}

/** The Stop control's accessible description for a resolved capability. */
export function interruptControlTitle(
  capability: InterruptCapability | null | undefined,
): string {
  const reason = String(capability?.reason || '').trim()
  return reason || INTERRUPT_FALLBACK_REASON
}

export function seatOffersParallelFanOut(input: {
  kind?: string | null
  declared?: Record<string, { enabled?: boolean; reason?: string } | undefined> | null
}): ParallelFanOutCapability {
  const entry = input.declared?.[PARALLEL_FAN_OUT]
  if (entry && typeof entry.enabled === 'boolean') {
    return { enabled: entry.enabled, reason: String(entry.reason || '') }
  }
  const kind = String(input.kind || '').trim().toLowerCase()
  return {
    enabled: false,
    reason: kind
      ? `Parallel fan-out is not declared for ${kind} seats`
      : 'Parallel fan-out is not declared for this seat kind',
  }
}

/** Server-owned durable turn ("Run in background"). */
export const BACKGROUND = 'background' as const

export interface BackgroundCapability {
  enabled: boolean
  reason: string
}

/**
 * May this seat run durable work the server owns?
 *
 * Reads the published `seat_capabilities[kind].background` row (ADR-016), the
 * same declaration every surface consumes. It deliberately does **not** derive
 * the answer from a kind string in this file, and it does not infer it from the
 * absence of an error: a control that is merely hidden until the server refuses
 * teaches the operator that the seat works in the background when it does not.
 * An absent row stays off with the declared-default wording, so an older backend
 * cannot turn the control on by being silent.
 */
export function seatOffersBackground(input: {
  kind?: string | null
  declared?: Record<string, { enabled?: boolean; reason?: string } | undefined> | null
}): BackgroundCapability {
  const entry = input.declared?.[BACKGROUND]
  if (entry && typeof entry.enabled === 'boolean') {
    return { enabled: entry.enabled, reason: String(entry.reason || '') }
  }
  const kind = String(input.kind || '').trim().toLowerCase()
  return {
    enabled: false,
    reason: kind
      ? `Background work is not declared for ${kind} seats`
      : 'Background work is not declared for this seat kind',
  }
}

/**
 * Can this seat have sessions at all? Declared by its kind — not re-derived
 * per surface, not inferred from a resolvable CLI string.
 */
export function seatHasSessions(seat: {
  kind?: string | null
  isCli?: boolean
}): boolean {
  const kind = String(seat.kind || '').trim().toLowerCase()
  if (SESSION_CAPABLE_KINDS.has(kind)) return true
  // CLI rows from the cli-agents endpoint may carry the CLI on `isCli`
  // rather than `kind`.
  if (seat.isCli) return true
  return false
}

/**
 * Should the rail context menu offer Select session / New session for this
 * seat? Same declaration as the navbar consumes — one source of truth.
 */
export function seatOffersSessionMenu(seat: {
  kind?: string | null
  isCli?: boolean
}): boolean {
  return seatHasSessions(seat)
}

/** One navbar picker's resolved capability (#1202). */
export interface NavbarPickerCapability {
  enabled: boolean
  reason: string
}

export interface NavbarSeatCapabilities {
  agents: NavbarPickerCapability
  sessions: NavbarPickerCapability
}

export interface NavbarSeatCapabilityInput {
  kind?: string | null
  /** CLI rows from the cli-agents endpoint may carry the CLI on `isCli`. */
  isCli?: boolean
  /** `RemoteConnection.capabilities.sessions` — declared by the remote row. */
  remoteSessions?: boolean | null
  /**
   * `RemoteConnection.capabilities.tasks` — the remote row's declared unit of
   * delegated work. Read only to make the *reason* precise: a task harness is
   * not stateless (its tasks have ids and statuses), so reusing the stateless
   * wording would misdescribe why there is no session to pick.
   */
  remoteTasks?: boolean | null
  /**
   * The published `seat_capabilities[kind]` payload. A future backend that
   * declares an `agents` / `sessions` axis outranks the matrix below
   * (ADR-016 resolution order); today the vocabulary has neither, so the
   * declared matrix is the fallback.
   */
  declared?: Record<string, { enabled?: boolean; reason?: string } | undefined> | null
  providerName?: string
}

function declaredAxis(
  declared: NavbarSeatCapabilityInput['declared'],
  axis: 'agents' | 'sessions',
): NavbarPickerCapability | null {
  const entry = declared?.[axis]
  if (entry && typeof entry.enabled === 'boolean') {
    return { enabled: entry.enabled, reason: String(entry.reason || '') }
  }
  return null
}

/**
 * #1202 — the ONE declared capability predicate the navbar Agent / Session
 * pickers consume. Not re-derived from `isCliAgent` per surface: a seat
 * advertises `agents` / `sessions` (or the kind's declared fallback does).
 *
 * Matrix: API/blueprint supports both; CLI supports Sessions but not Agents
 * (a single host owns its own agent); Remote supports Agents and Sessions only
 * when the remote row declares `capabilities.sessions`; Team supports both.
 */
export function navbarSeatCapabilities(
  input: NavbarSeatCapabilityInput,
): NavbarSeatCapabilities {
  const kind = String(input.kind || '').trim().toLowerCase()
  const isCli = input.isCli === true || kind === 'cli'
  const isRemote = kind === 'remote' || kind === 'herdr'
  const isTeam = kind === 'team'
  const isApi = kind === 'api' || kind === 'blueprint'
  const provider = String(input.providerName || '').trim() || 'this provider'

  const declaredAgents = declaredAxis(input.declared, 'agents')
  const declaredSessions = declaredAxis(input.declared, 'sessions')

  const agents: NavbarPickerCapability =
    declaredAgents ??
    (isCli
      ? { enabled: false, reason: `Agent selection is not supported by ${provider}` }
      : { enabled: true, reason: '' })

  let sessions: NavbarPickerCapability
  if (declaredSessions) {
    sessions = declaredSessions
  } else if (isRemote) {
    sessions =
      input.remoteSessions === true
        ? { enabled: true, reason: '' }
        : input.remoteTasks === true
          ? {
              enabled: false,
              reason: `${provider} delegates tasks, not chats. Its tasks carry their own ids and status; there is no native session transcript to return to.`,
            }
          : {
              enabled: false,
              reason: `${provider} is stateless and does not support persistent sessions`,
            }
  } else if (isApi || isTeam || isCli) {
    sessions = { enabled: true, reason: '' }
  } else {
    sessions = {
      enabled: false,
      reason: `Session selection is not supported by ${provider}`,
    }
  }

  return { agents, sessions }
}
