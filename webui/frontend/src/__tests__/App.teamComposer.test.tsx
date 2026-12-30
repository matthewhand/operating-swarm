import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import App from '../App'
import { openAgentEditor } from '../lib/agentSettings'
import { ROLE_ASSIGNMENTS_CACHE_KEY } from '../lib/roleConsumers'

async function renderApp() {
  window.history.replaceState({}, '', '/chat')
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const view = render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  )
  // #1629: the chat surface is a lazy chunk now; wait for the first painted
  // frame instead of racing the dynamic import.
  await screen.findByRole('textbox', { name: 'Chat message' })
  return view
}

describe('SPA + team composer entry', () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ object: 'list', data: [] }),
      } as Response),
    )
  })

  afterEach(() => {
    window.history.replaceState({}, '', '/')
    vi.unstubAllGlobals()
  })

  it('opens the overlay from + without restoring a Home/Chat top nav', async () => {
    await renderApp()

    expect(screen.queryByRole('navigation', { name: 'Primary' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Home' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Chat' })).toBeNull()
    expect(
      screen.queryByRole('link', { name: 'Teams' }),
    ).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Add agent' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Create group' }))
    // #1222: the dialog is the Rigs composer now.
    expect(await screen.findByRole('dialog', { name: /groups/i })).toBeInTheDocument()
    expect(screen.getByTestId('team-drop-zone')).toHaveTextContent(/drop agents here/i)
    expect(screen.getByTestId('team-cos-select')).toBeDisabled()
    expect(screen.getAllByText(/add agents first/i).length).toBeGreaterThan(0)
    // #780: the Roles facet is the default tab below the permanent roster —
    // present on the opening frame and disabled until agents are added.
    expect(screen.getByTestId('team-roles-pane')).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(screen.getByRole('tab', { name: 'Roles' }))
    expect(screen.getByTestId('team-roles-pane')).toHaveAttribute('aria-disabled', 'true')
    // Overlay — Chat route stays mounted (REQ-364 / #364).
    expect(screen.getByRole('textbox', { name: 'Chat message' })).toBeInTheDocument()
  })
  it('opens Edit OMP and starts a separate unsaved group with the chosen provider', async () => {
    const relationships = { followups: { suggestions: ['omp_agent'] } }
    localStorage.setItem(ROLE_ASSIGNMENTS_CACHE_KEY, JSON.stringify(relationships))
    const mockFetch = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input)
      let body: unknown = { object: 'list', data: [] }
      if (url.includes('/v1/team-agents')) {
        body = {
          object: 'list',
          data: [
            { id: 'omp', name: 'OMP', kind: 'cli', source: 'cli:omp' },
            { id: 'followups', name: 'Follow-up specialist', kind: 'api', source: 'blueprint:followups' },
            { id: 'extra', name: 'An unrelated bot', kind: 'api', source: 'blueprint:extra' },
          ],
        }
      } else if (url.includes('/v1/preferences/')) {
        body = { object: 'user_preferences', role_assignments: relationships, values: {} }
      }
      return { ok: true, status: 200, json: async () => body } as Response
    })
    vi.stubGlobal('fetch', mockFetch)
    try {
      await renderApp()
      await act(async () => {
        openAgentEditor({ agentId: 'omp_agent', agentName: 'OMP', section: 'role' })
      })
      const editor = await screen.findByRole('dialog', { name: 'Edit OMP' })
      const group = await within(editor).findByRole('button', { name: 'Group chat with followups' })
      fireEvent.click(group)
      const composer = await screen.findByRole('dialog', { name: /groups/i })
      const roster = within(composer).getByTestId('team-drop-zone')
      const members = await within(roster).findAllByTestId('roster-member')
      expect(members.map((member) => member.textContent)).toEqual([
        expect.stringContaining('OMP'),
        expect.stringContaining('Follow-up specialist'),
      ])
      expect(mockFetch.mock.calls.some(([input, init]) =>
        String(input).includes('/v1/team-rosters') && init?.method === 'POST',
      )).toBe(false)
    } finally {
      localStorage.removeItem(ROLE_ASSIGNMENTS_CACHE_KEY)
    }
  })

})
