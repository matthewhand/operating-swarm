import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AddRemoteForm, RemoteOperatePane } from '../RemotesSettings'
import { ToastProvider } from '../DaisyUI'
import * as api from '../../lib/api'

function renderPane(remote: { id: string; label: string; base_url: string; kind?: string } = { id: 'omb', label: 'OpenMousBot', base_url: 'http://localhost:8000' }) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })

  return render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <RemoteOperatePane remote={remote as any} />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

describe('RemotesSettings RemoteOperatePane (REQ-131)', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    // #453: the pane lists on mount, so every case needs a stub or it would hit
    // the real API. Cases that assert specific rows re-spy with their own data.
    vi.spyOn(api, 'operateRemote').mockResolvedValue({
      remote: 'stub',
      op: 'list',
      ok: true,
      detail: 'stub list',
      data: { bots: [] },
    } as any)
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('requires explicit selection from listed AnythingLLM sessions', async () => {
    vi.spyOn(api, 'operateRemote').mockResolvedValue({
      remote: 'anythingllm',
      op: 'list',
      ok: true,
      detail: 'listed 2 AnythingLLM thread(s) across 1 workspace(s)',
      data: {
        sessions: [
          { id: 'demo-bastion:thread-1', title: 'latest hacker news?' },
          { id: 'demo-bastion:thread-2', title: 'onboarding docs' },
        ],
        source: 'anythingllm',
      },
    })

    renderPane({
      id: 'anythingllm',
      label: 'AnythingLLM',
      base_url: 'http://127.0.0.1:3001',
    } as any)

    fireEvent.click(screen.getByRole('button', { name: /^list$/i }))

    await waitFor(() => {
      expect(screen.getByText(/latest hacker news\?/i)).toBeInTheDocument()
      expect(screen.getByText(/onboarding docs/i)).toBeInTheDocument()
      expect(screen.getByLabelText('Target')).toHaveValue('')
    })
    fireEvent.click(screen.getByRole('button', { name: /latest hacker news/i }))
    expect(screen.getByLabelText('Target')).toHaveValue('demo-bastion:thread-1')
  })

  it('keeps direct drafts and send eligibility with the selected bot on a named connection', async () => {
    const operate = vi.spyOn(api, 'operateRemote').mockResolvedValue({
      remote: 'desk-west', op: 'list', ok: true, detail: 'ready',
      data: { bots: [{ id: 'west-a', name: 'Alpha' }, { id: 'west-b', name: 'Beta' }] },
    })
    const remote = { id: 'desk-west', kind: 'omb', label: 'West', base_url: 'http://localhost:8000' }
    renderPane(remote)
    const alpha = await screen.findByRole('button', { name: /Alpha/ })
    const beta = screen.getByRole('button', { name: /Beta/ })
    const target = screen.getByLabelText('Bot id')
    const input = screen.getByPlaceholderText('Message to send')
    const form = input.closest('form')!
    expect(target).toHaveValue('')
    expect(form.querySelector('button[type="submit"]')).toBeDisabled()
    fireEvent.click(alpha)
    fireEvent.change(input, { target: { value: 'alpha only' } })
    fireEvent.click(beta)
    expect(input).toHaveValue('')
    fireEvent.submit(form)
    fireEvent.change(target, { target: { value: 'no-longer-listed' } })
    fireEvent.change(input, { target: { value: 'unavailable' } })
    fireEvent.submit(form)
    fireEvent.click(alpha)
    expect(input).toHaveValue('alpha only')
    fireEvent.submit(form)
    await waitFor(() => expect(operate.mock.calls.filter(([, req]) => req.op === 'send')).toHaveLength(1))
    expect(operate.mock.calls.find(([, req]) => req.op === 'send')?.[1]).toMatchObject({
      prompt: 'alpha only', target: 'west-a',
    })
  })

  it('holds named bot controls through a pending native model change', async () => {
    let finish!: () => void
    const barrier = new Promise<void>(resolve => { finish = resolve })
    const operate = vi.spyOn(api, 'operateRemote').mockImplementation(async (remote, request) => {
      let data: unknown = { bots: [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }] }
      if (request.op === 'list-threads') data = { bot_id: 'a', threads: [] }
      if (request.op === 'bot-models') {
        data = { bot_id: 'a', models: ['current', 'next'], current: 'current', editable: true, view: 'fixture' }
      }
      if (request.op === 'set-bot-model') {
        await barrier
        data = { bot_id: 'a', current: 'next' }
      }
      return { remote, op: request.op, ok: true, detail: 'ready', data }
    })
    renderPane({ id: 'desk-west', kind: 'omb', label: 'West', base_url: 'https://example.invalid' })
    fireEvent.click(await screen.findByRole('button', { name: /^Alpha$/ }))
    const input = screen.getByPlaceholderText('Message to send')
    fireEvent.change(input, { target: { value: 'pending draft' } })
    const details = screen.getByText('Native threads').closest('details')!
    details.open = true
    fireEvent(details, new Event('toggle'))
    fireEvent.click(screen.getByRole('button', { name: 'Bot model' }))
    fireEvent.change(await screen.findByLabelText('Bot model'), { target: { value: 'next' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply to this bot' }))
    expect(screen.getByRole('button', { name: /^Beta$/ })).toBeDisabled()
    expect(screen.getByLabelText('Bot id')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'List bots' })).toBeDisabled()
    const submit = input.closest('form')!.querySelector('button[type="submit"]')!
    expect(submit).toBeDisabled()
    fireEvent.click(submit)
    fireEvent.submit(input.closest('form')!)
    expect(operate.mock.calls.some(([, req]) => req.op === 'send')).toBe(false)
    finish()
    await screen.findByText('Bot model confirmed · next')
    // Wait for scheduled mutations before checking that Enter stayed blocked.
    expect(operate.mock.calls.some(([, req]) => req.op === 'send')).toBe(false)
    expect(screen.getByLabelText('Bot id')).toBeEnabled()
    expect(input).toHaveValue('pending draft')
  })

  it('renders List bots button and stops spinner on success', async () => {
    vi.spyOn(api, 'operateRemote').mockResolvedValue({
      remote: 'omb',
      op: 'list',
      ok: true,
      detail: 'OpenMousBot listed 2 bot(s) via GET /api/bots',
      data: { bots: [{ id: 'bot-1', name: 'Alpha Bot' }, { id: 'bot-2', name: 'Beta Bot' }] },
    })

    renderPane()

    const listBtn = screen.getByRole('button', { name: /list bots/i })
    expect(listBtn).toBeInTheDocument()

    fireEvent.click(listBtn)

    await waitFor(() => {
      expect(screen.getByText(/Alpha Bot/i)).toBeInTheDocument()
      expect(screen.getByText(/Beta Bot/i)).toBeInTheDocument()
      expect(listBtn).not.toHaveAttribute('aria-busy', 'true')
    })
  })

  it('stops spinner and renders error alert when list times out or fails', async () => {
    vi.spyOn(api, 'operateRemote').mockRejectedValue(
      new Error('OpenMousBot list operation timed out after 12s. Remote server is slow or hung.'),
    )

    renderPane()

    const listBtn = screen.getByRole('button', { name: /list bots/i })
    fireEvent.click(listBtn)

    await waitFor(() => {
      expect(
        screen.getByText(/OpenMousBot list operation timed out after 12s/i),
      ).toBeInTheDocument()
      expect(listBtn).not.toHaveAttribute('aria-busy', 'true')
    })
  })

  it('lists native machines on mount and on refresh for the exact Herdr instance', async () => {
    const id = 'herdr-west'
    const operate = vi.mocked(api.operateRemote)
      .mockResolvedValueOnce({
        remote: id, op: 'herdr-native-catalog', ok: true, detail: 'Ready',
        data: { machines: [{ id: 'local', label: 'West workstation' }] },
      })
      .mockResolvedValueOnce({
        remote: id, op: 'herdr-native-catalog', ok: true, detail: 'Updated',
        data: { machines: [{ id: 'local', label: 'Updated west workstation' }] },
      })
    renderPane({ id, kind: 'herdr', label: 'West', base_url: '' })
    expect(await screen.findByText('West workstation')).toBeVisible()
    expect(screen.queryByLabelText('Test message')).toBeNull()
    expect(screen.queryByRole('button', { name: /^send test message$/i })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'List machines' }))
    expect(await screen.findByText('Updated west workstation')).toBeVisible()
    expect(screen.queryByText('West workstation')).toBeNull()
    expect(operate.mock.calls.map(([remote, request]) => [remote, request])).toEqual([
      [id, { op: 'herdr-native-catalog', machine_id: 'local' }],
      [id, { op: 'herdr-native-catalog', machine_id: 'local' }],
    ])
  })

  it('blocks both click and form submit until the pending AnythingLLM send completes', async () => {
    const id = 'anythingllm'
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    const operate = vi.spyOn(api, 'operateRemote').mockImplementation(async (remote, request) => {
      if (request.op === 'send') await pending
      return {
        remote, op: request.op, ok: true, detail: 'Ready',
        data: { source: 'anythingllm', sessions: [{ id: 'work:thread-1', title: 'Diagnostic thread' }] },
      }
    })
    renderPane({ id, kind: 'anythingllm', label: 'AnythingLLM', base_url: 'http://localhost:3001' })
    fireEvent.click(await screen.findByRole('button', { name: 'Diagnostic thread' }))
    const button = screen.getByRole('button', { name: /^send test message$/i })
    const form = button.closest('form')!
    fireEvent.change(screen.getByLabelText('Test message'), { target: { value: 'Check the draft' } })
    fireEvent.submit(form)
    await waitFor(() => expect(button).toBeDisabled())
    fireEvent.click(button)
    fireEvent.submit(form)
    finish()
    await waitFor(() => expect(button).toBeEnabled())
    expect(operate.mock.calls.filter(([, req]) => req.op === 'send')).toHaveLength(1)
  })

  it('keeps Herdr read-only when the native machine list is empty (#453)', async () => {
    vi.spyOn(api, 'operateRemote').mockResolvedValue({
      remote: 'herdr',
      op: 'herdr-native-catalog',
      ok: true,
      detail: 'No machines are available',
      data: { machines: [] },
    } as any)

    renderPane({ id: 'herdr', label: 'Herdr', base_url: '' } as any)

    expect(await screen.findByText('Native machines (0)')).toBeVisible()
    expect(screen.queryByRole('button', { name: /^send test message$/i })).toBeNull()
  })

  it('ignores a target list that belongs to another remote (#453)', async () => {
    // Browser-verified on the LAN app: a stale OpenMousBot list reached the
    // Herdr pane and its first row was adopted as the Herdr target — a UUID no
    // Herdr pane can accept. A list from another remote is ignored outright.
    const operate = vi.mocked(api.operateRemote).mockResolvedValue({
      remote: 'omb',
      op: 'list',
      ok: true,
      detail: 'OpenMousBot listed 1 bot(s)',
      data: { bots: [{ id: '3a383904-ec73-444c-ba8b-9805a05d18e3', name: 'hide-qa-beta' }] },
    } as any)

    renderPane({ id: 'herdr', label: 'Herdr', base_url: '' } as any)

    await waitFor(() => expect(operate).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'List machines' })).toBeEnabled())
    expect(screen.queryByText(/Native machines/)).toBeNull()
    expect(screen.queryByText(/hide-qa-beta/i)).not.toBeInTheDocument()
  })

  it('renders routines section when capabilities.routines is true and displays routines', async () => {
    vi.spyOn(api, 'fetchRemoteRoutines').mockResolvedValue({
      remote: 'trueforge',
      op: 'routines',
      ok: true,
      detail: 'TrueForge listed 1 routine(s)',
      data: {
        routines: [
          {
            id: 'sched-1',
            name: 'Morning Summary',
            agent: 'summarizer-agent',
            cron: '0 9 * * 1-5',
            timezone: 'America/New_York',
            task: 'Summarize news',
            status: 'active',
            last_run: {
              id: 'run-1',
              scheduled_for: '2026-09-15T09:00:00Z',
              status: 'scheduled',
            },
          },
        ],
      },
    })

    renderPane({
      id: 'trueforge',
      label: 'TrueForge',
      base_url: 'http://127.0.0.1:8791',
      capabilities: { routines: true },
    } as any)

    expect(screen.getByTestId('remote-routines-section')).toBeInTheDocument()
    expect(screen.getByText('Routines (TrueForge schedules)')).toBeInTheDocument()

    await waitFor(() => {
      expect(screen.getByText('Morning Summary')).toBeInTheDocument()
      expect(screen.getByText(/Agent:/)).toBeInTheDocument()
      expect(screen.getByText('summarizer-agent')).toBeInTheDocument()
      expect(screen.getByText(/0 9 \* \* 1-5/)).toBeInTheDocument()
      expect(screen.getByText(/Weekdays at 09:00/)).toBeInTheDocument()
      expect(screen.getByText(/America\/New_York/)).toBeInTheDocument()
      expect(screen.getByText('Summarize news')).toBeInTheDocument()
      expect(screen.getByText('scheduled')).toBeInTheDocument()
      expect(screen.getByText('2026-09-15T09:00:00Z')).toBeInTheDocument()
    })
  })

  it('renders empty message when no routines configured', async () => {
    vi.spyOn(api, 'fetchRemoteRoutines').mockResolvedValue({
      remote: 'trueforge',
      op: 'routines',
      ok: true,
      detail: 'TrueForge listed 0 routine(s)',
      data: { routines: [] },
    })

    renderPane({
      id: 'trueforge',
      label: 'TrueForge',
      base_url: 'http://127.0.0.1:8791',
      capabilities: { routines: true },
    } as any)

    await waitFor(() => {
      expect(screen.getByText('No routines configured on this remote.')).toBeInTheDocument()
    })
  })

  it('lists AnythingLLM sessions from operate and lets the operator pick one', async () => {
    vi.spyOn(api, 'operateRemote').mockResolvedValue({
      remote: 'anythingllm',
      op: 'list',
      ok: true,
      detail: 'listed 2',
      data: {
        sessions: [
          { id: 'docs', title: 'Docs' },
          { id: 'docs:t1', title: 'latest hacker news?' },
        ],
      },
    })

    renderPane({
      id: 'anythingllm',
      label: 'AnythingLLM',
      base_url: 'http://127.0.0.1:3001',
      capabilities: { sessions: true, list: true, send: true },
    } as any)

    fireEvent.click(screen.getByRole('button', { name: /list/i }))

    await waitFor(() => {
      expect(screen.getByText(/latest hacker news/i)).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: /latest hacker news/i }))
    expect(screen.getByLabelText(/target/i)).toHaveValue('docs:t1')
  })

  it('lists Flowise sessions and selects a resume key', async () => {
    vi.spyOn(api, 'operateRemote').mockResolvedValue({
      remote: 'flowise',
      op: 'list',
      ok: true,
      detail: 'listed',
      data: {
        sessions: [
          { id: 'support-bot', title: 'Support Bot' },
          { id: 'support-bot:chat-hn', title: 'latest hacker news?' },
        ],
      },
    })

    renderPane({
      id: 'flowise',
      label: 'Flowise',
      base_url: 'http://127.0.0.1:3000',
      capabilities: { sessions: true, list: true, send: true },
    } as any)

    fireEvent.click(screen.getByRole('button', { name: /list/i }))

    await waitFor(() => {
      expect(screen.getByText(/latest hacker news/i)).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: /latest hacker news/i }))
    expect(screen.getByLabelText(/target/i)).toHaveValue('support-bot:chat-hn')
  })

  it('does not render routines section when capabilities.routines is false', () => {
    renderPane({
      id: 'omb',
      label: 'OpenMousBot',
      base_url: 'http://localhost:8000',
      capabilities: { routines: false },
    } as any)

    expect(screen.queryByTestId('remote-routines-section')).not.toBeInTheDocument()
    expect(screen.queryByText('Routines (TrueForge schedules)')).not.toBeInTheDocument()
  })

  it('hides routines section when remote probe reports DOWN', async () => {
    vi.spyOn(api, 'fetchRemoteRoutines').mockResolvedValue({
      remote: 'trueforge',
      op: 'routines',
      ok: true,
      detail: 'TrueForge listed 0 routine(s)',
      data: { routines: [] },
    })
    vi.spyOn(api, 'probeRemoteHealth').mockResolvedValue({
      remote: 'trueforge',
      ok: false,
      state: 'DOWN',
      detail: 'Connection refused',
    })

    renderPane({
      id: 'trueforge',
      label: 'TrueForge',
      base_url: 'http://127.0.0.1:8791',
      capabilities: { routines: true },
    } as any)

    expect(screen.getByTestId('remote-routines-section')).toBeInTheDocument()

    const healthBtn = screen.getByRole('button', { name: /check connection/i })
    fireEvent.click(healthBtn)

    await waitFor(() => {
      expect(screen.getByText(/Connection DOWN/i)).toBeInTheDocument()
      expect(screen.queryByTestId('remote-routines-section')).not.toBeInTheDocument()
    })
  })

  it('lists Open WebUI chats as clickable sessions', async () => {
    vi.spyOn(api, 'operateRemote').mockResolvedValue({
      remote: 'openwebui',
      op: 'list',
      ok: true,
      detail: 'listed 2 Open WebUI chat(s)',
      data: {
        sessions: [
          { id: '550e8400-e29b-41d4-a716-446655440000', title: 'latest hacker news?' },
          { id: '660f9511-f3ac-52e5-b827-557766551111', title: 'onboarding docs' },
        ],
      },
    })

    renderPane({
      id: 'openwebui',
      label: 'Open WebUI',
      base_url: 'http://127.0.0.1:8080',
      capabilities: { sessions: true, list: true, send: true },
    } as any)

    fireEvent.click(screen.getByRole('button', { name: /^list$/i }))

    await waitFor(() => {
      expect(screen.getByText(/sessions/i)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /latest hacker news/i })).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: /latest hacker news/i }))
    expect(screen.getByLabelText(/target/i)).toHaveValue(
      '550e8400-e29b-41d4-a716-446655440000',
    )
  })
})

describe('AddRemoteForm pre-save test connection (REQ-889)', () => {
  it('triggers testRemoteCandidate on Test connection click and displays probe status', async () => {
    const testSpy = vi.spyOn(api, 'testRemoteCandidate').mockResolvedValue({
      remote: 'omb',
      ok: true,
      state: 'UP',
      detail: 'tcp 4ms · http 200 on /health',
      latency_ms: 12,
    })

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })

    render(
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <AddRemoteForm kinds={[{ id: 'omb', label: 'OpenMousBot' }]} onAdded={() => {}} />
        </ToastProvider>
      </QueryClientProvider>,
    )

    fireEvent.change(screen.getByLabelText(/Base URL/i), {
      target: { value: 'http://127.0.0.1:8791' },
    })

    const testBtn = screen.getByRole('button', { name: /test connection/i })
    expect(testBtn).toBeInTheDocument()

    fireEvent.click(testBtn)

    await waitFor(() => {
      expect(testSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'omb',
          base_url: 'http://127.0.0.1:8791',
        }),
      )
      expect(screen.getByText(/UP \(12ms\)/i)).toBeInTheDocument()
      expect(screen.getAllByText(/tcp 4ms · http 200 on \/health/i).length).toBeGreaterThan(0)
    })
  })
})

describe('#503 naming remote instances', () => {
  it('AddRemoteForm sends the optional name as title', async () => {
    const addSpy = vi.spyOn(api, 'addRemote').mockResolvedValue({
      id: 'trueforge-2',
      kind: 'trueforge',
      title: 'TrueForge (gtx)',
      label: 'TrueForge (gtx)',
      base_url: 'http://127.0.0.1:8791',
    } as any)
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <AddRemoteForm kinds={[{ id: 'trueforge', label: 'TrueForge' }]} onAdded={() => {}} />
        </ToastProvider>
      </QueryClientProvider>,
    )
    fireEvent.change(screen.getByLabelText(/Name/i), { target: { value: 'TrueForge (gtx)' } })
    fireEvent.change(screen.getByLabelText(/Base URL/i), { target: { value: 'http://127.0.0.1:8791' } })
    fireEvent.click(screen.getByRole('button', { name: /add remote/i }))
    await waitFor(() => {
      expect(addSpy).toHaveBeenCalledWith(expect.objectContaining({ title: 'TrueForge (gtx)' }))
    })
  })

  it('RemoteOperatePane offers rename and PATCHes the new title', async () => {
    const patchSpy = vi.spyOn(api, 'patchRemote').mockResolvedValue({
      id: 'trueforge-2',
      kind: 'trueforge',
      title: 'Forge B',
      label: 'Forge B',
      base_url: 'http://127.0.0.1:8791',
    } as any)
    renderPane({ id: 'trueforge-2', label: 'TrueForge (trueforge-2)', title: 'TrueForge (trueforge-2)', base_url: 'http://127.0.0.1:8791' } as any)
    fireEvent.click(screen.getByRole('button', { name: /rename/i }))
    fireEvent.change(screen.getByLabelText(/Instance name/i), { target: { value: 'Forge B' } })
    fireEvent.click(screen.getByRole('button', { name: /save name/i }))
    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith('trueforge-2', { title: 'Forge B' })
    })
  })

  it('RemoteOperatePane can clear the name back to the derived label', async () => {
    const patchSpy = vi.spyOn(api, 'patchRemote').mockResolvedValue({
      id: 'trueforge-2',
      kind: 'trueforge',
      title: '',
      label: 'TrueForge (trueforge-2)',
      base_url: 'http://127.0.0.1:8791',
    } as any)
    renderPane({ id: 'trueforge-2', label: 'Forge B', title: 'Forge B', base_url: 'http://127.0.0.1:8791' } as any)
    fireEvent.click(screen.getByRole('button', { name: /rename/i }))
    fireEvent.change(screen.getByLabelText(/Instance name/i), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: /save name/i }))
    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith('trueforge-2', { title: '' })
    })
  })
})

describe('Orca read-only remote settings', () => {
  it('AddRemoteForm submits Orca without requiring Base URL or API key env', async () => {
    const addSpy = vi.spyOn(api, 'addRemote').mockResolvedValue({
      id: 'orca',
      kind: 'orca',
      title: 'Local Orca',
      label: 'Orca',
      base_url: '',
    } as any)
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <AddRemoteForm kinds={[{ id: 'orca', label: 'Orca' }]} onAdded={() => {}} />
        </ToastProvider>
      </QueryClientProvider>,
    )

    expect(screen.queryByLabelText(/Base URL/i)).not.toBeInTheDocument()
    expect(screen.queryByLabelText(/API key env/i)).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/Name/i), { target: { value: 'Local Orca' } })
    fireEvent.click(screen.getByRole('button', { name: /add remote/i }))
    await waitFor(() => {
      expect(addSpy).toHaveBeenCalledWith({ kind: 'orca', title: 'Local Orca' })
    })
  })

  it('RemoteOperatePane hides List and Send and does not auto-list for read-only Orca connections', () => {
    const operateSpy = vi.spyOn(api, 'operateRemote')
    operateSpy.mockClear()
    renderPane({
      id: 'orca',
      kind: 'orca',
      label: 'Orca',
      title: 'Local Orca',
      base_url: '',
      host_label: 'local Orca',
      capabilities: { health: true, list: false, send: false, sessions: false, agents: false },
    } as any)

    expect(screen.getByRole('button', { name: /^Check connection$/i })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^List/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Send$/i })).not.toBeInTheDocument()
    expect(screen.getByText(/No Orca chats are assigned to your account/i)).toBeInTheDocument()
    expect(operateSpy).not.toHaveBeenCalled()
  })

  it('unwraps Rakazo json bot lists for the matching remote id', async () => {
    vi.spyOn(api, 'operateRemote').mockResolvedValue({
      remote: 'rakazo-lab',
      op: 'list',
      ok: true,
      detail: 'listed',
      data: { json: [{ id: 'rk-1', name: 'Researcher' }] },
    })
    renderPane({
      id: 'rakazo-lab',
      kind: 'rakazo',
      label: 'Rakazo',
      base_url: 'http://127.0.0.1:9000',
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Researcher' }))
    expect(screen.getByDisplayValue('rk-1')).toBeInTheDocument()
    // Rakazo bot list now unwraps properly (instead of falling through to empty Alert).
    expect(screen.getByRole('button', { name: /Researcher/i })).toBeInTheDocument()
  })

  it('ignores operate list results whose remote matches only kind or another instance', async () => {
    vi.spyOn(api, 'operateRemote').mockResolvedValue({
      remote: 'rakazo',
      op: 'list',
      ok: true,
      detail: 'wrong-remote-listed',
      data: { json: [{ id: 'rk-other', name: 'Other' }] },
    })
    renderPane({
      id: 'rakazo-lab',
      kind: 'rakazo',
      label: 'Rakazo',
      base_url: 'http://127.0.0.1:9000',
    })
    await waitFor(() => expect(api.operateRemote).toHaveBeenCalled())
    expect(screen.queryByDisplayValue('rk-other')).not.toBeInTheDocument()
    expect(screen.queryByText('wrong-remote-listed')).not.toBeInTheDocument()
  })
})
