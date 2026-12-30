import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Activity, CheckCircle2, LoaderCircle, CircleHelp, CircleX, Clock3, ChevronRight, FileText } from 'lucide-react'
import { fetchAsOwner, readApiJson } from '../../../lib/api/client'
import { useDraftPrincipal } from '../usePerAgentDraft'
import type { ChatMessage } from '../chatMessages'
import type { Task } from './AvatarWork'
import { conversationRuns } from './conversationRuns'

export type ActivityTarget = {agent:string; conversation:string; title:string; kind:'worker'|'conversation'}
export type UpcomingRoutine = {id:string; name:string; next_run:string; overdue?:boolean; target:ActivityTarget}
export type OpenActivityContext = (target:ActivityTarget, messageKey?:string)=>void
export type ActivityRow = Task & { live?: boolean; started?: string; finished?: string; target?:ActivityTarget|null; parentContext?:ActivityTarget }
const terminal = new Set(['completed','done','finished','succeeded','success','failed','error','cancelled','canceled','interrupted','timed_out','output recorded'])
const running = new Set(['running','queued','started','pending','in_progress','waiting','accepted','blocked','needs your response'])
const state = (row: ActivityRow) => row.status.toLowerCase()
const isTerminal = (row: ActivityRow) => terminal.has(state(row))
const isActive = (row: ActivityRow) => row.live === true && running.has(state(row))
const timestamp = (stamp?: string) => stamp ? Date.parse(stamp) || 0 : 0

export function activityRows(agent: string, conversation: string, messages: ChatMessage[], feed: ActivityRow[], feedAvailable = false, feedStale = false, observed?: string, agentScope = false) {
  const rows = new Map<string, ActivityRow>()
  for (const message of messages) for (const [id, row] of conversationRuns([message], agent, conversation)) {
    const prior = rows.get(id)
    if (prior && isTerminal(prior) && !isTerminal(row)) continue
    const nameless = row.source === "Subagent" && (!row.title || row.title === id.slice("child:".length))
    rows.set(id, { ...prior, ...row, ...(nameless ? {title: "Temporary worker", assignee: "Temporary worker"} : {}), result: row.result || prior?.result, live: false })
  }
  const authoritativeIds = new Set(feed.filter(row => row.origin === conversation&&(!agentScope||row.parent===agent)).map(row => row.id))
  // UI phase IDs are not necessarily SDK call IDs. Never use tool name to
  // deduplicate; when the canonical feed is available, only its tool rows
  // establish identity. Exact matching historical rows may enrich the result.
  if (feedAvailable) for (const id of rows.keys()) {
    if (id.startsWith('tool:') && !authoritativeIds.has(id)) {
      const row=rows.get(id)!
      // A stale snapshot cannot account for a newer terminal transcript record.
      // Do not revive older aliases or claim liveness from historical starts.
      if (!(feedStale && timestamp(observed)>0 && isTerminal(row) && timestamp(row.updated)>timestamp(observed))) rows.delete(id)
    }
  }
  for (const item of feed) {
    const row = feedStale ? {...item,live:false} : item
    if (!row.id || (agentScope ? row.parent !== agent : row.origin !== conversation)) continue
    const key = row.origin === conversation ? row.id : JSON.stringify([row.origin,row.id])
    const prior = rows.get(key)
    // A completion already observed in the transcript cannot be regressed by
    // a stale poll. Conversely, recorded starts never assert current activity.
    if (prior && isTerminal(prior) && !isTerminal(row)) {
      rows.set(key, { ...row, ...prior, live: false, started: row.started, finished: prior.updated || row.finished })
    } else {
      rows.set(key, { ...prior, ...row, result: row.result || prior?.result })
    }
  }
  return [...rows.values()].sort((a,b) =>
    timestamp(b.finished || b.updated || b.started) - timestamp(a.finished || a.updated || a.started) || a.id.localeCompare(b.id))
}

function label(row: ActivityRow) {
  if(state(row)==='worker_unverified')return 'Worker state unverified'
  if(state(row)==='interrupted_or_unavailable')return 'Worker lease expired · state unknown'
  if (!isTerminal(row) && !isActive(row)) return running.has(state(row)) ? 'Started · current state unknown' : 'Current state unknown'
  if (isActive(row) && state(row) === 'running' && row.source === 'Background tool') return 'Running in background'
  return row.status.replaceAll('_', ' ').replace(/^./, c => c.toUpperCase())
}

function elapsed(row: ActivityRow, observed?: string) {
  const start = timestamp(row.started)
  const end = timestamp(isActive(row) ? observed : row.finished || (isTerminal(row) ? row.updated : undefined))
  if (!start || !end || end < start) return null
  const sec = Math.floor((end-start)/1000)
  return sec < 60 ? sec + 's' : Math.floor(sec/60) + 'm ' + sec%60 + 's'
}

function Card({ row, onCancel, busy, observed, openMessage, openContext, selected }: { row: ActivityRow; onCancel?: (id:string)=>void; busy?: boolean; observed?: string; openMessage?:(key:string)=>void; openContext?:OpenActivityContext; selected?:boolean }) {
  const cardRef=useRef<HTMLLIElement>(null)
  useEffect(()=>{if(selected)cardRef.current?.scrollIntoView?.({block:'nearest'})},[selected])
  const active = isActive(row)
  const failure = ['failed','error','cancelled','canceled','interrupted','timed_out'].includes(state(row))
  const neutral = state(row) === 'output recorded'
  const tone = active ? 'active' : isTerminal(row) ? failure ? 'failure' : neutral ? 'neutral' : 'success' : 'unknown'
  const Icon = active ? (state(row)==='running' ? LoaderCircle : Clock3) : tone==='failure' ? CircleX
    : tone==='success' ? CheckCircle2 : neutral ? FileText : CircleHelp
  const duration = elapsed(row, observed)
  const finished = isTerminal(row) && timestamp(row.finished) ? row.finished : undefined
  const type = row.source === 'Subagent' ? 'Temporary worker'
    : ['Tool call','Tool receipt','Tool run','Background tool'].includes(row.source) ? 'Tool job'
    : row.source === 'Swarm job' ? 'Background job' : row.source
  const title = row.source === 'Submission receipt' ? 'External task' : row.title
  const timeline = Object.entries(row.timeline || {})
  if (row.started && !timeline.some(([,stamp])=>stamp===row.started)) timeline.unshift(['Started',row.started])
  if (row.finished && !timeline.some(([,stamp])=>stamp===row.finished)) timeline.push(['Finished',row.finished])
  const details = Boolean(row.result || row.progress || timeline.length || row.reason || (row.messageKey && openMessage))
  const target = row.target
  const canOpen = Boolean(target && openContext)
  const lastPhase = Object.entries(row.timeline || {}).filter(([,stamp])=>timestamp(stamp)>0).at(-1)?.[0]
  const progress = row.progress || (active ? lastPhase || label(row) : '')
  const parentAvailable = row.parentContext && openContext && !target
  const content = <div className="os-activity-card-content">
    <div className="os-activity-card-heading"><Icon size={18} data-status-icon={tone} className={active&&state(row)==='running'?'os-activity-spinner':''} aria-hidden/><strong>{title}</strong></div>
    <div className="os-activity-card-state"><span>{label(row)}{finished && <> · <time dateTime={finished}>{new Date(finished).toLocaleString([], {month:'short',day:'numeric',hour:'numeric',minute:'2-digit'})}</time></>}</span>{active && duration && <small>{duration}</small>}</div>
    <small className="os-activity-card-meta">{type}{row.assignee && row.assignee !== row.title ? ' · ' + row.assignee : ''}{target ? ' · '+target.title : ''}</small>
    {row.result && <p className="os-activity-card-preview">{row.result}</p>}
    {!row.result && progress && <p className="os-activity-card-preview">{progress}</p>}
  </div>
  return <li ref={cardRef} className="os-activity-card" data-selected-job={selected||undefined} data-state={active ? 'active' : isTerminal(row) ? 'finished' : 'unknown'}>
    <button type="button" className="os-activity-open" disabled={!canOpen}
      aria-label={'Open '+title+(target ? ' context' : ' (context unavailable)')}
      onClick={()=>target&&openContext?.(target,target.conversation===row.origin ? row.messageKey : undefined)}>
      {content}{canOpen&&<ChevronRight size={17} aria-hidden/>}
    </button>
    {openContext && !target && <small className="os-activity-card-origin">Worker context unavailable.</small>}
    {(details||parentAvailable||(row.cancel&&active&&onCancel))&&<div className="os-activity-actions">
    {details && <details>
      <summary>Details<ChevronRight className="os-activity-chevron" size={14} aria-hidden/></summary>
      <div className="os-activity-card-detail">
        {row.result && <section><h4>Recorded result</h4><p>{row.result}</p></section>}
        {row.progress && <section><h4>Recorded progress</h4><p>{row.progress}</p></section>}
        {row.reason && <p>{row.reason}</p>}
        {timeline.length > 0 && <dl>{timeline.map(([name,stamp])=>timestamp(stamp)>0&&<div key={name}><dt>{name}</dt><dd><time dateTime={stamp}>{new Date(stamp).toLocaleString()}</time></dd></div>)}</dl>}
        {row.messageKey && openMessage && <button type="button" className="btn btn-xs btn-ghost" onClick={()=>openMessage(row.messageKey!)}>View in conversation</button>}
      </div>
    </details>}
    {parentAvailable && <button type="button" className="btn btn-xs btn-ghost" onClick={()=>openContext?.(row.parentContext!,row.messageKey)}>Open parent conversation</button>}
    {row.cancel && active && onCancel && <button type="button" className="btn btn-xs btn-outline" disabled={busy} onClick={()=>onCancel(row.id)}>Request stop</button>}
    </div>}
  </li>
}

export function ActivityCards({ agent, conversation, messages, feed, onCancel, busy, observed, feedAvailable, feedStale, openMessage, selectedJob, refresh, agentScope=false, openContext, upcoming=[], openRoutine, schedulerRunning, limited }: {
  agent:string; conversation:string; messages:ChatMessage[]; feed:ActivityRow[]; onCancel?:(id:string)=>void; busy?:boolean; observed?:string; feedAvailable?:boolean; feedStale?:boolean; openMessage?:(key:string)=>void; selectedJob?:string; refresh?:()=>void; agentScope?:boolean; openContext?:OpenActivityContext; upcoming?:UpcomingRoutine[]; openRoutine?:(target:ActivityTarget)=>void; schedulerRunning?:boolean; limited?:boolean
}) {
  const rows=activityRows(agent,conversation,messages,feed,feedAvailable,feedStale,observed,agentScope)
  const groups = [
    ['Current', rows.filter(isActive)],
    ['Earlier', rows.filter(isTerminal)],
    ['State unknown',rows.filter(r=>!isActive(r)&&!isTerminal(r))],
  ] as const
  return <div className="os-activity-groups" aria-label={agentScope?"Agent work":"Conversation work"}>
    {selectedJob&&(feedAvailable||feedStale)&&!rows.some(row=>row.id===selectedJob&&row.origin===conversation)&&<p role="status">
      {feedStale?'Linked task receipt could not be verified.':'Linked task receipt is not in the verified activity list.'}
      {refresh&&<button type="button" className="btn btn-xs btn-ghost" onClick={refresh}>Refresh activity</button>}
    </p>}
    {limited&&<p role="status" className="os-agent-dock-record-note">Showing recent conversations and available active work. Older receipts or schedules may not be included. Temporary worker state outside the observed scope is unknown.</p>}
    {groups.map(([name,list])=> <div key={name}>{name==='Earlier'&&<section role="region" aria-label={'Upcoming · '+upcoming.length}>
      <h3><Clock3 size={15} aria-hidden/>Upcoming · {upcoming.length}</h3>
      {upcoming.length ? <ul>{upcoming.map(item=><li className="os-activity-card os-activity-upcoming" key={JSON.stringify([item.target.conversation,item.id])}>
        <button type="button" className="os-activity-open" disabled={!openRoutine} onClick={()=>openRoutine?.(item.target)}>
          <div className="os-activity-card-content"><strong>{item.name}</strong><small>{item.overdue&&'Overdue · '}<time dateTime={item.next_run}>{new Date(item.next_run).toLocaleString()}</time></small><small className="os-activity-card-origin">{item.target.title}</small></div><ChevronRight size={17} aria-hidden/>
        </button></li>)}</ul> : <p className="os-agent-dock-record-note">{!feedAvailable?'Schedules not yet verified.':feedStale?'No timed routines in the last verified schedule list.':'No upcoming timed routines.'}</p>}
      {upcoming.length>0&&schedulerRunning!==true&&<p className="os-agent-dock-record-note">Scheduler not verified running; times are configured.</p>}
    </section>}{(name !== 'State unknown' || list.length > 0) && <section key={name} role="region" aria-label={name+' · '+list.length}>
      <h3><Activity size={15} aria-hidden/>{name} · {list.length}</h3>
      {list.length ? <ul>{list.map(row=><Card key={JSON.stringify([row.origin,row.id])} row={row} onCancel={onCancel} busy={busy} observed={observed} openMessage={row.origin===conversation?openMessage:undefined} openContext={openContext} selected={row.id===selectedJob&&row.origin===conversation}/>)}</ul>
        : <p className="os-agent-dock-record-note">{name==='Current'?'No verified current work.':!feedAvailable?'Earlier receipts not yet verified.':feedStale?'No earlier work in the last verified list.':'No earlier work in this view.'}</p>}
    </section>}</div>)}
  </div>
}

export function ActivityWithFeed({ agent, conversation, messages, openMessage, selectedJob, openContext, openRoutine }: { agent:string; conversation:string; messages:ChatMessage[]; openMessage?:(key:string)=>void; selectedJob?:string; openContext?:OpenActivityContext; openRoutine?:(target:ActivityTarget)=>void }) {
  const principal=useDraftPrincipal()
  const path='/v1/agents/'+encodeURIComponent(agent)+'/activity/?'+new URLSearchParams(conversation?{conversation_id:conversation}:{})
  const [notice,setNotice]=useState('')
  const [busy,setBusy]=useState(false)
  const query=useQuery({
    queryKey:['profile-activity',principal,agent,conversation],
    queryFn: async ({signal})=> {
      const data=await readApiJson<{scope:string;agent:string;tasks:ActivityRow[];upcoming:UpcomingRoutine[];scheduler_running:boolean;limited:boolean;warning?:string;observed?:string}>(path,await fetchAsOwner(path,{signal,cache:'no-store'}))
      if(data.scope!=='agent'||data.agent!==agent)throw new Error('Activity scope changed')
      return data
    },
    retry:false,refetchInterval:query=>query.state.data?.tasks.some(row=>row.live===true)?3000:15000
  })
  const feedStale=query.isError||query.fetchStatus==='paused'||(
    query.isFetching&&Boolean(query.data)&&Date.now()-query.dataUpdatedAt>15000)
  const cancel=async(id:string)=>{
    setBusy(true)
    setNotice('')
    try {
      const url='/v1/chat/jobs/'+encodeURIComponent(id)+'/cancel/'
      await readApiJson(url,await fetchAsOwner(url,{method:'POST',body:'{}',headers:{'Content-Type':'application/json'}}))
      await query.refetch()
    } catch { setNotice('Could not request stop. Refresh to check the current state.') }
    finally {setBusy(false)}
  }
  return <>
    {query.isPending && <p role="status">Loading activity…</p>}
    {feedStale && <p role="status">Current activity could not be verified. Showing last verified receipts, schedules and newer recorded results. <button type="button" onClick={()=>void query.refetch()}>Retry</button></p>}
    {query.data?.warning && <p role="status">{query.data.warning}</p>}
    {notice && <p role="status">{notice}</p>}
    <ActivityCards agent={agent} conversation={conversation} messages={messages}
      feed={query.data?.tasks ?? []} feedStale={feedStale} onCancel={id=>void cancel(id)} busy={busy} observed={query.data?.observed} feedAvailable={Boolean(query.data)} agentScope openContext={openContext} openRoutine={openRoutine} upcoming={query.data?.upcoming??[]} schedulerRunning={query.data?.scheduler_running&&!feedStale} limited={query.data?.limited} openMessage={openMessage} selectedJob={selectedJob} refresh={()=>void query.refetch()}/>
  </>
}
