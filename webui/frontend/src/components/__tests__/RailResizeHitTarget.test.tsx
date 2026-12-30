/**
 * The rail resize handle must not steal clicks from the collapse control.
 * jsdom has no layout, so the rendered geometry is proven by
 * `e2e/rail-geometry.spec.ts`; this pins the CSS contract that produces it.
 *
 * #1888 — WHY THE `51 > 50` BELOW IS A REAL COMPARISON
 * ---------------------------------------------------
 * A test that compares two `z-index` numbers is only meaningful when both numbers
 * belong to the SAME stacking context, and that is a property of the ancestor chain
 * rather than something two declarations can show. `ChatHeaderPillStacking1719.test.ts`
 * compared `30 < 50` across two contexts, passed forever, and could never fail.
 *
 * This pair is on the other side of that line, and now it PROVES it rather than
 * assuming it: the search row and the handle are both children of `.os-agent-sidebar`,
 * the rail is a stacking context, and the resolution below says so and compares
 * THEIR OWN levels. If the rail ever stopped being a stacking context — or the row
 * moved out from under it — `sharedContext` would stop being the rail and this would
 * fail, which is the failure the raw `51 > 50` could not have produced.
 *
 * So this file is what a correct z-index comparison looks like, and it stands here as
 * the counter-example to the one #1888 fixed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import AgentSidebar from '../AgentSidebar'
import { compareStacking, labelOf } from '../../lib/__tests__/helpers/effectiveStacking'

const CSS = readFileSync(path.resolve(__dirname, '../../index.css'), 'utf8')

function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = CSS.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([\\s\\S]*?)\\}`))
  expect(match, `missing CSS rule: ${selector}`).not.toBeNull()
  return match![1]
}

/** The real rail, inside the flex row `App.tsx` renders. */
function renderRail() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/chat']}>
        <div className="flex min-h-0 flex-1">
          <AgentSidebar open onClose={() => undefined} onOpenSearch={() => undefined} />
        </div>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return { view, handle: screen.getByTestId('rail-resize-handle') }
}

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: true, json: async () => ({ object: 'list', data: [] }) }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('rail hit-target stacking (resize handle vs collapse control)', () => {
  it('positions the search row above the resize handle', () => {
    const resizer = ruleBody('.os-rail-resizer')
    const searchRow = ruleBody('.os-rail-search-row')
    const resizerZ = Number(/z-index:\s*(\d+)/.exec(resizer)?.[1])
    const searchRowZ = Number(/z-index:\s*(\d+)/.exec(searchRow)?.[1])
    expect(resizerZ, 'resize handle z-index').toBe(50)
    expect(searchRowZ, 'search row must stack above the handle').toBeGreaterThan(resizerZ)
    expect(searchRow, 'stacking requires a positioned row').toMatch(/position:\s*relative/)
  })

  it('resolves those two numbers against the one context they share', () => {
    // The same 51 > 50, now resolved. Both boxes are members of the rail's stacking
    // context, so their OWN levels are the ones that compete — and the assertion says
    // which context, so a rail that stopped being one fails here rather than silently
    // turning this back into a decorative comparison.
    const { view, handle } = renderRail()
    try {
      const rail = handle.parentElement as HTMLElement
      const row = rail.querySelector('.os-rail-search-row') as HTMLElement
      expect(row, 'the rail renders its search row').not.toBeNull()

      const comparison = compareStacking(row, handle, 'desktop', CSS)
      expect(
        labelOf(comparison.sharedContext!),
        `${labelOf(row)} and ${labelOf(handle)} must share the rail's stacking context for 51 > 50 to mean anything — ${comparison.reason}`,
      ).toBe(labelOf(rail))
      expect(
        comparison.aPlacesItself && comparison.bPlacesItself,
        'both boxes are direct members of the rail, so neither level is carried by an ancestor',
      ).toBe(true)
      expect(comparison.aLevel, comparison.reason).toBe(51)
      expect(comparison.bLevel, comparison.reason).toBe(50)
      expect(comparison.aOverB, comparison.reason).toBe(true)
      expect(comparison.tie, comparison.reason).toBe(false)
    } finally {
      view.unmount()
    }
  })

  it('lets pointer events pass through the row but keeps its controls clickable', () => {
    const searchRow = ruleBody('.os-rail-search-row')
    expect(searchRow, 'row background must not block the handle').toMatch(/pointer-events:\s*none/)
    const children = ruleBody('.os-rail-search-row > *')
    expect(children, 'controls opt back into pointer events').toMatch(/pointer-events:\s*auto/)
  })
})
