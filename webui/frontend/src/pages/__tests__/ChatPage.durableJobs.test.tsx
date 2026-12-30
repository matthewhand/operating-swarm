import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, useNavigate } from 'react-router-dom'
import ChatPage from '../ChatPage'
import { ToastProvider } from '../../components/DaisyUI'
import { resetConversationThreads } from '../../lib/chatMeter'
import { __resetAgentDraftsForTests } from '../../features/chat/usePerAgentDraft'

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
  deliver(payload: unknown) {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(payload) }))
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function SeatNav() {
  const navigate = useNavigate()
  return (
    <>
      <button type="button" onClick={() => { void navigate('/chat?blueprint=other-seat') }}>switch seat</button>
      <button type="button" onClick={() => { void navigate('/chat?blueprint=codey') }}>switch back</button>
      <button type="button" onClick={() => { void navigate('/chat?blueprint=other-seat&session=shared') }}>switch seat, same conversation</button>
      <button type="button" onClick={() => { void navigate('/chat?blueprint=codey&session=other-session') }}>switch conversation, same seat</button>
    </>
  )
}

function renderChat(entry = '/chat?blueprint=codey') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[entry]}>
          <SeatNav />
          <ChatPage />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

type JobRecord = {
  id: string
  request_id: string
  conversation_id: string
  agent_id: string
  status: string
  cancel_requested: boolean
  output_text: string
  error: string
  kind?: string
  trigger?: 'background_tool_completion'
  detail?: Record<string, unknown>
}
type Posted = Record<string, unknown>

/**
 * A fetch that answers the three job endpoints from a per-conversation store and
 * everything else the way ChatPage's other harnesses do. The store is what makes
 * "accepted work reappears on wake" and "the transcript owner is asked again"
 * observable rather than asserted from the component.
 */
function jobServer(overrides: {
  list?: (conversationId: string) => JobRecord[]
  persisted?: boolean
  submit?: (body: Posted) => { job?: JobRecord; response?: Response }
  capabilities?: Record<string, Record<string, { enabled: boolean; reason: string }>>
} = {}) {
  const conversations = new Map<string, JobRecord[]>()
  const cancelled = new Set<string>()
  const posts: Posted[] = []
  const cancels: string[] = []
  const threadReads: string[] = []
  let heldSubmit: { resolve: (response: Response) => void } | null = null

  const setJobs = (conversationId: string, jobs: JobRecord[]) => {
    conversations.set(conversationId, jobs)
  }
  const jobsFor = (conversationId: string) =>
    (overrides.list ? overrides.list(conversationId) : conversations.get(conversationId)) ?? []

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    const method = init?.method ?? 'GET'
    if (path.startsWith('/v1/chat/jobs/') && path.includes('/cancel/')) {
      const id = decodeURIComponent(path.split('/v1/chat/jobs/')[1].split('/')[0])
      cancels.push(id)
      cancelled.add(id)
      const row = [...conversations.values()].flat().find((item) => item.id === id)
      return json({ ...row, cancel_requested: true })
    }
    if (path.startsWith('/v1/chat/jobs/')) {
      const url = new URL(path, 'http://x')
      const conversationId = decodeURIComponent(url.searchParams.get('conversation_id') ?? '')
      const requestId = url.searchParams.get('request_id')
      if (method === 'POST') {
        const body = JSON.parse(init?.body as string) as Posted
        posts.push(body)
        if (heldSubmit) {
          const held = heldSubmit
          heldSubmit = null
          return new Promise<Response>((resolve) => { held.resolve = resolve })
        }
        const answer = overrides.submit?.(body)
        if (answer?.response) return answer.response
        return json(answer?.job ?? {
          id: `job-${posts.length}`,
          request_id: String(body.request_id),
          conversation_id: String(body.conversation_id),
          agent_id: String(body.agent_id),
          status: 'queued',
          cancel_requested: false,
          output_text: '',
          error: '',
        }, 202)
      }
      const rows = jobsFor(conversationId).map((row) => (cancelled.has(row.id) ? { ...row, cancel_requested: true } : row))
      return json({ jobs: requestId ? rows.filter((row) => row.request_id === requestId) : rows })
    }
    if (path.startsWith('/v1/chat/attachments/')) {
      return json({ id: 'attachment-1', name: 'red.png', size: 3, content_type: 'image/png' }, 201)
    }
    if (path.startsWith('/chat/thread/')) {
      threadReads.push(path)
      const { searchParams } = new URL(path, 'http://localhost')
      return json({
        agent_id: searchParams.get('agent'),
        conversation_id: searchParams.get('conversation_id'),
        conversation_persisted: overrides.persisted,
        data: [],
        // One prior exchange, so the row-level Reply action exists and a reply
        // target can be set without reaching into page internals.
        messages: [
          { role: 'user', content: 'earlier question' },
          { role: 'assistant', content: 'earlier answer' },
        ],
        summaries: [],
        has_more: false,
      })
    }
    if (path.startsWith('/v1/cli-agents/')) {
      // A real backend publishes every kind base's declared axes. The control
      // under test reads one of them, so the fixture has to as well.
      return json({
        data: [],
        seat_capabilities: overrides.capabilities ?? {
          api: { background: { enabled: true, reason: 'A durable turn runs on the server.' } },
          cli: { background: { enabled: true, reason: 'A durable turn runs the host CLI.' } },
          remote: { background: { enabled: false, reason: 'Background work is not available for remote seats.' } },
          team: { background: { enabled: false, reason: 'A roster fans a turn out across members.' } },
        },
      })
    }
    return json({ data: [] })
  })
  return {
    fetchMock,
    posts,
    cancels,
    threadReads,
    setJobs,
    holdNextSubmit: () => {
      const slot: { resolve: (response: Response) => void } = { resolve: () => undefined }
      heldSubmit = slot
      return slot
    },
  }
}

const panel = () => screen.getByTestId('durable-chat-jobs')
/** The receipt rows only — the panel's own prose contains words like "running",
 * so a text search over the whole panel would match the explanation instead. */
const jobRows = () => [...panel().querySelectorAll('ul[aria-label="Background work"] li')].map((row) => row.textContent ?? '')
const runButton = () => screen.getByRole('button', { name: /Run in background/i }) as HTMLButtonElement
const composer = () => screen.findByRole('textbox', { name: 'Chat message' })
const jobPaths = (server: ReturnType<typeof jobServer>) =>
  server.fetchMock.mock.calls.map(([path]) => String(path)).filter((path) => path.startsWith('/v1/chat/jobs/'))
const discoveries = (server: ReturnType<typeof jobServer>) =>
  jobPaths(server).filter((path) => path.startsWith('/v1/chat/jobs/?conversation_id='))
const conversationOf = (path: string) =>
  decodeURIComponent(new URL(path, 'http://x').searchParams.get('conversation_id') ?? '')

/** The page's own conversation, read from the discovery the panel issued. */
async function pageConversation(server: ReturnType<typeof jobServer>) {
  await waitFor(() => expect(discoveries(server).length).toBeGreaterThan(0))
  return conversationOf(discoveries(server)[0])
}

async function openBackgroundWork() {
  if (!screen.queryByRole('dialog', { name: 'Background work' })) {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Background work/ })) })
  }
}

async function openChat(showJobs = true) {
  await waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThan(0))
  await act(async () => { MockWebSocket.instances[0]?.open() })
  const field = await screen.findByRole('textbox', { name: 'Chat message' })
  if (showJobs) await openBackgroundWork()
  return field
}

async function type(field: HTMLElement, text: string) {
  await act(async () => { fireEvent.change(field, { target: { value: text } }) })
}

async function goTo(name: 'switch seat' | 'switch back') {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })) })
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)) })
}

async function clickBackground() {
  await openBackgroundWork()
  await waitFor(() => expect(runButton().disabled).toBe(false))
  await act(async () => { fireEvent.click(runButton()) })
}

beforeEach(() => {
  MockWebSocket.instances = []
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)
  __resetAgentDraftsForTests()
  window.localStorage.clear()
  resetConversationThreads()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  cleanup()
  __resetAgentDraftsForTests()
  resetConversationThreads()
})

describe('the chat runs a message in the background on the server', () => {
  it('discovers a server-originated completion wake, labels it and never resubmits its context', async () => {
    const server = jobServer({
      list: (conversation) => [{
        conversation_id: conversation, agent_id: 'codey', id: 'wake-receipt',
        request_id: 'wake-request', status: 'completed', kind: 'api',
        trigger: 'background_tool_completion', cancel_requested: false,
        output_text: 'The detached process returned exit 7.', error: '',
      }],
    })
    vi.stubGlobal('fetch', server.fetchMock)
    renderChat('/chat?blueprint=codey&session=fixture-wake')
    await openChat()
    await waitFor(() => expect(jobRows().join(' ')).toContain('Background tool completion'))
    expect(jobRows().join(' ')).toContain('The detached process returned exit 7.')
    expect(server.posts).toHaveLength(0)
    expect(server.cancels).toHaveLength(0)
  })
  it('keeps interrupted receipt identifiers readable across reload without repeating the request (#2697)', async () => {
    const server = jobServer({
      list: (conversation) => [{
        conversation_id: conversation, agent_id: 'codey', id: 'test-job-unique',
        request_id: 'test-request-unique', status: 'interrupted', kind: 'cli',
        cancel_requested: true, output_text: '', error: 'Worker stopped responding. This job was not replayed.',
      }],
    })
    vi.stubGlobal('fetch', server.fetchMock)
    for (const attempt of [1, 2]) {
      const view = renderChat('/chat?blueprint=codey&session=fixture-review')
      await openChat()
      const summary = await screen.findByText('Receipt details')
      fireEvent.click(summary)
      expect(summary.closest('details')).toHaveAttribute('open')
      expect(jobRows()).toHaveLength(1)
      for (const value of ['test-job-unique', 'test-request-unique', 'fixture-review', 'codey']) {
        expect(screen.getByText(value, { selector: 'dd' })).toBeVisible()
      }
      expect(jobRows()[0]).toContain('interrupted')
      expect(jobRows()[0]).toContain('Stop was requested but not confirmed.')
      expect(jobRows()[0]).not.toContain('completed')
      expect(screen.queryByRole('button', { name: 'Request stop' })).toBeNull()
      expect(discoveries(server).length).toBeGreaterThanOrEqual(attempt)
      expect(server.posts).toHaveLength(0)
      expect(server.cancels).toHaveLength(0)
      view.unmount()
    }
  })

  it('does not probe a fresh draft from shared preview and offers normal sign-in', async () => {
    const server = jobServer({ persisted: false })
    vi.stubGlobal('fetch', server.fetchMock)
    renderChat('/chat?blueprint=api_agent')
    await openChat()
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', expect.stringContaining('/accounts/login/'))
    expect(runButton()).toBeDisabled()
    expect(jobPaths(server)).toHaveLength(0)
  })

  it('keeps background work behind one composer icon instead of a labelled header row', async () => {
    const server = jobServer()
    vi.stubGlobal('fetch', server.fetchMock)
    renderChat()
    await openChat(false)
    await pageConversation(server)

    const trigger = screen.getByRole('button', { name: 'Background work' })
    expect(trigger.closest('form.os-composer-wrap')).toBeTruthy()
    expect(trigger.textContent).toBe('')
    expect(trigger.querySelector('svg')).toBeTruthy()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('dialog', { name: 'Background work' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Run in background/i })).toBeNull()
    expect(screen.queryByText('Run this message in the background')).toBeNull()

    trigger.focus()
    await openBackgroundWork()
    const dialog = screen.getByRole('dialog', { name: 'Background work' })
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    await act(async () => { fireEvent(dialog, new Event('cancel', { bubbles: false, cancelable: true })) })
    expect(screen.queryByRole('dialog', { name: 'Background work' })).toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(server.posts).toHaveLength(0)
    expect(server.cancels).toHaveLength(0)
  })

  it('continues showing active work on the compact icon after its panel closes', async () => {
    const server = jobServer({
      submit: (body) => {
        const job: JobRecord = {
          id: 'background-icon-job',
          request_id: String(body.request_id),
          conversation_id: String(body.conversation_id),
          agent_id: String(body.agent_id),
          status: 'queued',
          cancel_requested: false,
          output_text: '',
          error: '',
        }
        server.setJobs(job.conversation_id, [job])
        return { job }
      },
    })
    vi.stubGlobal('fetch', server.fetchMock)
    renderChat()
    const field = await openChat()
    await pageConversation(server)
    await type(field, 'work while this panel is closed')
    await clickBackground()
    await waitFor(() => expect(server.posts).toHaveLength(1))
    const trigger = screen.getByRole('button', { name: 'Background work (1 active)' })
    expect(trigger.getAttribute('data-active')).toBe('true')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Close background work' })) })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(trigger.getAttribute('data-active')).toBe('true')
    expect(server.cancels).toHaveLength(0)
    await openBackgroundWork()
    expect(jobRows().join(' ')).toContain('queued')
    expect(server.posts).toHaveLength(1)
  })

  it('offers the action and prepares exactly what Send would have sent', async () => {
    const server = jobServer()
    vi.stubGlobal('fetch', server.fetchMock)
    renderChat()
    const field = await openChat()
    const conversation = await pageConversation(server)

    // The per-message action is inside the panel opened from the composer.
    expect(panel()).toBeTruthy()
    expect(runButton()).toBeTruthy()

    await type(field, 'Summarise the incident report')
    await clickBackground()
    await waitFor(() => expect(server.posts).toHaveLength(1))
    const posted = server.posts[0]

    // The conversation is the page's own canonical one, discovered by the panel
    // rather than invented here.
    expect(posted.conversation_id).toBe(conversation)
    expect(posted.input).toBe('Summarise the incident report')
    expect(posted.model).toBe('codey')
    expect(posted.agent_id).toBe('codey')
    expect(typeof posted.request_id).toBe('string')

    // The live path is the reference, not this test's expectation: send the same
    // text over the socket and compare the two payloads.
    const socket = MockWebSocket.instances[0]!
    socket.send.mockClear()
    await type(field, 'Summarise the incident report')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Send$/i })) })
    await waitFor(() => expect(socket.send).toHaveBeenCalled())
    const frame = JSON.parse(socket.send.mock.calls[0][0] as string) as {
      message: string
      blueprint?: string
      params?: Record<string, unknown>
    }
    expect(posted.input).toBe(frame.message)
    expect(posted.model).toBe(frame.blueprint)
    expect(posted.agent_id).toBe(frame.blueprint)
    expect(posted.params ?? {}).toEqual(frame.params ?? {})
    // A background run is one HTTP submission, never a socket turn.
    expect(server.posts).toHaveLength(1)
  })

  it("keeps the draft and shows the server's own refusal when it declines", async () => {
    const server = jobServer({
      submit: () => ({ response: json({ detail: 'Background chat currently supports API seats only.' }, 400) }),
    })
    vi.stubGlobal('fetch', server.fetchMock)
    renderChat()
    const field = await openChat()
    await pageConversation(server)
    await type(field, 'run this for a while')
    await clickBackground()

    await screen.findByText('Background chat currently supports API seats only.')
    expect((field as HTMLTextAreaElement).value).toBe('run this for a while')
    // The submission is never repeated on its own.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)) })
    expect(server.posts).toHaveLength(1)
  })

  it('releases only the draft that was accepted, and never a newer one', async () => {
    const server = jobServer()
    vi.stubGlobal('fetch', server.fetchMock)
    renderChat()
    const field = await openChat()
    await pageConversation(server)
    await type(field, 'accepted text')
    await clickBackground()
    await waitFor(() => expect(server.posts).toHaveLength(1))
    await waitFor(() => expect((field as HTMLTextAreaElement).value).toBe(''))

    // Second run: the operator keeps typing while the receipt is in flight.
    await type(field, 'typed while waiting')
    const held = server.holdNextSubmit()
    await act(async () => { fireEvent.click(runButton()) })
    await waitFor(() => expect(server.posts).toHaveLength(2))
    expect(server.posts[1].input).toBe('typed while waiting')
    await type(field, 'typed while waiting, then edited')
    await act(async () => {
      held.resolve(json({
        id: 'job-2',
        request_id: server.posts[1].request_id,
        conversation_id: server.posts[1].conversation_id,
        agent_id: server.posts[1].agent_id,
        status: 'queued',
        cancel_requested: false,
        output_text: '',
        error: '',
      }, 202))
      await new Promise((resolve) => setTimeout(resolve, 40))
    })
    // The accepted text was 'typed while waiting'; the edit landed after it, so
    // the newer draft is the operator's and stays where it is.
    expect((field as HTMLTextAreaElement).value).toBe('typed while waiting, then edited')
  })

  it('leaves a live streaming turn owning the conversation', async () => {
    const server = jobServer()
    vi.stubGlobal('fetch', server.fetchMock)
    renderChat()
    const field = await openChat()
    await pageConversation(server)
    const socket = MockWebSocket.instances[0]!
    await type(field, 'live first')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Send$/i })) })
    await waitFor(() => expect(socket.send).toHaveBeenCalled())

    await act(async () => { socket.deliver({ type: 'assistant_start', id: 'assistant-1' }) })
    await waitFor(() => expect(screen.getByTestId('durable-chat-jobs-reason').textContent).toMatch(/live turn is streaming/i))

    await type(field, 'background instead')
    expect(runButton().disabled).toBe(true)
    const sendsBefore = socket.send.mock.calls.length
    await act(async () => { fireEvent.click(runButton()) })
    expect(server.posts).toHaveLength(0)
    // The live path is untouched by the panel being on screen.
    expect(socket.send.mock.calls.length).toBe(sendsBefore)
  })

  it('refuses locally where this view owns no canonical conversation', async () => {
    const server = jobServer()
    vi.stubGlobal('fetch', server.fetchMock)
    renderChat('/chat?remote=some-remote')
    await openChat(false)
    expect(screen.queryByRole('button', {name:/^Background work/})).toBeNull()
    expect(screen.queryByTestId('durable-chat-jobs-reason')).toBeNull()
    expect(screen.queryByRole('button', { name: /Run in background/i })).toBeNull()
    // Nothing was asked of the server: this page holds no conversation to run.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)) })
    expect(server.posts).toHaveLength(0)
    expect(jobPaths(server)).toHaveLength(0)
  })

  it('stops asking while hidden, rediscovers on wake, and never cancels', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const server = jobServer()
    vi.stubGlobal('fetch', server.fetchMock)
    renderChat()
    await openChat()
    const conversation = await pageConversation(server)
    const before = discoveries(server).length

    act(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(20000) })
    expect(discoveries(server)).toHaveLength(before)
    expect(server.cancels).toHaveLength(0)

    // The worker finished while the page was away. Nothing local knows that.
    server.setJobs(conversation, [{
      id: 'job-woken',
      request_id: 'request-woken',
      conversation_id: conversation,
      agent_id: 'codey',
      status: 'completed',
      cancel_requested: false,
      output_text: 'The report says the valve failed first.',
      error: '',
      kind: 'api',
      detail: { side_effect: 'none', replay: 'unsafe' },
    }])
    act(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(40) })

    expect(discoveries(server).length).toBeGreaterThan(before)
    expect(jobRows().join(' ')).toContain('The report says the valve failed first.')
    // The receipt's own kind and side-effect class are reported, not inferred.
    expect(jobRows().join(' ')).toContain('api')
    expect(jobRows().join(' ')).toContain('no side effect outside this chat')
    // Hiding the page cannot cancel accepted work.
    expect(server.cancels).toHaveLength(0)
    // And the completed answer is shown by the transcript owner rather than
    // invented here: the page re-read the canonical thread once the run settled.
    await waitFor(() => expect(server.threadReads.some((path) => path.includes('flush=1'))).toBe(true))
  })

  it('refuses attachments on the supported path instead of dropping them', async () => {
    const server = jobServer()
    vi.stubGlobal('fetch', server.fetchMock)
    renderChat()
    const field = await openChat()
    await pageConversation(server)

    const png = new File([new Uint8Array([1, 2, 3])], 'red.png', { type: 'image/png' })
    fireEvent.paste(field, {
      clipboardData: {
        files: [png],
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => png }],
        types: ['Files'],
      },
    })
    await screen.findByRole('list', { name: 'Attached files' })
    await type(field, 'look at this')

    expect(screen.getByTestId('durable-chat-jobs-reason').textContent).toMatch(/Attachments cannot run in the background/i)
    expect(runButton().disabled).toBe(true)
    await act(async () => { fireEvent.click(runButton()) })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)) })
    expect(server.posts).toHaveLength(0)

    // The supported path still carries the attachment, so the refusal cost the
    // operator nothing but the background option.
    const socket = MockWebSocket.instances[0]!
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Send$/i })) })
    await waitFor(() => expect(socket.send).toHaveBeenCalled())
    const sent = socket.send.mock.calls
      .map(([frame]) => String(frame))
      .find((frame) => !frame.includes('"kind":"subscribe"'))
    expect(JSON.parse(sent as string)).toMatchObject({ attachments: ['attachment-1'] })
  })

  it('asks for a stop, reports it as a request, and scopes it to its own conversation', async () => {
    const server = jobServer()
    vi.stubGlobal('fetch', server.fetchMock)
    renderChat()
    await openChat()
    const conversation = await pageConversation(server)
    server.setJobs(conversation, [{
      id: 'job-running',
      request_id: 'request-running',
      conversation_id: conversation,
      agent_id: 'codey',
      status: 'running',
      cancel_requested: false,
      output_text: '',
      error: '',
    }])
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await waitFor(() => expect(jobRows().join(' ')).toContain('running'))

    const stop = screen.getByRole('button', { name: /Request stop/i })
    await act(async () => { fireEvent.click(stop) })
    await waitFor(() => expect(server.cancels).toEqual(['job-running']))
    // A requested stop is not a confirmed one, so the copy has to say it waits.
    await waitFor(() => expect(jobRows().join(' ')).toMatch(/Stop requested .* waiting for the worker/))

    // Moving to another seat leaves the running job alone: its row, its stopping
    // state and any error belong to the conversation that asked for it.
    await goTo('switch seat')
    await waitFor(() => expect(jobRows()).toHaveLength(0))
    expect(server.cancels).toEqual(['job-running'])
    expect(jobRows().join(' ')).not.toMatch(/Stop requested/)
  })

  it('scopes the release to the conversation even when the seat is unchanged', async () => {
    // The mirror of the seat case: `?session=` moves the conversation under one
    // seat. The seat guard passes here, so only the conversation check can hold.
    const server = jobServer()
    vi.stubGlobal('fetch', server.fetchMock)
    renderChat('/chat?blueprint=codey&session=shared')
    let field = await openChat()
    await pageConversation(server)
    await type(field, 'shared words')

    const held = server.holdNextSubmit()
    await clickBackground()
    await waitFor(() => expect(server.posts).toHaveLength(1))

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'switch conversation, same seat' })) })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)) })
    field = await composer()
    await type(field, 'shared words')

    await act(async () => {
      held.resolve(json({
        id: 'job-same-seat',
        request_id: server.posts[0].request_id,
        conversation_id: server.posts[0].conversation_id,
        agent_id: server.posts[0].agent_id,
        status: 'queued',
        cancel_requested: false,
        output_text: '',
        error: '',
      }, 202))
      await new Promise((resolve) => setTimeout(resolve, 40))
    })
    // Same seat, same words, different conversation: still the operator's text.
    expect((field as HTMLTextAreaElement).value).toBe('shared words')
  })

  it('keeps a reply target the operator set while the receipt was in flight', async () => {
    // A reply target is part of the text that was SENT, so it is part of the
    // identity of the submission. Clearing it on accept would silently retarget
    // the next message — and the draft text itself would look unchanged.
    const server = jobServer()
    vi.stubGlobal('fetch', server.fetchMock)
    renderChat()
    const field = await openChat()
    await pageConversation(server)
    const replies = await screen.findAllByTestId('message-reply-action')
    await act(async () => { fireEvent.click(replies[replies.length - 1]) })
    await type(field, 'answer the reply')
    expect(screen.getByTestId('composer-reply-strip')).toBeTruthy()

    const held = server.holdNextSubmit()
    await clickBackground()
    await waitFor(() => expect(server.posts).toHaveLength(1))
    // The quoted text really is inside the submitted message, so this is the
    // same request Send would have sent.
    expect(server.posts[0].input).toContain('earlier answer')

    // Now the operator retargets the reply to a DIFFERENT message while the
    // receipt is still in flight. That is the case a guard on the submitted text
    // cannot see: the draft is unchanged and only the quoted target moved, so an
    // unguarded release would silently discard the new target.
    const again = screen.getAllByTestId('message-reply-action')
    await act(async () => { fireEvent.click(again[0]) })
    await waitFor(() => expect(screen.getByTestId('composer-reply-strip').textContent).toContain('earlier question'))

    await act(async () => {
      held.resolve(json({
        id: 'job-reply',
        request_id: server.posts[0].request_id,
        conversation_id: server.posts[0].conversation_id,
        agent_id: server.posts[0].agent_id,
        status: 'queued',
        cancel_requested: false,
        output_text: '',
        error: '',
      }, 202))
      await new Promise((resolve) => setTimeout(resolve, 40))
    })
    // Nothing is released: the draft the operator now means is a different one
    // (same words, different quote), so accepting the earlier submission must
    // not clear either the text or the target they are still composing.
    expect((field as HTMLTextAreaElement).value).toBe('answer the reply')
    expect(screen.getByTestId('composer-reply-strip').textContent).toContain('earlier question')
  })

  it('scopes the release to the seat even when the conversation id is shared', async () => {
    // `?session=` pins the conversation, so switching seats here keeps the same
    // conversationId. Only the SEAT identity separates the two drafts, which is
    // exactly the case a conversation-only guard would get wrong.
    const server = jobServer()
    vi.stubGlobal('fetch', server.fetchMock)
    renderChat('/chat?blueprint=codey&session=shared')
    let field = await openChat()
    const conversation = await pageConversation(server)
    await type(field, 'shared words')
    await type(field, 'shared words')

    const held = server.holdNextSubmit()
    await clickBackground()
    await waitFor(() => expect(server.posts).toHaveLength(1))
    expect(server.posts[0].conversation_id).toBe(conversation)

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'switch seat, same conversation' })) })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)) })
    field = await composer()
    await type(field, 'shared words')

    await act(async () => {
      held.resolve(json({
        id: 'job-shared',
        request_id: server.posts[0].request_id,
        conversation_id: server.posts[0].conversation_id,
        agent_id: server.posts[0].agent_id,
        status: 'queued',
        cancel_requested: false,
        output_text: '',
        error: '',
      }, 202))
      await new Promise((resolve) => setTimeout(resolve, 40))
    })
    // The conversation really is the same one; only the seat moved.
    expect((field as HTMLTextAreaElement).value).toBe('shared words')
  })

  it('never clears another seat draft even when the text is identical', async () => {
    // The trap this guards: the panel compares the draft TEXT, and `setInput`
    // writes the ACTIVE seat's slot. Two seats holding the same words pass a
    // text comparison, so a text-only guard would erase the seat the operator
    // moved to while the receipt was in flight.
    const server = jobServer()
    vi.stubGlobal('fetch', server.fetchMock)
    renderChat()
    let field = await openChat()
    await pageConversation(server)
    await type(field, 'shared words')
    await goTo('switch seat')
    field = await composer()
    await type(field, 'shared words')
    await goTo('switch back')
    field = await composer()
    expect((field as HTMLTextAreaElement).value).toBe('shared words')

    const held = server.holdNextSubmit()
    await clickBackground()
    await waitFor(() => expect(server.posts).toHaveLength(1))
    await goTo('switch seat')
    field = await composer()
    expect((field as HTMLTextAreaElement).value).toBe('shared words')

    await act(async () => {
      held.resolve(json({
        id: 'job-late',
        request_id: server.posts[0].request_id,
        conversation_id: server.posts[0].conversation_id,
        agent_id: server.posts[0].agent_id,
        status: 'queued',
        cancel_requested: false,
        output_text: '',
        error: '',
      }, 202))
      await new Promise((resolve) => setTimeout(resolve, 40))
    })
    // The other seat's identically-worded draft is the operator's own work.
    expect((field as HTMLTextAreaElement).value).toBe('shared words')
    // Returning to the accepted seat releases nothing retroactively either: the
    // release belongs to the moment of acceptance. (The accepting path itself is
    // covered by "releases only the draft that was accepted".)
    await goTo('switch back')
    expect(((await composer()) as HTMLTextAreaElement).value).toBe('shared words')
  })
  it('offers nothing, and says why, when the seat declares no background work', async () => {
    const server = jobServer({
      capabilities: {
        api: { background: { enabled: false, reason: 'A roster fans a turn out across members.' } },
      },
    })
    vi.stubGlobal('fetch', server.fetchMock)
    renderChat()
    const field = await openChat()
    await type(field, 'try the background')
    await waitFor(() => expect(runButton().disabled).toBe(true))
    expect(screen.getByTestId('durable-chat-jobs-reason').textContent).toContain(
      'A roster fans a turn out across members.',
    )
    // Nothing was offered, so nothing was sent **and nothing was polled**:
    // a control that is closed does not go looking for receipts either.
    expect(discoveries(server)).toHaveLength(0)
    await act(async () => { fireEvent.click(runButton()) })
    expect(server.posts).toHaveLength(0)
  })

  it('stays closed when the backend publishes no declaration at all', async () => {
    const server = jobServer({ capabilities: {} })
    vi.stubGlobal('fetch', server.fetchMock)
    renderChat()
    const field = await openChat()
    await type(field, 'try the background')
    await waitFor(() => expect(runButton().disabled).toBe(true))
    expect(screen.getByTestId('durable-chat-jobs-reason').textContent).toContain(
      'Background work is not declared',
    )
    expect(discoveries(server)).toHaveLength(0)
    expect(server.posts).toHaveLength(0)
  })
})
