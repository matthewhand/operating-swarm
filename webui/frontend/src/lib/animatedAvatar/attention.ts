/**
 * "Waiting on the user" for the foot-tap gag.
 *
 * Approval already has a publisher. An unanswered question card publishes the
 * same kind of per-agent set. The avatar reads both; it does not invent a
 * second conversation store.
 */
import { useEffect, useState } from 'react'
import { AGENT_ATTENTION_EVENT, peekApprovalWait } from '../agentAttention'

export const AVATAR_QUESTION_EVENT = 'os:avatar-question'

const pendingQuestions = new Map<string, Set<string>>()

export function resetAvatarQuestions(): void {
  pendingQuestions.clear()
}

export function noteAvatarQuestion(agentId: string, questionId: string, pending: boolean): void {
  if (!agentId || !questionId) return
  let questions = pendingQuestions.get(agentId)
  if (!questions) {
    questions = new Set()
    pendingQuestions.set(agentId, questions)
  }
  if (pending) questions.add(questionId)
  else questions.delete(questionId)
  if (questions.size === 0) pendingQuestions.delete(agentId)
  try {
    window.dispatchEvent(
      new CustomEvent(AVATAR_QUESTION_EVENT, {
        detail: { agentId, waiting: pendingQuestions.has(agentId) },
      }),
    )
  } catch {
    /* window unavailable */
  }
}

export function peekAvatarQuestion(agentId: string | null | undefined): boolean {
  return Boolean(agentId) && (pendingQuestions.get(agentId || '')?.size ?? 0) > 0
}

export function isAvatarAwaitingUser(agentId: string | null | undefined): boolean {
  if (!agentId) return false
  return peekApprovalWait(agentId) || peekAvatarQuestion(agentId)
}

export function useAvatarAwaitingUser(agentId?: string | null): boolean {
  const [waiting, setWaiting] = useState(() => isAvatarAwaitingUser(agentId))
  useEffect(() => {
    const sync = () => setWaiting(isAvatarAwaitingUser(agentId))
    sync()
    window.addEventListener(AGENT_ATTENTION_EVENT, sync)
    window.addEventListener(AVATAR_QUESTION_EVENT, sync)
    return () => {
      window.removeEventListener(AGENT_ATTENTION_EVENT, sync)
      window.removeEventListener(AVATAR_QUESTION_EVENT, sync)
    }
  }, [agentId])
  return waiting
}

export function AvatarQuestionBeacon({
  agentIds,
  questionId,
  pending,
}: {
  agentIds: Array<string | null | undefined>
  questionId: string
  pending: boolean
}) {
  const ids = agentIds.filter((id): id is string => Boolean(id))
  const key = ids.join('\0')
  useEffect(() => {
    if (!questionId || ids.length === 0) return undefined
    for (const agentId of ids) noteAvatarQuestion(agentId, questionId, pending)
    return () => {
      for (const agentId of ids) noteAvatarQuestion(agentId, questionId, false)
    }
    // `key` is the joined id list; the array identity changes every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, questionId, pending])
  return null
}
