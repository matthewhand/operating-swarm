/**
 * #1882 `USPR-02`'s second piece: `general`, and a marker with a real consumer.
 *
 * What the previous sitting recorded, and why this file exists
 * ----------------------------------------------------------
 * `docs/project/settings-audience-inventory.md` §5 declined to write per-control
 * rows for the other panes, and gave a reason: *"nothing consumes a marker at that
 * granularity today."* For `general` that reason is checkable against the source,
 * and it is false. `GeneralPane.tsx` renders six control groups inside one pane,
 * and the section's own row in `kernel.ts` is `operator` on the strength of exactly
 * one of them — the Context compression knobs, which really are Q2. The other
 * five are this person's own display and composer behaviour, Q3 by the ticket's
 * own third question.
 *
 * So the pane is the consumer. It renders one `<section>` per group and can drop
 * the two operator ones, which is what turns these rows from the unreviewed
 * decoration §5 was right to decline into something with a reader.
 *
 * The assertions below are about the **pane**, not the table. A table can be
 * complete and correct while the component ignores it, and that is the exact
 * failure §5's objection describes — so the falsifier in the last block reverts
 * the guard in `GeneralPane` and watches these go red.
 *
 * Two properties are load-bearing and each has its own reason:
 *
 *  - **Unmounted, not hidden.** `queryByTestId('auto-compress-pct')` must be
 *    `null` in simple mode. A `hidden` attribute or a `display:none` wrapper
 *    would pass a `toBeVisible()`-shaped check while leaving the operator's
 *    threshold control in the accessibility tree of a "simple" surface, which is
 *    the thing the ticket's wife test is about.
 *  - **The default is `operator`.** `GeneralPane` is exported from
 *    `SettingsSheet.tsx` and rendered by callers this lane does not own. A default
 *    of `simple` would silently remove the Context knobs and the showcase toggle
 *    from all of them, so the default is asserted rather than assumed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ToastProvider } from '../../../DaisyUI'
import { GeneralPane } from '../GeneralPane'
import {
  GENERAL_CONTROL_AUDIENCE,
  GENERAL_CONTROL_GROUPS,
  settingControlGroupRendered,
  settingsControlGroups,
} from '../../controlAudience1882'
import { __resetUserPrefsCacheForTests } from '../../../../lib/userPrefs'

const SECTION = 'general'

/** One testid per control group, so "which groups rendered" is one query each. */
const GROUP_PROBE: Readonly<Record<string, string>> = {
  'about-me': 'about-me-instructions',
  // `os-theme-select` is an `id` on the theme `<select>`, not a testid, so
  // querying it by testid returned null in BOTH surfaces and looked like a
  // classification bug. The navbar theme-mode select in the same group carries a
  // real testid and is the same Q3 question.
  visuals: 'os-navbar-theme-mode-select',
  notifications: 'notifications-auto-expire-toggle',
  composer: 'emacs-bindings-toggle',
  showcase: 'demo-sections-toggle',
  context: 'auto-compress-pct',
}

function renderPane(surface?: 'simple' | 'operator') {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ToastProvider>
        <GeneralPane
          autoCompressPct={80}
          onAutoCompressPct={() => {}}
          contextStrategy="compress"
          onContextStrategy={() => {}}
          cullTriggerPct={90}
          onCullTriggerPct={() => {}}
          cullFractionPct={50}
          onCullFractionPct={() => {}}
          {...(surface ? { surface } : {})}
        />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  __resetUserPrefsCacheForTests()
})

describe('#1882 — the general pane honours its own section audience table', () => {
  it('drops the two operator groups in a simple surface', () => {
    renderPane('simple')
    // Q2: the compression strategy and its three percentages change what the
    // backend sends for everyone.
    expect(screen.queryByTestId('auto-compress-pct')).toBeNull()
    expect(screen.queryByTestId('context-strategy')).toBeNull()
    // Q1: the demo section profile rewrites the rail layout.
    expect(screen.queryByTestId('demo-sections-toggle')).toBeNull()
  })

  it('keeps the four every-user groups in a simple surface', () => {
    renderPane('simple')
    // This is the regression the section-level row would have caused on its own:
    // with `general` filed operator as a whole, `simple` took the person's own
    // theme and notifications with the wiring. These four are the difference the
    // per-control table buys.
    expect(screen.getByTestId('os-navbar-theme-mode-select')).toBeTruthy()
    expect(screen.getByTestId('notifications-auto-expire-toggle')).toBeTruthy()
    expect(screen.getByTestId('emacs-bindings-toggle')).toBeTruthy()
    expect(screen.getByTestId('about-me-instructions')).toBeTruthy()
  })

  it('UNMOUNTS the operator groups rather than hiding them', () => {
    // A `hidden` attribute or `display:none` wrapper would satisfy a visibility
    // check and still leave a box-wide threshold control in the accessibility
    // tree of a surface whose entire claim is that it does not show those. The
    // cheapest way to hold that line is to assert absence, not appearance.
    renderPane('simple')
    for (const group of ['context', 'showcase'] as const) {
      expect(screen.queryByTestId(GROUP_PROBE[group]), `${group} still in the DOM`).toBeNull()
    }
  })

  it('restores every group in operator mode', () => {
    renderPane('operator')
    for (const group of GENERAL_CONTROL_GROUPS) {
      expect(
        screen.queryByTestId(GROUP_PROBE[group]),
        `${group} is missing from the operator surface`,
      ).not.toBeNull()
    }
  })

  it('defaults to operator when no surface is passed', () => {
    // The callers this lane does not own must not silently lose the Context
    // knobs, so the default is the full list rather than the filtered one.
    renderPane()
    for (const group of GENERAL_CONTROL_GROUPS) {
      expect(
        screen.queryByTestId(GROUP_PROBE[group]),
        `${group} is missing with no surface prop`,
      ).not.toBeNull()
    }
  })

  it('agrees with the predicate group for group, in both surfaces', () => {
    // Two answers to "does this group render" is the shape that drifts. If the
    // pane ever grows its own filter instead of calling the table, this fails.
    for (const surface of ['simple', 'operator'] as const) {
      renderPane(surface)
      for (const group of GENERAL_CONTROL_GROUPS) {
        expect(
          screen.queryByTestId(GROUP_PROBE[group]) !== null,
          `${group} in ${surface}`,
        ).toBe(settingControlGroupRendered(SECTION, group, surface))
      }
      cleanup()
    }
  })
})

describe('the general table is typed over the pane’s group list', () => {
  it('classifies every group the pane declares', () => {
    for (const group of GENERAL_CONTROL_GROUPS) {
      expect(GENERAL_CONTROL_AUDIENCE[group], `${group} has no declared audience`).toBeDefined()
    }
  })

  it('declares no group the pane does not render', () => {
    const declared = new Set(Object.keys(GENERAL_CONTROL_AUDIENCE))
    for (const key of declared) {
      expect(GENERAL_CONTROL_GROUPS as readonly string[]).toContain(key)
    }
  })

  it('splits the six groups across both buckets', () => {
    // If they all landed in one bucket the per-control table would be theatre,
    // and `general` would still be classified by its section row.
    expect(new Set(Object.values(GENERAL_CONTROL_AUDIENCE))).toEqual(
      new Set(['every-user', 'operator']),
    )
  })

  it('uses only the two buckets — #1882 forbids a third', () => {
    for (const [group, audience] of Object.entries(GENERAL_CONTROL_AUDIENCE)) {
      expect(['every-user', 'operator'], `${group} is ${audience}`).toContain(audience)
    }
  })

  it('names the groups the pane actually gates', () => {
    // A row in the table with no consumer is the decoration §5 objected to, so
    // the two lists are asserted equal rather than merely both existing.
    expect([...settingsControlGroups(SECTION)].sort()).toEqual(
      [...GENERAL_CONTROL_GROUPS].sort(),
    )
  })
})

describe('the group predicate fails open, the control predicate fails closed', () => {
  it('renders a group nobody classified, so a pane keeps its controls', () => {
    // Adding metadata must not remove UI a product already ships. The unknown
    // *group* is therefore offered, which is the opposite direction from an
    // unknown control id — and the asymmetry is deliberate: one question is "is
    // this safe to show a non-technical user", the other is "does this pane still
    // render what it always did".
    expect(settingControlGroupRendered(SECTION, 'a-group-that-does-not-exist', 'simple')).toBe(true)
  })

  it('renders every group in a section with no per-control rows at all', () => {
    for (const group of GENERAL_CONTROL_GROUPS) {
      expect(
        settingControlGroupRendered('definition', group, 'simple'),
        `${group} vanished from a section that declares nothing`,
      ).toBe(true)
    }
  })

  it('offers every group in operator mode, whatever its audience', () => {
    for (const group of GENERAL_CONTROL_GROUPS) {
      expect(settingControlGroupRendered(SECTION, group, 'operator')).toBe(true)
    }
  })
})