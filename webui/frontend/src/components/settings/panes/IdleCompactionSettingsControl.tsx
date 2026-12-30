import { useEffect, useState } from 'react'
import { fetchUserPrefs, saveUserPrefs } from '../../../lib/userPrefs'
import {
  DEFAULT_IDLE_SETTINGS,
  normalizeIdleSettings,
  type IdleCompactionSettings,
} from '../../../lib/idleCompaction'

const PROVIDERS = [
  ['openai', 'OpenAI · 30-minute cache profile'],
  ['anthropic', 'Anthropic · standard five-minute cache'],
  ['anthropic_1h', 'Anthropic · optional one-hour cache'],
  ['google', 'Google Gemini · cache lifetime unverified'],
  ['other', 'Other / unknown provider'],
] as const

export function IdleCompactionSettingsControl() {
  const [policy, setPolicy] = useState<IdleCompactionSettings>(DEFAULT_IDLE_SETTINGS)
  const [saved, setSaved] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let mounted = true
    void fetchUserPrefs().then((pref) => {
      if (!mounted) return
      setPolicy(normalizeIdleSettings(pref?.context_idle_compaction))
      setLoading(false)
    }).catch(() => { if (mounted) setLoading(false) })
    return () => { mounted = false }
  }, [])

  const setProvider = (provider: keyof IdleCompactionSettings['providers'],
    changes: Partial<{ enabled: boolean; idle_minutes: number }>) => {
    setPolicy((current) => ({
      ...current,
      providers: {
        ...current.providers,
        [provider]: { ...current.providers[provider], ...changes },
      },
    }))
    setSaved('')
  }

  const save = async () => {
    setBusy(true)
    try {
      const result = await saveUserPrefs({ context_idle_compaction: policy })
      setSaved(result ? 'Saved' : 'Could not save settings')
    } catch {
      setSaved('Could not save settings')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="space-y-3 rounded-lg border border-base-300 p-3" aria-label="Idle auto-compaction settings">
      <div className="space-y-1">
        <h6 className="font-semibold">Idle auto-compaction</h6>
        <p className="text-xs text-base-content/70">
          Separate from the 80% before-send rule. A 25-minute default applies
          only to the eligible OpenAI 30-minute cache profile. No cache
          sharing across providers is possible; summarisation can still reduce
          later context costs, but may itself cost tokens. This preference does not
          start background calls unless the server operator has enabled the scheduler.
        </p>
      </div>
      <label className="flex min-h-11 items-center gap-3">
        <input type="checkbox" className="checkbox checkbox-sm"
          checked={policy.enabled}
          onChange={(event) => { setPolicy((old) => ({ ...old, enabled: event.target.checked })); setSaved('') }}
          disabled={loading} />
        <span>Enable idle auto-compaction for eligible API chats</span>
      </label>
      <label className="flex min-h-11 flex-wrap items-center gap-2">
        <span>When context exceeds</span>
        <input className="input input-bordered w-24" type="number" min={1} max={99}
          aria-label="Idle compaction context threshold percent"
          value={policy.threshold_pct}
          onChange={(event) => { setPolicy((old) => ({ ...old, threshold_pct: Math.max(1, Math.min(99, Number(event.target.value) || 1)) })); setSaved('') }} />
        <span>%</span>
      </label>
      <div className="space-y-2" role="group" aria-label="Per-provider idle compaction timing">
        {PROVIDERS.map(([provider, label]) => (
          <div key={provider} className="flex flex-wrap items-center gap-3 rounded-md border border-base-300 p-2">
            <label className="flex min-h-11 flex-1 items-center gap-2">
              <input type="checkbox" className="checkbox checkbox-sm"
                aria-label={`Enable idle compaction for ${provider}`}
                checked={policy.providers[provider].enabled} disabled={loading}
                onChange={(event) => setProvider(provider, { enabled: event.target.checked })} />
              <span className="text-sm">{label}</span>
            </label>
            <label className="flex min-h-11 items-center gap-2 text-sm">
              <span>After</span>
              <input type="number" className="input input-bordered w-24"
                min={1} max={1440} disabled={loading}
                aria-label={`${provider} idle minutes`}
                value={policy.providers[provider].idle_minutes}
                onChange={(event) => setProvider(provider, { idle_minutes: Math.max(1, Math.min(1440, Number(event.target.value) || 1)) })} />
              <span>min</span>
            </label>
          </div>
        ))}
      </div>
      <label className="flex min-h-11 items-center gap-3">
        <input type="checkbox" className="checkbox checkbox-sm"
          checked={policy.allow_without_cache}
          aria-label="Allow idle compaction without verified cache reuse"
          onChange={(event) => { setPolicy((old) => ({ ...old, allow_without_cache: event.target.checked })); setSaved('') }} />
        <span className="text-sm">Allow idle compaction without verified cache reuse</span>
      </label>
      <p className="text-xs text-warning">
        Cross-provider compaction: input caches aren't shared between providers.
        This compaction call won't reuse the conversation provider's cached tokens.
        It can still reduce future token costs, but savings aren't guaranteed.
        Same-provider, different-model and unmatched prompt prefixes also lack verified reuse.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="btn btn-primary min-h-11"
          disabled={loading || busy} onClick={() => void save()}>
          Save idle policy
        </button>
        <span role="status" className="text-sm">{saved}</span>
      </div>
    </section>
  )
}
