import { useEffect, useMemo, useState } from 'react'
import {
  DYNAMIC_SUBAGENT_SPAWNED_EVENT,
  getDynamicSubagent,
  type DynamicSubagent,
  type SubagentRunEvent,
} from '../lib/dynamicSubagents'
import { resolveSubagentName } from '../lib/subagentName'
import SubagentGlyph from './SubagentGlyph'
import './subagentHistory.css'

export interface SubagentRunViewProps {
  runId: string
  onBack?: () => void
}

function eventsFor(run: DynamicSubagent): SubagentRunEvent[] {
  if (Array.isArray(run.events) && run.events.length > 0) return run.events
  const synthesized: SubagentRunEvent[] = []
  if (run.task && run.task !== run.prompt) {
    synthesized.push({ kind: 'output', text: String(run.task) })
  }
  return synthesized
}

export default function SubagentRunView({ runId, onBack }: SubagentRunViewProps) {
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const refresh = () => setRevision((current) => current + 1)
    window.addEventListener(DYNAMIC_SUBAGENT_SPAWNED_EVENT, refresh)
    return () => window.removeEventListener(DYNAMIC_SUBAGENT_SPAWNED_EVENT, refresh)
  }, [])
  const run = useMemo(() => getDynamicSubagent(runId), [runId, revision])
  if (!run) {
    return (
      <article className="os-subagent-run" data-testid="subagent-run-view">
        {onBack ? (
          <button type="button" className="os-subagent-run__back" onClick={onBack}>
            Back
          </button>
        ) : null}
        <p className="os-subagent-run__body">This subagent run is no longer available.</p>
      </article>
    )
  }

  const name = resolveSubagentName({
    name: run.name,
    prompt: run.prompt || run.task,
    id: run.id,
    role: run.role,
  })
  const prompt = String(run.prompt || run.task || '').trim()
  const result = String(run.result || run.summary || '').trim()
  const events = eventsFor(run)

  return (
    <article className="os-subagent-run" data-testid="subagent-run-view" aria-label={`${name} run`}>
      {onBack ? (
        <button type="button" className="os-subagent-run__back" onClick={onBack}>
          Back
        </button>
      ) : null}
      <h2 className="os-subagent-run__title">
        <SubagentGlyph agentId={run.id} status={run.status} />
        <span>{name}</span>
      </h2>
      {prompt ? (
        <section className="os-subagent-run__section">
          <h3 className="os-subagent-run__label">Prompt</h3>
          <p className="os-subagent-run__body" data-testid="subagent-run-prompt">
            {prompt}
          </p>
        </section>
      ) : null}
      {events.length > 0 ? (
        <section className="os-subagent-run__section" data-testid="subagent-run-events">
          <h3 className="os-subagent-run__label">Execution</h3>
          {events.map((event, index) => {
            if (event.kind === 'tool') {
              return (
                <div key={`${event.name}-${index}`} className="os-subagent-run__tool">
                  <div className="os-subagent-run__tool-name">{event.name}</div>
                  {event.output ? <p className="os-subagent-run__tool-out">{event.output}</p> : null}
                </div>
              )
            }
            return (
              <p key={`${event.kind}-${index}`} className="os-subagent-run__body">
                {event.text}
              </p>
            )
          })}
        </section>
      ) : null}
      {result ? (
        <section className="os-subagent-run__section">
          <h3 className="os-subagent-run__label">Result</h3>
          <p className="os-subagent-run__body" data-testid="subagent-run-result">
            {result}
          </p>
        </section>
      ) : null}
    </article>
  )
}
