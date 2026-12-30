import { rememberSession, remoteKey, useSessionLabel } from '../lib/selectedSessionLabel'
import { SessionInbox, type InboxProps } from '../features/chat/workspace/SessionInbox'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { History } from 'lucide-react'
import {
  fetchRemoteThreadSessions,
} from '../lib/remoteSessions'
import type { MemberSession } from '../lib/sessionPicker'
import { osSessionListState, type OsSessionListState } from '../lib/agentSessions'
import { providerScopeKey } from '../lib/seatRouting'

const SessionPicker = lazy(() => import('./SessionPicker'))

export interface RemoteSessionSwitcherProps {
  inbox?: InboxProps
  selectedSession?: string
  remoteId: string
  remoteKind?: string
  remoteTitle?: string
  nativeAgentId?: string
  onSelectSession: (sessionId: string) => void
}

/** Navbar History button: list/resume sessions on the selected remote. */
export default function RemoteSessionSwitcher({
  inbox,
  remoteId,
  selectedSession = '',
  remoteKind,
  remoteTitle,
  nativeAgentId,
  onSelectSession,
}: RemoteSessionSwitcherProps) {
  const selectedTitle = useSessionLabel(remoteKey(remoteId, selectedSession))
  const [open, setOpen] = useState(false)
  const [sessions, setSessions] = useState<MemberSession[] | null>(null)
  const [listState, setListState] = useState<OsSessionListState>(() =>
    osSessionListState({ loading: true }),
  )
  const label = (remoteTitle || remoteId || 'Remote').trim()
  // #1353: the sessions belong to this remote's provider scope only.
  const provider = providerScopeKey({ kind: 'remote', id: remoteId })
  // Remote identity is the URL's `remote=` value, so it is the generation key:
  // a slow list for the previous remote must not land in the new one, and a
  // remote swap must not leave the old remote's rows under the new remote's name.
  const loadSeq = useRef(0)
  const remoteIdRef = useRef(remoteId)
  remoteIdRef.current = remoteId

  useEffect(() => {
    loadSeq.current += 1
    setSessions(null)
    setListState(osSessionListState({ loading: true }))
    setOpen(false)
  }, [remoteId, remoteKind])

  const inline = Boolean(inbox)
  const loadPicker = useCallback(async () => {
    const requestedRemote = remoteId
    if (!requestedRemote) return
    const seq = ++loadSeq.current
    setOpen(!inline)
    setSessions(null)
    setListState(osSessionListState({ loading: true }))
    try {
      const rows = await fetchRemoteThreadSessions({
        id: requestedRemote,
        kind: remoteKind || requestedRemote,
        title: label,
      }, '', { nativeAgentId })
      if (seq !== loadSeq.current || remoteIdRef.current !== requestedRemote) return
      // #1353: stamp the provider scope so a stale/foreign row can never
      // survive the picker's scope filter.
      const scoped = rows.map((row) => ({ ...row, provider }))
      setSessions(scoped)
      setListState(osSessionListState({ rows: scoped }))
    } catch (err) {
      if (seq !== loadSeq.current || remoteIdRef.current !== requestedRemote) return
      // Previously `setSessions([])`, which rendered as "no sessions yet" — a
      // failed read of the remote's own thread list announced that it has none.
      setSessions([])
      setListState(
        osSessionListState({
          error:
            err instanceof Error && err.message ? err.message : 'Could not load sessions',
        }),
      )
    }
  }, [inline, label, nativeAgentId, remoteId, remoteKind, provider])

  useEffect(() => {
    if (!inline) return
    void loadPicker()
    return () => { loadSeq.current += 1 }
  }, [inline, loadPicker])

  if (!remoteId) return null
  if (inbox) return (
    <SessionInbox {...inbox} state={listState} rows={sessions ?? []} onRefresh={loadPicker}
      onOpen={(row) => {
        const id = (row.memberId || row.id).trim()
        if (!id) return false
        rememberSession(remoteKey(remoteId, id), row)
        onSelectSession(id)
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
        title={selectedTitle || "Select session"}
        data-testid="os-remote-session-switcher"
        onClick={() => {
          void loadPicker()
        }}
      >
        <History className="h-4 w-4 shrink-0" aria-hidden="true" />
      </button>
      {open ? (
        <Suspense fallback={null}>
          <SessionPicker
            open={open}
            title={label}
            sessions={sessions ?? []}
            listState={listState}
            provider={provider}
            onClose={() => setOpen(false)}
            onSelect={(session) => {
              const resumeId = String(session.memberId || session.id || '').trim()
              if (resumeId) {
                rememberSession(remoteKey(remoteId, resumeId), session)
                onSelectSession(resumeId)
              }
              setOpen(false)
            }}
          />
        </Suspense>
      ) : null}
    </>
  )
}
