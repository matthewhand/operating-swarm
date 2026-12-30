/** Opening the rail must not poll native session stores for transcript timestamps. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import AgentSidebar from './AgentSidebar'
import * as cliSessions from '../lib/cliSessions'
import { PINNED_AGENTS_STORAGE_KEY } from '../lib/pinnedAgents'

/** Five host CLIs, so five derived CLI seats land on the rail. */
const CLI_NAMES = ['alpha', 'bravo', 'charlie', 'delta', 'echo']
function seat(id: string, name: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    object: 'blueprint' as const,
    name,
    description: name,
    abbreviation: null,
    required_mcp_servers: [] as string[],
    tags: [] as string[],
    installed: true,
    compiled: true,
    rail: true,
    ...extra,
  }
}

function jsonOk(data: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    json: async () => data,
  } as Response
}

function mockFetch() {
  return vi.fn().mockImplementation(async (input: RequestInfo) => {
    const url = String(input)
    if (url.includes('/v1/preferences')) {
      return jsonOk({
        object: 'user_preferences',
        principal: 'session:test',
        guest: true,
        empty: true,
        favourites: [],
        hidden_agents: [],
      })
    }
    if (url.includes('team-rosters') || url.includes('team_rosters')) {
      return jsonOk({ object: 'list', data: [] })
    }
    if (url.includes('/v1/remotes')) {
      return jsonOk({
        object: 'list',
        data: [],
        configured: [],
        kinds: [],
        team_members: [],
      })
    }
    if (url.includes('/v1/cli-agents')) {
      return jsonOk({
        clis: CLI_NAMES,
        known: CLI_NAMES,
        rail: [],
        configured: [],
        discovered: CLI_NAMES,
        installed: CLI_NAMES,
        suggestions: {},
        native_consensus: {},
        catalog: {},
      })
    }
    if (url.includes('/v1/herdr-agents')) {
      return jsonOk({ object: 'list', data: [] })
    }
    if (url.includes('/v1/blueprints')) {
      return jsonOk({ object: 'list', data: [seat('support', 'Support', { role: 'support' })] })
    }
    return jsonOk({ object: 'list', data: [] })
  })
}

describe('CLI rail activity', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem(PINNED_AGENTS_STORAGE_KEY, '[]')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('mounts configured CLI seats without fetching their native sessions in the background', async () => {
    vi.stubGlobal('fetch', mockFetch())
    const fetchSessions = vi.spyOn(cliSessions, 'fetchCliSessions')
    const client = new QueryClient({defaultOptions:{queries:{retry:false}}})
    const {container} = render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/chat']}>
          <AgentSidebar open onClose={() => undefined} />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    await waitFor(() => {
      for (const name of CLI_NAMES) {
        expect(container.querySelector(`[data-agent-id="${name}_agent"]`)).not.toBeNull()
      }
    })
    expect(fetchSessions).not.toHaveBeenCalled()
  })
})
