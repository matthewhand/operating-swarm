import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ChatReactionEmojisControl } from '../ChatReactionEmojisControl'
import {
  loadUserReactionEmojis,
  saveUserReactionEmojis,
} from '../../../../lib/userReactionEmojis'

describe('ChatReactionEmojisControl', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    localStorage.clear()
  })

  it('renders default 👍 and 👎 emoji chips', () => {
    render(<ChatReactionEmojisControl />)
    expect(screen.getByTestId('reaction-emoji-badge-👍')).toBeInTheDocument()
    expect(screen.getByTestId('reaction-emoji-badge-👎')).toBeInTheDocument()
    expect(screen.getByTestId('chat-reaction-emojis-control')).toBeInTheDocument()
  })

  it('adds a new emoji via input form', () => {
    render(<ChatReactionEmojisControl />)
    const input = screen.getByTestId('add-reaction-emoji-input')
    const addBtn = screen.getByTestId('add-reaction-emoji-btn')

    fireEvent.change(input, { target: { value: '❤️' } })
    fireEvent.click(addBtn)

    expect(screen.getByTestId('reaction-emoji-badge-❤️')).toBeInTheDocument()
    expect(loadUserReactionEmojis()).toContain('❤️')
  })

  it('removes an emoji when clicking remove button', () => {
    render(<ChatReactionEmojisControl />)
    expect(screen.getByTestId('reaction-emoji-badge-👎')).toBeInTheDocument()

    const removeBtn = screen.getByTestId('remove-reaction-emoji-👎')
    fireEvent.click(removeBtn)

    expect(screen.queryByTestId('reaction-emoji-badge-👎')).not.toBeInTheDocument()
    expect(loadUserReactionEmojis()).not.toContain('👎')
  })

  it('shows empty hint when all emojis are removed', () => {
    saveUserReactionEmojis([])
    render(<ChatReactionEmojisControl />)
    expect(screen.getByTestId('empty-reactions-hint')).toBeInTheDocument()
  })

  it('restores defaults when clicking Restore defaults', () => {
    saveUserReactionEmojis(['🔥', '🚀'])
    render(<ChatReactionEmojisControl />)
    expect(screen.getByTestId('reaction-emoji-badge-🔥')).toBeInTheDocument()

    const restoreBtn = screen.getByTestId('restore-default-reactions-btn')
    fireEvent.click(restoreBtn)

    expect(screen.getByTestId('reaction-emoji-badge-👍')).toBeInTheDocument()
    expect(screen.getByTestId('reaction-emoji-badge-👎')).toBeInTheDocument()
    expect(screen.queryByTestId('reaction-emoji-badge-🔥')).not.toBeInTheDocument()
  })

  it('quick-adds suggested emoji when clicked', () => {
    render(<ChatReactionEmojisControl />)
    const quickAddFire = screen.getByTestId('quick-add-🔥')
    fireEvent.click(quickAddFire)

    expect(screen.getByTestId('reaction-emoji-badge-🔥')).toBeInTheDocument()
    expect(loadUserReactionEmojis()).toContain('🔥')
  })
})
