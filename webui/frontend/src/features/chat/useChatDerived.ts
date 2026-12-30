/** Derive chat metrics, the current model and the composer placeholder. */
import { useMemo, useState } from 'react'
import type { LlmProfileHealth } from '../../lib/api/types'
import { nextDrainableQueuedSend, type QueuedSendRow } from '../../lib/chatQueue'
import { estimateTokensInContext } from '../../lib/chatMeter'
import { resolveContextMaxFromProfiles } from '../../lib/chatMeter'
import { shouldShowDefaultLlmTip } from '../../lib/defaultLlmTip'
import { workingLabel } from '../../lib/chatBubble'
import { composerEmptyPlaceholder } from '../../lib/composerPlaceholder'
import { modelForCompanyRoute } from '../../lib/companyRoute'
import type { ChatMessage } from './chatMessages'

export interface UseChatDerivedOptions {
  searchParams: URLSearchParams
  isCliAgent: boolean
  currentCli: string
  currentCliModel: string
  persistedDropdown: Partial<Record<'remote' | 'cli' | 'api' | 'blueprint' | 'model' | 'effort', string>>
  /** #1317: auto-applied Company model. Empty / policy-off leaves the pick alone. */
  companyRoute?: { applied?: boolean; model?: string } | null
  llmProfilesQuery: {
    data?: {
      // `namespace` / `source` are the payload's own namespace marker. They
      // are what separates an API profile from the connected CLIs and remotes
      // the same endpoint returns, so the picker can keep them apart.
      profiles?: {
        id: string
        name?: string
        model_type?: string
        owned_by?: string
        namespace?: string
        source?: string
        /** #1831 last-check verdict; absent on the extra per-model rows. */
        health?: LlmProfileHealth
        /** #1817 stored-connection enable switch. */
        enabled?: boolean
        /** #1817 machine-readable reason a stored connection is withheld. */
        unavailable_reason?: string
      }[]
      default_llm_profile?: string
      default_llm_ready?: boolean
    } | undefined
  }
  llmDefaultProfile: string | undefined
  input?: string
  queuedRows: QueuedSendRow[]
  queuedHoldIds: string[]
  isApiAgent: boolean
  defaultLlmTipDismissed: boolean
  messages: ChatMessage[]
  replyTarget: unknown
  selectedAgentName: string
  status: string
  authRejected: boolean
  contextMaxRef: { current: number | null }
}

import { apiManualChoice } from '../../lib/chatModelChoices'

export function useChatDerived(opts: UseChatDerivedOptions) {
  const {
    searchParams,
    isCliAgent,
    currentCliModel,
    persistedDropdown,
    companyRoute,
    llmProfilesQuery,
    llmDefaultProfile,
    queuedRows,
    queuedHoldIds,
    isApiAgent,
    defaultLlmTipDismissed,
    messages,
    replyTarget,
    selectedAgentName,
    status,
    authRejected,
    contextMaxRef,
  } = opts

  // #108: API seats route through LLM profiles — their memory lives in the
  // `api` slot (`applyApiRoutingChange`). Reading the CLI `model` slot here
  // would surface a stale CLI model id on an API seat: an id the API picker
  // cannot offer. API seats therefore never consult the `model` slot.
  const persistedRoutingModel = isApiAgent
    ? persistedDropdown.api || ''
    : isCliAgent
      ? currentCliModel
      : persistedDropdown.model || persistedDropdown.api || ''
  const explicitModelId = isApiAgent ? apiManualChoice(searchParams, persistedDropdown.api) : (
    (searchParams.get('model') ?? '').trim() || persistedRoutingModel
  ).trim()
  // #1317: API seats show the Company route in the composer pill when the
  // operator has not picked a model. The blueprint / seat is not an input.
  const selectedModelId = (
    isApiAgent ? modelForCompanyRoute(explicitModelId, companyRoute) : explicitModelId
  ).trim()
  const contextMax = resolveContextMaxFromProfiles(
    llmProfilesQuery.data?.profiles,
    selectedModelId || llmDefaultProfile,
  )
  // #207: API seats on the default profile get a setup tip when the default
  // LLM is not usable. Explicit model/profile overrides (pinned seats) and
  // CLI/remote/team seats are exempt by design.
  // #561/#1072: with a queued send waiting, show the 'Send ↵' shortcut hint
  // so the user knows Enter will drain or send.
  const sendNowHint =
    nextDrainableQueuedSend(queuedRows, queuedHoldIds) !== null
  const showDefaultLlmTip = shouldShowDefaultLlmTip({
    isApiAgent,
    hasExplicitModelOverride: Boolean(selectedModelId),
    defaultLlmReady: llmProfilesQuery.data?.default_llm_ready,
    dismissed: defaultLlmTipDismissed,
  })
  contextMaxRef.current = contextMax
  const [tokenDiagOpen, setTokenDiagOpen] = useState(false)

  const userTexts = useMemo(
    () => messages.filter((m) => m.role === 'user').map((m) => m.text),
    [messages],
  )
  const assistantTexts = useMemo(
    () => messages.filter((m) => m.role === 'assistant').map((m) => m.text),
    [messages],
  )
  const inputTokens = useMemo(() => estimateTokensInContext(userTexts), [userTexts])
  const outputTokens = useMemo(() => estimateTokensInContext(assistantTexts), [assistantTexts])
  const toolCallsCount = useMemo(
    () => messages.reduce((sum, m) => sum + (m.tools?.length ?? 0), 0),
    [messages],
  )
  const userMessageCount = useMemo(
    () => messages.filter((m) => m.role === 'user').length,
    [messages],
  )
  const assistantMessageCount = useMemo(
    () => messages.filter((m) => m.role === 'assistant').length,
    [messages],
  )
  const composerPlaceholder = composerEmptyPlaceholder(selectedAgentName, {
    reply: Boolean(replyTarget),
  })
  const workingTip = workingLabel(selectedAgentName)

  const statusLabel = useMemo(() => {
    if (status === 'open') return ''
    if (status === 'connecting') return 'Connecting…'
    if (authRejected) return 'Unavailable — sign in required'
    if (status === 'failed') return 'Unavailable — websocket unreachable'
    return 'Disconnected'
  }, [authRejected, status])

  // #856 slice F: one props object for the extracted message list —
  // tsc names every closure identifier the render body touches.

  return {
    selectedModelId, contextMax, sendNowHint, showDefaultLlmTip, tokenDiagOpen, setTokenDiagOpen,
    inputTokens, outputTokens, toolCallsCount, userMessageCount, assistantMessageCount,
    composerPlaceholder, workingTip, statusLabel,
  }
}
