/**
 * REQ-85: suggestion chips — UI chrome, not transcript / LLM context.
 *
 * A consumer with **Use suggestions** on shows 3–4 clickable prompts.
 *
 * This validator mirrors `src/swarm/core/suggestions.py`: one JSON schema
 * (`{"suggestions": [str, ...]}`) and a 3–4 count. Free-form text, alias keys,
 * non-string members and anything outside the count are dropped instead of
 * being rendered, so the UI never shows a model dump as chips and never pads a
 * short list to make it look complete.
 */

export const SUGGESTIONS_KEY = 'suggestions'
export const MIN_SUGGESTIONS = 3
export const MAX_SUGGESTIONS = 4
export const SUGGESTIONS_COUNT = 3
export const MAX_CHIP_CHARS = 80

export interface SuggestionDecision {
  heading: string
  options: Array<{ label: string; prompt: string }>
}

export interface SuggestionResult {
  suggestions: string[]
  decision?: SuggestionDecision
}

function decisionText(value: unknown, limit: number, multiline = false): string {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (text.length > limit) return ''
  for (const char of text) {
    if (char.charCodeAt(0) < 32 && !(multiline && '\n\r\t'.includes(char))) return ''
  }
  return text
}

export function parseSuggestionDecision(raw: unknown): SuggestionDecision | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const row = raw as Record<string, unknown>
  const heading = decisionText(row.heading, 240)
  if (!heading || !Array.isArray(row.options) ||
    row.options.length < MIN_SUGGESTIONS || row.options.length > MAX_SUGGESTIONS) return undefined
  const seenLabels = new Set<string>()
  const seenPrompts = new Set<string>()
  const options: SuggestionDecision['options'] = []
  for (const option of row.options) {
    if (!option || typeof option !== 'object') return undefined
    const label = decisionText(option.label, MAX_CHIP_CHARS)
    const prompt = decisionText(option.prompt, 4000, true)
    if (!label || !prompt || seenLabels.has(label.toLowerCase()) || seenPrompts.has(prompt)) return undefined
    seenLabels.add(label.toLowerCase())
    seenPrompts.add(prompt)
    options.push({ label, prompt })
  }
  return { heading, options }
}

export const USE_SUGGESTIONS_LABEL = 'Use suggestions'

export const USE_SUGGESTIONS_TOOLTIP =
  'After each turn, show 3–4 clickable follow-up chips prepared by a suggestions-role agent. Not a second bot in the rail.'

/**
 * The two counts the contract allows, as the operator's choice (#1742). The
 * whole range, not a slice of it: a picker offering anything else would be
 * offering a number the server clamps away, and an operator who picks 5 and
 * sees 3 chips has been told a lie by the interface.
 */
export const SUGGESTIONS_COUNT_CHOICES = [MIN_SUGGESTIONS, MAX_SUGGESTIONS] as const

export const SUGGESTIONS_COUNT_LABEL = 'Chips per turn'

export const SUGGESTIONS_COUNT_TOOLTIP =
  'How many follow-up chips this seat asks for after each turn. The contract allows 3 or 4: a shorter list is an honest omission and a longer one is truncated, so asking for more never buys more.'

/** Requested chip count, clamped into the 3–4 contract. */
export function clampSuggestionsCount(value: unknown): number {
  // Match the server's int() behavior for user-supplied count strings:
  // partial parses such as "4garbage" and "4.9" are invalid, not requests for 4.
  // Numeric inputs may still be truncated, matching Python int(3.7) -> 3.
  let asked: number
  if (typeof value === 'number') {
    asked = value
  } else if (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())) {
    asked = Number(value.trim())
  } else {
    return SUGGESTIONS_COUNT
  }
  if (!Number.isFinite(asked)) return SUGGESTIONS_COUNT
  return Math.max(MIN_SUGGESTIONS, Math.min(MAX_SUGGESTIONS, Math.trunc(asked)))
}

/**
 * Shape-check one member list into bounded unique chips, or `null` when the
 * list breaks the contract. Empty members carry no chip; a non-string member
 * fails the payload rather than becoming a clickable chip.
 */
function cleanItems(items: unknown[]): string[] | null {
  // The contract rejects ANY non-string member, including elements beyond
  // the four visible chips; validating only until the display cap hid errors.
  if (items.some((item) => typeof item !== 'string')) return null
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    if (typeof item !== 'string') return null
    const chip = item.trim().replace(/\s+/g, ' ')
    if (!chip) continue
    const bounded = chip.length > MAX_CHIP_CHARS ? `${chip.slice(0, MAX_CHIP_CHARS - 1).trimEnd()}…` : chip
    const key = bounded.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(bounded)
    if (out.length >= MAX_SUGGESTIONS) break
  }
  return out
}

/**
 * Validate a suggestions payload against the strict JSON contract. Accepted:
 * `{"suggestions": [str, ...]}`, a bare JSON array of strings, and a JSON
 * string encoding either. Anything else is an honest omission.
 */
export function parseSuggestions(raw: unknown): string[] {
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text) return []
    let decoded: unknown
    try {
      decoded = JSON.parse(text) as unknown
    } catch {
      return []
    }
    return parseSuggestions(decoded)
  }
  let items: unknown
  if (Array.isArray(raw)) {
    items = raw
  } else if (raw !== null && typeof raw === 'object') {
    items = (raw as Record<string, unknown>)[SUGGESTIONS_KEY]
  } else {
    return []
  }
  if (!Array.isArray(items)) return []
  const chips = cleanItems(items)
  if (!chips || chips.length < MIN_SUGGESTIONS) return []
  return chips
}

/** Chips render only when the toggle is on and the list meets the contract. */
export function shouldShowSuggestionChips(opts: {
  enabled: boolean
  chips: readonly string[] | null | undefined
}): boolean {
  if (!opts.enabled) return false
  return parseSuggestions(opts.chips ?? []).length > 0
}

export function suggestionsUrl(
  agentId: string,
  mode: 'kickstart' | 'continue' = 'kickstart',
  conversationId?: string,
): string {
  const id = encodeURIComponent(agentId)
  const params = new URLSearchParams({ mode })
  const conversation = (conversationId || '').trim()
  if (conversation) params.set('conversation_id', conversation)
  return `/v1/agents/${id}/suggestions/?${params}`
}

export async function fetchAgentSuggestions(
  agentId: string,
  mode: 'kickstart' | 'continue' = 'kickstart',
  conversationId?: string,
): Promise<string[]> {
  const agent = (agentId || '').trim()
  if (!agent) return []
  try {
    const response = await fetch(suggestionsUrl(agent, mode, conversationId), {
      headers: { Accept: 'application/json' },
    })
    if (!response.ok) return []
    const body: unknown = await response.json()
    return parseSuggestions(body)
  } catch {
    return []
  }
}
