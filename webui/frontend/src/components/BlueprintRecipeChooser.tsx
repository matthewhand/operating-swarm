import { useId, useMemo, useState } from 'react'
import { blueprintChooserOptions, type BlueprintChooserSource } from '../lib/blueprintChooserLabel'
import RoleWiringSearchPicker from './RoleWiringSearchPicker'

export type BlueprintChooserStatus = 'loading' | 'error' | 'ready'

export interface BlueprintRecipeChooserProps {
  catalog: readonly BlueprintChooserSource[]
  /** Canonical recipe id already stored for this seat. */
  value: string
  /** Commit that id. Closing the list does not call this. */
  onChange: (id: string) => void
  status?: BlueprintChooserStatus
  errorMessage?: string
  /** Hide the visible label when the seat name already is the recipe. */
  showLabel?: boolean
}

/**
 * Searchable blueprint recipe control for the agent editor.
 *
 * The list is the existing in-dialog search picker. A body-portalled palette
 * is inert inside the editor's native dialog, so this does not invent a
 * second overlay. The stored value changes only when a row is chosen.
 */
export function BlueprintRecipeChooser({
  catalog,
  value,
  onChange,
  status = 'ready',
  errorMessage,
  showLabel = true,
}: BlueprintRecipeChooserProps) {
  const [open, setOpen] = useState(false)
  const buttonId = useId()
  const options = useMemo(() => blueprintChooserOptions(catalog), [catalog])
  const selected = options.find((option) => option.id === value)
  const ready = status === 'ready' && options.length > 0
  const text = selected?.label
    || (status === 'loading' ? 'Loading…' : value || 'Catalog unavailable')

  return (
    <div className="w-full flex flex-col gap-1">
      {showLabel ? (
        <label htmlFor={buttonId} className="text-sm font-medium">
          Blueprint
        </label>
      ) : null}
      <button
        id={buttonId}
        type="button"
        className="select w-full text-left"
        aria-label="Blueprint"
        aria-haspopup="dialog"
        data-testid="blueprint-recipe-trigger"
        data-recipe-id={value}
        disabled={!ready}
        onClick={() => setOpen(true)}
      >
        {text}
      </button>
      {status === 'error' ? (
        <p role="alert" className="text-xs text-error" data-testid="blueprint-recipe-error">
          {errorMessage || 'Catalog unavailable.'}
        </p>
      ) : null}
      {status === 'ready' && options.length === 0 ? (
        <p className="text-xs text-base-content/50" data-testid="blueprint-recipe-empty">
          Catalog unavailable.
        </p>
      ) : null}
      <RoleWiringSearchPicker
        isOpen={open && ready}
        label="Blueprint recipes"
        placeholder="Search recipes"
        emptyCatalogText="No recipes available."
        emptyMatchText="No matching recipes."
        testId="blueprint-recipe-picker"
        searchTestId="blueprint-recipe-search"
        emptyTestId="blueprint-recipe-nomatch"
        optionTestIdPrefix="blueprint-recipe-option"
        options={options}
        onPick={(id) => {
          if (!options.some((option) => option.id === id)) return
          onChange(id)
        }}
        onClose={() => setOpen(false)}
      />
    </div>
  )
}
