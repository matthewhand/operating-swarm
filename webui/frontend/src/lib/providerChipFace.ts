/**
 * The closed composer chip: a provider BRAND ICON, plus the bound entity, plus
 * the provider's name where there is room and nothing else to name.
 *
 * Doctrine (user SoT 2026-09-30, with the composer's model/provider presentation
 * later narrowed to it):
 *
 * | tier        | provider icon | painted provider name | secondary                       |
 * | ----------- | ------------- | --------------------- | ------------------------------- |
 * | mobile      | yes           | no                    | agent, else model, else nothing |
 * | tablet      | yes           | no                    | agent, else model, else nothing |
 * | desktop     | yes           | only when unbound     | agent, else model, else nothing |
 *
 * The icon is the provider on every tier. The name is painted only when nothing
 * is bound: beside a model or agent it repeats a brand the glyph already carries
 * and very often the model name verbatim, which is what reading the chip as two
 * chips looks like. It is never lost — `providerName` rides along for the
 * accessible name and the tooltip, which is where an unpainted brand belongs.
 *
 * "agent" wins only for the two multi-agent seats: a team roster
 * (`seatKind: 'team'`) and a remote that exposes more than one nested agent.
 * Everything else shows the bound model, and an unbound seat shows nothing
 * beside the icon.
 *
 * Narrow viewports keep the readable label. The model is what the chip opens,
 * so hiding it on a phone removed the only word that said what the control
 * does; the pill's own flex budget and ellipsis (`max-width`, `min-width: 0`,
 * `truncatePillLabel`) are what keep it inside the viewport, which is the same
 * mechanism every other label on the chip uses and not a second breakpoint.
 *
 * Pure and tier-parameterized: the component passes the live tier from
 * `useViewportTier()`, so the rendered face and this module cannot drift, and
 * tests drive the tiers directly.
 *
 * Opaque transport ids (`run_*`) are handled by ONE owner — `remoteAgentLabels`
 * (row-level spelling, `run_4f2a9c` → `Agent 4f2a9c`) plus the pill's
 * paint-time backstop, which blanks a candidate before it gets here. This
 * module therefore never sees a raw id: it only has to refuse to promote a
 * group placeholder (`—`, `Agents`) to chip text.
 */
import type { RoutingSeatKind } from './routingPath'
import type { ResponsivePref, ViewportTier } from './responsivePrefs'
import type { ComposerProviderOption } from './composerPicker'
import { providerRowForSeat } from './composerPicker'

/**
 * Which tiers name the provider in full beside its icon — and only when there
 * is nothing else to name.
 *
 * The provider's job on the chip is to be recognisable, and a brand icon does
 * that on every tier, which is why the tiers below are read only in the
 * unbound case: with a bound model or agent beside it, printing the provider's
 * name repeats a brand the icon already carries and the model name usually
 * repeats in full (`grok` beside `grok-4.6`). With nothing bound there is no
 * second name to collide with, so the wider desktop row says which provider the
 * seat is on — icon and word, not a bare glyph to guess at.
 */
export const PROVIDER_CHIP_LABEL_TIERS: ResponsivePref<boolean> = {
  mobile: false,
  tablet: false,
  desktop: true,
}

/**
 * Rendered density, stamped on the pill as `data-chip-density` so CSS styles
 * the exact face the module computed (one source of truth, no media-query
 * second opinion). `icon` is the unbound face; `model` / `agent` are icon plus
 * the bound entity; `label` is the unbound desktop face.
 */
export type ProviderChipDensity = 'icon' | 'model' | 'agent' | 'label'

export interface ProviderChipInput {
  tier: ViewportTier
  seatKind: RoutingSeatKind
  /** Full provider label — the row the chip's own picker would select. */
  providerLabel?: string | null
  /** Label of the current binding (a team member, a remote, a CLI). */
  agentLabel?: string | null
  /** Label of the bound model (CLI model, API profile, remote nested agent). */
  modelLabel?: string | null
  /** #1812 — how many nested agents the current remote exposes (>1 ⇒ a team). */
  remoteAgentCount?: number
}

export interface ProviderChipFace {
  density: ProviderChipDensity
  /**
   * Painted provider text. Empty at every tier once anything is bound beside
   * it — the brand icon carries the provider there, and a provider name next to
   * a model name that already contains the brand reads as two chips. The
   * provider's NAME is not lost: `providerName` below is always resolved and is
   * what the pill's accessible name and tooltip carry.
   */
  providerText: string
  /** Agent/model text beside the icon; empty when nothing is bound. */
  secondaryText: string
  secondaryKind: 'agent' | 'model' | null
  /**
   * The provider's accessible name, at every tier and in every face.
   *
   * The painted text is the operator's label; this is the name a screen reader
   * announces and a hover tooltip shows, so the brand never disappears from the
   * control just because it stopped being spelled out beside the model. It is
   * never painted next to `secondaryText` when the two would say the same thing.
   */
  providerName: string
}

/**
 * Group placeholders, not bindings. #757 already refused to show `—` /
 * `Agents` on the closed pill; the chip must not promote them to secondary
 * text either, or a multi-agent seat would show "Agents" as its agent.
 */
const PLACEHOLDERS = new Set([
  '—',
  '–',
  '-',
  'agents',
  'models',
  'model',
  'team',
  'teams',
  'remote',
  'cli',
  'api',
  'none',
  'n/a',
  'undefined',
  'null',
])

function chipText(raw: string | null | undefined): string {
  const text = (raw ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return ''
  return PLACEHOLDERS.has(text.toLowerCase()) ? '' : text
}

/** #1812 — is this seat one of the two multi-agent seats the doctrine names? */
export function isMultiAgentSeat(input: {
  seatKind: RoutingSeatKind
  remoteAgentCount?: number
}): boolean {
  if (input.seatKind === 'team') return true
  return input.seatKind === 'remote' && (input.remoteAgentCount ?? 0) > 1
}

/**
 * The closed-chip face for one tier. A provider label equal to the secondary
 * is dropped rather than printed twice (a team member that happens to be the
 * provider's own name must not read as two chips).
 */
export function providerChipFace(input: ProviderChipInput): ProviderChipFace {
  const { tier, seatKind } = input
  const provider = chipText(input.providerLabel)
  const agent = chipText(input.agentLabel)
  const model = chipText(input.modelLabel)
  const multiAgent = isMultiAgentSeat({ seatKind, remoteAgentCount: input.remoteAgentCount })

  // What rides beside the icon on every tier: the bound agent for a multi-agent
  // seat, else the bound model, else nothing.
  let secondaryKind: 'agent' | 'model' | null = null
  let secondaryText = ''
  if (multiAgent && agent) {
    // A team seat's binding IS its member, so the member is the agent. A
    // remote's binding is the remote itself (the provider), so the nested
    // agent — the model dimension for remotes — is what a multi-agent remote
    // shows as its agent.
    secondaryKind = 'agent'
    secondaryText = seatKind === 'team' ? agent : model
  } else if (model) {
    secondaryKind = 'model'
    secondaryText = model
  }
  if (!secondaryText) secondaryKind = null

  // The provider's name is resolved at every tier — it is the accessible name
  // and the tooltip, whether or not it is painted.
  const providerName = provider

  // A provider name is painted only where there is room AND nothing else to
  // name. Beside a bound agent/model it repeats a brand the icon already
  // carries, and usually repeats the model name verbatim (`grok` / `grok-4.6`),
  // which is the redundancy this face exists to remove. Unbound, the desktop row
  // has the room and no second name to collide with, so it says which provider
  // the seat is on instead of leaving a bare glyph to interpret.
  const providerText =
    !secondaryText && PROVIDER_CHIP_LABEL_TIERS[tier] && provider !== secondaryText
      ? provider
      : ''
  const density: ProviderChipDensity = providerText
    ? 'label'
    : secondaryKind === 'agent'
      ? 'agent'
      : secondaryKind === 'model'
        ? 'model'
        : 'icon'

  return { density, providerText, secondaryText, secondaryKind, providerName }
}

/**
 * #1812 — resolve the full provider label for the current seat out of the
 * composer's own provider list, so the chip names exactly the row its picker
 * selects.
 *
 * Returns the matched row's label, or `''` when the list has no row for this
 * seat. It deliberately never invents one: a bare binding id is a machine
 * handle, and echoing it would be the exact defect the chip's opaque-id
 * backstop exists to prevent. The caller composes the fallback chain (row →
 * agent label → seat placeholder).
 */
export function providerRowLabelForSeat(
  providers: readonly ComposerProviderOption[],
  seatKind: RoutingSeatKind,
  bindingId: string,
): string {
  // One definition of "which provider row is this seat's", shared with the
  // composer that opens the model stage on it.
  return providerRowForSeat(providers, seatKind, bindingId)?.label ?? ''
}
