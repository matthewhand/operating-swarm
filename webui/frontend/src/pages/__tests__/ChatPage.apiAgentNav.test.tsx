import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, useNavigate } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToastProvider } from '../../components/DaisyUI'
import { OPEN_SETTINGS_EVENT, type OpenSettingsDetail } from '../../components/SettingsSheet'
import { resetConversationThreads } from '../../lib/chatMeter'
import ChatPage from '../ChatPage'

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
  close = vi.fn()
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

const RAIL_ROWS = [
  {
    id: 'cli_agent',
    object: 'cli.agent',
    name: 'cli_agent',
    cli: 'grok',
    kind: 'cli',
    description: 'Host CLI',
    installed: true,
  },
  {
    id: 'api_agent',
    object: 'cli.agent',
    name: 'api_agent',
    cli: '',
    kind: 'api',
    description: 'LiteLLM',
    installed: true,
  },
]

const PROFILES = {
  object: 'llm_profiles',
  profiles: [
    { id: 'orchestration', connection_id:'orchestration', enabled:true, base_url:'https://test.invalid', model:'orchestration', model_type:'chat', object: 'llm_profile', source: 'test', owned_by: 'test', name: 'Orchestration' },
    { id: 'orchestration-mini', connection_id:'orchestration-mini', enabled:true, base_url:'https://test.invalid', model:'orchestration-mini', model_type:'chat', object: 'llm_profile', source: 'test', owned_by: 'test', name: 'orchestration-mini' },
    { id: 'auxiliary', connection_id:'auxiliary', enabled:true, base_url:'https://test.invalid', model:'auxiliary', model_type:'chat', object: 'llm_profile', source: 'test', owned_by: 'test', name: 'Auxiliary' },
  ],
  default_llm_profile: 'orchestration',
  default_is_auto: false,
  override_per_task: false,
  task_llm_profiles: {},
  auto_picks: {},
  aliases_used: [],
  warnings: [],
  routes: {},
  task_classes: ['orchestration', 'auxiliary', 'delegation'],
}

function stubChat() {
  MockWebSocket.instances = []
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo) => {
      const url = String(input)
      if (url.includes('/v1/llm-profiles')) {
        return { ok: true, status: 200, json: async () => PROFILES } as Response
      }
      if (url.includes('/v1/cli-agents/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            clis: ['grok'],
            known: ['grok'],
            configured: ['grok'],
            discovered: ['grok'],
            installed: ['grok'],
            suggestions: {},
            default_cli: 'grok',
            native_consensus: {},
            catalog: {},
            list_models: {},
            rail: RAIL_ROWS,
          }),
        } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: 'api_agent', name: 'API agent', description: 'LiteLLM' }],
          messages: [],
        }),
      } as Response
    }),
  )
}

function ProviderSwitchFixture() {
  const navigate = useNavigate()
  return <>
    <button onClick={() => navigate('/chat?blueprint=api_agent')}>Use API seat</button>
    <button onClick={() => navigate('/chat?blueprint=cli_agent&cli=grok')}>Use CLI seat</button>
  </>
}

function renderChat(initialEntry: string, switcher = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          {switcher && <ProviderSwitchFixture />}
          <ChatPage />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

describe('ChatPage api_agent navbar routing (#108)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    window.localStorage.clear()
    resetConversationThreads()
  })

  it('api_agent seat shows the API picker, not the CLI picker', { timeout: 10000 }, async () => {
    stubChat()
    renderChat('/chat?blueprint=api_agent')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    expect(await screen.findByRole('option',{name:'orchestration-mini'})).toBeInTheDocument()
    expect(screen.queryAllByLabelText('CLI')).toHaveLength(0)
    expect(screen.queryByTestId('os-cli-session-switcher')).toBeNull()
  })

  it('switches composer scope when leaving and returning to the API provider', async () => {
    stubChat()
    renderChat('/chat?blueprint=api_agent', true)
    await act(async () => { MockWebSocket.instances[0]?.open() })
    const input = await screen.findByRole('textbox', { name: 'Chat message' })
    await screen.findByRole('option', { name: 'orchestration-mini' })
    fireEvent.change(input, { target: { value: 'API-owned draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Use CLI seat' }))
    await waitFor(() => expect(document.querySelector('.os-composer--api')).toBeNull())
    expect(screen.getByRole('textbox', { name: 'Chat message' })).toHaveValue('')
    expect(screen.queryByRole('option', { name: 'orchestration-mini' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Memories: insert/ })).not.toBeInTheDocument()
    expect(screen.queryByTestId('background-work-toggle')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Use API seat' }))
    expect(await screen.findByDisplayValue('API-owned draft')).toBeVisible()
    expect(document.querySelector('.os-composer--api')).toBeTruthy()
    expect(await screen.findByRole('option', { name: 'orchestration-mini' })).toBeInTheDocument()
  })

  it('leftover ?cli= does not force the CLI picker on an api_agent seat', { timeout: 10000 }, async () => {
    stubChat()
    renderChat('/chat?blueprint=api_agent&cli=grok')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    await screen.findByRole('option',{name:'orchestration-mini'})
    expect(screen.queryAllByLabelText('CLI')).toHaveLength(0)
    expect(screen.queryByTestId('os-cli-session-switcher')).toBeNull()
  })

  it('does not offer API profiles on a CLI without a probe', async () => {
    stubChat()
    renderChat('/chat?blueprint=cli_agent&mode=cli&cli=grok')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    await screen.findByTestId('os-cli-session-switcher')
    expect(screen.queryByRole('option',{name:'orchestration-mini'})).toBeNull()
  })

  it('API model chooser contains no management or session rows', async () => {
    stubChat()
    renderChat('/chat?blueprint=api_agent')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const select = await screen.findByRole('combobox',{name:'Model'})
    expect(within(select).queryByText(/Manage|session/i)).toBeNull()
    expect(screen.queryByTestId('composer-picker')).toBeNull()
  })

  it('the API seat model flows into the WS frame params.model (#1812: model lives on agent config, not the composer)', async () => {
    stubChat()
    // #1812: the composer control is a provider select — the model is chosen on
    // agent config (`?model=` / the agent's pinned profile), so the routing
    // contract is pinned from the seat's own model binding.
    renderChat('/chat?blueprint=api_agent&model=orchestration-mini')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const composer = screen.getByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: 'route this turn' } })
    fireEvent.submit(composer.closest('form')!)
    const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1]!
    const frame = JSON.parse(ws.send.mock.calls.map((c) => String(c[0])).find((s) => !s.includes('"kind":"subscribe"')) as string as string)
    expect(frame).toMatchObject({ message: 'route this turn', blueprint: 'api_agent' })
    expect(frame.params?.model).toBe('orchestration-mini')
  })

  it('the composer opens on the gateway’s LLM profiles, on an API seat', async () => {
    stubChat()
    renderChat('/chat?blueprint=api_agent')
    await act(async () => {
      MockWebSocket.instances[0]?.open()
    })
    const dialog = await screen.findByRole('combobox',{name:'Model'})
    expect(within(dialog).getByText('orchestration-mini')).toBeTruthy()
  })
})

describe('ChatPage Manage CLI / API footers (#254)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    window.localStorage.clear()
    resetConversationThreads()
  })

  function listenSettings() {
    const opened: OpenSettingsDetail[] = []
    const onOpen = (event: Event) => {
      opened.push((event as CustomEvent<OpenSettingsDetail>).detail)
    }
    window.addEventListener(OPEN_SETTINGS_EVENT, onOpen)
    return {
      opened,
      stop() {
        window.removeEventListener(OPEN_SETTINGS_EVENT, onOpen)
      },
    }
  }

  it('opens Providers settings from a CLI route', async () => {
    stubChat()
    const { opened, stop } = listenSettings()
    try {
      renderChat('/chat?blueprint=cli_agent&mode=cli&cli=grok&settings=providers')
      await act(async () => {
        MockWebSocket.instances[0]?.open()
      })
      await waitFor(() => expect(opened).toContainEqual(expect.objectContaining({ section: 'providers' })))
      expect(screen.queryByTestId('navbar-routing-picker')).toBeNull()
    } finally {
      stop()
    }
  })

  it('opens Providers settings from an API route', async () => {
    stubChat()
    const { opened, stop } = listenSettings()
    try {
      renderChat('/chat?blueprint=api_agent&settings=providers')
      await act(async () => {
        MockWebSocket.instances[0]?.open()
      })
      await waitFor(() => expect(opened).toContainEqual(expect.objectContaining({ section: 'providers' })))
      expect(screen.queryByTestId('navbar-routing-picker')).toBeNull()
    } finally {
      stop()
    }
  })

  it('?settings=cli-agents opens the CLI agents sheet on Chat mount', { timeout: 10000 }, async () => {
    stubChat()
    const { opened, stop } = listenSettings()
    try {
      renderChat('/chat?blueprint=cli_agent&mode=cli&cli=grok&settings=cli-agents')
      await act(async () => {
        MockWebSocket.instances[0]?.open()
      })
      expect(opened).toEqual([{ section: 'cli-agents' }])
    } finally {
      stop()
    }
  })
})
