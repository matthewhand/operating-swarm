/*
 * #1882 / **A-132** — `cli-agents`, and the control group that used to be its only
 * row.
 *
 * What this file used to assert, and why it asserts the opposite now
 * ------------------------------------------------------------------
 * `cli-agents` is filed `operator` and that verdict is right for the pane's namesake:
 * adding, attaching and removing CLI entries is seat wiring, and the provider rate
 * limits beside them are credentials. But the pane also rendered a collapsed
 * `<details class="os-cli-hop-prefs">` disclosure — "When switching CLI" — holding a
 * **Hop context mode** radio group (Summary / Full) and a **Token budget for injected
 * context** input. Both answer Q3: how much of the previous session *this person*
 * wants carried across a quota hop, and what they will pay for it.
 *
 * Those were filed `every-user` here, which was correct and useless. What a simple
 * surface filters is the **section**, and this section is not offered there, so the
 * gate was a no-op in both surfaces and no reclassification could have helped. "Reachable
 * but not simple" would need the third bucket `#1882` forbids.
 *
 * So the disclosure **moved** to `RailPane.tsx`, declared in `RAIL_CONTROL_AUDIENCE`,
 * where `rail` is filed `every-user` and is one of the four rows the simple surface
 * offers — measured by `measure:settings-navigation` S1 as
 * `["Aesthetics", "About me", "Rail", "Blueprints"]`. `RailPane`'s own test file is
 * where the control is now asserted present in a simple surface; this file is the half
 * that would catch a **duplicate**: a move that quietly left the old copy behind would
 * show one preference in two places, and the copy in the operator section is the one a
 * person in a simple surface cannot reach and so cannot correct.
 *
 * The registry assertions below are the other half of the move: a table for a section
 * with no rows left would keep this pane in `SETTINGS_SECTIONS_WITH_CONTROL_ROWS` and in
 * the Python document guard's §3.1.5, asserting a split that no longer exists.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ToastProvider } from '../../../DaisyUI'
import CliAgentsSettingsPane from '../../../CliAgentsSettingsPane'
import {
  RAIL_CONTROL_AUDIENCE,
  RAIL_CONTROL_GROUPS,
  settingControlGroupRendered,
  settingsControlGroups,
} from '../../controlAudience1882'
import { settingsSectionOfferedInSurface } from '../../kernel'
const SECTION = 'cli-agents'

// Four `..`, not three: this file is one level deeper than the pane, and a mock path
// that resolves to nothing registers against a path no module uses — the pane then
// reaches the real client while every assertion here still passes, because this pane
// no longer renders the disclosure regardless of what its queries return. `tsc` is
// what catches it; vitest does not.
vi.mock('../../../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/api')>()
  return {
    // `...actual` FIRST. Spread last, it overwrites the three stubs above it —
    // `tsc` catches that (TS2783) and nothing else does, because the pane then reaches
    // the real client and every assertion here still passes.
    ...actual,
    fetchConfigSection: vi.fn(async () => ({})),
    fetchCliAgents: vi.fn(async () => ({ data: [] })),
    fetchProviders: vi.fn(async () => ({ data: [] })),
  }
})

function renderPane() {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ToastProvider>
        <CliAgentsSettingsPane />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

/** The hop disclosure. It belongs to `rail` now; this pane must not render it. */
function hopDisclosure() {
  return document.querySelector('details.os-cli-hop-prefs')
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('#1882/A-132 — the hop disclosure moved out of cli-agents', () => {
  it('does not render it here any more', () => {
    renderPane()
    expect(hopDisclosure()).toBeNull()
  })

  it('does not render either of its controls here', () => {
    // The wrapper query above is satisfied by an empty `<details>`, and a shell with
    // the two controls still inside it is the shape a half-finished move leaves
    // behind. Assert the controls, not the box.
    renderPane()
    expect(screen.queryByRole('radiogroup', { name: 'Hop context mode' })).toBeNull()
    expect(document.querySelector('input[name="hop-token-budget"]')).toBeNull()
  })

  it('renders here with no `surface` prop at all', () => {
    // The prop went with the gate: nothing left in this pane for a surface to decide,
    // and a prop that can no longer select anything is dead metadata. A caller still
    // passing it is a `tsc` error rather than a silently ignored argument.
    expect(() => renderPane()).not.toThrow()
  })

  it('the section row still disagrees with the surface, which is why the move was the fix', () => {
    // Read off the two predicates rather than off prose: `cli-agents` is not offered in
    // a simple surface, so a per-person control parked here could never be reached.
    expect(settingsSectionOfferedInSurface(SECTION, 'simple')).toBe(false)
  })
})

describe('the rail table is where the row lives now', () => {
  it('declares hop-context and files it every-user', () => {
    expect(RAIL_CONTROL_GROUPS as readonly string[]).toContain('hop-context')
    expect(RAIL_CONTROL_AUDIENCE['hop-context']).toBe('every-user')
  })

  it('is offered in a simple surface, which is the whole point of the move', () => {
    // `rail` is filed `every-user` and IS a simple-surface row, so `every-user` here
    // means the control is actually offered rather than correctly labelled. Filing it
    // `operator` is the falsifier for this line, and it is the one mutation that must
    // turn the rail pane's own test red too.
    expect(settingsSectionOfferedInSurface('rail', 'simple')).toBe(true)
    expect(settingControlGroupRendered('rail', 'hop-context', 'simple')).toBe(true)
    expect(settingControlGroupRendered('rail', 'hop-context', 'operator')).toBe(true)
  })

  it('leaves this section with no per-control rows', () => {
    // Not an omission: every control left here answers `cli-agents`' own section
    // question, so a row would be a split with nothing to split.
    expect(settingsControlGroups(SECTION)).toEqual([])
  })
})
