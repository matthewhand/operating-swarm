import { useState, type FormEvent } from 'react'
import { createRemote, type RemoteConnection } from '../../lib/api'
import { Server } from 'lucide-react'

interface OpenRigSetupProps {
  canConfigure: boolean
  onCreated: (remote: RemoteConnection) => void
  onCancel: () => void
}

export function OpenRigSetup({ canConfigure, onCreated, onCancel }: OpenRigSetupProps) {
  const [id, setId] = useState('openrig')
  const [endpoint, setEndpoint] = useState('')
  const [rig, setRig] = useState('')
  const [sender, setSender] = useState('')
  const [nativeInbox, setNativeInbox] = useState(false)
  const [person, setPerson] = useState('')
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  const validId = /^openrig(?:-[a-z0-9]+)*$/.test(id.trim()) && id.trim().length <= 48
  const credential = validId ? 'OSWARM_' + id.trim().toUpperCase().replaceAll('-', '_') + '_TOKEN' : 'Use a valid connection ID'
  const canSave = canConfigure && validId && endpoint.trim() && rig.trim() &&
    sender.trim().endsWith('@' + rig.trim()) && !working

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!canSave) return
    setWorking(true); setError('')
    try {
      const remote = await createRemote({ kind: 'openrig', id: id.trim(), base_url: endpoint.trim(),
        openrig_rig: rig.trim(), openrig_sender: sender.trim(),
        openrig_native_inbox: nativeInbox, openrig_person: person.trim() })
      onCreated(remote)
    } catch (err) { setError(err instanceof Error ? err.message : 'OpenRig setup could not be confirmed.') }
    finally { setWorking(false) }
  }

  return <form className="space-y-3 rounded-box border border-base-300 p-3" onSubmit={submit} aria-label="OpenRig connection setup">
    <h3 className="flex items-center gap-2 font-semibold"><Server size={18} aria-hidden /> OpenRig connection</h3>
    <p className="text-sm text-base-content/70">Connect to an existing OpenRig runtime using a dedicated native queue grant. Never paste the grant token in the browser.</p>
    {!canConfigure ? <p role="status" className="text-sm">Ask your Swarm administrator to provision and register a scoped OpenRig grant.</p> : <>
      <label className="form-control gap-1"><span>Connection ID</span>
        <input aria-label="OpenRig connection ID" className="input input-bordered w-full" value={id} onChange={e => setId(e.target.value)} autoComplete="off" />
      </label>
      {!validId && <p role="status" className="text-sm">Use openrig or openrig-name, lowercase, no more than 48 characters.</p>}
      <label className="form-control gap-1"><span>MCP endpoint</span>
        <input aria-label="OpenRig MCP endpoint" className="input input-bordered w-full" value={endpoint} onChange={e => setEndpoint(e.target.value)}
          placeholder="https://openrig.example/mcp" autoComplete="off" />
      </label>
      <label className="form-control gap-1"><span>Exact rig name</span>
        <input aria-label="OpenRig rig name" className="input input-bordered w-full" value={rig} onChange={e => setRig(e.target.value)} autoComplete="off" />
      </label>
      <label className="form-control gap-1"><span>Native sender seat (from grant)</span>
        <input aria-label="OpenRig native sender seat" className="input input-bordered w-full" value={sender} onChange={e => setSender(e.target.value)}
          placeholder="pod-bridge@rig-name" autoComplete="off" />
      </label>
      <label className="flex items-center gap-2"><input type="checkbox" className="checkbox checkbox-sm"
        checked={nativeInbox} onChange={e=>setNativeInbox(e.target.checked)} /> Native scoped queue history</label>
      <label className="form-control gap-1"><span>Registered native person ID (optional)</span>
        <input aria-label="OpenRig native person ID" className="input input-bordered w-full" value={person}
          onChange={e=>setPerson(e.target.value)} placeholder="your-native-person-id" autoComplete="off" />
      </label>
      <p className="text-sm text-base-content/70">Only enter a person ID deliberately bound to your account by the native grant administrator. Questions and exact human answers require the native person grant.</p>
      <p className="rounded-box bg-base-200 p-2 text-sm break-all">
        Server credential: <code>{credential}</code>
      </p>
      <p className="text-sm text-base-content/70">Provision only team:list and queue:create,show{nativeInbox ? ',list' : ''}{person.trim() ? ', plus question:read,answer for the registered person' : ''}. Swarm verifies the exact rig, scoped tools and configured person before saving, and confirms the sender on request readback. HTTPS or numeric loopback HTTP only.</p>
      {error && <p role="alert" className="text-error text-sm">{error}</p>}
      <button type="submit" className="btn btn-primary" disabled={!canSave}>{working ? 'Checking native grant…' : 'Verify and add OpenRig'}</button>
    </>}
    <button type="button" className="btn btn-ghost" disabled={working} onClick={onCancel}>Cancel</button>
  </form>
}

export function OpenRigConnectionDetails({ remote }: { remote: RemoteConnection }) {
  return <section className="space-y-3 rounded-box border border-base-300 p-3" aria-label="OpenRig connection details">
    <h3 className="font-semibold">Native queue connection</h3>
    <p className="text-sm text-base-content/70">This connection is bound to its native rig and scoped server grant. It uses the native queue, not chat. Grant changes are managed on the server to preserve request identity.</p>
    <a className="btn btn-primary" href={'/chat?remote=' + encodeURIComponent(remote.id)}>Open queue</a>
  </section>
}
