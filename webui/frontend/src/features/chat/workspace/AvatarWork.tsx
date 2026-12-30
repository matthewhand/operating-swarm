import { useEffect, useRef, useState } from 'react'
import { Plus, RefreshCw } from 'lucide-react'
import { fetchAsOwner, readApiJson } from '../../../lib/api/client'
import { buildIdentityBlocksDispatch } from '../../../lib/buildIdentityGate'
import type { ChatMessage } from '../chatMessages'
import type { ChatJobInput } from '../useDurableChatJobs'
import { conversationRuns } from './conversationRuns'
import type { FanOutLeg } from '../../../lib/runningCards'
import { newReceiptUuid } from '../../../lib/nativeSendId'
import { sessionHref } from '../../../lib/scaleOutSessions'
import './AvatarWork.css'
import { PaperclipInbox } from './PaperclipInbox'

export type Task = {
  progress?: string; call?: string; parent?: string
  timeline?: Record<string, string>
  id: string; title: string; status: string; source: string; assignee: string
  origin: string; attention: boolean; updated?: string; reason?: string; state?: string
  activeRun?: string; runsAvailable?: boolean; cancel?: boolean; result?: string; messageKey?: string
  resultSource?: 'issue' | 'run_comment' | 'run_summary'; terminal?: boolean
  assignmentState?: 'agent'|'user'|'unassigned'|'unknown'; nativeTaskUrl?: string
  runs?: {run_id: string; status: string; started_at?: string; finished_at?: string}[]
}
type Feed = {
  tasks: Task[]; observed: string; warning?: string; scope?: string; canCreate?: boolean
  workers?: {id: string; label: string}[]
  receipts?: {ref: string; status: string; received: string}[]
}
type Props = {
  legs?: FanOutLeg[]
  agent: string; remote: string; messages: ChatMessage[]; conversation: string
  view: 'inbox' | 'tasks' | 'activity'; standalone?: boolean; nativeInbox?: 'paperclip'
  openMessage?: (key: string) => void
  prepare?: (text: string) => ChatJobInput | null
  blocked?: string
}
async function request<T>(path: string, body?: unknown, signal?: AbortSignal) {
  const response = await fetchAsOwner(path, {cache: 'no-store', signal,
    ...(body ? {method: 'POST', body: JSON.stringify(body)} : {})})
  return readApiJson<T>(path, response)
}
function when(value?: string) {
  return value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : 'Unknown'
}

export function attention(messages: ChatMessage[], agent: string, conversation: string) {
  const rows: Task[] = []
  for (const message of messages) {
    if (message.role === 'user' || message.kind === 'prior_history') continue
    const common = {origin: conversation, messageKey: message.key, assignee: agent,
      attention: true, status: 'Needs your response', source: 'Current conversation'}
    for (const tool of message.tools ?? []) {
      if (tool.needsApproval) rows.push({...common, id: 'approval:' + tool.id, title: 'Approve ' + tool.name + '?'})
    }
    const q = message.agentQuestion
    if (q?.pending && !message.agentQuestionAnswered) {
      rows.push({...common, id: 'request:' + message.key, call: q.callId, title: q.questions[0]?.question || 'Permission requested'})
    }
    if (message.question && !message.questionAnswered) {
      rows.push({...common, id: 'question:' + message.key, title: message.question.ask})
    }
  }
  return rows
}

type SavedThread = { id: string; title: string; updated: string }
type SavedConversation = { conversation: string; messages: { role: string; text: string }[]; older: boolean }

function SavedWorkHistory({remote, receipts, messages}: {
  remote: string
  receipts: NonNullable<Feed['receipts']>
  messages: ChatMessage[]
}) {
  const [expanded, setExpanded] = useState(false)
  const [selected, select] = useState('')
  const [archive, setArchive] = useState<{history: SavedThread[]; older: boolean}>()
  const [thread, setThread] = useState<SavedConversation>()
  const [error, setError] = useState(false)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (!expanded) return
    const controller = new AbortController()
    const params = new URLSearchParams({remote, view: 'history'})
    setError(false)
    if (selected) {
      params.set('conversation', selected)
      setThread(undefined)
      void request<SavedConversation>('/v1/avatar-work/?' + params, undefined, controller.signal)
        .then(data => {
          if (data.conversation !== selected || !Array.isArray(data.messages)) throw Error()
          if (!controller.signal.aborted) setThread(data)
        }).catch(() => { if (!controller.signal.aborted) setError(true) })
    } else {
      setArchive(undefined)
      void request<{history: SavedThread[]; older: boolean}>('/v1/avatar-work/?' + params, undefined, controller.signal)
        .then(data => {
          if (!Array.isArray(data.history)) throw Error()
          if (!controller.signal.aborted) setArchive(data)
        }).catch(() => { if (!controller.signal.aborted) setError(true) })
    }
    return () => controller.abort()
  }, [expanded, remote, retry, selected])
  const visibleThread = thread?.conversation === selected ? thread : undefined
  return <details onToggle={e => setExpanded(e.currentTarget.open)}>
    <summary>Saved history · read only</summary>
    {expanded && (
      <>
        {receipts.map((r, index) => <p key={r.ref + ":" + index}>{r.ref} · {r.status} · Received {when(r.received)}</p>)}
        {messages.filter(m => m.externalTask && !receipts.some(r => r.ref === m.externalTask?.task_ref))
          .map(m => <p key={m.key}>{m.externalTask?.task_ref || m.text}</p>)}
        {selected && <button type="button" onClick={() => select('')}>Back to saved conversations</button>}
        {error ? <p role="alert">Saved history unavailable. <button type="button" onClick={() => setRetry(n => n + 1)}>Retry</button></p>
          : selected ? (visibleThread
            ? <div aria-label="Saved conversation">
              {visibleThread.older && <small>Showing the latest 100 saved messages.</small>}
              {visibleThread.messages.map((message, index) => <p key={index}>
                <strong>{message.role === 'user' ? 'You' : 'Assistant'}</strong>{' '}{message.text}
              </p>)}
            </div>
            : <p role="status">Loading saved conversation…</p>)
          : archive ? <>
            {archive.history.length ? <div className="work-rows">{archive.history.map(row =>
              <button type="button" key={row.id} onClick={() => select(row.id)}>
                {row.title}<small>{when(row.updated)}</small>
              </button>)}</div> : <p>No saved conversations.</p>}
            {archive.older && <small>Showing the latest 30 saved conversations.</small>}
          </> : <p role="status">Loading saved history…</p>}
      </>
    )}
  </details>
}


const finishedActivity = new Set([
  'completed', 'done', 'finished', 'succeeded', 'success', 'failed', 'error',
  'cancelled', 'canceled', 'interrupted', 'output recorded',
])
const runningActivity = new Set(['running', 'queued', 'started', 'pending', 'in_progress', 'waiting', 'accepted'])

export function AvatarWork({legs, agent, remote, messages, conversation, view, standalone, nativeInbox, openMessage, prepare, blocked}: Props) {
  const activity = view === 'activity'
  const nativeView = activity ? 'tasks' : view
  const url = '/v1/avatar-work/?' + new URLSearchParams(remote ? {remote} : {agent, conversation, view: nativeView})
  const [tab, setTab] = useState(view)
  const active = standalone ? tab : view
  const showNativeInbox = standalone && nativeInbox === 'paperclip' && active === 'inbox'
  const [feed, setFeed] = useState<Feed>()
  const [error, setError] = useState('')
  const [version, setVersion] = useState(0)
  const [nativeRefresh,setNativeRefresh]=useState(0)
  const [nativeBusy,setNativeBusy]=useState(false)
  const [selected, select] = useState('')
  const [detail, setDetail] = useState<Task>()
  const [detailError, setDetailError] = useState(false)
  const [writing, write] = useState(false)
  const [draft, setDraft] = useState('')
  const [target, setTarget] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const sending = useRef(false)
  const intent = useRef('')
  const refresh = () => { setVersion(n => n + 1); setConfirm(false) }
  useEffect(() => {
    if (showNativeInbox) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const data = await request<Feed>(url, undefined, controller.signal)
        if (!Array.isArray(data.tasks) || !data.observed) throw Error()
        if (!controller.signal.aborted) { setFeed(data); setError('') }
      } catch {
        if (!controller.signal.aborted) {
          setFeed(undefined)
          setError('Work unavailable. Check your access and connection, then refresh.')
        }
      }
      if (!remote && !controller.signal.aborted) timer = setTimeout(load, 10000)
    }
    void load()
    return () => { clearTimeout(timer); controller.abort() }
  }, [url, version, remote, showNativeInbox])
  const records = conversationRuns(remote ? [] : messages, agent, conversation, remote ? [] : legs)
  for (const row of feed?.tasks ?? []) {
    if (!remote && (active === 'tasks' || activity) && row.origin !== conversation) continue
    if (!remote && row.call && row.origin === conversation && messages.some(m => m.agentQuestion?.callId === row.call)) continue
    if (!remote && row.origin !== conversation) {
      const id = JSON.stringify([row.origin, row.id])
      records.set(id, {...row, id})
      continue
    }
    const live = records.get(row.id)
    if (live && (row.source === 'Subagent' || row.source === 'Delegated action') &&
        ['running','blocked','unknown'].includes(row.status) && ['completed','done','failed','error','cancelled'].includes(live.status)) continue
    records.set(row.id, live ? {...row, messageKey: live.messageKey, progress: row.progress || live.progress, result: row.result ?? live.result} : row)
  }
  const decisions = remote ? [] : attention(messages, agent, conversation)
  const rows = [...decisions, ...Array.from(records.values()).filter(row =>
    (activity ? row.source !== 'Tool call' && row.source !== 'Tool run' : active === 'tasks' || row.attention)
    && !decisions.some(d => d.id === row.id.replace(/^tool:/, 'approval:')))]
  const chosen = rows.find(row => row.id === selected)
  const ref = remote && chosen?.id
  useEffect(() => {
    setDetail(undefined)
    setDetailError(false)
    if (!ref) return
    const controller = new AbortController()
    request<{task: Task}>(url + '&ref=' + encodeURIComponent(ref), undefined, controller.signal).then(data => {
      if (data.task.id !== ref) throw Error()
      if (!controller.signal.aborted) setDetail(data.task)
    }).catch(() => { if (!controller.signal.aborted) setDetailError(true) })
    return () => controller.abort()
  }, [ref, url, version])
  const item = chosen && detail?.id === chosen.id ? detail : chosen
  const disable = busy || Boolean(blocked) || buildIdentityBlocksDispatch()
  function reset() { select(''); setConfirm(false); write(false); setDetail(undefined) }
  async function mutate(cancel?: Task) {
    if (sending.current || (cancel ? buildIdentityBlocksDispatch() : disable)) return
    sending.current = true
    setBusy(true)
    setNotice('')
    try {
      if (cancel) {
        if (remote) {
          const ack = await request<{requested: boolean; run: string}>(url, {action: 'cancel', ref: cancel.id, run: cancel.activeRun})
          if (!ack.requested || ack.run !== cancel.activeRun) throw Error()
        } else {
          await request('/v1/chat/jobs/' + encodeURIComponent(cancel.id) + '/cancel/', {})
        }
        setNotice('Cancellation requested. Refresh to check the final state.')
      } else {
        const input = remote ? {input: draft.trim(), target} : prepare?.(draft.trim())
        if (!input) { setNotice('The current conversation is not ready to start work.'); return }
        intent.current ||= newReceiptUuid()
        const result = await request<{receipt?: {task_ref: string}; replayed?: boolean; id?: string}>(
          remote ? url : '/v1/chat/jobs/', {...input, request_id: intent.current})
        const id = remote ? result.receipt?.task_ref : result.id
        if (!id) throw Error()
        setNotice(activity
          ? (result.replayed ? 'Existing work receipt found.' : 'Work accepted. Check Activity for progress.')
          : (result.replayed ? 'Existing task · ' : 'Accepted · ') + id + '. Refresh to check progress.')
        setDraft(''); setTarget(''); intent.current = ''
        if (standalone) setTab('tasks')
      }
      reset()
      refresh()
    } catch {
      setNotice(activity
        ? 'Outcome unknown. Refresh Activity before submitting again. Nothing was automatically retried.'
        : 'Outcome unknown. Check Tasks before submitting again. Nothing was automatically retried.')
      setConfirm(false)
    } finally {
      sending.current = false
      setBusy(false)
    }
  }
  function awaiting(row:Task) {return nativeInbox==='paperclip'&&row.status==='backlog'&&row.assignmentState==='unassigned'}
  function assigneeLabel(row:Task) {return row.assignee||(nativeInbox==='paperclip'&&row.assignmentState!=='unassigned'?'Assignment unknown':'Unassigned')}
  function nativeTaskLink(row:Task){
    if(!row.nativeTaskUrl)return ''
    try{const link=new URL(row.nativeTaskUrl);return ['http:','https:'].includes(link.protocol)&&!link.username&&!link.password?link.href:''}catch{return ''}
  }
  const renderRow = (row: Task) => (
    <button key={row.id} aria-current={row.id === selected} onClick={() => {
      setConfirm(false)
      if (selected !== row.id) { select(row.id); setDetail(undefined) }
    }}>
      <strong>{row.title}</strong>
      <small>{awaiting(row)?'Awaiting assignment':row.status} · <span data-task-assignee>{assigneeLabel(row)}</span></small>
      {activity ? <small>{row.source}{row.updated && <> · <time dateTime={row.updated}>{when(row.updated)}</time></>}</small>
        : <small>{row.source} · <span data-task-id>{row.id}</span></small>}
    </button>
  )
  const groups = activity ? [
    { label: 'Needs attention', entries: rows.filter(row => row.attention) },
    { label: 'In progress', entries: rows.filter(row => !row.attention && runningActivity.has(row.status.toLowerCase())) },
    { label: 'Finished', entries: rows.filter(row => !row.attention && finishedActivity.has(row.status.toLowerCase())) },
    { label: 'Status unavailable', entries: rows.filter(row => !row.attention
      && !runningActivity.has(row.status.toLowerCase()) && !finishedActivity.has(row.status.toLowerCase())) },
  ] : []
  const receipts = feed?.receipts ?? []
  const toolbar=standalone?<header className="work-toolbar">
    <div className="work-view-tabs" role="group" aria-label="Board view">
      {(['inbox','tasks'] as const).map(t=><button type="button" key={t} disabled={busy||nativeBusy} aria-pressed={t===active}
        onClick={()=>{reset();setTab(t)}}>{t==='inbox'?'Inbox':'Tasks'}</button>)}
    </div>
    <div className="work-toolbar-actions" role="group" aria-label="Task actions">
      <button type="button" className="work-refresh" aria-label="Refresh" title="Refresh" disabled={busy||nativeBusy}
        onClick={()=>showNativeInbox?setNativeRefresh(n=>n+1):refresh()}><RefreshCw size={19} aria-hidden/></button>
      {(remote?feed?.canCreate:prepare)&&!writing&&<button type="button" className="work-primary work-create"
        disabled={busy||nativeBusy||buildIdentityBlocksDispatch()||Boolean(blocked)}
        onClick={()=>{reset();if(showNativeInbox)setTab('tasks');write(true)}}>
        <Plus size={18} aria-hidden/>{activity?'New background task':'New task'}
      </button>}
    </div>
  </header>:<header>
    <h3>{activity?'Activity':active==='inbox'?'Inbox':'Tasks'}</h3>
    <button disabled={busy} onClick={refresh}>Refresh</button>
    {(remote?feed?.canCreate:prepare)&&!writing&&<button className="work-primary" disabled={busy}
      onClick={()=>{reset();write(true)}}>{activity?'New background task':'New task'}</button>}
  </header>
  if(showNativeInbox)return <section className="avatar-work is-board" aria-label="Avatar work">
    {toolbar}
    <small>Your native Paperclip Inbox</small>
    <PaperclipInbox key={remote} remote={remote} blocked={blocked} refreshVersion={nativeRefresh} onBusyChange={setNativeBusy}/>
  </section>
  return <section className={'avatar-work'+(standalone?' is-board':'')} aria-label={activity?'Agent activity':'Avatar work'}>
    {toolbar}
    {standalone && <small id="work-chat-reason">Chat unavailable. This provider exposes tasks, not conversations.</small>}
    {!remote && <small>{activity || active === 'tasks' ? 'This conversation' : 'Across your conversations'}</small>}
    {feed && <small>{feed.scope || remote || 'Swarm'} · Checked {when(feed.observed)}</small>}
    {notice && <p role="status">{notice}</p>}
    {(error || feed?.warning) && <p role="alert">{error || feed?.warning}</p>}
    {!feed && !error && <p role="status">Loading work…</p>}
    {writing ? <form onSubmit={event => {event.preventDefault(); if (confirm) void mutate(); else setConfirm(true)}}>
      <label>Task description<textarea required maxLength={32000} value={draft} disabled={busy || confirm}
        onChange={e => {intent.current = ''; setDraft(e.target.value)}} /></label>
      {Boolean(feed?.workers?.length) && <label>Assignee<select disabled={busy || confirm} value={target}
        onChange={e => {intent.current = ''; setTarget(e.target.value)}}>
        <option value="">Provider default</option>
        {feed?.workers?.map(w => <option key={w.id} value={w.id}>{w.label}</option>)}
      </select></label>}
      {blocked && <p>{blocked}</p>}
      {confirm && <p>Submit this task to {remote || agent}?</p>}
      <button type="submit" className="work-primary" disabled={disable || !draft.trim()}>
        {busy ? 'Submitting…' : confirm ? 'Submit task' : 'Review task'}</button>
      <button type="button" disabled={busy} onClick={() => confirm ? setConfirm(false) : reset()}>{confirm ? 'Edit' : 'Close'}</button>
    </form> : <div className="work-columns" data-detail={Boolean(item)}>
      <div className="work-rows">
        {feed && !feed.warning && !rows.length && <p>{activity ? 'No recorded work in this conversation.'
          : active === 'inbox' ? 'Nothing needs your attention.' : 'No tasks recorded.'}</p>}
        {activity ? groups.map(group => group.entries.length > 0 && (
          <section key={group.label} aria-label={group.label} className="work-activity-group">
            <h4>{group.label}</h4>
            {group.entries.map(renderRow)}
          </section>
        )) : rows.map(renderRow)}
      </div>
      {item && <aside aria-label="Task details">
        <button onClick={reset}>Back to list</button>
        <h3>{item.title}</h3>
        <p>{awaiting(item)?'Awaiting assignment':item.status} · {assigneeLabel(item)}</p>
        <small>{item.source}{!activity && <> · {item.origin} · {item.id}</>}</small>
        <small>Updated {when(item.updated)}</small>
        {item.timeline && Object.entries(item.timeline).map(([label, stamp]) =>
          <p key={label}>{label} · <time dateTime={stamp}>{when(stamp)}</time></p>)}
        {item.progress && <p>Progress · {item.progress}</p>}
        {!remote && item.origin === conversation && !item.messageKey && <button onClick={() => openMessage?.('')}>Return to parent conversation</button>}
        {!remote && item.origin !== conversation && item.parent && <a href={item.parent.startsWith('team-')
          ? '/chat?team=' + encodeURIComponent(item.parent.slice(5)) : sessionHref(item.parent, item.origin)}>Open parent conversation</a>}
        {item.reason && <p>{item.reason}</p>}
        {item.messageKey && <button onClick={() => openMessage?.(item.messageKey!)}>Review in chat</button>}
        {remote && !detail && <p>{detailError ? 'Details unavailable. Refresh to check again.' : 'Checking task…'}</p>}
        {!item.terminal && item.state && item.runsAvailable !== false &&
          <p>Execution · {item.state === 'submitted' ? 'Accepted' : item.state === 'cancel_requested' ? 'Cancellation requested' : item.state}</p>}
        {item.runsAvailable === false && <p role="alert">Run history unavailable.</p>}
        {remote&&detail&&awaiting(item)&&item.runsAvailable===true&&item.runs?.length===0&&!item.result&&
          <div className="work-assignment-state">
            <strong>Awaiting assignment · No run or result yet</strong>
            <p>A Paperclip board operator must assign a worker before this task can run.</p>
            {nativeTaskLink(item)&&<a className="link link-primary" href={nativeTaskLink(item)} target="_blank" rel="noopener noreferrer">Open task in Paperclip</a>}
          </div>}
        {item.runs?.map(run => <p key={run.run_id}>
          Run {run.run_id} · {run.status}
          {run.started_at && <> · Started {when(run.started_at)}</>}
          {run.finished_at && <> · Finished {when(run.finished_at)}</>}
        </p>)}
        {item.status !== 'Needs your response' && (!remote || detail) &&
          (!activity || item.result || finishedActivity.has(item.status.toLowerCase())) && <>
          <h4>Result</h4>
          <p>{item.result || (item.runsAvailable === false || item.terminal
            ? 'No completed result was verified.' : 'No result recorded.')}</p>
          {item.result && item.resultSource && <small>{{
            issue: 'Paperclip issue record',
            run_comment: 'Completed run comment',
            run_summary: 'Completed run summary',
          }[item.resultSource]}</small>}
        </>}
        {(item.cancel || item.activeRun) && <button disabled={busy || buildIdentityBlocksDispatch()} onClick={() => confirm ? void mutate(item) : setConfirm(true)}>
          {confirm ? 'Confirm cancellation' : item.activeRun ? 'Cancel run ' + item.activeRun : 'Cancel task'}</button>}
      </aside>}
    </div>}
    {standalone && active === 'tasks' &&
      <SavedWorkHistory remote={remote} receipts={receipts} messages={messages} />}
  </section>
}
