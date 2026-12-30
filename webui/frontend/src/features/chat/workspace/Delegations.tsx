import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { onSpaFrame, onSpaStatus, spaStatus } from '../../../lib/spaSocket'
import type { WorkbenchProps } from './TeamWorkbench'

type Observation = { status: string; label: string; at: number; question?: string }
type Snapshot = { batch: string; rows: Map<string, Observation> }
const empty = (): Snapshot => ({ batch: '', rows: new Map() })
const expiry = 90_000

// Only explicitly observed roster legs qualify. History, direct chat turns,
// agent presence and queued sends are never evidence of delegation.
export function useDelegations(conversation: string, work: WorkbenchProps) {
  const [snapshot, setSnapshot] = useState(empty)
  const [online, setOnline] = useState(false)
  const [now, setNow] = useState(Date.now)
  const [owner, setOwner] = useState('')
  const scope = work.ready && work.team && conversation
    ? JSON.stringify([conversation, work.team.id]) : ''
  useEffect(() => {
    setOwner(scope)
    setSnapshot(empty())
    setOnline(false)
    if (!scope) return
    setOnline(spaStatus() === 'open')
    const status = onSpaStatus(value => {
      setOnline(value === 'open')
      if (value !== 'open') setSnapshot(empty())
    })
    const retired = new Set<string>()
    let current = ''
    const tap = onSpaFrame((event, source) => {
      if (source !== conversation || spaStatus() !== 'open') return
      const at = Date.now()
      if (event.kind === 'user_question' && event.agentId) {
        const id = event.agentId
        setSnapshot(prev => {
          const row = prev.rows.get(id)
          if (row?.status !== 'running') return prev
          return { ...prev, rows: new Map(prev.rows).set(id, { ...row, question: event.question.id, at }) }
        })
      }
      if (event.kind !== 'fan_out_leg' || !event.id) return
      if (!event.batchId || retired.has(event.batchId)) return
      if (current !== event.batchId && ['running', 'queued'].includes(event.status)) {
        if (current) retired.add(current)
        current = event.batchId
      }
      setNow(at)
      setSnapshot(prev => {
        const batch = event.batchId
        if (prev.batch !== batch && !['queued', 'running'].includes(event.status)) return prev
        const rows = new Map(prev.batch === batch ? prev.rows : [])
        const last = rows.get(event.id)
        if (last && !['queued', 'running'].includes(last.status)) return prev
        if (event.status === 'queued' && last?.status === 'running') return prev
        rows.set(event.id, { status: event.status, label: event.label || last?.label || event.id, at })
        return { batch, rows }
      })
    })
    const timer = window.setInterval(() => setNow(Date.now()), 5000)
    return () => { status.release(); tap.release(); window.clearInterval(timer) }
  }, [scope, conversation])

  const available = Boolean(scope && owner === scope && online)
  const groups = { Working: [] as string[], 'Waiting on you': [] as string[], Idle: [] as string[], Unknown: [] as string[] }
  const members = new Map((work.team?.members ?? []).map(member => [member.id, member]))
  const details = new Map<string, string>()
  // Direct member requests also use fan_out_leg. Only a batch with at
  // least two distinct observed roster legs provides fan-out evidence.
  const multi = [...snapshot.rows.keys()].filter(id => members.has(id)).length > 1
  for (const id of members.keys()) {
    if (id === work.team?.chiefOfStaffId) continue
    const row = available ? snapshot.rows.get(id) : undefined
    if (!row) {
      groups.Unknown.push(id)
      details.set(id, available ? 'No live observation' : 'Activity unavailable')
      continue
    }
    const age = Math.max(0, now - row.at)
    const pending = row.question && work.messages.some(m =>
      m.question?.id === row.question && m.questionBlocking && !m.questionAnswered)
    const group = age >= expiry ? 'Unknown' : row.status === 'running'
      ? pending ? 'Waiting on you' : 'Working'
      : ['done', 'completed', 'finished', 'error', 'failed', 'cancelled'].includes(row.status) ? 'Idle' : 'Unknown'
    groups[group].push(id)
    details.set(id, [row.label, age >= expiry ? 'Stale' : row.status, Math.floor(age / 1000) + 's ago'].join(' · '))
  }
  const delegated = multi ? groups.Working.length : 0
  return { groups, members, details, available, delegated }
}

type Activity = ReturnType<typeof useDelegations> & { inspect: (id: string) => void }
export const ActivityContext = createContext<Activity | null>(null)

export function ActivityList({ activity }: { activity: Activity }) {
  const { groups, members, details, available, inspect } = activity
  return <div className="os-activity-list">
    <p>{available ? 'Live team events · current chat' : 'Activity unavailable'}</p>
    {!members.size && <p>No team selected.</p>}
    {Object.entries(groups).map(([name, ids]) => <section key={name}>
      <h4>{name} · {ids.length}</h4>
      {ids.map(id => <button type="button" key={id} onClick={() => inspect(id)}>
        <strong>{members.get(id)?.name || id}</strong>
        <small>{details.get(id)}</small>
      </button>)}
    </section>)}
  </div>
}

export function WorkingChip() {
  const activity = useContext(ActivityContext)
  const pop = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const count = activity?.delegated
  if (!activity || !count) return null
  return <div className="os-working-chip">
    <button type="button" ref={trigger} aria-haspopup="dialog"
      onClick={() => pop.current?.togglePopover()}>
      {count} {count === 1 ? 'agent' : 'agents'} working
    </button>
    <div ref={pop} {...{ popover: 'auto' }} role="dialog" aria-label="Team activity"
      onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); pop.current?.hidePopover(); trigger.current?.focus() } }}>
      <button type="button" onClick={() => { pop.current?.hidePopover(); trigger.current?.focus() }}>Close</button>
      <ActivityList activity={{ ...activity, inspect: id => {
        pop.current?.hidePopover()
        activity.inspect(id)
      } }} />
    </div>
  </div>
}
