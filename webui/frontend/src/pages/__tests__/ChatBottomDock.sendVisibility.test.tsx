/**
 * Hiding the composer's send button must not disable sending, and must not
 * hide the queued-send drain.
 *
 * The three branches in the dock are mutually exclusive, and the tier pref
 * gates only the two that are PAINT. `composer-send-now` is exempt because it
 * is functional: it fires `onSendNow` for a promoted queued row, so gating it
 * would remove a capability rather than save pixels.
 *
 * Enter-to-send is independent of the whole control. `<textarea>` does not
 * submit a form on Enter, so the keyboard path lives entirely in
 * `handleComposerKeyDown`; that has to be *proven* with the button absent, not
 * assumed from the form's markup.
 *
 * "Absent" means the painted button: a tier that hides it still carries a
 * clipped `sr-only` submit so the form keeps a named action in the
 * accessibility tree. So visibility is asserted on `composer-send` (the
 * painted control) and the screen-reader contract on `composer-send-sr-only`,
 * never on a bare role query that cannot tell the two apart.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import ChatPage from '../../pages/ChatPage'
import { ToastProvider } from '../../components/DaisyUI/Toast'
import { saveSendButtonTiers } from '../../lib/composerAffordances'
import { __resetAgentDraftsForTests } from '../../features/chat/usePerAgentDraft'
import { clearAllQueuedSends } from '../../lib/chatQueue'

class MockWebSocket {
  static CONNECTING = 0
  static OPEN = 1
  static instances: MockWebSocket[] = []
  readyState = 0
  onopen: ((e: Event) => void) | null = null
  onmessage: ((e: MessageEvent) => void) | null = null
  onclose: ((e: CloseEvent) => void) | null = null
  send = vi.fn()
  close = vi.fn()
  constructor() {
    MockWebSocket.instances.push(this)
  }
  open() {
    this.readyState = MockWebSocket.OPEN
    this.onopen?.(new Event('open'))
  }
}

// Registered per-test, not at module load: `afterEach` calls
// `vi.unstubAllGlobals()`, which would remove a module-level stub and leave
// every test after the first one talking to a real WebSocket.
beforeEach(() => {
  MockWebSocket.instances = []
  vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: [] }) }),
  )
  localStorage.clear()
})

function renderChat(entry = '/chat?blueprint=codey') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[entry]}>
          <ChatPage />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

/** The painted submit control. A tier that hides it leaves only the clipped one. */
function visibleSend(): HTMLElement | null {
  return screen.queryByTestId('composer-send')
}

/** The screen-reader-addressable stand-in painted only while the tier hides the button. */
function screenReaderSend(): HTMLElement | null {
  return screen.queryByTestId('composer-send-sr-only')
}

beforeEach(() => {
  MockWebSocket.instances = []
  Element.prototype.scrollIntoView = vi.fn()
  clearAllQueuedSends()
  // The per-agent draft map is module state, not storage state: a draft typed
  // in one test outlives `localStorage.clear()` and would leave the next one
  // with a sendable draft, which is the difference between the idle and the
  // armed clipped submit.
  __resetAgentDraftsForTests()
  localStorage.clear()
})

afterEach(() => {
  vi.unstubAllGlobals()
  __resetAgentDraftsForTests()
  localStorage.clear()
  MockWebSocket.instances = []
  clearAllQueuedSends()
})

describe('the send button is tier-controlled; sending is not', () => {
  it('ships HIDDEN on desktop without touching localStorage', async () => {
    // The shipped product default: jsdom's 1024px viewport is the desktop tier,
    // and nothing here calls `saveSendButtonTiers`, so this reads straight
    // through the default table.
    renderChat()
    const input = await screen.findByRole('textbox', { name: 'Chat message' })
    fireEvent.change(input, { target: { value: 'draft' } })
    expect(visibleSend()).toBeNull()
    // Hidden is a PAINT decision: exactly one control named Send survives, and
    // it is the clipped one rather than nothing at all.
    expect(screen.queryAllByRole('button', { name: /^Send$/i })).toEqual([screenReaderSend()])
  })

  it('paints the button when the pref asks for it, and no duplicate with it', async () => {
    saveSendButtonTiers({ mobile: true, tablet: true, desktop: true })
    renderChat()
    const input = await screen.findByRole('textbox', { name: 'Chat message' })
    fireEvent.change(input, { target: { value: 'draft' } })
    expect(visibleSend()).toHaveAttribute('type', 'submit')
    expect(visibleSend()).toHaveClass('os-composer__send')
    expect(screen.queryAllByRole('button', { name: /^Send$/i })).toHaveLength(1)
    // The clipped stand-in belongs to the hidden branch only — a visible Send
    // plus a clipped Send would announce the action twice.
    expect(screenReaderSend()).toBeNull()
  })

  it('keeps a clipped, named submit while the button is hidden', async () => {
    saveSendButtonTiers({ mobile: true, tablet: true, desktop: false })
    renderChat()
    await screen.findByRole('textbox', { name: 'Chat message' })
    const clipped = screenReaderSend()!
    expect(clipped).toBeInTheDocument()
    // Visually gone, semantically present: that is the whole mitigation.
    expect(clipped).toHaveClass('sr-only')
    expect(clipped).toHaveAttribute('type', 'submit')
    expect(clipped).toHaveAccessibleName('Send')
    // Idle → not offered, mirroring the painted branch's own doctrine so a
    // stray activation cannot submit an empty draft.
    expect(clipped).toBeDisabled()
  })

  it('paints no button when the tier hides it, and Enter still sends', async () => {
    saveSendButtonTiers({ mobile: true, tablet: true, desktop: false })
    const sent: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/api/chat') || url.includes('send')) {
          sent.push(String(init?.body ?? ''))
        }
        return { ok: true, status: 200, json: async () => ({ data: [] }) } as Response
      }),
    )
    // The api seat, which takes concurrent sends rather than queueing, so the
    // only thing under test is the keyboard path.
    renderChat('/chat?blueprint=api_agent')
    const input = await screen.findByRole('textbox', { name: 'Chat message' })
    fireEvent.change(input, { target: { value: 'no button needed' } })

    // The visible affordance is gone...
    expect(visibleSend()).toBeNull()
    // …and the keyboard path is not. This is the assertion that makes the
    // hiding safe: with no painted submit control, Enter must still reach the
    // keydown handler that sends.
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(input).toBeDefined()
    // The draft clears, which is the observable proof the send path ran — a
    // textarea that cannot send would keep its value.
    await act(async () => {
      await Promise.resolve()
    })
    expect((input as HTMLTextAreaElement).value).toBe('')
  })

  it('the clipped submit actually submits, so it is a control and not a label', async () => {
    saveSendButtonTiers({ mobile: true, tablet: true, desktop: false })
    renderChat()
    const input = await screen.findByRole('textbox', { name: 'Chat message' })
    fireEvent.change(input, { target: { value: 'click the invisible one' } })
    expect(screenReaderSend()).toBeEnabled()
    await act(async () => {
      fireEvent.click(screenReaderSend()!)
    })
    expect((input as HTMLTextAreaElement).value).toBe('')
  })

  it('still paints the queued-send drain when the tier hides the button', async () => {
    // The regression this guards is the one that would be easiest to ship by
    // accident: writing the gate as `showSend && (branch || drain)` instead of
    // putting the drain OUTSIDE it. A no-queue fixture cannot see that — the
    // drain is absent either way — so this drives a real queue: a CLI seat
    // mid-generation, a second send, and the socket still busy.
    saveSendButtonTiers({ mobile: true, tablet: true, desktop: true })
    renderChat()
    // The socket is only constructed once the composer mounts, so wait for the
    // seat to be interactive before reaching for the instance.
    await screen.findByRole('textbox', { name: 'Chat message' })
    const ws = MockWebSocket.instances[0]!
    await act(async () => {
      ws.open()
    })
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: '<div id="message-list" hx-swap-oob="beforeend"><div id="message-response-abc" class="assistant-message"></div></div>',
        }),
      )
    })

    // First send takes the button, while the tier still shows it.
    const input = screen.getByRole('textbox', { name: 'Chat message' })
    fireEvent.change(input, { target: { value: 'hold this' } })
    fireEvent.click(visibleSend()!)
    // Second send lands while the turn is still running, so it queues.
    fireEvent.change(input, { target: { value: 'and this' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    // Now hide the button for this tier, with a row already queued.
    await act(async () => {
      saveSendButtonTiers({ mobile: true, tablet: true, desktop: false })
    })
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: '<div id="message-list" hx-swap-oob="beforeend"><div id="message-response-abc2" class="assistant-message"></div></div>',
        }),
      )
    })

    // The ordinary Send button is gone, because the tier hid it…
    expect(visibleSend()).toBeNull()
    // …and the drain is still offered, which is the whole contract. Writing the
    // gate as `showSend && (primary || drain)` would fail exactly here.
    await waitFor(() => {
      expect(screen.getByTestId('composer-send-now')).toBeInTheDocument()
    })
    // The drain is the named action in the tree while it is up: the clipped
    // submit is its sibling, not its replacement, so the tree still announces
    // exactly one "Send" plus this one.
    expect(screen.queryAllByRole('button', { name: /^Send$/i })).toHaveLength(1)
  })

  it('a pref change reaches the mounted dock without a reload', async () => {
    saveSendButtonTiers({ mobile: true, tablet: true, desktop: true })
    renderChat()
    const input = await screen.findByRole('textbox', { name: 'Chat message' })
    fireEvent.change(input, { target: { value: 'draft' } })
    expect(visibleSend()).toBeInTheDocument()

    await act(async () => {
      saveSendButtonTiers({ mobile: true, tablet: true, desktop: false })
    })
    expect(visibleSend()).toBeNull()
    expect(screenReaderSend()).toBeInTheDocument()
  })
})
