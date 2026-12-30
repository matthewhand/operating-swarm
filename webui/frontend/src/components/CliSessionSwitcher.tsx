import { folderRequestValue } from '../lib/agentFolder'
import { cliKey, rememberSession } from '../lib/selectedSessionLabel'
import { SessionInbox, type InboxProps } from '../features/chat/workspace/SessionInbox'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { History } from 'lucide-react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useToast } from './DaisyUI'
import { fetchCliAgents } from '../lib/api'
import { conversationIdForAgent } from '../lib/agentChat'
import { persistSessionWorkspace } from '../lib/agentWorkspace'
import {
  cliSessionListState,
  dispatchCliSessionSwitched,
  fetchCliSessions,
  selectCliSession,
  type CliProviderSession,
  type CliSessionList,
} from '../lib/cliSessions'
import { hopCliSession, hopContinueTargets } from '../lib/cliSessionHop'
import { persistAgentDropdownChoice } from '../lib/userPrefs'
import { sessionHref } from '../lib/scaleOutSessions'
import { FALLBACK_CLIS } from '../lib/chatStatus'
import { providerScopeKey } from '../lib/seatRouting'
import { openSettingsSheet } from './settings/kernel'

const CliSessionPicker = lazy(() => import('./CliSessionPicker'))

export interface CliSessionSwitcherProps {
  inbox?: InboxProps
  workspaceHistory?: boolean
  workspaceFolder?: string
  workspaceHost?: string
  workspaceConversation?: string
  agentId: string
  cli: string
  agentName?: string
  /**
   * #1353 — the provider scope to list sessions for. Defaults to this CLI's
   * own scope (`cli:<cli>`); the session picker never lists another
   * provider's sessions.
   */
  provider?: string
}

/**
 * Navbar CLI session switcher (REQ-104).
 *
 * ChatPage mounts this next to NavbarRoutingPicker when a CLI seat is active.
 * Listing is deferred until the picker opens so overlay/ChatPage tests do not
 * pay an extra /v1/cli-sessions fetch on every mount.
 */
export default function CliSessionSwitcher({
  inbox,
  agentId,
  cli,
  agentName,
  provider = '',
  workspaceHistory = false,
  workspaceFolder,
  workspaceHost,
  workspaceConversation,
}: CliSessionSwitcherProps) {
  const navigate = useNavigate()
  const location = useLocation()
  const currentLocation = useRef(location.key)
  currentLocation.current = location.key
  const toast = useToast()
  const label = (agentName || '').trim() || 'CLI'
  // #1353: the provider scope this switcher lists sessions for. An explicit
  // scope wins; otherwise the current CLI's own scope — never the default
  // inference profile.
  const cliProvider =
    provider.trim() || providerScopeKey({ kind: 'cli', id: (cli || '').trim() || 'grok' })
  const [open, setOpen] = useState(false)
  const [sessions, setSessions] = useState<CliProviderSession[]>([])
  /**
   * The honest load state. `null` list = "not fetched yet", which is `loading`
   * and NOT an empty list — the old triple (`canList` / `emptyReason` /
   * `loading`, all reset to falsy on open) rendered the first frame of every
   * open as "This CLI can't list sessions" before the response had arrived.
   */
  const [listState, setListState] = useState(() =>
    cliSessionListState({ loading: true }),
  )
  const [continueTargets, setContinueTargets] = useState<string[]>([])
  const [liveAcp, setLiveAcp] = useState<boolean>()
  const [workspace, setWorkspace] = useState<CliSessionList>()
  const loadSeq = useRef(0)
  const agentIdRef = useRef(agentId)
  const cliRef = useRef(cli)
  agentIdRef.current = agentId
  cliRef.current = cli

  const resetPicker = useCallback(() => {
    loadSeq.current += 1
    setOpen(false)
    setSessions([])
    setLiveAcp(undefined)
    setWorkspace(undefined)
    setListState(cliSessionListState({ loading: true }))
    setContinueTargets([])
  }, [])

  useEffect(() => {
    resetPicker()
  }, [agentId, cli, workspaceConversation, resetPicker])

  const isCurrentLoad = useCallback((seq: number, requestedAgent: string, requestedCli: string) => {
    if (seq !== loadSeq.current) return false
    if (agentIdRef.current !== requestedAgent) return false
    return (cliRef.current.trim() || 'grok') === requestedCli
  }, [])

  const inline = Boolean(inbox)
  // A same-seat history navigation must also supersede a pending selection.
  const source = inbox?.source || workspaceConversation
  const currentSource = useRef(source)
  currentSource.current = source
  const loadPicker = useCallback(async () => {
    const requestedAgent = agentIdRef.current
    const requestedCli = cliRef.current.trim() || 'grok'
    const seq = ++loadSeq.current
    setOpen(!inline)
    setWorkspace(undefined)
    setSessions([])
    setLiveAcp(undefined)
    setListState(cliSessionListState({ loading: true }))
    setContinueTargets([])
    try {
      // Continue-on targets are optional and never shown in the inline inbox.
      const catalog = inline ? null : fetchCliAgents().catch(() => null)
      const list = await (workspaceHistory
        ? fetchCliSessions(requestedAgent, requestedCli, { workspaceHistory, conversation: workspaceConversation })
        : fetchCliSessions(requestedAgent, requestedCli))
      if (!isCurrentLoad(seq, requestedAgent, requestedCli)) return
      setWorkspace(list)
      if (requestedCli === 'omp') setLiveAcp(list.live_acp === true)
      // #1353: stamp this CLI's provider scope so the picker can never list a
      // foreign-namespace session.
      setSessions(
        list.sessions.map((session) => ({ ...session, provider: cliProvider })),
      )
      // `warning` travels with the payload and is the ONLY signal that the
      // provider's list command failed — `empty_reason` still reads "No
      // sessions found" in that case, which is how a timed-out list became an
      // empty store on screen.
      setListState(cliSessionListState({ list: list as CliSessionList }))
      if (!catalog) return
      const agents = await catalog
      if (!isCurrentLoad(seq, requestedAgent, requestedCli)) return
      const names = agents?.clis?.length ? agents.clis : [...FALLBACK_CLIS]
      setContinueTargets(hopContinueTargets(list.cli || requestedCli, names))
    } catch (err) {
      if (!isCurrentLoad(seq, requestedAgent, requestedCli)) return
      // The transport's own words. The old catch showed the catalog's
      // "This CLI can't list sessions" for every non-folder failure, which
      // stated a capability the server had not been asked about.
      setSessions([])
      setListState(
        cliSessionListState({
          error:
            err instanceof Error && err.message ? err.message : 'Could not load sessions',
        }),
      )
    }
  }, [inline, cliProvider, isCurrentLoad, workspaceHistory, workspaceConversation])

  const applySession = useCallback(
    async (opts: { session?: CliProviderSession; startNew?: boolean }) => {
      const requestedAgent = agentIdRef.current
      const requestedCli = cliRef.current.trim() || 'grok'
      const seq = loadSeq.current
      const route = currentLocation.current
      const canCommit = () => isCurrentLoad(seq, requestedAgent, requestedCli) && currentSource.current === source && currentLocation.current === route
      try {
        if (requestedCli === 'omp' && liveAcp === undefined) {
          throw new Error('Refresh the OMP session list before selecting a session.')
        }
        if (workspaceHistory && !workspace) {
          throw new Error('Refresh the session list before selecting a working folder.')
        }
        const hostMatches = Boolean(workspace?.workspace_host && workspace.workspace_host === workspaceHost)
        if (workspaceFolder && (!workspace?.workspace_available || !hostMatches)) {
          throw new Error('Working folder changed or is unavailable. Choose the folder again.')
        }
        const newWorkspace = hostMatches
          ? workspaceFolder || workspace?.workspace_default?.path
          : workspace?.workspace_current?.path || workspace?.workspace_default?.path
        const quickWorkspace = Boolean(workspace?.workspace_available && (opts.startNew ? newWorkspace : opts.session))
        if (quickWorkspace && !opts.startNew && opts.session?.workspace?.state !== 'ready') {
          throw new Error('The selected session’s original folder is unknown or unavailable.')
        }
        const hintFolder = (opts.session?.folder || '').trim()
        const sessionFolder =
          hintFolder.startsWith('/') || hintFolder.startsWith('~') ? hintFolder : ''
        const result = await selectCliSession({
          agentId: requestedAgent,
          cli: requestedCli,
          sessionId: opts.session?.id,
          startNew: opts.startNew,
          ...(requestedCli === 'omp' ? { liveAcp } : {}),
          fromConversationId: source ?? conversationIdForAgent(requestedAgent),
          canCommit,
          title: opts.session?.title,
          snippet: opts.session?.snippet,
          folder: quickWorkspace ? (opts.startNew ? newWorkspace : undefined) : sessionFolder || undefined,
          quickWorkspace,
          workspaceHost: workspace?.workspace_host,
        })
        if (!canCommit() || !result.conversation_id) return false
        if (opts.session) rememberSession(cliKey(requestedAgent, requestedCli, result.conversation_id), opts.session)
        const resultFolder = (result.folder || '').trim()
        const effectiveFolder = resultFolder || sessionFolder
        if (!quickWorkspace) persistSessionWorkspace(requestedAgent, {
          folder: effectiveFolder,
          gitBranch: result.git_branch,
          // #1900 — the badge names the repo and branch, so the select that
          // changes them is where those facts are read.
          gitRemote: result.git_remote,
          detachedSha: result.git_detached_sha,
        })
        dispatchCliSessionSwitched({
          agentId: requestedAgent,
          conversationId: result.conversation_id,
          status: result.status,
        })
        const href = sessionHref(requestedAgent, result.conversation_id)
        // The named Pi and OMP seats also need an explicit provider to restore the picker on reload.
        const carryCli = quickWorkspace || requestedAgent === 'cli_agent' ||
          (requestedCli === 'omp' && requestedAgent === 'omp_agent') ||
          (requestedCli === 'pi' && requestedAgent === 'pi_agent') ||
          (requestedCli === 'qwen' && requestedAgent === 'qwen_agent') ||
          (requestedCli === 'gemini' && requestedAgent === 'gemini_agent')
        navigate(carryCli ? href + '&cli=' + encodeURIComponent(requestedCli) : href)
        return true
      } catch (err) {
        if (!canCommit()) return false
        const message =
          err instanceof Error && err.message ? err.message : 'Could not switch session'
        toast.error('Could not start CLI session', message)
        setListState(cliSessionListState({ error: message }))
        return false
      }
    },
    [inline, isCurrentLoad, liveAcp, navigate, source, toast, workspace, workspaceFolder, workspaceHistory, workspaceHost],
  )

  const continueOn = useCallback(
    async (session: CliProviderSession, toCli: string) => {
      const requestedAgent = agentIdRef.current
      const fromCli = cliRef.current.trim() || 'grok'
      try {
        const hop = await hopCliSession({
          agentId: requestedAgent,
          fromCli,
          toCli,
          conversationId: conversationIdForAgent(requestedAgent),
          importSessionId: session.id,
          kind: 'cli',
        })
        if (agentIdRef.current !== requestedAgent) return
        persistAgentDropdownChoice(requestedAgent, { cli: toCli })
        // Do not dispatch CLI_SESSION_HOPPED_EVENT here: ChatPage appends that
        // status to the current (source) threadKey. Navigate first; toast the
        // hop copy so the destination hydrate is not polluted either.
        if (hop.status.trim()) toast.info('Session continued', hop.status)
        const href = sessionHref(requestedAgent, hop.conversation_id || conversationIdForAgent(requestedAgent))
        navigate(`${href}&cli=${encodeURIComponent(toCli)}`)
      } catch (err) {
        if (agentIdRef.current !== requestedAgent) return
        const message =
          err instanceof Error && err.message ? err.message : 'Could not hop session'
        toast.error('Could not continue session', message)
        setListState(cliSessionListState({ error: message }))
      }
    },
    [navigate, toast],
  )

  useEffect(() => {
    if (!inline) return
    void loadPicker()
    return () => { loadSeq.current += 1 }
  }, [inline, loadPicker])

  const quickFolder = workspace?.workspace_available
          ? (workspace.workspace_host === workspaceHost ? workspaceFolder || workspace.workspace_default?.path : workspace.workspace_current?.path || workspace.workspace_default?.path) || ""
          : undefined
  const selectedFolder = quickFolder ?? folderRequestValue(agentId)

  if (inbox) return (
    <SessionInbox {...inbox} selectedFolder={selectedFolder} state={listState} rows={sessions} onRefresh={loadPicker}
      onOpen={(session) => applySession({ session })}
      onNew={() => applySession({ startNew: true })} />
  )

  return (
    <>
      <button
        type="button"
        className="btn btn-ghost btn-sm btn-square min-h-[44px] min-w-[44px]"
        aria-label={`Select ${label} session`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Select session"
        data-testid="os-cli-session-switcher"
        onClick={() => {
          void loadPicker()
        }}
      >
        <History className="h-4 w-4" aria-hidden="true" />
      </button>
      {open ? (
      <Suspense fallback={null}>
      <CliSessionPicker
        open={open}
        agentName={label}
        cli={cli}
        sessions={sessions}
        workspaceFolder={quickFolder}
        selectedFolder={selectedFolder}
        listState={listState}
        continueTargets={continueTargets}
        onClose={() => setOpen(false)}
        onSelect={(session) => {
          void applySession({ session })
        }}
        onStartNew={() => {
          void applySession({ startNew: true })
        }}
        onContinueOn={(session, targetCli) => {
          void continueOn(session, targetCli)
        }}
        onManageSession={() => openSettingsSheet({ section: 'cli-agents' })}
      />
      </Suspense>
      ) : null}
    </>
  )
}
