/**
 * The Computer Control pane's screen viewport.
 *
 * Desktop pool is the only screen viewport: there is no "Screen source" radio
 * picker, no ADB / Android MCP viewport and no "Screen session" placeholder.
 * The desktop-pool viewport is separate from cloud sandbox and is hidden while a browser computer
 * guest owns the pane.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ComputerControlStub } from '../ComputerControlStub'
import {
  COMPUTER_CONTROL_SOURCES,
  computerControlSource,
  DEFAULT_COMPUTER_CONTROL_SOURCE,
  resetComputerControlSourceForTests,
  SOURCE_DESKTOP_POOL,
} from '../../lib/computerControl'
import ComputerControlPane from '../overlays/ComputerControlPane'
import * as desktopPoolApi from '../../lib/desktopPool'

const SEAT = 'codey'

function jsonResponse(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response
}

describe('computer control pane: desktop pool is the only screen viewport', () => {
  beforeEach(() => {
    resetComputerControlSourceForTests()
    vi.spyOn(desktopPoolApi, 'fetchAgentDesktopPool').mockResolvedValue({
      object: 'agent_desktop_pool',
      agent_id: SEAT,
      desktop_pool: { mode: 'fixed', desktop_ids: ['desktop-linux-1'], driver: '', os: '', ttl_seconds: 300 },
      active_lease: null,
    })
    vi.spyOn(desktopPoolApi, 'fetchDesktopPoolDesktops').mockResolvedValue({
      object: 'desktop_pool_list',
      count: 1,
      desktops: [{ id: 'desktop-linux-1', driver: 'vnc', status: 'available' }],
    })
    vi.spyOn(desktopPoolApi, 'fetchDesktopPoolScreenshot').mockResolvedValue({
      object: 'desktop_pool_screenshot',
      desktop: 'desktop-linux-1',
      image_base64: 'TElWRQ==',
      mime_type: 'image/png',
      source: 'live_capture',
      captured_at: '2026-12-24T18:05:00.000Z',
    })
    vi.spyOn(desktopPoolApi, 'fetchAgentDesktopPoolLastScreenshot').mockRejectedValue(new Error('404'))
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/test-schedules/status')) {
          return jsonResponse({ object: 'test_schedule_status', failure_count: 0, failures: [] })
        }
        if (url.includes('/test-schedules')) {
          return jsonResponse({ object: 'test_schedule_list', schedules: [], failure_count: 0 })
        }
        if (url.includes('/routines')) {
          return jsonResponse({ object: 'routine_list', agent_id: SEAT, routines: [] })
        }
        return jsonResponse({ data: [] })
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function renderPane(props: Partial<React.ComponentProps<typeof ComputerControlStub>> = {}) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(
      <QueryClientProvider client={client}>
        <ComputerControlStub agentId={SEAT} agentName="Codey" {...props} />
      </QueryClientProvider>,
    )
    return view
  }

  async function openPane(props: Partial<React.ComponentProps<typeof ComputerControlStub>> = {}) {
    renderPane(props)
    fireEvent.click(screen.getByRole('button', { name: 'Computer control' }))
    return screen.findByRole('dialog', { name: 'Computer control', hidden: true })
  }

  it('defaults the shared screen source to desktop-pool and lists only desktop-pool', () => {
    expect(DEFAULT_COMPUTER_CONTROL_SOURCE).toBe(SOURCE_DESKTOP_POOL)
    expect(computerControlSource()).toBe(SOURCE_DESKTOP_POOL)
    expect(COMPUTER_CONTROL_SOURCES.map((s) => s.id)).toEqual([SOURCE_DESKTOP_POOL])
  })

  it('renders the desktop-pool viewport directly when the pane opens', async () => {
    const dialog = await openPane()
    expect(await within(dialog).findByTestId('desktop-pool-screen-pane')).toBeTruthy()
  })

  it('does not render a Screen source radio picker', async () => {
    const dialog = await openPane()
    await within(dialog).findByTestId('desktop-pool-screen-pane')
    expect(within(dialog).queryByTestId('computer-source-picker')).toBeNull()
    expect(within(dialog).queryByText('Screen source')).toBeNull()
  })

  it('does not offer ADB / Android MCP anywhere in the pane', async () => {
    const dialog = await openPane()
    await within(dialog).findByTestId('desktop-pool-screen-pane')
    expect(within(dialog).queryByText(/ADB \/ Android MCP/)).toBeNull()
    expect(within(dialog).queryByTestId('computer-source-adb-android-mcp')).toBeNull()
    expect(within(dialog).queryByTestId('adb-screen-pane')).toBeNull()
  })

  it('does not render the Screen session placeholder or its grey box', async () => {
    const dialog = await openPane()
    await within(dialog).findByTestId('desktop-pool-screen-pane')
    expect(within(dialog).queryByTestId('agent-screen-thumbnail')).toBeNull()
    expect(within(dialog).queryByText('No screen session')).toBeNull()
    expect(within(dialog).queryByText('Last frame')).toBeNull()
  })

  it('keeps the screen-session status row and sandbox display above the viewport', async () => {
    const dialog = await openPane()
    const viewport = await within(dialog).findByTestId('desktop-pool-screen-pane')
    const row = within(dialog).getByTestId('computer-session-row')
    expect(row.compareDocumentPosition(viewport) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('keeps the desktop pool separate from the collapsed cloud sandbox and has no routine tabs', async () => {
    const dialog = await openPane()
    const viewport = await within(dialog).findByTestId('desktop-pool-screen-pane')
    const sandbox = within(dialog).getByText('Cloud sandbox').closest('details')!
    expect(sandbox).not.toHaveAttribute('open')
    expect(viewport.compareDocumentPosition(sandbox) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(within(dialog).queryByRole('tablist')).toBeNull()
  })

  it('shows the desktop-pool frame once loaded', async () => {
    const dialog = await openPane()
    const img = (await within(dialog).findByTestId('desktop-pool-viewer-image')) as HTMLImageElement
    expect(img.src).toContain('TElWRQ==')
  })

  it('does not fetch desktop-pool frames while the pane is closed', async () => {
    renderPane()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Computer control' })).toBeTruthy())
    expect(desktopPoolApi.fetchDesktopPoolScreenshot).not.toHaveBeenCalled()
    expect(desktopPoolApi.fetchAgentDesktopPoolLastScreenshot).not.toHaveBeenCalled()
  })

  it('offers Share browser computer alongside the desktop-pool viewport', async () => {
    const dialog = await openPane({ browserComputerAgentId: SEAT, browserComputerCanStart: true })
    expect(within(dialog).getByRole('button', { name: 'Share browser computer' })).toBeTruthy()
    expect(await within(dialog).findByTestId('desktop-pool-screen-pane')).toBeTruthy()
  })

  it('overlay lists desktop-pool and no ADB / Android MCP mode', () => {
    render(<ComputerControlPane />)
    expect(screen.getByTestId('computer-control-mode-desktop-pool')).toBeTruthy()
    expect(screen.queryByTestId('computer-control-mode-adb-android-mcp')).toBeNull()
    expect(screen.queryByRole('radio', { name: 'ADB / Android MCP' })).toBeNull()
    expect(screen.queryByText(/Android device screen/)).toBeNull()
  })

  it('overlay keeps Browser (this machine) as its initially checked mode and desktop-pool as the viewport', () => {
    render(<ComputerControlPane />)
    expect(screen.getByRole('radio', { name: 'Browser (this machine)' })).toBeChecked()
    fireEvent.click(screen.getByTestId('computer-control-mode-desktop-pool'))
    expect(computerControlSource()).toBe(SOURCE_DESKTOP_POOL)
    fireEvent.click(screen.getByRole('radio', { name: 'Browser (this machine)' }))
    expect(computerControlSource()).toBe(SOURCE_DESKTOP_POOL)
  })
})
