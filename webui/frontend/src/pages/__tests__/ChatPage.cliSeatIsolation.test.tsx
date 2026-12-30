/**
 * `?blueprint=cli_agent&cli=<name>` is two ids, and they are not interchangeable.
 *
 * The rail row and the turn lock are `<cli>_agent`. The socket writes the
 * transcript under the blueprint `cli_agent`. Hydrating with the rail id asks
 * for a different seat than the one that owns the rows, and the reload comes
 * back empty.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import ChatPage from '../ChatPage'
import { ToastProvider } from '../../components/DaisyUI'
import { resetConversationThreads } from '../../lib/chatMeter'
import { AGENT_DROPDOWNS_STORAGE_KEY } from '../../lib/agentSettings'
import { peekConversationIdForAgent, rememberVerifiedAgentConversation } from '../../lib/agentChat'
import { __resetRailPreviewScopeForTests } from '../../lib/railPreviewScope'
import { sidebarHref } from '../../features/sidebar/rows'

const OWNER = 'a'.repeat(64)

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

const SAVED = 'saved under the cli_agent blueprint'
const PROJECT = 'project-agy'
const PROJECT_CID = 'seeded-project-conversation'
const PROJECT_MESSAGE = 'AGY project transcript'
const LINKED_CID = 'older-project-conversation'
const LINKED_MESSAGE = 'Older project transcript'

function okJson(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response
}

function makeServer() {
  const threadAgents: string[] = []
  const threadConversations: string[] = []
  const stub = vi.fn().mockImplementation(async (input: RequestInfo) => {
    const url = String(input)
    if (url.includes(`/v1/agents/${PROJECT}/sessions/`)) {
      const requestedId = new URL(url, 'http://localhost').searchParams.get('conversation_id')
      return okJson({
        agent_id: PROJECT,
        default_conversation_id: PROJECT_CID,
        default_cli: 'kilocode',
        ...(requestedId === LINKED_CID ? { conversation_id: LINKED_CID, conversation_cli: 'opencode' } : {}),
        sessions: [{ id: 'newer-unrelated-conversation' }, { id: PROJECT_CID }, { id: LINKED_CID }],
      })
    }
    if (url.includes('/chat/thread/')) {
      const params = new URL(url, 'http://localhost').searchParams
      const agent = params.get('agent') ?? ''
      const conversationId = params.get('conversation_id') ?? ''
      threadAgents.push(agent)
      threadConversations.push(conversationId)
      const message = agent === 'cli_agent' ? SAVED : agent === PROJECT && {
        [PROJECT_CID]: PROJECT_MESSAGE, [LINKED_CID]: LINKED_MESSAGE,
      }[conversationId]
      return okJson({
        agent_id: agent,
        conversation_id: conversationId,
        rail_cache_scope: OWNER,
        kind: agent === 'cli_agent' || agent === PROJECT ? 'cli' : 'api',
        messages: message ? [{ role: 'user', content: message, ts: '2026-01-01T00:00:00.000Z' }] : [],
        summaries: [],
      })
    }
    if (url.includes('/settings/')) {
      return okJson({ agent_id: 'cli_agent', new_chat_per_task: false, use_suggestions: false })
    }
    return okJson({
      data: [{ id: 'cli_agent', name: 'CLI agent', description: 'Host CLIs' }],
    })
  })
  return { stub, threadAgents, threadConversations }
}

function renderCliChat(initialEntry: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          <nav>
            <Link to="/chat?blueprint=cli_agent&cli=claude">Go claude</Link>
            <Link to={sidebarHref({ id: PROJECT, kind: 'design', cli: 'agy' })}>Open project</Link>
          </nav>
          <Routes>
            <Route path="/chat" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

function sendProjectTurn() {
  const composer = screen.getByRole('textbox', { name: 'Chat message' })
  fireEvent.change(composer, { target: { value: 'Continue the project' } })
  fireEvent.submit(composer.closest('form')!)
  const socket = MockWebSocket.instances.at(-1)!
  return socket.send.mock.calls.map(([payload]) => JSON.parse(payload))
    .find(({ message }) => message === 'Continue the project')
}

async function openLatestSocket(): Promise<void> {
  await waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThan(0))
  await act(async () => {
    MockWebSocket.instances[MockWebSocket.instances.length - 1]?.open()
  })
}

describe('cli_agent transcript owner', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
    window.localStorage.clear()
    __resetRailPreviewScopeForTests(OWNER)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    resetConversationThreads()
    window.localStorage.clear()
    __resetRailPreviewScopeForTests(OWNER)
  })

  it.each([null, 'stale-browser-conversation'])('opens the server default for a project with local CID %s', async (localCid) => {
    if (localCid) {
      rememberVerifiedAgentConversation(PROJECT, localCid, OWNER)
      window.localStorage.setItem(AGENT_DROPDOWNS_STORAGE_KEY, JSON.stringify({
        [PROJECT]: { cli: 'agy', model: 'agy-only-model', effort: 'high' },
      }))
    }
    const server = makeServer()
    vi.stubGlobal('fetch', server.stub)

    renderCliChat('/chat?blueprint=cli_agent&cli=codex')
    expect(peekConversationIdForAgent(PROJECT)).toBe(localCid)
    const avatar = screen.getByRole('link', { name: 'Open project' })
    expect(avatar).toHaveAttribute('href', `/chat?blueprint=${PROJECT}`)
    fireEvent.click(avatar)

    expect(await screen.findByText(PROJECT_MESSAGE)).toBeInTheDocument()
    expect(peekConversationIdForAgent(PROJECT)).toBe(PROJECT_CID)
    expect(server.threadConversations.filter((_, index) => server.threadAgents[index] === PROJECT))
      .toEqual([PROJECT_CID])
    expect(screen.queryByTestId('routing-pill-agent')).toBeNull()
    await openLatestSocket()
    const sent = sendProjectTurn()
    expect(sent).toMatchObject({ blueprint: PROJECT, params: { cli: 'kilocode' } })
    expect(sent.params).not.toHaveProperty('model')
    expect(sent.params).not.toHaveProperty('effort')
  })

  it('keeps an explicit CLI on a project link', async () => {
    vi.stubGlobal('fetch', makeServer().stub)
    renderCliChat(`/chat?blueprint=${PROJECT}&cli=agy`)

    expect(await screen.findByText(PROJECT_MESSAGE)).toBeInTheDocument()
    await openLatestSocket()
    expect(sendProjectTurn()).toMatchObject({ blueprint: PROJECT, params: { cli: 'agy' } })
  })

  it('resolves the CLI for the exact linked conversation', async () => {
    const server = makeServer()
    vi.stubGlobal('fetch', server.stub)
    renderCliChat(`/chat?blueprint=${PROJECT}&session=${LINKED_CID}`)

    expect(await screen.findByText(LINKED_MESSAGE)).toBeInTheDocument()
    expect(server.threadConversations).toEqual([LINKED_CID])
    await openLatestSocket()
    expect(sendProjectTurn()).toMatchObject({ blueprint: PROJECT, params: { cli: 'opencode' } })
  })

  it('shows an error for a missing linked conversation', async () => {
    const server = makeServer()
    vi.stubGlobal('fetch', server.stub)
    renderCliChat(`/chat?blueprint=${PROJECT}&session=unavailable`)

    expect(await screen.findByRole('alert')).toHaveTextContent('Project conversation is unavailable.')
    expect(server.threadConversations).toEqual([])
  })

  it('reloads each CLI transcript from cli_agent and keeps the conversation ids apart', async () => {
    const server = makeServer()
    vi.stubGlobal('fetch', server.stub)

    renderCliChat('/chat?blueprint=cli_agent&cli=codex')
    await openLatestSocket()

    expect(await screen.findByText(SAVED)).toBeInTheDocument()
    await waitFor(() => {
      expect(server.threadAgents.length).toBeGreaterThan(0)
    })
    expect(server.threadAgents.every((agent) => agent === 'cli_agent')).toBe(true)

    const codexConversation = peekConversationIdForAgent('codex_agent')
    expect(codexConversation).toBeTruthy()
    expect(server.threadConversations).toContain(codexConversation)

    fireEvent.click(screen.getByRole('link', { name: 'Go claude' }))
    await openLatestSocket()
    expect(await screen.findByText(SAVED)).toBeInTheDocument()

    const claudeConversation = peekConversationIdForAgent('claude_agent')
    expect(claudeConversation).toBeTruthy()
    expect(claudeConversation).not.toBe(codexConversation)
    expect(server.threadAgents.every((agent) => agent === 'cli_agent')).toBe(true)
    expect(server.threadConversations).toContain(claudeConversation)
  })
})
