/**
 * Issue #1256 — server filesystem directory picker modal.
 *
 * Browses host directories via GET /v1/fs/directories/ so a CLI agent's
 * Folder (process cwd) can be selected instead of typed. Confined to the
 * server's permitted roots; never shown for remote agents.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronUp, Folder, GitBranch, Loader2 } from 'lucide-react'
import { Button, Modal } from './DaisyUI'
import { fetchDirectories, type FsDirectoryListing } from '../lib/api'

export interface DirectoryPickerModalProps {
  open: boolean
  onClose: () => void
  onSelect: (path: string) => void
  /** Path to open the browser at; defaults to the server home directory. */
  initialPath?: string
  host?: string
}

function isPermittedAncestor(ancestorPath: string, roots?: string[]): boolean {
  if (!roots || roots.length === 0) return true
  const norm = ancestorPath.replace(/\/+$/, '') || '/'
  return roots.some((root) => {
    const normRoot = root.replace(/\/+$/, '') || '/'
    if (norm === normRoot) return true
    if (normRoot === '/') return true
    return norm.startsWith(normRoot + '/')
  })
}

interface SegmentsProps {
  path: string
  roots?: string[]
  loading: boolean
  onNavigate: (targetPath: string) => void
}

function Segments({ path, roots, loading, onNavigate }: SegmentsProps) {
  const parts = path.split('/').filter(Boolean)
  if (parts.length === 0) {
    return (
      <span className="truncate flex items-center gap-1" data-testid="directory-picker-crumbs">
        <span className="font-semibold text-base-content" aria-current="location">
          /
        </span>
      </span>
    )
  }

  const crumbs = parts.map((part, index) => {
    const targetPath = '/' + parts.slice(0, index + 1).join('/')
    const isCurrent = index === parts.length - 1
    const isPermitted = isPermittedAncestor(targetPath, roots)
    return {
      name: part,
      targetPath,
      isCurrent,
      isPermitted,
    }
  })

  return (
    <span
      className="flex items-center gap-1 overflow-x-auto whitespace-nowrap scrollbar-thin py-0.5"
      data-testid="directory-picker-crumbs"
    >
      <span className="text-base-content/40 select-none shrink-0" aria-hidden="true">
        /
      </span>
      {crumbs.map((crumb, idx) => (
        <span key={crumb.targetPath} className="inline-flex items-center gap-1 shrink-0">
          {crumb.isCurrent ? (
            <span
              className="font-semibold text-base-content shrink-0"
              aria-current="location"
              data-testid="directory-crumb-current"
            >
              {crumb.name}
            </span>
          ) : crumb.isPermitted ? (
            <button
              type="button"
              disabled={loading}
              onClick={() => onNavigate(crumb.targetPath)}
              className="hover:underline text-primary hover:text-primary-focus focus-visible:underline focus:outline-none shrink-0 font-medium"
              aria-label={`Jump to ${crumb.name}`}
              data-testid={`directory-crumb-${crumb.name}`}
            >
              {crumb.name}
            </button>
          ) : (
            <span
              className="text-base-content/50 shrink-0"
              data-testid={`directory-crumb-disabled-${crumb.name}`}
            >
              {crumb.name}
            </span>
          )}
          {idx < crumbs.length - 1 && (
            <span className="text-base-content/40 select-none shrink-0" aria-hidden="true">
              /
            </span>
          )}
        </span>
      ))}
    </span>
  )
}

export default function DirectoryPickerModal({
  open,
  onClose,
  onSelect,
  initialPath = '',
  host,
}: DirectoryPickerModalProps) {
  const [listing, setListing] = useState<FsDirectoryListing | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [failedPath, setFailedPath] = useState('')
  const requestId = useRef(0)

  const load = useCallback(async (path: string) => {
    const id = ++requestId.current
    setLoading(true)
    setError(null)
    setListing(null)
    setFailedPath(path)
    try {
      const data = await (host ? fetchDirectories(path, host) : fetchDirectories(path))
      if (id !== requestId.current) return
      setListing(data)
      setFailedPath('')
    } catch (err) {
      if (id !== requestId.current) return
      setError(err instanceof Error ? err.message : 'Could not read that directory.')
    } finally {
      if (id === requestId.current) setLoading(false)
    }
  }, [host])

  useEffect(() => {
    if (!open) {
      setListing(null)
      setError(null)
      setFailedPath('')
      setLoading(false)
      return
    }
    void load(initialPath)
    // Navigation and each open cycle share one request owner. Invalidate it on
    // close, initial-path change, or unmount before an older response settles.
    return () => { requestId.current += 1 }
  }, [open, initialPath, load])

  const currentPath = listing?.path ?? ''

  // D4: this modal is mounted from inside AgentWorkspaceBinding, which lives
  // inside the Add-agent / Agent-editor `<form>`. A `<form class="modal-backdrop">`
  // descendant of a host form is invalid HTML (`validateDOMNesting`). Portal the
  // whole dialog to <body> so it always renders outside the host form.
  return createPortal(
    <Modal
      isOpen={open}
      onClose={onClose}
      title="Choose a folder"
      size="lg"
      aria-label="Choose a folder"
    >
      <div className="space-y-3" data-testid="directory-picker">
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => load(listing?.parent ?? '')}
            disabled={!listing?.parent || loading}
            aria-label="Go up one directory"
            data-testid="directory-picker-up"
          >
            <ChevronUp className="h-4 w-4" aria-hidden="true" />
            Up
          </Button>
          <div
            className="flex-1 min-w-0 rounded-lg border border-base-300 bg-base-200/50 px-3 py-1.5 font-mono text-xs overflow-hidden"
            title={currentPath}
          >
            <Segments
              path={currentPath}
              roots={listing?.roots}
              loading={loading}
              onNavigate={load}
            />
          </div>
        </div>

        <div
          className="h-64 overflow-y-auto rounded-lg border border-base-300 bg-base-100"
          role="listbox"
          aria-label="Directories"
        >
          {loading ? (
            <div className="flex items-center gap-2 p-4 text-sm text-base-content/60" data-testid="directory-picker-loading">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              Loading…
            </div>
          ) : error ? (
            <div className="p-4 text-sm text-error" role="alert" data-testid="directory-picker-error">
              <p>{error}</p>
              <button
                type="button"
                className="btn btn-xs btn-outline mt-2 min-h-11"
                data-testid="directory-picker-retry"
                onClick={() => void load(failedPath)}
              >
                Retry
              </button>
            </div>
          ) : listing && listing.entries.length === 0 ? (
            <div className="p-4 text-sm text-base-content/60" data-testid="directory-picker-empty">
              No subfolders here.
            </div>
          ) : (
            <ul className="menu w-full p-1">
              {(listing?.entries ?? []).map((entry) => (
                <li key={entry.path}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={false}
                    className="flex w-full items-center gap-2 font-mono text-xs"
                    onClick={() => load(entry.path)}
                    data-testid={`directory-entry-${entry.name}`}
                    data-git-repo={entry.is_git_repo ? 'true' : 'false'}
                  >
                    <Folder className="h-3.5 w-3.5 shrink-0 text-base-content/50" aria-hidden="true" />
                    <span className="truncate">{entry.name}</span>
                    {entry.is_git_repo ? (
                      <span
                        className="ml-auto inline-flex items-center gap-1 rounded-full bg-base-300 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-base-content/70"
                        data-testid={`directory-git-${entry.name}`}
                      >
                        <GitBranch className="h-3 w-3" aria-hidden="true" />
                        git
                      </span>
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="flex items-center justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            disabled={!currentPath || loading || Boolean(error)}
            onClick={() => {
              if (currentPath && !loading && !error) onSelect(currentPath)
            }}
            data-testid="directory-picker-select"
          >
            Select this folder
          </Button>
        </div>
      </div>
    </Modal>,
    document.body,
  )
}
