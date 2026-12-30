import { useQuery } from '@tanstack/react-query'
import { apiGet, apiPatch, apiPost } from './api'

export type DesktopPoolSettingSource = 'settings' | 'env' | 'none'

export interface DesktopPoolHubSettings {
  hub_url: string
  saved_hub_url: string | null
  default_hub_url: string
  url_source: DesktopPoolSettingSource
  has_token: boolean
  token_preview: string
  token_source: DesktopPoolSettingSource
  saved_token: boolean
}

export interface DesktopPoolHubPatch {
  hub_url?: string
  token?: string
  clear_token?: boolean
}

export interface DesktopPoolHubTestResult {
  ok: boolean
  reachable: boolean
  authenticated: boolean | null
  error_code: string | null
  error: string | null
  desktop_count: number | null
  desktops: { id: string; kind: string; status: string }[]
  hub_url: string
  latency_ms: number
}

export const DESKTOP_POOL_SETTINGS_QUERY_KEY = ['settings-desktop-pool'] as const
const BASE = '/v1/settings/desktop-pool/'

export function useDesktopPoolHubSettings() {
  return useQuery({
    queryKey: DESKTOP_POOL_SETTINGS_QUERY_KEY,
    retry: (count, error) =>
      count < 1 && !('status' in error && (error.status === 401 || error.status === 403)),
    queryFn: () => apiGet<DesktopPoolHubSettings>(BASE),
  })
}

export function patchDesktopPoolHubSettings(body: DesktopPoolHubPatch) {
  return apiPatch<DesktopPoolHubSettings>(BASE, body)
}

export function testDesktopPoolHub(body: { hub_url?: string; token?: string }) {
  return apiPost<DesktopPoolHubTestResult>(`${BASE}test/`, body)
}

export const SOURCE_LABELS: Record<DesktopPoolSettingSource, string> = {
  settings: 'Saved in settings',
  env: 'From environment',
  none: 'Not configured',
}
