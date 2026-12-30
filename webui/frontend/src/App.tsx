import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { loadRailSide, RAIL_SIDE_EVENT, type RailSide } from './lib/railSide'
import { pageModalIsOpen } from './lib/typingFocus'
import { BrowserRouter as Router, Navigate, Route, Routes, useLocation } from 'react-router-dom'
import { showsProviderOverview } from './lib/initialLanding'
import {
  ENGINE_SWITCH_PROOF_PATH,
  IA_1447_PROOF_PATH,
  LIBRARY_SCOPE_PROOF_1311_PATH,
  REACTIONS_1411_PROOF_PATH,
  ROUTINES_1395_PROOF_PATH,
  ROUTINE_TOOLS_PROOF_PATH,
  ROUTINE_TOOLS_PROOF_1406_PATH,
  ROUTINE_TOOLS_PROOF_1410_PATH,
  AGENT_PILL_PROOF_1676_PATH,
  FOLDER_PILL_PROOF_1704_PATH,
  BADGE_PILL_PROOF_1715_PATH,
  ADD_BOT_MENU_PROOF_1674_PATH,
  AGENT_SELECTOR_PROOF_1697_PATH,
  HOST_CLI_TIP_PROOF_1703_PATH,
  PROVIDER_CHIP_PROOF_1812_PATH,
  HERMES_PROOF_1810_PATH,
  COMPOSER_PICKER_PROOF_PATH,
  EFFORT_AGENT_CONFIG_PROOF_PATH,
  EXTERNAL_TASK_PROOF_2165_PATH,
  PILL_CHROME_PROOF_PATH,
  IMAGE_STACK_PROOF_2236_PATH,
  ANIMATED_AVATAR_PROOF_PATH,
  SUBAGENT_HISTORY_PROOF_2558_PATH,
  SUBAGENT_FANOUT_PROOF_2559_PATH,
  isIa1447ProofEnabled,
} from './pages/proofPaths'
import AgentSidebar from './components/AgentSidebar'
import type { SearchPaletteOptions } from './components/searchPaletteKernel'
import { OPEN_AGENT_EDITOR_EVENT, type OpenAgentEditorDetail } from './lib/agentSettings'
import { OPEN_TEAM_EDITOR_EVENT, type OpenTeamEditorDetail } from './components/teamEditorKernel'
import { OPEN_TEAM_COMPOSER_EVENT, type OpenTeamComposerDetail } from './components/teamComposerKernel'
import { CLOSE_SETTINGS_EVENT, OPEN_SETTINGS_EVENT, SETTINGS_SECTION_PARAM, type OpenSettingsDetail } from './components/settings/kernel'
import {
  OPEN_HIDDEN_EVENT,
  OPEN_LLM_PROFILES_EVENT,
  OPEN_TEAMS_EVENT,
  OPEN_TEMPLATES_EVENT,
} from './lib/chromeOverlay'
import { RailChromeProvider, SwipeHint } from './components/RailChrome'
import { ToastProvider } from './components/DaisyUI'
import { isExperimentalEnabled } from './experimental/flags'
import { useRailEdgeSwipe } from './lib/railEdgeSwipe'
import { useHerdrStatusFeed } from './lib/useHerdrStatusFeed'
import { isNarrowViewport, subscribeNarrowViewport } from './lib/narrowViewport'
import { useViewportTier } from './lib/responsivePrefs'
import {
  loadTabletStickyDock,
  saveTabletStickyDock,
  subscribeTabletStickyDock,
} from './lib/tabletStickyDock'
import { dismissSwipeHint, isSwipeHintDismissed } from './lib/swipeHint'
import {
  initialTheme,
  persistTheme,
  resolveTheme,
  nextTheme,
  subscribeSystemTheme,
  THEME_SET_EVENT,
  THEME_TOGGLE_EVENT,
  THEME_STORAGE_KEY,
  type Theme,
  type ResolvedTheme,
} from './lib/theme'
import { applyFontFamily, loadFontFamily } from './lib/fontFamily'
import { applyChatWidth } from './lib/chatWidth'
import { applyBadgeHiddenAttribute } from './lib/badgeFieldPrefs'
import { applyHeaderIdentityAttribute } from './lib/headerIdentityPrefs'
import { applySidePaneBottomLayoutAttribute } from './lib/sidePaneBottomLayoutPrefs'
import { subscribeViewportTier } from './lib/responsivePrefs'
import { ChatHeaderSurfaceProvider, setChatHeaderSuppressed } from './lib/chatHeaderSurface'

const ChatPage = lazy(() => import('./pages/ChatPage'))
const RoomChatPage = lazy(() => import('./pages/RoomChatPage'))
const AgentRouterPage = lazy(() => import('./pages/AgentRouterPage'))
const FleetDashboardPage = lazy(() => import('./pages/FleetDashboardPage'))
const EngineSwitchProof1324 = lazy(() => import('./pages/EngineSwitchProof1324'))
const Ia1447Proof = lazy(() => import('./pages/Ia1447Proof'))
const ReactionProof1411 = lazy(() => import('./pages/ReactionProof1411'))
const Routines1395Proof = lazy(() => import('./pages/Routines1395Proof'))
const RoutineToolsProof1403 = lazy(() => import('./pages/RoutineToolsProof1403'))
const RoutineToolsProof1406 = lazy(() => import('./pages/RoutineToolsProof1406'))
const RoutineToolsProof1410 = lazy(() => import('./pages/RoutineToolsProof1410'))
const LibraryScopeProof1311 = lazy(() => import('./pages/LibraryScopeProof1311'))
const AgentPillProof1676 = lazy(() => import('./pages/AgentPillProof1676'))
const FolderPillProof1704 = lazy(() => import('./pages/FolderPillProof1704'))
const BadgePillProof1715 = lazy(() => import('./pages/BadgePillProof1715'))
const AddBotMenuProof1674 = lazy(() => import('./pages/AddBotMenuProof1674'))
const AgentSelectorProof1697 = lazy(() => import('./pages/AgentSelectorProof1697'))
const HostCliTipProof1703 = lazy(() => import('./pages/HostCliTipProof1703'))
const ProviderChipProof1812 = lazy(() => import('./pages/ProviderChipProof1812'))
const HermesEmptyAgentProof1810 = lazy(() => import('./pages/HermesEmptyAgentProof1810'))
const ComposerPickerProof1809 = lazy(() => import('./pages/ComposerPickerProof1809'))
const EffortAgentConfigProof = lazy(() => import('./pages/EffortAgentConfigProof'))
const ExternalTaskProof2165 = lazy(() => import('./pages/ExternalTaskProof2165'))
const PillChromeProof = lazy(() => import('./pages/PillChromeProof'))
const ImageStackProof2236 = lazy(() => import('./pages/ImageStackProof2236'))
const AnimatedAvatarProof = lazy(() => import('./pages/AnimatedAvatarProof'))
const SubagentHistoryProof2558 = lazy(() => import('./pages/SubagentHistoryProof2558'))
const SubagentFanoutProof2559 = lazy(() => import('./pages/SubagentFanoutProof2559'))
const SearchPalette = lazy(() => import('./components/SearchPalette'))
const AgentEditor = lazy(() => import('./components/AgentEditor'))
const TeamEditor = lazy(() => import('./components/TeamEditor'))
const TeamComposer = lazy(() => import('./components/TeamComposer'))
const TeamsSheet = lazy(() => import('./components/overlays/TeamsSheet'))
const SettingsSheet = lazy(() => import('./components/SettingsSheet'))
const TemplatesGallery = lazy(() => import('./components/TemplatesGallery'))
const CommandPalette = lazy(() => import('./experimental/CommandPalette'))

// #1629: ChatPage is the single heaviest first-party surface and the only
// major screen still statically imported into the shell; it dragged the whole
// chat feature tree (~300 KB minified) into index-*.js and blew the 600 KB
// bundle budget. Same pattern as AgentRouterPage/SettingsSheet above:
// route-level lazy with a null fallback (no spinner flash). The chat chunk is
// not modulepreloaded, so the main pane stays empty until that request — and
// the markdown chunk behind it — finishes.

/** EXPERIMENTAL: ⌘K command palette (see experimental/README.md). */
const SHOW_COMMAND_PALETTE = isExperimentalEnabled('command_palette')

export { THEME_STORAGE_KEY }

function applyDocumentTheme(theme: ResolvedTheme) {
  if (typeof document === 'undefined') return
  const value = theme === 'dark' ? 'dark' : 'light'
  const bg = theme === 'dark' ? '#0c0c0c' : '#f4f4f5'
  document.documentElement.setAttribute('data-theme', value)
  document.documentElement.style.backgroundColor = bg
  if (document.body) document.body.style.backgroundColor = bg
}

applyDocumentTheme(resolveTheme(initialTheme()))

// #1227: apply the cached font family before first paint (flicker-free boot).
applyFontFamily(loadFontFamily())
applyChatWidth()

// #1901: stamp which of the floating agent badge's optional fields this device
// tier paints, before first paint, for the same reason — the badge is the first
// thing in the chat pane and a boot that painted it in full and then removed
// two rows would reflow under the reader. The value is the ACTIVE tier's hidden
// set, so the re-stamp on a tier change below is what makes the per-tier half
// of the preference real.
applyBadgeHiddenAttribute()
applyHeaderIdentityAttribute()
applySidePaneBottomLayoutAttribute()

/** Keep query string when aliasing a legacy chat path onto `/chat`. */
export function chatPathWithSearch(search: string): string {
  if (!search) return '/chat'
  return search.startsWith('?') ? `/chat${search}` : `/chat?${search}`
}

/**
 * #524: normalize a `/teams/<id>` deep link onto the `?team=<id>` query form
 * ChatPage already implements. Both `/teams/demo-team` and the literal
 * `/teams/#demo-team` (fragment form — the id never reaches the router's
 * pathname) resolve to `/chat?team=demo-team`; other query params survive.
 * Returns null when there is no id (plain `/teams/`), which falls back to `/`.
 */
export function teamsPathSearch(pathname: string, search = '', hash = ''): string | null {
  const rest = pathname.replace(/^\/teams\/?/, '')
  let id = decodeURIComponent(rest.replace(/\/+$/, '')).trim()
  if (!id && hash) id = decodeURIComponent(hash.replace(/^#/, '')).trim()
  if (!id) return null
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)
  params.set('team', id)
  return `/chat?${params.toString()}`
}

/** A bare root is observational; every existing deep link keeps chat. */
function RootLanding() {
  const { search, hash } = useLocation()
  return <Suspense fallback={null}>{showsProviderOverview(search, hash) ? <FleetDashboardPage /> : <ChatPage />}</Suspense>
}

/** Route element: bounce /teams/<id> onto the canonical ?team= form. */
function TeamPathRedirect() {
  const location = useLocation()
  const target = teamsPathSearch(location.pathname, location.search, location.hash)
  if (!target) return <Navigate to="/" replace />
  return <Navigate to={target} replace />
}

/**
 * Product chrome is Grok-Bot: left rail + the selected agent's chat.
 * `/agents` is Agent Router (own chrome). Bare `/` is the provider overview;
 * `/chat` and all root query/hash deep links retain the rail + composer.
 * Composer + menu is Compact (REQ-37). Operator Django pages stay on
 * Search / the settings gear.
 */
function settingsReturnRoute() {
  const url = new URL(window.location.href)
  url.searchParams.delete('settings')
  url.searchParams.delete(SETTINGS_SECTION_PARAM)
  return url.href
}

function trySettingsReturnFocus(node: Element | null): boolean {
  if (!(node instanceof HTMLElement) || !node.isConnected ||
      node.closest('[inert], [hidden], [aria-hidden="true"], [aria-disabled="true"]') ||
      node.matches(':disabled') || getComputedStyle(node).visibility !== 'visible') return false
  const rect = node.getBoundingClientRect()
  if (!rect.width || !rect.height || rect.bottom <= 0 || rect.right <= 0 ||
      rect.top >= window.innerHeight || rect.left >= window.innerWidth) return false
  node.focus({ preventScroll: true })
  return document.activeElement === node
}

function App() {
  const [themePreference, setThemePreference] = useState<Theme>(initialTheme)
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>(() =>
    resolveTheme(initialTheme()),
  )
  const [narrow, setNarrow] = useState(isNarrowViewport)
  const [railOpen, setRailOpen] = useState(() => !isNarrowViewport())
  // Which edge the rail docks to; the layout and the settings sheet mirror.
  const [railSide, setRailSide] = useState<RailSide>(() => loadRailSide())
  useEffect(() => {
    const sync = () => setRailSide(loadRailSide())
    window.addEventListener(RAIL_SIDE_EVENT, sync)
    return () => window.removeEventListener(RAIL_SIDE_EVENT, sync)
  }, [])
  const [swipeHint, setSwipeHint] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchOptions, setSearchOptions] = useState<SearchPaletteOptions | undefined>()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsDetail, setSettingsDetail] = useState<OpenSettingsDetail | null>(null)
  // #2190 — where the sheet's section lives in the URL. `SettingsSheet` writes
  // it; keeping a copy here is what lets the Back button leave the sheet instead
  // of leaving the app, and what makes the browser's forward button re-open the
  // section it was on. Cleared on close so a later open does not start by
  // re-targeting a section from a visit that has ended.
  const [settingsSectionParam, setSettingsSectionParam] = useState<string | null>(null)
  const settingsOpener = useRef<{ node: HTMLElement; route: string } | null>(null)
  const settingsRestore = useRef<typeof settingsOpener.current>(null)
  const closeSettings = useCallback(() => {
    settingsRestore.current = settingsOpener.current
    settingsOpener.current = null
    setSettingsOpen(false)
    setSettingsSectionParam(null)
  }, [])
  useLayoutEffect(() => {
    if (settingsOpen) return
    const opener = settingsRestore.current
    settingsRestore.current = null
    if (!opener) return
    // The parent unmounts the native dialog; its isOpen=false effect never runs.
    // Restore only after that React commit, including the native Escape path.
    const frame = window.requestAnimationFrame(() => {
      if (settingsReturnRoute() !== opener.route || pageModalIsOpen()) return
      const active = document.activeElement
      if (active && active !== document.body && active !== document.documentElement) return
      if (trySettingsReturnFocus(opener.node)) return
      // On a phone the Settings action closes the drawer. Do not focus its inert
      // gear or reopen the drawer over chat just to get focus back.
      for (const selector of [
        'button[aria-label="Open agent list"], button[aria-label="Open agents sidebar"]',
        '#os-main [aria-label="Chat message"]',
        '#os-main',
      ]) {
        if (Array.from(document.querySelectorAll(selector)).some(trySettingsReturnFocus)) break
      }
    })
    return () => window.cancelAnimationFrame(frame)
  }, [settingsOpen])
  const [agentEditorOpen, setAgentEditorOpen] = useState(false)
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null)
  const [editingAgentName, setEditingAgentName] = useState<string | undefined>()
  const [agentEditorSection, setAgentEditorSection] = useState<string | undefined>()
  const [agentEditorRunId, setAgentEditorRunId] = useState<string | undefined>()
  const [teamEditorOpen, setTeamEditorOpen] = useState(false)
  const [editingTeamId, setEditingTeamId] = useState<string | null>(null)
  const [editingTeamName, setEditingTeamName] = useState<string | null>(null)
  const [teamComposerOpen, setTeamComposerOpen] = useState(false)
  const [teamComposerMemberIds, setTeamComposerMemberIds] = useState<string[]>([])
  const [teamSetup, setTeamSetup] = useState<OpenTeamComposerDetail["setup"]>()
  const [teamsSheetOpen, setTeamsSheetOpen] = useState(false)
  const [templatesOpen, setTemplatesOpen] = useState(false)

  // The tablet tier can pin the rail in-flow (no backdrop, no auto-dismiss on
  // pick), mirroring desktop behaviour. Mobile never docks (no room); desktop
  // is always docked, so the pref only bites on tablet.
  const [tabletDocked, setTabletDocked] = useState(loadTabletStickyDock)
  useEffect(() => subscribeTabletStickyDock(setTabletDocked), [])

  // #833 tier hook lives below with the shell attribute effect; the docked
  // derivation joins the two here so pickFromRail can close over it.
  const viewportTier = useViewportTier()
  const railDocked = viewportTier === 'tablet' && tabletDocked

  const openRail = useCallback(() => setRailOpen(true), [])
  const closeRail = useCallback(() => {
    if (!narrow) return
    setRailOpen(false)
  }, [narrow])
  const pickFromRail = useCallback(() => {
    // A docked tablet rail behaves like desktop — picking an agent never
    // dismisses it. Only the undocked drawer auto-closes.
    if (!narrow || railDocked) return
    setRailOpen(false)
    if (viewportTier === 'mobile' && !isSwipeHintDismissed()) setSwipeHint(true)
  }, [narrow, railDocked, viewportTier])
  const dismissHint = useCallback(() => {
    dismissSwipeHint()
    setSwipeHint(false)
  }, [])

  // #833: shell tier attribute — CSS adapts to the active viewport tier
  // (mobile / tablet / desktop) without re-render latency.
  useEffect(() => {
    document.documentElement.setAttribute('data-viewport', viewportTier)
    return () => document.documentElement.removeAttribute('data-viewport')
  }, [viewportTier])

  useEffect(() => {
    return subscribeNarrowViewport((next) => {
      setNarrow(next)
      if (next) {
        // A pinned tablet rail stays open across the tier boundary.
        setRailOpen(loadTabletStickyDock())
      } else {
        setRailOpen(true)
        setSwipeHint(false)
      }
    })
  }, [])

  // The restore gesture follows the dock: a right-docked rail is restored from
  // the right edge, not the historical left one.
  useRailEdgeSwipe(narrow && !railOpen && !searchOpen && !settingsOpen, railSide, openRail)

  // #1445: Settings is not a chat route. Keep ChatPage mounted, but clear the
  // chat navbar so a stale AnythingLLM/team identity cannot leak into it.
  // Layout (not a passive effect) so the module-level flag lands before paint.
  // ChatHeaderSurfaceProvider also hides in the same render as the sheet.
  useLayoutEffect(() => {
    setChatHeaderSuppressed(settingsOpen)
  }, [settingsOpen])
  useEffect(() => () => setChatHeaderSuppressed(false), [])

  useLayoutEffect(() => {
    applyDocumentTheme(resolvedTheme)
  }, [resolvedTheme])

  useEffect(() => {
    persistTheme(themePreference)
    setResolvedTheme(resolveTheme(themePreference))
    if (themePreference === 'system') {
      return subscribeSystemTheme((resolved) => setResolvedTheme(resolved))
    }
  }, [themePreference])

  // #1729: the Herdr status feed is armed here, above the rail, so every
  // seat's status arrives whether or not its chat is mounted. Mounting it in
  // the sidebar instead would make the notification depend on the rail being
  // open — the exact silence this issue exists to remove.
  useHerdrStatusFeed()

  // #1227: mirror a font-family change made in another tab.
  useEffect(() => {
    const syncFont = () => applyFontFamily(loadFontFamily())
    const syncPresentation = () => { syncFont(); applyChatWidth() }
    window.addEventListener('storage', syncPresentation)
    return () => window.removeEventListener('storage', syncPresentation)
  }, [])

  // #1901: the badge's field attribute carries the ACTIVE tier's hidden set, so
  // crossing a tier boundary has to restamp it. Subscribe rather than read
  // `useViewportTier()` in an effect body: this is the same channel the rest of
  // the pane's per-tier machinery listens on, and a resize that lands while
  // Settings is closed still has to take effect.
  // The side-pane bottom stamp is not in this list. It mirrors the hamburger's
  // open session, and a resize that rewrites it from storage leaves the
  // document saying collapsed while that group is still open.
  useEffect(
    () =>
      subscribeViewportTier(() => {
        applyBadgeHiddenAttribute()
        applyHeaderIdentityAttribute()
      }),
    [],
  )

  useEffect(() => {
    const onToggle = () => setThemePreference((prev) => nextTheme(prev))
    const onSet = (event: Event) => {
      const detail = (event as CustomEvent<Theme>).detail
      if (detail === 'light' || detail === 'dark' || detail === 'system') {
        setThemePreference(detail)
      }
    }
    const onOpenSearch = (event: Event) => {
      const detail = (event as CustomEvent<SearchPaletteOptions>).detail
      setSearchOptions(detail)
      setSearchOpen(true)
    }
    const onOpenHidden = () => {
      setSearchOptions({ filterHidden: true, tab: 'Agents' })
      setSearchOpen(true)
    }
    const onOpenSettings = (event: Event) => {
      const detail = (event as CustomEvent<OpenSettingsDetail>).detail ?? {}
      if (detail.trigger instanceof HTMLElement && detail.trigger.isConnected) {
        settingsOpener.current = { node: detail.trigger, route: settingsReturnRoute() }
      }
      setSettingsDetail(detail)
      setSettingsOpen(true)
      const urlSection = new URLSearchParams(window.location.search).get(SETTINGS_SECTION_PARAM)
      setSettingsSectionParam(
        detail.section && urlSection === detail.section ? detail.section : null,
      )
    }
    // #2190 — the sheet is asking to close because its URL parameter went away
    // (Back, or a navigation to a chat URL that carries no settings parameter).
    // `settingsOpen` is the whole condition: App renders the sheet only while it
    // is true, so this cannot close a sheet that was never open.
    const onCloseSettings = () => {
      settingsOpener.current = null
      setSettingsOpen(false)
    }
    const onOpenLlmProfiles = () => {
      settingsOpener.current = null
      setSettingsDetail({ section: 'llm-profiles' })
      setSettingsOpen(true)
    }
    const onOpenAgentEditor = (event: Event) => {
      const detail = (event as CustomEvent<OpenAgentEditorDetail>).detail
      const agentId = String(detail?.agentId || '').trim()
      // An empty id paints "Edit agent" and hides Subagents — the seat
      // lookup never runs, so Primary looks like a worker.
      if (!agentId) return
      setEditingAgentId(agentId)
      setEditingAgentName(typeof detail?.agentName === 'string' ? detail.agentName.trim() : undefined)
      setAgentEditorSection(detail?.section)
      setAgentEditorRunId(detail?.runId)
      setAgentEditorOpen(true)
    }
    const onOpenTeamEditor = (event: Event) => {
      const detail = (event as CustomEvent<OpenTeamEditorDetail>).detail
      setEditingTeamId(detail?.teamId ?? null)
      setEditingTeamName(detail?.teamName ?? null)
      setTeamEditorOpen(true)
    }
    const onOpenTeamComposer = (event: Event) => {
      const detail = (event as CustomEvent<OpenTeamComposerDetail>).detail
      const memberIds = Array.isArray(detail?.memberIds)
        ? detail.memberIds.filter((id): id is string => typeof id === 'string' && !!id.trim())
        : []
      setTeamComposerMemberIds([...new Set(memberIds)])
      setTeamSetup(typeof detail?.setup?.goal === 'string' && typeof detail.setup.sequential === 'boolean'
        ? detail.setup : undefined)
      setTeamComposerOpen(true)
    }
    const onOpenTeams = () => setTeamsSheetOpen(true)
    const onOpenTemplates = () => setTemplatesOpen(true)
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setSearchOpen((prev) => !prev)
      }
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener(THEME_TOGGLE_EVENT, onToggle)
    window.addEventListener(THEME_SET_EVENT, onSet)
    window.addEventListener('swarm:open-search', onOpenSearch)
    window.addEventListener(OPEN_HIDDEN_EVENT, onOpenHidden)
    window.addEventListener(OPEN_SETTINGS_EVENT, onOpenSettings)
    window.addEventListener(CLOSE_SETTINGS_EVENT, onCloseSettings)
    window.addEventListener(OPEN_LLM_PROFILES_EVENT, onOpenLlmProfiles)
    window.addEventListener(OPEN_AGENT_EDITOR_EVENT, onOpenAgentEditor)
    window.addEventListener(OPEN_TEAM_EDITOR_EVENT, onOpenTeamEditor)
    window.addEventListener(OPEN_TEAM_COMPOSER_EVENT, onOpenTeamComposer)
    window.addEventListener(OPEN_TEAMS_EVENT, onOpenTeams)
    window.addEventListener(OPEN_TEMPLATES_EVENT, onOpenTemplates)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener(THEME_TOGGLE_EVENT, onToggle)
      window.removeEventListener(THEME_SET_EVENT, onSet)
      window.removeEventListener('swarm:open-search', onOpenSearch)
      window.removeEventListener(OPEN_HIDDEN_EVENT, onOpenHidden)
      window.removeEventListener(OPEN_SETTINGS_EVENT, onOpenSettings)
      window.removeEventListener(CLOSE_SETTINGS_EVENT, onCloseSettings)
      window.removeEventListener(OPEN_LLM_PROFILES_EVENT, onOpenLlmProfiles)
      window.removeEventListener(OPEN_AGENT_EDITOR_EVENT, onOpenAgentEditor)
      window.removeEventListener(OPEN_TEAM_EDITOR_EVENT, onOpenTeamEditor)
      window.removeEventListener(OPEN_TEAM_COMPOSER_EVENT, onOpenTeamComposer)
      window.removeEventListener(OPEN_TEAMS_EVENT, onOpenTeams)
      window.removeEventListener(OPEN_TEMPLATES_EVENT, onOpenTemplates)
    }
  }, [])

  return (
    <Router>
      <ProofOrShell>
      <ToastProvider>
        {SHOW_COMMAND_PALETTE ? (
          <Suspense fallback={null}>
            <CommandPalette />
          </Suspense>
        ) : null}
        {searchOpen ? (
          <Suspense fallback={null}>
            <SearchPalette
              open={searchOpen}
              options={searchOptions}
              onClose={() => {
                setSearchOpen(false)
                setSearchOptions(undefined)
              }}
            />
          </Suspense>
        ) : null}
        {settingsOpen ? (
          <Suspense fallback={null}>
            <SettingsSheet
              isOpen={settingsOpen}
              // #2190: clear the remembered section before the next visit.
              onClose={closeSettings}
              sectionParam={settingsSectionParam}
              onSectionParamChange={setSettingsSectionParam}
              blueprintId={settingsDetail?.blueprintId}
              teamId={settingsDetail?.teamId}
              initialSection={settingsDetail?.section}
              definitionKind={settingsDetail?.definitionKind}
              definitionId={settingsDetail?.definitionId}
              initialAddRemote={settingsDetail?.addRemote}
              initialProviderId={settingsDetail?.providerId}
              initialRemoteId={settingsDetail?.remoteId}
              focusRateLimits={settingsDetail?.focusRateLimits}
              initialAddCliName={settingsDetail?.addCliName}
              initialOpenNavigation={settingsDetail?.openNavigation}
            />
          </Suspense>
        ) : null}
        {agentEditorOpen ? (
          <Suspense fallback={null}>
            <AgentEditor
              isOpen={agentEditorOpen}
              onClose={() => {
                setAgentEditorOpen(false)
                setAgentEditorSection(undefined)
                setAgentEditorRunId(undefined)
              }}
              agentId={editingAgentId}
              agentName={editingAgentName}
              initialSection={agentEditorSection}
              initialRunId={agentEditorRunId}
            />
          </Suspense>
        ) : null}
        {teamEditorOpen ? (
          <Suspense fallback={null}>
            <TeamEditor
              isOpen={teamEditorOpen}
              onClose={() => setTeamEditorOpen(false)}
              teamId={editingTeamId}
              teamName={editingTeamName}
            />
          </Suspense>
        ) : null}
        {teamComposerOpen ? (
          <Suspense fallback={null}>
            <TeamComposer
              isOpen={teamComposerOpen}
              initialMemberIds={teamComposerMemberIds}
              initialSetup={teamSetup}
              onClose={() => setTeamComposerOpen(false)}
            />
          </Suspense>
        ) : null}
        {teamsSheetOpen ? (
          <Suspense fallback={null}>
            <TeamsSheet
              isOpen={teamsSheetOpen}
              onClose={() => setTeamsSheetOpen(false)}
            />
          </Suspense>
        ) : null}
        {templatesOpen ? (
          <Suspense fallback={null}>
            <TemplatesGallery
              open={templatesOpen}
              onClose={() => setTemplatesOpen(false)}
            />
          </Suspense>
        ) : null}
        <RailChromeProvider value={{ narrow, railOpen, railSide, openRail, closeRail }}>
          {/* The shell is sized from `--os-viewport-h` (see `.os-app-viewport`
              in index.css), NOT `h-screen`. `h-screen` compiles to a hardcoded
              `height: 100vh`, which on mobile Chrome is the LARGE viewport:
              taller than the screen, so the composer sat below the fold at
              first paint and the document scrolled instead of the transcript. */}
          <div
            className="os-app-viewport flex min-h-0 flex-col bg-base-100 text-base-content"
            data-theme={resolvedTheme === 'dark' ? 'dark' : 'light'}
            data-narrow-viewport={narrow ? 'true' : undefined}
          >
            <a
              href="#os-main"
              className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:m-2 focus:rounded focus:bg-primary focus:px-3 focus:py-2 focus:text-primary-content"
            >
              Skip to main content
            </a>
            {/* The rail docks left (default) or right; the Settings sheet
                mirrors to the opposite edge for one-handed reach. */}
            <div
              className={`flex min-h-0 flex-1 ${railSide === 'right' ? 'flex-row-reverse' : ''}`}
              data-testid="rail-dock-row"
              data-rail-side={railSide}
            >
              <AgentSidebar
                open={narrow ? railOpen : true}
                narrow={narrow}
                onClose={closeRail}
                onPick={pickFromRail}
                onOpenSearch={() => setSearchOpen(true)}
                tabletDocked={railDocked}
                onToggleTabletDock={narrow ? () => saveTabletStickyDock(!tabletDocked) : undefined}
              />
              <div className="flex min-w-0 flex-1 flex-col">
                <main id="os-main" className="min-h-0 min-w-0 flex-1 overflow-hidden" tabIndex={-1}>
                  {/* #1445: Settings is an overlay, not a route. Hide the chat
                      navbar in this render so a stale AnythingLLM/team identity
                      cannot paint beside the sheet. */}
                  <ChatHeaderSurfaceProvider suppressed={settingsOpen}>
                  <Routes>
                    <Route path="/" element={<RootLanding />} />
                    <Route path="/chat" element={<Suspense fallback={null}><ChatPage /></Suspense>} />
                    <Route path="/chat/*" element={<Suspense fallback={null}><ChatPage /></Suspense>} />
                    <Route path="/rooms/:roomId" element={<Suspense fallback={null}><RoomChatPage /></Suspense>} />
                    <Route path="/teams" element={<TeamPathRedirect />} />
                    <Route path="/teams/*" element={<TeamPathRedirect />} />
                    <Route path="/fleet" element={<Suspense fallback={null}><FleetDashboardPage /></Suspense>} />
                    <Route path="/agents" element={<Suspense fallback={null}><AgentRouterPage /></Suspense>} />
                    <Route path="/agents/*" element={<Suspense fallback={null}><AgentRouterPage /></Suspense>} />
                    <Route
                      path={ENGINE_SWITCH_PROOF_PATH}
                      element={<Suspense fallback={null}><EngineSwitchProof1324 /></Suspense>}
                    />
                    <Route path="*" element={<Navigate to="/" replace />} />
                  </Routes>
                  </ChatHeaderSurfaceProvider>
                </main>
              </div>
            </div>
            <SwipeHint
              open={viewportTier === 'mobile' && narrow && swipeHint && !railOpen}
              side={railSide}
              onDismiss={dismissHint}
            />
          </div>
        </RailChromeProvider>
      </ToastProvider>
      </ProofOrShell>
    </Router>
  )
}

function ProofOrShell({ children }: { children: ReactNode }) {
  const location = useLocation()
  // Off in production builds. `vite` dev keeps it; the capture preview sets
  // VITE_IA_1447_PROOF=1. A normal `/chat` load never mounts the harness.
  const proof = (() => {
    if (isIa1447ProofEnabled() && location.pathname === IA_1447_PROOF_PATH) {
      return <Ia1447Proof />
    }
    if (location.pathname === ROUTINES_1395_PROOF_PATH) {
      return <Routines1395Proof />
    }
    if (location.pathname === ROUTINE_TOOLS_PROOF_PATH) {
      return <RoutineToolsProof1403 />
    }
    if (location.pathname === ROUTINE_TOOLS_PROOF_1406_PATH) {
      return <RoutineToolsProof1406 />
    }
    if (location.pathname === ROUTINE_TOOLS_PROOF_1410_PATH) {
      return <RoutineToolsProof1410 />
    }
    if (location.pathname === REACTIONS_1411_PROOF_PATH) {
      return <ReactionProof1411 />
    }
    if (location.pathname === LIBRARY_SCOPE_PROOF_1311_PATH) {
      return <LibraryScopeProof1311 />
    }
    if (location.pathname === AGENT_PILL_PROOF_1676_PATH) {
      return <AgentPillProof1676 />
    }
    if (location.pathname === FOLDER_PILL_PROOF_1704_PATH) {
      return <FolderPillProof1704 />
    }
    if (location.pathname === BADGE_PILL_PROOF_1715_PATH) {
      return <BadgePillProof1715 />
    }
    if (location.pathname === ADD_BOT_MENU_PROOF_1674_PATH) {
      return <AddBotMenuProof1674 />
    }
    if (location.pathname === AGENT_SELECTOR_PROOF_1697_PATH) {
      return <AgentSelectorProof1697 />
    }
    if (location.pathname === HOST_CLI_TIP_PROOF_1703_PATH) {
      return <HostCliTipProof1703 />
    }
    if (location.pathname === PROVIDER_CHIP_PROOF_1812_PATH) {
      return <ProviderChipProof1812 />
    }
    if (location.pathname === HERMES_PROOF_1810_PATH) {
      return <HermesEmptyAgentProof1810 />
    }
    if (location.pathname === COMPOSER_PICKER_PROOF_PATH) {
      return <ComposerPickerProof1809 />
    }
    if (location.pathname === EFFORT_AGENT_CONFIG_PROOF_PATH) {
      return <EffortAgentConfigProof />
    }
    if (location.pathname === EXTERNAL_TASK_PROOF_2165_PATH) {
      return <ExternalTaskProof2165 />
    }
    if (location.pathname === PILL_CHROME_PROOF_PATH) {
      return <PillChromeProof />
    }
    if (location.pathname === IMAGE_STACK_PROOF_2236_PATH) {
      return <ImageStackProof2236 />
    }
    if (location.pathname === ANIMATED_AVATAR_PROOF_PATH) {
      return <AnimatedAvatarProof />
    }
    if (location.pathname === SUBAGENT_HISTORY_PROOF_2558_PATH) {
      return <SubagentHistoryProof2558 />
    }
    if (location.pathname === SUBAGENT_FANOUT_PROOF_2559_PATH) {
      return <SubagentFanoutProof2559 />
    }
    return null
  })()
  if (proof) {
    return <Suspense fallback={null}>{proof}</Suspense>
  }
  return <>{children}</>
}

export default App
