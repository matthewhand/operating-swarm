import { fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../../App'
import { revealNavbarTools } from '../../lib/__tests__/helpers/navbarTools'

/**
 * REQ-72 / #364 / PR #322 / PR #320 — shipped Grok chrome already mounts
 * Settings, Search, and Plugins as overlays. Chat stays on `/` + `/chat`
 * (ChatPage is a sibling of the overlays, not unmounted). Distinct from
 * in-flight #383 (more manage/settings overlay work) and from #344.
 */

class MockWebSocket {
  static OPEN = 1
  static CONNECTING = 0
  static instances: MockWebSocket[] = []

  readyState = MockWebSocket.CONNECTING
  onopen: ((ev?: Event) => void) | null = null
  onmessage: ((ev?: Event) => void) | null = null
  onclose: ((ev?: Event) => void) | null = null
  send = vi.fn()
  close = vi.fn()

  constructor(_url: string) {
    MockWebSocket.instances.push(this)
  }

  open() {
    this.readyState = MockWebSocket.OPEN
    this.onopen?.(new Event('open'))
  }
}

async function renderAppAt(path: string) {
  window.history.pushState({}, '', path)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  )
  // The chat surface is a lazy chunk now; wait for the first painted frame
  // instead of racing the dynamic import. The composer is the marker that
  // belongs to that frame — waiting on the rail's settings gear would resolve
  // the instant the (eagerly mounted) rail paints, which is before chat does.
  await screen.findByRole('textbox', { name: 'Chat message' })
  return view
}

describe('overlays keep chat mounted (REQ-72 / #364 / #322 / #320)', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    localStorage.clear()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => ({
        ok: true,
        status: 200,
        json: async () => String(input).includes('/activity/?capability=1')
          ? { supported: true, computer_supported: true } : ({ object: 'list', data: [] }),
      } as Response)),
    )
    window.history.pushState({}, '', '/chat')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('keeps the composer mounted when the settings sheet opens over chat', async () => {
    await renderAppAt('/chat')
    const composer = screen.getByRole('textbox', { name: 'Chat message' })
    expect(composer).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Open settings' }))
    const sheet = await screen.findByRole('dialog', { name: 'Settings', hidden: true })
    expect(sheet.className).not.toMatch(/modal-(start|end)/)
    expect(sheet).toHaveClass('modal-open')

    expect(screen.getByRole('textbox', { name: 'Chat message' })).toBe(composer)
    expect(window.location.pathname).toBe('/chat')
    expect(screen.queryByRole('navigation', { name: 'Primary' })).not.toBeInTheDocument()
  })

  it('keeps the composer and rail mounted when Search opens as an overlay', async () => {
    await renderAppAt('/chat')
    const composer = screen.getByRole('textbox', { name: 'Chat message' })
    const rail = screen.getByRole('navigation', { name: 'Agent list' })

    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    expect(await screen.findByRole('dialog', { name: 'Search' })).toBeInTheDocument()

    expect(screen.getByRole('textbox', { name: 'Chat message' })).toBe(composer)
    expect(screen.getByRole('navigation', { name: 'Agent list' })).toBe(rail)
    expect(window.location.pathname).toBe('/chat')
  })

  it('keeps chat mounted when the computer control pane opens (REQ-80 / #432)', async () => {
    await renderAppAt('/chat')
    const composer = screen.getByRole('textbox', { name: 'Chat message' })

    revealNavbarTools()
    fireEvent.click(screen.getByRole('button', {name:'Expand agent panel'}))
    fireEvent.click(screen.getByText('Advanced', { selector: 'summary' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Computer control' }))
    const pane = await screen.findByRole('dialog', { name: 'Computer control', hidden: true })
    expect(pane).toHaveClass('modal-end')
    expect(await within(pane).findByTestId('desktop-pool-screen-pane')).toBeInTheDocument()

    expect(screen.getByRole('textbox', { name: 'Chat message' })).toBe(composer)
    expect(window.location.pathname).toBe('/chat')
  })

  it('keeps chat mounted when the Plugins overlay opens (PR #322)', async () => {
    await renderAppAt('/chat')
    const composer = screen.getByRole('textbox', { name: 'Chat message' })

    fireEvent.click(screen.getByTestId('composer-plugins-badge'))
    const summary = await screen.findByRole('dialog', { name: 'Plugins' })
    expect(screen.getAllByRole('dialog', { name: 'Plugins' })).toHaveLength(1)
    expect(screen.getByRole('textbox', { name: 'Chat message' })).toBe(composer)
    fireEvent.click(within(summary).getByRole('button', { name: 'Add tools or skills' }))
    const plugins = await screen.findByRole('dialog', { name: 'Plugins' })
    expect(plugins).toBe(summary)
    expect(plugins).toHaveClass('os-search-palette')
    expect(within(plugins).getByRole('tab', { name: 'Add tools' })).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(within(plugins).getByRole('tab', { name: 'This agent' }))
    expect(within(plugins).getByRole('combobox', { name: 'Filter tools' })).toBeInTheDocument()

    expect(screen.getByRole('textbox', { name: 'Chat message' })).toBe(composer)
    expect(window.location.pathname).toBe('/chat')
  })
})
