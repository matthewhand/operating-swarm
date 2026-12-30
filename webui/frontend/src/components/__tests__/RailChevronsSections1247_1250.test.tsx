/**
 * #1247 — directional scroll chevron indicators in ultra-compact mode.
 *
 * The avatar-only column conceals its native scrollbar; the 2rem bottom fade
 * (#99) is not enough to say "more agents this way". Two faint double-arrow
 * buttons bookend the column: `rail-scroll-chevron-up` when the list can
 * scroll up and `rail-scroll-chevron-down` when it can scroll down. Clicking
 * one scrolls the nav by one avatar tile.
 *
 * #1250 — subtle section capsule borders in ultra-compact mode.
 *
 * With the section headers hidden, the remaining avatar groups blend together.
 * Sections that carry rows are wrapped in the same subtle dashed capsule as
 * the pinned grid and expose their name via `title`/`aria-label`.
 */
import { __resetRailPreviewScopeForTests } from '../../lib/railPreviewScope'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import type React from 'react'
import AgentSidebar from '../AgentSidebar'
import { RailSections } from '../sidebar/RailSections'
import { ToastProvider } from '../DaisyUI'
import { HIDDEN_AGENTS_STORAGE_KEY } from '../../lib/hiddenAgents'
import { PINNED_AGENTS_STORAGE_KEY } from '../../lib/pinnedAgents'
import { ULTRACOMPACT_RAIL_WIDTH } from '../../lib/railResize'

/* ───────────────────────── #1247 (module-level) ───────────────────────── */

function baseProps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    AgentAvatar: ({ agentId }: { agentId: string }) => <span data-testid="avatar">{agentId}</span>,
    RailSectionHeader: () => null,
    RailSectionEmpty: () => null,
    Link: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    visiblePins: [],
    sectionBlocks: [],
    draggingId: null,
    dropActive: false,
    listDropActive: false,
    sectionDropId: null,
    isAvatarOnly: true,
    isPinnedId: () => false,
    isUnassignedSection: (id: string) => id === 'unassigned',
    editingSectionId: null,
    editingSectionName: '',
    loadingList: false,
    loadFailed: false,
    visibleCount: 0,
    allowSectionDrop: vi.fn(),
    dropOnSection: vi.fn(),
    setDropActive: vi.fn(),
    setListDropActive: vi.fn(),
    allowListUnfavourite: vi.fn(),
    dropUnfavourite: vi.fn(),
    openPaneMenuAt: vi.fn(),
    openSectionMenuAt: vi.fn(),
    setSubagentsCollapsed: vi.fn(),
    setSectionState: vi.fn(),
    toggleSectionCollapsed: vi.fn(),
    toggleSectionInternalOnly: vi.fn(),
    cancelSectionRename: vi.fn(),
    commitSectionRename: vi.fn(),
    cliRunningIds: new Set(),
    approvalWaitIds: new Set(),
    unreadIds: [],
    agentTurns: {},
    peekApprovalWait: () => false,
    peekCliRunning: () => false,
    navScrollRef: { current: null },
    updateCanScroll: vi.fn(),
    canScroll: false,
    canScrollUp: false,
    canScrollDown: false,
    orderedRows: [],
    renderAgentRow: () => null,
    renderRemoteRow: () => null,
    renderTeamRow: () => null,
    ...overrides,
  }
}

describe('#1247 directional scroll chevrons (module-level)', () => {
  it('hides both chevrons when the column cannot scroll either way', () => {
    render(
      <RailSections
        {...(baseProps({ canScrollUp: false, canScrollDown: false }) as React.ComponentProps<
          typeof RailSections
        >)}
      />,
    )
    expect(screen.queryByTestId('rail-scroll-chevron-up')).not.toBeInTheDocument()
    expect(screen.queryByTestId('rail-scroll-chevron-down')).not.toBeInTheDocument()
  })

  it('shows the up chevron only when canScrollUp is true', () => {
    render(
      <RailSections
        {...(baseProps({ canScrollUp: true }) as React.ComponentProps<typeof RailSections>)}
      />,
    )
    expect(screen.getByTestId('rail-scroll-chevron-up')).toBeInTheDocument()
    expect(screen.queryByTestId('rail-scroll-chevron-down')).not.toBeInTheDocument()
  })

  it('shows the down chevron only when canScrollDown is true', () => {
    render(
      <RailSections
        {...(baseProps({ canScrollDown: true }) as React.ComponentProps<typeof RailSections>)}
      />,
    )
    expect(screen.getByTestId('rail-scroll-chevron-down')).toBeInTheDocument()
    expect(screen.queryByTestId('rail-scroll-chevron-up')).not.toBeInTheDocument()
  })

  it('never renders the chevrons outside avatar-only mode', () => {
    render(
      <RailSections
        {...(baseProps({
          isAvatarOnly: false,
          canScrollUp: true,
          canScrollDown: true,
        }) as React.ComponentProps<typeof RailSections>)}
      />,
    )
    expect(screen.queryByTestId('rail-scroll-chevron-up')).not.toBeInTheDocument()
    expect(screen.queryByTestId('rail-scroll-chevron-down')).not.toBeInTheDocument()
  })

  it('clicking an indicator scrolls the nav by one avatar tile', () => {
    const scrollBy = vi.fn()
    const ref = { current: null as HTMLElement | null }
    render(
      <RailSections
        {...(baseProps({
          canScrollUp: true,
          canScrollDown: true,
          navScrollRef: ref,
        }) as React.ComponentProps<typeof RailSections>)}
      />,
    )
    // RailSections attaches the real scroller to the ref; spy on its scrollBy.
    const scroller = ref.current as HTMLElement
    expect(scroller).toBeTruthy()
    scroller.scrollBy = scrollBy as unknown as HTMLElement['scrollBy']
    fireEvent.click(screen.getByTestId('rail-scroll-chevron-up'))
    expect(scrollBy).toHaveBeenCalledWith({ top: -48, behavior: 'smooth' })
    fireEvent.click(screen.getByTestId('rail-scroll-chevron-down'))
    expect(scrollBy).toHaveBeenCalledWith({ top: 48, behavior: 'smooth' })
  })
})

describe('section capsules in ultra-compact mode (module-level)', () => {
  it('wraps a populated section and labels it with its name', () => {
    render(
      <RailSections
        {...(baseProps({
          sectionBlocks: [
            {
              id: 'dev',
              name: 'Dev',
              rows: [{ id: 'r1', kind: 'agent', agent: { id: 'a1', name: 'Ada' } }],
              collapsed: false,
              custom: false,
              internalOnly: false,
            },
          ],
          visibleCount: 1,
          renderAgentRow: () => <li data-testid="agent-row">Ada</li>,
        }) as React.ComponentProps<typeof RailSections>)}
      />,
    )
    const section = screen.getByTestId('rail-section')
    expect(section.className).toContain('os-rail-section--grouped')
    expect(section).toHaveAttribute('title', 'Dev')
    expect(section).toHaveAttribute('aria-label', 'Dev')
  })

  it('does not box an empty section', () => {
    render(
      <RailSections
        {...(baseProps({
          sectionBlocks: [
            {
              id: 'empty',
              name: 'Empty',
              rows: [],
              collapsed: false,
              custom: true,
              internalOnly: false,
            },
          ],
          visibleCount: 1,
        }) as React.ComponentProps<typeof RailSections>)}
      />,
    )
    const section = screen.getByTestId('rail-section')
    expect(section.className).not.toContain('os-rail-section--grouped')
  })

  it('leaves sections ungrouped outside avatar-only mode', () => {
    render(
      <RailSections
        {...(baseProps({
          isAvatarOnly: false,
          sectionBlocks: [
            {
              id: 'dev',
              name: 'Dev',
              rows: [{ id: 'r1', kind: 'agent', agent: { id: 'a1', name: 'Ada' } }],
              collapsed: false,
              custom: false,
              internalOnly: false,
            },
          ],
          visibleCount: 1,
          renderAgentRow: () => <li data-testid="agent-row">Ada</li>,
        }) as React.ComponentProps<typeof RailSections>)}
      />,
    )
    expect(screen.getByTestId('rail-section').className).not.toContain(
      'os-rail-section--grouped',
    )
  })
})

/* ─────────────────── the avatar-only section capsule CSS ─────────────────── */

describe('the avatar-only section capsule CSS', () => {
  const css = require('node:fs').readFileSync(
    require('node:path').resolve(__dirname, '../../index.css'),
    'utf8',
  ) as string

  function capsuleRule(): string {
    const match = css.match(
      /\.os-agent-sidebar--avatar-only \.os-rail-section--grouped\s*\{([^}]+)\}/,
    )
    expect(match, 'the ultra-compact section capsule rule exists').toBeTruthy()
    return match![1]
  }

  it('styles the grouped section as a subtle solid capsule', () => {
    const rule = capsuleRule()
    expect(rule).toMatch(/border-radius:\s*0\.75rem/)
    // SOLID, not dashed. A dashed ring reads as "provisional" or "drop target",
    // and the drag-in-flight drop affordance already owns that reading in this
    // rail — two dashed things next to each other stop meaning either.
    expect(rule).toMatch(/border:\s*1px solid/)
    expect(rule).toMatch(/color-mix\(in srgb, var\(--color-base-content\) 10%/)
    expect(rule).toMatch(/background:\s*color-mix\(in srgb, var\(--color-base-content\) 2%/)
    expect(rule).toMatch(/margin:\s*0\.35rem 0\.25rem/)
    expect(rule).toMatch(/padding:\s*0\.25rem 0\.15rem/)
  })

  it('gives EVERY section a top and a bottom divider of its own', () => {
    const rule = capsuleRule()
    // Two explicit sides, not one shorthand. The ticket's point is that a section
    // owns both edges, and a `border` shorthand would leave it at the mercy of a
    // later edit that collapsed them back into one line.
    expect(rule, 'a top divider on the section').toMatch(
      /border-top:\s*1px solid color-mix\(in srgb, var\(--color-base-content\) \d+%, transparent\)/,
    )
    expect(rule, 'a bottom divider on the section').toMatch(
      /border-bottom:\s*1px solid color-mix\(in srgb, var\(--color-base-content\) \d+%, transparent\)/,
    )
    // Stronger than the capsule's own sides, because a divider that vanishes
    // against the rail background is not a divider. Still the theme token, so it
    // re-derives per scheme rather than being one grey that disappears in one.
    const divider = Number(/border-top:\s*1px solid color-mix\([^,]+,\s*var\(--color-base-content\)\s*(\d+)%/.exec(rule)?.[1])
    const side = Number(/border:\s*1px solid color-mix\([^,]+,\s*var\(--color-base-content\)\s*(\d+)%/.exec(rule)?.[1])
    expect(Number.isFinite(divider)).toBe(true)
    expect(Number.isFinite(side)).toBe(true)
    expect(divider).toBeGreaterThan(side)
  })

  it('never collapses the divider on a first or last child', () => {
    // THE falsifier for "each section owns a line". If either of these appeared,
    // adjacent sections would share one edge and the middle section of a run would
    // have a divider only on its top — which is the exact arrangement the rule
    // exists to replace. Checked against the whole sheet, so a second rule
    // elsewhere cannot reintroduce it.
    expect(
      css,
      'a first/last-child divider exception makes the line a function of position',
    ).not.toMatch(/os-rail-section--grouped[^{]*:not\(:first-child\)/)
    expect(css).not.toMatch(/os-rail-section--grouped[^{]*:last-child[^{]*\{[^}]*border-top:\s*none/)
    expect(css).not.toMatch(/os-rail-section--grouped[^{]*:first-child[^{]*\{[^}]*border-bottom:\s*none/)
    // Nor a negative margin that would swallow the doubled pair into one line.
    const rule = capsuleRule()
    expect(rule, 'the gap between two sections must stay positive').not.toMatch(
      /margin(-block|-top|-bottom):\s*-/,
    )
  })

  it('keeps a populated section boxed and an empty one not, at every position', () => {
    // "Every section" includes the one that sits BETWEEN two others, which is
    // where a positional rule would have bitten.
    render(
      <RailSections
        {...(baseProps({
          sectionBlocks: [
            { id: 'a', name: 'A', rows: [{ id: 'r1', kind: 'agent', agent: { id: 'a1', name: 'Ada' } }], collapsed: false, custom: false, internalOnly: false },
            { id: 'b', name: 'B', rows: [{ id: 'r2', kind: 'agent', agent: { id: 'a2', name: 'Bo' } }], collapsed: false, custom: false, internalOnly: false },
            { id: 'c', name: 'C', rows: [{ id: 'r3', kind: 'agent', agent: { id: 'a3', name: 'Cy' } }], collapsed: false, custom: false, internalOnly: false },
          ],
          visibleCount: 3,
          renderAgentRow: () => <li data-testid="agent-row">row</li>,
        }) as React.ComponentProps<typeof RailSections>)}
      />,
    )
    const sections = screen.getAllByTestId('rail-section')
    expect(sections).toHaveLength(3)
    // All three carry the same class, including the middle one — so the divider
    // rule reaches every section rather than the ones at the ends of the list.
    for (const section of sections) {
      expect(section.className).toContain('os-rail-section--grouped')
    }
  })
})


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

describe('#1247 chevrons drive from the real rail scroll box', () => {
  beforeEach(() => {
    __resetRailPreviewScopeForTests('a'.repeat(64))
    localStorage.clear()
    localStorage.setItem(PINNED_AGENTS_STORAGE_KEY, '[]')
    localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY, '[]')
    // The ultra-compact (avatar-only) detent, which is where the avatar-only
    // column's native scrollbar is concealed and the chevrons take over
    // (#1289, #1350). Derived from the constant: the tier is 70px now, and a
    // hand-written 88 would quietly stop being avatar-only.
    localStorage.setItem('swarm_rail_width', String(ULTRACOMPACT_RAIL_WIDTH))
    vi.stubGlobal('fetch', mockFetch())
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1920 })
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('shows the down chevron mid-scroll and the up chevron after scrolling down', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/chat']}>
            <AgentSidebar open />
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    )
    const rail = await screen.findByTestId('os-agent-rail')
    expect(rail).toHaveAttribute('data-avatar-only', 'true')
    const nav = await screen.findByTestId('rail-agent-scroller')
    // Fake an overflowing avatar-only column, scrolled to the top.
    Object.defineProperty(nav, 'scrollHeight', { value: 600, configurable: true })
    Object.defineProperty(nav, 'clientHeight', { value: 200, configurable: true })
    Object.defineProperty(nav, 'scrollTop', { value: 0, configurable: true })
    fireEvent.scroll(nav)
    expect(await screen.findByTestId('rail-scroll-chevron-down')).toBeInTheDocument()
    expect(screen.queryByTestId('rail-scroll-chevron-up')).not.toBeInTheDocument()

    // Scroll into the middle → both directions exist.
    Object.defineProperty(nav, 'scrollTop', { value: 200, configurable: true })
    fireEvent.scroll(nav)
    expect(await screen.findByTestId('rail-scroll-chevron-up')).toBeInTheDocument()
    expect(screen.getByTestId('rail-scroll-chevron-down')).toBeInTheDocument()
  })
})
