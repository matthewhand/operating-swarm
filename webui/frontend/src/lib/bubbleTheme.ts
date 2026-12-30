import {
  allBubbleThemes,
  getRegisteredBubbleTheme,
  type BubbleTheme,
  type BubbleThemeBase,
} from './bubbleThemes'

export {
  allBubbleThemes,
  BubbleThemeBase,
  formatBubbleTime,
  IrcTheme,
  registerBubbleTheme,
  SimpleTheme,
  SpeechTheme,
  TrajectoryTheme,
  type ActionRowPlacement,
  type ComposerChrome,
  type MessageLayout,
  type NoticeRowSpec,
  type TimestampPlacement,
} from './bubbleThemes'
export type { BubbleTheme } from './bubbleThemes'

// REQ-844 / #166: 'speech' is the default — tails visible + symmetric gutters.
export const DEFAULT_BUBBLE_THEME: BubbleTheme = 'speech'
export const BUBBLE_THEME_STORAGE_KEY = 'os.bubbleTheme'
/** #506: fired by saveBubbleTheme so mounted transcripts re-read without a remount. */
export const BUBBLE_THEME_CHANGED_EVENT = 'swarm:bubble-theme-changed'

/** Theme ids in registry insertion order. */
export const BUBBLE_THEMES = allBubbleThemes().map((theme) => theme.id)

export const BUBBLE_THEME_LABELS = Object.fromEntries(
  allBubbleThemes().map((theme) => [theme.id, theme.label]),
) as Record<BubbleTheme, string>

/** #220 — per-theme streaming affordance (theme gate; #217 owns the rest). */
export type StreamingAffordance = 'caret' | 'block' | 'none'

export interface BubbleThemeStreaming {
  id: BubbleTheme
  supportsStreaming: boolean
  renderStreamingAffordance: StreamingAffordance
}

export const BUBBLE_THEME_STREAMING: Record<BubbleTheme, BubbleThemeStreaming> = {
  speech: { id: 'speech', supportsStreaming: true, renderStreamingAffordance: 'caret' },
  simple: { id: 'simple', supportsStreaming: true, renderStreamingAffordance: 'caret' },
  irc: { id: 'irc', supportsStreaming: true, renderStreamingAffordance: 'block' },
  trajectory: { id: 'trajectory', supportsStreaming: true, renderStreamingAffordance: 'caret' },
}

export function bubbleThemeSupportsStreaming(theme: BubbleTheme): boolean {
  return BUBBLE_THEME_STREAMING[theme].supportsStreaming
}

export function renderStreamingAffordance(theme: BubbleTheme): StreamingAffordance {
  return BUBBLE_THEME_STREAMING[theme].renderStreamingAffordance
}

export function streamingAffordanceClass(theme: BubbleTheme): string {
  const kind = renderStreamingAffordance(theme)
  if (kind === 'none') return ''
  return `os-stream-affordance os-stream-affordance--${kind}`
}

export function parseBubbleTheme(raw: unknown): BubbleTheme {
  if (typeof raw === 'string' && (BUBBLE_THEMES as readonly string[]).includes(raw)) {
    return raw as BubbleTheme
  }
  return DEFAULT_BUBBLE_THEME
}

export function getBubbleTheme(id?: unknown): BubbleThemeBase {
  return getRegisteredBubbleTheme(parseBubbleTheme(id))
}

export function loadBubbleTheme(): BubbleTheme {
  try {
    return parseBubbleTheme(localStorage.getItem(BUBBLE_THEME_STORAGE_KEY))
  } catch {
    return DEFAULT_BUBBLE_THEME
  }
}

export function saveBubbleTheme(value: string): BubbleTheme {
  const next = parseBubbleTheme(value)
  try {
    localStorage.setItem(BUBBLE_THEME_STORAGE_KEY, next)
  } catch {
    /* persistence is best-effort */
  }
  try {
    window.dispatchEvent(new CustomEvent(BUBBLE_THEME_CHANGED_EVENT, { detail: next }))
  } catch {
    /* tests / non-browser */
  }
  return next
}

// --- #676: per-agent overrides + Settings "Apply to all" -------------------
// Plus the per-SESSION layer: a seat is one row in the rail, and one seat can
// hold many chats. Keying the choice only by seat meant two sessions of the
// same seat could not differ, which defeats having separate sessions at all.
// The seat map stays the FALLBACK, so a session that never chose anything
// looks exactly as it did before.

/** localStorage key for the {agentId → theme} override map. */
export const AGENT_BUBBLE_THEME_STORAGE_KEY = 'os.bubbleThemeByAgent'
/** localStorage key for the {sessionId → theme} override map — the same shape
 *  as the seat map, keyed by the chat row's own id (`railChatRowId`), which
 *  names both the seat and the session and so cannot collide with a seat id. */
export const SESSION_BUBBLE_THEME_STORAGE_KEY = 'os.bubbleThemeBySession'

/** Read one override map ({} when unset/corrupt). Both layers are the same
 *  shape, so they parse through this one reader rather than twice. */
function readBubbleThemeOverrides(key: string): Record<string, BubbleTheme> {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const out: Record<string, BubbleTheme> = {}
    for (const [id, theme] of Object.entries(parsed as Record<string, unknown>)) {
      const t = parseBubbleTheme(theme)
      if (typeof id === 'string' && id.trim()) out[id.trim()] = t
    }
    return out
  } catch {
    return {}
  }
}

/** Write one override (theme) or clear it (null), then tell every mounted
 *  transcript to re-resolve. Both layers notify on the same event, so a
 *  listener cannot tell which layer moved — which is the point: the effective
 *  theme is a function of both. */
function writeBubbleThemeOverride(
  key: string,
  id: string,
  theme: BubbleTheme | null,
): void {
  const trimmed = id.trim()
  if (!trimmed) return
  const map = readBubbleThemeOverrides(key)
  if (theme === null) delete map[trimmed]
  else map[trimmed] = theme
  try {
    localStorage.setItem(key, JSON.stringify(map))
  } catch {
    /* persistence is best-effort */
  }
  try {
    window.dispatchEvent(new CustomEvent(BUBBLE_THEME_CHANGED_EVENT, { detail: loadBubbleTheme() }))
  } catch {
    /* tests / non-browser */
  }
}

/** Read the whole seat override map ({} when unset/corrupt). */
export function agentBubbleThemeOverrides(): Record<string, BubbleTheme> {
  return readBubbleThemeOverrides(AGENT_BUBBLE_THEME_STORAGE_KEY)
}

/** Read the whole session override map ({} when unset/corrupt). */
export function sessionBubbleThemeOverrides(): Record<string, BubbleTheme> {
  return readBubbleThemeOverrides(SESSION_BUBBLE_THEME_STORAGE_KEY)
}

/** Set (theme) or clear (null) one seat's bubble-theme override. */
export function setAgentBubbleTheme(agentId: string, theme: BubbleTheme | null): void {
  writeBubbleThemeOverride(AGENT_BUBBLE_THEME_STORAGE_KEY, agentId, theme)
}

/** Set (theme) or clear (null) one session's bubble-theme override. */
export function setSessionBubbleTheme(sessionId: string, theme: BubbleTheme | null): void {
  writeBubbleThemeOverride(SESSION_BUBBLE_THEME_STORAGE_KEY, sessionId, theme)
}

/**
 * What a bubble theme is being asked about. A seat row is `{agentId}`; a chat
 * row is `{sessionId, agentId}` — the session names the conversation and the
 * seat is what it falls back to.
 */
export interface BubbleThemeTarget {
  /** A chat's own id (`railChatRowId`), when the target is one session. */
  sessionId?: string | null
  /** The seat that owns it — the fallback layer, and absent for a seatless target. */
  agentId?: string | null
}

/**
 * THE resolution chain, declared once: what a target's OWN layer holds, and
 * what it falls back to when that layer holds nothing (its seat's override,
 * then the global default).
 *
 * Both surfaces read from here, and neither re-derives the chain: the
 * transcript's effective theme is `own ?? inherited`, and the rail submenu's
 * check mark is `own` while its `Default (x)` row names `inherited`. A session
 * with no entry of its own therefore inherits, which is why a session that
 * never chose anything renders exactly as it did before this layer existed.
 */
export function bubbleThemeLayers(target: BubbleThemeTarget): {
  own: BubbleTheme | undefined
  inherited: BubbleTheme
} {
  const session = (target.sessionId ?? '').trim()
  const seat = (target.agentId ?? '').trim()
  const ownSeat = seat ? agentBubbleThemeOverrides()[seat] : undefined
  // `own` is THIS target's own layer and nothing above it: a chat row's own
  // choice is the session's, so a chat that is merely following its seat has
  // no `own` — and its submenu must tick `Default`, not tick the seat's theme
  // while also offering it as the fallback.
  const own = session ? sessionBubbleThemeOverrides()[session] : ownSeat
  // What it inherits is the chain with that layer removed: a session inherits
  // its seat (else the global default), a seat inherits the global default.
  const inherited = session ? ownSeat ?? loadBubbleTheme() : loadBubbleTheme()
  return { own, inherited }
}

/** The theme a conversation renders in: session → seat → global default. */
export function effectiveBubbleTheme(target: BubbleThemeTarget): BubbleTheme {
  const { own, inherited } = bubbleThemeLayers(target)
  return own ?? inherited
}

/** How many seats AND sessions carry an override that differs from
 *  `defaultTheme` — both layers, because "Apply to all" clears both and a
 *  count that named only seats would under-report what the press does. */
export function overriddenBubbleThemeCount(defaultTheme: BubbleTheme): number {
  const differs = (map: Record<string, BubbleTheme>) =>
    Object.values(map).filter((t) => t !== defaultTheme).length
  return differs(agentBubbleThemeOverrides()) + differs(sessionBubbleThemeOverrides())
}

/**
 * #676: bring every overridden seat and session onto the default — clears both
 * maps; returns how many were cleared (the Apply-to-all toast count). A chat
 * that overrode its seat would otherwise survive the one control whose whole
 * promise is that it does not.
 */
export function applyBubbleThemeToAll(_defaultTheme: BubbleTheme): number {
  const count =
    Object.keys(agentBubbleThemeOverrides()).length +
    Object.keys(sessionBubbleThemeOverrides()).length
  try {
    localStorage.removeItem(AGENT_BUBBLE_THEME_STORAGE_KEY)
    localStorage.removeItem(SESSION_BUBBLE_THEME_STORAGE_KEY)
  } catch {
    /* persistence is best-effort */
  }
  try {
    window.dispatchEvent(new CustomEvent(BUBBLE_THEME_CHANGED_EVENT, { detail: loadBubbleTheme() }))
  } catch {
    /* tests / non-browser */
  }
  return count
}
