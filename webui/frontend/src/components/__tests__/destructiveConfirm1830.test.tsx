/**
 * #1830 — the destructive actions that already existed but asked nothing.
 *
 * The profile delete was missing entirely; these four were *present* and
 * unconfirmed, which is the worse half of the gap: a remote, a CLI runtime, an
 * MCP server and a custom role could each be discarded with one click. Each
 * surface is checked the same way, because a mixed convention is worse than
 * either one:
 *
 *   the click sends nothing → the dialog appears → Cancel / Escape / backdrop
 *   leave the configuration exactly as it was → the destructive button is not
 *   the focused one → only the confirm button writes → the copy names the
 *   record and says what cannot be undone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import CliAgentsSettingsPane from '../CliAgentsSettingsPane'
import McpServersPane from '../McpServersPane'
import RolesSettingsPane from '../RolesSettingsPane'
import { ToastProvider } from '../DaisyUI'

const writes: { url: string; body: unknown; method: string }[] = []

function renderPane(node: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>{node}</ToastProvider>
    </QueryClientProvider>,
  )
}

function ok(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response
}

/** The three surfaces below all delete through one of two write routes:
 *  `DELETE /v1/remotes/<id>/` and `PATCH /v1/config/sections/<key>/` with a
 *  `delete` list. Both are recorded so "nothing was written" is checkable. */
function stubCommonFetch(extra?: (url: string) => Response | null) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      if (method !== 'GET') writes.push({ url, body, method })
      const custom = extra?.(url)
      if (custom) return custom
      if (url.includes('/v1/rate-limits')) return ok({ object: 'provider_rate_limits', data: [] })
      return ok({ object: 'list', data: [] })
    }),
  )
}

const deletions = () => writes.filter((write) => write.method !== 'GET')

function stubCliFetch(configured = ['grok']) {
  stubCommonFetch((url) => {
    if (url.includes('/v1/config/sections/cli_agents')) {
      return ok({ object: 'config_section', data: { grok: { cmd: ['grok', '-p', '{prompt}'] } } })
    }
    if (url.includes('/v1/cli-agents')) {
      return ok({
        clis: configured,
        known: configured,
        configured,
        discovered: configured,
        installed: configured,
        suggestions: {},
        catalog: {},
        rail: [],
      })
    }
    return null
  })
}

function stubMcpFetch(servers: Record<string, unknown> = { files: { command: 'files', args: ['--x'] } }) {
  stubCommonFetch((url) => {
    if (url.includes('/v1/config/sections/mcpServers')) {
      return ok({ object: 'config_section', data: servers })
    }
    return null
  })
}

function stubRoleFetch() {
  localStorage.setItem(
    'swarm_custom_roles',
    JSON.stringify([{ name: 'auditor', label: 'Auditor', custom: true }]),
  )
  stubCommonFetch((url) => {
    if (url.includes('/v1/roles')) {
      return ok({ object: 'list', data: [{ name: 'auditor', label: 'Auditor', custom: true }] })
    }
    return null
  })
}

/** The four properties every destructive control in this surface must hold. */
async function expectConsentGate(
  openControl: () => Promise<HTMLElement>,
  dialogTestId: string,
): Promise<void> {
  const trigger = await openControl()
  // 1. The click asked; it did not write.
  const dialog = await screen.findByRole('dialog')
  expect(dialog).toBeInTheDocument()
  expect(deletions()).toEqual([])

  // 2. The destructive button is not the default.
  expect(document.activeElement).toBe(
    screen.getByTestId(`${dialogTestId}-cancel`),
  )
  expect(document.activeElement).not.toBe(screen.getByTestId(`${dialogTestId}-confirm`))

  // 3. Cancel dismisses without writing.
  fireEvent.click(screen.getByTestId(`${dialogTestId}-cancel`))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  expect(deletions()).toEqual([])
  expect(trigger.isConnected).toBe(true)

  // 4. Escape dismisses without writing.
  await openControl()
  fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape', code: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  expect(deletions()).toEqual([])

  // 5. Only the confirm button writes.
  await openControl()
  fireEvent.click(screen.getByTestId(`${dialogTestId}-confirm`))
  await waitFor(() => expect(deletions().length).toBeGreaterThan(0))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
}

describe('#1830 the CLI runtime remove asks first', () => {
  beforeEach(() => {
    writes.length = 0
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('confirms before dropping the configured entry', async () => {
    stubCliFetch()
    renderPane(<CliAgentsSettingsPane />)
    const openControl = async () => {
      const remove = await screen.findByTestId('cli-remove-grok')
      fireEvent.click(remove)
      return remove
    }
    await expectConsentGate(openControl, 'cli-remove-confirm')
    expect(deletions()[0].body).toEqual({ delete: ['grok'] })
  })

  it('the second remove route — the row settings panel — asks the same question', async () => {
    // A destructive action reached by another route is the same gap: the row's
    // own settings panel had its own Remove, and it went straight at the API.
    stubCliFetch()
    renderPane(<CliAgentsSettingsPane />)
    const settings = await screen.findByTestId('cli-row-grok')
    fireEvent.mouseEnter(
      within(settings).getByRole('button', { name: 'Settings for grok' }),
    )
    // The row's own settings panel, as opposed to the row control beside it.
    const panel = await screen.findByLabelText('grok settings')
    fireEvent.click(within(panel).getByRole('button', { name: 'Remove' }))
    // Scoped by test id: the row's settings panel is itself a role="dialog"
    // dropdown, and a screen-wide role query would find two.
    const dialog = await screen.findByTestId('cli-remove-confirm')
    expect(dialog).toHaveAccessibleName(/Remove CLI agent "grok"\?/)
    expect(deletions()).toEqual([])
    fireEvent.click(screen.getByTestId('cli-remove-confirm-confirm'))
    await waitFor(() => expect(deletions().length).toBe(1))
  })

  it('names the entry and says the binary is not uninstalled', async () => {
    stubCliFetch()
    renderPane(<CliAgentsSettingsPane />)
    fireEvent.click(await screen.findByTestId('cli-remove-grok'))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('grok')
    expect(dialog).toHaveTextContent(/cannot be undone/i)
    expect(dialog).toHaveTextContent(/not.*uninstalled/i)
  })

  it('a locked CLI still refuses before any dialog appears', async () => {
    // #642 stays exactly as it was: a usage lock is a correctness guard and
    // the dialog is a consent guard. Neither replaces the other, so both halves
    // are asserted here — a locked CLI refuses with no dialog, and its unlocked
    // sibling is still asked about.
    stubCommonFetch((url) => {
      if (url.includes('/v1/config/sections/cli_agents')) {
        return ok({
          object: 'config_section',
          data: { grok: { cmd: ['grok'] }, omp: { cmd: ['omp'] } },
        })
      }
      if (url.includes('/v1/cli-agents')) {
        return ok({
          clis: ['grok', 'omp'],
          known: ['grok', 'omp'],
          configured: ['grok', 'omp'],
          discovered: ['grok', 'omp'],
          installed: ['grok', 'omp'],
          suggestions: {},
          catalog: {},
          rail: [{ id: 'a', kind: 'cli', cli: 'grok', installed: true }],
        })
      }
      return null
    })
    renderPane(<CliAgentsSettingsPane />)
    const remove = await screen.findByTestId('cli-remove-grok')
    expect(remove).toBeDisabled()
    expect(remove.getAttribute('title')).toMatch(/agents using this type of provider/i)
    fireEvent.click(remove)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(deletions()).toEqual([])

    const free = await screen.findByTestId('cli-remove-omp')
    expect(free).toBeEnabled()
    fireEvent.click(free)
    expect(await screen.findByTestId('cli-remove-confirm')).toBeInTheDocument()
    expect(deletions()).toEqual([])
  })
})

describe('#1830 the MCP server remove asks first', () => {
  beforeEach(() => {
    writes.length = 0
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('confirms before dropping the server entry', async () => {
    stubMcpFetch()
    renderPane(<McpServersPane />)
    const openControl = async () => {
      const remove = await screen.findByRole('button', { name: 'Remove' })
      fireEvent.click(remove)
      return remove
    }
    await expectConsentGate(openControl, 'mcp-remove-confirm')
    expect(deletions()[0].body).toEqual({ delete: ['files'] })
  })

  it('names the server and says the credential reference is what goes', async () => {
    stubMcpFetch()
    renderPane(<McpServersPane />)
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveAccessibleName('Remove MCP server "files"?')
    expect(dialog).toHaveTextContent(/cannot be undone/i)
    expect(dialog).toHaveTextContent(/stays in your environment/i)
  })
})

describe('#1830 the custom role delete asks first', () => {
  beforeEach(() => {
    writes.length = 0
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('confirms before deleting the role', async () => {
    stubRoleFetch()
    renderPane(<RolesSettingsPane />)
    const openControl = async () => {
      const remove = await screen.findByTestId('role-delete-auditor')
      fireEvent.click(remove)
      return remove
    }
    await expectConsentGate(openControl, 'role-delete-confirm')
    expect(deletions()[0].url).toContain('/v1/roles/auditor/')
    expect(deletions()[0].method).toBe('DELETE')
    // Locally deleted only after the consent, not before it.
    expect(JSON.parse(localStorage.getItem('swarm_custom_roles') ?? '[]')).toEqual([])
  })

  it('Cancel leaves the custom role in place', async () => {
    stubRoleFetch()
    renderPane(<RolesSettingsPane />)
    fireEvent.click(await screen.findByTestId('role-delete-auditor'))
    fireEvent.click(screen.getByTestId('role-delete-confirm-cancel'))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(
      JSON.parse(localStorage.getItem('swarm_custom_roles') ?? '[]').map(
        (role: { name: string }) => role.name,
      ),
    ).toEqual(['auditor'])
  })

  it('the trigger carries the consequence before the click, too', async () => {
    // The dialog is the second gate, not the first: the button's own tooltip has
    // to say what it does before anyone clicks it.
    stubRoleFetch()
    renderPane(<RolesSettingsPane />)
    const remove = await screen.findByTestId('role-delete-auditor')
    expect(remove.getAttribute('title')).toMatch(/cannot be restored/i)
  })

  it('names the role and says the definition is the only copy', async () => {
    stubRoleFetch()
    renderPane(<RolesSettingsPane />)
    fireEvent.click(await screen.findByTestId('role-delete-auditor'))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveAccessibleName('Delete custom role "auditor"?')
    expect(dialog).toHaveTextContent('auditor')
    expect(dialog).toHaveTextContent(/cannot be undone/i)
    expect(dialog).toHaveTextContent(/only copy|writing it again/i)
  })
})