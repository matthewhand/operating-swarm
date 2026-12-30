/**
 * Settings lives at the bottom of the rail.
 *
 * The rail footer is the one strip of the window that never scrolls, never
 * changes with the seat, and never competes with the identity pill for the
 * navbar's centre. A gear there is chrome the operator can find from any seat,
 * on any route, at any viewport width — which is exactly what a per-conversation
 * navbar slot was not.
 *
 * The footer already carries a row of persistent controls (Groups, Plugins,
 * Routines) plus the hostname row, so this pins two properties rather than
 * presence alone: the gear is the LAST thing in the footer (bottom of the rail,
 * not somewhere in the middle of it), and it shares the footer's hook class so
 * the avatar-only rail cannot jump when labels are hidden.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import AgentSidebar from '../AgentSidebar'
import { OPEN_SETTINGS_EVENT } from '../settings/kernel'
import { publishCurrentChatScope } from '../../lib/chatScope'

const SETTINGS_TESTID = 'os-rail-settings-button'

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
    if (url.includes('team_rosters') || url.includes('team-rosters')) {
      return { ok: true, status: 200, json: async () => ({ object: 'list', data: [] }) } as Response
    }
    return { ok: true, status: 200, json: async () => ({ object: 'list', data: [] }) } as Response
  })
}

function renderRail(overrides: { narrow?: boolean } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/chat']}>
        <AgentSidebar
          open
          narrow={overrides.narrow}
          onClose={() => undefined}
          onOpenSearch={() => undefined}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

async function revealRailSettings() {
  const more = screen.queryByTestId('os-rail-footer-more')
  if (more) fireEvent.click(more)
  return screen.findByTestId(SETTINGS_TESTID)
}

describe('the rail footer owns the Settings entry', () => {
  beforeEach(() => {
    localStorage.clear()
    publishCurrentChatScope('chat-codey')
    vi.stubGlobal('fetch', mockFetch())
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('renders one labelled control inside the footer', async () => {
    renderRail()
    const footer = (await screen.findByTestId('sidebar-footer-container')) as HTMLElement
    const gear = await screen.findByTestId(SETTINGS_TESTID)
    expect(footer.contains(gear)).toBe(true)
    expect(gear).toHaveAccessibleName('Open settings')
    expect(gear).toHaveAttribute('aria-haspopup', 'dialog')
    // The footer's own hook class: without it the avatar-only rail loses its
    // pinned 2rem row height and the whole footer jumps at the threshold.
    expect(gear).toHaveClass('os-rail-footer-btn')
  })

  it('keeps the gear in the persistent primary row immediately before More', async () => {
    renderRail()
    const footer = await screen.findByTestId('sidebar-footer-container')
    const gear = screen.getByTestId(SETTINGS_TESTID)
    const more = screen.getByTestId('os-rail-footer-more')
    expect(gear.parentElement).toBe(footer)
    expect(more.parentElement).toBe(footer)
    expect(gear.nextElementSibling).toBe(more)
    fireEvent.click(more)
    expect(screen.getByRole('group', { name: 'Rail actions' }).contains(gear)).toBe(false)
  })

  it('opens the same settings sheet event the navbar gear used to broadcast', async () => {
    const spy = vi.fn()
    window.addEventListener(OPEN_SETTINGS_EVENT, spy)
    renderRail()
    const gear = await screen.findByTestId(SETTINGS_TESTID)
    fireEvent.click(gear)
    expect(spy).toHaveBeenCalledTimes(1)
    window.removeEventListener(OPEN_SETTINGS_EVENT, spy)
  })

  it('offers exactly one settings entry in the whole rail', async () => {
    renderRail()
    const rail = (await screen.findByTestId('os-agent-rail')) as HTMLElement
    const gears = Array.from(
      rail.querySelectorAll('button[aria-label="Open settings"]'),
    ) as HTMLElement[]
    expect(gears).toHaveLength(1)
  })

  it.each([360, 390, 768, 1280, 1920] as const)(
    'keeps the footer Settings entry reachable at %ipx',
    async (width) => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
      renderRail({ narrow: width <= 639 })
      const gear = await revealRailSettings()
      expect(gear).toHaveAccessibleName('Open settings')
      expect(gear).toBeEnabled()
    },
  )

  it('keeps the Settings icon in the avatar-only (collapsed icon) rail', async () => {
    localStorage.setItem('swarm_rail_width', '68')
    renderRail()
    const rail = await screen.findByTestId('os-agent-rail')
    expect(rail).toHaveAttribute('data-avatar-only', 'true')
    const gear = await revealRailSettings()
    expect(gear).toHaveAccessibleName('Open settings')
    expect(gear).toBeEnabled()
    expect(gear.querySelector('svg')).toBeTruthy()
  })

  it('keeps Settings on the phone drawer footer', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
    renderRail({ narrow: true })
    const more = await screen.findByTestId('os-rail-footer-more')
    expect(more).toHaveAccessibleName(/more rail actions/i)
    fireEvent.click(more)
    const gear = await screen.findByTestId(SETTINGS_TESTID)
    expect(gear).toHaveAccessibleName('Open settings')
    expect(gear).toBeEnabled()
  })
})
