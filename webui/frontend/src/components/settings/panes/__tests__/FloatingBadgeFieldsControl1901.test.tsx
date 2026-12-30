/**
 * #1901 — the Aesthetics control: a real control per field per tier, and copy
 * that does not claim to be access control.
 *
 * A settings pane is the one surface where a mislabelled toggle does the most
 * damage, because the label is the whole contract. So the assertions here are
 * about what a reader — and a screen reader — is told, not about how it looks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { FloatingBadgeFieldsControl } from '../FloatingBadgeFieldsControl'
import { BADGE_HIDDEN_ATTRIBUTE, BADGE_HIDDEN_FIELDS_PREF_KEY } from '../../../../lib/badgeFieldPrefs'
import { BADGE_FLOOR_FIELDS, BADGE_OPTIONAL_FIELDS } from '../../../../lib/badgeFields'
import { VIEWPORT_TIERS } from '../../../../lib/responsivePrefs'

const saved: Array<Record<string, unknown>> = []

vi.mock('../../../../lib/userPrefs', () => ({
  saveUserPrefs: (patch: { values: Record<string, unknown> }) => {
    saved.push(patch.values)
    return Promise.resolve()
  },
  fetchUserPrefs: () => Promise.resolve(null),
}))

beforeEach(() => {
  localStorage.clear()
  saved.length = 0
  document.documentElement.removeAttribute(BADGE_HIDDEN_ATTRIBUTE)
})

afterEach(() => {
  localStorage.clear()
  document.documentElement.removeAttribute(BADGE_HIDDEN_ATTRIBUTE)
})

const displayedFields = BADGE_OPTIONAL_FIELDS.filter(field => field !== 'workspace')

function control() {
  return render(<FloatingBadgeFieldsControl />)
}

describe('#1901 one real control per field per tier', () => {
  it('renders a row per optional field, in the badge’s own paint order', () => {
    // The rows come from the same array the stored value is written in, so the
    // table and the badge cannot drift. Asserted against the array rather than
    // against three literals, so a fourth field needs a fourth row here.
    const { container } = control()
    const rows = [...container.querySelectorAll('tbody tr')]
    expect(rows.map((r) => r.getAttribute('data-testid'))).toEqual(
      displayedFields.map((f) => `badge-field-row-${f}`),
    )
  })

  it('renders one checkbox per field per tier, all of them real inputs', () => {
    const { container } = control()
    const boxes = [...container.querySelectorAll('input[type="checkbox"]')]
    expect(boxes).toHaveLength(displayedFields.length * VIEWPORT_TIERS.length)
    // A `div` with a click handler would pass a click test and fail a keyboard
    // one, so the element type is the assertion: this is a form control, so the
    // platform owns focus, Space, and the checked state.
    for (const box of boxes) {
      expect(box.tagName).toBe('INPUT')
      expect(box.hasAttribute('disabled')).toBe(false)
      expect((box as HTMLInputElement).tabIndex).toBe(0)
    }
  })

  it('gives every checkbox an accessible name that names BOTH the field and the tier', () => {
    // A three-column grid of nine identical switches is unusable with a screen
    // reader unless each cell says which field and which column it is. Nine
    // distinct names is the check.
    const names = displayedFields.flatMap((field) =>
      VIEWPORT_TIERS.map((tier) => `${field}/${tier}`),
    ).sort()
    control()
    const labelled = [...document.querySelectorAll('input[type="checkbox"]')].map(
      (el) => el.getAttribute('aria-label') ?? '',
    )
    expect(labelled).toHaveLength(names.length)
    // Nine switches in a three-by-three grid, so a screen reader has to be told
    // which surface and which column each one is. Asserted on the SHAPE of the
    // naming rather than on its exact words, so rewording the copy is not a
    // failure but losing a column is.
    const tierWord = new RegExp(`(${VIEWPORT_TIERS.join('|')})`, 'i')
    for (const label of labelled) {
      expect(label, 'names the surface').toMatch(/floating agent badge/i)
      expect(label, 'names the column').toMatch(tierWord)
    }
    // Exactly one distinct phrase per field, repeated once per tier: three
    // phrases × three columns. Two cells sharing a phrase, or a fourth phrase
    // appearing, is a grid that cannot be read.
    const phrases = new Map<string, number>()
    for (const label of labelled) {
      const phrase = label.replace(tierWord, '').trim()
      phrases.set(phrase, (phrases.get(phrase) ?? 0) + 1)
    }
    expect([...phrases.values()].sort()).toEqual(displayedFields.map(() => VIEWPORT_TIERS.length))
    expect(new Set(labelled).size).toBe(labelled.length)
  })

  it('is reachable and operable by keyboard alone', async () => {
    const user = userEvent.setup()
    control()
    const first = screen.getByTestId(`badge-field-${displayedFields[0]}-${VIEWPORT_TIERS[0]}`)
    // Tab lands on a real control and Space flips it, which is the whole
    // keyboard contract: no custom key handling, so nothing to drop.
    await user.tab()
    expect(document.activeElement).toBe(first)
    expect((first as HTMLInputElement).checked).toBe(true)
    await user.keyboard(' ')
    expect((first as HTMLInputElement).checked).toBe(false)
  })

  it('ships every field shown on every tier, which is the badge as it is today', () => {
    // The defaults-preserve-current-behaviour requirement, read off the rendered
    // control rather than off the constant: an operator who opens Aesthetics and
    // touches nothing must not have changed their badge.
    const { container } = control()
    for (const box of container.querySelectorAll('input[type="checkbox"]')) {
      expect((box as HTMLInputElement).checked, (box as HTMLElement).getAttribute('aria-label') ?? '').toBe(true)
    }
  })

  it('sets no text size of its own, so it reads at 1.0× and at 1.5× alike', () => {
    // `font_scale` does not reach web text on the device, so the 1.5× coverage
    // is measured by driving Chromium against the built sheet with a 24px root —
    // which is `measure:ci`, and which reads the CONTROL only if the control
    // adds no size of its own. Two ways it could: an inline style, or a
    // Tailwind arbitrary value like `text-[11px]`, which is a pixel font size
    // wearing a utility class. Both are read off the rendered DOM.
    const { container } = control()
    for (const el of container.querySelectorAll('*')) {
      const inline = (el as HTMLElement).style
      expect(inline.fontSize, `${el.tagName} must not pin a font size`).toBe('')
      for (const cls of [...el.classList]) {
        expect(cls, 'no arbitrary pixel text size').not.toMatch(/^text-\[/)
        expect(cls, 'no pixel text size utility').not.toMatch(/^text-\d+px$/)
      }
    }
    // And the table is the shared responsive one, which is `table-sm` in both
    // schemes and the only density the pane's other tier tables use either.
    const table = screen.getByRole('table')
    expect(table.className).toContain('table-sm')
  })
})

describe('#1901 a toggle writes the whole map and the attribute, once', () => {
  it('persists one tier without disturbing the other two', async () => {
    const user = userEvent.setup()
    control()
    await user.click(screen.getByTestId(`badge-field-profileTitle-${VIEWPORT_TIERS[0]}`))
    expect(saved).toHaveLength(1)
    const written = saved[0][BADGE_HIDDEN_FIELDS_PREF_KEY] as Record<string, string[]>
    expect(Object.keys(written)).toEqual([...VIEWPORT_TIERS])
    expect(written[VIEWPORT_TIERS[0]]).toEqual(['profileTitle'])
    for (const tier of VIEWPORT_TIERS.filter((t) => t !== VIEWPORT_TIERS[0])) {
      expect(written[tier]).toEqual([])
    }
  })

  it('reaches the all-off state, and the control still offers the floor as absent', async () => {
    const user = userEvent.setup()
    control()
    for (const field of displayedFields) {
      await user.click(screen.getByTestId(`badge-field-${field}-${VIEWPORT_TIERS[0]}`))
    }
    const written = saved[saved.length - 1][BADGE_HIDDEN_FIELDS_PREF_KEY] as Record<string, string[]>
    // All three named, in canonical order. The floor is not in here and cannot
    // be: there is no control that would put it there.
    expect(written[VIEWPORT_TIERS[0]]).toEqual([...displayedFields])
    for (const floor of BADGE_FLOOR_FIELDS) {
      expect(written[VIEWPORT_TIERS[0]]).not.toContain(floor)
    }
  })

  it('has no control at all for a floor field', () => {
    // The absence is the enforcement. A row that said "hide the seat name" and
    // did nothing would be worse than no row, so this asserts there is no such
    // row — for the floor, and for the action cluster, which is a control and
    // not a row of information.
    control()
    for (const absent of [...BADGE_FLOOR_FIELDS, 'actions', 'status', 'avatar', 'workspace']) {
      expect(screen.queryByTestId(`badge-field-row-${absent}`), absent).toBeNull()
      expect(document.querySelector(`[data-testid="badge-field-${absent}-mobile"]`), absent).toBeNull()
    }
  })

  it('resets every tier to today’s badge in one write', async () => {
    const user = userEvent.setup()
    control()
    await user.click(screen.getByTestId(`badge-field-profileTitle-${VIEWPORT_TIERS[0]}`))
    await user.click(screen.getByTestId(`badge-field-roleAddress-${VIEWPORT_TIERS[2]}`))
    await user.click(screen.getByTestId('badge-fields-reset'))
    const written = saved[saved.length - 1][BADGE_HIDDEN_FIELDS_PREF_KEY] as Record<string, string[]>
    expect(written).toEqual({ mobile: [], tablet: [], desktop: [] })
    // The stamp agrees with the write, or the badge and the checkboxes disagree.
    expect(document.documentElement.getAttribute(BADGE_HIDDEN_ATTRIBUTE)).toBe('')
  })
})

describe('#1901 the copy states the boundary and does not overstate it', () => {
  it('names the copy and says what a toggle does not do', () => {
    control()
    const copy = screen.getByTestId('badge-fields-copy').textContent ?? ''
    expect(copy).toMatch(/paint/i)
    // The honest boundary, in the operator's terms: the value is still recorded
    // where it was recorded before.
    expect(copy).toMatch(/still recorded/i)
    // …and the floor, stated as a fact about the badge rather than as a limit
    // on the control.
    expect(copy).toMatch(/cannot be removed/i)
  })

  it('never claims to be privacy, hiding or security', () => {
    // The request that started this arrived with a list of fields; the failure
    // mode it did not anticipate is an operator reading "hidden" as "not
    // stored". Every one of these words is a promise about something this change
    // does not do, so their absence is the assertion.
    control()
    const text = (document.body.textContent ?? '').toLowerCase()
    for (const word of ['private', 'privacy', 'secure', 'security', 'confidential', 'redact']) {
      expect(text.includes(word), `"${word}" must not appear in this pane`).toBe(false)
    }
    // "hide" is allowed only in the phrase that says the controls themselves are
    // the thing being hidden FROM — never as a description of a field.
    for (const match of text.matchAll(/[^.]*\bhide\w*[^.]*\./g)) {
      expect(match[0]).toMatch(/cannot be removed|are not in this table|turned off stops/i)
    }
  })

  it('labels each row with what the row IS, not with what turning it off does', () => {
    // A row labelled by its consequence ("Hide the folder") is an access-control
    // label wearing a view-filter switch. These name the field instead.
    control()
    const table = screen.getByRole('table')
    const headers = within(table)
      .getAllByRole('rowheader')
      .map((el) => el.textContent ?? '')
    expect(headers).toHaveLength(displayedFields.length)
    for (const text of headers) {
      expect(text.length, 'a row header states the field').toBeGreaterThan(4)
    }
    expect(headers.join(' ')).toMatch(/role@rig/i)
  })
})
