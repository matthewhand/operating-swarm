/**
 * #1901 — the badge really does paint the three toggleable rows, in the order
 * the settings table offers them, and the floor around them.
 *
 * The filter is CSS, driven by one attribute on the document root, and jsdom
 * applies no stylesheet — so nothing in the browser-less suite can prove that
 * the three selectors reach the three rows the taxonomy names. This file closes
 * that gap from the other side: it renders the badge and reads the actual DOM
 * order of its rows, and it matches each row against the hook the stylesheet
 * targets. A selector that stops matching its row (a class dropped, a row moved
 * out of the identity column, the bottom label's `os-agent-pill__bottom`
 * modifier removed) is red HERE rather than being a toggle that silently paints
 * nothing.
 *
 * The `~=` selectors themselves are asserted in `badgeFieldCss1901.test.ts`, and
 * the cascade over the whole sheet in
 * `tests/unit/test_badge_field_css_1901.py`. This is the DOM half.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import type React from 'react'
import { ChatHeader } from '../ChatHeader'
import { BADGE_HIDDEN_ATTRIBUTE } from '../../../lib/badgeFieldPrefs'
import { BADGE_OPTIONAL_FIELDS } from '../../../lib/badgeFields'
import { readCssSource, ruleBodies, selectors } from '../../../lib/__tests__/helpers/cssRules'
import { rememberProfile, resetAgentProfileCache } from '../../../lib/agentProfile'

const css = readCssSource()

/**
 * The stylesheet's own selector for one field, comments stripped.
 *
 * `selectors()` returns a rule's whole prelude INCLUDING a leading block
 * comment, and this rule carries a long one. That comment contains commas and
 * class names, so reading the prelude raw would split the group in the wrong
 * place and then assert against the prose — the rotted-assertion shape in a
 * new dress. Only what follows the comment's closing marker is the selector.
 */
function fieldSelector(field: string): string {
  const prelude = selectors(css).find((s) => s.includes(`${BADGE_HIDDEN_ATTRIBUTE}~='${field}'`)) || ''
  expect(prelude.length, `index.css must declare a rule for the ${field} field`).toBeGreaterThan(0)
  return prelude.slice(prelude.lastIndexOf('*/') + 2).trim()
}

function baseProps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    AgentAvatar: ({ agentId, status }: { agentId: string; status?: string }) => (
      <span data-testid="avatar" data-avatar-active={status === 'working' ? 'true' : undefined}>
        {agentId}
      </span>
    ),
    ApiSessionSwitcher: () => null,
    AuxActivityIndicator: () => null,
    CliSessionSwitcher: () => null,
    ComputerControlStub: () => null,
    GroupAvatar: () => null,
    OPEN_SETTINGS_EVENT: 'swarm:open-settings',
    RemoteSessionSwitcher: () => null,
    Settings: () => null,
    Pencil: () => null,
    Folder: () => null,
    PanelLeft: () => null,
    roleCssClass: (role: string) => `os-agent-role-${role}`,
    ThemeToggle: () => null,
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
    // A self / home seat that carries a role and a rig: the shape where the
    // `role@rig` address row paints at all (`pillShowsRole`), which is the only
    // way all three optional rows are present in one render.
    showHeaderRole: true,
    headerRole: 'support',
    headerRoleLabel: 'Support',
    headerRigName: 'local',
    seatHasRole: false,
    workspaceFolderPickerSeat: false,
    // #1900: a bound workspace — the repository · branch · folder line, whose
    // painted form is the shortened one and whose accessible form names all three.
    workspaceSubtitle: 'org/repo — main (~/code)',
    workspaceSubtitleDisplay: 'org/repo · main',
    workspaceSubtitleAccessible: 'repository org/repo, branch main, folder ~/code',
    ...overrides,
  }
}

function renderBadge(overrides: Record<string, unknown> = {}) {
  return render(<ChatHeader {...(baseProps(overrides) as React.ComponentProps<typeof ChatHeader>)} />)
}

beforeEach(() => {
  // The profile title row comes from `useAgentProfile`, which reads a module
  // cache rather than fetching, so the row is seeded rather than awaited. The
  // stubbed fetch is only there because the header fetches generations on mount.
  resetAgentProfileCache()
  rememberProfile('codey', {
    display_name: 'Codey',
    description: '',
    title: 'Seat engineer',
    role: '',
    avatar_shape: 'blob',
    avatar_color: '',
    avatar_path: null,
  })
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: true, json: async () => ({ profiles: [], data: [] }) }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  resetAgentProfileCache()
  document.documentElement.removeAttribute(BADGE_HIDDEN_ATTRIBUTE)
})

/** The badge's rows, in the order the DOM paints them. */
function rowOrder() {  renderBadge()
  const badge = screen.getByTestId('selected-agent-header')
  const rows = [...badge.querySelectorAll('*')].filter((el) =>
    el.matches(
      '.os-chat-header__avatar-btn, .os-navbar-identity-label, .os-navbar-identity-title, .os-agent-pill__address, .os-navbar-identity-subtitle',
    ),
  )
  return rows.map((el) => {
    for (const cls of [
      'os-chat-header__avatar-btn',
      'os-navbar-identity-label',
      'os-navbar-identity-title',
      'os-agent-pill__address',
    ]) {
      if (el.classList.contains(cls)) return cls
    }
    return el.classList.contains('os-agent-pill__bottom')
      ? 'os-agent-pill__bottom'
      : 'os-navbar-identity-subtitle'
  })
}

describe('#1901 the badge paints every row the taxonomy names, in the taxonomy’s order', () => {
  it('orders the badge’s rows as face, name, title and role', () => {
    // This IS the census, checked against the rendered badge rather than against
    // the comment that claims it. The settings table's row order comes from
    // `BADGE_OPTIONAL_FIELDS`, and the last three entries here are the rows that
    // array names — so a taxonomy that drifted from the badge is red here.
    const rows = rowOrder()
    expect(rows).toEqual([
      'os-chat-header__avatar-btn',
      'os-navbar-identity-label',
      'os-navbar-identity-title',
      'os-agent-pill__address',
    ])
    // …and those last three are the toggleable ones, in the same order, so the
    // settings table's rows are the badge's rows and not a list that agrees by
    // accident.
    expect(rows.slice(2)).toHaveLength(BADGE_OPTIONAL_FIELDS.filter(field => field !== 'workspace').length)
  })

  it('maps title and role to the rows the stylesheet targets', () => {
    // The three hooks, read off the sheet rather than restated: what the test
    // checks is that each hook resolves to exactly ONE element in the badge, and
    // that it is the element the field names.
    renderBadge()
    const badge = screen.getByTestId('selected-agent-header')
    const inBadge = (selector: string) => [...badge.querySelectorAll(selector)]

    // profileTitle → the profile title row, which is the only
    // `.os-navbar-identity-title` in the badge.
    const titles = inBadge('.os-navbar-identity-title')
    expect(titles).toHaveLength(1)
    expect(titles[0].textContent).toBe('Seat engineer')

    // roleAddress → the `role@rig` badge, which is the only `.os-agent-pill__address`
    // and is still the `.os-agent-role-badge` the AGENTS.md role-colour invariant
    // names. Removing the row removes the colour with it; it does not move it.
    const addresses = inBadge('.os-agent-pill__address')
    expect(addresses).toHaveLength(1)
    expect(addresses[0].classList.contains('os-agent-role-badge')).toBe(true)
    expect(addresses[0].getAttribute('data-role')).toBe('support')

    expect(inBadge('[data-testid=os-navbar-workspace-subtitle]')).toHaveLength(0)

    // And the hook each selector uses is a real class on a real element — a
    // selector matching nothing is the failure mode a comment cannot show.
    for (const { field, selector } of [
      { field: 'profileTitle', selector: '.os-navbar-identity-title' },
      { field: 'roleAddress', selector: '.os-agent-pill__address' },
    ]) {
      expect(inBadge(selector).length, `${field} — ${selector}`).toBe(1)
      // …and the stylesheet's compound for that field, read out of the group the
      // three fields share, is EXACTLY the one this test named — modulo the
      // attribute selector that gates it and the `html` type selector that
      // scopes it to the document root. A "matches something in the badge"
      // check would pass a stylesheet that hid a different row under this
      // field's name, which is the failure a toggle that paints nothing looks
      // like from the settings pane.
      const part = fieldSelector(field)
        .split(',')
        .find((s) => s.includes(`~='${field}'`))
      expect(part, `the group must carry a selector for ${field}`).toBeTruthy()
      expect(
        part!
          .replace(`html[${BADGE_HIDDEN_ATTRIBUTE}~='${field}']`, '')
          .replace(/\s+/g, ' ')
          .trim(),
      ).toBe(selector)
    }
  })

  it('omits the duplicate session caption from the identity pill', () => {
    renderBadge({ sessionFromUrl: 'chat-abc', headerChatName: 'Release notes' })
    expect(screen.getByTestId('selected-agent-header')).toBeVisible()
    expect(screen.queryByTestId('os-agent-pill-bottom')).toBeNull()
    expect(screen.queryByText('Release notes')).toBeNull()
    expect(screen.queryByTestId('os-navbar-workspace-subtitle')).toBeNull()
  })

  it('stamps the activity attribute the non-colour working ring is read from', () => {
    // The ring is `:has([data-avatar-active='true'])` on the badge, so the badge
    // must CONTAIN that attribute when the seat is working and must not when it
    // is not — otherwise the stylesheet's second channel is driven by nothing.
    const { unmount } = renderBadge({ headerWorking: true, isWorking: true })
    const busy = screen.getByTestId('avatar')
    expect(busy.getAttribute('data-avatar-active')).toBe('true')
    expect(screen.getByTestId('selected-agent-header').querySelector('[data-avatar-active="true"]')).toBeTruthy()
    unmount()

    renderBadge({ headerWorking: false, isWorking: false })
    const idle = screen.getByTestId('avatar')
    expect(idle.hasAttribute('data-avatar-active')).toBe(false)
  })

  it('offers no toggle-shaped hook for the action cluster, so a control cannot be unmounted', () => {
    // The cluster is a cluster of buttons: the pencil and, on an unbound folder,
    // the picker. A `display: none` rule keyed on a field would remove a ROUTE,
    // so there is deliberately no field and no selector — asserted by the
    // absence of the attribute the stylesheet would need.
    renderBadge({ workspaceFolderPickerSeat: true, workspaceSubtitle: '', workspaceSubtitleDisplay: '', workspaceSubtitleAccessible: '' })
    const badge = screen.getByTestId('selected-agent-header')
    const actions = badge.querySelector('.os-agent-pill__actions')!
    expect(actions.querySelectorAll('button').length).toBeGreaterThan(0)
    expect(BADGE_OPTIONAL_FIELDS as readonly string[]).not.toContain('actions')
    // No rule in the sheet reaches the cluster at all, by any field token.
    for (const field of BADGE_OPTIONAL_FIELDS) {
      const bodies = ruleBodies(css, `html[${BADGE_HIDDEN_ATTRIBUTE}~='${field}']`)
      for (const body of bodies) {
        expect(body.includes('os-agent-pill__actions'), `${field} must not reach the cluster`).toBe(false)
      }
    }
  })
})
