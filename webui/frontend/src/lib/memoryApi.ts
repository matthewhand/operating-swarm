/**
 * Frontend client for global and project agent memory (REQ-2592).
 */

import { apiGet, fetchAsOwner, postAsOwner } from './api/client'

export interface MemoryEntry {
  id: string;
  principal?: string;
  project_id?: string;
  agent_id?: string;
  content: string;
  metadata?: Record<string, any>;
  created_at: string;
}

async function fetchMemories(path: string, query: string | undefined, limit: number): Promise<MemoryEntry[]> {
  const params = new URLSearchParams()
  if (query?.trim()) params.set('query', query.trim())
  if (limit) params.set('limit', String(limit))
  const search = params.toString()
  const data = await apiGet<{ memories: MemoryEntry[] }>(
    search ? `${path}?${search}` : path,
    { credential: 'session' },
  )
  if (!Array.isArray(data?.memories)) throw new Error('Unexpected memory response.')
  return data.memories
}

export async function fetchMemoryProject(agentId: string): Promise<string> {
  const params = new URLSearchParams({ agent_id: agentId })
  const data = await apiGet<{ project_id: string }>(`/v1/memory/scope?${params}`, { credential: 'session' })
  return data?.project_id ?? ''
}

export function fetchGlobalMemories(query?: string, limit = 50): Promise<MemoryEntry[]> {
  return fetchMemories('/v1/memory/global', query, limit)
}

export function fetchProjectMemories(projectId: string, query?: string, limit = 50): Promise<MemoryEntry[]> {
  const project = projectId.trim()
  return project ? fetchMemories(`/v1/memory/project/${encodeURIComponent(project)}`, query, limit) : Promise.resolve([])
}

export async function deleteMemoryEntry(entryId: string): Promise<boolean> {
  const id = entryId.trim()
  if (!id) return false
  try {
    const response = await fetchAsOwner(`/v1/memory/${encodeURIComponent(id)}`, { method: 'DELETE' })
    return response.status === 204
  } catch {
    return false
  }
}

export async function ingestMemory(
  content: string,
  projectId = '',
  agentId = '',
  metadata: Record<string, any> = {}
): Promise<MemoryEntry | null> {
  const text = content.trim();
  if (!text) return null;
  try {
    const data = await postAsOwner<{ project_memory?: MemoryEntry; global_memory?: MemoryEntry }>(
      '/v1/memory/ingest',
      { content: text, project_id: projectId, agent_id: agentId, metadata },
    );
    if (data.project_memory) return data.project_memory;
    if (data.global_memory) return data.global_memory;
    return null;
  } catch {
    return null;
  }
}
