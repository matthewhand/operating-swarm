import { useEffect, useState } from 'react'
import { Brain, Check, Plus, Search, Trash2, X } from 'lucide-react'
import { OverlayFocusTrap } from './OverlayFocusTrap'
import {
  deleteMemoryEntry,
  fetchGlobalMemories,
  fetchMemoryProject,
  fetchProjectMemories,
  MemoryEntry,
} from '../lib/memoryApi'

export interface ComposerMemoryModalProps {
  isOpen: boolean
  onLocal?: () => void
  onClose: () => void
  onInsertMemory: (content: string) => void
  projectId?: string
  agentId?: string
}

export function ComposerMemoryModal({
  isOpen,
  onLocal,
  onClose,
  onInsertMemory,
  projectId: explicitProjectId = '',
  agentId = '',
}: ComposerMemoryModalProps) {
  const [tab, setTab] = useState<'global' | 'project'>('global')
  const [globalMemories, setGlobalMemories] = useState<MemoryEntry[]>([])
  const [projectMemories, setProjectMemories] = useState<MemoryEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [retryEpoch, setRetryEpoch] = useState(0)
  const [searchQuery, setSearchQuery] = useState('')
  const [included, setIncluded] = useState<Map<string, MemoryEntry>>(new Map())
  const [workspace, setWorkspace] = useState({ agent: '', id: '' })
  const [scopeError, setScopeError] = useState(false)
  const projectId = explicitProjectId || (workspace.agent === agentId ? workspace.id : '')

  useEffect(() => {
    if (!isOpen || !agentId || explicitProjectId) return
    let active = true
    setScopeError(false)
    fetchMemoryProject(agentId).then((id) => {
      if (active) setWorkspace({ agent: agentId, id })
    }).catch(() => {
      if (active) {
        setWorkspace({ agent: agentId, id: '' })
        setScopeError(true)
      }
    })
    return () => { active = false }
  }, [isOpen, agentId, explicitProjectId, retryEpoch])


  useEffect(() => {
    if (!isOpen) return
    let active = true
    setLoading(true)
    setLoadError('')

    Promise.all([
      fetchGlobalMemories(searchQuery),
      projectId ? fetchProjectMemories(projectId, searchQuery) : Promise.resolve([]),
    ])
      .then(([g, p]) => {
        if (!active) return
        setGlobalMemories(g)
        setProjectMemories(p)
      })
      .catch((err: unknown) => {
        if (!active) return
        setGlobalMemories([])
        setProjectMemories([])
        setLoadError(err instanceof Error ? err.message : 'Could not load memories.')
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [isOpen, searchQuery, projectId, retryEpoch])

  if (!isOpen) return null

  const projectTab = Boolean(projectId) && tab === 'project'
  const currentList = projectTab ? projectMemories : globalMemories

  const handleToggleInclude = (entry: MemoryEntry) => {
    setIncluded((prev) => {
      const next = new Map(prev)
      if (next.has(entry.id)) next.delete(entry.id)
      else next.set(entry.id, entry)
      return next
    })
  }

  const addSelectionToDraft = () => {
    if (included.size) {
      onInsertMemory(Array.from(included.values(), (entry) => entry.content).join('\n'))
    }
    onClose()
  }

  const handleDelete = async (id: string) => {
    const ok = await deleteMemoryEntry(id)
    if (ok) {
      setGlobalMemories((prev) => prev.filter((m) => m.id !== id))
      setProjectMemories((prev) => prev.filter((m) => m.id !== id))
      setIncluded((prev) => {
        const next = new Map(prev)
        next.delete(id)
        return next
      })
    }
  }

  return (
    <OverlayFocusTrap
      onClose={onClose}
      initialFocus={() => document.getElementById('composer-memory-search')}
    >
    <div
      className="os-search-overlay os-search-overlay--centered"
      role="dialog"
      aria-modal="true"
      aria-labelledby="os-memory-modal-title"
      data-testid="composer-memory-modal"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        className="os-search-palette os-search-palette--centered os-memory-picker"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-3 py-2 shrink-0 gap-2 border-b border-base-300 bg-base-200/50">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <div className="p-1.5 rounded-lg bg-primary/10 text-primary hidden sm:block">
              <Brain className="w-5 h-5" aria-hidden="true" />
            </div>
            <div>
              <h3 id="os-memory-modal-title" className="text-base font-semibold text-base-content">
                Durable Memories
              </h3>
              <p className="text-xs text-base-content/60">
                {projectId ? 'Account and project memories' : 'Memories for this account'}
              </p>
            </div>
          </div>
          {onLocal && <button type="button" className="btn btn-sm btn-ghost"
            data-testid="composer-memory-button" onClick={onLocal}>Local library</button>}
          <button
            type="button"
            className="btn btn-sm btn-ghost btn-circle"
            onClick={onClose}
            aria-label="Close memories dialog"
            data-testid="close-memory-modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Tabs & Search */}
        <div className="px-3 py-2 shrink-0 border-b border-base-300 flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <button
              type="button"
              className={`btn btn-xs rounded-full ${
                !projectTab ? 'btn-primary' : 'btn-ghost'
              }`}
              aria-pressed={!projectTab}
              onClick={() => setTab('global')}
              data-testid="tab-global-memory"
            >
              Account ({globalMemories.length})
            </button>
            {projectId ? (
              <button
                type="button"
                className={`btn btn-xs rounded-full ${
                  tab === 'project' ? 'btn-primary' : 'btn-ghost'
                }`}
                aria-pressed={tab === 'project'}
                onClick={() => setTab('project')}
                data-testid="tab-project-memory"
              >
                Project ({projectMemories.length})
              </button>
            ) : null}
          </div>

          {scopeError && (
            <div className="flex items-center justify-between text-xs" role="status">
              Workspace memory unavailable.
              <button type="button" className="btn btn-ghost btn-xs"
                onClick={() => setRetryEpoch((value) => value + 1)}>Retry workspace</button>
            </div>
          )}
          <div className="relative">
            <Search className="absolute left-3 top-2.5 w-4 h-4 text-base-content/40" />
            <input
              type="text"
              placeholder="Filter memories…"
              aria-label="Filter memories"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="input input-sm input-bordered w-full pl-9 pr-3 text-xs rounded-lg"
              id="composer-memory-search"
              data-testid="memory-search-input"
            />
          </div>
        </div>

        {/* List */}
        <div className="min-h-0 overflow-y-auto overscroll-contain px-3 py-2 space-y-2">
          {loading ? (
            <div role="status" className="os-search-empty">
              Loading memories...
            </div>
          ) : loadError ? (
            <div role="alert" data-testid="composer-memory-error" className="flex flex-col items-center py-2 text-center text-xs text-error">
              <p>Could not load memories. {loadError}</p>
              <button
                type="button"
                className="btn btn-xs btn-outline mt-2 min-h-11"
                data-testid="composer-memory-retry"
                onClick={() => setRetryEpoch((value) => value + 1)}
              >
                Retry
              </button>
            </div>
          ) : currentList.length === 0 ? (
            <p className="os-search-empty" role="status">
              {searchQuery.trim() ? 'No matching memories.' : !projectTab
                ? 'No account memories yet.'
                : 'No memories for this project yet.'}
            </p>
          ) : (
            currentList.map((entry) => {
              const isIncluded = included.has(entry.id)
              return (
                <div
                  key={entry.id}
                  className="group relative flex flex-col p-3 rounded-lg border border-base-300 bg-base-200/40 hover:bg-base-200/70 transition-colors"
                  data-testid={`memory-item-${entry.id}`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <p className="text-xs text-base-content flex-1 min-w-0 whitespace-pre-wrap wrap-anywhere leading-relaxed">
                      {entry.content}
                    </p>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        className={`btn btn-xs ${
                          isIncluded ? 'btn-success text-white' : 'btn-outline'
                        }`}
                        onClick={() => handleToggleInclude(entry)}
                        title={isIncluded ? 'Remove from selection' : 'Select for draft'}
                        aria-label="Select for draft"
                        aria-pressed={isIncluded}
                        data-testid={`toggle-memory-${entry.id}`}
                      >
                        {isIncluded ? <Check className="w-3 h-3" /> : 'Include'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs btn-primary"
                        onClick={() => {
                          onInsertMemory(entry.content)
                          onClose()
                        }}
                        title="Insert memory into message prompt"
                        data-testid={`insert-memory-${entry.id}`}
                      >
                        <Plus className="w-3 h-3 mr-0.5" />
                        Insert
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost btn-circle text-error/70 hover:text-error"
                        onClick={() => handleDelete(entry.id)}
                        title="Delete memory"
                        aria-label="Delete memory"
                        data-testid={`delete-memory-${entry.id}`}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  <div className="mt-2 text-[10px] text-base-content/40 flex items-center gap-2">
                    <span>{new Date(entry.created_at).toLocaleDateString()}</span>
                    {entry.project_id ? (
                      <span className="badge badge-xs badge-neutral text-[9px]">Project</span>
                    ) : null}
                  </div>
                </div>
              )
            })
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-between px-3 py-2 border-t border-base-300 bg-base-200/50 text-xs text-base-content/60">
          <span role="status">{included.size} selected</span>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={addSelectionToDraft}
          >
            {included.size ? 'Add to draft' : 'Done'}
          </button>
        </div>
      </div>
    </div>
    </OverlayFocusTrap>
  )
}
