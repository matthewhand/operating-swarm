import { formatUsageTokens, type CacheObservation } from '../../lib/contextUsage'

const AVERAGE_TURNS = 4
const WIDTH = 72
const HEIGHT = 20

function rollingAverage(history: CacheObservation[]) {
  let segmentStart = 0
  return history.map((point, index) => {
    const previous = history[index - 1]
    const routeChanged = previous != null && (
      previous.gateway !== point.gateway ||
      (previous.model != null && point.model != null && previous.model !== point.model)
    )
    if (routeChanged) segmentStart = index
    const window = history.slice(Math.max(segmentStart, index + 1 - AVERAGE_TURNS), index + 1)
    const measured = window.flatMap((row) => row.cached_input_tokens == null ? [] : [row.cached_input_tokens])
    const average = point.cached_input_tokens == null
      ? null
      : measured.reduce((sum, count) => sum + count, 0) / measured.length
    return { ...point, routeChanged, average }
  })
}

export function ChatCacheTrend({ history }: { history?: CacheObservation[] }) {
  if (!history?.some((point) => point.cached_input_tokens != null)) return null
  const points = rollingAverage(history)
  const latest = points[points.length - 1]
  const max = Math.max(1, ...points.map((point) => point.average ?? 0))
  const x = (i: number) => 2 + i * (WIDTH - 4) / Math.max(1, points.length - 1)
  const y = (value: number) => HEIGHT - 2 - value / max * (HEIGHT - 4)
  const path = points.map((point, index) => {
    if (point.average == null) return ''
    const command = points[index - 1]?.average == null ? 'M' : 'L'
    return command + x(index) + ' ' + y(point.average)
  }).join(' ')

  return (
    <details className="relative ml-auto w-fit px-3" data-testid="chat-cache-trend">
      <summary
        aria-label="Cached input trend and recent turn values"
        className="flex min-h-11 cursor-pointer list-none items-center gap-2 text-xs text-base-content/70"
      >
        <span>Cache {latest.average == null ? 'unreported' : formatUsageTokens(latest.average)}</span>
        <svg width={WIDTH} height={HEIGHT} aria-hidden="true">
          <path d={path} fill="none" stroke="currentColor" strokeWidth={1.5} />
          {points.map((point, index) => (
            <g key={index}>
              {point.routeChanged ? (
                <line x1={x(index)} x2={x(index)} y1={1} y2={HEIGHT - 1}
                  stroke="currentColor" opacity={0.65} strokeDasharray="2 2" />
              ) : null}
              {point.average == null ? null : (
                <circle cx={x(index)} cy={y(point.average)} r={1.7} fill="currentColor" />
              )}
            </g>
          ))}
        </svg>
      </summary>
      <div className="absolute right-2 bottom-full z-20 w-64 max-w-[calc(100vw-2rem)] rounded-box border border-base-300 bg-base-100 p-3 text-xs shadow">
        <p className="font-medium">Cached input tokens</p>
        <p className="my-1 text-base-content/70">Average of up to four turns on the same route. Gaps mark unreported usage.</p>
        <ol className="max-h-48 space-y-1 overflow-auto" aria-label="Recent cached input observations" tabIndex={0}>
          {points.map((point, index) => (
            <li key={index} className="flex justify-between gap-2">
              <span className="min-w-0 break-words">
                {point.routeChanged ? 'Route changed' : 'Turn ' + (index + 1)}
                {point.model ? ' · ' + point.model : ''}
                {point.gateway === 'fallback' ? ' · fallback' : ''}
              </span>
              <span className="shrink-0 tabular-nums">
                {point.cached_input_tokens == null ? 'Unreported' : point.cached_input_tokens.toLocaleString()}
              </span>
            </li>
          ))}
        </ol>
      </div>
    </details>
  )
}
