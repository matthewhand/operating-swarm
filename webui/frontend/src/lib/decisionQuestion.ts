/**
 * Parse an agent-emitted ```question fence into a user-answerable card.
 * Distinct from one-way System pills (config intel; not replyable).
 */

export type QuestionTerminalState = 'answered' | 'cancelled' | 'timed_out' | 'interrupted'

export interface DecisionQuestion {
  id: string
  ask: string
  choices: string[]
  other: string
  kind?: 'team_setup'
  managed?: boolean
  turnId?: string
}

// Scan complete top-level fences so examples inside Markdown code stay code.
function questionFence(text: string) {
  const rules = /^ {0,3}(`{3,}|~{3,})([^\n]*)\n/gm
  let opening: RegExpExecArray | null
  while ((opening = rules.exec(text))) {
    const marker = opening[1]
    const close = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \t]*$`, 'gm')
    close.lastIndex = rules.lastIndex
    const closing = close.exec(text)
    if (!closing) break
    const start = rules.lastIndex
    rules.lastIndex = close.lastIndex
    if (opening[2].trim().toLowerCase() === 'question') {
      return { start: opening.index, end: close.lastIndex, body: text.slice(start, closing.index).trim() }
    }
  }
  return null
}

export function questionFromPayload(raw: {
  id?: unknown
  ask?: unknown
  choices?: unknown
  other?: unknown
}, allowFreeform = false): DecisionQuestion | null {
  const ask = typeof raw?.ask === 'string' ? raw.ask.trim() : ''
  if (!ask || !Array.isArray(raw.choices)) return null
  if (raw.choices.some(item => typeof item !== 'string' || !item.trim())) return null
  const choices = [...new Set(raw.choices.map((item: string) => item.trim()))]
  if (!choices.length && !allowFreeform) return null
  return {
    id: String(raw.id || 'q').trim() || 'q',
    ask,
    choices,
    other: String(raw.other || 'Other').trim() || 'Other',
    ...('kind' in raw && raw.kind === 'team_setup' && raw.id === 'team-setup' &&
      choices.length === 2 && choices[0] === 'Collaborate freely' && choices[1] === 'Sequential handoffs'
      ? { kind: 'team_setup' as const } : {}),
  }
}

export function presentDecisionQuestion(text: string) {
  const fence = questionFence(text)
  if (!fence) return { text, question: null }
  let question: DecisionQuestion | null = null
  let prose = fence.body
  try {
    const raw = JSON.parse(fence.body)
    question = questionFromPayload(raw)
    if (!question) prose = typeof raw?.ask === 'string' ? raw.ask : 'Question unavailable.'
  } catch {
    // Older agents sometimes fenced an ordinary prose question.
  }
  const replacement = question ? '' : prose.replace(/\s+/g, ' ').replace(/[\\`*_[\]<>~]/g, '\\$&')
  return { question, text: (text.slice(0, fence.start) + replacement + text.slice(fence.end)).trim() }
}

export function parseDecisionQuestion(text: string): DecisionQuestion | null {
  return presentDecisionQuestion(text).question
}

export function stripDecisionQuestion(text: string): string {
  return presentDecisionQuestion(text).text
}


export type DecisionStatus = {
  state: 'pending' | 'answered' | 'dismissed' | 'replaced'
  version: string
  answer?: string
}

export function parseDecisionStatus(raw: unknown): DecisionStatus | undefined {
  const row = raw as DecisionStatus | null
  if (!row || !['pending', 'answered', 'dismissed', 'replaced'].includes(row.state) ||
      typeof row.version !== 'string' || !/^[a-f0-9]{64}$/.test(row.version)) return
  return { state: row.state, version: row.version, ...(typeof row.answer === 'string' ? { answer: row.answer } : {}) }
}
