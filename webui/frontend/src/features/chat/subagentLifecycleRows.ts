/**
 * Place harness lifecycle lines in the parent transcript: finished rows
 * group together and sit before the unbound follow-up slot opened at Send.
 */
import type { ChatMessage } from './chatMessages'
import { openSlotIndex } from './responseSlots'
import {
  mergeFinishedLifecycle,
  type SubagentLifecycleEvent,
} from '../../lib/subagentLifecycle'

export function insertSubagentLifecycleRow(
  rows: ChatMessage[],
  event: SubagentLifecycleEvent,
  key: string,
  ts = new Date().toISOString(),
): ChatMessage[] {
  const followUpAt = openSlotIndex(rows, '')
  const scanEnd = followUpAt === -1 ? rows.length : followUpAt
  if (event.phase === 'finished' || event.phase === 'failed' || event.phase === 'cancelled') {
    for (let index = scanEnd - 1; index >= 0; index -= 1) {
      const existing = rows[index]?.subagentLifecycle
      if (!existing) continue
      const merged = mergeFinishedLifecycle(existing, event)
      if (merged) {
        return rows.map((row, at) =>
          at === index ? { ...row, subagentLifecycle: merged } : row,
        )
      }
      break
    }
  }
  const row: ChatMessage = {
    key,
    role: 'status',
    text: '',
    streaming: false,
    ts,
    subagentLifecycle: event,
  }
  if (followUpAt === -1) return [...rows, row]
  return [...rows.slice(0, followUpAt), row, ...rows.slice(followUpAt)]
}
