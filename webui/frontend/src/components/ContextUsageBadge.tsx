import { formatUsageTokens, formatUsageBadgeLabel, type ContextUsage } from '../lib/contextUsage'

export interface ContextUsageBadgeProps {
  usage: ContextUsage | null
  onOpenDetail?: () => void
}

/**
 * Use the reported context snapshot. Never infer a limit from a gateway alias.
 */
export function ContextUsageBadge({ usage, onOpenDetail }: ContextUsageBadgeProps) {
  if (!usage) return null
  const label = formatUsageBadgeLabel(usage)
  const limit = usage.window && usage.window > 0 ? usage.window : null
  const percent = limit ? Math.round(usage.tokens * 100 / limit) : null
  const title = (usage.estimate ? 'Estimate (chars/4). ' : '') +
    `Stored context · ${usage.tokens} tokens` +
    (limit ? ` / ${limit} (${percent}%)` : ' · limit unknown') +
    (usage.last_output ? `. Last assistant message${usage.estimate ? ' estimate' : ''}: ${usage.last_output} tokens` : '') +
    '. The next request can differ, especially for a focused reply.'
  return (
    <button
      type="button"
      className="badge badge-ghost badge-sm h-auto gap-1 px-2 py-1 font-normal normal-case text-base-content/70 hover:bg-base-300/40"
      data-testid="context-usage-badge"
      aria-label="Context window usage" aria-description={title}
      title={title}
      onClick={onOpenDetail}
    >
      {percent === null ? <span className="size-3 shrink-0 rounded-full border border-dashed border-current" aria-hidden /> : <span role="img" aria-label={`${usage.estimate ? 'Estimated ' : ''}context occupancy ${percent}%`}
        className="size-3 shrink-0 rounded-full" style={{
          background: `conic-gradient(currentColor ${Math.min(100, percent)}%, var(--color-base-300) 0)`,
          maskImage: 'radial-gradient(transparent 40%, black 44%)',
        }} />}
      <span className="tabular-nums whitespace-nowrap os-context-full">{label}</span>
      <span className="tabular-nums whitespace-nowrap os-context-short" aria-hidden>
        {formatUsageTokens(usage.tokens)}{limit ? <>{'/'}<wbr />{formatUsageTokens(limit)}</> : ' tok · ?'}
      </span>
    </button>
  )
}
