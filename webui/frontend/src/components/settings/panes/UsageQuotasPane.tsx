import { useCallback, useEffect, useRef, useState } from 'react'
import {
  fetchUsageLimits,
  fetchUsageSummary,
  updateUsageLimits,
  type ProviderQuotaLimit,
  type ProviderUsageSnapshot,
  type QuotaUnit,
  type SessionQuotaLimit,
  type UsageSummaryResponse,
} from '../../../lib/usageApi'

const DEFAULT_WINDOW_SECONDS = 86400 * 7

function parseOptNum(raw: string): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const n = Number(trimmed)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function formatProviderUsage(snap: ProviderUsageSnapshot | undefined): string {
  if (!snap) return 'usage unknown'
  const tokens = Number.isFinite(snap.tokens)
    ? `${snap.tokens.toLocaleString()} tok`
    : 'tokens unknown'
  const spend = typeof snap.spend_usd === 'number' && Number.isFinite(snap.spend_usd)
    ? `$${snap.spend_usd.toFixed(4)}`
    : 'spend unknown'
  return `${tokens} · ${spend}`
}

function emptyProviderRule(providerId: string): ProviderQuotaLimit {
  return {
    provider_id: providerId,
    unit: 'tokens',
    soft_warning: null,
    hard_stop: null,
    fanout_hard_stop: null,
    window_seconds: DEFAULT_WINDOW_SECONDS,
  }
}

export function UsageQuotasPane() {
  const [storage, setStorage] = useState<UsageSummaryResponse['storage']>()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savedMsg, setSavedMsg] = useState<string | null>(null)
  const [usageByProvider, setUsageByProvider] = useState<Record<string, ProviderUsageSnapshot>>({})
  const [rules, setRules] = useState<ProviderQuotaLimit[]>([])
  const [newProviderId, setNewProviderId] = useState('')
  const [sessionMaxTokens, setSessionMaxTokens] = useState('')
  const [sessionMaxUsd, setSessionMaxUsd] = useState('')
  const [sessionMaxCtx, setSessionMaxCtx] = useState('')
  const [sessionWarnRatio, setSessionWarnRatio] = useState('0.75')
  const loadSeq = useRef(0)

  const loadAll = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true)
    setError(null)
    try {
      const [summary, limits] = await Promise.all([
        fetchUsageSummary(),
        fetchUsageLimits(),
      ])
      const map: Record<string, ProviderUsageSnapshot> = {}
      const ids = new Set<string>()
      for (const p of summary.providers ?? []) {
        map[p.provider_id] = p
        ids.add(p.provider_id)
      }
      const ruleMap = new Map<string, ProviderQuotaLimit>()
      for (const r of limits.providers ?? []) {
        ruleMap.set(r.provider_id, r)
        ids.add(r.provider_id)
      }
      if (seq !== loadSeq.current) return
      setStorage(summary.storage)
      setUsageByProvider(map)
      setRules(Array.from(ids).sort().map((id) => ruleMap.get(id) ?? emptyProviderRule(id)))
      const sLim = limits.session_limit
      setSessionMaxTokens(sLim?.max_tokens != null ? String(sLim.max_tokens) : '')
      setSessionMaxUsd(sLim?.max_usd != null ? String(sLim.max_usd) : '')
      setSessionMaxCtx(sLim?.max_context_percent != null ? String(sLim.max_context_percent) : '')
      setSessionWarnRatio(sLim?.soft_warning_ratio != null ? String(sLim.soft_warning_ratio) : '0.75')
    } catch (err) {
      if (seq !== loadSeq.current) return
      setError(err instanceof Error ? err.message : 'Failed to load usage and quota limits.')
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadAll()
    return () => {
      loadSeq.current += 1
    }
  }, [loadAll])

  const patchRule = (providerId: string, patch: Partial<ProviderQuotaLimit>) => {
    setSavedMsg(null)
    setRules((prev) => prev.map((r) => (r.provider_id === providerId ? { ...r, ...patch } : r)))
  }

  const handleAddProvider = () => {
    const id = newProviderId.trim()
    if (!id) return
    if (rules.some((r) => r.provider_id === id)) {
      setNewProviderId('')
      return
    }
    setRules((prev) =>
      [...prev, emptyProviderRule(id)].sort((a, b) => a.provider_id.localeCompare(b.provider_id)),
    )
    setNewProviderId('')
  }

  const handleSave = async () => {
    setSaving(true)
    setError(null)
    setSavedMsg(null)
    const maxTokensParsed = parseOptNum(sessionMaxTokens)
    const sessionLimit: SessionQuotaLimit = {
      max_tokens: maxTokensParsed != null ? Math.floor(maxTokensParsed) : null,
      max_usd: parseOptNum(sessionMaxUsd),
      max_context_percent: parseOptNum(sessionMaxCtx),
      soft_warning_ratio: parseOptNum(sessionWarnRatio) ?? 0.75,
    }
    try {
      const updated = await updateUsageLimits({ providers: rules, session_limit: sessionLimit })
      const ruleMap = new Map(updated.providers.map((r) => [r.provider_id, r]))
      setRules((prev) => prev.map((r) => ruleMap.get(r.provider_id) ?? r))
      setSavedMsg('Usage limits saved.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save usage limits.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-4" data-testid="settings-usage-quotas-pane">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">Usage &amp; Quotas</h3>
          <p className="text-xs text-base-content/60">
            Track usage per provider and set soft warnings or hard stops. Empty values mean no limit.
          </p>
        </div>
        <button type="button" className="btn btn-ghost btn-xs" onClick={() => void loadAll()} disabled={loading} data-testid="usage-quotas-refresh">Refresh</button>
      </div>
      {storage && !error && (
        <p className="text-xs text-base-content/70" data-testid="usage-storage">
          {storage === 'shared_local'
            ? 'Workers sharing this local journal retain limits across restarts. API job totals include estimates and pending reservations.'
            : 'Usage and limits apply to this process only and reset when it restarts.'}
        </p>
      )}
      {error ? <p className="text-xs text-error" role="alert" data-testid="usage-quotas-error">{error}</p> : null}
      {savedMsg ? <p className="text-xs text-success" role="status" data-testid="usage-quotas-saved">{savedMsg}</p> : null}
      <section className="space-y-2">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-base-content/60">Per-provider limits</h4>
        {rules.length === 0 && !loading && !error ? <p className="text-xs text-base-content/60" data-testid="usage-quotas-empty">No providers tracked yet.</p> : null}
        {rules.length === 0 && !loading && error ? <p className="text-xs text-base-content/60" data-testid="usage-quotas-load-failed">Usage could not be loaded. Nothing on screen is a measurement of zero.</p> : null}
        {rules.map((rule) => {
          const snap = usageByProvider[rule.provider_id]
          return (
            <div key={rule.provider_id} data-testid={`usage-provider-row-${rule.provider_id}`} className="space-y-2 rounded-lg border border-base-300 bg-base-200/40 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-xs font-medium">{rule.provider_id}</span>
                <span className="text-xs tabular-nums text-base-content/70" data-testid={`usage-provider-totals-${rule.provider_id}`}>
                  {formatProviderUsage(snap)}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <label className="form-control">
                  <span className="text-xs text-base-content/60">Unit</span>
                  <select className="select select-xs select-bordered" data-testid={`usage-unit-${rule.provider_id}`} value={rule.unit} onChange={(e) => patchRule(rule.provider_id, { unit: e.target.value as QuotaUnit })}>
                    <option value="tokens">tokens</option>
                    <option value="usd">USD</option>
                    <option value="percent">%</option>
                  </select>
                </label>
                <label className="form-control">
                  <span className="text-xs text-base-content/60">Soft warning</span>
                  <input type="number" min="0" step="any" className="input input-xs input-bordered tabular-nums" data-testid={`usage-soft-${rule.provider_id}`} value={rule.soft_warning ?? ''} onChange={(e) => patchRule(rule.provider_id, { soft_warning: parseOptNum(e.target.value) })} placeholder="No limit" />
                </label>
                <label className="form-control">
                  <span className="text-xs text-base-content/60">Hard stop</span>
                  <input type="number" min="0" step="any" className="input input-xs input-bordered tabular-nums" data-testid={`usage-hard-${rule.provider_id}`} value={rule.hard_stop ?? ''} onChange={(e) => patchRule(rule.provider_id, { hard_stop: parseOptNum(e.target.value) })} placeholder="No limit" />
                </label>
                <label className="form-control">
                  <span className="text-xs text-base-content/60">Fan-out stop</span>
                  <input type="number" min="0" step="any" className="input input-xs input-bordered tabular-nums" data-testid={`usage-fanout-${rule.provider_id}`} value={rule.fanout_hard_stop ?? ''} onChange={(e) => patchRule(rule.provider_id, { fanout_hard_stop: parseOptNum(e.target.value) })} placeholder="No limit" />
                </label>
              </div>
            </div>
          )
        })}
        <div className="flex items-center gap-2 pt-1">
          <input type="text" className="input input-xs input-bordered flex-1" placeholder="Provider ID (e.g. litellm, openai)" aria-label="New provider ID" data-testid="usage-add-provider-input" value={newProviderId} onChange={(e) => setNewProviderId(e.target.value)} />
          <button type="button" className="btn btn-outline btn-xs" onClick={handleAddProvider} data-testid="usage-add-provider-btn">Add</button>
        </div>
      </section>
      <section className="space-y-2 border-t border-base-300 pt-3">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-base-content/60">Per-session default limit</h4>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <label className="form-control"><span className="text-xs text-base-content/60">Max tokens</span><input type="number" min="0" step="1" className="input input-xs input-bordered tabular-nums" data-testid="usage-session-max-tokens" value={sessionMaxTokens} onChange={(e) => setSessionMaxTokens(e.target.value)} placeholder="No limit" /></label>
          <label className="form-control"><span className="text-xs text-base-content/60">Max USD</span><input type="number" min="0" step="any" className="input input-xs input-bordered tabular-nums" data-testid="usage-session-max-usd" value={sessionMaxUsd} onChange={(e) => setSessionMaxUsd(e.target.value)} placeholder="No limit" /></label>
          <label className="form-control">
            <span className="text-xs text-base-content/60">Max context %</span>
            <input type="number" min="0" max="100" step="any" className="input input-xs input-bordered tabular-nums" data-testid="usage-session-max-ctx" value={sessionMaxCtx} onChange={(e) => setSessionMaxCtx(e.target.value)} placeholder="No limit" />
          </label>
          <label className="form-control">
            <span className="text-xs text-base-content/60">Warn ratio</span>
            <input type="number" min="0" max="1" step="0.05" className="input input-xs input-bordered tabular-nums" data-testid="usage-session-warn-ratio" value={sessionWarnRatio} onChange={(e) => setSessionWarnRatio(e.target.value)} />
          </label>
        </div>
      </section>
      <div className="flex justify-end pt-2">
        <button type="button" className="btn btn-primary btn-xs" disabled={loading || saving} onClick={() => void handleSave()} data-testid="usage-quotas-save">{saving ? 'Saving…' : 'Save limits'}</button>
      </div>
    </div>
  )
}

export default UsageQuotasPane
