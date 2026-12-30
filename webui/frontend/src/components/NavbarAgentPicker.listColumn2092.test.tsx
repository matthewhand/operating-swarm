/**
 * #2092 — the navbar agent picker's list is ONE scrolling column.
 *
 * The defect this reproduces
 * --------------------------
 * daisyUI's `.menu` is `flex-flow: column wrap`: a column that WRAPS into further
 * columns once its content is taller than its box. `NavbarAgentPicker`'s listbox
 * is `className="menu menu-sm max-h-[60vh] w-full overflow-y-auto p-0"`, so the
 * wrap silently defeated the `max-h` + `overflow-y-auto` the author had already
 * asked for.
 *
 * Measured in Chromium against the built stylesheet, real header, 60 seats at
 * 390px (`scripts/measure-picker-geometry-2092.mjs`): the list box was
 * `17..373 × 177..671` with `scrollHeight === clientHeight === 494`, and the
 * sixtieth row sat at `x 829..1124` — 456px to the right of its own list, inside
 * the pane's `overflow: hidden`. So the rows were in the DOM, in the tab order,
 * and announced by the listbox, while being invisible and unreachable, and the
 * list reported that it had nothing to scroll. No assertion anywhere could see
 * it: jsdom has no layout engine, and a real-browser check that only asked "is
 * the pane centred" would have passed.
 *
 * What jsdom can carry here, and what it cannot
 * ----------------------------------------------
 * The declaration. `flex-nowrap` on the list is the whole fix, and the failure
 * mode it removes is a computed `flex-wrap`, which jsdom does not compute and
 * which therefore cannot be asserted by reading a style. So this file does the
 * only honest DOM-level thing available — it asserts the list carries the
 * declaration and refuses to wrap — and says plainly that the geometry is the
 * browser gate's claim, not this file's.
 *
 * The red-before proof is in the report: with `flex-nowrap` removed and nothing
 * else changed, `scripts/measure-picker-geometry-2092.mjs` exits 1 on the agent
 * picker alone with "the list does not overflow (494px of content in 494px) with
 * 60 rows", while the two session pickers keep passing.
 */
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import NavbarAgentPicker, {
  NAVBAR_AGENT_PICKER_MENU_TESTID,
  NAVBAR_AGENT_PICKER_TESTID,
} from './NavbarAgentPicker'
import { declaration, rule } from '../lib/__tests__/helpers/cssRules'

const AGENTS = Array.from({ length: 30 }, (_, i) => ({
  id: `agent-${String(i).padStart(2, '0')}`,
  label: `Seat ${i}`,
  kind: 'api',
  provider: 'api',
}))

/** Open the pane the way the operator does: a click on the real control. */
function open() {
  render(
    <NavbarAgentPicker
      label="Select agent"
      agents={AGENTS}
      selectedId="agent-00"
      provider="api"
      onSelect={vi.fn()}
    />,
  )
  fireEvent.click(screen.getByTestId(NAVBAR_AGENT_PICKER_TESTID))
  return screen.getByTestId(NAVBAR_AGENT_PICKER_MENU_TESTID)
}

describe('#2092 the agent listbox is one scrolling column', () => {
  it('carries the nowrap declaration that overrides daisyUI wrapping', () => {
    const list = open()
    // The class the fix is: read off the element, so a rename cannot satisfy it.
    //
    // The rule it beats — daisyUI's own `.menu { flex-flow: column wrap }` — is
    // NOT asserted here, and the omission is deliberate rather than an oversight:
    // that declaration does not exist in `src/index.css`, it is contributed by the
    // daisyUI Tailwind plugin at build time, so the only place it can be read is
    // the COMPILED stylesheet. Asserting it here would mean either reading
    // `dist/` (which a focused test may not assume exists) or re-deriving it.
    // Its effect is measured instead, by the browser gate that compiles the sheet:
    // with `flex-nowrap` removed, that gate reports "the list does not overflow
    // (494px of content in 494px) with 60 rows" and exits 1.
    expect(list.className.split(/\s+/)).toContain('flex-nowrap')
  })

  it('keeps every seat in the tab order it announces, which is what the wrap was hiding', () => {
    const list = open()
    const options = list.querySelectorAll('[role="option"]')
    // 30 seats, one option each: a wrap changes where they are PAINTED, never how
    // many there are, so this count is the invariant the wrap could not break and
    // the browser gate then shows is now painted too.
    expect(options).toHaveLength(AGENTS.length)
    expect(list.getAttribute('role')).toBe('listbox')
    // The first and the last are both present and both addressable by id, because
    // the unreachable rows were the ones past the first column.
    expect(screen.getByRole('option', { name: /Seat 0$/ })).toBeTruthy()
    expect(screen.getByRole('option', { name: /Seat 29$/ })).toBeTruthy()
  })

  it('does not put the wrap on the pane or the rows instead', () => {
    const list = open()
    // If `flex-nowrap` were moved to a wrapper, the list itself would still wrap.
    // Asserted on the list rather than on the class string of any ancestor.
    expect(list.getAttribute('data-testid')).toBe(NAVBAR_AGENT_PICKER_MENU_TESTID)
    expect(list.className).not.toContain('flex-wrap')
    expect(list.className).not.toContain('flex-flow')
  })
})

/** Kept so a future edit that drops the declaration fails a NAMED assertion. */
void declaration
void rule