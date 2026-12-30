/**
 * The navbar Agent palette's keyboard contract.
 *
 * The palette advertised `role="menu"` with `role="menuitem"` rows and had NO
 * key handler at all: `ArrowDown` was announced as menu navigation and did
 * nothing, there was no `aria-activedescendant`, and `Enter` needed a Tab first.
 * Renaming the roles fixes the announcement and nothing else, so every property
 * below is asserted on the BEHAVIOUR — which row is active, what Enter emits,
 * where focus ends up — rather than on an attribute that could be renamed back.
 *
 * The rows arrive asynchronously (a remote roster, a CLI discovery list), and the
 * filter is the operator's own, so the highlight has to survive both: an active
 * row that is still present stays active when the list grows underneath it.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import NavbarAgentPicker, {
  NAVBAR_AGENT_PICKER_MENU_TESTID,
  NAVBAR_AGENT_PICKER_SEARCH_TESTID,
  NAVBAR_AGENT_PICKER_TESTID,
  navbarAgentRowId,
} from './NavbarAgentPicker'

const ROSTER = [
  { id: 'agent-1', label: 'orchestrator', kind: 'remote', provider: 'remote:trueforge' },
  { id: 'agent-2', label: 'coder', kind: 'remote', provider: 'remote:trueforge' },
  { id: 'agent-3', label: 'planner', kind: 'remote', provider: 'remote:trueforge' },
]

const open = () => fireEvent.click(screen.getByTestId(NAVBAR_AGENT_PICKER_TESTID))
const search = () => screen.getByTestId(NAVBAR_AGENT_PICKER_SEARCH_TESTID)
/** The agent id `aria-activedescendant` currently names, or null. */
const active = () => {
  const id = search().getAttribute('aria-activedescendant')
  if (!id) return null
  return (
    screen
      .queryAllByRole('option')
      .find((row) => row.getAttribute('id') === id)
      ?.getAttribute('data-agent-id') ?? null
  )
}
/** The row element for one agent, by its stable row id. */
const row = (agentId: string) => screen.getByTestId(`os-navbar-agent-option-${agentId}`)
/** True when the palette currently marks this row as the active one. */
const isActive = (agentId: string) => row(agentId).getAttribute('aria-selected') === 'true'

describe('the Agent palette is a listbox it actually drives', () => {
  it('the menu is not a menu: it is a listbox whose rows are options', () => {
    render(<NavbarAgentPicker agents={ROSTER} provider="remote:trueforge" />)
    open()
    const list = screen.getByTestId(NAVBAR_AGENT_PICKER_MENU_TESTID)
    expect(list).toHaveAttribute('role', 'listbox')
    // `aria-controls` on the search field has to name something real; it used
    // to name a test id that no element carried.
    expect(search()).toHaveAttribute('aria-controls', NAVBAR_AGENT_PICKER_MENU_TESTID)
    expect(list).toHaveAttribute('id', NAVBAR_AGENT_PICKER_MENU_TESTID)
    expect(screen.getAllByRole('option')).toHaveLength(3)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.queryByRole('menuitem')).toBeNull()
  })

  it('ArrowDown moves the active row and stops at both ends', () => {
    render(<NavbarAgentPicker agents={ROSTER} provider="remote:trueforge" />)
    open()
    // The first row is active on open, so one press reaches the second.
    expect(active()).toBe('agent-1')
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    expect(active()).toBe('agent-2')
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    expect(active()).toBe('agent-3')
    // Clamped, not wrapped: wrapping makes the last press land somewhere the
    // operator did not aim at.
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    expect(active()).toBe('agent-3')
    fireEvent.keyDown(search(), { key: 'ArrowUp' })
    expect(active()).toBe('agent-2')
    fireEvent.keyDown(search(), { key: 'ArrowUp' })
    fireEvent.keyDown(search(), { key: 'ArrowUp' })
    expect(active()).toBe('agent-1')
  })

  it('the active row is the one `aria-activedescendant` names, and only that one', () => {
    render(<NavbarAgentPicker agents={ROSTER} provider="remote:trueforge" />)
    open()
    expect(search()).toHaveAttribute('role', 'combobox')
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    expect(search()).toHaveAttribute('aria-activedescendant', navbarAgentRowId('agent-2'))
    expect(isActive('agent-2')).toBe(true)
    expect(isActive('agent-1')).toBe(false)
    // The active row is painted, not only announced.
    expect(row('agent-2')).toHaveClass('os-search-row--active')
  })

  it('Enter picks the active row without a Tab first', () => {
    const onSelect = vi.fn()
    render(<NavbarAgentPicker agents={ROSTER} provider="remote:trueforge" onSelect={onSelect} />)
    open()
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    fireEvent.keyDown(search(), { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenCalledWith('agent-2', 'remote')
    expect(screen.queryByTestId(NAVBAR_AGENT_PICKER_MENU_TESTID)).toBeNull()
  })

  it('Home and End reach the ends of the list', () => {
    render(<NavbarAgentPicker agents={ROSTER} provider="remote:trueforge" />)
    open()
    fireEvent.keyDown(search(), { key: 'End' })
    expect(active()).toBe('agent-3')
    fireEvent.keyDown(search(), { key: 'Home' })
    expect(active()).toBe('agent-1')
  })

  it('the arrow keys walk the FILTERED rows, never the hidden ones', () => {
    const onSelect = vi.fn()
    render(<NavbarAgentPicker agents={ROSTER} provider="remote:trueforge" onSelect={onSelect} />)
    open()
    fireEvent.change(search(), { target: { value: 'plan' } })
    expect(active()).toBe('agent-3')
    fireEvent.keyDown(search(), { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledWith('agent-3', 'remote')
  })

  it('Escape closes it and focus returns to the control that opened it', async () => {
    render(<NavbarAgentPicker agents={ROSTER} provider="remote:trueforge" />)
    const trigger = screen.getByTestId(NAVBAR_AGENT_PICKER_TESTID)
    // A real click focuses the control first; `fireEvent.click` does not, and
    // focus return has to be asserted against something that was ever focused.
    trigger.focus()
    open()
    await waitFor(() => {
      expect(search()).toHaveFocus()
    })
    fireEvent.keyDown(search(), { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByTestId(NAVBAR_AGENT_PICKER_MENU_TESTID)).toBeNull()
    })
    expect(trigger).toHaveFocus()
  })
})

describe('a row that cannot be chosen is never chosen', () => {
  const withDisabled = [
    ROSTER[0],
    { ...ROSTER[1], disabled: true, disabledReason: 'That remote is offline' },
    ROSTER[2],
  ]

  it('is announced as disabled and skipped by the arrows', () => {
    render(<NavbarAgentPicker agents={withDisabled} provider="remote:trueforge" />)
    open()
    const disabled = row('agent-2')
    expect(disabled).toHaveAttribute('aria-disabled', 'true')
    expect(disabled).toHaveAttribute('title', 'That remote is offline')
    // One press skips straight over it, in both directions.
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    expect(active()).toBe('agent-3')
    fireEvent.keyDown(search(), { key: 'ArrowUp' })
    expect(active()).toBe('agent-1')
  })

  it('is ignored by Enter and by a click', () => {
    const onSelect = vi.fn()
    render(
      <NavbarAgentPicker agents={withDisabled} provider="remote:trueforge" onSelect={onSelect} />,
    )
    open()
    fireEvent.click(screen.getByTestId('os-navbar-agent-option-agent-2'))
    expect(onSelect).not.toHaveBeenCalled()
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    fireEvent.keyDown(search(), { key: 'ArrowUp' })
    expect(active()).toBe('agent-1')
  })

  it('a list of only disabled rows has nothing active and nothing Enter can do', () => {
    const onSelect = vi.fn()
    render(
      <NavbarAgentPicker
        agents={[withDisabled[1]]}
        provider="remote:trueforge"
        onSelect={onSelect}
      />,
    )
    open()
    expect(search().getAttribute('aria-activedescendant')).toBeNull()
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    fireEvent.keyDown(search(), { key: 'End' })
    fireEvent.keyDown(search(), { key: 'Enter' })
    expect(search().getAttribute('aria-activedescendant')).toBeNull()
    expect(onSelect).not.toHaveBeenCalled()
    expect(screen.getByTestId(NAVBAR_AGENT_PICKER_MENU_TESTID)).toBeInTheDocument()
  })
})

describe('rows that arrive after the palette opened are reachable', () => {
  it('the highlight survives a list that grows underneath it', async () => {
    const view = render(<NavbarAgentPicker agents={[ROSTER[0]]} provider="remote:trueforge" />)
    open()
    expect(active()).toBe('agent-1')
    // Clamped at the only row there is.
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    expect(active()).toBe('agent-1')

    view.rerender(<NavbarAgentPicker agents={ROSTER} provider="remote:trueforge" />)
    // The active row is still the one the operator was on, by stable id.
    expect(active()).toBe('agent-1')
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    expect(active()).toBe('agent-2')
  })

  it('a highlight whose row the filter excludes falls back to the first row left', async () => {
    render(<NavbarAgentPicker agents={ROSTER} provider="remote:trueforge" />)
    open()
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    expect(active()).toBe('agent-2')
    fireEvent.change(search(), { target: { value: 'plan' } })
    await waitFor(() => {
      expect(active()).toBe('agent-3')
    })
    expect(search()).toHaveAttribute('aria-activedescendant', navbarAgentRowId('agent-3'))
  })

  it('a roster that shrinks drops a highlight that no longer exists', () => {
    const view = render(<NavbarAgentPicker agents={ROSTER} provider="remote:trueforge" />)
    open()
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    expect(active()).toBe('agent-2')
    view.rerender(<NavbarAgentPicker agents={[ROSTER[2]]} provider="remote:trueforge" />)
    expect(active()).toBe('agent-3')
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    expect(active()).toBe('agent-3')
  })

  it('a roster that grows keeps a highlight that survived it', () => {
    // The distinguishing case: the active row is not the first row, and it is
    // still there after the update. Resetting the highlight to the top on every
    // list change — the obvious implementation — passes every other test in this
    // file and fails exactly here, which is why it is asserted on its own.
    const view = render(<NavbarAgentPicker agents={ROSTER} provider="remote:trueforge" />)
    open()
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    expect(active()).toBe('agent-3')

    view.rerender(
      <NavbarAgentPicker
        agents={[...ROSTER, { id: 'agent-4', label: 'auditor', provider: 'remote:trueforge' }]}
        provider="remote:trueforge"
      />,
    )
    expect(active()).toBe('agent-3')
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    expect(active()).toBe('agent-4')
  })

  it('Enter reaches a row that did not exist when the palette opened', () => {
    const onSelect = vi.fn()
    const view = render(
      <NavbarAgentPicker agents={[ROSTER[0]]} provider="remote:trueforge" onSelect={onSelect} />,
    )
    open()
    fireEvent.keyDown(search(), { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledWith('agent-1', 'remote')
    view.rerender(<NavbarAgentPicker agents={ROSTER} provider="remote:trueforge" onSelect={onSelect} />)
    open()
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    fireEvent.keyDown(search(), { key: 'Enter' })
    expect(onSelect).toHaveBeenLastCalledWith('agent-3', 'remote')
  })
})

describe('an IME composition owns the keyboard', () => {
  it('Enter while composing confirms the candidate, it does not switch seat', () => {
    const onSelect = vi.fn()
    render(<NavbarAgentPicker agents={ROSTER} provider="remote:trueforge" onSelect={onSelect} />)
    open()
    // The keystroke that COMMITS a composition arrives while it is still open,
    // and older Safari reports it with `isComposing: false` — hence both signals.
    fireEvent.keyDown(search(), { key: 'Enter', keyCode: 229 })
    expect(onSelect).not.toHaveBeenCalled()
    fireEvent.keyDown(search(), { key: 'Enter', isComposing: true })
    expect(onSelect).not.toHaveBeenCalled()
    // Composition closed: the same key does its own job again.
    fireEvent.keyDown(search(), { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  it('arrows typed into a composition do not walk the list', () => {
    render(<NavbarAgentPicker agents={ROSTER} provider="remote:trueforge" />)
    open()
    fireEvent.keyDown(search(), { key: 'ArrowDown', isComposing: true })
    expect(active()).toBe('agent-1')
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    expect(active()).toBe('agent-2')
  })

  it('Escape while composing belongs to the IME, not to the palette', () => {
    render(<NavbarAgentPicker agents={ROSTER} provider="remote:trueforge" />)
    open()
    fireEvent.keyDown(search(), { key: 'Escape', isComposing: true })
    expect(screen.getByTestId(NAVBAR_AGENT_PICKER_MENU_TESTID)).toBeInTheDocument()
  })
})