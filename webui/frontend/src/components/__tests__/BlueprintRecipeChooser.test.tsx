import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { BlueprintRecipeChooser } from '../BlueprintRecipeChooser'

const recipes = [
  { id: 'orchard-cli', name: 'Orchard', kind: 'cli', source: 'discovery', description: 'tends trees' },
  { id: 'orchard-api', name: 'Orchard', kind: 'api', source: 'user', description: 'sells fruit' },
  { id: 'greenhouse', name: 'Greenhouse', kind: 'cli', source: 'discovery', description: 'glass house' },
]

function Harness({ initial = 'greenhouse' }: { initial?: string }) {
  const [value, setValue] = useState(initial)
  return <BlueprintRecipeChooser catalog={recipes} value={value} onChange={setValue} />
}

describe('blueprint recipe chooser', () => {
  it('shows distinct rows for one friendly name and commits the original id', () => {
    const onChange = vi.fn()
    render(<BlueprintRecipeChooser catalog={recipes} value="greenhouse" onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: 'Blueprint' }))
    const rows = screen.getAllByRole('option').map((row) => row.textContent)
    const orchards = rows.filter((text) => text?.startsWith('Orchard'))
    expect(new Set(orchards).size).toBe(2)
    expect(orchards.some((text) => text?.includes('cli') && text.includes('discovery'))).toBe(true)
    expect(orchards.some((text) => text?.includes('api') && text.includes('user'))).toBe(true)
    expect(screen.getByRole('option', { name: /^Greenhouse$/ })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /sells fruit/ })).toHaveAttribute('data-agent-id', 'orchard-api')
    fireEvent.click(screen.getByRole('option', { name: /sells fruit/ }))
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith('orchard-api')
  })

  it('filters, clears, and leaves the stored id alone on a miss and while composing', () => {
    render(<Harness />)
    const trigger = screen.getByTestId('blueprint-recipe-trigger')
    fireEvent.click(trigger)
    const search = screen.getByRole('combobox', { name: /Search Blueprint recipes/i })
    fireEvent.change(search, { target: { value: 'zzz-no-match' } })
    expect(screen.getByTestId('blueprint-recipe-nomatch')).toHaveTextContent('No matching recipes.')
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(trigger).toHaveAttribute('data-recipe-id', 'greenhouse')
    fireEvent.change(search, { target: { value: 'sells fruit' } })
    fireEvent.keyDown(search, { key: 'Enter', isComposing: true })
    expect(trigger).toHaveAttribute('data-recipe-id', 'greenhouse')
    fireEvent.change(search, { target: { value: '' } })
    expect(screen.getAllByRole('option')).toHaveLength(3)
  })

  it('moves the active row without committing, then Enter commits the canonical id', () => {
    const onChange = vi.fn()
    render(<BlueprintRecipeChooser catalog={recipes} value="greenhouse" onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: 'Blueprint' }))
    const search = screen.getByRole('combobox', { name: /Search Blueprint recipes/i })
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.change(search, { target: { value: 'sells fruit' } })
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith('orchard-api')
  })

  it('reports loading, error, and an empty catalog without inventing a recipe', () => {
    const onChange = vi.fn()
    const view = render(
      <BlueprintRecipeChooser catalog={[]} value="" onChange={onChange} status="loading" />,
    )
    expect(screen.getByRole('button', { name: 'Blueprint' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Blueprint' })).toHaveTextContent('Loading…')
    view.rerender(
      <BlueprintRecipeChooser catalog={[]} value="" onChange={onChange} status="error" errorMessage="catalog down" />,
    )
    expect(screen.getByRole('alert')).toHaveTextContent('catalog down')
    view.rerender(<BlueprintRecipeChooser catalog={[]} value="" onChange={onChange} status="ready" />)
    expect(screen.getByTestId('blueprint-recipe-empty')).toHaveTextContent('Catalog unavailable.')
    fireEvent.click(screen.getByRole('button', { name: 'Blueprint' }))
    expect(onChange).not.toHaveBeenCalled()
  })

  it('unmounts an open list without committing', () => {
    const onChange = vi.fn()
    const view = render(<BlueprintRecipeChooser catalog={recipes} value="greenhouse" onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: 'Blueprint' }))
    expect(screen.getByRole('listbox', { name: 'Blueprint recipes' })).toBeInTheDocument()
    view.unmount()
    expect(onChange).not.toHaveBeenCalled()
  })
})
