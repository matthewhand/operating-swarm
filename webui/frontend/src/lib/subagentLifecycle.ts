/**
 * #2559 — harness wording for one-shot subagent fan-out.
 * Twin of `src/swarm/core/subagent_lifecycle.py`. The LLM never writes these.
 */

export const SUBAGENT_LIFECYCLE_TYPE = 'subagent_lifecycle' as const

export type SubagentLifecyclePhase = 'started' | 'finished' | 'failed' | 'cancelled'

export interface CollapsedToolCall {
  name: string
  label?: string
  output?: string
}

export interface SubagentLifecycleChildEvent {
  kind: 'tool' | 'output' | 'result'
  name?: string
  text?: string
  output?: string
}

export interface SubagentLifecycleChild {
  id: string
  name: string
  prompt?: string
  result?: string
  status?: string
  events?: SubagentLifecycleChildEvent[]
  startedAt?: number
  finishedAt?: number
}

export interface SubagentLifecycleEvent {
  type: typeof SUBAGENT_LIFECYCLE_TYPE
  phase: SubagentLifecyclePhase
  names: string[]
  ids: string[]
  text: string
  parentId?: string
  toolSummary?: {
    text: string
    details: CollapsedToolCall[]
  }
  children?: SubagentLifecycleChild[]
}

export interface SubagentLifecycleRegistration {
  id: string
  name: string
  parentAgentId?: string
  status: string
  prompt?: string
  result?: string
  events?: SubagentLifecycleChildEvent[]
  summary?: string
  startedAt?: number
  finishedAt?: number
  [key: string]: unknown
}

const TOOL_LABELS: Record<string, string> = {
  write_file: 'Edited a file',
  edit_file: 'Edited a file',
  apply_patch: 'Edited a file',
  str_replace: 'Edited a file',
  create_file: 'Edited a file',
  run_command: 'ran commands',
  shell: 'ran commands',
  shell_command: 'ran commands',
  bash: 'ran commands',
  execute: 'ran commands',
  read_file: 'Read a file',
  read: 'Read a file',
  search: 'Searched',
  grep: 'Searched',
  web_search: 'Searched the web',
}

export function joinEnglish(names: string[]): string {
  const cleaned = names.map((name) => String(name || '').trim()).filter(Boolean)
  if (cleaned.length === 0) return ''
  if (cleaned.length === 1) return cleaned[0]
  if (cleaned.length === 2) return `${cleaned[0]} and ${cleaned[1]}`
  return `${cleaned.slice(0, -1).join(', ')} and ${cleaned[cleaned.length - 1]}`
}

export function startedWorkingLine(names: string[]): string {
  const joined = joinEnglish(names)
  return joined ? `${joined} started working` : 'started working'
}

export function finishedLine(names: string[], failed = false, cancelled = false): string {
  const joined = joinEnglish(names)
  const tail = cancelled ? 'cancelled' : failed ? 'failed' : 'finished'
  return joined ? `${joined} ${tail}` : tail
}

export function toolCallLabel(name: string): string {
  const raw = String(name || '').trim()
  if (!raw) return ''
  const key = raw.toLowerCase().replace(/-/g, '_')
  if (TOOL_LABELS[key]) return TOOL_LABELS[key]
  const pretty = raw.replace(/[_-]/g, ' ').trim()
  return pretty ? pretty[0].toUpperCase() + pretty.slice(1) : ''
}

export function collapseToolCalls(names: string[]): string {
  const labels: string[] = []
  const seen = new Set<string>()
  for (const raw of names) {
    const label = toolCallLabel(raw)
    if (!label || seen.has(label)) continue
    seen.add(label)
    labels.push(label)
  }
  if (labels.length === 0) return ''
  if (labels[0] && labels[0][0] === labels[0][0].toLowerCase()) {
    labels[0] = labels[0][0].toUpperCase() + labels[0].slice(1)
  }
  return labels.join(', ')
}

function parseChildEvents(raw: unknown): SubagentLifecycleChildEvent[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const events: SubagentLifecycleChildEvent[] = []
  for (const item of raw) {
    const row = asRecord(item)
    if (!row) continue
    const kind = String(row.kind || '').trim()
    if (kind !== 'tool' && kind !== 'output' && kind !== 'result') continue
    events.push({
      kind,
      name: row.name ? String(row.name) : undefined,
      text: row.text ? String(row.text) : undefined,
      output: row.output ? String(row.output) : undefined,
    })
  }
  return events.length > 0 ? events : undefined
}

function parseChildren(raw: unknown): SubagentLifecycleChild[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const children: SubagentLifecycleChild[] = []
  for (const item of raw) {
    const row = asRecord(item)
    if (!row) continue
    const id = String(row.id || '').trim()
    if (!id) continue
    const name = String(row.name || '').trim() || id
    const prompt = String(row.prompt || '').trim() || undefined
    const result = String(row.result || '').trim() || undefined
    const status = String(row.status || '').trim() || undefined
    const events = parseChildEvents(row.events)
    const startedAt = epochMs(row.startedAt ?? row.started_at)
    const finishedAt = epochMs(row.finishedAt ?? row.finished_at)
    children.push({
      id,
      name,
      ...(prompt ? { prompt } : {}),
      ...(result ? { result } : {}),
      ...(status ? { status } : {}),
      ...(events ? { events } : {}),
      ...(startedAt ? { startedAt } : {}),
      ...(finishedAt ? { finishedAt } : {}),
    })
  }
  return children.length > 0 ? children : undefined
}

/**
 * Rows for the #2558 run store. The harness sentence stays on the chat line.
 * A child's result is its own output, never "Research finished".
 */
export function registrationsForLifecycle(
  event: SubagentLifecycleEvent,
  now: number,
  fallbackParentId = '',
): SubagentLifecycleRegistration[] {
  const parent = String(event.parentId || fallbackParentId || '').trim() || undefined
  const running = event.phase === 'started'
  const status =
    event.phase === 'started'
      ? 'running'
      : event.phase === 'failed'
        ? 'failed'
        : event.phase === 'cancelled'
          ? 'cancelled'
          : 'completed'
  const supplied = (event.children ?? []).filter((child) => child.id)
  const rows: SubagentLifecycleChild[] =
    supplied.length > 0
      ? supplied
      : event.ids.map((id, index) => ({ id, name: event.names[index] || id }))
  return rows.map((child) => {
    const prompt = String(child.prompt || '').trim() || undefined
    const result = String(child.result || '').trim() || undefined
    const startedAt = child.startedAt || (running ? now : undefined)
    const finishedAt = child.finishedAt || (running ? undefined : now)
    return {
      id: child.id,
      name: child.name || child.id,
      ...(parent ? { parentAgentId: parent } : {}),
      status: child.status || status,
      ...(prompt ? { prompt } : {}),
      ...(result ? { result, summary: result } : {}),
      ...(child.events && child.events.length > 0 ? { events: child.events } : {}),
      ...(startedAt ? { startedAt } : {}),
      ...(finishedAt ? { finishedAt } : {}),
    }
  })
}

function epochMs(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n) || n <= 0) return undefined
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

/** Consecutive finished (or failed) harness lines collapse into one row. */
export function mergeFinishedLifecycle(
  current: SubagentLifecycleEvent,
  incoming: SubagentLifecycleEvent,
): SubagentLifecycleEvent | null {
  if (current.phase !== incoming.phase) return null
  if (
    incoming.phase !== 'finished' &&
    incoming.phase !== 'failed' &&
    incoming.phase !== 'cancelled'
  ) {
    return null
  }
  const ids = [...current.ids]
  const names = [...current.names]
  incoming.ids.forEach((id, index) => {
    if (!id || ids.includes(id)) return
    ids.push(id)
    names.push(incoming.names[index] || id)
  })
  const children = [...(current.children ?? [])]
  for (const child of incoming.children ?? []) {
    if (!child.id || children.some((row) => row.id === child.id)) continue
    children.push(child)
  }
  const failed = incoming.phase === 'failed'
  const cancelled = incoming.phase === 'cancelled'
  return {
    ...current,
    ids,
    names,
    text: finishedLine(names, failed, cancelled),
    toolSummary: incoming.toolSummary || current.toolSummary,
    parentId: incoming.parentId || current.parentId,
    ...(children.length > 0 ? { children } : {}),
  }
}

export function parseSubagentLifecycle(value: unknown): SubagentLifecycleEvent | null {
  let raw: unknown = value
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text.startsWith('{')) return null
    try {
      raw = JSON.parse(text) as unknown
    } catch {
      return null
    }
  }
  const obj = asRecord(raw)
  if (!obj) return null
  const type = String(obj.type || '').trim()
  if (type && type !== SUBAGENT_LIFECYCLE_TYPE) return null
  const phaseRaw = String(obj.phase || '').trim()
  if (
    phaseRaw !== 'started' &&
    phaseRaw !== 'finished' &&
    phaseRaw !== 'failed' &&
    phaseRaw !== 'cancelled'
  ) {
    return null
  }
  const names = Array.isArray(obj.names)
    ? obj.names.map((name) => String(name || '').trim()).filter(Boolean)
    : []
  const ids = Array.isArray(obj.ids)
    ? obj.ids.map((id) => String(id || '').trim()).filter(Boolean)
    : []
  if (names.length === 0 && ids.length === 0) return null
  const failed = phaseRaw === 'failed'
  const cancelled = phaseRaw === 'cancelled'
  const text =
    String(obj.text || '').trim() ||
    (phaseRaw === 'started'
      ? startedWorkingLine(names)
      : finishedLine(names, failed, cancelled))
  const parentId = String(obj.parentId || obj.parent_id || '').trim() || undefined
  const toolRaw = asRecord(obj.toolSummary || obj.tool_summary)
  let toolSummary: SubagentLifecycleEvent['toolSummary']
  if (toolRaw) {
    const detailsRaw = Array.isArray(toolRaw.details) ? toolRaw.details : []
    const details = detailsRaw
      .map((item) => asRecord(item))
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .map((item) => ({
        name: String(item.name || '').trim(),
        label: item.label ? String(item.label) : undefined,
        output: item.output ? String(item.output) : undefined,
      }))
      .filter((item) => item.name)
    const summaryText =
      String(toolRaw.text || '').trim() || collapseToolCalls(details.map((item) => item.name))
    if (summaryText) toolSummary = { text: summaryText, details }
  }
  const children = parseChildren(obj.children)
  return {
    type: SUBAGENT_LIFECYCLE_TYPE,
    phase: phaseRaw,
    names,
    ids,
    text,
    parentId,
    toolSummary,
    ...(children ? { children } : {}),
  }
}
