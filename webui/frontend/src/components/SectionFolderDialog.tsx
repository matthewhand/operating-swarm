import { useEffect, useState } from 'react'
import { Folder } from 'lucide-react'
import { Button } from './DaisyUI'
import DirectoryPickerModal from './DirectoryPickerModal'
import { OverlayFocusTrap } from './OverlayFocusTrap'
import { sanitizeFolderPath } from '../lib/agentFolder'
import {
  FOLDER_FORMAT_ERROR,
  FOLDER_HELP,
  FOLDER_LABEL,
  FOLDER_PLACEHOLDER,
} from '../lib/agentWorkspace'

export interface SectionFolderDialogProps {
  open: boolean
  sectionName: string
  /** The Section's current Folder, or '' when unset. */
  value: string
  /** Omitted by a caller that is not permitted to change it — the dialog then
      renders read-only instead of offering a Save that would be rejected. */
  canEdit?: boolean
  onClose: () => void
  onSubmit: (folder: string) => void
}

/**
 * #2364 — assign / change a Section's default working Folder.
 *
 * It edits a *default*, and says so, because that is the difference that
 * matters to whoever is typing: a seat in this section with its own Folder set
 * will not use this one, and an explicit folder on a single request beats it
 * too. Copying the existing Folder field's language and its
 * `isValidFolderPath` rule keeps one definition of "a folder" in the SPA
 * instead of a second, slightly different one on the section path.
 *
 * Save is rejected in the client for the same reason the server rejects it —
 * an unusable path must be refused rather than stored and normalized away to
 * "unset", which would look like the clear had already happened.
 */
export default function SectionFolderDialog({
  open,
  sectionName,
  value,
  canEdit = true,
  onClose,
  onSubmit,
}: SectionFolderDialogProps) {
  const [draft, setDraft] = useState(value)
  const [pickerOpen, setPickerOpen] = useState(false)

  useEffect(() => {
    if (open) setDraft(value)
  }, [open, value])

  if (!open) return null

  const clean = sanitizeFolderPath(draft)
  const invalid = draft.trim() !== '' && clean === ''
  const dirty = clean !== value

  const save = () => {
    if (!canEdit || invalid) return
    onSubmit(clean)
  }

  const dialog = (
    <div
      className="os-modal"
      role="dialog"
      aria-modal="true"
      data-testid="section-folder-dialog"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="os-modal-box space-y-3">
        <h3 className="text-sm font-semibold">{FOLDER_LABEL} — {sectionName || 'section'}</h3>
        <label className="flex items-center gap-1.5 text-xs font-medium" htmlFor="section-folder-input">
          <Folder className="h-3.5 w-3.5 text-base-content/50" aria-hidden="true" />
          {FOLDER_LABEL}
        </label>
        <input
          id="section-folder-input"
          type="text"
          className={`input input-sm input-bordered w-full font-mono text-xs ${invalid ? 'input-error' : ''}`}
          placeholder={FOLDER_PLACEHOLDER}
          value={draft}
          disabled={!canEdit}
          aria-label={`${FOLDER_LABEL} for ${sectionName || 'section'}`}
          aria-invalid={invalid}
          aria-describedby="section-folder-help"
          data-testid="section-folder-input"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              save()
            }
            if (event.key === 'Escape') {
              event.preventDefault()
              onClose()
            }
          }}
        />
        <p id="section-folder-help" className="block text-[11px] text-base-content/60">
          {FOLDER_HELP}
        </p>
        {invalid ? (
          <span className="block text-xs text-error" data-testid="section-folder-error">
            {FOLDER_FORMAT_ERROR}
          </span>
        ) : null}
        <div className="flex items-center justify-between gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!canEdit}
            onClick={() => setPickerOpen(true)}
            data-testid="section-folder-browse"
          >
            <Folder className="h-3.5 w-3.5" aria-hidden="true" />
            Browse…
          </Button>
          <div className="flex items-center gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={onClose} data-testid="section-folder-cancel">
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!canEdit || invalid || !dirty}
              onClick={save}
              data-testid="section-folder-save"
            >
              Save
            </Button>
          </div>
        </div>
      </div>
      <DirectoryPickerModal
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onSelect={(path) => {
          setDraft(path)
          setPickerOpen(false)
        }}
        initialPath={clean || undefined}
      />
    </div>
  )

  // The folder browser is a native dialog portaled to the document. Leave the
  // trap off while it is open so the two traps do not fight for focus.
  if (pickerOpen) return dialog
  return (
    <OverlayFocusTrap
      onClose={onClose}
      initialFocus={() => document.getElementById('section-folder-input')}
    >
      {dialog}
    </OverlayFocusTrap>
  )
}