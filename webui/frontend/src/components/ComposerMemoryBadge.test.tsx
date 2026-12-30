import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ComposerMemoryBadge } from './ComposerMemoryBadge'

describe('ComposerMemoryBadge', () => {
  it('retains a named action when its compact visual label is hidden', () => {
    const onClick = vi.fn()
    render(<ComposerMemoryBadge onClick={onClick} />)
    const button = screen.getByRole('button', { name: 'Memories: insert an agent memory' })
    expect(button).toHaveAttribute('type', 'button')
    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledOnce()
  })

  it('keeps the disabled control inert', () => {
    const onClick = vi.fn()
    render(<ComposerMemoryBadge onClick={onClick} disabled />)
    const button = screen.getByRole('button', { name: /Memories/ })
    expect(button).toBeDisabled()
    fireEvent.click(button)
    expect(onClick).not.toHaveBeenCalled()
  })

  it('shows the optional positive memory count', () => {
    render(<ComposerMemoryBadge onClick={() => {}} count={3} />)
    expect(screen.getByRole('button', { name: /Memories/ })).toHaveTextContent('Memories3')
  })
})
