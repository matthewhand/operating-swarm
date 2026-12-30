/**
 * #795 / #1249 / #1827 — the one provider-icon resolver for the routing surfaces.
 *
 * LLM vendors resolve through the **backend catalogue**
 * (`GET /v1/providers/catalog/` → `lib/providerVendors.ts`), so a vendor's mark
 * is a fact about the vendor, not a row in this file. What stays here is the
 * part that is *not* a vendor list:
 *
 *   - remote **harness kinds** (Hermes, OpenWebUI, n8n, …) — a different
 *     vocabulary: which harness an agent is wired to, not who serves a model.
 *     They are seat-kind chrome with no catalogue row and never will have one.
 *   - the seat-kind fallbacks (`team`, `cli`) and the generic `api` glyph.
 *
 * #1827 deleted this file's `PROVIDER_KEYS` LLM section (19 slugs) and
 * `components/icons/ProviderIcons.tsx`'s `PROVIDER_BRANDS` (26 slugs). They
 * overlapped on 13 slugs, 6 resolved only in one, 18 only in the other, and no
 * test asserted they agreed. Two tables for one vocabulary is the bug; the
 * catalogue is the table now.
 *
 * Every rendered icon is stamped `data-provider-icon=<resolved key>` so tests and
 * CSS can key off the concrete provider. A slug nobody declares resolves to the
 * catalogue's stated fallback and renders a real generic glyph — never a broken
 * image, never an empty box.
 *
 * Icon ownership, from #1813: provider marks are legal on **provider chrome
 * only**. This module must never be reached from an agent avatar; avatars are
 * blob-theme only, and a brand derived from an agent's model string is exactly
 * the auto-mapping #1813 forbids.
 */
import type { ComponentType, ReactNode } from 'react'
import {
  Bot,
  Brain,
  Boxes,
  Globe,
  Hash,
  Layers,
  MessageSquare,
  Terminal,
  TerminalSquare,
  Users,
  Workflow,
} from 'lucide-react'

import {
  FALLBACK_BRAND,
  providerIconComponentFor,
  type ProviderIconProps,
} from '../components/icons/ProviderIcons'

import {
  EMPTY_VENDOR_CATALOG,
  type ProviderVendorCatalog,
  vendorIconKey,
} from './providerVendors'

import type { RoutingSeatKind } from '../lib/routingPath'

export type ProviderIconKey =
  | 'anthropic'
  | 'openai'
  | 'google'
  | 'ollama'
  | 'groq'
  | 'mistral'
  | 'openrouter'
  | 'deepseek'
  | 'xai'
  | 'opencode'
  | 'meta'
  | 'litellm'
  | 'herdr'
  | 'omb'
  | 'hermes'
  | 'openwebui'
  | 'flowise'
  | 'n8n'
  | 'rakazo'
  | 'swarm'
  | 'trueforge'
  | 'anythingllm'
  | 'slack'
  | 'team'
  | 'cli'
  | 'api'

/**
 * Seat chrome that is **not** an inference vendor.
 *
 * Remote harness kinds (which remote an agent is wired to) and the coding-agent
 * seats. A superset of `REMOTE_KIND_LABELS`, and deliberately *not*
 * vendor-shaped: a harness is not someone who serves a model, so a catalogue row
 * for it would be a category error, and `opencode` resolves to its mark through
 * a disabled catalogue row because it *is* an agent product rather than an
 * endpoint. Either way this table holds seat chrome, not vendors — it is the
 * only list left here and it cannot answer "which vendors exist".
 *
 * #1813: nothing in this table may be reached from an agent avatar.
 */
const SEAT_CHROME_KEYS: Record<string, ProviderIconKey> = {
  hermes: 'hermes',
  anythingllm: 'anythingllm',
  openwebui: 'openwebui',
  flowise: 'flowise',
  n8n: 'n8n',
  omb: 'omb',
  openmousbot: 'omb',
  openmausbot: 'omb',
  openmous: 'omb',
  rakazo: 'rakazo',
  rakezo: 'rakazo',
  herdr: 'herdr',
  swarm: 'swarm',
  'open-swarm': 'swarm',
  trueforge: 'trueforge',
  slack: 'slack',
}

export interface ProviderIconInput {
  seatKind: RoutingSeatKind
  /** Provider / harness id (e.g. `herdr`, `anthropic`). */
  providerId?: string
  /**
   * Model id. **Accepted and ignored** on purpose.
   *
   * The old resolver pattern-matched this to pick a brand, which is how a
   * provider mark leaks onto an agent avatar — #1813 rules that out. Keeping
   * the prop means an existing call site compiles unchanged while the brand can
   * only come from a provider id or the catalogue.
   */
  modelId?: string
  className?: string
  /**
   * The backend vendor catalogue. Optional so a caller that has not fetched it
   * degrades to the seat-kind glyph rather than to a guess: with no catalogue
   * there is no vendor mark to be had, and inventing one from a model string is
   * the auto-mapping #1813 rules out.
   */
  catalog?: ProviderVendorCatalog | null
}

/**
 * Resolve the semantic icon key for a seat/provider/model triple.
 *
 * Order: remote harness kind → catalogue vendor → seat-kind fallback. A model id
 * is *not* consulted for a vendor brand. It used to be — the old resolver
 * pattern-matched `claude` / `gpt-` in a model string — and that is precisely how
 * a provider brand leaks onto an avatar. The catalogue's `model_prefixes` serve
 * the model *palette* grouping instead, where a heading is what is wanted.
 */
export function providerIconKey({
  seatKind,
  providerId,
  catalog,
}: ProviderIconInput): ProviderIconKey {
  const key = (providerId || '').trim().toLowerCase()

  if (key) {
    const harness = SEAT_CHROME_KEYS[key]
    if (harness) return harness
    // A harness id with a qualifier (`herdr:box-2`) still names its harness.
    const viaHead = SEAT_CHROME_KEYS[key.split(/[\s_:-]/)[0]]
    if (viaHead) return viaHead
    if (catalog) {
      const fallbackKey = catalog.icon_fallback ?? FALLBACK_BRAND
      const brand = vendorIconKey(catalog, key)
      if (brand !== fallbackKey) return brand as ProviderIconKey
    }
  }

  if (seatKind === 'team') return 'team'
  if (seatKind === 'cli') return 'cli'

  return (catalog?.icon_fallback ?? FALLBACK_BRAND) as ProviderIconKey
}

/**
 * Seat-kind glyphs — the marks for seat chrome that has no brand component:
 * remote harness kinds and the seat-kind fallbacks.
 *
 * There is deliberately no *brand* table here. `providerIconKey` already returns
 * the catalogue's `icon_key`, and `providerIconComponentFor` maps a key to a
 * component, so a brand needs no row of its own. That is the whole collapse of
 * the two tables this ticket removed: the brand half used to be written out
 * twice, once here and once in `icons/ProviderIcons.tsx`, and the two copies
 * disagreed on 6 slugs while agreeing on 13 and with 18 more that existed in
 * neither.
 */
const SEAT_GLYPHS: Partial<Record<ProviderIconKey, ComponentType<ProviderIconProps>>> = {
  herdr: Terminal,
  omb: Bot,
  hermes: MessageSquare,
  openwebui: Globe,
  flowise: Workflow,
  n8n: Workflow,
  rakazo: Layers,
  swarm: Users,
  trueforge: Boxes,
  anythingllm: Brain,
  slack: Hash,
  team: Users,
  cli: TerminalSquare,
}

/**
 * The component for a resolved key. Always a component.
 *
 * A brand key goes straight to `providerIconComponentFor`, which answers with the
 * neutral mark for a key it does not recognise — so a catalogue row naming a
 * glyph nobody drew renders the fallback, not a blank box and not a crash.
 */
function glyphFor(key: ProviderIconKey): ComponentType<ProviderIconProps> {
  return SEAT_GLYPHS[key] ?? providerIconComponentFor(key)
}

/**
 * Render the resolved provider glyph.
 *
 * Always an `<svg>`: `glyphFor` falls through to `providerIconComponentFor`,
 * which answers with the neutral mark for a key nobody drew, so there is no code
 * path that produces a missing or broken image.
 */
export function getProviderIcon({
  seatKind,
  providerId,
  className,
  catalog,
}: ProviderIconInput): ReactNode {
  const key = providerIconKey({ seatKind, providerId, catalog })
  const Glyph = glyphFor(key)
  return (
    <Glyph
      className={className}
      aria-hidden="true"
      data-provider-icon={key}
    />
  )
}

export { EMPTY_VENDOR_CATALOG }