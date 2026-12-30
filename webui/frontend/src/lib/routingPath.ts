/**
 * Navbar routing path (REQ-200).
 *
 * One control joins agent → model → effort. Effort is parsed from discovered
 * model ids (suffix low/medium/high) — never invented, never "You"/"Default".
 */
import type { SeatKindName } from './api/types'

export const EFFORT_TOKENS = ['low', 'medium', 'high'] as const
export type EffortToken = (typeof EFFORT_TOKENS)[number]

/** Mystery labels removed from routing pills — never show these. */
export const HIDDEN_ROUTING_LABELS = new Set(['you', 'default'])

export const ROUTING_PATH_SEP = ' / '

/**
 * The seat a routing pill points at. Team seats route through the same picker —
 * the member is the agent — so the set is exactly what a catalog row publishes
 * as `seat_kind`, which is the canonical vocabulary plus `blueprint`. Aliased
 * rather than relisted: five literals written twice is two vocabularies.
 */
export type RoutingSeatKind = SeatKindName

export type RoutingDimension = 'agent' | 'model' | 'effort'

export interface ModelFamily {
  base: string
  efforts: EffortToken[]
  ids: string[]
}

export interface RoutingPath {
  agent: string
  model: string
  modelBase: string
  effort: EffortToken | null
}

export function isEffortToken(value: string): value is EffortToken {
  return (EFFORT_TOKENS as readonly string[]).includes(value.trim().toLowerCase())
}

export function isHiddenRoutingLabel(label: string): boolean {
  return HIDDEN_ROUTING_LABELS.has(label.trim().toLowerCase())
}

export function displayableModels(models: Iterable<string>): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of models) {
    const id = raw.trim()
    if (!id || isHiddenRoutingLabel(id) || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

export function parseModelEffort(modelId: string): {
  base: string
  effort: EffortToken | null
} {
  const trimmed = modelId.trim()
  if (!trimmed) return { base: '', effort: null }
  const parts = trimmed.split('-')
  if (parts.length < 2) return { base: trimmed, effort: null }
  const last = parts[parts.length - 1].toLowerCase()
  if (isEffortToken(last)) {
    return { base: parts.slice(0, -1).join('-'), effort: last }
  }
  return { base: trimmed, effort: null }
}

export function composeModelId(base: string, effort: string | null | undefined): string {
  const trimmed = base.trim()
  if (!trimmed) return ''
  if (!effort || !isEffortToken(effort)) return trimmed
  return `${trimmed}-${effort}`
}

export function groupModelsByFamily(models: Iterable<string>): ModelFamily[] {
  const map = new Map<string, ModelFamily>()
  for (const id of displayableModels(models)) {
    const { base, effort } = parseModelEffort(id)
    const family = map.get(base) ?? { base, efforts: [], ids: [] }
    family.ids.push(id)
    if (effort && !family.efforts.includes(effort)) family.efforts.push(effort)
    map.set(base, family)
  }
  for (const family of map.values()) {
    family.efforts.sort((a, b) => EFFORT_TOKENS.indexOf(a) - EFFORT_TOKENS.indexOf(b))
  }
  return [...map.values()]
}

export function familyHasEffort(family: ModelFamily): boolean {
  return family.efforts.length > 0
}

export function defaultEffortForFamily(
  family: ModelFamily,
  preferred?: string | null,
): EffortToken | null {
  if (family.efforts.length === 0) return null
  const want = (preferred || '').trim().toLowerCase()
  if (isEffortToken(want) && family.efforts.includes(want)) return want
  if (family.efforts.includes('medium')) return 'medium'
  return family.efforts[0]
}

export function resolveComposedModel(
  models: Iterable<string>,
  desiredBase?: string | null,
  preferredEffort?: string | null,
): RoutingPath | null {
  const families = groupModelsByFamily(models)
  if (families.length === 0) return null
  const wanted = (desiredBase || '').trim()
  const family = (wanted && families.find((row) => row.base === wanted)) || families[0]
  const effort = defaultEffortForFamily(family, preferredEffort)
  const composed = composeModelId(family.base, effort)
  const existing = family.ids.find((id) => id === composed) || family.ids[0]
  const parsed = parseModelEffort(existing)
  return {
    agent: '',
    model: existing,
    modelBase: parsed.base,
    effort: parsed.effort,
  }
}

export function joinRoutingPath(parts: Array<string | null | undefined>): string {
  return parts
    .map((part) => (part || '').trim())
    .filter((part) => part && !isHiddenRoutingLabel(part))
    .join(ROUTING_PATH_SEP)
}

export function splitRoutingPath(path: string): string[] {
  return path
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean)
}

export function routingPathFromSelection(opts: {
  agent: string
  model?: string | null
  effort?: string | null
}): RoutingPath {
  const parsed = parseModelEffort(opts.model || '')
  const effortRaw = (opts.effort || parsed.effort || '').trim().toLowerCase()
  const effort = isEffortToken(effortRaw) ? effortRaw : parsed.effort
  return {
    agent: (opts.agent || '').trim(),
    model: (opts.model || '').trim(),
    modelBase: parsed.base,
    effort,
  }
}

export function routingFaceParts(path: RoutingPath, models: Iterable<string>): string[] {
  const parts = [path.agent]
  const families = groupModelsByFamily(models)
  if (families.length === 0) return parts.filter(Boolean)
  if (path.modelBase && !isHiddenRoutingLabel(path.modelBase)) parts.push(path.modelBase)
  const family = families.find((row) => row.base === path.modelBase)
  if (family && familyHasEffort(family) && path.effort) parts.push(path.effort)
  return parts.filter(Boolean)
}

/**
 * What effort a seat can bind, derived from the model ids that seat exposes.
 *
 * The composer control is provider-only, so agent config is where an operator
 * picks effort. That makes "which efforts exist" a shared fact rather than a
 * component's private guess: this reads the same discovered ids the routing chip
 * reads, so the config control and the chip cannot disagree about the options.
 *
 * `null` means the seat has no effort dimension at all — a control built from
 * this must not appear rather than appear disabled-for-everyone.
 */
export interface EffortBinding {
  /** Model base the variants belong to (never carries an effort suffix). */
  modelBase: string
  /** The effort currently in force: the remembered one when it exists. */
  effort: EffortToken
  /** Every effort discovered for this family, low → high. */
  variants: EffortToken[]
}

export function effortBindingForSeat(
  models: Iterable<string>,
  boundModel?: string | null,
  preferredEffort?: string | null,
): EffortBinding | null {
  const families = groupModelsByFamily(models)
  if (families.length === 0) return null
  const wanted = (boundModel || '').trim()
  const wantedBase = wanted ? parseModelEffort(wanted).base : ''
  const family = (wantedBase && families.find((row) => row.base === wantedBase)) || families[0]
  if (!family || !familyHasEffort(family)) return null
  // Same precedence the routing chip resolves with: the remembered effort wins,
  // then the effort the bound model id itself carries, then the family default.
  const effort = defaultEffortForFamily(
    family,
    preferredEffort || parseModelEffort(wanted).effort,
  )
  if (!effort) return null
  return { modelBase: family.base, effort, variants: [...family.efforts] }
}

/**
 * The route change an effort pick produces — byte-for-byte the change a
 * sibling model variant emits from the routing palette.
 *
 * One shape, one writer. Agent config has no private effort channel: it builds
 * this and hands it to the same routing binding, so a pick made on either
 * surface persists the same record, updates the same `?model=` channel, and
 * reports the same status line.
 */
export function effortRouteChange(opts: {
  agent: string
  binding: EffortBinding
  effort: EffortToken
  /** The model id the seat currently routes with (empty when none is bound). */
  boundModel: string
}): {
  changed: 'effort'
  agent: string
  model: string
  modelBase: string
  effort: EffortToken
  previous: RoutingPath
} {
  const { binding } = opts
  const bound = parseModelEffort(opts.boundModel)
  return {
    changed: 'effort',
    agent: opts.agent,
    model: composeModelId(binding.modelBase, opts.effort),
    modelBase: binding.modelBase,
    effort: opts.effort,
    previous: {
      agent: opts.agent,
      model: opts.boundModel,
      modelBase: bound.base || binding.modelBase,
      effort: binding.effort,
    },
  }
}
