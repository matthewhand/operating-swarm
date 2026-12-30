import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  loadUserReactionEmojis,
  resetUserReactionEmojis,
  resolveActiveUserReactionEmojis,
  saveUserReactionEmojis,
} from '../userReactionEmojis'

describe('userReactionEmojis allow-list', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    localStorage.clear()
  })

  it('loads default thumbs-up and thumbs-down pair when unset', () => {
    expect(loadUserReactionEmojis()).toEqual(['👍', '👎'])
    expect(resolveActiveUserReactionEmojis(loadUserReactionEmojis())).toEqual(['👍', '👎'])
  })

  it('saves and loads custom emoji allow-list', () => {
    const custom = ['👍', '👎', '❤️', '🚀']
    const saved = saveUserReactionEmojis(custom)
    expect(saved).toEqual(['👍', '👎', '❤️', '🚀'])
    expect(loadUserReactionEmojis()).toEqual(['👍', '👎', '❤️', '🚀'])
    expect(resolveActiveUserReactionEmojis(saved)).toEqual(['👍', '👎', '❤️', '🚀'])
  })

  it('deduplicates and trims emojis on save', () => {
    const raw = [' 👍 ', '👍', '🔥', '  🔥  ']
    const saved = saveUserReactionEmojis(raw)
    expect(saved).toEqual(['👍', '🔥'])
  })

  it('falls back to default pair when allow-list is empty', () => {
    saveUserReactionEmojis([])
    expect(loadUserReactionEmojis()).toEqual([])
    expect(resolveActiveUserReactionEmojis([])).toEqual(['👍', '👎'])
  })

  it('restores defaults cleanly', () => {
    saveUserReactionEmojis(['🔥', '✨'])
    expect(loadUserReactionEmojis()).toEqual(['🔥', '✨'])
    const restored = resetUserReactionEmojis()
    expect(restored).toEqual(['👍', '👎'])
    expect(loadUserReactionEmojis()).toEqual(['👍', '👎'])
  })
})
