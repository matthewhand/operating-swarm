/**
 * Client helpers for Desktop Pool configuration, live desktop proxy, and
 * proxied screenshot frames. Hub Bearer tokens stay strictly server-side.
 */
import { ApiError, apiGet, apiPatch } from './api/client'

export function desktopPoolDenied(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403
}

export function retryDesktopPool(failureCount: number, error: unknown): boolean {
  return failureCount < 1 && !desktopPoolDenied(error)
}

export type DesktopPoolMode = 'off' | 'fixed' | 'auto'
export type DesktopPoolDriver = '' | 'vnc' | 'rdp' | 'adb'

export interface DesktopPoolConfig {
  mode: DesktopPoolMode
  desktop_ids: string[]
  driver: DesktopPoolDriver
  os: string
  ttl_seconds: number
}

export interface ActiveDesktopPoolLease {
  desktop: string
  holder: string
  ttl_seconds: number
}

export interface AgentDesktopPoolResponse {
  object: string
  agent_id: string
  desktop_pool: DesktopPoolConfig
  active_lease?: ActiveDesktopPoolLease | null
}

export interface DesktopPoolEntry {
  id: string
  driver: string
  transport?: string
  status: 'available' | 'leased' | 'auth_required' | 'offline' | string
  os?: string | null
  width?: number
  height?: number
  leased_by?: string | null
  lease_expires_in?: number | null
  capabilities?: string[]
  input_allowed?: boolean
  error?: string
}

export interface DesktopPoolListResponse {
  object: string
  desktops: DesktopPoolEntry[]
  default_desktop?: string | null
  count: number
  hub_version?: string | null
}

export type DesktopPoolFrameSource = 'agent_tool' | 'live_capture'

export interface DesktopPoolScreenshotResponse {
  object: string
  desktop: string
  image_base64: string
  mime_type: string
  meta?: Record<string, unknown>
  lease?: {
    state?: string
    holder?: string | null
    expires_in?: number | null
  } | null
  /** `agent_tool` = exact frame an agent consumed via desktop-pool/screenshot; `live_capture` = fresh hub capture. */
  source?: DesktopPoolFrameSource
  /** ISO-8601 UTC timestamp of when the frame was captured/consumed. */
  captured_at?: string
  agent_id?: string | null
  desktop_id?: string
  width?: number | null
  height?: number | null
}

export interface AgentDesktopPoolLastScreenshotResponse extends DesktopPoolScreenshotResponse {
  frame_agent_id?: string | null
}

export const EMPTY_DESKTOP_POOL_CONFIG: DesktopPoolConfig = {
  mode: 'off',
  desktop_ids: [],
  driver: '',
  os: '',
  ttl_seconds: 300,
}

export const DESKTOP_POOL_SOURCE_LABEL = 'Desktop pool (VNC / RDP / ADB)'

export async function fetchAgentDesktopPool(agentId: string): Promise<AgentDesktopPoolResponse> {
  return apiGet<AgentDesktopPoolResponse>(`/v1/agents/${encodeURIComponent(agentId)}/desktop-pool/`)
}

export async function saveAgentDesktopPool(
  agentId: string,
  config: DesktopPoolConfig,
): Promise<AgentDesktopPoolResponse> {
  return apiPatch<AgentDesktopPoolResponse>(
    `/v1/agents/${encodeURIComponent(agentId)}/desktop-pool/`,
    { desktop_pool: config },
  )
}

export async function fetchDesktopPoolDesktops(agentId?: string): Promise<DesktopPoolListResponse> {
  const qs = agentId ? `?agent_id=${encodeURIComponent(agentId)}` : ''
  return apiGet<DesktopPoolListResponse>(`/v1/desktop-pool/desktops/${qs}`)
}

export async function fetchDesktopPoolScreenshot(
  desktopId: string,
  opts?: { agentId?: string; maxWidth?: number; preferAgentFrame?: boolean },
): Promise<DesktopPoolScreenshotResponse> {
  const params = new URLSearchParams()
  if (opts?.agentId) params.set('agent_id', opts.agentId)
  if (opts?.maxWidth) params.set('max_width', String(opts.maxWidth))
  if (opts?.preferAgentFrame) params.set('prefer_agent_frame', '1')
  const qs = params.toString() ? `?${params.toString()}` : ''
  return apiGet<DesktopPoolScreenshotResponse>(
    `/v1/desktop-pool/desktops/${encodeURIComponent(desktopId)}/screenshot/${qs}`,
  )
}

/**
 * Latest desktop-pool screenshot consumed by an agent (server-side cache, never hits the hub).
 * Rejects with a 404 when the agent has not consumed a screenshot yet.
 */
export async function fetchAgentDesktopPoolLastScreenshot(
  agentId: string,
  opts?: { desktopId?: string },
): Promise<AgentDesktopPoolLastScreenshotResponse> {
  const params = new URLSearchParams()
  if (opts?.desktopId) params.set('desktop_id', opts.desktopId)
  const qs = params.toString() ? `?${params.toString()}` : ''
  return apiGet<AgentDesktopPoolLastScreenshotResponse>(
    `/v1/agents/${encodeURIComponent(agentId)}/desktop-pool/last-screenshot/${qs}`,
  )
}

export function formatFrameTime(capturedAt?: string | null): string {
  if (!capturedAt) return ''
  const d = new Date(capturedAt)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}


export function desktopSupportsPreview(desktop: DesktopPoolEntry): boolean {
  if (Array.isArray(desktop.capabilities)) return desktop.capabilities.includes('pixels')
  return ['vnc', 'rdp', 'adb'].includes(desktop.driver?.toLowerCase())
}

export function desktopMatchesAssignment(desktop: DesktopPoolEntry, config: DesktopPoolConfig): boolean {
  if (config.mode === 'off') return false
  const ids = config.desktop_ids ?? []
  if (config.mode === 'fixed') return ids.includes(desktop.id)
  return (!ids.length || ids.includes(desktop.id)) &&
    (!config.driver || desktop.driver === config.driver) &&
    (!config.os || String(desktop.os ?? '').toLowerCase().includes(config.os.toLowerCase()))
}
