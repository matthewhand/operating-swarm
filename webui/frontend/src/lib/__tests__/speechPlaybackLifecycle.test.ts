import { afterEach, describe, expect, it, vi } from 'vitest'
import { speakCustom, speakSystem } from '../speechRuntime'
import { speakSpeechText } from '../api'

vi.mock('../api', () => ({ speakSpeechText: vi.fn(), transcribeSpeechAudio: vi.fn() }))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

describe('custom read-aloud playback lifecycle', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks() })

  function setup(play = vi.fn().mockResolvedValue(undefined)) {
    vi.mocked(speakSpeechText).mockResolvedValue(new Blob(['audio']))
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:synthetic')
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const pause = vi.fn()
    class FakeAudio {
      onended: (() => void) | null = null
      onerror: (() => void) | null = null
      play = play
      pause = pause
    }
    return { audioCtor: FakeAudio as unknown as typeof Audio, revoke, pause, play }
  }

  it('releases audio and object URL if playback is rejected', async () => {
    const audio = setup(vi.fn().mockRejectedValue(new Error('Playback denied')))
    await expect(speakCustom('hello', audio)).rejects.toThrow('Playback denied')
    expect(audio.pause).toHaveBeenCalledOnce()
    expect(audio.revoke).toHaveBeenCalledOnce()
  })

  it('does not start audio when cancelled while speech is loading', async () => {
    const audio = setup()
    const pending = deferred<Blob>()
    vi.mocked(speakSpeechText).mockReturnValue(pending.promise)
    const controller = new AbortController()
    const result = speakCustom('hello', { ...audio, signal: controller.signal })
    controller.abort()
    pending.resolve(new Blob(['late audio']))
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(audio.play).not.toHaveBeenCalled()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    expect(speakSpeechText).toHaveBeenCalledWith('hello', expect.objectContaining({ signal: controller.signal }))
  })

  it('stops pending playback and revokes its URL only once', async () => {
    const pending = deferred<void>()
    const audio = setup(vi.fn().mockReturnValue(pending.promise))
    const controller = new AbortController()
    const result = speakCustom('hello', { ...audio, signal: controller.signal })
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledOnce())
    controller.abort()
    expect(audio.pause).toHaveBeenCalledOnce()
    expect(audio.revoke).toHaveBeenCalledOnce()
    pending.resolve()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(audio.revoke).toHaveBeenCalledOnce()
  })

  it('releases object URL if constructing the audio element fails', async () => {
    const audio = setup()
    class BrokenAudio { constructor() { throw new Error('No audio element') } }
    await expect(speakCustom('hello', { audioCtor: BrokenAudio as unknown as typeof Audio })).rejects.toThrow('No audio element')
    expect(audio.revoke).toHaveBeenCalledOnce()
  })
})


it('a stale system speech handle cannot cancel a newer utterance', () => {
  const cancel = vi.fn()
  const speak = vi.fn()
  const win = {
    speechSynthesis: { cancel, speak },
    SpeechSynthesisUtterance: class {},
  } as unknown as Window
  const first = speakSystem('first', win)
  const second = speakSystem('second', win)
  expect(cancel).toHaveBeenCalledTimes(2)
  const oldUtterance = speak.mock.calls[0][0] as SpeechSynthesisUtterance
  ;(oldUtterance.onend as (() => void) | null)?.()
  first.stop()
  expect(cancel).toHaveBeenCalledTimes(2)
  second.stop()
  second.stop()
  expect(cancel).toHaveBeenCalledTimes(3)
})
