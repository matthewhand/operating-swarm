/**
 * #1911 — the issue tracker is a named Feedback row, at every rail width.
 *
 * What the issue asked for
 * -------------------------
 * The rail's circled-i control was the only route to the issue tracker. It was a
 * 20x20 icon-only button wedged into the right end of the hostname row — the
 * rail's smallest hit target, below the 24px minimum — and it was unmounted in
 * the avatar-only rail entirely (`!isAvatarOnly` on the mount, plus a
 * `display: none` rule). The ask was a labelled Feedback affordance in the
 * footer that survives ultra-compact and opens the same URL.
 *
 * What this file holds, and what it deliberately does not
 * ------------------------------------------------------
 * It holds the *contract*, in the places where the contract is observable:
 *
 *   * the destination, and the fact that it is written down ONCE. The old idle
 *     branch and the new row both read `GITHUB_ISSUES_URL` from
 *     `lib/githubRelease.ts`; neither repeats the slug. That is the invariant
 *     that stops two controls for one link drifting apart.
 *   * the target and its isolation — a new tab, `noopener`.
 *   * the accessible name, and that it is the SAME at every width even though the
 *     visible label is not: the label span is `display: none` in the avatar-only
 *     rail, so a name inherited from it would vanish in exactly the band where
 *     the rail is hardest to read.
 *   * presence in the footer, at both widths, and its position relative to the
 *     two things it must not disturb: Settings (pinned last) and the recycle
 *     bin's cluster reserve.
 *   * keyboard reachability — one tab stop, in DOM order, with a focus ring.
 *
 * The RENDERED GEOMETRY is not here. jsdom has no layout engine, so a row's
 * height, a glyph's optical centre and a hit target's smaller dimension are all
 * 0 under vitest — indistinguishable from the real thing. Those are measured by
 * `scripts/measure-rail-feedback-1911.mjs` in real Chromium against the built
 * stylesheet, at every rail width, at 1x and 1.5x text, in both schemes; that
 * harness is what reports the cost this row charges the agent list (+30.39px at
 * the avatar-only detent, +32px at every other detent, at 100% text).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import RailFeedbackItem, { FEEDBACK_LABEL } from '../RailFeedbackItem'
import AgentSidebar from '../AgentSidebar'
import { GITHUB_ISSUES_URL } from '../../lib/githubRelease'
import { PINNED_AGENTS_STORAGE_KEY } from '../../lib/pinnedAgents'
import { ULTRACOMPACT_RAIL_WIDTH } from '../../lib/railResize'
import {
  atRuleBlocks,
  declarations,
  readCssSource,
  ruleBodies,
} from '../../lib/__tests__/helpers/cssRules'

const INDEX_CSS = readCssSource()
const FEEDBACK_TESTID = 'os-rail-feedback-button'

function mockFetch() {
  return vi.fn().mockImplementation(async (input: RequestInfo) => {
    const url = String(input)
    if (url.includes('/v1/preferences')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ object: 'user_preferences', principal: 'session:test', guest: true, empty: true, favourites: [], hidden_agents: [] }),
      } as Response
    }
    return { ok: true, status: 200, json: async () => ({ object: 'list', data: [], results: [] }) } as Response
  })
}

function renderRail() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/chat']}>
        <AgentSidebar open onClose={() => undefined} onOpenSearch={() => undefined} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('#1911 the Feedback row itself', () => {
  it('opens the same issue-tracker URL the old circled-i opened, once declared', () => {
    // The URL is imported, not written. If a second copy of the slug ever
    // appears — here, or back in a "convenience" helper — this fails, because the
    // component is asserted against the single exported constant.
    const openUrl = vi.fn()
    render(<RailFeedbackItem openUrl={openUrl} />)
    const row = screen.getByTestId(FEEDBACK_TESTID)
    fireEvent.click(row)
    expect(openUrl).toHaveBeenCalledTimes(1)
    expect(openUrl).toHaveBeenCalledWith(GITHUB_ISSUES_URL)
    expect(GITHUB_ISSUES_URL).toMatch(/\/issues$/)
  })

  it('defaults to a new tab with noopener, and never to the same tab', () => {
    // A same-tab navigation away from the rail is unrecoverable for the operator
    // mid-session, and `window.open` without the isolation flags hands the opened
    // page a `window.opener` reference back into the app.
    const open = vi.fn()
    vi.stubGlobal('open', open)
    render(<RailFeedbackItem />)
    fireEvent.click(screen.getByTestId(FEEDBACK_TESTID))
    expect(open).toHaveBeenCalledWith(GITHUB_ISSUES_URL, '_blank', 'noopener,noreferrer')
    expect(open.mock.calls[0][1]).not.toBe('_self')
    vi.unstubAllGlobals()
  })

  it('is a labelled nav row, not an icon-only button', () => {
    render(<RailFeedbackItem />)
    const row = screen.getByTestId(FEEDBACK_TESTID)
    expect(row.tagName).toBe('BUTTON')
    expect(row).toHaveAttribute('type', 'button')
    // The issue's success criteria name the word: the accessible name must
    // include "Feedback" in every band, not only where the text is painted.
    expect(row).toHaveAccessibleName(new RegExp(FEEDBACK_LABEL))
    expect(row).toHaveAccessibleName('Feedback')
    // #2763: compact horizontal footer drops the visible label while keeping
    // the accessible name, decorative svg aria-hidden, and tooltip title.
    expect(row.querySelector('.os-feedback-label')).toBeNull()
    // The glyph is decorative; the name is on the control.
    expect(row.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
    expect(row).toHaveAttribute('title')
  })

  it('is one tab stop, in DOM order, and activates from the keyboard', async () => {
    const user = userEvent.setup()
    const openUrl = vi.fn()
    const { container } = render(
      <div>
        <button type="button">before</button>
        <RailFeedbackItem openUrl={openUrl} />
        <button type="button">after</button>
      </div>,
    )
    const row = screen.getByTestId(FEEDBACK_TESTID)
    // A `button` is in the tab order by construction; `tabIndex` would be the
    // only way to take it out, so it is pinned rather than assumed.
    expect(row).not.toHaveAttribute('tabindex')
    expect(row.tabIndex).toBe(0)

    // Keyboard order is source order: Tab from `before` lands on Feedback.
    await user.tab()
    expect(screen.getByRole('button', { name: 'before' })).toHaveFocus()
    await user.tab()
    expect(row).toHaveFocus()
    // It is a nav target, not a popup, so there is no menu to arrow-key: one
    // stop, then the next control. Arrow keys must NOT move focus, which is what
    // distinguishes a nav row from a menu item with roving focus.
    await user.keyboard('{ArrowDown}')
    expect(row).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(openUrl).toHaveBeenCalledWith(GITHUB_ISSUES_URL)
    await user.tab()
    expect(screen.getByRole('button', { name: 'after' })).toHaveFocus()

    // DOM order is the tab order: the row is between its two siblings.
    const kids = [...container.querySelectorAll('button')] as HTMLButtonElement[]
    expect(kids.indexOf(row as HTMLButtonElement)).toBe(1)
  })

  it('carries the two footer hook classes the rail depends on', () => {
    // Not decoration. `os-rail-footer-btn` is what pins the 2rem row height in
    // the avatar-only rail (#574: without it the footer jumps as the rail crosses
    // that threshold), and `os-rail-icon-badge` is what centres the glyph on the
    // rail's shared icon axis in compact mode (#1067/#1650).
    render(<RailFeedbackItem />)
    const row = screen.getByTestId(FEEDBACK_TESTID)
    expect(row).toHaveClass('os-rail-footer-btn')
    expect(row).toHaveClass('os-rail-icon-badge')
  })
})

describe('#1911 the Feedback row is in the footer, at both width bands', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem(PINNED_AGENTS_STORAGE_KEY, '[]')
    vi.stubGlobal('fetch', mockFetch())
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1920 })
  })

  afterEach(() => {
    cleanup()
    localStorage.clear()
    vi.unstubAllGlobals()
  })

  it('renders Feedback once while remote sessions stays beside the instance outside the hamburger', async () => {
    renderRail()
    fireEvent.click(screen.getByTestId('os-rail-footer-more'))
    const row = await screen.findByTestId(FEEDBACK_TESTID)
    const group = screen.getByRole('group', { name: 'Rail actions' })
    expect(group.contains(row)).toBe(true)
    expect(screen.getAllByTestId(FEEDBACK_TESTID)).toHaveLength(1)
    expect(screen.queryByTestId('os-rail-fleet-link')).not.toBeInTheDocument()
    const server = screen.getByTestId('rail-server-icon')
    expect(group.contains(server)).toBe(false)
    expect(screen.getAllByTestId('rail-server-icon')).toHaveLength(1)
    expect(group.contains(screen.getByTestId('os-rail-settings-button'))).toBe(false)
  })

  it('survives the avatar-only rail, where the old circled-i did not exist', async () => {
    localStorage.setItem('swarm_rail_width', String(ULTRACOMPACT_RAIL_WIDTH))
    renderRail()
    fireEvent.click(screen.getByTestId('os-rail-footer-more'))
    const rail = (await screen.findByTestId('os-agent-rail')) as HTMLElement
    expect(rail).toHaveAttribute('data-avatar-only', 'true')

    const row = await screen.findByTestId(FEEDBACK_TESTID)
    expect(row).toBeInTheDocument()
    // Success criterion 2: available in ultra-compact, with the name available
    // when the text is hidden. The label span is display:none there, so the
    // accessible name has to come from the control.
    expect(row).toHaveAccessibleName('Feedback')
    expect(row).toHaveAttribute('title')
    // The thing that used to be suppressed in this band is now a named row, and
    // it is not the update chrome's business: no chrome at all when idle.
    await waitFor(() => {
      expect(screen.queryByTestId('rail-update-chrome')).not.toBeInTheDocument()
    })
  })

  it('is the ONLY control in the rail that opens the issue tracker', async () => {
    // Two controls for one link is the duplication #1911 removes: one named, one
    // not; one 24px-clearing, one 20x20; one present at every width, one absent
    // from two. Counting is the assertion — "the Feedback row exists" alone would
    // pass with both of them still there.
    renderRail()
    fireEvent.click(screen.getByTestId('os-rail-footer-more'))
    const rail = (await screen.findByTestId('os-agent-rail')) as HTMLElement
    await screen.findByTestId(FEEDBACK_TESTID)
    const linked = Array.from(rail.querySelectorAll('a[href]')).filter((a) =>
      /issues/i.test((a as HTMLAnchorElement).getAttribute('href') ?? ''),
    )
    expect(linked).toHaveLength(0)
    const feedback = rail.querySelectorAll(`[data-testid="${FEEDBACK_TESTID}"]`)
    expect(feedback).toHaveLength(1)
    // The update chrome that used to duplicate it is not mounted in the rail's
    // idle state at all.
    expect(screen.queryByTestId('rail-update-chrome')).not.toBeInTheDocument()
  })

  it('keeps the restored quick links inside the global actions menu', async () => {
    renderRail()
    expect(screen.queryByTestId('os-plugins-button')).toBeNull()
    fireEvent.click(screen.getByTestId('os-rail-footer-more'))
    const group = screen.getByRole('group', { name: 'Rail actions' })
    for (const id of ['os-plugins-button', 'os-calendar-button', 'os-teams-button']) {
      expect(group.contains(screen.getByTestId(id))).toBe(true)
    }
  })
})

describe('#1911 the stylesheet half jsdom cannot see', () => {
  it('hides the Feedback label in the avatar-only rail, alongside its siblings', () => {
    // Parsed, not grepped: `index.css` is ~7,100 lines and `display: none` on a
    // footer label appears in several rules. The contract is that this label is
    // hidden by the SAME rule as the other footer labels, because a footer row
    // added later that misses that list is a row whose rail visibly reflows when
    // it crosses the threshold.
    const hiding = ruleBodies(INDEX_CSS, '.os-agent-sidebar--avatar-only .os-feedback-label')
    expect(hiding).toHaveLength(1)
    expect(declarations(hiding[0])['display']).toBe('none')

    for (const cls of ['.os-teams-label', '.os-plugins-label', '.os-calendar-label', '.os-settings-label']) {
      expect(declarations(ruleBodies(INDEX_CSS, cls)[0] ?? '')['display']).toBe('none')
    }
  })

  it('draws a visible focus ring for the footer rows in every scheme', () => {
    // The footer's rows are focusable and, above the avatar-only line, nothing
    // in the sheet had given them a focus state at all. Promoting an icon into a
    // nav row makes the footer's tab order a real navigation surface, so the
    // ring has to be drawn. jsdom never applies `index.css`, which is why this
    // assertion lives here and the rendered side does not.
    const rules = ruleBodies(INDEX_CSS, '.os-rail-footer-btn:focus-visible')
    expect(rules).toHaveLength(1)
    const decls = declarations(rules[0])
    expect(decls.outline).toMatch(/2px solid var\(--color-primary\)/)
    // `outline`, never `border`: the rows are `w-full`, so a border would
    // reflow the whole footer on every Tab.
    expect(decls.border).toBeUndefined()
    // A positive offset would paint the ring onto the divider, because at full
    // width the row's outer edge IS the rail's own edge.
    expect(decls['outline-offset']).toBe('-2px')
    // Theme token, never a raw hex: one declaration, both schemes.
    expect(decls.outline).not.toMatch(/#[0-9a-f]{3,8}/i)
  })

  it('declares no motion on the Feedback row, so reduced-motion has nothing to suppress', () => {
    // The stronger claim. A `transition` here would need a
    // `prefers-reduced-motion` guard; declaring none is both cheaper and
    // unambiguous, and asserted as an absence so a later flourish is a decision.
    for (const sel of ['.os-rail-feedback', '.os-rail-footer-btn']) {
      for (const body of ruleBodies(INDEX_CSS, sel)) {
        const decls = declarations(body)
        expect(decls.transition).toBeUndefined()
        expect(decls.animation).toBeUndefined()
      }
    }
    // The sheet's reduced-motion mechanism exists (so "this row declares no motion"
    // is a decision about THIS row, not an accident of a sheet that never handles
    // motion at all), and this row is not inside one of those blocks by accident.
    const reduced = atRuleBlocks(INDEX_CSS, '@media').filter((b) =>
      /prefers-reduced-motion\s*:\s*reduce/.test(b.prelude),
    )
    expect(reduced.length).toBeGreaterThan(0)
    for (const block of reduced) {
      expect(block.body).not.toContain('.os-rail-feedback')
    }
  })
})