import { useEffect, useRef, useState } from 'react'
import { operateRemote } from '../../lib/api/remotes'

interface Props {
  remote: string
  loading: boolean
  unavailable: boolean
  empty: boolean
  canCreate: boolean
  onCreated: (remote: string, session: string) => void
}

export function HermesBrowse({ remote, loading, unavailable, empty, canCreate, onCreated }: Props) {
  const active = useRef<AbortController | null>(null)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => () => active.current?.abort(), [])

  async function create() {
    if (active.current || !canCreate) return
    const controller = new AbortController()
    active.current = controller
    setCreating(true)
    setError('')
    try {
      const result = await operateRemote(remote, { op: 'create-session' }, { signal: controller.signal })
      if (controller.signal.aborted) return
      const data = result.data as { session_id?: unknown } | undefined
      if (result.ok && typeof data?.session_id === 'string' && data.session_id) {
        onCreated(remote, data.session_id)
      } else {
        setError(result.detail || 'Hermes did not confirm creation. Check History before trying again.')
      }
    } catch {
      if (!controller.signal.aborted) setError('Hermes did not confirm creation. Check History before trying again.')
    } finally {
      if (!controller.signal.aborted) {
        active.current = null
        setCreating(false)
      }
    }
  }

  return <div className="p-4 text-sm">
    <p role="status">{loading ? 'Loading Hermes conversations…' : unavailable ? 'Hermes history is unavailable. Check this connection in Settings.' : empty ? 'No Hermes conversations yet.' : 'Choose a conversation from History.'}</p>
    <button type="button" className="btn btn-sm mt-2" disabled={creating || !canCreate} onClick={() => void create()}>
      {creating ? 'Creating conversation…' : 'New conversation'}
    </button>
    {error && <p role="alert">{error}</p>}
  </div>
}
