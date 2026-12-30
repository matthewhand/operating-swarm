/** #2474 — music rows belong to the signed-in user, same as chat jobs.
 * A saved API token must not become the owner. Real inference stays disabled
 * until the separate worker is approved.
 */
import { apiGet, apiPatch, apiPost, fetchWithAuth, readApiJson, throwApiError } from './api/client'

const session = { credential: 'session' as const }

/** Provider and genre ids share the server's 1–40 character alphabet. */
export function newMusicDraftId(prefix: 'provider' | 'genre'): string {
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  const id = prefix + '_' + Array.from(bytes, (n) => n.toString(16).padStart(2, '0')).join('')
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) {
    throw new Error('Music draft id exceeds the server limit')
  }
  return id
}

export interface MusicProvider {
  id: string
  name: string
  kind: 'heartmula' | 'yue2'
  base_url: string
  model: string
  credential_ref: string
}
export interface MusicGenre { id: string; name: string; tags: string }
export interface MusicSettings {
  providers: MusicProvider[]
  genres: MusicGenre[]
  version: number
  transport: 'mock-only'
}
export type MusicJobStatus = 'queued' | 'generating' | 'ready' | 'cancelled' | 'failed'
export interface MusicJob {
  id: string
  status: MusicJobStatus
  provider_id: string
  genre_id: string
  mock: boolean
  audio_url: string | null
}
const BASE = '/v1/music'

export const getMusicSettings = () => apiGet<MusicSettings>(BASE + '/settings/', session)
export const saveMusicSettings = (settings: MusicSettings) =>
  apiPatch<MusicSettings>(BASE + '/settings/', {
    providers: settings.providers, genres: settings.genres, version: settings.version,
  }, session)
export const createMusicJob = (provider_id: string, genre_id: string, text: string) =>
  apiPost<MusicJob>(BASE + '/jobs/', { provider_id, genre_id, text }, session)
export const getMusicJob = (id: string) =>
  apiGet<MusicJob>(BASE + '/jobs/' + encodeURIComponent(id) + '/', { cache: 'no-store', ...session })
export async function cancelMusicJob(id: string): Promise<MusicJob> {
  const path = BASE + '/jobs/' + encodeURIComponent(id) + '/'
  const response = await fetchWithAuth(path, { method: 'DELETE' }, 'session')
  return readApiJson<MusicJob>(path, response)
}
export async function loadMusicAudio(job: MusicJob): Promise<Blob> {
  const path = job.audio_url
  if (job.status !== 'ready' || !path ||
      !/^\/v1\/music\/jobs\/[a-f0-9]{32}\/audio\/$/.test(path) ||
      path !== BASE + '/jobs/' + job.id + '/audio/') {
    throw new Error('Invalid music audio location')
  }
  // Only Swarm is contacted; internal music hosts are NEVER exposed to browsers.
  const response = await fetchWithAuth(path, { cache: 'no-store' }, 'session')
  if (!response.ok) await throwApiError(path, response)
  if (!response.headers.get('content-type')?.startsWith('audio/wav')) {
    throw new Error('Music API returned non-WAV data')
  }
  if (Number(response.headers.get('content-length') || 0) > 8_388_608) {
    throw new Error('Music audio exceeds size limit')
  }
  const blob = await response.blob()
  if (blob.size > 8_388_608) throw new Error('Music audio exceeds size limit')
  return blob
}
