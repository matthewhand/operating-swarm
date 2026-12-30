import { useState } from 'react'
import { ModelSelect } from './ModelSelect'

const CUSTOM_OPTION = '__exact_model__'

export function validExactModelId(value: string): boolean {
  return value.length > 0 && value.length <= 255 && !/[\s\u0000-\u001f\u007f]/.test(value)
    && !value.includes('${') && !/^(sk-|Bearer\s|gh[pousr]_|xox[baprs]-)/i.test(value)
}

/** Model choices use connection IDs; a custom slug is a separate request value. */
export function ApiExactModelPicker({ models, profile, custom, onProfile, onCustom }: {
  models: { id: string; label: string }[]
  profile: string
  custom: string
  onProfile: (id: string) => void
  onCustom: (slug: string) => void
}) {
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState('')
  const selected = custom ? CUSTOM_OPTION : models.some(row => row.id === profile) ? profile : ''
  const label = custom || models.find(row => row.id === selected)?.label || 'Provider default'
  return <span className="inline-flex min-w-0 flex-wrap items-center justify-end gap-1">
    <ModelSelect className="select select-ghost" aria-label="Model" label={label}
      value={selected} onChange={event => {
        const next = event.target.value
        if (next === CUSTOM_OPTION) { setValue(custom); setEditing(true) }
        else if (!next) { setEditing(false); onCustom('') }
        else { setEditing(false); onProfile(next) }
      }}>
      <option value="">Provider default</option>
      {models.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
      <option value={CUSTOM_OPTION}>{custom || 'Custom model ID…'}</option>
    </ModelSelect>
    {custom && !editing && <button type="button" className="btn btn-ghost btn-xs" onClick={() => { setValue(custom); setEditing(true) }} aria-label="Edit custom model ID">Edit</button>}
    {editing && <span className="inline-flex min-w-0 flex-wrap items-center gap-1">
      <input aria-label="Exact model ID" autoFocus className="input input-bordered input-xs max-w-full text-xs"
        value={value} placeholder="Exact upstream model ID" onChange={event => setValue(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); if (validExactModelId(value)) { onCustom(value); setEditing(false) } } }} />
      <button type="button" className="btn btn-xs" disabled={!validExactModelId(value)} onClick={() => { onCustom(value); setEditing(false) }}>Apply</button>
      <button type="button" className="btn btn-ghost btn-xs" onClick={() => setEditing(false)}>Cancel</button>
    </span>}
  </span>
}
