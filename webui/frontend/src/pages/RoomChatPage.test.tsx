import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import RoomChatPage from './RoomChatPage'
import { addRoomMember, getRoom, getRoomJob, getRoomJobs, getRoomMemberCandidates, getRoomTurns, removeRoomMember, renameRoom, sendRoomTurn } from '../lib/rooms'
import { __resetAgentDraftsForTests, getAgentDraft, setAgentDraft } from '../features/chat/usePerAgentDraft'

vi.mock('../components/AgentAvatar', () => ({ default: ({ agentId }: { agentId: string }) => <span>{agentId}</span> }))
vi.mock('../lib/rooms', () => ({
  ROOM_DETAIL_KEY: (id: string) => ['owned-room', id],
  ROOM_TURNS_KEY: (id: string) => ['room-turns', id],
  ROOMS_QUERY_KEY: ['owned-rooms'],
  getRoom: vi.fn(), getRoomTurns: vi.fn(), getRoomJob: vi.fn(), getRoomJobs: vi.fn(), getRoomMemberCandidates: vi.fn(),
  addRoomMember: vi.fn(), removeRoomMember: vi.fn(), renameRoom: vi.fn(), sendRoomTurn: vi.fn(),
}))
beforeEach(() => {
  window.sessionStorage.clear()
  vi.mocked(getRoomJobs).mockResolvedValue({ jobs: [] })
  vi.mocked(getRoomMemberCandidates).mockResolvedValue({ agents: [{ id: 'researcher', name: 'Research Bot' }] })
})

const ID = '123e4567-e89b-42d3-a456-426614174000'
const members = [
  { id: 'm1', kind: 'operator', agent_id: null, is_active: true, joined_at: '', left_at: null },
  { id: 'm2', kind: 'agent', agent_id: 'builder', is_active: true, joined_at: '', left_at: null },
  { id: 'm3', kind: 'agent', agent_id: 'reviewer', is_active: true, joined_at: '', left_at: null },
]
const room = { id: ID, receipt_owner: 'fixture-owner', title: 'Feature review', anchor_agent_id: 'builder', conversation_id: 'canonical', members }
function mount(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[`/rooms/${ID}`]}>
    <Routes><Route path="/rooms/:roomId" element={<RoomChatPage />} /></Routes>
  </MemoryRouter></QueryClientProvider>)
}

describe('real room conversation surface', () => {
  beforeEach(() => {
    __resetAgentDraftsForTests()
    for (const fn of [getRoom, getRoomTurns, getRoomJob, addRoomMember, removeRoomMember, renameRoom, sendRoomTurn]) vi.mocked(fn).mockReset()
    vi.mocked(getRoom).mockResolvedValue(room as never)
    vi.mocked(getRoomTurns).mockResolvedValue({ room_id: ID, messages: [
      { id: 1, role: 'user', content: 'First question', speaker_agent_id: null, target_agent_id: 'builder', timestamp: '', produced_by: null },
      { id: 2, role: 'assistant', content: 'Second answer', speaker_agent_id: 'reviewer', target_agent_id: null, timestamp: '', produced_by: null },
    ] } as never)
    vi.mocked(getRoomJob).mockResolvedValue({ id: 'job-1', status: 'running' } as never)
  })

  it('renders the canonical transcript and separately attributed member replies', async () => {
    mount()
    expect(await screen.findByText('First question')).toBeInTheDocument()
    expect(screen.getByText('Second answer')).toBeInTheDocument()
    expect(screen.getByText('You → builder')).toBeInTheDocument()
    expect(screen.getAllByText('reviewer').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByLabelText('Send to room member')).toHaveValue('builder')
  })

  it('allows rename and displays the actual room member roster', async () => {
    vi.mocked(renameRoom).mockResolvedValue({ ...room, title: 'Renamed review' } as never)
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Room settings' }))
    expect(await screen.findByText('builder · Anchor')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove builder' })).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Room title'), { target: { value: 'Renamed review' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save room title' }))
    await waitFor(() => expect(renameRoom).toHaveBeenCalledWith(ID, 'Renamed review'))
  })

  it('removes a non-anchor member and preserves server-side refusal', async () => {
    vi.mocked(removeRoomMember).mockRejectedValue(new Error('Active work prevents removal'))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Room settings' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove reviewer' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Active work prevents removal')
    expect(removeRoomMember).toHaveBeenCalledWith(ID, 'm3')
  })

  it('picks an eligible bot by name before explicitly adding it', async () => {
    vi.mocked(addRoomMember).mockResolvedValue({ id: 'm4', kind: 'agent', agent_id: 'researcher' } as never)
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Room settings' }))
    const choose = await screen.findByRole('button', { name: 'Choose an agent' })
    await waitFor(() => expect(choose).toBeEnabled())
    fireEvent.click(choose)
    fireEvent.change(await screen.findByTestId('room-member-search'), { target: { value: 'Research' } })
    fireEvent.click(await screen.findByTestId('room-member-option-researcher'))
    expect(addRoomMember).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Add agent' }))
    await waitFor(() => expect(addRoomMember).toHaveBeenCalledWith(ID, 'researcher'))
  })

  it('sends to the selected active member on an explicit room-only endpoint', async () => {
    vi.mocked(sendRoomTurn).mockImplementation(async (_, agent_id, _input, request_id) => (
      { id: 'job-1', status: 'queued', conversation_id: room.conversation_id, agent_id, request_id }
    ))
    mount()
    await screen.findByText('First question')
    fireEvent.change(screen.getByLabelText('Send to room member'), { target: { value: 'reviewer' } })
    fireEvent.change(screen.getByLabelText('Message to selected room agent'), { target: { value: 'Please verify' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send room message' }))
    await waitFor(() => expect(sendRoomTurn).toHaveBeenCalledWith(ID, 'reviewer', 'Please verify', expect.any(String), room.receipt_owner))
    expect(screen.getByLabelText('Message to selected room agent')).toHaveValue('')
  })

  it('keeps a separate draft for each room member', async () => {
    mount()
    await screen.findByText('First question')
    const box = screen.getByLabelText('Message to selected room agent')
    fireEvent.change(box, { target: { value: 'for builder' } })
    fireEvent.change(screen.getByLabelText('Send to room member'), { target: { value: 'reviewer' } })
    expect(box).toHaveValue('')
    fireEvent.change(box, { target: { value: 'for reviewer' } })
    fireEvent.change(screen.getByLabelText('Send to room member'), { target: { value: 'builder' } })
    expect(box).toHaveValue('for builder')
  })

  it('does not show a single-agent chat draft in the room box', async () => {
    setAgentDraft('builder', 'chat-only draft')
    mount()
    await screen.findByText('First question')
    expect(screen.getByLabelText('Message to selected room agent')).toHaveValue('')
    expect(getAgentDraft('builder')).toBe('chat-only draft')
  })

  it('keeps the room draft when the send is refused', async () => {
    vi.mocked(sendRoomTurn).mockRejectedValue(new Error('rejected'))
    mount()
    await screen.findByText('First question')
    fireEvent.change(screen.getByLabelText('Message to selected room agent'), { target: { value: 'keep me' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send room message' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('rejected')
    expect(screen.getByLabelText('Message to selected room agent')).toHaveValue('keep me')
  })

  it('uses the same request id when an unconfirmed send is retried', async () => {
    vi.mocked(sendRoomTurn).mockRejectedValueOnce(new Error('Lost acknowledgement'))
      .mockImplementation(async (_, agent_id, _input, request_id) => (
        { id: 'job-1', status: 'queued', conversation_id: room.conversation_id, agent_id, request_id }
      ))
    mount()
    await screen.findByText('First question')
    const draft = screen.getByLabelText('Message to selected room agent')
    fireEvent.change(draft, { target: { value: 'One durable submission' } })
    const send = screen.getByRole('button', { name: 'Send room message' })
    fireEvent.click(send)
    expect(await screen.findByRole('alert')).toHaveTextContent('Lost acknowledgement')
    expect(draft).toHaveValue('One durable submission')
    expect(send).toBeDisabled()
    const target = screen.getByLabelText('Send to room member')
    fireEvent.change(target, { target: { value: 'reviewer' } })
    fireEvent.change(draft, { target: { value: 'A different member draft' } })
    expect(send).toBeDisabled()
    fireEvent.change(target, { target: { value: 'builder' } })
    fireEvent.change(draft, { target: { value: 'Edited' } })
    fireEvent.change(draft, { target: { value: 'One durable submission' } })
    fireEvent.change(target, { target: { value: 'reviewer' } })
    fireEvent.click(screen.getByRole('button', { name: 'Retry original send' }))
    await waitFor(() => expect(sendRoomTurn).toHaveBeenCalledTimes(2))
    const calls = vi.mocked(sendRoomTurn).mock.calls
    expect(calls[0]).toEqual(calls[1])
    expect(draft).toHaveValue('A different member draft')
    expect(getAgentDraft('builder', `room:${ID}`)).toBe('One durable submission')
  })

  it('reconciles a receipt that arrives while the original request is timing out', async () => {
    let failRequest!: (error: Error) => void
    vi.mocked(sendRoomTurn).mockReturnValueOnce(new Promise((_, reject) => { failRequest = reject }))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    mount(client)
    await screen.findByText('First question')
    await waitFor(() => expect(getRoomJobs).toHaveBeenCalledWith('canonical', undefined, room.receipt_owner))
    const draft = screen.getByLabelText('Message to selected room agent')
    fireEvent.change(draft, { target: { value: 'One original request' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send room message' }))
    await waitFor(() => expect(sendRoomTurn).toHaveBeenCalledTimes(1))
    const requestId = vi.mocked(sendRoomTurn).mock.calls[0][3]
    await act(async () => client.setQueryData(['room-receipts', room.receipt_owner, ID, 'canonical'], {
      jobs: [{ id: 'job-1', status: 'running', conversation_id: 'canonical', agent_id: 'builder', request_id: requestId }],
    }))
    expect(draft).toHaveValue('One original request')
    await act(async () => failRequest(new DOMException('Request timed out', 'TimeoutError')))
    await waitFor(() => expect(draft).toHaveValue(''))
    expect(screen.queryByRole('button', { name: 'Retry original send' })).not.toBeInTheDocument()
    expect(sendRoomTurn).toHaveBeenCalledTimes(1)
  })

  it('sends on Enter and leaves an IME confirmation alone', async () => {
    vi.mocked(sendRoomTurn).mockImplementation(async (_, agent_id, _input, request_id) => (
      { id: 'job-1', status: 'queued', conversation_id: room.conversation_id, agent_id, request_id }
    ))
    mount()
    const box = await screen.findByLabelText('Message to selected room agent')
    fireEvent.change(box, { target: { value: 'にほん' } })
    fireEvent.compositionStart(box)
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(sendRoomTurn).not.toHaveBeenCalled()
    expect(box).toHaveValue('にほん')
    fireEvent.compositionEnd(box)
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 })
    expect(sendRoomTurn).not.toHaveBeenCalled()
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })
    expect(sendRoomTurn).not.toHaveBeenCalled()
    fireEvent.change(box, { target: { value: 'ship it' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(sendRoomTurn).toHaveBeenCalledWith(ID, 'builder', 'ship it', expect.any(String), room.receipt_owner))
  })

  it('fails closed if the signed-in user cannot access a room', async () => {
    vi.mocked(getRoom).mockRejectedValue(new Error('Not found'))
    mount()
    expect(await screen.findByRole('alert')).toHaveTextContent('cannot access')
    expect(screen.queryByLabelText('Message to selected room agent')).not.toBeInTheDocument()
  })
})


describe('room job polling safety', () => {
  it('does not clear a pending job or submit a duplicate after a poll failure', async () => {
    vi.mocked(getRoom).mockResolvedValue(room as never)
    vi.mocked(getRoomTurns).mockResolvedValue({ room_id: ID, messages: [] } as never)
    vi.mocked(sendRoomTurn).mockImplementation(async (_, agent_id, _input, request_id) => (
      { id: 'job-1', status: 'queued', conversation_id: room.conversation_id, agent_id, request_id }
    ))
    vi.mocked(getRoomJob).mockRejectedValue(new Error('Backend temporarily unavailable'))
    mount()
    await screen.findByText('Feature review')
    fireEvent.change(screen.getByLabelText('Message to selected room agent'), { target: { value: 'Attempt once' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send room message' }))
    expect(await screen.findByRole('button', { name: 'Retry job status' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send room message' })).toBeDisabled()
    expect(sendRoomTurn).toHaveBeenCalledTimes(1)
  })
})


describe('room UI boundaries', () => {
  beforeEach(() => {
    for (const fn of [getRoom, getRoomTurns, getRoomJob, addRoomMember, removeRoomMember, renameRoom, sendRoomTurn]) vi.mocked(fn).mockReset()
  })
  it('shows an explicit limit notice when only the latest 100 messages load', async () => {
    vi.mocked(getRoom).mockResolvedValue(room as never)
    vi.mocked(getRoomTurns).mockResolvedValue({ room_id: ID, messages: Array.from({ length: 100 }, (_, idx) => ({
      id: idx + 1, role: 'user', content: `Line ${idx + 1}`, speaker_agent_id: null, target_agent_id: 'builder', timestamp: '', produced_by: null,
    })) } as never)
    mount()
    expect(await screen.findByText(/Showing the latest 100 messages/)).toBeInTheDocument()
  })
  it('does not let trailing whitespace trigger an unchanged-title write', async () => {
    vi.mocked(getRoom).mockResolvedValue(room as never)
    vi.mocked(getRoomTurns).mockResolvedValue({ room_id: ID, messages: [] } as never)
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Room settings' }))
    fireEvent.change(screen.getByLabelText('Room title'), { target: { value: 'Feature review  ' } })
    expect(screen.getByRole('button', { name: 'Save room title' })).toBeDisabled()
  })
  it('does not poll indefinitely on an unknown job state or permit duplicate sends', async () => {
    vi.mocked(getRoom).mockResolvedValue(room as never)
    vi.mocked(getRoomTurns).mockResolvedValue({ room_id: ID, messages: [] } as never)
    vi.mocked(sendRoomTurn).mockImplementation(async (_, agent_id, _input, request_id) => (
      { id: 'job-1', status: 'queued', conversation_id: room.conversation_id, agent_id, request_id }
    ))
    vi.mocked(getRoomJob).mockResolvedValue({ id: 'job-1', status: 'waiting-for-external' } as never)
    mount()
    await screen.findByText('Feature review')
    fireEvent.change(screen.getByLabelText('Message to selected room agent'), { target: { value: 'Do once' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send room message' }))
    expect(await screen.findByText(/Unrecognized job status/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry job status' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send room message' })).toBeDisabled()
    expect(sendRoomTurn).toHaveBeenCalledTimes(1)
  })
})
