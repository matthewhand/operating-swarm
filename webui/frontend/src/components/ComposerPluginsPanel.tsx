/**
 * #516 — the composer `+` menu's Plugins panel.
 *
 * A compact list of the current agent's connectors with the shared toggle
 * row — the same `PluginToggleRow` the Plugins popup renders, reading the
 * same agent-scoped accessors, so the panel, popup, badge, and send path all
 * resolve one store. Scope is the **agent** (`useCurrentAgent`), so switching
 * seats re-reads live without a remount.
 */
import { useEffect, useMemo, useState } from 'react'
import { X } from 'lucide-react'
import { loadPluginCatalog, type PluginCatalogSource, type PluginTool } from '../lib/chatPluginTools'
import { loadEnabledPluginToolIds, setPluginToolEnabled } from '../lib/chatPluginTools'
import { useCurrentAgent } from '../lib/currentAgent'
import { useAgentStore } from '../lib/agent-store'
import { roleDisplayName } from '../lib/safety'
import type { AgentRole } from '../lib/api'
import { PluginToggleRow } from './PluginToggleRow'
import { openSettingsSheet } from './settings/kernel'

function sourceCopy(source: PluginCatalogSource): string {
  if (source === 'live') return 'Tools from connected MCP servers.'
  if (source === 'configured') return 'Tools from servers you added in Manage.'
  return 'Showing the shipped catalog until MCP servers are connected.'
}

export interface ComposerPluginsPanelProps {
  onClose: () => void
}

export function ComposerPluginsPanel({ onClose }: ComposerPluginsPanelProps) {
  const agent = useCurrentAgent()
  const agentId = agent?.id ?? ''
  const agents = useAgentStore((s) => s.agents)
  const agentRecord = useMemo(() => agents.find((a) => a.agent_id === agentId), [agents, agentId])
  const agentDisplayName =
    agentRecord?.customName ||
    agentRecord?.name ||
    (agentId ? roleDisplayName(agentId as AgentRole) || agentId : '')

  const [tools, setTools] = useState<PluginTool[]>([])
  const [source, setSource] = useState<PluginCatalogSource>('fixture')
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    let cancelled = false
    void loadPluginCatalog().then((resolved) => {
      if (cancelled) return
      setTools(resolved.tools)
      setSource(resolved.source)
      setLoaded(true)
    })
    return () => {
      cancelled = true
    }
  }, [])

  const [enabledIds, setEnabledIds] = useState<string[]>([])

  // #516: re-read on agent change — no remount, the panel follows the seat.
  useEffect(() => {
    setEnabledIds(loadEnabledPluginToolIds(agentId))
  }, [agentId])

  const enabledSet = useMemo(() => new Set(enabledIds), [enabledIds])

  const toggle = (tool: PluginTool | undefined) => {
    if (!tool || !agentId) return
    setEnabledIds(setPluginToolEnabled(agentId, tool.id, !enabledSet.has(tool.id)))
  }

  const openManage = () => {
    onClose()
    openSettingsSheet({ section: 'plugins' })
  }

  // Handle Escape key to dismiss panel and return focus
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [onClose])

  return (
    <div
      role="menu"
      aria-label="Plugins for this agent"
      data-testid="composer-plugins-panel"
      className="os-plus-menu os-plus-menu--panel flex flex-col"
    >
      <div className="flex items-center justify-between px-3 pt-2 pb-1.5 border-b border-base-300/60 gap-2">
        <h4 className="text-xs font-semibold text-base-content truncate" data-testid="composer-plugins-heading">
          Plugins · {agentDisplayName || 'Current Agent'}
        </h4>
        <button
          type="button"
          className="btn btn-ghost btn-xs btn-circle h-6 w-6 min-h-0 text-base-content/60 hover:text-base-content shrink-0"
          aria-label="Close plugins panel"
          data-testid="composer-plugins-close"
          onClick={onClose}
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      <div className="px-3 pt-1.5 pb-1">
        {source === 'fixture' ? (
          <div className="text-[11px] text-base-content/70 bg-base-200/60 rounded px-2 py-1">
            <span className="font-medium text-base-content/85">Sample tools</span> (no live MCP servers connected)
          </div>
        ) : (
          <div className="text-[11px] text-success/90 bg-success/10 rounded px-2 py-1">
            <span className="font-medium">{source === 'live' ? 'Live MCP servers' : 'Configured servers'}</span>
          </div>
        )}
      </div>

      <details className="px-3 pb-1 text-[11px] text-base-content/60" data-testid="composer-plugins-source-details">
        <summary className="cursor-pointer hover:underline text-base-content/75 focus:outline-none">
          Server and scope details
        </summary>
        <p className="mt-1" data-testid="composer-plugins-source">
          {sourceCopy(source)} Toggles apply to {agentDisplayName || agentId} only.
        </p>
      </details>

      {!loaded ? (
        <div className="os-search-empty px-3 py-2 text-sm text-base-content/60" role="status">
          Loading plugins…
        </div>
      ) : tools.length === 0 ? (
        <div className="os-search-empty px-3 py-2 text-sm text-base-content/60">
          No plugins configured.
          <button type="button" className="btn btn-ghost btn-xs mt-2 text-primary" onClick={openManage}>
            Connect a server in Manage…
          </button>
        </div>
      ) : (
        <ul role="group" aria-label="Plugin tools" className="max-h-56 overflow-y-auto min-h-0 divide-y divide-base-300/30">
          {tools.map((tool) => (
            <li
              key={tool.id}
              data-tool-id={tool.id}
              data-enabled={enabledSet.has(tool.id) ? 'true' : 'false'}
              className="flex items-center gap-2 px-3 py-1.5"
            >
              <PluginToggleRow tool={tool} on={enabledSet.has(tool.id)} onToggle={toggle} />
            </li>
          ))}
        </ul>
      )}

      <div className="flex items-center justify-between px-3 py-2 border-t border-base-300/60 gap-2 mt-auto">
        <span
          className="text-[11px] text-base-content/50 truncate min-w-0"
          title={agentId ? `Scope: ${agentDisplayName || agentId}` : undefined}
          data-testid="composer-plugins-scope"
        >
          {agentDisplayName ? `For: ${agentDisplayName}` : agentId ? `For: ${agentId}` : 'No agent selected'}
        </span>
        <button type="button" className="btn btn-ghost btn-xs text-primary shrink-0" onClick={openManage}>
          Manage servers
        </button>
      </div>
    </div>
  )
}

export default ComposerPluginsPanel
