import { ownsRailPreview, readRailPreviewCache } from './railPreviewScope'

/** Gap timestamps for the chat log. Calendar day is Australia/Sydney, not UTC. */

export const CHAT_TIME_ZONE = 'Australia/Sydney'
export const CHAT_GAP_MS = 15 * 60 * 1000

export function parseCreatedAtMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const asNumber = Number(trimmed)
  if (Number.isFinite(asNumber) && asNumber > 1e11) return asNumber
  const parsed = Date.parse(trimmed)
  return Number.isFinite(parsed) ? parsed : undefined
}

function partMap(
  ms: number,
  timeZone: string,
  options: Intl.DateTimeFormatOptions,
): Record<string, string> {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, ...options }).formatToParts(
    new Date(ms),
  )
  const map: Record<string, string> = {}
  for (const part of parts) {
    if (part.type !== 'literal') map[part.type] = part.value
  }
  return map
}

export function sydneyDayKey(ms: number, timeZone: string = CHAT_TIME_ZONE): string {
  const parts = partMap(ms, timeZone, { year: 'numeric', month: '2-digit', day: '2-digit' })
  return `${parts.year}-${(parts.month || '').padStart(2, '0')}-${(parts.day || '').padStart(2, '0')}`
}

function addCalendarDays(year: number, month: number, day: number, delta: number) {
  const utc = new Date(Date.UTC(year, month - 1, day + delta))
  return {
    year: utc.getUTCFullYear(),
    month: utc.getUTCMonth() + 1,
    day: utc.getUTCDate(),
  }
}

function formatClock(ms: number, timeZone: string): string {
  const parts = partMap(ms, timeZone, {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  })
  const dayPeriod = (parts.dayPeriod || 'AM').replace(/\./g, '').trim().toUpperCase()
  return `${Number(parts.hour)}:${parts.minute} ${dayPeriod}`
}

/** Today 7:21 AM / Yesterday 6:54 AM / Wed 3 Sep 6:54 AM */
export function formatGapLabel(
  ms: number,
  nowMs: number = Date.now(),
  timeZone: string = CHAT_TIME_ZONE,
): string {
  const clock = formatClock(ms, timeZone)
  const day = sydneyDayKey(ms, timeZone)
  const today = sydneyDayKey(nowMs, timeZone)
  if (day === today) return `Today ${clock}`

  const todayParts = partMap(nowMs, timeZone, {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  })
  const yesterday = addCalendarDays(
    Number(todayParts.year),
    Number(todayParts.month),
    Number(todayParts.day),
    -1,
  )
  const yesterdayKey = `${yesterday.year}-${String(yesterday.month).padStart(2, '0')}-${String(yesterday.day).padStart(2, '0')}`
  if (day === yesterdayKey) return `Yesterday ${clock}`

  const stamp = partMap(ms, timeZone, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  })
  return `${stamp.weekday} ${stamp.day} ${stamp.month} ${clock}`
}

export function shouldShowGapStamp(
  previousMs: number | undefined,
  nextMs: number | undefined,
  timeZone: string = CHAT_TIME_ZONE,
): boolean {
  if (previousMs == null || nextMs == null) return false
  if (!Number.isFinite(previousMs) || !Number.isFinite(nextMs)) return false
  if (nextMs - previousMs >= CHAT_GAP_MS) return true
  return sydneyDayKey(previousMs, timeZone) !== sydneyDayKey(nextMs, timeZone)
}

/**
 * REQ-86: Left-rail timestamp for an agent/team/remote row.
 * Relative for recent (<60m), then Today HH:MM AM/PM, Yesterday, or Wed D MMM.
 * Returns null if the thread has no messages.
 */
export function formatRailTimestamp(
  ms: number | undefined | null,
  nowMs: number = Date.now(),
  timeZone: string = CHAT_TIME_ZONE,
): string | null {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return null
  const diffMs = nowMs - ms
  if (diffMs >= 0 && diffMs < 60 * 1000) {
    return 'Just now'
  }
  if (diffMs >= 60 * 1000 && diffMs < 60 * 60 * 1000) {
    const mins = Math.floor(diffMs / 60000)
    return `${mins} min ago`
  }
  const clock = formatClock(ms, timeZone)
  const day = sydneyDayKey(ms, timeZone)
  const today = sydneyDayKey(nowMs, timeZone)
  if (day === today) return `Today ${clock}`

  const todayParts = partMap(nowMs, timeZone, {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  })
  const yesterday = addCalendarDays(
    Number(todayParts.year),
    Number(todayParts.month),
    Number(todayParts.day),
    -1,
  )
  const yesterdayKey = `${yesterday.year}-${String(yesterday.month).padStart(2, '0')}-${String(yesterday.day).padStart(2, '0')}`
  if (day === yesterdayKey) return `Yesterday ${clock}`

  const stamp = partMap(ms, timeZone, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  })
  return `${stamp.weekday} ${stamp.day} ${stamp.month} ${clock}`
}

export const PREVIEW_SNIPPET_MAX_CHARS = 100

/**
 * Normalizes whitespace and truncates preview text with an ellipsis if it exceeds maxChars.
 */
export function truncateSnippet(text: string, maxChars = PREVIEW_SNIPPET_MAX_CHARS): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, maxChars).trimEnd()}…`
}

/**
 * REQ-177: Selects the most recent message from a thread to display in the sidepane rail.
 * Preference order:
 * 1. Latest assistant reply with non-empty text (shows the agent's latest response).
 * 2. Latest user message with non-empty text if no assistant reply exists yet.
 * 3. Returns null if thread is empty or only contains status/empty messages.
 */
export function selectLatestMessage(
  messages: ReadonlyArray<{ role?: string; text?: string; content?: string; key?: string; ts?: unknown; receivedAt?: unknown }>,
): { role: string; text: string; key?: string; timestamp: number | null } | null {
  if (!Array.isArray(messages) || messages.length === 0) return null

  // 1. Prefer latest assistant message with non-empty text
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m && m.role === 'assistant') {
      const text = (m.text ?? m.content ?? '').trim()
      if (text.length > 0) {
        return { role: 'assistant', text, key: m.key, timestamp: railEventTimeMs(m.ts) ?? railEventTimeMs(m.receivedAt) }
      }
    }
  }

  // 2. Fallback to latest user message if no assistant message exists
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m && m.role === 'user') {
      const text = (m.text ?? m.content ?? '').trim()
      if (text.length > 0) {
        return { role: 'user', text, key: m.key, timestamp: railEventTimeMs(m.ts) ?? railEventTimeMs(m.receivedAt) }
      }
    }
  }

  return null
}

/**
 * Resolves the last message snippet and timestamp for a rail row.
 * Prefers live thread activity from local chat sessions (REQ-177).
 */
/**
 * #601: structural row metadata the rail reads for snippet/time. Typed
 * instead of `Record<string, unknown>` so the call sites pass their real
 * objects (SidebarAgent / TeamRoster / RemoteEntry) without `as any`.
 */
export type PreviewClass = 'error' | 'reply' | ''

const ERROR_PREVIEW_NEEDLES = [
  'no cli agents are configured',
  'no cli is configured',
  'no cli backend is configured',
  'unconfigured harness',
  'endpoint not configured',
]

/** #1441: error previews are failures, not ordinary replies. */
export function classifyErrorPreview(text: string, status?: string | null): PreviewClass {
  const st = (status || '').trim().toLowerCase()
  const blob = text.trim()
  if (st === 'failed' || st === 'error' || st === 'cancelled') return 'error'
  if (!blob) return ''
  const lower = blob.toLowerCase()
  if (lower.startsWith('[api error:')) return 'error'
  if (ERROR_PREVIEW_NEEDLES.some((needle) => lower.includes(needle))) return 'error'
  if (lower.includes('not configured') && (lower.includes('cli') || lower.includes('harness'))) {
    return 'error'
  }
  return 'reply'
}

export type RowActivityMeta = {
  rail_cache_scope?: unknown
  last_message_at?: unknown
  lastMessageAt?: unknown
  updated_at?: unknown
  updatedAt?: unknown
  last_message?: unknown
  lastMessage?: unknown
  last_message_class?: unknown
  lastMessageClass?: unknown
  preview_class?: unknown
  snippet?: unknown
  description?: unknown
}

/** An explicit event instant only. Never decode IDs or parse date-only values. */
export function railEventTimeMs(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value > 1e11 ? value : null
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!/T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) return null
  const parsed = Date.parse(trimmed)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

/** Rail UI may still hold React Query rows from a previous account.
 * Admit only fields carrying the scope of the very response that supplied them.
 * Legacy per-session snippets have no account proof and are not shown here.
 */
export function getScopedRowLastMessage(id: string, meta?: RowActivityMeta) {
  return getRowLastMessage(id, undefined,
    ownsRailPreview(meta?.rail_cache_scope) ? meta : {description: meta?.description})
}

export function getRowLastMessage(
  id: string,
  sessions?: Array<{ updatedAt?: number; startedAt?: number; snippet?: string }>,
  agentMeta?: RowActivityMeta,
  _fallbackTimestampMs?: number | null,
): { snippet: string | null; timestamp: number | null; previewClass: PreviewClass } {
  const serverTime = railEventTimeMs(agentMeta?.last_message_at) ??
    railEventTimeMs(agentMeta?.lastMessageAt)
  const rawSnippet = agentMeta?.last_message ?? agentMeta?.lastMessage
  const serverSnippet = typeof rawSnippet === 'string' && rawSnippet.trim()
    ? rawSnippet : null

  // Readers must never infer a response instant from a key, a session's
  // creation/update time, or a different row's matching-looking text.
  let local: ReturnType<typeof selectLatestMessage> = null
  try {
    if (typeof localStorage !== 'undefined') {
      const rawChats = readRailPreviewCache()
      if (rawChats) {
        const parsed = JSON.parse(rawChats)
        const session = parsed?.[id]
        if (session && Array.isArray(session.messages)) local = selectLatestMessage(session.messages)
      }
    }
  } catch { /* storage unavailable */ }

  // Use one complete event, never pair a server snippet with a local time.
  // Preserve a newly observed local completion while the catalog is stale.
  if (serverSnippet && (!local || local.timestamp === null ||
      (serverTime !== null && serverTime >= local.timestamp))) {
    return finishPreview(serverSnippet, serverTime, agentMeta, 'server')
  }
  if (local) {
    const role = local.role === 'user' ? 'user' : 'assistant'
    return finishPreview(truncateSnippet(local.text), local.timestamp, undefined, role, local.text)
  }
  if (serverSnippet) return finishPreview(serverSnippet, serverTime, agentMeta, 'server')

  // Session summaries can supply a description but not an event timestamp:
  // their updatedAt/startedAt refers to the session, not the visible snippet.
  const top = sessions && [...sessions].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0]
  if (top?.snippet) {
    return finishPreview(truncateSnippet(top.snippet), null, undefined, 'activity', top.snippet)
  }
  return finishPreview(
    (agentMeta?.snippet as string) ?? (agentMeta?.description as string) ?? null,
    null,
    undefined,
    'placeholder',
  )
}

type PreviewSource = 'server' | 'assistant' | 'user' | 'activity' | 'placeholder'

function finishPreview(
  snippet: string | null,
  timestamp: number | null,
  agentMeta: RowActivityMeta | undefined,
  source: PreviewSource,
  classifyText?: string | null,
): { snippet: string | null; timestamp: number | null; previewClass: PreviewClass } {
  const explicit = agentMeta?.last_message_class ?? agentMeta?.lastMessageClass ?? agentMeta?.preview_class
  if (explicit === 'error') {
    return { snippet, timestamp, previewClass: 'error' }
  }
  if (!snippet) return { snippet, timestamp, previewClass: '' }
  // Server snippets are already classified. Placeholder copy and the user's
  // own prompt are not failure previews. Local assistant/activity text still
  // uses the fatal-config needles, on the full text rather than the truncation.
  if (source === 'assistant' || source === 'activity') {
    return {
      snippet,
      timestamp,
      previewClass: classifyErrorPreview(classifyText || snippet),
    }
  }
  return { snippet, timestamp, previewClass: 'reply' }
}
