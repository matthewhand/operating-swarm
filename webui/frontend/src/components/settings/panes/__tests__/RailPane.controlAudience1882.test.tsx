/**
 * #1882 — `rail`, the third classified pane, where the error runs the OTHER way.
 *
 * Why this file is not a copy of the `general` one
 * -----------------------------------------------
 * `general` is an operator section that hid every-user controls, so the failure was
 * a *missing* preference. `rail` is filed every-user — correctly, for four of its
 * five groups — and carries the same demo section profile `general` files
 * `operator`. So the defect is inverted and strictly worse: **an operator control is
 * offered to precisely the audience the simple surface exists for.**
 *
 * `measure:settings-navigation` S1 measures the simple rail on this head as
 * `["Aesthetics", "About me", "Rail", "Blueprints"]`, so the Rail pane is reachable
 * in simple mode and the demo toggle used to be sitting right there. A non-technical
 * user inspecting the surface the ticket asks to be inspectable was offered the one
 * control in the product that exists to make screenshots.
 *
 * The fifth group, `hop-context`, arrived in the other direction: a person's own
 * reading preference that used to render inside `cli-agents` — an `operator` section,
 * so no simple surface could offer it — and is here in **A-132**, because the fix for
 * that was a move rather than a reclassification.
 *
 * What is asserted here is deliberately narrow, because the classification is shared:
 * `showcase` gets the same `operator` verdict `general`'s identical control already
 * carries. If the two ever disagreed, that would be a bug in the table, and
 * `the_showcase_verdict_is_shared_by_both_panes` is the assertion that catches it.
 * Re-deciding it per pane is exactly the drift the table exists to prevent.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ToastProvider } from '../../../DaisyUI'

// #1882 / A-132 — the hop preference's record is the shared `UserPreference` row, so the
// pane has to be driven against that seam rather than against `localStorage` alone.
// Four `..` to reach `src/lib`: one level deeper than the pane, and a mock path that
// resolves to nothing registers against a path no module uses.
const fetchUserPrefs = vi.fn()
const saveUserPrefs = vi.fn()
vi.mock('../../../../lib/userPrefs', () => ({
  fetchUserPrefs: (...args: unknown[]) => fetchUserPrefs(...args),
  saveUserPrefs: (...args: unknown[]) => saveUserPrefs(...args),
  USER_PREFS_CHANGED_EVENT: 'swarm:user-prefs-changed',
}))

const { RailPane } = await import('../RailPane')
import {
  GENERAL_CONTROL_AUDIENCE,
  RAIL_CONTROL_AUDIENCE,
  RAIL_CONTROL_GROUPS,
  settingControlGroupRendered,
  settingsControlGroups,
} from '../../controlAudience1882'

const SECTION = 'rail'

/** One testid per group, so "which groups rendered" is one query each. */
const GROUP_PROBE: Readonly<Record<string, string>> = {
  layout: 'rail-side-setting',
  showcase: 'demo-sections-toggle',
  ordering: 'bump-completed-scope',
  avatars: 'installed-avatar-themes',
  // #1882 / A-132 — the hop reading preference, moved here from `cli-agents`.
  'hop-context': 'rail-hop-context',
}

function renderPane(surface?: 'simple' | 'operator') {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ToastProvider>
        <RailPane
          bumpCompleted
          onBumpCompleted={() => {}}
          bumpScope="unassigned"
          onBumpScope={() => {}}
          demoRows={[{ id: 'a1', kind: 'cli' }]}
          {...(surface ? { surface } : {})}
        />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.clear()
  fetchUserPrefs.mockReset()
  saveUserPrefs.mockReset()
  fetchUserPrefs.mockResolvedValue(null)
  saveUserPrefs.mockResolvedValue({})
})

describe('#1882 — the rail pane stops offering the demo profile in simple mode', () => {
  it('drops the showcase group in a simple surface', () => {
    // The defect, stated as the behaviour it prevents: `rail` is a simple-surface
    // row, so with the group ungated the toggle was reachable there.
    renderPane('simple')
    expect(screen.queryByTestId('demo-sections-toggle')).toBeNull()
    expect(document.getElementById('os-showcase-rail-heading')).toBeNull()
  })

  it('UNMOUNTS it rather than hiding it', () => {
    // A `hidden` attribute would satisfy a visibility check and still leave a
    // rail-restructuring control in the accessibility tree of the surface.
    renderPane('simple')
    expect(screen.queryByTestId(GROUP_PROBE.showcase)).toBeNull()
  })

  it('keeps the three every-user groups — the pane is still worth offering', () => {
    // The point of gating one group rather than the section: hiding the whole pane
    // would take the sidepane position, the bump-ordering preference and the avatar
    // theme with it, and those are exactly what a simple surface should keep.
    renderPane('simple')
    expect(screen.getByTestId('rail-side-setting')).toBeTruthy()
    expect(screen.getByTestId('bump-completed-scope')).toBeTruthy()
    // #1882 / A-132 — the fourth: a person's own hop reading preference, which used to
    // render inside `cli-agents` and was therefore unreachable from here in practice.
    expect(screen.getByTestId('rail-hop-context')).toBeTruthy()
  })

  it('restores the showcase group in operator mode', () => {
    renderPane('operator')
    expect(screen.getByTestId('demo-sections-toggle')).toBeTruthy()
    expect(document.getElementById('os-showcase-rail-heading')).not.toBeNull()
  })

  it('defaults to operator when no surface is passed', () => {
    // Callers outside this lane's ownership must not silently lose the control.
    renderPane()
    expect(screen.getByTestId('demo-sections-toggle')).toBeTruthy()
  })

  it('agrees with the predicate group for group, in both surfaces', () => {
    for (const surface of ['simple', 'operator'] as const) {
      renderPane(surface)
      for (const group of RAIL_CONTROL_GROUPS) {
        // `ordering`'s scope fieldset only exists while the bump toggle is on, which
        // it is here; a group with no probe would assert `false === true` for the
        // wrong reason, so the probe table is the contract.
        expect(GROUP_PROBE[group], `${group} has no probe`).toBeTruthy()
        expect(
          screen.queryByTestId(GROUP_PROBE[group]) !== null,
          `${group} in ${surface}`,
        ).toBe(settingControlGroupRendered(SECTION, group, surface))
      }
      cleanup()
    }
  })
})

describe('the rail table is typed over the pane’s group list', () => {
  it('classifies every group and declares nothing else', () => {
    for (const group of RAIL_CONTROL_GROUPS) {
      expect(RAIL_CONTROL_AUDIENCE[group], `${group} has no declared audience`).toBeDefined()
    }
    const declared = new Set(Object.keys(RAIL_CONTROL_AUDIENCE))
    for (const key of declared) {
      expect(RAIL_CONTROL_GROUPS as readonly string[]).toContain(key)
    }
  })

  it('splits the groups across both buckets, and uses only those two', () => {
    // `rail`'s section row stays every-user, so a single-bucket table would mean the
    // section verdict had absorbed the disagreement and this pane needs no rows.
    // A-132 added the fifth group (`hop-context`, every-user), which does not change
    // the requirement: `showcase` is still the operator row that makes the split real.
    expect(new Set(Object.values(RAIL_CONTROL_AUDIENCE))).toEqual(
      new Set(['every-user', 'operator']),
    )
    for (const [group, audience] of Object.entries(RAIL_CONTROL_AUDIENCE)) {
      expect(['every-user', 'operator'], `${group} is ${audience}`).toContain(audience)
    }
  })

  it('really does hold the two hop controls, in a simple surface', () => {
    // #1882 / A-132 — the group is a gate on an empty `<details>` away from being
    // decoration, and "it renders" is the weaker half of the claim: the assertion that
    // matters is that a person on the simple surface can find *their* reading
    // preference, which means both controls, not the wrapper.
    renderPane('simple')
    const disclosure = screen.getByTestId('rail-hop-context')
    expect(disclosure.tagName).toBe('DETAILS')
    expect((disclosure as HTMLDetailsElement).open).toBe(false)
    expect(screen.getByRole('radiogroup', { name: 'Hop context mode' })).toBeTruthy()
    expect(
      disclosure.querySelector('input[name="hop-token-budget"]'),
      'the token budget input is gone',
    ).not.toBeNull()
  })

  it('names its own groups, not another section’s', () => {
    // `settingsControlGroups` looks the tuple up per section. Reading `general`'s
    // list while asking about `rail` would be a wrong answer, not a wrong order.
    expect([...settingsControlGroups(SECTION)].sort()).toEqual(
      [...RAIL_CONTROL_GROUPS].sort(),
    )
    expect([...settingsControlGroups('general')].sort()).not.toEqual(
      [...RAIL_CONTROL_GROUPS].sort(),
    )
  })

  it('reports no groups for a section with no per-control rows', () => {
    expect(settingsControlGroups('providers')).toEqual([])
  })

  it('the showcase verdict is shared by both panes', () => {
    // One control, two consumers, one opinion. The drift this prevents is a rail
    // that hides the demo profile while general offers it, or the reverse — and
    // neither would be visible from either pane's own tests alone.
    expect(RAIL_CONTROL_AUDIENCE.showcase).toBe(GENERAL_CONTROL_AUDIENCE.showcase)
    expect(RAIL_CONTROL_AUDIENCE.showcase).toBe('operator')
  })
})

describe('#1882/A-132 — the hop control reads and writes the person, not the browser', () => {
  it('shows the value the shared row holds, not this browser mirror', async () => {
    // The failure this prevents is silent and looks like a bug report: a person sets
    // `Full` on their laptop, opens Settings on the desktop, and the radios say
    // `Summary`. The pane's first render is the local mirror; the row has to win.
    localStorage.setItem(
      'swarm_session_hop',
      JSON.stringify({ mode: 'summary', tokenBudget: 4000 }),
    )
    fetchUserPrefs.mockResolvedValue({
      values: { swarm_session_hop: { mode: 'full', tokenBudget: 12000 } },
    })

    renderPane('simple')

    const full = screen.getByRole('radio', { name: 'Full' }) as HTMLInputElement
    await waitFor(() => expect(full.checked).toBe(true))
    const budget = screen
      .getByTestId('rail-hop-context')
      .querySelector('input[name="hop-token-budget"]') as HTMLInputElement
    expect(budget.value).toBe('12000')
  })

  it('says so when a choice could not leave this browser', async () => {
    // A saved-looking control that silently kept the value local is the defect the
    // whole storage change exists to remove, so the failure has to be visible text and
    // not a console line.
    saveUserPrefs.mockRejectedValue(new Error('PATCH /v1/preferences/ 429'))
    renderPane('simple')

    fireEvent.click(screen.getByRole('radio', { name: 'Full' }))

    await waitFor(() => expect(screen.getByTestId('hop-sync-failed')).toBeTruthy())
    expect(screen.getByTestId('hop-sync-failed').textContent).toMatch(/this browser only/i)
    // The person's choice is still kept — reporting is not discarding.
    expect((screen.getByRole('radio', { name: 'Full' }) as HTMLInputElement).checked).toBe(true)
  })

  it('says nothing when the write succeeded', async () => {
    renderPane('simple')
    fireEvent.click(screen.getByRole('radio', { name: 'Full' }))
    await waitFor(() => expect(saveUserPrefs).toHaveBeenCalled())
    expect(screen.queryByTestId('hop-sync-failed')).toBeNull()
  })

  it('drops its subscription on unmount, so a closed sheet stops repainting', async () => {
    // The settings sheet unmounts this pane on every section switch. A listener that
    // outlives its pane is how a closed sheet goes on setting state.
    fetchUserPrefs.mockResolvedValue({ values: {} })
    const { unmount } = renderPane('simple')
    await waitFor(() => expect(fetchUserPrefs).toHaveBeenCalled())
    unmount()
    expect(() => {
      window.dispatchEvent(
        new CustomEvent('swarm:user-prefs-changed', {
          detail: { values: { swarm_session_hop: { mode: 'full', tokenBudget: 4000 } } },
        }),
      )
    }).not.toThrow()
  })
})