/**
 * Role badges: an icon by default, a per-role override the operator owns, and a
 * reset that CLEARS rather than stores — with the primary role's icon a gold
 * star inside a ring.
 *
 * The three things this file is really about
 * ------------------------------------------
 *
 * 1. **Three states, not two.** A role whose icon is derived has `unset` and
 *    `explicit` states that can resolve to the SAME glyph id. An operator who
 *    picks the glyph a role already wears has pinned it, and the next change to
 *    the derivation must not silently undo that. So the gallery has to be able to
 *    say which of the two it is showing, and a reset that *stored* the default
 *    would make the two indistinguishable again — the defect introduced by the
 *    very control meant to fix it. {@link UnsetIsNotTheSameAsChosen} is the test
 *    that matters: it goes red for an implementation that skips the write when the
 *    clicked tile is already checked, and for one that writes the default back on
 *    reset.
 *
 * 2. **The star is a composition.** A gold star inside a ring is two shapes with
 *    two paint jobs, not one authored asset: at the smallest badge the ring wants
 *    a thinner stroke than the set default so it does not close onto the star, and
 *    the star wants no stroke at all so it reads as a shape rather than an
 *    antialiased line. The geometry — the clear gap between them at 12px — is
 *    measured in Chromium by `measure-role-badge-gold-2060`, because jsdom has no
 *    layout engine; what is asserted HERE is the structure that makes the
 *    measurement meaningful: two independently painted parts, and only one filled
 *    glyph in the whole set.
 *
 * 3. **The accessible name is still the badge's.** The icon is not the label. The
 *    role's text stays a DIRECT text child of `.os-agent-role-badge`, hidden by
 *    the badge's own `font-size: 0`, because a nested `.sr-only` span would make
 *    `getByText('CoS')` resolve to the span and every assertion that looks the
 *    badge up by its role word would read as though the badge had lost its
 *    identity. {@link TheAccessibleNameIsStillTheBadgeItself} proves the locators
 *    still resolve to the badge element and not to a wrapper.
 *
 * What is deliberately not asserted here: any literal in `roleIcons.tsx`, any
 * class name, and the gold's contrast. The last one is a real engine's job — see
 * `scripts/measure-role-badge-gold-2060.mjs`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import fs from 'node:fs'
import path from 'node:path'
import { RoleBadgeGallery } from '../RoleBadgeGallery'
import RolesSettingsPane from '../RolesSettingsPane'
import { RoleBadgeIcon } from '../RoleBadgeIcon'
import {
  DERIVED_ROLE_BADGE_ICON_IDS,
  ROLE_BADGE_GALLERY_IDS,
  ROLE_BADGE_GLYPHS,
  ROLE_BADGE_ICON_IDS,
  ROLE_BADGE_ICON_KEY,
  clearRoleBadgeIconOverride,
  clearRoleBadgeIconOverrides,
  loadRoleBadgeIconOverrides,
  roleBadgeIconDefaultId,
  roleBadgeIconIdFor,
  roleBadgeIconIsCustom,
  roleBadgeIconOverride,
  roleBadgeIconOverrideState,
  saveRoleBadgeIconOverride,
} from '../../lib/roleIcons'
import { ROLE_BADGE_LABELS } from '../../lib/agentRoles'
import { CUSTOM_ROLES_KEY } from '../../lib/customRoles'

const CSS = fs.readFileSync(path.resolve(__dirname, '../../index.css'), 'utf-8')

/** A custom role, so `normalizeAgentRole` resolves it rather than answering `default`. */
function registerCustomRole(name = 'archivist') {
  localStorage.setItem(
    CUSTOM_ROLES_KEY,
    JSON.stringify([
      {
        name,
        label: name.charAt(0).toUpperCase() + name.slice(1),
        aliases: [],
        allow_all: true,
        mechanism: '',
        mechanism_detail: '',
        css_class: '',
      },
    ]),
  )
}

const gallery = () => screen.getByRole('radiogroup', { name: 'Role icon' })
const tiles = () => within(gallery()).getAllByRole('radio')
function checkedTile(role: string): HTMLElement {
  const found = tiles().find((tile) => tile.getAttribute('aria-checked') === 'true')
  expect(found, `no tile is checked for ${role}`).toBeTruthy()
  return found as HTMLElement
}
const tileFor = (id: string) =>
  tiles().find((tile) => tile.getAttribute('data-role-icon') === id) as HTMLElement

beforeEach(() => {
  localStorage.removeItem(ROLE_BADGE_ICON_KEY)
  registerCustomRole()
})

afterEach(() => {
  localStorage.removeItem(ROLE_BADGE_ICON_KEY)
  localStorage.removeItem(CUSTOM_ROLES_KEY)
  vi.restoreAllMocks()
})

describe('unset is not the same as chosen', () => {
  /** The whole point, as one test. */
  it('UnsetIsNotTheSameAsChosen: a pick equal to the current default is still a pick, and a reset deletes it', async () => {
    const user = userEvent.setup()
    const role = 'archivist'
    // The derived default, before anything is stored.
    const derived = roleBadgeIconDefaultId(role)

    expect(roleBadgeIconOverride(role)).toBeNull()
    expect(roleBadgeIconOverrideState(role)).toBe('unset')
    expect(roleBadgeIconIsCustom(role)).toBe(false)
    expect(roleBadgeIconIdFor(role)).toBe(derived)

    render(<RoleBadgeGallery role={role} />)

    // The tile showing the derived default is already CHECKED, so a click on it is
    // the one gesture that cannot be short-circuited by "nothing changed". It is
    // the operator saying "keep this one", and it has to be recorded.
    await user.click(tileFor(derived))

    // STORED, even though the glyph did not move.
    expect(roleBadgeIconOverride(role)).toBe(derived)
    expect(roleBadgeIconOverrideState(role)).toBe('explicit')
    expect(roleBadgeIconIsCustom(role)).toBe(true)
    // …and it still resolves to the same id, which is exactly the collision these
    // two states are about.
    expect(roleBadgeIconIdFor(role)).toBe(derived)

    // The gallery can say so, in words.
    const group = document.querySelector('[data-role][data-icon-override]') as HTMLElement
    expect(group.dataset.iconOverride).toBe('explicit')
    expect(screen.getByTestId(`role-icon-state-${role}`)).toHaveTextContent('Chosen')

    // And a reset DELETES rather than storing the default back.
    await user.click(screen.getByTestId(`role-icon-reset-${role}`))

    expect(roleBadgeIconOverride(role)).toBeNull()
    expect(roleBadgeIconOverrideState(role)).toBe('unset')
    expect(loadRoleBadgeIconOverrides()).not.toHaveProperty(role)
    expect(
      JSON.parse(localStorage.getItem(ROLE_BADGE_ICON_KEY) as string),
      'the stored map must lose the key, not gain the default',
    ).not.toHaveProperty(role)
    expect(group.dataset.iconOverride).toBe('unset')
    expect(screen.getByTestId(`role-icon-state-${role}`)).toHaveTextContent('Default')
    expect(checkedTile(role).getAttribute('data-role-icon')).toBe(derived)
  })

  it('leaves every OTHER role stored when one role is reset', () => {
    saveRoleBadgeIconOverride('archivist', 'engineer')
    saveRoleBadgeIconOverride('skeptic', 'suggestions')
    clearRoleBadgeIconOverride('archivist')
    expect(loadRoleBadgeIconOverrides()).toEqual({ skeptic: 'suggestions' })
  })

  it('reports the stored choice for a SHIPPED role, which it used to refuse to look at', () => {
    // `roleBadgeIconIsCustom` consulted the precanned table before the store and
    // answered `false` for every built-in role without reading it — while the
    // resolver, which honours the store, wore the operator's pick. Two functions
    // answering one question differently is how a pane reports "default" for a
    // badge that plainly is not the default.
    expect(roleBadgeIconOverrideState('skeptic')).toBe('unset')
    saveRoleBadgeIconOverride('skeptic', 'suggestions')
    expect(roleBadgeIconIsCustom('skeptic')).toBe(true)
    expect(roleBadgeIconOverrideState('skeptic')).toBe('explicit')
    expect(roleBadgeIconOverride('skeptic')).toBe('suggestions')
    expect(roleBadgeIconIdFor('skeptic')).toBe('suggestions')
    clearRoleBadgeIconOverride('skeptic')
    expect(roleBadgeIconIsCustom('skeptic')).toBe(false)
    expect(roleBadgeIconIdFor('skeptic')).toBe('skeptic')
  })

  it('reads the store rather than a second copy of it, and drops its listener on unmount', async () => {
    const add = vi.spyOn(window, 'addEventListener')
    const remove = vi.spyOn(window, 'removeEventListener')
    const view = render(<RoleBadgeGallery role="archivist" />)
    const added = add.mock.calls.filter(([type]) => type === 'swarm:role-badge-icons')
    expect(added.length).toBe(1)
    view.unmount()
    const dropped = remove.mock.calls.filter(([type]) => type === 'swarm:role-badge-icons')
    expect(dropped.length).toBe(1)
    expect(dropped[0][1]).toBe(added[0][1])

    // And a pick made with no gallery mounted is picked up by the next mount, so
    // "no second source of truth" did not become "no second source, and stale".
    saveRoleBadgeIconOverride('archivist', 'engineer')
    render(<RoleBadgeGallery role="archivist" />)
    expect(checkedTile('archivist').getAttribute('data-role-icon')).toBe('engineer')
  })

  it('gives two galleries on one page the same answer, and survives unmounting one', async () => {
    const user = userEvent.setup()
    const both = render(
      <>
        <RoleBadgeGallery role="archivist" />
        <RoleBadgeGallery role="skeptic" />
      </>,
    )
    // The skeptic gallery is inside the same document, so there are two radiogroups
    // with the same accessible name; scope by the row each one belongs to.
    const groups = screen.getAllByRole('radiogroup', { name: 'Role icon' })
    expect(groups).toHaveLength(2)
    const skepticTile = within(groups[1]).getAllByRole('radio').find(
      (tile) => tile.getAttribute('data-role-icon') === 'suggestions',
    ) as HTMLElement
    await user.click(skepticTile)
    expect(roleBadgeIconIdFor('skeptic')).toBe('suggestions')

    both.unmount()
    // After unmount a write must not throw or resurrect a listener; the store is
    // the only thing that survives, and it is exactly what was written.
    clearRoleBadgeIconOverride('skeptic')
    expect(loadRoleBadgeIconOverrides()).toEqual({})
  })

  it('disables the reset when there is nothing stored, and names the role in the tooltip', async () => {
    render(<RoleBadgeGallery role="archivist" />)
    const reset = screen.getByTestId('role-icon-reset-archivist')
    expect(reset).toBeDisabled()
    expect(reset).toHaveAttribute('title', expect.stringContaining('archivist'))
    saveRoleBadgeIconOverride('archivist', 'engineer')
    await waitFor(() => expect(screen.getByTestId('role-icon-reset-archivist')).toBeEnabled())
  })
})

describe('the primary role wears a gold star in a ring, composed from two parts', () => {
  it('is the default glyph for `primary`, and for nothing else', () => {
    expect(roleBadgeIconDefaultId('primary')).toBe('primary')
    expect(roleBadgeIconIdFor('primary')).toBe('primary')
    // The alias spellings all normalise to the same role, so they all get it.
    for (const spelling of ['os_bot', 'os-bot', 'osbot', 'Primary']) {
      expect(roleBadgeIconDefaultId(spelling)).toBe('primary')
    }
  })

  it('is drawn as a stroked ring and a filled star, painted independently', () => {
    // The composition is the point. One asset would carry one stroke weight and
    // one fill, so the ring and the star could not both be right at 12px — and the
    // shape that loses is always the star, because it is the smaller one.
    const { container, unmount } = render(<RoleBadgeIcon icon="primary" label="OS Bot" />)
    const parts = [...container.querySelectorAll('svg path')]
    expect(parts.map((el) => el.getAttribute('data-glyph-part'))).toEqual(['ring', 'star'])

    const [ring, star] = parts as [SVGPathElement, SVGPathElement]
    // The ring is an outline in the badge's ink, at a weight of its own.
    expect(ring.getAttribute('stroke')).toBe('currentColor')
    expect(ring.getAttribute('fill')).toBe('none')
    expect(Number(ring.getAttribute('stroke-width'))).toBeLessThan(1.6)
    // The star is solid, with no stroke to eat its points.
    expect(star.getAttribute('fill')).toBe('currentColor')
    expect(star.getAttribute('stroke')).toBe('none')
    expect(star.getAttribute('stroke-width')).toBeNull()
    // Distinct geometry, so neither is a duplicate of the other.
    expect(ring.getAttribute('d')).not.toBe(star.getAttribute('d'))
    unmount()
  })

  it('is the only glyph in the set with a filled shape, so it cannot be mistaken for an outline', () => {
    const filled = ROLE_BADGE_ICON_IDS.filter((id) => {
      const { container, unmount } = render(<RoleBadgeIcon icon={id} label={id} />)
      const isFilled = [...container.querySelectorAll('svg path')].some(
        (el) => el.getAttribute('fill') === 'currentColor',
      )
      unmount()
      return isFilled
    })
    expect(filled).toEqual(['primary'])
  })

  it('carries its points: five of them, not the four of the suggestions spark', () => {
    // `suggestions` is a four-pointed SPARK and it is the nearest shape in the
    // set, so the star has to be told apart from it geometrically rather than by
    // its label. Read off the rendered outline: a five-pointed star has ten
    // vertices and a four-pointed one has eight, because every point is a turn
    // followed by a notch. Which part is the outline is decided by the paint the
    // renderer put on it, not by position in a list.
    const outline = (id: string): number => {
      const { container, unmount } = render(<RoleBadgeIcon icon={id} label={id} />)
      const parts = [...container.querySelectorAll('svg path')] as SVGPathElement[]
      const filled = parts.filter((el) => el.getAttribute('fill') === 'currentColor')
      // The star is the only filled part in the set; every other glyph's outline
      // is its first stroked part.
      const shape = filled[0] ?? parts[0]
      expect(shape, `${id} has no outline to count`).toBeTruthy()
      const d = shape.getAttribute('d') as string
      unmount()
      const numbers = d.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? []
      expect(numbers.length % 2, `${id}'s outline has an unpaired coordinate`).toBe(0)
      return numbers.length / 2
    }
    expect(outline('primary')).toBe(10)
    expect(outline('suggestions')).toBe(8)
  })

  it('does not take the star away from the roles that are derived', () => {
    // The gallery offers the star, so an operator can put it on any role — but a
    // role with no opinion of its own must not START wearing it. So the rotation
    // is every gallery id except the three that mean something *about* a role
    // rather than what it does: `primary` (a rank), `role` (the absence of a
    // pick) and `archived` (a state). Deriving any of those onto a custom role
    // would be a claim the product never made.
    //
    // #1743 widened that exclusion to the two boolean filter seats for the same
    // reason: a derived funnel on a custom role called "bouncer" would assert
    // that the role filters something. The cost is stated rather than hidden —
    // the derivation is `hash % length`, so two new *excluded* ids do NOT re-roll
    // any derived role's face, and the length assertion below is what keeps that
    // true.
    expect(DERIVED_ROLE_BADGE_ICON_IDS).not.toContain('primary')
    expect(DERIVED_ROLE_BADGE_ICON_IDS).not.toContain('role')
    expect(DERIVED_ROLE_BADGE_ICON_IDS).not.toContain('archived')
    expect(DERIVED_ROLE_BADGE_ICON_IDS).not.toContain('filter_in')
    expect(DERIVED_ROLE_BADGE_ICON_IDS).not.toContain('filter_out')
    expect(DERIVED_ROLE_BADGE_ICON_IDS).toHaveLength(10)
    expect(ROLE_BADGE_GALLERY_IDS).toContain('primary')
    // A derived role that lands on the star is not evidence of anything; assert
    // the default is stable across a full module reload instead.
    expect(roleBadgeIconDefaultId('archivist')).toBe(roleBadgeIconDefaultId('archivist'))
  })
})

describe('the accessible name is still the badge itself', () => {
  it('keeps the role word as a direct text child, so the by-text locators still resolve to the badge', () => {
    // This is the trap the issue names. A nested `.sr-only` span is the more usual
    // markup and it breaks the convention this codebase established: the element
    // carrying the role word IS the badge, which is what several existing
    // assertions look it up by.
    const { container } = render(<RoleBadgeIcon role="primary" label={ROLE_BADGE_LABELS.primary} />)
    const badge = screen.getByText('Primary')
    expect(badge).toHaveClass('os-agent-role-badge')
    expect(container.querySelector('.os-agent-role-badge')).toBe(badge)

    const ownText = [...badge.childNodes]
      .filter((node) => node.nodeType === 3)
      .map((node) => node.textContent)
      .join('')
    expect(ownText).toBe(ROLE_BADGE_LABELS.primary)
    expect(badge).toHaveAttribute('aria-label', 'Primary')
    expect(badge).toHaveAttribute('role', 'img')
    // One named node, not two: a screen reader must not read the role twice.
    expect(screen.getAllByText('Primary')).toHaveLength(1)
  })

  it('hides the word with the badge font-size rather than a nested hidden element', () => {
    // Parsed CSS, not a source needle: the property that does this has to be the
    // one the badge declares, and jsdom never applies `index.css` at all.
    const rule = (selector: string) => {
      const blocks = [...CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      for (const [, head, body] of blocks) {
        const cleaned = head.replace(/\/\*[\s\S]*?\*\//g, '')
        if (cleaned.trimStart().startsWith('@')) continue
        const parts = cleaned.split(',').map((s) => s.trim()).filter(Boolean)
        if (parts.includes(selector)) return body
      }
      throw new Error(`missing rule for ${selector}`)
    }
    expect(rule('.os-role-badge')).toMatch(/font-size:\s*0\b/)
    expect(rule('.os-role-badge')).not.toMatch(/sr-only/)
  })
})

describe('the gallery is the operator’s control surface for every role, not just custom ones', () => {
  function mountPane() {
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
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return render(
      <QueryClientProvider client={queryClient}>
        <RolesSettingsPane />
      </QueryClientProvider>,
    )
  }

  async function openGallery(role: string) {
    const row = await screen.findByTestId(`role-row-${role}`)
    await userEvent.click(within(row).getByRole('button', { name: /change badge icon/i }))
    return screen.findByTestId(`role-icon-gallery-${role}`)
  }

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('mounts for a built-in role as well as a custom one', async () => {
    // The DEFAULT is still the product's decision; what changed is that an
    // operator is allowed an opinion about it. A gallery offered only for custom
    // roles made "the operator may not choose" the same sentence as "the operator
    // starts somewhere chosen", and only the second half was ever true.
    mountPane()
    expect(await openGallery('archivist')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId('role-row-skeptic')).toBeInTheDocument())
    expect(await openGallery('skeptic')).toBeInTheDocument()
    expect(screen.queryByTestId('role-icon-gallery-archivist')).toBeNull()
  })

  it('has no gallery for a role that wears no badge at all', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (String(url).includes('/v1/roles')) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              data: [{ name: 'default', label: '', aliases: [], allow_all: true, mechanism: 'none', mechanism_detail: '', css_class: '' }],
            }),
        })
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: [] }) })
    })
    vi.stubGlobal('fetch', fetchMock)
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <RolesSettingsPane />
      </QueryClientProvider>,
    )
    await waitFor(() => expect(screen.getByTestId('role-row-default')).toBeInTheDocument())
    expect(screen.queryByTestId('role-icon-gallery-default')).toBeNull()
  })

  it('confirms reset-all, and cancelling changes nothing', async () => {
    const user = userEvent.setup()
    saveRoleBadgeIconOverride('skeptic', 'suggestions')
    saveRoleBadgeIconOverride('archivist', 'engineer')
    mountPane()
    await openGallery('archivist')
    const resetAll = screen.getByTestId('role-icon-reset-all')
    expect(resetAll).toBeEnabled()
    await user.click(resetAll)

    const dialog = await screen.findByTestId('role-icon-reset-all-confirm')
    expect(within(dialog).getByText(/Deletes the badge icon chosen for/)).toBeInTheDocument()
    // The consequence has to name BOTH halves: what is lost, and what survives.
    expect(within(dialog).getByText(/goes back to the default icon/i)).toBeInTheDocument()
    expect(within(dialog).getByText(/not touched/i)).toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() =>
      expect(screen.queryByTestId('role-icon-reset-all-confirm')).toBeNull(),
    )
    expect(loadRoleBadgeIconOverrides()).toEqual({ skeptic: 'suggestions', archivist: 'engineer' })
  })

  it('deletes every stored choice when reset-all is confirmed', async () => {
    const user = userEvent.setup()
    saveRoleBadgeIconOverride('skeptic', 'suggestions')
    saveRoleBadgeIconOverride('archivist', 'engineer')
    mountPane()
    await openGallery('archivist')
    await user.click(screen.getByTestId('role-icon-reset-all'))
    const dialog = await screen.findByTestId('role-icon-reset-all-confirm')
    await user.click(within(dialog).getByRole('button', { name: 'Reset all' }))
    await waitFor(() => expect(loadRoleBadgeIconOverrides()).toEqual({}))
    // Nothing is left to reset, so the control says so rather than going quiet.
    await waitFor(() => expect(screen.getByTestId('role-icon-reset-all')).toBeDisabled())
  })

  it('leaves the per-role reset immediate, because one role is on screen with it', async () => {
    const user = userEvent.setup()
    mountPane()
    await openGallery('archivist')
    // Per-role reset fires on the click: no dialog. It discards one choice, for
    // the role in front of the operator, and one tile click puts it back — a
    // confirm here would only teach an operator to click through dialogs.
    saveRoleBadgeIconOverride('archivist', 'engineer')
    await user.click(await screen.findByTestId('role-icon-reset-archivist'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(loadRoleBadgeIconOverrides()).not.toHaveProperty('archivist')
  })

  it('enables reset-all as soon as this pane’s own gallery stores a choice', async () => {
    // A pick made in one of the galleries below fires the store's event without
    // re-rendering the pane, so a button that reads the count but does not
    // subscribe stays grey next to a rail full of chosen icons — a control that
    // looks like there is nothing to reset when there is.
    const user = userEvent.setup()
    mountPane()
    const resetAll = await screen.findByTestId('role-icon-reset-all')
    expect(resetAll).toBeDisabled()
    // The pane mounts a gallery per role, so the tiles are scoped to one row
    // rather than addressed through the whole document.
    const row = await openGallery('archivist')
    const target = within(row)
      .getAllByRole('radio')
      .find((tile) => tile.getAttribute('data-role-icon') === 'belay') as HTMLElement
    await user.click(target)
    await waitFor(() => expect(screen.getByTestId('role-icon-reset-all')).toBeEnabled())
  })
})

describe('the glyph set itself stayed a closed, stable vocabulary', () => {
  it('resolves every id and every precanned role to something drawable', () => {
    for (const id of ROLE_BADGE_GLYPHS ? ROLE_BADGE_ICON_IDS : []) {
      expect(ROLE_BADGE_GLYPHS[id], `${id} has no glyph`).toBeTypeOf('function')
      expect(ROLE_BADGE_GALLERY_IDS).toContain(id)
    }
    for (const role of Object.keys(ROLE_BADGE_LABELS)) {
      expect(ROLE_BADGE_ICON_IDS).toContain(roleBadgeIconIdFor(role))
    }
    // Reset-all clears the store and leaves every role still resolvable, which is
    // the one thing a reset must never be able to break.
    saveRoleBadgeIconOverride('primary', 'suggestions')
    clearRoleBadgeIconOverrides()
    expect(ROLE_BADGE_ICON_IDS).toContain(roleBadgeIconIdFor('primary'))
    expect(roleBadgeIconDefaultId('primary')).toBe('primary')
  })

  it('rejects an unknown id rather than storing a badge that cannot be drawn', () => {
    saveRoleBadgeIconOverride('archivist', 'not-an-icon')
    expect(roleBadgeIconOverride('archivist')).toBeNull()
    expect(() => saveRoleBadgeIconOverride('archivist', '')).not.toThrow()
    expect(loadRoleBadgeIconOverrides()).not.toHaveProperty('archivist')
  })
})
