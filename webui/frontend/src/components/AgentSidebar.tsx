import { activityReveal } from '../lib/activityContext'
import { fleetNavigationForSeat } from '../lib/fleetNavigation'
import { useManagedQuestionAgents } from '../lib/managedQuestions'
import { useDecisionAttention } from '../features/chat/useDecisionAttention'
import { folderRequestValue } from '../lib/agentFolder'
import { peekConversationIdForAgent } from '../lib/agentChat'
import { pageModalIsOpen } from '../lib/typingFocus'
import { RailSections } from './sidebar/RailSections'
import { cliKey, remoteKey, useSessionLabel } from '../lib/selectedSessionLabel'
import { createRowRenderers } from './sidebar/rowsRender'
import RailBulkBar from './RailBulkBar'
import {
  EMPTY_RAIL_SELECTION,
  selectRailRange,
  toggleRailSelection,
  type RailSelectionState,
} from '../features/sidebar/railSelection'
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ChartColumn,
  Plug,
  Calendar,
  MessagesSquare,
  ChevronRight,
  EyeOff,
  Menu,
  Search,
  Settings,
  Pin,
  PinOff,
  Trash2,
  Users,
  X,
} from 'lucide-react'
import {
  UNREAD_CHANGED_EVENT,
  loadUnreadAgentIds,
  markAgentRead,
  markAgentUnread,
} from '../lib/unreadAgents'
import {
  fetchBlueprints,
  fetchCliAgents,
  fetchDesignedAgents,
  fetchHerdrAgents,
  fetchRemotes,
  terminateCliRun,
  type RouterDesign,
} from '../lib/api'
import { useOptionalToast } from './DaisyUI'
import {
  CLI_PROCESS_STOPPED_TOAST,
  CLI_RUN_STATE_EVENT,
  cliRunStateFromEvent,
  notifyCliTerminated,
  peekCliRunning,
} from '../lib/cliRunState'
import {
  AGENT_ATTENTION_EVENT,
  NEEDS_APPROVAL_LABEL,
  approvalWaitFromEvent,
  peekApprovalWait,
} from '../lib/agentAttention'
import { useAgentTurns } from '../lib/agentTurns'
import AgentAvatar from './AgentAvatar'
import { AGENTS_SIDEBAR_ID } from './RailChrome'
import { OPEN_CREATE_ROOM_EVENT, RoomRail } from './RoomRail'
import {
  agentRole,
  isChiefOfStaff,
  roleBadgeLabel,
  roleCssClass,
  roleFromAgent,
} from '../lib/agentRoles'
import { isNonCatalogRailPinId, railSeatAgents } from '../lib/railSeats'
import { listRooms, ROOMS_QUERY_KEY } from '../lib/rooms'
import {
  HIDDEN_AGENTS_CHANGED_EVENT,
  hasHiddenAgentsStorage,
  hideAllAgentIds,
  loadHiddenAgentIds,
  loadOrSeedHiddenAgentIds,
  reconcileHiddenAgentIds,
} from '../lib/hiddenAgents'
import {
  defaultHostname,
  loadHostname,
  HOSTNAME_CHANGED_EVENT,
} from '../lib/hostname'
import {
  GENERATION_COMPLETE_EVENT,
  applyRailOrder,
  bumpRailIdToTop,
  generationCompleteAgentId,
  generationCompleteDetail,
  insertRailIdAfter,
  loadRailOrder,
  mergeRailOrder,
  moveRailId,
  moveRailIdAfter,
  peekRailDrag,
  saveRailOrder,
} from '../lib/railOrder'
import {
  FOCUS_AGENT_EVENT,
  NOTIFY_CHANGED_EVENT,
  chatHrefForRowId,
  loadNotifyAgentIds,
  maybeNotifyAgentTurn,
} from '../lib/agentNotifications'
import {
  BUMP_COMPLETED_EVENT,
  BUMP_SCOPE_EVENT,
  loadBumpCompleted,
  loadBumpScope,
  type BumpScope,
} from '../lib/settingsPrefs'
import {
  activeRailNavIndex,
  computeRailNavSequence,
  stepRailNav,
} from '../lib/railHotkeys'
// #1726: chat rows are DERIVED rail rows (an id that names the seat and the
// session), so they flow through the same order/section/menu machinery as
// every other row instead of a parallel list.
import {
  RAIL_CHAT_ROWS_EVENT,
  addRailChatRow,
  isRailChatRowId,
  loadRailChatRows,
  parseRailChatRowId,
  railChatRowId,
} from '../lib/railChatRows'
// #1740: Alt+Arrow reorder. `railReorderIntent` is the single gate for the
// gesture, mirroring the window navigation handler's guard so the two can
// never both claim a keypress. The pin-grid helpers describe Pinned as one
// more sibling scope, so a pinned tile reorders by the same rules.
import {
  RAIL_PIN_GRID_ID,
  movePinToAdjacentSection,
  moveToAdjacentSection,
  railReorderIntent,
  reorderWithinPinGrid,
  reorderWithinSection,
} from '../features/sidebar/railReorder'
import {
  PINNED_AGENTS_CHANGED_EVENT,
  excludePinnedFromList,
  hasPinnedAgentsStorage,
  loadOrSeedPinnedAgents,
  loadPinnedAgents,
  parseAgentDragPayload,
  savePinnedAgents,
  unpinAgent,
  type PinnedAgent,
} from '../lib/pinnedAgents'
import { relationForRoster } from '../lib/groupingTaxonomy'
import {
  experimentalStorageKey,
  GROUP_CHATS_IN_RAIL_CHANGED,
  hydrateExperimentalFlags,
  isExperimentalFeatureEnabled,
} from '../lib/experimentalFeatures'
import { hydrateRailPrefs, saveUserPrefs } from '../lib/userPrefs'
import {
  listAgentSessions,
  loadAllAgentSessions,
  SCALE_OUT_SESSIONS_EVENT,
  sessionHref,
  shouldOpenSessionPicker,
} from '../lib/scaleOutSessions'
import { agentLabel, defaultBlueprintId, isSupportAgent, SUPPORT_AGENT_ID } from '../lib/supportAgent'
import { seatHasSessions } from '../lib/seatCapabilities'
import { AGENT_CHAT_SESSIONS_EVENT } from '../lib/agentChatSessions'
import { ensureRailPreviewScope, getRailPreviewScope, subscribeRailPreviewScope, refreshRailPreviewScope, ownsRailPreview } from '../lib/railPreviewScope'
import { fetchAsOwner, readApiJson } from '../lib/api/client'
import type { RemotesListResponse } from '../lib/api/types'
import {
  bubbleThemeLayers,
  type BubbleThemeTarget,
} from '../lib/bubbleTheme'
import { formatRailTimestamp } from '../lib/chatTime'
import { fetchTeamRosters, parseTeamRosters, teamHideId, type TeamRoster } from '../lib/teamRosters'
import {
  fetchConfiguredRemotes,
  remoteDisplayName,
  remoteHideId,
  type RemoteEntry,
} from '../lib/remotesCatalog'
import { emptyArray } from '../lib/stableEmpty'
import {
  activeCliRailAgentId,
  activeRailId,
  herdrRowIdFromParams,
  railSelectionFromParams,
} from '../lib/railActive'
import { configuredRemotes, hermesProfileConnection, projectHermesConnections, preferredHermesProfile, isRemoteOpenEligible } from '../lib/remotes'
import { readNativeBotPreference } from '../lib/nativeBotPreference'
import { configuredCliNames, discoveredCliNames } from '../lib/cliAgents'
import SectionFolderDialog from './SectionFolderDialog'
import RemoteSessionsPopup, {isSwarmInstance} from './RemoteSessionsPopup'
import RailFeedbackItem from './RailFeedbackItem'
import UpdateChrome from './UpdateChrome'
import {
  CHAT_CONNECTION_EVENT,
  getChatConnection,
  type ChatConnectionStatus,
} from '../lib/chatConnection'
import {
  markStackWorking,
  orderedFacesByRecency,
  railTeamStackLayout,
  teamChatFaceStack,
  teamSidepaneStack,
} from '../lib/avatarStack'
import {
  defaultSessionForRemote,
  defaultSessionForTeam,
  sessionsForRemote,
  sessionsForTeam,
  shouldShowSelectAgent,
  stackFacesForRemote,
  stackFacesForTeam,
} from '../lib/sessionPicker'
import {
  AGENT_SETTINGS_CHANGED_EVENT,
  loadLocalNewChatPerTask,
} from '../lib/agentSettings'
import {
  REMOTE_HEALTH_CHANGED_EVENT,
  isRemoteOffline,
  startRemoteHealthPolling,
  syncRemoteHealthConfigurations,
  stopRemoteHealthPolling,
} from '../lib/remoteHealth' // #1196
import { stopTrackingSeatHealth, trackSeatHealth, type SeatRef } from '../lib/seatHealth' // #1658
import {
  AGENT_CONVERSATION_EVENT,
  activeTaskSessionCount,
} from '../lib/agentChat'
import { osSessionListState } from '../lib/agentSessions'
import {
  copyableConversationId,
  paneMenuItems,
  railMenuItems,
  sectionMenuItems,
  type RailMenuItemId,
} from '../lib/railContextMenu'
import {
  isAutoSectionId,
  isUnassignedSection,
  loadRailSections,
  moveAgentToSection,
  railMoveToDestinations,
  railSectionsHasContent,
  partitionRowsBySection,
  sectionFolder,
  sectionHasFolder,
  sectionIdForAgent,
  toggleSectionCollapsed,
  toggleSectionInternalOnly,
  UNASSIGNED_SECTION_ID,
  type RailSectionsState,
} from '../lib/railSections'
import {
  isRailIdDeleted,
  loadDeletedRailIds,
} from '../lib/deletedRailIds'
import { OPEN_BOT_PICKER_EVENT, VERIFIED_REMOTE_CONVERSATION_EVENT, openSearchPalette, type BotPickerRow, type HiddenRailRow } from './searchPaletteKernel'
import { isMacPlatform, searchShortcutLabel } from '../lib/keybindingTips'
import {
  AGENT_EDITS_CHANGED_EVENT,
} from '../lib/agentEdits'
import { AGENT_PROFILE_CHANGED_EVENT } from '../lib/agentProfile'
import { TEAM_EDITS_CHANGED_EVENT } from '../lib/teamEdits'
import { declaredRosterForTeam } from '../lib/declaredRoster'
import PersonaRoster from './PersonaRoster'
import {
  hopContinueTargets,
} from '../lib/cliSessionHop'
import { FALLBACK_CLIS } from '../lib/chatStatus'
import { OPEN_TEAM_COMPOSER_EVENT, TEAM_CREATED_EVENT } from './teamComposerKernel'
import { openSettingsSheet } from './settings/kernel'
import { OPEN_CALENDAR_EVENT, OPEN_PLUGINS_EVENT } from '../lib/chromeOverlay'
import { useCurrentAgent, isSwarmOwnedSeat } from '../lib/currentAgent'
import RailContextMenu from './RailContextMenu'
import RailSectionHeader, { RailSectionEmpty } from './RailSectionHeader'
import StackedAvatars from './StackedAvatars'
import GroupAvatar from './GroupAvatar'
import {
  MIN_RAIL_WIDTH,
  MAX_RAIL_WIDTH,
  COLLAPSED_RAIL_WIDTH,
} from '../lib/railResize'
import { SidebarConcealButton, SidebarExpandButton } from './SidepaneConceal'
import '../features/chat/workspace/instanceFooter.css'
import DisclosureChevron from './DisclosureChevron'
import RailRowSlot from './RailRowSlot'
// Mobile rail overflow: the tier that owns the rail's two mobile
// accommodations — the pinned grid's placement (consumed by `RailSections`) and
// the footer's collapsed/popout presentation. Declared in `responsivePrefs.ts`,
// which already owns this app's tiered rail preferences, so the breakpoint is the
// canonical `MOBILE_MAX_PX` rather than a width this component invented for
// itself.
import {
  RAIL_FOOTER_MODE_CHANGED_EVENT,
  loadRailFooterMode,
  useResponsivePref,
  type RailFooterMode,
  type ResponsivePref,
} from '../lib/responsivePrefs'
import {
  applySidePaneBottomLayoutAttribute,
  useSidePaneBottomLayout,
} from '../lib/sidePaneBottomLayoutPrefs'

// #856 slice 3: module-scope rail-row surface moved verbatim to
// features/sidebar/rows.ts; re-imported here so the component body and the
// './AgentSidebar' import surface are unchanged.
import {
  EMPTY_BLUEPRINTS,
  type AgentSidebarProps,
  type CliPickerState,
  type ContextMenuState,
  type NotifyOutcomeHint,
  type PickerState,
  type RailRow,
  type SectionMenuState,
  type SessionPickerState,
  type SidebarAgent,
  isApiRailAgent,
  isBlueprintRailAgent,
  isCliRailAgent,
  isHerdrAgent,
  isRemoteRailAgent,
  railSeatChatHref,
  sidebarHref,
  toSidebarCli,
  toSidebarCliName,
  toSidebarHerdr,
} from '../features/sidebar/rows'
import { useRailRowOps } from '../features/sidebar/useRailRowOps'
import { railMenuKindForRow, useRailMenuOpeners } from '../features/sidebar/useRailMenuOpeners'
import { useRailDragCommands } from '../features/sidebar/useRailDragCommands'
import { useRailMenuCommands } from '../features/sidebar/useRailMenuCommands'
import { useRailSessionCommands } from '../features/sidebar/useRailSessionCommands'
import { useRailReveal } from '../features/sidebar/useRailReveal'
import { sideAwarePopupAlign } from '../lib/railSide'
// #1692: one avatar contract. Both row builders below used to copy
// `agent.avatar_path` into a narrower prop, which silently dropped the other
// three spellings `lib/seatAvatar` owns — so a row that carries its face under
// `avatarSrc` / `avatar` / `src` showed the themed default in the Hidden-agents
// list and in the Add-bot menu while the rail row showed the real face.
import { seatAvatarSrc } from '../lib/seatAvatar'
import { BLUEPRINTS_STALE_TIME_MS } from '../lib/blueprintsCatalog'
import { useRailResize } from './sidebar/useRailResize'
import { useRailDrawerFocusReturn } from '../lib/railDrawerFocusReturn'
import type { AgentKind } from './AddAgentWizard'
import AddBotMenu from './AddBotMenu'
import DirectoryPickerModal from './DirectoryPickerModal'
import { RailOverlays } from './sidebar/RailOverlays'

const AgentCalendarView = lazy(() => import('./AgentCalendarView'))
const SessionPicker = lazy(() => import('./SessionPicker'))
const CliSessionPicker = lazy(() => import('./CliSessionPicker'))
const PluginsPopup = lazy(() => import('./PluginsPopup'))

function RailSettingsButton({ onOpen }: { onOpen?: () => void }) {
  return (
    <button
      type="button"
      className="os-rail-footer-btn os-rail-icon-badge flex w-full items-center gap-2 rounded-md px-1 py-1.5 text-sm text-base-content/60 hover:bg-base-300/30 hover:text-base-content"
      onClick={(event) => {
        const trigger = event.currentTarget
        onOpen?.()
        openSettingsSheet({ section: 'workspace', openNavigation: true, trigger })
      }}
      title="Settings"
      aria-label="Open settings"
      aria-haspopup="dialog"
      data-testid="os-rail-settings-button"
    >
      <Settings className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span className="os-settings-label">Settings</span>
    </button>
  )
}

export { OPEN_CALENDAR_EVENT }
export default function AgentSidebar({
  open = false,
  narrow = false,
  onClose,
  onPick,
  onOpenSearch,
  blueprints: propBlueprints,
  tabletDocked = false,
  onToggleTabletDock,
}: AgentSidebarProps) {
  useEffect(() => ensureRailPreviewScope(), [])
  const [, setSubagentsCollapsed] = useState(false)
  const [cliCollapsed, setCliCollapsed] = useState(false)
  const [remoteCollapsed, setRemoteCollapsed] = useState(false)
  const [apiCollapsed, setApiCollapsed] = useState(false)
  const [osCollapsed, setOsCollapsed] = useState(false)

  const pickOrClose = onPick ?? onClose
  const drawerHidden = Boolean(narrow && !open)
  const { pathname, state: navigationState } = useLocation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const decisionAgentIds = [...new Set([...(useDecisionAttention().agent_ids ?? []), ...useManagedQuestionAgents()])]
  const [searchParams] = useSearchParams()
  const onChat = pathname.startsWith('/chat') || pathname === '/'
  const selectedTeamId = onChat ? (searchParams.get('team') ?? '') : ''
  const selectedRemoteId = onChat ? (searchParams.get('remote') ?? '') : ''
  const selectedId = defaultBlueprintId(onChat ? searchParams.get('blueprint') : '')
  // #542: the rail's active state comes from the URL, not from `selectedId`
  // (which team/remote scopes used to blank out, so those pins could never
  // light up). `activeRail` carries the `team:` / `remote:` id shape the pins
  // and rows are stored under.
  // #1726: the session the URL names, if any. A chat row is the row the pane
  // is showing when this matches its own session, which is also why the seat
  // row stands down — the URL names a seat, but the operator is in a chat.
  const activeSessionId = onChat ? (searchParams.get('session') ?? '').trim() : ''
  const activeRail = onChat ? activeRailId(railSelectionFromParams(searchParams)) : ''
  const fleetRevealId = !selectedTeamId && !selectedRemoteId
    ? fleetNavigationForSeat(navigationState, activeRail)?.seatId
    : undefined
  const activityRevealId = !selectedTeamId && !selectedRemoteId && activeRail === selectedId &&
    activityReveal(navigationState, selectedId, activeSessionId) ? selectedId : undefined
  // #543: when the chat targets a herdr agent, that row is the active one.
  const activeHerdrRow = onChat ? herdrRowIdFromParams(searchParams) : ''
  // A `?blueprint=cli_agent&cli=<cli>` URL names a derived `<cli>_agent` row;
  // `activeRail` alone would only light the generic `cli_agent` seat.
  const activeCliRail = onChat ? activeCliRailAgentId(searchParams) : ''
  const [hiddenIds, setHiddenIds] = useState<string[] | null>(() =>
    hasHiddenAgentsStorage() ? loadHiddenAgentIds() : null,
  )
  const [deletedIds, setDeletedIds] = useState<string[]>(() => loadDeletedRailIds())
  const [deleteConfirm, setDeleteConfirm] = useState<ContextMenuState | null>(null)
  const [pins, setPins] = useState<PinnedAgent[]>(() => loadOrSeedPinnedAgents())
  const [pluginsOpen, setPluginsOpen] = useState(false)
  const [pluginsGlobal,setPluginsGlobal]=useState(false)
  const [calendarOpen, setCalendarOpen] = useState(false)
  const [remotesPopupOpen, setRemotesPopupOpen] = useState(false)
  const [remoteCatalogRevision,setRemoteCatalogRevision]=useState(0)
  const remoteCatalogOwner=useSyncExternalStore(subscribeRailPreviewScope,getRailPreviewScope,getRailPreviewScope)
  const remotesAnchorRef=useRef<HTMLElement|null>(null)
  /* Side pane bottom items — collapsed/expanded presentation.
   *
   * `bottomLayout` is the DECLARED per-tier answer (sidePaneBottomLayoutPrefs),
   * not a width read here, so "which tiers collapse the footer" has one owner
   * and the component cannot drift from it. When it is `'expanded'` the trigger
   * is never rendered and every row below is mounted exactly as it was — which
   * is why this is a conditional render of the rows and not a `hidden` wrapper:
   * a `hidden` ancestor still leaves its buttons in the tab order in some
   * engines and in jsdom, and a collapsed menu whose entries you can still Tab
   * onto is the "hidden tabbable control" the operator asked not to ship.
   * Unmounting is the only way to make the claim true. Settings stays outside
   * that group so the cog remains reachable while the hamburger is closed.
   *
   * The preference is read live rather than once, because it is an operator
   * setting (Aesthetics → Responsive & Viewport) and a rail that ignored a change
   * made two minutes ago would be a rail that cannot be configured. */
  const [railFooterModePref, setRailFooterModePref] = useState<ResponsivePref<RailFooterMode>>(
    () => loadRailFooterMode(),
  )
  useEffect(() => {
    const sync = () => setRailFooterModePref(loadRailFooterMode())
    window.addEventListener(RAIL_FOOTER_MODE_CHANGED_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(RAIL_FOOTER_MODE_CHANGED_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])
  const railFooterMode = useResponsivePref(railFooterModePref)
  const bottomLayout = useSidePaneBottomLayout()
  const compactFooter = bottomLayout === 'collapsed'
  const [footerMoreOpen, setFooterMoreOpen] = useState(false)
  const footerMoreRef = useRef<HTMLButtonElement | null>(null)
  const footerRef = useRef<HTMLDivElement | null>(null)

  /* Leaving the tier that owns the disclosure closes it. An open More that
     survived a rotate into tablet would leave that footer rendering rows for a
     state the trigger no longer describes — and `aria-expanded` is the whole
     contract of that control, so a stale one is a wrong one. */
  useEffect(() => {
    setFooterMoreOpen(false)
    setRemotesPopupOpen(false)
  }, [compactFooter])

  /* So does closing the drawer: reopening the rail on a phone starts from the
     compact footer rather than from a six-row wall the operator has to dismiss
     again. `open` is `true` unconditionally off the mobile tier, so this cannot
     fire where there is no disclosure. */
  useEffect(() => {
    if (!open) { setFooterMoreOpen(false); setRemotesPopupOpen(false) }
  }, [open])

  /* Escape closes and hands focus back to the trigger. The revealed rows are a
     menu of controls, so a keyboard user who opened it has to be able to put it
     back the way they found it without Tab-ing through every row it revealed —
     and returning focus is what stops the next Tab from starting somewhere
     else in the rail entirely. */
  useEffect(() => {
    applySidePaneBottomLayoutAttribute(
      document.documentElement,
      footerMoreOpen ? 'expanded' : bottomLayout,
    )
  }, [bottomLayout, footerMoreOpen])

  useEffect(() => {
    if (!footerMoreOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      // A modal dialog already consumes Escape. Closing the footer as well
      // pulls focus onto this toggle and fights that dialog's restore.
      if (pageModalIsOpen()) return
      setFooterMoreOpen(false)
      footerMoreRef.current?.focus()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [footerMoreOpen])

  /* A press outside the footer closes it. `pointerdown` and not `click`,
     because a press that BEGINS outside and ends inside — dragging a text
     selection back into the rail — must not count as a dismissal, and
     `pointerdown` fires before that can happen. The listener only exists while
     the menu is open, so an idle rail has no document listener at all, and the
     unmount path is the same cleanup. */
  useEffect(() => {
    if (!footerMoreOpen) return
    const panel = footerRef.current?.querySelector<HTMLElement>('.os-rail-footer-popout')
    const position = () => {
      const button = footerMoreRef.current?.getBoundingClientRect()
      if (!panel || !button) return
      panel.style.right = Math.max(6, Math.min(window.innerWidth - panel.offsetWidth - 6, window.innerWidth - button.right)) + 'px'
      panel.style.bottom = Math.max(6, window.innerHeight - Math.min(button.top, footerRef.current?.getBoundingClientRect().top ?? button.top) + 6) + 'px'
    }
    if (panel?.showPopover) {
      panel.setAttribute('popover','manual')
      panel.showPopover()
      position()
      window.addEventListener('resize', position)
    }
    panel?.querySelector<HTMLElement>('button:not(:disabled),a[href]')?.focus({ preventScroll: true })
    const onPointerDown = (event: Event) => {
      const target = event.target as Node | null
      if (!target) return
      if (footerMoreRef.current?.contains(target) || footerRef.current?.querySelector('.os-rail-footer-popout')?.contains(target)) return
      setFooterMoreOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('resize', position)
      if (panel?.isConnected && panel.hasAttribute('popover')) panel.hidePopover()
    }
  }, [footerMoreOpen])
  const [localWsStatus, setLocalWsStatus] = useState<ChatConnectionStatus>(() => getChatConnection())
  const [cliRunningIds, setCliRunningIds] = useState<Set<string>>(() => new Set())
  const [approvalWaitIds, setApprovalWaitIds] = useState<Set<string>>(() => new Set())
  const agentTurns = useAgentTurns()
  const toast = useOptionalToast()

  // The workspace menu is global. Agent composer plugin access remains
  // separately capability gated and must never grant tools to native seats.
  const currentAgent = useCurrentAgent()
  const agentPluginsSupported = currentAgent === null || isSwarmOwnedSeat(currentAgent)
  const openPlugins = useCallback((global=false) => {
    if (!global && !agentPluginsSupported) return
    setPluginsGlobal(global)
    setCalendarOpen(false)
    setPluginsOpen(true)
  }, [agentPluginsSupported])
  const openCalendar = useCallback(() => {
    setPluginsOpen(false)
    setCalendarOpen(true)
  }, [])

  useEffect(() => {
    const onOpenCalendar = () => openCalendar()
    window.addEventListener(OPEN_CALENDAR_EVENT, onOpenCalendar)
    return () => window.removeEventListener(OPEN_CALENDAR_EVENT, onOpenCalendar)
  }, [openCalendar])

  useEffect(() => {
    const onRunState = (event: Event) => {
      const detail = cliRunStateFromEvent(event)
      if (!detail) return
      setCliRunningIds((current) => {
        const next = new Set(current)
        if (detail.running) next.add(detail.agentId)
        else next.delete(detail.agentId)
        return next
      })
    }
    window.addEventListener(CLI_RUN_STATE_EVENT, onRunState)
    return () => window.removeEventListener(CLI_RUN_STATE_EVENT, onRunState)
  }, [])

  useEffect(() => {
    const onAttention = (event: Event) => {
      const detail = approvalWaitFromEvent(event)
      if (!detail) return
      setApprovalWaitIds((current) => {
        // Plain tool_status frames emit `waiting: false` for tools that never
        // waited, and they arrive continuously — bail out so the rail is not
        // re-rendered on every one of them.
        if (current.has(detail.agentId) === detail.waiting) return current
        const next = new Set(current)
        if (detail.waiting) next.add(detail.agentId)
        else next.delete(detail.agentId)
        return next
      })
    }
    window.addEventListener(AGENT_ATTENTION_EVENT, onAttention)
    return () => window.removeEventListener(AGENT_ATTENTION_EVENT, onAttention)
  }, [])

  useEffect(() => {
    const handleStatus = (event: Event) => {
      const customEvent = event as CustomEvent<ChatConnectionStatus>
      if (customEvent.detail) {
        setLocalWsStatus(customEvent.detail)
      }
    }
    window.addEventListener(CHAT_CONNECTION_EVENT, handleStatus)
    return () => {
      window.removeEventListener(CHAT_CONNECTION_EVENT, handleStatus)
    }
  }, [])

  useEffect(() => {
    const onHostnameChanged = (event: Event) => {
      const custom = event as CustomEvent<{ hostname?: string }>
      const updated = custom.detail?.hostname
      if (typeof updated === 'string') {
        setHostname(updated || defaultHostname())
      } else {
        setHostname(loadHostname())
      }
    }
    window.addEventListener(HOSTNAME_CHANGED_EVENT, onHostnameChanged)
    return () => window.removeEventListener(HOSTNAME_CHANGED_EVENT, onHostnameChanged)
  }, [])

  useEffect(() => {
    const onOpenPlugins = (event:Event) => openPlugins((event as CustomEvent<{scope?:string}>).detail?.scope==='global')
    window.addEventListener(OPEN_PLUGINS_EVENT, onOpenPlugins)
    return () => window.removeEventListener(OPEN_PLUGINS_EVENT, onOpenPlugins)
  }, [openPlugins])

  const localWsDown = localWsStatus === 'closed' || localWsStatus === 'failed'
  const [hostname, setHostname] = useState(() => loadHostname())
  const [menu, setMenu] = useState<ContextMenuState | null>(null)
  const [sectionMenu, setSectionMenu] = useState<SectionMenuState | null>(null)
  const [paneMenu, setPaneMenu] = useState<{ x: number; y: number } | null>(null)
  const [sectionState, setSectionState] = useState<RailSectionsState>(() => loadRailSections())
  const [editingSectionId, setEditingSectionId] = useState<string | null>(null)
  const [editingSectionName, setEditingSectionName] = useState('')
  // #2364: which section the working-Folder dialog is editing (null = closed).
  const [sectionFolderSectionId, setSectionFolderSectionId] = useState<string | null>(null)
  const [sectionDropId, setSectionDropId] = useState<string | null>(null)
  const [settingsTick, setSettingsTick] = useState(0)
  const [dropActive, setDropActive] = useState(false)
  const [listDropActive, setListDropActive] = useState(false)
  const [hideDropActive, setHideDropActive] = useState(false)
  const [binDragOver, setBinDragOver] = useState(false)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [picker, setPicker] = useState<PickerState | null>(null)
  const [, setEditsTick] = useState(0)
  const [dropTargetId, setDropTargetId] = useState<string | null>(null)
  const [railOrder, setRailOrder] = useState<string[]>(() => loadRailOrder())
  const [bumpCompleted, setBumpCompleted] = useState(() => loadBumpCompleted())
  const [bumpScope, setBumpScope] = useState<BumpScope>(() => loadBumpScope())
  const [sessionTick, setSessionTick] = useState(0)
  // #1726: bumped by the chat-row store's own event, so a chat created from
  // the row menu ("New session") and one created from "+ Add bot" land in the
  // sidepane through the SAME tick — that is what makes the two paths one.
  const [chatRowTick, setChatRowTick] = useState(0)
  const [sessionPicker, setSessionPicker] = useState<SessionPickerState | null>(null)
  const [cliPicker, setCliPicker] = useState<CliPickerState | null>(null)
  const menuRef = useRef<HTMLUListElement | null>(null)
  const longPressRef = useRef<{ timer: number | null; opened: boolean }>({
    timer: null,
    opened: false,
  })
  const hideDropDepth = useRef(0)
  const prefsHydrated = useRef(false)
  const skipPrefsSave = useRef(true)
  const [prefsReady, setPrefsReady] = useState(false)
  const isMac = isMacPlatform()
  const searchShortcut = searchShortcutLabel()
  const [addWizardOpen, setAddWizardOpen] = useState(false)
  const sessionsByAgent = useMemo(() => loadAllAgentSessions(), [sessionTick])
  // #1726: the chat rows the sidepane shows. `sessionTick` re-reads the
  // scale-out cache, so this reads the same store and the same tick — a chat
  // created in one surface cannot appear in the rail before it appears in the
  // picker.
  const chatRows = useMemo(() => loadRailChatRows(), [sessionTick, chatRowTick])
  const [unreadIds, setUnreadIds] = useState<string[]>(() => loadUnreadAgentIds())
  const [notifyIds, setNotifyIds] = useState<string[]>(() => loadNotifyAgentIds())
  // #546: the *outcome*, not a boolean. `permission !== 'granted'` collapsed
  // "blocked", "never asked" and "no API here" into one message that was only
  // correct for the first.
  const [notifyHint, setNotifyHint] = useState<NotifyOutcomeHint | null>(null)
  const currentTargetId = selectedTeamId || selectedRemoteId || selectedId
  const prevTargetRef = useRef(currentTargetId)

  useEffect(() => {
    const onNotifyChange = () => {
      setNotifyIds(loadNotifyAgentIds())
    }
    window.addEventListener(NOTIFY_CHANGED_EVENT, onNotifyChange)
    return () => window.removeEventListener(NOTIFY_CHANGED_EVENT, onNotifyChange)
  }, [])

  useEffect(() => {
    if (!notifyHint) return
    // #546: `never-asked` and `unsupported` carry an action (try again, or the
    // real reason), so they get longer on screen than the old 6s denial toast.
    const ttl = notifyHint.outcome === 'denied' ? 6000 : 15000
    const timer = window.setTimeout(() => setNotifyHint(null), ttl)
    return () => window.clearTimeout(timer)
  }, [notifyHint])

  useEffect(() => {
    const onFocusAgent = (event: Event) => {
      const agentId = (event as CustomEvent<{ agentId?: string }>).detail?.agentId
      if (!agentId) return
      navigate(chatHrefForRowId(agentId))
      onClose?.()
    }
    window.addEventListener(FOCUS_AGENT_EVENT, onFocusAgent)
    return () => window.removeEventListener(FOCUS_AGENT_EVENT, onFocusAgent)
  }, [navigate, onClose])

  useEffect(() => {
    const onUnreadChange = () => {
      setUnreadIds(loadUnreadAgentIds())
    }
    window.addEventListener(UNREAD_CHANGED_EVENT, onUnreadChange)
    window.addEventListener('storage', onUnreadChange)
    return () => {
      window.removeEventListener(UNREAD_CHANGED_EVENT, onUnreadChange)
      window.removeEventListener('storage', onUnreadChange)
    }
  }, [])

  useEffect(() => {
    if (currentTargetId && currentTargetId !== prevTargetRef.current) {
      prevTargetRef.current = currentTargetId
    }
  }, [currentTargetId])

  // #856 slice C: resize/dock state machine moved to sidebar/useRailResize.
  // #1683: `pins` is the rail's own canonical pinned-agents state (the same
  // list RailSections renders the pinned tile grid from), so the resize hook
  // reads the pin count from here rather than from a second source. It is the
  // conservative half of the truth: a pin that is currently hidden or deleted
  // renders no tile but still keeps the column detents, which can only make a
  // drag stiffer than it needs to be, never wobblier.
  const {
    railSide,
    railWidth,
    isResizing,
    isAvatarOnly,
    isCollapsed,
    concealSidebar,
    expandSidebar,
    handleResizeStart,
    handleResizeKeyDown,
  } = useRailResize({ narrow, onClose, pinnedCount: pins.length, minimumLabelledColumns: 2 })
  useEffect(() => {
    // #1726: the chat-row store announces its own writes (it is written from
    // two surfaces — the row menu's "New session" and "+ Add bot"), so the
    // sidepane has one subscription rather than two call-sites guessing when
    // to re-read.
    const onChatRowsChange = () => setChatRowTick((n) => n + 1)
    window.addEventListener(RAIL_CHAT_ROWS_EVENT, onChatRowsChange)
    return () => window.removeEventListener(RAIL_CHAT_ROWS_EVENT, onChatRowsChange)
  }, [])

  useEffect(() => {
    const onChange = () => {
      setSessionTick((n) => n + 1)
      // #507: any same-tab write to the canonical hidden-id store dispatches
      // HIDDEN_AGENTS_CHANGED_EVENT (the DOM `storage` event only fires in
      // *other* documents, never the tab that wrote). The `storage` listener
      // below is kept for cross-tab writes only.
      if (hasHiddenAgentsStorage()) {
        // Change-guarded: a stale echo must not dirty state (the store's own
        // write already notified it synchronously before this guard existed).
        const next = loadHiddenAgentIds()
        setHiddenIds((current) =>
          JSON.stringify(current ?? []) === JSON.stringify(next) ? current : next,
        )
      }
      // #1217: cross-tab / same-tab storage synchronization for pinned agents
      if (hasPinnedAgentsStorage()) {
        const nextPins = loadPinnedAgents()
        setPins((current) => {
          if (JSON.stringify(current) === JSON.stringify(nextPins)) return current
          skipPrefsSave.current = true
          return nextPins
        })
      }
    }
    window.addEventListener(SCALE_OUT_SESSIONS_EVENT, onChange)
    window.addEventListener(AGENT_CHAT_SESSIONS_EVENT, onChange)
    window.addEventListener(AGENT_CONVERSATION_EVENT, onChange)
    window.addEventListener(GENERATION_COMPLETE_EVENT, onChange)
    window.addEventListener(HIDDEN_AGENTS_CHANGED_EVENT, onChange)
    window.addEventListener(PINNED_AGENTS_CHANGED_EVENT, onChange)
    window.addEventListener('storage', onChange)
    return () => {
      window.removeEventListener(SCALE_OUT_SESSIONS_EVENT, onChange)
      window.removeEventListener(AGENT_CHAT_SESSIONS_EVENT, onChange)
      window.removeEventListener(AGENT_CONVERSATION_EVENT, onChange)
      window.removeEventListener(GENERATION_COMPLETE_EVENT, onChange)
      window.removeEventListener(HIDDEN_AGENTS_CHANGED_EVENT, onChange)
      window.removeEventListener(PINNED_AGENTS_CHANGED_EVENT, onChange)
      window.removeEventListener('storage', onChange)
    }
  }, [])

  useEffect(() => {
    const onEdits = () => setEditsTick((tick) => tick + 1)
    window.addEventListener(AGENT_EDITS_CHANGED_EVENT, onEdits)
    window.addEventListener(AGENT_PROFILE_CHANGED_EVENT, onEdits)
    window.addEventListener(TEAM_EDITS_CHANGED_EVENT, onEdits)
    return () => {
      window.removeEventListener(AGENT_EDITS_CHANGED_EVENT, onEdits)
      window.removeEventListener(AGENT_PROFILE_CHANGED_EVENT, onEdits)
      window.removeEventListener(TEAM_EDITS_CHANGED_EVENT, onEdits)
    }
  }, [])

  const blueprintsQuery = useQuery({
    queryKey: ['blueprints'],
    queryFn: fetchBlueprints,
    // #1867: the rail is the mount that remounts most, so this window is what
    // decides the steady-state GET rate for the whole SPA. See
    // `lib/blueprintsCatalog` for the value and the reasoning.
    staleTime: BLUEPRINTS_STALE_TIME_MS,
    retry: 1,
  })
  const teamsQuery = useQuery({
    queryKey: ['team-rosters'],
    queryFn: fetchTeamRosters,
    retry: 1,
  })
  const herdrQuery = useQuery({
    queryKey: ['herdr-agents'],
    queryFn: fetchHerdrAgents,
    retry: 1,
  })
  const remotesQuery = useQuery({
    queryKey: ['configured-remotes'],
    queryFn: fetchConfiguredRemotes,
    retry: 1,
  })
  const fullRemotesQuery = useQuery({
    queryKey: ['remotes-list'],
    queryFn: fetchRemotes,
    // #726: remotes change infrequently — share the 60s cache with ChatPage
    staleTime: 60_000,
  })
  const configuredRemotesList = useMemo(
    () => configuredRemotes(fullRemotesQuery.data),
    [fullRemotesQuery.data],
  )
  // Bind observations from the existing rail/Fleet poll to the successful
  // complete catalog. Never clear on a loading or failed read.
  useEffect(()=>{
    if(fullRemotesQuery.isSuccess&&!fullRemotesQuery.isError)syncRemoteHealthConfigurations(configuredRemotesList)
  },[configuredRemotesList,fullRemotesQuery.isSuccess,fullRemotesQuery.isError])
  // The footer is a new owner-bound navigation surface. Do not reuse the
  // unscoped legacy rail catalog or its request coalescer (both may contain
  // data from a previous named owner in this document).
  const ownerRemoteCatalog=useQuery({
    queryKey:['remotes-list','owner-footer',remoteCatalogOwner,remoteCatalogRevision],
    enabled:Boolean(remoteCatalogOwner),
    retry:false,gcTime:0,staleTime:0,
    queryFn:async({signal})=>{
      if(!remoteCatalogOwner||!ownsRailPreview(remoteCatalogOwner))throw new Error('Unverified account')
      const response=await fetchAsOwner('/v1/remotes/',{cache:'no-store',signal})
      const data=await readApiJson<RemotesListResponse>('/v1/remotes/',response)
      if(data.rail_cache_scope!==remoteCatalogOwner||!ownsRailPreview(remoteCatalogOwner))throw new Error('Remote catalog account changed')
      return data
    },
  })
  const ownerCatalogVerified=Boolean(remoteCatalogOwner&&ownsRailPreview(remoteCatalogOwner)&&
    ownerRemoteCatalog.isSuccess&&!ownerRemoteCatalog.isError&&!ownerRemoteCatalog.isFetching&&ownerRemoteCatalog.data?.rail_cache_scope===remoteCatalogOwner)
  const ownerRemotes=useMemo(()=>ownerCatalogVerified?configuredRemotes(ownerRemoteCatalog.data):[],[ownerCatalogVerified,ownerRemoteCatalog.data])
  const ownerCatalogState=!remoteCatalogOwner||ownerRemoteCatalog.isError?'error':ownerCatalogVerified?'ready':'loading'
  const cliQuery = useQuery({
    queryKey: ['cli-agents'],
    queryFn: fetchCliAgents,
    // #726: shares the same queryKey as ChatPage — coalesced, 60s fresh
    staleTime: 60_000,
  })
  // Designer-created Agent Router agents (router_designs.json). Fast feed —
  // /v1/agents/ would init the router blueprint (~55s) just to list them.
  const designsQuery = useQuery({
    queryKey: ['router-designs'],
    queryFn: fetchDesignedAgents,
    retry: 1,
    staleTime: 60 * 1000,
  })
  // Same key and options as RoomRail, so this observer shares that request.
  // Success, including an empty list, is the only state that may offer create.
  const roomsQuery = useQuery({
    queryKey: ROOMS_QUERY_KEY,
    queryFn: listRooms,
    staleTime: 30_000,
    retry: false,
  })
  const canCreateRoom = roomsQuery.isSuccess
  const designedAgents = useMemo<SidebarAgent[]>(
    () =>
      (designsQuery.data?.data ?? [])
        .filter((design: RouterDesign) => typeof design?.agent_id === 'string' && design.agent_id)
        .map((design: RouterDesign) => ({
          id: design.agent_id,
          object: 'blueprint' as const,
          name: design.name || design.agent_id,
          description: design.description || design.specialty || 'Designer-created agent.',
          abbreviation: null,
          required_mcp_servers: [],
          tags: [design.kind],
          installed: true,
          compiled: true,
          cli:
            typeof design.cli === 'string' && design.cli.trim()
              ? design.cli.trim()
              : null,
          kind: 'design' as const,
        })),
    [designsQuery.data],
  )
  const catalog = propBlueprints ?? blueprintsQuery.data?.data ?? EMPTY_BLUEPRINTS
  // `?? []` here would allocate a fresh array every render while the query is
  // empty, and `parseTeamRosters` returns fresh objects besides — so `teams`
  // would miss every memo and re-run every effect that lists it. Keyed on the
  // query data, which is the thing that actually changes.
  const teams = useMemo(() => parseTeamRosters(teamsQuery.data), [teamsQuery.data])
  const remotes = useMemo(
    () => remotesQuery.data ?? emptyArray<RemoteEntry>(),
    [remotesQuery.data],
  )
  const agents = useMemo<SidebarAgent[]>(() => {
    const fromBlueprints = railSeatAgents(catalog)
    const seen = new Set(fromBlueprints.map((a) => a.id))
    const fromRosters: SidebarAgent[] = []
    for (const roster of teams) {
      for (const member of roster.members) {
        if (member.kind === 'team' || seen.has(member.id)) continue
        if (!isChiefOfStaff(member.role) && member.id !== 'cos') continue
        seen.add(member.id)
        fromRosters.push({
          id: member.id,
          object: 'blueprint',
          name:
            (member.name && member.name.trim()) ||
            (member.id === 'cos' ? 'Chief of Staff' : member.id),
          description: 'Talks to any available team.',
          abbreviation: 'CoS',
          required_mcp_servers: [],
          tags: [],
          installed: true,
          compiled: true,
          role: 'chief_of_staff',
          rail: true,
        })
      }
    }
    // Saved pane IDs are not seats. Keep a single historical entry for
    // existing links until the configured provider supplies its own row.
    const herdr = configuredRemotesList.some(row => row.kind === 'herdr') ? [] :
      (herdrQuery.data?.data ?? []).slice(0, 1).map(toSidebarHerdr)
    const named = (cliQuery.data?.rail ?? []).map(toSidebarCli)
    // One row per discovered/configured CLI the wire rail does not already
    // name. The generic `cli_agent`/`api_agent` rows are skipped as coverage
    // sources (their `cli` is only a default pick), so a dedicated row is
    // still derived for the default CLI.
    const railCliCovered = new Set<string>()
    for (const row of cliQuery.data?.rail ?? []) {
      if (row.id === 'cli_agent') continue
      const nm = String(row.name ?? '').trim()
      if (nm) railCliCovered.add(nm)
      const c = String(row.cli ?? '').trim()
      if (c) railCliCovered.add(c)
    }
    const derivedCliNames = [
      ...new Set([...discoveredCliNames(cliQuery.data), ...configuredCliNames(cliQuery.data)]),
    ]
      .map((name) => name.trim())
      .filter((name) => name && !railCliCovered.has(name))
      .sort((a, b) => a.localeCompare(b))
    const derivedCli = derivedCliNames.map(toSidebarCliName)
    const namedIds = new Set([...named, ...derivedCli].map((a) => a.id))
    const fromBlueprintsNoCli = fromBlueprints.filter((a) => !namedIds.has(a.id) && a.id !== 'api_agent')
    // Designed (router) agents join the rail; skip ids a live row already owns.
    const designed = designedAgents.filter((a) => !seen.has(a.id) && !namedIds.has(a.id))
    const list = [
      ...fromRosters,
      ...fromBlueprintsNoCli,
      ...herdr,
      ...designed,
    ]
    const support = list.filter((a) => isSupportAgent(a))
    // Named api_agent comes from /v1/cli-agents/. Add-agent API customs stay
    // in the catalog with rail+kind and must not be dropped here (REQ-171B).
    const catalogApi = list.filter(
      (a) => (isApiRailAgent(a) || isBlueprintRailAgent(a)) && !isSupportAgent(a),
    )
    const rest = list.filter((a) => !isSupportAgent(a) && !isApiRailAgent(a))
    const merged = [...support, ...named, ...derivedCli, ...catalogApi, ...rest]
    const railRank = (a: SidebarAgent) => {
      if (isSupportAgent(a)) return 0
      if (isCliRailAgent(a)) return 1
      if (a.kind === 'design') return 2
      if (isApiRailAgent(a) || isBlueprintRailAgent(a)) return 2
      if (isChiefOfStaff(roleFromAgent(a))) return 3
      if (a.kind === 'subagent') return 5
      return 4
    }
    return merged.sort((a, b) => railRank(a) - railRank(b))
  }, [catalog, cliQuery.data, herdrQuery.data, teams, designedAgents, configuredRemotesList])
  const activeProvider = searchParams.get('cli') ||
    agents.find(row => row.id === selectedId && row.kind === 'cli')?.cli || ''
  const sessionSubtitle = useSessionLabel(selectedRemoteId
    ? remoteKey(selectedRemoteId, activeSessionId)
    : cliKey(selectedId, activeProvider, activeSessionId))
  const rosterById = useMemo(() => new Map(teams.map((r) => [r.id, r])), [teams])
  const childTeamIds = useMemo(() => {
    const ids = new Set<string>()
    for (const team of teams) {
      for (const member of team.members) {
        if (member.kind === 'team') ids.add(member.team_id || member.id)
      }
    }
    return ids
  }, [teams])
  const rootTeams = useMemo(
    () => teams.filter((team) => !childTeamIds.has(team.id)),
    [teams, childTeamIds],
  )
  const liveRowIds = useMemo(() => {
    const ids = new Set<string>()
    for (const agent of agents) ids.add(agent.id)
    for (const team of teams) {
      ids.add(teamHideId(team.id))
      ids.add(team.id)
    }
    for (const remote of remotes) {
      ids.add(remoteHideId(remote.id))
      ids.add(remote.id)
    }
    return ids
  }, [agents, teams, remotes])
  // #170: reconcile stale hide ids against the live rail (teams/agents/remotes
  // that no longer exist) so old server prefs can't keep rows hidden forever.
  // Pinned ids stay hideable. Skip reconciliation until ALL rail feeds
  // (blueprints, rosters, remotes, cli, herdr) settle so a mid-load drop can
  // neither flash rows visible nor persist a trimmed hide list to prefs.
  const railDataPending =
    !propBlueprints &&
    (blueprintsQuery.isPending ||
      teamsQuery.isPending ||
      remotesQuery.isPending ||
      cliQuery.isPending ||
      herdrQuery.isPending ||
      designsQuery.isPending)
  // `?? []` and `reconcileHiddenAgentIds` (a `filter`) both allocate a fresh
  // array per render, and this is in the dep list of ~15 memos/callbacks/effects
  // — including the two health polls, so the churn reached the network. Memoized
  // on the things that decide its contents; `pins` only contributes ids, so its
  // own array identity must not be a key or the memo would never hit.
  const resolvedPinnedIds = useMemo(() => pins.map((pin) => pin.id), [pins])
  const resolvedHiddenIds = useMemo(
    () =>
      railDataPending
        ? (hiddenIds ?? emptyArray<string>())
        : reconcileHiddenAgentIds(
            hiddenIds ?? loadOrSeedHiddenAgentIds(agents),
            liveRowIds,
            resolvedPinnedIds,
          ),
    [railDataPending, hiddenIds, agents, liveRowIds, resolvedPinnedIds],
  )

  useEffect(() => {
    if (hiddenIds !== null || blueprintsQuery.isPending) return
    setHiddenIds(loadOrSeedHiddenAgentIds(agents))
  }, [hiddenIds, blueprintsQuery.isPending, agents])

  /* #1705 — Ctrl/Shift multi-select with a visible outcome.
   *
   * The gesture model is the documented one (click = single, Ctrl/Cmd+click =
   * toggle, Shift+click = contiguous range from the anchor, Escape = clear,
   * Space = toggle from the keyboard); the RANGE order is read back from the
   * rendered DOM so "contiguous" means what the operator sees between the
   * anchor and the target — section grouping and seat kind included — rather
   * than a second ordering that could drift from the list. */
  const [multiSelection, setMultiSelection] = useState<RailSelectionState>(
    EMPTY_RAIL_SELECTION,
  )
  const railRootRef = useRef<HTMLElement | null>(null)
  const railBackdropRef = useRef<HTMLButtonElement | null>(null)
  useRailDrawerFocusReturn({
    overlayOpen: narrow && open && !tabletDocked,
    drawerHidden,
    drawerRef: railRootRef,
    backdropRef: railBackdropRef,
  })
  const railSelectableOrder = useCallback(() => {
    const root = railRootRef.current
    if (!root) return [] as string[]
    // Only the row roots: the pinned-tile grid and the per-row avatar glyphs
    // carry `data-agent-id` too and are not part of this selection.
    return Array.from(root.querySelectorAll('.os-agent-row[data-agent-id]'))
      .map((node) => node.getAttribute('data-agent-id') || '')
      .filter((id) => id.length > 0)
  }, [])
  const isRailRowSelected = useCallback(
    (id: string) => multiSelection.ids.includes(id),
    [multiSelection.ids],
  )
  const isRailRowSelectable = useCallback((id: string) => Boolean(id), [])
  const toggleRailRowSelection = useCallback((id: string) => {
    setMultiSelection((current) => toggleRailSelection(current, id))
  }, [])
  const selectRailRowRange = useCallback(
    (id: string) => {
      const order = railSelectableOrder()
      setMultiSelection((current) => selectRailRange(current, id, order))
    },
    [railSelectableOrder],
  )
  const clearMultiSelection = useCallback(() => setMultiSelection(EMPTY_RAIL_SELECTION), [])
  /* Escape clears wherever focus is. Capture phase, so a pane that stops
     propagation on Escape cannot swallow it, and never while the operator is
     typing (a form field owns Escape there). */
  useEffect(() => {
    if (multiSelection.ids.length === 0) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.isContentEditable ||
          ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
      ) {
        return
      }
      event.preventDefault()
      setMultiSelection(EMPTY_RAIL_SELECTION)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [multiSelection.ids.length])

  /* Bulk actions. Both reuse the SAME store writers the per-row context menu
     uses, so a bulk edit lands in localStorage through one code path — and the
     rail's existing debounced `flushPrefsSave` then PATCHes the same
     `favourites` / `hidden_agents` arrays to /v1/preferences/, which is how a
     single-row hide/pin already syncs. There is no separate bulk route. */
  const bulkHideSelected = useCallback(() => {
    const ids = multiSelection.ids
    if (ids.length < 1) return
    setHiddenIds((current) => hideAllAgentIds([...(current ?? resolvedHiddenIds), ...ids]))
    setMultiSelection(EMPTY_RAIL_SELECTION)
  }, [multiSelection.ids, resolvedHiddenIds, setHiddenIds])
  const bulkUnpinSelected = useCallback(() => {
    const ids = multiSelection.ids
    if (ids.length < 1) return
    const doomed = new Set(ids)
    setPins((current) => {
      const next = current.filter((pin) => !doomed.has(pin.id))
      if (next.length === current.length) return current
      savePinnedAgents(next)
      return next
    })
    setMultiSelection(EMPTY_RAIL_SELECTION)
  }, [multiSelection.ids, setPins])
  const bulkHiddenCount = useMemo(
    () => multiSelection.ids.filter((id) => resolvedHiddenIds.includes(id)).length,
    [multiSelection.ids, resolvedHiddenIds],
  )
  const bulkPinnedCount = useMemo(
    () => multiSelection.ids.filter((id) => pins.some((pin) => pin.id === id)).length,
    [multiSelection.ids, pins],
  )

  useEffect(() => {
    if (prefsHydrated.current || blueprintsQuery.isPending) return
    let cancelled = false
    void hydrateRailPrefs(agents).then((next) => {
      if (cancelled) return
      prefsHydrated.current = true
      skipPrefsSave.current = true
      setPins(next.pins)
      setHiddenIds(next.hidden)
      setHostname(next.hostnameOverride || defaultHostname())
      // #786: the server bag wins when it actually defines a layout; an
      // empty server default never clobbers this browser's local sections —
      // the debounced sync below pushes the local bag up instead.
      if (railSectionsHasContent(next.sections)) {
        setSectionState(next.sections as RailSectionsState)
      }
      setPrefsReady(true)
    })
    return () => {
      cancelled = true
    }
  }, [blueprintsQuery.isPending, agents])

  // #1041: content-addressed save guard. Two identities conspired into a
  // PATCH write-loop (~2.4/s → anon 429s): reconcileHiddenAgentIds() hands
  // this effect a fresh array every render, and each PATCH response is
  // echoed back via applyPrefsToLocal() → state churn → effect refires.
  // The signature is taken INSIDE the debounce so identity churn from
  // re-renders never cancels a legitimate pending save, and an echoed bag
  // (identical content) never re-saves.
  const lastPrefsSignature = useRef('')
  const pendingPrefsTimer = useRef<number | null>(null)

  const flushPrefsSave = useCallback(() => {
    if (!prefsReady) return
    const override =
      hostname.trim() === defaultHostname() ? '' : hostname.trim()
    const signature = JSON.stringify([pins, resolvedHiddenIds, override, sectionState])
    if (signature === lastPrefsSignature.current) return
    lastPrefsSignature.current = signature
    void saveUserPrefs({
      favourites: pins,
      hidden_agents: resolvedHiddenIds,
      hostname_override: override,
      // #786: sidepane layout syncs with the same debounce.
      rail_sections: sectionState,
    })
  }, [pins, resolvedHiddenIds, hostname, sectionState, prefsReady])

  useEffect(() => {
    if (!prefsReady) return
    if (skipPrefsSave.current) {
      skipPrefsSave.current = false
      return
    }
    const override =
      hostname.trim() === defaultHostname() ? '' : hostname.trim()
    const signature = JSON.stringify([pins, resolvedHiddenIds, override, sectionState])
    if (signature === lastPrefsSignature.current) return

    if (pendingPrefsTimer.current !== null) {
      window.clearTimeout(pendingPrefsTimer.current)
    }
    pendingPrefsTimer.current = window.setTimeout(() => {
      pendingPrefsTimer.current = null
      flushPrefsSave()
    }, 300)

    return () => {
      if (pendingPrefsTimer.current !== null) {
        window.clearTimeout(pendingPrefsTimer.current)
        pendingPrefsTimer.current = null
      }
    }
  }, [pins, resolvedHiddenIds, hostname, sectionState, prefsReady, flushPrefsSave])

  useEffect(() => {
    const onBeforeUnload = () => {
      if (pendingPrefsTimer.current !== null) {
        window.clearTimeout(pendingPrefsTimer.current)
        pendingPrefsTimer.current = null
        flushPrefsSave()
      }
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    window.addEventListener('pagehide', onBeforeUnload)
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload)
      window.removeEventListener('pagehide', onBeforeUnload)
    }
  }, [flushPrefsSave])

  useEffect(() => {
    const onSettings = () => setSettingsTick((n) => n + 1)
    window.addEventListener(AGENT_SETTINGS_CHANGED_EVENT, onSettings)
    // #1196: remote health is a shared store now — a probe finishing re-renders
    // the rows so offline dots appear/disappear without a poll of their own.
    window.addEventListener(REMOTE_HEALTH_CHANGED_EVENT, onSettings)
    return () => {
      window.removeEventListener(AGENT_SETTINGS_CHANGED_EVENT, onSettings)
      window.removeEventListener(REMOTE_HEALTH_CHANGED_EVENT, onSettings)
    }
  }, [])

  // #1196: the sidebar starts the shared health poll once remotes are known.
  // Two effects, deliberately, for the same reason as the seat poll below:
  // publishing the ids belongs to the id list (the store decides from what
  // CHANGED in the list whether that is worth traffic, so a `remotes` poll
  // handing over a fresh array with the same ids costs nothing), and owning
  // the poll's lifetime belongs to the rail's lifetime. A cleanup on the list
  // effect would release and re-acquire on every `remotes` poll.
  useEffect(() => {
    startRemoteHealthPolling(
      remotes.map((r) => r.id),
      'sidebar',
    )
  }, [remotes])
  // Without this the rail's subscription outlives the rail.
  useEffect(() => () => stopRemoteHealthPolling('sidebar'), [])

  // #507: Hide and Unhide are inverses for every rail kind — the old
  // force-visible exemption for CLI/API seats (#321/#621) turned Hide into a
  // silent no-op that no UI could undo. canHideAgent() is now the single
  // policy: any rail row is hideable, and a hidden CLI/API seat lands in the
  // Hidden tail like any other.
  const visibleAgents = useMemo(
    () =>
      agents.filter(
        (agent) =>
          !isRailIdDeleted(agent.id, deletedIds) &&
          (agent.id === fleetRevealId || agent.id === activityRevealId || !resolvedHiddenIds.includes(agent.id)),
      ),
    [agents, resolvedHiddenIds, deletedIds, fleetRevealId, activityRevealId],
  )
  const hiddenAgents = useMemo(
    () =>
      agents.filter(
        (agent) =>
          !isRailIdDeleted(agent.id, deletedIds) &&
          resolvedHiddenIds.includes(agent.id),
      ),
    [agents, resolvedHiddenIds, deletedIds],
  )

  // #1658 follow-up: one health verdict for every seat kind, so a dead agent
  // is labelled broken wherever its name appears (rail rows, pickers, composer,
  // navbar). `trackSeatHealth` owns the 60s poll and is idempotent; the seat
  // list is rebuilt from what the rail already renders, so nothing is probed
  // that the operator cannot see.
  //
  // Two effects, deliberately. Publishing the seats belongs to the seat list:
  // the store decides from the *set* of `kind:seat_id` keys whether that is a
  // change worth traffic, so a new array with the same seats costs nothing.
  // Owning the poll's lifetime belongs to the rail's lifetime, and must not
  // re-run per rebuild — a cleanup on the list effect would unsubscribe and
  // resubscribe on every `remotes` poll, which is the burst this replaces.
  useEffect(() => {
    const seats: SeatRef[] = []
    for (const row of remotes) {
      if (row.id) seats.push({ kind: 'remote', seatId: row.id })
    }
    for (const agent of [...visibleAgents, ...hiddenAgents]) {
      if (isCliRailAgent(agent)) {
        seats.push({ kind: 'cli', seatId: agent.id, cli: (agent as { cli?: string }).cli })
      } else {
        seats.push({ kind: 'api', seatId: agent.id })
      }
    }
    trackSeatHealth(seats)
  }, [remotes, visibleAgents, hiddenAgents])

  // The interval must not outlive the rail: nothing else calls
  // `stopTrackingSeatHealth`, so without this a closed sidebar keeps polling.
  useEffect(() => () => stopTrackingSeatHealth(), [])
  const [showGroupChats, setShowGroupChats] = useState(
    () => isExperimentalFeatureEnabled('group_chats_in_rail'),
  )
  useEffect(() => {
    const sync = () => setShowGroupChats(isExperimentalFeatureEnabled('group_chats_in_rail'))
    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key === experimentalStorageKey('group_chats_in_rail')) sync()
    }
    window.addEventListener(GROUP_CHATS_IN_RAIL_CHANGED, sync)
    window.addEventListener('storage', onStorage)
    void hydrateExperimentalFlags()
    return () => {
      window.removeEventListener(GROUP_CHATS_IN_RAIL_CHANGED, sync)
      window.removeEventListener('storage', onStorage)
    }
  }, [])
  const showRoster = useCallback(
    (team: TeamRoster) => showGroupChats || relationForRoster(team) !== 'concurrent',
    [showGroupChats],
  )
  const visibleTeams = useMemo(
    () =>
      teams.filter(
        (team) =>
          showRoster(team) &&
          // #687: team rows answer ONLY to their namespaced rail id
          // (team:<id>). A bare-id delete belongs to an agent seat — honoring
          // it here too is how deleting one agent made a same-id team
          // disappear (1 delete removed >1 seat).
          !isRailIdDeleted(teamHideId(team.id), deletedIds) &&
          !resolvedHiddenIds.includes(teamHideId(team.id)),
      ),
    [teams, resolvedHiddenIds, deletedIds, showRoster],
  )
  const visibleRootTeams = useMemo(
    () =>
      rootTeams.filter(
        (team) =>
          showRoster(team) &&
          // #687: namespaced rail id only — see visibleTeams.
          !isRailIdDeleted(teamHideId(team.id), deletedIds) &&
          !resolvedHiddenIds.includes(teamHideId(team.id)),
      ),
    [rootTeams, resolvedHiddenIds, deletedIds, showRoster],
  )
  const hiddenTeams = useMemo(
    () =>
      teams.filter(
        (team) =>
          showRoster(team) &&
          // #687: namespaced rail id only — see visibleTeams.
          !isRailIdDeleted(teamHideId(team.id), deletedIds) &&
          resolvedHiddenIds.includes(teamHideId(team.id)),
      ),
    [teams, resolvedHiddenIds, deletedIds, showRoster],
  )
  const visibleRemoteMembers = useMemo(() => remotes.filter(remote =>
    isRemoteOpenEligible(remote) &&
    !isRailIdDeleted(remoteHideId(remote.id), deletedIds) &&
    !resolvedHiddenIds.includes(remoteHideId(remote.id))
  ), [remotes, resolvedHiddenIds, deletedIds])
  // One server row; retain actual pin and profile IDs (never rewrite stored
  // favorites). A pin is an identity shortcut, but opening the connection
  // restores the last explicitly chosen member.
  const visibleRemotes = useMemo(() => projectHermesConnections(visibleRemoteMembers, group =>
    group.members.find(row=>pins.some(pin=>pin.id===remoteHideId(row.id)))?.id || group.anchor
  ).map(remote=>{
    const group=hermesProfileConnection(visibleRemoteMembers,remote.id)
    const all=hermesProfileConnection(remotes,remote.id)
    return group && all ? {...remote,profileIds:group.members.map(x=>x.id),
      routeProfileId:preferredHermesProfile(group,selectedRemoteId,readNativeBotPreference(getRailPreviewScope(),all.anchor)?.id||'')} : remote
  }), [visibleRemoteMembers,remotes,pins,selectedRemoteId])
  const instances = ownerRemotes.filter(isSwarmInstance)
  const instance = instances.find(remote => remote.id === selectedRemoteId)
  const instanceTitle = instance?.title || (selectedRemoteId&&!ownerCatalogVerified?'Instance unverified':hostname||defaultHostname())
  // An IP is an endpoint, not a readable workspace name. Keep it intact in
  // the native picker and tooltip without spending the rail on a partial IP.
  const compactTitle = /^(?:\d+\.){3}\d+$/.test(instanceTitle) || instanceTitle.includes(':')
    ? 'Swarm' : instanceTitle.split('.')[0]
  const hiddenRemotes = useMemo(
    () =>
      remotes.filter(
        (remote) =>
          isRemoteOpenEligible(remote) &&
          // #687: namespaced rail id only — see visibleRemotes.
          !isRailIdDeleted(remoteHideId(remote.id), deletedIds) &&
          resolvedHiddenIds.includes(remoteHideId(remote.id)),
      ),
    [remotes, resolvedHiddenIds, deletedIds],
  )
  const hiddenCount = hiddenAgents.length + hiddenTeams.length + hiddenRemotes.length
  // #549: the badge counts agents + teams + remotes, but the palette's universe
  // is recipe rows only — so a hidden team, remote or CLI/herdr seat counted and
  // was never listed. Hand the palette the rows it cannot derive, and the
  // reconciled id list the badge itself used.
  const hiddenRailRows = useMemo<HiddenRailRow[]>(() => {
    const rows: HiddenRailRow[] = []
    for (const team of hiddenTeams) {
      rows.push({
        id: teamHideId(team.id),
        name: team.name || team.id,
        description: team.description || 'Team hidden from the rail',
        href: `/chat?team=${encodeURIComponent(team.id)}`,
        tab: 'Agents',
      })
    }
    for (const remote of hiddenRemotes) {
      rows.push({
        id: remoteHideId(remote.id),
        name: remote.title,
        description: remoteDisplayName(remote) || 'Remote hidden from the rail',
        href: `/chat?remote=${encodeURIComponent(remote.id)}`,
        tab: 'Agents',
      })
    }
    for (const agent of hiddenAgents) {
      rows.push({
        id: agent.id,
        name: agentLabel(agent),
        description: agent.description || 'Agent hidden from the rail',
        href: railSeatChatHref(agent.id),
        avatarPath: seatAvatarSrc(agent),
        tab: 'Agents',
      })
    }
    return rows
  }, [hiddenTeams, hiddenRemotes, hiddenAgents])
  const visibleCount = visibleAgents.length + visibleTeams.length + visibleRemotes.length
  const loadingList = !propBlueprints && blueprintsQuery.isPending && teamsQuery.isPending
  const loadFailed = blueprintsQuery.isError && teamsQuery.isError && visibleCount === 0
  /* #736: product-modes gating is retired — surfaces are always-on if
     configured. Every group renders from the payloads alone. */
  const supportAgents = visibleAgents.filter((agent) => isSupportAgent(agent))
  const cliAgents = visibleAgents.filter((agent) => isCliRailAgent(agent))
  const apiAgents = visibleAgents.filter((agent) => isApiRailAgent(agent))
  const otherAgents = visibleAgents.filter((agent) => {
    if (isSupportAgent(agent) || isCliRailAgent(agent) || isApiRailAgent(agent)) return false
    return true
  })
  const catalogRows = useMemo<RailRow[]>(() => {
    const supportRows: RailRow[] = supportAgents.map((agent) => ({
      kind: 'agent',
      id: agent.id,
      agent,
    }))
    const cliRows: RailRow[] = cliAgents.map((agent) => ({
      kind: 'agent',
      id: agent.id,
      agent,
    }))
    const apiRows: RailRow[] = apiAgents.map((agent) => ({
      kind: 'agent',
      id: agent.id,
      agent,
    }))
    const teamRows: RailRow[] = visibleRootTeams.map((team) => ({
      kind: 'team',
      id: teamHideId(team.id),
      team,
    }))
    const remoteRows: RailRow[] = visibleRemotes.map((remote) => ({
      kind: 'remote',
      id: remoteHideId(remote.id),
      remote,
    }))
    const otherRows: RailRow[] = otherAgents.map((agent) => ({
      kind: 'agent',
      id: agent.id,
      agent,
    }))
    /* #1726: chat rows are ordinary `RailRow`s with a distinct rail id, so
     * `applyRailOrder`, `partitionRowsBySection`, the kind buckets, the
     * Move-to submenu and the renderers all handle them with no special case
     * at the rail level. They are placed directly after the seat they belong
     * to (the flat order is applied on top), a chat whose seat is gone or
     * hidden is dropped rather than rendered as an orphan, and a chat never
     * enters `agents` — so it cannot be pinned, duplicated, or offered by
     * "+ Add bot". */
    const seatById = new Map(
      [...supportAgents, ...cliAgents, ...apiAgents, ...otherAgents].map((agent) => [
        agent.id,
        agent,
      ]),
    )
    const chatsBySeat = new Map<string, RailRow[]>()
    for (const chat of chatRows) {
      const seat = seatById.get(chat.agentId)
      if (!seat) continue
      if (resolvedHiddenIds.includes(chat.agentId)&&(chat.agentId!==activityRevealId||chat.sessionId!==activeSessionId)) continue
      /* The chat rides ON ITS OWN ROW, tagged via `railChat` on the row's agent
       * object. It is NOT a seat-keyed lookup: a lookup would also hand the
       * chat to the seat's own row, and one of the two would then be wearing
       * the other's identity — which is how the first attempt at this silently
       * deleted the seat row. #1709's "one row per seat" stays literally true:
       * the seat row is still there, still carries the stacked session faces,
       * and still owns the active state; the chat is a second row beside it. */
      /* The chat's NAME comes from Django, not from this cache. `railChatRows` is
       documented as a best-effort local cache, and it is written once — at the
       moment the chat is created, when the session has no title yet. The
       retitle that names a chat after its first exchange therefore never
       arrives, and the row would read "New chat" for the life of the thread.
       So the canonical session's title wins where there is one, and the cached
       title stays as the fallback for a seat the session list has not caught
       up with — a stale cache must not blank a row, only ever fail to improve
       it. Nothing is written back here: the cache is refreshed by the surface
       that owns it, not by a reader. */
      const canonicalTitle = sessionsByAgent[chat.agentId]?.find(
        (session) => session.id === chat.sessionId,
      )?.title
      const chatAgent = {
        ...seat,
        railChat: canonicalTitle ? { ...chat, title: canonicalTitle } : chat,
      } as typeof seat
      const row: RailRow = { kind: 'agent', id: chat.id, agent: chatAgent }
      const bucket = chatsBySeat.get(chat.agentId)
      if (bucket) bucket.push(row)
      else chatsBySeat.set(chat.agentId, [row])
    }
    const seatRows: RailRow[] = [
      ...supportRows,
      ...cliRows,
      ...apiRows,
      ...teamRows,
      ...remoteRows,
      ...otherRows,
    ]
    const withChats: RailRow[] = []
    for (const row of seatRows) {
      withChats.push(row)
      for (const chat of chatsBySeat.get(row.id) ?? []) withChats.push(chat)
    }
    return excludePinnedFromList(
      withChats,
      pins.filter(pin=>!(pin.id===activityRevealId&&resolvedHiddenIds.includes(pin.id))),
    )
  }, [
    supportAgents,
    cliAgents,
    apiAgents,
    visibleRootTeams,
    visibleRemotes,
    otherAgents,
    pins,
    chatRows,
    resolvedHiddenIds,
    sessionsByAgent,activityRevealId,activeSessionId,
  ])
  const orderedRows = useMemo(
    () => applyRailOrder(catalogRows, railOrder),
    [catalogRows, railOrder],
  )
  // #1714: the synthetic kind buckets only harvest Unassigned. A row a user
  // explicitly filed into a custom section honours that membership and stays
  // put, so custom sections keep working exactly as before.
  //
  // This is the ONE definition of "which auto section claims this row", shared
  // with the Move-to submenu below. It used to live inline in the `sectionBlocks`
  // memo, which is why the menu could not know about the auto sections at all:
  // it read `state.sections` instead, and `os` / `remote` / `cli` / `api` /
  // `subagents` are not in that bag. Hoisted so both surfaces agree by
  // construction.
  const autoSectionOfRow = useCallback(
    (row: RailRow, dynamicIds: Set<string>): string | null => {
      // Open Swarm instances (`kind: swarm`) get their own "OS" block; every
      // other remote stays under "Remote".
      if (row.kind === 'remote') {
        // `impl` is a legacy alias the old inline `remoteKindOf` read off an
        // untyped shape; `RemoteEntry` declares `kind` and `id`.
        const remoteKind = String(row.remote?.kind || row.remote?.id || '')
          .trim()
          .toLowerCase()
        return remoteKind === 'swarm' ? 'os' : 'remote'
      }
      if (row.kind !== 'agent') return dynamicIds.has(row.id) ? 'subagents' : null
      // Kind precedence: a remote-impl seat is Remote even if it also carries
      // an api-shaped id; a CLI seat bound to a remote endpoint stays CLI.
      if (isRemoteRailAgent(row.agent)) return 'remote'
      if (isCliRailAgent(row.agent)) return 'cli'
      if (isApiRailAgent(row.agent)) return 'api'
      return dynamicIds.has(row.id) ? 'subagents' : null
    },
    [],
  )

  const sectionBlocks = useMemo(() => {
    const baseBlocks = partitionRowsBySection(orderedRows, sectionState)
    // #2558: spawned helpers never occupy the rail, so the dynamic-id set
    // stays empty and no Subagents section is synthesised.
    const dynamicIds = new Set<string>()
    const osRows: RailRow[] = []
    const remoteRows: RailRow[] = []
    const cliRows: RailRow[] = []
    const apiRows: RailRow[] = []

    const updatedBlocks = baseBlocks.map((block) => {
      if (block.id !== UNASSIGNED_SECTION_ID) return block
      const standardRows: RailRow[] = []
      for (const row of block.rows) {
        const bucket = autoSectionOfRow(row, dynamicIds)
        if (bucket === 'os') osRows.push(row)
        else if (bucket === 'remote') remoteRows.push(row)
        else if (bucket === 'cli') cliRows.push(row)
        else if (bucket === 'api') apiRows.push(row)
        else standardRows.push(row)
      }
      return { ...block, rows: standardRows }
    })

    // OS / Remote / CLI / API lead the list; existing sections and Unassigned
    // keep their relative order underneath.
    const kindBlocks = (
      [
        { id: 'os', name: 'OS', collapsed: osCollapsed, rows: osRows },
        { id: 'remote', name: 'Remote', collapsed: remoteCollapsed, rows: remoteRows },
        { id: 'cli', name: 'CLI', collapsed: cliCollapsed, rows: cliRows },
        { id: 'api', name: 'API', collapsed: apiCollapsed, rows: apiRows },
      ] as Array<{
        id: string
        name: string
        collapsed: boolean
        rows: RailRow[]
      }>
    )
      .filter((block) => block.rows.length > 0)
      .map((block) => ({ ...block, custom: false }))
    updatedBlocks.splice(0, 0, ...kindBlocks)

    return updatedBlocks
  }, [
    orderedRows,
    sectionState,
    autoSectionOfRow,
    cliCollapsed,
    remoteCollapsed,
    apiCollapsed,
    osCollapsed,
  ])
  const visibleRowIds = useMemo(() => orderedRows.map((row) => row.id), [orderedRows])

  // #1714: the section block each row is rendered under, derived from the very
  // blocks the rail renders. The Move-to submenu reads this so its list is a
  // subset of the visible sections BY CONSTRUCTION — the old code rebuilt the
  // list from `sectionState.sections` and silently dropped every auto section.
  const autoSectionByRowId = useMemo(() => {
    const map = new Map<string, string>()
    for (const block of sectionBlocks) {
      for (const row of block.rows) {
        map.set(row.id, block.id)
      }
    }
    return map
  }, [sectionBlocks])
  const knownRailIds = useMemo(() => new Set(agents.map((agent) => agent.id)), [agents])
  const catalogById = useMemo(() => new Map(catalog.map((row) => [row.id, row])), [catalog])
  const catalogReady = Boolean(propBlueprints) || !blueprintsQuery.isPending
  // A saved pin is a shortcut, never permission to bypass a read-only
  // connection. Keep it stored in case the operator later enables sending.
  const readOnlyPins = useMemo(
    () => new Set([...remotes, ...configuredRemotesList]
      .filter(remote => !isRemoteOpenEligible(remote))
      .map(remote => remoteHideId(remote.id))),
    [remotes, configuredRemotesList],
  )
  const visiblePins = useMemo(
    () =>
      pins.filter((pin) => {
        if (!showGroupChats && pin.id.startsWith('team:')) {
          const team = rosterById.get(pin.id.slice('team:'.length))
          if (!team || !showRoster(team)) return false
        }
        if (resolvedHiddenIds.includes(pin.id) || isRailIdDeleted(pin.id, deletedIds)) {
          return false
        }
        if (pin.id.startsWith('remote:') && (
          readOnlyPins.has(pin.id) || !isRemoteOpenEligible({ id: pin.id.slice('remote:'.length) })
        )) return false
        if (knownRailIds.has(pin.id) || isNonCatalogRailPinId(pin.id)) return true
        if (!catalogReady) return true
        const catalogRow = catalogById.get(pin.id)
        if (catalogRow && catalogRow.rail !== true) return false
        return true
      }).flatMap(pin=>{
        const group=visibleRemotes.find(remote=>remote.profileIds?.includes(pin.id.slice(7)) && pin.id.startsWith('remote:'))
        if(!group)return [pin]
        if(pin.id!==remoteHideId(group.id))return []
        return [{...pin,name:group.title,profileIds:group.profileIds,routeProfileId:group.routeProfileId}]
      }),
    [visibleRemotes,pins, resolvedHiddenIds, deletedIds, knownRailIds, catalogReady, catalogById, showGroupChats, showRoster, rosterById, readOnlyPins],
  )
  // Alt+Down must walk the rail in the order the rail SHOWS. `orderedRows`
  // is the flat, pre-section catalog order; the rail renders `sectionBlocks`,
  // which splices the derived OS / Remote / CLI / API blocks ahead of the stored
  // sections and Unassigned. Feeding the flat list made the first stop after the
  // pin grid a CLI row while the operator was looking at Remote. A collapsed
  // block contributes no rows, so its agents stop being invisible nav stops.
  const navRows = useMemo(
    () => sectionBlocks.filter((block) => !block.collapsed).flatMap((block) => block.rows),
    [sectionBlocks],
  )
  const hotkeyTargets = useMemo(
    () => computeRailNavSequence({ visiblePins, orderedRows: navRows }),
    [visiblePins, navRows],
  )

  const verifiedRemoteConversations = useRef(new Map<string, string>())
  useEffect(() => {
    const rememberRemoteConversation = (event: Event) => {
      const detail = (event as CustomEvent<{ remote: string; session: string; missing?: boolean }>).detail
      if (!detail?.remote || !detail.session) return
      const remembered = verifiedRemoteConversations.current
      if (detail.missing) {
        if (remembered.get(detail.remote) === detail.session) remembered.delete(detail.remote)
      } else {
        remembered.set(detail.remote, detail.session)
      }
    }
    window.addEventListener(VERIFIED_REMOTE_CONVERSATION_EVENT, rememberRemoteConversation)
    return () => window.removeEventListener(VERIFIED_REMOTE_CONVERSATION_EVENT, rememberRemoteConversation)
  }, [])

  useEffect(() => {
    const openBots = () => {
      const persistentIds = new Set([
        SUPPORT_AGENT_ID,
        ...catalog.filter(row => row.rail === true).map(row => row.id),
        ...(cliQuery.data?.rail ?? []).map(row => row.id),
        ...designedAgents.map(row => row.id),
      ])
      const byId = new Map<string, BotPickerRow>()
      const pinnedRows: RailRow[] = []
      for (const pin of visiblePins) {
        const agent = visibleAgents.find(row => row.id === pin.id)
        const remote = visibleRemotes.find(row => remoteHideId(row.id) === pin.id)
        if (agent) pinnedRows.push({ kind: 'agent', id: agent.id, agent })
        else if (remote) pinnedRows.push({ kind: 'remote', id: pin.id, remote })
      }
      for (const row of [...pinnedRows, ...orderedRows]) {
        if (byId.has(row.id)) continue
        if (row.kind === 'remote') {
          const id = row.remote.routeProfileId || row.remote.id
          const session = verifiedRemoteConversations.current.get(id) ?? ''
          const params = new URLSearchParams({ remote: id })
          if(row.remote.profileIds){params.set('seatView','browse');params.set('hermesConnection','1')}
          else if (session) params.set('session', session)
          else params.set('seatView', 'browse')
          byId.set(row.id, {
            id: row.id,
            name: remoteDisplayName(row.remote),
            avatarPath: seatAvatarSrc(row.remote),
            href: '/chat?' + params,
          })
        } else if (row.kind === 'agent' && persistentIds.has(row.id)) {
          const agent = row.agent
          const params = new URL(sidebarHref(agent), window.location.origin).searchParams
          const cli = params.get('cli') || ''
          const seat = params.get('blueprint') === 'cli_agent' && cli ? cli + '_agent' : agent.id
          const session = peekConversationIdForAgent(seat)
          if (session && agent.installed !== false && !params.has('remote')) params.set('session', session)
          else {
            params.delete('session')
            params.set('seatView', 'browse')
          }
          byId.set(row.id, {
            id: row.id,
            name: agentLabel(agent),
            avatarPath: seatAvatarSrc(agent),
            href: '/chat?' + params,
          })
        }
      }
      const pinned = visiblePins.flatMap(pin => {
        const row = byId.get(pin.id)
        if (!row) return []
        byId.delete(pin.id)
        return [row]
      })
      openSearchPalette({ botRows: [...pinned, ...byId.values()] })
    }
    window.addEventListener(OPEN_BOT_PICKER_EVENT, openBots)
    return () => window.removeEventListener(OPEN_BOT_PICKER_EVENT, openBots)
  }, [catalog, cliQuery.data, designedAgents, orderedRows, visibleAgents, visiblePins, visibleRemotes])

  const navScrollRef = useRef<HTMLElement | null>(null)
  const [canScroll, setCanScroll] = useState(false)
  // #1247: directional scrollability for the avatar-only chevrons. The native
  // scrollbar is concealed there, so these two flags drive the faint up/down
  // affordances.
  const [canScrollUp, setCanScrollUp] = useState(false)
  const [canScrollDown, setCanScrollDown] = useState(false)

  const updateCanScroll = useCallback(() => {
    const el = navScrollRef.current
    if (!el) return
    const scrollable = el.scrollHeight > el.clientHeight
    setCanScroll(scrollable)
    setCanScrollUp(el.scrollTop > 4)
    setCanScrollDown(el.scrollTop + el.clientHeight < el.scrollHeight - 4)
  }, [])

  useEffect(() => {
    updateCanScroll()
    const el = navScrollRef.current
    if (!el) return
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateCanScroll)
      ro.observe(el)
      // #1247: rows/sections collapse changes scrollHeight without a scroll
      // event, so re-derive the chevron flags from the container's box too.
      //
      // The list is named, not `el.firstElementChild`. That positional read was
      // only ever correct while the pinned grid was a SIBLING above the scroller
      // and the list was therefore always first; the mobile tier's declared
      // `scroller` placement makes the pinned grid that first child instead, so
      // the subscription silently moved onto a box that does not change when a
      // section is collapsed — and the fade/chevron flags then survive a height
      // change that is neither a row-count nor a pin-count change, so nothing
      // re-runs this effect to correct them. `rail-scroll-fade` renders on every
      // tier, so a stale flag is a lit fade over a list with nothing to scroll,
      // or a dark one over content below the fold.
      //
      // `.os-agent-list` is the element whose own height tracks its rows on both
      // placements, so naming it makes the subscription mean the same thing
      // before and after the grid moved. No new observer and no new store: this
      // is the observer that was already here, pointed at the right box.
      const list = el.querySelector('.os-agent-list')
      if (list) ro.observe(list)
      return () => ro.disconnect()
    }
    return undefined
  }, [updateCanScroll, orderedRows.length, visiblePins.length])

  // #1709: adding a chat with an existing seat must leave the rail SHOWING it
  // — section expanded, row scrolled into view, row lit as the active seat.
  // Without this the URL moved and the rail looked untouched.
  // #1805: the scroll inside that hook is once per SELECTION — Alt+Arrow
  // browse, a created agent, a click-select — so rebuilding `visibleRowIds`
  // here (a health tick, a remotes refresh, a refocus refetch) can no longer
  // drag a free-scrolling operator back to the selected seat.
  useRailReveal({
    activeRail,
    sectionBlocks,
    visibleRowIds,
    navScrollRef,
    setSectionState,
    setOsCollapsed,
    setRemoteCollapsed,
    setCliCollapsed,
    setApiCollapsed,
    setSubagentsCollapsed,
  })

  const openPalette = useCallback(() => {
    onOpenSearch?.()
    // #549: keep the palette's hidden universe in sync with the badge even when
    // the palette is opened from search rather than the Hidden Agents row.
    openSearchPalette({ hiddenIds: resolvedHiddenIds, hiddenRows: hiddenRailRows })
  }, [onOpenSearch, resolvedHiddenIds, hiddenRailRows])

  const isPinnedId = (id: string | null | undefined) =>
    Boolean(id && pins.some((pin) => pin.id === id))

  // #856 slice 11: menu/section/notify commands live in the hook below; the
  // menu states stay page-owned so the overlay JSX below is unchanged.
  const railMenu = useRailMenuCommands({
    menu,
    sectionMenu,
    paneMenu,
    sectionState,
    editingSectionId,
    editingSectionName,
    notifyIds,
    notifyHint,
    isPinnedId,
    setMenu,
    setSectionMenu,
    setPaneMenu,
    setSectionState,
    setEditingSectionId,
    setEditingSectionName,
    setPins,
    setNotifyIds,
    setNotifyHint,
    sectionFolderSectionId,
    setSectionFolderSectionId,
  })
  const {
    folderPicker,
    closeFolderPicker,
    commitFolderPicker,
    closeMenu,
    applySectionFolder,
    commitSectionRename,
    cancelSectionRename,
    handleMoveTo,
    handleBubbleTheme,
    openSectionMenuAt,
    handleSectionMenuSelect,
    openPaneMenuAt,
    handlePaneMenuSelect,
    toggleNotify,
    retryNotifyPermission,
  } = railMenu

  // #856 slice 10: session-picker commands live in the hook below; the
  // picker states stay page-owned so the overlay JSX below is unchanged.
  const railSession = useRailSessionCommands({
    onClose,
    setPicker,
    setCliPicker,
    setSessionPicker,
  })

  const persistVisibleOrder = useCallback((nextVisible: string[]) => {
    setRailOrder(saveRailOrder(nextVisible))
  }, [])

  const reorderBefore = useCallback(
    (fromId: string, beforeId: string) => {
      if (!fromId || !beforeId || fromId === beforeId) return
      const base = mergeRailOrder(railOrder, visibleRowIds)
      persistVisibleOrder(moveRailId(base, fromId, beforeId))
    },
    [railOrder, visibleRowIds, persistVisibleOrder],
  )

  // #761: bottom-half drop — the moved row lands immediately BELOW the target.
  const reorderAfter = useCallback(
    (fromId: string, afterId: string) => {
      if (!fromId || !afterId || fromId === afterId) return
      const base = mergeRailOrder(railOrder, visibleRowIds)
      persistVisibleOrder(moveRailIdAfter(base, fromId, afterId))
    },
    [railOrder, visibleRowIds, persistVisibleOrder],
  )

  /* ---------------------------------------------------------------------
   * #1740 — Alt+Arrow reordering, from one focused row.
   *
   * The full key map, and what it coexists with:
   *
   *   Alt+ArrowUp / Down   reorder among siblings in the SAME section
   *   Alt+ArrowLeft/Right  move the row to the ADJACENT section
   *   Alt+Arrow on a pin   the same two verbs in the PIN GRID's scope — see
   *                        `railPinKeyboardReorder` below. It used to be
   *                        #1088's sequential navigation, which is what a pin
   *                        fell through to when this only owned section rows.
   *   Space                #1705's selection toggle (it excludes altKey)
   *   Enter                untouched — the row opens
   *   Shift+F10 / Menu     untouched — forwarded to `rowMenu.onKeyDown`
   *   Escape               #1705's clear-selection, unchanged
   *   Ctrl/Cmd+Arrow       not a gesture here (the gate requires no second
   *                        modifier) — Alt+Arrow never fires for it
   *
   * Returns true when it CLAIMED the key, which is what makes the row's
   * onKeyDown `preventDefault` it and lets the window navigation handler
   * (`onAltArrow`, above) stand down via its `defaultPrevented` bail.
   */
  const [reorderAnnouncement, setReorderAnnouncement] = useState('')
  // #1740 §3: selection stays on the moved item. A cross-section move
  // unmounts the row from one block and mounts it in another, so focus has to
  // be re-taken once the new block has rendered.
  const pendingReorderFocus = useRef<string | null>(null)
  useEffect(() => {
    const id = pendingReorderFocus.current
    if (!id) return
    const root = railRootRef.current
    const node = root?.querySelector<HTMLElement>(`[data-agent-id="${id.replace(/"/g, '\\"')}"]`)
    if (!node) return
    pendingReorderFocus.current = null
    node.focus()
    // `pins` joins because a pin reorder re-orders the GRID: the tile keeps the
    // same node but moves, and a grid that never re-rendered would leave the
    // announcement claiming a move the operator cannot see.
  }, [pins, sectionBlocks, railOrder, sectionState])

  const railKeyboardReorder = useCallback(
    (rowId: string, event: { key: string; altKey: boolean; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean }) => {
      const intent = railReorderIntent(event)
      if (!intent) return false
      const block = sectionBlocks.find((candidate) =>
        candidate.rows.some((row) => row.id === rowId),
      )
      if (!block) return false
      if (block.collapsed) return false
      const base = mergeRailOrder(railOrder, visibleRowIds)
      const orderBase = railOrder.length > 0 ? base : visibleRowIds
      if (intent.direction === 'up' || intent.direction === 'down') {
        const outcome = reorderWithinSection({
          order: orderBase,
          blocks: sectionBlocks,
          rowId,
          direction: intent.direction,
        })
        if (outcome.moved) {
          persistVisibleOrder(outcome.order)
          pendingReorderFocus.current = rowId
        }
        setReorderAnnouncement(outcome.announcement)
        return true
      }
      // #1714: the destination list is the rail's OWN blocks, so Alt+Left /
      // Right cannot land on a section the Move-to submenu would have refused.
      const currentSectionId = block.id
      const outcome = moveToAdjacentSection({
        order: orderBase,
        destinations: railMoveToDestinations({
          blocks: sectionBlocks,
          currentSectionId,
          autoGroup: isAutoSectionId(currentSectionId) ? currentSectionId : null,
        }),
        blocks: sectionBlocks,
        rowId,
        currentSectionId,
        direction: intent.direction,
      })
      if (outcome.moved && outcome.targetId) {
        // A pinned row must LEAVE the pin grid to be filed, or its membership
        // would park it in limbo — same rule as drag-to-section and Move-to.
        if (isPinnedId(rowId)) {
          setPins((current) =>
            current.some((pin) => pin.id === rowId) ? unpinAgent(rowId, current) : current,
          )
        }
        setSectionState((current) => moveAgentToSection(current, rowId, outcome.targetId as string))
        if (outcome.order) persistVisibleOrder(outcome.order)
        pendingReorderFocus.current = rowId
      }
      setReorderAnnouncement(outcome.announcement)
      return true
    },
    [
      isPinnedId,
      persistVisibleOrder,
      railOrder,
      sectionBlocks,
      sectionState,
      setPins,
      setSectionState,
      visibleRowIds,
    ],
  )

  /* ---------------------------------------------------------------------
   * #1740 — the same two verbs, in the PIN GRID's scope.
   *
   * A pinned tile is a different row class from a section row: it is rendered
   * above every section, out of its own store (`lib/pinnedAgents`), and it
   * never went through `railKeyboardReorder` above. So Alt+Down on a focused
   * pin fell through to #1088's sequential navigation and paged away to the
   * next seat — the one place the issue's §1 ("reorder among siblings in the
   * same section, including Pinned") did not hold.
   *
   * Nothing here is a second rule set: the gate is the same `railReorderIntent`,
   * the arithmetic is `reorderWithinPinGrid` / `movePinToAdjacentSection` in
   * `features/sidebar/railReorder`, the announcement is the same
   * `reorderAnnouncement` live region, and the return value means the same
   * thing — the tile claimed the key, so `RailSections` `preventDefault`s it
   * and the window `onAltArrow` stands down via its `defaultPrevented` bail.
   * ------------------------------------------------------------------- */
  const railPinKeyboardReorder = useCallback(
    (
      pinId: string,
      event: { key: string; altKey: boolean; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean },
    ) => {
      const intent = railReorderIntent(event)
      if (!intent) return false
      // The tile already proved it is a pin by calling us; a row id that is
      // not pinned (a chat row, a stale tile mid-unpin) is not the grid's.
      if (!isPinnedId(pinId)) return false
      if (intent.direction === 'up' || intent.direction === 'down') {
        const outcome = reorderWithinPinGrid({
          pins,
          visiblePins,
          pinId,
          direction: intent.direction,
        })
        if (outcome.moved) {
          // The grid's storage is the pin list itself, so the swapped id order
          // is written back with the store drag-to-pin already uses (#1217's
          // same-tab `savePinnedAgents`). Hidden pins keep their own slots.
          const byId = new Map(pins.map((pin) => [pin.id, pin]))
          const next = outcome.order
            .map((id) => byId.get(id))
            .filter((pin): pin is PinnedAgent => Boolean(pin))
          setPins(next)
          savePinnedAgents(next)
          pendingReorderFocus.current = pinId
        }
        setReorderAnnouncement(outcome.announcement)
        return true
      }
      const base = mergeRailOrder(railOrder, visibleRowIds)
      const orderBase = railOrder.length > 0 ? base : visibleRowIds
      const outcome = movePinToAdjacentSection({
        order: orderBase,
        // #1714's own destination list, so a pin is filed exactly where the
        // Move-to submenu would file it.
        sectionDestinations: railMoveToDestinations({
          blocks: sectionBlocks,
          currentSectionId: RAIL_PIN_GRID_ID,
        }),
        blocks: sectionBlocks,
        visiblePins,
        pinId,
        direction: intent.direction,
      })
      if (outcome.moved && outcome.targetId) {
        // #801: filing a pin LEAVES the grid. `excludePinnedFromList` strips
        // pinned ids from the section rows, so a pin that stayed would be
        // rendered nowhere at all — the same rule drag-to-section follows.
        setPins((current) =>
          current.some((pin) => pin.id === pinId) ? unpinAgent(pinId, current) : current,
        )
        setSectionState((current) => moveAgentToSection(current, pinId, outcome.targetId as string))
        if (outcome.order) persistVisibleOrder(outcome.order)
        pendingReorderFocus.current = pinId
      }
      setReorderAnnouncement(outcome.announcement)
      return true
    },
    [
      isPinnedId,
      persistVisibleOrder,
      pins,
      railOrder,
      sectionBlocks,
      setPins,
      setSectionState,
      visiblePins,
      visibleRowIds,
    ],
  )

  // #856 slice 12: drag/pin/hide interactions live in the hook below; the
  // drag states stay page-owned so the row render props are unchanged.
  const railDrag = useRailDragCommands({
    draggingId,
    resolvedHiddenIds: resolvedHiddenIds ?? [],
    sectionState,
    isPinnedId,
    reorderBefore,
    reorderAfter,
    closeMenu,
    setDraggingId,
    setDropTargetId,
    setSectionDropId,
    setDropActive,
    setListDropActive,
    setHideDropActive,
    setBinDragOver,
    setPins,
    setHiddenIds,
    setSectionState,
    hideDropDepth,
  })
  const {
    finishDrag,
    hideAgent,
    unhideAgent,
    togglePin,
    dropPin,
    dropPinReorder,
    dropUnfavourite,
    allowListUnfavourite,
    dropHide,
    allowRowDrop,
    dropReorder,
    allowSectionDrop,
    dropOnSection,
    dropOnSelf,
    beginRowDrag,
  } = railDrag

  const handleAgentCreated = useCallback(
    (created: { id: string; name: string; kind: AgentKind }) => {
      setAddWizardOpen(false)
      const base = mergeRailOrder(railOrder, visibleRowIds)
      persistVisibleOrder(bumpRailIdToTop(base, created.id))
      if (created.kind === 'remote') {
        navigate(`/chat?remote=${encodeURIComponent(created.id)}`)
      } else {
        navigate(`/chat?blueprint=${encodeURIComponent(created.id)}`)
      }
      onClose?.()
    },
    [navigate, onClose, railOrder, visibleRowIds, persistVisibleOrder],
  )

  // #793: newly created teams land at the TOP of Unassigned — never appended
  // below the fold where creation looks like it failed.
  useEffect(() => {
    const onTeamCreated = (event: Event) => {
      const detail = (event as CustomEvent<{ id?: string }>).detail
      const id = detail?.id ? teamHideId(detail.id) : ''
      if (!id) return
      const base = mergeRailOrder(railOrder, visibleRowIds)
      persistVisibleOrder(bumpRailIdToTop(base, id))
    }
    window.addEventListener(TEAM_CREATED_EVENT, onTeamCreated)
    return () => window.removeEventListener(TEAM_CREATED_EVENT, onTeamCreated)
  }, [railOrder, visibleRowIds, persistVisibleOrder])

  const handleAgentSelected = useCallback(
    (agentId: string) => {
      setAddWizardOpen(false)
      navigate(`/chat?blueprint=${encodeURIComponent(agentId)}`)
      onClose?.()
    },
    [navigate, onClose],
  )

  useEffect(() => {
    const onBump = () => {
      setBumpCompleted(loadBumpCompleted())
      setBumpScope(loadBumpScope())
    }
    window.addEventListener(BUMP_COMPLETED_EVENT, onBump)
    window.addEventListener(BUMP_SCOPE_EVENT, onBump)
    return () => {
      window.removeEventListener(BUMP_COMPLETED_EVENT, onBump)
      window.removeEventListener(BUMP_SCOPE_EVENT, onBump)
    }
  }, [])

  const rowDisplayName = useCallback(
    (id: string, fallback?: string) => {
      if (!id) return fallback || ''
      const pin = pins.find((item) => item.id === id)
      if (pin?.name) return pin.name
      const agent = agents.find((item) => item.id === id)
      if (agent?.name) return agent.name
      if (id.startsWith('team:')) {
        const team = teams.find((item) => teamHideId(item.id) === id)
        if (team?.name) return team.name
      }
      if (id.startsWith('remote:')) {
        const remote = remotes.find((item) => remoteHideId(item.id) === id)
        if (remote) return remoteDisplayName(remote)
      }
      return fallback || id
    },
    [agents, pins, remotes, teams],
  )

  // The Add-bot menu lists the SAME `agents` the rail renders — no second
  // registry. Display names go through `rowDisplayName` so a pin rename reads
  // identically in the menu and in the rail.
  const addBotMenuAgents = useMemo(
    () =>
      agents.map((agent) => ({
        id: agent.id,
        label: rowDisplayName(agent.id, agent.name) || agent.id,
        avatarSrc: seatAvatarSrc(agent),
      })),
    [agents, rowDisplayName],
  )

  useEffect(() => {
    const onComplete = (event: Event) => {
      const detail = generationCompleteDetail(event)
      const agentId = detail?.agentId ?? generationCompleteAgentId(event)
      if (detail) {
        maybeNotifyAgentTurn({
          agentId: detail.agentId,
          agentName: detail.agentName || rowDisplayName(detail.agentId),
          snippet: detail.snippet,
          failed: detail.failed,
          selectedAgentId: currentTargetId,
        })
      }
      if (agentId && agentId !== currentTargetId) {
        setUnreadIds(markAgentUnread(agentId))
      }
      if (!bumpCompleted) return
      if (!agentId || !visibleRowIds.includes(agentId)) return
      // #552: by default the bump is confined to Unassigned, so an agent the
      // operator placed in a section keeps the position they gave it. This
      // guards the automatic bump only — a manual drag is not gated by it.
      if (
        bumpScope === 'unassigned' &&
        sectionIdForAgent(agentId, sectionState) !== UNASSIGNED_SECTION_ID
      ) {
        return
      }
      const base = mergeRailOrder(railOrder, visibleRowIds)
      persistVisibleOrder(bumpRailIdToTop(base, agentId))
    }
    window.addEventListener(GENERATION_COMPLETE_EVENT, onComplete)
    return () => window.removeEventListener(GENERATION_COMPLETE_EVENT, onComplete)
  }, [
    bumpCompleted,
    bumpScope,
    sectionState,
    visibleRowIds,
    railOrder,
    persistVisibleOrder,
    currentTargetId,
    rowDisplayName,
  ])
  useEffect(() => {
    if (!menu && !sectionMenu && !paneMenu) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeMenu()
    }
    const onPointer = (event: Event) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        closeMenu()
      }
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onPointer)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onPointer)
    }
  }, [menu, sectionMenu, paneMenu, closeMenu])

  useEffect(() => {
    // #1088: Alt+Up / Alt+Down sequential navigation (Herdr parity) replaces
    // REQ-172's Alt+1..9 slots, which collided with native browser tab
    // switching. The anchor is whichever row the URL currently points at.
    // #1218: a focused popup owns Alt+Arrow for its own list — the rail
    // handler yields whenever the event originates inside an overlay.
    //
    // #1740: this handler used to claim EVERY Alt+Arrow and read anything that
    // was not ArrowDown as "up", so Alt+Left / Alt+Right silently navigated
    // backwards. Two changes, both load-bearing:
    //  - only Up/Down remain navigation keys; Left/Right are #1740's
    //    "change section" pair and are left to the focused row;
    //  - `defaultPrevented` is honoured, so the row's own reorder handler
    //    (which runs first, on React's root inside this window) wins outright
    //    instead of both acting on one keypress.
    const onAltArrow = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
      const el = event.target instanceof Element ? event.target : null
      if (el?.closest('.os-search-palette, dialog[open], [role="dialog"]')) return
      const dir: 1 | -1 = event.key === 'ArrowDown' ? 1 : -1
      const currentIdx = activeRailNavIndex(hotkeyTargets, window.location.search)
      const target2 = stepRailNav(hotkeyTargets, currentIdx, dir)
      if (target2) {
        event.preventDefault()
        // #1195: every target chats via its computed href — herdr pins included
        // (#543: `?remote=herdr&session=<name>` IS the conversation). The old
        // `window.location.assign('/teams/#herdr-members')` override fought
        // the sequence data and hard-reloaded the SPA mid-navigation.
        navigate(target2.href)
        onClose?.()
      }
    }
    window.addEventListener('keydown', onAltArrow)
    return () => window.removeEventListener('keydown', onAltArrow)
  }, [hotkeyTargets, navigate, onClose])

  const {
    openGroupPicker,
    closePicker,
    openCliSessionPicker,
    applyCliSession,
    continueCliSessionOn,
    selectSession,
    openAgentSessionPicker,
    startNewAgentSession: railStartNewAgentSession,
  } = railSession

  /* #1726 — the ONE "New session" command, now shared by BOTH surfaces.
   *
   * The row context menu's "New session" and `AddBotMenu.onStartChat` already
   * called the same `startNewAgentSession`; what was missing was the visible
   * result. This wrapper keeps that single command and adds the two things the
   * issue asks for, in this order:
   *
   *   1. a DUPLICATE sidepane row (the chat row), filed right under its seat,
   *      so the twin is where the operator is already looking; and
   *   2. the main-pane switch, which the underlying command already did.
   *
   * Because both call sites go through here, "New session" and "+ Add bot" are
   * the same code path by construction — there is no second session model to
   * drift. A failure to create the session leaves the rail untouched rather
   * than adding a row for a chat that does not exist. */
  const startNewAgentSession = useCallback(
    async (agentId: string) => {
      if (!agentId) return
      let sessionId = ''
      let title = 'New chat'
      try {
        await railStartNewAgentSession(agentId)
        // #1726: `createAgentSession` already writes the new session into the
        // scale-out cache (#1709 did that so the rail could show it), so the
        // id is read back from the SAME store rather than inventing a second
        // return channel. `listAgentSessions` sorts newest-first, which is the
        // row we just made.
        const newest = listAgentSessions(agentId)[0]
        sessionId = newest?.id || ''
        title = newest?.title || title
      } catch {
        return
      }
      if (!sessionId) return
      const chatId = railChatRowId(agentId, sessionId)
      addRailChatRow({ id: chatId, agentId, sessionId, title, createdAt: Date.now() })
      // Put the twin directly after its seat so it is visible without a
      // scroll, and inherit the seat's section so it is not left in limbo by
      // an order that has never heard of it.
      setSectionState((current) =>
        moveAgentToSection(current, chatId, sectionIdForAgent(agentId, current)),
      )
      setRailOrder((current) =>
        saveRailOrder(
          insertRailIdAfter(mergeRailOrder(current, visibleRowIds), chatId, agentId),
        ),
      )
    },
    [railStartNewAgentSession, setRailOrder, setSectionState, visibleRowIds],
  )

  // #856 slice 13: menu-opener surface lives in the hook below; the menu
  // state stays page-owned so handleMenuSelect and the overlays are unchanged.
  const railOpeners = useRailMenuOpeners({
    agents,
    searchParams,
    pins,
    longPressRef,
    setMenu,
    setSectionMenu,
    setCliRunningIds,
    onClose,
    closeMenu,
  })
  const {
    resolveMenuKind,
    openAgentSettings,
    openDefinition,
    rowMenuHandlers,
  } = railOpeners

  // #856 slice 14: row edit/duplicate/copy/delete ops live in the hook
  // below; deleteConfirm stays page-owned so the dialog JSX is unchanged.
  const railRowOps = useRailRowOps({
    agents,
    orderedRows,
    pins,
    teams,
    remotes,
    configuredRemotesList,
    fullRemotesData: fullRemotesQuery.data ?? {},
    railOrder,
    visibleRowIds,
    sectionState,
    deleteConfirm,
    isPinnedId,
    resolveMenuKind,
    openAgentSettings,
    closeMenu,
    persistVisibleOrder,
    queryClient,
    setDeleteConfirm,
    setDeletedIds,
    setSectionState,
    setPins,
    onClose,
  })
  const {
    editMenuRow,
    duplicateMenuRow,
    copyMenuConversationId,
    handleDropOnRecycleBin,
    requestDelete,
    confirmDeleteRow,
  } = railRowOps

  const handleMenuSelect = (id: RailMenuItemId) => {
    if (!menu) return
    if (id === 'select-agent' && menu.kind === 'remote') {
      const remote =
        remotesQuery.data?.find((row) => row.id === menu.entityId) ||
        configuredRemotesList.find((row) => row.id === menu.entityId)
      closeMenu()
      // #748: no async session fetch on this path. A multi-agent remote keeps
      // its bot-choice picker (choosing WHICH agent is a different axis from
      // sessions) using the rows already in the menu payload; everything else
      // navigates immediately.
      if (menu.sessions && menu.sessions.length > 0) {
        openGroupPicker(menu.agentName, menu.sessions)
        return
      }
      if (remote) {
        navigate(`/chat?remote=${encodeURIComponent(remote.id)}`)
        onClose?.()
      }
      return
    }
    if (id === 'select-agent' && menu.sessions && menu.sessions.length > 0) {
      const title = menu.agentName
      const sessions = menu.sessions
      closeMenu()
      openGroupPicker(title, sessions)
      return
    }
    if (id === 'select-session') {
      const agentId = menu.agentId
      const name = menu.agentName
      const cli = menu.cli || 'grok'
      const cliRow = Boolean(menu.isCli || menu.kind === 'cli')
      closeMenu()
      if (cliRow) {
        void openCliSessionPicker(agentId, name, cli)
      } else {
        void openAgentSessionPicker(agentId, name)
      }
      return
    }
    if (id === 'new-session') {
      const agentId = menu.agentId
      const cli = menu.cli || 'grok'
      const cliRow = Boolean(menu.isCli || menu.kind === 'cli')
      closeMenu()
      if (cliRow) {
        void applyCliSession({ agentId, cli, startNew: true })
      } else {
        void startNewAgentSession(agentId)
      }
      return
    }
    if (id === 'unpin' || id === 'pin') {
      togglePin({ id: menu.agentId, name: menu.agentName })
      return
    }
    if (id === 'unread') {
      if (unreadIds.includes(menu.agentId)) {
        setUnreadIds(markAgentRead(menu.agentId))
      } else {
        setUnreadIds(markAgentUnread(menu.agentId))
      }
      closeMenu()
      return
    }
    if (id === 'edit') {
      editMenuRow(menu)
      return
    }
    if (id === 'duplicate') {
      void duplicateMenuRow(menu)
      return
    }
    if (id === 'copy-id') {
      void copyMenuConversationId(menu)
      return
    }
    if (id === 'terminate') {
      const agentId = menu.agentId
      const conversationId =
        copyableConversationId(menu.kind, menu.agentId, menu.entityId) || undefined
      closeMenu()
      void (async () => {
        try {
          const result = await terminateCliRun({
            agent: agentId,
            conversation_id: conversationId,
          })
          if (result.status === 'terminated') {
            notifyCliTerminated(agentId, conversationId)
            toast?.success(CLI_PROCESS_STOPPED_TOAST, 'This cannot be undone.')
          }
        } catch {
          toast?.error('Could not stop process', 'The CLI subprocess was not terminated.')
        }
      })()
      return
    }
    if (id === 'hide') {
      hideAgent(menu.agentId)
      return
    }
    if (id === 'unhide') {
      unhideAgent(menu.agentId)
      return
    }
    if (id === 'notify') {
      void toggleNotify(menu.agentId)
      return
    }
    if (id === 'delete') {
      requestDelete(menu)
    }
  }

  /* #1726 — the seat a chat row belongs to, for the capability predicates.
   *
   * A chat is a session, and the session store it lives in belongs to the
   * agent, so `seatHasSessions` must be asked about the SEAT: `kind: 'chat'` is
   * a rail-menu concept, not a seat kind, and no capability is declared
   * against it.
   *
   * The kind is read from the MENU — which `resolveMenuKind`/`railMenuKindForRow`
   * already resolved — and never from the catalog row's raw `kind` field. That
   * field is a wire value the rail groups by (`'design'`, `'subagent'`); letting
   * it answer made Select session / New session vanish from a designed rail
   * seat. Only the two fields `seatHasSessions` reads are projected, so nothing
   * else on a menu or a Blueprint row can shadow them. */
  const seat = useMemo(() => {
    if (!menu) return { kind: null as string | null, isCli: false }
    const chat = isRailChatRowId(menu.agentId) ? parseRailChatRowId(menu.agentId) : null
    return {
      kind: chat ? railMenuKindForRow(chat.agentId, agents) : menu.kind,
      isCli: Boolean(menu.isCli),
    }
  }, [menu, agents])
  /* The new-chat action names its SEAT, on both rows. A chat row's menu label
   * is the chat's own title, which would render "Thread 3 chat" and read as a
   * seat called Thread 3 — while the action actually starts another chat with
   * the seat underneath. So the name is unwrapped back to the seat. */
  const menuSeatName = useMemo(() => {
    if (!menu) return ''
    const chat = parseRailChatRowId(menu.agentId)
    if (!chat) return menu.agentName
    const seat = agents.find((agent) => agent.id === chat.agentId)
    // `agentLabel` rather than `.name`: the rail's rows are labelled through it
    // (pin renames and the support seat), so a menu that read `.name` directly
    // would name a different thing from the row it belongs to.
    return seat ? agentLabel(seat) : menu.agentName
  }, [menu, agents])
  /**
   * Which level the open menu is talking about.
   *
   * A chat row is a session, so its submenu describes the session's own choice
   * and names the seat's choice as what it falls back to; a seat row describes
   * the seat and falls back to the global default. The row's own id decides it,
   * so the check mark and the write always land on the same level.
   */
  const bubbleThemeTarget = useMemo<BubbleThemeTarget>(() => {
    if (!menu) return {}
    const chat = parseRailChatRowId(menu.agentId)
    // `railChatRowId` is how the rail itself names a chat, so the theme map
    // keys on the same id rather than a bare session id two seats could share.
    return chat
      ? { sessionId: railChatRowId(chat.agentId, chat.sessionId), agentId: chat.agentId }
      : { agentId: menu.agentId }
  }, [menu])
  const bubbleThemeMenu = bubbleThemeLayers(bubbleThemeTarget)
  const menuItems = menu
    ? railMenuItems({
        kind: menu.kind,
        seatName: menuSeatName,
        pinned: menu.pinned,
        hidden: menu.hidden,
        unread: unreadIds.includes(menu.agentId),
        hasSelectAgent: shouldShowSelectAgent(menu.sessions),
        // #580: one declared capability drives the rail menu AND the navbar.
        // #1726: a chat row follows its SEAT's capability — the session store
        // belongs to the agent, and "New session" from a chat row means
        // "another chat with this agent", which is the point of the twin.
        hasSelectSession: seatHasSessions(seat),
        hasNewSession: seatHasSessions(seat),
        notifyEnabled: notifyIds.includes(menu.agentId),
        canCopyId:
          menu.kind === 'cli' || menu.kind === 'remote' || menu.kind === 'herdr'
            ? Boolean(copyableConversationId(menu.kind, menu.agentId, menu.entityId))
            : true,
        cliRunning:
          cliRunningIds.has(menu.agentId) || peekCliRunning(menu.agentId),
        // #1714: enumerate the rail's OWN blocks, not `sectionState.sections`, so
        // every section the operator can see in the sidepane is in the menu (and a
        // section removed from the rail is gone from the menu). `autoGroup` is the
        // derived section the row actually sits under, which is what the check mark
        // must name — a CLI row is rendered under "CLI", so ticking "Unassigned"
        // was a lie, and choosing "Unassigned" for it was a silent no-op.
        moveTo: {
          destinations: railMoveToDestinations({
            blocks: sectionBlocks,
            currentSectionId: sectionIdForAgent(menu.agentId, sectionState),
            // Only a real auto section counts as an auto group. A row rendered
            // under Unassigned is in no group at all, so Unassigned stays a
            // genuine destination for it — passing the block id blindly would
            // disable the one move that works.
            autoGroup: isAutoSectionId(autoSectionByRowId.get(menu.agentId))
              ? (autoSectionByRowId.get(menu.agentId) as string)
              : null,
          }),
        },
        // #724: the bubble-theme picker (chat presentation belongs on the
        // row's own menu, not the message's). `own` is the level this row
        // writes — a chat row's session, a seat row's seat — and `inherited`
        // is what the `Default (x)` row offers, read from the same resolver
        // the transcript renders through, so the mark cannot claim a level
        // that is not the one in effect.
        bubbleTheme: bubbleThemeMenu.own,
        bubbleThemeDefault: bubbleThemeMenu.inherited,
      })
    : []

  const sectionMenuItemsForOpen = sectionMenu
    ? sectionMenuItems({
        canMoveUp:
          sectionState.sections.findIndex((section) => section.id === sectionMenu.sectionId) > 0,
        canMoveDown:
          sectionState.sections.findIndex((section) => section.id === sectionMenu.sectionId) <
          sectionState.sections.length - 1,
        internalOnly: Boolean(
          sectionState.sections.find((section) => section.id === sectionMenu.sectionId)
            ?.internalOnly,
        ),
        folder: sectionState.sections.find((section) => section.id === sectionMenu.sectionId)?.folder,
        hasFolder: sectionHasFolder(sectionState, sectionMenu.sectionId),
      })
    : []

  // #856 slice G: row renderers moved verbatim to sidebar/rowsRender.tsx.

  const { renderAgentRow, renderRemoteRow, renderTeamRow } = createRowRenderers({
    decisionAgentIds,
    AgentAvatar,
    agentTurns,
    Link,
    NEEDS_APPROVAL_LABEL,
    GroupAvatar,
    PersonaRoster,
    RailRowSlot,
    StackedAvatars,
    Users,
    activeHerdrRow,
    activeCliRail,
    activeRail,
    sessionSubtitle,
    activeSessionId, // #1726
    railKeyboardReorder, // #1740
    activeTaskSessionCount,
    agentLabel,
    agentRole,
    allowRowDrop,
    approvalWaitIds,
    beginRowDrag,
    catalog,
    // #2047: the rail's chat rows, already in hand here (they built
    // `catalogRows`) and already live on the store's own event. The row
    // renderers ask `seatInstancePlan` which discussion a chat row is, so the
    // number is a function of the same array the rows themselves came from
    // rather than of a second read that could disagree.
    chatRows,
    cliRunningIds,
    declaredRosterForTeam,
    defaultSessionForRemote,
    defaultSessionForTeam,
    draggingId,
    dropOnSelf,
    dropReorder,
    dropTargetId,
    finishDrag,
    formatRailTimestamp,
    isAvatarOnly,
    isCliRailAgent,
    isHerdrAgent,
    isMac,
    isPinnedId,
    isRailRowSelectable, // #1705: Ctrl/Shift multi-select
    isRailRowSelected,
    isRemoteOffline, // #1196: row dot for offline backing remotes
    loadLocalNewChatPerTask,
    markStackWorking,
    navigate,
    onClose,
    openDefinition,
    openGroupPicker,
    orderedFacesByRecency,
    parseAgentDragPayload,
    peekApprovalWait,
    peekCliRunning,
    peekRailDrag,
    pickOrClose,
    railTeamStackLayout,
    remoteHideId,
    resolvedHiddenIds,
    roleBadgeLabel,
    roleCssClass,
    rosterById,
    showRoster,
    rowMenuHandlers,
    selectRailRowRange,
    sessionsByAgent,
    sessionsForRemote,
    sessionsForTeam,
    setSessionPicker,
    settingsTick,
    shouldOpenSessionPicker,
    sidebarHref,
    stackFacesForRemote,
    stackFacesForTeam,
    teamChatFaceStack,
    teamHideId,
    teamSidepaneStack,
    toggleRailRowSelection, // #1705: Ctrl/Shift multi-select
    unreadIds,
    __ctx: null as unknown,
  })
  const railSectionsProps = {
    AgentAvatar,
    agentTurns,
    canScroll,
    canScrollUp,
    canScrollDown,
    Link,
    NEEDS_APPROVAL_LABEL,
    RailSectionEmpty,
    RailSectionHeader,
    UNASSIGNED_SECTION_ID,
    activeCliRail,
    activeRail,
    agentChatHref: railSeatChatHref,
    agentLabel,
    agentRole,
    agents,
    allowListUnfavourite,
    allowRowDrop,
    allowSectionDrop,
    approvalWaitIds,
    beginRowDrag,
    cancelSectionRename,
    cliRunningIds,
    commitSectionRename,
    defaultSessionForTeam,
    draggingId,
    dropActive,
    dropOnSection,
    dropPin,
    dropPinReorder,
    dropTargetId,
    dropUnfavourite,
    editingSectionId,
    editingSectionName,
    finishDrag,
    isAvatarOnly,
    isHerdrAgent,
    isMac,
    isPinnedId,
    isRemoteOffline, // #1196: pin dot for offline backing remotes
    isUnassignedSection,
    listDropActive,
    loadFailed,
    loadingList,
    markStackWorking,
    navScrollRef,
    navigate,
    openDefinition,
    openPaneMenuAt,
    openSectionMenuAt,
    orderedRows,
    peekApprovalWait,
    peekCliRunning,
    pickOrClose,
    railPinKeyboardReorder, // #1740: the pin grid is a sibling scope of its own
    remoteHideId,
    remotes,
    renderAgentRow,
    renderRemoteRow,
    renderTeamRow,
    resolveMenuKind,
    resolvedHiddenIds,
    roleBadgeLabel,
    roleCssClass,
    rowMenuHandlers,
    sectionBlocks,
    sectionDropId,
    setDropActive,
    setEditingSectionName,
    setListDropActive,
    setSectionState,
    setCliCollapsed,
    setRemoteCollapsed,
    setApiCollapsed,
    setOsCollapsed,
    setSubagentsCollapsed,
    stackFacesForTeam,
    teamChatFaceStack,
    teamHideId,
    teamSidepaneStack,
    teams,
    toggleSectionCollapsed,
    toggleSectionInternalOnly,
    unreadIds,
    updateCanScroll,
    visibleCount,
    visiblePins,
    __ctx: null as unknown,
  }

  const footerLinks = (
    <div className="os-rail-footer-compact-row" data-testid="sidebar-footer-compact-row">
      <RailFeedbackItem />
    </div>
  )
  const openRemoteSessions=(trigger:HTMLElement)=>{
    remotesAnchorRef.current=trigger
    setFooterMoreOpen(false)
    if(!remotesPopupOpen){
      // Drop the old revision before paint and reverify the named document
      // owner on every open. A denied read or changed cookie clears identities.
      setRemoteCatalogRevision(n=>n+1)
      void refreshRailPreviewScope()
    }
    setRemotesPopupOpen(open=>!open)
  }

  return (
    <>
      {/* A docked tablet rail is in-flow chrome — no overlay backdrop. */}
      {!tabletDocked && (
        <button
          type="button"
          className={`fixed inset-0 z-30 bg-black/50 lg:hidden ${open ? '' : 'hidden'}`}
          ref={railBackdropRef}
          hidden={!open}
          aria-label="Close agents sidebar"
          onClick={onClose}
        />
      )}

      {/* Width changes jump between detents so labelled rows stay out of the skipped tier. */}
      <aside
        id={AGENTS_SIDEBAR_ID}
        ref={railRootRef}
        className={`os-agent-sidebar os-agent-sidebar--${railSide} fixed inset-y-0 ${
          railSide === 'right' ? 'right-0' : 'left-0'
        } z-40 flex min-h-0 shrink-0 flex-col transition-transform duration-200 lg:relative lg:z-30 lg:translate-x-0 ${
          open
            ? 'translate-x-0'
            : railSide === 'right'
              ? 'translate-x-full'
              : '-translate-x-full'
        } ${isAvatarOnly ? 'os-agent-sidebar--avatar-only' : ''} ${
          isCollapsed ? 'os-agent-sidebar--collapsed' : ''
        } ${tabletDocked ? 'os-agent-sidebar--tablet-docked' : ''}`}
        style={
          !narrow
            ? isCollapsed
              ? { width: `${COLLAPSED_RAIL_WIDTH}px` }
              : { width: `${railWidth}px` }
            : { width: '16rem' }
        }
        aria-label="Agents"
        data-testid="os-agent-rail"
        data-rail-open={open ? 'true' : 'false'}
        data-rail-side={railSide}
        data-avatar-only={isAvatarOnly ? 'true' : 'false'}
        data-collapsed={isCollapsed ? 'true' : 'false'}
        aria-hidden={drawerHidden || undefined}
        {...(drawerHidden ? { inert: '' } : {})}
      >
        {/* The expansion affordance for the fully-collapsed (0px) pane. It
            rides the top of the divider spine — immediately left of the chat
            header's agent avatar — instead of the retired mid-pane pill. Visible
            without hover: it is the only way back. */}
        {isCollapsed && !narrow ? (
          <span className="os-rail-collapsed-expand">
            <SidebarExpandButton onClick={expandSidebar} />
          </span>
        ) : null}
        {!narrow ? (
          <div
            className={`os-rail-resizer ${
              railSide === 'right' ? 'os-rail-resizer--right' : ''
            } ${isResizing ? 'os-rail-resizer--active' : ''}`}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize agent sidebar"
            aria-valuenow={railWidth}
            aria-valuemin={MIN_RAIL_WIDTH}
            aria-valuemax={MAX_RAIL_WIDTH}
            tabIndex={0}
            data-testid="rail-resize-handle"
            onPointerDown={handleResizeStart}
            onKeyDown={handleResizeKeyDown}
          />
        ) : null}
        {/* In ultra-compact (avatar-only) mode the expand control is the
            top-most element of the pane, above the search row. The search row
            stacks vertically here and used to push the control to the bottom;
            hoisting it to the pane top keeps recovery reachable, and it is
            centred so it reads identically in either dock. */}
        {!narrow && isAvatarOnly && !isCollapsed ? (
          <div
            className="os-rail-top-toggle"
            data-testid="rail-top-toggle"
            data-rail-side={railSide}
          >
            <SidebarExpandButton onClick={expandSidebar} />
          </div>
        ) : null}
        {/* The top of the pane is content now (search, sections, rows). Only
            the narrow-overlay drawer keeps a header, and only for its dismiss
            affordance. */}
        {/* Drawer header — the X sits on the LEADING edge, so it flips to the
            right when the rail is docked there; the tablet pin toggle takes the
            opposite slot (hidden on mobile: no room to dock). Desktop hides the
            whole header; collapse lives in the search row. */}
        <div
          className={`flex items-center justify-between gap-2 px-3 pt-3 lg:hidden ${
            railSide === 'right' ? 'flex-row-reverse' : ''
          }`}
          data-testid="rail-drawer-header"
          data-rail-side={railSide}
        >
          <button
            type="button"
            className="btn btn-ghost btn-xs btn-circle lg:hidden"
            aria-label="Close agents sidebar"
            data-testid="rail-drawer-close"
            onClick={onClose}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
          {onToggleTabletDock ? (
            <button
              type="button"
              className="btn btn-ghost btn-xs btn-circle hidden sm:inline-flex"
              aria-label={tabletDocked ? 'Unpin agents sidebar' : 'Pin agents sidebar'}
              aria-pressed={tabletDocked}
              data-testid="rail-tablet-dock-toggle"
              onClick={onToggleTabletDock}
            >
              {tabletDocked ? <PinOff className="h-4 w-4" aria-hidden="true" /> : <Pin className="h-4 w-4" aria-hidden="true" />}
            </button>
          ) : null}
        </div>

        <div className="os-rail-search-row flex items-center gap-1.5 px-3 pb-2 pt-3">
          <button
            type="button"
            className="os-rail-search min-w-0 flex-1 cursor-pointer"
            data-testid="rail-search-trigger"
            aria-label="Search"
            aria-keyshortcuts="Meta+K Control+K"
            onClick={openPalette}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                openPalette()
              }
            }}
          >
            <Search
              className="h-3.5 w-3.5 shrink-0 text-base-content/40"
              aria-hidden="true"
              data-testid="rail-search-icon"
            />
            <span className="os-rail-search__input os-rail-search__placeholder">Search</span>
            <kbd
              className="os-rail-search__kbd kbd kbd-xs"
              data-search-hint={isMacPlatform() ? 'meta' : 'ctrl'}
            >
              {searchShortcut}
            </kbd>
          </button>
          {/* #1674: `+` is now a menu, not a detour. It offers the two create
              actions plus the rail's own agent list, and picking an agent
              starts a NEW session with it (the same `startNewAgentSession` the
              row context menu's "New session" uses). One registry: the rows
              below are the same `agents` the rail already renders. */}
          <AddBotMenu
            triggerLabel="Add agent"
            className="os-rail-add-menu"
            align={sideAwarePopupAlign(railSide)}
            activeAgentId={selectedId}
            agents={addBotMenuAgents}
            onCreateBot={() => setAddWizardOpen(true)}
            onCreateGroupChat={() =>
              window.dispatchEvent(new CustomEvent(OPEN_TEAM_COMPOSER_EVENT))
            }
            onCreateRoom={
              canCreateRoom
                ? () => window.dispatchEvent(new CustomEvent(OPEN_CREATE_ROOM_EVENT))
                : undefined
            }
            onStartChat={(agentId) => {
              void startNewAgentSession(agentId)
            }}
          />
          {/* Pane collapse lives top-right of the search row; ultra-compact uses the
              top-of-pane expand control instead. */}
          {!narrow && !isAvatarOnly ? (
            <SidebarConcealButton onClick={concealSidebar} />
          ) : null}
        </div>

          <RoomRail agents={agents} compact={isAvatarOnly} onPick={narrow ? onClose : undefined} />

          <RailSections {...railSectionsProps} />

        <div className="os-rail-bottom" data-testid="os-rail-bottom">
        {/* Preserve drag-to-hide without reserving a permanent footer row. */}
        {draggingId && <div
          className={`os-hidden-bots ${hideDropActive ? 'os-hidden-bots--active' : ''}`}
          data-testid="hidden-bots-row"
          data-empty={hiddenCount === 0 ? 'true' : 'false'}
          data-drag-over={hideDropActive ? 'true' : undefined}
          role="region"
          aria-label="Hidden Agents"
          onDragEnter={(event) => {
            event.preventDefault()
            hideDropDepth.current += 1
            setHideDropActive(true)
          }}
          onDragOver={(event) => {
            event.preventDefault()
            try {
              event.dataTransfer.dropEffect = 'move'
            } catch {
              /* synthetic events may omit dataTransfer */
            }
            setHideDropActive(true)
          }}
          onDragLeave={() => {
            hideDropDepth.current -= 1
            if (hideDropDepth.current <= 0) {
              hideDropDepth.current = 0
              setHideDropActive(false)
            }
          }}
          onDrop={dropHide}
        >
          <div className="flex min-h-9 items-center justify-center gap-1.5 rounded-md border border-dashed border-base-content/25 px-2 py-1 text-xs text-base-content/55"
            data-testid="hidden-drop-zone">
            <EyeOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true"/>
            <span className="os-hidden-drop-label">Drop here to hide</span>
          </div>
        </div>}

        <div
          ref={footerRef}
          className="os-instance-footer border-t border-base-300/70 px-2 py-1"
          data-testid="sidebar-footer-container"
          data-footer-compact={compactFooter ? 'true' : 'false'}
          data-side-pane-bottom={bottomLayout}
          /* Which presentation the footer is in, so the stylesheet can size
             the popout without a second class per row. `rail` is the footer's own
             flow at its own size; `popout` is the collapsed tier, where the
             trigger and the revealed rows are both LARGE and the rows sit inside a
             curved surface. */
          data-rail-footer-mode={railFooterMode}
        >
          {/* #1705: the bulk-action bar. It lives at the TOP of the footer
              (which is the pane's last flex child) so showing it shrinks the
              scroller instead of shifting the rows above it, and it renders
              itself only at two or more selected seats. A drag in flight hides
              it: the recycle bin reserves the exact height of the cluster it
              replaces (#783), and the bar would break that reservation. It also
              stays OUTSIDE the More disclosure below, because a selection the
              operator has already made is not a "more action" — it is the thing
              they are about to act on. */}
          {draggingId ? null : (
            <RailBulkBar
              selectedIds={multiSelection.ids}
              hiddenCount={bulkHiddenCount}
              pinnedCount={bulkPinnedCount}
              onClear={clearMultiSelection}
              onHide={bulkHideSelected}
              onUnpin={bulkUnpinSelected}
            />
          )}
          {/* #1740: the reorder announcement. A keyboard-only gesture that
              moves a row has to SAY so — the pointer user sees the row land,
              the keyboard user has no such cue, and an edge no-op is
              indistinguishable from a dropped keypress without it. It is a
              polite live region, visually hidden, and lives on the rail so it
              is announced from the pane the operator is in. */}
          <div
            className="sr-only"
            role="status"
            aria-live="polite"
            data-testid="rail-reorder-announce"
          >
            {reorderAnnouncement}
          </div>
          {/* Mobile rail overflow — the mobile More disclosure.
              *
              * Six 2rem rows of icon chrome compete with the seat list for the
              * same fixed drawer height, and on a phone they win often enough
              * that the list is the part that gets squeezed. This collapses them
              * behind ONE control that is always visible.
              *
              * Making the control and what it reveals LARGE, because 2rem
              * (32px) is a target a thumb struggles with even when the menu is
              * open: collapsing the menu fixed the height and left the reach.
              * The size is CSS, keyed off the footer's own `data-rail-footer-mode`,
              * so the SAME buttons below are the large ones — a second set of
              * large buttons would be a second place for a row's handler to drift
              * out of sync with its mini twin, which is the whole risk of "each
              * large icon does the same thing its mini icon did".
              *
              * What it deliberately is NOT:
              *  - not a hover reveal. There is no hover on the tier that gets
              *    it, and discovery by hover is exactly what made the old footer
              *    icons unusable on touch; the trigger paints unconditionally.
              *  - not a CSS-hiding wrapper. The rows below are unmounted while
              *    it is closed, so "nothing hidden is still tabbable" is true of
              *    the DOM rather than of a `display: none` an engine may or may
              *    not honour.
              *  - not `aria-controls`. The rows it reveals are a RUN of
              *    siblings, not one element, and naming a container that does
              *    not exist — or, worse, the whole footer — would make the
              *    relationship a claim rather than a fact. `aria-expanded` plus
              *    a written label is the honest pair for a disclosure of this
              *    shape.
              *
              * It is NOT rendered at all where the footer is not competing for
              * height: desktop and tablet keep every row mounted exactly as
              * before, and this control is not in their tree to be pressed —
              * unless the operator has overridden the tier in Aesthetics, which is
              * the one way a wider tier can end up with this control. */}
          <button type="button" className="os-instance-picker os-rail-footer-btn"
            data-testid="os-instance-picker" title={instanceTitle} aria-label={'Operating Swarm instance: '+instanceTitle}
            aria-expanded={remotesPopupOpen} aria-haspopup="menu" aria-controls={remotesPopupOpen?'os-remote-sessions-popup':undefined}
            onClick={event=>openRemoteSessions(event.currentTarget)}>
            <span>{compactTitle}</span><ChevronRight size={14} aria-hidden/>
          </button>
          <div className="relative os-rail-hostname-row">
            <button type="button"
              className="os-rail-footer-btn os-rail-hostname-icon os-rail-icon-badge inline-flex items-center justify-center rounded-md p-1.5 text-sm text-base-content/60 hover:bg-base-300/30 hover:text-base-content relative"
              title="Remote sessions" aria-label={hostname ? `Remote sessions (${hostname})` : 'Remote sessions'}
              aria-expanded={remotesPopupOpen} aria-haspopup="menu" aria-controls={remotesPopupOpen?'os-remote-sessions-popup':undefined}
              data-testid="rail-server-icon" onClick={event=>openRemoteSessions(event.currentTarget)}>
              <MessagesSquare className="h-4 w-4 shrink-0" aria-hidden="true"/>
              {localWsDown&&<span data-testid="local-server-status-dot" className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-error ring-1 ring-base-100"/>}
            </button>
            {!isAvatarOnly ? <UpdateChrome /> : null}
          </div>
          <RailSettingsButton onOpen={narrow ? onClose : undefined} />
            <button
              type="button"
              ref={footerMoreRef}
              className="os-rail-footer-btn os-rail-icon-badge os-rail-footer-more flex w-full items-center gap-2 rounded-md px-1 py-1.5 text-sm text-base-content/60 hover:bg-base-300/30 hover:text-base-content"
              aria-expanded={footerMoreOpen}
              aria-controls={footerMoreOpen ? 'swarm-more-actions' : undefined}
              aria-label={footerMoreOpen ? 'More rail actions, shown' : 'More rail actions'}
              title={footerMoreOpen ? 'Hide rail actions' : 'More rail actions'}
              data-testid="os-rail-footer-more"
              onClick={() => { setRemotesPopupOpen(false); setFooterMoreOpen((openNow) => !openNow) }}
            >
              <Menu className="os-rail-popout-icon h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="os-rail-footer-more-label">More</span>
              {/* The rail's one disclosure chevron (#557), so "this opens" reads
                  with the same glyph the rest of the rail already uses. */}
              <DisclosureChevron
                expanded={footerMoreOpen}
                className="os-rail-footer-more-chevron os-rail-popout-icon h-3 w-3 shrink-0"
              />
            </button>
          {draggingId ? (
            <div className="os-rail-footer-cluster">
            <div
              style={{ ['--os-footer-cluster-h' as string]: '10rem' }}
              className={`os-recycle-bin flex w-full flex-col items-center justify-center gap-1.5 rounded-lg border-2 border-dashed py-3 px-2 transition-all cursor-pointer ${
                binDragOver
                  ? 'border-error bg-error/20 text-error scale-[1.02]'
                  : 'border-error/40 bg-error/5 text-error/80 hover:border-error hover:bg-error/10 hover:text-error'
              }`}
              data-testid="os-recycle-bin"
              role="region"
              aria-label="Delete"
              onDragOver={(event) => {
                event.preventDefault()
                try {
                  event.dataTransfer.dropEffect = 'move'
                } catch {
                  /* synthetic/jsdom */
                }
                setBinDragOver(true)
              }}
              onDragLeave={() => setBinDragOver(false)}
              onDrop={(event) => {
                event.preventDefault()
                event.stopPropagation()
                setBinDragOver(false)
                const fromId = peekRailDrag() || parseAgentDragPayload(event.dataTransfer)?.id || draggingId
                if (fromId) {
                  handleDropOnRecycleBin(fromId)
                }
                finishDrag()
              }}
            >
              <Trash2 className="h-5 w-5 shrink-0" aria-hidden="true" />
              <span className="os-bin-label text-xs font-semibold uppercase tracking-wider">Delete</span>
            </div>
              {footerLinks}
            </div>
          ) : (
            <>
              {!compactFooter && <div className="os-rail-footer-cluster">{footerLinks}</div>}
              {footerMoreOpen && (
                <div className="os-rail-footer-popout" id="swarm-more-actions" role="group" aria-label="Rail actions"
                  onKeyDown={event => {
                    if (!['ArrowDown','ArrowUp','Home','End'].includes(event.key)) return
                    const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled),a[href]'))
                    if (!items.length) return
                    const index = items.indexOf(document.activeElement as HTMLElement)
                    event.preventDefault()
                    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 :
                      (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
                    items[next]?.focus()
                  }}>
                  <button type="button" className="os-rail-footer-btn os-rail-hidden-agents rounded-md px-2 py-1.5 hover:bg-base-300/30"
                    aria-haspopup="dialog"
                    aria-label={`Hidden Agents ${hiddenCount} (${hiddenCount} hidden)`}
                    title={`Hidden Agents (${hiddenCount})`}
                    data-testid="os-hidden-bots-button"
                    onClick={() => {
                      // The palette outlives this menu row. Return focus to the
                      // persistent trigger before opening the existing dialog.
                      footerMoreRef.current?.focus({ preventScroll: true })
                      setFooterMoreOpen(false)
                      openSearchPalette({filterHidden:true, hiddenIds:resolvedHiddenIds, hiddenRows:hiddenRailRows})
                    }}>
                    <EyeOff className="h-4 w-4 shrink-0" aria-hidden="true" data-testid="os-hidden-bots-icon"/>
                    <span className="os-menu-label">Hidden Agents</span>
                    <span className="os-rail-hidden-count text-xs font-mono" data-testid="os-hidden-bots-count">{hiddenCount}</span>
                  </button>
                  <button type="button" className="os-rail-footer-btn os-rail-stats rounded-md px-2 py-1.5 hover:bg-base-300/30"
                    data-testid="os-rail-stats" title="Stats" aria-label="Stats"
                    onClick={() => { setFooterMoreOpen(false); openSettingsSheet({ section: 'usage-quotas' }); if (narrow) onClose?.() }}>
                    <ChartColumn className="h-4 w-4 shrink-0" aria-hidden="true" /><span className="os-menu-label">Stats</span>
                  </button>
                  {([
                    { label: 'Plugins', id: 'os-plugins-button', icon: Plug, event: OPEN_PLUGINS_EVENT },
                    { label: 'Routines', id: 'os-calendar-button', icon: Calendar, event: OPEN_CALENDAR_EVENT },
                    { label: 'Groups', id: 'os-teams-button', icon: Users, event: OPEN_TEAM_COMPOSER_EVENT },
                  ] as const).map(({ label, id, icon: Icon, event }) =>
                    <button type="button" key={id} data-testid={id}
                      className="os-rail-footer-btn rounded-md px-2 py-1.5 hover:bg-base-300/30"
                      title={label} aria-label={label} aria-haspopup="dialog"
                      onClick={() => { setFooterMoreOpen(false); window.dispatchEvent(new CustomEvent(event,{detail:{scope:'global'}})) }}>
                      <Icon className="h-4 w-4 shrink-0" aria-hidden="true" /><span className="os-menu-label">{label}</span>
                    </button>)}
                  {compactFooter && footerLinks}
                </div>
              )}
            </>
          )}

        </div>
        </div>
      </aside>

      {remotesPopupOpen && (
        <RemoteSessionsPopup
          isOpen={true}
          anchorRef={remotesAnchorRef}
          onClose={() => setRemotesPopupOpen(false)}
          remotes={ownerRemotes}
          localInstanceTitle={hostname||defaultHostname()}
          selectedInstanceId={instance?.id??(!ownerCatalogVerified&&selectedRemoteId?'unverified':'')}
          catalogState={ownerCatalogState}
          onSwitchInstance={async id=>{
            if(id){
              const owner=remoteCatalogOwner
              if(!owner||!ownerCatalogVerified||!ownsRailPreview(owner)||!instances.some(row=>row.id===id&&row.configured!==false&&row.base_url_placeholder!==true&&row.usable!==false&&isRemoteOpenEligible(row)))return
              await refreshRailPreviewScope()
              if(!ownsRailPreview(owner))return
            }
            navigate(id?'/chat?remote='+encodeURIComponent(id):'/chat')
            if(narrow)onClose?.()
          }}
          align={sideAwarePopupAlign(railSide)}
          onOpenSettingsRemotes={() => {
            setRemotesPopupOpen(false)
            openSettingsSheet({ section: 'remotes' })
            if (narrow) onClose?.()
          }}
        />
      )}
      {pluginsOpen ? (
        <Suspense fallback={null}>
          <PluginsPopup globalView={pluginsGlobal} open={pluginsOpen} onClose={() => setPluginsOpen(false)} />
        </Suspense>
      ) : null}
      {calendarOpen ? (
        <Suspense fallback={null}>
          <AgentCalendarView
            open={calendarOpen}
            globalView
            onClose={() => setCalendarOpen(false)}
            agents={agents}
          />
        </Suspense>
      ) : null}

      {picker ? (
        <Suspense fallback={null}>
          <SessionPicker
            open
            title={picker.title ?? ''}
            sessions={picker.sessions ?? []}
            /* The group picker is filled synchronously from the rail's own
               already-loaded rows, so there is no fetch and no error to
               report — but the state is still resolved through the one owner
               rather than asserted inline, so the seat picker and the group
               picker cannot drift. */
            listState={osSessionListState({ rows: picker.sessions ?? [] })}
            onClose={closePicker}
            onSelect={selectSession}
          />
        </Suspense>
      ) : null}

      {sessionPicker ? (
        <Suspense fallback={null}>
          <SessionPicker
            open
            agentName={sessionPicker.agentName ?? ''}
            sessions={sessionPicker.sessions ?? []}
            listState={sessionPicker.listState}
            onClose={() => setSessionPicker(null)}
            onNewSession={() => {
              const agentId = sessionPicker.agentId
              if (agentId) void startNewAgentSession(agentId)
            }}
            onSelect={(session) => {
              const agentId = sessionPicker.agentId || session.agentId
              navigate(sessionHref(agentId, session.id))
              onClose?.()
            }}
          />
        </Suspense>
      ) : null}

      {cliPicker ? (
      <Suspense fallback={null}>
      <CliSessionPicker
        open
        agentName={cliPicker?.agentName ?? ''}
        cli={cliPicker?.cli ?? ''}
        sessions={cliPicker?.sessions ?? []}
        selectedFolder={cliPicker ? folderRequestValue(cliPicker.agentId) : undefined}
        listState={cliPicker?.listState ?? osSessionListState({ loading: true })}
        continueTargets={hopContinueTargets(
          cliPicker?.cli ?? '',
          cliQuery.data?.clis?.length ? cliQuery.data.clis : FALLBACK_CLIS,
        )}
        onClose={() => setCliPicker(null)}
        onSelect={(session) => {
          if (!cliPicker) return
          void applyCliSession({
            agentId: cliPicker.agentId,
            cli: cliPicker.cli,
            session,
          })
        }}
        onStartNew={() => {
          if (!cliPicker) return
          void applyCliSession({
            agentId: cliPicker.agentId,
            cli: cliPicker.cli,
            startNew: true,
          })
        }}
        onContinueOn={(session, targetCli) => {
          if (!cliPicker) return
          void continueCliSessionOn({
            agentId: cliPicker.agentId,
            fromCli: cliPicker.cli,
            session,
            toCli: targetCli,
          })
        }}
      />
      </Suspense>
      ) : null}

      {menu && (
        <RailContextMenu
          agentName={menu.agentName}
          x={menu.x}
          y={menu.y}
          items={menuItems}
          menuRef={menuRef}
          onSelect={handleMenuSelect}
          onSubSelect={(parentId, childId) => {
            if (parentId === 'move-to') handleMoveTo(menu.agentId, childId)
            if (parentId === 'bubble-theme') handleBubbleTheme(menu.agentId, childId)
          }}
        />
      )}
      {sectionMenu && (
        <RailContextMenu
          agentName={sectionMenu.sectionName || 'section'}
          x={sectionMenu.x}
          y={sectionMenu.y}
          items={sectionMenuItemsForOpen}
          menuRef={menuRef}
          onSelect={handleSectionMenuSelect}
        />
      )}
      {/* #2364 — the Section working-Folder dialog. It is rendered from the
          section that is being edited, and saving writes the same section
          state the preferences sync already PATCHes, so this is a form over
          existing state rather than a new resource. */}
      <SectionFolderDialog
        open={Boolean(sectionFolderSectionId)}
        sectionName={
          sectionState.sections.find((section) => section.id === sectionFolderSectionId)
            ?.name ?? ''
        }
        value={sectionFolderSectionId ? sectionFolder(sectionState, sectionFolderSectionId) : ''}
        onClose={() => setSectionFolderSectionId(null)}
        onSubmit={(folder) => {
          if (sectionFolderSectionId) applySectionFolder(sectionFolderSectionId, folder)
        }}
      />
      <RailOverlays
        paneMenu={paneMenu}
        paneMenuItems={paneMenuItems}
        onPaneMenuSelect={handlePaneMenuSelect}
        deleteConfirm={deleteConfirm}
        onDeleteCancel={() => setDeleteConfirm(null)}
        onDeleteConfirm={confirmDeleteRow}
        notifyHint={notifyHint}
        onNotifyRetry={() => void retryNotifyPermission()}
        onNotifyDismiss={() => setNotifyHint(null)}
        addWizardOpen={addWizardOpen}
        onAddWizardClose={() => setAddWizardOpen(false)}
        onAddWizardCreated={handleAgentCreated}
        onAddWizardSelect={handleAgentSelected}
        menuRef={menuRef}
      />
      {folderPicker ? (
        <DirectoryPickerModal
          open
          onClose={closeFolderPicker}
          initialPath={folderPicker.initialPath}
          onSelect={commitFolderPicker}
        />
      ) : null}
    </>
  )
}
