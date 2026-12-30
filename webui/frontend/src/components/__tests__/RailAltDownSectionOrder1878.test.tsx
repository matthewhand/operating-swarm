/**
 * #1878 — Alt+Down must walk the rail in the order the rail SHOWS.
 *
 * The reported symptom: after stepping through the pinned agents, the next stop
 * is the SECOND visible section rather than the first.
 *
 * The navigation sequence is built from `orderedRows`, which is the flat,
 * pre-section catalog order (`applyRailOrder(catalogRows, railOrder)`). The rail
 * RENDERS `sectionBlocks`, which splices the derived OS / Remote / CLI / API
 * blocks ahead of the stored sections and Unassigned. Those two orders are not
 * the same list, so the first stop after the pin grid is whatever the catalog
 * order happens to start with — usually a CLI row, while the operator is looking
 * at the Remote section directly under the pins.
 *
 * This test asserts the behaviour the operator can see: the order Alt+Down
 * visits must equal the order the rows appear in the DOM.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, waitFor } from '@testing-library/react'
import { act } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import AgentSidebar from '../AgentSidebar'
import { PINNED_AGENTS_STORAGE_KEY } from '../../lib/pinnedAgents'
import { HIDDEN_AGENTS_STORAGE_KEY } from '../../lib/hiddenAgents'

function jsonOk(data: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data } as Response
}

const catalog = [
  {
    id: 'support',
    object: 'blueprint' as const,
    name: 'Support',
    description: 'Onboarding',
    abbreviation: null,
    required_mcp_servers: [] as string[],
    tags: [] as string[],
    installed: true,
    compiled: true,
    rail: true,
    role: 'support',
  },
  {
    id: 'rakazo',
    object: 'blueprint' as const,
    name: 'Rakazo',
    description: 'Engineer',
    abbreviation: null,
    required_mcp_servers: [] as string[],
    tags: [] as string[],
    installed: true,
    compiled: true,
    rail: true,
  },
]

const CLI_AGENT_RAIL = [
  {
    id: 'cli_agent',
    object: 'cli.agent',
    name: 'cli_agent',
    cli: 'agy',
    kind: 'cli',
    description: 'Host CLI',
    installed: true,
  },
]

const REMOTES = [
  {
    id: 'herdr',
    kind: 'herdr',
    title: 'Herdr',
    configured: true,
    usable: true,
    agents: [{ id: 'herdr:w3:p1', name: 'w3:p1' }],
  },
]

function mockFetch() {
  return vi.fn().mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
    const url = String(input)
    const method = String(init?.method || 'GET').toUpperCase()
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
    if (url.includes('/v1/cli-agents')) {
      return jsonOk({ rail: CLI_AGENT_RAIL, configured: [], discovered: [] })
    }
    if (url.includes('/v1/cli-sessions')) {
      void method
      return jsonOk({ object: 'cli_session_list', agent_id: 'cli_agent', cli: 'agy', can_list: false })
    }
    if (url.includes('/v1/herdr-agents')) {
      return jsonOk({ object: 'list', data: [] })
    }
    if (url.includes('/v1/remotes') || url.includes('remotes_catalog')) {
      return jsonOk(REMOTES)
    }
    if (url.includes('/v1/agents/designs')) {
      return jsonOk({ object: 'list', data: [] })
    }
    if (url.includes('api.github.com')) return jsonOk({}, 404)
    if (url.includes('/sessions')) {
      return jsonOk({ object: 'agent_session_list', agent_id: 'rakazo', sessions: [] })
    }
    if (url.includes('/v1/blueprints')) return jsonOk({ object: 'list', data: catalog })
    return jsonOk({ object: 'list', data: [] })
  })
}

/** Every row the rail actually shows, in DOM order. */
function renderedRailRowOrder(): string[] {
  const sections = [...document.querySelectorAll('[data-testid="rail-section"]')]
  const ids: string[] = []
  for (const section of sections) {
    for (const row of section.querySelectorAll('[data-rail-id]')) {
      const id = row.getAttribute('data-rail-id')
      if (id) ids.push(id)
    }
  }
  return ids
}

function renderedSectionOrder(): string[] {
  return [...document.querySelectorAll('[data-testid="rail-section"]')].map(
    (n) => n.getAttribute('data-section-id') || '',
  )
}

/** The rail id a landed chat URL names, mirroring `activeRailNavIndex`. */
function railIdFromSearch(search: string): string {
  const q = new URLSearchParams(search.replace(/^\?/, ''))
  const remote = q.get('remote')
  const team = q.get('team')
  const blueprint = q.get('blueprint') || q.get('agent')
  if (remote) return remote === 'herdr' ? 'remote:herdr' : `remote:${remote}`
  if (team) return `team:${team}`
  if (blueprint) return blueprint
  return ''
}

const landed: string[] = []

function LocationProbe() {
  const location = useLocation()
  landed.push(`${location.pathname}${location.search}`)
  return null
}

function renderRail() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/chat?blueprint=support']}>
        <Routes>
          <Route
            path="/chat"
            element={
              <>
                <AgentSidebar open onClose={() => undefined} />
                <LocationProbe />
              </>
            }
          />
          <Route path="/" element={<AgentSidebar open onClose={() => undefined} />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

function pressAltDown() {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }),
    )
  })
}

describe('#1878 Alt+Down follows the rail the operator can see', () => {
  beforeEach(() => {
    localStorage.clear()
    // The seeded default pin: `support` moves out of the section list into the
    // pin grid, so the pin grid is non-empty and the walk starts there.
    localStorage.setItem(PINNED_AGENTS_STORAGE_KEY, JSON.stringify([{ id: 'support', name: 'Support' }]))
    localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY, '[]')
    landed.length = 0
    vi.stubGlobal('fetch', mockFetch())
    window.history.replaceState({}, '', '/chat?blueprint=support')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('visits rows in the same order the rail renders them', async () => {
    renderRail()

    await waitFor(() => {
      expect(renderedSectionOrder()).toContain('remote')
    })
    const sections = renderedSectionOrder()
    const visual = renderedRailRowOrder()
    // Sanity: the fixture really does put a section above the CLI section, so
    // "skip the first section" is a real possibility in this rail.
    expect(sections.indexOf('remote')).toBeLessThan(sections.indexOf('cli'))

    landed.length = 0
    const walked: string[] = []
    for (let i = 0; i < visual.length + 3; i++) {
      pressAltDown()
      const href = landed[landed.length - 1]
      if (!href || href === '/chat?blueprint=support') break
      const id = railIdFromSearch(href.split('?')[1] || '')
      if (!id || walked[walked.length - 1] === id) break
      walked.push(id)
      // The handler anchors on `window.location.search`, so mirror the router.
      window.history.replaceState({}, '', href)
    }

    expect(walked).toEqual(visual)
  })
})