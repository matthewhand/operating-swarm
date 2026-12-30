import { useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { apiGet, apiPost, ensureCsrfCookie } from '../../lib/api'
import type { DecisionStatus } from '../../lib/decisionQuestion'
import { onSpaFrame } from '../../lib/spaSocket'
import { useDraftPrincipal } from './usePerAgentDraft'

export type DecisionReference = { message: string; version: string }
const path = '/chat/decision-attention/'
const session = { credential: 'session' as const, cache: 'no-store' as const }

export function useDecisionAttention(agent?: string, conversation?: string) {
  const principal = useDraftPrincipal()
  const client = useQueryClient()
  const root = ['decision-attention', principal]
  const key = [...root, agent ?? '', conversation ?? '']
  const scoped = Boolean(agent && conversation)
  const params = '?' + new URLSearchParams({ principal, ...(scoped ? { agent: agent!, conversation: conversation! } : {}) })
  const query = useQuery({
    queryKey: key,
    queryFn: () => apiGet<{ agent_ids?: string[]; questions?: Record<string, DecisionStatus> }>(path + params, session),
    enabled: Boolean(principal) && (agent === undefined || scoped),
    refetchInterval: 8000,
  })
  useEffect(() => {
    if (!principal) return
    const listen = onSpaFrame(event => {
      if (event.kind === 'decision_attention_changed') {
        void client.invalidateQueries({ queryKey: ['decision-attention', principal] })
      }
    })
    return () => listen.release()
  }, [client, principal])

  async function dismiss(question: DecisionReference) {
    if (!scoped || !principal) return false
    try {
      await ensureCsrfCookie()
      await apiPost(path, { principal, agent, conversation, question }, session)
      await client.invalidateQueries({ queryKey: root })
      return true
    } catch {
      void client.invalidateQueries({ queryKey: root })
      return false
    }
  }

  return { ...query.data, dismiss, refresh: () => client.invalidateQueries({ queryKey: root }) }
}
