/**
 * Tablet sticky dock chrome: drawer header layout + docked behaviour pins.
 *
 * Source-level pins (the suite's convention for chrome contracts):
 * - The X occupies the header's LEADING slot and the pin toggle the trailing
 *   one, which reads left-then-right on a left dock. The header reverses when
 *   the rail is docked right, so the X lands on the drawer's own edge.
 * - Pin toggle is tablet-only (hidden below `sm`), carries aria-pressed.
 * - Docked rail suppresses the overlay backdrop and gains the docked class.
 * - App suppresses pick auto-dismiss while docked.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const sidebar = readFileSync(
  join(process.cwd(), 'src/components/AgentSidebar.tsx'),
  'utf8',
)
const app = readFileSync(join(process.cwd(), 'src/App.tsx'), 'utf8')

describe('tablet sticky dock chrome', () => {
  it('renders the drawer header with the X in the leading slot and pin trailing', () => {
    const header = sidebar.slice(
      sidebar.indexOf('Drawer header — the X sits on the LEADING edge'),
      sidebar.indexOf('os-rail-search-row'),
    )
    expect(header).toContain('justify-between')
    expect(header).toContain('Close agents sidebar')
    expect(header).toContain('rail-drawer-close')
    expect(header).toContain('Pin agents sidebar')
    expect(header).toContain('Unpin agents sidebar')
    // pin button comes after the close button in source order → trailing slot,
    // which is the right side for a left-docked drawer
    expect(header.indexOf('rail-drawer-close')).toBeLessThan(
      header.indexOf('rail-tablet-dock-toggle'),
    )
  })

  it('reverses the header for a right-docked rail so the X sits on the right', () => {
    const header = sidebar.slice(
      sidebar.indexOf('Drawer header — the X sits on the LEADING edge'),
      sidebar.indexOf('os-rail-search-row'),
    )
    expect(header).toContain('flex-row-reverse')
    expect(header).toContain("railSide === 'right'")
  })

  it('hides the pin toggle on mobile widths (sm:inline-flex)', () => {
    expect(sidebar).toContain('hidden sm:inline-flex')
    expect(sidebar).toContain('aria-pressed={tabletDocked}')
  })

  it('suppresses the backdrop and applies the docked class when pinned', () => {
    expect(sidebar).toContain('{!tabletDocked && (')
    expect(sidebar).toContain('os-agent-sidebar--tablet-docked')
  })

  it('docked tablet rail keeps the drawer open across tier changes', () => {
    expect(app).toContain('setRailOpen(loadTabletStickyDock())')
  })
})
