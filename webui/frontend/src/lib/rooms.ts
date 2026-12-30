/** Named-owner room metadata and shared canonical transcript. No token-principal fallback. */
import { apiGet, apiPatch, apiPost, buildHeaders, readApiJson } from './api'

export interface RoomMember {
  id: string
  kind: 'operator' | 'agent'
  agent_id: string | null
  is_active: boolean
  joined_at: string
  left_at: string | null
}

export interface Room {
  id: string
  conversation_id: string
  title: string
  anchor_agent_id: string
  receipt_owner?: string
  members: RoomMember[]
}

export interface RoomTurn {
  id: number
  role: 'user' | 'assistant'
  content: string
  timestamp: string
  speaker_agent_id: string | null
  produced_by: string | null
  target_agent_id: string | null
}

export interface RoomJob {
  id: string
  status: string
  request_id: string
  agent_id: string
  conversation_id: string
  output_text?: string
  error?: string
}

const session = { credential: 'session' as const }
export const ROOMS_QUERY_KEY = ['owned-rooms'] as const
export const ROOM_DETAIL_KEY = (id: string) => ['owned-room', id] as const
export const ROOM_TURNS_KEY = (id: string) => ['room-turns', id] as const

export const listRooms = () => apiGet<{ rooms: Room[] }>('/v1/rooms/', session)
export const getRoom = (id: string) => apiGet<Room>(`/v1/rooms/${encodeURIComponent(id)}/`, session)
export const createRoom = (agent_id: string, title: string) => apiPost<Room>('/v1/rooms/', { agent_id, title }, session)
export const renameRoom = (id: string, title: string) => apiPatch<Room>(`/v1/rooms/${encodeURIComponent(id)}/`, { title }, session)
export const addRoomMember = (id: string, agent_id: string) => apiPost<RoomMember>(`/v1/rooms/${encodeURIComponent(id)}/members/`, { agent_id }, session)
export const getRoomMemberCandidates = (id: string) =>
  apiGet<{ agents: { id: string; name: string }[] }>(`/v1/rooms/${encodeURIComponent(id)}/members/?candidates=1`, session)
export function getRoomJobs(conversationId: string, requestId?: string, owner?: string) {
  const query = new URLSearchParams({ conversation_id: conversationId })
  if (requestId) query.set('request_id', requestId)
  return apiGet<{ jobs: RoomJob[] }>(`/v1/chat/jobs/?${query}`, {
    ...session,
    cache: 'no-store',
    signal: AbortSignal.timeout(6000),
    headers: owner ? { 'X-Chat-Draft-Owner': owner } : undefined,
  })
}
export const getRoomTurns = (id: string) => apiGet<{ room_id: string; messages: RoomTurn[] }>(`/v1/rooms/${encodeURIComponent(id)}/turns/?limit=100`, session)
export async function sendRoomTurn(id: string, agent_id: string, input: string, request_id: string, owner: string) {
  const path = `/v1/rooms/${encodeURIComponent(id)}/turns/`
  const response = await fetch(path, {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    headers: { ...buildHeaders(true, 'session'), 'X-Chat-Draft-Owner': owner },
    body: JSON.stringify({ agent_id, request_id, input, params: {} }),
  })
  return readApiJson<RoomJob>(path, response)
}
export const getRoomJob = (id: string) => apiGet<RoomJob>(`/v1/chat/jobs/${encodeURIComponent(id)}/`, { ...session, cache: 'no-store' })

export async function removeRoomMember(roomId: string, memberId: string): Promise<RoomMember> {
  const path = `/v1/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(memberId)}/`
  const response = await fetch(path, { method: 'DELETE', headers: buildHeaders(false, 'session') })
  return readApiJson<RoomMember>(path, response)
}
