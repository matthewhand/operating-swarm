import { describe, expect, it } from 'vitest'
import { getBubbleTheme } from '../bubbleTheme'
import * as messageReactions from '../messageReactions'
import {
  REACTION_EMOJIS,
  THEME_REACTION_EMOJIS,
  isReactionEmoji,
  parseMessageReactions,
  reactionEmojisForTheme,
} from '../messageReactions'

describe('messageReactions (#1411)', () => {
  it('accepts the Speech palette, including the punk four (#2689)', () => {
    expect(REACTION_EMOJIS).toEqual([
      '👍',
      '👎',
      '❤️',
      '😂',
      '🎉',
      '👀',
      '🚀',
      '✅',
      '🤘',
      '⚡',
      '🔥',
      '💀',
    ])
    expect(isReactionEmoji('👍')).toBe(true)
    expect(isReactionEmoji('🤘')).toBe(true)
    expect(isReactionEmoji('🦄')).toBe(false)
  })

  it('parses public wire rows and drops unknowns', () => {
    expect(
      parseMessageReactions([
        { emoji: '👍', count: 2, userReacted: true, agentReacted: true },
        { emoji: '🦄', count: 1 },
        { emoji: '👍', count: 9 },
      ]),
    ).toEqual([
      { emoji: '👍', count: 2, userReacted: true, agentReacted: true, viewerReacted: false },
    ])
  })

  it('exports toggleUserReaction and DEFAULT_USER_REACTION_EMOJIS (#2276)', () => {
    expect(messageReactions.DEFAULT_USER_REACTION_EMOJIS).toEqual(['👍', '👎'])
    expect(typeof messageReactions.toggleUserReaction).toBe('function')

    // Add reaction
    const added = messageReactions.toggleUserReaction([], '👍')
    expect(added).toEqual([
      { emoji: '👍', count: 1, userReacted: true, viewerReacted: true },
    ])

    // Toggle same reaction clears it
    const cleared = messageReactions.toggleUserReaction(added, '👍')
    expect(cleared).toEqual([])

    // Switch reaction from 👍 to 👎
    const withUp = messageReactions.toggleUserReaction([], '👍')
    const switched = messageReactions.toggleUserReaction(withUp, '👎')
    expect(switched).toEqual([
      { emoji: '👎', count: 1, userReacted: true, viewerReacted: true },
    ])
  })
})



describe('theme-defined reaction sets (#1411)', () => {
  it('lets each bubble theme own its emoji set', () => {
    expect(getBubbleTheme('speech').reactionEmojis()).toEqual([...THEME_REACTION_EMOJIS.speech])
    expect(getBubbleTheme('simple').reactionEmojis()).toEqual([...THEME_REACTION_EMOJIS.simple])
    expect(getBubbleTheme('irc').reactionEmojis()).toEqual([...THEME_REACTION_EMOJIS.irc])
    expect(getBubbleTheme('trajectory').reactionEmojis()).toEqual([
      ...THEME_REACTION_EMOJIS.trajectory,
    ])
    expect(reactionEmojisForTheme('irc')).not.toContain('🚀')
    expect(reactionEmojisForTheme('trajectory')).toContain('⚡')
    expect(reactionEmojisForTheme('speech')).toContain('⚡')
    expect(isReactionEmoji('⚡')).toBe(true)
    expect(REACTION_EMOJIS).toContain('🚀')
    expect(REACTION_EMOJIS).toContain('⚡')
  })
})
