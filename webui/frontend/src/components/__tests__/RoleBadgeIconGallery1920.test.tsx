/**
 * Role badges as icons, with a gallery for the roles that have no icon of
 * their own.
 *
 * The badge used to render the role as a lowercase word - "support", "belay" -
 * in a 0.55rem chip. At the rail's row width that word is the widest thing on
 * the row after the face, and at avatar-only width it has nowhere to go at all.
 * The icon carries the same fact in a fixed square, so the row stops reflowing
 * with the length of the role name and two roles can never be confused because
 * one of them was truncated.
 *
 * Two things this must not cost:
 *
 * - **The accessible name.** An SVG glyph has no text in it. The badge is
 *   `role="img"` with the role's own label, and the label also stays in the
 *   DOM as visually-hidden text, so a test that reads `textContent` and a
 *   screen reader both still learn which role it is.
 * - **The role's own colour.** `AGENTS.md` confines role hue to
 *   `.os-agent-role-badge`, and the D3 contrast proof derives its 4.5:1 target
 *   from that rule. A gallery that introduced its own palette would silently
 *   fall outside that proof, so the gallery tiles ink their glyph with
 *   `currentColor` and declare no colour of their own.
 *
 * Determinism is the same requirement as the eye-animation styles, for the same
 * reason: a custom role with no explicit icon is assigned one, and an operator
 * who sees the same role wear a different glyph on the next render has no way
 * to learn anything from it. So the fallback is derived from the role's own
 * name, never rolled.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import fs from 'node:fs'
import path from 'node:path'
import { createRowRenderers } from '../sidebar/rowsRender'
import { RoleBadgeIcon } from '../RoleBadgeIcon'
import { RoleBadgeGallery } from '../RoleBadgeGallery'
import RolesSettingsPane from '../RolesSettingsPane'
import {
  ROLE_BADGE_ICON_KEY,
  ROLE_BADGE_ICON_IDS,
  clearRoleBadgeIconOverrides,
  loadRoleBadgeIconOverrides,
  roleBadgeIconIdFor,
  saveRoleBadgeIconOverride,
} from '../../lib/roleIcons'
import { ROLE_BADGE_LABELS } from '../../lib/agentRoles'
import { CUSTOM_ROLES_KEY } from '../../lib/customRoles'

const CSS = fs.readFileSync(path.resolve(__dirname, '../../index.css'), 'utf-8')

/** The precanned roles that actually wear a badge today. */
const PRECANNED = (Object.keys(ROLE_BADGE_LABELS) as (keyof typeof ROLE_BADGE_LABELS)[]).filter(
  (role) => ROLE_BADGE_LABELS[role] !== '',
)

/**
 * The declarations of the rule that targets exactly `selector`, matched against
 * the whole selector list. `indexOf` would find the first rule that MENTIONS the
 * selector, which for `.os-role-gallery__tile` is the base rule and never the
 * `aria-checked` variant — the exact mistake that lets a second rule for the
 * same element drift.
 */
function ruleBody(selector: string): string {
  const blocks = [...CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  for (const [, head, body] of blocks) {
    // Strip the comment BEFORE splitting on commas: these rules are introduced
    // by prose that uses commas, and a comment left in the head would split one
    // selector into several and the rule would look absent.
    const cleaned = head.replace(/\/\*[\s\S]*?\*\//g, '')
    if (cleaned.trimStart().startsWith('@')) continue
    const selectors = cleaned
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
    if (selectors.includes(selector)) return body
  }
  throw new Error(`missing rule for ${selector}`)
}

/**
 * The rail row for one seat, through the row's own renderer.
 *
 * The dependency filler follows the shape the animated-eyes test already uses
 * for the same renderer: name the collaborators that matter, and default the
 * rest by naming convention, so this stays true when the row renderer grows a
 * prop rather than failing on an unrelated one.
 */
function railRow(agentId: string, role = 'support') {
  const deps: Record<string, unknown> = {
    cliRunningIds: new Set<string>(),
    unreadIds: [],
    approvalWaitIds: new Set<string>(),
    draggingId: null,
    dropTargetId: null,
    activeRail: null,
    activeHerdrRow: null,
    settingsTick: 0,
    isMac: false,
    Link: ({ to, children, ...rest }: { to: string; children?: React.ReactNode } & Record<string, unknown>) => (
      <a href={to} {...rest}>
        {children}
      </a>
    ),
    /* The row hands the badge to `RailRowSlot` as a PROP, not as a child, so a
       stub that only renders `children` swallows the very node under test. */
    RailRowSlot: ({
      badge,
      timestampLabel,
    }: {
      badge?: React.ReactNode
      timestampLabel?: React.ReactNode
    }) => (
      <span>
        {badge}
        {timestampLabel}
      </span>
    ),
    StackedAvatars: () => <span />,
    agentLabel: (agent: { name: string }) => agent.name,
    agentRole: (agent: { role?: string }) => agent.role || role,
    roleBadgeLabel: (value: string) =>
      ROLE_BADGE_LABELS[value as keyof typeof ROLE_BADGE_LABELS] ?? '',
    roleCssClass: (value: string) => `os-agent-role-${value}`,
    isHerdrAgent: () => false,
    isCliRailAgent: () => false,
    rowMenuHandlers: () => ({}),
    formatRailTimestamp: () => '',
    getRowLastMessage: () => ({ snippet: '', timestamp: null }),
    shouldOpenSessionPicker: () => false,
    activeTaskSessionCount: () => 0,
    loadLocalNewChatPerTask: () => false,
    sessionsByAgent: {},
    cliActivityByAgent: {},
    peekApprovalWait: () => false,
    peekCliRunning: () => false,
  }
  const noop = vi.fn(() => '')
  const source = fs.readFileSync(
    path.resolve(__dirname, '..', 'sidebar', 'rowsRender.tsx'),
    'utf8',
  )
  const names =
    source.match(/const \{([^}]*)\} = props as any/)?.[1]
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean) ?? []
  for (const name of names) {
    if (name in deps) continue
    if (/^(sessions|stack|faces|ordered|RailRow)/.test(name)) deps[name] = []
    else if (/Id$/.test(name)) deps[name] = ''
    else if (/^[A-Z]/.test(name)) {
      deps[name] = ({ children }: { children?: React.ReactNode }) => <>{children}</>
    } else deps[name] = noop
  }
  const { renderAgentRow } = createRowRenderers(deps as never)
  return render(renderAgentRow({ id: agentId, name: agentId, role } as never, false))
}

afterEach(() => {
  localStorage.removeItem(ROLE_BADGE_ICON_KEY)
  localStorage.removeItem(CUSTOM_ROLES_KEY)
  document.documentElement.removeAttribute('data-theme')
})

describe('the rail row badge is an icon that still says which role it is', () => {
  it('draws a glyph and keeps the role word on the badge itself', () => {
    const { container } = railRow('support')
    const badge = container.querySelector('.os-agent-role-badge')
    expect(badge, 'the rail row role badge').not.toBeNull()
    expect(badge!.querySelector('svg'), 'an icon, not a word').not.toBeNull()
    // The role word is a DIRECT text child of the badge, which is the
    // convention every other badge assertion in this repo looks the badge up
    // by. A nested hidden span would resolve `getByText('CoS')` to that span
    // and make the badge look like it had lost its role.
    const ownText = [...badge!.childNodes]
      .filter((node) => node.nodeType === 3)
      .map((node) => node.textContent)
      .join('')
    expect(ownText).toBe(ROLE_BADGE_LABELS.support)
    expect(badge).toHaveTextContent('Support')
  })

  it('exposes the role as the badge’s accessible name, not only as a shape', () => {
    const { container } = railRow('support')
    const badge = container.querySelector('.os-agent-role-badge')!
    expect(badge).toHaveAttribute('role', 'img')
    expect(badge).toHaveAttribute('aria-label', ROLE_BADGE_LABELS.support)
    // A glyph with no name is the failure this guards: `aria-hidden` on the
    // badge itself would take the role out of the row's announcement.
    expect(badge).not.toHaveAttribute('aria-hidden')
  })

  it('keeps the badge passive, because the row is the link', () => {
    // Pre-existing contract: the rail row badge is not a button, so the row's
    // own accessible name is what a screen reader reads. An icon badge that
    // became focusable would double every role in the Tab order.
    const { container } = railRow('support')
    const badge = container.querySelector('.os-agent-role-badge')!
    expect(badge).not.toHaveAttribute('role', 'button')
    expect(badge).not.toHaveAttribute('tabindex')
  })

  it('records which icon the badge resolved, so the choice is inspectable', () => {
    const { container } = railRow('support')
    const badge = container.querySelector('.os-agent-role-badge')!
    expect(badge.getAttribute('data-role-icon')).toBe(
      roleBadgeIconIdFor('support'),
    )
    expect(ROLE_BADGE_ICON_IDS).toContain(badge.getAttribute('data-role-icon'))
  })
})

describe('pre canned roles get relevant icons of their own', () => {
  it.each(PRECANNED)('gives %s an icon', (role) => {
    expect(ROLE_BADGE_ICON_IDS).toContain(roleBadgeIconIdFor(role))
    expect(roleBadgeIconIdFor(role), `${role} must not fall through to the generic glyph`).not.toBe(
      roleBadgeIconIdFor('default'),
    )
  })

  it('never gives two precanned roles the same icon', () => {
    // Shared icons make the glyph carry no information, which is the same as no
    // icon at all. `gate`/`belay` are the deliberate exception: they are the
    // same role under two names (`isBelay` already treats them as one).
    const seen = new Map<string, string>()
    for (const role of PRECANNED) {
      const icon = roleBadgeIconIdFor(role)
      const prior = seen.get(icon)
      if (prior) {
        expect(
          [prior, role].sort(),
          `roles ${prior} and ${role} share icon ${icon}`,
        ).toEqual(['belay', 'gate'])
      }
      seen.set(icon, role)
    }
  })

  it('renders every icon in the set as real geometry, not a placeholder box', () => {
    for (const id of ROLE_BADGE_ICON_IDS) {
      const view = render(<RoleBadgeIcon icon={id} label={`Role ${id}`} />)
      const glyph = view.container.querySelector('svg')
      expect(glyph, `icon ${id} has no svg`).not.toBeNull()
      // A glyph made of one `<rect>` is a placeholder; the point of a gallery
      // is that the operator can tell the tiles apart at a glance.
      const shapes = [...glyph!.querySelectorAll('path, circle, line, polyline, polygon')]
      expect(shapes.length, `icon ${id} has no drawn shape`).toBeGreaterThan(0)
      view.unmount()
    }
  })
})

describe('a custom role’s icon is fixed, not rolled', () => {
  beforeEach(() => {
    localStorage.setItem(
      CUSTOM_ROLES_KEY,
      JSON.stringify([
        { name: 'archivist', label: 'Archivist', aliases: [], allow_all: true, mechanism: '', mechanism_detail: '', css_class: '' },
      ]),
    )
  })

  it('answers the same glyph twice for the same role', () => {
    expect(roleBadgeIconIdFor('archivist')).toBe(roleBadgeIconIdFor('archivist'))
  })

  it('keeps the glyph across a full module reload', async () => {
    const first = roleBadgeIconIdFor('archivist')
    vi.resetModules()
    const reloaded = await import('../../lib/roleIcons')
    expect(reloaded.roleBadgeIconIdFor('archivist')).toBe(first)
  })

  it('keeps the glyph across a re-render with a changed prop', () => {
    const { container, rerender } = render(
      <RoleBadgeIcon role="archivist" label="Archivist" size={16} />,
    )
    const before = container
      .querySelector('.os-agent-role-badge')
      ?.getAttribute('data-role-icon')
    rerender(<RoleBadgeIcon role="archivist" label="Archivist (edited)" size={24} />)
    const after = container
      .querySelector('.os-agent-role-badge')
      ?.getAttribute('data-role-icon')
    expect(after).toBe(before)
  })

  it('spreads a fleet of custom roles over more than one glyph', () => {
    // A role that is neither precanned nor registered is not a role, so it
    // wears the plain ring - claiming a glyph for it would invent a role. The
    // spread that matters is over roles that DO exist, so they are registered.
    localStorage.setItem(
      CUSTOM_ROLES_KEY,
      JSON.stringify(
        Array.from({ length: 40 }, (_, i) => ({
          name: `custom_role_${i}`,
          label: `Custom ${i}`,
          aliases: [],
          allow_all: true,
          mechanism: '',
          mechanism_detail: '',
          css_class: '',
        })),
      ),
    )
    const glyphs = new Set(
      Array.from({ length: 40 }, (_, i) => roleBadgeIconIdFor(`custom_role_${i}`)),
    )
    expect(glyphs.size).toBeGreaterThan(1)
  })

  it('gives an unregistered role the plain ring, not an invented one', () => {
    expect(roleBadgeIconIdFor('no_such_role_anywhere')).toBe('role')
    expect(roleBadgeIconIdFor('')).toBe('role')
  })
})

describe('the gallery lets a custom role choose its own glyph', () => {
  function customRole() {
    localStorage.setItem(
      CUSTOM_ROLES_KEY,
      JSON.stringify([
        { name: 'archivist', label: 'Archivist', aliases: [], allow_all: true, mechanism: '', mechanism_detail: '', css_class: '' },
      ]),
    )
  }

  it('offers one tile per icon, each with an accessible name', async () => {
    customRole()
    render(<RoleBadgeGallery role="archivist" />)
    const group = screen.getByRole('radiogroup', { name: 'Role icon' })
    const tiles = within(group).getAllByRole('radio')
    expect(tiles).toHaveLength(ROLE_BADGE_ICON_IDS.length)
    for (const tile of tiles) {
      expect(tile).toHaveAccessibleName()
    }
  })

  it('marks the current glyph as the selection', async () => {
    customRole()
    render(<RoleBadgeGallery role="archivist" />)
    const group = screen.getByRole('radiogroup', { name: 'Role icon' })
    const current = within(group)
      .getAllByRole('radio')
      .find((tile) => tile.getAttribute('aria-checked') === 'true')
    expect(current, 'exactly one tile is selected').toBeTruthy()
  })

  it('persists a pick and reopens on it', async () => {
    customRole()
    const user = userEvent.setup()
    const view = render(<RoleBadgeGallery role="archivist" />)
    const group = screen.getByRole('radiogroup', { name: 'Role icon' })
    const tiles = within(group).getAllByRole('radio')
    const target = tiles.find(
      (tile) => tile.getAttribute('aria-checked') !== 'true',
    ) as HTMLElement
    const targetId = target.getAttribute('data-role-icon')
    await user.click(target)
    expect(loadRoleBadgeIconOverrides().archivist).toBe(targetId)
    expect(roleBadgeIconIdFor('archivist')).toBe(targetId)
    view.unmount()
    // A reopen is the point of persisting: the operator chose this glyph on
    // purpose, so it cannot be re-derived away on the next mount.
    render(<RoleBadgeGallery role="archivist" />)
    const reopened = within(screen.getByRole('radiogroup', { name: 'Role icon' })).getAllByRole(
      'radio',
    )
    expect(
      reopened.find((tile) => tile.getAttribute('data-role-icon') === targetId),
    ).toHaveAttribute('aria-checked', 'true')
  })

  it('survives a corrupted override without losing the badge', () => {
    customRole()
    localStorage.setItem(ROLE_BADGE_ICON_KEY, '{not json')
    expect(ROLE_BADGE_ICON_IDS).toContain(roleBadgeIconIdFor('archivist'))
    expect(() => saveRoleBadgeIconOverride('archivist', 'not-an-icon')).not.toThrow()
    expect(loadRoleBadgeIconOverrides().archivist).toBeUndefined()
  })

  it('clears every override when asked', () => {
    saveRoleBadgeIconOverride('archivist', ROLE_BADGE_ICON_IDS[1])
    clearRoleBadgeIconOverrides()
    expect(loadRoleBadgeIconOverrides()).toEqual({})
  })
})

describe('the badge and the gallery stay compact and in the theme', () => {
  it('sizes the badge from the icon box, not from a text line', () => {
    // Ultra-compact: the old chip carried a font-size, a line-height and a
    // horizontal padding, so the row grew with the length of the role name. A
    // square icon box cannot, and zeroing the font is what guarantees the text
    // still in the DOM cannot widen it.
    const body = ruleBody('.os-role-badge')
    expect(body).toMatch(/font-size:\s*0\b/)
    expect(body).not.toMatch(/line-height/)
    expect(body).not.toMatch(/white-space/)
    expect(body).toMatch(/width:\s*var\(--os-role-badge-size/)
    expect(body).toMatch(/aspect-ratio:\s*1/)
  })

  it('inks the gallery glyph from the badge, so the D3 contrast proof still covers it', () => {
    // The gallery must not introduce a palette. If it declared a colour, the
    // role hue would exist outside `.os-agent-role-badge` and the 4.5:1 proof
    // in `__tests__/RoleBadgeContrastD3.test.ts` would no longer cover it.
    const body = ruleBody('.os-role-gallery__tile')
    expect(body).toMatch(/color:\s*currentColor/)
    expect(body).not.toMatch(/#[0-9a-fA-F]{3,8}/)
  })

  it('keeps every gallery surface on theme tokens', () => {
    for (const selector of [
      '.os-role-gallery',
      '.os-role-gallery__tile',
      '.os-role-gallery__tile[aria-checked="true"]',
    ]) {
      const body = ruleBody(selector)
      expect(body, `raw hex in ${selector}: ${body}`).not.toMatch(/:\s*#[0-9a-fA-F]{3,8}\b/)
      expect(body, `${selector} should read from a token`).toMatch(/var\(--/)
    }
  })

  it('suppresses the gallery’s own motion under prefers-reduced-motion', () => {
    // The selection ring animates; a reduced-motion operator still has to be
    // able to see which tile is selected, so the animation is the only thing
    // that goes.
    expect(CSS).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.os-role-gallery/)
  })
})

describe('the gallery is reachable wherever roles are managed', () => {
  /**
   * This test's PREMISE is obsolete and the restatement is deliberate, not a
   * relaxation.
   *
   * It used to read "the gallery is mounted for a custom role and NOT for a
   * precanned one", on the reasoning that a shipped role's glyph is a product
   * decision. The operator may now choose a different icon for any role, which
   * makes the operator's default still a product decision while "the operator may
   * not choose" stops being true. Those are different claims and only the first
   * was ever accurate.
   *
   * What replaces it is stronger, not weaker: the negative half survives for the
   * case it was actually about. A role with no LABEL wears no badge at all, so
   * there is nothing to choose for it and no gallery is drawn — see
   * `RoleBadgeIconOverride2060.test.tsx`, which asserts that case on a fixture
   * that has one.
   */
  it('is mounted for a precanned role as well as a custom one', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (String(url).includes('/v1/roles')) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              data: [
                {
                  name: 'archivist',
                  label: 'Archivist',
                  aliases: [],
                  allow_all: true,
                  mechanism: 'none',
                  mechanism_detail: '',
                  css_class: 'os-agent-role-archivist',
                  custom: true,
                },
                {
                  name: 'skeptic',
                  label: 'Skeptic',
                  aliases: [],
                  allow_all: true,
                  mechanism: 'none',
                  mechanism_detail: '',
                  css_class: 'os-agent-role-skeptic',
                },
              ],
            }),
        })
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: [] }) })
    })
    vi.stubGlobal('fetch', fetchMock)
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <RolesSettingsPane />
      </QueryClientProvider>,
    )
    const customRow = await screen.findByTestId('role-row-archivist')
    fireEvent.click(within(customRow).getByRole('button', { name: /change badge icon/i }))
    const custom = await screen.findByTestId('role-icon-gallery-archivist')
    expect(custom, 'the custom role gets a gallery').toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByTestId('role-row-skeptic')).toBeInTheDocument()
    })
    // A shipped role's DEFAULT is still the product's — the pane changes nothing
    // until an operator picks — but the operator gets the same control for it.
    fireEvent.click(within(screen.getByTestId('role-row-skeptic')).getByRole('button', { name: /change badge icon/i }))
    expect(screen.getByTestId('role-icon-gallery-skeptic')).toBeInTheDocument()
    expect(screen.queryByTestId('role-icon-gallery-archivist')).toBeNull()
    vi.unstubAllGlobals()
  })
})
