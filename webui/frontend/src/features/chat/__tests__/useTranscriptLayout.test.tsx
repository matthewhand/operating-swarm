import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, renderHook } from '@testing-library/react'
import { useTranscriptLayout } from '../useTranscriptLayout'
import { QueuedSendPane } from '../../../components/QueuedSendPane'
import { DOCK_CLEARANCE_VAR } from '../../../lib/composerInset'

function createDefaultOpts(overrides: Record<string, unknown> = {}) {
  const scrollBox = document.createElement('div')
  Object.defineProperty(scrollBox, 'clientHeight', { value: 600, configurable: true })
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

describe('useTranscriptLayout mobile scroll-to-hide header', () => {
  it('hides header on scroll down and restores it on scroll up or near top', () => {
    const opts = createDefaultOpts()
    const { result } = renderHook(() => useTranscriptLayout(opts as any))

    expect(result.current.mobileHeaderHidden).toBe(false)

    // Simulate scrolling down by 50px
    const fakeTarget = {
      scrollTop: 50,
      clientHeight: 600,
      scrollHeight: 2000,
    } as unknown as HTMLElement

    act(() => {
      result.current.handleTranscriptScroll({ currentTarget: fakeTarget } as any)
    })
    expect(result.current.mobileHeaderHidden).toBe(true)

    // Simulate scrolling down further
    const fakeTarget2 = {
      scrollTop: 100,
      clientHeight: 600,
      scrollHeight: 2000,
    } as unknown as HTMLElement

    act(() => {
      result.current.handleTranscriptScroll({ currentTarget: fakeTarget2 } as any)
    })
    expect(result.current.mobileHeaderHidden).toBe(true)

    // Simulate scrolling up by 30px (from 100 to 70)
    const fakeTarget3 = {
      scrollTop: 70,
      clientHeight: 600,
      scrollHeight: 2000,
    } as unknown as HTMLElement

    act(() => {
      result.current.handleTranscriptScroll({ currentTarget: fakeTarget3 } as any)
    })
    expect(result.current.mobileHeaderHidden).toBe(false)

    // Simulate scrolling down again
    const fakeTarget4 = {
      scrollTop: 120,
      clientHeight: 600,
      scrollHeight: 2000,
    } as unknown as HTMLElement

    act(() => {
      result.current.handleTranscriptScroll({ currentTarget: fakeTarget4 } as any)
    })
    expect(result.current.mobileHeaderHidden).toBe(true)

    // Simulate scrolling all the way back to top (scrollTop <= 24)
    const fakeTargetTop = {
      scrollTop: 10,
      clientHeight: 600,
      scrollHeight: 2000,
    } as unknown as HTMLElement

    act(() => {
      result.current.handleTranscriptScroll({ currentTarget: fakeTargetTop } as any)
    })
    expect(result.current.mobileHeaderHidden).toBe(false)
  })
})

/**
 * The dock's band is published for the toast column to sit above.
 *
 * Without this the stylesheet's `bottom: calc(var(--os-chat-dock-clearance, 0px)
 * …)` resolves to its `0px` fallback on every page, the toast sits at the old 1rem
 * gutter, and the send button is covered — with the whole suite green, because a
 * stylesheet variable that nobody writes is indistinguishable from one that is
 * written correctly. This is the assertion that the variable has a writer.
 */
describe('useTranscriptLayout publishes the dock band for the toast column', () => {
  afterEach(() => {
    document.documentElement.style.removeProperty(DOCK_CLEARANCE_VAR)
    vi.restoreAllMocks()
  })

  /** A dock whose top edge sits `top` px down in a 900px viewport. */
  const dockAt = (top: number) => {
    const el = document.createElement('div')
    el.getBoundingClientRect = () =>
      ({
        x: 0,
        y: top,
        top,
        bottom: top + 89,
        left: 0,
        right: 1440,
        width: 1440,
        height: 89,
        toJSON: () => ({}),
      }) as DOMRect
    return el
  }

  const published = () => document.documentElement.style.getPropertyValue(DOCK_CLEARANCE_VAR)

  it('writes the dock top edge against the viewport bottom on mount', () => {
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(900)
    renderHook(() => useTranscriptLayout(createDefaultOpts({ bottomDockRef: { current: dockAt(823) } }) as any))
    expect(
      published(),
      `nothing published ${DOCK_CLEARANCE_VAR}, so the desktop toast is anchored to a constant and lands on the composer`,
    ).toBe('77px')
  })

  it('publishes nothing to be read when no dock is mounted', () => {
    // Not `0px`. With no composer there is no band to clear, and the stylesheet's
    // fallback already says so; publishing a zero would be indistinguishable from a
    // dock that genuinely measures nothing.
    renderHook(() => useTranscriptLayout(createDefaultOpts() as any))
    expect(published()).toBe('0px')
  })

  it('removes the property when the chat page unmounts', () => {
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(900)
    const { unmount } = renderHook(() =>
      useTranscriptLayout(createDefaultOpts({ bottomDockRef: { current: dockAt(823) } }) as any),
    )
    expect(published()).toBe('77px')
    unmount()
    // A root-level inline property outlives the page that wrote it. Leaving it would
    // hand the next route a stale band for a composer it does not have.
    expect(published()).toBe('')
  })
})

describe('disconnect notice ownership', () => {
  it('dismisses the duplicate disconnect toast during explicitly required sign-in', () => {
    const opts = createDefaultOpts({ status: 'failed', signInRequired: true })
    renderHook(() => useTranscriptLayout(opts as Parameters<typeof useTranscriptLayout>[0]))
    expect(opts.dismissByKind).toHaveBeenCalledTimes(1)
    expect(opts.addToast).not.toHaveBeenCalled()
  })

  it.each([['failed','Chat websocket unreachable'],['closed','Chat disconnected']])(
    'retains the generic %s diagnostic and reconnect action without sign-out evidence',
    (status,title) => {
      const opts = createDefaultOpts({ status })
      renderHook(() => useTranscriptLayout(opts as Parameters<typeof useTranscriptLayout>[0]))
      expect(opts.addToast).toHaveBeenCalledWith(expect.objectContaining({ title, type: 'error' }))
      expect(opts.dismissByKind).not.toHaveBeenCalled()
    },
  )
})

describe('reconnect focus', () => {
  it.each(['textbox', 'Cancel'])('preserves focus on the queued editor %s until it closes', (control) => {
    const bottomDockRef = createRef<HTMLDivElement>()
    const composerRef = createRef<HTMLTextAreaElement>()
    const view = render(
      <div ref={bottomDockRef}>
        <QueuedSendPane
          rows={[{ id: 'row', text: 'Queued note', createdAt: 1 }]}
          onChangeText={vi.fn()} onDelete={vi.fn()} onHoldIdsChange={vi.fn()}
        />
        <textarea ref={composerRef} aria-label="Composer" />
      </div>,
    )
    const opts = {
      ...createDefaultOpts(),
      connectAttempt: 1,
      bottomDockRef,
      composerRef,
    }
    const { rerender } = renderHook(
      ({ open }) => useTranscriptLayout({ ...opts, status: open ? 'open' : 'closed' }),
      { initialProps: { open: false } },
    )

    fireEvent.click(view.getByRole('button', { name: 'Edit queued message: Queued note' }))
    const cancel = view.getByRole('button', { name: 'Cancel' })
    const focused = control === 'Cancel' ? cancel : view.getByLabelText('Edit queued message')
    focused.focus()
    rerender({ open: true })
    expect(focused).toHaveFocus()

    rerender({ open: false })
    fireEvent.click(cancel)
    expect(view.getByRole('button', { name: 'Edit queued message: Queued note' })).toHaveFocus()
    rerender({ open: true })
    expect(composerRef.current).toHaveFocus()
  })
})
