/**
 * The floating agent pill's chrome — who gets the pencil, who gets the folder,
 * and what the pill costs when nobody has touched it.
 *
 * The three claims, and why they are asserted the way they are:
 *
 *  1. The pencil belongs to the SEAT, not to the provider. It used to be gated
 *     on the presence of a provider-shaped blueprint id, so a remote seat —
 *     which resolves no such id at all — rendered the pill with no chrome on it
 *     and the operator had no route to the editor that is the one place a
 *     seat's provider can be changed. A CLI seat keeps its pencil too.
 *
 *  2. The folder is a local-filesystem fact. A remote bridge owns a different
 *     filesystem, so it never offers the picker. Asserted against a remote seat
 *     that is even told its editor can bind a folder, so a caller that ever
 *     derives the flag from a remote's declared capabilities still cannot get
 *     the control painted.
 *
 *  3. Idle costs nothing. The reveal was `opacity`-only, so the always-mounted
 *     square buttons kept their width forever and every pill carried a ~34px
 *     hole to its right. jsdom computes no geometry, so claim 3 is asserted as
 *     the stylesheet contract that CAUSES the geometry — the same split the
 *     existing reveal suite uses — and the measured pixels are captured in
 *     `scripts/capture-pill-chrome.mjs`.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import type React from 'react'
import { ChatHeader } from '../ChatHeader'
import {
  declaration,
  declarationIn,
  declarations,
  readCssSource,
  rule,
  ruleBodies,
} from '../../../lib/__tests__/helpers/cssRules'

const css = readCssSource()
const POINTER_BLOCK = '@media (hover: hover) and (pointer: fine)'

function baseProps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    AgentAvatar: ({ agentId }: { agentId?: string }) => (
      <span data-testid="avatar">{agentId || ''}</span>
    ),
    ApiSessionSwitcher: () => null,
    AuxActivityIndicator: () => null,
    CliSessionSwitcher: () => null,
    ComputerControlStub: () => null,
    GroupAvatar: () => <span data-testid="group-avatar" />,
    OPEN_SETTINGS_EVENT: 'swarm:open-settings',
    RemoteSessionSwitcher: () => null,
    Settings: () => <span data-testid="settings-glyph" />,
    Pencil: () => <span data-testid="pencil-glyph" />,
    Folder: () => <span data-testid="folder-glyph" />,
    PanelLeft: () => <span data-testid="panel-left-glyph" />,
    roleCssClass: (role: string) => `os-agent-role-${role}`,
    ThemeToggle: () => <span data-testid="theme-glyph" />,
    activeChatAgentId: 'codey',
    selectedBlueprint: 'codey',
    selectedAgentName: 'Codey',
    selectedAgent: { id: 'codey', name: 'Codey' },
    headerFaceAgentId: 'codey',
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
    ...overrides,
  }
}

function renderHeader(overrides: Record<string, unknown> = {}) {
  return render(
    <ChatHeader {...(baseProps(overrides) as React.ComponentProps<typeof ChatHeader>)} />,
  )
}

/**
 * A remote seat as the page resolves it: `?remote=<id>` carries NO blueprint id
 * (`ChatPage` blanks `selectedBlueprint` for a remote seat), and the seat's own
 * agent id arrives through the header face instead.
 */
function remoteSeat(overrides: Record<string, unknown> = {}) {
  return {
    remoteFromUrl: 'anythingllm',
    selectedBlueprint: '',
    selectedAgentName: 'AnythingLLM',
    selectedRemote: { id: 'anythingllm', kind: 'anythingllm', title: 'AnythingLLM' },
    headerFaceAgentId: 'anythingllm:gpt-4o',
    remoteNavbarAgents: [{ id: 'anythingllm:gpt-4o', label: 'GPT-4o' }],
    activeRemoteId: 'anythingllm',
    ...overrides,
  }
}

function pill(): HTMLElement {
  return screen.getByTestId('selected-agent-header')
}

function pencil(): HTMLElement {
  return screen.getByRole('button', { name: 'Edit agent' })
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: true, json: async () => ({ profiles: [], data: [] }) }),
  )
  localStorage.clear()
})
afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('every editable seat exposes the pencil', () => {
  it('offers it on a local API-managed seat', () => {
    renderHeader({ selectedBlueprint: 'api_codey', selectedAgentName: 'Codey' })
    expect(pencil()).toBeInTheDocument()
  })

  it('offers it on a CLI seat', () => {
    // A CLI seat's id is not a provider-shaped blueprint id, and gating the
    // pencil on one is what made the control look like a property of the
    // provider rather than of the seat.
    renderHeader({
      selectedBlueprint: 'cli_codey',
      selectedAgentName: 'Codey',
      selectedAgent: { id: 'cli_codey', name: 'Codey', kind: 'cli' },
      agentKind: 'cli',
    })
    expect(pencil()).toBeInTheDocument()
  })

  it('offers it on a remote seat, and opens THAT seat in the editor', () => {
    // The seat that rendered no chrome at all: `selectedBlueprint` is empty for
    // a remote seat, so an id-shaped gate had nothing to pass on.
    const openAgentEditor = vi.fn()
    renderHeader(remoteSeat({ openAgentEditor }))
    expect(pencil()).toBeInTheDocument()

    fireEvent.click(pencil())
    expect(openAgentEditor).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'anythingllm:gpt-4o' }),
    )
  })

  it('routes a team seat to the team editor, never the agent one', () => {
    const openTeamEditor = vi.fn()
    const openAgentEditor = vi.fn()
    renderHeader({
      teamFromUrl: 'demo-team',
      selectedBlueprint: '',
      selectedAgentName: 'Demo Team',
      selectedTeam: { id: 'demo-team', name: 'Demo Team', members: [] },
      headerFaceAgentId: 'demo-team',
      openTeamEditor,
      openAgentEditor,
    })
    const button = screen.getByRole('button', { name: 'Demo Team' })
    fireEvent.click(button)
    expect(openTeamEditor).toHaveBeenCalledWith(expect.objectContaining({ teamId: 'demo-team' }))
    expect(openAgentEditor).not.toHaveBeenCalled()
  })

  it('keeps the pill inert — and the pencil absent — on a seat with no agent', () => {
    // A dead control next to the documented placeholder is worse than nothing:
    // it advertises an edit surface for an agent that does not exist.
    renderHeader({
      selectedBlueprint: '',
      selectedAgentName: '',
      headerFaceAgentId: '',
      selectedAgent: null,
    })
    expect(pill()).toHaveAttribute('data-empty', 'true')
    expect(screen.queryByRole('button', { name: 'Edit agent' })).toBeNull()
  })

  it('does not offer the pencil to the pill surface itself', () => {
    // The pill's own click opens the config sidepane. The pencil is a separate
    // route to the FULL editor (provider, model, role), which is the only place
    // a seat's provider can change.
    const openAgentEditor = vi.fn()
    renderHeader({ openAgentEditor })
    fireEvent.click(pill())
    expect(screen.getByTestId('agent-config-sidepane')).toBeInTheDocument()
    expect(openAgentEditor).not.toHaveBeenCalled()
  })
})

describe('the folder never reaches a remote seat', () => {
  it('is absent on a remote seat that is otherwise offered the picker', () => {
    renderHeader(remoteSeat({ workspaceFolderEditable: true, workspaceFolderPickerSeat: true }))
    expect(screen.queryByTestId('os-navbar-workspace-subtitle-unset')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Select folder' })).toBeNull()
  })

  it('is absent on a remote-backed team seat too', () => {
    renderHeader({
      ...remoteSeat(),
      teamFromUrl: '',
      selectedTeam: null,
    })
    expect(screen.queryByTestId('os-navbar-workspace-subtitle-unset')).toBeNull()
  })
})

describe('the pencil is reachable and named', () => {
  it('is a real button, so it is in the tab order and activatable by keyboard', () => {
    renderHeader()
    const button = pencil()
    expect(button.tagName).toBe('BUTTON')
    expect(button).not.toBeDisabled()
    // jsdom has no `:focus-visible`, so reachability is asserted structurally:
    // a native button with a name is focusable, and the reveal rules below are
    // what put it back on screen once it has focus.
    button.focus()
    expect(document.activeElement).toBe(button)
  })

  it('carries an accessible name and matches its tooltip', () => {
    renderHeader()
    expect(pencil()).toHaveAccessibleName('Edit agent')
    // eslint-disable-next-line testing-library/no-node-access -- the tooltip shell is the claim
    expect(pencil().parentElement).toHaveAttribute('data-tip', 'Edit agent')
  })

  it('opens the editor on activation without bubbling to the pill surface', () => {
    const openAgentEditor = vi.fn()
    renderHeader({ openAgentEditor })
    fireEvent.click(pencil())
    expect(openAgentEditor).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'codey' }))
    // The pill handler opens the config sidepane; a pencil click that also
    // reached it would open two editors to two different surfaces.
    expect(screen.queryByTestId('agent-config-sidepane')).toBeNull()
  })
})

describe('an idle pill reserves no width for a control nobody revealed', () => {
  it('collapses the whole cluster to zero width while idle', () => {
    // The buttons are always mounted, so their boxes exist; the cluster is what
    // decides how much of them the pill pays for. Gating each shell instead
    // would still leave the row's `gap` behind.
    expect(
      declarationIn(css, '.os-agent-pill .os-agent-pill__actions', 'max-width', POINTER_BLOCK),
    ).toBe('0')
  })

  it('gives the width back on hover AND on keyboard focus', () => {
    // `:focus-within` is the load-bearing half: the reveal cannot be hover-only
    // or a keyboard user would tab onto a control that is still collapsed.
    for (const selector of [
      '.os-agent-pill:hover .os-agent-pill__actions',
      '.os-agent-pill:focus-within .os-agent-pill__actions',
    ]) {
      expect(declarationIn(css, selector, 'max-width', POINTER_BLOCK), selector).toBe('var(--os-agent-pill-actions-width, 6rem)')
    }
  })

  it('keeps the cluster reachable when idle — the collapse is width, not display', () => {
    // `display: none` would be the obvious way to stop paying for the strip and
    // it is the wrong one: a `display: none` control cannot take focus, so
    // `:focus-within` could never fire and the keyboard route would die with it.
    const cluster = declarations(rule(css, '.os-agent-pill__actions'))
    expect(cluster.display).toBe('inline-flex')
    expect(cluster['flex-shrink']).toBe('0')
    for (const selector of [
      '.os-agent-pill .os-agent-pill__actions',
      '.os-agent-pill:hover .os-agent-pill__actions',
      '.os-agent-pill:focus-within .os-agent-pill__actions',
    ]) {
      expect(declarationIn(css, selector, 'display', POINTER_BLOCK), selector).toBeUndefined()
      expect(declarationIn(css, selector, 'visibility', POINTER_BLOCK), selector).toBeUndefined()
    }
  })

  it('cancels the cluster\'s own slot in the row gap, because zero width is not zero cost', () => {
    // Measured, not assumed: with only `max-width: 0` the pill was still 8px
    // wider than the same pill with the cluster removed. A collapsed flex item
    // is still an item, and the row's `gap` is charged for the slot before it.
    // `gap` is charged between adjacent items whatever their margins, so a
    // margin is the only lever that exists.
    expect(declarationIn(css, '.os-agent-pill .os-agent-pill__actions', 'min-width', POINTER_BLOCK)).toBe('0')
    expect(declarationIn(css, '.os-agent-pill .os-agent-pill__actions', 'margin-inline-start', POINTER_BLOCK)).toMatch(
      /var\(\s*--os-agent-pill-gap\s*\)\s*\*\s*-1/,
    )
    // …and the slot is given back with the width, or the reveal would open the
    // pill by the control plus a permanent indent.
    expect(
      declarationIn(css, '.os-agent-pill:hover .os-agent-pill__actions', 'margin-inline-start', POINTER_BLOCK),
    ).toBe('0')
  })

  it('names the gap it cancels, instead of restating the number', () => {
    // A hand-kept second literal is a number that drifts the moment the pill's
    // rhythm is re-tuned, and it fails silently: the collapse still reads as
    // working, it is just off by a rem.
    expect(declaration(css, '.os-agent-pill', 'gap')).toBe('var(--os-agent-pill-gap)')
    const declaresGap = ruleBodies(css, '.os-agent-pill').some((body) =>
      /--os-agent-pill-gap:\s*0\.5rem/.test(body),
    )
    expect(declaresGap, '.os-agent-pill must declare --os-agent-pill-gap once, for the row and for the cancel').toBe(true)
  })

  it('does not clip the revealed cluster, so the tooltip has room to paint', () => {
    // The tooltip is a pseudo-element on the shell, so an `overflow` on the
    // cluster would crop it — the reveal would then cost the operator the one
    // thing the hover was for.
    for (const selector of [
      '.os-agent-pill .os-agent-pill__actions',
      '.os-agent-pill:hover .os-agent-pill__actions',
    ]) {
      expect(declarationIn(css, selector, 'overflow', POINTER_BLOCK), selector).toBeUndefined()
    }
  })

  it('spends nothing when idle on a touch device, where the reveal is always on', () => {
    // Outside the pointer block the base rule is `opacity: 1`, so the controls
    // are permanently visible and their width is real. Collapsing them there
    // would hide a control a phone user has no hover to bring back.
    const base = declarations(rule(css, '.os-agent-pill__actions'))
    expect(base['max-width']).toBeUndefined()
  })
})
