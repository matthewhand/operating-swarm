import { useEffect, useRef, useState } from 'react'
import { Plus, Settings2, X } from 'lucide-react'
import { fetchAgentPlugins, type AgentPluginStatusRow } from '../lib/api'
import { publicStatusFromPayload } from '../lib/agentPluginPack'
import { loadPluginCatalog, setPluginToolEnabled, type ResolvedPluginCatalog } from '../lib/chatPluginTools'
import { useEnabledPluginTools, usePluginsBadgeAllowed } from '../lib/pluginsBadge'
import { openSettingsSheet } from './settings/kernel'

interface Props {
  localSeat: string
  onAdd: () => void
  onClose: () => void
  embedded?: boolean
}

// The catalog lists available tools. Only the send scope says which are on.
// Pack status is a separate host report and must never grant a tool.
export function EnabledPlugins({ localSeat, onClose, onAdd, embedded = false }: Props) {
  const { ids, agentId } = useEnabledPluginTools(localSeat)
  const allowed = usePluginsBadgeAllowed(localSeat)
  const close = useRef<HTMLButtonElement>(null)
  const [catalog, setCatalog] = useState<ResolvedPluginCatalog>()
  const [plugins, setPlugins] = useState<AgentPluginStatusRow[] | null>()
  useEffect(() => {
    if (!agentId || !allowed) return
    close.current?.focus({ preventScroll: true })
    let active = true
    void loadPluginCatalog().then(result => {
      if (active) setCatalog(result)
    }).catch(() => { /* The stored selection is still removable offline. */ })
    void fetchAgentPlugins(agentId).then(result => {
      if (!active) return
      const report = publicStatusFromPayload(result)
      setPlugins(report?.agent_id === agentId && Array.isArray(result?.plugins)
        ? report.plugins.filter(row => row.status === 'enabled') : null)
    }).catch(() => { if (active) setPlugins(null) })
    return () => { active = false }
  }, [agentId, allowed])

  return (
    <section role={embedded ? undefined : "dialog"} aria-label="Agent plugins" className={embedded ? "os-plugins-enabled-face p-4 space-y-2" : "os-plus-menu os-plus-menu--panel os-enabled-plugins"}
      data-testid="composer-plugins-panel">
      <div className="flex items-center justify-between">
        <strong>Plugins</strong>
        <button ref={close} type="button" className="btn btn-ghost btn-sm" onClick={onClose}
          aria-label="Close plugins panel"><X size={16} /></button>
      </div>
      {!allowed || !agentId ? <p>Select a supported agent first.</p> : <>
        <h4 className="font-semibold">Enabled tools · {ids.length}</h4>
        {!ids.length && <p>No tools enabled for this agent.</p>}
        {ids.map(id => {
          const tool = catalog?.tools.find(entry => entry.id === id)
          return <div key={id} className="flex items-center justify-between gap-2">
            <span className="min-w-0 break-words"><span className="block">{tool?.name || id}</span><small className="block os-plugin-provider-meta">{tool?.serverName ? <span className="os-plugin-provider-label">{tool.serverName}</span> : null}{tool?.serverName ? " · " : null}<span className="os-plugin-tool-id">{id}</span></small>
              {(!tool || catalog?.source !== 'live') && <small className="block">Availability unverified</small>}
            </span>
            <button type="button" className="btn btn-sm btn-ghost" aria-label={'Disable ' + (tool?.name || id) + ' (' + (tool?.serverName ? tool.serverName + ' · ' : '') + id + ')'}
              onClick={() => setPluginToolEnabled(agentId, id, false)}>Disable</button>
          </div>
        })}
        {plugins === undefined ? <p role="status">Checking plugin pack…</p> :
          plugins === null ? <p>Plugin pack status unavailable.</p> :
          plugins.length > 0 && <div><h4 className="font-semibold">Enabled in pack</h4>
            {plugins.map(row => <p key={row.pluginId}>{row.name}</p>)}</div>}
        <div className="flex flex-wrap gap-1 border-t border-base-300 pt-2">
          <button type="button" data-plugin-add className="btn btn-sm btn-primary" onClick={() => {
            if (!embedded) onClose()
            onAdd()
          }}><Plus size={15} /> Add tools or skills</button>
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => {
            onClose()
            openSettingsSheet({ section: 'plugins' })
          }}><Settings2 size={15} /> Manage servers</button>
        </div>
      </>}
    </section>
  )
}
