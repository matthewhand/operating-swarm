/**
 * #2059 — ONE fetch of the sandbox settings payload, shared by every surface
 * that renders a sandbox.
 *
 * Why this module exists
 * ----------------------
 * The Sandboxes settings pane has always owned this read. The edit-agent pane
 * used to carry a hard-coded `<select>` of provider ids, so it never needed the
 * list; the moment it renders the operator's real sandbox set it does, and a
 * second `useQuery` with a second inline `queryFn` is how two surfaces start
 * disagreeing about what is configured. So the query, its key and the payload
 * types live here, and `SandboxesSettingsPane` and `SandboxChooser` both call
 * `useSandboxSettings()`. React Query keys the cache by `queryKey`, so this is
 * one cache entry read twice — not two requests and not two truths.
 *
 * The probe is exported for the same reason: "how do we ask the server whether a
 * sandbox answers" had one answer, inline in the settings pane's mutation, and a
 * second one is how the two surfaces would start reporting different health for
 * the same provider.
 */
import { useQuery } from '@tanstack/react-query'
import { apiGet, apiPost } from './api'

export interface SandboxProviderDescriptor {
  id: string
  label: string
  description: string
  dangerous?: boolean
  requires?: string[]
}

export interface SandboxSettings {
  read_only?: boolean
  provider: string
  enable_sandbox_tools: boolean
  timeout_seconds: number
  work_dir: string
  dangerous_confirmed: boolean
  inherit_env?: boolean
  unavailable_provider?: { id: string; label: string; detail: string; operator_hint: string }
  providers: SandboxProviderDescriptor[]
}

export interface SandboxProbeResult {
  ok: boolean
  provider: string
  detail: string
  /** Server returns `latency_ms`; `duration_ms` kept for older payloads. */
  latency_ms?: number
  duration_ms?: number
  /** #1201: failure class + copyable server-side operator path. */
  classification?: string
  operator_hint?: string
}

export const SANDBOX_SETTINGS_QUERY_KEY = ['settings-sandbox'] as const

export function fetchSandboxSettings(): Promise<SandboxSettings> {
  return apiGet<SandboxSettings>('/v1/settings/sandbox/')
}

/**
 * The configured sandbox set, plus the deployment-wide `provider` that is in
 * force when an agent inherits. Mounted only by surfaces that actually render a
 * sandbox list, so a pane that never opens the chooser never fetches.
 */
export function useSandboxSettings() {
  return useQuery({
    queryKey: SANDBOX_SETTINGS_QUERY_KEY,
    queryFn: fetchSandboxSettings,
    retry: 1,
  })
}

/** Honest per-provider probe: nothing persisted, no secrets returned. */
export function probeSandboxProvider(provider: string): Promise<SandboxProbeResult> {
  return apiPost<SandboxProbeResult>('/v1/settings/sandbox/test', { provider })
}

export function probeLatency(result: SandboxProbeResult): number | null {
  const value = result.latency_ms ?? result.duration_ms
  return typeof value === 'number' ? value : null
}

/**
 * The operator-facing name for a provider id, falling back to the id.
 *
 * The id is the fallback rather than the default on purpose: a surface that
 * renders ids where a name exists is the defect this change is about. When no
 * name exists — a provider id the payload does not carry, or an unresolved value
 * — showing the id is the honest answer, and `''` means "nothing known yet", which
 * is what lets a caller say so rather than print an empty chip.
 */
export function providerLabel(
  providers: readonly SandboxProviderDescriptor[],
  id: string,
): string {
  if (!id) return ''
  return providers.find((p) => p.id === id)?.label ?? id
}