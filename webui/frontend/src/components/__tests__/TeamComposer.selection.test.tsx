import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import TeamComposer from '../TeamComposer'
import { DRAG_MIME, encodeDragAgent } from '../../lib/teamRoster'
import type { TeamAgent } from '../../lib/api'

const AGENTS: TeamAgent[] = [
  { id: 'research-one', name: 'Research', kind: 'api', source: 'blueprint:research-one' },
  { id: 'research-two', name: 'Research', kind: 'api', source: 'blueprint:research-two' },
  { id: 'writer', name: 'Writer', kind: 'api', source: 'blueprint:writer' },
  { id: 'local-research', name: 'Research CLI', kind: 'cli', source: 'cli:local-research' },
]
const SAVED = {
  id: 'saved-roster', object: 'team_roster', name: 'Saved roster',
  members: [{ ...AGENTS[2], role: 'default' }], tools: [],
  wires: { handoff: false, as_tool: false }, chief_of_staff_id: null,
  chief_of_staff_instructions: '', sequential: true,
}

function json(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response
}

function renderComposer() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const tree = (isOpen: boolean) => (
    <QueryClientProvider client={client}>
      <TeamComposer isOpen={isOpen} onClose={() => {}} />
    </QueryClientProvider>
  )
  return { ...render(tree(true)), tree }
}

function rowByName(list: HTMLElement, name: string) {
  return within(list).getByText(name).closest('li') as HTMLElement
}

function writes() {
  return vi.mocked(fetch).mock.calls.filter(([, init]) => ['POST', 'PUT', 'DELETE'].includes(init?.method ?? ''))
}

describe('group roster selection and member search', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/v1/team-agents')) return json({ object: 'list', data: AGENTS })
      if (url.includes('/v1/team-rosters')) {
        if (init?.method === 'PUT' || init?.method === 'POST') {
          return json({ ...SAVED, ...JSON.parse(String(init.body)), id: init.method === 'PUT' ? SAVED.id : 'new-roster' })
        }
        return json({ object: 'list', data: [SAVED] })
      }
      if (url.includes('/v1/mcp-plugins')) return json({ object: 'mcp_plugins', scope: 'user', servers: [] })
      return { ok: false, status: 404, json: async () => ({}) } as Response
    }))
  })
  afterEach(() => vi.unstubAllGlobals())

  it('offers each saved roster through exactly one chooser', async () => {
    renderComposer()
    await within(screen.getByRole('combobox', { name: 'Select group' })).findByRole('option', { name: 'Saved roster · Sequential group' })
    const rosterChoosers = screen.getAllByRole('combobox').filter((select) => (
      within(select).queryByRole('option', { name: 'Saved roster · Sequential group' }) !== null
    ))
    expect(rosterChoosers).toHaveLength(1)
    expect(rosterChoosers[0]).toHaveAccessibleName('Select group')
    expect(screen.getByRole('button', { name: 'Create group' })).toBeEnabled()
  })

  it('loads and updates the selected roster, then creates a separate draft without saving on reset', async () => {
    renderComposer()
    const picker = screen.getByRole('combobox', { name: 'Select group' })
    await within(picker).findByRole('option', { name: 'Saved roster · Sequential group' })
    fireEvent.change(picker, { target: { value: SAVED.id } })
    expect(screen.getByRole('textbox', { name: 'Group name' })).toHaveValue('Saved roster')
    expect(within(screen.getByRole('list', { name: 'Roster members' })).getByText('Writer')).toBeInTheDocument()
    expect(screen.getByTestId('composer-relation')).toHaveAttribute('data-relation', 'sequential')
    expect(writes()).toHaveLength(0)
    fireEvent.change(screen.getByRole('textbox', { name: 'Group name' }), { target: { value: 'Renamed' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save roster' }))
    await waitFor(() => expect(writes()).toHaveLength(1))
    expect(writes()[0][0]).toContain('/v1/team-rosters/saved-roster/')
    expect(writes()[0][1]?.method).toBe('PUT')
    expect(JSON.parse(String(writes()[0][1]?.body))).toMatchObject({ name: 'Renamed', sequential: true })
    await screen.findByText('Saved roster “Renamed”. Relation: Sequential group.')
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }))
    expect(picker).toHaveValue('')
    expect(screen.getByRole('textbox', { name: 'Group name' })).toHaveValue('')
    expect(screen.queryByRole('list', { name: 'Roster members' })).not.toBeInTheDocument()
    expect(screen.getByTestId('composer-relation')).toHaveAttribute('data-relation', 'concurrent')
    expect(writes()).toHaveLength(1)
    fireEvent.change(screen.getByRole('textbox', { name: 'Group name' }), { target: { value: 'New group' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save roster' }))
    await waitFor(() => expect(writes()).toHaveLength(2))
    expect(writes()[1][1]?.method).toBe('POST')
    expect(JSON.parse(String(writes()[1][1]?.body))).toMatchObject({ name: 'New group', members: [], sequential: false })
  })

  it('filters case-insensitive names and IDs without confusing same-named members', async () => {
    renderComposer()
    const available = await screen.findByRole('list', { name: 'Available agents list' })
    const search = screen.getByRole('searchbox', { name: 'Search available agents' })
    fireEvent.change(search, { target: { value: '  RESEARCH  ' } })
    expect(within(available).getAllByText('Research')).toHaveLength(2)
    expect(within(available).queryByText('Writer')).not.toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /^CLI\b/ })).toHaveTextContent('1/1')
    fireEvent.change(search, { target: { value: 'RESEARCH-TWO' } })
    expect(within(available).getAllByText('Research')).toHaveLength(1)
    fireEvent.click(within(available).getByRole('button', { name: 'Add' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Group name' }), { target: { value: 'Filtered group' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save roster' }))
    await waitFor(() => expect(writes()).toHaveLength(1))
    expect(JSON.parse(String(writes()[0][1]?.body)).members).toMatchObject([{ id: 'research-two', source: 'blueprint:research-two' }])
    const clear = screen.getByRole('button', { name: 'Clear agent search' })
    clear.focus()
    fireEvent.click(clear)
    expect(search).toHaveValue('')
    expect(search).toHaveFocus()
    expect(within(available).getAllByText('Research')).toHaveLength(2)
    expect(within(available).getByText('Writer')).toBeInTheDocument()
    const addButtons = within(available).getAllByRole('button', { name: 'Add' })
    expect(addButtons[0]).toBeEnabled()
    expect(addButtons[1]).toBeDisabled()
  })

  it('keeps the query across kind tabs and preserves the original drag payload', async () => {
    renderComposer()
    const available = await screen.findByRole('list', { name: 'Available agents list' })
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search available agents' }), { target: { value: 'research' } })
    fireEvent.click(screen.getByRole('tab', { name: /^CLI\b/ }))
    const row = rowByName(available, 'Research CLI')
    const data: Record<string, string> = {}
    const transfer = { effectAllowed: '', setData: (kind: string, value: string) => { data[kind] = value }, getData: (kind: string) => data[kind] ?? '', types: [DRAG_MIME] }
    fireEvent.dragStart(row, { dataTransfer: transfer })
    expect(data[DRAG_MIME]).toBe(encodeDragAgent(AGENTS[3]))
    fireEvent.drop(screen.getByTestId('team-drop-zone'), { dataTransfer: transfer })
    expect(within(screen.getByRole('list', { name: 'Roster members' })).getByText('Research CLI')).toBeInTheDocument()
    expect(screen.getByRole('searchbox', { name: 'Search available agents' })).toHaveValue('research')
    fireEvent.click(screen.getByRole('tab', { name: /^API\b/ }))
    expect(within(available).getAllByText('Research')).toHaveLength(2)
  })

  it('shows an empty result without editing membership and closes a filtered-out context menu', async () => {
    const { unmount } = renderComposer()
    const available = await screen.findByRole('list', { name: 'Available agents list' })
    fireEvent.click(within(rowByName(available, 'Writer')).getByRole('button', { name: 'Add' }))
    fireEvent.contextMenu(rowByName(available, 'Writer'))
    expect(screen.getByRole('menu', { name: 'Actions for Writer' })).toBeInTheDocument()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search available agents' }), { target: { value: 'no-such-agent' } })
    expect(within(available).getByText(/No API agents match/)).toBeInTheDocument()
    expect(within(available).queryByRole('button', { name: 'Add' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(within(screen.getByRole('list', { name: 'Roster members' })).getByText('Writer')).toBeInTheDocument()
    expect(writes()).toHaveLength(0)
    unmount()
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
    expect(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))).not.toThrow()
  })

  it('clears transient search on closing and reopening the editor', async () => {
    const view = renderComposer()
    const available = await screen.findByRole('list', { name: 'Available agents list' })
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search available agents' }), { target: { value: 'writer' } })
    expect(within(available).queryByText('Research')).not.toBeInTheDocument()
    view.rerender(view.tree(false))
    view.rerender(view.tree(true))
    expect(screen.getByRole('searchbox', { name: 'Search available agents' })).toHaveValue('')
    expect(within(screen.getByRole('list', { name: 'Available agents list' })).getAllByText('Research')).toHaveLength(2)
    expect(writes()).toHaveLength(0)
  })
})
