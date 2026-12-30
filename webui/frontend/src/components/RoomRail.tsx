/** Agent-first channel entries, not a parallel channel directory. */
import { useEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Hash, Plus } from 'lucide-react'
import AgentAvatar from './AgentAvatar'
import { seatAvatarSrc, SEAT_AVATAR_GL, SEAT_AVATAR_SIZE } from '../lib/seatAvatar'
import { createRoom, listRooms, ROOMS_QUERY_KEY } from '../lib/rooms'

export const OPEN_CREATE_ROOM_EVENT = 'open-create-room'

export interface RoomRailAgent {
  id: string
  name: string
  avatarSrc?: string | null
  avatar_path?: string | null
  avatar?: string | null
  src?: string | null
}

export function RoomRail({ agents, compact = false, onPick }: {
  agents: RoomRailAgent[]
  compact?: boolean
  onPick?: () => void
}) {
  const query = useQuery({ queryKey: ROOMS_QUERY_KEY, queryFn: listRooms, staleTime: 30_000, retry: false })
  const client = useQueryClient()
  const navigate = useNavigate()
  const location = useLocation()
  const [adding, setAdding] = useState(false)
  const [anchorId, setAnchorId] = useState('')
  const [title, setTitle] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const rooms = query.data?.rooms ?? []
  // A refused list is not an empty list. Ignore the open event so a later
  // successful read does not pop the form on its own.
  const createBlocked = query.isError && !query.data
  const createBlockedRef = useRef(createBlocked)
  createBlockedRef.current = createBlocked

  useEffect(() => {
    const handleOpen = () => {
      if (createBlockedRef.current) return
      setAdding(true)
    }
    window.addEventListener(OPEN_CREATE_ROOM_EVENT, handleOpen)
    return () => window.removeEventListener(OPEN_CREATE_ROOM_EVENT, handleOpen)
  }, [])

  // Shared preview login and bearer-principal callers have no room authority.
  // Do not suggest that they can create a room or expose owned data.
  if (query.isError && !query.data) return null
  if (query.isPending) return null
  if (rooms.length === 0 && !adding) return null

  async function handleCreate(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!anchorId || saving) return
    setSaving(true)
    setError('')
    try {
      const room = await createRoom(anchorId, title.trim())
      await client.invalidateQueries({ queryKey: ROOMS_QUERY_KEY })
      setTitle('')
      setAnchorId('')
      setAdding(false)
      navigate(`/rooms/${encodeURIComponent(room.id)}`)
      onPick?.()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not create room.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <section aria-label="Agent rooms" data-testid="agent-room-rail" className="px-2 py-2">
      <div className="flex min-h-11 items-center justify-between gap-1 px-2">
        {!compact ? <span className="truncate text-xs font-semibold uppercase tracking-wide text-base-content/65">Agent rooms</span> : <Hash aria-hidden="true" className="h-4 w-4" />}
        <button type="button" className="btn btn-ghost min-h-11 min-w-11 p-2" aria-label="Create room" aria-expanded={adding} onClick={() => setAdding((v) => !v)}><Plus aria-hidden="true" className="h-4 w-4" /></button>
      </div>
      {adding && (
        <form className="space-y-2 rounded-lg bg-base-200 p-2" onSubmit={(event) => void handleCreate(event)} aria-label="Create agent room">
          <label className="block text-xs font-medium" htmlFor="room-rail-anchor">Starting agent</label>
          <select id="room-rail-anchor" className="select select-bordered min-h-11 w-full text-sm" value={anchorId} onChange={(event) => setAnchorId(event.target.value)} required>
            <option value="">Choose agent</option>
            {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name || agent.id}</option>)}
          </select>
          <label className="block text-xs font-medium" htmlFor="room-rail-title">Room title</label>
          <input id="room-rail-title" className="input input-bordered min-h-11 w-full text-sm" maxLength={255} value={title} onChange={(event) => setTitle(event.target.value)} placeholder="Optional room title" />
          {error ? <p role="alert" className="text-xs text-error">{error}</p> : null}
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => setAdding(false)} className="btn btn-ghost btn-sm min-h-11 flex-1">Cancel</button>
            <button type="submit" disabled={saving || !anchorId} className="btn btn-primary btn-sm min-h-11 flex-1">{saving ? 'Creating…' : 'Create room'}</button>
          </div>
        </form>
      )}
      <ul className="space-y-1">
        {rooms.map((room) => {
          const agent = agents.find((row) => row.id === room.anchor_agent_id)
          const active = location.pathname === `/rooms/${room.id}`
          const label = room.title.trim() || agent?.name || room.anchor_agent_id
          return <li key={room.id}>
            <Link to={`/rooms/${encodeURIComponent(room.id)}`} onClick={onPick} title={`Room: ${label}`} aria-current={active ? 'page' : undefined} aria-label={`Room: ${label}`} className={`flex min-h-11 items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-base-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary ${active ? 'bg-primary/10 font-semibold' : ''}`}>
              <span className="relative inline-flex shrink-0" aria-hidden="true">
                <AgentAvatar agentId={room.anchor_agent_id} src={seatAvatarSrc(agent)} size={SEAT_AVATAR_SIZE} gl={SEAT_AVATAR_GL} />
                <span className="absolute -bottom-1 -right-1 grid h-[18px] min-w-[18px] place-content-center rounded-md border border-base-100 bg-primary px-0.5 text-xs font-bold text-primary-content">#</span>
              </span>
              {!compact && <span className="min-w-0 flex-1 truncate text-sm">{label}</span>}
              {!compact && <span className="sr-only">Room with {room.members.filter((m) => m.kind === 'agent' && m.is_active).length} agents</span>}
            </Link>
          </li>
        })}
      </ul>
    </section>
  )
}
