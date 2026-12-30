import type { ChatMessage } from '../chatMessages'
import type { FanOutLeg } from '../../../lib/runningCards'
import { registrationsForLifecycle } from '../../../lib/subagentLifecycle'
import type { Task } from './AvatarWork'

/** Project typed execution records only. A transcript line is never a run. */
export function conversationRuns(messages: ChatMessage[], agent: string, origin: string, legs: FanOutLeg[] = []) {
  const rows = new Map<string, Task>()
  if (!origin) return rows
  function put(id: string, source: string, title: string, assignee: string, state?: string,
    message?: ChatMessage, result?: string, progress?: string) {
    const prev = rows.get(id)
    const status = state || prev?.status || 'unknown'
    rows.set(id, { id, source, title, assignee, status, origin, attention: status === 'blocked',
      messageKey: message?.key, updated: message?.ts, result: result || prev?.result, progress })
  }
  for (const leg of legs) {
    if (leg.batchId && leg.id) put('team:' + leg.batchId + ':' + leg.id, 'Team run', leg.label, leg.id, leg.status)
  }
  for (const m of messages) {
    if (m.role === 'user' || m.kind === 'prior_history') continue
    for (const t of m.tools ?? []) {
      if (t.id) put('tool:' + t.id, 'Tool call', t.name, t.agentId || agent,
        t.needsApproval ? 'blocked' : t.status, m, undefined, t.needsApproval ? 'Approval required' : undefined)
    }
    const action = m.asTool
    if (action && (m.role === 'status' || m.recordedAction || !m.key.startsWith('hist-'))) {
      put('tool:' + (action.id || m.key), 'Delegated action', action.toolName || action.workerPersona,
        action.workerAgentId || action.workerPersona, action.status, m, action.result)
    }
    if (m.role === 'status') {
      const event = m.subagentLifecycle
      const children = event ? registrationsForLifecycle(event, 0) : []
      for (const child of [...(m.subagentFanOut?.subagents ?? []), ...children]) {
        if (!child.id) continue
        const latest = child.events?.at(-1)
        put('child:' + child.id, 'Subagent', child.name, child.name, child.status, m,
          child.result, latest?.kind === 'tool' ? 'Tool activity' : latest?.kind === 'output' ? 'Output recorded' : undefined)
      }
    }
    if (m.teamRun) for (const leg of m.teamRun.legs) {
      put('team:' + m.teamRun.batch_id + ':' + leg.id, 'Team run', leg.label, leg.id, leg.status, m)
    }
    const receipt = m.externalTask
    if (receipt) {
      const status = receipt.state === 'cancel_requested' ? 'Cancellation requested'
        : receipt.state === 'unknown' ? 'Execution unknown'
        : receipt.task_status || receipt.state
      put('external:' + receipt.task_ref, 'Submission receipt', receipt.task_identifier || receipt.task_ref,
        receipt.source, status, m)
    }
  }
  return rows
}
