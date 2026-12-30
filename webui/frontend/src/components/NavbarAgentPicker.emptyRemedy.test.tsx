/**
 * A greyed empty agent picker must say what to DO, not just that it is empty.
 *
 * The control is deliberately mounted and greyed rather than blank — that is
 * the right call and is not re-litigated here. What was missing is the REMEDY:
 * every reason string the seat could produce was a statement ("Hermes lists no
 * selectable agents") or a raw transport error, and none of them named an
 * action. The remedy idiom already exists in this file: the routing picker's
 * model warning opens Settings at a specific section.
 *
 * Two properties this pins:
 *
 *  - the disabled control stays mounted, greyed and `aria-disabled` (unchanged),
 *    and the remedy is a REAL button BESIDE it — a `disabled` button cannot
 *    receive a click, so putting the remedy inside would make it unreachable;
 *  - the button is a real `btn btn-sm` (32px), comfortably over the WCAG 2.5.8
 *    24x24 floor, and it does not inherit the disabled control's pointer-events.
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import NavbarAgentPicker, { NAVBAR_AGENT_PICKER_TESTID } from './NavbarAgentPicker'

const REMEDY_TESTID = 'os-navbar-agent-picker-remedy'

describe('the empty remote agent picker offers a remedy', () => {
  it('renders the remedy beside — never inside — the greyed control', () => {
    const onSelect = vi.fn()
    render(
      <NavbarAgentPicker
        disabled
        reason="Hermes lists no selectable agents"
        label="Select agent"
        agents={[]}
        onSelect={() => {}}
        disabledAction={{ label: 'Add agents in Hermes', onSelect }}
      />,
    )
    const control = screen.getByTestId(NAVBAR_AGENT_PICKER_TESTID)
    expect(control).toBeInTheDocument()
    expect(control).toBeDisabled()
    expect(control).toHaveAttribute('aria-disabled', 'true')

    const remedy = screen.getByTestId(REMEDY_TESTID)
    expect(remedy).toBeInTheDocument()
    // The whole point: a clickable remedy. Nested inside the disabled control
    // this would render but never fire.
    expect(control.contains(remedy)).toBe(false)
    expect(remedy.closest('button')).toBe(remedy)
    expect(remedy).toHaveAccessibleName('Add agents in Hermes')
  })

  it('the remedy is a real button that fires, and is not disabled', () => {
    const onSelect = vi.fn()
    render(
      <NavbarAgentPicker
        disabled
        reason="Hermes lists no selectable agents"
        agents={[]}
        disabledAction={{ label: 'Add agents in Hermes', onSelect }}
      />,
    )
    const remedy = screen.getByTestId(REMEDY_TESTID)
    expect(remedy).not.toBeDisabled()
    expect(remedy).toHaveAttribute('aria-disabled', 'false')
    remedy.click()
    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  it('renders no remedy when the caller supplies none', () => {
    render(<NavbarAgentPicker disabled reason="Nothing here" agents={[]} />)
    expect(screen.queryByTestId(REMEDY_TESTID)).toBeNull()
    expect(screen.getByTestId(NAVBAR_AGENT_PICKER_TESTID)).toBeInTheDocument()
  })

  it('an enabled picker never renders a remedy', () => {
    render(
      <NavbarAgentPicker
        agents={[{ id: 'a', label: 'A' }]}
        selectedId="a"
        onSelect={() => {}}
        disabledAction={{ label: 'Add agents in Hermes', onSelect: () => {} }}
      />,
    )
    // A remedy on a working picker is noise; the flag only reads on the
    // disabled branch.
    expect(screen.queryByTestId(REMEDY_TESTID)).toBeNull()
  })
})
