/** Inter-bot hop status lines (Grok Bot: Messaged N Bots / Message from Name). */

export function groupChatHref(teamId: string): string {
  return `/chat?team=${encodeURIComponent(teamId)}&members=all`
}

export function parseGroupHandoff(value: unknown): { teamId: string; text: string } | null {
  if (typeof value !== 'string' || !value.trimStart().startsWith('{')) return null
  try {
    const event = JSON.parse(value)
    if (event?.type !== 'group_handoff') return null
    const teamId = typeof event.team_id === 'string' ? event.team_id.trim() : ''
    const text = typeof event.text === 'string' ? event.text.trim() : ''
    return teamId && text ? { teamId, text } : null
  } catch {
    return null
  }
}

export interface InterBotHop {
  id: string
  agentId: string
  name: string
  pending: boolean
}

export type InterBotLine =
  | { kind: 'progress' }
  | { kind: 'single'; hop: InterBotHop }
  | { kind: 'multi'; hops: InterBotHop[] }

export interface ChatMessageItem {
  type: 'message'
  key: string
  role: 'user' | 'assistant'
  text: string
  streaming: boolean
  createdAtMs?: number
}

export interface ChatHopItem {
  type: 'hop'
  key: string
  hop: InterBotHop
}

export type ChatItem = ChatMessageItem | ChatHopItem

export type ChatRow =
  | { type: 'message'; message: ChatMessageItem }
  | { type: 'hop-line'; line: InterBotLine; hops: InterBotHop[] }

/** `{ "assistant": "HASS" }` handoff payload used by rest-mode chat. */
export function parseHandoffAssistant(text: string): string | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed = JSON.parse(trimmed) as { assistant?: unknown }
    if (typeof parsed.assistant === 'string' && parsed.assistant.trim()) {
      return parsed.assistant.trim()
    }
  } catch {
    /* not a handoff object */
  }
  return null
}

export function hopFromAssistantName(
  id: string,
  name: string,
  pending: boolean,
  agentId?: string,
): InterBotHop {
  const trimmed = name.trim()
  return {
    id,
    agentId: (agentId || trimmed).trim().toLowerCase().replace(/\s+/g, '-') || id,
    name: trimmed,
    pending,
  }
}

/** Same /chat?blueprint= destination as rail tiles and Search bot rows. */
export function interBotChatHref(agentId: string): string {
  return `/chat?blueprint=${encodeURIComponent(agentId)}`
}

/** First-seen hop order; one row per agent so the picker is unambiguous. */
export function uniqueHopsInOrder(hops: readonly InterBotHop[]): InterBotHop[] {
  const seen = new Set<string>()
  const out: InterBotHop[] = []
  for (const hop of hops) {
    const key = (hop.agentId || hop.name).trim().toLowerCase()
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(hop)
  }
  return out
}

export function botCountLabel(count: number): string {
  return `${count} ${count === 1 ? 'Bot' : 'Bots'}`
}

/**
 * Collapse one adjacent hop run.
 * Any in-flight hop → dots only (no avatars). One completed hop → Message from.
 * Two or more completed hops → Messaged N Bots.
 */
export function collapseInterBotHops(hops: InterBotHop[]): InterBotLine | null {
  if (hops.length === 0) return null
  if (hops.some((hop) => hop.pending)) return { kind: 'progress' }
  if (hops.length === 1) return { kind: 'single', hop: hops[0]! }
  return { kind: 'multi', hops }
}

/** Group sequential hops into one status line; leave chat bubbles in place. */
export function groupChatItems(items: ChatItem[]): ChatRow[] {
  const rows: ChatRow[] = []
  let buffer: InterBotHop[] = []

  const flush = () => {
    const line = collapseInterBotHops(buffer)
    if (line) rows.push({ type: 'hop-line', line, hops: buffer })
    buffer = []
  }

  for (const item of items) {
    if (item.type === 'hop') {
      buffer.push(item.hop)
      continue
    }
    flush()
    rows.push({ type: 'message', message: item })
  }
  flush()
  return rows
}
