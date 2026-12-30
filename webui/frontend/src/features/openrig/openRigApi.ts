import { operateRemote } from '../../lib/api'

export interface OpenRigSeat {
  id: string
  name: string
  activity: string
  sessionStatus: string
  runtime: string
  automatic_pickup: boolean | null
  takesRequests: boolean | null
  logicalId?: string
  pod?: string
  role?: string
  kind?: string
  reportsTo?: string[]
  delegatesTo?: string[]
}

export interface OpenRigTeam {
  rig: string
  native_rig_id?: string
  seats: OpenRigSeat[]
  can_submit: boolean
  can_read: boolean
  lead?: string
  can_native_inbox?: boolean
  can_read_questions?: boolean
  can_answer_questions?: boolean
}

export interface OpenRigReceipt {
  qitem_id: string
  destination: string
  source: string
  state: string
  accepted: true
  answered: boolean
  result: string | null
  answered_by: string | null
  pickup: string
  delivery: string
  closure_reason?: string | null
  native_updated_at?: string | null
  terminal: boolean
  handoff: boolean
}

export interface OwnedRequest {
  request_id: string
  target: string
  dispatch_started: boolean
  receipt: OpenRigReceipt | null
  previous_answer?: OpenRigReceipt | null
  checked_at: string
}

export interface PendingRequest {
  request_id: string
  target: string
  prompt: string
  created_at: string
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null

export function receiptFrom(value: unknown, target: string): OpenRigReceipt | null {
  const r = record(value)
  if (!r || !/^qitem-[0-9a-f]{48}$/.test(String(r.qitem_id)) ||
    r.destination !== target || typeof r.source !== 'string' ||
    typeof r.state !== 'string' || r.accepted !== true ||
    typeof r.answered !== 'boolean' || typeof r.terminal !== 'boolean' ||
    typeof r.handoff !== 'boolean') return null
  if (r.answered && (r.state !== 'done' || r.closure_reason !== 'no-follow-on' ||
    r.answered_by !== target || typeof r.result !== 'string' || !r.result.trim())) return null
  return {
    qitem_id: String(r.qitem_id), destination: target, source: r.source, state: r.state,
    accepted: true, answered: r.answered,
    result: r.answered ? String(r.result) : null,
    answered_by: r.answered ? target : null,
    pickup: typeof r.pickup === 'string' ? r.pickup : 'unknown',
    delivery: typeof r.delivery === 'string' ? r.delivery : 'unknown',
    closure_reason: typeof r.closure_reason === 'string' ? r.closure_reason : null,
    native_updated_at: typeof r.native_updated_at === 'string' ? r.native_updated_at : null,
    terminal: r.terminal, handoff: r.handoff,
  }
}

function parseTeam(value: unknown): OpenRigTeam {
  const team = record(value)
  if (!team || typeof team.rig !== 'string' || !team.rig || !Array.isArray(team.seats) ||
    typeof team.can_submit !== 'boolean' || typeof team.can_read !== 'boolean') {
    throw new Error('OpenRig did not return a verified team.')
  }
  const seen = new Set<string>()
  const seats = team.seats.map(raw => {
    const r = record(raw)
    if (!r || typeof r.id !== 'string' || !r.id.endsWith('@' + team.rig) || seen.has(r.id)) {
      throw new Error('OpenRig returned an ambiguous seat.')
    }
    seen.add(r.id)
    return {
      id: r.id, name: typeof r.name === 'string' ? r.name : r.id,
      activity: typeof r.activity === 'string' ? r.activity : 'unknown',
      sessionStatus: typeof r.sessionStatus === 'string' ? r.sessionStatus : 'unknown',
      runtime: typeof r.runtime === 'string' ? r.runtime : 'unknown',
      automatic_pickup: typeof r.automatic_pickup === 'boolean' ? r.automatic_pickup : null,
      takesRequests: typeof r.takesRequests === 'boolean' ? r.takesRequests : null,
      logicalId: typeof r.logicalId === 'string' ? r.logicalId : undefined,
      pod: typeof r.pod === 'string' ? r.pod : undefined,
      role: typeof r.role === 'string' ? r.role : undefined,
      kind: typeof r.kind === 'string' ? r.kind : undefined,
      reportsTo: Array.isArray(r.reportsTo) ? r.reportsTo.filter(v => typeof v === 'string') : undefined,
      delegatesTo: Array.isArray(r.delegatesTo) ? r.delegatesTo.filter(v => typeof v === 'string') : undefined,
    }
  })
  return { rig: team.rig, native_rig_id: typeof team.native_rig_id === 'string' ? team.native_rig_id : undefined,
    seats, can_submit: team.can_submit, can_read: team.can_read,
    lead: typeof team.lead === 'string' ? team.lead : undefined,
    can_native_inbox: team.can_native_inbox === true,
    can_read_questions: team.can_read_questions === true,
    can_answer_questions: team.can_answer_questions === true }
}

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i

export function newRequestId(): string {
  // crypto.randomUUID needs a secure origin; the LAN UI may be HTTP.
  // getRandomValues is available on insecure localhost/LAN contexts.
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const h = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-')
}

export function recoveryKey(owner: string, remote: string): string {
  return 'oswarm-openrig-recovery-v1:' + JSON.stringify([owner, remote])
}

export function readSeatPreference(owner: string, remote: string): string {
  if (!owner) return ''
  try { return localStorage.getItem('oswarm-openrig-seat-v1:' + JSON.stringify([owner, remote])) || '' }
  catch { return '' }
}

export function writeSeatPreference(owner: string, remote: string, seat: string): void {
  if (!owner) return
  try {
    const key = 'oswarm-openrig-seat-v1:' + JSON.stringify([owner, remote])
    if (seat) localStorage.setItem(key, seat)
    else localStorage.removeItem(key)
  } catch { /* The current selection remains usable in memory. */ }
}

export function readRecovery(owner: string, remote: string): PendingRequest[] {
  if (!owner) return []
  try {
    const rows = JSON.parse(localStorage.getItem(recoveryKey(owner, remote)) || '[]')
    if (!Array.isArray(rows)) return []
    return rows.flatMap(value => {
      const r = record(value)
      return r && typeof r.request_id === 'string' && uuid.test(r.request_id) &&
        typeof r.target === 'string' && typeof r.prompt === 'string' &&
        typeof r.created_at === 'string'
        ? [{ request_id: r.request_id, target: r.target, prompt: r.prompt, created_at: r.created_at }] : []
    }).slice(0, 20)
  } catch { return [] }
}

export function writeRecovery(owner: string, remote: string, pending: PendingRequest[]): boolean {
  if (!owner) return false
  try {
    const key = recoveryKey(owner, remote)
    if (pending.length) localStorage.setItem(key, JSON.stringify(pending))
    else localStorage.removeItem(key)
    return true
  } catch { return false }
}

export async function readTeam(remote: string, signal?: AbortSignal): Promise<OpenRigTeam> {
  const r = await operateRemote(remote, { op: 'openrig-team' }, { timeoutMs: 20_000, signal })
  if (!r.ok) throw new Error(r.detail || 'OpenRig team unavailable.')
  return parseTeam(r.data)
}

export async function readSavedRequests(remote: string, signal?: AbortSignal): Promise<{ requests: OwnedRequest[]; older: boolean }> {
  const r = await operateRemote(remote, { op: 'openrig-requests' }, { timeoutMs: 20_000, signal })
  if (!r.ok) throw new Error(r.detail || 'OpenRig receipts unavailable.')
  const payload = record(r.data)
  if (!payload || !Array.isArray(payload.requests)) throw new Error('OpenRig did not return saved receipts.')
  const requests = payload.requests.map(raw => {
    const row = record(raw)
    if (!row || typeof row.request_id !== 'string' || !uuid.test(row.request_id) ||
      typeof row.target !== 'string' || typeof row.checked_at !== 'string') {
      throw new Error('OpenRig returned an invalid saved receipt.')
    }
    const receipt = row.receipt == null ? null : receiptFrom(row.receipt, row.target)
    if (row.receipt != null && !receipt) throw new Error('OpenRig returned an invalid saved receipt.')
    return { request_id: row.request_id, target: row.target, dispatch_started: row.dispatch_started === true,
      receipt, previous_answer: receiptFrom(row.previous_answer, row.target), checked_at: row.checked_at }
  })
  return { requests, older: payload.older === true }
}

export async function submitRequest(remote: string, intent: PendingRequest, signal?: AbortSignal): Promise<OpenRigReceipt> {
  const r = await operateRemote(remote, { op: 'openrig-submit', request_id: intent.request_id,
    target: intent.target, prompt: intent.prompt }, { timeoutMs: 20_000, signal })
  if (!r.ok) throw new Error(r.detail || 'OpenRig submission unconfirmed.')
  const receipt = receiptFrom(r.data, intent.target)
  if (!receipt) throw new Error('OpenRig submission unconfirmed. Check the same request.')
  return receipt
}

export async function refreshRequest(remote: string, request: Pick<OwnedRequest, 'request_id'|'target'>,
  signal?: AbortSignal): Promise<OpenRigReceipt> {
  const r = await operateRemote(remote, { op: 'openrig-result', request_id: request.request_id,
    target: request.target }, { timeoutMs: 20_000, signal })
  if (!r.ok) throw new Error(r.detail || 'OpenRig result unavailable.')
  const receipt = receiptFrom(r.data, request.target)
  if (!receipt) throw new Error('OpenRig result unavailable.')
  return receipt
}

export interface OpenRigNativeItem {
  qitem_id: string
  seat: string
  state: string
  summary: string
  direction: 'received' | 'sent'
  updated_at: string
  terminal: boolean
}
export interface OpenRigQuestion {
  qitem_id: string
  from: string
  kind: string
  revision: string
  summary: string
  body: string
  detail: string
  questions: Array<{ id: string; question: string; options: Array<{ id: string; label: string }> }>
  answered: string[]
  can_answer: boolean
}

export async function readNativeInbox(remote: string, signal?: AbortSignal): Promise<{items: OpenRigNativeItem[]; truncated: boolean | null}> {
  const response = await operateRemote(remote, {op:'openrig-inbox'}, {timeoutMs:20_000,signal})
  const data = record(response.data)
  if (!response.ok || !data || !Array.isArray(data.items)) throw new Error(response.detail || 'Native inbox unavailable.')
  return {items: data.items.map(raw => {
    const item=record(raw)
    if (!item || typeof item.qitem_id !== 'string' || typeof item.seat !== 'string' || typeof item.state !== 'string' ||
      typeof item.summary !== 'string' || typeof item.updated_at !== 'string' || typeof item.terminal !== 'boolean' ||
      (item.direction !== 'received' && item.direction !== 'sent')) throw new Error('Invalid native queue receipt.')
    return { qitem_id:item.qitem_id, seat:item.seat, state:item.state, summary:item.summary,
      updated_at:item.updated_at, terminal:item.terminal, direction:item.direction }
  }), truncated:typeof data.truncated==='boolean'?data.truncated:null}
}

export async function readNativeQuestions(remote: string, signal?: AbortSignal): Promise<{items:OpenRigQuestion[]; more:boolean}> {
  const response=await operateRemote(remote,{op:'openrig-questions'},{timeoutMs:20_000,signal})
  const data=record(response.data)
  if (!response.ok || !data || !Array.isArray(data.items)) throw new Error(response.detail || 'Native questions unavailable.')
  return {items:data.items.map(raw => {
    const item=record(raw)
    if (!item || typeof item.qitem_id!=='string' || typeof item.from!=='string' || typeof item.kind!=='string' ||
      typeof item.revision!=='string' || typeof item.summary!=='string' || typeof item.body!=='string' ||
      typeof item.detail!=='string' || typeof item.can_answer!=='boolean' || !Array.isArray(item.questions) ||
      !Array.isArray(item.answered) || item.answered.some(v=>typeof v!=='string')) throw new Error('Invalid native question.')
    const questions=item.questions.map(rawQ=>{
      const q=record(rawQ)
      if(!q || typeof q.id!=='string' || typeof q.question!=='string' || !Array.isArray(q.options)) throw new Error('Invalid native question options.')
      const options=q.options.map(rawO=>{
        const o=record(rawO)
        if(!o || typeof o.id!=='string' || typeof o.label!=='string') throw new Error('Invalid native question choice.')
        return {id:o.id,label:o.label}
      })
      return {id:q.id,question:q.question,options}
    })
    return {qitem_id:item.qitem_id, from:item.from, kind:item.kind, revision:item.revision,summary:item.summary,
      body:item.body, detail:item.detail, questions, answered:item.answered, can_answer:item.can_answer}
  }), more:data.more===true}
}

export async function answerNativeQuestion(remote:string, question:OpenRigQuestion,
  answer:{question_id:string; option_id:string} | {words:string}, signal?:AbortSignal):Promise<string>{
  const response=await operateRemote(remote,{op:'openrig-answer',qitem_id:question.qitem_id,revision:question.revision,...answer},
    {timeoutMs:20_000,signal})
  const data=record(response.data)
  if (!response.ok || !data || data.qitem_id!==question.qitem_id || typeof data.outcome!=='string' ||
    !['answered','recorded','already-recorded'].includes(data.outcome)) {
    throw new Error(response.detail || 'Answer unconfirmed; refresh before making a new decision.')
  }
  return data.outcome
}
