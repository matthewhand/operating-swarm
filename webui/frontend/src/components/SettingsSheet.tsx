import { revealActiveSettingsTab } from '../lib/settingsTabStrip'
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import brandMark from '../../public/webui-geometric.svg?raw'
import { useInRouterContext, useSearchParams } from 'react-router'

import {
} from '../lib/railSide'

import {
  useQuery,
} from '@tanstack/react-query'


import {
  Button,
  Modal,
  useToast,
} from './DaisyUI'

import DefinitionPane from './DefinitionPane'



import McpServersPane from './McpServersPane'
import PluginsServersPane from './PluginsServersPane'
import WorkspaceControlsPane from './settings/panes/WorkspaceControlsPane'
import CliAgentsSettingsPane from './CliAgentsSettingsPane'

import ImageGenPane from './ImageGenSettings'
import SpeechPane from './SpeechSettings'
import ProvidersPane from './ProvidersPane'
import RolesSettingsPane from './RolesSettingsPane'
import SandboxesSettingsPane from './SandboxesSettingsPane'
import DesktopPoolSettingsPane from './settings/panes/DesktopPoolSettingsPane'
import UsageQuotasPane from './settings/panes/UsageQuotasPane'

import {
  fetchBlueprints,
} from '../lib/api'








import { OVERLAY_CHROME_CLASSES } from '../lib/chromeOverlay'
import {
  agentRole,
} from '../lib/agentRoles'


import type { DefinitionKind } from '../lib/definitionExplain'

import {
  loadBumpCompleted,
  loadBumpScope,
  saveBumpScope,
  type BumpScope,
  loadHostnameOverride,
  loadSettingsLayout,
  saveSettingsLayout,
  type SettingsLayout,
  saveBumpCompleted,
} from '../lib/settingsPrefs'

import { HOSTNAME_CHANGED_EVENT, dispatchHostnameChanged } from '../lib/hostname'



import {
  DEFAULT_AUTO_COMPRESS_PCT,
  applyHostnameOverride,
  fetchUserPrefs,
  parseAutoCompressPct,
  saveUserPrefs,
} from '../lib/userPrefs'
import {
  DEFAULT_CONTEXT_STRATEGY,
  DEFAULT_CULL_FRACTION_PCT,
  DEFAULT_CULL_TRIGGER_PCT,
  parseContextStrategy,
  parseCullFractionPct,
  parseCullTriggerPct,
} from '../lib/contextCull'
// Panes/helpers extracted to src/components/settings/ —
// the facade re-exports them so external specifiers are unchanged.
import {
  BlueprintsListPane,
  BlueprintEditorPane,
  RemotesCatalogPane,
  BackendAuditPane,
  SeatDoctorPane,
  OperatorActivityPane,
  RetentionPane,
  HostnamePane,
  AboutMePane,
  ViewportActionsVisibilityControl,
  AestheticsPane,
  DemoSectionProfileControl,
  GeneralPane,
  RailPane,
  GroupingTaxonomyPane,
  SystemPane,
  LlmProfilesPane,
  ExperimentalPane,
} from './settings/panes'
import { customToCatalogBlueprint, titleCase, ModuleLink, EMPTY_BLUEPRINTS } from './settings/shared'
import {
  OPEN_SETTINGS_EVENT,
  openSettingsSheet,
  SETTINGS_SECTIONS,
  SETTINGS_SEARCH_CONTENT,
  SETTINGS_SECTION_NAMES,
  SETTINGS_NAV,
  SETTINGS_NAV_CATEGORIES,
  SETTINGS_SEARCH_DEBOUNCE_MS,
  SETTINGS_SECTION_PARAM,
  isSettingsSection,
  settingsDetailFromQuery,
  settingsNavMatches,
  visibleSettingsNavGroups,
  navGroupsForSurface,
  settingsSectionOfferedInSurface,
  settingsNavItem,
  firstVisibleSettingsSection,
  resolveSettingsSectionId,
} from './settings/kernel'
import { ConfirmDialog } from './settings/ConfirmDialog'
// #1882 — the surface toggle's persisted value and its shared owner.
import {
  DEFAULT_SETTINGS_SURFACE,
  SETTINGS_SURFACE_KEY,
  saveSettingsSurface,
  settingsSurfaceFromPrefs,
  type SettingsSurface,
} from './settings/surfaceMode'
import {
  SettingsUnsavedBoundary,
  usePendingSettingsDrafts,
} from './settings/unsavedEdits'
import { FlaskConical, LayoutGrid, List, Search, Server, Settings2, Wrench } from 'lucide-react'
import { OPEN_GENERATIONS_EVENT } from './settings/generationsEntry'
import { BLUEPRINTS_STALE_TIME_MS } from '../lib/blueprintsCatalog'
// The same section index serves the sidebar and compact mobile picker.
import './settings/settingsTabs.css'
import type {
  SettingsSection,
  OpenSettingsDetail,
  SettingsSheetProps,
} from './settings/kernel'
export { BlueprintsListPane, BlueprintEditorPane, RemotesCatalogPane, BackendAuditPane, SeatDoctorPane, OperatorActivityPane, RetentionPane, HostnamePane, AboutMePane, ViewportActionsVisibilityControl, AestheticsPane, DemoSectionProfileControl, GeneralPane, RailPane, GroupingTaxonomyPane, SystemPane, LlmProfilesPane, ExperimentalPane }
export { customToCatalogBlueprint, titleCase, ModuleLink, EMPTY_BLUEPRINTS }
export { OPEN_SETTINGS_EVENT, openSettingsSheet, SETTINGS_SECTIONS, SETTINGS_SEARCH_CONTENT, SETTINGS_SECTION_NAMES, SETTINGS_NAV, SETTINGS_NAV_CATEGORIES, isSettingsSection, settingsDetailFromQuery, settingsNavMatches, visibleSettingsNavGroups, SETTINGS_SECTION_PARAM, resolveSettingsSectionId }
export type { SettingsSection, OpenSettingsDetail, SettingsSheetProps }

const SETTINGS_CATEGORY_ICONS = {
  operator: Settings2,
  seats: Server,
  host: Wrench,
  advanced: FlaskConical,
} as const

interface SettingsNavigationProps {
  layout: SettingsLayout
  section: SettingsSection
  query: string
  open: boolean
  scrollerRef: RefObject<HTMLDivElement>
  onQuery: (query: string) => void
  onOpen: (open: boolean) => void
  onSelect: (section: SettingsSection) => void
  /** #1882 — which rows the rail offers. A view filter, not access control. */
  surface: SettingsSurface
  /** #1882 — persist the surface through the shared preference owner. */
  onSurfaceChange: (surface: SettingsSurface) => void
}

/** One searchable index serves both the sidebar and the phone section picker. */
function SettingsNavigation({
  section, query, open, scrollerRef, onQuery, onOpen, onSelect, surface, onSurfaceChange, layout,
}: SettingsNavigationProps) {
  const indexId = useId()
  // Both filters, and they are separate on purpose: `query` is the operator's
  // search and may move the pane (#2193), while `surface` is which rows exist to
  // be found. Folding them together would let the toggle navigate.
  const groups = navGroupsForSurface(query, surface)
  const count = groups.reduce((total, group) => total + group.items.length, 0)
  const surfaceToggleId = `${indexId}-surface`

  return (
    <nav
      aria-label="Settings sections"
      className="os-settings-nav"

    >
      <div className="os-settings-nav__brand flex items-center gap-2 px-3 pt-3 pb-2">
        <img
          src={'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(brandMark)}
          alt=""
          width={28}
          height={28}
          className="os-brand-mark-geometric shrink-0"
        />
        <span className="text-sm font-semibold tracking-tight">Operating Swarm</span>
      </div>
      <div className="os-settings-nav__search">
        <Search size={17} aria-hidden="true" />
        <input
          type="search"
          placeholder="Search settings…"
          value={query}
          onFocus={() => onOpen(true)}
          onChange={(event) => { onQuery(event.target.value); onOpen(true) }}
          aria-label="Search settings"
          aria-controls={indexId}
        />
      </div>
      {/* #1882 — the surface toggle, above the rail so it is reachable at every
          viewport tier including the phone layout where the rail list itself is
          collapsed behind the chooser.

          The label is the honest one. #1882: "It is a view filter, not access
          control… it must never be described as permissions." So this says which
          sections are *listed*, and the help text says what that does not do —
          a deep link still opens any pane. Calling it "Advanced" would be the
          opposite failure, because that is the word the three ad-hoc disclosures
          already use for three different halves.

          A real `<select>` rather than a checkbox: the state is one of two named
          surfaces, and a two-state checkbox cannot name which one is on without
          the label doing the work. */}
      <div className="os-settings-nav__body" ref={scrollerRef}>
        <div className="os-settings-nav__surface">
          <label className="os-settings-nav__surface-label" htmlFor={surfaceToggleId}>
            Sections listed
          </label>
          <select
            id={surfaceToggleId}
            data-testid="settings-surface-toggle"
            className="select select-sm w-full"
            value={surface}
            onChange={(event) => onSurfaceChange(event.target.value === 'operator' ? 'operator' : 'simple')}
          >
            <option value="simple">Simple</option>
            <option value="operator">All (operator)</option>
          </select>
          <p className="os-settings-nav__surface-help">
            A view filter, not access control — a link to any section still opens it.
          </p>
        </div>
        <div id={indexId} className="os-settings-nav__scroll" data-open={open}>
          <ul className="os-settings-nav__list">
            {groups.flatMap((group) => {
              const { caption } = SETTINGS_NAV_CATEGORIES.find(({ id }) => id === group.category)!
              const Icon = SETTINGS_CATEGORY_ICONS[group.category]
              return [
                <li key={`cat:${group.category}`} className="menu-title" data-category={group.category}>
                  {layout === 'grid' && <Icon size={18} className="os-settings-nav__category-icon" aria-hidden="true" />}
                  <span>{group.title}</span>
                  {layout === 'grid' && <small>{caption}</small>}
                </li>,
                ...group.items.map((item) => (
                  <li key={item.id} data-category={group.category}>
                    <button
                      type="button"
                      className={`os-settings-nav__tab${section === item.id ? ' menu-active' : ''}`}
                      aria-current={section === item.id ? 'page' : undefined}
                      aria-label={item.label}
                      aria-describedby={layout === 'grid' && item.description ? `${indexId}-${item.id}-caption` : undefined}
                      onClick={() => onSelect(item.id)}
                    >
                      <span>{item.label}</span>
                      {layout === 'grid' && item.description && (
                        <small id={`${indexId}-${item.id}-caption`}>{item.description}</small>
                      )}
                    </button>
                  </li>
                )),
              ]
            })}
            {count === 0 && (
              <li className="os-settings-nav__empty" data-testid="settings-nav-empty">
                <p className="text-xs font-medium">
                  No settings section matches “{query.trim()}”
                </p>
                <p className="mt-1 text-xs text-base-content/60">
                  Search covers section names and the labels of the controls they
                  render, not the text inside a pane. Try a control you can see on
                  the page — “Override per task”, “Cull trigger”,
                  “Add a remote” — or part of a section name.
                </p>
              </li>
            )}
          </ul>
          {/* Always mounted, so a screen reader has the live region before the first
              keystroke lands in it: an element that arrives already carrying its
              text is a status message most readers never announce. Same shape as
              ChatWidthControl's save status. `empty:hidden` keeps the idle box out
              of the flow, so nothing moves. */}
          <p
            role="status"
            aria-live="polite"
            data-testid="settings-nav-count"
            className="os-settings-nav__count empty:hidden"
          >
            {query.trim()
              ? `${count} ${count === 1 ? 'section' : 'sections'} found`
              : ''}
          </p>
        </div>
      </div>
    </nav>
  )
}








/**
 * Right-docked DaisyUI settings sheet.
 *
 * Opens as `modal` + `modal-end` over the SPA (not a top-nav eject to Django).
 * Gear opens Remotes / Retention / Hostname / LLM profiles / System. Blueprints
 * is a catalog list (same ids the agent-editor picker uses). Selecting an item
 * shows that recipe — not Remotes. Django `/settings/` stays the operator dump.
 */
/**
 * #2190 — the sheet's one writer for `?settings-section=<id>`.
 *
 * `ChatPage` is the one reader (it has to be: on a cold load or a Back the sheet
 * does not exist yet, so nothing inside the sheet can open it). Keeping the
 * writer in a child component rather than in the sheet's body is what lets the
 * sheet be rendered outside a router at all — see the `useInRouterContext` guard
 * at the call site.
 *
 * Three transitions, and the asymmetry between them is the whole design:
 *
 *  - **Open pushes.** The sheet writes a new history entry, so the browser Back
 *    button leaves the sheet and lands the operator where they were. Without the
 *    push, Back would leave the whole application.
 *  - **Switching replaces.** An operator who clicks through four sections should
 *    not have to press Back four times; the sections are not four places, they
 *    are one place with four panes.
 *  - **Closing removes.** And it removes on *unmount*, not only on the Close
 *    button, because the sheet can also go away through the Generations entry, a
 *    route change, or Back itself. Leaving the parameter behind would re-open a
 *    sheet the operator deliberately closed on the next reload, and would turn a
 *    copied URL into a link to a modal rather than to the chat under it.
 *
 * `sectionParam` is `App`'s record of what is in the address bar. That is what
 * makes push-vs-replace decidable across the sheet's own unmount: a ref inside
 * the sheet dies with it, so the next open would push a second entry for what is
 * really the same visit and Back would appear to do nothing.
 */
function SettingsSectionUrlSync({
  isOpen,
  section,
  sectionParam,
  onSectionParamChange,
}: {
  isOpen: boolean
  section: SettingsSection
  sectionParam: string | null
  onSectionParamChange?: (next: string | null) => void
}) {
  const setSearchParams = useSearchParams()[1]

  const strip = useCallback(() => {
    setSearchParams(
      (prev) => {
        if (!prev.has(SETTINGS_SECTION_PARAM)) return prev
        const next = new URLSearchParams(prev)
        next.delete(SETTINGS_SECTION_PARAM)
        return next
      },
      { replace: true },
    )
  }, [setSearchParams])

  // On unmount only, and deliberately in its own effect with an **empty**
  // dependency list — every way the sheet can disappear has to be covered, and
  // only a mount-once cleanup covers all of them. Idempotent with the `!isOpen`
  // branch below, which is the shape a host that keeps the sheet mounted and
  // closed needs.
  //
  // The empty dependency list is load-bearing, not a lint appeasement:
  // `setSearchParams` is re-created by react-router whenever `location.search`
  // changes, so a cleanup depending on `strip` would run again immediately after
  // this component's own first write and delete the parameter it had just
  // published. That failure is silent — the URL simply never keeps the section —
  // so the two callbacks are held in refs and the effect never re-runs.
  const publishedRef = useRef<string | null>(sectionParam)
  publishedRef.current = sectionParam
  const publishRef = useRef(onSectionParamChange)
  publishRef.current = onSectionParamChange
  const stripRef = useRef(strip)
  stripRef.current = strip
  // Whether this sheet instance was ever open, which is what decides if it may
  // touch the address bar on the way out — NOT whether `sectionParam` still holds
  // a value. An earlier version keyed the cleanup on `sectionParam`, and the host
  // clears that state in its own `onClose` *before* the sheet unmounts, so the
  // cleanup always saw `null`, always returned early, and never stripped: the sheet
  // closed and left `?settings-section=roles` in the URL, so the next reload
  // re-opened the sheet the operator had just dismissed. Measured in Chromium by
  // the C3 check in `measure-settings-navigation-2190.mjs`.
  const wasOpenRef = useRef(false)
  if (isOpen) wasOpenRef.current = true
  // ONE owner for "this sheet is done with the address bar", used by both exits.
  //
  // The gate is `wasOpenRef`, never `sectionParam`, and that is the whole fix. A
  // host clears `sectionParam` inside its own `onClose`, which runs BEFORE the
  // sheet sees `isOpen === false` and before it unmounts — so keying either exit on
  // `sectionParam` meant both always read `null`, both always returned early, and
  // neither ever stripped. Measured in Chromium: the sheet closed and left
  // `?settings-section=roles` in the address bar, so the next reload re-opened the
  // sheet the operator had just dismissed (check C3 in
  // `measure-settings-navigation-2190.mjs`). Both exit shapes need it: `App`
  // unmounts the sheet, and a host that keeps it mounted and closed takes the
  // `isOpen` branch.
  //
  // The latch is cleared after releasing, so a sheet that is closed and reopened
  // strips exactly once per open.
  const releaseSectionParam = useCallback(() => {
    if (!wasOpenRef.current) return
    wasOpenRef.current = false
    publishRef.current?.(null)
    stripRef.current()
  }, [])
  useEffect(() => () => releaseSectionParam(), [releaseSectionParam])

  useEffect(() => {
    if (!isOpen) {
      releaseSectionParam()
      return
    }
    if (sectionParam === section) return
    const opening = sectionParam === null
    onSectionParamChange?.(section)
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev)
        next.set(SETTINGS_SECTION_PARAM, section)
        return next
      },
      opening ? { replace: false } : { replace: true },
    )
    // `setSearchParams` is stable in react-router v6. `onSectionParamChange` is
    // an inline arrow in `App`, so depending on it would re-publish on every App
    // render; `sectionParam` is the published value and must be a dependency,
    // or the effect could not tell "already written" from "not yet written".
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, section, sectionParam])

  return null
}

export default function SettingsSheet(props: SettingsSheetProps) {
  // #2194 — the registry that makes an unsaved draft visible to the sheet has to
  // live *above* the component that reads it, so the boundary is a wrapper
  // rather than something the sheet's own body can render around itself. It
  // mounts and unmounts with the sheet, so a closed sheet holds no drafts and
  // the next open starts from the operator's real state.
  return (
    <SettingsUnsavedBoundary>
      <SettingsSheetBody {...props} />
    </SettingsUnsavedBoundary>
  )
}

function defaultSectionForSurface(surface: SettingsSurface): SettingsSection {
  return surface === 'simple' ? 'aesthetics' : 'retention'
}

function SettingsSheetBody({
  isOpen,
  onClose,
  blueprintId,
  teamId,
  initialSection,
  definitionKind,
  definitionId,
  initialAddRemote = false,
  initialProviderId = null,
  focusRateLimits = false,
  initialRemoteId = null,
  initialAddCliName = null,
  sectionParam = null,
  onSectionParamChange,
  initialSurface = null,
  initialOpenNavigation = false,
}: SettingsSheetProps) {
  const hasExplicitTarget = Boolean(
    initialSection || initialProviderId || initialRemoteId || initialAddCliName || blueprintId,
  )
  // #2194 — the sheet's own `<dialog>`, so the refusal portals into the top-layer
  // element that contains it. See the `dialogRef` prop and `ConfirmDialog`'s
  // `portalTarget`.
  const sheetDialogRef = useRef<HTMLDialogElement>(null)
  const inRouterContext = useInRouterContext()
  const { success, error: toastError } = useToast()
  const [section, setSection] = useState<SettingsSection>(() => {
    if (initialSection) return initialSection
    return defaultSectionForSurface(initialSurface ?? DEFAULT_SETTINGS_SURFACE)
  })
  const [layout, setLayout] = useState<SettingsLayout>(loadSettingsLayout)
  const [hostname, setHostname] = useState(() => loadHostnameOverride())
  const hostnameDirtyRef = useRef(false)
  // #1882 — which rows the rail offers. Defaults to `simple` in the first render
  // (before the server record lands) so the sheet never flashes the operator
  // half at someone inspecting the simple surface; the load below replaces it
  // with the stored value.
  const [surface, setSurface] = useState<SettingsSurface>(initialSurface ?? DEFAULT_SETTINGS_SURFACE)
  // The stored value is applied only if the operator has not touched the toggle
  // since the sheet opened. Without this, a slow load would overwrite a choice
  // made in the first second — the same race `hostnameDirtyRef` already guards
  // for the hostname field, and for the same reason.
  const surfaceDirtyRef = useRef(false)
  const [autoCompressPct, setAutoCompressPct] = useState(80)
  const [contextStrategy, setContextStrategy] = useState<'compress' | 'cull'>('compress')
  const [cullTriggerPct, setCullTriggerPct] = useState(90)
  const [cullFractionPct, setCullFractionPct] = useState(50)
  // Seats for the Showcase profile, from the same catalog query the
  // blueprints pane uses (fetched here at sheet scope).
  const showcaseCatalogQuery = useQuery({
    queryKey: ['blueprints'],
    queryFn: fetchBlueprints,
    staleTime: BLUEPRINTS_STALE_TIME_MS,
    retry: 1,
  })
  const demoRows = useMemo(
    () =>
      (Array.isArray(showcaseCatalogQuery.data?.data)
        ? showcaseCatalogQuery.data.data
        : EMPTY_BLUEPRINTS
      ).map((item) => ({
        id: item.id,
        kind: item.kind ?? null,
      })),
    [showcaseCatalogQuery.data],
  )
  const [selectedBlueprintId, setSelectedBlueprintId] = useState(blueprintId || '')
  const [bumpCompleted, setBumpCompleted] = useState(() => loadBumpCompleted())
  const [bumpScope, setBumpScope] = useState<BumpScope>(() => loadBumpScope())
  const [searchQuery, setSearchQuery] = useState('')
  // #2193 — what the operator has typed, and what the rail is actually filtered
  // by. They are two values because the debounce is a real delay, and collapsing
  // them would either re-introduce the per-keystroke filtering #2193 asks to
  // remove or make the input lag behind the keyboard. The input always shows
  // `searchQuery`; only the rail and the auto-select read `debouncedQuery`.
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [navigationOpen, setNavigationOpen] = useState(
    () => isOpen && (initialOpenNavigation || !hasExplicitTarget),
  )
  // #2194 — the section a switch was refused for, and what it would have cost.
  // Held as state rather than a ref so the dialog is rendered from render state
  // and a re-render cannot lose the refusal the operator is looking at.
  const [refusedSwitch, setRefusedSwitch] = useState<{
    to: SettingsSection
    summary: string
    from: SettingsSection
  } | null>(null)
  const sectionStripRef = useRef<HTMLDivElement>(null)
  const paneTitleRef = useRef<HTMLHeadingElement>(null)
  const resolvedDefinitionId = definitionId || teamId || blueprintId || ''
  const resolvedKind: DefinitionKind =
    definitionKind || (teamId ? 'team' : blueprintId ? 'role' : 'blueprint')

  const wasSettingsOpen = useRef(false)
  const previousInitialSection = useRef(initialSection)
  useEffect(() => {
    const opened = !wasSettingsOpen.current && isOpen
    const sectionChanged = previousInitialSection.current !== initialSection
    wasSettingsOpen.current = isOpen
    previousInitialSection.current = initialSection
    if (!isOpen) return
    if (opened) { setLayout(loadSettingsLayout()); savedIndex.current = null }
    // ChatPage reflects the URL we publish back as the same section without
    // openNavigation. That acknowledgement must not close the mobile index.
    if (opened || initialOpenNavigation || sectionChanged) {
      setNavigationOpen(Boolean(initialOpenNavigation || !hasExplicitTarget))
    }
  }, [isOpen, initialOpenNavigation, initialSection, hasExplicitTarget])

  useEffect(() => {
    if (!isOpen) return
    let cancelled = false
    hostnameDirtyRef.current = false
    surfaceDirtyRef.current = false
    void fetchUserPrefs().then((server) => {
      if (cancelled) return
      // #1882 — the stored surface, through the shared preference owner, and
      // cancelled on unmount like every other read in this effect. `cancelled` is
      // checked first so a resolve after the sheet closes cannot set state on an
      // unmounted tree.
      if (!surfaceDirtyRef.current) {
        let loadedSurface: SettingsSurface = DEFAULT_SETTINGS_SURFACE
        if (server && !server.empty && server.values?.[SETTINGS_SURFACE_KEY]) {
          loadedSurface = settingsSurfaceFromPrefs(server)
          setSurface(loadedSurface)
        } else if (initialSurface) {
          loadedSurface = initialSurface
          setSurface(initialSurface)
        } else {
          loadedSurface = settingsSurfaceFromPrefs(server)
          setSurface(loadedSurface)
        }
        if (!initialSection && !initialProviderId && !initialRemoteId && !initialAddCliName && !blueprintId) {
          setSection((current) => {
            if (!settingsSectionOfferedInSurface(current, loadedSurface)) {
              return defaultSectionForSurface(loadedSurface)
            }
            return current
          })
        }
      }
      if (server && !server.empty) {
        if (!hostnameDirtyRef.current) {
          applyHostnameOverride(server.hostname_override)
          setHostname(server.hostname_override)
        }
        setAutoCompressPct(parseAutoCompressPct(server.context_auto_compress_pct))
        setContextStrategy(parseContextStrategy(server.context_strategy))
        setCullTriggerPct(parseCullTriggerPct(server.context_cull_trigger_pct))
        setCullFractionPct(parseCullFractionPct(server.context_cull_fraction_pct))
        return
      }
      if (!hostnameDirtyRef.current) {
        setHostname(loadHostnameOverride())
      }
      setAutoCompressPct(
        server ? parseAutoCompressPct(server.context_auto_compress_pct) : DEFAULT_AUTO_COMPRESS_PCT,
      )
      setContextStrategy(
        server ? parseContextStrategy(server.context_strategy) : DEFAULT_CONTEXT_STRATEGY,
      )
      setCullTriggerPct(
        server ? parseCullTriggerPct(server.context_cull_trigger_pct) : DEFAULT_CULL_TRIGGER_PCT,
      )
      setCullFractionPct(
        server ? parseCullFractionPct(server.context_cull_fraction_pct) : DEFAULT_CULL_FRACTION_PCT,
      )
    })
    setBumpCompleted(loadBumpCompleted())
    setBumpScope(loadBumpScope())
    if (initialSection) {
      setSection(initialSection)
      // A handed blueprintId must still pre-select when a section is
      // also handed — the `else if (blueprintId)` branch below is otherwise
      // unreachable for callers like AgentEditor's "Edit blueprint…".
      if (blueprintId) setSelectedBlueprintId(blueprintId)
    } else if (initialAddCliName) {
      // The host-CLI tip hands a detected name; the add form is the
      // only thing that consumes it, so it wins over the provider-id branch.
      setSection('cli-agents')
    } else if (initialProviderId) {
      const kind = initialProviderId.split(':')[0]
      if (kind === 'cli') setSection('cli-agents')
      else if (kind === 'remote') setSection('remotes')
      else setSection('llm-profiles')
    } else if (initialRemoteId) {
      // Deep link from the picker's auth-gap fix button.
      setSection('remotes')
    } else if (blueprintId) {
      setSection('blueprint')
      setSelectedBlueprintId(blueprintId)
    } else {
      const defaultSec = defaultSectionForSurface(initialSurface ?? surface)
      setSection((current) =>
        current === 'blueprint' || current === 'definition' ? defaultSec : current,
      )
    }
    return () => {
      cancelled = true
    }
  }, [isOpen, blueprintId, initialSection, initialProviderId, initialRemoteId, initialAddCliName, initialOpenNavigation, hasExplicitTarget])

  useEffect(() => {
    const onHostnameChanged = (event: Event) => {
      const custom = event as CustomEvent<{ hostname?: string }>
      const updated = custom.detail?.hostname
      if (typeof updated === 'string') {
        setHostname(updated)
      } else {
        setHostname(loadHostnameOverride())
      }
    }
    window.addEventListener(HOSTNAME_CHANGED_EVENT, onHostnameChanged)
    return () => window.removeEventListener(HOSTNAME_CHANGED_EVENT, onHostnameChanged)
  }, [])

  // The generations diagnostics entry lives in this sheet; when it
  // fires, close the sheet so the panel is not hidden behind the modal.
  useEffect(() => {
    if (!isOpen) return
    const onOpenGenerations = () => onClose()
    window.addEventListener(OPEN_GENERATIONS_EVENT, onOpenGenerations)
    return () => window.removeEventListener(OPEN_GENERATIONS_EVENT, onOpenGenerations)
  }, [isOpen, onClose])

  const handleSaveHostname = async (event: FormEvent) => {
    event.preventDefault()
    const next = applyHostnameOverride(hostname)
    hostnameDirtyRef.current = false
    setHostname(next)
    dispatchHostnameChanged(next)
    const saved = await saveUserPrefs({ hostname_override: next })
    if (saved) {
      success('Hostname saved', 'Override stored for this account.')
    } else {
      toastError('Hostname not saved', 'Could not store the override for this account.')
    }
  }

  // #1832 — the nav is generated from `SETTINGS_NAV` in the kernel, and the
  // keyword list that used to be restated inline on each of 24 rows lives there
  // too. `visibleSettingsNavGroups` is the one search predicate, so a section
  // cannot be findable in the nav and unsearchable in the index.
  const currentDestination = settingsNavItem(section)
  const currentCategory = SETTINGS_NAV_CATEGORIES.find((item) => item.id === currentDestination.category)!

  // Keep the inactive surface mounted for dirty forms. Restore the index
  // without scrolling the chosen card to a different position.
  const savedIndex = useRef<{ top: number; card: HTMLElement | null } | null>(null)
  useEffect(() => {
    revealActiveSettingsTab(sectionStripRef.current)
  }, [section])

  const showIndex = () => {
    setNavigationOpen(true)
    requestAnimationFrame(() => {
      const strip = sectionStripRef.current
      if (!strip) return
      const saved = savedIndex.current
      strip.scrollTop = saved?.top ?? 0
      const target = saved?.card?.isConnected ? saved.card :
        strip.closest('nav')?.querySelector<HTMLInputElement>('input[type="search"]')
      target?.focus({ preventScroll: true })
    })
  }

  useEffect(() => { if (!isOpen) setNavigationOpen(false) }, [isOpen])

  // #2193 — the debounce, with its cancellation in the same effect.
  //
  // #2193 asks for three things at once and they share one timer: the rail is
  // filtered by the *debounced* value, so typing does not re-filter per
  // character; the pending timer is cleared on close and on unmount, so a
  // keystroke typed just before the sheet closes cannot land a selection
  // afterwards; and clearing the box restores the full rail through the same
  // path rather than a special case (`settingsNavMatches` treats an empty query
  // as match-all).
  useEffect(() => {
    if (!isOpen) {
      setDebouncedQuery('')
      return
    }
    const timer = window.setTimeout(
      () => setDebouncedQuery(searchQuery),
      SETTINGS_SEARCH_DEBOUNCE_MS,
    )
    return () => window.clearTimeout(timer)
  }, [isOpen, searchQuery])

  // #2194 — one gate for every section change, whatever asked for it.
  //
  // The nav click, the debounced auto-select and the breadcrumb's back all route
  // through `requestSection`, so the unsaved-edit refusal cannot be bypassed by
  // arriving at the same pane a different way. That matters most for the
  // auto-select: it is not an operator action at all, so it is exactly the path
  // that would otherwise discard a draft without the operator ever choosing to.
  const drafts = usePendingSettingsDrafts()
  const requestSection = useCallback(
    (next: SettingsSection, options?: { focus?: boolean }) => {
      // Closing the phone index is unconditional, and it happens BEFORE both
      // early returns. It used to sit after `setSection`, so both paths skipped
      // it: tapping the section you are already on did nothing at all, and a
      // refused switch left the chooser up. `measure-settings.mjs` found the
      // first one by waiting 12s for the pane heading at 320x568 and 390x844
      // while the DOM reported that heading at 260x23 and on screen —
      // `data-navigation-open` was still "true", and that attribute's rule is
      // `.os-settings-shell[data-navigation-open='true'] .os-settings-pane
      // { display: none }`.
      //
      // The order is the fix, not the value. Choosing a section means "show me
      // this pane", so the chooser must let go of the screen whether or not the
      // pane changed underneath it. Re-selecting the current section is a real
      // thing an operator does on a phone, where the row they want is already
      // under their thumb and the pane they are already on is the answer.
      if (options?.focus !== false) setNavigationOpen(false)
      if (next === section) {
        // Re-selecting is a selection, so it owes the same thing a real one does:
        // the pane's heading, focused. Without this the phone index closes and
        // leaves focus on the row that no longer exists, so the next Tab starts
        // from the top of the document — and `measure-settings.mjs` fails at
        // `waitForFunction(() => paneTitleRef === document.activeElement)` with
        // the heading perfectly visible, which is the confusing shape of this bug.
        if (options?.focus !== false) {
          requestAnimationFrame(() => paneTitleRef.current?.focus())
        }
        return
      }
      const blocking = drafts.find((draft) => draft.section === section)
      if (blocking) {
        // The refusal does not close the sheet, but it also must not re-open the
        // chooser behind the dialog it is about to show. The dialog's confirm
        // path calls `requestSection` again, with the index already closed.
        setRefusedSwitch({ to: next, summary: blocking.summary, from: section })
        return
      }
      setSection(next)
      if (options?.focus !== false) {
        requestAnimationFrame(() => paneTitleRef.current?.focus())
      }
    },
    [drafts, section],
  )

  // #1882 — changing the surface is a *listing* change, so it does NOT go
  // through `requestSection` and is NOT gated by the #2194 unsaved-draft
  // refusal. Nothing is discarded: the operator who switches back to `operator`
  // finds their pane exactly as it was, because the toggle never unmounts or
  // replaces the open pane. Gating it would be worse than wrong — refusing to
  // change which rows are listed, because there is a draft in one of them, is a
  // dialog about something the operator did not do.
  //
  // The save is optimistic and reports honestly: `saveSettingsSurface` returns
  // `null` when the write did not land, and the failure path says so instead of
  // leaving the operator believing a machine-readable inspection will show what
  // they just saw.
  const changeSurface = useCallback(
    (next: SettingsSurface) => {
      surfaceDirtyRef.current = true
      setSurface(next)
      void saveSettingsSurface(next).then((stored) => {
        if (stored === next) return
        // The write did not land. Keep the operator's choice on screen — it is
        // what they asked to inspect — and tell them it is not persisted, because
        // #1882's whole premise is that the surface survives switching machines.
        toastError(
          'That view is not saved yet',
          'It will not follow you to another machine until this saves.',
        )
      })
    },
    [toastError],
  )

  // The section an auto-select may move to, as state rather than a ref so the
  // refusal dialog and the auto-select cannot disagree about the destination.
  const [autoSelect, setAutoSelect] = useState<SettingsSection | null>(null)

  // #2193 — select the first surviving section when the current one is filtered
  // out, and do nothing when the set is empty (the real zero-results state
  // #2078 added stays exactly as it is).
  //
  // The destination is computed against the **surface** as well as the query,
  // because "the first surviving item" means the first row the rail is still
  // showing. Without it, the search box walked the sheet out of #1882's simple
  // surface — the rail said "no section matches" and the pane behind it was an
  // operator section the rail does not list. `surface` is in the dependency list
  // for that reason, and only for that reason: the *trigger* above stays
  // surface-free, so flipping the toggle on its own still proposes nothing, and a
  // deep-linked operator pane is still not walked away from.
  // `requestSection` is deliberately absent from the dependency list: it closes
  // over `drafts`, and `drafts` changes whenever any pane re-registers, so
  // depending on it would re-run this effect on an unrelated draft's keystroke
  // and re-select. The destination is state for exactly that reason — the effect
  // only *proposes*, and the proposal is applied by the effect below through the
  // current `requestSection`.
  useEffect(() => {
    if (!isOpen) return
    if (settingsNavMatches(section, debouncedQuery)) {
      setAutoSelect(null)
      return
    }
    setAutoSelect(firstVisibleSettingsSection(debouncedQuery, surface))
  }, [isOpen, section, debouncedQuery, surface])

  useEffect(() => {
    if (!autoSelect) return
    requestSection(autoSelect, { focus: !navigationOpen })
    setAutoSelect(null)
  }, [autoSelect, requestSection, navigationOpen])

  // #2190 — the sheet's own URL, and its one writer.
  //
  // `?settings-section=<id>` is present exactly while the sheet is open, which
  // is what makes a section deep-linkable, refreshable and Back-able without
  // touching `?settings=`'s one-shot contract (#1445 owns that, and the header
  // suppression it drives). The writer is this component, the reader is
  // `ChatPage`, so there is exactly one place a section reaches the address bar.
  //
  // Open pushes, switch replaces, close removes: pushing on open is what gives
  // Back its meaning (it leaves the sheet rather than leaving the app), and
  // replacing on switch keeps Back from walking every section an operator
  // clicked through on the way.
  //
  // `sectionParam` is `App`'s record of what is in the address bar, so "have I
  // already written this?" is a comparison against a value that survives the
  // sheet's own unmount, and the push-vs-replace decision sees the *actual*
  // published value rather than a ref that a previous visit left behind.
  // #1832 — the pane for each section, as an exhaustive record.
  //
  // This was a chain of `{section === 'x' && <XPane />}` that had no way to be
  // incomplete: a nav row with no branch rendered a blank screen and `tsc` said
  // nothing at all. Typed as a `Record` over the union — and that union is itself
  // derived from the nav registry — a registry row added without a pane is now a
  // build error naming the missing key. "Every nav item has a real pane" is
  // enforced by the compiler, not by reading the JSX.
  const changeLayout = (next: SettingsLayout) => {
    if (!navigationOpen) showIndex()
    if (next === layout) return
    setLayout(next)
    if (!saveSettingsLayout(next)) {
      toastError('Layout not saved', 'Browser storage is unavailable. The layout only changed for this visit.')
    }
  }

  const renderPane: Record<SettingsSection, () => ReactNode> = {
  workspace: () => (
    <WorkspaceControlsPane onLeaveSettings={onClose} onSelectSection={requestSection} />
  ),
  general: () => (
    <GeneralPane
      autoCompressPct={autoCompressPct}
      onAutoCompressPct={(next) => {
        const clamped = parseAutoCompressPct(next)
        setAutoCompressPct(clamped)
        void saveUserPrefs({ context_auto_compress_pct: clamped })
      }}
      contextStrategy={contextStrategy}
      onContextStrategy={(next) => {
        const strategy = parseContextStrategy(next)
        setContextStrategy(strategy)
        void saveUserPrefs({ context_strategy: strategy })
      }}
      cullTriggerPct={cullTriggerPct}
      onCullTriggerPct={(next) => {
        const clamped = parseCullTriggerPct(next)
        setCullTriggerPct(clamped)
        void saveUserPrefs({ context_cull_trigger_pct: clamped })
      }}
      cullFractionPct={cullFractionPct}
      onCullFractionPct={(next) => {
        const clamped = parseCullFractionPct(next)
        setCullFractionPct(clamped)
        void saveUserPrefs({ context_cull_fraction_pct: clamped })
      }}
      demoRows={demoRows}
      // #1882 — the pane filters its own control groups by the same table the
      // rail filters sections by. `general`'s section row is `operator` because of
      // the Context knobs, so the row is not offered in a simple rail; this is
      // what keeps the pane's every-user groups correct on the paths that reach it
      // anyway — a deep link, or the toggle flipping while the pane is open.
      surface={surface}
    />
  ),
  providers: () => (
    <ProvidersPane />
  ),
  aesthetics: () => (
    <AestheticsPane />
  ),
  definition: () => (
    <DefinitionPane
      kind={resolvedKind}
      definitionId={resolvedDefinitionId}
      role={resolvedDefinitionId ? agentRole({ id: resolvedDefinitionId }) : undefined}
    />
  ),
  blueprint: () => (
    <BlueprintsListPane
      selectedId={selectedBlueprintId}
      onSelect={setSelectedBlueprintId}
      // #1882 — `blueprint` is filed `every-user`, so it IS one of the four rows the
      // simple surface offers, and that row is right about the catalog and wrong
      // about the editor mounted under it. Forwarding the surface is what stops the
      // pane handing the blueprint *writer* — a `PUT` that persists a seat's
      // Python/API recipe to the box — to the person the simple surface is for.
      surface={surface}
    />
  ),
  remotes: () => (
    <RemotesCatalogPane
      startAdding={initialAddRemote}
      focusRemoteId={initialRemoteId}
      focusProviderId={focusRateLimits ? initialProviderId : null}
    />
  ),
  retention: () => (
    <RetentionPane />
  ),
  hostname: () => (
    <HostnamePane
      value={hostname}
      onChange={(next) => {
        hostnameDirtyRef.current = true
        setHostname(next)
      }}
      onSave={handleSaveHostname}
    />
  ),
  'about-me': () => (
    <AboutMePane />
  ),
  'llm-profiles': () => (
    <LlmProfilesPane focusProviderId={focusRateLimits ? initialProviderId : null} />
  ),
  mcp: () => (
    <McpServersPane />
  ),
  'cli-agents': () => (
    <CliAgentsSettingsPane
      focusProviderId={focusRateLimits ? initialProviderId : null}
      prefillCliName={initialAddCliName}
      // #1882 / A-132 — no `surface` prop: the hop-context disclosure this pane used
      // to gate is now rendered by `RailPane`, which is one of the four rows the
      // simple surface offers. Every control left here is seat wiring or a provider
      // credential, which is the question this section's row is filed on.
    />
  ),
  roles: () => (
    <RolesSettingsPane />
  ),
  sandboxes: () => (
    <SandboxesSettingsPane />
  ),
  'desktop-pool': () => (
    <DesktopPoolSettingsPane />
  ),
  'usage-quotas': () => (
    <UsageQuotasPane />
  ),
  'backend-audit': () => (
    <BackendAuditPane />
  ),
  'seat-doctor': () => (
    <SeatDoctorPane />
  ),
  'operator-activity': () => (
    <OperatorActivityPane />
  ),
  rail: () => (
    <RailPane
      bumpCompleted={bumpCompleted}
      onBumpCompleted={(next) => {
        setBumpCompleted(next)
        saveBumpCompleted(next)
      }}
      bumpScope={bumpScope}
      onBumpScope={(next) => setBumpScope(saveBumpScope(next))}
      demoRows={demoRows}
      // #1882 — `rail` is filed every-user, so it is one of the four rows the simple
      // surface offers. Passing the surface here is what stops the pane handing the
      // demo section profile to exactly the audience the simple surface is for.
      surface={surface}
    />
  ),
  grouping: () => (
    <GroupingTaxonomyPane />
  ),
  'image-gen': () => (
    <ImageGenPane />
  ),
  speech: () => (
    <SpeechPane />
  ),
  system: () => (
    <SystemPane />
  ),
  plugins: () => (
    <PluginsServersPane />
  ),
  experimental: () => (
    <ExperimentalPane />
  ),
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Settings"
      headerActions={
        <div role="group" aria-label="Settings layout" className="os-settings-layout-switch">
          <button type="button" aria-label="Close settings" title="Close settings" onClick={onClose}>
            <span aria-hidden="true">×</span>
          </button>
          {([{ value: 'list', Icon: List }, { value: 'grid', Icon: LayoutGrid }] as const).map(({ value, Icon }) => (
            <button
              key={value}
              type="button"
              aria-label={value === 'list' ? 'List view' : 'Grid view'}
              title={value === 'list' ? 'List view' : 'Grid view'}
              aria-pressed={layout === value}
              onClick={() => changeLayout(value)}
            >
              <Icon size={19} aria-hidden="true" />
            </button>
          ))}
        </div>
      }
      placement="middle"
      size="wizard"
      className={`os-settings-sheet flex max-h-[100dvh] min-h-0 flex-col ${OVERLAY_CHROME_CLASSES} overflow-hidden`}
      // #2194 — the refusal dialog is portalled into THIS element rather than into
      // `document.body`. `showModal()` puts the sheet on the browser's top layer,
      // which paints above every ordinary box, so a body-level portal renders
      // underneath it: measured in real Chromium, `elementFromPoint` over the
      // refusal returned the sheet's own pane and both its buttons were
      // unclickable. jsdom cannot see this, which is why it is measured rather than
      // assumed.
      dialogRef={sheetDialogRef}
    >
      {/* #2190 — the URL sync is a child, not part of the body above, because it
          is the only thing in the sheet that needs a router. A host that mounts
          the sheet outside one (a unit test, an embedding host) must keep working
          exactly as it did before sections had a URL, so the work sits behind
          `useInRouterContext` — the honest test for "is there a router above me".
          Inside one this renders nothing at all and only publishes history. */}
      {inRouterContext ? (
        <SettingsSectionUrlSync
          isOpen={isOpen}
          section={section}
          sectionParam={sectionParam}
          onSectionParamChange={onSectionParamChange}
        />
      ) : null}
      <div className="os-settings-shell" data-navigation-open={navigationOpen} data-settings-layout={layout}>
        <SettingsNavigation
          section={section}
          layout={layout}
          query={debouncedQuery}
          open={navigationOpen}
          scrollerRef={sectionStripRef}
          onQuery={setSearchQuery}
          onOpen={setNavigationOpen}
          onSelect={(next) => {
            const strip = sectionStripRef.current
            savedIndex.current = {
              top: strip?.scrollTop ?? 0,
              card: strip?.querySelector<HTMLElement>('.os-settings-nav__tab:focus') ?? null,
            }
            requestSection(next)
          }}
          surface={surface}
          onSurfaceChange={changeSurface}
        />
        <div className="os-settings-pane">
          <header className="os-settings-pane__header">
            <nav aria-label="Settings breadcrumb" data-testid="settings-breadcrumb">
              <ol className="os-settings-pane__crumbs">
                <li>
                  <button
                    type="button"
                    className="link link-hover"
                    data-testid="settings-breadcrumb-back"
                    onClick={showIndex}
                  >
                    ← All settings
                  </button>
                </li>
                <li aria-hidden="true">/</li>
                <li aria-current="page">{currentDestination.label}</li>
              </ol>
            </nav>
            <p className="os-settings-pane__category">{currentCategory.title}</p>
            <h2 ref={paneTitleRef} tabIndex={-1} className="os-settings-pane__title" aria-label={`${currentDestination.label} settings`}>{currentDestination.label}</h2>
            {currentDestination.description ? <p>{currentDestination.description}</p> : null}
            {/* #1882 — when the open pane is an operator section that the simple
                surface does not list, say so in the pane.

                Without this the surface reads as broken: the operator deep-links
                `?settings-section=llm-profiles`, the rail does not contain the row
                they are looking at, and nothing explains that this is the filter
                working rather than the link failing. It is also the honest place
                for the sentence, because the ticket's own rule is that the filter
                stops nothing — so the pane renders, fully, and only notes that it
                is not on the list. */}
            {!settingsSectionOfferedInSurface(section, surface) && (
              <p className="os-settings-pane__surface-note" data-testid="settings-surface-offlist">
                This is an operator section, so it is not listed in the simple view.
                Switch “Sections listed” to All to see it in the rail.
              </p>
            )}
          </header>
          <div className="os-settings-pane__body">{renderPane[section]()}</div>
        </div>
      </div>

      <div className="modal-action os-settings-footer">
        {/* #2192 — the "Operator dump" escape hatch is gone from here, and the
            Django view it pointed at is not deleted: it is a labelled link
            inside the System pane, which is where an operator who wants the raw
            admin surface can find it by name instead of tripping over it on
            every close. */}
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>
          Close
        </Button>
      </div>

      {/* #2194 — the refusal. Deliberately the shared `ConfirmDialog`, so the
          focus contract, the cancel-is-default rule and the blocked/error
          outcome are the ones every destructive settings action already has
          rather than a second popup with its own behaviour. */}
      <ConfirmDialog
        isOpen={refusedSwitch != null}
        title={
          refusedSwitch
            ? `Unsaved changes in ${settingsNavItem(refusedSwitch.from).label}`
            : 'Unsaved changes'
        }
        consequence={
          refusedSwitch ? (
            <>
              <p>
                {refusedSwitch.summary} You have not saved that yet.
              </p>
              <p>
                Leaving this section for {settingsNavItem(refusedSwitch.to).label} discards it.
                Nothing has been sent to the server.
              </p>
            </>
          ) : null
        }
        confirmLabel="Discard and switch"
        onConfirm={() => {
          if (!refusedSwitch) return
          const to = refusedSwitch.to
          setRefusedSwitch(null)
          // The refusal is what the operator has now answered, so this switch is
          // deliberate: go through `setSection` directly rather than re-entering
          // `requestSection` and being refused by the same draft.
          setSection(to)
          setNavigationOpen(false)
          requestAnimationFrame(() => paneTitleRef.current?.focus())
        }}
        onCancel={() => {
          setRefusedSwitch(null)
          // #2194 — the recovery path, measured: after cancelling, focus was
          // landing on `<body>`. `ConfirmDialog` restores focus to whatever was
          // focused when it opened, and that node is frequently gone by then (the
          // refusal re-renders the sheet), so it gives up and focus falls out of
          // the document entirely. The operator is left with no place to type from.
          //
          // A `requestAnimationFrame` is what makes this stick: it runs AFTER the
          // dialog's own unmount cleanup, so this is the last writer of focus and
          // the pane title — which is the element the pane's heading already makes
          // focusable with `tabIndex={-1}` — wins.
          requestAnimationFrame(() => paneTitleRef.current?.focus())
        }}
        cancelLabel="Keep editing"
        testId="settings-unsaved-switch"
        portalTarget={sheetDialogRef.current}
      />
    </Modal>
  )
}
