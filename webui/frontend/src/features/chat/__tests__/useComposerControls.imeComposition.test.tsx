/**
 * While an IME composition is open, the composer keydown path belongs to the
 * IME.
 *
 * The regression: `handleComposerKeyDown` claimed `Enter` and `Escape` with no
 * composition check at all, so an operator typing Japanese, Chinese, Korean or
 * Vietnamese lost the sentence they were in the middle of. Opening a candidate
 * window and pressing Enter to CONFIRM it sent the unconfirmed reading — the
 * half-converted romaji sitting in the buffer — to the seat and cleared the
 * draft. The `isComposing` / `compositionRef` pair already guarded the Emacs
 * motions higher up in the same handler, which is what makes the omission on
 * the submit path a gap in one key path rather than a missing feature.
 *
 * Two signals, and this file pins BOTH, because neither covers the other:
 *
 *   - `nativeEvent.isComposing` (and the `keyCode: 229` some user agents
 *     report in its place) describes the individual keydown;
 *   - `compositionRef`, set by `onCompositionStart` and cleared by
 *     `onCompositionEnd`, describes the whole composition — so it is still set
 *     on the commit keystroke, which older Safari reports with
 *     `isComposing === false` because `compositionend` has not run yet.
 *
 * A test with only the flag would pass against a handler that read only
 * `compositionRef`, and the mirror of that too, which is why the "Safari gap"
 * case below is driven through the real DOM events with a plain keydown.
 *
 * The textarea here is wired exactly as `ChatBottomDock` wires it — the hook's
 * composition wrappers first, then the caller's own handlers — so this file also
 * pins that wrapper contract: the ref is what makes the guard work, and the
 * caller still gets every handler. `AGENTS.md` is explicit that a wrapper which
 * drops `onKeyDown`/`onCompositionStart`/… breaks the keyboard, so the
 * forwarding is asserted, not assumed.
 *
 * FAIL-BEFORE SPLIT. Reverting `handleComposerKeyDown` to its pre-fix shape
 * (no composition early-return, the Emacs branch carrying the guard it used to
 * carry) turns the first describe block and the wrapper contract red — 9 of the
 * 16 below. Everything under "outside a composition the composer keyboard is
 * unchanged" and the two forwarding cases pass BOTH ways by design: they are
 * NON-REGRESSION GUARDS, and their job is to fail if a later change makes the
 * guard over-broad rather than to detect the missing guard.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { useComposerControls } from '../useComposerControls'
import type { SpeechSettings } from '../../../lib/api'
import { buildSlashCatalog, filterSlashItems } from '../../../lib/slashMenu'

const speechSettings: SpeechSettings = {
  stt: { source: 'system', configured: false, base_url: '', model: '', api_key_env: '' },
  tts: { source: 'system', configured: false, base_url: '', model: '', api_key_env: '' },
}

interface Overrides {
  [key: string]: unknown
}

function opts(overrides: Overrides = {}) {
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
    // The half-converted reading an IME leaves in the buffer: romaji, not text.
    input: 'にほんご',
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

/** One spy per forwarded handler, so "the caller still gets it" is assertable. */
function callerHandlers() {
  return {
    onKeyUp: vi.fn(),
    onKeyPress: vi.fn(),
    onChange: vi.fn(),
    onInput: vi.fn(),
    onFocus: vi.fn(),
    onBlur: vi.fn(),
    onPaste: vi.fn(),
    onCompositionStart: vi.fn(),
    onCompositionEnd: vi.fn(),
  }
}

function mount(overrides: Overrides = {}) {
  const options = opts(overrides)
  const caller = callerHandlers()
  function Probe() {
    const api = useComposerControls(options)
    return (
      <textarea
        aria-label="Chat message"
        defaultValue={options.input}
        onKeyDown={api.handleComposerKeyDown}
        onKeyUp={caller.onKeyUp}
        onKeyPress={caller.onKeyPress}
        onChange={caller.onChange}
        onInput={caller.onInput}
        onFocus={caller.onFocus}
        onBlur={caller.onBlur}
        onPaste={caller.onPaste}
        // The dock's wiring: the hook's ref first, then the caller's callback.
        onCompositionStart={(event) => {
          api.handleComposerCompositionStart()
          caller.onCompositionStart(event)
        }}
        onCompositionEnd={(event) => {
          api.handleComposerCompositionEnd()
          caller.onCompositionEnd(event)
        }}
      />
    )
  }
  const view = render(<Probe />)
  return {
    options,
    caller,
    view,
    textarea: screen.getByLabelText('Chat message') as HTMLTextAreaElement,
  }
}

/** Dispatch a real keydown, so the native event the guard reads is the real one. */
function keydown(el: HTMLElement, init: Record<string, unknown>) {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  act(() => {
    el.dispatchEvent(event)
  })
  return event
}

function beginComposition(el: HTMLElement) {
  fireEvent.compositionStart(el)
}

function endComposition(el: HTMLElement) {
  fireEvent.compositionEnd(el)
}

beforeEach(() => {
  localStorage.clear()
})

describe('IME composition owns the composer keyboard', () => {
  it('Enter confirming a candidate does not submit the unconfirmed reading', () => {
    const { options, textarea } = mount()
    beginComposition(textarea)

    const event = keydown(textarea, { key: 'Enter' })

    // Nothing sent, nothing cleared: the draft is still the operator's.
    expect(options.submitUserText).not.toHaveBeenCalled()
    expect(options.setInput).not.toHaveBeenCalledWith('')
    // And the IME is free to consume the key — the handler must not swallow it.
    expect(event.defaultPrevented).toBe(false)
  })

  it('Enter reports isComposing to the guard', () => {
    // React's synthetic event does not declare `isComposing`; the guard reads
    // it off `nativeEvent`. Driven through the real DOM so the native event is
    // the one the browser would deliver.
    const { options, textarea } = mount()
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' })
    Object.defineProperty(event, 'isComposing', { value: true })
    act(() => {
      textarea.dispatchEvent(event)
    })

    expect(options.submitUserText).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it('Enter carrying the legacy keyCode 229 does not submit either', () => {
    // Chrome/Firefox on Windows and Linux IME report 229 rather than setting
    // `isComposing`; a guard reading only the flag misses those entirely.
    const { options, textarea } = mount()
    const event = keydown(textarea, { key: 'Enter', keyCode: 229 })

    expect(options.submitUserText).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it('Enter on the commit keystroke does not submit when the flag lies (Safari gap)', () => {
    // The composition is open — `compositionstart` fired and `compositionend`
    // has not — but this keydown reports `isComposing: false`, which is exactly
    // what older Safari delivers for the key that accepts a candidate. No event
    // flag can catch this; only `compositionRef` can.
    const { options, textarea } = mount()
    beginComposition(textarea)

    keydown(textarea, { key: 'Enter', isComposing: false })

    expect(options.submitUserText).not.toHaveBeenCalled()
    expect(options.setInput).not.toHaveBeenCalledWith('')
  })

  it('Escape during a composition cancels the candidate, not the draft', () => {
    const { options, textarea } = mount()
    beginComposition(textarea)

    const event = keydown(textarea, { key: 'Escape' })

    expect(options.setInput).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it('Enter in the slash menu during a composition does not pick a command', () => {
    // Enter/Tab in the slash menu commits the highlighted command — a send by
    // another name, and it builds the outbound text from the buffer the IME is
    // still writing.
    const handleSelectSlashItem = vi.fn()
    const { options, textarea } = mount({
      isSlashOpen: true,
      filteredSlashItems: [{ id: 'compact', label: 'Compact' }],
      handleSelectSlashItem,
    })
    beginComposition(textarea)

    const event = keydown(textarea, { key: 'Enter' })

    expect(handleSelectSlashItem).not.toHaveBeenCalled()
    expect(options.submitUserText).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it('Enter during a composition does not request a queued send', () => {
    // The empty-composer interrupt is the other Enter action; a composition
    // over a not-yet-committed buffer is still a composition, so confirming a
    // candidate must not promote a queued send on the way past.
    const queuedRows = [{ id: 'queued-1', text: 'queued message', createdAt: 1 }]
    const { options, textarea } = mount({ input: '', queuedRows })
    beginComposition(textarea)

    keydown(textarea, { key: 'Enter' })

    expect(options.requestQueuedSend).not.toHaveBeenCalled()
  })
})

describe('outside a composition the composer keyboard is unchanged', () => {
  it('Enter still sends the draft and clears it', () => {
    const { options, textarea } = mount()
    endComposition(textarea)

    const event = keydown(textarea, { key: 'Enter' })

    expect(event.defaultPrevented).toBe(true)
    expect(options.submitUserText).toHaveBeenCalledWith('にほんご')
    expect(options.setInput).toHaveBeenCalledWith('')
  })

  it('a fresh send works immediately after the composition ends', () => {
    // The ref is cleared by `compositionend`, so the guard cannot latch the
    // composer into a state where Enter never sends again.
    const { options, textarea } = mount()
    beginComposition(textarea)
    keydown(textarea, { key: 'Enter' })
    endComposition(textarea)
    keydown(textarea, { key: 'Enter' })

    expect(options.submitUserText).toHaveBeenCalledTimes(1)
    expect(options.submitUserText).toHaveBeenCalledWith('にほんご')
  })

  it('shift-Enter is left to the textarea for a newline', () => {
    const { options, textarea } = mount()
    const event = keydown(textarea, { key: 'Enter', shiftKey: true })

    expect(event.defaultPrevented).toBe(false)
    expect(options.submitUserText).not.toHaveBeenCalled()
  })

  it('Escape still clears the draft through the whole ladder', () => {
    const { options, textarea } = mount()
    const event = keydown(textarea, { key: 'Escape' })

    expect(event.defaultPrevented).toBe(true)
    expect(options.setInput).toHaveBeenCalledWith('')
  })

  it('Enter in the slash menu still picks the highlighted command', () => {
    const handleSelectSlashItem = vi.fn()
    const { textarea } = mount({
      isSlashOpen: true,
      filteredSlashItems: [{ id: 'compact', label: 'Compact' }],
      handleSelectSlashItem,
    })

    keydown(textarea, { key: 'Enter' })

    expect(handleSelectSlashItem).toHaveBeenCalledWith({ id: 'compact', label: 'Compact' })
  })

  it('Enter on an empty composer requests the exact queued row', () => {
    const queuedRows = [{ id: 'queued-1', text: 'queued message', createdAt: 1 }]
    const { options, textarea } = mount({ input: '', queuedRows })
    keydown(textarea, { key: 'Enter' })

    expect(options.requestQueuedSend).toHaveBeenCalledExactlyOnceWith('queued-1')
  })
})

describe('the composition wrapper forwards every handler it wraps', () => {
  it('the ref is updated first and the caller still receives both events', () => {
    // `AGENTS.md`: a wrapper that drops a handler breaks the keyboard. The ref
    // is what makes the guard work, so both halves have to be asserted — the
    // caller's callback running and the guard still seeing the composition.
    const { options, caller, textarea } = mount()
    beginComposition(textarea)
    expect(caller.onCompositionStart).toHaveBeenCalledTimes(1)

    // The ref is live: the keydown is refused even though the caller's own
    // handler already ran.
    keydown(textarea, { key: 'Enter' })
    expect(options.submitUserText).not.toHaveBeenCalled()

    endComposition(textarea)
    expect(caller.onCompositionEnd).toHaveBeenCalledTimes(1)
    keydown(textarea, { key: 'Enter' })
    expect(options.submitUserText).toHaveBeenCalledWith('にほんご')
  })

  it('onKeyUp, onKeyPress, onChange, onInput, onFocus, onBlur and onPaste all still fire', () => {
    const { caller, textarea } = mount()

    fireEvent.keyUp(textarea, { key: 'a' })
    // `onKeyPress` only dispatches for a keystroke that produces a character,
    // so the event needs the charCode React filters on — that is a property of
    // the prop, not a concession to the test.
    fireEvent.keyPress(textarea, { key: 'a', charCode: 97, keyCode: 65 })
    fireEvent.change(textarea, { target: { value: 'hello' } })
    fireEvent.input(textarea)
    fireEvent.focus(textarea)
    fireEvent.blur(textarea)
    fireEvent.paste(textarea, { clipboardData: { getData: () => 'pasted' } })

    expect(caller.onKeyUp).toHaveBeenCalled()
    expect(caller.onKeyPress).toHaveBeenCalled()
    expect(caller.onChange).toHaveBeenCalled()
    expect(caller.onInput).toHaveBeenCalled()
    expect(caller.onFocus).toHaveBeenCalled()
    expect(caller.onBlur).toHaveBeenCalled()
    expect(caller.onPaste).toHaveBeenCalled()
  })

  it('the guard does not swallow keyup/keypress, so the IME sees the commit', () => {
    // The composer owns keyDOWN. Returning early from a keydown must not stop
    // the companion events — an IME that never sees keyup/keypress keeps the
    // candidate window open after the operator accepted a segment.
    const { caller, textarea } = mount()
    beginComposition(textarea)

    fireEvent.keyDown(textarea, { key: 'Enter' })
    fireEvent.keyUp(textarea, { key: 'Enter' })
    fireEvent.keyPress(textarea, { key: 'Enter', charCode: 13, keyCode: 13 })

    expect(caller.onKeyUp).toHaveBeenCalled()
    expect(caller.onKeyPress).toHaveBeenCalled()
  })
})
describe('slash keyboard skips unavailable actions', () => {
  const items = filterSlashItems(buildSlashCatalog(), '', [])

  it('ArrowDown bypasses the disabled Approval and Clear entries', () => {
    const { options, textarea } = mount({
      isSlashOpen: true,
      filteredSlashItems: items,
      slashSelectedIndex: 0,
    })
    const event = keydown(textarea, { key: 'ArrowDown' })
    expect(event.defaultPrevented).toBe(true)
    const setter = vi.mocked(options.setSlashSelectedIndex)
    expect(setter).toHaveBeenCalledTimes(1)
    const update = setter.mock.calls[0][0] as (prev: number) => number
    expect(items[update(0)].id).toBe('compact')
  })

  it('Enter on a stale disabled index selects a working action instead', () => {
    const { options, textarea } = mount({
      isSlashOpen: true,
      filteredSlashItems: items,
      slashSelectedIndex: 0,
    })
    const event = keydown(textarea, { key: 'Enter' })
    expect(event.defaultPrevented).toBe(true)
    expect(options.handleSelectSlashItem).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'compact' }),
    )
    expect(options.submitUserText).not.toHaveBeenCalled()
  })

  it('a disabled-only result never sends a fake slash command, and Tab can leave', () => {
    const disabled = filterSlashItems(items, 'approval', [])
    const { options, textarea } = mount({
      isSlashOpen: true,
      filteredSlashItems: disabled,
      slashSelectedIndex: -1,
    })
    const enter = keydown(textarea, { key: 'Enter' })
    expect(enter.defaultPrevented).toBe(true)
    expect(options.handleSelectSlashItem).not.toHaveBeenCalled()
    expect(options.submitUserText).not.toHaveBeenCalled()

    const tab = keydown(textarea, { key: 'Tab' })
    expect(tab.defaultPrevented).toBe(false)
    expect(options.setSlashDismissed).toHaveBeenCalledWith(true)
  })
})
