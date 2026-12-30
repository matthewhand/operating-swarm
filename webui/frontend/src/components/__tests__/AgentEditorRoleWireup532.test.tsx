/**
 * #532 Part A/B — Edit Agent role UX: Worker default, wire-up checkboxes,
 * unused-role hint, and the verb diagram naming the wired consumers.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import AgentEditor from '../AgentEditor'
import { ToastProvider } from '../DaisyUI'
import {
  ROLE_ASSIGNMENTS_CACHE_KEY,
  ROLE_CONSUMERS_KEY,
  loadRoleConsumers,
} from '../../lib/roleConsumers'

const catalog = [
  {
    id: 'charles',
    object: 'blueprint' as const,
    name: 'Charles',
    description: 'Suggestions provider',
    abbreviation: null,
    required_mcp_servers: [] as string[],
    tags: [] as string[],
    installed: true,
    compiled: true,
  },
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

function stubCatalog() {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/blueprints') && url.includes('/source')) {
        return {
          ok: false,
          status: 404,
          json: async () => ({ error: 'blueprint not found' }),
        } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ object: 'list', data: catalog }),
      } as Response
    }),
  )
}

function renderEditor(agentId = 'charles') {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AgentEditor isOpen onClose={vi.fn()} agentId={agentId} />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

describe('AgentEditor role wire-up (#532)', () => {
  beforeEach(() => {
    window.localStorage.clear()
    stubCatalog()
  })

  it('lists Worker (default) as the default role', async () => {
    renderEditor()
    await waitFor(() => expect(screen.getByLabelText('Role')).toBeTruthy())
    const select = screen.getByLabelText('Role') as HTMLSelectElement
    expect(select.selectedOptions[0]?.textContent).toBe('Worker (default)')
  })

  it('shows the unused-role hint and an Add control for a non-worker role', async () => {
    // #1761 rewrote this case. It used to assert a `wire-consumer-codey`
    // checkbox, i.e. that the panel painted the whole catalog as controls — the
    // behaviour the issue removes. What #532 was actually protecting (the
    // wire-up block exists for a non-worker role and says the role is unused)
    // is unchanged and still asserted here; the catalog is now reached through
    // Add, so the control that must be present is Add, and the roster must NOT
    // be. `AgentEditorRoleWiringSearch1761.test.tsx` covers the picker itself.
    renderEditor()
    await waitFor(() => expect(screen.getByLabelText('Role')).toBeTruthy())
    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'suggestions' } })

    const wireup = await waitFor(() => screen.getByTestId('role-consumer-wireup'))
    expect(wireup).toBeTruthy()
    expect(screen.getByTestId('role-unused-hint').textContent).toContain(
      'unused until it has been linked',
    )
    expect(screen.getByTestId('role-wiring-add')).toBeTruthy()
    expect(
      within(wireup as HTMLElement).queryAllByRole('checkbox'),
    ).toHaveLength(0)
  })

  it('wires a consumer through Add and renders the verb diagram', async () => {
    renderEditor()
    await waitFor(() => expect(screen.getByLabelText('Role')).toBeTruthy())
    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'suggestions' } })

    // #1761: wiring now happens by choosing the agent from the Add search
    // instead of ticking a checkbox that was already on screen.
    fireEvent.click(await screen.findByTestId('role-wiring-add'))
    fireEvent.click(await screen.findByTestId('role-wiring-option-codey'))

    const diagram = screen.getByTestId('role-verb-diagram')
    expect(diagram.textContent).toContain('Codey')
    expect(diagram.textContent).toContain('Charles')
    expect(diagram.textContent).toContain('consults')

    // #1904: the editor's write lands in the read cache, which is the key the
    // synchronous loaders use. `swarm_role_consumers` is now only the migration
    // source — it is no longer what a fresh wire-up writes to.
    const stored = JSON.parse(
      window.localStorage.getItem(ROLE_ASSIGNMENTS_CACHE_KEY) || '{}',
    )
    expect(stored.charles.suggestions).toEqual(['codey'])
    // …and the wiring reads back through the public loader, not just the blob.
    expect(loadRoleConsumers('charles', 'suggestions')).toEqual(['codey'])
  })

  it('restores an existing wire-up when the editor reopens', async () => {
    window.localStorage.setItem(
      ROLE_CONSUMERS_KEY,
      JSON.stringify({ charles: { advisor: ['codey'] } }),
    )
    renderEditor()
    await waitFor(() => expect(screen.getByLabelText('Role')).toBeTruthy())
    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'advisor' } })

    // #1761: a restored wire-up is a ROW with its own unwire control, not a
    // pre-ticked checkbox. Same stored fact, same verb diagram.
    const row = await screen.findByTestId('role-wiring-row-codey')
    expect(row.textContent).toContain('Codey')
    expect(screen.getByTestId('role-wiring-unwire-codey')).toBeTruthy()
    expect(screen.getByTestId('role-verb-diagram').textContent).toContain('Codey consults Charles')
  })
})

describe('#853 — the API-only role is exclusive to API seats', () => {
  // #853's rule was "support leans on structured function-calling hooks only
  // API seats have". Support is now RETIRED — absorbed by Primary, which owns
  // the same lifecycle / create / inbox tooling and therefore the same
  // restriction — so the rule is pinned on `primary`. Retargeting rather than
  // deleting: the guarantee is unchanged and still worth pinning; only the role
  // that carries it moved.
  beforeEach(() => {
    window.localStorage.clear()
    stubCatalog()
  })

  it('offers the API-only role for an API-kind seat', async () => {
    // 'codey' resolves to an API/blueprint seat.
    renderEditor('codey')
    await waitFor(() => expect(screen.getByLabelText('Role')).toBeTruthy())
    const apiSelect = screen.getByLabelText('Role') as HTMLSelectElement
    expect([...apiSelect.options].some((o) => o.value === 'primary')).toBe(true)
  })

  it('hides the API-only role for a CLI-kind seat', async () => {
    // Asserted on the rendered <select>, not on the editor's source text: the
    // picker must not advertise a role the backend refuses, and the *how* is
    // free to change. This replaces a regex over AgentEditor.tsx that only
    // pinned one particular spelling of the guard.
    renderEditor('cli-grok')
    await waitFor(() => expect(screen.getByLabelText('Role')).toBeTruthy())
    const cliSelect = screen.getByLabelText('Role') as HTMLSelectElement
    const values = [...cliSelect.options].map((o) => o.value)
    expect(values).not.toContain('primary')
    // ...while an ordinary role is still offered, so the seat is not simply
    // stripped of its whole picker.
    expect(values).toContain('gate')
  })

  it('keeps every other role available on a CLI-kind seat', async () => {
    renderEditor('cli-grok')
    await waitFor(() => expect(screen.getByLabelText('Role')).toBeTruthy())
    const cliSelect = screen.getByLabelText('Role') as HTMLSelectElement
    const values = [...cliSelect.options].map((o) => o.value)
    for (const role of ['gate', 'skeptic', 'engineer', 'suggestions']) {
      expect(values).toContain(role)
    }
  })

  it('no longer offers the retired roles for a new assignment', async () => {
    // The premise that changed: support and CoS are absorbed by Primary, so the
    // picker stops offering them. They stay RESOLVABLE — an install that
    // already assigned one keeps its badge, and the editor still shows it on
    // that seat — which is the other half of retirement, and is what keeps
    // this from being a silent re-label. Asserted on the API seat because
    // that is the seat kind on which they used to be offered at all.
    renderEditor('codey')
    await waitFor(() => expect(screen.getByLabelText('Role')).toBeTruthy())
    const select = screen.getByLabelText('Role') as HTMLSelectElement
    const values = [...select.options].map((o) => o.value)
    expect(values).not.toContain('support')
    expect(values).not.toContain('chief_of_staff')
  })
})
