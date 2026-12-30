/**
 * Primary (OS Bot) in the agent editor's role picker.
 *
 * The editor's job for a singleton role is not to *enforce* it — the server
 * does that, on the durable write, and refuses a second holder — but to make
 * the refusal legible before the operator hits it:
 *
 *   - OS Bot is offered on an API seat and hidden on a CLI seat, because that
 *     is the same rule the API applies;
 *   - when another seat holds it, the reason is rendered **and names that
 *     seat**, so the operator knows where to clear it;
 *   - the seat that already holds it still shows it, with no warning about
 *     itself;
 *   - Support and CoS are gone from the offered set while still resolving, so
 *     an existing seat keeps its badge.
 *
 * The rules themselves live in `lib/agentRoles` and are pinned there; these
 * tests exercise the editor's *use* of them, so a component that stopped
 * filtering would fail here rather than quietly regress.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import AgentEditor from '../AgentEditor'
import { ToastProvider } from '../DaisyUI'

type Row = { id: string; role?: string }

function stubCatalog(rows: Row[]) {
  const catalog = rows.map((row) => ({
    id: row.id,
    object: 'blueprint' as const,
    name: row.id,
    description: '',
    abbreviation: null,
    required_mcp_servers: [] as string[],
    tags: [] as string[],
    installed: true,
    compiled: true,
    role: row.role ?? 'default',
  }))
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/source')) {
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

function renderEditor(agentId: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AgentEditor isOpen onClose={vi.fn()} agentId={agentId} />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

function roleSelect(): HTMLSelectElement | null {
  return document.querySelector<HTMLSelectElement>('select[name="agent-role"]')
}

/** Option values, in the order the picker renders them. */
function offeredRoles(): string[] {
  return Array.from(roleSelect()?.options ?? [])
    .map((option) => option.value)
    .filter((value) => value !== '__new_role__')
}

async function openRoleTab() {
  fireEvent.click(screen.getByRole('tab', { name: /role/i }))
  await waitFor(() => expect(roleSelect()).not.toBeNull())
}

const NO_INCUMBENT: Row[] = [{ id: 'codey' }, { id: 'stewie' }]
const OSBOT_HOLDS: Row[] = [
  { id: 'codey' },
  { id: 'osbot', role: 'primary' },
  { id: 'stewie' },
]

describe('Primary (OS Bot) in the role picker', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
  })

  it('is offered on an API seat when nothing holds it', async () => {
    stubCatalog(NO_INCUMBENT)
    renderEditor('codey')
    await openRoleTab()
    expect(offeredRoles()).toContain('primary')
    expect(screen.queryByTestId('role-singleton-unavailable')).toBeNull()
  })

  it('is offered by its product name, not its slug', async () => {
    stubCatalog(NO_INCUMBENT)
    renderEditor('codey')
    await openRoleTab()
    const option = Array.from(roleSelect()?.options ?? []).find(
      (row) => row.value === 'primary',
    )
    expect(option?.textContent).toBe('Primary')
  })

  it('is hidden on a CLI seat, which the API would refuse', async () => {
    // `cli:` ids classify as cli-kind, where the API-only rule does not hold.
    // Offering it here would advertise a configuration that 400s on save.
    stubCatalog([{ id: 'cli:runner', role: 'default' }])
    renderEditor('cli:runner')
    await openRoleTab()
    expect(offeredRoles()).not.toContain('primary')
  })

  it('explains that it is already held, and names the seat holding it', async () => {
    stubCatalog(OSBOT_HOLDS)
    renderEditor('codey')
    await openRoleTab()
    await waitFor(() => expect(screen.getByTestId('role-singleton-unavailable')).toBeTruthy())
    const note = screen.getByTestId('role-singleton-unavailable')
    expect(note.textContent).toContain('osbot')
    expect(note.textContent).toMatch(/already holds it/i)
    // Announced, so it is not a silent gap beside a dropdown that still
    // offers the role.
    expect(note.getAttribute('role')).toBe('status')
    // The option stays offered: the operator has to be able to *see* that
    // OS Bot exists to understand why they cannot have it here.
    expect(offeredRoles()).toContain('primary')
  })

  it('says nothing when the seat being edited is the one that holds it', async () => {
    stubCatalog(OSBOT_HOLDS)
    renderEditor('osbot')
    await openRoleTab()
    expect(screen.queryByTestId('role-singleton-unavailable')).toBeNull()
    expect(roleSelect()?.value).toBe('primary')
  })

  it('refuses the write guard with the same sentence the API would send', async () => {
    // Reached through the select even though the option is still offered, so
    // the guard — not the option list — is what has to hold.
    stubCatalog(OSBOT_HOLDS)
    renderEditor('codey')
    await openRoleTab()
    fireEvent.change(roleSelect()!, { target: { value: 'primary' } })
    await waitFor(() =>
      expect(document.body.textContent).toMatch(/already holds it/i),
    )
    // Nothing written locally: the local store must never end up holding a
    // role the API would refuse.
    const stored = window.localStorage.getItem('swarm_agent_edits')
    expect(stored === null || !/"role"\s*:\s*"primary"/.test(stored)).toBe(true)
  })

  it('lets the incumbent seat re-pick its own OS Bot without a refusal', async () => {
    // The self-exclusion has to hold on the *write* path too, not only on the
    // rendered note. A guard that treated the seat's own role as a conflict
    // would make OS Bot impossible to keep: set it once, then never able to
    // touch the field again.
    stubCatalog(OSBOT_HOLDS)
    renderEditor('osbot')
    await openRoleTab()
    fireEvent.change(roleSelect()!, { target: { value: 'primary' } })
    await waitFor(() => expect(roleSelect()?.value).toBe('primary'))
    expect(document.body.textContent).not.toMatch(/already holds it/i)
  })

  it('does not offer the retired hub roles to a seat that does not hold one', async () => {
    stubCatalog([
      { id: 'codey' },
      { id: 'osbot', role: 'primary' },
      { id: 'stewie', role: 'chief_of_staff' },
    ])
    renderEditor('codey')
    await openRoleTab()
    const offered = offeredRoles()
    expect(offered).not.toContain('chief_of_staff')
    expect(offered).not.toContain('support')
  })

  it('still shows a retired role on the seat that carries it, marked as retired', async () => {
    // Filtering it out would make the select fall back to Worker and tell the
    // operator their CoS seat is a plain worker — the silent re-labelling
    // retirement exists to avoid. Marked, not hidden, so the honest state and
    // the offer are distinguishable.
    stubCatalog([
      { id: 'codey', role: 'chief_of_staff' },
      { id: 'stewie', role: 'support' },
    ])
    renderEditor('codey')
    await openRoleTab()
    expect(roleSelect()?.value).toBe('chief_of_staff')
    const option = Array.from(roleSelect()?.options ?? []).find(
      (row) => row.value === 'chief_of_staff',
    )
    expect(option?.textContent).toContain('CoS')
    expect(option?.textContent).toMatch(/retired/i)
  })
})
