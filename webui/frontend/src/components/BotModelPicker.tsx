import { useRef, useState } from 'react'
import { operateRemote } from '../lib/api'

type Catalog = { models: string[]; current: string; view: string; editable: boolean }

/** OpenMausBot stores one model per bot. Applying it is a separate, explicit action. */
export default function BotModelPicker({ remoteId, botId, disabled, onApplying }: {
  remoteId: string; botId: string; disabled: boolean; onApplying?: (busy: boolean) => void
}) {
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  const [choice, setChoice] = useState('')
  const [notice, setNotice] = useState('')
  const [loading, setLoading] = useState(false)
  const busy = useRef(false)

  async function run(apply: boolean) {
    if (busy.current || disabled || (apply && !catalog)) return
    busy.current = true
    setLoading(true)
    if (apply) onApplying?.(true)
    setNotice('')
    try {
      const res = await operateRemote(remoteId, apply
        ? { op: 'set-bot-model', target: botId, remote_model: choice, model_view: catalog?.view }
        : { op: 'bot-models', target: botId })
      const data = res.data as (Catalog & { bot_id: string }) | undefined
      if (!res.ok || res.remote !== remoteId || data?.bot_id !== botId) {
        setCatalog(null)
        setNotice(res.detail || 'Refresh the bot before choosing a model.')
      } else if (apply) {
        setCatalog(null)
        setNotice(data.current === choice ? 'Bot model confirmed · ' + choice : 'Model unconfirmed. Refresh to check.')
      } else if (Array.isArray(data.models) && data.view && data.current) {
        setCatalog(data)
        setChoice(data.models.includes(data.current) ? data.current : '')
      }
    } catch {
      setCatalog(null)
      setNotice('Unable to confirm the bot model. Refresh before retrying.')
    } finally {
      busy.current = false
      setLoading(false)
      if (apply) onApplying?.(false)
    }
  }

  return <fieldset disabled={disabled || loading} className="min-w-0 text-sm">
    <button className="btn btn-sm" type="button" onClick={() => void run(false)}>
      {loading ? 'Checking…' : catalog ? 'Refresh models' : 'Bot model'}
    </button>
    {catalog && <div className="space-y-1 py-2">
      <p>Applies to all threads for this bot. Current model is {catalog.current}.</p>
      {!catalog.editable ? <p>Change shared bot models in OpenMausBot.</p> : <>
      <select className="select w-full" aria-label="Bot model" value={choice} onChange={e => setChoice(e.target.value)}>
        <option value="">Choose a model</option>
        {catalog.models.map(id => <option value={id} key={id}>{id}</option>)}
      </select>
      <button type="button" className="btn btn-sm" disabled={!choice || choice === catalog.current}
        onClick={() => void run(true)}>Apply to this bot</button></>}
    </div>}
    {notice && <p role="status">{notice}</p>}
  </fieldset>
}
