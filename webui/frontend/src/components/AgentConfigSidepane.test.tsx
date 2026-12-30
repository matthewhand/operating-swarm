/**
 * #1258 — the standalone agent configuration sidepane owns seat identity,
 * routing, working folder, skills and instructions, persisting through the
 * canonical `saveAgentEdit` path.
 *
 * #1447: this is the config surface. Computer Control no longer hosts an
 * Agent tab; per-agent sandbox opt-in (#719) lives here.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import AgentConfigSidepane from './AgentConfigSidepane'
import { loadAgentEdit } from '../lib/agentEdits'

function stubCatalogFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        profiles: [{ id: 'profile-1', name: 'Profile One', model: 'gpt-x' }],
        data: [{ name: 'alpha', description: '', assets: [] }],
        provider: 'bare_metal',
        providers: [
          { id: 'none', label: 'None (default)', description: 'No sandbox tools attached.' },
          { id: 'bare_metal', label: 'Bare metal host', description: 'Direct host execution.' },
        ],
      }),
    }),
  )
}

/**
 * #2059: the pane's sandbox control reads the shared sandbox-settings query, so
 * a mount that opens it needs a QueryClient — the same one `main.tsx` provides
 * for the whole app. Wrapped here rather than per-test so every case in this
 * file sees the same provider the product does.
 */
function renderPane(props: React.ComponentProps<typeof AgentConfigSidepane>) {
  const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } })
  return render(
    <QueryClientProvider client={client}>
      <AgentConfigSidepane {...props} />
    </QueryClientProvider>,
  )
}

describe('#1258 AgentConfigSidepane', () => {
  beforeEach(() => {
    localStorage.clear()
    stubCatalogFetch()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('renders identity, routing, folder, skills and instructions for an API seat', async () => {
    renderPane({
      agentId: 'codey',
      agentName: 'Codey',
      agentKind: 'api',
      workspaceEditable: true,
      onClose: () => {},
    })
    expect(screen.getByTestId('agent-config-name-input')).toHaveValue('Codey')
    expect(screen.getByTestId('agent-identity-role')).toBeInTheDocument()
    expect(screen.getByTestId('agent-identity-inference')).toBeInTheDocument()
    expect(screen.getByTestId('agent-identity-workspace')).toBeInTheDocument()
    expect(screen.getByTestId('agent-identity-skills')).toBeInTheDocument()
    expect(screen.getByTestId('agent-identity-instructions')).toBeInTheDocument()
    expect(screen.getByTestId('sandbox-opt-in')).toBeInTheDocument()
    expect(await screen.findByText('alpha')).toBeInTheDocument()
  })

  it('#1447: non-API seats do not get instruction or sandbox fields', () => {
    renderPane({
      agentId: 'claude-code',
      agentName: 'Claude Code',
      agentKind: 'cli',
      onClose: () => {},
    })
    expect(screen.getByTestId('agent-config-name-input')).toBeInTheDocument()
    expect(screen.queryByTestId('agent-identity-instructions')).toBeNull()
    expect(screen.queryByTestId('sandbox-opt-in')).toBeNull()
  })

  it('#719: sandbox opt-in PATCH persists the provider and the clear sentinel', async () => {
    const patchBodies: Record<string, unknown>[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method || 'GET').toUpperCase()
        if (url.includes('/blueprints/custom/codey') && method === 'PATCH') {
          patchBodies.push(init?.body ? JSON.parse(String(init.body)) : {})
          return { ok: true, json: async () => ({ object: 'blueprint', id: 'codey' }) }
        }
        return {
          ok: true,
          json: async () => ({
            profiles: [{ id: 'profile-1', name: 'Profile One', model: 'gpt-x' }],
            data: [],
            // The chooser reads the configured set from this payload, so the
            // stub has to answer it with one.
            provider: 'bare_metal',
            providers: [
              { id: 'none', label: 'None (default)', description: 'No sandbox tools.' },
              { id: 'bare_metal', label: 'Bare metal host', description: 'Direct host execution.' },
            ],
          }),
        }
      }),
    )
    renderPane({ agentId: 'codey', agentName: 'Codey', agentKind: 'api', onClose: () => {} })
    // #2059: the control is a chooser now, so the pick is a row in the list
    // rather than an option in a `<select>`. The PATCH contract this test
    // exists for is unchanged — an explicit provider is `{provider}`, and
    // returning to inheritance is the `_clear` sentinel — and it is now the
    // thing that proves the two intents stay distinguishable all the way to the
    // wire. A `<select>` could not express the difference; the token can.
    const choose = async (value: string) => {
      fireEvent.click(screen.getByTestId('sandbox-opt-in'))
      fireEvent.click(await screen.findByTestId(`sandbox-option-${value}`))
    }
    expect(screen.getByTestId('sandbox-opt-in')).toHaveAccessibleName(
      'Sandbox tools: Follow Settings',
    )
    await choose('bare_metal')
    fireEvent.click(screen.getByTestId('agent-config-save'))
    await waitFor(() => expect(patchBodies).toHaveLength(1))
    expect(patchBodies[0].sandbox).toEqual({ provider: 'bare_metal' })
    // Back to inheritance: a clear, NOT a provider that happens to equal the
    // default.
    await choose('inherit')
    fireEvent.click(screen.getByTestId('agent-config-save'))
    await waitFor(() => expect(patchBodies).toHaveLength(2))
    expect(patchBodies[1].sandbox).toEqual({ provider: 'none', _clear: true })
  })

  it('#2059: Escape in the chooser closes it and leaves the agent pane open', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          profiles: [],
          data: [],
          provider: 'bare_metal',
          providers: [
            { id: 'none', label: 'None', description: 'No sandbox tools.' },
            { id: 'bare_metal', label: 'Bare metal host', description: 'Direct host execution.' },
          ],
        }),
      })),
    )
    renderPane({ agentId: 'codey', agentName: 'Codey', agentKind: 'api', onClose: () => {} })
    fireEvent.click(screen.getByTestId('sandbox-opt-in'))
    const bareMetal = await screen.findByTestId('sandbox-option-bare_metal')
    // The host is a native `<dialog>`: Escape there would close the whole agent
    // pane. `fireEvent.keyDown` returns `false` when the handler cancelled the
    // keydown, and that cancellation is what suppresses the UA's own Escape
    // handling. jsdom never fires `cancel` from a keydown, so the cause is
    // asserted here rather than a dialog that stays open for free.
    expect(fireEvent.keyDown(bareMetal, { key: 'Escape' })).toBe(false)
    expect(screen.queryByTestId('sandbox-chooser-popup')).toBeNull()
    expect(screen.getByTestId('agent-config-sidepane')).toBeInTheDocument()
    expect(document.activeElement).toBe(screen.getByTestId('sandbox-opt-in'))
  })

  it('persists edits through saveAgentEdit on Save', async () => {
    renderPane({
      agentId: 'codey',
      agentName: 'Codey',
      agentKind: 'api',
      workspaceEditable: true,
      onClose: () => {},
    })
    fireEvent.change(screen.getByTestId('agent-config-name-input'), {
      target: { value: 'Codey Two' },
    })
    fireEvent.change(screen.getByTestId('agent-identity-workspace'), {
      target: { value: '/tmp/work' },
    })
    fireEvent.click(screen.getByTestId('agent-config-save'))
    await waitFor(() => {
      const edit = loadAgentEdit('codey')
      expect(edit.name).toBe('Codey Two')
      expect(edit.folder).toBe('/tmp/work')
    })
  })

  it('calls onClose from Cancel', () => {
    const onClose = vi.fn()
    renderPane({ agentId: 'codey', agentName: 'Codey', onClose })
    fireEvent.click(screen.getByTestId('agent-config-cancel'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

/**
 * #2096 — the specialty: the pane's first field, its persistence, and the
 * disclosure it is deliberately NOT inside.
 */
describe('#2096 the agent pane opens on the specialty and saves it to the store', () => {
  const settingsPatch: Array<{ url: string; body: Record<string, unknown> }> = []

  beforeEach(() => {
    settingsPatch.length = 0
    localStorage.clear()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method || 'GET').toUpperCase()
        if (url.includes('/settings/') && method === 'PATCH') {
          settingsPatch.push({ url, body: init?.body ? JSON.parse(String(init.body)) : {} })
          return { ok: true, json: async () => ({ object: 'agent_settings', agent_id: 'codey' }) }
        }
        if (url.includes('/settings/')) {
          return {
            ok: true,
            json: async () => ({ object: 'agent_settings', agent_id: 'codey', specialty: '' }),
          }
        }
        if (url.includes('/blueprints/custom/')) {
          return { ok: true, json: async () => ({ object: 'blueprint', id: 'codey' }) }
        }
        return {
          ok: true,
          json: async () => ({
            profiles: [],
            data: [],
            provider: 'none',
            providers: [{ id: 'none', label: 'None', description: 'None' }],
          }),
        }
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('renders the specialty FIRST, above the name, and outside Advanced', () => {
    renderPane({ agentId: 'codey', agentName: 'Codey', agentKind: 'api', onClose: () => {} })
    const order = Array.from(
      document.querySelectorAll('[data-testid="agent-config-sidepane"] [data-agent-field]'),
    ).map((node) => node.getAttribute('data-agent-field'))
    expect(order[0]).toBe('specialty')
    expect(order.indexOf('specialty')).toBeLessThan(order.indexOf('name'))

    const disclosure = screen.getByTestId('agent-identity-advanced')
    expect(disclosure).not.toHaveAttribute('open')
    expect(disclosure.querySelector('[data-agent-field="specialty"]')).toBeNull()
    // Provider/model sits with the identity fields, outside Advanced. The
    // system instruction stays behind the same disclosure the add host renders.
    expect(disclosure.querySelector('[data-advanced-field="inference"]')).toBeNull()
    expect(document.querySelector('[data-advanced-field="inference"]')).not.toBeNull()
    expect(disclosure.querySelector('[data-advanced-field="instruction"]')).not.toBeNull()
  })

  it('PATCHes the specialty to agent settings, not to the local edit record', async () => {
    renderPane({ agentId: 'codey', agentName: 'Codey', agentKind: 'api', onClose: () => {} })
    fireEvent.change(screen.getByTestId('agent-identity-specialty'), {
      target: { value: 'Assists with coding tasks' },
    })
    fireEvent.click(screen.getByTestId('agent-config-save'))

    await waitFor(() => expect(settingsPatch).toHaveLength(1))
    // The route matters as much as the body: this field is read by the store a
    // routing prompt reads, and `saveAgentEdit` is localStorage, which no other
    // process can see.
    expect(settingsPatch[0].url).toContain('/v1/agents/codey/settings/')
    expect(settingsPatch[0].body).toEqual({ specialty: 'Assists with coding tasks' })
    // And the local edit record must NOT claim to hold it: `specialty` is not an
    // `AgentEdit` key at all, and a local copy could only ever disagree with the
    // store. Read through a record because the absence IS the assertion.
    expect(loadAgentEdit('codey') as Record<string, unknown>).not.toHaveProperty('specialty')
  })

  it('does not PATCH when the specialty is unchanged', async () => {
    renderPane({ agentId: 'codey', agentName: 'Codey', agentKind: 'api', onClose: () => {} })
    fireEvent.click(screen.getByTestId('agent-config-save'))
    await waitFor(() => expect(settingsPatch).toHaveLength(0))
  })

  it('reports the failure and does NOT say Saved when the specialty write is refused', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method || 'GET').toUpperCase()
        if (url.includes('/settings/') && method === 'PATCH') {
          return {
            ok: false,
            status: 500,
            json: async () => ({ error: 'Could not save agent settings.' }),
          }
        }
        if (url.includes('/settings/')) {
          return {
            ok: true,
            json: async () => ({ object: 'agent_settings', agent_id: 'codey', specialty: '' }),
          }
        }
        return { ok: true, json: async () => ({ profiles: [], data: [] }) }
      }),
    )
    renderPane({ agentId: 'codey', agentName: 'Codey', agentKind: 'api', onClose: () => {} })
    fireEvent.change(screen.getByTestId('agent-identity-specialty'), {
      target: { value: 'Assists with coding tasks' },
    })
    fireEvent.click(screen.getByTestId('agent-config-save'))

    // The specialty has no local mirror, so a refused write means the line the
    // operator wrote is not there. "Saved" beside an error would be the field
    // quietly failing to persist, which is the one outcome this whole change
    // exists to rule out.
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/could not save/i))
    expect(screen.getByTestId('agent-config-save')).toHaveTextContent('Save changes')
  })
})
