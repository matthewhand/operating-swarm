/**
 * The scroll handler must GATE the chrome reveal on the band, not on
 * the direction of travel.
 *
 * `useTranscriptLayout.test.tsx` already covers the hide-on-scroll-down half
 * and the recover-at-the-top half. What it does not cover — and what the
 * operator reported — is the middle of a thread: an upward scroll there used to
 * restore the chrome outright, because the only condition on revealing was
 * "the last delta was negative". That is the whole defect. A direction is not a
 * position.
 *
 * These cases are driven through the HOOK, not the pure helper, because the
 * thing that can regress is the wiring: the helper can be correct and the
 * handler can still call it wrong. `clientHeight` is the real input the band
 * reads, so the pane here is a phone-sized one (537px) rather than a round
 * desktop number — a band that only reads right at 600 is not a band. The
 * probe drives the same handler against the pane Chromium actually produced.
 *
 * The 12px direction deadband is inherited from the handler and is not the
 * subject here; each case below moves far enough to clear it deliberately.
 */
import { describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useTranscriptLayout } from '../useTranscriptLayout'
import { chromeRevealBandPx } from '../mobileChromeReveal'

const PHONE_PANE_PX = 537

function createOpts(overrides: Record<string, unknown> = {}) {
  const scrollBox = document.createElement('div')
  Object.defineProperty(scrollBox, 'clientHeight', { value: PHONE_PANE_PX, configurable: true })
  Object.defineProperty(scrollBox, 'scrollHeight', { value: 2000, configurable: true })
  scrollBox.scrollTop = 0
  return {
    messages: [],
    replyTarget: null,
    input: '',
    awaitingAssistant: false,
    selectedAgentName: 'Codey',
    workspaceSubtitle: '',
    status: 'open' as const,
    connectAttempt: 0,
    signInRequired: false,
    seatUnread: false,
    activeChatAgentId: 'codey',
    conversationId: 'conv-1',
    newBeforeKey: null,
    bottomDockRef: { current: null },
    scrollBoxRef: { current: scrollBox },
    setComposerInsetPx: vi.fn(),
    setTranscriptHeightPx: vi.fn(),
    listEndRef: { current: null },
    composerRef: { current: null },
    pinnedToBottomRef: { current: false },
    composerInsetPx: 0,
    setUnreadIds: vi.fn(),
    addToast: vi.fn(),
    dismissByKind: vi.fn(),
    reconnect: vi.fn(),
    ...overrides,
  }
}

/** A scroll event the handler cannot tell from a real one. */
function scrollerAt(scrollTop: number) {
  return {
    currentTarget: { scrollTop, clientHeight: PHONE_PANE_PX, scrollHeight: 2000 },
  } as unknown as React.UIEvent<HTMLElement>
}

function renderLayout() {
  const opts = createOpts()
  return renderHook(() => useTranscriptLayout(opts as never))
}

describe('the hook gates the reveal on position, not on direction', () => {
  it('keeps the chrome retracted when the operator scrolls back UP mid-thread', () => {
    const { result } = renderLayout()

    // Down into the middle of the thread: the chrome retracts.
    act(() => result.current.handleTranscriptScroll(scrollerAt(900)))
    expect(result.current.mobileHeaderHidden).toBe(true)

    // Up again — the gesture that used to bring the band (and the platform
    // reveal that comes with it) straight back. It must not, this far down.
    act(() => result.current.handleTranscriptScroll(scrollerAt(820)))
    expect(result.current.mobileHeaderHidden).toBe(true)
    act(() => result.current.handleTranscriptScroll(scrollerAt(640)))
    expect(result.current.mobileHeaderHidden).toBe(true)
  })

  it('restores the chrome once the upward scroll actually reaches the top band', () => {
    const { result } = renderLayout()
    const band = chromeRevealBandPx(PHONE_PANE_PX)

    act(() => result.current.handleTranscriptScroll(scrollerAt(900)))
    expect(result.current.mobileHeaderHidden).toBe(true)

    act(() => result.current.handleTranscriptScroll(scrollerAt(band - 20)))
    expect(result.current.mobileHeaderHidden).toBe(false)
  })

  it('still collapses on the way down, so the band is not simply "always shown"', () => {
    const { result } = renderLayout()
    act(() => result.current.handleTranscriptScroll(scrollerAt(0)))
    expect(result.current.mobileHeaderHidden).toBe(false)
    act(() => result.current.handleTranscriptScroll(scrollerAt(300)))
    expect(result.current.mobileHeaderHidden).toBe(true)
  })

  it('holds the chrome down even when the pane is short enough that the band is the floor', () => {
    // The floor exists so a small pane still has a recoverable band. It must not
    // become so large that a whole short pane is the band, which would make the
    // band a no-op in the one place it is smallest — and `clientHeight` here is
    // the input the band reads, so this exercises the wiring at a second size.
    const short = 200
    const band = chromeRevealBandPx(short)
    expect(band).toBeLessThan(short)

    const scroller = (scrollTop: number) =>
      ({
        currentTarget: { scrollTop, clientHeight: short, scrollHeight: 2000 },
      }) as unknown as React.UIEvent<HTMLElement>

    const { result } = renderHook(() => useTranscriptLayout(createOpts() as never))
    act(() => result.current.handleTranscriptScroll(scroller(short + 200)))
    expect(result.current.mobileHeaderHidden).toBe(true)
    // And back UP, still outside the band.
    act(() => result.current.handleTranscriptScroll(scroller(short + 150)))
    expect(result.current.mobileHeaderHidden).toBe(true)
    // Into it.
    act(() => result.current.handleTranscriptScroll(scroller(band - 10)))
    expect(result.current.mobileHeaderHidden).toBe(false)
  })
})