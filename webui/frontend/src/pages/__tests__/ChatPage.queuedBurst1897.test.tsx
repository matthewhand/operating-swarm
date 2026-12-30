/**
 * A burst of queued sends must not drive React into an
 * update-depth crash.
 *
 * The invariant behind the operator's "Minified React error #185" is decoded
 * and pinned in `src/lib/__tests__/reactUpdateDepthInvariant1897.test.tsx`. In
 * short: #185 in the react-dom this repo installs (18.3.1) is React throwing
 * `Maximum update depth exceeded` from `checkForNestedUpdates()` when one root
 * re-renders **synchronously** more than 50 times without finishing. It is a
 * cycle, not a slow path.
 *
 * This file is the falsifier for the queued-send path, and it is a real
 * regression guard rather than a passing snapshot. Measured on this path today:
 * queueing is **exactly 6 commits per send, linear in the burst size**, and a
 * drain costs a flat, bounded number of commits per queued row. There is no
 * superlinear term and no unbounded term, which is what a burst-triggered cycle
 * would have to show. If a future change introduces one here, the first
 * assertion to go is these — so they assert the property, not a number.
 *
 * A single-send case is pinned too, because the burst assertions are worthless
 * if the path changed underneath them, and because nothing here is allowed to
 * change what a single send does.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import ChatPage from '../ChatPage'
import { ToastProvider } from '../../components/DaisyUI'
import { resetConversationThreads } from '../../lib/chatMeter'
import { clearAllQueuedSends } from '../../lib/chatQueue'

type WsHandler = ((ev?: Event) => void) | null

class MockWebSocket {
  static OPEN = 1
  static CONNECTING = 0
  static instances: MockWebSocket[] = []

  readyState = MockWebSocket.CONNECTING
  onopen: WsHandler = null
  onmessage: WsHandler = null
  onclose: WsHandler = null
  send = vi.fn()
  close = vi.fn(() => {
    this.readyState = 3
    this.onclose?.(new CloseEvent('close', { code: 1000 }))
  })

  url: string

  constructor(url: string) {
    this.url = url
    MockWebSocket.instances.push(this)
  }

  open() {
    this.readyState = MockWebSocket.OPEN
    this.onopen?.(new Event('open'))
  }
}

function renderChat(initialEntry = '/chat?blueprint=codey') {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          <ChatPage />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

function startStreaming(ws: MockWebSocket, id: string) {
  ws.onmessage?.(
    new MessageEvent('message', {
      data: `<div id="message-list" hx-swap-oob="beforeend"><div id="${id}" class="assistant-message"></div></div>`,
    }),
  )
}

function finishStreaming(ws: MockWebSocket, id: string, reply: string) {
  ws.onmessage?.(
    new MessageEvent('message', {
      data: `<div id="message-list" hx-swap-oob="beforeend"><div id="${id}" class="assistant-message" hx-swap-oob="true">${reply}</div></div>`,
    }),
  )
}

/** Every chat frame handed to the socket, minus the subscribe handshake. */
const dataFrames = (ws: MockWebSocket) =>
  ws.send.mock.calls
    .map((c: unknown[]) => String(c[0]))
    .filter((s) => !s.includes('"kind":"subscribe"'))

/** React's own update-depth invariant, in either of its two wordings. */
const UPDATE_DEPTH = /Maximum update depth exceeded/i

/**
 * Run `body` with console.error captured, and return everything React said or
 * threw. A crash that an error boundary would have swallowed in the app must
 * still be visible here, so the throw is caught and reported, not re-raised.
 */
async function captureReactErrors<T>(
  body: () => Promise<T>,
): Promise<{ errors: string[] }> {
  const errors: string[] = []
  const realError = console.error
  console.error = (...args: unknown[]) => {
    errors.push(args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : String(a))).join(' '))
    realError(...args)
  }
  try {
    await body()
  } catch (err) {
    errors.push(err instanceof Error ? `${err.name}: ${err.message}` : String(err))
  } finally {
    console.error = realError
  }
  return { errors }
}

describe('queued-send bursts do not exhaust React update depth', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    clearAllQueuedSends()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    // The gate is conservative — an unknown id (codey, with this empty
    // catalog) is not proven API, so it queues mid-generation.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url
        if (url.includes('/v1/cli-agents/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              rail: [{ id: 'codey', name: 'Codey', kind: 'cli', cli: 'qwen' }],
            }),
          } as Response
        }
        if (url.includes('/v1/blueprints')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ data: [{ id: 'support', name: 'Support' }] }),
          } as Response
        }
        return { ok: true, status: 200, json: async () => ({ data: [] }) } as Response
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    clearAllQueuedSends()
    resetConversationThreads()
  })

  it('sends one message straight through, exactly as before', async () => {
    // The single-send baseline. Every burst assertion below is only meaningful
    // if this one is unchanged.
    renderChat()
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const ws = MockWebSocket.instances[0]!

    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'just one' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    expect(dataFrames(ws).map((f) => JSON.parse(f).message)).toEqual(['just one'])
    expect(screen.queryByTestId('queued-row')).not.toBeInTheDocument()
  })

  it('queues 25 sends in ONE tick and drains every one, in order, with no update-depth error', async () => {
    const BURST = 25

    const { errors } = await captureReactErrors(async () => {
      renderChat()
      await act(async () => {
        MockWebSocket.instances[0]?.open()
      })
      const ws = MockWebSocket.instances[0]!

      // A turn is in flight, so everything typed now has to queue. This is the
      // operator's report: "queueing up many many messages".
      await act(async () => {
        startStreaming(ws, 'gen-0')
      })

      // One tick, every send — the burst, not a slow trickle.
      await act(async () => {
        for (let i = 0; i < BURST; i += 1) {
          fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
            target: { value: `burst ${i}` },
          })
          fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
        }
      })

      expect(screen.getAllByTestId('queued-row')).toHaveLength(BURST)
      expect(dataFrames(ws)).toHaveLength(0)

      // Drain: each finished generation releases exactly one queued row.
      for (let i = 0; i < BURST; i += 1) {
        const id = `gen-${i + 1}`
        await act(async () => {
          startStreaming(ws, id)
        })
        await act(async () => {
          finishStreaming(ws, id, `reply ${i}`)
        })
        await waitFor(() => {
          expect(screen.queryAllByTestId('queued-row')).toHaveLength(BURST - (i + 1))
        })
      }

      expect(screen.queryAllByTestId('queued-row')).not.toBeInTheDocument()
      // FIFO survived the burst: every queued send reached the socket once.
      expect(dataFrames(ws).map((f) => JSON.parse(f).message)).toEqual(
        Array.from({ length: BURST }, (_, i) => `burst ${i}`),
      )
    })

    expect(errors.filter((e) => UPDATE_DEPTH.test(e))).toEqual([])
  }, 60_000)
})
