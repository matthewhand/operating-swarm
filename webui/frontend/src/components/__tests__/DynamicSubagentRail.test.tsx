import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, act, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import AgentSidebar from '../AgentSidebar'
import {
  clearDynamicSubagents,
  loadDynamicSubagents,
  registerDynamicSubagent,
  updateDynamicSubagentStatus,
  DYNAMIC_SUBAGENT_SPAWNED_EVENT,
} from '../../lib/dynamicSubagents'

const baseBlueprints = [
  {
    id: 'codey',
    object: 'blueprint' as const,
    name: 'Codey',
    description: 'Code assistant',
    abbreviation: null,
    required_mcp_servers: [],
    tags: [],
    installed: true,
    compiled: true,
    role: 'engineer',
    rail: true,
  },
  {
    id: 'support_agent',
    object: 'blueprint' as const,
    name: 'Support Agent',
    description: 'Help Desk',
    abbreviation: null,
    required_mcp_servers: [],
    tags: [],
    installed: true,
    compiled: true,
    role: 'support',
    rail: true,
  },
]

function mockFetch() {
  return vi.fn().mockImplementation(async (input: RequestInfo) => {
    const url = String(input)
    if (url.includes('/v1/preferences')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          object: 'user_preferences',
          principal: 'session:test',
          favourites: [],
          hidden_agents: [],
        }),
      } as Response
    }
    if (url.includes('blueprints')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ object: 'list', data: baseBlueprints }),
      } as Response
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ object: 'list', data: [] }),
    } as Response
  })
}

describe('Dynamic Subagents Rail Integration (AgentSidebar first-class citizen)', () => {
  let queryClient: QueryClient

  beforeEach(() => {
    // #1098 upkeep: jsdom's 1024px default is the #1084 laptop tier, which
    // collapses section headers. These pins target rail-row behavior, not
    // responsive layout — run at the desktop viewport.
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1920 })
    window.localStorage.clear()
    clearDynamicSubagents()
    vi.stubGlobal('fetch', mockFetch())
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    })
  })

  afterEach(() => {
    window.localStorage.clear()
    clearDynamicSubagents()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function renderSidebar(blueprints = baseBlueprints) {
    return render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AgentSidebar open={true} blueprints={blueprints} />
        </MemoryRouter>
      </QueryClientProvider>,
    )
  }

  it('registers dynamic subagent and verifies it persists in storage and dispatches event', () => {
    const listener = vi.fn()
    window.addEventListener(DYNAMIC_SUBAGENT_SPAWNED_EVENT, listener)

    const list = registerDynamicSubagent({
      id: 'sub-review',
      name: 'Code Reviewer',
      parentAgentId: 'codey',
      role: 'engineer',
      status: 'completed',
      summary: 'Reviewed changes and checked coverage',
    })

    expect(list).toHaveLength(1)
    expect(list[0].id).toBe('sub-review')
    expect(list[0].name).toBe('Code Reviewer')
    expect(loadDynamicSubagents()).toHaveLength(1)
    expect(loadDynamicSubagents()[0].name).toBe('Code Reviewer')
    expect(listener).toHaveBeenCalledTimes(1)

    window.removeEventListener(DYNAMIC_SUBAGENT_SPAWNED_EVENT, listener)
  })

  it('never places a spawned subagent on the side pane or rail, active or done', async () => {
    registerDynamicSubagent({
      id: 'sub-review',
      name: 'Web input',
      parentAgentId: 'codey',
      role: 'engineer',
      status: 'completed',
      summary: 'Static analysis and test verifications',
    })
    registerDynamicSubagent({
      id: 'sub-live',
      name: 'Web controls',
      parentAgentId: 'codey',
      role: 'support',
      status: 'running',
      summary: 'Handling interactive query',
    })

    renderSidebar()

    expect(await screen.findByText('Codey')).toBeInTheDocument()
    expect(screen.queryByText('Subagents')).not.toBeInTheDocument()
    expect(screen.queryByText('Web input')).not.toBeInTheDocument()
    expect(screen.queryByText('Web controls')).not.toBeInTheDocument()
    expect(document.querySelector('[data-rail-id="sub-review"]')).toBeNull()
    expect(document.querySelector('[data-rail-id="sub-live"]')).toBeNull()
  })

  it('does not add a Subagents rail section when a spawn event fires while mounted', async () => {
    renderSidebar()

    expect(screen.queryByText('Subagents')).not.toBeInTheDocument()

    await act(async () => {
      registerDynamicSubagent({
        id: 'sub-live',
        name: 'Tv native',
        parentAgentId: 'codey',
        role: 'support',
        status: 'running',
        summary: 'Handling interactive query',
      })
    })

    expect(await screen.findByText('Codey')).toBeInTheDocument()
    expect(screen.queryByText('Subagents')).not.toBeInTheDocument()
    expect(screen.queryByText('Tv native')).not.toBeInTheDocument()
    expect(document.querySelector('[data-rail-id="sub-live"]')).toBeNull()
  })

  it('updates dynamic subagent status in storage without creating a rail row', async () => {
    registerDynamicSubagent({
      id: 'sub-status',
      name: 'Status Agent',
      parentAgentId: 'codey',
      role: 'engineer',
      status: 'running',
      summary: 'Task in progress',
    })

    renderSidebar()
    expect(await screen.findByText('Codey')).toBeInTheDocument()
    expect(screen.queryByText('Status Agent')).not.toBeInTheDocument()

    await act(async () => {
      updateDynamicSubagentStatus('sub-status', 'completed', 'Task finished successfully')
    })

    const updated = loadDynamicSubagents().find((s) => s.id === 'sub-status')
    expect(updated?.status).toBe('completed')
    expect(updated?.summary).toBe('Task finished successfully')
    expect(document.querySelector('[data-rail-id="sub-status"]')).toBeNull()
  })
})

// #2558: spawned helpers stay off the rail. The mapper may still carry a
// timestamp for other surfaces, but the side pane must not grow a row.
describe('Dynamic Subagent rail exclusion (#2558)', () => {
  let queryClient: QueryClient

  beforeEach(() => {
    window.localStorage.clear()
    clearDynamicSubagents()
    vi.stubGlobal('fetch', mockFetch())
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
  })

  afterEach(() => {
    window.localStorage.clear()
    clearDynamicSubagents()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('does not render a rail row or timestamp for a spawned subagent', async () => {
    registerDynamicSubagent({
      id: 'sub-timed',
      name: 'Timed Worker',
      parentAgentId: 'codey',
      role: 'engineer',
      status: 'completed',
      timestamp: Date.now(),
    })

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AgentSidebar open={true} blueprints={baseBlueprints} />
        </MemoryRouter>
      </QueryClientProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText('Codey')).toBeInTheDocument()
    })
    expect(document.querySelector('[data-rail-id="sub-timed"]')).toBeNull()
    expect(screen.queryByText('Timed Worker')).not.toBeInTheDocument()
  })
})
