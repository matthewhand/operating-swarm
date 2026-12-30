/**
 * #1905 — the relation stylesheet, read off the PARSED rules.
 *
 * jsdom does not apply a stylesheet, so nothing in a vitest run would notice if
 * someone deleted a rule from `groupingRelationSurfaces.css`, reverted a token to
 * a literal, or painted the relation's name. The twin on the python side
 * (`tests/unit/test_grouping_relation_surfaces_1905.py`) has the same job; both
 * exist because one language's DOM is not the other's cascade.
 *
 * Reads go through `helpers/cssRules`, which brace-matches a rule body and skips
 * comment ranges. That is not fussiness: a bare `toContain('#6366f1')` over this
 * sheet would pass on a comment, and a `selectors()` scan reports a rule that
 * exists as missing when the text before it is a comment — the same helper
 * mishap, in both directions.
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { declaration, declarationIn, declarations, ruleBodies } from './helpers/cssRules'

const SHEET = resolve(__dirname, '../../../src/components/groupingRelationSurfaces.css')

/** The surfaces this change is responsible for. */
const SURFACES = [
  '.os-composer-relation',
  '.os-composer-relation__name',
  '.os-composer-relation__short',
  '.os-composer-relation__summary',
  '.os-composer-relation__note',
  '.os-rig-relation',
  '.os-rig-relation__name',
  '.os-rig-relation__short',
  '.os-rig-unconfigured',
  '.os-rig-grants',
  '.os-rig-grants__caption',
  '.os-rig-grants__list',
  '.os-rig-grant',
  '.os-rig-grant__channel',
  '.os-rig-grant__target',
]

/** Neither may carry colour of its own — the relation is a word, not a hue. */
const RELATION_NAME_RULES = ['.os-composer-relation__name', '.os-rig-relation__name']

function css(): string {
  return readFileSync(SHEET, 'utf8')
}

describe('#1905 the relation stylesheet', () => {
  it('exists and declares every surface the components render', () => {
    expect(existsSync(SHEET)).toBe(true)
    const sheet = css()
    const missing = SURFACES.filter((surface) => ruleBodies(sheet, surface).length === 0)
    expect(missing).toEqual([])
  })

  it('is imported by both the editor and the diagram', () => {
    // The composer renders the topology without the settings pane's chunk, so a
    // sheet imported only by the pane would leave the editor unstyled and the
    // relation caption silently unsized.
    const composer = readFileSync(
      resolve(__dirname, '../../components/TeamComposer.tsx'),
      'utf8',
    )
    const view = readFileSync(resolve(__dirname, '../../components/RigTopologyView.tsx'), 'utf8')
    expect(composer).toContain("'./groupingRelationSurfaces.css'")
    expect(view).toContain("'./groupingRelationSurfaces.css'")
  })

  it('resolves every colour through a DaisyUI token', () => {
    const sheet = css()
    const offenders: string[] = []
    for (const surface of SURFACES) {
      for (const body of ruleBodies(sheet, surface)) {
        for (const [prop, value] of Object.entries(declarations(body))) {
          if (['color', 'background', 'background-color', 'border', 'border-left'].includes(prop)) {
            if (!value.includes('var(--color-')) offenders.push(`${surface} { ${prop}: ${value} }`)
          }
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it('names the relation in words rather than painting it', () => {
    const sheet = css()
    for (const selector of RELATION_NAME_RULES) {
      for (const body of ruleBodies(sheet, selector)) {
        const declared = declarations(body)
        expect(declared.background).toBeUndefined()
        expect(declared['background-color']).toBeUndefined()
        expect(declared.border).toBeUndefined()
        expect(declared['border-left']).toBeUndefined()
      }
      // …and it is still legible.
      expect(declaration(sheet, selector, 'font-weight')).toBe('600')
    }
  })

  it('marks the two grant channels differently by shape, not only by hue', () => {
    // `handoff` and `as_tool` are different relationships — `rig_topology.py`
    // maps them to `delegates_to` and `collaborates_with` — so they get a solid
    // and a dashed left rule. A dash pattern survives monochrome; a hue does not,
    // and the channel name sits in the text beside each for a screen reader.
    const sheet = css()
    const handoff = declaration(sheet, '.os-rig-grant[data-grant-channel="handoff"]', 'border-left')
    const asTool = declaration(sheet, '.os-rig-grant[data-grant-channel="as_tool"]', 'border-left')
    expect(handoff).toBeTruthy()
    expect(asTool).toBeTruthy()
    expect(handoff).not.toBe(asTool)
    expect(asTool).toContain('dashed')
    expect(handoff).not.toContain('dashed')
  })

  it('paints only the unconfigured state, and it borrows the warning token', () => {
    // A state, not a relation — the only reason it may take a token hue without
    // turning a hue into a meaning.
    const sheet = css()
    expect(declaration(sheet, '.os-rig-unconfigured', 'border')).toContain('var(--color-warning)')
    expect(declaration(sheet, '.os-rig-unconfigured', 'background-color')).toContain(
      'var(--color-warning)',
    )
    for (const surface of SURFACES.filter((s) => s !== '.os-rig-unconfigured')) {
      for (const body of ruleBodies(sheet, surface)) {
        expect(Object.keys(declarations(body)).filter((p) => p.startsWith('background'))).toEqual([])
      }
    }
  })

  it('guards every relation surface under prefers-reduced-motion', () => {
    const sheet = css()
    expect(ruleBodies(sheet, '@media (prefers-reduced-motion: reduce)').length).toBeGreaterThan(0)
    for (const surface of [
      '.os-composer-relation',
      '.os-rig-relation',
      '.os-rig-unconfigured',
      '.os-rig-grant',
    ]) {
      // `!important`, so the guard beats a component that sets its own transition
      // inline — the only way it can win against one.
      expect(
        declarationIn(sheet, surface, 'transition', '@media (prefers-reduced-motion: reduce)'),
      ).toBe('none !important')
    }
  })

  it('declares no motion of its own', () => {
    // Nothing here should move. A keyframe would be motion with no
    // reduced-motion story, and this is what keeps one from arriving quietly.
    const sheet = css()
    expect(sheet).not.toContain('@keyframes')
    for (const selector of [
      '.os-composer-relation',
      '.os-rig-relation',
      '.os-rig-unconfigured',
      '.os-rig-grant',
    ]) {
      expect(declaration(sheet, selector, 'transition')).toBeUndefined()
    }
  })
})