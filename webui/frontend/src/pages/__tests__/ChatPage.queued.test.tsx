import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, within, act, fireEvent } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Link, MemoryRouter } from 'react-router-dom'
import ChatPage from '../ChatPage'
import { ToastProvider } from '../../components/DaisyUI'
import { resetConversationThreads } from '../../lib/chatMeter'
import { resetTurnRegistry } from '../../lib/agentTurns'
import {
  QUEUED_PANE_MAX_HEIGHT_CLASS,
  SUGGESTION_CHIP_EVENT,
  clearAllQueuedSends,
  saveQueuedSends,
  loadQueuedSends,
  remoteQueueId,
} from '../../lib/chatQueue'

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

function renderChat(initialEntry = '/chat?blueprint=codey', navigation?: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          {navigation}
          <ChatPage />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

function startStreaming(ws: MockWebSocket, id = 'message-response-abc123') {
  ws.onmessage?.(
    new MessageEvent('message', {
      data: `<div id="message-list" hx-swap-oob="beforeend"><div id="${id}" class="assistant-message"></div></div>`,
    }),
  )
}

function finishStreaming(ws: MockWebSocket, id = 'message-response-abc123', reply = 'done') {
  ws.onmessage?.(
    new MessageEvent('message', {
      data: `<div id="${id}" class="assistant-message" hx-swap-oob="true">${reply}</div>`,
    }),
  )
}


function turnBookend(ws: MockWebSocket, type: 'turn_started' | 'turn_finished', id = 'fixture-turn') {
  ws.onmessage?.(new MessageEvent('message', {
    data: JSON.stringify({ type, turn_id: id, agent_id: 'codey' }),
  }))
}

function chatFrames(ws: MockWebSocket) {
  return ws.send.mock.calls.map(([frame]) => JSON.parse(String(frame)))
    .filter((frame) => frame.kind !== 'subscribe')
}

async function openSocket() {
  await waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThan(0))
  await act(async () => {
    MockWebSocket.instances[0]?.open()
  })
  return MockWebSocket.instances[0]!
}

describe('ChatPage queued sends (REQ-90 / #447)', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    clearAllQueuedSends()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    // #561: the gate is deliberately conservative — an unknown id (codey, with
    // this empty catalog) is NOT proven API, so it queues mid-generation. That
    // fallback is what the CLI queue assertions below ride on; the api_agent
    // concurrency test is proven by id alone and needs no catalog.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url
        if (url.includes('/v1/remotes/openwebui/operate/')) {
          return { ok: true, status: 200, json: async () => ({
            ok: true, remote: 'openwebui', data: {
              models: ['test-model', 'alternate'], scope: 'test-owner', sessions: [],
            },
          }) } as Response
        }
        if (url.includes('/v1/remotes/')) {
          const remote = {
            id: 'openwebui', kind: 'openwebui', source: 'config', title: 'Test chat',
            capabilities: { agents: false, sessions: true, tasks: false },
          }
          return { ok: true, status: 200, json: async () => ({ configured: [remote], data: [remote] }) } as Response
        }
        if (url.includes('team_rosters') || url.includes('team-rosters')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'list',
              data: [{
                id: 'crew', object: 'team_roster', name: 'Fixture crew',
                members: ['alpha', 'beta', 'ops#alpha'].map((id) => ({ id, name: id, kind: 'api', role: 'default' })),
              }],
            }),
          } as Response
        }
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
            json: async () => ({
              data: [{ id: 'support', name: 'Support', description: 'Support agent' }],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [] }),
        } as Response
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    clearAllQueuedSends()
    resetConversationThreads()
    resetTurnRegistry()
  })

  it('holds a team message across reload until the original recipient is selected', async () => {
    const first = renderChat('/chat?team=crew&session=alpha')
    await screen.findByRole('heading', { name: 'Fixture crew' })
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'alpha only' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    expect(await screen.findByTestId('queued-row')).toHaveTextContent('alpha only')
    first.unmount()

    const second = renderChat('/chat?team=crew&session=beta')
    await screen.findByRole('heading', { name: 'Fixture crew' })
    const beta = MockWebSocket.instances.at(-1)!
    await act(async () => beta.open())
    expect(chatFrames(beta).filter((frame) => frame.message)).toEqual([])
    expect(screen.getByTestId('queued-row-send')).toBeDisabled()
    expect(screen.getByTestId('queued-row')).toHaveTextContent('Held for alpha')
    second.unmount()

    renderChat('/chat?team=crew&session=alpha')
    await screen.findByRole('heading', { name: 'Fixture crew' })
    const alpha = MockWebSocket.instances.at(-1)!
    await act(async () => alpha.open())
    await waitFor(() => expect(chatFrames(alpha).filter((frame) => frame.message)).toEqual([
      expect.objectContaining({ message: 'alpha only', params: expect.objectContaining({ team: 'crew', target: 'alpha' }) }),
    ]))
    expect(screen.queryByTestId('queued-row')).toBeNull()
  })

  it.each(['team#beta', 'team#ops#alpha'])('does not offer to interrupt another member (%s)', async (agent) => {
    renderChat('/chat?team=crew&session=alpha')
    await screen.findByRole('heading', { name: 'Fixture crew' })
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'alpha only' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    const ws = MockWebSocket.instances[0]!
    await act(async () => {
      ws.open()
      ws.onmessage?.(new MessageEvent('message', {
        data: JSON.stringify({ type: 'turn_started', turn_id: 'other', agent_id: agent }),
      }))
      startStreaming(ws)
    })
    const send = screen.getByTestId('queued-row-send')
    expect(send).toHaveAccessibleDescription('To alpha')
    fireEvent.click(send)
    expect(screen.queryByTestId('queued-send-review')).toBeNull()
    expect(chatFrames(ws).filter((frame) => frame.message || frame.type === 'cancel_turn')).toEqual([])
  })

  it('drains a local team queue even when an obsolete remote is in the link', async () => {
    saveQueuedSends('team-crew', [{ id: 'a', text: 'alpha only', createdAt: 1, teamTarget: 'alpha' }])
    renderChat('/chat?team=crew&session=alpha&remote=prior')
    await screen.findByRole('heading', { name: 'Fixture crew' })
    const ws = await openSocket()
    await waitFor(() => expect(chatFrames(ws).filter((frame) => frame.message)).toEqual([
      expect.objectContaining({ message: 'alpha only', params: expect.objectContaining({ team: 'crew', target: 'alpha' }) }),
    ]))
  })

  it('preserves a prioritized row for its exact team recipient across member changes', async () => {
    saveQueuedSends('team-crew', [
      { id: 'b', text: 'beta only', createdAt: 1, teamTarget: 'beta' },
      { id: 'a', text: 'alpha only', createdAt: 2, teamTarget: 'alpha' },
    ])
    renderChat('/chat?team=crew&session=alpha', <>
      <Link to="/chat?team=crew&session=beta">Visit beta</Link>
      <Link to="/chat?team=crew&session=alpha">Visit alpha</Link>
    </>)
    await screen.findByRole('heading', { name: 'Fixture crew' })
    const ws = MockWebSocket.instances.at(-1)!
    const bookend = (type: 'turn_started' | 'turn_finished') => {
      ws.onmessage?.(new MessageEvent('message', {
        data: JSON.stringify({ type, turn_id: 'alpha-turn', agent_id: 'team#alpha' }),
      }))
    }
    await act(async () => {
      ws.open()
      bookend('turn_started')
      startStreaming(ws)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send now: alpha only' }))
    expect(screen.getByRole('button', { name: 'Waiting for turn: alpha only' })).toBeDisabled()
    const sent = () => MockWebSocket.instances.flatMap(chatFrames)
      .filter((frame) => frame.message || frame.type === 'cancel_turn')
    expect(sent()).toEqual([])
    fireEvent.click(screen.getByRole('link', { name: 'Visit beta' }))
    await screen.findByText('Held for alpha')
    await act(async () => {
      finishStreaming(ws)
      bookend('turn_finished')
    })
    expect(sent()).toHaveLength(0)
    expect(screen.getByRole('button', { name: 'Send now: beta only' })).toBeDisabled()
    fireEvent.click(screen.getByRole('link', { name: 'Visit alpha' }))
    await waitFor(() => expect(sent()).toEqual([
      expect.objectContaining({ message: 'alpha only', params: expect.objectContaining({ team: 'crew', target: 'alpha' }) }),
    ]))
    expect(screen.getByTestId('queued-row')).toHaveTextContent('beta only')
  })

  it('keeps legacy and stale team recipients visible without guessing a destination', async () => {
    saveQueuedSends('team-crew', [
      { id: 'old', text: 'legacy draft', createdAt: 1 },
      { id: 'gone', text: 'stale draft', createdAt: 2, teamTarget: 'retired' },
    ])
    renderChat('/chat?team=crew&session=retired')
    await screen.findByRole('heading', { name: 'Fixture crew' })
    const ws = await openSocket()
    expect(screen.getAllByTestId('queued-row')).toHaveLength(2)
    for (const send of screen.getAllByTestId('queued-row-send')) expect(send).toBeDisabled()
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Chat message' }), { key: 'Enter' })
    expect(chatFrames(ws).filter((frame) => frame.message || frame.type === 'cancel_turn')).toEqual([])
  })

  it('queues a second send before assistant_start so only one WS frame is in flight (REQ-171A-3 / #603)', async () => {
    renderChat()
    const ws = await openSocket()

    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'first turn' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'second turn' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    expect(ws.send.mock.calls.filter((c) => !String(c[0]).includes('\"kind\":\"subscribe\"'))).toHaveLength(1)
    expect(JSON.parse(String(ws.send.mock.calls.map((c) => String(c[0])).find((s) => !s.includes('"kind":"subscribe"')) as string))).toMatchObject({
      message: 'first turn',
    })
    const row = screen.getByTestId('queued-row')
    expect(row).toHaveAttribute('data-status', 'queued')
    expect(row).toHaveTextContent('second turn')
  })

  it('queues composer send while streaming and does not start a second generation', async () => {
    renderChat()
    const ws = await openSocket()
    await act(async () => {
      startStreaming(ws)
    })

    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'queued while working' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    expect(ws.send.mock.calls.filter((c) => !String(c[0]).includes('\"kind\":\"subscribe\"'))).toHaveLength(0)
    const row = screen.getByTestId('queued-row')
    expect(row).toHaveAttribute('data-status', 'queued')
    expect(row).toHaveTextContent('queued while working')
    expect(row).toHaveTextContent('Queued')
  })

  it('#885: the queued pane renders inside the bottom dock (no negative-margin occlusion)', async () => {
    renderChat()
    const ws = await openSocket()
    await act(async () => {
      startStreaming(ws)
    })

    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'visible above dock' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    // Structural occlusion pin: the pane must live INSIDE the dock element
    // that carries the negative top margin, never as its previous sibling.
    const dock = screen.getByTestId('chat-bottom-dock')
    expect(within(dock).getByTestId('queued-send-pane')).toBeTruthy()
  })

  it('preserves the draft when a remote seat has no selected session', async () => {
    renderChat('/chat?remote=openwebui')
    const ws = await openSocket()
    await act(async () => { startStreaming(ws) })
    const draft = screen.getByRole('textbox', { name: 'Chat message' })
    fireEvent.change(draft, { target: { value: 'unbound draft' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    expect(draft).toHaveValue('unbound draft')
    expect(screen.queryByTestId('queued-row')).toBeNull()
  })

  it('returns a late refusal only to the original held row after navigating away', async () => {
    renderChat('/chat?remote=openwebui&session=existing', <>
      <Link to="/chat?remote=openwebui&session=elsewhere">Another chat</Link>
      <Link to="/chat?remote=openwebui&session=existing">Original chat</Link>
    </>)
    const ws = await openSocket()
    if (!screen.queryByLabelText('Remote model') && !screen.queryByRole('button',{name:'Collapse agent panel'})) {
    fireEvent.click(await screen.findByRole('button',{name:'Expand agent panel'}))
    fireEvent.click(await screen.findByRole('button',{name:'Settings'}))
    }
    await waitFor(() => expect(screen.getByLabelText('Remote model')).toBeEnabled())
    fireEvent.change(screen.getByLabelText('Remote model'), { target: { value: 'test-model' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), { target: { value: 'saved draft' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    const attempts = () => chatFrames(ws).filter(frame => frame.message === 'saved draft')
    async function receipt(frame: ReturnType<typeof attempts>[number], conversationId = frame.conversationId) {
      await act(async () => { ws.onmessage?.(new MessageEvent('message', { data: JSON.stringify({
        kind: 'spa.frame', conversationId, data: { type: 'remote_history_refused', client_send_id: frame.client_send_id },
      }) })) })
    }
    await receipt(attempts()[0])
    await act(async () => { startStreaming(ws); finishStreaming(ws) })
    fireEvent.click(await screen.findByTestId('queued-row-send'))
    await waitFor(() => expect(attempts()).toHaveLength(2))
    const retry = attempts()[1]
    fireEvent.click(screen.getByText('Another chat'))
    if (!screen.queryByLabelText('Remote model') && !screen.queryByRole('button',{name:'Collapse agent panel'})) {
    fireEvent.click(await screen.findByRole('button',{name:'Expand agent panel'}))
    fireEvent.click(await screen.findByRole('button',{name:'Settings'}))
    }
    await waitFor(() => expect(screen.getByLabelText('Remote model')).toBeEnabled())
    await receipt(retry, 'remote-openwebui-elsewhere')
    expect(loadQueuedSends(remoteQueueId('openwebui', 'existing'))).toHaveLength(0)
    await receipt(retry)
    await receipt(retry)
    expect(screen.queryByTestId('queued-row')).toBeNull()
    fireEvent.click(screen.getByText('Original chat'))
    await waitFor(() => expect(screen.getAllByTestId('queued-row')).toHaveLength(1))
    expect(screen.getByTestId('queued-row')).toHaveTextContent('Retry manually')
    expect(screen.getByTestId('queued-row')).toHaveTextContent('saved draft')
    expect(attempts()).toHaveLength(2)
    const retryButton = screen.getByTestId('queued-row-send')
    await waitFor(() => expect(retryButton).toBeEnabled())
    fireEvent.click(retryButton)
    await waitFor(() => expect(attempts()).toHaveLength(3))
    expect(attempts()[2].client_send_id).not.toBe(retry.client_send_id)
    expect(attempts()[2].params).toEqual(retry.params)
  })

  it.each(['current', 'retired', 'different-owner'])('binds a queued remote to the original model, session and uploads (%s)', async mode => {
    const id = remoteQueueId('openwebui', 'existing')
    const scope = JSON.stringify([mode === 'different-owner' ? 'other-owner' : 'test-owner', 'openwebui', 'openwebui', 'existing'])
    saveQueuedSends(id, [{
      id: 'prior', text: 'original model', createdAt: 1,
      remoteModel: { id: mode === 'retired' ? 'removed' : 'test-model', scope },
      attachments: [{ id: 'upload-one', name: 'example.txt' }],
    }])
    renderChat('/chat?remote=openwebui&session=existing')
    const ws = await openSocket()
    if (!screen.queryByLabelText('Remote model') && !screen.queryByRole('button',{name:'Collapse agent panel'})) {
    fireEvent.click(await screen.findByRole('button',{name:'Expand agent panel'}))
    fireEvent.click(await screen.findByRole('button',{name:'Settings'}))
    }
    await waitFor(() => expect(screen.getByLabelText('Remote model')).toBeEnabled())
    fireEvent.change(screen.getByLabelText('Remote model'), { target: { value: 'alternate' } })
    await act(async () => { startStreaming(ws) })
    await act(async () => { finishStreaming(ws) })
    const frames = () => chatFrames(ws).filter(frame => frame.message === 'original model')
    if (mode !== 'current') {
      expect(frames()).toHaveLength(0)
      expect(screen.getByTestId('queued-row')).toHaveTextContent('original model')
      return
    }
    await waitFor(() => expect(frames()).toHaveLength(1))
    expect(frames()[0]).toMatchObject({
      conversationId: 'remote-openwebui-existing', attachments: ['upload-one'],
      params: { remote: 'openwebui', target: 'existing', session_id: 'existing', remote_model: 'test-model' },
    })
  })

  it('recovers one refused remote draft without draining it again', async () => {
    renderChat('/chat?remote=openwebui&session=existing')
    const ws = await openSocket()
    if (!screen.queryByLabelText('Remote model') && !screen.queryByRole('button',{name:'Collapse agent panel'})) {
    fireEvent.click(await screen.findByRole('button',{name:'Expand agent panel'}))
    fireEvent.click(await screen.findByRole('button',{name:'Settings'}))
    }
    await waitFor(() => expect(screen.getByLabelText('Remote model')).toBeEnabled())
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), { target: { value: 'recover this' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    const attempts = () => ws.send.mock.calls.map(([data]) => JSON.parse(data)).filter(frame => frame.message === 'recover this')
    expect(attempts()).toHaveLength(1)
    const id = attempts()[0].client_send_id
    expect(id).toBeTruthy()
    async function refuse(key: string) {
      await act(async () => {
        ws.onmessage?.(new MessageEvent('message', { data: JSON.stringify({
          type: 'remote_history_refused', client_send_id: key,
        }) }))
      })
    }
    await refuse('unrelated')
    expect(screen.queryByTestId('queued-row')).toBeNull()
    await refuse(id)
    await refuse(id)
    await act(async () => { startStreaming(ws); finishStreaming(ws) })
    expect(screen.getByTestId('queued-row')).toHaveTextContent('recover this')
    expect(screen.getByTestId('queued-row')).toHaveTextContent('Retry manually')
    expect(attempts()).toHaveLength(1)
    fireEvent.click(screen.getByTestId('queued-row-send'))
    await waitFor(() => expect(attempts()).toHaveLength(2))
    expect(attempts()[1].client_send_id).not.toBe(id)
    expect(screen.queryByTestId('queued-row')).toBeNull()
  })

  it('#885: queueing on a remote seat renders the pane (inside the dock) while the harness turn runs', async () => {
    renderChat('/chat?remote=openwebui&session=existing')
    if (!screen.queryByLabelText('Remote model') && !screen.queryByRole('button',{name:'Collapse agent panel'})) {
    fireEvent.click(await screen.findByRole('button',{name:'Expand agent panel'}))
    fireEvent.click(await screen.findByRole('button',{name:'Settings'}))
    }
    await waitFor(() => expect(screen.getByLabelText('Remote model')).toBeEnabled())
    fireEvent.change(screen.getByLabelText('Remote model'), { target: { value: 'test-model' } })
    const ws = await openSocket()
    await act(async () => {
      startStreaming(ws)
    })

    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'queued on remote' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    const row = screen.getByTestId('queued-row')
    expect(row).toHaveTextContent('queued on remote')
    const dock = screen.getByTestId('chat-bottom-dock')
    expect(within(dock).getByTestId('queued-send-pane')).toBeTruthy()
  })

  it('keeps the in-flight assistant above the queued block', async () => {
    renderChat()
    const ws = await openSocket()
    await act(async () => {
      startStreaming(ws)
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'below the assistant' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    const log = screen.getByRole('log', { name: 'Conversation' })
    const assistant = log.querySelector('[data-message-role="assistant"]')
    const pane = screen.getByTestId('queued-send-pane')
    expect(assistant).toBeTruthy()
    expect(pane).toBeTruthy()
    const position = assistant!.compareDocumentPosition(pane)
    expect(position & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('drains the queued text after the stub generation completes', async () => {
    renderChat()
    const ws = await openSocket()
    await act(async () => {
      startStreaming(ws)
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'send me next' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    expect(ws.send.mock.calls.filter((c) => !String(c[0]).includes('\"kind\":\"subscribe\"'))).toHaveLength(0)

    await act(async () => {
      finishStreaming(ws)
    })

    await waitFor(() => {
      expect(ws.send).toHaveBeenCalled()
    })
    expect(JSON.parse(String(ws.send.mock.calls.map((c) => String(c[0])).find((s) => !s.includes('"kind":"subscribe"')) as string))).toMatchObject({
      message: 'send me next',
    })
    expect(screen.queryByTestId('queued-row')).not.toBeInTheDocument()
  })

  it('applies the 1/3 max-height class when many rows are queued', async () => {
    renderChat()
    const ws = await openSocket()
    await act(async () => {
      startStreaming(ws)
    })
    for (let i = 0; i < 8; i += 1) {
      fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
        target: { value: `queued row ${i}` },
      })
      fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    }
    expect(ws.send.mock.calls.filter((c) => !String(c[0]).includes('\"kind\":\"subscribe\"'))).toHaveLength(0)
    const pane = screen.getByTestId('queued-send-pane')
    expect(pane).toHaveClass('os-queued-pane')
    expect(pane).toHaveClass(QUEUED_PANE_MAX_HEIGHT_CLASS)
    expect(pane.style.maxHeight).toMatch(/px|%/)
    expect(screen.getAllByTestId('queued-row')).toHaveLength(8)
  })

  it('does not drain a focused queued editor', async () => {
    renderChat()
    const ws = await openSocket()
    await act(async () => {
      startStreaming(ws)
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'hold while editing' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit queued message: hold while editing' }))
    await waitFor(() => {
      expect(screen.getByRole('textbox', { name: 'Edit queued message' })).toHaveFocus()
    })

    await act(async () => {
      finishStreaming(ws)
    })

    expect(ws.send.mock.calls.filter((c) => !String(c[0]).includes('\"kind\":\"subscribe\"'))).toHaveLength(0)
    expect(screen.getByTestId('queued-row')).toHaveTextContent('hold while editing')
  })

  it('never sends a deleted queued row', async () => {
    renderChat()
    const ws = await openSocket()
    await act(async () => {
      startStreaming(ws)
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'delete me' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete queued message: delete me' }))
    expect(screen.queryByTestId('queued-row')).not.toBeInTheDocument()

    await act(async () => {
      finishStreaming(ws)
    })

    expect(ws.send.mock.calls.filter((c) => !String(c[0]).includes('\"kind\":\"subscribe\"'))).toHaveLength(0)
  })

  it('queues a suggestion chip click while a generation is in flight', async () => {
    renderChat()
    const ws = await openSocket()
    await act(async () => {
      startStreaming(ws)
    })
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(SUGGESTION_CHIP_EVENT, { detail: { text: 'from chip' } }),
      )
    })
    expect(ws.send.mock.calls.filter((c) => !String(c[0]).includes('\"kind\":\"subscribe\"'))).toHaveLength(0)
    expect(screen.getByTestId('queued-row')).toHaveTextContent('from chip')
  })

  it('restores queued rows after remount', async () => {
    const first = renderChat()
    const ws = await openSocket()
    await act(async () => {
      startStreaming(ws)
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'survives refresh' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    expect(screen.getByTestId('queued-row')).toHaveTextContent('survives refresh')
    first.unmount()

    MockWebSocket.instances = []
    // PR-4: the mux singleton outlives the component; drop it so the
    // remount drives a fresh socket from the new stub instances.
    const spa = await import('../../lib/spaSocket')
    act(() => {
      spa.resetSpaSocketForTests()
    })
    renderChat()
    expect(screen.getByTestId('queued-row')).toHaveTextContent('survives refresh')
  })
})

// Queue priority waits for the scoped turn boundary
describe('ChatPage queued send priority', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    clearAllQueuedSends()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    // #561: the gate is deliberately conservative — an unknown id (codey, with
    // this empty catalog) is NOT proven API, so it queues mid-generation. That
    // fallback is what the CLI queue assertions below ride on; the api_agent
    // concurrency test is proven by id alone and needs no catalog.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url
        if (url.includes('/chat/thread/')) {
          const params = new URL(url, 'http://localhost').searchParams
          return { ok: true, status: 200, json: async () => ({
            agent_id: params.get('agent') || 'codey', conversation_id: params.get('conversation_id'), messages: [],
          }) } as Response
        }
        if (url.includes('/v1/cli-agents/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              rail: [{ id: 'codey', name: 'Codey', kind: 'cli', cli: 'qwen' }],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [] }),
        } as Response
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    clearAllQueuedSends()
    resetConversationThreads()
    resetTurnRegistry()
  })

  it('keeps the message queued when no exact turn is available', async () => {
    renderChat()
    const ws = await openSocket()
    await act(async () => startStreaming(ws))
    const composer = screen.getByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: 'queued item' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    fireEvent.click(screen.getByTestId('composer-send-now'))
    expect(chatFrames(ws)).toHaveLength(0)
    expect(screen.getByTestId('queued-row')).toHaveTextContent('queued item')
    expect(screen.getByRole('button', { name: 'Waiting for turn: queued item' })).toBeDisabled()
  })

  it('holds queued sends after final HTML until this conversation finishes (#2706)', async () => {
    renderChat('/chat?blueprint=codey&session=fixture-a')
    const ws = await openSocket()
    const deliver = async (
      conversationId: string,
      type: 'turn_started' | 'turn_finished',
      turnId: string,
    ) => act(async () => {
      ws.onmessage?.(new MessageEvent('message', {
        data: JSON.stringify({
          kind: 'spa.frame', conversationId,
          data: JSON.stringify({ type, turn_id: turnId, agent_id: 'codey' }),
        }),
      }))
    })
    await deliver('fixture-a', 'turn_started', 'fixture-turn')
    await deliver('fixture-b', 'turn_started', 'other-turn')
    await act(async () => startStreaming(ws))
    const composer = screen.getByRole('textbox', { name: 'Chat message' })
    for (const text of ['first queued follow-up', 'second queued follow-up']) {
      fireEvent.change(composer, { target: { value: text } })
      fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    }
    fireEvent.change(composer, { target: { value: 'unsent draft text' } })
    const expectRetainedQueue = () => {
      expect(chatFrames(ws)).toHaveLength(0)
      const rows = screen.getAllByTestId('queued-row')
      expect(rows).toHaveLength(2)
      expect(rows[0]).toHaveTextContent('first queued follow-up')
      expect(rows[1]).toHaveTextContent('second queued follow-up')
      expect(composer).toHaveValue('unsent draft text')
    }
    expectRetainedQueue()
    await act(async () => finishStreaming(ws, 'message-response-abc123', 'Response complete'))
    expectRetainedQueue()

    fireEvent.click(within(screen.getAllByTestId('queued-row')[1]).getByRole('button', {
      name: 'Send now: second queued follow-up',
    }))
    expect(screen.getByRole('button', { name: 'Waiting for turn: second queued follow-up' })).toBeDisabled()
    expectRetainedQueue()

    await deliver('fixture-b', 'turn_finished', 'other-turn')
    expectRetainedQueue()
    await deliver('fixture-b', 'turn_started', 'another-foreign-turn')
    await deliver('fixture-a', 'turn_finished', 'fixture-turn')
    await waitFor(() => expect(chatFrames(ws)).toEqual([
      expect.objectContaining({ message: 'second queued follow-up', conversationId: 'fixture-a' }),
    ]))
    await deliver('fixture-a', 'turn_finished', 'fixture-turn')
    expect(chatFrames(ws)).toHaveLength(1)
    expect(screen.getAllByTestId('queued-row')).toHaveLength(1)
    expect(screen.getByTestId('queued-row')).toHaveTextContent('first queued follow-up')
    expect(composer).toHaveValue('unsent draft text')
  })

  it('waits without interrupting another agent in the same conversation', async () => {
    renderChat('/chat?blueprint=codey&session=fixture-a')
    const ws = await openSocket()
    await act(async () => {
      ws.onmessage?.(new MessageEvent('message', { data: JSON.stringify({
        kind: 'spa.frame', conversationId: 'fixture-a',
        data: JSON.stringify({ type: 'turn_started', turn_id: 'foreign-turn', agent_id: 'different-agent' }),
      }) }))
      startStreaming(ws)
    })
    const composer = screen.getByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: 'keep this queued' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    fireEvent.click(screen.getByTestId('composer-send-now'))
    expect(screen.queryByRole('dialog', { name: 'Interrupt and send?' })).not.toBeInTheDocument()
    expect(chatFrames(ws)).toHaveLength(0)
    expect(screen.getByTestId('queued-row')).toHaveTextContent('keep this queued')
  })

  it('holds API priority through a live tool result until the owning turn finishes', async () => {
    saveQueuedSends('fixture-a', [{ id: 'tool-followup', text: 'After the tool', createdAt: 1 }])
    renderChat('/chat?blueprint=api_agent&session=fixture-a')
    await waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThan(0))
    const ws = MockWebSocket.instances[0]!
    const sendEvent = (data: Record<string, unknown>) => {
      ws.onmessage?.(new MessageEvent('message', {
        data: JSON.stringify({ kind: 'spa.frame', conversationId: 'fixture-a', data }),
      }))
    }
    await act(async () => {
      ws.open()
      sendEvent({ type: 'turn_started', turn_id: 'api-tool-turn', agent_id: 'api_agent' })
      startStreaming(ws)
      sendEvent({ type: 'tool_status', id: 'tool-1', name: 'time', status: 'running', agent_id: 'api_agent' })
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Send now: After the tool' }))
    expect(screen.getByRole('button', { name: 'Waiting for tool: After the tool' })).toBeDisabled()
    expect(chatFrames(ws)).toEqual([])
    await act(async () => {
      sendEvent({ type: 'tool_status', id: 'tool-1', name: 'time', status: 'done', agent_id: 'api_agent' })
      finishStreaming(ws)
    })
    expect(screen.getByRole('button', { name: 'Waiting for turn: After the tool' })).toBeDisabled()
    expect(chatFrames(ws)).toEqual([])
    await act(async () => {
      sendEvent({ type: 'turn_finished', turn_id: 'api-tool-turn', agent_id: 'api_agent' })
    })
    expect(chatFrames(ws)).toEqual([expect.objectContaining({ message: 'After the tool', conversationId: 'fixture-a' })])
  })

  it('prioritizes once from Enter after the native turn finishes and never interrupts', async () => {
    renderChat('/chat?blueprint=codey&session=fixture-a')
    const ws = await openSocket()
    await act(async () => {
      turnBookend(ws, 'turn_started')
      startStreaming(ws)
    })
    const composer = screen.getByRole('textbox', { name: 'Chat message' })
    fireEvent.change(composer, { target: { value: 'Prioritize this message' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' })
    expect(screen.getByTestId('queued-row')).toHaveTextContent('Waiting for turn')
    expect(chatFrames(ws)).toHaveLength(0)
    await act(async () => finishStreaming(ws, 'message-response-abc123', 'Completed normally.'))
    expect(chatFrames(ws)).toHaveLength(0)
    await act(async () => turnBookend(ws, 'turn_finished'))
    await act(async () => turnBookend(ws, 'turn_finished'))
    expect(chatFrames(ws)).toEqual([
      expect.objectContaining({ message: 'Prioritize this message', conversationId: 'fixture-a' }),
    ])
  })
})

describe('#1276 queue FIFO + optimistic promotion rendering', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    clearAllQueuedSends()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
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
            json: async () => ({
              data: [{ id: 'support', name: 'Support', description: 'Support agent' }],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [] }),
        } as Response
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    clearAllQueuedSends()
    resetConversationThreads()
    resetTurnRegistry()
  })

  it('a composer send joins the queue while ANY queued row exists (FIFO, no bypass)', async () => {
    renderChat()
    const ws = await openSocket()
    await act(async () => {
      startStreaming(ws)
    })
    // Row A enqueues mid-generation (serial seat).
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'first queued' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    expect(screen.getByTestId('queued-row')).toHaveTextContent('first queued')

    // The turn closes — the drain promotes row A and its chat frame goes out.
    await act(async () => {
      finishStreaming(ws, 'message-response-abc123', 'turn one done')
    })
    await waitFor(() => {
      expect(
        ws.send.mock.calls.filter((c) => !String(c[0]).includes('"kind":"subscribe"')),
      ).toHaveLength(1)
    })

    // Row A is now mid-flight (assistant_start has not arrived). Defect 1:
    // a NEW send must join the BACK of the queue, never bypass it.
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'second queued' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    const chatFrames = ws.send.mock.calls
      .map((c) => String(c[0]))
      .filter((s) => !s.includes('"kind":"subscribe"'))
    expect(chatFrames).toHaveLength(1)
    expect(JSON.parse(chatFrames[0])).toMatchObject({ message: 'first queued' })
    const row = screen.getByTestId('queued-row')
    expect(row).toHaveAttribute('data-status', 'queued')
    expect(row).toHaveTextContent('second queued')
  })

  it('queue drain renders the promoted message before its first server frame', async () => {
    renderChat()
    const ws = await openSocket()
    await act(async () => {
      startStreaming(ws)
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'jump the queue' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    expect(screen.getByTestId('queued-row')).toHaveTextContent('jump the queue')

    await act(async () => finishStreaming(ws))

    // The next turn has not received a server echo yet.
    const transcript = document.querySelector('[data-testid="chat-messages-container"]')
    expect(transcript).not.toBeNull()
    expect(transcript!.textContent).toContain('jump the queue')

    // The server echo then upgrades the same row instead of duplicating it:
    // still exactly one occurrence of the promoted text after the echo.
    await act(async () => {
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({ kind: 'user_echo', text: 'jump the queue' }),
        }),
      )
    })
    expect(transcript!.textContent?.split('jump the queue').length - 1).toBe(1)
  })
})

describe('ChatPage stop button (#223)', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    clearAllQueuedSends()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    // #561: the gate is deliberately conservative — an unknown id (codey, with
    // this empty catalog) is NOT proven API, so it queues mid-generation. That
    // fallback is what the CLI queue assertions below ride on; the api_agent
    // concurrency test is proven by id alone and needs no catalog.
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
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [] }),
        } as Response
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    clearAllQueuedSends()
    resetConversationThreads()
    resetTurnRegistry()
  })

  // #1096: the stop affordance moved from the composer to the generating
  // agent's transcript row (agent-row-stop). The cancel frame is unchanged.
  it('shows a stop button on the working row while generating and sends cancel_turn on click', async () => {
    renderChat()
    const ws = await openSocket()

    // Idle: no stop affordance and no Running badge (#1371).
    expect(screen.queryByTestId('agent-row-stop')).toBeNull()
    expect(screen.queryByTestId('running-status-badge')).toBeNull()
    expect(screen.queryByTestId('composer-stop')).toBeNull()

    await act(async () => {
      startStreaming(ws)
    })

    // #1371: the badge slot is the standing chrome; the stop stays hidden
    // until it is hovered.
    const badge = screen.getByTestId('running-status-badge')
    expect(badge).toHaveAttribute('data-revealed', 'false')
    // #1684: this is a CLI seat (`kind: 'cli'`, qwen). The turn-phase
    // `tool_status` frames are produced only on the API path
    // (`kind_bases.py` attaches the hooks in `ApiKindBase.run`), so a CLI
    // turn emits no phase — and the badge must therefore stay hidden rather
    // than be faked from `streaming`. The badge *pill* is gone from this
    // assertion on purpose: it is the "a tool call is in flight" mark now,
    // not a second view of the flag that animates the eye-dots.
    expect(screen.queryByTestId('running-badge-pill')).toBeNull()
    expect(badge.querySelector('.loading-spinner')).toBeNull()
    // The eye-dots are the working mark for a plain streaming turn.
    expect(screen.getByTestId('composer-working-indicator')).toBeTruthy()
    const stop = screen.getByTestId('agent-row-stop')
    expect(stop).toHaveAttribute('data-visible', 'false')
    expect(screen.queryByTestId('composer-stop')).toBeNull()

    fireEvent.mouseEnter(badge)
    expect(badge).toHaveAttribute('data-revealed', 'true')
    expect(stop).toHaveAttribute('data-visible', 'true')

    fireEvent.click(stop)
    // #1096/#1097 ADR-017 PR-2: the stop is agent-scoped (no bookend seen
    // yet in this mock, so the registry fallback names the agent only).
    expect(JSON.parse(String(ws.send.mock.calls.map((c) => String(c[0])).find((s) => !s.includes('"kind":"subscribe"')) as string))).toMatchObject({
      type: 'cancel_turn',
      agent: 'codey',
    })
  })

  it('keeps the working-row stop until the generation finishes, then hides it', async () => {
    renderChat()
    const ws = await openSocket()
    await act(async () => {
      startStreaming(ws)
    })
    expect(screen.getByTestId('agent-row-stop')).toBeTruthy()

    await act(async () => {
      finishStreaming(ws)
    })
    await waitFor(() => {
      expect(screen.queryByTestId('agent-row-stop')).toBeNull()
    })
  })

  // #1096 placement: the stop tracks the END of the streaming message, so it
  // must follow the assistant bubble in document order rather than sitting
  // before/beside the avatar at the start of the row.
  it('renders the stop affordance after the assistant bubble content', async () => {
    renderChat()
    const ws = await openSocket()
    await act(async () => {
      startStreaming(ws)
    })

    const bubble = screen.getByTestId('chat-bubble')
    const stop = screen.getByTestId('agent-row-stop')
    const position = bubble.compareDocumentPosition(stop)
    expect(position & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(bubble.contains(stop)).toBe(false)
    expect(screen.getByTestId('agent-row-stop-slot')).toBeInTheDocument()
  })

  it('stop leaves queued sends intact (stop ≠ clear)', async () => {
    renderChat()
    const ws = await openSocket()
    await act(async () => {
      startStreaming(ws)
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'still queued' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    expect(screen.getByTestId('queued-row')).toBeTruthy()

    fireEvent.click(screen.getByTestId('agent-row-stop'))
    expect(JSON.parse(String(ws.send.mock.calls.map((c) => String(c[0])).find((s) => !s.includes('"kind":"subscribe"')) as string))).toMatchObject({
      type: 'cancel_turn',
      agent: 'codey',
    })
    expect(screen.getByTestId('queued-row')).toHaveTextContent('still queued')
  })

  // #1093 (4): the in-input ↵ badge is retired — the queued pill already
  // carries the enter-interrupt hint, and the badge spent composer width.
  it('renders no in-input send hint while a queued send waits (#1093)', async () => {
    renderChat()
    const ws = await openSocket()
    await act(async () => {
      startStreaming(ws)
    })
    expect(screen.queryByTestId('composer-send-hint')).not.toBeInTheDocument()

    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'send me now' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    expect(screen.queryByTestId('composer-send-hint')).not.toBeInTheDocument()
    // No shortcut chip for a typed draft either. The in-input Esc hint is gone
    // from the composer; the Esc BINDING remains and is what actually clears
    // the draft (see `useComposerControls`).
    expect(screen.queryByTestId('composer-clear-hint')).toBeNull()
  })

  it('keeps no send hint across the queue lifecycle (#1093)', async () => {
    renderChat()
    const ws = await openSocket()
    await act(async () => {
      startStreaming(ws)
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'drain me' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    expect(screen.queryByTestId('composer-send-hint')).not.toBeInTheDocument()

    await act(async () => {
      finishStreaming(ws)
    })

    await waitFor(() => {
      expect(screen.queryByTestId('composer-send-hint')).not.toBeInTheDocument()
    })
  })

  it('a fresh draft over a queued send shows no in-input hint', async () => {
    renderChat()
    const ws = await openSocket()
    await act(async () => {
      startStreaming(ws)
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'hold this' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'a fresh draft' },
    })

    expect(screen.queryByTestId('composer-send-hint')).not.toBeInTheDocument()
    expect(screen.queryByTestId('composer-clear-hint')).toBeNull()
  })

  // #561 ask 3: queueing mid-generation is a non-API affordance. API seats
  // take concurrent sends; only the closed-socket transport queue (#167)
  // applies to every kind.
  it('sends concurrently on an API seat mid-generation instead of queueing', async () => {
    renderChat('/chat?blueprint=api_agent')
    const ws = await openSocket()
    await act(async () => {
      startStreaming(ws)
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'concurrent api send' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    expect(ws.send.mock.calls.filter((c) => !String(c[0]).includes('\"kind\":\"subscribe\"'))).toHaveLength(1)
    expect(JSON.parse(String(ws.send.mock.calls.map((c) => String(c[0])).find((s) => !s.includes('"kind":"subscribe"')) as string))).toMatchObject({
      message: 'concurrent api send',
    })
    expect(screen.queryByTestId('queued-row')).not.toBeInTheDocument()
  })

  it('still queues mid-generation on a CLI seat', async () => {
    renderChat()
    const ws = await openSocket()
    await act(async () => {
      startStreaming(ws)
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
      target: { value: 'cli queue' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

    expect(ws.send.mock.calls.filter((c) => !String(c[0]).includes('\"kind\":\"subscribe\"'))).toHaveLength(0)
    expect(screen.getByTestId('queued-row')).toHaveTextContent('cli queue')
  })

  describe('#925 queued sends inside composer', () => {
    it('renders queued sends inside .os-composer extending out of the input card', async () => {
      renderChat()
      const ws = await openSocket()
      await act(async () => {
        startStreaming(ws)
      })
      fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
        target: { value: 'queued inside composer' },
      })
      fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

      const composer = document.querySelector('.os-composer')!
      expect(composer).toBeTruthy()
      expect(within(composer as HTMLElement).getByTestId('queued-send-pane')).toBeTruthy()
      expect(composer).toHaveClass('os-composer--queued')
    })

    it('renders queued sends directly above the reply strip when both exist', async () => {
      renderChat('/chat?blueprint=api_agent')
      const ws = await openSocket()
      await act(async () => {
        startStreaming(ws, 'message-response-1')
      })
      await act(async () => {
        finishStreaming(ws, 'message-response-1', 'Hello there')
      })

      // API seats queue on transport loss, while a reply can still be
      // addressed to an already visible message as the socket recovers.
      await act(async () => { ws.close() })
      fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), {
        target: { value: 'queued message' },
      })
      fireEvent.click(screen.getByRole('button', { name: /^Send$/i }))

      // Arm reply on the prior message
      const bubble = await screen.findByText('Hello there')
      fireEvent.contextMenu(bubble, { clientX: 100, clientY: 100 })
      const replyBtn = await screen.findByTestId('context-menu-reply')
      fireEvent.click(replyBtn)

      const composer = document.querySelector('.os-composer')!
      expect(composer).toBeTruthy()
      const queuedPane = within(composer as HTMLElement).getByTestId('queued-send-pane')
      const replyStrip = within(composer as HTMLElement).getByTestId('composer-reply-strip')
      expect(queuedPane).toBeInTheDocument()
      expect(replyStrip).toBeInTheDocument()

      // Queued pane must sit directly above the reply strip
      expect(queuedPane.compareDocumentPosition(replyStrip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })
  })
})

