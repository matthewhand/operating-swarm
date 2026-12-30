import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import ReadAloudButton from './ReadAloudButton'
import { ToastProvider } from './DaisyUI'
import { SPEECH_QUERY_KEY } from '../lib/speechSettings'
import { EMPTY_VOICE_BIND } from '../lib/agentVoiceBind'

vi.mock('./MixTrackButton', () => ({ default: () => null }))

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

function setup(source: 'custom' | 'system' = 'custom') {
  let resolve!: (response: Response) => void
  const response = new Promise<Response>((done) => { resolve = done })
  const fetchMock = vi.fn().mockReturnValue(response)
  vi.stubGlobal('fetch', fetchMock)
  const play = vi.fn().mockResolvedValue(undefined)
  const pause = vi.fn()
  const elements: FakeAudio[] = []
  class FakeAudio {
    onended: (() => void) | null = null
    onerror: (() => void) | null = null
    play = play
    pause = pause
    constructor() { elements.push(this) }
  }
  vi.stubGlobal('Audio', FakeAudio)
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:synthetic')
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(SPEECH_QUERY_KEY, {
    object: 'speech',
    stt: { source: 'system', base_url: '' },
    tts: { source, configured: true, base_url: 'https://example.invalid/v1' },
  })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}><ToastProvider>{children}</ToastProvider></QueryClientProvider>
  )
  const view = render(<ReadAloudButton text="original" agentId="first" />, { wrapper })
  const finishFetch = async () => {
    await act(async () => {
      resolve({ ok: true, blob: async () => new Blob(['audio']) } as Response)
      await response
    })
  }
  return { ...view, client, fetchMock, play, pause, revoke, elements, finishFetch }
}

it('second click cancels a pending read without creating another request', async () => {
  const fixture = setup()
  fireEvent.click(screen.getByRole('button', { name: 'Read aloud' }))
  fireEvent.click(screen.getByRole('button', { name: 'Stop reading' }))
  expect(fixture.fetchMock).toHaveBeenCalledOnce()
  expect(fixture.fetchMock.mock.calls[0][1].signal.aborted).toBe(true)
  await fixture.finishFetch()
  expect(fixture.play).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'Read aloud' })).toHaveAttribute('aria-pressed', 'false')
})

it.each(['unmount', 'text', 'agent', 'voice'])('does not play a late response after %s changes', async (change) => {
  const fixture = setup()
  fireEvent.click(screen.getByRole('button', { name: 'Read aloud' }))
  if (change === 'unmount') fixture.unmount()
  else fixture.rerender(<ReadAloudButton text={change === 'text' ? 'changed' : 'original'} agentId={change === 'agent' ? 'second' : 'first'} bind={change === 'voice' ? { ...EMPTY_VOICE_BIND, speech_mode: 'voice', tts_voice: 'different' } : EMPTY_VOICE_BIND} />)
  expect(fixture.fetchMock.mock.calls[0][1].signal.aborted).toBe(true)
  await fixture.finishFetch()
  expect(fixture.play).not.toHaveBeenCalled()
  expect(URL.createObjectURL).not.toHaveBeenCalled()
})

it('cancels pending playback when the global speech endpoint changes', async () => {
  const fixture = setup()
  fireEvent.click(screen.getByRole('button', { name: 'Read aloud' }))
  act(() => {
    fixture.client.setQueryData(SPEECH_QUERY_KEY, {
      object: 'speech',
      stt: { source: 'system', base_url: '' },
      tts: { source: 'custom', configured: true, base_url: 'https://other.example.invalid/v1' },
    })
  })
  await waitFor(() => expect(fixture.fetchMock.mock.calls[0][1].signal.aborted).toBe(true))
  await fixture.finishFetch()
  expect(fixture.play).not.toHaveBeenCalled()
  expect(URL.createObjectURL).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'Read aloud' })).toHaveAttribute('aria-pressed', 'false')
})

it('unmount stops active audio and releases its object URL', async () => {
  const fixture = setup()
  fireEvent.click(screen.getByRole('button', { name: 'Read aloud' }))
  await fixture.finishFetch()
  await waitFor(() => expect(fixture.play).toHaveBeenCalledOnce())
  fixture.unmount()
  expect(fixture.pause).toHaveBeenCalledOnce()
  expect(fixture.revoke).toHaveBeenCalledOnce()
})

it('natural audio completion resets the button and releases its URL once', async () => {
  const fixture = setup()
  fireEvent.click(screen.getByRole('button', { name: 'Read aloud' }))
  await fixture.finishFetch()
  await waitFor(() => expect(fixture.play).toHaveBeenCalledOnce())
  act(() => fixture.elements[0].onended?.())
  expect(screen.getByRole('button', { name: 'Read aloud' })).toHaveAttribute('aria-pressed', 'false')
  fixture.unmount()
  expect(fixture.revoke).toHaveBeenCalledOnce()
})


it('system speech completion resets the control without a server request', () => {
  let utterance: { onend?: () => void } | undefined
  vi.stubGlobal('speechSynthesis', {
    speak: vi.fn((value) => { utterance = value }),
    cancel: vi.fn(),
  })
  vi.stubGlobal('SpeechSynthesisUtterance', class {})
  const fixture = setup('system')
  fireEvent.click(screen.getByRole('button', { name: 'Read aloud' }))
  expect(screen.getByRole('button', { name: 'Stop reading' })).toBeInTheDocument()
  act(() => utterance?.onend?.())
  expect(screen.getByRole('button', { name: 'Read aloud' })).toHaveAttribute('aria-pressed', 'false')
  expect(fixture.fetchMock).not.toHaveBeenCalled()
})
