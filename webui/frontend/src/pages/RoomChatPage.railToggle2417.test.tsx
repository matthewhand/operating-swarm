import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { AGENTS_SIDEBAR_ID, RailChromeProvider, type RailChromeValue } from '../components/RailChrome'
import { NARROW_RAIL_MAX_PX } from '../lib/narrowViewport'
import RoomChatPage from './RoomChatPage'
import { getRoom, getRoomTurns } from '../lib/rooms'

vi.mock('../components/AgentAvatar', () => ({ default: () => <span aria-hidden="true">Avatar</span> }))
vi.mock('../lib/rooms', () => ({
  ROOM_DETAIL_KEY: (id: string) => ['owned-room', id],
  ROOM_TURNS_KEY: (id: string) => ['room-turns', id],
  ROOMS_QUERY_KEY: ['owned-rooms'],
  getRoom: vi.fn(), getRoomTurns: vi.fn(), getRoomJob: vi.fn(),
  addRoomMember: vi.fn(), removeRoomMember: vi.fn(), renameRoom: vi.fn(), sendRoomTurn: vi.fn(),
}))

const id = '123e4567-e89b-42d3-a456-426614174000'
function Harness({ width, side = 'left' }: { width: number; side?: 'left' | 'right' }) {
  const [railOpen, setRailOpen] = useState(false)
  const narrow = width <= NARROW_RAIL_MAX_PX
  const chrome: RailChromeValue = {
    narrow, railOpen, railSide: side,
    openRail: () => setRailOpen(true),
    closeRail: () => setRailOpen(false),
  }
  return (
    <RailChromeProvider value={chrome}>
      <button type="button" onClick={() => setRailOpen(true)}>Open rail elsewhere</button>
      <aside id={AGENTS_SIDEBAR_ID} data-testid="agents-sidebar-fixture" aria-label="Agents" aria-hidden={narrow && !railOpen}>
        <span data-testid="rail-state">{railOpen ? 'open' : 'closed'}</span>
        <button type="button" data-testid="rail-drawer-close" aria-label="Close agents sidebar" onClick={chrome.closeRail}>Drawer close</button>
        {railOpen && <button type="button" onClick={chrome.closeRail}>Select another room</button>}
      </aside>
      <RoomChatPage />
    </RailChromeProvider>
  )
}
function mount(width: number, side: 'left' | 'right' = 'left') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/rooms/${id}`]}>
        <Routes><Route path="/rooms/:roomId" element={<Harness width={width} side={side} />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  vi.mocked(getRoom).mockReset()
  vi.mocked(getRoomTurns).mockReset()
  vi.mocked(getRoom).mockResolvedValue({
    id, title: 'Synthetic review', conversation_id: 'fictional-conversation', anchor_agent_id: 'builder',
    members: [{ id: 'm1', kind: 'agent', agent_id: 'builder', joined_at: '', left_at: null, is_active: true }],
  })
  vi.mocked(getRoomTurns).mockResolvedValue({ room_id: id, messages: [] })
})

function follows(earlier: Element, later: Element) {
  return Boolean(earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING)
}

describe('room header opens the existing shared rail on narrow screens', () => {
  it.each([390, 820, 1023])('renders the 44px labelled opener at %ipx', async (width) => {
    mount(width)
    const opener = await screen.findByRole('button', { name: 'Open agents sidebar' })
    const back = screen.getByRole('link', { name: 'Open the default chat' })
    expect(opener.tagName).toBe('BUTTON')
    expect(opener).toHaveAttribute('type', 'button')
    expect(opener).toHaveAttribute('aria-controls', AGENTS_SIDEBAR_ID)
    expect(opener).toHaveAttribute('data-rail-side', 'left')
    expect(follows(opener, back)).toBe(true)
    expect(screen.getByTestId('agents-sidebar-fixture')).toHaveAttribute('id', AGENTS_SIDEBAR_ID)
    expect(opener).toHaveAttribute('aria-expanded', 'false')
    expect(opener).toHaveClass('min-h-11', 'min-w-11')
    expect(screen.getByTestId('room-rail-icon-left')).toHaveClass('lucide-panel-left-open')
    opener.focus()
    expect(opener).toHaveFocus()
    fireEvent.click(opener)
    expect(screen.getByTestId('rail-state')).toHaveTextContent('open')
    expect(screen.getByTestId('rail-drawer-close')).toHaveFocus()
    expect(screen.getByTestId('room-rail-icon-left')).toHaveClass('lucide-panel-left-close')
    expect(screen.getByRole('button', { name: 'Close agents sidebar', expanded: true })).toBe(opener)
    fireEvent.click(screen.getByRole('button', { name: 'Select another room' }))
    expect(screen.getByRole('button', { name: 'Open agents sidebar' })).toHaveAttribute('aria-expanded', 'false')
    expect(opener).toHaveFocus()
  })

  it.each([1024, 1440])('does not add a duplicate desktop rail opener at %ipx', (width) => {
    mount(width)
    const page = screen.getByTestId('room-chat-page')
    expect(within(page).queryByRole('button', { name: /(?:Open|Close) agents sidebar/ })).not.toBeInTheDocument()
    expect(within(page).getByRole('link', { name: 'Open the default chat' })).toHaveAttribute('href', '/chat')
  })

  it('puts a right-docked opener on the trailing edge and a close glyph once open', async () => {
    mount(820, 'right')
    const opener = await screen.findByRole('button', { name: 'Open agents sidebar' })
    const back = screen.getByRole('link', { name: 'Open the default chat' })
    const settings = screen.getByRole('button', { name: 'Room settings' })
    expect(screen.getByTestId('room-rail-icon-right')).toHaveClass('lucide-panel-right-open')
    expect(screen.queryByTestId('room-rail-icon-left')).not.toBeInTheDocument()
    expect(opener).toHaveAttribute('data-rail-side', 'right')
    expect(follows(back, opener)).toBe(true)
    expect(follows(opener, settings)).toBe(true)
    fireEvent.click(opener)
    expect(screen.getByTestId('room-rail-icon-right')).toHaveClass('lucide-panel-right-close')
    expect(screen.getByTestId('rail-drawer-close')).toHaveFocus()
    fireEvent.click(screen.getByTestId('rail-drawer-close'))
    expect(screen.getByRole('button', { name: 'Open agents sidebar' })).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Room settings' })).toBeInTheDocument()
  })

  it('opens from Enter and Space on the focused button', async () => {
    const user = userEvent.setup()
    const view = mount(390)
    const opener = await screen.findByRole('button', { name: 'Open agents sidebar' })
    opener.focus()
    await user.keyboard('{Enter}')
    expect(screen.getByTestId('rail-state')).toHaveTextContent('open')
    expect(screen.getByTestId('rail-drawer-close')).toHaveFocus()
    view.unmount()

    mount(820)
    const second = await screen.findByRole('button', { name: 'Open agents sidebar' })
    second.focus()
    await user.keyboard(' ')
    expect(screen.getByTestId('rail-state')).toHaveTextContent('open')
    expect(screen.getByTestId('rail-drawer-close')).toHaveFocus()
  })

  it('does not steal focus when some other control opens the rail', async () => {
    mount(390)
    const message = await screen.findByRole('textbox', { name: 'Message to selected room agent' })
    message.focus()
    fireEvent.click(screen.getByRole('button', { name: 'Open rail elsewhere' }))
    expect(screen.getByTestId('rail-state')).toHaveTextContent('open')
    expect(message).toHaveFocus()
    expect(screen.getByTestId('rail-drawer-close')).not.toHaveFocus()
  })

  it('keeps room settings independent from rail navigation', async () => {
    mount(390)
    fireEvent.click(await screen.findByRole('button', { name: 'Room settings' }))
    expect(screen.getByRole('complementary', { name: 'Room settings' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Open agents sidebar' }))
    expect(screen.getByTestId('rail-state')).toHaveTextContent('open')
    expect(screen.getByRole('complementary', { name: 'Room settings' })).toBeInTheDocument()
  })
})
