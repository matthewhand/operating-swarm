/**
 * The Memories tool's document editor.
 *
 * A tools-list row with a Manage affordance. Manage opens the filename and
 * content editor; the document is only handed upward on Save, so a half-typed
 * edit never reaches the store. Turning the tool off hides the affordance
 * rather than deleting what was written — the server drops the attachment on
 * the PATCH that removes the tool, and an operator who toggles the tool back on
 * should find their document still there.
 */

import { useEffect, useId, useState } from 'react'
import {
  DEFAULT_MEMORY_FILENAME,
  attachmentForSave,
  hasMemoriesTool,
  memoryFromRoutine,
  memorySummary,
} from '../lib/routineMemory'
import type { RoutineMemoriesAttachment } from '../lib/routines'

export interface RoutineMemoriesFieldsProps {
  tools: string[]
  memory?: RoutineMemoriesAttachment | null
  /** Persist the document. The caller PATCHes `{memories}`. */
  onSaveMemory: (memory: { filename: string; content: string }) => void
  disabled?: boolean
  /** Open the editor on mount (deep link / capture). */
  manageOpen?: boolean
}

export function RoutineMemoriesFields({
  tools,
  memory,
  onSaveMemory,
  disabled = false,
  manageOpen = false,
}: RoutineMemoriesFieldsProps) {
  const enabled = hasMemoriesTool(tools)
  const [editorOpen, setEditorOpen] = useState(manageOpen)
  const [draft, setDraft] = useState<RoutineMemoriesAttachment>(() =>
    memoryFromRoutine({ memories: memory ?? null }),
  )
  const [filenameError, setFilenameError] = useState<string | null>(null)
  const filenameId = useId()
  const contentId = useId()

  // A save from elsewhere (the store round-trip, a conflict resolution) must be
  // reflected, but only when the editor is closed — re-seeding an open editor
  // would throw away what the operator is mid-way through typing.
  useEffect(() => {
    if (!editorOpen) setDraft(memoryFromRoutine({ memories: memory ?? null }))
  }, [memory, editorOpen])

  useEffect(() => {
    if (manageOpen) setEditorOpen(true)
  }, [manageOpen])

  const openEditor = () => {
    setDraft(memoryFromRoutine({ memories: memory ?? null }))
    setFilenameError(null)
    setEditorOpen(true)
  }

  const handleSave = () => {
    let next
    try {
      next = attachmentForSave(draft.filename, draft.content)
    } catch (err) {
      setFilenameError(err instanceof Error ? err.message : 'That filename cannot be used.')
      return
    }
    setFilenameError(null)
    onSaveMemory(next)
    setEditorOpen(false)
  }

  if (!enabled) return null

  return (
    <fieldset className="os-routine-memories space-y-2" data-testid="routine-memories">
      <legend className="text-sm font-medium">Memories</legend>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-base-content/60" data-testid="routine-memories-summary">
          {memorySummary(memory ?? null)}
        </p>
        <button
          type="button"
          className="btn btn-outline btn-sm"
          data-testid="routine-memories-manage"
          disabled={disabled}
          aria-expanded={editorOpen}
          onClick={editorOpen ? () => setEditorOpen(false) : openEditor}
        >
          {editorOpen ? 'Close' : 'Manage'}
        </button>
      </div>

      {editorOpen ? (
        <div className="space-y-2" data-testid="routine-memories-editor">
          <div className="flex flex-col gap-1">
            <label className="text-sm" htmlFor={filenameId}>
              Filename
            </label>
            <input
              id={filenameId}
              type="text"
              className="input input-sm input-bordered w-full"
              data-testid="routine-memories-filename"
              value={draft.filename}
              disabled={disabled}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => setDraft((d) => ({ ...d, filename: event.target.value }))}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  handleSave()
                }
              }}
            />
            <p className="text-xs text-base-content/60">
              A simple name such as {DEFAULT_MEMORY_FILENAME}. Read at the start of every run.
            </p>
          </div>

          <div className="flex flex-col gap-1">
            <label className="text-sm" htmlFor={contentId}>
              Content
            </label>
            <textarea
              id={contentId}
              className="textarea textarea-bordered min-h-32 w-full font-mono text-sm"
              data-testid="routine-memories-content"
              value={draft.content}
              disabled={disabled}
              spellCheck={false}
              onChange={(event) => setDraft((d) => ({ ...d, content: event.target.value }))}
            />
            <p className="text-xs text-base-content/60">
              Markdown. Credentials are rejected on save, not in the browser.
            </p>
          </div>

          {filenameError ? (
            <p
              className="text-sm text-error"
              role="alert"
              data-testid="routine-memories-filename-error"
            >
              {filenameError}
            </p>
          ) : null}

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              data-testid="routine-memories-save"
              disabled={disabled}
              onClick={handleSave}
            >
              Save document
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              data-testid="routine-memories-cancel"
              disabled={disabled}
              onClick={() => {
                setDraft(memoryFromRoutine({ memories: memory ?? null }))
                setFilenameError(null)
                setEditorOpen(false)
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}
    </fieldset>
  )
}

export default RoutineMemoriesFields
