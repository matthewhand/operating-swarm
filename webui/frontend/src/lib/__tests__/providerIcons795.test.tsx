/**
 * #795 — the composer routing pill is an icon button on mobile.
 *
 * On narrow viewports the joined text pill (`provider/model/effort`) ate
 * ~120px of a ~360px composer row. The pill now carries a provider icon
 * from one registry (`providerIcons.tsx`); on mobile the label+chevron are
 * hidden and the pill collapses to a compact circle around the icon. The
 * accessible name and title keep the full label for screen readers and
 * desktop hover.
 */
import { describe, expect, it } from 'vitest'
import { isValidElement } from 'react'
import type { ReactElement } from 'react'
import { getProviderIcon, providerIconKey } from '../providerIcons'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { VENDOR_CATALOG_FIXTURE } from './fixtures/vendorCatalog'

describe('#795 provider icon registry', () => {
  it('maps every declared remote kind to a stable icon key', () => {
    const kinds = [
      'hermes',
      'anythingllm',
      'openwebui',
      'flowise',
      'n8n',
      'omb',
      'openmousbot',
      'openmausbot',
      'rakazo',
      'herdr',
      'swarm',
      'trueforge',
    ]
    for (const kind of kinds) {
      const key = providerIconKey({ seatKind: 'remote', providerId: kind })
      // `expect` takes no message argument, so the kind has to be in the value
      // a failing assertion prints — otherwise 12 identical "expected truthy"
      // lines say nothing about which remote kind lost its glyph.
      expect({ kind, key }).toEqual({ kind, key: expect.any(String) })
      expect(key.length).toBeGreaterThan(0)
    }
  })

  it('maps common LLM providers', () => {
    for (const provider of [
      'anthropic',
      'openai',
      'google',
      'gemini',
      'ollama',
      'groq',
      'mistral',
      'openrouter',
      'deepseek',
    ]) {
      // #1827 the vendor marks come from the backend catalogue, so the resolver
      // is handed the catalogue rather than owning a slug table.
      expect(
        providerIconKey({
          seatKind: 'api',
          providerId: provider,
          catalog: VENDOR_CATALOG_FIXTURE,
        }),
      ).toBeTruthy()
    }
  })

  it('refuses to infer a provider brand from a model string', () => {
    // #1827 / #1813. This asserted the opposite: the resolver used to
    // pattern-match `claude` / `gpt-` in a model string and hand back a brand.
    // That is the auto-mapping #1813 rules out — it is how a provider mark ends
    // up on an agent avatar — so the replacement asserts the refusal, and the
    // catalogue's own `model_prefixes` serve palette grouping instead, where a
    // heading is what is wanted. The brands themselves are unchanged.
    expect(
      providerIconKey({
        seatKind: 'api',
        providerId: '',
        modelId: 'claude-3-5-sonnet',
        catalog: VENDOR_CATALOG_FIXTURE,
      }),
    ).toBe(VENDOR_CATALOG_FIXTURE.icon_fallback)
    expect(
      providerIconKey({
        seatKind: 'api',
        providerId: '',
        modelId: 'gpt-4o',
        catalog: VENDOR_CATALOG_FIXTURE,
      }),
    ).toBe(VENDOR_CATALOG_FIXTURE.icon_fallback)
    expect(
      providerIconKey({
        seatKind: 'api',
        providerId: '',
        modelId: 'gemini-2.0',
        catalog: VENDOR_CATALOG_FIXTURE,
      }),
    ).toBe(VENDOR_CATALOG_FIXTURE.icon_fallback)
    expect(
      providerIconKey({
        seatKind: 'api',
        providerId: '',
        modelId: 'llama3:8b',
        catalog: VENDOR_CATALOG_FIXTURE,
      }),
    ).toBe(VENDOR_CATALOG_FIXTURE.icon_fallback)
    // …and a provider id that *is* a brand still resolves, because the
    // catalogue says so.
    expect(
      providerIconKey({
        seatKind: 'api',
        providerId: 'claude',
        catalog: VENDOR_CATALOG_FIXTURE,
      }),
    ).toBe('anthropic')
    expect(
      providerIconKey({
        seatKind: 'api',
        providerId: 'gemini',
        catalog: VENDOR_CATALOG_FIXTURE,
      }),
    ).toBe('google')
    expect(
      providerIconKey({
        seatKind: 'api',
        providerId: 'llama',
        catalog: VENDOR_CATALOG_FIXTURE,
      }),
    ).toBe('meta')
  })

  it('has kind fallbacks: team, cli, api, and a last-resort icon', () => {
    expect(providerIconKey({ seatKind: 'team' })).toBe('team')
    expect(providerIconKey({ seatKind: 'cli', providerId: 'grok' })).toBeTruthy()
    expect(providerIconKey({ seatKind: 'api' })).toBe('api')
    expect(providerIconKey({ seatKind: 'api', providerId: 'unknown-thing' })).toBe('api')
    // With a catalogue in hand, an undeclared provider still lands on the
    // catalogue's stated fallback rather than on a guessed brand.
    expect(
      providerIconKey({
        seatKind: 'api',
        providerId: 'unknown-thing',
        catalog: VENDOR_CATALOG_FIXTURE,
      }),
    ).toBe(VENDOR_CATALOG_FIXTURE.icon_fallback)
  })

  it('getProviderIcon returns an svg stamped with the icon key', () => {
    // `getProviderIcon` returns a JSX element, so the props ARE the contract —
    // rendering it only to read the DOM back adds a container query and hides
    // which of the two props actually carried the key.
    const icon = getProviderIcon({ seatKind: 'remote', providerId: 'herdr', className: 'w-4 h-4' })
    expect(isValidElement(icon)).toBe(true)
    const props = (icon as ReactElement<Record<string, unknown>>).props
    expect(props['data-provider-icon']).toBe('herdr')
    expect(props.className).toBe('w-4 h-4')
    // The glyph is decorative next to the pill's own text, so it is hidden from
    // assistive tech rather than read as an unlabelled graphic.
    expect(props['aria-hidden']).toBe('true')
  })
})

describe('#795 mobile icon-button pill', () => {
  const css = readFileSync(
    join(__dirname, '..', '..', 'index.css'),
    'utf8',
  )

  /**
   * The mobile face is ONE rule, keyed off the density `lib/providerChipFace`
   * computed and `NavbarRoutingPicker` stamped — not off a width guess.
   *
   * `#795` originally expressed it as `@media (max-width: 40rem)`, and `#1812`
   * moved the decision into the component (icon only below 640px) and stamped
   * the result as `data-chip-density`. Keeping both meant two opinions: the
   * query said `max-width: 40rem` (≤640px) while the `#833` tier the component
   * reads ends at 639px, so at exactly 640px CSS collapsed a tablet chip the
   * component had declared `tablet`. The query is gone and this is the only
   * place the mobile face is defined, which is what these assert.
   */
  const ICON_FACE = ".os-routing-pill[data-chip-density='icon']"

  it('the composer pill collapses to an icon circle on narrow viewports', () => {
    const face = css.slice(css.indexOf(`${ICON_FACE} {`))
    const block = face.slice(0, face.indexOf('\n}\n'))
    expect(block).toContain('width: 1.85rem')
    expect(block).toContain('min-width: 1.85rem')
    expect(block).toMatch(/border-radius:\s*9999px/)
    expect(block).toMatch(/justify-content:\s*center/)
    // The composer's own chip still declares the height and font budget.
    expect(css).toMatch(/\.os-composer \.os-routing-pill \{[^}]*height: 1\.85rem[^}]*\}/)
  })

  it('no width query re-derives the chip face beside the computed density', () => {
    // The regression this guards is a second, width-based opinion, so assert
    // its absence rather than any particular value.
    for (const query of css.match(/@media \([^)]*\)\s*\{[\s\S]*?\n\}\n/g) ?? []) {
      expect(query).not.toMatch(/\.os-composer \.os-routing-pill\b/)
    }
  })

  it('the label and chevron are hidden on mobile, the icon shown', () => {
    const hidden = css.slice(css.indexOf(`${ICON_FACE} .os-routing-pill__label`))
    const block = hidden.slice(0, hidden.indexOf('\n}\n'))
    expect(block).toContain('.os-routing-pill__label')
    expect(block).toContain('.os-routing-pill__secondary')
    expect(block).toContain('.os-routing-pill__chevron')
    expect(block).toMatch(/display:\s*none/)
    // The glyph is centred with no inline gap: the composer's icon margin is a
    // longhand of `margin` at equal specificity, so it has to be cancelled by
    // a rule that comes later or the circle is off-centre.
    expect(css).toMatch(
      /\.os-composer \.os-routing-pill\[data-chip-density='icon'\] \.os-routing-pill__icon \{\s*margin:\s*0;/,
    )
  })

  it('the pill source renders the icon span and keeps aria naming', () => {
    const src = readFileSync(
      join(__dirname, '..', '..', 'components', 'NavbarRoutingPicker.tsx'),
      'utf8',
    )
    expect(src).toContain('os-routing-pill__icon')
    expect(src).toMatch(/getProviderIcon\(/)
    // Accessibility: the full label survives as aria-label/title on mobile.
    expect(src).toMatch(/aria-label=\{/)
    expect(src).toMatch(/title=\{/)
  })
})
