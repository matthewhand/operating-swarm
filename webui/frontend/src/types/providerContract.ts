/**
 * Unified Provider Plugin Contract (#2768) — frontend schema mirror of
 * `src/swarm/core/provider_contract.py`.
 *
 * Downstream slices (#2763 capability-gated tabs, #2764 model picker,
 * #2767 verified defaults, #2769 usage & quota guardrails) consume these
 * types instead of branching on hardcoded provider kind strings.
 */

export type ProviderKind = 'api' | 'cli' | 'acp' | 'remote'

export type UsageSource = 'live_api' | 'cli_probe' | 'local_ledger' | 'unsupported'

export type UsageEventKind = 'turn_usage' | 'acp_usage_update' | 'estimate' | 'manual'

export interface ProviderCapabilities {
  chat: boolean
  inbox: boolean
  team: boolean
  background_work: boolean
  detach_tool: boolean
  streaming: boolean
  model_selection: boolean
  sessions: boolean
  tasks: boolean
  routines: boolean
  usage_probe: boolean
}

export interface ProviderAuthStatus {
  configured: boolean
  authenticated: boolean | null
  hint: string
  error: string
}

export interface ProviderHealth {
  ok: boolean
  status: string
  detail: string
  latency_ms: number | null
}

export interface ProviderModelInfo {
  id: string
  label: string
  is_default: boolean
  context_window: number | null
  source: string
}

export interface ProviderUsageSnapshot {
  provider_id: string
  source: UsageSource
  percent_used: number | null
  spend_usd: number | null
  tokens_used: number | null
  reset_at: string | null
  window: string
  freshness_seconds: number | null
  detail: string
}

export interface NormalizedUsageEvent {
  provider_id: string
  session_id: string
  model: string
  input_tokens: number
  output_tokens: number
  cached_tokens: number
  total_tokens: number
  context_used: number | null
  context_limit: number | null
  estimated_usd: number | null
  source: UsageSource
  event_kind: UsageEventKind
  metadata: Record<string, unknown>
}

export interface PreflightDecision {
  allowed: boolean
  code: string
  reason: string
  warning: string
  retry_after_seconds: number | null
  provider_usage: ProviderUsageSnapshot | null
}

export interface ProviderDescriptor {
  provider_id: string
  kind: ProviderKind
  display_name: string
  capabilities: ProviderCapabilities
  auth: ProviderAuthStatus
}
