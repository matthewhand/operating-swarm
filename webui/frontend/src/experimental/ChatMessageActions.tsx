import { RotateCcw } from 'lucide-react'
import { useActionRowLabels } from '../lib/actionRowLabelsContext'

/**
 * EXPERIMENTAL: per-message actions for assistant chat bubbles.
 *
 * Retry re-sends the preceding user message through the normal send path.
 * Copy lives in MessageRowActions (hover-only); this
 * footer combines into the horizontal actions line (#70). Toggle off with:
 *   localStorage.setItem('swarm_experimental_chat_message_actions', 'off')
 *
 * Reply lives in MessageRowActions. This footer stays Retry-only: there is no
 * reaction control anywhere in the operator's row, because reactions are
 * agent-to-operator acknowledgements (#1927).
 */

export function ChatMessageActions({
  text: _text,
  onRetry,
  className,
}: {
  text: string
  onRetry?: () => void
  className?: string
}) {
  const labels = useActionRowLabels()
  if (!onRetry) return null

  return (
    <div className={className ?? 'inline-flex items-center'}>
      <button
        type="button"
        className="btn btn-ghost btn-xs gap-1"
        onClick={onRetry}
        aria-label="Resend the previous message"
        title="Resend the previous message"
      >
        <RotateCcw className="h-3 w-3" aria-hidden="true" />
        {labels ? 'Retry' : null}
      </button>
    </div>
  )
}
