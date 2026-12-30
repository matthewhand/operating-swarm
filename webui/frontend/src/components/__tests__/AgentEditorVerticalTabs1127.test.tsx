/**
 * #1127 — the Edit Agent editor is a vertical-tab surface, not an endless stack.
 *
 * The editor had grown to ~18 stacked sections (role picker, #532 wiring,
 * LLM overrides, voice, toggles…) requiring a long scroll. The sections are
 * now grouped into tab panels with a vertical tab rail (the editor is
 * tall, not wide):
 *
 *   Basics            — avatar, name, prompt/instructions
 *   Subagents         — parent history, only when the seat can spawn or has runs
 *   Routines          — this seat's routines
 *   Connectors        — MCP tool grants, skills and packs
 *   Model / Provider  — blueprint, inference order, per-kind LLM override
 *   Role & wiring     — the #532 role picker, wire-up, mailbox ACL
 *   Media             — gallery, still avatar, persona avatars
 *   Memory            — #1391 conventions + template export preview
 *   Advanced          — title, chrome, voice, workspace, toggles, context detail
 *
 * Inactive panels stay mounted-but-hidden so in-progress edits and the
 * hydration contract (#592) survive tab switches. Opening the editor lands
 * on Basics; a stored tab is not restored.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import AgentEditor from '../AgentEditor'
import { ToastProvider } from '../DaisyUI'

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
      if (url.includes('/v1/agents/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            new_chat_per_task: false,
            use_suggestions: false,
            folder: '',
          }),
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

beforeEach(() => {
  stubCatalog()
  sessionStorage.clear()
})

describe('#1127 vertical tab rail', () => {
  it('renders a vertical tablist with the section tabs', () => {
    renderEditor()
    const rail = screen.getByTestId('agent-editor-tabs')
    expect(rail).toHaveAttribute('role', 'tablist')
    expect(rail).toHaveAttribute('aria-orientation', 'vertical')
    const tabs = within(rail).getAllByRole('tab')
    // Subagents sits next to Basics only when the seat can spawn or already
    // has history. This default seat has neither, so the pinned list stays exact.
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'Basics',
      'Routines',
      'Connectors',
      'Model / Provider',
      'Role & wiring',
      'Media',
      'Memory',
      'Advanced',
    ])
  })

  it('#1391 Memory tab mounts the agent memory panel', () => {
    renderEditor()
    fireEvent.click(within(screen.getByTestId('agent-editor-tabs')).getByRole('tab', { name: 'Memory' }))
    const panel = screen.getByTestId('agent-memory-panel')
    expect(panel.closest('[role="tabpanel"]')).not.toHaveAttribute('hidden')
  })

  it('opens on Basics: name is visible with no clicks, avatar body picker panel active (#2564)', async () => {
    renderEditor()
    const nameTrigger = screen.getByTestId('agent-field-name-trigger')
    expect(nameTrigger).toBeVisible()
    await waitFor(() => expect(nameTrigger).toHaveTextContent('Charles'))
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument()
    const avatarPanel = screen
      .getByTestId('agent-avatar-body-picker')
      .closest('[role="tabpanel"]')
    expect(avatarPanel).toHaveAttribute('aria-labelledby', 'agent-editor-tab-basics')
    expect(avatarPanel).not.toHaveAttribute('hidden')
  })

  it('switching tabs reveals that panel and hides the others', () => {
    renderEditor()
    fireEvent.click(within(screen.getByTestId('agent-editor-tabs')).getByRole('tab', { name: 'Advanced' }))
    const voicePanel = screen.getByLabelText('Speech mode').closest('[role="tabpanel"]')
    expect(voicePanel).not.toHaveAttribute('hidden')
    const rolePanel = screen.getByLabelText('Role').closest('[role="tabpanel"]')
    expect(rolePanel).toHaveAttribute('hidden')
  })

  it('always reopens on Basics when closed and reopened without initialSection (#2564)', () => {
    const first = renderEditor()
    fireEvent.click(within(screen.getByTestId('agent-editor-tabs')).getByRole('tab', { name: 'Model / Provider' }))
    first.unmount()
    renderEditor()
    const active = within(screen.getByTestId('agent-editor-tabs')).getByRole('tab', { selected: true })
    expect(active).toHaveTextContent('Basics')
  })
})

describe('#1127 section placement (contracts preserved)', () => {
  it('Role & wiring owns the #532 picker, explanation, and wire-up', async () => {
    renderEditor('charles')
    fireEvent.click(within(screen.getByTestId('agent-editor-tabs')).getByRole('tab', { name: 'Role & wiring' }))
    const rolePanel = screen.getByLabelText('Role').closest('[role="tabpanel"]')
    expect(rolePanel).not.toHaveAttribute('hidden')
    expect(within(rolePanel as HTMLElement).getByTestId('role-explanation')).toBeInTheDocument()
    // Worker default: no wire-up block on the default role.
    expect(within(rolePanel as HTMLElement).queryByTestId('role-consumer-wireup')).toBeNull()
    // Non-worker role reveals the #532 wire-up inside the same panel.
    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'suggestions' } })
    await waitFor(() => {
      expect(screen.getByTestId('role-consumer-wireup')).toBeInTheDocument()
    })
    expect(screen.getByTestId('role-consumer-wireup').closest('[role="tabpanel"]')).toBe(rolePanel)
  })

  it('Model / Provider owns the blueprint picker and LLM overrides (#2564)', () => {
    renderEditor('codey')
    fireEvent.click(within(screen.getByTestId('agent-editor-tabs')).getByRole('tab', { name: 'Model / Provider' }))
    const blueprint = screen.getByLabelText('Blueprint')
    const panel = blueprint.closest('[role="tabpanel"]')
    expect(panel).not.toHaveAttribute('hidden')
    expect(within(panel as HTMLElement).getAllByText(/LLM override/i).length).toBeGreaterThan(0)
  })

  it('Basics owns the avatar body picker and Media owns the still avatar generator (#2564)', () => {
    renderEditor('charles')
    expect(screen.getByTestId('agent-avatar-body-picker').closest('[role="tabpanel"]')).not.toHaveAttribute('hidden')
    fireEvent.click(within(screen.getByTestId('agent-editor-tabs')).getByRole('tab', { name: 'Media' }))
    expect(screen.getByTestId('agent-editor-avatar').closest('[role="tabpanel"]')).not.toHaveAttribute('hidden')
  })
})
