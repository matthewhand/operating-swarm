/** User preference payload and conservative display logic for idle compaction. */
export type IdleProvider = 'openai' | 'anthropic' | 'anthropic_1h' | 'google' | 'other'
type ProviderSetting = { enabled: boolean; idle_minutes: number }
export type IdleCompactionSettings = {
  enabled: boolean
  threshold_pct: number
  allow_without_cache: boolean
  providers: Record<IdleProvider, ProviderSetting>
  models?: Record<string, ProviderSetting>
}
export const DEFAULT_IDLE_SETTINGS: IdleCompactionSettings = {
  enabled: true, threshold_pct: 50, allow_without_cache: false,
  providers: {
    openai: { enabled: true, idle_minutes: 25 },
    anthropic: { enabled: false, idle_minutes: 3 },
    anthropic_1h: { enabled: false, idle_minutes: 50 },
    google: { enabled: false, idle_minutes: 25 },
    other: { enabled: false, idle_minutes: 25 },
  },
  models: {},
}
export function normalizeIdleSettings(value: unknown): IdleCompactionSettings {
  const raw = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Partial<IdleCompactionSettings> : {}
  const bounded = (v: unknown, min: number, max: number, fallback: number) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.floor(v))) : fallback
  const providers = { ...DEFAULT_IDLE_SETTINGS.providers }
  for (const key of Object.keys(providers) as IdleProvider[]) {
    const item = raw.providers?.[key]
    providers[key] = {
      enabled: typeof item?.enabled === 'boolean' ? item.enabled : providers[key].enabled,
      idle_minutes: bounded(item?.idle_minutes, 1, 1440, providers[key].idle_minutes),
    }
  }
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
    threshold_pct: bounded(raw.threshold_pct, 1, 99, 50),
    allow_without_cache: raw.allow_without_cache === true,
    providers,
    models: raw.models ?? {},
  }
}
export const CROSS_PROVIDER_CACHE_WARNING = "Cross-provider compaction: input caches aren't shared between providers. This compaction call won't reuse the conversation provider's cached tokens. It can still reduce future token costs, but savings aren't guaranteed."
export const CACHE_UNVERIFIED_WARNING = 'Prompt-cache reuse is not verified for this compaction model and prompt.'


/** Settings-only hint from explicitly declared API profile ownership.
 * This is NOT an assertion about a gateway's effective upstream or a hit. */
export function declaredCompactionCacheWarning(
  chat: { owned_by?: string; namespace?: string } | null | undefined,
  compact: { owned_by?: string; namespace?: string } | null | undefined,
): string {
  const declared = (profile: typeof chat) => {
    if (profile?.namespace && profile.namespace !== 'api') return null
    const owner = profile?.owned_by?.trim().toLowerCase()
    return owner === 'openai' || owner === 'anthropic' || owner === 'google' ? owner : null
  }
  const a = declared(chat)
  const b = declared(compact)
  return a && b && a !== b ? CROSS_PROVIDER_CACHE_WARNING : CACHE_UNVERIFIED_WARNING
}
