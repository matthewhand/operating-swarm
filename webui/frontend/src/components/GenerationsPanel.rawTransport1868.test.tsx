/**
 * #1868 — the Raw-context panel retrieves through the shared transport kernel.
 *
 * These tests assert observable behaviour only: what the panel shows, and what
 * it dispatches on `window`. They deliberately do NOT assert that the source
 * no longer contains the string `fetch(` — that is a source-shape pin that
 * breaks on unrelated edits and proves nothing about the runtime.
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { GenerationsPanel, type PanelToolCall } from './GenerationsPanel'
import { AUTH_ERROR_EVENT } from '../lib/api'

const CONTEXTS = [
  { id: 'conv-1', label: 'Current context' },
  { id: 'conv-0', label: 'Earlier context' },
]

const OK_PAYLOAD = {
  conversation_id: 'conv-1',
  context: [
    { role: 'system', content: '[Conversation summary]\nEarlier chat.' },
    { role: 'user', content: 'latest question' },
  ],
  summaries_included: [1],
  summaries_excluded: [],
  cull_offset: 0,
  raw_turn_count: 2,
}

function tool(overrides: Partial<PanelToolCall> = {}): PanelToolCall {
  return { id: 't1', name: 'read_file', status: 'done', ...overrides }
}

function renderPanel(props: Partial<Parameters<typeof GenerationsPanel>[0]> = {}) {
  return render(
    panel(props),
  )
}

function panel(props: Partial<Parameters<typeof GenerationsPanel>[0]>) {
  return (
    <GenerationsPanel
      open={true}
      onClose={vi.fn()}
      agentId="codey"
      agentName="Codey"
      contexts={CONTEXTS}
      activeContextId="conv-1"
      onSwitchContext={vi.fn()}
      toolCalls={[tool()]}
      {...props}
    />
  )
}

function jsonResponse(status: number, body: unknown = null, headers: Record<string, string> = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => body,
  } as Response
}

describe('GenerationsPanel raw context uses the transport kernel (#1868)', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse(200, OK_PAYLOAD)),
    )
    localStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('sends the bearer token when the deployment authenticates with one', async () => {
    // A bearer deployment stores its token in localStorage. A bare fetch()
    // sends no Authorization header at all, so this diagnostics surface is the
    // one that cannot authenticate — and it 401s for a reason unrelated to
    // whatever it is being used to diagnose.
    localStorage.setItem('swarm_api_token', 'test-token-abc')
    renderPanel()
    await waitFor(() => expect(screen.getByTestId('generations-raw-view')).toBeTruthy())

    const [, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]
    const headers = (init?.headers ?? {}) as Record<string, string>
    expect(headers.Authorization).toBe('Bearer test-token-abc')
  })

  it('classifies a source header so the request is attributable for rate accounting', async () => {
    renderPanel()
    await waitFor(() => expect(screen.getByTestId('generations-raw-view')).toBeTruthy())

    const [, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]
    const headers = (init?.headers ?? {}) as Record<string, string>
    // An unclassifiable caller lands in the unattributed/default bucket and
    // cannot be given a scoped budget, which is the point of the read/write split.
    // The value is inferred from the call stack, so assert it is present and
    // attributable rather than pinning an inferred function name.
    expect(headers['X-Swarm-Client-Source']).toBeTruthy()
  })

  it('a 429 surfaces as retry-after guidance, not the literal string HTTP 429', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse(429, { detail: 'slow down' }, { 'Retry-After': '12' }),
      ),
    )
    renderPanel()
    const err = await screen.findByTestId('generations-raw-error')
    expect(err).toHaveTextContent(/too many requests/i)
    expect(err).toHaveTextContent('12s')
    expect(err).not.toHaveTextContent('HTTP 429')
  })

  it('a 401 dispatches AUTH_ERROR_EVENT so the global sign-in path can fire', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse(401, { detail: 'session expired' })),
    )
    const seen: unknown[] = []
    const listener = (e: Event) => seen.push((e as CustomEvent).detail)
    window.addEventListener(AUTH_ERROR_EVENT, listener)
    try {
      renderPanel()
      await screen.findByTestId('generations-raw-sign-in')
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.queryByRole('link', { name: 'Sign in' })).toBeNull()
    } finally {
      window.removeEventListener(AUTH_ERROR_EVENT, listener)
    }
    // Asserting the dispatched event, not the string in the DOM: a panel that
    // prints "unauthorized" but never tells the app the session died leaves the
    // user staring at the one surface that cannot diagnose.
    expect(seen.length).toBeGreaterThan(0)
    expect(seen[0]).toMatchObject({ status: 401 })
  })

  it('a 403 also dispatches AUTH_ERROR_EVENT', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse(403, { detail: 'forbidden' })),
    )
    const seen: unknown[] = []
    const listener = (e: Event) => seen.push(e)
    window.addEventListener(AUTH_ERROR_EVENT, listener)
    try {
      renderPanel()
      await screen.findByTestId('generations-raw-error')
    } finally {
      window.removeEventListener(AUTH_ERROR_EVENT, listener)
    }
    expect(seen.length).toBeGreaterThan(0)
  })

  it('a 500 stays an honest error rather than fabricating context', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(500, {})))
    renderPanel()
    const err = await screen.findByTestId('generations-raw-error')
    expect(err).toHaveTextContent(/500/)
    expect(screen.queryByTestId('generations-raw-view')).toBeNull()
  })

  it('known signed-out state skips private raw-context reads', () => {
    renderPanel({ signInRequired: true })
    expect(screen.getByTestId('generations-raw-sign-in')).toBeVisible()
    expect(screen.getByTestId('generations-raw-copy')).toBeDisabled()
    expect(screen.queryByTestId('generations-raw-error')).toBeNull()
    expect(screen.queryByTestId('generations-raw-view')).toBeNull()
    expect(screen.queryByTestId('generations-raw-meta')).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('conceals previously loaded raw content as soon as sign-in is required', async () => {
    const view = renderPanel()
    await screen.findByTestId('generations-raw-view')
    view.rerender(panel({ signInRequired: true }))
    expect(screen.queryByTestId('generations-raw-view')).toBeNull()
    expect(screen.queryByTestId('generations-raw-meta')).toBeNull()
    expect(screen.getByTestId('generations-raw-copy')).toBeDisabled()
    expect(fetch).toHaveBeenCalledTimes(1)
    view.rerender(panel({ signInRequired: false }))
    await screen.findByTestId('generations-raw-view')
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('still issues exactly one request per open — no new polling', async () => {
    renderPanel()
    await waitFor(() => expect(screen.getByTestId('generations-raw-view')).toBeTruthy())
    // #1868 criterion 5: the effect stays on-demand and keyed the same way.
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('the outside-click close handler still fires (adjacent to the changed effect)', () => {
    const onClose = vi.fn()
    renderPanel({ onClose })
    fireEvent.pointerDown(document.body)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('expand-all / collapse-all / per-call toggle still work', () => {
    renderPanel({ toolCalls: [tool(), tool({ id: 't2', name: 'web_search' })] })
    expect(screen.queryByTestId('generations-tool-body-t1')).toBeNull()

    fireEvent.click(screen.getByTestId('generations-expand-all'))
    expect(screen.getByTestId('generations-tool-body-t1')).toBeTruthy()
    expect(screen.getByTestId('generations-tool-body-t2')).toBeTruthy()

    fireEvent.click(screen.getByTestId('generations-collapse-all'))
    expect(screen.queryByTestId('generations-tool-body-t1')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /read_file/i }))
    expect(screen.getByTestId('generations-tool-body-t1')).toBeTruthy()
  })

  it('the raw view still renders the backend payload verbatim', async () => {
    renderPanel()
    await waitFor(() => expect(screen.getByTestId('generations-raw-view')).toBeTruthy())
    const raw = screen.getByTestId('generations-raw-view')
    expect(raw.textContent).toContain('[Conversation summary]')
    expect(raw.textContent).toContain('latest question')
    expect(screen.getByTestId('generations-raw-meta')).toHaveTextContent('2 raw turns')
  })

  it('copy still copies the rendered raw text', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })
    renderPanel()
    await waitFor(() => expect(screen.getByTestId('generations-raw-view')).toBeTruthy())
    fireEvent.click(screen.getByTestId('generations-raw-copy'))
    await waitFor(() => expect(writeText).toHaveBeenCalled())
    expect(writeText.mock.calls[0][0]).toContain('latest question')
  })
})