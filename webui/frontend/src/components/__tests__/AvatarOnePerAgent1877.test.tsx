/**
 * One avatar per agent — in every seat the agent is rendered, and from exactly
 * one control.
 *
 * ## What was actually wrong
 *
 * The operator filed this as "let me choose a different avatar per surface —
 * sidepane, top pill, chat". The premise does not survive contact with the code,
 * and the difference matters, so it is recorded here rather than papered over:
 *
 *   - **There were never three storage slots.** `avatarThemeByAgent` and
 *     `avatarEyesByAgent` are the only per-agent avatar keys in the product, and
 *     both are keyed by agent id alone. A per-surface key never existed, so
 *     there is nothing in the wild to migrate and nothing a read-fallback would
 *     have to rescue. The suite pins the key inventory so one cannot appear later.
 *
 *   - **There was no per-agent control at all.** `AgentAvatarThemePicker` (the
 *     per-agent chooser) was never mounted by any route; `AgentThemeChooser`
 *     was never rendered; and no `AgentAvatar` call site passed `interactive`,
 *     so the gallery dialog had no reachable trigger. The agent config surface —
 *     the one place an operator configures an agent — had no avatar field. So
 *     "which face does this agent wear" was answerable from Settings → Rail
 *     ("Apply to all agents" / "Reassign unique looks") but not from the agent.
 *
 * The fix is therefore: **one control, on the agent's own config surface,
 * writing the one key that already exists**, plus the guarantee that the four
 * seats that render an agent all read it.
 *
 * ## What is asserted, and how
 *
 * Behaviour on rendered DOM, never a source substring. The falsifier is the
 * end-to-end case: pick a face from the config surface, then read the face off
 * the rail row, the rail pin tile, the chat header and the Add Bot menu, and
 * require all four to be the same face.
 *
 * `size` is deliberately excluded from the comparison. A pin tile, a rail row
 * and an Add Bot entry are different affordances at different tiers; what must
 * match is the FACE — kind, theme, eye state, shape and image.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import type React from 'react'
import AgentAvatar from '../AgentAvatar'
import GroupAvatar from '../GroupAvatar'
import AddBotMenu, { ADD_BOT_MENU_OPTION_TESTID, ADD_BOT_MENU_PANEL_TESTID, ADD_BOT_MENU_TRIGGER_TESTID } from '../AddBotMenu'
import AgentConfigSidepane from '../AgentConfigSidepane'
import { RailSections } from '../sidebar/RailSections'
import { createRowRenderers } from '../sidebar/rowsRender'
import { ChatHeader } from '../../features/chat/ChatHeader'
import { useAgentStore } from '../../lib/agent-store'
import { familyForAvatarTheme } from '../../lib/avatarTheme'

const AGENT_ID = 'codey'
/** No `avatar_path`: a custom image would make every seat show the same <img>
 *  and hide the theme resolution this suite is about. */
const AGENT = { id: AGENT_ID, name: 'Codey' }

const THEME_KEY = 'agent_avatar_theme_by_agent'
const ENABLED_KEY = 'swarm_avatar_themes_enabled'

/** Install a family set WITHOUT dispatching the enabled-themes event, so the
 *  store's REQ-841 rewrite of uninstalled per-agent looks never fires. The
 *  preservation cases below depend on that. */
function installFamilies(families: string[]) {
  localStorage.setItem(ENABLED_KEY, JSON.stringify(families))
}

function storeTheme(theme: string) {
  useAgentStore.setState({ avatarThemeByAgent: { [AGENT_ID]: theme } } as never)
}

/* ------------------------------------------------------------------ */
/* harnesses — each lifted from a suite that already renders the real   */
/* component successfully, rather than hand-rolled prop blobs.         */
/* ------------------------------------------------------------------ */

/**
 * One union of the rail renderers' dependencies. `rowsRender` and
 * `RailSections` take the same injected bag, and both reach deep into it, so a
 * partial blob fails on some unrelated `.includes` rather than on the thing
 * under test. Only the props that change what a face resolves to are set to
 * real values; the rest are inert.
 */
function railDeps(): Record<string, unknown> {
  const noop = vi.fn(() => '')
  return {
    AgentAvatar,
    RailRowSlot: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    Link: ({ children, to }: { children?: React.ReactNode; to?: string }) => (
      <a href={to}>{children}</a>
    ),
    StackedAvatars: () => null,
    GroupAvatar: () => null,
    Users: () => null,
    RailSectionHeader: ({ name }: { name: string }) => <div>{name}</div>,
    RailSectionEmpty: () => null,
    NEEDS_APPROVAL_LABEL: '',
    agentLabel: (a: { name: string }) => a.name,
    agentRole: () => 'default',
    roleBadgeLabel: () => null,
    roleCssClass: () => '',
    isHerdrAgent: () => false,
    isCliRailAgent: () => false,
    isRemoteOffline: () => false,
    isAvatarOnly: () => false,
    isPinnedId: () => true,
    isUnassignedSection: () => false,
    isRailRowSelectable: () => true,
    isRailRowSelected: () => false,
    peekApprovalWait: () => false,
    peekCliRunning: () => false,
    peekRailDrag: () => false,
    rowMenuHandlers: () => ({}),
    formatRailTimestamp: () => '',
    getRowLastMessage: () => ({ snippet: '', timestamp: null }),
    shouldOpenSessionPicker: () => false,
    activeTaskSessionCount: () => 0,
    loadLocalNewChatPerTask: () => false,
    sessionsByAgent: {},
    sessionsForTeam: () => [],
    sessionsForRemote: () => [],
    cliActivityByAgent: {},
    cliRunningIds: new Set<string>(),
    unreadIds: [],
    approvalWaitIds: new Set<string>(),
    resolvedHiddenIds: [],
    rosterById: new Map<string, unknown>(),
    declaredRosterForTeam: () => null,
    stackFacesForTeam: () => [TEAM_FACE],
    stackFacesForRemote: () => [],
    orderedFacesByRecency: () => [],
    markStackWorking: (faces: unknown[]) => ({ faces, anyWorking: false }),
    teamSidepaneStack: (faces: unknown[]) => ({ faces }),
    teamChatFaceStack: (faces: unknown[]) => ({ face: faces[0], remainder: 0 }),
    railTeamStackLayout: (faces: unknown[]) => ({ faces, remainder: 0 }),
    defaultSessionForTeam: () => null,
    defaultSessionForRemote: () => null,
    teamHideId: (id: string) => id,
    remoteHideId: (id: string) => `remote:${id}`,
    resolveMenuKind: () => 'agent',
    parseAgentDragPayload: () => null,
    railKeyboardReorder: vi.fn(),
    selectRailRowRange: vi.fn(),
    toggleRailRowSelection: vi.fn(),
    setSessionPicker: vi.fn(),
    openGroupPicker: vi.fn(),
    allowRowDrop: vi.fn(),
    dropOnSelf: vi.fn(),
    dropReorder: vi.fn(),
    draggingId: null,
    dropTargetId: null,
    dropActive: false,
    listDropActive: false,
    sectionDropId: null,
    activeRail: null,
    activeHerdrRow: null,
    activeSessionId: null,
    activeCliRail: null,
    settingsTick: 0,
    editingSectionId: null,
    editingSectionName: '',
    hiddenCount: 0,
    loadingList: false,
    loadFailed: false,
    visibleCount: 1,
    isMac: false,
    navigate: noop,
    onClose: noop,
    sidebarHref: () => '/chat',
    agentChatHref: (id: string) => `/chat?agent=${id}`,
    openDefinition: vi.fn(),
    pickOrClose: vi.fn(),
    navScrollRef: { current: null },
    updateCanScroll: vi.fn(),
    openPaneMenuAt: vi.fn(),
    openSectionMenuAt: vi.fn(),
    setSectionState: vi.fn(),
    beginRowDrag: vi.fn(),
    finishDrag: vi.fn(),
    dropPinReorder: vi.fn(),
    dropPin: vi.fn(),
    setDropActive: vi.fn(),
  }
}

function renderRailRow() {
  const { renderAgentRow } = createRowRenderers(railDeps() as never)
  return render(<ul>{renderAgentRow(AGENT as never, false)}</ul>)
}

const TEAM = {
  id: 'squad',
  name: 'Squad',
  members: [{ kind: 'api', id: AGENT_ID, agent_id: AGENT_ID, name: 'Codey' }],
}
const TEAM_FACE = { id: AGENT_ID, agentId: AGENT_ID, name: 'Codey' }

function renderRailTeamRow() {
  const { renderTeamRow } = createRowRenderers(railDeps() as never)
  return render(<ul>{renderTeamRow(TEAM as never, false)}</ul>)
}

function renderRailTile() {
  const deps = {
    ...railDeps(),
    Link: ({ children, ...rest }: { children?: React.ReactNode; [key: string]: unknown }) => (
      <a {...rest}>{children}</a>
    ),
    visiblePins: [{ id: AGENT_ID, name: 'Codey' }],
    agents: [AGENT],
    sectionBlocks: [],
    orderedRows: [],
    teams: [],
    remotes: [],
  }
  return render(<RailSections {...(deps as React.ComponentProps<typeof RailSections>)} />)
}

function renderChatHeader() {
  const props: Record<string, unknown> = {
    AgentAvatar,
    GroupAvatar,
    ApiSessionSwitcher: () => null,
    AuxActivityIndicator: () => null,
    CliSessionSwitcher: () => null,
    ComputerControlStub: () => null,
    RemoteSessionSwitcher: () => null,
    Settings: () => null,
    Pencil: () => null,
    Folder: () => null,
    PanelLeft: () => null,
    ThemeToggle: () => null,
    roleCssClass: () => '',
    OPEN_SETTINGS_EVENT: 'swarm:open-settings',
    activeChatAgentId: AGENT_ID,
    selectedBlueprint: AGENT_ID,
    selectedAgentName: 'Codey',
    selectedAgent: AGENT,
    headerFaceAgentId: AGENT_ID,
    auxTasks: [],
    requestAuxCancel: vi.fn(),
    wsRef: { current: null },
    showEmptyRemoteChrome: false,
    showRemotesControl: false,
    activeRemoteId: null,
    configuredRemoteRows: [],
    selectedRemote: null,
    setSearchParams: vi.fn(),
    setGenerationsOpen: vi.fn(),
    cliRemoteSession: null,
    openAgentEditor: vi.fn(),
    openRail: vi.fn(),
    openSettingsSheet: vi.fn(),
    openTeamEditor: vi.fn(),
  }
  return render(<ChatHeader {...(props as React.ComponentProps<typeof ChatHeader>)} />)
}

function renderAddBotMenu() {
  const props = {
    agents: [{ id: AGENT_ID, label: 'Codey' }],
    onCreateBot: vi.fn(),
    onCreateGroupChat: vi.fn(),
    onStartChat: vi.fn(),
  }
  const priorPanels = new Set(screen.queryAllByTestId(ADD_BOT_MENU_PANEL_TESTID))
  const utils = render(<AddBotMenu {...props} />)
  fireEvent.click(within(utils.container).getByTestId(ADD_BOT_MENU_TRIGGER_TESTID))
  // The panel is body-owned. Capture this opening, not an earlier menu from a
  // previous face comparison in the same test.
  const openedPanels = screen.getAllByTestId(ADD_BOT_MENU_PANEL_TESTID)
    .filter((panel) => !priorPanels.has(panel))
  expect(openedPanels).toHaveLength(1)
  return { ...utils, panel: openedPanels[0] }
}

/* ------------------------------------------------------------------ */
/* the face, read off the DOM                                          */
/* ------------------------------------------------------------------ */

interface RenderedFace {
  kind: string | null
  theme: string | null
  shape: string | null
  eyes: string | null
  imgSrc: string | null
}

/**
 * Deliberately NOT the props: asserting the props would only prove the call
 * sites still pass what they passed. `size` is excluded — the four hosts are
 * different affordances at different tiers, so only the face may match.
 */
function renderedFace(container: HTMLElement): RenderedFace {
  const face = container.querySelector<HTMLElement>('[data-agent-avatar]')
  if (!face) throw new Error('no avatar rendered in this container')
  return {
    kind: face.getAttribute('data-agent-avatar'),
    theme: face.querySelector('[data-avatar-theme]')?.getAttribute('data-avatar-theme') ?? null,
    shape: face.getAttribute('data-avatar-shape'),
    eyes: face.querySelector('[data-eye-state]')?.getAttribute('data-eye-state') ?? null,
    imgSrc: face.querySelector('img')?.getAttribute('src') ?? null,
  }
}

/** Every seat, keyed by where it lives. */
function facesEverywhere(): Record<string, RenderedFace> {
  const row = renderRailRow()
  const team = renderRailTeamRow()
  const tile = renderRailTile()
  const header = renderChatHeader()
  const menu = renderAddBotMenu()
  const entry = within(menu.panel).getByTestId(ADD_BOT_MENU_OPTION_TESTID(AGENT_ID))
  return {
    'rail row': renderedFace(row.container),
    'team row': renderedFace(team.container),
    'rail pin tile': renderedFace(tile.container.querySelector<HTMLElement>('.os-fav-tile__face')!),
    'chat header': renderedFace(
      header.container.querySelector<HTMLElement>('[data-testid="header-avatar-generations"]')!,
    ),
    'add bot menu': renderedFace(entry),
  }
}

/**
 * Choose a face for the agent from its own config surface, the way an operator
 * would: pick the family, then the avatar inside it.
 */
function chooseFaceViaConfig(theme: string) {
  const utils = render(
    <AgentConfigSidepane agentId={AGENT_ID} agentName="Codey" agentKind="api" onClose={() => {}} />,
  )
  const familySelect = screen.getByLabelText('Theme') as HTMLSelectElement
  fireEvent.change(familySelect, { target: { value: familyForAvatarTheme(theme as never) } })
  const suite = screen.queryByLabelText('Avatar') as HTMLSelectElement | null
  if (suite && [...suite.options].some((option) => option.value === theme)) {
    fireEvent.change(suite, { target: { value: theme } })
  }
  return utils
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('os.animatedAvatars', 'off')
  installFamilies(['blobs', 'robots', 'bland'])
  useAgentStore.setState({ avatarThemeByAgent: {}, avatarEyesByAgent: {}, agents: [] } as never)
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: true, json: async () => ({ profiles: [], data: [] }) }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('one avatar per agent — one control', () => {
  it('the agent config surface offers the per-agent avatar chooser', () => {
    render(
      <AgentConfigSidepane agentId={AGENT_ID} agentName="Codey" agentKind="api" onClose={() => {}} />,
    )
    // One chooser. Not one per surface, not one per seat.
    expect(screen.getAllByTestId('agent-avatar-theme-picker')).toHaveLength(1)
  })

  it('the chooser has no surface selector — it cannot write a per-surface face', () => {
    render(
      <AgentConfigSidepane agentId={AGENT_ID} agentName="Codey" agentKind="api" onClose={() => {}} />,
    )
    const picker = screen.getByTestId('agent-avatar-theme-picker')
    // Nothing in the chooser names a surface, so there is no value to scope by.
    for (const surface of ['sidepane', 'top', 'pill', 'chat', 'header', 'rail', 'surface']) {
      expect(picker.textContent?.toLowerCase() ?? '').not.toContain(surface)
      for (const control of picker.querySelectorAll('select, input')) {
        expect(control.getAttribute('name') ?? '').not.toContain(surface)
        expect(control.getAttribute('aria-label') ?? '').not.toContain(surface)
      }
    }
  })

  it('no seat other than the config surface grows its own face control', () => {
    // The header face, the rail row and the Add Bot entry each render the agent.
    // If any of them offered a chooser, the product would be back to choosing a
    // face per surface.
    const header = renderChatHeader()
    const row = renderRailRow()
    const menu = renderAddBotMenu()
    for (const container of [header.container, row.container, menu.panel]) {
      expect(container.querySelector('[data-agent-avatar]')).not.toBeNull()
      expect(container.querySelectorAll('select')).toHaveLength(0)
      expect(container.querySelector('[data-theme-chooser]')).toBeNull()
    }
    expect(menu.container.querySelectorAll('select, [data-theme-chooser]')).toHaveLength(0)
  })
})

describe('one avatar per agent — menu portal ownership', () => {
  it('the rendered menu face lives outside its trigger container', () => {
    storeTheme('blobs')
    const menu = renderAddBotMenu()
    const entry = screen.getByTestId(ADD_BOT_MENU_OPTION_TESTID(AGENT_ID))
    expect(menu.container.querySelector(`[data-testid="${ADD_BOT_MENU_OPTION_TESTID(AGENT_ID)}"]`)).toBeNull()
    expect(entry.closest('[data-testid="os-add-bot-menu"]')?.parentElement).toBe(document.body)
    expect(renderedFace(entry).theme).toBe('blobs')
  })

  it('a later menu reads its own portal even while an earlier menu remains open', () => {
    storeTheme('blobs')
    const first = renderAddBotMenu()
    const second = renderAddBotMenu()
    const firstEntry = within(first.panel).getByTestId(ADD_BOT_MENU_OPTION_TESTID(AGENT_ID))
    const secondEntry = within(second.panel).getByTestId(ADD_BOT_MENU_OPTION_TESTID(AGENT_ID))
    expect(screen.getAllByTestId(ADD_BOT_MENU_OPTION_TESTID(AGENT_ID))).toHaveLength(2)
    expect(firstEntry).not.toBe(secondEntry)
    expect(first.panel.contains(secondEntry)).toBe(false)
    expect(renderedFace(secondEntry).theme).toBe('blobs')
  })
})

describe('one avatar per agent — one stored face, four seats', () => {
  it('a face chosen on the config surface is the face every seat renders', () => {
    storeTheme('blobs')
    chooseFaceViaConfig('chassis')

    const faces = facesEverywhere()
    const distinct = new Set(Object.values(faces).map((face) => JSON.stringify(face)))
    expect(
      [...distinct],
      `the same agent rendered ${distinct.size} different faces: ${JSON.stringify(faces, null, 2)}`,
    ).toHaveLength(1)
    // Not vacuous: the face really is the one that was chosen.
    expect(Object.values(faces)[0].theme).toBe('chassis')
  })

  it('a stored face is read identically by every seat, whatever it is', () => {
    for (const theme of ['blobs', 'bland', 'bee']) {
      installFamilies(['blobs', 'robots', 'bland', 'bee'])
      storeTheme(theme)
      const faces = facesEverywhere()
      const distinct = new Set(Object.values(faces).map((face) => JSON.stringify(face)))
      expect([...distinct], `theme ${theme} rendered ${distinct.size} faces`).toHaveLength(1)
      expect(Object.values(faces)[0].theme, `theme ${theme} resolved`).toBe(theme)
    }
  })

  it('an agent with no explicit face inherits one face everywhere too', () => {
    useAgentStore.setState({ avatarThemeByAgent: {} } as never)
    const faces = facesEverywhere()
    const distinct = new Set(Object.values(faces).map((face) => JSON.stringify(face)))
    expect([...distinct], `the default rendered ${distinct.size} faces`).toHaveLength(1)
  })
})

describe('one avatar per agent — existing stored choices survive', () => {
  it('a stored per-agent face is shown as the selected choice, not reset', () => {
    // A returning user, store and storage in agreement.
    const stored = { [AGENT_ID]: 'pixel', stewie: 'blobs' }
    useAgentStore.setState({ avatarThemeByAgent: { ...stored } } as never)
    localStorage.setItem(THEME_KEY, JSON.stringify(stored))
    render(
      <AgentConfigSidepane agentId={AGENT_ID} agentName="Codey" agentKind="api" onClose={() => {}} />,
    )
    expect((screen.getByLabelText('Avatar') as HTMLSelectElement).value).toBe('pixel')
    // Opening the panel is not an edit: the stored map is untouched, including
    // the other agent's entry.
    expect(JSON.parse(localStorage.getItem(THEME_KEY)!)).toEqual(stored)
  })

  it('choosing replaces this agent one entry and leaves every other agent alone', () => {
    // A returning user: two agents already have stored faces.
    useAgentStore.setState({
      avatarThemeByAgent: { [AGENT_ID]: 'pixel', stewie: 'blobs' },
    } as never)
    localStorage.setItem(THEME_KEY, JSON.stringify({ [AGENT_ID]: 'pixel', stewie: 'blobs' }))
    chooseFaceViaConfig('chassis')
    expect(JSON.parse(localStorage.getItem(THEME_KEY)!)).toEqual({
      [AGENT_ID]: 'chassis',
      stewie: 'blobs',
    })
  })

  it('writes only the one per-agent key — no surface-shaped key exists to migrate', () => {
    storeTheme('blobs')
    chooseFaceViaConfig('chassis')

    // The complete set of avatar-ish storage keys after an edit. A future
    // surface-shaped key (avatar_theme_by_surface, avatar_sidepane_by_agent, …)
    // shows up here as a new entry rather than shipping quietly.
    const avatarKeys = Object.keys(localStorage)
      .filter((key) => /avatar/i.test(key))
      .sort()
    expect(avatarKeys).toEqual([
      'agent_avatar_theme_by_agent',
      'os.animatedAvatars',
      'swarm_avatar_themes_enabled',
    ])
    for (const key of avatarKeys) {
      expect(key, `${key} is not keyed by surface`).not.toMatch(
        /sidepane|top|pill|chat|header|rail|surface|per_/i,
      )
    }
    // And the per-agent map is keyed by agent id alone.
    const stored = JSON.parse(localStorage.getItem(THEME_KEY) ?? '{}')
    expect(Object.keys(stored)).toEqual([AGENT_ID])
  })
})

describe('one avatar per agent — the control is accessible and adds no motion of its own', () => {
  it('the chooser is labelled and keyboard-reachable', () => {
    // A robot-pack body, so the family AND the avatar select both render.
    storeTheme('chassis')
    render(
      <AgentConfigSidepane agentId={AGENT_ID} agentName="Codey" agentKind="api" onClose={() => {}} />,
    )
    const theme = screen.getByLabelText('Theme') as HTMLSelectElement
    expect(theme.tagName).toBe('SELECT')
    expect(theme.value).toBe('robots')
    // A native <select> is in the tab order and takes arrow keys; the family
    // choice must not require a pointer.
    theme.focus()
    expect(document.activeElement).toBe(theme)
    const suite = screen.getByLabelText('Avatar') as HTMLSelectElement
    expect(suite.tagName).toBe('SELECT')
    expect(suite.value).toBe('chassis')
    suite.focus()
    expect(document.activeElement).toBe(suite)
  })

  it('the control renders the canonical seat face, so reduced motion is inherited', () => {
    // The chooser adds no animation and no colour of its own: it renders the
    // same face element every other seat renders, whose motion is already
    // governed by the app-wide `prefers-reduced-motion` rules in index.css.
    // Asserted as behaviour — no inline colour, no <style>, no extra face.
    storeTheme('blobs')
    render(
      <AgentConfigSidepane agentId={AGENT_ID} agentName="Codey" agentKind="api" onClose={() => {}} />,
    )
    const picker = screen.getByTestId('agent-avatar-theme-picker')
    expect(picker.querySelectorAll('[data-agent-avatar]')).toHaveLength(1)
    expect(picker.querySelectorAll('style')).toHaveLength(0)
    for (const node of picker.querySelectorAll<HTMLElement>('[style]')) {
      for (const declaration of (node.getAttribute('style') ?? '')
        .split(';')
        .map((item) => item.trim())
        .filter(Boolean)) {
        const property = declaration.split(':')[0].trim()
        const value = declaration.slice(property.length + 1)
        // Every inline declaration the control produces is a custom property
        // (dimensions, seeded motion offsets), never a literal colour. A
        // hardcoded hex would not follow the active light/dark theme.
        expect(property, `${property} is a custom property`).toMatch(/^--[a-z0-9-]+$/)
        expect(value, `${property} carries no literal colour`).not.toMatch(
          /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|\b(?:red|blue|green|white|black|gray|grey)\b/i,
        )
      }
    }
  })

  it('the preview face in the control is the face the rail renders', () => {
    storeTheme('bland')
    render(
      <AgentConfigSidepane agentId={AGENT_ID} agentName="Codey" agentKind="api" onClose={() => {}} />,
    )
    const preview = renderedFace(screen.getByTestId('agent-avatar-theme-picker'))
    const row = renderedFace(renderRailRow().container)
    expect(preview).toEqual(row)
  })
})