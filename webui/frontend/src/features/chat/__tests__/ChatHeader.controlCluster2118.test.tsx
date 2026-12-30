/**
 * #2118 — an unusable navbar context control leaves the ACTIVE cluster, and the
 * controls the operator can use pack together on the right.
 *
 * The defect this reproduces
 * --------------------------
 * `ChatHeader` rendered both capability-aware pickers INSIDE
 * `.os-chat-header__controls`, between the `Add remote` button and the trailing
 * tools toolbar. A seat that cannot offer a capability keeps the picker mounted
 * but greyed, so removing one node from the middle of that cluster split the
 * remaining usable controls into two groups with a gap between them: `Add remote`
 * ended up left of the surviving picker and the edit/theme group right of it, and
 * which side of the gap a control sat on changed with the seat.
 *
 * Why a DOM test can carry this, and what it cannot
 * --------------------------------------------------
 * The DOM half is the right place for the part that is about the TREE: which
 * subtree a control is mounted in, and whether the mounted set is contiguous. jsdom
 * has no layout engine, so it cannot say whether the boxes land in that order on
 * screen — `scripts/measure-navbar-control-cluster-2118.mjs` drives Chromium
 * against the BUILT stylesheet for the geometric half (box order, contiguity in
 * px, no collision with the identity pill at 1.5x text, tab order), and
 * `tests/unit/test_navbar_control_cluster_2118.py` covers what the stylesheet has
 * to say. What follows asserts the structure the CSS then arranges, and every
 * combination is measured because two of the four are the ones that were never
 * looked at: agent-only and session-only.
 *
 * A hidden node is not a fix
 * --------------------------
 * `display: none` on a node that is still a child of the cluster satisfies
 * "the control is not visible" and nothing else: it is still a member, it still
 * sits between the usable controls in the DOM, and the keyboard order still
 * carries it. So the assertions below read `closest()` membership rather than
 * computed styles, which jsdom cannot resolve anyway.
 */
import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatHeader } from '../ChatHeader'
import { revealNavbarTools } from '../../../lib/__tests__/helpers/navbarTools'
import { resetTurnRegistry } from '../../../lib/agentTurns'

const AGENT = 'os-navbar-agent-picker'
const SESSION = 'os-navbar-session-picker'
const REMEDY = 'os-navbar-agent-picker-remedy'
const CLUSTER = '.os-chat-header__controls'
const PASSIVE = '.os-chat-header__passive'

function baseProps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    AgentAvatar: () => null,
    ApiSessionSwitcher: () => <span data-testid="api-session-switcher" />,
    AuxActivityIndicator: () => null,
    CliSessionSwitcher: () => <span data-testid="cli-session-switcher" />,
    ComputerControlStub: () => <button type="button" aria-label="Computer control" />,
    RemoteSessionSwitcher: () => <span data-testid="remote-session-switcher" />,
    Settings: () => null,
    Pencil: () => null,
    ThemeToggle: () => <button type="button" aria-label="Toggle theme" />,
    activeChatAgentId: 'a1',
    selectedAgentName: 'Charles',
    selectedAgent: { id: 'a1', name: 'Charles' },
    selectedBlueprint: 'a1',
    allPaletteAgents: [{ id: 'a1', label: 'Charles', kind: 'api', provider: 'api' }],
    isApiAgent: true,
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
    generationsOpen: false,
    cliRemoteSession: null,
    cliQuery: { data: undefined },
    isRemoteCapableCli: () => false,
    navigateToPaletteAgent: vi.fn(),
    openAgentEditor: vi.fn(),
    ...overrides,
  }
}

const capability = (agents: boolean, sessions: boolean) => ({
  agents: { enabled: agents, reason: agents ? '' : 'this seat cannot offer agent selection' },
  sessions: { enabled: sessions, reason: sessions ? '' : 'this seat cannot offer sessions' },
})

/** All four combinations, named for the shape of the header they produce. */
const COMBINATIONS = [
  { label: 'both usable', agents: true, sessions: true, passive: 0 },
  { label: 'agent only', agents: true, sessions: false, passive: 1 },
  { label: 'session only', agents: false, sessions: true, passive: 1 },
  { label: 'neither', agents: false, sessions: false, passive: 2 },
] as const

afterEach(() => resetTurnRegistry())

/**
 * Where each picker is mounted, as one of `passive` / `cluster` / `absent`.
 *
 * Read through `closest()` from the control itself rather than from a container's
 * child list, so the answer cannot be satisfied by a node that is in the cluster
 * tree but visually hidden.
 */
function placement(testid: string): 'passive' | 'cluster' | 'absent' | 'nowhere' {
  const el = screen.queryByTestId(testid)
  if (!el) return 'absent'
  if (el.closest(PASSIVE)) return 'passive'
  if (el.closest(CLUSTER)) return 'cluster'
  return 'nowhere'
}

describe('#2118 an unusable context control leaves the active cluster', () => {
  it.each(['ready', 'empty'] as const)('keeps a %s native bot control in the right group', (state) => {
    render(<ChatHeader {...baseProps({
      isApiAgent: false,
      remoteFromUrl: 'west',
      activeRemoteId: 'west',
      showRemotesControl: true,
      selectedRemote: { id: 'west' },
      configuredRemoteRows: [{ id: 'west', title: 'West', capabilities: { sessions: true } }],
      nativeBotCatalogue: { remoteId: 'west', mode: 'sessions', state,
        options: state === 'ready' ? [{ id: 'desk', label: 'West Desk' }, { id: 'desk2', label: 'Second Desk' }] : [] },
    })} />)

    expect(placement(AGENT)).toBe(state === 'ready' ? 'cluster' : 'absent')
    expect(placement('remote-session-switcher')).toBe('cluster')
    const cluster = document.querySelector(CLUSTER)!
    expect(cluster.querySelector('button:disabled, [aria-disabled="true"]')).toBeNull()
    expect(screen.queryByTestId(REMEDY)).toBeNull()
  })

  it('omits the unavailable session selector and its container for a seat with no history capability', () => {
    render(<ChatHeader {...baseProps({ navbarCapabilities: capability(false, false) })} />)
    expect(placement(AGENT)).toBe('absent')
    expect(placement(SESSION)).toBe('absent')
    expect(screen.queryByTestId('api-session-switcher')).toBeNull()
    expect(document.querySelector(PASSIVE)).toBeNull()
    expect(document.querySelector(CLUSTER)).not.toBeNull()
  })

  it('keeps global theme and the duplicate seat editor out of the cluster', () => {
    for (const { agents, sessions } of COMBINATIONS) {
      const openAgentEditor = vi.fn()
      const { unmount } = render(
        <ChatHeader
          {...baseProps({
            preferenceHost: document.body,
            navbarCapabilities: capability(agents, sessions),
            openAgentEditor,
          })}
        />,
      )
      revealNavbarTools()
      expect(screen.queryByRole('button',{name:'Edit agent settings'})).toBeNull()
      expect(screen.queryByRole('button', {name:'Toggle theme'})).toBeNull()
      unmount()
    }
  })
})