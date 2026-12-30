import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { OPEN_CREATE_ROOM_EVENT, RoomRail } from './RoomRail'
import { createRoom, listRooms } from '../lib/rooms'

vi.mock('../lib/rooms', () => ({
  ROOMS_QUERY_KEY: ['owned-rooms'],
  createRoom: vi.fn(),
  listRooms: vi.fn(),
}))
vi.mock('./AgentAvatar', () => ({ default: ({ agentId }: { agentId: string }) => <span data-testid={`original-avatar-${agentId}`} /> }))

const ID = '123e4567-e89b-42d3-a456-426614174000'
const room = { id: ID, title: 'Review queue', anchor_agent_id: 'builder', conversation_id: 'room-example', members: [
  { id: 'm1', kind: 'operator', agent_id: null, is_active: true },
  { id: 'm2', kind: 'agent', agent_id: 'builder', is_active: true },
  { id: 'm3', kind: 'agent', agent_id: 'reviewer', is_active: true },
] }
const agents = [{ id: 'builder', name: 'Original Builder', avatar_path: '/avatars/builder.png' }, { id: 'reviewer', name: 'Reviewer' }]
function mount(path = '/chat') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })
  const view = render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><Routes>
    <Route path="*" element={<><RoomRail agents={agents} /><span data-testid="route-status">Other page</span></>} />
    <Route path="/rooms/:roomId" element={<><RoomRail agents={agents} /><span data-testid="route-status">Room page</span></>} />
  </Routes></MemoryRouter></QueryClientProvider>)
  return { ...view, client }
}

describe('agent-first room rail', () => {
  beforeEach(() => { vi.mocked(listRooms).mockReset(); vi.mocked(createRoom).mockReset(); vi.mocked(listRooms).mockResolvedValue({ rooms: [room] } as never) })
  afterEach(() => vi.restoreAllMocks())

  it('reuses the original agent face and adds the room sticker without hiding agents', async () => {
    mount()
    const region = await screen.findByRole('region', { name: 'Agent rooms' })
    const row = within(region).getByRole('link', { name: 'Room: Review queue' })
    expect(row).toHaveAttribute('href', `/rooms/${ID}`)
    expect(within(row).getByTestId('original-avatar-builder')).toBeInTheDocument()
    expect(within(row).getByText('#')).toBeInTheDocument()
    expect(within(row).getByText('Review queue')).toBeInTheDocument()
    expect(row).toHaveTextContent('Review queue')
  })

  it('supports two rooms anchored to one agent as separate destinations', async () => {
    vi.mocked(listRooms).mockResolvedValue({ rooms: [room, { ...room, id: '123e4567-e89b-42d3-a456-426614174001', title: 'Second task' }] } as never)
    mount()
    expect(await screen.findByRole('link', { name: 'Room: Review queue' })).toHaveAttribute('href', `/rooms/${ID}`)
    expect(screen.getByRole('link', { name: 'Room: Second task' })).toHaveAttribute('href', '/rooms/123e4567-e89b-42d3-a456-426614174001')
  })

  it('offers 44px create target and navigates to the created room', async () => {
    vi.mocked(createRoom).mockResolvedValue({ ...room, title: 'Feature work' } as never)
    mount()
    const plus = await screen.findByRole('button', { name: 'Create room' })
    expect(plus.className).toContain('min-h-11')
    fireEvent.click(plus)
    fireEvent.change(screen.getByLabelText('Starting agent'), { target: { value: 'builder' } })
    fireEvent.change(screen.getByLabelText('Room title'), { target: { value: 'Feature work' } })
    fireEvent.click(within(screen.getByRole('form', { name: 'Create agent room' })).getByRole('button', { name: 'Create room' }))
    await waitFor(() => expect(createRoom).toHaveBeenCalledWith('builder', 'Feature work'))
    expect(await screen.findByText('Room page')).toBeInTheDocument()
  })

  it('hides owner-only controls if the session does not own rooms', async () => {
    vi.mocked(listRooms).mockRejectedValue(new Error('403 Forbidden'))
    mount()
    await waitFor(() => expect(listRooms).toHaveBeenCalled())
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Agent rooms' })).not.toBeInTheDocument())
  })

  it('collapses an empty room list instead of reserving a no-rooms row', async () => {
    vi.mocked(listRooms).mockResolvedValue({ rooms: [] } as never)
    const { client } = mount()
    await waitFor(() => expect(client.getQueryState(['owned-rooms'])?.status).toBe('success'))
    expect(screen.queryByRole('region', { name: 'Agent rooms' })).not.toBeInTheDocument()
    expect(screen.queryByText('No rooms yet')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create room' })).not.toBeInTheDocument()
  })

  it('opens the create form from the room event and cancel collapses it again', async () => {
    vi.mocked(listRooms).mockResolvedValue({ rooms: [] } as never)
    const { client } = mount()
    await waitFor(() => expect(client.getQueryState(['owned-rooms'])?.status).toBe('success'))
    expect(screen.queryByRole('region', { name: 'Agent rooms' })).not.toBeInTheDocument()
    fireEvent(window, new Event(OPEN_CREATE_ROOM_EVENT))
    const form = await screen.findByRole('form', { name: 'Create agent room' })
    expect(within(form).getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Agent rooms' })).not.toBeInTheDocument())
  })

  it('creates the first room from the event-opened form', async () => {
    vi.mocked(listRooms).mockResolvedValue({ rooms: [] } as never)
    vi.mocked(createRoom).mockResolvedValue({ ...room, title: 'First room' } as never)
    const { client } = mount()
    await waitFor(() => expect(client.getQueryState(['owned-rooms'])?.status).toBe('success'))
    fireEvent(window, new Event(OPEN_CREATE_ROOM_EVENT))
    fireEvent.change(await screen.findByLabelText('Starting agent'), { target: { value: 'builder' } })
    fireEvent.change(screen.getByLabelText('Room title'), { target: { value: 'First room' } })
    fireEvent.click(within(screen.getByRole('form', { name: 'Create agent room' })).getByRole('button', { name: 'Create room' }))
    await waitFor(() => expect(createRoom).toHaveBeenCalledWith('builder', 'First room'))
    expect(await screen.findByText('Room page')).toBeInTheDocument()
  })

  it('does not open the form when a refused list succeeds after the open event', async () => {
    let allowed = false
    vi.mocked(listRooms).mockImplementation(async () => {
      if (!allowed) throw new Error('403 Forbidden')
      return { rooms: [] } as never
    })
    const { client } = mount()
    await waitFor(() => expect(client.getQueryState(['owned-rooms'])?.status).toBe('error'))
    fireEvent(window, new Event(OPEN_CREATE_ROOM_EVENT))
    expect(screen.queryByRole('form', { name: 'Create agent room' })).not.toBeInTheDocument()
    allowed = true
    await client.refetchQueries({ queryKey: ['owned-rooms'] })
    await waitFor(() => expect(client.getQueryState(['owned-rooms'])?.status).toBe('success'))
    expect(screen.queryByRole('form', { name: 'Create agent room' })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Agent rooms' })).not.toBeInTheDocument()
  })

  it('shows API errors without falsely claiming creation succeeded', async () => {
    vi.mocked(createRoom).mockRejectedValue(new Error('No permission for this room'))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Create room' }))
    fireEvent.change(screen.getByLabelText('Starting agent'), { target: { value: 'builder' } })
    fireEvent.click(within(screen.getByRole('form', { name: 'Create agent room' })).getByRole('button', { name: 'Create room' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('No permission')
    expect(screen.getByTestId('route-status')).toHaveTextContent('Other page')
  })
})
