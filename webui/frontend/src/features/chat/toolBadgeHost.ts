/**
 * Where a tool badge lives, and why it waits instead of inventing a host.
 *
 * `ChatMessageList` renders a `ToolCallPopup` inside a message row, so a badge
 * needs a row to sit in. The row this module used to be handed was one it minted
 * itself — an `assistant` row with empty text, no tools but this one, and
 * `streaming: true` that nothing ever cleared. That row *is* the assistant slot,
 * so a peer invoked purely as a subtask (`as_tool`, the silent channel) could
 * take the one slot doctrine reserves for the agent answering the person.
 *
 * The fix is not "render it elsewhere" — that is a rendering-design question and
 * the badge host is a row, not chrome. The fix is that **a badge never creates
 * the row that hosts it**. With no host yet, the badge is held here and lands on
 * the first assistant row that appears. So:
 *
 * * zero assistant rows are minted by a tool frame, hence zero rows whose only
 *   content is a badge, and nothing stuck on `streaming: true`;
 * * the badge still renders, on the row that actually speaks, because the queue
 *   is drained by the very next thread update.
 *
 * The queue is keyed by thread and dropped when the thread goes away, so a turn
 * that ends with no prose at all cannot accumulate badges forever. What such a
 * turn loses is the *inline* badge: `ChatMessageList` only renders badges inside
 * rows. The turn-level "Running · <tool>" pill is unaffected — that one is
 * driven by the turn registry (`lib/agentTurns`), not by row attachment, which
 * is what `ChatMessageList.toolBadge1684` already pins.
 */

import { upsertToolCall } from '../../lib/safety'
import type { ToolCallState } from '../../lib/safety'
import type { ChatMessage } from './chatMessages'

/** threadKey -> badges still looking for an assistant row to live in. */
export type PendingToolBadges = Record<string, ToolCallState[]>

/** Index of the row a badge belongs on: the newest assistant row. `-1` = none. */
export function hostRowIndex(messages: ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'assistant') return index
  }
  return -1
}

/**
 * Assistant rows whose entire content is tool badges.
 *
 * This is the doctrine invariant in one predicate: an `as_tool` subtask must
 * never occupy the user-facing assistant slot, and a row that exists only to
 * carry badges is exactly that. Empty for any transcript this module produces.
 */
export function toolOnlyAssistantRows(messages: ChatMessage[]): ChatMessage[] {
  return messages.filter(
    (row) =>
      row.role === 'assistant' &&
      !row.text.trim() &&
      !row.rawResponse &&
      !row.persona &&
      (row.tools?.length ?? 0) > 0,
  )
}

/** Attach one badge to the newest assistant row, or queue it if there is none. */
export function attachToolBadge(
  messages: ChatMessage[],
  tool: ToolCallState,
  threadKey: string,
  pending: PendingToolBadges,
): { messages: ChatMessage[]; pending: PendingToolBadges } {
  const index = hostRowIndex(messages)
  if (index === -1) {
    const queued = pending[threadKey] ?? []
    return {
      messages,
      pending: {
        ...pending,
        [threadKey]: upsertToolCall(queued, tool),
      },
    }
  }
  const next = [...messages]
  const host = next[index]!
  next[index] = { ...host, tools: upsertToolCall(host.tools ?? [], tool) }
  return { messages: next, pending }
}

/**
 * Move every queued badge onto the assistant row that now exists for its thread.
 *
 * Idempotent, and safe to call on any thread update: a thread with no host keeps
 * its queue, and a thread that is gone takes its queue with it.
 */
export function flushPendingToolBadges(
  threads: Record<string, ChatMessage[]>,
  pending: PendingToolBadges,
): { threads: Record<string, ChatMessage[]>; pending: PendingToolBadges } {
  const queued = Object.keys(pending)
  if (queued.length === 0) return { threads, pending }
  const nextThreads = { ...threads }
  const nextPending: PendingToolBadges = {}
  for (const threadKey of queued) {
    const badges = pending[threadKey]!
    const messages = nextThreads[threadKey]
    if (!messages) continue // thread reset: the badges belonged to it, not to us
    const index = hostRowIndex(messages)
    if (index === -1) {
      nextPending[threadKey] = badges
      continue
    }
    const rows = [...messages]
    const host = rows[index]!
    rows[index] = {
      ...host,
      tools: badges.reduce((acc, badge) => upsertToolCall(acc, badge), host.tools ?? []),
    }
    nextThreads[threadKey] = rows
  }
  return { threads: nextThreads, pending: nextPending }
}
