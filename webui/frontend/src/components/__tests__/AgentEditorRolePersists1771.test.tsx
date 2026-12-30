/**
 * #1771 — choosing a role in Edit Agent writes it to the server, not only to
 * this browser.
 *
 * `persistRole` saved the role with `saveAgentEdit`, which is localStorage. The
 * badge therefore existed only in the browser that set it: a second client, the
 * TUI or a fresh profile read `GET /v1/agents/` and saw no role at all. The
 * profile is the durable role owner, so the editor now writes it there too.
 *
 * The falsifier is the assertion below: reverting the `saveAgentProfile` call
 * leaves `profileWrites` empty and this file fails.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import AgentEditor from '../AgentEditor'
import { ToastProvider } from '../DaisyUI'

interface ProfileWrite {
  agentId: string
  body: unknown
}

const catalog = [
  {
    id: 'codey',
    object: 'blueprint' as const,
    name: 'Codey',
    description: 'Worker seat',
    abbreviation: null,
    required_mcp_servers: [] as string[],
    tags: [] as string[],
    installed: true,
    compiled: true,
  },
]

const profileWrites: ProfileWrite[] = []

function stubNetwork() {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/profile')) {
        if (init?.method && init.method !== 'GET') {
          let body: unknown = init.body
          if (typeof body === 'string') {
            try {
              body = JSON.parse(body)
            } catch {
              body = init.body
            }
          }
          profileWrites.push({ agentId: url.split('/v1/agents/')[1]?.split('/')[0] ?? '', body })
          return {
            ok: true,
            status: 200,
            json: async () => ({ object: 'agent_profile', profile: body }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ object: 'agent_profile', profile: {} }),
        } as Response
      }
      if (url.includes('/source')) {
        return { ok: false, status: 404, json: async () => ({ error: 'blueprint not found' }) } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ object: 'list', data: catalog }),
      } as Response
    }),
  )
}

function renderEditor(agentId = 'codey') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AgentEditor isOpen onClose={vi.fn()} agentId={agentId} />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

describe('AgentEditor persists a role server-side (#1771)', () => {
  beforeEach(() => {
    window.localStorage.clear()
    profileWrites.length = 0
    stubNetwork()
  })

  it('PATCHes the durable profile when a role is chosen', async () => {
    renderEditor()
    await waitFor(() => expect(screen.getByLabelText('Role')).toBeTruthy())
    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'engineer' } })

    await waitFor(() => expect(profileWrites.length).toBeGreaterThan(0))
    const write = profileWrites.find((row) => (row.body as { role?: string })?.role === 'engineer')
    expect(write, 'no profile write carried the role').toBeTruthy()
    expect(write?.agentId).toBe('codey')
  })

  it('clears the durable role when the seat is put back to Worker', async () => {
    renderEditor()
    await waitFor(() => expect(screen.getByLabelText('Role')).toBeTruthy())
    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'engineer' } })
    await waitFor(() =>
      expect(profileWrites.some((row) => (row.body as { role?: string })?.role === 'engineer')).toBe(
        true,
      ),
    )

    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'default' } })
    await waitFor(() => {
      const cleared = profileWrites.some(
        (row) => (row.body as { role?: string })?.role === '',
      )
      expect(cleared, 'the default role never reached the server').toBe(true)
    })
  })

  it('still keeps the local override the picker and rail read', async () => {
    renderEditor()
    await waitFor(() => expect(screen.getByLabelText('Role')).toBeTruthy())
    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'engineer' } })
    await waitFor(() => expect(screen.getByLabelText('Role')).toBeTruthy())
    const select = screen.getByLabelText('Role') as HTMLSelectElement
    expect(select.value).toBe('engineer')
  })
})