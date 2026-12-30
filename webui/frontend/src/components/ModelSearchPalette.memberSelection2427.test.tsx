/**
 * #2427 — the team picker states how many members are addressed (N/M) and
 * offers Select all / Solo as actions, not as extra list rows.
 *
 * Arrow keys leave those actions and return to the filter. Enter on an
 * action does not also toggle the highlighted row. Escape still closes.
 * A model catalog that does not pass `memberRoster` does not grow the bar.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import ModelSearchPalette from './ModelSearchPalette'
import type { ModelSearchOption } from '../lib/modelSearch'

const MEMBERS: ModelSearchOption[] = [
  { id: 'all', label: 'All members' },
  { id: 'codey', label: 'Codey' },
  { id: 'stewie', label: 'Stewie' },
]

const cssPath = join(dirname(fileURLToPath(import.meta.url)), '../index.css')

function memberButtonRule(): string {
  const css = readFileSync(cssPath, 'utf8')
  const match = css.match(/\.os-member-selection__btn\s*\{([^}]*)\}/)
  return match?.[1] ?? ''
}

function renderMembers(
  extras: Partial<{
    onSelectAll: () => void
    onSolo: (id: string | undefined) => void
    onToggleSelect: (row: ModelSearchOption) => void
    onClose: () => void
    selectAllDisabled: boolean
    soloDisabled: boolean
    countLabel: string
  }> = {},
) {
  const onSelectAll = extras.onSelectAll ?? vi.fn()
  const onSolo = extras.onSolo ?? vi.fn()
  const onToggleSelect = extras.onToggleSelect ?? vi.fn()
  const onClose = extras.onClose ?? vi.fn()
  const view = render(
    <ModelSearchPalette
      open
      models={MEMBERS}
      selectedId="codey,stewie"
      multiSelect
      selectedIds={['codey']}
      onToggleSelect={onToggleSelect}
      memberRoster={{
        selected: 1,
        total: 2,
        selectAllDisabled: extras.selectAllDisabled,
        soloDisabled: extras.soloDisabled,
        countLabel: extras.countLabel ?? '1/2 selected',
        onSelectAll,
        onSolo,
      }}
      onClose={onClose}
      onSelect={vi.fn()}
    />,
  )
  return { onSelectAll, onSolo, onToggleSelect, onClose, unmount: view.unmount }
}

describe('#2427 team member selection bar', () => {
  it('paints N/M and keeps Select all / Solo off a model catalog', () => {
    const { onSelectAll, onSolo, unmount } = renderMembers()
    expect(screen.getByTestId('member-selection-count')).toHaveTextContent('1/2 selected')
    expect(screen.getByRole('listbox')).toHaveAttribute('aria-multiselectable', 'true')
    fireEvent.click(screen.getByTestId('member-select-all'))
    expect(onSelectAll).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('member-solo'))
    expect(onSolo).toHaveBeenCalledWith('all')

    unmount()
    render(
      <ModelSearchPalette
        open
        models={MEMBERS}
        onClose={vi.fn()}
        onSelect={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('member-selection-bar')).toBeNull()
  })

  it('arrow keys return to the filter, Enter on Select all does not toggle a row, Escape closes', () => {
    const { onToggleSelect, onClose, onSolo } = renderMembers()
    const selectAll = screen.getByTestId('member-select-all')
    selectAll.focus()
    fireEvent.keyDown(selectAll, { key: 'Enter' })
    expect(onToggleSelect).not.toHaveBeenCalled()

    fireEvent.keyDown(selectAll, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(screen.getByRole('combobox'))
    expect(screen.getByRole('option', { name: /Codey/ })).toHaveAttribute('aria-selected', 'true')

    fireEvent.click(screen.getByTestId('member-solo'))
    expect(onSolo).toHaveBeenCalledWith('codey')

    fireEvent.keyDown(screen.getByTestId('member-solo'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalled()
  })

  it('disables Select all once the whole roster is addressed, and Solo when nobody exists', () => {
    renderMembers({ selectAllDisabled: true, soloDisabled: true, countLabel: '0/0 selected' })
    expect(screen.getByTestId('member-select-all')).toBeDisabled()
    expect(screen.getByTestId('member-solo')).toBeDisabled()
  })

  it('gives Select all and Solo a 44px tap floor in the stylesheet', () => {
    const body = memberButtonRule()
    expect(body).toMatch(/min-height:\s*44px/)
    expect(body).toMatch(/min-width:\s*44px/)
    renderMembers()
    expect(screen.getByTestId('member-select-all').classList.contains('os-member-selection__btn')).toBe(
      true,
    )
    expect(screen.getByTestId('member-solo').classList.contains('os-member-selection__btn')).toBe(true)
  })
})
