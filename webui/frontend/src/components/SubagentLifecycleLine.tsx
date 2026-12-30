import SubagentGlyph from './SubagentGlyph'
import CollapsedToolCalls from './CollapsedToolCalls'
import type { SubagentLifecycleEvent } from '../lib/subagentLifecycle'
import './subagentHistory.css'

export interface SubagentLifecycleLineProps {
  event: SubagentLifecycleEvent
  onOpenRun?: (id: string) => void
}

export default function SubagentLifecycleLine({ event, onOpenRun }: SubagentLifecycleLineProps) {
  const pairs = event.ids.map((id, index) => ({
    id,
    name: event.names[index] || id,
  }))
  const status =
    event.phase === 'started'
      ? 'running'
      : event.phase === 'failed'
        ? 'failed'
        : event.phase === 'cancelled'
          ? 'cancelled'
          : 'completed'
  return (
    <div
      className="os-subagent-lifecycle"
      data-testid="subagent-lifecycle-line"
      data-phase={event.phase}
    >
      <div className="os-subagent-lifecycle__row">
        <div className="os-subagent-lifecycle__glyphs" data-testid="subagent-lifecycle-glyphs">
          {pairs.map((pair) => (
            <button
              key={pair.id}
              type="button"
              className="os-subagent-lifecycle__glyph"
              data-testid="subagent-lifecycle-glyph"
              data-subagent-id={pair.id}
              aria-label={`Open ${pair.name}`}
              onClick={() => onOpenRun?.(pair.id)}
            >
              <SubagentGlyph agentId={pair.id} status={status} />
            </button>
          ))}
        </div>
        <p className="os-subagent-lifecycle__text" data-testid="subagent-lifecycle-text">
          {pairs.map((pair, index) => (
            <span key={pair.id}>
              <button
                type="button"
                className="os-subagent-lifecycle__name"
                onClick={() => onOpenRun?.(pair.id)}
              >
                {pair.name}
              </button>
              {index < pairs.length - 2 ? ', ' : index === pairs.length - 2 ? ' and ' : ''}
            </span>
          ))}
          {pairs.length > 0 ? ' ' : ''}
          {event.phase === 'started'
            ? 'started working'
            : event.phase === 'failed'
              ? 'failed'
              : event.phase === 'cancelled'
                ? 'cancelled'
                : 'finished'}
        </p>
      </div>
      {event.toolSummary?.text ? (
        <CollapsedToolCalls text={event.toolSummary.text} details={event.toolSummary.details} />
      ) : null}
    </div>
  )
}
