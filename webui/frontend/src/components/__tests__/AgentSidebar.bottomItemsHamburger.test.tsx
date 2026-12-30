/**
 * Side pane bottom items hamburger: Plugins, Routines, Groups, Feedback, Fleet
 * and the hostname row collapse behind one toggle so the agent list keeps
 * height. Settings stays mounted outside that group.
 *
 * jsdom has no layout engine. These tests pin the DOM contract: default state
 * per tier, override persistence, Settings always reachable, aria-expanded in
 * sync with the revealed rows, Escape + focus, and the icon-rail toggle. Painted
 * overflow at 360/390/768/1280/1920 is a Chromium measurement.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AgentSidebar from '../AgentSidebar'
import { OPEN_SETTINGS_EVENT } from '../settings/kernel'
import {
  SIDE_PANE_BOTTOM_LAYOUT_ATTRIBUTE,
  SIDE_PANE_BOTTOM_LAYOUT_STORAGE_KEY,
  applySidePaneBottomLayoutAttribute,
  saveSidePaneBottomLayout,
} from '../../lib/sidePaneBottomLayoutPrefs'
import { PINNED_AGENTS_STORAGE_KEY } from '../../lib/pinnedAgents'
import { RAIL_WIDTH_STORAGE_KEY } from '../../lib/railResize'
import { saveRailFooterMode, viewportTierFromWidth } from '../../lib/responsivePrefs'
import { declaration, readCssSource } from '../../lib/__tests__/helpers/cssRules'

const TOGGLE = 'os-rail-footer-more'
const SETTINGS = 'os-rail-settings-button'
const HOSTNAME = 'rail-server-icon'

const CLUSTER_ROWS = [
  'os-rail-feedback-button',
] as const

function setViewportWidth(width: number) {
  act(() => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: width,
    })
    document.documentElement.setAttribute('data-viewport', viewportTierFromWidth(width))
    window.dispatchEvent(new Event('resize'))
  })
}

const ROWS = Array.from({ length: 4 }, (_, i) => ({
  agent_id: `row-${i}`,
  name: `Row ${i}`,
  kind: 'api',
  description: `Row ${i} description`,
}))

function mockFetch() {
  return vi.fn().mockImplementation(async (input: RequestInfo) => {
    const url = String(input)
    if (url.includes('/v1/preferences')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          object: 'user_preferences',
          principal: 'session:test',
          guest: true,
          empty: true,
          favourites: [],
          hidden_agents: [],
        }),
      } as Response
    }
    if (url.includes('/v1/agents/designs')) {
      return { ok: true, status: 200, json: async () => ({ object: 'list', data: ROWS }) } as Response
    }
    return { ok: true, status: 200, json: async () => ({ object: 'list', data: [] }) } as Response
  })
}

function renderRail(props: { open?: boolean; narrow?: boolean } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/chat']}>
        <AgentSidebar
          open={props.open ?? true}
          narrow={props.narrow ?? false}
          onClose={() => undefined}
          onOpenSearch={() => undefined}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

async function settledFooter(): Promise<HTMLElement> {
  return (await screen.findByTestId('sidebar-footer-container')) as HTMLElement
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem(
    PINNED_AGENTS_STORAGE_KEY,
    JSON.stringify([{ id: 'pinned-0', name: 'Pinned 0' }]),
  )
  vi.stubGlobal('fetch', mockFetch())
  setViewportWidth(1280)
  applySidePaneBottomLayoutAttribute()
})

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
  document.documentElement.removeAttribute(SIDE_PANE_BOTTOM_LAYOUT_ATTRIBUTE)
  document.documentElement.removeAttribute('data-viewport')
  setViewportWidth(1024)
})

describe('side pane bottom items: default state per tier', () => {
  it.each([
    [360, true],
    [390, true],
  ] as const)('at %ipx the phone drawer ships the hamburger closed', async (width, narrow) => {
    setViewportWidth(width)
    applySidePaneBottomLayoutAttribute()
    renderRail({ narrow })
    await settledFooter()

    const toggle = await screen.findByTestId(TOGGLE)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle.tagName).toBe('BUTTON')
    expect(screen.getByTestId(SETTINGS)).toBeInTheDocument()
    for (const id of CLUSTER_ROWS) {
      expect(screen.queryByTestId(id), `${id} stays behind the hamburger`).toBeNull()
    }
  })

  it.each([768, 1280, 1920] as const)(
    'at %ipx the compact footer reveals the full list',
    async (width) => {
      setViewportWidth(width)
      applySidePaneBottomLayoutAttribute()
      renderRail()
      await settledFooter()

      fireEvent.click(screen.getByTestId(TOGGLE))
      expect(screen.getByTestId(SETTINGS)).toBeInTheDocument()
      for (const id of CLUSTER_ROWS) {
        expect(screen.getByTestId(id), `${id} stays mounted when expanded`).toBeInTheDocument()
      }
    },
  )
})

describe('side pane bottom items: override persistence', () => {
  it('a stored tablet collapsed override shows the hamburger at 768', async () => {
    saveSidePaneBottomLayout({
      mobile: 'collapsed',
      tablet: 'collapsed',
      desktop: 'expanded',
    })
    setViewportWidth(768)
    applySidePaneBottomLayoutAttribute()
    renderRail()
    await settledFooter()

    const toggle = await screen.findByTestId(TOGGLE)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByTestId(SETTINGS)).toBeInTheDocument()
    expect(screen.queryByTestId('os-rail-feedback-button')).toBeNull()
    expect(JSON.parse(localStorage.getItem(SIDE_PANE_BOTTOM_LAYOUT_STORAGE_KEY) ?? '{}')).toEqual({
      mobile: 'collapsed',
      tablet: 'collapsed',
      desktop: 'expanded',
    })
  })

  it('a stored mobile expanded override restores today\'s full list at 390', async () => {
    saveSidePaneBottomLayout({
      mobile: 'expanded',
      tablet: 'expanded',
      desktop: 'expanded',
    })
    setViewportWidth(390)
    applySidePaneBottomLayoutAttribute()
    renderRail({ narrow: true })
    await settledFooter()

    expect(screen.getByTestId(TOGGLE)).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByTestId('os-rail-stats')).toBeNull()
    expect(screen.getByTestId(SETTINGS)).toBeInTheDocument()
    for (const id of CLUSTER_ROWS) {
      expect(screen.getByTestId(id)).toBeInTheDocument()
    }
  })
})

describe('side pane bottom items: Settings always reachable', () => {
  it('keeps Settings outside the collapsible group while the hamburger is closed', async () => {
    setViewportWidth(390)
    applySidePaneBottomLayoutAttribute()
    renderRail({ narrow: true })
    await settledFooter()

    const settings = await screen.findByTestId(SETTINGS)
    expect(settings).toBeInTheDocument()
    expect(settings).toHaveAccessibleName('Open settings')
    expect(screen.getByTestId(TOGGLE)).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByTestId('os-rail-feedback-button')).toBeNull()
  })

  it('opens the settings sheet from the always-visible gear without expanding the group', async () => {
    const spy = vi.fn()
    window.addEventListener(OPEN_SETTINGS_EVENT, spy)
    setViewportWidth(390)
    applySidePaneBottomLayoutAttribute()
    renderRail({ narrow: true })
    await settledFooter()

    fireEvent.click(await screen.findByTestId(SETTINGS))
    expect(spy).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId(TOGGLE)).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByTestId('os-rail-feedback-button')).toBeNull()
    window.removeEventListener(OPEN_SETTINGS_EVENT, spy)
  })
})

describe('side pane bottom items: aria-expanded sync', () => {
  it('expands to today\'s full list and collapses again from the same control', async () => {
    setViewportWidth(390)
    applySidePaneBottomLayoutAttribute()
    renderRail({ narrow: true })
    await settledFooter()
    const toggle = await screen.findByTestId(TOGGLE)

    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'true'))
    for (const id of CLUSTER_ROWS) {
      expect(screen.getByTestId(id)).toBeInTheDocument()
    }
    expect(screen.getByTestId(SETTINGS)).toBeInTheDocument()

    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'false'))
    for (const id of CLUSTER_ROWS) {
      expect(screen.queryByTestId(id), `${id} unmounts when collapsed`).toBeNull()
    }
    expect(screen.getByTestId(SETTINGS)).toBeInTheDocument()
  })

  it('Escape closes a flyout and returns focus to the toggle', async () => {
    setViewportWidth(390)
    applySidePaneBottomLayoutAttribute()
    renderRail({ narrow: true })
    await settledFooter()
    const toggle = (await screen.findByTestId(TOGGLE)) as HTMLButtonElement

    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'true'))

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'false'))
    expect(document.activeElement).toBe(toggle)
    expect(screen.getByTestId(SETTINGS)).toBeInTheDocument()
    expect(screen.queryByTestId('os-rail-feedback-button')).toBeNull()
  })

  it('Escape leaves the group open while a dialog is open', async () => {
    setViewportWidth(390)
    applySidePaneBottomLayoutAttribute()
    renderRail({ narrow: true })
    await settledFooter()
    const toggle = await screen.findByTestId(TOGGLE)
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'true'))

    const dialog = document.createElement('dialog')
    dialog.open = true
    document.body.appendChild(dialog)
    try {
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(toggle).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByTestId('os-rail-feedback-button')).toBeInTheDocument()
    } finally {
      dialog.remove()
    }
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'false'))
  })
})

describe('side pane bottom items: the older rail-footer control still collapses', () => {
  it('shows the hamburger after a popout save once the side-pane key exists', async () => {
    saveSidePaneBottomLayout({
      mobile: 'expanded',
      tablet: 'expanded',
      desktop: 'expanded',
    })
    saveRailFooterMode({ mobile: 'popout', tablet: 'rail', desktop: 'rail' })
    setViewportWidth(390)
    applySidePaneBottomLayoutAttribute()
    renderRail({ narrow: true })
    await settledFooter()

    const toggle = await screen.findByTestId(TOGGLE)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByTestId(SETTINGS)).toBeInTheDocument()
    expect(screen.queryByTestId('os-rail-feedback-button')).toBeNull()
    expect(document.documentElement.getAttribute(SIDE_PANE_BOTTOM_LAYOUT_ATTRIBUTE)).toBe(
      'collapsed',
    )
  })
})

describe('side pane bottom items: an open group survives a same-tier resize', () => {
  it('keeps the revealed rows mounted and the session stamp expanded', async () => {
    setViewportWidth(390)
    applySidePaneBottomLayoutAttribute()
    renderRail({ narrow: true })
    await settledFooter()
    const toggle = await screen.findByTestId(TOGGLE)

    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'true'))
    expect(document.documentElement.getAttribute(SIDE_PANE_BOTTOM_LAYOUT_ATTRIBUTE)).toBe(
      'expanded',
    )

    setViewportWidth(400)

    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('os-rail-feedback-button')).toBeInTheDocument()
    expect(screen.getByTestId(SETTINGS)).toBeInTheDocument()
    expect(document.documentElement.getAttribute(SIDE_PANE_BOTTOM_LAYOUT_ATTRIBUTE)).toBe(
      'expanded',
    )
  })
})

describe('side pane bottom items: the closed settings cog uses the popout tap floor', () => {
  it('gives the always-visible cog the same min-height as the hamburger', () => {
    const css = readCssSource()
    expect(
      declaration(
        css,
        "[data-rail-footer-mode='popout'] > [data-testid='os-rail-settings-button']",
        'min-height',
      ),
    ).toBe('var(--os-rail-popout-target)')
  })
})

describe('side pane bottom items: icon rail', () => {
  it('keeps the toggle and Settings as icons in the avatar-only rail', async () => {
    localStorage.setItem(RAIL_WIDTH_STORAGE_KEY, '68')
    saveSidePaneBottomLayout({
      mobile: 'collapsed',
      tablet: 'collapsed',
      desktop: 'collapsed',
    })
    setViewportWidth(1280)
    applySidePaneBottomLayoutAttribute()
    renderRail()
    const footer = await settledFooter()
    const rail = await screen.findByTestId('os-agent-rail')

    expect(rail).toHaveAttribute('data-avatar-only', 'true')
    const toggle = await screen.findByTestId(TOGGLE)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByTestId(SETTINGS)).toBeInTheDocument()
    expect(footer.contains(toggle)).toBe(true)
    expect(screen.queryByTestId('os-rail-feedback-button')).toBeNull()

    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'true'))
    expect(screen.getByTestId('os-rail-feedback-button')).toBeInTheDocument()
  })
})

describe('side pane bottom items: reserved flex footer', () => {
  it('keeps hamburger actions and the footer in a reserved sibling of the scroller', async () => {
    setViewportWidth(390)
    applySidePaneBottomLayoutAttribute()
    renderRail({ narrow: true })
    const bottom = await screen.findByTestId('os-rail-bottom')
    const scroller = await screen.findByTestId('rail-agent-scroller')
    const footer = await settledFooter()
    expect(screen.queryByTestId('hidden-bots-row')).toBeNull()
    expect(screen.queryByTestId('os-hidden-bots-button')).toBeNull()
    fireEvent.click(screen.getByTestId('os-rail-footer-more'))
    const hidden = screen.getByTestId('os-hidden-bots-button')

    expect(scroller.closest('.os-rail-body')).not.toBeNull()
    expect(bottom.contains(footer)).toBe(true)
    expect(bottom.contains(hidden)).toBe(true)
    expect(scroller.contains(bottom)).toBe(false)
    expect(bottom.contains(scroller)).toBe(false)
    expect(screen.getByTestId(SETTINGS).closest('.os-rail-footer-popout')).toBeNull()
    expect(screen.getByTestId(SETTINGS).closest('.os-rail-footer-cluster')).toBeNull()
  })

  it('puts the expanded footer rows in a clipping cluster above Settings', async () => {
    saveSidePaneBottomLayout({ mobile: 'collapsed', tablet: 'expanded', desktop: 'expanded' })
    setViewportWidth(1280)
    applySidePaneBottomLayoutAttribute()
    renderRail({ narrow: false })
    await settledFooter()
    const cluster = document.querySelector('.os-rail-footer-cluster')
    expect(cluster, 'expanded footer rows live in a scrollport').not.toBeNull()
    expect(cluster!.contains(screen.getByTestId('os-rail-feedback-button'))).toBe(true)
    expect(cluster!.contains(screen.getByTestId(HOSTNAME))).toBe(false)
    expect(cluster!.contains(screen.getByTestId(SETTINGS))).toBe(false)
  })
})
