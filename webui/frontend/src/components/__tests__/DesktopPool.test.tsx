import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import AgentDesktopPoolPicker from '../AgentDesktopPoolPicker'
import DesktopPoolScreenPane from '../DesktopPoolScreenPane'
import ComputerControlPane from '../overlays/ComputerControlPane'
import { ApiError } from '../../lib/api/client'
import * as desktopPoolApi from '../../lib/desktopPool'
import {
  computerControlSource,
  resetComputerControlSourceForTests,
  SOURCE_DESKTOP_POOL,
} from '../../lib/computerControl'

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

describe('Desktop pool UI', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    resetComputerControlSourceForTests()
  })

  it.each(['viewer', 'picker'])('shows operator access instead of a hub retry in the %s', async (surface) => {
    const qc = makeClient()
    const denied = new ApiError(403, 'Forbidden')
    const config = vi.spyOn(desktopPoolApi, 'fetchAgentDesktopPool').mockRejectedValue(denied)
    vi.spyOn(desktopPoolApi, 'fetchDesktopPoolDesktops').mockRejectedValue(denied)
    render(
      <QueryClientProvider client={qc}>
        {surface === 'viewer'
          ? <DesktopPoolScreenPane agentId="coder" agentName="Coder" open />
          : <AgentDesktopPoolPicker agentId="coder" active />}
      </QueryClientProvider>,
    )
    expect(await screen.findByText(/requires operator access/i)).toBeTruthy()
    expect(screen.queryByText(/retry|^idle$/i)).toBeNull()
    expect(config).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['off', [], 'available', ['pixels'], 'No Desktop Pool assignment'],
    ['fixed', ['missing'], 'available', ['pixels'], 'No desktops match'],
    ['fixed', ['desk'], 'offline', ['pixels'], 'Assigned desktops are offline'],
    ['fixed', ['desk'], 'available', ['task_fixture_metadata'], 'do not support screen preview'],
    ['fixed', ['desk'], 'leased', ['pixels'], 'No assigned desktop is eligible'],
  ] as const)('reports scoped inventory without capturing an ineligible preview (%s: %s, %s, %s)', async (
    mode, ids, status, capabilities, reason,
  ) => {
    vi.spyOn(desktopPoolApi, 'fetchAgentDesktopPool').mockResolvedValue({
      object: 'agent_desktop_pool', agent_id: 'coder',
      desktop_pool: { ...desktopPoolApi.EMPTY_DESKTOP_POOL_CONFIG, mode, desktop_ids: [...ids] },
    })
    vi.spyOn(desktopPoolApi, 'fetchDesktopPoolDesktops').mockResolvedValue({
      object: 'desktop_pool_list', count: 1,
      desktops: [{ id: 'desk', driver: 'vnc', status, capabilities: [...capabilities] }],
    })
    const shot = vi.spyOn(desktopPoolApi, 'fetchDesktopPoolScreenshot')
    const manage = vi.fn()
    render(<QueryClientProvider client={makeClient()}>
      <DesktopPoolScreenPane agentId="coder" agentName="Coder" open onManageAssignment={manage} />
    </QueryClientProvider>)
    expect(await screen.findByText(new RegExp(reason))).toBeInTheDocument()
    expect(screen.getByText(/1 registered/)).toBeInTheDocument()
    expect(shot).not.toHaveBeenCalled()
    expect(screen.queryByRole('combobox')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Manage Desktop Pool assignment' }))
    expect(manage).toHaveBeenCalledOnce()
  })

  it('distinguishes a genuinely empty hub from an unsupported seat', async () => {
    const list = vi.spyOn(desktopPoolApi, 'fetchDesktopPoolDesktops').mockResolvedValue({
      object: 'desktop_pool_list', count: 0, desktops: [],
    })
    vi.spyOn(desktopPoolApi, 'fetchAgentDesktopPool').mockResolvedValue({
      object: 'agent_desktop_pool', agent_id: 'coder', desktop_pool: desktopPoolApi.EMPTY_DESKTOP_POOL_CONFIG,
    })
    const qc = makeClient()
    const view = render(<QueryClientProvider client={qc}>
      <DesktopPoolScreenPane agentId="coder" agentName="Coder" open supported={false} />
    </QueryClientProvider>)
    expect(screen.getByText(/unsupported for this agent/)).toBeInTheDocument()
    expect(list).not.toHaveBeenCalled()
    view.rerender(<QueryClientProvider client={qc}>
      <DesktopPoolScreenPane agentId="coder" agentName="Coder" open />
    </QueryClientProvider>)
    expect(await screen.findByText(/hub reports no registered desktops/i)).toBeInTheDocument()
  })

  it('hides cached images when access to the agent frame is revoked', async () => {
    const qc = makeClient()
    const settings = { object: 'pool', agent_id: 'coder', desktop_pool: { ...desktopPoolApi.EMPTY_DESKTOP_POOL_CONFIG, mode: 'fixed' as const, desktop_ids: ['desk'] } }
    vi.spyOn(desktopPoolApi, 'fetchAgentDesktopPool').mockResolvedValue(settings)
    vi.spyOn(desktopPoolApi, 'fetchDesktopPoolDesktops').mockResolvedValue({
      object: 'desktop_pool_list', count: 1, desktops: [{ id: 'desk', driver: 'vnc', status: 'available' }],
    })
    const frame = { image_base64: 'YWJj', mime_type: 'image/png', source: 'agent_tool' }
    qc.setQueryData(['desktop-pool-agent-frame', 'coder', 'desk'], frame)
    vi.spyOn(desktopPoolApi, 'fetchDesktopPoolScreenshot').mockRejectedValue(new ApiError(502, 'Offline'))
    vi.spyOn(desktopPoolApi, 'fetchAgentDesktopPoolLastScreenshot').mockRejectedValue(new ApiError(403, 'Forbidden'))
    render(
      <QueryClientProvider client={qc}>
        <DesktopPoolScreenPane agentId="coder" agentName="Coder" open />
      </QueryClientProvider>,
    )
    expect(await screen.findByText(/requires operator access/i)).toBeTruthy()
    expect(document.querySelector('img')).toBeNull()
  })

  it('renders AgentDesktopPoolPicker with live badges, fixed validation, TTL in fixed mode, and saves cleanly', async () => {
    const qc = makeClient()
    vi.spyOn(desktopPoolApi, 'fetchAgentDesktopPool').mockResolvedValue({
      object: 'agent_desktop_pool',
      agent_id: 'coder',
      desktop_pool: { mode: 'off', desktop_ids: [], driver: '', os: '', ttl_seconds: 300 },
    })
    vi.spyOn(desktopPoolApi, 'fetchDesktopPoolDesktops').mockResolvedValue({
      object: 'desktop_pool_list',
      count: 2,
      desktops: [
        { id: 'desktop-linux-1', driver: 'vnc', status: 'available', os: 'linux' },
        { id: 'desktop-win-1', driver: 'rdp', status: 'leased', os: 'windows', leased_by: 'oswarm:qa' },
      ],
    })
    const saveSpy = vi.spyOn(desktopPoolApi, 'saveAgentDesktopPool').mockResolvedValue({
      object: 'agent_desktop_pool',
      agent_id: 'coder',
      desktop_pool: { mode: 'fixed', desktop_ids: ['desktop-linux-1'], driver: '', os: '', ttl_seconds: 300 },
    })

    render(
      <QueryClientProvider client={qc}>
        <AgentDesktopPoolPicker agentId='coder' active={true} />
      </QueryClientProvider>,
    )

    await waitFor(() => expect(screen.getByTestId('desktop-pool-mode-fixed')).toBeTruthy())
    fireEvent.click(screen.getByTestId('desktop-pool-mode-fixed'))

    // Empty fixed selection shows inline validation and blocks Save
    expect(screen.getByTestId('desktop-pool-fixed-validation')).toBeTruthy()
    expect((screen.getByTestId('desktop-pool-save') as HTMLButtonElement).disabled).toBe(true)

    // TTL input is visible in fixed mode and handles empty numeric input without turning into 0
    const ttlInput = screen.getByTestId('desktop-pool-ttl') as HTMLInputElement
    fireEvent.change(ttlInput, { target: { value: '' } })
    expect(ttlInput.value).toBe('')

    await waitFor(() => expect(screen.getByTestId('desktop-pool-check-desktop-linux-1')).toBeTruthy())
    fireEvent.click(screen.getByTestId('desktop-pool-check-desktop-linux-1'))
    expect((screen.getByTestId('desktop-pool-save') as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(screen.getByTestId('desktop-pool-save'))

    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1))
    expect(saveSpy).toHaveBeenCalledWith('coder', {
      mode: 'fixed',
      desktop_ids: ['desktop-linux-1'],
      driver: '',
      os: '',
      ttl_seconds: 300,
    })
  })

  it('surfaces configQuery error, disables Save, and avoids cross-agent cache clobber on agentId switch', async () => {
    const qc = makeClient()
    const fetchCfg = vi.spyOn(desktopPoolApi, 'fetchAgentDesktopPool')
    fetchCfg.mockRejectedValueOnce(new Error('load failed'))
    vi.spyOn(desktopPoolApi, 'fetchDesktopPoolDesktops').mockResolvedValue({
      object: 'desktop_pool_list',
      count: 1,
      desktops: [{ id: 'desktop-linux-1', driver: 'vnc', status: 'available' }],
    })

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <AgentDesktopPoolPicker agentId='agent-a' active={true} />
      </QueryClientProvider>,
    )

    await waitFor(() => expect(screen.getByTestId('desktop-pool-config-error')).toBeTruthy())
    fireEvent.click(screen.getByTestId('desktop-pool-mode-auto'))
    expect((screen.getByTestId('desktop-pool-save') as HTMLButtonElement).disabled).toBe(true)

    // Switch to agent-b -> resets draft cleanly
    fetchCfg.mockResolvedValueOnce({
      object: 'agent_desktop_pool',
      agent_id: 'agent-b',
      desktop_pool: { mode: 'off', desktop_ids: [], driver: '', os: '', ttl_seconds: 300 },
    })
    rerender(
      <QueryClientProvider client={qc}>
        <AgentDesktopPoolPicker agentId='agent-b' active={true} />
      </QueryClientProvider>,
    )
    await waitFor(() => expect((screen.getByTestId('desktop-pool-mode-off') as HTMLInputElement).checked).toBe(true))
  })

  it('renders DesktopPoolScreenPane safely: no stale cross-desktop lease, error retry, agentId reset, mime allowlist', async () => {
    const qc = makeClient()
    vi.spyOn(desktopPoolApi, 'fetchAgentDesktopPool').mockResolvedValue({
      object: 'agent_desktop_pool',
      agent_id: 'coder',
      desktop_pool: { mode: 'fixed', desktop_ids: ['desktop-linux-1', 'desktop-win-1'], driver: '', os: '', ttl_seconds: 300 },
      active_lease: { desktop: 'desktop-linux-1', holder: 'oswarm:coder', ttl_seconds: 300 },
    })
    const listSpy = vi.spyOn(desktopPoolApi, 'fetchDesktopPoolDesktops').mockResolvedValue({
      object: 'desktop_pool_list',
      count: 2,
      desktops: [
        { id: 'desktop-linux-1', driver: 'vnc', status: 'leased', leased_by: 'oswarm:coder' },
        { id: 'desktop-win-1', driver: 'rdp', status: 'available', leased_by: null },
      ],
    })
    const shotSpy = vi.spyOn(desktopPoolApi, 'fetchDesktopPoolScreenshot').mockImplementation(async (did) => {
      if (did === 'desktop-win-1') {
        return {
          object: 'desktop_pool_screenshot',
          desktop: did,
          image_base64: 'PHN2Zz48L3N2Zz4=',
          mime_type: 'image/svg+xml',
          lease: { state: 'free', holder: null },
        }
      }
      return {
        object: 'desktop_pool_screenshot',
        desktop: did,
        image_base64: 'iVBORw0KGgo=',
        mime_type: 'image/png',
        lease: { state: 'held', holder: 'oswarm:coder' },
      }
    })

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <DesktopPoolScreenPane agentId='coder' agentName='Coder' open={true} />
      </QueryClientProvider>,
    )

    expect(await screen.findByTestId('desktop-pool-viewer-image')).toBeTruthy()
    expect(screen.getByTestId('desktop-pool-lease-holder').textContent).toContain('oswarm:coder')

    // Switch viewer to idle desktop-win-1 -> must NOT show desktop-linux-1 lease holder, and rejects image/svg+xml
    fireEvent.change(screen.getByTestId('desktop-pool-viewer-select'), { target: { value: 'desktop-win-1' } })
    await waitFor(() => expect(screen.getByTestId('desktop-pool-viewer-invalid-mime')).toBeTruthy())
    expect(screen.getByTestId('desktop-pool-lease-holder').textContent).toBe('Idle')
    expect(shotSpy).toHaveBeenCalled()

    // Switch agentId + simulate desktopsQuery error -> resets selection and shows Retry button
    listSpy.mockRejectedValue(new Error('hub down'))
    rerender(
      <QueryClientProvider client={qc}>
        <DesktopPoolScreenPane agentId='other-agent' agentName='Other' open={true} />
      </QueryClientProvider>,
    )
    await screen.findByText(/Could not load desktops from the Desktop Pool hub/i)
    expect((screen.getByTestId('desktop-pool-viewer-retry') as HTMLButtonElement).disabled).toBe(false)
  })

  it('ComputerControlPane keeps desktop-pool as the screen source when switching desktop-pool -> browser-local', () => {
    render(<ComputerControlPane />)
    fireEvent.click(screen.getByTestId('computer-control-mode-desktop-pool'))
    expect(computerControlSource()).toBe(SOURCE_DESKTOP_POOL)
    fireEvent.click(screen.getByTestId('computer-control-mode-browser-local'))
    expect(computerControlSource()).toBe(SOURCE_DESKTOP_POOL)
  })

  function mockPaneBasics() {
    vi.spyOn(desktopPoolApi, 'fetchAgentDesktopPool').mockResolvedValue({
      object: 'agent_desktop_pool',
      agent_id: 'builder',
      desktop_pool: { mode: 'fixed', desktop_ids: ['desktop-linux-1'], driver: '', os: '', ttl_seconds: 300 },
      active_lease: { desktop: 'desktop-linux-1', holder: 'oswarm:builder', ttl_seconds: 300 },
    })
    vi.spyOn(desktopPoolApi, 'fetchDesktopPoolDesktops').mockResolvedValue({
      object: 'desktop_pool_list',
      count: 1,
      desktops: [{ id: 'desktop-linux-1', driver: 'vnc', status: 'leased', leased_by: 'oswarm:builder' }],
    })
  }

  it('shows the exact agent-consumed frame with badge, expands into a body portal lightbox, and Refresh forces live', async () => {
    const qc = makeClient()
    mockPaneBasics()
    const agentFrame = {
      object: 'desktop_pool_agent_screenshot',
      desktop: 'desktop-linux-1',
      desktop_id: 'desktop-linux-1',
      image_base64: 'QUdFTlRGUkFNRQ==',
      mime_type: 'image/png',
      source: 'agent_tool' as const,
      captured_at: '2026-12-24T18:00:00.000Z',
      agent_id: 'builder',
      width: 1280,
      height: 720,
      lease: { state: 'held', holder: 'oswarm:builder' },
    }
    const lastSpy = vi.spyOn(desktopPoolApi, 'fetchAgentDesktopPoolLastScreenshot').mockResolvedValue(agentFrame)
    const shotSpy = vi.spyOn(desktopPoolApi, 'fetchDesktopPoolScreenshot').mockResolvedValue({
      object: 'desktop_pool_screenshot',
      desktop: 'desktop-linux-1',
      image_base64: 'TElWRQ==',
      mime_type: 'image/png',
      source: 'live_capture',
      captured_at: '2026-12-24T18:05:00.000Z',
      width: 1280,
      height: 720,
    })

    render(
      <QueryClientProvider client={qc}>
        <DesktopPoolScreenPane agentId='builder' agentName='Builder' open={true} />
      </QueryClientProvider>,
    )

    expect((await screen.findByTestId('desktop-pool-frame-source')).getAttribute('data-source')).toBe('agent_tool')
    expect(screen.getByTestId('desktop-pool-frame-source').textContent).toMatch(/^Agent frame · /)
    const thumb = screen.getByTestId('desktop-pool-viewer-image') as HTMLImageElement
    expect(thumb.src).toContain('QUdFTlRGUkFNRQ==')
    expect(lastSpy).toHaveBeenCalledWith('builder', { desktopId: 'desktop-linux-1' })

    // Click thumbnail -> lightbox rendered via portal on document.body with the same frame
    fireEvent.click(screen.getByTestId('desktop-pool-viewer-thumb-button'))
    const dialog = screen.getByTestId('desktop-pool-lightbox')
    expect(screen.getByTestId('desktop-pool-screen-pane').contains(dialog)).toBe(false)
    expect(document.body.contains(dialog)).toBe(true)
    expect((screen.getByTestId('desktop-pool-lightbox-image') as HTMLImageElement).src).toContain('QUdFTlRGUkFNRQ==')
    expect(screen.getByTestId('desktop-pool-lightbox-consumed-by').textContent).toBe('Same frame consumed by Builder')
    expect(screen.getByTestId('desktop-pool-lightbox-desktop').textContent).toContain('desktop-linux-1')
    expect(screen.getByTestId('desktop-pool-lightbox-lease').textContent).toContain('oswarm:builder')
    expect(screen.getByTestId('desktop-pool-lightbox-dims').textContent).toBe('1280×720')

    // Escape closes
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('desktop-pool-lightbox')).toBeNull())

    // Expand button opens; backdrop click closes
    fireEvent.click(screen.getByTestId('desktop-pool-viewer-expand'))
    expect(screen.getByTestId('desktop-pool-lightbox')).toBeTruthy()
    fireEvent.click(screen.getByTestId('desktop-pool-lightbox-backdrop'))
    await waitFor(() => expect(screen.queryByTestId('desktop-pool-lightbox')).toBeNull())

    // Manual Refresh forces a fresh live capture
    fireEvent.click(screen.getByTestId('desktop-pool-viewer-refresh'))
    await waitFor(() => expect(screen.getByTestId('desktop-pool-frame-source').getAttribute('data-source')).toBe('live_capture'))
    expect(screen.getByTestId('desktop-pool-frame-source').textContent).toMatch(/^Live capture · /)
    expect((screen.getByTestId('desktop-pool-viewer-image') as HTMLImageElement).src).toContain('TElWRQ==')
    expect(shotSpy.mock.calls.at(-1)?.[1]?.preferAgentFrame).toBe(false)

    // A newer agent frame supersedes the live override
    lastSpy.mockResolvedValue({ ...agentFrame, captured_at: '2099-01-01T00:00:00.000Z', image_base64: 'TkVXQUdFTlQ=' })
    await qc.invalidateQueries({ queryKey: ['desktop-pool-agent-frame'] })
    expect((await screen.findByTestId('desktop-pool-frame-source')).getAttribute('data-source')).toBe('agent_tool')
    expect((screen.getByTestId('desktop-pool-viewer-image') as HTMLImageElement).src).toContain('TkVXQUdFTlQ=')
  })

  it('falls back to a live capture labelled Live capture when the agent has no cached frame', async () => {
    const qc = makeClient()
    mockPaneBasics()
    vi.spyOn(desktopPoolApi, 'fetchAgentDesktopPoolLastScreenshot').mockRejectedValue(new Error('404'))
    vi.spyOn(desktopPoolApi, 'fetchDesktopPoolScreenshot').mockResolvedValue({
      object: 'desktop_pool_screenshot',
      desktop: 'desktop-linux-1',
      image_base64: 'TElWRQ==',
      mime_type: 'image/png',
      source: 'live_capture',
      captured_at: '2026-12-24T18:05:00.000Z',
    })
    render(
      <QueryClientProvider client={qc}>
        <DesktopPoolScreenPane agentId='builder' agentName='Builder' open={true} />
      </QueryClientProvider>,
    )
    expect(await screen.findByTestId('desktop-pool-viewer-image')).toBeTruthy()
    expect(screen.getByTestId('desktop-pool-frame-source').textContent).toMatch(/^Live capture · /)
    fireEvent.click(screen.getByTestId('desktop-pool-viewer-expand'))
    expect(screen.getByTestId('desktop-pool-lightbox').getAttribute('data-source')).toBe('live_capture')
    fireEvent.click(screen.getByTestId('desktop-pool-lightbox-close'))
    await waitFor(() => expect(screen.queryByTestId('desktop-pool-lightbox')).toBeNull())
  })

  it('opens the expanded lightbox as a modal <dialog> so it paints above the Computer Control sheet (top layer)', async () => {
    const qc = makeClient()
    mockPaneBasics()
    vi.spyOn(desktopPoolApi, 'fetchAgentDesktopPoolLastScreenshot').mockRejectedValue(new Error('404'))
    vi.spyOn(desktopPoolApi, 'fetchDesktopPoolScreenshot').mockResolvedValue({
      object: 'desktop_pool_screenshot',
      desktop: 'desktop-linux-1',
      image_base64: 'TElWRQ==',
      mime_type: 'image/png',
      source: 'live_capture',
      captured_at: '2026-12-24T18:05:00.000Z',
    })
    const showModal = vi.spyOn(HTMLDialogElement.prototype, 'showModal')
    render(
      <QueryClientProvider client={qc}>
        <DesktopPoolScreenPane agentId='builder' agentName='Builder' open={true} />
      </QueryClientProvider>,
    )
    await screen.findByTestId('desktop-pool-viewer-image')
    fireEvent.click(screen.getByTestId('desktop-pool-viewer-expand'))
    const backdrop = screen.getByTestId('desktop-pool-lightbox-backdrop')
    expect(backdrop.tagName).toBe('DIALOG')
    expect(showModal).toHaveBeenCalled()
    expect((backdrop as HTMLDialogElement).open).toBe(true)
    expect(document.body.contains(backdrop)).toBe(true)
    // DaisyUI `.modal` (the Computer Control sheet) uses z-index 999.
    expect(backdrop.className).toContain('z-[2147483647]')
    // Native cancel (Escape) closes the lightbox.
    fireEvent(backdrop, new Event('cancel', { cancelable: true }))
    await waitFor(() => expect(screen.queryByTestId('desktop-pool-lightbox')).toBeNull())
  })
})
