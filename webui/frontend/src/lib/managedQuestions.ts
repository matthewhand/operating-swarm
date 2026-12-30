import { useSyncExternalStore } from 'react'
import type { ChatWsEvent } from './chatWs'
import { noteAvatarQuestion } from './animatedAvatar/attention'

type Open = Extract<ChatWsEvent,{kind:'user_question'}>
type Settled = Extract<ChatWsEvent,{kind:'question_settled'}>
type Entry = { conversation: string; open: Open; settled?: Settled }
const entries = new Map<string,Entry>()
const listeners = new Set<() => void>()
let snapshot: string[] = []
function publish() {
  const next = [...new Set([...entries.values()].filter(row => !row.settled)
    .map(row => row.open.agentId || '').filter(Boolean))].sort()
  if (next.join('\0') === snapshot.join('\0')) return
  snapshot = next
  for (const listener of listeners) listener()
}
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
export function useManagedQuestionAgents() {
  return useSyncExternalStore(subscribe, () => snapshot, () => snapshot)
}
function settle(entry: Entry, event: Settled) {
  if (entry.settled) return
  entry.settled = event
  noteAvatarQuestion(entry.open.agentId || '', entry.open.question.id, false)
  // Keep a bounded receipt window to reconcile a briefly unmounted transcript.
  if (entries.size > 300) {
    for (const [id, row] of entries) {
      if (row.settled && entries.size > 250) entries.delete(id)
    }
  }
  publish()
}
export function observeManagedQuestion(event: ChatWsEvent, conversation: string) {
  if (event.kind === 'user_question' && event.question.managed) {
    if (entries.has(event.question.id)) return
    entries.set(event.question.id,{conversation,open:event})
    noteAvatarQuestion(event.agentId || '', event.question.id, true)
    publish()
  } else if (event.kind === 'question_settled') {
    const entry = entries.get(event.id)
    if (entry?.conversation === conversation && entry.open.question.turnId === event.turnId)
      settle(entry,event)
  } else if (event.kind === 'turn_finished') {
    for (const row of entries.values()) {
      if (row.conversation === conversation && row.open.question.turnId === event.turnId && !row.settled)
        settle(row,{kind:'question_settled',id:row.open.question.id,
          state:'interrupted',resume:false,turnId:event.turnId,agentId:event.agentId})
    }
  }
}
/** Sticky mux can receive question events while this chat is not mounted. */
export function replayManagedQuestions(conversation: string, emit: (event:ChatWsEvent)=>void) {
  for (const entry of entries.values()) {
    if (entry.conversation !== conversation) continue
    emit(entry.settled || entry.open)
  }
}
/** Physical socket loss cancels its server turns; no pending badge survives it. */
export function clearManagedQuestions() {
  for (const row of entries.values()) {
    if (!row.settled) noteAvatarQuestion(row.open.agentId || '',row.open.question.id,false)
  }
  entries.clear()
  publish()
}
