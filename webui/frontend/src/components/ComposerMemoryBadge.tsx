import { Brain } from 'lucide-react'

export interface ComposerMemoryBadgeProps {
  onClick: () => void
  count?: number
  disabled?: boolean
}

export function ComposerMemoryBadge({
  onClick,
  count,
  disabled = false,
}: ComposerMemoryBadgeProps) {
  return (
    <button
      type="button"
      className="os-composer__plugin-control"
      aria-label="Memories: insert an agent memory"
      onClick={onClick}
      disabled={disabled}
      title="Durable agent memories (REQ-2592)"
      data-testid="composer-memory-btn"
    >
      <Brain className="h-3 w-3" aria-hidden="true" />
      <span className="os-composer__plugin-label">Memories</span>
      {typeof count === 'number' && count > 0 ? (
        <span className="badge badge-xs badge-primary ml-0.5">{count}</span>
      ) : null}
    </button>
  )
}
