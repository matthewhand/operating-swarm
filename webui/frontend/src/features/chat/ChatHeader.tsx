import { createPortal } from 'react-dom'
/**
 * #856 slice H — the chat bottom dock, moved verbatim from ChatPage.tsx.
 *
 * Renders the chat page's top header: agent identity/routing, session
 * pickers, computer-control stub, and theme toggle. Settings is rail chrome.
 * ChatPage owns all state and passes it down as one props object.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- pass-through props during extraction
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft } from 'lucide-react'
import { normalizeAgentRole, roleBadgeLabel } from '../../lib/agentRoles'
import { useAvatarMotionEnabled } from '../../lib/motionPreference'
import { isAgentTurnActive, useAgentTurns } from '../../lib/agentTurns'
import { assignedBlueprintId, saveAgentEdit as defaultSaveAgentEdit } from '../../lib/agentEdits'
import { primarySeatDisplayName, saveAgentProfile, useAgentProfile } from '../../lib/agentProfile'
import { isFlagrantErrorText } from '../../lib/flagrantErrors'
import { navbarSeatCapabilities } from '../../lib/seatCapabilities'
import { publishNavbarClusterExtent } from '../../lib/navbarClusterExtent'
import { useViewportTier } from '../../lib/responsivePrefs'
import { useHeaderIdentityMode } from '../../lib/headerIdentityPrefs'
import { OPEN_GENERATIONS_EVENT } from '../../components/settings/generationsEntry'
import AgentActivitySidepane from '../../components/AgentActivitySidepane'
import { OPEN_COMPUTER_CONTROL_EVENT } from '../../lib/chromeOverlay'
import AgentConfigSidepane from '../../components/AgentConfigSidepane'
import NavbarAgentPicker from '../../components/NavbarAgentPicker'
import NavbarSessionPicker from '../../components/NavbarSessionPicker'
import HerdrNativeSessionSwitcher from '../../components/HerdrNativeSessionSwitcher'
import { applySeatParamPatch, headerSeatKey, providerScopeKey, seatParamsForPick } from '../../lib/seatRouting'
import { SEAT_AVATAR_GL, SEAT_AVATAR_SIZE, seatAvatarSrc } from '../../lib/seatAvatar'
import { SUPPORT_AGENT_ID } from '../../lib/supportAgent'
import { peekConversationIdForAgent } from '../../lib/agentChat'
import { loadRailSections } from '../../lib/railSections'
import { RIG_ADDRESS_SEPARATOR, sectionRigName } from '../../lib/rigAddress'
import {
  isDedicatedChatSession,
  memberDisplayName,
  resolveAgentPillLabels,
} from './agentPillLabels'
import { resolveAgentPillChrome } from './agentPillChrome'
import { nativeBotPickerVisible } from '../../lib/nativeBotPreference'
import { ConversationRoleDock, RoleAvatarFrame } from './ConversationRoleDock'

export interface ChatHeaderProps {
  [key: string]: any
}

export const ChatHeader = function ChatHeader(props: ChatHeaderProps) {
    const { AgentAvatar, ApiSessionSwitcher, AuxActivityIndicator, CliSessionSwitcher, ComputerControlStub, PanelLeft, Pencil, RemoteSessionSwitcher, activeChatAgentId, activeRemoteId, agentKind, auxTasks, configuredRemoteRows, currentCli, headerFaceAgentId, headerFaceAvatarSrc, headerGroupMembers, pillChatName = '', headerRole, headerRoleLabel, headerRigName = '', headerSeat = '', headerWorking, identityTitleRef, isApiAgent, isChiefOfStaff, isCliAgent, isExampleRole, isRemoteBackedTeam, isWorking, mobileHeaderHidden, narrow, openAgentEditor, openRail, openSettingsSheet, openTeamEditor, openVoiceHistory, railOpen, railSide: railSideProp, remoteFromUrl, nativeBotCatalogue, remoteNavbarAgents = [], requestAuxCancel, roleCssClass, saveAgentEdit: saveAgentEditProp, seatEffortBinding = null, selectedAgent, selectedAgentName, selectedBlueprint, selectedRemote, selectedTeam, sessionFromUrl = '', setGenerationsOpen, setSearchParams, setSeatEffort, seatHasRole = false, showHeaderRole, showRemotesControl, sttListening, teamChatMemberId, teamFromUrl, voiceNoteRecording, workspaceFolderEditable, wsRef, navbarCapabilities = { sessions: { enabled: true, reason: '' } } } = props as any
    const resolvedHeaderSeat =
      headerSeat ||
      headerSeatKey({
        teamId: teamFromUrl,
        remoteId: remoteFromUrl,
        blueprintId: selectedBlueprint,
      })
    const parentSessionCapability = navbarCapabilities?.sessions ?? { enabled: true, reason: '' }

    /* Remote seats: the ACTIVE remote row declares its own sessions/agents
       (Hermes is the worked example). The parent may not have resolved
       `selectedRemote` (rail pick, lagging query), so the navbar consumes the
       configured remote row's `capabilities` — the same declared predicate,
       sourced where it is authoritative for a remote seat. */
    const activeRemoteRow =
      (configuredRemoteRows || []).find((row: any) => row?.id === activeRemoteId) ?? null
    // A remote *seat* is `?remote=<id>` (the rail/search always activates one
    // that way); a remote-bound API/CLI agent is not a remote seat and keeps
    // the parent's kind-derived capability.
    const isRemoteSeat = Boolean(String(remoteFromUrl || '').trim())
    const remoteProviderName =
      String(activeRemoteRow?.title || selectedRemote?.title || activeRemoteId || '').trim() ||
      'this remote'
    const remoteDeclaredSessions =
      (activeRemoteRow?.capabilities as { sessions?: boolean } | undefined)?.sessions ??
      (selectedRemote?.capabilities as { sessions?: boolean } | undefined)?.sessions
    /* Read from the same declared row as `sessions`, and only to give the
       disabled Sessions control an accurate reason. A task harness (Paperclip)
       is not stateless: its tasks have ids and statuses, it simply has no chat
       transcript — so "is stateless" would be the wrong explanation. */
    const remoteDeclaresTasks =
      (activeRemoteRow?.capabilities as { tasks?: boolean } | undefined)?.tasks ??
      (selectedRemote?.capabilities as { tasks?: boolean } | undefined)?.tasks ??
      false

    // The header picker binds a native bot on this connection only.
    const nativeBots = nativeBotCatalogue?.remoteId === remoteFromUrl && !teamFromUrl
      ? nativeBotCatalogue
      : undefined
    const nativeBotProvider = nativeBots ? providerScopeKey({ kind: 'remote', id: nativeBots.remoteId }) : ''
    const remoteAgentOptions = (nativeBots?.options ?? []).map(
      (bot: { id: string; label: string }) => ({ ...bot, provider: nativeBotProvider }),
    )
    const agentCapability = remoteAgentOptions.length > 0
    const botPickerLabel = 'Select agent'
    const botListReason = nativeBots?.state === 'loading'
      ? `Loading bots from ${remoteProviderName}.`
      : nativeBots?.state === 'error'
        ? `Could not load bots from ${remoteProviderName}.`
        : `${remoteProviderName} lists no bots.`
    const sessionCapability = isRemoteSeat
      ? navbarSeatCapabilities({
          kind: 'remote',
          remoteSessions: remoteDeclaredSessions,
          remoteTasks: remoteDeclaresTasks,
          providerName: remoteProviderName,
        }).sessions
      : parentSessionCapability

    /* The provider scope the Sessions control is scoped to — the key its child
       switcher stamps on every row it fetches, so the picker lists THIS seat's
       sessions and never another provider's (or the default inference
       profile's). Derived from the same `providerScopeKey` the switchers use,
       because a hand-written copy of `remote:<id>` would agree only until one
       side changed.

       A CLI seat gets its own key for the same reason and, on both branches,
       the child renders only when the id is non-empty — so the two derivations
       cannot disagree about a fallback. An API seat is deliberately left
       unscoped: `ApiSessionSwitcher` filters by agent id, not by provider, so
       stamping a scope here would advertise a guarantee nothing enforces. */
    const sessionProviderScope = isRemoteSeat
      ? providerScopeKey({ kind: 'remote', id: activeRemoteId })
      : isCliAgent && currentCli
        ? providerScopeKey({ kind: 'cli', id: currentCli })
        : ''

    const showAgentPicker = Boolean(nativeBots && nativeBotPickerVisible(nativeBots.state, remoteAgentOptions)) && !props.taskOnly
    const showSessionPicker = !props.taskOnly && sessionCapability.enabled
    const agentPickerUsable = showAgentPicker && agentCapability
    const sessionPickerUsable = Boolean(props.herdrWorkspace) || showSessionPicker
    // #1244: subscribe to the shared turn registry so the header face
    // animates reactively — a bookend that arrives while this header is
    // mounted must not wait on an unrelated parent state change, and the
    // motion must survive switching seats and back. `isWorking` still covers
    // the in-seat streaming case before the first bookend lands.
    const liveTurns = useAgentTurns()
    const headerActive = Boolean(
      isWorking || headerWorking || isAgentTurnActive(activeChatAgentId, liveTurns),
    )

    // The navbar has to fit at 390px, so the rail toggle is dropped on the
    // mobile tier — the docked-edge swipe stays the single mobile affordance.
    // Tablet keeps the toggle, and it mirrors to the trailing slot when the
    // rail is docked right.
    const viewportTier = useViewportTier()
    const identityMode = useHeaderIdentityMode()
    const isMobileViewport = viewportTier === 'mobile'
    const railSide: 'left' | 'right' = railSideProp === 'right' ? 'right' : 'left'
    const showRailToggle = Boolean(narrow) && !isMobileViewport
    const railToggle = (
      <button
        type="button"
        className="btn btn-ghost btn-sm btn-square shrink-0"
        aria-label="Open agent list"
        aria-expanded={railOpen}
        data-rail-side={railSide}
        onClick={openRail}
      >
        {/* The glyph arrives as an injected prop, so the right-dock mirror is
            a horizontal flip rather than a second icon to thread through every
            caller. `PanelLeft` and `PanelRight` are exact mirrors. */}
        <PanelLeft
          className={`h-5 w-5 ${railSide === 'right' ? 'scale-x-[-1]' : ''}`}
          aria-hidden="true"
        />
      </button>
    )
    const [botFilter, setBotFilter] = useState<{ remoteId: string; agentId: string } | null>(null)
    const rememberedBot = props.nativeBotRememberedId ?? ''
    const filterCandidate = botFilter?.remoteId === nativeBots?.remoteId ? botFilter?.agentId : rememberedBot
    const filteredBot = nativeBots?.mode === 'sessions' &&
      remoteAgentOptions.some((row: { id: string }) => row.id === filterCandidate) ? filterCandidate : ''
    const recipient = nativeBots?.mode==='hermes-profiles'?remoteFromUrl:nativeBots?.mode==='herdr-machines'?props.herdrWorkspace?.machine:sessionFromUrl || props.ombSelectedBotId || ''
    const agentPickerSelected = nativeBots?.mode === 'sessions'
      ? filteredBot
      : remoteAgentOptions.some((row: { id: string }) => row.id === recipient) ? recipient : ''

    // The discussion identity opens Activity. Settings keeps the dedicated identity editor.
    const [identityPane, setIdentityPane] = useState<'activity' | 'settings' | null>(null)
    const showAgentActivity = props.showAgentActivity === true
    const computerSupported = props.computerControlSupported===true && isApiAgent && !isCliAgent && !remoteFromUrl && !teamFromUrl
    const localAgentActivity = !remoteFromUrl && (
      isApiAgent || isCliAgent || agentKind === 'api' || agentKind === 'blueprint' || agentKind === 'cli'
    )
    const closeIdentityPane = () => setIdentityPane(null)
    // #1233: inline rename state for the navbar identity label.
    const [nameEditing, setNameEditing] = useState(false)
    const [nameDraft, setNameDraft] = useState('')
    const [optimisticName, setOptimisticName] = useState<string | null>(null)
    const nameEditSettledRef = useRef(false)

    // #2004: publish the controls cluster's measured extent so the band's edge
    // tint is bounded by the cluster's own box instead of a guessed gradient
    // stop. ResizeObservers keep the boxes current, and the publisher also
    // watches childList so a left-group or cluster node that mounts on agent
    // switch is re-measured even when neither box changes size. The effect
    // re-subscribes when the seat itself changes, because that is when those
    // nodes are replaced.
    const bandRef = useRef<HTMLElement | null>(null)
    const clusterRef = useRef<HTMLDivElement | null>(null)
    // #2118 follow-up: the band's floating identity badge reads the same extent,
    // and it reads it from ITS OWN layer. Custom properties inherit, and the
    // badge is a child of `.os-chat-header__layer` rather than of the band, so
    // publishing only to the document would hand every badge on a page the last
    // one measured — which is correct for the single header the product ships
    // and wrong for the four the measurement harness mounts side by side.
    const layerRef = useRef<HTMLDivElement | null>(null)
    useEffect(
      () => publishNavbarClusterExtent(bandRef.current, clusterRef.current, layerRef.current),
      [selectedBlueprint, resolvedHeaderSeat],
    )



    // Optimistic rename must never leak onto another seat (#1233).
    useEffect(() => {
      setOptimisticName(null)
      setNameEditing(false)
      nameEditSettledRef.current = true
    }, [activeChatAgentId, selectedBlueprint, selectedAgentName, resolvedHeaderSeat])

    // #1354: the generations diagnostics entry moved out of the prime navbar
    // into Settings → System. The header owns `setGenerationsOpen`, so it
    // listens for the settings dispatch and opens the panel over the chat.
    useEffect(() => {
      if (typeof setGenerationsOpen !== 'function') return
      const onOpenGenerations = () => setGenerationsOpen(true)
      window.addEventListener(OPEN_GENERATIONS_EVENT, onOpenGenerations)
      return () => window.removeEventListener(OPEN_GENERATIONS_EVENT, onOpenGenerations)
    }, [setGenerationsOpen])

    // #1354: diagnostics are also a recovery surface. When the thread fails to
    // hydrate — or a turn dies with a flagrant transport/config error — surface
    // the panel so the raw model context is one glance away. One open per
    // distinct error; clearing the error re-arms it.
    const hydrateErrorSignal = props.hydrateError as string | null | undefined
    const chatMessages = (props.messages ?? []) as Array<{
      key?: string
      role?: string
      text?: string
      sendFailed?: boolean
      protectedComposerSend?: boolean
    }>
    const surfacedErrorKey = (() => {
      if (hydrateErrorSignal) return `hydrate:${hydrateErrorSignal}`
      const failed = chatMessages.find(
        (message) =>
          (message?.sendFailed && !message.protectedComposerSend) ||
          (message?.role === 'status' && isFlagrantErrorText(message?.text)),
      )
      return failed ? `message:${failed.key ?? failed.text ?? ''}` : null
    })()
    const surfacedErrorRef = useRef<string | null>(null)
    useEffect(() => {
      if (typeof setGenerationsOpen !== 'function') return
      if (!surfacedErrorKey) {
        surfacedErrorRef.current = null
        return
      }
      if (surfacedErrorRef.current === surfacedErrorKey) return
      surfacedErrorRef.current = surfacedErrorKey
      setGenerationsOpen(true)
    }, [surfacedErrorKey, setGenerationsOpen])

    // The shared CLI blueprint owns the transport. Its concrete rail seat owns preferences.
    const sharedCliBlueprint = selectedBlueprint === 'cli_agent'
    const sharedCliSeatId = sharedCliBlueprint && activeChatAgentId !== selectedBlueprint
      ? String(activeChatAgentId || '').trim()
      : ''
    const pillAgentId = sharedCliSeatId || String(selectedBlueprint || headerFaceAgentId || '').trim()
    const storefront = useAgentProfile(sharedCliSeatId || selectedBlueprint)
    const displayName = optimisticName ?? selectedAgentName
    const profileTitle = storefront.title.trim()
    const activityAgentId = sharedCliBlueprint ? sharedCliSeatId : pillAgentId
    const computerAgentId = sharedCliBlueprint
      ? activityAgentId
      : selectedAgent?.id || activeChatAgentId || pillAgentId
    const name = String(displayName || '').trim()
    const pillName = selectedBlueprint === SUPPORT_AGENT_ID && !teamFromUrl && !remoteFromUrl
      ? primarySeatDisplayName(name, 'primary')
      : name
    /* A seat with no resolvable agent has no pane to open, so the pill
       degrades to a documented inert placeholder instead of a dead control. */
    const pillEmpty = !pillAgentId
    const pillLabel = pillName || 'No agent selected'
    const openPillEditor = () => {
      if (props.openAgentSettings && !teamFromUrl) return props.openAgentSettings()
      if (pillEmpty) return
      if (teamFromUrl) {
        openTeamEditor({ teamId: teamFromUrl, teamName: selectedTeam?.name || teamFromUrl })
        return
      }
      setIdentityPane(showAgentActivity ? 'activity' : 'settings')
    }
    // A pane that loses its target must not stay "open" behind an empty seat.
    useEffect(() => {
      if (!pillAgentId || teamFromUrl) setIdentityPane(null)
    }, [pillAgentId, teamFromUrl])

    const renameAgentId = sharedCliBlueprint ? sharedCliSeatId : selectedBlueprint
    const renameSeat = useRef(renameAgentId)
    renameSeat.current = renameAgentId
    const canEditName =
      !teamFromUrl && !remoteFromUrl && Boolean(renameAgentId) && Boolean(selectedAgentName)
    const saveName =
      typeof saveAgentEditProp === 'function' ? saveAgentEditProp : defaultSaveAgentEdit

    const beginNameEdit = () => {
      nameEditSettledRef.current = false
      setNameDraft(pillName)
      setNameEditing(true)
    }

    const cancelNameEdit = () => {
      nameEditSettledRef.current = true
      setNameEditing(false)
    }

    const commitNameEdit = async () => {
      // Enter/Escape settle the edit first; the trailing blur must not re-save.
      if (nameEditSettledRef.current) return
      nameEditSettledRef.current = true
      const next = nameDraft.trim()
      setNameEditing(false)
      if (!next || next === pillName) return
      const previous = optimisticName ?? selectedAgentName
      setOptimisticName(next)
      try {
        await saveName(renameAgentId, { name: next })
        void saveAgentProfile(renameAgentId, { display_name: next }).catch(() => undefined)
      } catch {
        if (renameSeat.current === renameAgentId) setOptimisticName(previous)
      }
    }

    // #1362: a team seat's navbar face is its membership, not one seat. Chat
    // passes the resolved member list (declared personas or live roster).
    const groupMembers: any[] = Array.isArray(headerGroupMembers) ? headerGroupMembers : []
    const memberMotion = useAvatarMotionEnabled()

    /* #1698 / #1706 — the pill's bottom label has ONE correct answer per
       session shape, and the matrix that decides it lives in
       `agentPillLabels` so the pill never re-derives an identity inline.

       A group (team roster or remote bridge) wins over everything: its
       bottom label is the SELECTED MEMBER's name (#1706 §B.5), never
       `role@rig`, because a group owns no role of its own (#1706 §D).
       A dedicated chat session is next, and also never `role@rig` (#1698
       §B.5). Everything else is a self / home seat whose bottom label is the
       OpenRig address `role@rig` (#1698 §A, #1706 §A). */
    const pillGroupName = teamFromUrl
      ? String(selectedTeam?.name || teamFromUrl).trim()
      : remoteFromUrl
        ? String(selectedRemote?.title || remoteFromUrl).trim()
        : ''
    const pillMemberName = teamFromUrl
      ? memberDisplayName(groupMembers, teamChatMemberId) ||
        memberDisplayName(selectedTeam?.members as Record<string, unknown>[] | undefined, teamChatMemberId)
      : remoteFromUrl
        ? memberDisplayName(selectedRemote?.agents as Record<string, unknown>[] | undefined, sessionFromUrl) ||
          memberDisplayName(remoteNavbarAgents as Record<string, unknown>[], recipient)
        : ''
    /* The `@rig` half is a real rig, never a model or a vendor: a dynamic rig
       is a sidepane Section and a static rig is a team roster (`rigAddress`).
       `headerRigName` lets the owner pass a reactive value; the rail-section
       read is the local fallback for a home seat. */
    const pillRigName =
      String(headerRigName || '').trim() ||
      (pillGroupName ? '' : (sectionRigName(pillAgentId, loadRailSections()) ?? ''))
    /* A dedicated chat is a `?session=` that is not the agent's own stable
       conversation id (`agentChat` mints one per agent and puts it back on the
       URL for the home seat). A team / remote `?session=` names a member, not
       a conversation, so group mode is excluded here too. */
    const pillChatSession =
      !pillGroupName && isDedicatedChatSession(sessionFromUrl, peekConversationIdForAgent(pillAgentId))
    const pillLabels = resolveAgentPillLabels({
      agentName: pillName,
      roleLabel: showHeaderRole ? headerRoleLabel : '',
      roleId: showHeaderRole ? headerRole : '',
      rigName: pillRigName,
      groupName: pillGroupName,
      selectedMemberName: pillMemberName,
      chatSession: pillChatSession,
      chatName: pillChatName,
    })
    // #1706 §D.14 — a team or a chat session cannot be assigned a role in the
    // UI, so the pill must not offer one either. Mode alone decides.
    const pillShowsRole = pillLabels.mode === 'role' && Boolean(showHeaderRole)
    /* #1706 §B.4 — a group's TOP label is the team / remote / parent seat
       name, with the selected member underneath (#1706 §B.5). `pillLabel` stays
       agent-centric: the avatar, the rename control and the config pane all
       name the seat being edited, and only the visible title follows the
       matrix. An empty seat falls back to the documented placeholder. */
    const pillTop = pillLabels.top || pillLabel
    const pillChrome = resolveAgentPillChrome({
      teamSeat: Boolean(teamFromUrl),
      remoteSeat: Boolean(remoteFromUrl),
      agentId: pillAgentId,
      agentName: pillName,
      folderControlSeat: false,
      seatHasRole: Boolean(seatHasRole),
      folderBound: false,
    })
    const pillEdit = pillChrome.edit

    // Animate to the action strip's *measured* intrinsic width, including the
    // actual button density and gaps. A fixed cap (or max-width:none) makes
    // short strips snap open and risks reintroducing reserved blank pixels.
    const pillActionsRef = useRef<HTMLDivElement>(null)
    useLayoutEffect(() => {
      const strip = pillActionsRef.current
      if (!strip) return
      const measure = () => {
        const widths = Array.from(strip.children).map(child => child.getBoundingClientRect().width).filter(width => width > 0)
        const gap = parseFloat(getComputedStyle(strip).columnGap) || 0
        const width = widths.reduce((sum, value) => sum + value, 0) + Math.max(0, widths.length - 1) * gap
        if (width > 0) strip.style.setProperty('--os-agent-pill-actions-width', `${Math.ceil(width)}px`)
        else strip.style.removeProperty('--os-agent-pill-actions-width')
      }
      measure()
      const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null
      Array.from(strip.children).forEach(child => observer?.observe(child))
      window.addEventListener('resize', measure)
      return () => {
        observer?.disconnect()
        window.removeEventListener('resize', measure)
      }
    }, [Boolean(pillEdit)])

    /* #2118: the two context pickers, as NODES rather than as inline JSX.

       Both are rendered in exactly one place: the left group when the control
       is not usable with this seat, the active cluster when it is. Hoisting them
       out of the cluster is what lets the cluster hold active controls only —
       the alternative, a second copy of each picker in each branch, is the shape
       that silently drifts the moment one branch gains a prop. */
    const agentPickerNode = showAgentPicker && nativeBots ? (
      <NavbarAgentPicker
        disabled={!agentCapability}
        reason={botListReason}
        label={botPickerLabel}
        agents={remoteAgentOptions}
        selectedId={agentPickerSelected}
        provider={nativeBotProvider}
        onSelect={(id: string) => {
          if (!remoteAgentOptions.some((bot: { id: string }) => bot.id === id)) return
          if (nativeBots.mode === 'herdr-machines') {props.herdrWorkspace?.chooseMachine(id);return}
          props.rememberNativeBotSelection?.(id)
          if (nativeBots.mode === 'hermes-profiles') {
            if (id === remoteFromUrl) return
            // Each profile owns its own session history and bearer. A profile
            // switch is navigation, never editing the existing session route.
            setSearchParams((prev: URLSearchParams) => {
              if (prev.get('remote') !== nativeBots.remoteId || prev.has('team')) return prev
              return new URLSearchParams({remote:id,seatView:'browse'})
            })
            return
          }
          if (nativeBots.mode === 'sessions') {
            setBotFilter({ remoteId: nativeBots.remoteId, agentId: id })
            return
          }
          setSearchParams((prev: URLSearchParams) => {
            if (prev.get('remote') !== nativeBots.remoteId || prev.has('team')) return prev
            // These providers take a bot target rather than a resumable session.
            const next = new URLSearchParams(prev)
            next.set('session', id)
            return next
          }, { replace: true })
        }}
      />
    ) : null
    const workspace = props.herdrWorkspace
    const sessionPickerNode = workspace ? (
      <HerdrNativeSessionSwitcher key={JSON.stringify([remoteFromUrl,workspace.machine])} remote={remoteFromUrl} tree={workspace.tree} current={sessionFromUrl} loading={workspace.loading} error={workspace.error}
        onSelect={workspace.chooseTab}/>
    ) : showSessionPicker ? (
        <NavbarSessionPicker
          provider={sessionProviderScope}
        >
          {showRemotesControl && activeRemoteId && (!teamFromUrl || isRemoteBackedTeam) ? (
            <RemoteSessionSwitcher
              key={JSON.stringify([activeRemoteId, filteredBot])}
              remoteId={activeRemoteId}
              nativeAgentId={filteredBot}
              selectedSession={sessionFromUrl}
              remoteKind={selectedRemote?.kind || activeRemoteId}
              remoteTitle={
                configuredRemoteRows.find((row: any) => row.id === activeRemoteId)?.title ||
                selectedRemote?.title ||
                activeRemoteId
              }
              onSelectSession={(sessionId: string) => {
                setSearchParams((prev: URLSearchParams) => {
                  const params = applySeatParamPatch(
                    prev,
                    seatParamsForPick('remote', activeRemoteId),
                  )
                  params.set('session', sessionId)
                  return params
                }, { replace: true })
              }}
            />
          ) : null}
          {/* #755: the legacy team members <select> is retired — the composer
              routing picker (seatKind=team) owns member routing now. */}
          {isCliAgent && currentCli ? (
            <CliSessionSwitcher
              agentId={selectedBlueprint}
              cli={currentCli}
              workspaceFolder={props.chosenWorkspace}
              workspaceHost={props.chosenWorkspaceHost}
              workspaceConversation={props.conversationId}
              workspaceHistory={currentCli === 'agy' || currentCli === 'grok'}
              agentName={selectedAgentName}
            />
          ) : null}
          {isApiAgent ? (
            /* #580: the rail offers Select/New session on API seats — the
               navbar now keeps that promise via the same declared capability
               (seatCapabilities), not a re-derived per-surface predicate. */
            <ApiSessionSwitcher
              agentId={selectedBlueprint}
              agentName={selectedAgentName}
            />
          ) : null}
        </NavbarSessionPicker>
      ) : null

    /* …and which of them is mounted where. The left group is mounted on the
       nodes themselves rather than on a count of unusable capabilities, because
       "unusable" and "painted" are different questions: the power-user hide
       preference unmounts a picker outright, and a group left behind with
       nothing in it is an empty landmark that announces itself to assistive
       technology and occupies the band's lead slot for no control. */
    const passiveAgentNode = agentPickerUsable ? null : agentPickerNode

  return (
    <>
      {/* #1879: `.os-chat-header__layer` is the pill's containing block and
          nothing else. It is `position: relative` with NO z-index, so it
          is not a stacking context: the pill's level and the band's level
          are decided side by side, in the pane's context, instead of the
          pill's being trapped under the band's #1719 level. Adding a
          z-index here would re-create the trap this move exists to leave.
          It clips nothing either, which is what keeps the badge's focus
          ring whole where it now overlaps the navbar. */}
      <div className="os-chat-header__layer" ref={layerRef}>
        {/* #1676: the foreground agent's avatar + name ride a centered
            floating pill. Clicking anywhere on the pill surface opens (or
            focuses) the one right-side edit-agent pane for this agent.
            Inner controls (rename, folder, pencil, team editor)
            stopPropagation, so the pill handler is the fallback, never a
            second opinion.
            #1704: the `group` marker is gone with it — the unset-folder
            TEXT row was the pill's only `group-hover:` consumer, and the
            icon that replaced it reveals from the pill's own CSS rule
            instead. A `group` context nobody uses is a lie the next reader
            trusts.
            #1879: the pill is a SIBLING of the band, not a child of it,
            and it is mounted here — before the band — so its controls keep
            the earlier position in the tab order they had while it was
            the band's second child. The band is `z-index: 30` over a
            `backdrop-filter`, which makes it a stacking context: a pill
            INSIDE it competes only with the band's other children, so it
            can neither paint over the navbar nor be raised out of the
            band by any z-index. Outside it, the pill's own level competes
            with the band's at the pane level, which is what "floating
            above the navbar" has to mean for it to mean anything.
            `mobileHeaderHidden` retracts the pill with the band, exactly
            as being its child used to: the band sliding out of view
            without the badge going with it would leave the badge floating
            over nothing. */}
        {teamFromUrl && selectedTeam ? (
          <div
            className={`os-agent-pill os-team-pill-strip ${mobileHeaderHidden ? 'os-agent-pill--retracted' : ''}`}
            data-testid="selected-agent-header"
            data-pill="agent"
            data-seat={resolvedHeaderSeat || undefined}
            data-pill-mode="group"
            data-empty="false"
            role="group"
            aria-label={`Channel: ${pillTop}`}
          >
            <h1 ref={identityTitleRef} className="os-team-pill-strip__channel">
              <button type="button" onClick={openPillEditor} title={`Edit channel: ${pillTop}`}>
                <span aria-hidden="true"># </span>{pillTop}
              </button>
            </h1>
            {groupMembers.length > 0 && <div className="os-team-pill-strip__members" tabIndex={0}
              role="group" aria-label={`Members of ${pillTop}; scroll horizontally`}
              data-testid="header-team-avatar" data-face-agent-id={teamChatMemberId || undefined}>
              {groupMembers.map((member) => {
                const active = member.id === teamChatMemberId || member.agentId === teamChatMemberId
                const name = member.name || member.id
                const recipient = selectedTeam?.members?.find(({ id }: { id: string }) =>
                  id === member.id || id === member.agentId)?.id
                const open = recipient && member.direct && props.onOpenFleetMember
                  ? () => props.onOpenFleetMember(recipient)
                  : undefined
                const inspect = recipient && !open && props.onInspectMember
                  ? () => props.onInspectMember(recipient)
                  : undefined
                const Item = open || inspect ? 'button' : 'span'
                const role = normalizeAgentRole(member.role)
                const roleLabel = role === 'default' ? '' : roleBadgeLabel(role)
                const working = Boolean(member.working) && memberMotion
                return (
                  <Item key={member.id} className="os-team-member-pill"
                    type={open || inspect ? 'button' : undefined} onClick={open ?? inspect}
                    aria-label={open ? `Open ${name} chat` : inspect ? `Inspect ${name}` : undefined}
                    data-testid="header-team-member-pill" data-member-id={member.id}
                    data-selected={active ? 'true' : 'false'}
                    title={[name, roleLabel, open ? '' : 'Direct chat unavailable'].filter(Boolean).join(' · ')}>
                    <RoleAvatarFrame role={role === 'default' ? undefined : role} kind="fleet">
                      <AgentAvatar src={seatAvatarSrc(member)}
                        agentId={member.agentId || member.id}
                        alt="" active={working} scopedActivity={working}
                        status={working ? 'working' : 'idle'} size={SEAT_AVATAR_SIZE}
                        gl={SEAT_AVATAR_GL} className="os-chat-header__avatar" />
                    </RoleAvatarFrame>
                    <span data-testid={active ? 'os-agent-pill-bottom' : undefined} data-pill-mode={active ? 'group' : undefined}>
                      {name}
                    </span>
                  </Item>
                )
              })}
            </div>}
          </div>
        ) : (
        <ConversationRoleDock agent={activeChatAgentId || selectedBlueprint || ''}
          conversation={props.conversationId || ''}
          eligible={Boolean(isApiAgent && !remoteFromUrl && !teamFromUrl && !isCliAgent && !props.taskOnly && !props.signInRequired)}
          candidates={(props.allPaletteAgents || []).filter((row: {kind:string})=>row.kind==='api')}
          Avatar={AgentAvatar} retracted={mobileHeaderHidden}
          notify={(message)=>props.addToast?.({type:'error',title:'Role bots',message})}>
        <div
          className={`os-agent-pill os-navbar-identity-card flex min-w-0 items-center ${mobileHeaderHidden ? 'os-agent-pill--retracted' : ''}`}
          data-testid="selected-agent-header"
          data-pill="agent"
          data-task-seat={props.taskOnly ? "true" : undefined}
          data-identity-mode={identityMode}
          data-seat={resolvedHeaderSeat || undefined}
          data-empty={pillEmpty ? 'true' : 'false'}
          data-pill-action={pillEmpty ? 'none' : 'open-agent-config'}
          /* #1706 §11 — the mode is explicit on the DOM, so "no wrong bottom
             label when switching sessions" is assertable without re-reading
             component state. */
          data-pill-mode={pillLabels.mode}
          role="group"
          aria-label={`Agent identity: ${pillTop}`}
          title={
            headerRoleLabel
              ? `${pillTop} · ${headerRoleLabel}`
              : pillTop
          }
          aria-disabled={pillEmpty || undefined}
          onClick={(event) => {
            if (sttListening || voiceNoteRecording) {
              event.stopPropagation()
              openVoiceHistory?.()
              return
            }
            openPillEditor()
          }}
        >
            {/* #528/#1362: a team without a declared roster used to render nothing
                here, so the navbar showed a bare name where a single agent gets
                an avatar. It now shows the group's membership — up to three
                member faces in a circle. The button form is only used when there
                is an agent to open generations *for* — otherwise a clickable
                control would lead nowhere. */}
            <button
                type="button"
                className="os-chat-header__avatar-btn shrink-0"
                aria-label={
                  teamFromUrl && !teamChatMemberId
                    ? `${pillLabel} team`
                    : `Open ${pillLabel} ${props.openAgentSettings && !teamFromUrl ? 'profile' : showAgentActivity && !teamFromUrl ? 'activity' : 'configuration'}`
                }
                {...(teamFromUrl && !teamChatMemberId
                  ? { 'aria-hidden': true as const, tabIndex: -1, disabled: true }
                  : props.openAgentSettings && !teamFromUrl ? {}
                  : { 'aria-haspopup': 'dialog' as const, 'aria-expanded': identityPane !== null })}
                data-testid={teamFromUrl ? 'header-team-avatar' : 'header-avatar-generations'}
                data-face-agent-id={teamFromUrl ? teamChatMemberId || undefined : undefined}
                onClick={(event) => {
                  event.stopPropagation()
                  if (sttListening || voiceNoteRecording) {
                    openVoiceHistory?.()
                    return
                  }
                  if (teamFromUrl && !teamChatMemberId) return
                  openPillEditor()
                }}
                // Right-click still opens the full editor.
                // Teams without a member pick stay disabled above.
                onContextMenu={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  if (teamFromUrl && !teamChatMemberId) return
                  if (selectedBlueprint) {
                    openAgentEditor({ agentId: pillAgentId, agentName: selectedAgentName })
                  }
                }}
              >
                  <AgentAvatar
                    src={
                      headerFaceAvatarSrc ??
                      (teamFromUrl || sharedCliSeatId ? undefined : seatAvatarSrc(selectedAgent))
                    }
                    agentId={headerFaceAgentId}
                    role={headerRole}
                    active={headerActive}
                    status={headerActive ? 'working' : 'idle'}
                    // The size tier and the WebGL decision are the seat
                    // contract (`lib/seatAvatar`), not this pane's opinion. This
                    // mount used to pass `size="lg"` + `gl`, so the same agent
                    // was 48px with a live 3D mesh here and 32px on the static
                    // SVG in the rail — one agent, two avatars.
                    size={SEAT_AVATAR_SIZE}
                    gl={SEAT_AVATAR_GL}
                    className="os-chat-header__avatar"
                  />
              </button>
            <div className="os-navbar-identity-text min-w-0 flex-1">
              {/* #678: the fade mask is truncation-gated — the name renders in
                  full whenever it fits (tablet/desktop give it the space), and
                  the fade engages only when the text is actually clipped. */}
              <h1
                ref={identityTitleRef}
                className="os-navbar-identity-label min-w-0 w-full text-base font-semibold tracking-tight"
                data-truncated="auto"
              >
                {nameEditing ? (
                  <span className="os-identity-rename-shell">
                    <span className="os-identity-name-measure" aria-hidden="true">{nameDraft || ' '}</span>
                  <input
                    type="text"
                    size={1}
                    className="os-identity-name-input block bg-transparent text-base font-semibold tracking-tight outline-none"
                    aria-label={`Rename ${pillName}`}
                    data-testid="os-identity-name-input"
                    // eslint-disable-next-line jsx-a11y/no-autofocus -- click-to-edit
                    autoFocus
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        e.stopPropagation()
                        void commitNameEdit()
                      } else if (e.key === 'Escape') {
                        e.preventDefault()
                        e.stopPropagation()
                        cancelNameEdit()
                      }
                    }}
                    onFocus={(e) => e.stopPropagation()}
                    onBlur={() => void commitNameEdit()}
                    onPaste={(e) => e.stopPropagation()}
                  />
                  </span>
                ) : canEditName ? (
                  <button
                    type="button"
                    className="os-identity-btn block w-full text-left"
                    aria-label={`Rename ${pillName}`}
                    data-testid="os-identity-name"
                    onClick={(e) => {
                      e.stopPropagation()
                      beginNameEdit()
                    }}
                  >
                    {pillTop}
                  </button>
                ) : pillEmpty ? (
                  // #1676: documented no-seat placeholder. A seat with no
                  // agent has nothing to rename, define, or configure, so the
                  // pill states the fact instead of rendering a dead control
                  // (or an empty pill that reads as a broken one).
                  <span
                    className="os-agent-pill__placeholder block w-full text-left"
                    data-testid="os-agent-pill-placeholder"
                  >
                    {pillLabel}
                  </span>
                ) : (
                  <button
                    type="button"
                    className="os-identity-btn block w-full text-left"
                    title={props.taskOnly ? pillTop : undefined}
                    aria-label={props.openAgentSettings && !teamFromUrl ? `Open ${pillTop} settings` : `Open ${pillTop} definition`}
                    onClick={(e) => {
                      e.stopPropagation()
                      if (props.openAgentSettings && !teamFromUrl) return props.openAgentSettings()
                      if (teamFromUrl) {
                        openTeamEditor({
                          teamId: teamFromUrl,
                          teamName: selectedTeam?.name || teamFromUrl,
                        })
                        return
                      }
                      openSettingsSheet({
                        section: 'definition',
                        definitionKind:
                          isExampleRole(headerRole) || isChiefOfStaff(headerRole) ? 'role' : 'blueprint',
                        definitionId: selectedBlueprint,
                        blueprintId: selectedBlueprint,
                      })
                    }}
                  >
                    {props.taskOnly ? <span className="os-task-seat-name">{pillTop}</span> : pillTop}
                  </button>
                )}
              </h1>
              {/* #1202 follow-up: the role badge sits directly under the agent
                  name as a slim, single-line pill. Role colour stays on
                  `.os-agent-role-badge` (AGENTS.md); `--slim` only trims its
                  geometry. Moving it out of the horizontal row also frees the
                  width the mobile name needs. */}
              {profileTitle && !teamFromUrl && !remoteFromUrl ? (
                <span
                  className="os-navbar-identity-title text-xs text-base-content/60 truncate"
                  data-testid="os-header-profile-title"
                  title={profileTitle}
                >
                  {profileTitle}
                </span>
              ) : null}
              {/* #1698 §A / #1706 §A: on a self / home seat the bottom label is
                  the OpenRig address `role@rig`. The role half is the existing
                  badge word (`ROLE_BADGE_LABELS`) so this reuses the one role
                  vocabulary instead of minting a second one, and the `@rig`
                  half rides INSIDE the badge — role colour therefore stays on
                  `.os-agent-role-badge` and nowhere else (AGENTS.md). No rig →
                  a bare role, never a dangling `@` (#1698 §A.2). */}
              {pillShowsRole ? (
                <span
                  className={`os-agent-role-badge os-agent-role-badge--slim os-agent-pill__address ${roleCssClass(headerRole)}`}
                  data-role={headerRole}
                  data-testid="os-header-role-badge"
                  data-pill-address={pillLabels.address}
                  title={`Role: ${headerRoleLabel}${pillLabels.rig ? ` @${pillLabels.rig}` : ''}`}
                >
                  {headerRoleLabel}
                  {pillLabels.rig ? (
                    <span className="os-agent-pill__rig" data-testid="os-agent-pill-rig">
                      {`${RIG_ADDRESS_SEPARATOR}${pillLabels.rig}`}
                    </span>
                  ) : null}
                </span>
              ) : null}
              {/* #1706 §B.5 / §C.8: a group's bottom label is the selected
                  member, a dedicated chat's is this chat's name. Neither may
                  render a role (#1706 §D.14), so this row is plain text in the
                  existing subtitle slot — one row, never a second line. An
                  unresolved member renders NO row rather than a wrong one. */}
              {pillLabels.mode !== 'role' && pillLabels.bottom ? (
                <span
                  className="os-navbar-identity-subtitle os-agent-pill__bottom"
                  data-testid="os-agent-pill-bottom"
                  data-pill-mode={pillLabels.mode}
                  title={pillLabels.bottom}
                >
                  {pillLabels.bottom}
                </span>
              ) : null}
            </div>
            {/* #2235: the active recording/history control is not hidden hover chrome. */}
            {(sttListening || voiceNoteRecording) ? (
              <div className="shrink-0 flex items-center">
                <button
                  type="button"
                  className="os-agent-pill__voice-btn btn btn-ghost btn-xs h-6 px-1.5 rounded-full flex items-center gap-1 border border-primary/40 bg-primary/10 text-primary hover:bg-primary/20 shrink-0"
                  aria-label="Voice transcription history"
                  data-testid="floating-avatar-badge-history"
                  title="Voice transcription history"
                  onClick={(e) => {
                    e.stopPropagation()
                    openVoiceHistory?.()
                  }}
                >
                  <span className="h-1.5 w-1.5 rounded-full bg-primary animate-pulse" aria-hidden="true" />
                  <span className="text-[10px] font-semibold uppercase tracking-wider">Voice</span>
                </button>
              </div>
            ) : null}
            <div ref={pillActionsRef} className="os-agent-pill__actions" data-testid="os-agent-pill-actions">
            {pillEdit ? (
              <div className="tooltip tooltip-bottom shrink-0 hidden sm:flex os-agent-pill__action" data-tip={pillEdit.tip}>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm btn-square os-navbar-edit-btn"
                  data-testid="os-agent-pill-edit"
                  aria-label={pillEdit.label}
                  onClick={(e) => {
                    e.stopPropagation()
                    if (pillEdit.target === 'team') {
                      openTeamEditor({
                        teamId: teamFromUrl,
                        teamName: selectedTeam?.name || teamFromUrl,
                      })
                      return
                    }
                    if (props.openAgentSettings) return props.openAgentSettings()
                    openAgentEditor({ agentId: pillEdit.agentId, agentName: pillEdit.agentName })
                  }}
                >
                  <Pencil className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            ) : null}
            </div>
        </div>
        </ConversationRoleDock>
        )}
        <header ref={bandRef} className={`os-chat-header gap-1.5 sm:gap-3 ${mobileHeaderHidden ? 'os-chat-header--hidden' : ''}`} data-mobile-hidden={mobileHeaderHidden ? 'true' : 'false'}>
          {/* The rail toggle takes the LEAD slot, a slim strip the identity no
              longer shares, so it never drifts toward the middle. It mirrors to
              the trailing slot when the rail is docked right — the toggle
              belongs to the rail's own edge. Desktop has no toggle: the rail is
              always docked there.

              #2118 dropped `flex-1` from it, and the free space it used to
              absorb now goes to `.os-chat-header__controls`'s own
              `margin-left: auto` (declared since #1879, and inert while this slot
              grew). The slot KEEPS `min-w-0` and `shrink`, which are what #1915
              depends on: on a phone the identity slot is what gives way so the
              controls keep their size. It no longer GROWS, because a slot that
              soaks every spare pixel holds the left group hard against the
              active cluster instead of on the left of it — and no auto margin on
              a sibling can move it while a sibling is still growing. */}
          <div
            className="os-chat-header__identity flex min-w-0 shrink items-center gap-2"
            data-testid="chat-header-lead"
          >
            {showRailToggle && railSide === 'left' ? railToggle : null}
            {props.onReturnToFleet && <button type="button"
              className="btn btn-ghost btn-square min-w-11 min-h-11"
              aria-label={`Return to ${props.fleetName}`} title={`Return to ${props.fleetName}`}
              onClick={props.onReturnToFleet}><ArrowLeft size={16} aria-hidden="true"/></button>}
          </div>
          {/* #2118: the context controls this seat cannot offer, parked on the
              LEFT of the active cluster. Mounted only when there is at least one,
              so the all-capable case renders exactly the row it always did.

              ORDER — Agent then Session, which is the order the two held inside
              the cluster. The reason is coupling rather than taste: a control's
              position must be a function of its OWN capability and never of its
              neighbour's. Stacking them would slide the Session control one slot
              left the moment the Agent capability was lost, which is the very
              coupling this change exists to remove.

              The agent picker's REMEDY (`Add agents in <remote>`) travels with
              the greyed control it belongs to: `NavbarAgentPicker` returns the
              pair as one fragment, and splitting it is not this header's to do.
              So the left group means "controls this seat cannot offer, and what
              to do about the ones that can be remedied" — which is why it is a
              named group rather than a row of anonymous greyed buttons. */}
          {passiveAgentNode ? (
            <div
              className="os-chat-header__passive"
              role="group"
              aria-label="Context controls this seat cannot offer"
              data-testid="chat-header-passive"
            >
              {passiveAgentNode}
            </div>
          ) : null}
          {/* #773: the navbar token meter was removed — the composer badge is
              the ONE canonical meter (server-reported, out/in/max shorthand).
              Two tallies with different sources disagreed.

              Everything left in here is usable with THIS seat. An unusable
              context control is mounted in the left group above, so a control
              the operator cannot press is never a member of the pack they scan
              for the ones they can. */}
          <div ref={clusterRef} className="os-chat-header__controls flex items-center shrink-0 gap-1 sm:gap-2">
            <div
              className="os-chat-header__tools flex items-center shrink-0 gap-1 sm:gap-2"
              role="toolbar"
              aria-label="Chat tools"
            >
              <div
                className="os-navbar-tools-panel flex items-center shrink-0 gap-1 sm:gap-2"
                data-testid="os-navbar-tools-panel"
              >
                <AuxActivityIndicator
                  tasks={auxTasks}
                  onCancel={(taskId: string) => {
                    requestAuxCancel(taskId)
                    wsRef.current?.send(JSON.stringify({ type: 'cancel_auxiliary', task_id: taskId }))
                  }}
                />
                {agentPickerUsable ? agentPickerNode : null}
                {sessionPickerUsable ? sessionPickerNode : null}
                {!props.taskOnly && props.preferenceHost && createPortal(<>
                {showAgentActivity && !props.openAgentSettings && pillAgentId && !teamFromUrl &&
                  <button type="button" onClick={() => setIdentityPane('activity')}>Agent activity</button>}
                {computerSupported && <div className="flex items-center justify-between"><span>Computer control</span><ComputerControlStub
                  agentId={activeChatAgentId}
                  agentName={selectedAgentName}
                  agentDetails={computerAgentId ? { id: computerAgentId } : null}
                  desktopPoolSupported={Boolean(computerSupported && computerAgentId)}
                  onManageDesktopPool={computerSupported && computerAgentId
                    ? () => openAgentEditor({ agentId: computerAgentId, agentName: selectedAgentName, section: 'desktop-pool' })
                    : undefined}
                  browserComputerAgentId={isApiAgent && !teamFromUrl && computerAgentId === selectedBlueprint
                    && (computerAgentId === 'chatbot' || computerAgentId === 'api_agent')
                    ? computerAgentId : undefined}
                  browserComputerCanStart={!!computerAgentId && assignedBlueprintId(computerAgentId) === computerAgentId}
                />
                </div>}
                </>, props.preferenceHost)}
              </div>
              {showRailToggle && railSide === 'right' ? railToggle : null}
            </div>
            {props.navigationRef && <div className="os-nav-slot" ref={props.navigationRef} />}
          </div>
        </header>
      </div>
      {identityPane === 'activity' && pillAgentId && !teamFromUrl ? (
        <AgentActivitySidepane
          key={activityAgentId || pillAgentId}
          agentId={activityAgentId}
          agentName={pillName}
          computerAgentId={computerSupported ? computerAgentId : undefined}
          onOpenComputer={computerSupported && computerAgentId ? () => {
            window.dispatchEvent(new CustomEvent(OPEN_COMPUTER_CONTROL_EVENT, { detail: { agentId: computerAgentId } }))
          } : undefined}
          onOpenRoutines={localAgentActivity && activityAgentId ? () => {
            closeIdentityPane()
            openAgentEditor({ agentId: activityAgentId, agentName: pillName, section: 'routines' })
          } : undefined}
          onVoiceChat={props.handleMic ? () => {
            closeIdentityPane()
            props.handleMic()
          } : undefined}
          suggestions={props.suggestionChips}
          suggestionDecision={props.suggestionDecision}
          suggestionsDisabled={props.chipsDisabled}
          onSuggestion={props.chooseGeneratedSuggestion ? (text) => {
            closeIdentityPane()
            props.chooseGeneratedSuggestion(text)
          } : undefined}
          onOpenSettings={() => setIdentityPane('settings')}
          onClose={closeIdentityPane}
        />
      ) : null}
      {identityPane === 'settings' && pillAgentId && !teamFromUrl ? (
        <AgentConfigSidepane
          agentId={pillAgentId}
          agentName={pillName}
          agentKind={agentKind ?? null}
          instructions={selectedAgent?.instructions ?? null}
          provider={selectedAgent?.provider ?? null}
          model={selectedAgent?.model ?? null}
          // REQ-866: effort is picked here because the composer control is
          // provider-only. The owner resolves the options from the seat's own
          // model ids; this header only forwards them, so the picker keeps no
          // second answer to "which effort is bound".
          effort={seatEffortBinding?.effort ?? null}
          effortOptions={seatEffortBinding?.variants}
          onEffortChange={setSeatEffort}
          workspaceEditable={workspaceFolderEditable === true}
          onClose={closeIdentityPane}
          onOpenAdvancedSettings={showAgentActivity ? () => {
            closeIdentityPane()
            openAgentEditor({ agentId: pillAgentId, agentName: pillName, section: 'advanced' })
          } : undefined}
        />
      ) : null}

    </>
  )
}
