import { useState } from 'react'
import {
  DEFAULT_API_STARTER_PROMPTS,
  STARTER_PROMPTS_LABEL,
  STARTER_PROMPTS_TOOLTIP,
} from '../lib/starterPrompts'

interface StarterPromptsEditorProps {
  prompts: string[]
  isSet: boolean
  disabled?: boolean
  onSave: (next: string[]) => void
  onResetDefaults: () => void
}

export function StarterPromptsEditor({
  prompts,
  isSet,
  disabled = false,
  onSave,
  onResetDefaults,
}: StarterPromptsEditorProps) {
  const [draftPrompt, setDraftPrompt] = useState('')
  const [editingIndex, setEditingIndex] = useState<number | null>(null)
  const [editingValue, setEditingValue] = useState('')
  const [validationError, setValidationError] = useState<string | null>(null)

  const effective = isSet ? prompts : [...DEFAULT_API_STARTER_PROMPTS]

  const commitList = (next: string[]) => {
    setValidationError(null)
    onSave(next)
  }

  const handleAdd = () => {
    const cleaned = draftPrompt.trim()
    if (!cleaned) {
      setValidationError('Enter a prompt before adding.')
      return
    }
    commitList([...effective, cleaned])
    setDraftPrompt('')
  }

  const handleRemove = (index: number) => {
    const next = effective.filter((_, idx) => idx !== index)
    if (editingIndex === index) {
      setEditingIndex(null)
      setEditingValue('')
    }
    commitList(next)
  }

  const handleMove = (index: number, delta: -1 | 1) => {
    const target = index + delta
    if (target < 0 || target >= effective.length) return
    const next = [...effective]
    const [item] = next.splice(index, 1)
    next.splice(target, 0, item)
    commitList(next)
  }

  const startEdit = (index: number) => {
    setValidationError(null)
    setEditingIndex(index)
    setEditingValue(effective[index] ?? '')
  }

  const saveEdit = () => {
    if (editingIndex === null) return
    const cleaned = editingValue.trim()
    if (!cleaned) {
      setValidationError('Starter prompt cannot be empty.')
      return
    }
    const next = effective.map((item, idx) => (idx === editingIndex ? cleaned : item))
    setEditingIndex(null)
    setEditingValue('')
    commitList(next)
  }

  return (
    <section
      className="space-y-3 rounded-box border border-base-300 bg-base-200/60 px-4 py-3"
      aria-label={STARTER_PROMPTS_LABEL}
      data-testid="starter-prompts-editor"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-base font-semibold">{STARTER_PROMPTS_LABEL}</h3>
          <p className="text-xs text-base-content/60">{STARTER_PROMPTS_TOOLTIP}</p>
        </div>
        <div className="flex items-center gap-2">
          <span className="badge badge-sm badge-ghost" data-testid="starter-prompts-mode">
            {isSet ? (effective.length === 0 ? 'Custom (empty)' : 'Custom') : 'Defaults'}
          </span>
          {isSet ? (
            <button type="button" className="btn btn-ghost btn-xs" disabled={disabled} data-testid="starter-prompts-reset" onClick={onResetDefaults}>
              Reset to defaults
            </button>
          ) : null}
          {effective.length > 0 ? (
            <button type="button" className="btn btn-ghost btn-xs text-error" disabled={disabled} data-testid="starter-prompts-clear" onClick={() => { setEditingIndex(null); setEditingValue(''); commitList([]) }}>
              Clear all
            </button>
          ) : null}
        </div>
      </div>

      {effective.length === 0 ? (
        <p className="rounded-box border border-dashed border-base-300 px-3 py-2 text-xs text-base-content/60" data-testid="starter-prompts-empty">
          No starter prompts configured. Empty chats for this agent will show none until you add one or reset to defaults.
        </p>
      ) : (
        <ul className="space-y-2" data-testid="starter-prompts-list">
          {effective.map((prompt, index) => (
            <li key={`${index}-${prompt.slice(0, 24)}`} className="flex flex-wrap items-start gap-2 rounded-box border border-base-300 bg-base-100 px-3 py-2" data-testid="starter-prompt-row">
              {editingIndex === index ? (
                <div className="flex flex-1 flex-col gap-2">
                  <textarea className="textarea textarea-bordered textarea-sm w-full" rows={2} aria-label={`Edit starter prompt ${index + 1}`} data-testid="starter-prompt-edit-input" value={editingValue} disabled={disabled} onChange={(e) => setEditingValue(e.target.value)} />
                  <div className="flex gap-2">
                    <button type="button" className="btn btn-primary btn-xs" disabled={disabled} data-testid="starter-prompt-save-edit" onClick={saveEdit}>Save</button>
                    <button type="button" className="btn btn-ghost btn-xs" disabled={disabled} onClick={() => { setEditingIndex(null); setEditingValue(''); setValidationError(null) }}>Cancel</button>
                  </div>
                </div>
              ) : (
                <>
                  <span className="flex-1 break-words text-sm" data-testid="starter-prompt-text">{prompt}</span>
                  <div className="flex shrink-0 items-center gap-1">
                    <button type="button" className="btn btn-ghost btn-xs" aria-label={`Move starter prompt ${index + 1} up`} data-testid="starter-prompt-up" disabled={disabled || index === 0} onClick={() => handleMove(index, -1)}>Up</button>
                    <button type="button" className="btn btn-ghost btn-xs" aria-label={`Move starter prompt ${index + 1} down`} data-testid="starter-prompt-down" disabled={disabled || index === effective.length - 1} onClick={() => handleMove(index, 1)}>Down</button>
                    <button type="button" className="btn btn-ghost btn-xs" aria-label={`Edit starter prompt ${index + 1}`} data-testid="starter-prompt-edit" disabled={disabled} onClick={() => startEdit(index)}>Edit</button>
                    <button type="button" className="btn btn-ghost btn-xs text-error" aria-label={`Remove starter prompt ${index + 1}`} data-testid="starter-prompt-remove" disabled={disabled} onClick={() => handleRemove(index)}>Remove</button>
                  </div>
                </>
              )}
            </li>
          ))}
        </ul>
      )}

      <div className="flex gap-2">
        <input type="text" className="input input-bordered input-sm flex-1" placeholder="Add a starter prompt..." aria-label="New starter prompt" data-testid="starter-prompt-add-input" value={draftPrompt} disabled={disabled} onChange={(e) => { setDraftPrompt(e.target.value); if (validationError) setValidationError(null) }} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleAdd() } }} />
        <button type="button" className="btn btn-primary btn-sm" disabled={disabled} data-testid="starter-prompt-add" onClick={handleAdd}>Add</button>
      </div>
      {validationError ? <p className="text-xs text-error" role="alert">{validationError}</p> : null}
    </section>
  )
}
