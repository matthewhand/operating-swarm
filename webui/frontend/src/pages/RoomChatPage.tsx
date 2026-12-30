/** Signed-in owner's shared room conversation, separate from legacy single-agent chat. */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { Link, useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen, Plus, Settings2, Send, UserRoundMinus } from 'lucide-react'
import AgentAvatar from '../components/AgentAvatar'
import { AGENTS_SIDEBAR_ID, useRailChrome } from '../components/RailChrome'
import { RoleWiringSearchPicker } from '../components/RoleWiringSearchPicker'
import { editedAgentLabel } from '../lib/agentEdits'
import { newReceiptUuid } from '../lib/nativeSendId'
import { readRoomTurnIntents, removeRoomTurnIntent, writeRoomTurnIntent, type RoomTurnScope, type RoomTurnIntent } from '../lib/roomTurnIntent'
import { ApiError } from '../lib/api/client'
import { fetchAgents } from '../lib/agent-api'
import { addRoomMember, getRoom, getRoomJob, getRoomJobs, getRoomMemberCandidates, getRoomTurns, removeRoomMember, renameRoom, ROOM_DETAIL_KEY, ROOM_TURNS_KEY, ROOMS_QUERY_KEY, sendRoomTurn, type RoomJob } from '../lib/rooms'
import {
  clearAgentDraft,
  moveDraftIfEmpty,
  removeSubmittedDraft,
  usePerAgentDraft,
} from '../features/chat/usePerAgentDraft'

function errorText(cause: unknown) {
  return cause instanceof Error ? cause.message : 'Request failed. Try again.'
}

function roomImeOwnsKey(event: KeyboardEvent<HTMLTextAreaElement>, composing: boolean): boolean {
  const native = event.nativeEvent
  return composing || native.isComposing || native.keyCode === 229 || event.keyCode === 229
}

const ACTIVE = ['queued', 'running']
const TERMINAL = ['completed', 'failed', 'cancelled', 'interrupted']

function matchesReceipt(job: RoomJob, conversationId: string, intent: RoomTurnIntent) {
  return Boolean(job.id) && job.request_id === intent.requestId && job.conversation_id === conversationId
    && job.agent_id === intent.agentId
}

export default function RoomChatPage() {
  const { roomId = '' } = useParams<{ roomId: string }>()
  return <RoomConversation key={roomId} roomId={roomId} />
}

function RoomConversation({ roomId }: { roomId: string }) {
  const { narrow, railOpen, railSide, openRail, closeRail } = useRailChrome()
  const openerRef = useRef<HTMLButtonElement>(null)
  // Set only by this header control, so a swipe or another surface opening
  // the same rail does not pull focus out of the composer.
  const openedFromHere = useRef(false)
  const client = useQueryClient()
  const namesQuery = useQuery({
    queryKey: ['room-member-names'],
    queryFn: async () => {
      try {
        return await fetchAgents()
      } catch {
        return {
          status: 'error',
          data: { agents: {}, router: '', handoff_rules: [] },
        }
      }
    },
    retry: false,
    staleTime: 60_000,
  })
  const roomQuery = useQuery({ queryKey: ROOM_DETAIL_KEY(roomId), queryFn: () => getRoom(roomId), enabled: Boolean(roomId), retry: false })
  const turnsQuery = useQuery({ queryKey: ROOM_TURNS_KEY(roomId), queryFn: () => getRoomTurns(roomId), enabled: Boolean(roomQuery.data), retry: false })
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [name, setName] = useState('')
  const [memberPickerOpen, setMemberPickerOpen] = useState(false)
  const [newAgent, setNewAgent] = useState('')
  const [selectedAgent, setSelectedAgent] = useState('')
  const [pendingId, setPendingId] = useState('')
  const [saving, setSaving] = useState(false)
  const [sending, setSending] = useState(false)
  const sendingRef = useRef(false)
  const scopeRef = useRef<RoomTurnScope | null>(null)
  const intentsRef = useRef<RoomTurnIntent[]>([])
  const [storageReady, setStorageReady] = useState(false)
  const [unresolved, setUnresolved] = useState<RoomTurnIntent | null>(null)
  const [receiptNotice, setReceiptNotice] = useState('')
  const [error, setError] = useState('')
  const jobQuery = useQuery({
    queryKey: ['room-job', pendingId],
    queryFn: () => getRoomJob(pendingId),
    enabled: Boolean(pendingId),
    retry: false,
    refetchInterval: (query) => {
      // A refused or failed poll must not retry every two seconds forever.
      // Keep the receipt visible and let the operator retry explicitly.
      if (query.state.status === 'error') return false
      const status = query.state.data?.status
      return !status || status === 'queued' || status === 'running' ? 2000 : false
    },
  })
  const unknownJobStatus = Boolean(pendingId && jobQuery.data?.status &&
    ![...ACTIVE, ...TERMINAL].includes(jobQuery.data.status))
  const room = roomQuery.data
  const members = room?.members.filter((m) => m.kind === 'agent' && m.is_active && m.agent_id) ?? []
  const memberName = (id: string | null | undefined): string => {
    const key = (id || '').trim()
    if (!key) return 'room'
    const agents = namesQuery.data?.data?.agents
    if (!agents) return key
    const direct = agents[key]
    if (direct?.name?.trim()) return direct.name.trim()
    for (const agent of Object.values(agents)) {
      if (agent.agent_id === key && agent.name?.trim()) return agent.name.trim()
    }
    return key
  }
  const candidatesQuery = useQuery({
    queryKey: ['room-member-candidates', roomId],
    queryFn: () => getRoomMemberCandidates(roomId),
    enabled: Boolean(room && settingsOpen),
    retry: false,
  })
  const candidates = (candidatesQuery.data?.agents ?? [])
    .filter(agent => !members.some(member => member.agent_id === agent.id))
    .map(agent => ({ id: agent.id, label: editedAgentLabel(agent) }))
  const candidate = candidates.find(agent => agent.id === newAgent)
  const conversationId = room?.conversation_id ?? ''
  const owner = room?.receipt_owner ?? ''
  const turnScope = useMemo(() => owner ? { owner, roomId } : null, [owner, roomId])
  useEffect(() => {
    setStorageReady(false)
    setUnresolved(null)
    intentsRef.current = []
    if (!turnScope) return
    try {
      intentsRef.current = readRoomTurnIntents(turnScope)
      setUnresolved(intentsRef.current[0] ?? null)
      scopeRef.current = turnScope
      setStorageReady(true)
    } catch {
      setError('Send recovery storage is unavailable in this tab.')
    }
    return () => { scopeRef.current = null }
  }, [turnScope])
  const receiptsQuery = useQuery({
    queryKey: ['room-receipts', owner, roomId, conversationId],
    queryFn: () => getRoomJobs(conversationId, undefined, owner),
    enabled: Boolean(conversationId && owner),
    retry: false,
  })
  const actualSelectedAgent = members.some((m) => m.agent_id === selectedAgent)
    ? selectedAgent : (members.find((m) => m.agent_id === room?.anchor_agent_id)?.agent_id ?? members[0]?.agent_id ?? '')
  const roomDraftScope = `room:${roomId}`
  // One textarea. Until the roster resolves there is no member id, so the
  // unaddressed text lives under a placeholder and moves once a member exists.
  // Room boxes must not claim a legacy single-agent chat draft.
  const draftAgent = actualSelectedAgent || 'room'
  const [message, setMessage] = usePerAgentDraft(draftAgent, roomDraftScope, { adoptLegacy: false })
  const draftAgentRef = useRef(draftAgent)
  const roomComposingRef = useRef(false)
  useEffect(() => {
    const previous = draftAgentRef.current
    draftAgentRef.current = draftAgent
    if (previous !== 'room' || draftAgent === 'room') return
    moveDraftIfEmpty(previous, draftAgent, roomDraftScope)
  }, [draftAgent, roomDraftScope])

  useEffect(() => {
    setName(room?.title ?? '')
  }, [room])
  // The sidebar is a sibling ahead of this page in tab order, and on a narrow
  // overlay the header control sits under the backdrop once the drawer is open.
  // After this button opens it, land on the drawer's own close control. When
  // that session ends, come back here only if focus is still in the drawer or
  // the browser already dropped it (the drawer becomes inert as it closes).
  useEffect(() => {
    if (!narrow) return
    const sidebar = document.getElementById(AGENTS_SIDEBAR_ID)
    if (railOpen) {
      if (!openedFromHere.current) return
      sidebar?.querySelector<HTMLElement>('button[aria-label="Close agents sidebar"]')?.focus()
      return
    }
    if (!openedFromHere.current) return
    openedFromHere.current = false
    const active = document.activeElement
    const leftInDrawer = active == null || active === document.body
      || (sidebar != null && sidebar.contains(active))
    if (leftInDrawer) openerRef.current?.focus()
  }, [narrow, railOpen])
  useEffect(() => {
    const status = jobQuery.data?.status
    if (!pendingId || !status || !TERMINAL.includes(status)) return
    void client.invalidateQueries({ queryKey: ROOM_TURNS_KEY(roomId) })
    setPendingId('')
    if (status !== 'completed') setError(jobQuery.data?.error || `Room task ${status}.`)
  }, [jobQuery.data?.status, jobQuery.data?.error, pendingId, roomId, client])

  const clearIntent = useCallback((scope: RoomTurnScope, intent: RoomTurnIntent) => {
    removeRoomTurnIntent(scope, intent)
    intentsRef.current = intentsRef.current.filter(item => item.requestId !== intent.requestId)
    setUnresolved(intentsRef.current[0] ?? null)
  }, [])

  const acceptReceipt = useCallback((scope: RoomTurnScope, job: RoomJob, intent: RoomTurnIntent) => {
    if (scopeRef.current !== scope) return
    const current = intentsRef.current.find(item => item.requestId === intent.requestId)
    if (!current || !matchesReceipt(job, conversationId, current)) return
    clearIntent(scope, current)
    if (!current.revised) removeSubmittedDraft(current.agentId, current.draft, roomDraftScope)
    setReceiptNotice('')
    setError('')
    setPendingId(job.id)
    void client.invalidateQueries({ queryKey: ROOM_TURNS_KEY(roomId) })
  }, [clearIntent, client, conversationId, roomId, roomDraftScope])

  useEffect(() => {
    if (!turnScope || sending || !receiptsQuery.data) return
    const jobs = receiptsQuery.data.jobs
    try {
      for (const intent of intentsRef.current) {
        const accepted = jobs.find(job => matchesReceipt(job, conversationId, intent))
        if (accepted) acceptReceipt(turnScope, accepted, intent)
      }
    } catch (cause) {
      setError(errorText(cause))
    }
    const active = jobs.find(job => job.conversation_id === conversationId && ACTIVE.includes(job.status))
    if (active) setPendingId(current => current || active.id)
  }, [acceptReceipt, conversationId, receiptsQuery.data, sending, turnScope])

  function recordDraftEdit() {
    const scope = scopeRef.current
    if (!scope) return
    // An edit followed by restoring the same text is still a new draft.
    for (const item of intentsRef.current) {
      if (item.agentId !== draftAgent || item.revised) continue
      try {
        writeRoomTurnIntent(scope, { ...item, revised: true })
        item.revised = true
      } catch {
        setError('The draft revision could not be saved safely.')
        return false
      }
    }
    return true
  }

  async function mutate(action: () => Promise<unknown>) {
    if (saving) return
    setSaving(true)
    setError('')
    try {
      await action()
      await Promise.all([
        client.invalidateQueries({ queryKey: ROOM_DETAIL_KEY(roomId) }),
        client.invalidateQueries({ queryKey: ROOMS_QUERY_KEY }),
      ])
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setSaving(false)
    }
  }

  async function lookupReceipt(scope: RoomTurnScope, intent: RoomTurnIntent) {
    const found = await getRoomJobs(conversationId, intent.requestId, scope.owner)
    return found.jobs.find(job => matchesReceipt(job, conversationId, intent))
  }

  async function resolveSend(action: 'send' | 'check' | 'retry') {
    const scope = scopeRef.current
    if (!scope || !storageReady || !conversationId || sendingRef.current) return
    let intent = intentsRef.current[0]
    if (action === 'send' ? intent || pendingId || !actualSelectedAgent || !message.trim() : !intent) return
    if (action === 'retry' && pendingId) return
    sendingRef.current = true
    setSending(true)
    setError('')
    setReceiptNotice('')
    try {
      if (action === 'send') {
        intent = { agentId: actualSelectedAgent, draft: message, requestId: newReceiptUuid() }
        writeRoomTurnIntent(scope, intent)
        intentsRef.current = [intent]
        setUnresolved(intent)
      } else {
        const stored = await lookupReceipt(scope, intent).catch(cause => {
          if (action === 'check') throw cause
          return undefined
        })
        if (stored) {
          acceptReceipt(scope, stored, intent)
          return
        }
        if (action === 'check') {
          setReceiptNotice('No receipt found yet. The original send is still saved.')
          return
        }
      }
      if (scopeRef.current !== scope) return
      let job: RoomJob | undefined
      try {
        job = await sendRoomTurn(roomId, intent.agentId, intent.draft.trim(), intent.requestId, scope.owner)
      } catch (cause) {
        const found = await lookupReceipt(scope, intent).catch(() => undefined)
        if (!found) {
          // An authoritative first-attempt refusal did not commit this UUID.
          // A later refusal cannot erase an earlier ambiguous submission.
          if (scopeRef.current === scope && action === 'send' && cause instanceof ApiError
            && [400, 401, 403, 404, 409, 422, 429].includes(cause.status)) clearIntent(scope, intent)
          throw cause
        }
        job = found
      }
      if (!matchesReceipt(job, conversationId, intent)) throw new Error('The room receipt did not match this message.')
      acceptReceipt(scope, job, intent)
    } catch (cause) {
      if (scopeRef.current === scope) setError(errorText(cause))
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }

  function submitTurn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void resolveSend('send')
  }

  const RailIcon = railSide === 'right'
    ? (railOpen ? PanelRightClose : PanelRightOpen)
    : (railOpen ? PanelLeftClose : PanelLeftOpen)
  const railToggle = narrow ? (
    <button
      ref={openerRef}
      type="button"
      className="btn btn-ghost min-h-11 min-w-11 shrink-0"
      data-rail-side={railSide}
      aria-label={railOpen ? 'Close agents sidebar' : 'Open agents sidebar'}
      aria-controls={AGENTS_SIDEBAR_ID}
      aria-expanded={railOpen}
      onClick={() => {
        if (railOpen) {
          closeRail()
          return
        }
        openedFromHere.current = true
        openRail()
      }}
    >
      <RailIcon
        aria-hidden="true"
        data-testid={railSide === 'right' ? 'room-rail-icon-right' : 'room-rail-icon-left'}
        size={20}
      />
    </button>
  ) : null

  return (
    <div className="flex h-full min-h-0 flex-col bg-base-100 text-base-content" data-testid="room-chat-page">
      <header className="flex min-h-14 shrink-0 items-center gap-2 border-b border-base-300 px-3 sm:px-5">
        {railSide === 'right' ? null : railToggle}
        <Link className="btn btn-ghost min-h-11 min-w-11" to="/chat" aria-label="Open the default chat"><ArrowLeft aria-hidden="true" size={19} /></Link>
        <span className="relative inline-flex shrink-0" aria-hidden="true"><AgentAvatar agentId={room?.anchor_agent_id || 'room'} size="sm" /><span className="absolute -bottom-1 -right-1 rounded bg-primary px-1 text-xs font-bold text-primary-content">#</span></span>
        <h1 className="min-w-0 flex-1 truncate text-base font-semibold">{room?.title || room?.anchor_agent_id || 'Agent room'}</h1>
        {railSide === 'right' ? railToggle : null}
        <button type="button" onClick={() => setSettingsOpen((open) => !open)} aria-expanded={settingsOpen} aria-controls="room-settings-panel" className="btn btn-ghost min-h-11 min-w-11 gap-2" aria-label="Room settings"><Settings2 size={18} aria-hidden="true" /><span className="hidden sm:inline">Room settings</span></button>
      </header>
      {roomQuery.isPending ? <p role="status" className="p-5">Loading room…</p> : null}
      {roomQuery.isError ? <div role="alert" className="p-5 text-error">Room unavailable or your signed-in account cannot access it. <Link to="/chat" className="underline">Open the default chat</Link>.</div> : null}
      {room && (
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          <div className={`flex min-h-0 min-w-0 flex-1 flex-col ${settingsOpen ? 'max-md:hidden' : ''}`}>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3 sm:p-5" aria-label="Shared room conversation" role="log" aria-live="polite">
              {turnsQuery.isPending ? <p role="status">Loading shared conversation…</p> : null}
              {turnsQuery.isError ? <p role="alert" className="text-error">Cannot read this conversation.</p> : null}
              {turnsQuery.data?.messages.length === 0 ? <p className="text-sm text-base-content/60">One shared conversation for all room members. Select an agent to address.</p> : null}
              {(turnsQuery.data?.messages.length ?? 0) >= 100 ? <p role="status" className="text-xs text-base-content/65">Showing the latest 100 messages. Older messages are not loaded in this view.</p> : null}
              {turnsQuery.data?.messages.map((turn) => <article key={turn.id} className={`max-w-3xl rounded-xl p-3 ${turn.role === 'user' ? 'ml-auto bg-primary/10' : 'bg-base-200'}`}>
                <div className="mb-1 text-xs font-semibold text-base-content/70">{turn.role === 'user' ? `You → ${memberName(turn.target_agent_id)}` : (turn.speaker_agent_id ? memberName(turn.speaker_agent_id) : 'Assistant')}</div>
                <p className="whitespace-pre-wrap break-words text-sm">{turn.content}</p>
              </article>)}
            </div>
            <div className="shrink-0 border-t border-base-300 p-3 sm:p-4">
              {error && !settingsOpen ? <p role="alert" className="mb-2 text-sm text-error">{error}</p> : null}
              {unresolved && (
                <section aria-label="Unresolved room send" className="mb-2 space-y-1 rounded-box border border-base-300 p-2 text-sm">
                  <p role="status">
                    {sending ? 'Checking delivery to' : 'Delivery unconfirmed for'} {memberName(unresolved.agentId)}.
                  </p>
                  {receiptNotice && <p role="status">{receiptNotice}</p>}
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className="btn btn-outline min-h-11" disabled={sending}
                      onClick={() => void resolveSend('check')}>Check receipt</button>
                    <button type="button" className="btn btn-ghost min-h-11" disabled={sending || Boolean(pendingId)}
                      onClick={() => void resolveSend('retry')}>Retry original send</button>
                  </div>
                </section>
              )}
              {pendingId ? <p role="status" className="mb-2 text-sm">Agent task {jobQuery.data?.status || 'queued'}…</p> : null}
              {pendingId && (jobQuery.isError || unknownJobStatus) ? <div role="alert" className="mb-2 flex items-center gap-2 text-sm text-error">{unknownJobStatus ? 'Unrecognized job status.' : 'Status unavailable.'} The job may still be running.<button type="button" className="btn btn-outline min-h-11" onClick={() => void jobQuery.refetch()}>Retry job status</button></div> : null}
              <form onSubmit={(event) => void submitTurn(event)} className="space-y-2">
                <label className="block text-xs font-semibold" htmlFor="room-target-agent">Send to room member</label>
                <select id="room-target-agent" className="select select-bordered min-h-11 w-full sm:max-w-xs" value={actualSelectedAgent} onChange={(event) => setSelectedAgent(event.target.value)} disabled={Boolean(pendingId)}>
                  {members.map((member) => <option key={member.id} value={member.agent_id || ''}>{memberName(member.agent_id)}</option>)}
                </select>
                <div className="flex gap-2">
                  <label className="sr-only" htmlFor="room-message-input">Message to selected room agent</label>
                  <textarea
                    id="room-message-input"
                    className="textarea textarea-bordered min-h-11 min-w-0 flex-1"
                    rows={2}
                    maxLength={12000}
                    placeholder="Message the selected agent…"
                    value={message}
                    onChange={(event) => { if (recordDraftEdit() !== false) setMessage(event.target.value) }}
                    onCompositionStart={() => {
                      roomComposingRef.current = true
                    }}
                    onCompositionEnd={() => {
                      roomComposingRef.current = false
                    }}
                    onKeyDown={(event) => {
                      // Enter confirms an IME candidate. It must not send the
                      // unconfirmed reading or discard the draft. keyCode 229
                      // is the signal some browsers send instead of isComposing.
                      if (roomImeOwnsKey(event, roomComposingRef.current)) return
                      if (event.key === 'Escape') {
                        event.preventDefault()
                        if (recordDraftEdit() === false) return
                        clearAgentDraft(draftAgent, roomDraftScope)
                        setMessage('')
                        return
                      }
                      if (event.key === 'Enter' && !event.shiftKey) {
                        event.preventDefault()
                        if (message.trim() && actualSelectedAgent && !pendingId && !sending) {
                          void submitTurn(event as unknown as FormEvent<HTMLFormElement>)
                        }
                      }
                    }}
                    disabled={sending}
                  />
                  <button type="submit" aria-label="Send room message" className="btn btn-primary min-h-11 self-end" disabled={!storageReady || !message.trim() || !actualSelectedAgent || Boolean(unresolved) || Boolean(pendingId) || sending}>
                    <Send size={18} aria-hidden="true" />
                    <span className="hidden sm:inline">Send</span>
                  </button>
                </div>
              </form>
            </div>
          </div>
          {settingsOpen && (
            <aside id="room-settings-panel" aria-label="Room settings" data-testid="room-settings-panel"
              className="min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto overscroll-contain bg-base-100 p-3 md:w-[min(24rem,48%)] md:flex-none md:border-l md:border-base-300 md:p-4">
              <h2 className="text-lg font-semibold">Room settings</h2>
              {error && <p role="alert" className="text-sm text-error">{error}</p>}
              <form onSubmit={(event) => { event.preventDefault(); void mutate(() => renameRoom(roomId, name.trim())) }}
                className="space-y-2">
                <label className="block text-sm font-medium" htmlFor="room-title-input">Room title</label>
                <div className="flex flex-wrap gap-2">
                  <input id="room-title-input" className="input input-bordered min-h-11 min-w-0 flex-1" maxLength={255}
                    value={name} onChange={(event) => setName(event.target.value)} />
                  <button type="submit" disabled={saving || !name.trim() || name.trim() === room.title}
                    className="btn btn-outline min-h-11">Save room title</button>
                </div>
              </form>
              <div className="space-y-2">
                <h3 className="font-semibold">Agents in this room</h3>
                <ul className="divide-y divide-base-300 rounded-box border border-base-300">
                  {members.map(member => (
                    <li key={member.id} className="flex min-h-11 items-center justify-between gap-2 px-3 py-1">
                      <span className="min-w-0 break-words text-sm">
                        {memberName(member.agent_id)}{member.agent_id === room.anchor_agent_id ? ' · Anchor' : ''}
                      </span>
                      {member.agent_id !== room.anchor_agent_id && (
                        <button type="button" aria-label={`Remove ${memberName(member.agent_id)}`}
                          disabled={saving || sending || Boolean(pendingId) || unresolved?.agentId === member.agent_id} className="btn btn-ghost min-h-11 min-w-11 text-error"
                          onClick={() => void mutate(() => removeRoomMember(roomId, member.id))}>
                          <UserRoundMinus size={18} aria-hidden="true" />
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
              <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => {
                event.preventDefault()
                if (!candidate) return
                void mutate(async () => {
                  await addRoomMember(roomId, candidate.id)
                  setNewAgent('')
                  await client.invalidateQueries({ queryKey: ['room-member-candidates', roomId] })
                })
              }}>
                <button type="button" className="btn btn-outline min-h-11 min-w-0 flex-1"
                  disabled={!candidates.length || saving}
                  onClick={() => setMemberPickerOpen(true)}>
                  {candidate?.label || 'Choose an agent'}
                </button>
                <button type="submit" className="btn btn-primary min-h-11" disabled={saving || !candidate}>
                  <Plus size={18} aria-hidden="true" /> Add agent
                </button>
                {candidatesQuery.isPending && <p className="basis-full text-sm" role="status">Loading agents…</p>}
                {candidatesQuery.isError && <button type="button" className="btn btn-ghost min-h-11 basis-full"
                  onClick={() => void candidatesQuery.refetch()}>Could not load agents. Retry</button>}
                {candidatesQuery.isSuccess && !candidates.length && (
                  <p className="basis-full text-sm">No other eligible agents are available.</p>
                )}
              </form>
              <p className="text-xs text-base-content/70">Removing an agent keeps its messages. The anchor stays in the room.</p>
              <button type="button" className="btn btn-ghost min-h-11" onClick={() => setSettingsOpen(false)}>Done</button>
            </aside>
          )}
          <RoleWiringSearchPicker options={candidates} label="room agents" testId="room-member-picker"
            searchTestId="room-member-search" optionTestIdPrefix="room-member-option"
            isOpen={memberPickerOpen && settingsOpen} onClose={() => setMemberPickerOpen(false)}
            onPick={setNewAgent} />

        </div>
      )}
    </div>
  )
}
