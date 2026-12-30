import { AlertTriangle, Ban, CircleHelp } from 'lucide-react'
import { evaluateQuotaBannerState, type UsageSummaryResponse } from '../lib/usageApi'

export interface QuotaBannerProps {
  summary: UsageSummaryResponse | null | undefined
  activeProviderId?: string
  onOpenSettings?: () => void
}

export default function QuotaBanner({
  summary,
  activeProviderId = '',
  onOpenSettings,
}: QuotaBannerProps) {
  const state = evaluateQuotaBannerState(summary, activeProviderId)
  if (state.level === 'ok') return null

  const scopeLabel = state.scope === 'session' ? 'Session cap' : 'Provider cap'

  if (state.level === 'warning') {
    return (
      <div
        role="status"
        data-testid="quota-warning-badge"
        data-scope={state.scope ?? undefined}
        className="mx-3 mb-1 flex flex-wrap items-center gap-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1 text-xs text-base-content"
      >
        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
        <span className="font-medium">{state.label}</span>
        <span className="opacity-75">{state.detail}</span>
        {state.resetAt ? (
          <span className="opacity-65">Resets {state.resetAt}</span>
        ) : null}
        {onOpenSettings ? (
          <button
            type="button"
            className="btn btn-ghost btn-xs ml-auto px-1.5"
            data-testid="quota-banner-open-settings"
            onClick={onOpenSettings}
          >
            Usage &amp; Quotas
          </button>
        ) : null}
      </div>
    )
  }

  if (state.level === 'unknown') {
    return (
      <div
        role="status"
        data-testid="quota-unknown-banner"
        data-scope={state.scope ?? undefined}
        className="mx-3 mb-1 flex flex-wrap items-center gap-2 rounded-md border border-info/40 bg-info/10 px-2.5 py-1 text-xs text-base-content"
      >
        <CircleHelp className="h-3.5 w-3.5 shrink-0 text-info" aria-hidden="true" />
        <span className="font-medium">{state.label}</span>
        <span className="opacity-75">{state.detail}</span>
        {onOpenSettings ? (
          <button
            type="button"
            className="btn btn-ghost btn-xs ml-auto px-1.5"
            data-testid="quota-banner-open-settings"
            onClick={onOpenSettings}
          >
            Usage &amp; Quotas
          </button>
        ) : null}
      </div>
    )
  }

  return (
    <div
      role="alert"
      data-testid="quota-blocked-banner"
      data-scope={state.scope ?? undefined}
      className="mx-3 mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-error/50 bg-error/10 px-3 py-2 text-xs text-base-content"
    >
      <Ban className="h-4 w-4 shrink-0 text-error" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="badge badge-xs badge-error">{scopeLabel}</span>
          <span className="font-semibold">{state.label}</span>
        </div>
        <p className="mt-0.5 opacity-80">
          {state.detail}
          {state.resetAt ? ` Resets ${state.resetAt}.` : ''}
        </p>
      </div>
      {onOpenSettings ? (
        <button
          type="button"
          className="btn btn-error btn-xs shrink-0"
          data-testid="quota-banner-open-settings"
          onClick={onOpenSettings}
        >
          Raise limit
        </button>
      ) : null}
    </div>
  )
}
