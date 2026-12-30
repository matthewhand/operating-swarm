import { beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetGetSchedulerForTests } from '../client'
import { deleteLocalMemory, ingestLocalMemory, listLocalMemories } from '../memory'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('local memory client', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    __resetGetSchedulerForTests()
    localStorage.clear()
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  it('keeps session and token reads on different dedupe keys', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse({ object: 'list', data: [] })),
    )
    localStorage.setItem('swarm_api_token', 'fixture-token-value')
    await listLocalMemories({
      tier: 'global',
      credential: 'session',
      scopeKey: 'epoch-1',
    })
    await listLocalMemories({
      tier: 'project',
      projectKey: '/opt/swarm/workspace/demo',
      credential: 'token',
      scopeKey: 'epoch-2',
    })
    const sessionHeaders = fetchMock.mock.calls[0][1].headers as Record<string, string>
    const tokenHeaders = fetchMock.mock.calls[1][1].headers as Record<string, string>
    expect(fetchMock.mock.calls[0][0]).toBe('/v1/memory/local/global/?seat=api_agent')
    expect(sessionHeaders['X-Memory-Scope']).toBe('epoch-1')
    expect(sessionHeaders.Authorization).toBeUndefined()
    expect(fetchMock.mock.calls[1][0]).toBe(
      '/v1/memory/local/project/?seat=api_agent&project=%2Fopt%2Fswarm%2Fworkspace%2Fdemo',
    )
    expect(tokenHeaders['X-Memory-Scope']).toBe('epoch-2')
    expect(tokenHeaders.Authorization).toBe('Bearer fixture-token-value')
  })

  it('ingests and deletes with the session credential', async () => {
    localStorage.setItem('swarm_api_token', 'fixture-token-value')
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          object: 'global_memory',
          id: '1',
          tier: 'global',
          title: '',
          content: 'note',
          created_at: '',
        }, 201),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    await ingestLocalMemory({
      tier: 'global',
      credential: 'session',
      scopeKey: 'write',
      content: 'note',
    })
    await deleteLocalMemory({
      tier: 'global',
      credential: 'session',
      scopeKey: 'write',
      id: '1',
    })
    const postHeaders = fetchMock.mock.calls[0][1].headers as Record<string, string>
    const deleteHeaders = fetchMock.mock.calls[1][1].headers as Record<string, string>
    expect(fetchMock.mock.calls[0][1].method).toBe('POST')
    expect(postHeaders.Authorization).toBeUndefined()
    expect(fetchMock.mock.calls[1][0]).toBe('/v1/memory/local/global/1/?seat=api_agent')
    expect(fetchMock.mock.calls[1][1].method).toBe('DELETE')
    expect(deleteHeaders.Authorization).toBeUndefined()
  })
})
