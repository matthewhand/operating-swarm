import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Plug, Search, Settings2, X } from 'lucide-react'
import { Tabs } from './DaisyUI'
import { openSettingsSheet } from './settings/kernel'
import InstallCatalog from './InstallCatalog'
import {
  CHAT_PLUGIN_TOOLS_EVENT,
  loadEnabledPluginToolIds,
  loadPluginCatalog,
  pluginToolIdentity,
  setPluginToolEnabled,
  snapshotPluginToolOrder,
  visiblePluginToolsFrozen,
  type PluginCatalogSource,
  type PluginTool,
} from '../lib/chatPluginTools'
import { MCP_SERVERS_EVENT } from '../lib/mcpServers'
import { useCurrentAgent } from '../lib/currentAgent'
import { notifyOverlayClosed } from '../lib/chromeOverlay'
import { OverlayFocusTrap } from './OverlayFocusTrap'
import AgentPluginPackPane from './AgentPluginPackPane'
import { EnabledPlugins } from './EnabledPlugins'
import './pluginsTransition.css'

const PLUGIN_PANES = [
  { key: 'chat', label: 'This agent' },
  { key: 'tools', label: 'Add tools' },
  { key: 'skills', label: 'Add skills' },
  { key: 'pack', label: 'Pack' },
] as const

type PluginPane = (typeof PLUGIN_PANES)[number]['key']

export interface PluginsPopupProps {
  localSeat?: string
  open: boolean
  onClose: () => void
  composerStart?: boolean
  /** Workspace catalog, never selected-seat grants. */
  globalView?:boolean
}

function sourceCopy(source: PluginCatalogSource): string {
  if (source === 'live') return 'Tools from connected MCP servers.'
  if (source === 'configured') return 'Tools from servers you added in Manage.'
  return 'Showing the shipped catalog until MCP servers are connected.'
}

export default function PluginsPopup({ open, onClose, localSeat, composerStart = false, globalView=false }: PluginsPopupProps) {
  const startsEnabled = !globalView && composerStart && Boolean(localSeat)
  const [enabledFace, setEnabledFace] = useState(startsEnabled)
  const shellRef = useRef<HTMLDivElement>(null)
  const enabledFaceRef = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [pane, setPane] = useState<PluginPane>(globalView?'tools':'chat')
  const [activeIdx, setActiveIdx] = useState(0)
  // #516: the toggle scope is the **agent seat** — the same id the send path's
  // `enabledToolsParam` reads — published once by ChatPage via currentAgent.
  const agent = useCurrentAgent()
  const agentId = globalView?'':(localSeat ?? agent?.id ?? '')
  const [enabledIds, setEnabledIds] = useState<string[]>([])
  const [tools, setTools] = useState<PluginTool[]>([])
  const [catalogError, setCatalogError] = useState(false)
  const [source, setSource] = useState<PluginCatalogSource>('fixture')
  const inputRef = useRef<HTMLInputElement | null>(null)

  const refreshScope = useCallback(() => {
    setEnabledIds(agentId?loadEnabledPluginToolIds(agentId):[])
  }, [agentId])

  useLayoutEffect(() => {
    const shell = shellRef.current
    const content = enabledFaceRef.current?.firstElementChild
    if (!open || !enabledFace || !shell || !(content instanceof HTMLElement)) return
    const fitContent = () => {
      const borderHeight = shell.offsetHeight - shell.clientHeight
      shell.style.setProperty('--os-enabled-plugins-height', `${content.offsetHeight + borderHeight}px`)
    }
    fitContent()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(fitContent)
    observer.observe(content)
    return () => observer.disconnect()
  }, [enabledFace, localSeat, open])

  useEffect(() => {
    if (!open) return
    setQuery('')
    setPane(globalView?'tools':'chat')
    setEnabledFace(startsEnabled)
    setActiveIdx(0)
    refreshScope()
    requestAnimationFrame(() => inputRef.current?.focus())
  }, [open, refreshScope, startsEnabled,globalView])

  useEffect(() => {
    if (!open||globalView) return
    let cancelled = false
    setCatalogError(false)
    void loadPluginCatalog().then((resolved) => {
      if (cancelled) return
      setTools(resolved.tools)
      setSource(resolved.source)
    }).catch(() => {
      if (cancelled) return
      setTools([])
      setCatalogError(true)
    })
    return () => {
      cancelled = true
    }
  }, [open,globalView])

  useEffect(() => {
    if(globalView)return
    const onPrefs = (event: Event) => {
      const detail = (event as CustomEvent<{ agentId?: string }>).detail
      if (!detail?.agentId || detail.agentId === agentId) {
        setEnabledIds(agentId?loadEnabledPluginToolIds(agentId):[])
      }
    }
    window.addEventListener(CHAT_PLUGIN_TOOLS_EVENT, onPrefs)
    window.addEventListener(MCP_SERVERS_EVENT, refreshScope)
    return () => {
      window.removeEventListener(CHAT_PLUGIN_TOOLS_EVENT, onPrefs)
      window.removeEventListener(MCP_SERVERS_EVENT, refreshScope)
    }
  }, [agentId, refreshScope,globalView])

  const enabledSet = useMemo(() => new Set(enabledIds), [enabledIds])
  // Re-sort only when the popup opens, the agent changes, or the catalog loads.
  // Live On/Off toggles must not move rows (#278 / REQ-881).
  const orderKey = open ? `${agentId}\0${tools.map(pluginToolIdentity).join('\0')}` : ''
  const freezeRef = useRef<{ key: string; ids: string[] }>({ key: '', ids: [] })
  if (freezeRef.current.key !== orderKey) {
    freezeRef.current = {
      key: orderKey,
      ids: orderKey ? snapshotPluginToolOrder(tools, enabledSet) : [],
    }
  }
  const orderIds = freezeRef.current.ids
  const visible = useMemo(
    () => visiblePluginToolsFrozen(tools, query, orderIds),
    [orderIds, query, tools],
  )
  const grouped = useMemo(() => {
    const m = new Map<string, { key: string; serverName: string; serverId: string; rows: Array<{ tool: PluginTool; idx: number }> }>()
    visible.forEach((tool, idx) => {
      const serverName = tool.serverName || tool.serverId || 'Default server'
      const serverId = tool.serverId || serverName
      const key = serverId + '::' + serverName
      const g = m.get(key) ?? { key, serverName, serverId, rows: [] }
      g.rows.push({ tool, idx })
      m.set(key, g)
    })
    return [...m.values()]
  }, [visible])

  useEffect(() => {
    setActiveIdx(0)
  }, [query, tools, open])

  // Grants are keyed by bare name on the server. A source collision cannot
  // be enabled safely until that contract can address one specific source.
  const ambiguousIds = useMemo(() => {
    const sources = new Map<string, Set<string>>()
    for (const { id, serverId } of tools) {
      const set = sources.get(id) ?? new Set<string>()
      set.add(serverId)
      sources.set(id, set)
    }
    return new Set([...sources].filter(([, ids]) => ids.size > 1).map(([id]) => id))
  }, [tools])

  const toggle = useCallback(
    (tool: PluginTool | undefined) => {
      if (!tool || !agentId || (ambiguousIds.has(tool.id) && !enabledSet.has(tool.id))) return
      setEnabledIds(setPluginToolEnabled(agentId, tool.id, !enabledSet.has(tool.id)))
    },
    [agentId, enabledSet, ambiguousIds],
  )

  const close = useCallback(() => {
    onClose()
    notifyOverlayClosed()
  }, [onClose])

  const openManage = useCallback(() => {
    close()
    openSettingsSheet({ section: 'plugins' })
  }, [close])

  const activeIdxRef = useRef(activeIdx)
  activeIdxRef.current = activeIdx
  const visibleRef = useRef(visible)
  visibleRef.current = visible

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      const items = visibleRef.current
      if (event.key === 'Escape') {
        event.preventDefault()
        close()
        return
      }
      if (enabledFace || pane !== 'chat' || event.target !== inputRef.current) return
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setActiveIdx((i) => Math.min(i + 1, Math.max(0, items.length - 1)))
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setActiveIdx((i) => Math.max(i - 1, 0))
        return
      }
      if (event.key === 'Enter') {
        event.preventDefault()
        toggle(items[activeIdxRef.current])
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [close, open, pane, toggle, enabledFace])

  if (!open) return null

  const emptyCatalog = tools.length === 0
  const emptySearch = !emptyCatalog && visible.length === 0

  return (
    <OverlayFocusTrap onClose={close} initialFocus={() => enabledFaceRef.current?.querySelector("button") ?? inputRef.current ?? shellRef.current?.querySelector<HTMLInputElement>('[data-testid=os-install-search]') ?? shellRef.current?.querySelector<HTMLButtonElement>('button') ?? null}>
    <div
      className="os-search-overlay os-search-overlay--centered"
      data-testid="os-plugins-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close()
      }}
    >
      <div
        ref={shellRef}
        role="dialog"
        aria-modal="true"
        aria-label="Plugins"
        data-testid="os-plugins-popup"
        /* Catalog tabs share a stable frame. The enabled view fits its
           content while keeping this dialog mounted. */
        className={"os-search-palette os-search-palette--centered os-plugins-popup" + (startsEnabled ? " os-plugins-transition" : "")}
        data-enabled-face={enabledFace}
      >
        {enabledFace && localSeat ? (
          <div ref={enabledFaceRef} className="os-plugins-transition__face" key="enabled">
            <EnabledPlugins localSeat={localSeat} embedded onClose={close}
              onAdd={() => {
                setEnabledFace(false)
                setPane('tools')
                requestAnimationFrame(() => shellRef.current?.querySelector<HTMLInputElement>('[data-testid=os-install-search]')?.focus())
              }} />
          </div>
        ) : <>
        <div className="os-search-palette__field">
          {startsEnabled && <button type="button" className="btn btn-ghost btn-xs"
            aria-label="Back to enabled plugins" onClick={() => {
              setEnabledFace(true)
              requestAnimationFrame(() => enabledFaceRef.current?.querySelector<HTMLButtonElement>('[data-plugin-add]')?.focus())
            }}>←</button>}
          {pane === 'chat' ? (
            <>
              <Search className="h-4 w-4 shrink-0 text-base-content/45" aria-hidden="true" />
              <input
                ref={inputRef}
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search tools"
                aria-label="Filter tools"
                aria-controls="os-plugin-results"
                aria-activedescendant={
                  visible[activeIdx] ? `os-plugin-row-${encodeURIComponent(pluginToolIdentity(visible[activeIdx]))}` : undefined
                }
                role="combobox"
                aria-expanded="true"
                autoComplete="off"
                className="os-search-palette__input"
              />
            </>
          ) : (
            <span className="os-search-palette__input text-sm font-medium">
              {pane === 'tools' ? 'Add tools' : pane === 'skills' ? 'Add skills' : 'Plugin pack'}
            </span>
          )}
          <button
            type="button"
            className="btn btn-ghost btn-xs btn-circle"
            aria-label="Close plugins"
            onClick={close}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="px-4 pb-2">
          <Tabs
            tabs={globalView?PLUGIN_PANES.filter(tab=>tab.key==='tools'||tab.key==='skills'):[...PLUGIN_PANES]}
            activeTab={pane}
            onChange={(key) => setPane(key as PluginPane)}
            variant="boxed"
            size="sm"
            className="os-plugins-panes"
          />
        </div>

        {globalView&&<p className="px-4 pb-2 text-xs text-base-content/70" role="status">
          Workspace plugins are managed here. API agents can enable Swarm-connected tools from their composer. Native CLI and remote providers manage their own tools.
        </p>}
        {pane === 'chat' ? (
        <p className="px-4 pb-2 text-[11px] text-base-content/50" data-testid="os-plugins-source">
          {sourceCopy(source)} Toggles apply to this agent only.
        </p>
        ) : null}

        {pane === 'chat' ? (
        <>
        <div className="os-plugins-provider-heading" data-testid="os-plugins-provider-heading">Tools by provider</div>
        <ul
          id="os-plugin-results"
          role="listbox"
          aria-label="Tools by provider"
          className="os-search-palette__list"
        >
          {catalogError ? (
            <li className="os-search-empty" role="status">Could not load plugin tools.</li>
          ) : emptyCatalog ? (
            <li className="os-search-empty">
              No tools.
              <button
                type="button"
                className="btn btn-ghost btn-xs mt-2 text-primary"
                onClick={openManage}
              >
                Connect a server in Manage…
              </button>
            </li>
          ) : emptySearch ? (
            <li className="os-search-empty">
              {query.trim()
                ? `No matches for “${query.trim()}”.`
                : 'No tools.'}
            </li>
          ) : (
            grouped.flatMap((group) => [<li key={'group-' + group.key} role="presentation" data-testid="os-plugins-provider-group" data-server-id={group.serverId} className="os-plugin-provider-header"><span className="os-plugin-provider-label">{group.serverName}</span><span className="os-plugin-tool-id">{group.serverId}</span></li>, ...group.rows.map(({ tool, idx }) => {
              const on = enabledSet.has(tool.id)
              return (
                <li
                  key={pluginToolIdentity(tool)}
                  id={`os-plugin-row-${encodeURIComponent(pluginToolIdentity(tool))}`}
                  role="option"
                  aria-selected={idx === activeIdx}
                  data-tool-id={tool.id}
                  data-enabled={on ? 'true' : 'false'}
                  className={
                    idx === activeIdx
                      ? 'os-search-row os-plugin-row os-search-row--active'
                      : 'os-search-row os-plugin-row'
                  }
                  onMouseMove={() => setActiveIdx(idx)}
                >
                  <span className="os-search-row__icon" aria-hidden="true">
                    <Plug className="h-4 w-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="os-search-row__name">{tool.name}</span>
                    <span className="os-search-row__desc">
                      <span className="os-plugin-provider-label">{tool.serverName}</span> <span className="os-plugin-tool-id">{tool.id}</span>{tool.description ? ` · ${tool.description}` : ""}
                    </span>
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={on}
                    aria-label={ambiguousIds.has(tool.id)
                      ? `${tool.name} on ${tool.serverName} (${tool.serverId}), ${on ? 'disable shared grant' : 'enable unavailable'}`
                      : `${tool.name} ${on ? 'On' : 'Off'} (${tool.serverName} · ${tool.id})`}
                    disabled={!on && ambiguousIds.has(tool.id)}
                    title={!on && ambiguousIds.has(tool.id) ? 'This tool name exists on multiple servers' : undefined}
                    className="os-plugin-toggle flex items-center gap-2"
                    onClick={(event) => {
                      event.stopPropagation()
                      toggle(tool)
                    }}
                  >
                    <input
                      type="checkbox"
                      className="toggle toggle-sm toggle-primary pointer-events-none"
                      checked={on}
                      readOnly
                      tabIndex={-1}
                      aria-hidden="true"
                    />
                    <span className="text-xs font-semibold w-7">{on ? 'On' : 'Off'}</span>
                  </button>
                </li>
              )
            })])
          )}
        </ul>
        </>
        ) : pane === 'pack' ? (
          <div className="os-search-palette__list os-plugin-pack-scroll" data-testid="os-plugins-pack">
            <AgentPluginPackPane agentId={agentId} compact />
          </div>
        ) : (
          <div className="os-search-palette__list" data-testid="os-plugins-catalog">
            <InstallCatalog
              surface={pane === 'skills' ? 'skills' : 'tools'}
              onManage={() => openManage()}
            />
          </div>
        )}

        <div className="os-search-palette__footer" aria-label="Plugins actions">
          {pane === 'chat' ? (
            <>
              <span className="os-search-tip">
                <kbd className="kbd kbd-xs">↑↓</kbd> Navigate
              </span>
              <span className="os-search-tip">
                <kbd className="kbd kbd-xs">↵</kbd> Toggle
              </span>
            </>
          ) : pane === 'pack' ? (
            <span className="os-search-tip">Ids only — never tokens</span>
          ) : (
            <span className="os-search-tip">Browse → detail → install</span>
          )}
          <button
            type="button"
            className="btn btn-ghost btn-xs ml-auto text-primary"
            onClick={openManage}
          >
            <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />
            Manage servers
          </button>
        </div>
        </>}
      </div>
    </div>
    </OverlayFocusTrap>
  )
}
