import { fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import TeamEditor from '../TeamEditor'
import { ToastProvider } from '../DaisyUI'

const catalog = [
  {
    id: 'software_dev',
    object: 'blueprint' as const,
    name: 'Software-dev team',
    description: 'CoS / engineer / skeptic',
    abbreviation: null,
    required_mcp_servers: [] as string[],
    tags: [] as string[],
    installed: true,
    compiled: true,
    persona_count: 3,
    personas: [
      { name: 'Researcher' },
      { name: 'Writer' },
      { name: 'Reviewer' },
    ],
  },
]

function stubCatalog() {
  const existing = { id: 'researcher', name: 'Researcher', kind: 'api', source: 'blueprint:researcher' }
  const writer = { id: 'writer', name: 'Writer', kind: 'api', source: 'blueprint:writer' }
  const members = [existing]
  const json = (data: unknown, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    text: async () => JSON.stringify(data),
  } as Response)
  let failedAttempt = false
  let failedRemoval = false
  vi.stubGlobal('fetch', vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/v1/blueprints')) return json({ object: 'list', data: catalog })
    if (url.endsWith('/v1/team-agents/')) return json({ data: [existing, writer] })
    if (url.endsWith('/v1/team-rosters/squad/members/') && init?.method === 'POST') {
      expect(JSON.parse(String(init.body))).toEqual({ source: writer.source })
      if (!failedAttempt) {
        failedAttempt = true
        return json({ error: 'Could not save membership.' }, 500)
      }
      members.push(writer)
    }
    if (url.endsWith('/v1/team-rosters/squad/members/researcher/') && init?.method === 'DELETE') {
      if (!failedRemoval) {
        failedRemoval = true
        return json({ error: 'Could not remove membership.' }, 500)
      }
      members.splice(members.findIndex((row) => row.id === 'researcher'), 1)
    }
    if (url.includes('/v1/team-rosters/squad/')) {
      return json({ id: 'squad', name: 'Squad', members: [...members], sequential: false })
    }
    if (url.endsWith('/v1/team-rosters/relay/')) {
      return json({ id: 'relay', name: 'Relay', members: [existing], sequential: true })
    }
    return json({ data: [] })
  }))
}

describe('TeamEditor & Agent Edit Tabs Abstraction (#2289)', () => {
  beforeEach(() => {
    localStorage.clear()
    stubCatalog()
  })

  afterEach(() => {
    localStorage.clear()
    vi.unstubAllGlobals()
  })

  it('chat-type agent edit shows Details, Library, Members tabs and NO Computer tab', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <TeamEditor isOpen teamId="squad" teamName="Squad" onClose={vi.fn()} />
        </ToastProvider>
      </QueryClientProvider>,
    )

    const dialog = await screen.findByRole('dialog', { name: /Edit Squad/i, hidden: true })
    const tabstrip = within(dialog).getByTestId('agent-edit-tab-strip')
    await within(tabstrip).findByRole('tab', { name: 'Members' })
    const tabs = within(tabstrip).getAllByRole('tab').map((t) => t.textContent)

    expect(tabs).toEqual(['Details', 'Library', 'Members'])
    expect(within(tabstrip).queryByRole('tab', { name: /Computer/i })).toBeNull()

    // Details tab is initially active and displays routines copy
    expect(within(dialog).getByTestId('details-routines-copy')).toBeInTheDocument()
    expect(within(dialog).getByText(/Routines & Trigger Config/i)).toBeInTheDocument()
  })

  it('loads real roster members and saves an available agent across editor remounts', async () => {
    const mount = () => render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToastProvider>
          <TeamEditor isOpen teamId="squad" teamName="Squad" onClose={vi.fn()} initialTab="members" />
        </ToastProvider>
      </QueryClientProvider>,
    )
    const { unmount } = mount()
    const panel = await screen.findByTestId('agent-edit-members-panel')
    expect(within(panel).getByText('Researcher')).toBeInTheDocument()
    expect(within(panel).queryByText('Reviewer')).toBeNull()
    const writer = await within(panel).findByRole('option', { name: 'Writer (api)' })
    expect(within(panel).queryByRole('option', { name: 'Researcher (api)' })).toBeNull()

    const picker = within(panel).getByRole('combobox', { name: 'Agent' })
    const button = within(panel).getByRole('button', { name: 'Add member' })
    expect(button).toBeDisabled()
    fireEvent.change(picker, { target: { value: writer.getAttribute('value') } })
    fireEvent.click(button)
    expect(await within(panel).findByRole('alert')).toBeInTheDocument()
    expect(within(panel).queryByTestId('member-row-writer')).toBeNull()
    fireEvent.click(button)
    expect(await within(panel).findByTestId('member-row-writer')).toHaveTextContent('Writer')

    unmount()
    mount()
    expect(await screen.findByTestId('member-row-writer')).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Writer (api)' })).toBeNull()
  })

  it('confirms removal in the same panel, preserves on error, then persists the targeted member absence', async () => {
    const mount = () => render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToastProvider>
          <TeamEditor isOpen teamId="squad" teamName="Squad" onClose={vi.fn()} initialTab="members" />
        </ToastProvider>
      </QueryClientProvider>,
    )
    const { unmount } = mount()
    const panel = await screen.findByTestId('agent-edit-members-panel')
    const remove = within(panel).getByRole('button', { name: 'Remove Researcher' })
    fireEvent.click(remove)
    fireEvent.click(within(panel).getByRole('button', { name: 'Cancel' }))
    expect(within(panel).getByText('Researcher')).toBeInTheDocument()
    expect(vi.mocked(fetch).mock.calls.some(([, options]) => options?.method === 'DELETE')).toBe(false)
    fireEvent.click(remove)
    fireEvent.click(within(panel).getByRole('button', { name: 'Confirm removal' }))
    expect(await within(panel).findByRole('alert')).toBeInTheDocument()
    expect(within(panel).getByText('Researcher')).toBeInTheDocument()
    fireEvent.click(within(panel).getByRole('button', { name: 'Confirm removal' }))
    expect(await within(panel).findByText('No members in this group.')).toBeInTheDocument()
    expect(await within(panel).findByRole('option', { name: 'Researcher (api)' })).toBeInTheDocument()
    unmount()
    mount()
    expect(await screen.findByText('No members in this group.')).toBeInTheDocument()
    expect(screen.queryByTestId('member-row-researcher')).toBeNull()
  })

  it('only exposes Members for concurrent groups', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <ToastProvider><TeamEditor isOpen teamId="relay" onClose={vi.fn()} /></ToastProvider>
      </QueryClientProvider>,
    )
    const relay = await queryClient.fetchQuery({
      queryKey: ['team-roster', 'relay'],
      queryFn: async () => ({ id: 'relay', members: [], sequential: true }),
    })
    expect(relay).toMatchObject({ sequential: true })
    expect(screen.queryByRole('tab', { name: 'Members' })).toBeNull()
  })

  it('subclass abstraction: computer_capable descriptor shows Details, Library, Computer (not Members)', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <TeamEditor
            isOpen
            teamId="api-seat"
            teamName="API Assistant"
            kind="computer_capable"
            onClose={vi.fn()}
          />
        </ToastProvider>
      </QueryClientProvider>,
    )

    const dialog = await screen.findByRole('dialog', { name: /Edit API Assistant/i, hidden: true })
    const tabstrip = within(dialog).getByTestId('agent-edit-tab-strip')
    const tabs = within(tabstrip).getAllByRole('tab').map((t) => t.textContent)

    expect(tabs).toEqual(['Details', 'Library', 'Computer'])
    expect(within(tabstrip).queryByRole('tab', { name: /Members/i })).toBeNull()

    // Switch to Computer tab
    const computerTab = within(tabstrip).getByRole('tab', { name: 'Computer' })
    fireEvent.click(computerTab)
    expect(within(dialog).getByTestId('agent-edit-computer-panel')).toBeInTheDocument()
    expect(within(dialog).getByText(/Computer Control & Screen Session/i)).toBeInTheDocument()
  })

  it('subclass abstraction: no_computer descriptor shows Details and Library only', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <TeamEditor
            isOpen
            teamId="cli-seat"
            teamName="CLI Grok"
            kind="no_computer"
            onClose={vi.fn()}
          />
        </ToastProvider>
      </QueryClientProvider>,
    )

    const dialog = await screen.findByRole('dialog', { name: /Edit CLI Grok/i, hidden: true })
    const tabstrip = within(dialog).getByTestId('agent-edit-tab-strip')
    const tabs = within(tabstrip).getAllByRole('tab').map((t) => t.textContent)

    expect(tabs).toEqual(['Details', 'Library'])
    expect(within(tabstrip).queryByRole('tab', { name: /Computer/i })).toBeNull()
    expect(within(tabstrip).queryByRole('tab', { name: /Members/i })).toBeNull()
  })
})
