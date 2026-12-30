import { catalogPickerLabel } from './agentRoles'

/**
 * Visible recipe rows for the agent editor's blueprint chooser.
 *
 * A friendly name stays a friendly name when it is unique. A repeated name
 * keeps that name and adds the catalog's own kind, source, and a short
 * description. The canonical id is appended only when those fields still
 * collide, and it is never renamed.
 */
export interface BlueprintChooserSource {
  id: string
  name?: string | null
  role?: string | null
  description?: string | null
  kind?: string | null
  source?: string | null
  seat_kind?: string | null
  seat_source?: string | null
}

export interface BlueprintChooserOption {
  id: string
  label: string
  /** Extra catalog text the filter may match. It is not a second label. */
  keywords: string
}

function clip(value: string | null | undefined, max: number): string {
  const text = (value || '').replace(/\s+/g, ' ').trim()
  if (text.length <= max) return text
  return text.slice(0, max).trimEnd()
}

function hint(item: BlueprintChooserSource): string {
  return [item.seat_kind || item.kind, item.seat_source || item.source, clip(item.description, 48)]
    .map((part) => (part || '').trim())
    .filter(Boolean)
    .join(' · ')
}

export function blueprintChooserOptions(items: readonly BlueprintChooserSource[]): BlueprintChooserOption[] {
  const rows = items.map((item) => {
    const friendly = catalogPickerLabel(item)
    return { item, friendly, hint: hint(item) }
  })
  const friendlyCount = new Map<string, number>()
  for (const row of rows) {
    friendlyCount.set(row.friendly, (friendlyCount.get(row.friendly) ?? 0) + 1)
  }
  const labelled = rows.map((row) => {
    const collided = (friendlyCount.get(row.friendly) ?? 0) > 1
    const label = collided && row.hint ? `${row.friendly} · ${row.hint}` : row.friendly
    return { id: row.item.id, label, keywords: `${row.hint} ${row.item.id}`.trim() }
  })
  const labelCount = new Map<string, number>()
  for (const row of labelled) {
    labelCount.set(row.label, (labelCount.get(row.label) ?? 0) + 1)
  }
  return labelled.map((row) => {
    if ((labelCount.get(row.label) ?? 0) < 2) return row
    return { ...row, label: `${row.label} · ${row.id}` }
  })
}
