import { cliKey, rememberSession } from '../../lib/selectedSessionLabel'
// #856 slice 10: rail session-picker command surface moved verbatim from
// AgentSidebar (group picker, CLI session list/apply/hop, agent session pick
// and create). The picker states stay page-owned; this hook owns the async
// commands that fill and act on them.
import { useCallback, useRef, type Dispatch, type SetStateAction } from 'react'
import { useNavigate } from 'react-router-dom'
import { useOptionalToast } from '../../components/DaisyUI'
import type { CliPickerState, PickerState, SessionPickerState } from './rows'
import type { MemberSession } from '../../lib/sessionPicker'
import {
  cliSessionListState,
  dispatchCliSessionSwitched,
  fetchCliSessions,
  selectCliSession,
  type CliProviderSession,
  type CliSessionList,
} from '../../lib/cliSessions'
import { dispatchCliSessionHopped, hopCliSession } from '../../lib/cliSessionHop'
import { createAgentSession, loadPickerSessions, osSessionListState } from '../../lib/agentSessions'
import { conversationIdForAgent } from '../../lib/agentChat'
import { sessionHref } from '../../lib/scaleOutSessions'
import { persistSessionWorkspace } from '../../lib/agentWorkspace'
import { persistAgentDropdownChoice } from '../../lib/userPrefs'

export interface RailSessionCommandsOptions {
  onClose?: () => void
  setPicker: Dispatch<SetStateAction<PickerState | null>>
  setCliPicker: Dispatch<SetStateAction<CliPickerState | null>>
  setSessionPicker: Dispatch<SetStateAction<SessionPickerState | null>>
}

export function useRailSessionCommands(opts: RailSessionCommandsOptions) {
  const { onClose, setPicker, setCliPicker, setSessionPicker } = opts
  const toast = useOptionalToast()
  const navigate = useNavigate()
  // Generation counters, one per async command that writes picker state or
  // navigates. Two rapid picks used to race: whichever response landed last won,
  // so a slow first select could overwrite a newer binding, repoint the picker at
  // the older session list, and navigate away from the conversation the operator
  // had just switched to. Every write below checks its own generation, so a
  // superseded response is dropped instead of applied. Bumping the counter is
  // also what cancels an in-flight request's effect on an unmounted picker.
  const pickerGen = useRef(0)
  const applyGen = useRef(0)
  const sessionGen = useRef(0)

  const openGroupPicker = useCallback((title: string, sessions: MemberSession[]) => {
    setPicker({ title, sessions })
  }, [])

  // #748: the rail no longer hosts a remote session browser — rows navigate
  // immediately and the chat header owns session switching.
  const closePicker = useCallback(() => setPicker(null), [])

  const openCliSessionPicker = useCallback(
    async (agentId: string, agentName: string, cli: string) => {
      const cliName = cli || 'grok'
      const generation = ++pickerGen.current
      applyGen.current += 1
      setCliPicker({
        agentId,
        agentName,
        cli: cliName,
        sessions: [],
        listState: cliSessionListState({ loading: true }),
      })
      try {
        const list = await fetchCliSessions(agentId, cliName)
        // A newer pick (or an unmount) has already claimed the picker state.
        if (pickerGen.current !== generation) return
        setCliPicker({
          agentId,
          agentName,
          cli: list.cli || cliName,
          sessions: list.sessions,
          listState: cliSessionListState({ list: list as CliSessionList }),
        })
      } catch (err) {
        if (pickerGen.current !== generation) return
        // The transport's own words. The old catch replaced every non-folder
        // failure with the catalog's "This CLI can't list sessions", which
        // asserted a capability the server had not been asked about.
        setCliPicker({
          agentId,
          agentName,
          cli: cliName,
          sessions: [],
          listState: cliSessionListState({
            error: err instanceof Error && err.message ? err.message : 'Could not load sessions',
          }),
        })
      }
    },
    [],
  )

  const applyCliSession = useCallback(
    async (opts: {
      agentId: string
      cli: string
      session?: CliProviderSession
      startNew?: boolean
    }) => {
      const generation = ++applyGen.current
      try {
        const hintFolder = (opts.session?.folder || '').trim()
        // Provider folder hints may be escaped slugs (qwen), not real paths —
        // only forward/persist values that look like paths; the backend
        // resolves the session cwd otherwise.
        const sessionFolder =
          hintFolder.startsWith('/') || hintFolder.startsWith('~') ? hintFolder : ''
        const result = await selectCliSession({
          agentId: opts.agentId,
          cli: opts.cli,
          sessionId: opts.session?.id,
          startNew: opts.startNew,
          fromConversationId: conversationIdForAgent(opts.agentId),
          title: opts.session?.title,
          snippet: opts.session?.snippet,
          folder: sessionFolder || undefined,
        })
        // A newer select (or a newer picker) has already been issued. Applying
        // this one now would rebind the seat to the older conversation and
        // navigate away from the newer one.
        if (applyGen.current !== generation) return
        if (opts.session) rememberSession(cliKey(opts.agentId, opts.cli, result.conversation_id), opts.session)
        const resultFolder = (result.folder || '').trim()
        const effectiveFolder = resultFolder || sessionFolder
        persistSessionWorkspace(opts.agentId, {
          folder: effectiveFolder,
          gitBranch: result.git_branch,
          // #1900 — same payload as the two other select paths, so switching
          // from the rail cannot leave the badge describing the old checkout.
          gitRemote: result.git_remote,
          detachedSha: result.git_detached_sha,
        })
        dispatchCliSessionSwitched({
          agentId: opts.agentId,
          conversationId: result.conversation_id,
          status: result.status,
        })
        navigate(sessionHref(opts.agentId, result.conversation_id))
        onClose?.()
      } catch (err) {
        if (applyGen.current !== generation) return
        const message = err instanceof Error && err.message
          ? err.message
          : 'Could not switch session'
        toast?.error('Could not start CLI session', message)
        setCliPicker((current) =>
          current
            ? { ...current, listState: cliSessionListState({ error: message }) }
            : current,
        )
      }
    },
    [navigate, onClose, toast],
  )

  const continueCliSessionOn = useCallback(
    async (opts: { agentId: string; fromCli: string; session: CliProviderSession; toCli: string }) => {
      try {
        const hop = await hopCliSession({
          agentId: opts.agentId,
          fromCli: opts.fromCli,
          toCli: opts.toCli,
          conversationId: conversationIdForAgent(opts.agentId),
          importSessionId: opts.session.id,
          kind: 'cli',
        })
        dispatchCliSessionHopped({
          agentId: opts.agentId,
          conversationId: hop.conversation_id,
          status: hop.status,
          fromCli: hop.from_cli,
          toCli: hop.to_cli,
        })
        persistAgentDropdownChoice(opts.agentId, { cli: opts.toCli })
        const href = sessionHref(
          opts.agentId,
          hop.conversation_id || conversationIdForAgent(opts.agentId),
        )
        navigate(`${href}&cli=${encodeURIComponent(opts.toCli)}`)
        onClose?.()
      } catch {
        const reason = `${opts.fromCli} cannot export that session — try summary hop from the CLI dropdown.`
        setCliPicker((current) =>
          current
            ? {
                ...current,
                listState: cliSessionListState({
                  error: current.listState.status === 'rows' ? reason : current.listState.message,
                }),
              }
            : current,
        )
      }
    },
    [navigate, onClose],
  )

  const selectSession = useCallback(
    (session: MemberSession) => {
      setPicker(null)
      navigate(session.href)
      onClose?.()
    },
    [navigate, onClose],
  )

  const openAgentSessionPicker = useCallback(
    async (agentId: string, agentName: string) => {
      const generation = ++sessionGen.current
      // Open it immediately and say so. This used to await the fetch first, so a
      // slow list showed nothing at all and a failed one rejected into the void
      // with no picker, no toast and no explanation.
      setSessionPicker({
        agentId,
        agentName,
        sessions: [],
        listState: osSessionListState({ loading: true }),
      })
      try {
        const sessions = await loadPickerSessions(agentId, { strict: true })
        if (sessionGen.current !== generation) return
        setSessionPicker({
          agentId,
          agentName,
          sessions,
          listState: osSessionListState({ rows: sessions }),
        })
      } catch (err) {
        if (sessionGen.current !== generation) return
        const message =
          err instanceof Error && err.message ? err.message : 'Could not load sessions'
        setSessionPicker({
          agentId,
          agentName,
          sessions: [],
          listState: osSessionListState({ error: message }),
        })
      }
    },
    [],
  )

  const startNewAgentSession = useCallback(
    async (agentId: string) => {
      const created = await createAgentSession(agentId)
      const nextId = created?.id
      if (!nextId) return
      navigate(sessionHref(agentId, nextId))
      onClose?.()
    },
    [navigate, onClose],
  )

  return {
    openGroupPicker,
    closePicker,
    openCliSessionPicker,
    applyCliSession,
    continueCliSessionOn,
    selectSession,
    openAgentSessionPicker,
    startNewAgentSession,
  }
}
