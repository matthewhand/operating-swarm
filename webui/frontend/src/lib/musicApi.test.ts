import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiGet, apiPatch, apiPost, fetchWithAuth } from './api/client'
import {
  cancelMusicJob, createMusicJob, getMusicJob, getMusicSettings, loadMusicAudio,
  newMusicDraftId, saveMusicSettings,
} from './musicApi'

vi.mock('./api/client', async (importOriginal) => ({
  ...await importOriginal<typeof import('./api/client')>(),
  apiGet: vi.fn(),
  apiPatch: vi.fn(),
  apiPost: vi.fn(),
  fetchWithAuth: vi.fn(),
  throwApiError: vi.fn(),
}))

const session = { credential: 'session' as const }
const jobId = 'ab'.repeat(16)

describe('music API owner and draft ids', () => {
  beforeEach(() => {
    for (const fn of [apiGet, apiPatch, apiPost, fetchWithAuth]) vi.mocked(fn).mockReset()
  })

  it('acts as the signed-in user, not the saved API token', async () => {
    vi.mocked(apiGet).mockResolvedValue({ providers: [], genres: [], version: 0, transport: 'mock-only' })
    vi.mocked(apiPatch).mockResolvedValue({ providers: [], genres: [], version: 1, transport: 'mock-only' })
    vi.mocked(apiPost).mockResolvedValue({
      id: jobId, status: 'queued', provider_id: 'p', genre_id: 'g', mock: true, audio_url: null,
    })
    vi.mocked(fetchWithAuth).mockResolvedValue({
      ok: true,
      json: async () => ({ id: jobId, status: 'cancelled', provider_id: 'p', genre_id: 'g', mock: true, audio_url: null }),
    } as Response)
    await getMusicSettings()
    await saveMusicSettings({ providers: [], genres: [], version: 0, transport: 'mock-only' })
    await createMusicJob('p', 'g', 'fiction')
    await getMusicJob('job-id')
    await cancelMusicJob('job-id')
    expect(apiGet).toHaveBeenNthCalledWith(1, '/v1/music/settings/', session)
    expect(apiPatch).toHaveBeenCalledWith(
      '/v1/music/settings/',
      { providers: [], genres: [], version: 0 },
      session,
    )
    expect(apiPost).toHaveBeenCalledWith(
      '/v1/music/jobs/',
      { provider_id: 'p', genre_id: 'g', text: 'fiction' },
      session,
    )
    expect(apiGet).toHaveBeenNthCalledWith(2, '/v1/music/jobs/job-id/', { cache: 'no-store', credential: 'session' })
    expect(fetchWithAuth).toHaveBeenCalledWith('/v1/music/jobs/job-id/', { method: 'DELETE' }, 'session')
  })

  it('refuses a hyphenated audio location', async () => {
    await expect(loadMusicAudio({
      id: jobId,
      status: 'ready',
      provider_id: 'p',
      genre_id: 'g',
      mock: true,
      audio_url: '/v1/music/jobs/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/audio/',
    })).rejects.toThrow('Invalid music audio location')
    expect(fetchWithAuth).not.toHaveBeenCalled()
  })

  it('loads only the hex audio path as the signed-in user', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue({
      ok: true,
      headers: { get: (name: string) => (name === 'content-type' ? 'audio/wav' : '44') },
      blob: async () => new Blob([new Uint8Array(44)]),
    } as unknown as Response)
    const blob = await loadMusicAudio({
      id: jobId,
      status: 'ready',
      provider_id: 'p',
      genre_id: 'g',
      mock: true,
      audio_url: `/v1/music/jobs/${jobId}/audio/`,
    })
    expect(blob.size).toBe(44)
    expect(fetchWithAuth).toHaveBeenCalledWith(
      `/v1/music/jobs/${jobId}/audio/`,
      { cache: 'no-store' },
      'session',
    )
  })

  it('draft ids fit the 40-character server alphabet', () => {
    for (const prefix of ['provider', 'genre'] as const) {
      const id = newMusicDraftId(prefix)
      expect(id.length).toBeLessThanOrEqual(40)
      expect(id).toMatch(/^[A-Za-z0-9_-]{1,40}$/)
      expect(id.startsWith(`${prefix}_`)).toBe(true)
    }
    expect(('provider_' + 'ab'.repeat(16)).length).toBe(41)
  })
})
