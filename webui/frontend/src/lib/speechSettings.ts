/**
 * Settings helpers for mic STT + read-aloud TTS (REQ-77 / #422).
 * Persist stores ${ENV} names, not keys. Empty custom URL never guesses a host.
 * Default source is system even when a custom URL is stored.
 */

import {
  EMPTY_SPEECH,
  EMPTY_SPEECH_ENDPOINT,
  type SpeechEndpointSettings,
  type SpeechSettings,
  type SpeechServices,
  type SpeechSource,
} from './api'

export const SPEECH_QUERY_KEY = ['speech-settings'] as const

export function parseSpeechSource(raw: unknown): SpeechSource {
  return raw === 'custom' ? 'custom' : 'system'
}

export function parseSpeechEndpoint(raw: unknown, kind: 'stt' | 'tts'): SpeechEndpointSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...EMPTY_SPEECH_ENDPOINT, kind }
  }
  const row = raw as Record<string, unknown>
  const baseUrl = typeof row.base_url === 'string' ? row.base_url.trim() : ''
  const model = typeof row.model === 'string' ? row.model.trim() : ''
  const apiKeyEnv = typeof row.api_key_env === 'string' ? row.api_key_env.trim() : ''
  const source = parseSpeechSource(row.source)
  const configured = typeof row.configured === 'boolean' ? row.configured : Boolean(baseUrl)
  const status =
    typeof row.status === 'string' && row.status.trim()
      ? row.status
      : source === 'custom'
        ? configured
          ? 'unknown'
          : 'off'
        : 'system'
  const detail =
    typeof row.detail === 'string' && row.detail.trim()
      ? row.detail
      : source === 'custom'
        ? configured
          ? `Custom ${kind.toUpperCase()} is configured.`
          : `Custom ${kind.toUpperCase()} is off. No host is used until you set a base URL.`
        : EMPTY_SPEECH_ENDPOINT.detail
  return {
    kind,
    source,
    configured,
    base_url: baseUrl,
    model,
    api_key_env: apiKeyEnv,
    api_key_set: row.api_key_set === true,
    status,
    detail,
  }
}

/** Read only the inventory state this UI understands; never infer health from a URL. */
export function parseSpeechServices(raw: unknown): SpeechServices | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const realtime = (raw as Record<string, unknown>).realtime
  if (!realtime || typeof realtime !== 'object' || Array.isArray(realtime)) return undefined
  const row = realtime as Record<string, unknown>
  if (row.provider !== 'pipecat' || typeof row.configured !== 'boolean') return undefined
  const status = row.status
  if (status !== 'off' && status !== 'unknown' && status !== 'invalid') return undefined
  // Contradictory payloads are unavailable metadata, not evidence of readiness.
  if (status === 'off' ? row.configured : !row.configured) return undefined
  return { realtime: { provider: 'pipecat', configured: row.configured, status } }
}

export function parseSpeechSettings(raw: unknown): SpeechSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      object: 'speech',
      stt: { ...EMPTY_SPEECH.stt },
      tts: { ...EMPTY_SPEECH.tts },
    }
  }
  const row = raw as Record<string, unknown>
  return {
    object: 'speech',
    services: parseSpeechServices(row.services),
    stt: parseSpeechEndpoint(row.stt, 'stt'),
    tts: parseSpeechEndpoint(row.tts, 'tts'),
  }
}

export function isCustomSpeechConfigured(endpoint?: SpeechEndpointSettings | null): boolean {
  if (!endpoint) return false
  return Boolean(endpoint.base_url.trim())
}

export function describeSpeechPath(path: 'system' | 'custom', kind: 'stt' | 'tts'): string {
  if (path === 'custom') {
    return kind === 'stt'
      ? 'custom OpenAI-compatible transcription'
      : 'custom OpenAI-compatible speech'
  }
  return kind === 'stt' ? 'system / browser transcription' : 'system / browser read-aloud'
}
