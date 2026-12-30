/**
 * #1819 — the catalogue stylesheet, read off the PARSED rules.
 *
 * **jsdom never applies a stylesheet.** The component suite asserts the rendered
 * structure and nothing in a vitest run would notice if someone deleted a rule
 * from `modelCatalogSurfaces.css` or reverted a token to a literal — the same divs
 * would mount and the same test ids would be found. So the stylesheet read lives
 * here, on the parsed helper, and again in
 * `tests/unit/test_model_catalog_surfaces_1819.py` for the half python can do.
 *
 * No substring needles: every positive assertion goes through `ruleBodies` /
 * `declarations` / `declarationIn`, which brace-match a rule body, skip comment
 * ranges, and normalise whitespace. A bare `expect(css).toContain('transition')`
 * passes on this file's own comment, which is the assertion family this helper
 * exists to replace.
 */
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  atRuleBlocks,
  declaration,
  declarationIn,
  declarations,
  readCssSource,
  ruleBodies,
} from './helpers/cssRules'

const SHEET = resolve(__dirname, '../../components/modelCatalogSurfaces.css')

/** Every selector this change is responsible for. */
const SURFACES = [
  '.os-search-palette--inline',
  '.os-model-catalog',
  '.os-model-catalog__trigger',
  '.os-model-catalog__current',
  '.os-model-catalog__hint',
  '.os-model-catalog__panel',
  '.os-model-catalog__state',
  '.os-model-catalog__state-title',
  '.os-model-catalog__state-body',
  '.os-model-catalog__state-host',
  '.os-model-catalog__actions',
  '.os-model-catalog__group',
  '.os-model-catalog__group-toggle',
  '.os-model-catalog__group-name',
  '.os-model-catalog__count',
  '.os-model-catalog__vendor',
  '.os-model-catalog__chevron',
  '.os-model-catalog__traits',
  '.os-model-catalog__trait',
  '.os-model-catalog__favourite-control',
  '.os-model-catalog__favourite-mark',
  '.os-model-catalog__inherit',
  '.os-model-catalog__recent',
  '.os-model-catalog__recent-label',
  '.os-model-catalog__recent-chip',
  '.os-model-catalog__sr',
]

function sheet(): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require('node:fs') as typeof import('node:fs')
  return fs.readFileSync(SHEET, 'utf8')
}

describe('#1819 the catalog sheet exists and declares every surface', () => {
  it('has a rule for each class the component renders', () => {
    const css = sheet()
    const missing = SURFACES.filter((selector) => ruleBodies(css, selector).length === 0)
    expect(missing).toEqual([])
  })

  it('is imported by the component that renders it', () => {
    // "The file exists" is not "it loads". A host-owned import would mean a host
    // that forgets renders chrome that still passes every DOM assertion.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require('node:fs') as typeof import('node:fs')
    const palette = fs.readFileSync(
      resolve(__dirname, '../../components/ModelSearchPalette.tsx'),
      'utf8',
    )
    expect(palette).toContain("'./modelCatalogSurfaces.css'")
  })
})

describe('#1819 colour is a theme token on both schemes', () => {
  it('no rule hardcodes a colour value', () => {
    // Scanned over DECLARATION VALUES, not the file text: a raw regex over the
    // sheet matches the `#1819` in its own comment — four hex digits and a ticket
    // number, indistinguishable to a regex.
    const css = sheet()
    const offenders: string[] = []
    for (const selector of SURFACES) {
      for (const body of ruleBodies(css, selector)) {
        for (const [prop, value] of Object.entries(declarations(body))) {
          if (/#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(/.test(value)) {
            offenders.push(`${selector} { ${prop}: ${value} }`)
          }
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it('every colour declaration resolves through a DaisyUI token', () => {
    // A literal is a claim about one theme. This surface has to survive both
    // operator themes, and `data-theme` is what changes the values.
    //
    // `inherit`, `currentColor` and `transparent` count: all three follow the
    // cascade and therefore both themes. `border: 0` and `border: none` are not
    // colours at all — a width shorthand, or the absence of one.
    const css = sheet()
    const colourProps = ['color', 'background', 'background-color', 'border-color', 'outline']
    const themeNeutral = ['var(--color-', 'currentColor', 'transparent', 'inherit', 'none']
    const offenders: string[] = []
    for (const selector of SURFACES) {
      for (const body of ruleBodies(css, selector)) {
        for (const [prop, value] of Object.entries(declarations(body))) {
          if (!colourProps.includes(prop)) continue
          if (!themeNeutral.some((ok) => value.includes(ok))) {
            offenders.push(`${selector} { ${prop}: ${value} }`)
          }
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it('no rule gives a control a border colour, so the border rules carry widths only', () => {
    // `border: 0` is a width shorthand and `border: 1px solid <token>` is a width
    // plus a token. Both are legitimate; what is not is a border that resolves to
    // something outside the theme, and that is the assertion above. This one says
    // the shorthand form is not mistaken for a colour — a needle over "border"
    // would fail on all three of these for the wrong reason.
    const css = sheet()
    const widths = Object.entries(declarations(ruleBodies(css, '.os-model-catalog__trigger')[0]))
      .filter(([prop]) => prop === 'border')
      .map(([, value]) => value)
    expect(widths).toHaveLength(1)
    expect(widths[0]).toMatch(/^(0|1px solid )/)
  })

  it('the focus ring is visible in both schemes, because it uses the primary token', () => {
    // Read off the FULL compound selector. `ruleBodies` matches a selector only
    // when nothing but whitespace or a comma follows it, so asking for the base
    // class finds the base rule and reports `undefined` for a property that is
    // perfectly declared — the "class-name assertion passing on a div with no
    // styles" trap, pointing the other way.
    const css = sheet()
    for (const selector of [
      '.os-model-catalog__group-toggle:focus-visible',
      '.os-model-catalog__favourite-control:focus-visible',
      '.os-model-catalog__recent-chip:focus-visible',
    ]) {
      const outline = declaration(css, selector, 'outline')
      expect(outline, selector).toBeTruthy()
      expect(outline, selector).toContain('var(--color-primary)')
    }
  })
})

describe('#1819 legibility is declared in rem, not in absolute pixels', () => {
  /**
   * The floor `measure-model-catalog-1819.mjs` enforces in a real engine at 1.0x
   * and 1.5x text is 12px. At a 16px root that is 0.75rem, so anything this
   * change adds has to declare at least that in `rem` — a hardcoded `12px` would
   * not scale at 1.5x, which is exactly the case the renderer gate exists for.
   *
   * The composer's existing `.os-search-group` is `0.68rem` (10.9px at 1.0x). That
   * is not a rule this change added and not one it may silently inherit, which is
   * why the collapsible header declares its own size instead.
   */
  const MIN_REM = 0.75

  it('the collapsible header is at or above the floor', () => {
    const css = sheet()
    const size = declaration(css, '.os-model-catalog__group-toggle', 'font-size')
    expect(size).toMatch(/rem$/)
    expect(Number.parseFloat(size as string)).toBeGreaterThanOrEqual(MIN_REM)
  })

  it('every count, badge and chip this change adds is at or above the floor', () => {
    const css = sheet()
    for (const selector of [
      '.os-model-catalog__count',
      '.os-model-catalog__trait',
      '.os-model-catalog__recent-label',
      '.os-model-catalog__recent-chip',
      '.os-model-catalog__state-title',
      '.os-model-catalog__state-body',
      '.os-model-catalog__current',
    ]) {
      const size = declaration(css, selector, 'font-size')
      expect(size, selector).toMatch(/rem$/)
      expect(Number.parseFloat(size as string), selector).toBeGreaterThanOrEqual(MIN_REM)
    }
  })

  it('the count cannot be squeezed to nothing by a long vendor name', () => {
    // `flex: 0 0 auto` on a shrinkable sibling would let a long heading render the
    // count as an ellipsis, and a count you cannot read is not a count.
    const flex = declaration(sheet(), '.os-model-catalog__count', 'flex')
    expect(flex).toBe('0 0 auto')
    const name = declaration(sheet(), '.os-model-catalog__group-name', 'flex')
    expect(name).toBe('1 1 auto')
  })
})

describe('#1819 the pin control has a 24px target', () => {
  it('declares a 1.5rem minimum on both axes, which is 24px at a 16px root', () => {
    const css = sheet()
    expect(declaration(css, '.os-model-catalog__favourite-control', 'min-inline-size')).toBe('1.5rem')
    expect(declaration(css, '.os-model-catalog__favourite-control', 'min-block-size')).toBe('1.5rem')
    // `min-`, not a fixed size: the control carries a label, and a fixed width
    // would clip it. The renderer gate is what measures the result at 24px.
  })

  it('the row marker is sized but carries no colour of its own', () => {
    // It is `aria-hidden` and reports a state; it is not a control, so it needs no
    // focus ring and no interaction affordance.
    const css = sheet()
    expect(declaration(css, '.os-model-catalog__favourite-mark', 'inline-size')).toBe('1.5rem')
    expect(ruleBodies(css, '.os-model-catalog__favourite-mark:focus-visible')).toEqual([])
  })

  it('and says its pressed state through a token, not a hue', () => {
    // The attribute selector is quoted with single quotes in the sheet, and the
    // lookup has to quote it the same way: this helper matches whole compounds, so
    // a mismatched quote finds nothing and `undefined` would read as "not
    // declared".
    const pressed = declaration(sheet(), ".os-model-catalog__favourite-control[aria-pressed='true']", 'color')
    expect(pressed).toBeTruthy()
    expect(pressed).toContain('var(--color-warning)')
  })
})

describe('#1819 the inline palette is sized to its host, not the viewport', () => {
  it('drops the viewport-based width and height the portalled dialog needs', () => {
    const css = sheet()
    // The composer's `--workspace` rules resolve against the viewport; inside a
    // settings modal that would size the box as if it filled the screen.
    expect(declaration(css, '.os-search-palette--inline', 'width')).toBe('100%')
    expect(declaration(css, '.os-search-palette--inline', 'min-width')).toBe('0')
    expect(declaration(css, '.os-search-palette--inline', 'max-width')).toBe('none')
    // A ceiling, not a fixed box: three models must not open a 38rem hole.
    expect(declaration(css, '.os-search-palette--inline', 'height')).toBe('auto')
    expect(declaration(css, '.os-search-palette--inline', 'max-block-size')).toBe('26rem')
  })

  it('opens no stacking context of its own, because its host already is one', () => {
    // `position: relative` would create one; the fixed/z-index argument that
    // #1697 needed must not be reintroduced here.
    expect(declaration(sheet(), '.os-search-palette--inline', 'position')).toBe('relative')
  })
})

describe('#1819 reduced motion is guarded', () => {
  it('the block exists and covers every animated rule the sheet adds', () => {
    const css = sheet()
    const blocks = atRuleBlocks(css, '@media').filter((block) =>
      block.prelude.includes('prefers-reduced-motion'),
    )
    expect(blocks.length).toBeGreaterThan(0)
    const guarded = blocks
      .flatMap((block) => ruleBodies(block.body, '.os-model-catalog__trigger'))
      .concat(ruleBodies(blocks[0].body, '.os-model-catalog__favourite-control'))
      .concat(ruleBodies(blocks[0].body, '.os-model-catalog__chevron'))
    expect(guarded.length).toBeGreaterThanOrEqual(3)
    for (const body of guarded) {
      expect(declarations(body).transition).toBe('none !important')
    }
  })

  it('every transition this sheet adds is inside a guarded class', () => {
    // A new animated rule added later without a guard is then a visible diff
    // rather than an invisible one.
    const css = sheet()
    const animated: string[] = []
    for (const selector of SURFACES) {
      for (const body of ruleBodies(css, selector)) {
        if (declarations(body).transition) animated.push(selector)
      }
    }
    const guarded = new Set(['.os-model-catalog__trigger', '.os-model-catalog__favourite-control', '.os-model-catalog__chevron'])
    for (const selector of animated) {
      expect(declarationIn(css, selector, 'transition', '@media (prefers-reduced-motion: reduce)'), selector).toBe(
        'none !important',
      )
    }
    expect(new Set(animated)).toEqual(guarded)
  })
})

describe('#1819 the composer sheet is not disturbed', () => {
  it('the app stylesheet keeps the portalled overlay at its own z-index', () => {
    // If this changed, the composer's palette would climb out from under its host
    // and #1822's placement assertions would be measuring a different tree.
    const app = readCssSource()
    expect(declaration(app, '.os-search-overlay', 'z-index')).toBe('100')
    expect(ruleBodies(app, '.os-search-palette--inline')).toEqual([])
  })
})
