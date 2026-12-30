import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiGet, apiPatch, apiPost, buildHeaders } from './api'
import { addRoomMember, createRoom, getRoom, getRoomJob, getRoomJobs, getRoomTurns, listRooms, removeRoomMember, renameRoom, sendRoomTurn } from './rooms'

vi.mock('./api', async (importOriginal) => ({
  ...await importOriginal<typeof import('./api')>(),
  apiGet: vi.fn(),
  apiPatch: vi.fn(),
  apiPost: vi.fn(),
  buildHeaders: vi.fn(() => ({ 'X-CSRFToken': 'fictional' })),
}))

describe('room API identity and request boundaries', () => {
  beforeEach(() => {
    for (const fn of [apiGet, apiPatch, apiPost, buildHeaders]) vi.mocked(fn).mockClear()
  })
  it('uses session credentials for every owned read', () => {
    void listRooms();void getRoom('room-id');void getRoomTurns('room-id');void getRoomJob('job-id')
    void getRoomJobs('conversation-id', 'request-id', 'fixture-owner')
    expect(apiGet).toHaveBeenNthCalledWith(1, '/v1/rooms/', { credential: 'session' })
    expect(apiGet).toHaveBeenNthCalledWith(2, '/v1/rooms/room-id/', { credential: 'session' })
    expect(apiGet).toHaveBeenNthCalledWith(3, '/v1/rooms/room-id/turns/?limit=100', { credential: 'session' })
    expect(apiGet).toHaveBeenNthCalledWith(4, '/v1/chat/jobs/job-id/', { credential: 'session', cache: 'no-store' })
    expect(apiGet).toHaveBeenNthCalledWith(5, '/v1/chat/jobs/?conversation_id=conversation-id&request_id=request-id', {
      credential: 'session', cache: 'no-store', signal: expect.any(AbortSignal),
      headers: { 'X-Chat-Draft-Owner': 'fixture-owner' },
    })
  })
  it('binds room sends to the named account without adding authority to the body', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true, json: async () => ({ id: 'job-id' }),
    } as Response)
    void createRoom('builder', 'Feature room')
    void renameRoom('room-id', 'Renamed')
    void addRoomMember('room-id', 'reviewer')
    await sendRoomTurn('room-id', 'reviewer', 'Check this', 'req-id', 'fixture-owner')
    expect(apiPost).toHaveBeenNthCalledWith(1, '/v1/rooms/', { agent_id: 'builder', title: 'Feature room' }, { credential: 'session' })
    expect(apiPatch).toHaveBeenCalledWith('/v1/rooms/room-id/', { title: 'Renamed' }, { credential: 'session' })
    expect(apiPost).toHaveBeenNthCalledWith(2, '/v1/rooms/room-id/members/', { agent_id: 'reviewer' }, { credential: 'session' })
    expect(fetchSpy).toHaveBeenCalledWith('/v1/rooms/room-id/turns/', {
      method: 'POST',
      signal: expect.any(AbortSignal),
      headers: { 'X-CSRFToken': 'fictional', 'X-Chat-Draft-Owner': 'fixture-owner' },
      body: JSON.stringify({ agent_id: 'reviewer', request_id: 'req-id', input: 'Check this', params: {} }),
    })
    expect(buildHeaders).toHaveBeenCalledWith(true, 'session')
    fetchSpy.mockRestore()
  })
  it('sends DELETE with named-user session headers, never a bearer token', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'member-id', is_active: false }) } as Response)
    await removeRoomMember('room-id', 'member-id')
    expect(fetchSpy).toHaveBeenCalledWith('/v1/rooms/room-id/members/member-id/', { method: 'DELETE', headers: { 'X-CSRFToken': 'fictional' } })
    expect(buildHeaders).toHaveBeenCalledWith(false, 'session')
    fetchSpy.mockRestore()
  })
})
