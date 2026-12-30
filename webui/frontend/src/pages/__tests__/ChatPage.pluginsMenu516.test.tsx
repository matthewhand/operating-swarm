/**
 * #516 — the composer `+` menu offers Plugins, gated by the same declared
 * capability that greys the rail's Plugins entry (#511), and the panel reads
 * the **agent** scope live (no remount) while the send path sends that scope.
 *
 * The regression that defines the ticket: toggling from the composer writes
 * under the agent, and the send frame's `enabled_tools` reflects the agent's
 * set — not the conversation's.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import ChatPage from '../../pages/ChatPage'
import { ToastProvider } from '../../components/DaisyUI/Toast'
import { publishCurrentAgent } from '../../lib/currentAgent'

class MockWebSocket {
  static OPEN = 1
  static CONNECTING = 0
  static instances: MockWebSocket[] = []

  readyState = MockWebSocket.CONNECTING
  onopen: ((ev?: Event) => void) | null = null
  onmessage: ((ev?: Event) => void) | null = null
  onclose: ((ev?: Event) => void) | null = null
  sent: string[] = []
  send = vi.fn((frame: string) => {
    this.sent.push(frame)
  })
  close = vi.fn()

  constructor(_url: string) {
    MockWebSocket.instances.push(this)
  }

  open() {
    this.readyState = MockWebSocket.OPEN
    this.onopen?.(new Event('open'))
  }
}

function renderPage(ui: React.ReactElement, initialEntry = '/chat') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialEntry]}>{ui}</MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

async function openComposer() {
  await act(async () => {
    MockWebSocket.instances[0]?.open()
  })
  await screen.findByRole('textbox', { name: 'Chat message' })
  return screen.getByTestId('composer-plus-button')
}

describe('#516 — dedicated Plugins shortcut, per agent', () => {
  beforeEach(() => {
    window.localStorage.clear()
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string | URL | Request) => {
        const urlStr = String(url)
        if (urlStr.includes('/v1/cli-agents')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                clis: ['grok'],
                known: ['grok'],
                configured: ['grok'],
                discovered: ['grok'],
                installed: ['grok'],
                default_cli: 'grok',
                rail: [
                  {
                    id: 'cli_grok',
                    object: 'cli.agent',
                    name: 'grok',
                    cli: 'grok',
                    kind: 'cli',
                    installed: true,
                  },
                ],
                slash_commands: {},
                cli_compact: {},
              }),
              { status: 200 },
            ),
          )
        }
        return Promise.resolve(
          new Response(JSON.stringify({ data: [] }), { status: 200 }),
        )
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    window.localStorage.clear()
  })

  it('offers a separate plugin control and no duplicate in Add', async () => {
    renderPage(<ChatPage />)
    fireEvent.click(await openComposer())
    expect(screen.queryByRole('menu', { name: 'Chat actions' })).toBeNull()
    expect(screen.getByTestId('composer-plugins-badge')).toBeVisible()
  })

  it('keeps plugins out of the simple CLI composer', async () => {
    renderPage(<ChatPage />, '/chat?blueprint=cli_agent&mode=cli&cli=grok')
    await openComposer()
    expect(screen.queryByTestId('composer-plugins-badge')).toBeNull()
  })

  it('the panel toggles per agent: write under the agent, read from the panel', async () => {
    renderPage(<ChatPage />)
    await openComposer()
    fireEvent.click(screen.getByTestId('composer-plugins-badge'))
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Plugins' })).getByText('Add tools or skills'))
    const catalog = within(await screen.findByRole('dialog', { name: 'Plugins' }))
    fireEvent.click(catalog.getByRole('tab', { name: 'This agent' }))

    // The fixture catalog loads (async) — the panel lists connectors.
    const row = await screen.findByRole('switch', { name: /Web Search/i })
    expect(row).toHaveAttribute('aria-checked', 'false')

    fireEvent.click(row)
    expect(screen.getByRole('switch', { name: /Web Search/i })).toHaveAttribute(
      'aria-checked',
      'true',
    )

    // Persisted under the agent, not the conversation.
    const raw = window.localStorage.getItem('swarm_agent_plugin_tools')
    expect(JSON.parse(raw!)).toMatchObject({ support: ['web_search'] })
  })

  it('a different tab cannot retarget an open catalog', async () => {
    window.localStorage.setItem(
      'swarm_agent_plugin_tools',
      JSON.stringify({ support: ['web_search'] }),
    )
    renderPage(<ChatPage />)
    await openComposer()
    fireEvent.click(screen.getByTestId('composer-plugins-badge'))
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Plugins' })).getByText('Add tools or skills'))
    const catalog = within(await screen.findByRole('dialog', { name: 'Plugins' }))
    fireEvent.click(catalog.getByRole('tab', { name: 'This agent' }))

    expect(await screen.findByRole('switch', { name: /Web Search/i })).toHaveAttribute(
      'aria-checked',
      'true',
    )

    await act(async () => {
      publishCurrentAgent({ id: 'codey', kind: 'api' })
    })
    expect(screen.getByRole('switch', { name: /Web Search/i })).toHaveAttribute(
      'aria-checked',
      'true',
    )
  })

  it('the send path sends the agent’s enabled_tools — not the conversation’s', async () => {
    window.localStorage.setItem(
      'swarm_agent_plugin_tools',
      JSON.stringify({ support: ['web_search'] }),
    )
    // A stale per-chat entry for the same conversation id must be ignored:
    // the re-key is the point of the ticket.
    window.localStorage.setItem(
      'swarm_chat_plugin_tools',
      JSON.stringify({ 'conv-support-805': ['web_fetch'] }),
    )
    window.localStorage.setItem('swarm_agent_chat:support', 'conv-support-805')

    renderPage(<ChatPage />)
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const composer = await screen.findByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: 'use search' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    const frame = JSON.parse(MockWebSocket.instances[0]!.send.mock.calls.map((c) => String(c[0])).find((s) => !s.includes('"kind":"subscribe"')) as string as string)
    expect(frame.params.enabled_tools).toEqual(['web_search'])
  })
})
