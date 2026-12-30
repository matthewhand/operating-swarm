/**
 * #2558 — parent subagent history lives in Edit Agent as a Subagents
 * section next to Basics. Hidden when the seat cannot spawn and has
 * no stored runs. A row drills into a read-only run with Back.
 */
import { fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AgentEditor from '../AgentEditor'
import { ToastProvider } from '../DaisyUI'
import { saveAgentEdit } from '../../lib/agentEdits'
import { clearDynamicSubagents, registerDynamicSubagent } from '../../lib/dynamicSubagents'
import { viewportTierFromWidth } from '../../lib/responsivePrefs'

function setViewportWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  })
  document.documentElement.setAttribute('data-viewport', viewportTierFromWidth(width))
  window.dispatchEvent(new Event('resize'))
}

const catalog = [
  {
    id: 'support',
    object: 'blueprint' as const,
    name: 'OS Bot',
    description: 'Primary seat',
    abbreviation: null,
    required_mcp_servers: [] as string[],
    tags: [] as string[],
    installed: true,
    compiled: true,
    role: 'support',
  },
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
        return { ok: false, status: 404, json: async () => ({ error: 'not found' }) } as Response
      }
      if (url.includes('/v1/agents/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ new_chat_per_task: false, use_suggestions: false, folder: '' }),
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

function renderEditor(
  agentId = 'codey',
  extras: { initialSection?: string; initialRunId?: string } = {},
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AgentEditor isOpen onClose={vi.fn()} agentId={agentId} {...extras} />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

function seedParent(parentAgentId = 'codey') {
  registerDynamicSubagent({
    id: 'sub-web-input',
    name: 'Web input',
    parentAgentId,
    status: 'running',
    summary: 'Working the input bindings.',
    prompt: 'Bind web input events.',
    timestamp: Date.now() - 129_000,
  })
  registerDynamicSubagent({
    id: 'sub-web-controls',
    name: 'Web controls',
    parentAgentId,
    status: 'running',
    summary: 'Considering button placement.',
    prompt: 'Place the fixed button.',
    timestamp: Date.now() - 145_000,
  })
  registerDynamicSubagent({
    id: 'sub-ha-client',
    name: 'Ha client',
    parentAgentId,
    status: 'completed',
    summary: 'Client handshake documented.',
    prompt: 'Document the HA client.',
    result: 'Wrote the client notes.',
    timestamp: Date.now() - 26 * 60 * 1000,
    finishedAt: Date.now() - 26 * 60 * 1000,
  })
  registerDynamicSubagent({
    id: 'sub-ha-bridge',
    name: 'Ha bridge',
    parentAgentId,
    status: 'completed',
    summary: 'Bridge mapping finished.',
    prompt: 'Map the HA bridge.',
    result: 'Bridge table complete.',
    timestamp: Date.now() - 40 * 60 * 1000,
    finishedAt: Date.now() - 40 * 60 * 1000,
  })
}

beforeEach(() => {
  stubCatalog()
  sessionStorage.clear()
  window.localStorage.clear()
  clearDynamicSubagents()
  setViewportWidth(1280)
})

afterEach(() => {
  vi.unstubAllGlobals()
  sessionStorage.clear()
  window.localStorage.clear()
  clearDynamicSubagents()
  setViewportWidth(1280)
})

describe('AgentEditor Subagents section (#2558)', () => {
  it('hides the tab when the seat cannot spawn and has no history', () => {
    renderEditor('charles')
    const rail = screen.getByTestId('agent-editor-tabs')
    const labels = within(rail).getAllByRole('tab').map((tab) => tab.textContent)
    expect(labels).toEqual([
      'Basics',
      'Routines',
      'Connectors',
      'Model / Provider',
      'Role & wiring',
      'Media',
      'Memory',
      'Advanced',
    ])
    expect(screen.queryByRole('tab', { name: 'Subagents' })).toBeNull()
  })

  it('shows Subagents next to Basics when the parent has history', () => {
    seedParent('codey')
    renderEditor('codey')
    const rail = screen.getByTestId('agent-editor-tabs')
    const labels = within(rail).getAllByRole('tab').map((tab) => tab.textContent)
    expect(labels[0]).toBe('Basics')
    expect(labels[1]).toBe('Subagents')
    expect(labels[2]).toBe('Routines')
    fireEvent.click(within(rail).getByRole('tab', { name: 'Subagents' }))
    expect(screen.getByTestId('subagent-history-active')).toHaveTextContent('2')
    expect(screen.getByTestId('subagent-history-done')).toHaveTextContent('2')
    expect(screen.getByText('Web input')).toBeInTheDocument()
    expect(screen.getByText('Ha client')).toBeInTheDocument()
  })

  it('shows the tab for a Primary seat with no history yet', async () => {
    saveAgentEdit('codey', { role: 'primary' })
    renderEditor('codey')
    const tab = await screen.findByRole('tab', { name: 'Subagents' })
    fireEvent.click(tab)
    expect(screen.getByTestId('subagent-history-empty')).toHaveTextContent('No subagent runs yet')
  })

  it('shows Subagents for the Support seat id and retired support role', async () => {
    saveAgentEdit('support', { role: 'support' })
    renderEditor('support')
    expect(await screen.findByRole('tab', { name: 'Subagents' })).toBeInTheDocument()
  })

  it('lists Subagents in the 320 section dropdown for Primary', async () => {
    setViewportWidth(320)
    saveAgentEdit('support', { role: 'support' })
    renderEditor('support')
    const section = await screen.findByLabelText('Agent settings section')
    const labels = within(section).getAllByRole('option').map((option) => option.textContent)
    expect(labels).toContain('Subagents')
    expect(labels[0]).toBe('Basics')
    expect(labels[1]).toBe('Subagents')
    setViewportWidth(1280)
  })

  it('drills into a read-only run and returns with Back', () => {
    seedParent('codey')
    renderEditor('codey')
    fireEvent.click(within(screen.getByTestId('agent-editor-tabs')).getByRole('tab', { name: 'Subagents' }))
    fireEvent.click(screen.getByRole('button', { name: /Ha client/i }))
    const run = screen.getByTestId('subagent-run-view')
    expect(run).toBeInTheDocument()
    expect(within(run).getByTestId('subagent-run-prompt')).toHaveTextContent('Document the HA client.')
    expect(within(run).queryByRole('textbox')).toBeNull()
    expect(screen.queryByTestId('subagent-history')).toBeNull()
    fireEvent.click(within(run).getByRole('button', { name: 'Back' }))
    expect(screen.getByTestId('subagent-history')).toBeInTheDocument()
    expect(screen.queryByTestId('subagent-run-view')).toBeNull()
  })

  it('opens a focused run when the editor is deep-linked', () => {
    seedParent('codey')
    renderEditor('codey', { initialSection: 'subagents', initialRunId: 'sub-ha-client' })
    const run = screen.getByTestId('subagent-run-view')
    expect(run).toBeInTheDocument()
    expect(within(run).getByTestId('subagent-run-prompt')).toHaveTextContent('Document the HA client.')
    expect(within(run).queryByRole('textbox')).toBeNull()
    expect(within(screen.getByTestId('agent-editor-tabs')).getByRole('tab', { name: 'Subagents' }))
      .toHaveAttribute('aria-selected', 'true')
  })
})
