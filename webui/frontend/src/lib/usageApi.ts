import { apiGet, apiPut } from './api/client'

export type QuotaUnit = 'tokens' | 'usd' | 'percent'

export interface ProviderQuotaLimit {
  provider_id: string
  unit: QuotaUnit
  soft_warning: number | null
  hard_stop: number | null
  fanout_hard_stop: number | null
  window_seconds: number
}

export interface SessionQuotaLimit {
  max_tokens: number | null
  max_usd: number | null
  max_context_percent: number | null
  soft_warning_ratio: number
}

export interface ProviderUsageSnapshot {
  provider_id: string
  tokens: number
  spend_usd: number | null
  spend_known?: boolean
  window_seconds: number
  percent?: number | null
  reset_at?: string | null
  limit: ProviderQuotaLimit | null
}

export interface SessionUsageSnapshot {
  tokens?: number
  spend_usd?: number | null
  context_percent?: number | null
}

export interface UsageSummaryResponse {
  storage?: 'process' | 'shared_local'
  object: string
  window_seconds: number
  providers: ProviderUsageSnapshot[]
  session: SessionUsageSnapshot | null
  session_limit: SessionQuotaLimit | null
}

export interface UsageLimitsResponse {
  object: string
  providers: ProviderQuotaLimit[]
  session_limit: SessionQuotaLimit | null
  note?: string
}

export interface UsageLimitsUpdatePayload {
  providers?: ProviderQuotaLimit[]
  session_limit?: SessionQuotaLimit | null
  replace?: boolean
}

export function fetchUsageSummary(sessionId = ''): Promise<UsageSummaryResponse> {
  const qs = sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : ''
  return apiGet<UsageSummaryResponse>(`/v1/usage/summary/${qs}`)
}

export function fetchUsageLimits(): Promise<UsageLimitsResponse> {
  return apiGet<UsageLimitsResponse>('/v1/usage/limits/')
}

export function updateUsageLimits(payload: UsageLimitsUpdatePayload): Promise<UsageLimitsResponse> {
  return apiPut<UsageLimitsResponse>('/v1/usage/limits/', payload)
}

export interface QuotaBannerState {
  level: 'ok' | 'warning' | 'blocked' | 'unknown'
  scope: 'provider' | 'session' | null
  label: string
  detail: string
  resetAt?: string | null
}

function knownNumber(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function evaluateQuotaBannerState(
  summary: UsageSummaryResponse | null | undefined,
  activeProviderId = '',
): QuotaBannerState {
  if (!summary) return { level: 'ok', scope: null, label: '', detail: '' }

  // 1. Check session caps first (most specific to current thread).
  // A missing meter is remembered and does not hide a later hard stop.
  const sess = summary.session
  const sLimit = summary.session_limit
  let sessionWarning: QuotaBannerState | null = null
  let sessionUnknown: QuotaBannerState | null = null
  if (sess && sLimit) {
    const ratio = Number.isFinite(sLimit.soft_warning_ratio) ? sLimit.soft_warning_ratio : 0.75
    const checks: Array<{ used: number | null; max: number | null; unit: string }> = [
      { used: knownNumber(sess.tokens), max: sLimit.max_tokens, unit: 'tokens' },
      { used: knownNumber(sess.spend_usd), max: sLimit.max_usd, unit: 'USD' },
      { used: knownNumber(sess.context_percent), max: sLimit.max_context_percent, unit: '%' },
    ]
    for (const c of checks) {
      if (c.max == null || c.max < 0) continue
      if (c.used == null) {
        sessionUnknown ??= {
          level: 'unknown',
          scope: 'session',
          label: 'Session usage unknown',
          detail: `${c.unit} usage for this session is unknown, not zero.`,
        }
        continue
      }
      if (c.used >= c.max) {
        return {
          level: 'blocked',
          scope: 'session',
          label: 'Session quota limit reached',
          detail: `${c.used} / ${c.max} ${c.unit} used in this session.`,
        }
      }
      if (c.used >= c.max * ratio) {
        sessionWarning ??= {
          level: 'warning',
          scope: 'session',
          label: 'Approaching session quota limit',
          detail: `${c.used} / ${c.max} ${c.unit} used in this session.`,
        }
      }
    }
  }

  // 2. Check provider caps (active provider if known, else worst across providers).
  // A partial summary with no provider list is "nothing metered", not a crash.
  const providers = Array.isArray(summary.providers) ? summary.providers : []
  const candidates = activeProviderId
    ? providers.filter((p) => p.provider_id === activeProviderId)
    : providers

  let warning: QuotaBannerState | null = null
  let unknown: QuotaBannerState | null = null
  for (const p of candidates) {
    const lim = p.limit
    if (!lim) continue
    const used =
      lim.unit === 'usd'
        ? knownNumber(p.spend_usd)
        : lim.unit === 'percent'
          ? knownNumber(p.percent)
          : knownNumber(p.tokens)
    const unitLabel = lim.unit === 'usd' ? 'USD' : lim.unit === 'percent' ? '%' : 'tokens'
    const capConfigured = lim.hard_stop != null || lim.soft_warning != null
    if (used == null) {
      if (capConfigured) {
        unknown ??= {
          level: 'unknown',
          scope: 'provider',
          label: `Provider usage unknown (${p.provider_id})`,
          detail: `${unitLabel} usage is unknown, not zero.`,
          resetAt: p.reset_at ?? null,
        }
      }
      continue
    }
    if (lim.hard_stop != null && used >= lim.hard_stop) {
      return {
        level: 'blocked',
        scope: 'provider',
        label: `Provider quota limit reached (${p.provider_id})`,
        detail: `${used} / ${lim.hard_stop} ${unitLabel} used.`,
        resetAt: p.reset_at ?? null,
      }
    }
    if (!warning && lim.soft_warning != null && used >= lim.soft_warning) {
      warning = {
        level: 'warning',
        scope: 'provider',
        label: `Approaching provider quota (${p.provider_id})`,
        detail: `${used} / ${lim.soft_warning} ${unitLabel} soft warning threshold reached.`,
        resetAt: p.reset_at ?? null,
      }
    }
  }
  return sessionWarning ?? warning ?? sessionUnknown ?? unknown ?? { level: 'ok', scope: null, label: '', detail: '' }
}
