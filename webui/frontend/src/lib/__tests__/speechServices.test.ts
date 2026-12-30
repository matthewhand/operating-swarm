import { describe, expect, it } from 'vitest'
import { parseSpeechServices, parseSpeechSettings } from '../speechSettings'

const service = (status: string, configured: unknown) => ({
  realtime: { provider: 'pipecat', status, configured },
})

describe('independent voice service inventory', () => {
  it.each([
    ['off', false], ['unknown', true], ['invalid', true],
  ])('preserves %s independently of STT and TTS', (status, configured) => {
    const parsed = parseSpeechSettings({ services: service(String(status), configured) })
    expect(parsed.services?.realtime).toEqual({ provider: 'pipecat', status, configured })
    expect(parsed.stt.source).toBe('system')
    expect(parsed.tts.source).toBe('system')
    expect(parsed.stt.base_url).toBe('')
    expect(parsed.tts.base_url).toBe('')
  })

  it.each([
    null, undefined, [], {}, { realtime: [] },
    service('off', true), service('unknown', false), service('invalid', false),
    service('healthy', true), service('unknown', 'true'),
    { realtime: { provider: 'unsupported', status: 'unknown', configured: true } },
  ])('does not turn absent or malformed metadata into readiness: %j', (raw) => {
    expect(parseSpeechServices(raw)).toBeUndefined()
  })

  it('never exposes raw endpoint details or treats supplied health claims as session support', () => {
    const parsed = parseSpeechServices({ realtime: {
      ...service('invalid', true).realtime,
      base_url: 'https://example.invalid/?private=synthetic',
      detail: 'private=synthetic', health_checked: true, session_supported: true,
    } })
    expect(parsed).toEqual(service('invalid', true))
    expect(JSON.stringify(parsed)).not.toContain('synthetic')
  })

  it('keeps legacy settings usable without inventing a Pipecat state', () => {
    const parsed = parseSpeechSettings({ stt: { source: 'custom', base_url: 'https://example.invalid' } })
    expect(parsed.services).toBeUndefined()
    expect(parsed.stt.source).toBe('custom')
    expect(parsed.stt.base_url).toBe('https://example.invalid')
    expect(parseSpeechSettings(null).services).toBeUndefined()
  })
})
