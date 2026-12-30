import AgentAvatar from '../../../components/AgentAvatar'
import { useState } from 'react'
import { ArrowUpRight, PencilLine } from 'lucide-react'
import { ALL_MEMBERS_TARGET, splitMemberTarget, teamHideId, teamThreadId, type TeamRoster } from '../../../lib/teamRosters'
import { seatAvatarSrc } from '../../../lib/seatAvatar'
import type { FanOutLeg } from '../../../lib/runningCards'
import type { AgentTurn } from '../../../lib/agentTurns'
import { canInterruptQueueTurn, teamQueueTargetReady, type QueuedSendRow } from '../../../lib/chatQueue'
import type { ChatMessage } from '../chatMessages'

export interface WorkbenchProps {
  initialWorker?: string
  team: TeamRoster | null
  teams: readonly TeamRoster[]
  target: string
  ready: boolean
  turns: readonly AgentTurn[]
  messages: readonly ChatMessage[]
  legs: readonly FanOutLeg[]
  queue: readonly QueuedSendRow[]
  onTeam: (id: string) => void
  onDraft: (prompt: string) => void
}

/** Inspection never changes the routing picker. Attribute work only when
 * the scoped event identifies its owner. Unassigned legs stay separate. */
export function TeamWorkbench({
  initialWorker, team, teams, target, ready, turns, messages, legs, queue, onTeam, onDraft,
}: WorkbenchProps) {
  const [inspect, setInspect] = useState(initialWorker ?? '')
  if (!team) return (
    <section className="os-workbench">
      <h3>Open a team</h3>
      {teams.length === 0 && <p>No teams available.</p>}
      {teams.map((row) => (
        <button type="button" className="os-team-link" key={row.id} onClick={() => onTeam(row.id)}>
          <strong>{row.name}</strong><span>{row.members.length} members</span><ArrowUpRight size={16} aria-hidden />
        </button>
      ))}
    </section>
  )
  const prefixes = new Set(['', team.id, teamThreadId(team.id), teamHideId(team.id)])
  const validQueue = queue.filter((row) =>
    row.teamTarget && teamQueueTargetReady(team, row.teamTarget, row.teamTarget))
  const workers = team.members.map((member) => {
    const running = turns.find((turn) =>
      prefixes.has(turn.agentId.split('#', 1)[0]) &&
      canInterruptQueueTurn(team.id, member.id, turn.agentId))
    const waiting = validQueue.filter((row) => row.teamTarget === ALL_MEMBERS_TARGET ||
      splitMemberTarget(row.teamTarget).includes(member.id))
    const history = messages.flatMap(({ teammateTask: task, key, role }) =>
      role === 'status' && task?.teamId === team.id && task.workerId === member.id ? [{ ...task, key }] : [],
    ).reverse()
    const last = history[0]?.status?.toLowerCase()
    const status = !ready ? 'Loading…' : running ? 'Active' : waiting.length ? 'Queued' :
      last === 'error' || last === 'failed' ? 'Last task failed' : 'No active turn'
    return { member, status, running, waiting, history }
  })
  const chosen = workers.find(({ member }) => member.id === inspect)
  const to = target === ALL_MEMBERS_TARGET ? 'All members' : splitMemberTarget(target)
    .map((id) => team.members.find((m) => m.id === id)?.name || id).join(', ')
  return (
    <section className="os-workbench">
      <h3>{team.name}</h3>
      <p className="os-team-recipient" role="status" aria-label="Message recipient" aria-atomic="true">
        {ready && to
          ? <>Sending to <strong>{to}</strong></>
          : <strong>{ready ? 'No recipient selected' : 'Resolving recipient…'}</strong>}
      </p>
      <div className="os-worker-grid" aria-label="Inspect workers" role="group">
        {workers.map(({ member, status }) => {
          const src = seatAvatarSrc(member)
          return (
            <button type="button" key={member.id} aria-pressed={member.id === inspect}
              onClick={() => setInspect(member.id === inspect ? '' : member.id)}>
              <span className="os-worker-face" aria-hidden>
                <AgentAvatar agentId={member.id} src={src} size="sm" alt="" interactive={false}
                  active={status === 'Active'} scopedActivity={status === 'Active'} />
              </span>
              <strong>{member.name || member.id}</strong>
              {member.id === team.chiefOfStaffId && <small>Chief of Staff · Orchestrator</small>}
              <span className="os-worker-state" data-state={status}>{status}</span>
            </button>
          )
        })}
      </div>
      {chosen && (
        <section className="os-worker-detail" aria-label="Worker detail">
          <div className="os-inspected-member">
            <h4>Inspecting {chosen.member.name || chosen.member.id}</h4>
            {chosen.member.role && <p>{chosen.member.role}</p>}
          </div>
          {chosen.running && <p>Turn in progress</p>}
          {chosen.waiting.map((row) => <p key={row.id}>Queued message · {row.text}</p>)}
          <div className="os-worker-history">
            <h4>Task history</h4>
            {ready && !chosen.history.length && <p>No task records loaded for this worker.</p>}
            {chosen.history.map((task) => <p key={task.key}>{task.title || 'Task'} · {task.status || 'Unknown'}</p>)}
          </div>
          <button type="button" className="os-view-action" disabled={!ready}
            onClick={() => onDraft('Give me a progress update for ' + chosen.member.name + ', including any blockers.')}>
            <PencilLine size={16} aria-hidden /> Draft update request
          </button>
        </section>
      )}
      {legs.length > 0 && <section className="os-worker-detail">
        <h4>Parallel tasks</h4>
        {legs.map((leg) => <p key={leg.id}>{leg.label} · {leg.status}</p>)}
      </section>}
    </section>
  )
}
