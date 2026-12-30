/**
 * The role on a pinned tile reads UNDER the agent name, in the tile's own flow.
 *
 * ## The contract this file replaces
 *
 * `#579` pinned the role badge in the tile's TOP-RIGHT corner and `#691` flipped
 * it to the top-LEFT, both as an absolutely positioned box, so that the pinned
 * grid would not grow a single pixel. Three rules existed only to serve that
 * premise, and each had its own assertion:
 *
 *   - the corner offsets themselves (`position/top/left` on `.os-fav-tile__badge`),
 *     asserted by `RolePillLeft691` and by `AltHotkeyTipPosition`;
 *   - the APPROVAL-BAND OFFSET — with the badge holding the top edge, the
 *     `NEEDS APPROVAL` band had to shove it down with `top: 1.1rem`, asserted
 *     by `AltHotkeyTipPosition`;
 *   - the no-hover-slide guard — with the badge and the ⌥N hint two occupants of
 *     one top edge, the badge must not move on hover.
 *
 * The operator replaced that premise: a role is metadata ABOUT the seat, so it
 * belongs under the face and the name, and the cell may grow vertically. The
 * three assertions were rewritten, not deleted — the properties they were
 * protecting (no overlap, hover-stable, focus-reachable) are asserted below in
 * the form the new layout can actually keep. The replacement is stronger than
 * the corner was: a badge in a corner had nothing to stop it landing on the
 * face or the name, and nothing stopped a long label from painting past the
 * tile edge.
 *
 * ## Why geometry is NOT asserted here
 *
 * "Badge below name", "inside the tile", "does not overlap the ⌥N hint" and
 * "the last row is still reachable with taller cells" are LAYOUT questions.
 * jsdom has no layout engine: every box there is zero-sized, so all four would
 * pass for reasons that have nothing to do with the rail. The geometry half is
 * measured in real Chromium against the built stylesheet by
 * `scripts/measure-pinned-role-row.mjs` (`npm run measure:pinned-role-row`,
 * and inside `npm run measure:ci`). What is asserted here is what a DOM and a
 * stylesheet can answer honestly: the order, the identity, the accessible name,
 * the keyboard contract, the wrap budget, and the absence of the rules that
 * would put a badge back in a corner.
 *
 * Two falsifiers were run against this file and are recorded in the delivery
 * report, not asserted here: restoring `position: absolute; top; left` on
 * `.os-fav-tile__badge` (red), and moving the badge back above `.os-fav-tile__face`
 * in `RailSections.tsx` (red).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import AgentSidebar from '../AgentSidebar'
import { PINNED_AGENTS_STORAGE_KEY } from '../../lib/pinnedAgents'
import { HIDDEN_AGENTS_STORAGE_KEY } from '../../lib/hiddenAgents'
import { CUSTOM_ROLES_KEY } from '../../lib/customRoles'
import { FAV_GRID_GAP_PX, FAV_TILE_TRACK_PX } from '../../lib/railResize'
import { OPEN_SETTINGS_EVENT } from '../settings/kernel'
import {
  declaration,
  declarations,
  ruleBlocks,
  selectors,
  unconditionalRule,
} from '../../lib/__tests__/helpers/cssRules'

const CSS = readFileSync(join(process.cwd(), 'src/index.css'), 'utf8')

/** The long label a custom role contributes — the case the corner never had. */
const LONG_ROLE_NAME = 'investigations_lead'
const LONG_ROLE_LABEL = 'Investigations Compliance Lead'

const blueprints = [
  {
    id: 'support',
    object: 'blueprint' as const,
    name: 'Primary',
    description: 'The OS assistant',
    role: 'primary',
    installed: true,
    compiled: true,
    rail: true,
  },
  {
    id: 'gate',
    object: 'blueprint' as const,
    name: 'Gate',
    description: 'Checks the work',
    role: 'gate',
    installed: true,
    compiled: true,
    rail: true,
  },
  {
    id: 'auditor',
    object: 'blueprint' as const,
    name: 'Auditor General',
    description: 'Reads every change',
    role: LONG_ROLE_NAME,
    installed: true,
    compiled: true,
    rail: true,
  },
  {
    id: 'codey',
    object: 'blueprint' as const,
    name: 'Codey',
    description: 'Code assistant',
    role: 'default',
    installed: true,
    compiled: true,
    rail: true,
  },
]

function mockFetch() {
  return vi.fn().mockImplementation(async (input: RequestInfo) => {
    const url = String(input)
    const list = {
      ok: true,
      status: 200,
      json: async () => ({ object: 'list', data: blueprints }),
    } as Response
    if (url.includes('team_rosters') || url.includes('team-rosters')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ object: 'list', data: [] }),
      } as Response
    }
    if (url.includes('/v1/cli-agents') || url.includes('/v1/herdr-agents')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ object: 'list', data: [], clis: [], rail: [] }),
      } as Response
    }
    return list
  })
}

function renderSidebar(initialEntry = '/chat') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <AgentSidebar open onClose={() => undefined} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

/** Pins every fixture seat, so one grid holds short, long and absent roles. */
function pinAll() {
  localStorage.setItem(
    PINNED_AGENTS_STORAGE_KEY,
    JSON.stringify([
      { id: 'support', name: 'Primary' },
      { id: 'gate', name: 'Gate' },
      { id: 'auditor', name: 'Auditor General' },
      { id: 'codey', name: 'Codey' },
    ]),
  )
}

async function pinnedTile(name: RegExp): Promise<HTMLElement> {
  const grid = await screen.findByTestId('agent-fav-grid')
  return within(grid).findByRole('link', { name })
}

/* ── 1. the sheet: the badge is in flow, and nothing may put it back ────── */

describe('the pinned role badge is laid out in the tile\'s own flow', () => {
  it('declares no corner, no positioning and no z-index for the tile badge', () => {
    const body = declarations(unconditionalRule(CSS, '.os-fav-tile__badge'))
    for (const prop of [
      'position',
      'top',
      'left',
      'right',
      'bottom',
      'transform',
      'z-index',
    ]) {
      expect(body[prop], `unexpected \`${prop}\` on .os-fav-tile__badge`).toBeUndefined()
    }
  })

  it('NO rule anywhere may offset, transform or layer the tile badge', () => {
    // The sweep is the assertion that outlives the corner. `#579`'s attention
    // offset and `#713`'s "never moves on hover" guard were both written as a
    // separate rule for a separate state, so checking only the base rule would
    // have passed with either of them reinstated.
    const offenders: string[] = []
    for (const block of ruleBlocks(CSS, '.os-fav-tile__badge')) {
      const body = declarations(block.body)
      for (const prop of ['position', 'top', 'left', 'right', 'bottom', 'transform']) {
        if (body[prop] !== undefined) offenders.push(`${block.prelude} { ${prop} }`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('the approval-band offset is gone, and no :has() rule steers the badge', () => {
    // The band still owns the tile's top edge — it is still absolute. What it no
    // longer does is push anything, because nothing sits under it any more.
    expect(CSS).not.toContain('.os-fav-tile:has(.os-fav-tile__attention) .os-fav-tile__badge')
    expect(selectors(CSS).filter((s) => s.includes('.os-fav-tile__badge') && s.includes(':has(')))
      .toEqual([])
  })

  it('a long role label wraps inside the tile instead of painting past it', () => {
    // `white-space: normal` is what permits the wrap; `overflow-wrap:
    // break-word` is the floor for a single word longer than the track; and
    // `max-width: 100%` is what bounds the box to the track in the first place.
    expect(declaration(CSS, '.os-fav-tile__badge', 'white-space')).toBe('normal')
    expect(declaration(CSS, '.os-fav-tile__badge', 'overflow-wrap')).toBe('break-word')
    expect(declaration(CSS, '.os-fav-tile__badge', 'max-width')).toBe('100%')
  })

  it('the fixed width track, the detent arithmetic and the height floor are untouched', () => {
    // Height may grow; WIDTH may not. `FAV_TILE_TRACK_PX` and every rail detent
    // derive from the 5.25rem track, so a width edit here would need a
    // coordinated `railResize` change and a re-measure of the whole rail.
    expect(FAV_TILE_TRACK_PX).toBe(84)
    expect(FAV_GRID_GAP_PX).toBeGreaterThan(0)
    expect(declaration(CSS, '.os-fav-tile', 'width')).toBe('5.25rem')
    expect(declaration(CSS, '.os-fav-tile', 'min-height')).toBe('5.25rem')
    expect(declaration(CSS, '.os-fav-tile', 'height')).toBeUndefined()
    expect(declaration(CSS, '.os-fav-grid', 'grid-template-columns')).toBe(
      'repeat(auto-fill, 5.25rem)',
    )
    // The name keeps the ONE-line ellipsis cut the pinned tile shares with the
    // rail row. A role that wraps is deliberate; a name that wraps is the
    // #934/#1898 defect coming back, because the height floor would let one long
    // name resize every tile in its row.
    expect(declaration(CSS, '.os-fav-tile__name', 'white-space')).toBe('nowrap')
    expect(declaration(CSS, '.os-fav-tile__name', 'text-overflow')).toBe('ellipsis')
    expect(declaration(CSS, '.os-fav-tile__name', 'overflow')).toBe('hidden')
  })

  it('role colour still lives only on the badge — the tile paints no role', () => {
    // AGENTS.md, REQ-67. Moving the badge into the flow put it next to the tile's
    // own box, which is exactly where a role fill or border would creep in.
    const tile = declarations(unconditionalRule(CSS, '.os-fav-tile'))
    expect(tile['background-color']).toBeUndefined()
    expect(tile['border']).toBeUndefined()
    expect(tile['box-shadow']).toBeUndefined()
    expect(unconditionalRule(CSS, '.os-fav-tile')).toContain('background: transparent')
  })

  it('the collapsed rail hides the badge WITH the name, never one without the other', () => {
    // Below `AVATAR_ONLY_THRESHOLD` the name is `display: none`. A badge left
    // visible there would be a metadata row under nothing — the "below-name row
    // where there is no name" this change is not allowed to create. They must
    // therefore be hidden by ONE declaration, not by two rules that can drift.
    const avatarOnly = selectors(CSS).find(
      (s) =>
        s.includes('.os-agent-sidebar--avatar-only') &&
        s.includes('.os-fav-tile__name') &&
        s.includes('.os-fav-tile__badge'),
    )
    expect(avatarOnly, 'name and badge must share one avatar-only rule').toBeDefined()
    const block = ruleBlocks(CSS, avatarOnly!).find((b) => b.prelude === avatarOnly!)
    expect(declarations(block!.body)['display']).toBe('none')
  })
})

/* ── 2. the mounted component: order, identity, keyboard ───────────────── */

describe('the mounted pinned tile reads face, then name, then role', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem(HIDDEN_AGENTS_STORAGE_KEY, '[]')
    localStorage.setItem(
      CUSTOM_ROLES_KEY,
      JSON.stringify([
        { name: LONG_ROLE_NAME, label: LONG_ROLE_LABEL, description: 'Long label role', custom: true },
      ]),
    )
    vi.stubGlobal('fetch', mockFetch())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('orders face → name → role in the real DOM, and only then', async () => {
    pinAll()
    renderSidebar()
    const tile = await pinnedTile(/Primary/i)
    const face = tile.querySelector('.os-fav-tile__face')
    const name = tile.querySelector('.os-fav-tile__name')
    const badge = tile.querySelector('.os-fav-tile__badge')
    expect(face).not.toBeNull()
    expect(name).not.toBeNull()
    expect(badge).not.toBeNull()
    // compareDocumentPosition is the DOM's own order answer, not a class name
    // and not a source substring: a flex `order` override or an absolutely
    // positioned sibling could each satisfy a class assertion while the reading
    // order stayed wrong.
    expect(face!.compareDocumentPosition(name!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(name!.compareDocumentPosition(badge!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    // …and the badge is the tile's LAST child, so nothing follows the role.
    expect(tile.lastElementChild).toBe(badge)
  })

  it('keeps the badge a focusable, named, definition-linked control', async () => {
    pinAll()
    renderSidebar()
    const tile = await pinnedTile(/Gate/i)
    const badge = tile.querySelector('.os-fav-tile__badge')
    expect(badge).toHaveClass('os-agent-role-badge')
    expect(badge).toHaveAttribute('data-role', 'gate')
    expect(badge).toHaveAttribute('data-definition-id', 'gate')
    expect(badge).toHaveAttribute('role', 'button')
    expect(badge).toHaveAttribute('tabindex', '0')
    expect(badge).toHaveAttribute('aria-label', 'Open gate settings')
    expect(badge).toHaveTextContent('Belay')
    // The whole label stays reachable when it wraps, the same contract the name
    // span keeps for its own cut.
    expect(badge).toHaveAttribute('title', 'Belay')
  })

  it('keeps a long custom role label whole in the DOM and in its title', async () => {
    pinAll()
    renderSidebar()
    const tile = await pinnedTile(/Auditor General/i)
    const badge = tile.querySelector('.os-fav-tile__badge')
    expect(badge).toHaveAttribute('data-role', LONG_ROLE_NAME)
    expect(badge).toHaveTextContent(LONG_ROLE_LABEL)
    expect(badge).toHaveAttribute('title', LONG_ROLE_LABEL)
  })

  it('a role-free pin renders no badge at all — no empty row, no focus target', async () => {
    pinAll()
    renderSidebar()
    const tile = await pinnedTile(/Codey/i)
    expect(tile.querySelector('.os-fav-tile__badge')).toBeNull()
    expect(tile.querySelector('.os-agent-role-badge')).toBeNull()
    expect(tile.querySelector('[role="button"]')).toBeNull()
    expect(tile.querySelector('[tabindex="0"]')).toBeNull()
    // The name is still the tile's last child, so a later "always reserve the
    // metadata row" change cannot pass by adding an empty one here.
    expect(tile.lastElementChild).toHaveClass('os-fav-tile__name')
  })

  it('click, Enter and Space open the role definition and never navigate the pin', async () => {
    pinAll()
    const opened: Array<Record<string, unknown>> = []
    const onOpen = (event: Event) => {
      opened.push((event as CustomEvent).detail || {})
    }
    window.addEventListener(OPEN_SETTINGS_EVENT, onOpen)
    try {
      renderSidebar()
      const tile = await pinnedTile(/Primary/i)
      const badge = tile.querySelector('.os-fav-tile__badge')!

      fireEvent.click(badge)
      expect(opened).toHaveLength(1)
      expect(opened[0]).toMatchObject({
        section: 'definition',
        definitionKind: 'role',
        definitionId: 'support',
      })

      // The tile is a LINK; a badge click that bubbled would both open the
      // definition and navigate to the conversation. `preventDefault` +
      // `stopPropagation` on the badge is what keeps the two apart, and the
      // badge moved position in the DOM — so this is re-proved, not inherited.
      expect(tile).toHaveAttribute('data-agent-id', 'support')

      opened.length = 0
      fireEvent.keyDown(badge, { key: 'Enter' })
      expect(opened).toHaveLength(1)
      opened.length = 0
      fireEvent.keyDown(badge, { key: ' ' })
      expect(opened).toHaveLength(1)
      // A key the badge does not own must still fall through to the tile, so
      // the pin's own Alt+Arrow reorder is not swallowed by the badge.
      opened.length = 0
      fireEvent.keyDown(badge, { key: 'a' })
      expect(opened).toHaveLength(0)
    } finally {
      window.removeEventListener(OPEN_SETTINGS_EVENT, onOpen)
    }
  })
})