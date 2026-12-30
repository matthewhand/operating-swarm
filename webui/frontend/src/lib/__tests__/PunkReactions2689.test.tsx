import { describe, expect, it } from 'vitest'
import { render, within } from '@testing-library/react'
import { ChatMessageBubble } from '../../components/ChatMessageBubble'
import { ChatMessageList } from '../../features/chat/ChatMessageList'
import { hydrateThreadRows } from '../../features/chat/chatMessages'
import { chatMessageListPropsFor } from '../../features/chat/__tests__/chatMessageListHarness'
import {
  REACTION_EMOJIS,
  THEME_REACTION_EMOJIS,
  isReactionEmoji,
  parseMessageReactions,
  reactionEmojisForTheme,
} from '../messageReactions'

/**
 * #2689 — punk reactions under the default Speech theme.
 *
 * The wire format is unchanged; what changes is that 🤘 ⚡ 🔥 💀 are part of
 * Speech, so a stored row survives parsing and paints a pill. An emoji outside
 * every theme is still dropped.
 */

const PUNK = ['🤘', '⚡', '🔥', '💀'] as const
// Not in any theme's set: the negative control must stay off-palette.
const OFF_PALETTE = '🦄'

describe('#2689 punk reactions on the Speech palette', () => {
  it('offers each punk reaction under Speech and keeps the old eight', () => {
    const speech = reactionEmojisForTheme('speech')
    for (const emoji of PUNK) expect(speech).toContain(emoji)
    expect(REACTION_EMOJIS).toEqual([...THEME_REACTION_EMOJIS.speech])
    expect(REACTION_EMOJIS.slice(0, 8)).toEqual([
      '👍',
      '👎',
      '❤️',
      '😂',
      '🎉',
      '👀',
      '🚀',
      '✅',
    ])
    // Existing theme sets are preserved.
    expect(reactionEmojisForTheme('simple')).toEqual(['👍', '👎', '❤️', '😂', '✅'])
    expect(reactionEmojisForTheme('irc')).toEqual(['👍', '👎', '👀', '🎉'])
  })

  it('accepts each punk emoji on the wire and rejects an unknown one', () => {
    for (const emoji of PUNK) {
      expect(isReactionEmoji(emoji)).toBe(true)
      expect(parseMessageReactions([{ emoji, count: 1, agentReacted: true }])).toEqual([
        { emoji, count: 1, userReacted: false, agentReacted: true, viewerReacted: false },
      ])
    }
    expect(isReactionEmoji(OFF_PALETTE)).toBe(false)
    expect(parseMessageReactions([{ emoji: OFF_PALETTE, count: 1 }])).toEqual([])
  })

  it('reloads all four pills on the older Speech message without an extra bubble', () => {
    const messages = hydrateThreadRows([
      {
        role: 'user',
        content: 'Older operator message',
        reactions: PUNK.map((emoji) => ({ emoji, count: emoji === '💀' ? 2 : 1, agentReacted: true })),
      },
      { role: 'user', content: 'Newer operator message' },
    ])
    const { container } = render(
      <ChatMessageList
        {...chatMessageListPropsFor(messages, { ChatMessageBubble, isApiAgent: true, agentKind: 'api' })}
      />,
    )
    // Count the actual transcript rows, including any unexpected empty bubble.
    // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access
    const rows = [...container.querySelectorAll<HTMLElement>('[data-message-key]')]
    expect(rows.map((row) => row.dataset.messageKey)).toEqual(['hist-0-user', 'hist-1-user'])
    const [older, newer] = rows
    expect(within(older).getByText('Older operator message')).toBeVisible()
    expect(within(newer).getByText('Newer operator message')).toBeVisible()
    for (const emoji of PUNK) {
      expect(within(older).getByTestId(`reaction-${emoji}`)).toBeVisible()
    }
    expect(within(older).getByTestId('reaction-💀')).toHaveTextContent('2')
    expect(within(newer).queryByTestId('message-reactions-row')).not.toBeInTheDocument()
  })
})
