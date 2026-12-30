import { useEffect, useMemo, useState } from 'react'
import {
  DYNAMIC_SUBAGENT_SPAWNED_EVENT,
  loadDynamicSubagents,
  type DynamicSubagent,
} from '../lib/dynamicSubagents'
import { resolveSubagentName } from '../lib/subagentName'
import {
  groupSubagentsForParent,
  subagentStatusLine,
  subagentTimeLabel,
} from '../lib/subagentHistory'
import SubagentGlyph from './SubagentGlyph'
import './subagentHistory.css'

export interface SubagentHistoryListProps {
  parentAgentId: string
  onOpenRun?: (id: string) => void
}

function displayName(item: DynamicSubagent): string {
  return resolveSubagentName({
    name: item.name,
    prompt: item.prompt || item.task,
    id: item.id,
    role: item.role,
  })
}

function rowLabel(item: DynamicSubagent, nowMs: number): string {
  const time = subagentTimeLabel(item, nowMs)
  const status = subagentStatusLine(item)
  return [displayName(item), status, time].filter(Boolean).join(', ')
}

export default function SubagentHistoryList({ parentAgentId, onOpenRun }: SubagentHistoryListProps) {
  const [items, setItems] = useState<DynamicSubagent[]>(() => loadDynamicSubagents())
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    const refresh = () => setItems(loadDynamicSubagents())
    window.addEventListener(DYNAMIC_SUBAGENT_SPAWNED_EVENT, refresh)
    return () => window.removeEventListener(DYNAMIC_SUBAGENT_SPAWNED_EVENT, refresh)
  }, [])

  const grouped = useMemo(
    () => groupSubagentsForParent(items, parentAgentId),
    [items, parentAgentId],
  )

  useEffect(() => {
    if (grouped.active.length === 0) return
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [grouped.active.length])

  if (!parentAgentId || (grouped.active.length === 0 && grouped.done.length === 0)) {
    return null
  }

  const renderRow = (item: DynamicSubagent) => (
    <button
      key={item.id}
      type="button"
      className="os-subagent-history__row"
      data-testid="subagent-history-row"
      data-subagent-id={item.id}
      aria-label={rowLabel(item, nowMs)}
      onClick={() => onOpenRun?.(item.id)}
    >
      <SubagentGlyph agentId={item.id} status={item.status} />
      <span className="os-subagent-history__copy">
        <span className="os-subagent-history__name">{displayName(item)}</span>
        <span className="os-subagent-history__status">{subagentStatusLine(item)}</span>
      </span>
      <span className="os-subagent-history__time">{subagentTimeLabel(item, nowMs)}</span>
    </button>
  )

  return (
    <section className="os-subagent-history" data-testid="subagent-history" aria-label="Subagents">
      {grouped.active.length > 0 ? (
        <div className="os-subagent-history__group" data-testid="subagent-history-active">
          <h3 className="os-subagent-history__heading">
            Active <span className="os-subagent-history__count">{grouped.active.length}</span>
          </h3>
          {grouped.active.map(renderRow)}
        </div>
      ) : null}
      {grouped.done.length > 0 ? (
        <div className="os-subagent-history__group" data-testid="subagent-history-done">
          <h3 className="os-subagent-history__heading">
            Done <span className="os-subagent-history__count">{grouped.done.length}</span>
          </h3>
          {grouped.done.map(renderRow)}
        </div>
      ) : null}
    </section>
  )
}
