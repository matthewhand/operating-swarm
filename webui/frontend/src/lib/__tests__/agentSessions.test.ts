import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createAgentSession,
  djangoSessionToPicker,
  fetchAgentSessions,
  loadPickerSessions,
  mergePickerSessions,
  parseDjangoSession,
  sessionRelativeLabel,
} from '../agentSessions'
import { saveAgentSessions, SCALE_OUT_SESSIONS_STORAGE_KEY } from '../scaleOutSessions'

describe('agentSessions (REQ-105)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.removeItem(SCALE_OUT_SESSIONS_STORAGE_KEY)
  })

  it('parses Django rows and maps them for the shared picker', () => {
    const row = parseDjangoSession(
      {
        id: 'sess-a',
        conversation_id: 'sess-a',
        agent_id: 'codey',
        title: 'Notes',
        snippet: 'later notes',
        created_at: '2026-09-05T00:00:00Z',
        updated_at: '2026-09-05T00:30:00Z',
        labels: ['keep'],
        cli_session_id: 'cli-1',
        status: 'finished',
      },
      'codey',
    )
    expect(row?.title).toBe('Notes')
    expect(row?.cli_session_id).toBe('cli-1')
    const picker = djangoSessionToPicker(row!)
    expect(picker.id).toBe('sess-a')
    expect(picker.snippet).toBe('later notes')
    expect(sessionRelativeLabel({ updatedAt: Date.now() - 2 * 60 * 1000 })).toBe('2 min ago')
  })

  it('keeps cached draft addresses recoverable without adding them to authoritative History', async () => {
    const cached = { id: 'draft-only', agentId: 'codey', title: 'Empty session draft', snippet: '', status: 'finished' as const,
      startedAt: 10, updatedAt: 10 }
    saveAgentSessions('codey', [cached])
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true, status: 200, json: async () => ({
        history_only: true,
        sessions: [{ id: 'persisted', title: 'Persisted turn' }],
      }),
    } as Response))
    const rows = await loadPickerSessions('codey', { strict: true, keep: () => true })
    expect(rows.map(row => row.id)).toEqual(['persisted'])
    expect(localStorage.getItem(SCALE_OUT_SESSIONS_STORAGE_KEY)).toContain('draft-only')
  })

  it('gives placeholder titles a stable per-id label and keeps a real timestamp', () => {
    const older = parseDjangoSession(
      {
        id: 'sess-aaa111',
        title: 'Session 1',
        updated_at: '2026-09-01T03:04:05Z',
        created_at: '2026-09-01T03:04:05Z',
      },
      'codey',
    )
    const newer = parseDjangoSession(
      {
        id: 'sess-bbb222',
        title: 'Session 1',
        updated_at: '2026-09-03T11:00:00Z',
        created_at: '2026-09-03T11:00:00Z',
      },
      'codey',
    )
    expect(older?.title).not.toBe('Session 1')
    expect(newer?.title).not.toBe('Session 1')
    expect(older?.title).not.toBe(newer?.title)
    expect(older?.title).toContain('aaa111')
    expect(older?.updated_at).toBe('2026-09-01T03:04:05Z')
    expect(newer?.updated_at).toBe('2026-09-03T11:00:00Z')
    const named = parseDjangoSession({ id: 'sess-c', title: 'Orchard notes' }, 'codey')
    expect(named?.title).toBe('Orchard notes')
    const preview = parseDjangoSession(
      { id: 'sess-d', title: 'New session', snippet: 'plan the orchard visit' },
      'codey',
    )
    expect(preview?.title).toBe('plan the orchard visit')
  })

  it('lists Django sessions and merges leftover scale-out rows without duplicating ids', async () => {
    saveAgentSessions('codey', [
      {
        id: 'sess-a',
        agentId: 'codey',
        title: 'dup',
        snippet: '',
        status: 'finished',
        startedAt: 1,
        updatedAt: 1,
      },
      {
        id: 'scale-1',
        agentId: 'codey',
        title: 'Scale task',
        snippet: 'worker',
        status: 'running',
        startedAt: 2,
        updatedAt: 2,
      },
    ])
    const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          object: 'agent_session_list',
          agent_id: 'codey',
          sessions: [
            {
              id: 'sess-a',
              conversation_id: 'sess-a',
              agent_id: 'codey',
              title: 'Notes',
              snippet: 'from django',
              created_at: '2026-09-05T00:00:00Z',
              updated_at: '2026-09-05T00:00:00Z',
              labels: [],
              cli_session_id: null,
            },
          ],
        }),
      } as Response)
    vi.stubGlobal('fetch', fetchMock)
    const listed = await fetchAgentSessions('codey')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(new URL(String(fetchMock.mock.calls[0][0]), window.location.href).pathname)
      .toBe('/v1/agents/codey/sessions/')
    expect(fetchMock.mock.calls[0][1]?.method ?? 'GET').toBe('GET')
    expect(listed).toHaveLength(1)
    const merged = mergePickerSessions('codey', listed)
    expect(merged.map((row) => row.id).sort()).toEqual(['scale-1', 'sess-a'])
    expect(merged.find((row) => row.id === 'sess-a')?.title).toBe('Notes')
  })

  it('does not fall through to another provider when the scoped history request fails', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false, status: 403, text: async () => 'Not permitted',
      json: async () => ({ detail: 'Not permitted' }),
    } as Response)
    vi.stubGlobal('fetch', fetchMock)
    await expect(fetchAgentSessions('codey', { strict: true })).rejects.toThrow()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(new URL(String(fetchMock.mock.calls[0][0]), window.location.href).pathname)
      .toBe('/v1/agents/codey/sessions/')
  })

  it('creates an empty Django session via POST { new: true }', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        object: 'agent_session',
        id: 'sess-new',
        conversation_id: 'sess-new',
        agent_id: 'codey',
        title: 'New session',
        snippet: '',
        empty: true,
      }),
    } as Response)
    vi.stubGlobal('fetch', fetchMock)
    const created = await createAgentSession('codey')
    expect(created?.id).toBe('sess-new')
    expect(created?.empty).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(new URL(String(fetchMock.mock.calls[0][0]), window.location.href).pathname)
      .toBe('/v1/agents/codey/sessions/')
    expect(fetchMock.mock.calls[0][1].method).toBe('POST')
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toMatchObject({
      new: true,
      empty: true,
    })
  })
})

it('folds only positively identified unused rows and retains active, draft and unknown rows', () => {
  const rows = ['unused', 'active', 'draft', 'unknown'].map(id =>
    parseDjangoSession({ id, title: id, unused_browser_session: id !== 'unknown',
      status: id === 'active' ? 'running' : 'finished' }, 'alpha')!)
  expect(mergePickerSessions('alpha', rows, id => id === 'draft').map(r => r.id))
    .toEqual(['active', 'draft', 'unknown'])
})
