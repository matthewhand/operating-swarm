import { __resetRailPreviewScopeForTests } from '../../lib/railPreviewScope'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AgentSidebar from '../AgentSidebar'
import * as api from '../../lib/api'
import { ToastProvider } from '../DaisyUI'
import { HIDDEN_AGENTS_STORAGE_KEY } from '../../lib/hiddenAgents'
import { PINNED_AGENTS_STORAGE_KEY } from '../../lib/pinnedAgents'
import {
  NEW_SECTION_PLACEHOLDER,
  NEW_SECTION_TARGET,
  RAIL_SECTIONS_STORAGE_KEY,
  UNASSIGNED_SECTION_ID,
} from '../../lib/railSections'

const yesterday = Date.now() - 26 * 60 * 60 * 1000

function mockFetch() {
  return vi.fn().mockImplementation(async (input: RequestInfo) => {
    const url = String(input)
    if (url.includes('/v1/preferences')) {
      return {
        ok: true,
        json: async () => ({
          object: 'user_preferences',
          principal: 'session:test',
          guest: true,
          empty: true,
          favourites: [],
          hidden_agents: [],
        }),
      } as Response
    }
    if (url.includes('/v1/blueprints')) {
      return {
        ok: true,
        json: async () => ({
          object: 'list',
          data: [
            {
              id: 'codey',
              object: 'blueprint',
              name: 'Codey',
              description: 'Code assistant',
              rail_cache_scope: 'a'.repeat(64), last_message_at: yesterday,
              last_message: 'Recorded reply',
              rail: true,
            },
            {
              id: 'stewie',
              object: 'blueprint',
              name: 'Stewie',
              description: 'Helpful agent',
              rail_cache_scope: 'a'.repeat(64), last_message_at: yesterday,
              last_message: 'Recorded reply',
              rail: true,
            },
            {
              id: 'rakazo',
              object: 'blueprint',
              name: 'Rakazo',
              description: 'Remote helper',
              rail: true,
            },
          ],
        }),
      } as Response
    }
    if (url.includes('/v1/companies')) {
      return {
        ok: true,
        json: async () => ({
          object: 'list',
          data: [
            {
              object: 'company',
              id: 'acme-id',
              name: 'Acme',
              slug: 'acme',
              model_policy: {
                mode: 'allow_all',
                allowed_models: [],
                denied_models: [],
                default_model: '',
              },
              default_model: '',
            },
          ],
        }),
      } as Response
    }
    if (url.includes('/v1/remotes') || url.includes('remotes_catalog')) {
      return {
        ok: true,
        json: async () => ({
          object: 'list',
          data: [
            {
              id: 'trueforge',
              title: 'TrueForge',
              kind: 'trueforge',
              base_url: 'http://127.0.0.1:8792',
              configured: true,
            },
          ],
          configured: [
            {
              id: 'trueforge',
              title: 'TrueForge',
              kind: 'trueforge',
              base_url: 'http://127.0.0.1:8792',
              configured: true,
            },
          ],
        }),
      } as Response
    }
    return {
      ok: true,
      json: async () => ({ object: 'list', data: [], results: [] }),
    } as Response
  })
}

function renderRail() {
  // #1098: defineProperty — innerWidth is a getter-only accessor here.
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1920 })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={['/chat']}>
          <AgentSidebar open onClose={() => undefined} />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

async function loadedList() {
  const list = await screen.findByRole('navigation', { name: 'Agent list' })
  await waitFor(() => {
    expect(screen.queryByText('Loading agents…')).not.toBeInTheDocument()
  })
  return list
}

function sectionById(id: string) {
  return screen.getAllByTestId('rail-section').find((node) => node.getAttribute('data-section-id') === id)
}

async function openAgentMenu(name: RegExp) {
  const list = await loadedList()
  const row = await within(list).findByRole('link', { name })
  fireEvent.contextMenu(row)
  return screen.findByRole('menu', { name: /Actions for/ })
}

async function chooseMoveTo(target: string | RegExp) {
  fireEvent.click(await screen.findByTestId('rail-menu-move-to'))
  const submenu = await screen.findByTestId('rail-menu-move-to-submenu')
  const item =
    typeof target === 'string'
      ? within(submenu).getByRole('menuitem', { name: target })
      : within(submenu).getByRole('menuitem', { name: target })
  fireEvent.click(item)
}

describe('REQ-209 sidepane agent sections', () => {
  it('creates Proven working only on an explicit move, reuses it and restores it', async () => {
    const first = renderRail()
    await openAgentMenu(/Codey/)
    expect(screen.queryByText('Proven working')).toBeNull()
    await chooseMoveTo('Proven working')
    const group = () => screen.getAllByTestId('rail-section').find((section) =>
      within(section).queryByText('Proven working'),
    )!
    await waitFor(() => expect(within(group()).getByRole('link', { name: /Codey/ })).toBeInTheDocument())
    expect(within(group()).queryByRole('link', { name: /Rakazo/ })).toBeNull()
    await openAgentMenu(/Rakazo/)
    await chooseMoveTo('Proven working')
    first.unmount()
    renderRail()
    await loadedList()
    await waitFor(() => expect(within(group()).getByRole('link', { name: /Rakazo/ })).toBeInTheDocument())
    expect(within(group()).getByRole('link', { name: /Codey/ })).toBeInTheDocument()
    expect(screen.getAllByText('Proven working')).toHaveLength(1)
    await openAgentMenu(/Codey/)
    await chooseMoveTo('Unassigned')
    await waitFor(() => expect(within(group()).queryByRole('link', { name: /Codey/ })).toBeNull())
  })

  beforeEach(() => {
    __resetRailPreviewScopeForTests('a'.repeat(64))
    localStorage.clear()
    localStorage.setItem(PINNED_AGENTS_STORAGE_KEY, '[]')
    localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY, '[]')
    vi.stubGlobal('fetch', mockFetch())
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('keeps the pin grid above Unassigned and shows activity stamps on rows', async () => {
    localStorage.setItem(
      PINNED_AGENTS_STORAGE_KEY,
      JSON.stringify([{ id: 'stewie', name: 'Stewie' }]),
    )
    renderRail()
    const rail = await screen.findByTestId('os-agent-rail')
    const list = await loadedList()
    const grid = screen.getByTestId('agent-fav-grid')
    const unassigned = sectionById(UNASSIGNED_SECTION_ID)
    expect(unassigned).toBeTruthy()
    expect(within(unassigned!).getByTestId('rail-section-name')).toHaveTextContent('Unassigned')
    expect(grid.compareDocumentPosition(unassigned!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(within(list).getByRole('link', { name: /Codey/ })).toBeInTheDocument()
    expect(within(grid).getByRole('link', { name: 'Stewie' })).toBeInTheDocument()
    expect(within(list).queryByRole('link', { name: /Stewie/ })).not.toBeInTheDocument()
    expect(rail.querySelector('[data-testid="agent-fav-grid"]')).toBe(grid)
    const stamps = within(list).getAllByTestId('rail-row-timestamp')
    expect(stamps.length).toBeGreaterThan(0)
    expect(stamps[0].textContent).toMatch(/Yesterday|Today|AM|PM/)
  })

  it('right-click Move to → New section creates a section, places the agent, and focuses the title', async () => {
    renderRail()
    await openAgentMenu(/Rakazo/)
    await chooseMoveTo(NEW_SECTION_PLACEHOLDER)
    const rename = await screen.findByTestId('rail-section-rename')
    expect(rename).toHaveFocus()
    fireEvent.change(rename, { target: { value: 'stuff' } })
    fireEvent.blur(rename)
    await waitFor(() => {
      expect(screen.queryByTestId('rail-section-rename')).not.toBeInTheDocument()
    })
    const custom = screen
      .getAllByTestId('rail-section')
      .find((node) => node.getAttribute('data-section-custom') === 'true')
    expect(custom).toBeTruthy()
    expect(within(custom!).getByTestId('rail-section-name')).toHaveTextContent('stuff')
    expect(within(custom!).getByRole('link', { name: /Rakazo/ })).toBeInTheDocument()
    const unassigned = sectionById(UNASSIGNED_SECTION_ID)!
    expect(within(unassigned).queryByRole('link', { name: /Rakazo/ })).not.toBeInTheDocument()
    expect(within(unassigned).getByRole('link', { name: /Codey/ })).toBeInTheDocument()
    const stored = JSON.parse(localStorage.getItem(RAIL_SECTIONS_STORAGE_KEY) || '{}')
    expect(stored.sections[0].name).toBe('stuff')
    expect(stored.membership.rakazo).toBe(stored.sections[0].id)
  })

  it('Move to existing / Unassigned persists across remount', async () => {
    localStorage.setItem(
      RAIL_SECTIONS_STORAGE_KEY,
      JSON.stringify({
        sections: [{ id: 'sec_stuff', name: 'stuff', collapsed: false }],
        membership: { rakazo: 'sec_stuff' },
        unassignedCollapsed: false,
      }),
    )
    const first = renderRail()
    await loadedList()
    expect(within(sectionById('sec_stuff')!).getByRole('link', { name: /Rakazo/ })).toBeInTheDocument()
    await openAgentMenu(/Codey/)
    await chooseMoveTo('stuff')
    await waitFor(() => {
      expect(within(sectionById('sec_stuff')!).getByRole('link', { name: /Codey/ })).toBeInTheDocument()
    })
    first.unmount()
    renderRail()
    const list = await loadedList()
    expect(within(sectionById('sec_stuff')!).getByRole('link', { name: /Codey/ })).toBeInTheDocument()
    await openAgentMenu(/Codey/)
    fireEvent.click(await screen.findByTestId('rail-menu-move-to'))
    const submenu = await screen.findByTestId('rail-menu-move-to-submenu')
    expect(within(submenu).getByRole('menuitem', { name: 'stuff' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    fireEvent.click(within(submenu).getByRole('menuitem', { name: 'Unassigned' }))
    await waitFor(() => {
      expect(within(sectionById(UNASSIGNED_SECTION_ID)!).getByRole('link', { name: /Codey/ })).toBeInTheDocument()
    })
    // #1088: the Alt+N slot tips are gone; the row itself is the assertion.
    expect(within(list).getAllByTestId('rail-row-slot').length).toBeGreaterThan(0)
  })

  it('#497: Move to separates the section list from New section with a divider', async () => {
    renderRail()
    await openAgentMenu(/Rakazo/)
    fireEvent.click(await screen.findByTestId('rail-menu-move-to'))
    const submenu = await screen.findByTestId('rail-menu-move-to-submenu')
    const children = Array.from(submenu.children) as HTMLElement[]

    const dividerIndexes = children
      .map((node, index) =>
        node.getAttribute('data-testid') === 'rail-menu-submenu-divider' ? index : -1,
      )
      .filter((index) => index >= 0)
    // Exactly one rule — the destinations above it are one undivided list.
    expect(dividerIndexes).toHaveLength(1)

    const newSectionIndex = children.findIndex(
      (node) => node.querySelector(`[data-move-to="${NEW_SECTION_TARGET}"]`) !== null,
    )
    expect(newSectionIndex).toBeGreaterThan(dividerIndexes[0])
    // 'New section' is the last child, so the rule only ever separates it.
    expect(newSectionIndex).toBe(children.length - 1)

    // The destinations themselves are NOT separated from each other.
    const unassignedIndex = children.findIndex(
      (node) => node.querySelector('[data-move-to="unassigned"]') !== null,
    )
    expect(unassignedIndex).toBeGreaterThanOrEqual(0)
    expect(dividerIndexes[0]).toBeGreaterThan(unassignedIndex)
  })

  it('#173: right-clicking the rail background creates an empty section and focuses its title', async () => {
    renderRail()
    const list = await loadedList()
    fireEvent.contextMenu(list)
    const menu = await screen.findByRole('menu', { name: 'Actions for Side pane' })
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'New section' }))
    const rename = await screen.findByTestId('rail-section-rename')
    expect(rename).toHaveFocus()
    expect(rename).toHaveValue('')
    fireEvent.change(rename, { target: { value: 'locked comms' } })
    fireEvent.blur(rename)
    await waitFor(() => {
      expect(screen.queryByTestId('rail-section-rename')).not.toBeInTheDocument()
    })
    const custom = screen
      .getAllByTestId('rail-section')
      .find((node) => node.getAttribute('data-section-custom') === 'true')
    expect(custom).toBeTruthy()
    expect(within(custom!).getByTestId('rail-section-name')).toHaveTextContent('locked comms')
    // Empty until an agent is dragged in — the drop hint is the move path.
    expect(within(custom!).getByTestId('rail-section-empty')).toHaveTextContent('Drag agents here')
    expect(within(sectionById(UNASSIGNED_SECTION_ID)!).getByRole('link', { name: /Codey/ })).toBeInTheDocument()
  })

  it('collapses like Hidden Bots (name + count, hover toggle) and persists', async () => {
    localStorage.setItem(
      RAIL_SECTIONS_STORAGE_KEY,
      JSON.stringify({
        sections: [{ id: 'sec_stuff', name: 'stuff', collapsed: false }],
        membership: { rakazo: 'sec_stuff' },
        unassignedCollapsed: false,
      }),
    )
    const first = renderRail()
    await loadedList()
    const stuff = sectionById('sec_stuff')!
    expect(within(stuff).getByTestId('rail-section-count')).toHaveTextContent('1')
    expect(within(stuff).getByTestId('rail-section-toggle')).toBeInTheDocument()
    fireEvent.click(within(stuff).getByRole('button', { name: /Collapse stuff/ }))
    await waitFor(() => {
      expect(sectionById('sec_stuff')).toHaveAttribute('data-collapsed', 'true')
    })
    expect(within(sectionById('sec_stuff')!).queryByRole('link', { name: /Rakazo/ })).not.toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(RAIL_SECTIONS_STORAGE_KEY) || '{}').sections[0].collapsed).toBe(
      true,
    )
    first.unmount()
    renderRail()
    await loadedList()
    expect(sectionById('sec_stuff')).toHaveAttribute('data-collapsed', 'true')
    expect(within(sectionById('sec_stuff')!).getByTestId('rail-section-count')).toHaveTextContent('1')
  })

  it('keeps collapse across wide, compact, wide, expand, and compact again', async () => {
    localStorage.setItem(
      RAIL_SECTIONS_STORAGE_KEY,
      JSON.stringify({
        sections: [{ id: 'sec_stuff', name: 'stuff', collapsed: false }],
        membership: { rakazo: 'sec_stuff' },
        unassignedCollapsed: false,
      }),
    )
    localStorage.setItem(PINNED_AGENTS_STORAGE_KEY, JSON.stringify([{ id: 'codey', name: 'Codey' }]))
    const view = renderRail()
    await loadedList()
    const rail = screen.getByTestId('os-agent-rail')
    expect(rail).toHaveAttribute('data-avatar-only', 'false')
    const resizer = screen.getByRole('separator', { name: 'Resize agent sidebar' })

    fireEvent.click(within(sectionById('sec_stuff')!).getByRole('button', { name: /Collapse stuff/ }))
    fireEvent.click(screen.getByRole('button', { name: /Collapse Remote/ }))
    fireEvent.click(screen.getByRole('button', { name: /Collapse Unassigned/ }))
    await waitFor(() => {
      expect(sectionById('sec_stuff')).toHaveAttribute('data-collapsed', 'true')
      expect(sectionById('remote')).toHaveAttribute('data-collapsed', 'true')
      expect(sectionById(UNASSIGNED_SECTION_ID)).toHaveAttribute('data-collapsed', 'true')
    })
    expect(within(sectionById('sec_stuff')!).queryByRole('link', { name: /Rakazo/ })).not.toBeInTheDocument()
    expect(within(sectionById('remote')!).queryByRole('link', { name: /TrueForge/ })).not.toBeInTheDocument()
    expect(within(sectionById(UNASSIGNED_SECTION_ID)!).queryByRole('link', { name: /Stewie/ })).not.toBeInTheDocument()
    expect(within(screen.getByTestId('agent-fav-grid')).getByRole('link', { name: 'Codey' })).toBeInTheDocument()

    fireEvent.keyDown(resizer, { key: 'Home' })
    await waitFor(() => {
      expect(rail).toHaveAttribute('data-avatar-only', 'true')
    })
    const hiddenIds = screen.queryAllByTestId('rail-section').map((node) => node.getAttribute('data-section-id'))
    expect(hiddenIds).not.toContain('sec_stuff')
    expect(hiddenIds).not.toContain('remote')
    expect(hiddenIds).not.toContain(UNASSIGNED_SECTION_ID)
    const compactList = screen.getByTestId('agent-list-drop').querySelector('ul.os-rail-sections')
    for (const item of Array.from(compactList?.children ?? [])) {
      expect(item.getAttribute('data-section-id')).not.toBe('sec_stuff')
      expect(item.getAttribute('data-section-id')).not.toBe('remote')
      expect(item.getAttribute('data-section-id')).not.toBe(UNASSIGNED_SECTION_ID)
      if (item.getAttribute('data-collapsed') === 'true') {
        throw new Error('a collapsed section node is still mounted in avatar-only')
      }
    }
    expect(screen.queryByRole('link', { name: /Rakazo/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /TrueForge/ })).not.toBeInTheDocument()
    expect(within(screen.getByTestId('agent-fav-grid')).getByRole('link', { name: 'Codey' })).toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(RAIL_SECTIONS_STORAGE_KEY) || '{}').sections[0].collapsed).toBe(true)
    expect(JSON.parse(localStorage.getItem(RAIL_SECTIONS_STORAGE_KEY) || '{}').unassignedCollapsed).toBe(true)

    fireEvent.keyDown(resizer, { key: 'End' })
    await waitFor(() => {
      expect(rail).toHaveAttribute('data-avatar-only', 'false')
      expect(sectionById('sec_stuff')).toHaveAttribute('data-collapsed', 'true')
      expect(sectionById('remote')).toHaveAttribute('data-collapsed', 'true')
      expect(sectionById(UNASSIGNED_SECTION_ID)).toHaveAttribute('data-collapsed', 'true')
    })
    expect(within(sectionById('sec_stuff')!).getByRole('button', { name: /Expand stuff/ })).toBeInTheDocument()
    expect(within(sectionById('sec_stuff')!).queryByRole('link', { name: /Rakazo/ })).not.toBeInTheDocument()
    expect(within(sectionById('remote')!).queryByRole('link', { name: /TrueForge/ })).not.toBeInTheDocument()
    expect(within(screen.getByTestId('agent-fav-grid')).getByRole('link', { name: 'Codey' })).toBeInTheDocument()

    fireEvent.click(within(sectionById('sec_stuff')!).getByRole('button', { name: /Expand stuff/ }))
    fireEvent.click(within(sectionById('remote')!).getByRole('button', { name: /Expand Remote/ }))
    fireEvent.click(within(sectionById(UNASSIGNED_SECTION_ID)!).getByRole('button', { name: /Expand Unassigned/ }))
    await waitFor(() => {
      expect(sectionById('sec_stuff')).toHaveAttribute('data-collapsed', 'false')
      expect(within(sectionById('sec_stuff')!).getByRole('link', { name: /Rakazo/ })).toBeInTheDocument()
      expect(within(sectionById('remote')!).getByRole('link', { name: /TrueForge/ })).toBeInTheDocument()
      expect(within(sectionById(UNASSIGNED_SECTION_ID)!).getByRole('link', { name: /Stewie/ })).toBeInTheDocument()
    })

    fireEvent.keyDown(resizer, { key: 'Home' })
    await waitFor(() => {
      expect(rail).toHaveAttribute('data-avatar-only', 'true')
    })
    const expandedStuff = sectionById('sec_stuff')
    expect(expandedStuff).toBeTruthy()
    expect(expandedStuff).toHaveAttribute('data-collapsed', 'false')
    expect(within(expandedStuff!).getByRole('link', { name: /Rakazo/ })).toBeInTheDocument()
    expect(within(sectionById('remote')!).getByRole('link', { name: /TrueForge/ })).toBeInTheDocument()
    expect(within(screen.getByTestId('agent-fav-grid')).getByRole('link', { name: 'Codey' })).toBeInTheDocument()
    expect(within(sectionById(UNASSIGNED_SECTION_ID)!).queryByRole('link', { name: 'Codey' })).not.toBeInTheDocument()

    // Automatic buckets are component flags: they survive this mounted width
    // trip, and a remount starts them expanded again. Custom and Unassigned
    // collapse stay in the sections bag. The header only exists at wide width.
    fireEvent.keyDown(resizer, { key: 'End' })
    await waitFor(() => {
      expect(rail).toHaveAttribute('data-avatar-only', 'false')
    })
    fireEvent.click(within(sectionById('remote')!).getByRole('button', { name: /Collapse Remote/ }))
    await waitFor(() => {
      expect(sectionById('remote')).toHaveAttribute('data-collapsed', 'true')
    })
    fireEvent.keyDown(resizer, { key: 'Home' })
    await waitFor(() => {
      expect(rail).toHaveAttribute('data-avatar-only', 'true')
      expect(
        screen.queryAllByTestId('rail-section').map((node) => node.getAttribute('data-section-id')),
      ).not.toContain('remote')
    })
    fireEvent.keyDown(resizer, { key: 'End' })
    await waitFor(() => {
      expect(rail).toHaveAttribute('data-avatar-only', 'false')
      expect(sectionById('remote')).toHaveAttribute('data-collapsed', 'true')
    })
    view.unmount()
    renderRail()
    await loadedList()
    expect(sectionById('remote')).toHaveAttribute('data-collapsed', 'false')
    expect(within(sectionById('remote')!).getByRole('link', { name: /TrueForge/ })).toBeInTheDocument()
    expect(sectionById('sec_stuff')).toHaveAttribute('data-collapsed', 'false')
    expect(JSON.parse(localStorage.getItem(RAIL_SECTIONS_STORAGE_KEY) || '{}').sections[0].collapsed).toBe(false)
  })

  it('empty custom section shows Drag agents here; section menu rename / move / delete', async () => {
    localStorage.setItem(
      RAIL_SECTIONS_STORAGE_KEY,
      JSON.stringify({
        sections: [
          { id: 'sec_a', name: 'alpha', collapsed: false },
          { id: 'sec_b', name: 'beta', collapsed: false },
        ],
        membership: {},
        unassignedCollapsed: false,
      }),
    )
    renderRail()
    await loadedList()
    const alpha = sectionById('sec_a')!
    expect(within(alpha).getByTestId('rail-section-empty')).toHaveTextContent('Drag agents here')
    fireEvent.contextMenu(within(alpha).getByTestId('rail-section-header'))
    const menu = await screen.findByRole('menu', { name: 'Actions for alpha' })
    expect(within(menu).getByRole('menuitem', { name: 'Rename' })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitem', { name: 'Move up' })).toBeDisabled()
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Move down' }))
    await waitFor(() => {
      // Kind blocks (Remote/CLI/API) lead the rail; custom sections keep their
      // own persisted order beneath them.
      const ids = screen
        .getAllByTestId('rail-section')
        .filter((node) => node.getAttribute('data-section-custom') === 'true')
        .map((node) => node.getAttribute('data-section-id'))
      expect(ids.slice(0, 2)).toEqual(['sec_b', 'sec_a'])
    })
    fireEvent.contextMenu(within(sectionById('sec_a')!).getByTestId('rail-section-header'))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }))
    const rename = await screen.findByTestId('rail-section-rename')
    fireEvent.change(rename, { target: { value: 'renamed' } })
    fireEvent.blur(rename)
    await waitFor(() => {
      expect(within(sectionById('sec_a')!).getByTestId('rail-section-name')).toHaveTextContent('renamed')
    })
    fireEvent.contextMenu(within(sectionById('sec_a')!).getByTestId('rail-section-header'))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }))
    await waitFor(() => {
      expect(sectionById('sec_a')).toBeUndefined()
    })
    expect(sectionById(UNASSIGNED_SECTION_ID)).toBeTruthy()
  })

  it('Issue #163: lock toggle persists internal-only talk; Unassigned has no lock', async () => {
    localStorage.setItem(
      RAIL_SECTIONS_STORAGE_KEY,
      JSON.stringify({
        sections: [{ id: 'sec_stuff', name: 'stuff', collapsed: false, internalOnly: false }],
        membership: { rakazo: 'sec_stuff' },
        unassignedCollapsed: false,
      }),
    )
    const first = renderRail()
    await loadedList()
    const unassigned = sectionById(UNASSIGNED_SECTION_ID)!
    expect(within(unassigned).queryByTestId('rail-section-awareness-toggle')).not.toBeInTheDocument()
    const stuff = sectionById('sec_stuff')!
    // #968: when awareness is on (default), speech bubble icon is omitted to avoid header clutter
    expect(within(stuff).queryByTestId('rail-section-awareness-toggle')).not.toBeInTheDocument()

    // Right-click header to isolate members
    fireEvent.contextMenu(within(stuff).getByTestId('rail-section-header'))
    const menu1 = await screen.findByRole('menu', { name: 'Actions for stuff' })
    fireEvent.click(within(menu1).getByRole('menuitem', { name: 'Isolate members' }))

    await waitFor(() => {
      expect(sectionById('sec_stuff')).toHaveAttribute('data-internal-only', 'true')
    })
    expect(
      JSON.parse(localStorage.getItem(RAIL_SECTIONS_STORAGE_KEY) || '{}').sections[0].internalOnly,
    ).toBe(true)

    // Once isolated (internalOnly: true), the icon appears in the header
    const lock = within(sectionById('sec_stuff')!).getByTestId('rail-section-awareness-toggle')
    expect(lock).toHaveAttribute('aria-pressed', 'true')
    expect(lock).toHaveAttribute('aria-label', 'Inter-agent awareness off — members isolated')

    // Clicking the visible toggle restores awareness and hides the icon
    fireEvent.click(lock)
    await waitFor(() => {
      expect(sectionById('sec_stuff')).toHaveAttribute('data-internal-only', 'false')
    })
    expect(within(sectionById('sec_stuff')!).queryByTestId('rail-section-awareness-toggle')).not.toBeInTheDocument()

    // Right-click context menu toggle lifecycle after remount
    first.unmount()
    renderRail()
    await loadedList()

    // Isolate via context menu
    fireEvent.contextMenu(within(sectionById('sec_stuff')!).getByTestId('rail-section-header'))
    const menu2 = await screen.findByRole('menu', { name: 'Actions for stuff' })
    fireEvent.click(within(menu2).getByRole('menuitem', { name: 'Isolate members' }))
    await waitFor(() => {
      expect(sectionById('sec_stuff')).toHaveAttribute('data-internal-only', 'true')
    })
    expect(within(sectionById('sec_stuff')!).getByTestId('rail-section-awareness-toggle')).toBeInTheDocument()

    // Enable awareness via context menu
    fireEvent.contextMenu(within(sectionById('sec_stuff')!).getByTestId('rail-section-header'))
    const menu3 = await screen.findByRole('menu', { name: 'Actions for stuff' })
    fireEvent.click(within(menu3).getByRole('menuitem', { name: 'Enable inter-agent awareness' }))
    await waitFor(() => {
      expect(sectionById('sec_stuff')).toHaveAttribute('data-internal-only', 'false')
    })
    expect(within(sectionById('sec_stuff')!).queryByTestId('rail-section-awareness-toggle')).not.toBeInTheDocument()
  })
})

describe('#802 / #801 — pinning never erases section membership', () => {
  beforeEach(() => {
    __resetRailPreviewScopeForTests('a'.repeat(64))
    localStorage.clear()
    localStorage.setItem(PINNED_AGENTS_STORAGE_KEY, '[]')
    localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY, '[]')
    vi.stubGlobal('fetch', mockFetch())
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('right-click Unpin on a sectioned agent returns it to its assigned section', async () => {
    // Rakazo lives in sec_stuff AND is pinned (the #802 setup).
    localStorage.setItem(
      RAIL_SECTIONS_STORAGE_KEY,
      JSON.stringify({
        sections: [{ id: 'sec_stuff', name: 'stuff', collapsed: false }],
        membership: { rakazo: 'sec_stuff' },
      }),
    )
    localStorage.setItem(
      PINNED_AGENTS_STORAGE_KEY,
      JSON.stringify([{ id: 'rakazo', name: 'Rakazo' }]),
    )
    renderRail()
    await loadedList()

    // While pinned, the row is stripped from section lists (existing contract).
    expect(within(sectionById('sec_stuff')!).queryByRole('link', { name: /Rakazo/ })).not.toBeInTheDocument()

    // Right-click the pin → Unpin.
    const grid = screen.getByTestId('agent-fav-grid')
    fireEvent.contextMenu(within(grid).getByRole('link', { name: 'Rakazo' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Unpin' }))

    // #802: the agent must land back INSIDE its assigned section.
    await waitFor(() => {
      expect(within(sectionById('sec_stuff')!).getByRole('link', { name: /Rakazo/ })).toBeInTheDocument()
    })
    expect(within(sectionById(UNASSIGNED_SECTION_ID)!).queryByRole('link', { name: /Rakazo/ })).not.toBeInTheDocument()
    const stored = JSON.parse(localStorage.getItem(RAIL_SECTIONS_STORAGE_KEY) || '{}')
    expect(stored.membership.rakazo).toBe('sec_stuff')
  })

  it('Move to → New section on a PINNED agent unpins it into the new section (#801)', async () => {
    localStorage.setItem(
      PINNED_AGENTS_STORAGE_KEY,
      JSON.stringify([{ id: 'rakazo', name: 'Rakazo' }]),
    )
    renderRail()
    await loadedList()
    const grid = screen.getByTestId('agent-fav-grid')
    fireEvent.contextMenu(within(grid).getByRole('link', { name: 'Rakazo' }))
    await chooseMoveTo(NEW_SECTION_PLACEHOLDER)
    const rename = await screen.findByTestId('rail-section-rename')
    fireEvent.change(rename, { target: { value: 'moved' } })
    fireEvent.blur(rename)
    await waitFor(() => {
      expect(screen.queryByTestId('rail-section-rename')).not.toBeInTheDocument()
    })

    // #801: the agent is unpinned AND rendered inside the new section.
    await waitFor(() => {
      expect(within(screen.getByTestId('agent-fav-grid')).queryByRole('link', { name: 'Rakazo' })).not.toBeInTheDocument()
    })
    const custom = screen
      .getAllByTestId('rail-section')
      .find((node) => node.getAttribute('data-section-custom') === 'true')
    expect(custom).toBeTruthy()
    expect(within(custom!).getByTestId('rail-section-name')).toHaveTextContent('moved')
    expect(within(custom!).getByRole('link', { name: /Rakazo/ })).toBeInTheDocument()
  })

  it('Move to → existing section on a PINNED agent unpins it into that section (#801)', async () => {
    localStorage.setItem(
      RAIL_SECTIONS_STORAGE_KEY,
      JSON.stringify({
        sections: [{ id: 'sec_stuff', name: 'stuff', collapsed: false }],
      }),
    )
    localStorage.setItem(
      PINNED_AGENTS_STORAGE_KEY,
      JSON.stringify([{ id: 'rakazo', name: 'Rakazo' }]),
    )
    renderRail()
    await loadedList()
    const grid = screen.getByTestId('agent-fav-grid')
    fireEvent.contextMenu(within(grid).getByRole('link', { name: 'Rakazo' }))
    await chooseMoveTo('stuff')

    await waitFor(() => {
      expect(within(sectionById('sec_stuff')!).getByRole('link', { name: /Rakazo/ })).toBeInTheDocument()
    })
    expect(within(screen.getByTestId('agent-fav-grid')).queryByRole('link', { name: 'Rakazo' })).not.toBeInTheDocument()
    const stored = JSON.parse(localStorage.getItem(RAIL_SECTIONS_STORAGE_KEY) || '{}')
    expect(stored.membership.rakazo).toBe('sec_stuff')
    expect(JSON.parse(localStorage.getItem(PINNED_AGENTS_STORAGE_KEY) || '[]')).toEqual([])
  })

  it('duplicating a remote in a section assigns the duplicate to the same section without bumping to top', async () => {
    localStorage.setItem(
      RAIL_SECTIONS_STORAGE_KEY,
      JSON.stringify({
        sections: [{ id: 'sec_prod', name: 'Production', collapsed: false }],
        membership: { 'remote:trueforge': 'sec_prod' },
      }),
    )
    const createSpy = vi.spyOn(api, 'createRemote').mockResolvedValue({
      id: 'trueforge_copy',
      title: 'TrueForge copy',
      kind: 'trueforge',
      base_url: 'http://127.0.0.1:8792',
    } as unknown as api.RemoteConnection)

    renderRail()
    const list = await loadedList()
    const remoteLink = await within(list).findByRole('link', { name: /TrueForge/ })
    fireEvent.contextMenu(remoteLink)
    const duplicateItem = await screen.findByRole('menuitem', { name: 'Duplicate' })
    fireEvent.click(duplicateItem)

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'trueforge_copy',
          title: 'TrueForge copy',
          kind: 'trueforge',
        }),
      )
    })

    const stored = JSON.parse(localStorage.getItem(RAIL_SECTIONS_STORAGE_KEY) || '{}')
    expect(stored.membership['remote:trueforge_copy']).toBe('sec_prod')
  })
})
