import { SessionInbox, type InboxProps } from '../features/chat/workspace/SessionInbox'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { History } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import type { SessionPickerSession } from './SessionPicker'

const SessionPicker = lazy(() => import('./SessionPicker'))
import {
  createAgentSession,
  loadPickerSessions,
  osSessionListState,
  type OsSessionListState,
} from '../lib/agentSessions'
import { peekConversationIdForAgent } from '../lib/agentChat'
import { apiSessionKey, rememberSession } from '../lib/selectedSessionLabel'
import { sessionHref } from '../lib/scaleOutSessions'

export interface ApiSessionSwitcherProps {
  inbox?: InboxProps
  agentId: string
  agentName?: string
}

/**
 * #580: navbar History button for **API** seats.
 *
 * The rail's context menu has offered "Select session" / "New session" on API
 * seats all along, but the navbar only mounted `CliSessionSwitcher` (CLI) and
 * `RemoteSessionSwitcher` (remote) — the API seat's promise had no header
 * affordance. This is the same chrome backed by the swarm-owned session API
 * the rail already uses (`loadPickerSessions` / `createAgentSession`).
 */
import { getAgentDraft, isDraftsInitialized } from '../features/chat/usePerAgentDraft'
import { listTaskSessions } from '../lib/agentChat'

export default function ApiSessionSwitcher({ agentId, agentName, inbox }: ApiSessionSwitcherProps) {
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const [sessions, setSessions] = useState<readonly SessionPickerSession[] | null>(null)
  const [listState, setListState] = useState<OsSessionListState>(() =>
    osSessionListState({ loading: true }),
  )
  // A seat swap (the URL carries `agent=`) must not leave the previous seat's
  // rows on screen, and a response for the previous seat must not land in the
  // new one. `agentId` is the identity here, so it is the generation key.
  const loadSeq = useRef(0)
  const agentIdRef = useRef(agentId)
  agentIdRef.current = agentId
  const label = (agentName || '').trim() || 'API agent'

  useEffect(() => {
    loadSeq.current += 1
    setSessions(null)
    setListState(osSessionListState({ loading: true }))
    setOpen(false)
  }, [agentId])

  const inline = Boolean(inbox)
  // A same-seat history navigation must also supersede a pending selection.
  const source = inbox?.source
  const currentSource = useRef(source)
  currentSource.current = source
  const loadPicker = useCallback(async () => {
    const requestedAgent = agentId
    if (!requestedAgent) return
    const seq = ++loadSeq.current
    setOpen(!inline)
    setSessions(null)
    setListState(osSessionListState({ loading: true }))
    try {
      const rows = await loadPickerSessions(requestedAgent, {
        strict: true,
        keep: id => !isDraftsInitialized() || id === currentSource.current ||
          id === new URLSearchParams(window.location.search).get('session') ||
          id === peekConversationIdForAgent(requestedAgent) ||
          listTaskSessions(requestedAgent).includes(id) || Boolean(getAgentDraft(requestedAgent, id)),
      })
      if (seq !== loadSeq.current || agentIdRef.current !== requestedAgent) return
      for (const row of rows) rememberSession(apiSessionKey(requestedAgent, row.id), row)
      setSessions(rows)
      setListState(osSessionListState({ rows }))
    } catch (err) {
      if (seq !== loadSeq.current || agentIdRef.current !== requestedAgent) return
      // Previously `setSessions([])`, which rendered as "no sessions yet": a
      // failed /v1/agents/<id>/sessions/ read announced that this seat has no
      // conversations. It has not been established either way.
      setSessions([])
      setListState(
        osSessionListState({
          error:
            err instanceof Error && err.message ? err.message : 'Could not load sessions',
        }),
      )
    }
  }, [inline, agentId])

  const resume = useCallback(
    (sessionId: string) => {
      navigate(sessionHref(agentId, sessionId))
    },
    [agentId, navigate],
  )

  const startNew = useCallback(async () => {
    const requestedAgent = agentId
    try {
      const created = await createAgentSession(requestedAgent)
      if (created?.id && agentIdRef.current === requestedAgent) {
        resume(created.id)
        setOpen(false)
      }
    } catch (err) {
      setListState(
        osSessionListState({
          error:
            err instanceof Error && err.message ? err.message : 'Could not create session',
        }),
      )
    }
  }, [agentId, resume])

  useEffect(() => {
    if (!inline) return
    void loadPicker()
    return () => { loadSeq.current += 1 }
  }, [inline, loadPicker])

  if (!agentId) return null
  if (inbox) return (
    <SessionInbox {...inbox} state={listState} rows={sessions ?? []} onRefresh={loadPicker}
      onOpen={(row) => { resume(row.id); return true }}
      onNew={async () => {
        const seq = loadSeq.current
        const canCommit = () => seq === loadSeq.current && currentSource.current === source
        const created = await createAgentSession(agentId, { canCommit })
        if (!created?.id || !canCommit()) return false
        void loadPicker()
        resume(created.id)
        return true
      }} />
  )

  return (
    <>
      <button
        type="button"
        className="btn btn-ghost btn-sm btn-square"
        aria-label={`Select ${label} session`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Select session"
        data-testid="os-api-session-switcher"
        onClick={() => {
          void loadPicker()
        }}
      >
        <History className="h-4 w-4" aria-hidden="true" />
      </button>
      {open ? (
      <Suspense fallback={null}>
      <SessionPicker
        open={open}
        title={label}
        sessions={sessions ?? []}
        listState={listState}
        currentSessionId={peekConversationIdForAgent(agentId) ?? ''}
        onClose={() => setOpen(false)}
        onNewSession={() => {
          void startNew()
        }}
        onSelect={(session) => {
          const resumeId = String(session?.id || '').trim()
          if (resumeId) resume(resumeId)
          setOpen(false)
        }}
      />
      </Suspense>
      ) : null}
    </>
  )
}
