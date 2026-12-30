/** Cached presentation of the Django preferences values.chat_width record. */
export interface ChatWidthPrefs {
  uncapped: boolean
  percent: number
}

export const DEFAULT_CHAT_WIDTH: Readonly<ChatWidthPrefs> = { uncapped: false, percent: 100 }
export const MIN_CHAT_WIDTH_PERCENT = 50
export const MAX_CHAT_WIDTH_PERCENT = 100
export const CHAT_WIDTH_STORAGE_KEY = 'swarm_chat_width'
export const CHAT_WIDTH_CHANGED_EVENT = 'swarm:chat-width-changed'
export const CHAT_READING_CAP = '56rem'

export function parseChatWidth(raw: unknown): ChatWidthPrefs {
  const record = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown> : {}
  const percent = typeof record.percent === 'number' && Number.isFinite(record.percent)
    ? Math.max(MIN_CHAT_WIDTH_PERCENT, Math.min(MAX_CHAT_WIDTH_PERCENT, Math.round(record.percent)))
    : DEFAULT_CHAT_WIDTH.percent
  return { uncapped: record.uncapped === true, percent }
}

// Retain the current presentation when a browser denies storage. The server
// remains canonical; this has the same lifetime as the page's rendered CSS.
let volatileCache: ChatWidthPrefs = { ...DEFAULT_CHAT_WIDTH }

export function loadChatWidth(): ChatWidthPrefs {
  let raw: string | null
  try {
    raw = localStorage.getItem(CHAT_WIDTH_STORAGE_KEY)
  } catch {
    return { ...volatileCache }
  }
  try { return parseChatWidth(JSON.parse(raw || 'null')) } catch { return { ...DEFAULT_CHAT_WIDTH } }
}

export function applyChatWidth(raw: unknown = loadChatWidth()): ChatWidthPrefs {
  const value = parseChatWidth(raw)
  if (typeof document !== 'undefined') {
    const root = document.documentElement
    root.style.setProperty('--os-chat-width-percent', `${value.percent}%`)
    root.style.setProperty('--os-chat-reading-cap', value.uncapped ? '100%' : CHAT_READING_CAP)
  }
  return value
}

export function cacheChatWidth(raw: unknown): ChatWidthPrefs {
  const value = applyChatWidth(raw)
  volatileCache = value
  try { localStorage.setItem(CHAT_WIDTH_STORAGE_KEY, JSON.stringify(value)) } catch { /* optional cache */ }
  try { window.dispatchEvent(new CustomEvent(CHAT_WIDTH_CHANGED_EVENT, { detail: value })) } catch { /* SSR */ }
  return value
}
