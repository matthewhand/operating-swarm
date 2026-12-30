/**
 * The pinned pool has no capsule of its own; the tiles carry the grouping.
 *
 * `.os-fav-grid` drew a 1px dashed stroke around the whole pinned pool, so the
 * box read as a bordered panel with a border *and* a fill competing inside it.
 * The tiles' hover/active/drop fills were a 12% neutral wash — legible as long
 * as the stroke was there to anchor them, and much less legible once it is
 * gone, particularly in the light scheme where a low-alpha wash over
 * `--color-base-100` has the least contrast to work with.
 *
 * So this is not one deletion. The contract is: no stroke on the pool, a fill
 * that carries selection on its own, and a visible focus ring on the tile —
 * the tile is a focusable row, and criterion 2 named focus explicitly. Nothing
 * in the sheet had a `:focus-visible` rule for it.
 *
 * Everything here is a PARSED read, not a needle: `index.css` declares
 * `background` in hundreds of rules and a `toContain('border: none')` would
 * pass on any of them.
 */
import { describe, expect, it } from 'vitest'
import {
  declaration,
  declarationIn,
  declarations,
  readCssSource,
  ruleBodies,
  selectors,
} from '../../lib/__tests__/helpers/cssRules'

const css = () => readCssSource()

/** `border: none` / `border-width: 0` / an absent declaration all read as "no stroke". */
function strokeFree(value: string | undefined): boolean {
  return value === undefined || value === 'none' || /^0(px)?$/.test(value)
}

describe('pinned pool carries grouping on its tiles, not on a border', () => {
  it('the pool itself declares no stroke', () => {
    const sheet = css()
    expect(strokeFree(declaration(sheet, '.os-fav-grid', 'border'))).toBe(true)
    expect(strokeFree(declaration(sheet, '.os-fav-grid', 'border-width'))).toBe(true)
  })

  it('ultra-compact does not reintroduce a stroke in a container or media block', () => {
    // `.os-agent-sidebar--avatar-only .os-fav-grid` re-declares the grid for
    // the 1fr column. A border smuggled in there is exactly how the dashed
    // capsule survived into avatar-only mode in the first place.
    expect(
      declarationIn(css(), '.os-agent-sidebar--avatar-only .os-fav-grid', 'border', '.os-agent-sidebar--avatar-only'),
    ).toBeUndefined()
  })

  it('the collapsed no-pins variant stays borderless', () => {
    expect(declaration(css(), '.os-fav-grid--bare', 'border')).toBe('none')
  })

  it('selection is now carried by the fill, not by a border colour', () => {
    const sheet = css()
    // The old guard was `border-color` on `.os-fav-grid--active` — the thing
    // being removed. Selection must have a fill instead, or a selected pin
    // becomes invisible.
    expect(declaration(sheet, '.os-fav-grid--active', 'border-color')).toBeUndefined()
    const fill = declaration(sheet, '.os-fav-grid--active', 'background')
    expect(fill).toBeTruthy()
    expect(fill).not.toBe('transparent')
    // The pool's active fill is tinted with the selection hue, not the neutral
    // wash the tiles use. Neutral-on-neutral is what made the old stroke load-
    // bearing: the pool and the pin inside it were the same colour family, so
    // without a hue difference "this pool is the drop target" is not readable.
    expect(fill).toContain('var(--color-primary)')
  })

  it('every tile state has a fill strong enough to read without the stroke', () => {
    const sheet = css()
    const wash = declaration(sheet, '.os-fav-tile:hover', 'background')
    expect(wash).toBeTruthy()
    // hover, active and drop are ONE grouped rule, so the selector list is what
    // proves all three are covered — reading them separately would read the
    // dark-scheme `.os-fav-tile--active` override instead.
    const grouped = selectors(sheet).find((s) => s.includes('.os-fav-tile:hover'))
    expect(grouped).toBeTruthy()
    expect(grouped).toContain('.os-fav-tile--active')
    expect(grouped).toContain('.os-fav-tile--drop')
    // …and the wash is no longer the 12% that leaned on the stroke.
    //
    // The UPPER bound is not this test's to set. The pin wash is one of three
    // inputs to the surface a role badge composites onto, and
    // `src/__tests__/RoleBadgeContrastD3.test.ts` requires 4.5:1 against every
    // role's own text colour in both schemes. That guard fails at 18% (light
    // `support` 4.49:1), so the shipped value is 17% — measured, not guessed.
    // This assertion only pins the lower half: the wash must be meaningfully
    // stronger than the 12% it replaced. The contrast guard owns the ceiling.
    const alpha = /(\d+)%/.exec(wash ?? '')
    expect(alpha, `expected a percentage in "${wash}"`).toBeTruthy()
    expect(Number(alpha?.[1])).toBeGreaterThanOrEqual(16)
  })

  it('a drop target still reads as a drop target, not as a selected pin', () => {
    // The tiles share one fill across three states, so the drop affordance has
    // to come from somewhere else. It does: an inset top rule in the selection
    // hue. Removing the pool stroke must not have cost this one.
    //
    // Scanned across EVERY body, not just the first: `.os-fav-tile--drop`
    // appears in the shared fill rule AND in its own drop rule, and
    // `declaration()` returns the first.
    const dropShadow = ruleBodies(css(), '.os-fav-tile--drop')
      .map((body) => declarations(body)['box-shadow'])
      .find((value) => value !== undefined)
    expect(dropShadow).toBeTruthy()
    expect(dropShadow).toContain('var(--color-primary)')
  })

  it('a focusable pin has a focus ring', () => {
    const ring = declaration(css(), '.os-fav-tile:focus-visible', 'outline')
    expect(ring).toBeTruthy()
    // `outline`, never `border`: a border would change the box and reflow the
    // whole grid on every Tab.
    expect(declaration(css(), '.os-fav-tile:focus-visible', 'border')).toBeUndefined()
    // A selection colour, never a role colour — AGENTS.md confines role hue to
    // `.os-agent-role-badge`.
    expect(ring).toContain('var(--color-primary)')
  })

  it('the ultra-compact SECTION capsule is untouched — a different rule', () => {
    // The pinned pool and the section capsules shared a declaration, which is
    // how they were mistaken for one rule. They are two, and only one of them
    // is being removed: avatar-only mode hides the section headers, so those
    // capsules are the only thing keeping the rows from blending into a stream.
    expect(declaration(css(), '.os-agent-sidebar--avatar-only .os-rail-section--grouped', 'border')).toBeTruthy()
  })
})
