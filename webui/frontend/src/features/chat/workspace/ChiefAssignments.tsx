import { useEffect, useId, useRef, useState } from 'react'
import { CircleAlert, CircleCheck, CircleHelp, CirclePause, Clock3, Loader, PencilLine, X } from 'lucide-react'
import AgentAvatar from '../../../components/AgentAvatar'
import { apiGet } from '../../../lib/api'
import { seatAvatarSrc } from '../../../lib/seatAvatar'
import { teamThreadId, type TeamRoster } from '../../../lib/teamRosters'
import './chiefAssignments.css'

const states = {
  working: ['Working', Loader],
  idle: ['Idle', CircleCheck],
  blocked: ['Blocked', CirclePause],
  stalled: ['Stalled', Clock3],
  failed: ['Failed', CircleAlert],
  unknown: ['Unknown', CircleHelp],
} as const

interface Assignment {
  id: string
  worker: string
  title: string
  state: keyof typeof states
  at: number | null
  reason: string
}

interface Props {
  team: TeamRoster
  conversation: string
  chief: string
  onDraft: (text: string) => void
}

function useAssignments(query: string) {
  const [snapshot, setSnapshot] = useState<{ scope: string; rows: Assignment[] }>()
  useEffect(() => {
    if (!query) return
    let active = true
    let timer: number | undefined
    let controller: AbortController | undefined
    async function refresh() {
      clearTimeout(timer)
      controller?.abort()
      if (document.hidden) {
        setSnapshot(undefined)
        return
      }
      const current = controller = new AbortController()
      const deadline = window.setTimeout(() => current.abort(), 8000)
      try {
        const result = await apiGet<{ assignments: Assignment[] }>('/chat/coordination/?' + query, {
          cache: 'no-store', credential: 'session', signal: current.signal,
        })
        if (active && current === controller && !current.signal.aborted && Array.isArray(result.assignments)) {
          setSnapshot({ scope: query, rows: result.assignments })
        }
      } catch {
        if (active && current === controller) setSnapshot(undefined)
      } finally {
        clearTimeout(deadline)
        if (active && current === controller && !document.hidden) {
          timer = window.setTimeout(refresh, 4000)
        }
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      active = false
      controller?.abort()
      clearTimeout(timer)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [query])
  return snapshot?.scope === query ? snapshot.rows : []
}

/** The roster supplies identity only. A current assignment supplies membership. */
export function ChiefAssignments({ team, chief, conversation, onDraft }: Props) {
  const panel = useId()
  const askRef = useRef<HTMLButtonElement>(null)
  const query = chief && team.chiefOfStaffId === chief && conversation === teamThreadId(team.id)
    ? new URLSearchParams({ team: team.id, chief, conversation_id: conversation }).toString() : ''
  const rows = useAssignments(query)
  const [inspected, setInspected] = useState('')
  const workers = team.members.flatMap(member => {
    if (member.id === chief) return []
    const work = rows.filter(a => a.worker === member.id && Object.hasOwn(states, a.state))
    if (!work.length) return []
    const priority = ['failed', 'blocked', 'stalled', 'unknown', 'working', 'idle'] as const
    const state = priority.find(s => work.some(a => a.state === s)) ?? 'unknown'
    const choice = JSON.stringify([query, member.id, ...work.map(task => task.id)])
    return [{ member, work, state, choice }]
  })
  const selected = workers.find(({ choice }) => choice === inspected)
  useEffect(() => {
    if (!selected && inspected) setInspected('')
  }, [selected, inspected])
  if (!workers.length) return null
  return (
    <section className="os-chief" aria-label="Current assignments"
      onKeyDown={e => { if (e.key === 'Escape') setInspected('') }}>
      <div className="os-chief-people">
        {workers.map(({ member, work, state, choice }) => {
          const [label, Icon] = states[state]
          const working = work.some(a => a.state === 'working')
          const name = member.name || member.id
          return (
            <button key={member.id} type="button" aria-controls={panel}
              aria-expanded={selected?.member.id === member.id} data-state={state}
              data-working={working}
              onClick={() => setInspected(choice)} onFocus={() => setInspected(choice)}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  askRef.current?.focus()
                }
              }}>
              <span aria-hidden className="os-chief-face">
                <AgentAvatar agentId={member.id} src={seatAvatarSrc(member)} interactive={false}
                  scopedActivity={working} active={working} size="sm" alt="" />
              </span>
              <span><strong>{name}</strong><span><Icon size={13} aria-hidden />{label}
                {work.length > 1 && <span> · {work.length}</span>}</span></span>
            </button>
          )
        })}
      </div>
      <div id={panel} hidden={!selected} className="os-chief-detail">
        {selected && <>
          <div className="os-chief-tasks">
            {selected.work.map(task => <div key={task.id}>
              <strong>{selected.member.name || selected.member.id} · {states[task.state][0]}</strong>
              <span>{task.title}</span>
              {task.reason && <span>{task.reason}</span>}
              <small>{task.at ? 'Last confirmed ' + new Date(task.at * 1000).toLocaleString() : 'Last activity unknown'}</small>
            </div>)}
          </div>
          <button ref={askRef} type="button" className="btn btn-sm btn-ghost" onClick={() => {
            onDraft('Please update me on ' + (selected.member.name || selected.member.id) + ' and any blockers.')
            setInspected('')
          }}><PencilLine size={15} aria-hidden />Ask about this agent</button>
          <button type="button" className="btn btn-ghost btn-square btn-sm"
            aria-label="Close assignment details" onClick={() => setInspected('')}><X size={16} /></button>
        </>}
      </div>
    </section>
  )
}
