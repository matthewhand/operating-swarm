/**
 * Foot-tap reads the approval set that already exists and the question cards
 * the transcript mounts. Answering or dismissing clears the pending id.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { notifyApprovalWait, resetAgentAttention } from '../agentAttention'
import {
  isAvatarAwaitingUser,
  noteAvatarQuestion,
  peekAvatarQuestion,
  resetAvatarQuestions,
} from '../animatedAvatar/attention'

afterEach(() => {
  resetAgentAttention()
  resetAvatarQuestions()
})

describe('avatar awaiting the user', () => {
  it('is true for an approval and for an unanswered question, and false once both clear', () => {
    expect(isAvatarAwaitingUser('codey')).toBe(false)
    notifyApprovalWait('codey', 'tool-1', true)
    expect(isAvatarAwaitingUser('codey')).toBe(true)
    notifyApprovalWait('codey', 'tool-1', false)
    expect(isAvatarAwaitingUser('codey')).toBe(false)

    noteAvatarQuestion('codey', 'q-1', true)
    expect(peekAvatarQuestion('codey')).toBe(true)
    expect(isAvatarAwaitingUser('codey')).toBe(true)
    noteAvatarQuestion('codey', 'q-1', false)
    expect(isAvatarAwaitingUser('codey')).toBe(false)
  })
})
