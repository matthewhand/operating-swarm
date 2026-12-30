/**
 * #856 — routing/dropdown change plumbing as its own hook.
 *
 * ``recordDropdownChange`` appends the status-line thread entry and persists
 * it; ``reconfigureProviderForSeat`` performs the #899/#900 cross-kind hop
 * with conversation-context carry; ``applyCliRoutingChange`` /
 * ``applyApiRoutingChange`` land provider/model picks into the ``?cli=`` /
 * ``?model=`` channels + per-agent dropdown memory. Moved verbatim.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react'
import {
  formatDropdownStatus,
  shouldRecordDropdownChange,
  type DropdownKind,
} from '../../lib/chatStatus'
import type { ChatMessage } from './chatMessages'
import { appendAgentMessage } from '../../lib/agentChat'
import {
  hopCliSession,
  reconfigureHopForSeat,
  reconfigureHopIsIdentity,
  railCliAgentId,
} from '../../lib/cliSessionHop'
import { isAgyProjectSeatId } from '../../lib/cliAgentContext'
import { providerReconfigureNotice } from '../../lib/seatRouting'
import { persistAgentDropdownChoice } from '../../lib/userPrefs'
import type { RoutingPathChange } from '../../components/NavbarRoutingPicker'
import { DEFAULT_AGENT_ID } from '../../lib/agentChat'

function warnStatusPersistFailure(err: unknown): void {
  // The pane unmounting is a cancellation this hook asked for, not a persistence
  // failure; warning on it would put an error in the console on every route exit.
  if (err instanceof Error && err.name === 'AbortError') return
  const reason = err instanceof Error ? err.message : String(err)
  console.warn('Could not persist status line', reason)
}

export interface UseChatRoutingOptions {
  threadKey: string
  setThreads: (update: (prev: Record<string, ChatMessage[]>) => Record<string, ChatMessage[]>) => void
  teamFromUrl: string
  remoteFromUrl: string
  selectedBlueprint: string
  conversationIdRef: MutableRefObject<string | null>
  isRemoteAgent: boolean
  isRemoteBackedTeam: boolean
  isCliAgent: boolean
  activeChatAgentId: string
  currentCli: string
  cliFromUrl?: string
  providerSwitchId?: string
  activeRemoteId: string
  dropdownAgentId: string
  setSearchParams: (update: (prev: URLSearchParams) => URLSearchParams, opts?: { replace?: boolean }) => void
  addToast: (toast: { type: 'warning' | 'error'; title: string; message: string }) => void
}

export function useChatRouting({
  threadKey,
  setThreads,
  teamFromUrl,
  remoteFromUrl,
  selectedBlueprint,
  conversationIdRef,
  isRemoteAgent,
  isRemoteBackedTeam,
  isCliAgent,
  activeChatAgentId,
  currentCli,
  cliFromUrl,
  providerSwitchId,
  activeRemoteId,
  dropdownAgentId,
  setSearchParams,
  addToast,
}: UseChatRoutingOptions) {
  const warnedRef = useRef('')
  const projectSeat = !teamFromUrl && !remoteFromUrl && isAgyProjectSeatId(activeChatAgentId)
  const visibleConversationId = conversationIdRef.current
  const projectHopKey = JSON.stringify([activeChatAgentId, visibleConversationId])
  const projectHopScope = useRef<object>({})
  const pendingProjectHops = useRef(new Map<string, string | null>())
  const [, refreshProjectHops] = useState(0)
  const projectCliHopPending = pendingProjectHops.current.has(projectHopKey)
  const isProjectCliHopPending = useCallback(
    () => projectCliHopPending || pendingProjectHops.current.has(projectHopKey),
    [projectCliHopPending, projectHopKey],
  )
  useLayoutEffect(() => {
    return () => {
      projectHopScope.current = {}
      // A confirmed route can be interrupted by navigation before it commits.
      // In-flight requests stay locked until their settlement handler runs.
      if (pendingProjectHops.current.get(projectHopKey)) {
        pendingProjectHops.current.delete(projectHopKey)
      }
    }
  }, [activeChatAgentId, projectHopKey, threadKey, visibleConversationId])
  useLayoutEffect(() => {
    if (!cliFromUrl || pendingProjectHops.current.get(projectHopKey) !== cliFromUrl) return
    pendingProjectHops.current.delete(projectHopKey)
    refreshProjectHops((version) => version + 1)
  }, [cliFromUrl, projectHopKey])
  // A status line this pane records is persisted by a fire-and-forget write. If
  // the pane goes away first, that write has no reader left and its late
  // document would land on state the next conversation owns — so the pane's
  // lifetime is the signal, aborted on cleanup and never by this module.
  const statusWriteRef = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    statusWriteRef.current = controller
    return () => {
      statusWriteRef.current = null
      controller.abort()
    }
  }, [])
  const statusWriteSignal = useCallback((): AbortSignal | undefined => {
    return statusWriteRef.current?.signal
  }, [])
  const warnBeforeEngineSwitch = useCallback(
    (message: string) => {
      const text = message.trim()
      if (!text) return
      // The picker and the routing change announce the same sentence in one
      // click. Ignore that twin, then forget it so the next switch can warn.
      if (warnedRef.current === text) {
        warnedRef.current = ''
        return
      }
      warnedRef.current = text
      addToast({ type: 'warning', title: 'Engine switch', message: text })
      queueMicrotask(() => {
        if (warnedRef.current === text) warnedRef.current = ''
      })
    },
    [addToast],
  )
  const recordDropdownChange = useCallback(
    (kind: DropdownKind, fromLabel: string, toLabel: string) => {
      if (!shouldRecordDropdownChange(fromLabel, toLabel)) return
      const statusText = formatDropdownStatus(kind, fromLabel, toLabel)
      const statusMsg: ChatMessage = {
        key: `status-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        role: 'status',
        text: statusText,
        streaming: false,
        ts: new Date().toISOString(),
      }
      setThreads((prev) => ({
        ...prev,
        [threadKey]: [...(prev[threadKey] ?? []), statusMsg],
      }))
      const agent = teamFromUrl
        ? `team-${teamFromUrl}`
        : remoteFromUrl
          ? `remote-${remoteFromUrl}`
          : selectedBlueprint || DEFAULT_AGENT_ID
      void appendAgentMessage(
        agent,
        { role: 'status', content: statusText },
        conversationIdRef.current || undefined,
        { signal: statusWriteSignal() },
      ).catch(warnStatusPersistFailure)
    },
    [threadKey, teamFromUrl, remoteFromUrl, selectedBlueprint, statusWriteSignal],
  )

// #899/#900: a cross-kind provider pick reconfigures the CURRENT seat's
// backend and carries the conversation context with it — a real hop, not a
// seat jump and not a mere notice. The pending seed is stored under the
// destination backend record on the same conversation id; the first turn on
// the new backend injects it (CLI: prompt seed; api: system turn; remote:
// merged into the user prompt).
  const reconfigureProviderForSeat = useCallback(
    (profile: string, detail?: { capabilityWarning?: string }) => {
      if (detail?.capabilityWarning) warnBeforeEngineSwitch(detail.capabilityWarning)
      const kind: 'api' | 'cli' | 'remote' | 'team' =
        isRemoteAgent || isRemoteBackedTeam ? 'remote' : isCliAgent ? 'cli' : 'api'
      const spec = reconfigureHopForSeat({
        seatKind: kind,
        seatId: activeChatAgentId,
        conversationId: conversationIdRef.current || '',
        profile,
        currentCli,
        currentRemoteId: activeRemoteId,
      })
      const appendStatus = (text: string) => {
        const statusMsg: ChatMessage = {
          key: `provider-reconfigure-${Date.now()}`,
          role: 'status',
          text,
          streaming: false,
          ts: new Date().toISOString(),
        }
        setThreads((prev) => ({
          ...prev,
          [threadKey]: [...(prev[threadKey] ?? []), statusMsg],
        }))
      }
      // A CLI profile pick stays on the current adapter, so from and to match.
      // The hop endpoint rejects that pair. Show the notice — do not POST a 400
      // and do not clear the CLI session.
      if (reconfigureHopIsIdentity(spec)) {
        appendStatus(providerReconfigureNotice(profile, kind))
        return
      }
      void hopCliSession({
        agentId: spec.agentId,
        fromCli: spec.fromCli,
        toCli: spec.toCli,
        conversationId: spec.conversationId,
        toKind: spec.toKind,
        toAgent: spec.toAgent,
        toLabel: spec.toLabel,
        fromLabel: spec.fromLabel,
      })
        .then((hop) => {
          appendStatus(hop?.status?.trim() || providerReconfigureNotice(profile, kind))
          const lost = hop?.capability_warning?.trim()
          const already = detail?.capabilityWarning?.trim()
          if (lost && lost !== already) warnBeforeEngineSwitch(lost)
        })
        .catch(() => {
          // Hop failed — keep the honest notice rather than silently dropping
          // the pick or blocking the seat.
          appendStatus(providerReconfigureNotice(profile, kind))
        })
    },
    [isRemoteAgent, isRemoteBackedTeam, isCliAgent, threadKey, activeChatAgentId, currentCli, activeRemoteId, warnBeforeEngineSwitch],
  )
  const applyCliRoutingChange = useCallback(
    (next: RoutingPathChange, preferences = false) => {
      const sameConversation = projectSeat || preferences
      const scope = projectHopScope.current
      // A single in-flight hop owns this project's engine choice. Navigating
      // away invalidates its completion, even if the operator comes back.
      if (projectCliHopPending || pendingProjectHops.current.has(projectHopKey)) return

      if (next.changed === 'agent') {
        if (next.capabilityWarning) warnBeforeEngineSwitch(next.capabilityWarning)
        const commitChoice = (projectConversationId?: string, eventId?: string, approvedModel?: string | null) => {
          // Clear the previous CLI's model when the destination has no pick.
          if (!preferences) {
            persistAgentDropdownChoice(dropdownAgentId, {
              cli: next.agent,
              model: next.model || '',
              effort: next.effort || '',
            })
          }
          setSearchParams(
            (prevParams) => {
              const nextParams = new URLSearchParams(prevParams)
              nextParams.set('cli', next.agent)
              if (eventId) nextParams.set('cli_switch', eventId)
              if (projectConversationId) nextParams.set('session', projectConversationId)
              if (preferences && selectedBlueprint === 'cli_agent' && !nextParams.has('cli_origin')) {
                nextParams.set('cli_origin', next.previous.agent)
              }
              const model = eventId ? approvedModel : next.model
              if (model) nextParams.set('model', model)
              else nextParams.delete('model')
              return nextParams
            },
            { replace: true },
          )
        }
        const fromCli = (next.previous.agent || '').trim()
        const toCli = (next.agent || '').trim()
        if (!sameConversation) commitChoice()
        if (fromCli && toCli && fromCli !== toCli) {
          const conversationId = conversationIdRef.current || undefined
          let committingProjectRoute = false
          if (sameConversation) {
            if (!conversationId) {
              addToast({ type: 'error', title: 'Could not hop CLI session', message: 'Open a project conversation first.' })
              return
            }
            pendingProjectHops.current.set(projectHopKey, null)
            refreshProjectHops((version) => version + 1)
          }
          const isCurrentProject = () =>
            projectHopScope.current === scope && conversationIdRef.current === conversationId
          const hopsCliSeat = !sameConversation && (isCliAgent || selectedBlueprint === 'cli_agent')
          const destSeatId = projectSeat
            ? (preferences ? (selectedBlueprint || activeChatAgentId) : activeChatAgentId)
            : hopsCliSeat
              ? railCliAgentId(toCli)
              : selectedBlueprint || DEFAULT_AGENT_ID
          const agent = teamFromUrl
            ? `team-${teamFromUrl}`
            : remoteFromUrl
              ? `remote-${remoteFromUrl}`
              : destSeatId
          const targetKey =
            !sameConversation && (hopsCliSeat || threadKey.endsWith('_agent')) ? railCliAgentId(toCli) : threadKey
          const sourceSeat = selectedBlueprint || DEFAULT_AGENT_ID
          void hopCliSession({
            agentId: agent,
            fromCli,
            toCli,
            conversationId,
            kind: 'cli',
            ...(preferences ? { preference: { model: next.model || '', isCurrent: isCurrentProject } } : {}),
            ...(sameConversation
              ? { credential: 'session' as const }
              : hopsCliSeat && agent !== sourceSeat
                ? { fromAgent: sourceSeat }
                : {}),
          })
            .then((hop) => {
              if (sameConversation) {
                if (!isCurrentProject()) return
                pendingProjectHops.current.set(projectHopKey, toCli)
                commitChoice(conversationId, hop.event_id, hop.destination_model)
                committingProjectRoute = true
              }
              const lost = hop?.capability_warning?.trim()
              const already = next.capabilityWarning?.trim()
              if (lost && lost !== already) warnBeforeEngineSwitch(lost)
              if (!hop?.status?.trim()) return
              const statusMsg: ChatMessage = {
                key: `hop-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                role: 'status',
                text: hop.status,
                ...(hop.event_id ? {
                  kind: 'provider_switch' as const,
                  providerSwitch: { id: hop.event_id, from_cli: fromCli, to_cli: toCli, destination_model: hop.destination_model },
                } : {}),
                streaming: false,
                ts: new Date().toISOString(),
              }
              setThreads((prev) => ({
                ...prev,
                [targetKey]: [...(prev[targetKey] ?? []), statusMsg],
              }))
              if (!sameConversation) {
                void appendAgentMessage(
                  agent,
                  { role: 'status', content: hop.status },
                  conversationIdRef.current || undefined,
                  { signal: statusWriteSignal() },
                ).catch(warnStatusPersistFailure)
              }
            })
            .catch((err: unknown) => {
              if ((err instanceof Error && err.name === 'AbortError') || (sameConversation && !isCurrentProject())) return
              const reason = err instanceof Error ? err.message : 'Request failed'
              addToast({
                type: 'error',
                title: 'Could not hop CLI session',
                message: reason,
              })
              const statusText = `Could not hop CLI session: ${reason}`
              const statusMsg: ChatMessage = {
                key: `hop-fail-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                role: 'status',
                text: statusText,
                streaming: false,
                ts: new Date().toISOString(),
              }
              setThreads((prev) => ({
                ...prev,
                [threadKey]: [...(prev[threadKey] ?? []), statusMsg],
              }))
            })
            .finally(() => {
              if (sameConversation && !committingProjectRoute) {
                pendingProjectHops.current.delete(projectHopKey)
                if (statusWriteRef.current) refreshProjectHops((version) => version + 1)
              }
            })
        } else {
          if (sameConversation) commitChoice()
          recordDropdownChange('cli', next.previous.agent, next.agent)
        }
        return
      }
      if (providerSwitchId) {
        addToast({ type: 'warning', title: 'Model pinned to this switch',
          message: 'Use Preferences to review a new provider handoff.' })
        return
      }
      persistAgentDropdownChoice(dropdownAgentId, {
        ...(projectSeat || activeChatAgentId === 'agy_agent' || activeChatAgentId === 'agy' ? { cli: next.agent } : {}),
        model: next.model,
        effort: next.effort || '',
      })
      setSearchParams(
        (prevParams) => {
          const nextParams = new URLSearchParams(prevParams)
          if (next.model) nextParams.set('model', next.model)
          else if (next.agent === 'pi') nextParams.delete('model')
          return nextParams
        },
        { replace: true },
      )
      if (next.changed === 'effort') {
        recordDropdownChange('effort', next.previous.effort || '', next.effort || '')
        return
      }
      recordDropdownChange('model', next.previous.modelBase || next.previous.model, next.modelBase || next.model)
    },
    [activeChatAgentId, addToast, conversationIdRef, dropdownAgentId, isCliAgent, projectCliHopPending, projectHopKey, projectSeat, providerSwitchId, recordDropdownChange, remoteFromUrl, selectedBlueprint, setSearchParams, setThreads, statusWriteSignal, teamFromUrl, threadKey, warnBeforeEngineSwitch],
  )

  // #108: API seats route via LLM profiles. A pick lands in the same
  // ?model= channel the WS send path already reads, plus the per-agent
  // dropdown memory ('api' field) so the choice survives navigation.
  const applyApiRoutingChange = useCallback(
    (next: RoutingPathChange | { profileId: string; previousId: string }) => {
      if ('changed' in next && next.changed !== 'agent') return
      const model = ('profileId' in next ? next.profileId : next.agent).trim()
      persistAgentDropdownChoice(dropdownAgentId, {
        api: model,
        model: '',
        effort: '',
      })
      setSearchParams(
        (prevParams) => {
          const nextParams = new URLSearchParams(prevParams)
          if (model) nextParams.set('model', model)
          else nextParams.delete('model')
          nextParams.delete('custom_model')
          return nextParams
        },
        { replace: true },
      )
      recordDropdownChange('api', 'previousId' in next ? next.previousId : next.previous.agent, model)
    },
    [dropdownAgentId, recordDropdownChange, setSearchParams],
  )
  return {
    recordDropdownChange,
    reconfigureProviderForSeat,
    applyCliRoutingChange,
    applyApiRoutingChange,
    warnBeforeEngineSwitch,
    isProjectCliHopPending,
    projectCliHopPending,
  }
}
