import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { CircleCheck, Clock3, Layers3, Plus, RefreshCw, Send, TriangleAlert } from 'lucide-react'
import {
  newRequestId, readRecovery, readSavedRequests, readTeam, refreshRequest, submitRequest, writeRecovery, readSeatPreference, writeSeatPreference,
  type OpenRigReceipt, type OpenRigTeam, type OwnedRequest, type PendingRequest,
} from './openRigApi'
import { OpenRigHumanQuestions, OpenRigNativeInbox, OpenRigTopology } from './OpenRigWorkspacePanels'
import './openrig.css'

export interface OpenRigQueueProps {
  remote: string
  owner: string
  blocked?: string
  onSettings?: () => void
}

function message(error: unknown) {
  return error instanceof Error ? error.message : 'OpenRig operation could not be confirmed.'
}

function stateLabel(row: OwnedRequest) {
  if (!row.receipt) return row.dispatch_started ? 'Unconfirmed' : 'Not submitted'
  if (row.receipt.answered) return 'Answered'
  return ({
    pending: 'Accepted · Pending',
    'in-progress': 'In progress',
    blocked: 'Blocked',
    done: 'Closed without answer',
    canceled: 'Cancelled',
    failed: 'Failed',
    denied: 'Denied',
    'handed-off': 'Handed off',
  } as Record<string, string>)[row.receipt.state] || row.receipt.state
}

function mergeReceipt(rows: OwnedRequest[], request: Pick<OwnedRequest, 'request_id' | 'target'>, receipt: OpenRigReceipt): OwnedRequest[] {
  const previous = rows.find(r => r.request_id === request.request_id)
  const previousAt = previous?.receipt?.native_updated_at
  const nextAt = receipt.native_updated_at
  if (previousAt && nextAt && Date.parse(nextAt) < Date.parse(previousAt)) return rows
  const updated: OwnedRequest = {
    request_id: request.request_id, target: request.target, dispatch_started: true, receipt,
    previous_answer: previous?.receipt?.answered && !receipt.answered ? previous.receipt : previous?.previous_answer,
    checked_at: new Date().toISOString(),
  }
  return [updated, ...rows.filter(r => r.request_id !== updated.request_id)]
}

export function OpenRigQueue({ remote, owner, blocked = '', onSettings }: OpenRigQueueProps) {
  const [team, setTeam] = useState<OpenRigTeam | null>(null)
  const [rows, setRows] = useState<OwnedRequest[]>([])
  const [older, setOlder] = useState(false)
  const [teamError, setTeamError] = useState('')
  const [listError, setListError] = useState('')
  const [loadingTeam, setLoadingTeam] = useState(true)
  const [loadingList, setLoadingList] = useState(true)
  const [selected, setSelected] = useState(() => readSeatPreference(owner, remote))
  const [prompt, setPrompt] = useState('')
  const promptRef = useRef('')
  const [composerOpen, setComposerOpen] = useState(false)
  const initialized = useRef(false)
  const [pending, setPending] = useState<PendingRequest[]>(() => readRecovery(owner, remote))
  const pendingRef = useRef(pending)
  const [busy, setBusy] = useState('')
  const busyRef = useRef('')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const abort = useRef<AbortController | null>(null)
  const mounted = useRef(false)

  const updateRecovery = useCallback((next: PendingRequest[]) => {
    pendingRef.current = next
    setPending(next)
    if (!writeRecovery(owner, remote, next)) setNotice('Browser recovery storage is unavailable. Keep this view open to check this request.')
  }, [owner, remote])

  const reloadTeam = useCallback(async (signal?: AbortSignal) => {
    if (!owner) return
    setLoadingTeam(true); setTeamError('')
    try {
      const next = await readTeam(remote, signal)
      if (!signal?.aborted) {
        setTeam(next)
        setSelected(old => {
          if (next.seats.some(s => s.id === old && s.takesRequests !== false)) return old
          writeSeatPreference(owner, remote, '')
          return ''
        })
      }
    } catch (err) {
      if (!signal?.aborted) { setTeam(null); setTeamError(message(err)) }
    } finally { if (!signal?.aborted) setLoadingTeam(false) }
  }, [owner, remote])

  const reloadList = useCallback(async (signal?: AbortSignal) => {
    if (!owner) return
    setLoadingList(true); setListError('')
    try {
      const next = await readSavedRequests(remote, signal)
      if (signal?.aborted) return
      setRows(next.requests); setOlder(next.older)
      if (!initialized.current) {
        initialized.current = true
        setComposerOpen(next.requests.length === 0 && pendingRef.current.length === 0)
      }
      const accepted = new Set(next.requests.filter(r => r.receipt?.accepted).map(r => r.request_id))
      const remaining = pendingRef.current.filter(p => !accepted.has(p.request_id))
      if (remaining.length !== pendingRef.current.length) updateRecovery(remaining)
    } catch (err) {
      if (!signal?.aborted) setListError(message(err))
    } finally { if (!signal?.aborted) setLoadingList(false) }
  }, [owner, remote, updateRecovery])

  useEffect(() => {
    mounted.current = true
    abort.current = new AbortController()
    void reloadTeam(abort.current.signal)
    void reloadList(abort.current.signal)
    return () => { mounted.current = false; abort.current?.abort() }
  }, [reloadTeam, reloadList])

  const start = (id: string) => {
    if (busyRef.current) return false
    busyRef.current = id; setBusy(id); setError(''); setNotice('')
    return true
  }
  const finish = () => { busyRef.current = ''; if (mounted.current) setBusy('') }

  const submit = async (intent: PendingRequest) => {
    if (blocked || !owner || !team?.can_submit || !start(intent.request_id)) return
    if (!pendingRef.current.some(p => p.request_id === intent.request_id)) {
      updateRecovery([intent, ...pendingRef.current])
    }
    try {
      const receipt = await submitRequest(remote, intent, abort.current?.signal)
      if (!mounted.current) return
      setRows(old => mergeReceipt(old, intent, receipt))
      updateRecovery(pendingRef.current.filter(p => p.request_id !== intent.request_id))
      if (promptRef.current === intent.prompt) { promptRef.current = ''; setPrompt(''); setComposerOpen(false) }
      setNotice('OpenRig confirmed the request. The queue status is separate from its answer.')
    } catch (err) {
      if (mounted.current) setError(message(err) + ' The same request ID is kept for recovery; nothing is sent again automatically.')
    } finally { finish() }
  }

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (!selected || !prompt.trim() || !team?.can_submit || blocked || pendingRef.current.length >= 20 || busyRef.current) return
    if (pendingRef.current.some(p => p.target === selected && p.prompt === prompt)) {
      setError("That same request is unconfirmed. Check its card or retry the same request ID."); return
    }
    if (new TextEncoder().encode(prompt).length > 32000) {
      setError('Enter a request of up to 32,000 UTF-8 bytes.')
      return
    }
    try {
      void submit({ request_id: newRequestId(), target: selected, prompt, created_at: new Date().toISOString() })
    } catch { setError('Secure request ID generation is unavailable. No request was sent.') }
  }

  const refresh = async (request: Pick<OwnedRequest, 'request_id' | 'target'>) => {
    if (!owner || !team?.can_read || !start(request.request_id)) return
    try {
      const receipt = await refreshRequest(remote, request, abort.current?.signal)
      if (!mounted.current) return
      setRows(old => mergeReceipt(old, request, receipt))
      if (pendingRef.current.some(p => p.request_id === request.request_id)) {
        updateRecovery(pendingRef.current.filter(p => p.request_id !== request.request_id))
      }
    } catch (err) { if (mounted.current) setError(message(err)) }
    finally { finish() }
  }

  const seat = team?.seats.find(s => s.id === selected)
  const known = new Set(rows.map(r => r.request_id))
  const localRows: OwnedRequest[] = pending.filter(p => !known.has(p.request_id)).map(p => ({
    request_id: p.request_id, target: p.target, dispatch_started: true, receipt: null, checked_at: p.created_at,
  }))
  const all = [...localRows, ...rows]
  const active = all.filter(r => !r.receipt?.terminal)
  const finished = all.filter(r => r.receipt?.terminal)

  const renderCard = (row: OwnedRequest) => {
    const recovery = pending.find(p => p.request_id === row.request_id)
    const receipt = row.receipt
    return <article className="os-openrig-card" key={row.request_id} data-testid="openrig-request-card">
      <div className="os-openrig-card-heading">
        <div className="min-w-0">
          <strong>{row.target}</strong>
          <p className="os-openrig-muted">Checked {new Date(row.checked_at).toLocaleString()}</p>
        </div>
        <span className={receipt?.answered ? 'os-openrig-badge good' : receipt?.terminal ? 'os-openrig-badge' : receipt?.state === 'blocked' ? 'os-openrig-badge warn' : 'os-openrig-badge active'}>
          {receipt?.answered ? <CircleCheck size={15} aria-hidden /> : <Clock3 size={15} aria-hidden />}
          {stateLabel(row)}
        </span>
      </div>
      {recovery && <p className="os-openrig-preview">{recovery.prompt}</p>}
      {receipt && <div className="os-openrig-meta">
        {receipt.pickup !== 'unknown' && <span>Pickup: {receipt.pickup}</span>}
        {receipt.delivery === 'failed' && <span className="os-openrig-warn">Automatic wake failed</span>}
        {receipt.handoff && <span>Handed off · no answer here</span>}
      </div>}
      {receipt?.answered && <div className="os-openrig-result" aria-label="Native answer">
        <div className="os-openrig-muted">Answer from {receipt.answered_by}</div>
        <div>{receipt.result}</div>
      </div>}
      {row.previous_answer?.answered && !receipt?.answered && <details>
        <summary>Previous answer (request reopened)</summary>
        <p className="os-openrig-preview">{row.previous_answer.result}</p>
      </details>}
      <div className="os-openrig-actions">
        <button type="button" className="btn btn-sm btn-outline" onClick={() => void refresh(row)}
          disabled={Boolean(busy) || !team?.can_read} aria-label={'Refresh request ' + row.request_id}>
          <RefreshCw size={15} aria-hidden /> Check status
        </button>
        {recovery && <button type="button" className="btn btn-sm btn-outline"
          disabled={Boolean(busy || blocked) || !team?.can_submit}
          onClick={() => void submit(recovery)}>Retry same request</button>}
        <details className="os-openrig-reference"><summary>Receipt ID</summary>
          <code>{receipt?.qitem_id || row.request_id}</code>
        </details>
      </div>
    </article>
  }

  if (!owner) return <section className="os-openrig-board"><p role="status">Sign in as the assigned OpenRig operator.</p>
    {onSettings && <button type="button" className="btn btn-outline" onClick={onSettings}>Remote settings</button>}</section>

  return <section className="os-openrig-board" aria-label="OpenRig native queue">
    <header className="os-openrig-header">
      <div><p className="os-openrig-kicker"><Layers3 size={15} aria-hidden /> Native queue</p>
        <h1>{team?.rig || 'OpenRig'} <span className="os-openrig-muted">{team ? 'rig' : ''}</span></h1>
        <p className="os-openrig-muted">Submit work to an exact native seat and follow the same request to its result.</p>
      </div>
      <button type="button" className="btn btn-sm btn-outline" disabled={loadingTeam || loadingList || Boolean(busy)}
        onClick={() => { void reloadTeam(abort.current?.signal); void reloadList(abort.current?.signal) }}>
        <RefreshCw size={16} aria-hidden /> Refresh
      </button>
    </header>
    {teamError && <div role="alert" className="os-openrig-alert">
      <TriangleAlert size={18} aria-hidden /><span>{teamError}</span>
      {onSettings && <button type="button" className="btn btn-sm btn-outline" onClick={onSettings}>Remote settings</button>}
    </div>}
    {loadingTeam && <p role="status" className="os-openrig-muted">Reading the native rig…</p>}
    {team?.can_read_questions && <OpenRigHumanQuestions key={"questions-"+remote} remote={remote} />}
    {team && !team.can_submit && <p role="status" className="os-openrig-muted">This grant does not offer native queue submission.</p>}
    {team && team.can_submit && !composerOpen && <button type="button" className="btn btn-primary os-openrig-new"
      disabled={!team.can_submit || Boolean(blocked)} onClick={() => setComposerOpen(true)}>
      <Plus size={18} aria-hidden /> New request</button>}
    {team && team.can_submit && composerOpen && <form className="os-openrig-submit" onSubmit={handleSubmit}>
      <div className="os-openrig-form-title"><h2>New request</h2><span className="os-openrig-muted">{team.seats.length} native seats</span>
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => setComposerOpen(false)}>Hide form</button></div>
      {!team.can_submit && <p role="status" className="os-openrig-muted">This grant does not offer native queue submission.</p>}
      <label htmlFor="openrig-seat">Destination seat</label>
      <select id="openrig-seat" className="select select-bordered" value={selected} onChange={e => { setSelected(e.target.value); writeSeatPreference(owner, remote, e.target.value) }}>
        <option value="">Choose exact native seat</option>
        {team.seats.map(s => <option key={s.id} value={s.id} disabled={s.takesRequests === false}>
          {s.name}{s.role ? ' · ' + s.role : ''}{s.automatic_pickup === false ? ' · manual pickup' : ''}{s.takesRequests === false ? ' · unavailable' : ''}
        </option>)}
      </select>
      {seat && <div className="os-openrig-seat-details">
        <strong>{seat.id}</strong>
        <div className="os-openrig-meta">
          {seat.pod && <span>Pod: {seat.pod}</span>}
          {seat.role && <span>Role: {seat.role}</span>}
          {seat.runtime !== 'unknown' && <span>Runtime: {seat.runtime}</span>}
          <span>Activity: {seat.activity}</span>
          <span>Session: {seat.sessionStatus}</span>
        </div>
        {seat.automatic_pickup === false && <p className="os-openrig-warn">Terminal seat. An accepted request must be picked up manually.</p>}
      </div>}
      <label htmlFor="openrig-prompt">Request</label>
      <textarea id="openrig-prompt" className="textarea textarea-bordered" rows={4} value={prompt}
        placeholder="Describe the work and the result you expect." onChange={e => { promptRef.current = e.target.value; setPrompt(e.target.value) }} />
      <div className="os-openrig-actions">
        <button type="submit" className="btn btn-primary" disabled={!team.can_submit || !seat || seat.takesRequests === false ||
          !prompt.trim() || Boolean(busy || blocked) || pending.length >= 20 || pending.some(p => p.target === selected && p.prompt === prompt)}>
          <Send size={16} aria-hidden /> Submit request
        </button>
        <small className="os-openrig-muted">A queue receipt is not a completed answer.</small>
      </div>
      {blocked && <p role="status">{blocked}</p>}
      {pending.some(p => p.target === selected && p.prompt === prompt) && <p role="status">This exact request is awaiting confirmation. Check its card or retry the same ID.</p>}
      {pending.length >= 20 && <p role="status">Check outstanding submission receipts before adding more requests.</p>}
    </form>}
    {error && <p role="alert" className="os-openrig-error">{error}</p>}
    {notice && <p role="status" className="os-openrig-notice">{notice}</p>}
    {listError && <p role="alert" className="os-openrig-error">{listError}</p>}
    {loadingList && <p role="status" className="os-openrig-muted">Reading your saved requests…</p>}
    <section className="os-openrig-group" aria-label="Active requests">
      <h2>Active <span>{active.length}</span></h2>
      {active.length ? active.map(renderCard) : !loadingList && <p className="os-openrig-muted">No active requests.</p>}
    </section>
    <section className="os-openrig-group" aria-label="Finished requests">
      <h2>Finished <span>{finished.length}</span></h2>
      {finished.length ? finished.map(renderCard) : !loadingList && <p className="os-openrig-muted">No finished requests.</p>}
      {older && <p className="os-openrig-muted">Showing the latest 100 stored receipts. Older native work is not included.</p>}
    </section>
    {team && <OpenRigTopology team={team} />}
    {team?.can_native_inbox && <OpenRigNativeInbox key={"inbox-"+remote} remote={remote}
      excluded={new Set(rows.flatMap(r=>r.receipt?[r.receipt.qitem_id]:[]))} />}
    {team?.native_rig_id && <details className="os-openrig-reference"><summary>Native rig details</summary>
      <code>{team.native_rig_id}</code>
    </details>}
  </section>
}
