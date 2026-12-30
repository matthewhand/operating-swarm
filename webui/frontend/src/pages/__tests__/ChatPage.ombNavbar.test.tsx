import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act, fireEvent, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, useLocation } from 'react-router-dom'
import ChatPage from '../ChatPage'
import { ToastProvider } from '../../components/DaisyUI'
import { resetConversationThreads } from '../../lib/chatMeter'
import { clearAllQueuedSends } from '../../lib/chatQueue'
import { __resetRailPreviewScopeForTests } from '../../lib/railPreviewScope'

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

const FAT_MESSAGE = 'x'.repeat(4000)

function remotesCatalog() {
  return {
    object: 'list',
    kinds: [{ id: 'omb', label: 'OpenMousBot' }],
    configured: [
      {
        id: 'omb',
        kind: 'omb',
        label: 'OpenMousBot',
        title: 'OpenMousBot',
        host_label: '',
        base_url: 'http://127.0.0.1:8802',
        source: 'config',
        capabilities: { agents: true, sessions: false, tasks: false },
      },
    ],
  }
}

function operateListBody(withCos = false) {
  return {
    remote: 'omb',
    op: 'list',
    ok: true,
    detail: 'OpenMousBot listed bot(s) via GET /api/bots',
    data: {
      bots: [
        ...(withCos ? [{ id: 'cos-1', name: 'Chief of Staff' }] : []),
        { id: 'desk-1', name: 'Desk', messages: [{ role: 'assistant', content: FAT_MESSAGE }] },
        { id: 'spec-9', name: 'Specialist', messages: [{ role: 'user', content: FAT_MESSAGE }] },
      ],
    },
  }
}

function stubFetch(withCos = false, remote = 'omb') {
  return vi.fn().mockImplementation(async (input: RequestInfo) => {
    const url = String(input)
    if (url.includes('/v1/preferences/remote-bot/')) {
      return Response.json({ owner: 'a'.repeat(48), remote_id: remote, bot_id: '', revision: 0 })
    }
    if (url.includes('/v1/preferences/')) {
      return Response.json({ guest: false, rail_cache_scope: 'a'.repeat(48) })
    }
    if (url.includes('/operate/')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ...operateListBody(withCos), remote }),
      } as Response
    }
    if (url.includes('/v1/remotes') || url.includes('remotes_catalog')) {
      return {
        ok: true,
        status: 200,
        json: async () => {
          const catalog = remotesCatalog()
          catalog.configured[0].id = remote
          return catalog
        },
      } as Response
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: [] }),
    } as Response
  })
}

function ActiveRoute() {
  return <output data-testid="active-route">{useLocation().search}</output>
}

function renderChat(initialEntry: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          <ActiveRoute />
          <ChatPage />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

async function openSocket() {
  await act(async () => {
    MockWebSocket.instances[0]?.open()
  })
  return MockWebSocket.instances[0]!
}

describe('ChatPage OMB navbar agents (#102)', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    clearAllQueuedSends()
    window.localStorage.clear()
    __resetRailPreviewScopeForTests()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal('fetch', stubFetch())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    __resetRailPreviewScopeForTests()
    clearAllQueuedSends()
    resetConversationThreads()
    window.localStorage.clear()
  })

  async function recipients(selected?: RegExp) {
    expect(screen.queryByTestId('navbar-routing-picker')).toBeNull()
    const button = await screen.findByRole('combobox', {name:'Select agent'})
    await waitFor(() => expect(button).toBeEnabled())
    fireEvent.click(button)
    const dialog = await screen.findByRole('dialog', {name:'Select agent'})
    if (selected) {
      await waitFor(() => expect(within(dialog).getByRole('option', {name:selected})).toHaveAttribute('aria-current','true'))
      fireEvent.keyDown(dialog, {key:'Escape'})
    }
    return dialog
  }

  it('retrieves operate list and shows OpenMousBot agents next to Remote (omb)', async () => {
    renderChat('/chat?remote=omb')
    await openSocket()
    const fetchMock = vi.mocked(fetch)
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some((call) => String(call[0]).includes('/v1/remotes/omb/operate/')),
      ).toBe(true)
    })
    const dialog = await recipients()
    expect(screen.queryByRole('button', { name: 'Find a bot' })).toBeNull()
    expect(within(dialog).getByText('Desk')).toBeTruthy()
    expect(within(dialog).getByText('Specialist')).toBeTruthy()
    expect(dialog.textContent).not.toContain(FAT_MESSAGE)
    expect(screen.queryByLabelText('Remote model')).toBeNull()
  })

  it('send frame params.target is the selected bot id', async () => {
    renderChat('/chat?remote=omb&session=desk-1')
    const ws = await openSocket()
    await recipients(/Desk/)
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'hello desk' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    expect(ws.send).toHaveBeenCalled()
    expect(JSON.parse(String(ws.send.mock.calls.map((c) => String(c[0])).find((s) => !s.includes('"kind":"subscribe"')) as string))).toMatchObject({
      message: 'hello desk',
      blueprint: 'remote_harness',
      params: {
        remote: 'omb',
        name: 'omb',
        op: 'send',
        target: 'desk-1',
      },
    })
  })

  it('defaults a fresh named instance without dispatching', async () => {
    vi.stubGlobal('fetch', stubFetch(true, 'desk-west'))
    renderChat('/chat?remote=desk-west')
    await openSocket()
    await waitFor(() => expect(screen.getByTestId('active-route')).toHaveTextContent('session=cos-1'))
    await recipients(/Chief of Staff/)
    await act(async () => {
      const activeSocket = MockWebSocket.instances.at(-1)
      if (activeSocket?.readyState === 0) activeSocket.open()
    })
    const sent = () => MockWebSocket.instances.flatMap(ws => ws.send.mock.calls).map(([wire]) => JSON.parse(String(wire))).filter(frame => frame.message)
    expect(sent()).toHaveLength(0)
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), { target: { value: 'draft for west' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    await waitFor(() => expect(sent()).toEqual([expect.objectContaining({
      message: 'draft for west',
      params: expect.objectContaining({ remote: 'desk-west', target: 'cos-1' }),
    })]))
  })

  it('selects a bot from the exact instance without dispatching or opening a thread', async () => {
    vi.stubGlobal('fetch', stubFetch(true, 'desk-west'))
    renderChat('/chat?remote=desk-west')
    await openSocket()
    const dialog = await recipients()
    expect(within(dialog).getAllByRole('option')).toHaveLength(3)
    fireEvent.click(within(dialog).getByRole('option', { name: 'Specialist' }))
    await waitFor(() => expect(screen.getByTestId('active-route')).toHaveTextContent('remote=desk-west&session=spec-9'))
    expect(MockWebSocket.instances.flatMap(ws => ws.send.mock.calls)
      .filter(([wire]) => JSON.parse(String(wire)).message)).toHaveLength(0)
    expect(screen.getByRole('button', { name: 'OpenMausBot threads' })).toBeInTheDocument()
    expect(vi.mocked(fetch).mock.calls.some(([, init]) => String(init?.body).includes('list-threads'))).toBe(false)
  })

  it.each([
    { result: { ...operateListBody(), remote: 'desk-west', data: { bots: [] } }, reason: /lists no bots/ },
    { result: { ...operateListBody(), remote: 'desk-other' }, reason: /could not load bots/i },
    { result: { ...operateListBody(), remote: 'desk-west', ok: false }, reason: /could not load bots/i },
  ])('does not allow selection from an empty, foreign, or failed catalogue', async ({ result }) => {
    const other = stubFetch(false, 'desk-west')
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo) => {
      if (String(input).includes('/operate/')) return new Response(JSON.stringify(result))
      return other(input)
    }))
    renderChat('/chat?remote=desk-west')
    await openSocket()
    expect(await screen.findByRole('button', { name: 'Open provider settings' })).toBeVisible()
    expect(screen.queryByRole('combobox', { name: /select agent|lists no bots|could not load bots/i })).toBeNull()
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), { target: { value: 'hold this draft' } })
    expect(screen.getByRole('button', { name: /^Send$/i })).toBeDisabled()
    expect(screen.queryByRole('option', { name: 'Desk' })).toBeNull()
  })

  it('targets the chosen bot on the named instance', async () => {
    vi.stubGlobal('fetch', stubFetch(true, 'desk-west'))
    renderChat('/chat?remote=desk-west&session=desk-1')
    const ws = await openSocket()
    await recipients(/Desk/)
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'for west' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    const frames = ws.send.mock.calls.map(([value]) => JSON.parse(String(value))).filter(f => f.message)
    expect(frames).toHaveLength(1)
    expect(frames[0].params).toMatchObject({ remote: 'desk-west', target: 'desk-1' })
  })

  it('defaults send target to the chief of staff when no agent is selected', async () => {
    vi.stubGlobal('fetch', stubFetch(true))
    renderChat('/chat?remote=omb')
    await openSocket()
    await waitFor(() => expect(screen.getByTestId('active-route')).toHaveTextContent('session=cos-1'))
    await recipients(/Chief of Staff/)
    await act(async () => {
      const activeSocket = MockWebSocket.instances.at(-1)
      if (activeSocket?.readyState === MockWebSocket.CONNECTING) activeSocket.open()
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'hello cos' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    const frame = MockWebSocket.instances.flatMap(ws => ws.send.mock.calls)
      .map((c) => String(c[0]))
      .find((s) => !s.includes('"kind":"subscribe"'))
    expect(frame).toBeTruthy()
    expect(JSON.parse(String(frame))).toMatchObject({
      message: 'hello cos',
      blueprint: 'remote_harness',
      params: {
        remote: 'omb',
        name: 'omb',
        op: 'send',
        target: 'cos-1',
      },
    })
  })

  it('keeps a retired bot conversation and refuses dispatch', async () => {
    vi.stubGlobal('fetch', stubFetch(true))
    renderChat('/chat?remote=omb&session=retired-bot')
    const ws = await openSocket()
    const dialog = await recipients()
    expect(within(dialog).getByRole('option', { name: 'Chief of Staff' })).not.toHaveAttribute('aria-current', 'true')
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(screen.getByTestId('active-route')).toHaveTextContent('session=retired-bot')
    const input = screen.getByRole('textbox', { name: 'Chat message' })
    fireEvent.change(input, { target: { value: 'should not go' } })
    const send = screen.getByRole('button', { name: /^Send$/i })
    expect(send).toBeDisabled()
    fireEvent.click(send)
    expect(ws.send.mock.calls.filter(([wire]) => JSON.parse(String(wire)).message)).toHaveLength(0)
    expect(input).toHaveValue('should not go')
  })
})
