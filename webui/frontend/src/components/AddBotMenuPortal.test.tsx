import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import AddBotMenu, { placeAddBotMenuPanel } from './AddBotMenu'

vi.mock('./AgentAvatar', () => ({ default: () => null }))

const agents = [{ id: 'codey', label: 'Codey' }]

function setup() {
  const onCreateBot = vi.fn()
  const onStartChat = vi.fn()
  const result = render(
    <aside data-testid="clipping-rail" className="os-agent-sidebar" style={{ overflow: 'hidden', transform: 'translateX(0)' }}>
      <AddBotMenu agents={agents} onCreateBot={onCreateBot} onCreateGroupChat={() => undefined} onStartChat={onStartChat} />
    </aside>,
  )
  fireEvent.click(screen.getByTestId('add-bot-menu-trigger'))
  return { ...result, onCreateBot, onStartChat }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Add agent menu outside a clipping rail', () => {
  it('owns its panel outside the clipping ancestor while the trigger stays inside', () => {
    setup()
    const rail = screen.getByTestId('clipping-rail')
    const panel = screen.getByTestId('os-add-bot-menu')
    expect(rail.contains(screen.getByTestId('add-bot-menu-trigger'))).toBe(true)
    expect(rail.contains(panel)).toBe(false)
    expect(panel.parentElement).toBe(document.body)
  })

  it('uses viewport coordinates rather than subtracting the trigger position', () => {
    const menu = document.createElement('div')
    const panel = document.createElement('div')
    document.body.append(menu, panel)
    vi.spyOn(menu, 'getBoundingClientRect').mockReturnValue(new DOMRect(1366.5, 40, 32, 32))
    vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 272, 396))
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1440)
    try {
      placeAddBotMenuPanel(menu, panel, 'end')
      expect(Number.parseFloat(panel.style.left)).toBe(1126.5)
      expect(Number.parseFloat(panel.style.top)).toBeGreaterThanOrEqual(72)
      expect(Number.parseFloat(panel.style.left) + Number.parseFloat(panel.style.width)).toBe(1398.5)
    } finally {
      menu.remove()
      panel.remove()
    }
  })

  it('keeps real pointer sequences inside the portal and dismisses only outside', () => {
    const { onCreateBot, onStartChat } = setup()
    const search = screen.getByTestId('os-add-bot-menu-search')
    fireEvent.pointerDown(search)
    expect(screen.getByTestId('os-add-bot-menu')).toBeInTheDocument()
    const create = screen.getByTestId('os-add-bot-menu-create-bot')
    fireEvent.pointerDown(create)
    fireEvent.click(create)
    expect(onCreateBot).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('os-add-bot-menu')).toBeNull()
    fireEvent.click(screen.getByTestId('add-bot-menu-trigger'))
    const agent = screen.getByTestId('os-add-bot-menu-agent-codey')
    fireEvent.pointerDown(agent)
    fireEvent.click(agent)
    expect(onStartChat).toHaveBeenCalledExactlyOnceWith('codey')
    fireEvent.click(screen.getByTestId('add-bot-menu-trigger'))
    fireEvent.pointerDown(document.body)
    expect(screen.queryByTestId('os-add-bot-menu')).toBeNull()
  })

  it('focuses and restores focus without scrolling the rail or page', async () => {
    const focus = vi.spyOn(HTMLElement.prototype, 'focus')
    setup()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('os-add-bot-menu-search')))
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
    focus.mockClear()
    fireEvent.keyDown(screen.getByTestId('os-add-bot-menu-search'), { key: 'Escape' })
    expect(document.activeElement).toBe(screen.getByTestId('add-bot-menu-trigger'))
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
  })

  it('follows resize and external scroll, then disconnects when unmounted', () => {
    let left = 16
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('os-add-bot-menu')
        ? new DOMRect(left, 40, 36, 36)
        : new DOMRect(0, 0, 272, 396)
    })
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1440)
    const observe = vi.fn()
    const disconnect = vi.fn()
    let resize: (() => void) | undefined
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resize = callback }
      observe = observe
      disconnect = disconnect
    })
    const { unmount } = setup()
    const panel = screen.getByTestId('os-add-bot-menu')
    expect(panel.style.left).toBe('16px')
    expect(observe).toHaveBeenCalledWith(screen.getByTestId('clipping-rail'))
    left = 80
    act(() => resize?.())
    expect(panel.style.left).toBe('80px')
    left = 120
    fireEvent.scroll(window)
    expect(panel.style.left).toBe('120px')
    left = 160
    fireEvent(window, new Event('resize'))
    expect(panel.style.left).toBe('160px')
    unmount()
    expect(disconnect).toHaveBeenCalledOnce()
    rect.mockClear()
    fireEvent.scroll(window)
    fireEvent(window, new Event('resize'))
    expect(rect).not.toHaveBeenCalled()
    expect(screen.queryByTestId('os-add-bot-menu')).toBeNull()
  })

  it('cancels deferred search focus if the menu is unmounted before its frame', () => {
    const request = vi.fn(() => 42)
    const cancel = vi.fn()
    vi.stubGlobal('requestAnimationFrame', request)
    vi.stubGlobal('cancelAnimationFrame', cancel)
    const { unmount } = setup()
    expect(request).toHaveBeenCalled()
    unmount()
    expect(cancel).toHaveBeenCalledWith(42)
    expect(screen.queryByTestId('os-add-bot-menu')).toBeNull()
  })

})
