/**
 * #1829 — the three nav labels, and what a rename must not break.
 *
 * The rename is the one part of this ticket that is visible outside Settings:
 * three adjacent rows in the same nav group were ambiguous from the label alone
 * ("Providers" for a hub that counts every backend, "Show LLM profiles" for the
 * API provider CRUD list, "Remotes" for seats whose work runs in another
 * harness). Renaming them is only safe if two things stay true, and both are the
 * kind of thing that breaks silently:
 *
 * 1. **The section ids do not move.** `?settings=llm-profiles` is in a support
 *    answer, a doc and somebody's bookmark. `settingsDetailFromQuery` resolves
 *    against the *id*, so a label change that also changed an id would orphan
 *    every one of them with no error anywhere — the link would simply open the
 *    sheet on its default pane.
 * 2. **The old labels are still findable.** Someone who knows this pane as "LLM
 *    profiles" has to land on it. The registry keeps those spellings as
 *    keywords, which is a one-line addition rather than a search feature.
 *
 * A third property is asserted because it is what makes the rename *readable*:
 * no two rows in the same group share a label, and none of them is a bare
 * internal noun.
 */
import { describe, expect, it } from 'vitest'
import {
  SETTINGS_NAV,
  SETTINGS_NAV_CATEGORIES,
  SETTINGS_SECTION_NAMES,
  SETTINGS_SECTIONS,
  isSettingsSection,
  settingsDetailFromQuery,
  settingsNavMatches,
} from '../kernel'

describe('#1829 the three renamed nav rows', () => {
  it('names the hub, the provider list and the remote seats distinctly', () => {
    expect(SETTINGS_SECTION_NAMES.providers).toBe('Connection overview')
    expect(SETTINGS_SECTION_NAMES['llm-profiles']).toBe('Model providers')
    expect(SETTINGS_SECTION_NAMES.remotes).toBe('Remote agents')
    // And the label the search palette publishes is the same one, from the same
    // declaration — a second copy here is the drift this registry removed.
    expect(SETTINGS_SECTION_NAMES['llm-profiles']).toBe(
      SETTINGS_NAV.find((item) => item.id === 'llm-profiles')?.label,
    )
  })

  it('no two adjacent rows in one group need a disambiguation blurb', () => {
    for (const category of SETTINGS_NAV_CATEGORIES) {
      const labels = SETTINGS_NAV.filter((item) => item.category === category.id).map(
        (item) => item.label,
      )
      expect(new Set(labels.map((l) => l.toLowerCase())).size, category.title).toBe(labels.length)
    }
  })

  it('keeps every section id, so no deep link is orphaned by a rename', () => {
    // The ids are the compatibility surface. Asserting them by value is what
    // fails loudly if a future rename decides to rename one.
    expect(isSettingsSection('llm-profiles')).toBe(true)
    expect(isSettingsSection('providers')).toBe(true)
    expect(isSettingsSection('remotes')).toBe(true)
    expect(settingsDetailFromQuery('llm-profiles')).toEqual({ section: 'llm-profiles' })
    expect(settingsDetailFromQuery('providers')).toEqual({ section: 'providers' })
    expect(settingsDetailFromQuery('remotes')).toEqual({ section: 'remotes' })
    expect(SETTINGS_SECTIONS.length).toBe(SETTINGS_NAV.length)
  })

  it('still finds the panes by the names they used to have', () => {
    for (const legacy of ['Show LLM profiles', 'LLM profiles', 'llm-profiles']) {
      expect(settingsNavMatches('llm-profiles', legacy), legacy).toBe(true)
    }
    expect(settingsNavMatches('remotes', 'Remotes')).toBe(true)
    expect(settingsNavMatches('providers', 'Providers')).toBe(true)
  })

  it('does not make every pane match every other query', () => {
    // The rename added keywords; a keyword list that matched anything would make
    // the nav worse than the collision it fixed.
    expect(settingsNavMatches('llm-profiles', 'Remote agents')).toBe(false)
    expect(settingsNavMatches('remotes', 'Model providers')).toBe(false)
    expect(settingsNavMatches('providers', 'Model providers')).toBe(false)
  })

  it('indexes the controls the renamed panes now render', () => {
    // A control that is not in the index cannot be found by searching for its
    // own label — the same rule the per-row Remove follows.
    for (const control of ['Model defaults', 'Search connections', 'Technical details']) {
      expect(settingsNavMatches('llm-profiles', control), control).toBe(true)
    }
    for (const cta of ['Connect a model provider', 'Add a gate model', 'Link a remote agent']) {
      expect(settingsNavMatches('providers', cta), cta).toBe(true)
    }
  })
})