import { describe, expect, it } from 'vitest'
import {
  CROSS_PROVIDER_CACHE_WARNING,
  DEFAULT_IDLE_SETTINGS,
  declaredCompactionCacheWarning,
  normalizeIdleSettings,
} from '../idleCompaction'

describe('idle compaction preferences and warnings', () => {
  it('defaults to 50 percent, OpenAI 25m, other providers off', () => {
    expect(DEFAULT_IDLE_SETTINGS.threshold_pct).toBe(50)
    expect(DEFAULT_IDLE_SETTINGS.providers.openai).toEqual({ enabled: true, idle_minutes: 25 })
    expect(DEFAULT_IDLE_SETTINGS.providers.anthropic.enabled).toBe(false)
    expect(DEFAULT_IDLE_SETTINGS.providers.google.enabled).toBe(false)
  })
  it('clamps provider durations and ignores missing provider fields', () => {
    const parsed = normalizeIdleSettings({
      threshold_pct: 101,
      providers: { openai: { enabled: false, idle_minutes: 9999 } },
    })
    expect(parsed.threshold_pct).toBe(99)
    expect(parsed.providers.openai).toEqual({ enabled: false, idle_minutes: 1440 })
    expect(parsed.providers.anthropic.idle_minutes).toBe(3)
  })
  it('warns on distinct declared API upstreams; never infers a gateway', () => {
    const openai = { owned_by: 'openai', namespace: 'api' }
    const anthropic = { owned_by: 'anthropic', namespace: 'api' }
    expect(declaredCompactionCacheWarning(openai, anthropic)).toContain('Cross-provider')
    expect(declaredCompactionCacheWarning(openai, openai)).toContain('not verified')
    expect(declaredCompactionCacheWarning(
      { owned_by: 'litellm', namespace: 'api' }, anthropic,
    )).toContain('not verified')
    expect(declaredCompactionCacheWarning(
      { owned_by: 'anthropic', namespace: 'cli' }, openai,
    )).toContain('not verified')
  })
  it('explains cross-provider cache economics without claiming no future savings', () => {
    expect(CROSS_PROVIDER_CACHE_WARNING).toContain("aren't shared between providers")
    expect(CROSS_PROVIDER_CACHE_WARNING).toContain('reduce future token costs')
    expect(CROSS_PROVIDER_CACHE_WARNING).not.toContain('will save')
  })
})
