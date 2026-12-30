import { Badge, Button } from './DaisyUI'
import { FileText, PenLine, Search, Terminal } from 'lucide-react'
import type { ToolCallState, ToolCallStatus } from '../lib/safety'
import { resolveToolStatus, type ToolStatusIcon } from '../lib/toolCallStatus'

function renderToolStatusIcon(icon?: ToolStatusIcon) {
  if (icon === 'pen') {
    return <PenLine className="h-3 w-3 text-purple-400 shrink-0" aria-hidden="true" data-testid="tool-status-icon" />
  }
  if (icon === 'search') {
    return <Search className="h-3 w-3 text-sky-400 shrink-0" aria-hidden="true" data-testid="tool-status-icon" />
  }
  if (icon === 'terminal') {
    return <Terminal className="h-3 w-3 text-amber-400 shrink-0" aria-hidden="true" data-testid="tool-status-icon" />
  }
  if (icon === 'file') {
    return <FileText className="h-3 w-3 text-emerald-400 shrink-0" aria-hidden="true" data-testid="tool-status-icon" />
  }
  return null
}

export type ToolDecision = 'allow' | 'always' | 'deny'

const STATUS_LABEL: Record<ToolCallStatus, string> = {
  running: 'Running',
  allowed: 'Allowed',
  done: 'Done',
  denied: 'Denied',
  error: 'Error',
  backgrounded: 'Backgrounded',
}

function badgeType(status: ToolCallStatus): 'info' | 'success' | 'error' {
  if (status === 'running' || status === 'backgrounded') return 'info'
  if (status === 'denied' || status === 'error') return 'error'
  return 'success'
}

export interface ToolStatusBadgeProps {
  status: ToolCallStatus
  toolName?: string | null
  designation?: string | null
}

export function ToolStatusBadge({ status, toolName, designation }: ToolStatusBadgeProps) {
  const running = status === 'running'
  const custom = running && toolName ? resolveToolStatus(toolName, designation) : null
  const isCustom = Boolean(custom?.hasCustomStatus)

  if (running && isCustom && custom) {
    return (
      <Badge
        size="sm"
        className={`os-tool-badge-running ${custom.badgeClass || 'os-tool-status--memory'}`}
      >
        <span
          data-testid="tool-status-badge"
          data-status={status}
          data-tool-family={custom.family}
          data-custom-status="true"
          className="flex items-center gap-1"
        >
          {renderToolStatusIcon(custom.icon)}
          <span className="os-tool-status-text">{custom.label}</span>
        </span>
      </Badge>
    )
  }

  return (
    <Badge
      type={badgeType(status)}
      size="sm"
      className={running ? 'os-tool-badge-running' : undefined}
    >
      <span data-testid="tool-status-badge" data-status={status}>
        {STATUS_LABEL[status]}
      </span>
    </Badge>
  )
}

export interface ToolCallPopupProps {
  tool: ToolCallState
  onDecision?: (decision: ToolDecision) => void
  onDetach?: (toolId: string) => void
  /**
   * #1764: when the under-message RunningStopBadge already names this call
   * (`Running · <tool>`), hide the in-bubble status badge so one tool never
   * paints two identical Running pills. Omitted / false keeps the badge
   * (late frames, seats with no tool_phase, GenerationsPanel).
   */
  hideRunningBadge?: boolean
}

/** Assistant-message tool popup: coloured badge + Safety approval card. */
export function ToolCallPopup({ tool, onDecision, onDetach, hideRunningBadge = false }: ToolCallPopupProps) {
  const showStatusBadge = !(hideRunningBadge && tool.status === 'running')
  return (
    <div className="os-tool-popup mt-2" data-tool-name={tool.name} data-tool-status={tool.status}>
      <div className="flex items-center gap-2">
        <span className="font-mono text-xs">{tool.name}</span>
        {showStatusBadge ? <ToolStatusBadge status={tool.status} toolName={tool.name} /> : null}
        {tool.status === 'running' && tool.backgroundable === true && onDetach ? (
          <Button
            type="button"
            size="xs"
            color="ghost"
            className="border border-base-300 text-xs px-2 h-6 min-h-0"
            aria-label="Move tool execution to background (Ctrl-B)"
            title="Move tool execution to background (Ctrl-B)"
            data-testid="tool-detach-button"
            onClick={() => onDetach(tool.id)}
          >
            Background
          </Button>
        ) : null}
      </div>
      {tool.needsApproval ? (
        <div
          className="os-safety-approval mt-2 rounded-box border border-base-300 bg-base-100 p-3"
          role="dialog"
          aria-label="Safety approval"
        >
          <p className="text-sm">
            Safety is concerned about <span className="font-mono">{tool.name}</span>.
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              color="success"
              onClick={() => onDecision?.('allow')}
            >
              Allow once
            </Button>
            <Button
              type="button"
              size="sm"
              color="info"
              onClick={() => onDecision?.('always')}
            >
              Always allow
            </Button>
            <Button
              type="button"
              size="sm"
              color="error"
              onClick={() => onDecision?.('deny')}
            >
              Deny
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

export default ToolCallPopup
