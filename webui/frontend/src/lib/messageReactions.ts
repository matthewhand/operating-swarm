/**
 * Chat message emoji reactions (#1411).
 *
 * Parsing only. Reactions are agent-to-operator acknowledgements, so this
 * module has no writer: the operator has no palette and no frame, and the
 * store refuses a `user` author. Wire rows arrive as `{ emoji, count,
 * userReacted, agentReacted }` and render read-only — including a row the
 * operator could add before the write path was removed, which is still part of
 * the transcript record.
 */

import { allReactionEmojis, reactionEmojisForTheme, THEME_REACTION_EMOJIS } from './bubbleThemes/reactions'

export { reactionEmojisForTheme, THEME_REACTION_EMOJIS }

/** Speech palette — the default theme's set, including the punk four. */
export const REACTION_EMOJIS = THEME_REACTION_EMOJIS.speech

export type ReactionEmoji =
  (typeof THEME_REACTION_EMOJIS)[keyof typeof THEME_REACTION_EMOJIS][number]

export interface MessageReaction {
  emoji: string
  count: number
  userReacted?: boolean
  agentReacted?: boolean
  viewerReacted?: boolean
}

const EMOJI_SET = new Set<string>(allReactionEmojis())

export function isReactionEmoji(value: unknown): value is ReactionEmoji {
  return typeof value === 'string' && EMOJI_SET.has(value)
}

export function parseMessageReactions(value: unknown): MessageReaction[] {
  if (!Array.isArray(value)) return []
  const out: MessageReaction[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const row = item as {
      emoji?: unknown
      count?: unknown
      userReacted?: unknown
      agentReacted?: unknown
      viewerReacted?: unknown
    }
    if (!isReactionEmoji(row.emoji) || seen.has(row.emoji)) continue
    const count = typeof row.count === 'number' && row.count > 0 ? Math.floor(row.count) : 1
    seen.add(row.emoji)
    out.push({
      emoji: row.emoji,
      count,
      userReacted: row.userReacted === true,
      agentReacted: row.agentReacted === true,
      viewerReacted: row.viewerReacted === true,
    })
  }
  return out
}

export const DEFAULT_USER_REACTION_EMOJIS = ['👍', '👎'] as const
export type UserReactionEmoji = (typeof DEFAULT_USER_REACTION_EMOJIS)[number]

/** Optimistic toggle of the user's reaction on a message. */
export function toggleUserReaction(
  reactions: MessageReaction[] | undefined,
  emoji: string,
): MessageReaction[] {
  if (!isReactionEmoji(emoji)) return reactions ?? []
  const current = parseMessageReactions(reactions)
  const existing = current.find((row) => row.emoji === emoji)

  if (existing && existing.userReacted) {
    // Clear user reaction
    const nextCount = existing.count - 1
    if (nextCount <= 0 && !existing.agentReacted) {
      return current.filter((row) => row.emoji !== emoji)
    }
    return current.map((row) =>
      row.emoji === emoji
        ? { ...row, count: Math.max(0, nextCount), userReacted: false, viewerReacted: false }
        : row,
    )
  }

  // User clicked a new reaction or changed reaction:
  // Remove user reaction from any other emoji
  const cleared = current
    .map((row) => {
      if (row.userReacted) {
        const nextCount = row.count - 1
        if (nextCount <= 0 && !row.agentReacted) return null
        return { ...row, count: Math.max(0, nextCount), userReacted: false, viewerReacted: false }
      }
      return row
    })
    .filter((row): row is MessageReaction => row !== null)

  // Add user reaction to the target emoji
  const target = cleared.find((row) => row.emoji === emoji)
  if (target) {
    return cleared.map((row) =>
      row.emoji === emoji
        ? { ...row, count: row.count + 1, userReacted: true, viewerReacted: true }
        : row,
    )
  }
  return [...cleared, { emoji, count: 1, userReacted: true, viewerReacted: true }]
}

