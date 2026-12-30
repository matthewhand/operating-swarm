import { memo } from 'react'
import { Badge, Card } from './DaisyUI'
import AgentAvatar from './AgentAvatar'
import type { DelegatedActionData } from '../lib/delegatedAction'

export interface DelegatedActionCardProps {
  action: DelegatedActionData
  showAvatar?: boolean
  seatId?: string | null
  seatSrc?: string | null
  className?: string
}

function statusBadgeType(status: string): 'info' | 'success' | 'error' | 'neutral' {
  const s = status.toLowerCase()
  if (s === 'running' || s === 'in_progress') return 'info'
  if (s === 'done' || s === 'completed' || s === 'finished') return 'success'
  if (s === 'error' || s === 'denied' || s === 'failed') return 'error'
  return 'neutral'
}

function DelegatedActionCardComponent({
  action,
  showAvatar = false,
  seatId,
  seatSrc,
  className = '',
}: DelegatedActionCardProps) {
  const status = action.status || 'done'
  const title = `Delegated action: ${action.workerPersona}`

  return (
    <Card
      bordered
      compact
      className={`os-as-tool-card bg-base-100/90 border-base-300 w-full max-w-xl ${className}`.trim()}
      data-testid="as-tool-card"
      data-worker-persona={action.workerPersona}
      data-status={status}
      role="region"
      aria-label={title}
    >
      <div className="os-as-tool-card__header flex items-center justify-between gap-2 border-b border-base-200 pb-2">
        <div className="flex items-center gap-2.5">
          {showAvatar ? (
            <AgentAvatar
              agentId={action.workerAgentId || seatId}
              src={seatSrc}
              accessories={action.accessories}
              size="sm"
              alt={action.workerPersona}
            />
          ) : null}
          <div className="flex items-center gap-1.5">
            <span
              className="os-as-tool-worker-name font-semibold text-sm"
              data-testid="as-tool-worker-name"
            >
              {action.workerPersona}
            </span>
            <span
              className="badge badge-outline badge-xs font-mono text-[0.65rem] opacity-70"
              data-testid="as-tool-channel-badge"
            >
              as_tool
            </span>
          </div>
        </div>

        <span data-testid="as-tool-status">
          <Badge
            type={statusBadgeType(status)}
            size="sm"
            className="capitalize"
          >
            {status}
          </Badge>
        </span>
      </div>

      <div className="os-as-tool-card__body space-y-2 pt-2 text-xs">
        {action.input ? (
          <div className="os-as-tool-input-section bg-base-200/50 rounded p-2">
            <span className="font-semibold text-base-content/70 block mb-0.5">
              Task input:
            </span>
            <div
              className="text-base-content/90 font-mono text-[0.75rem] whitespace-pre-wrap break-words"
              data-testid="as-tool-input"
            >
              {action.input}
            </div>
          </div>
        ) : null}

        {action.result ? (
          <div className="os-as-tool-result-section bg-base-200/80 rounded p-2 border border-base-300/60">
            <span className="font-semibold text-base-content/70 block mb-0.5">
              Worker result:
            </span>
            <div
              className="text-base-content/90 font-mono text-[0.75rem] whitespace-pre-wrap break-words"
              data-testid="as-tool-result"
            >
              {action.result}
            </div>
          </div>
        ) : null}
      </div>
    </Card>
  )
}

export const DelegatedActionCard = memo(DelegatedActionCardComponent)
export default DelegatedActionCard
