/**
 * Django-local global and project memory for the built-in API seat.
 *
 * The browser picker acts as the signed-in session. A saved bearer is a
 * different principal, so these calls name `credential` explicitly and put
 * the scope in a header the shared GET dedupe key already includes.
 */
import {
  apiGet,
  apiPost,
  fetchWithAuth,
  throwApiError,
  type ApiCredential,
  type ApiRequestOptions,
} from './client'

export const LOCAL_MEMORY_SEAT = 'api_agent'

export type LocalMemoryObject = 'global_memory' | 'project_memory'
export type LocalMemoryTier = 'global' | 'project'

export interface LocalMemoryItem {
  object: LocalMemoryObject
  id: string
  tier: LocalMemoryTier
  title: string
  content: string
  created_at: string
  project?: string
}

export interface LocalMemoryList {
  object: 'list'
  data: LocalMemoryItem[]
}

export interface LocalMemoryQuery {
  tier: LocalMemoryTier
  projectKey?: string
  credential: ApiCredential
  signal?: AbortSignal
  /** Included in the GET dedupe key so two scopes cannot share one response. */
  scopeKey: string
}

function seatQuery(): string {
  return `seat=${encodeURIComponent(LOCAL_MEMORY_SEAT)}`
}

function scopeHeaders(scopeKey: string): Record<string, string> {
  return { 'X-Memory-Scope': scopeKey }
}

function options(query: Pick<LocalMemoryQuery, 'credential' | 'signal' | 'scopeKey'>): ApiRequestOptions {
  return {
    credential: query.credential,
    signal: query.signal,
    cache: 'no-store',
    headers: scopeHeaders(query.scopeKey),
  }
}

export function listLocalMemories(query: LocalMemoryQuery): Promise<LocalMemoryList> {
  const project =
    query.tier === 'project'
      ? `&project=${encodeURIComponent(query.projectKey || '')}`
      : ''
  const path =
    query.tier === 'global'
      ? `/v1/memory/local/global/?${seatQuery()}`
      : `/v1/memory/local/project/?${seatQuery()}${project}`
  return apiGet<LocalMemoryList>(path, options(query))
}

export function ingestLocalMemory(
  query: LocalMemoryQuery & { content: string; title?: string },
): Promise<LocalMemoryItem> {
  const path =
    query.tier === 'global'
      ? '/v1/memory/local/global/ingest/'
      : '/v1/memory/local/project/ingest/'
  const body: Record<string, string> = {
    seat: LOCAL_MEMORY_SEAT,
    content: query.content,
  }
  if (query.title) body.title = query.title
  if (query.tier === 'project') body.project = query.projectKey || ''
  return apiPost<LocalMemoryItem>(path, body, options(query))
}

export async function deleteLocalMemory(
  query: LocalMemoryQuery & { id: string },
): Promise<void> {
  const project =
    query.tier === 'project'
      ? `&project=${encodeURIComponent(query.projectKey || '')}`
      : ''
  const path =
    query.tier === 'global'
      ? `/v1/memory/local/global/${encodeURIComponent(query.id)}/?${seatQuery()}`
      : `/v1/memory/local/project/${encodeURIComponent(query.id)}/?${seatQuery()}${project}`
  const response = await fetchWithAuth(
    path,
    { method: 'DELETE', signal: query.signal, headers: scopeHeaders(query.scopeKey) },
    query.credential,
  )
  if (!response.ok) {
    await throwApiError(path, response)
  }
}
