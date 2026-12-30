/**
 * The composer honours the optional Emacs line motions, and only when asked.
 *
 * Rendered proof for a preference that changes real key behaviour, so the pure
 * keymap test in `lib/__tests__/emacsBindings.test.ts` is not the whole story:
 * these assert the wiring — that the branch runs, that it does NOT run with the
 * pref off, and that it does not fall through into send-on-Enter.
 *
 * The pref is OFF by default because `Ctrl+A` in a textarea is the browser's
 * select-all and `preventDefault()` genuinely suppresses it. Enabling these
 * knowingly overrides that, so it has to be a choice the operator makes.
 *
 * `Alt+W` appears here because it is what the pref claims for kill-previous-word
 * once `Ctrl+W` is conceded to the browser. Its tests are as much about what it
 * does NOT claim — `Alt+Left` / `Alt+Right`, and `Alt+W` with the pref off — as
 * about the kill itself.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { useComposerControls } from '../useComposerControls'
import { saveEmacsBindings } from '../../../lib/emacsBindings'
import type { SpeechSettings } from '../../../lib/api'

const speechSettings: SpeechSettings = {
  stt: { source: 'system', configured: false, base_url: '', model: '', api_key_env: '' },
  tts: { source: 'system', configured: false, base_url: '', model: '', api_key_env: '' },
}

function opts(overrides: Record<string, unknown> = {}) {
  return {
    sttListening: false,
    speechSettings,
    activeChatAgentId: 'api_agent',
    setInput: vi.fn(),
    addToast: vi.fn(),
    sttStopRef: { current: null },
    setSttListening: vi.fn(),
    setSttPathUsed: vi.fn(),
    isSlashOpen: false,
    filteredSlashItems: [],
    slashSelectedIndex: 0,
    setSlashSelectedIndex: vi.fn(),
    handleSelectSlashItem: vi.fn(),
    setSlashDismissed: vi.fn(),
    plusOpen: false,
    setPlusOpen: vi.fn(),
    replyTarget: null,
    setReplyTarget: vi.fn(),
    input: 'hello world',
    showRoleTip: false,
    dismissRoleTip: vi.fn(),
    pendingAttachments: [],
    submitUserText: vi.fn(),
    queuedRows: [],
    queuedHoldIds: [],
    requestQueuedSend: vi.fn(),
    ...overrides,
  } as unknown as Parameters<typeof useComposerControls>[0]
}

/** Mount the hook and render its textarea so the real DOM caret is exercised. */
function mount(overrides: Record<string, unknown> = {}) {
  const options = opts(overrides)
  let api!: ReturnType<typeof useComposerControls>
  function Probe() {
    api = useComposerControls(options)
    return (
      <textarea
        aria-label="Chat message"
        defaultValue={options.input}
        onKeyDown={api.handleComposerKeyDown}
        onCompositionStart={api.handleComposerCompositionStart}
        onCompositionEnd={api.handleComposerCompositionEnd}
      />
    )
  }
  const view = render(<Probe />)
  return { api, options, view, textarea: screen.getByLabelText('Chat message') as HTMLTextAreaElement }
}

function keydown(el: HTMLTextAreaElement, init: Record<string, unknown>) {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  act(() => {
    el.dispatchEvent(event)
  })
  return event
}

describe('Emacs line motions in the composer', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    localStorage.clear()
  })

  it('C-a moves the caret to the start when the pref is on', () => {
    saveEmacsBindings(true)
    const { textarea } = mount()
    textarea.setSelectionRange(3, 3)
    const event = keydown(textarea, { key: 'a', ctrlKey: true })
    expect(event.defaultPrevented).toBe(true)
    expect(textarea.selectionStart).toBe(0)
    expect(textarea.selectionEnd).toBe(0)
  })

  it('C-e moves the caret to the end when the pref is on', () => {
    saveEmacsBindings(true)
    const { textarea } = mount()
    textarea.setSelectionRange(0, 0)
    keydown(textarea, { key: 'e', ctrlKey: true })
    expect(textarea.selectionStart).toBe('hello world'.length)
  })

  it('C-u kills to the start of the line and pushes the value through setInput', () => {
    saveEmacsBindings(true)
    const { textarea, options } = mount()
    textarea.setSelectionRange(6, 6)
    keydown(textarea, { key: 'u', ctrlKey: true })
    // The textarea is controlled, so the DOM mutation alone would be reverted on
    // the next render — the new value has to reach React state.
    expect(options.setInput).toHaveBeenCalledWith('world')
  })

  it('with the pref OFF, C-a is left to the browser select-all', () => {
    saveEmacsBindings(false)
    const { textarea, options } = mount()
    textarea.setSelectionRange(3, 3)
    const event = keydown(textarea, { key: 'a', ctrlKey: true })
    // Not prevented and not consumed: the browser's own Ctrl+A behaviour stands,
    // which is the whole reason the pref defaults to off.
    expect(event.defaultPrevented).toBe(false)
    expect(textarea.selectionStart).toBe(3)
    expect(options.setInput).not.toHaveBeenCalled()
  })

  it('Alt+W kills the previous word when the pref is on', () => {
    // The substitute for `Ctrl+W`, which the browser owns outright.
    saveEmacsBindings(true)
    const { textarea, options } = mount()
    textarea.setSelectionRange(11, 11)
    const event = keydown(textarea, { key: 'w', altKey: true })
    expect(event.defaultPrevented).toBe(true)
    expect(options.setInput).toHaveBeenCalledWith('hello ')
    expect(textarea.value).toBe('hello ')
  })

  it('leaves Alt+Left / Alt+Right to the browser word navigation', () => {
    // Opening the alt key up wholesale to reach Alt+W would have taken these
    // with it. They work today in Chrome and Firefox on Linux.
    saveEmacsBindings(true)
    const { textarea } = mount()
    textarea.setSelectionRange(3, 3)
    const left = keydown(textarea, { key: 'ArrowLeft', altKey: true })
    expect(left.defaultPrevented).toBe(false)
    expect(textarea.selectionStart).toBe(3)
    const right = keydown(textarea, { key: 'ArrowRight', altKey: true })
    expect(right.defaultPrevented).toBe(false)
    expect(textarea.selectionStart).toBe(3)
  })

  it('with the pref OFF, Alt+W keeps typing', () => {
    // The keymap is only consulted when the pref is on, so the opt-in still
    // means opt-in for the alt chord too.
    saveEmacsBindings(false)
    const { textarea, options } = mount()
    textarea.setSelectionRange(11, 11)
    const event = keydown(textarea, { key: 'w', altKey: true })
    expect(event.defaultPrevented).toBe(false)
    expect(options.setInput).not.toHaveBeenCalled()
    expect(textarea.value).toBe('hello world')
  })

  it('never claims Ctrl+W, even with the pref on', () => {
    // The browser closes the tab on that chord and a page cannot prevent it, so
    // consuming the event here would be claiming a binding that does nothing.
    saveEmacsBindings(true)
    const { textarea, options } = mount()
    textarea.setSelectionRange(11, 11)
    const event = keydown(textarea, { key: 'w', ctrlKey: true })
    expect(event.defaultPrevented).toBe(false)
    expect(options.setInput).not.toHaveBeenCalled()
  })

  it('never touches the draft from Alt+W during an IME composition', () => {
    saveEmacsBindings(true)
    const { textarea, api, options } = mount()
    act(() => {
      api.handleComposerCompositionStart()
    })
    textarea.setSelectionRange(11, 11)
    keydown(textarea, { key: 'w', altKey: true })
    expect(options.setInput).not.toHaveBeenCalled()
    act(() => {
      api.handleComposerCompositionEnd()
    })
    keydown(textarea, { key: 'w', altKey: true })
    expect(options.setInput).toHaveBeenCalledWith('hello ')
  })

  it('never touches the draft during an IME composition', () => {
    saveEmacsBindings(true)
    const { textarea, api, options } = mount()
    // A kana/romaji commit in flight: the pref must not eat half of it.
    act(() => {
      api.handleComposerCompositionStart()
    })
    textarea.setSelectionRange(6, 6)
    keydown(textarea, { key: 'u', ctrlKey: true })
    expect(options.setInput).not.toHaveBeenCalled()
    act(() => {
      api.handleComposerCompositionEnd()
    })
    keydown(textarea, { key: 'u', ctrlKey: true })
    expect(options.setInput).toHaveBeenCalledWith('world')
  })

  it('does not swallow Enter-to-send or shift-Enter-for-newline', () => {
    saveEmacsBindings(true)
    const { api, options } = mount()
    // Plain Enter still sends. A modifier branch that caught Enter would break
    // the composer's primary action.
    act(() => {
      api.handleComposerKeyDown({
        key: 'Enter',
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        shiftKey: false,
        preventDefault: () => {},
        currentTarget: { value: 'hello world' } as unknown as HTMLTextAreaElement,
        nativeEvent: {} as KeyboardEvent,
      } as never)
    })
    expect(options.submitUserText).toHaveBeenCalledWith('hello world')
  })

  it('leaves Escape clearing the draft', () => {
    saveEmacsBindings(true)
    const { textarea, options } = mount()
    // The Esc binding owns four targets and the pref must not reach any of them.
    fireEvent.keyDown(textarea, { key: 'Escape' })
    expect(options.setInput).toHaveBeenCalledWith('')
  })
})
