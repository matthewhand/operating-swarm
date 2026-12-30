/**
 * #1901 — the stylesheet half: what one document-root attribute does to the
 * badge's rows.
 *
 * Read through the parsed helpers in `lib/__tests__/helpers/cssRules`, never as
 * a needle. This sheet is 8,000-odd lines and declares `display` in several
 * hundred of them, so `expect(css).toContain('display: none')` would pass on an
 * unrelated rule and `indexOf('display: none')` would pass on the first of
 * them. Every read here is a brace-matched body of a named selector.
 *
 * What jsdom cannot check, and the pytest half therefore does
 * ---------------------------------------------------------
 * jsdom applies no stylesheet at all, so nothing above proves the cascade
 * actually lands. `tests/unit/test_badge_field_css_1901.py` is the other half:
 * it computes specificity and source order over the WHOLE sheet and fails if any
 * rule declared later, at equal or higher specificity, sets a competing
 * `display` on a selector that also reaches one of the three rows. Neither
 * language can do the other's job, which is why there are two files.
 */
import { describe, expect, it } from 'vitest'
import {
  atRuleBlocks,
  declarations,
  readCssSource,
  ruleBodies,
  selectors,
} from '../../../lib/__tests__/helpers/cssRules'
import { BADGE_HIDDEN_ATTRIBUTE, BADGE_HIDDEN_FIELDS_PREF_KEY } from '../../../lib/badgeFieldPrefs'
import { BADGE_OPTIONAL_FIELDS } from '../../../lib/badgeFields'

const css = readCssSource()

const GATED = BADGE_OPTIONAL_FIELDS.map((field) => ({
  field,
  selector: `html[${BADGE_HIDDEN_ATTRIBUTE}~='${field}']`,
}))

/** Every body the sheet declares for any of the three gated selectors. */
function gatedBodies(): Array<{ field: string; body: string }> {
  return GATED.flatMap(({ field, selector }) =>
    ruleBodies(css, selector).map((body) => ({ field, body })),
  )
}

describe('#1901 the gated rows are hidden by one rule, per field', () => {
  it('declares exactly one rule for the whole set, and it is `display: none`', () => {
    // One rule body with three selectors, rather than three rules, so the three
    // fields cannot acquire different hiding behaviour by editing one of them.
    const bodies = ruleBodies(css, `.os-navbar-identity-text`)
    // The workspace selector is wrapped across lines, so it is read by its
    // first line — which is what `ruleBodies` requires a whole compound to be.
    const hiding = selectors(css).filter((s) => s.includes(`${BADGE_HIDDEN_ATTRIBUTE}~=`))
    expect(hiding).toHaveLength(1)
    for (const { field, body } of gatedBodies()) {
      expect(declarations(body), `${field} has one body`).toEqual({ display: 'none' })
    }
    expect(bodies.length).toBeGreaterThan(0)
  })

  it('takes the workspace row out of the tab order, not just out of sight', () => {
    // That row is a BUTTON that opens the editor. `visibility: hidden` leaves it
    // focusable and `opacity: 0` leaves it clickable, so both would be a
    // control the badge hides but the keyboard can still land on. `display: none`
    // is the only one of the three that does the whole job — and the assertion
    // is on the VALUE, so swapping in either of the others is red.
    for (const { body } of gatedBodies()) {
      const decls = declarations(body)
      expect(Object.keys(decls)).toEqual(['display'])
      expect(decls.display).toBe('none')
    }
  })

  it('cannot reach the bottom-label row, which is on the floor', () => {
    // The bottom label and the workspace row share `.os-navbar-identity-subtitle`
    // — that is the whole reason the selector has to exclude it explicitly
    // rather than lean on the class. If the `:not()` were dropped, one field's
    // toggle would switch off a floor row and the badge would stop saying which
    // member a group seat is answering.
    const workspaceSelector = selectors(css).find((s) =>
      s.includes(`${BADGE_HIDDEN_ATTRIBUTE}~='workspace'`),
    )!
    expect(workspaceSelector).toContain(':not(.os-agent-pill__bottom)')
    // And it must be scoped to the identity column, because the unset-folder
    // button carries the modifier of the same class and lives in the action
    // cluster instead.
    expect(workspaceSelector).toContain('.os-navbar-identity-text')
  })

  it('reopens nothing #1719 or #1879 closed', () => {
    // Those two issues fixed the badge's layering twice, and the defect was a
    // stacking trigger on the wrong element both times. A hide rule on the
    // badge is exactly the place a `filter` or a `z-index` would be reached for
    // by somebody wanting the row to "come forward", so it is banned outright.
    const BANNED = [
      'z-index',
      'transform',
      'filter',
      'backdrop-filter',
      'opacity',
      'visibility',
      'position',
      'color',
      'background',
      'background-color',
      'border',
      'border-color',
      'box-shadow',
      'outline',
      'width',
      'height',
      'margin',
      'padding',
    ]
    for (const { field, body } of gatedBodies()) {
      const decls = declarations(body)
      const present = BANNED.filter((prop) => decls[prop] !== undefined)
      expect(present, `${field} must only hide, and only with display`).toEqual([])
    }
  })

  it('paints no raw hex and no text size, so both colour schemes and 1.5× are untouched', () => {
    // No colour at all (above), and no `font-size` / `line-height`: the gated
    // rows disappear or they do not, and neither state may depend on the text
    // scale. The measured 1.0× / 1.5× coverage is `measure:ci`, which drives
    // Chromium against the BUILT sheet with a 24px root for 1.5×.
    for (const { field, body } of gatedBodies()) {
      const decls = declarations(body)
      expect(decls['font-size'], field).toBeUndefined()
      expect(decls['line-height'], field).toBeUndefined()
      expect(decls['font-family'], field).toBeUndefined()
    }
    expect(gatedBodies().some(({ body }) => /#[0-9a-fA-F]{3,8}\b/.test(body))).toBe(false)
  })
})

describe('#1901 the busy indicator is a badge-level, non-colour channel', () => {
  const WORKING = '.os-agent-pill:has([data-avatar-active=\'true\'])'

  it('exists, and is driven off the attribute the avatar already stamps', () => {
    // The badge's own renderer is not this change's to edit, so the working
    // state is read through `:has()` from the avatar's own attribute rather
    // than threaded in as a prop. `:has()` is already used in this sheet.
    const bodies = ruleBodies(css, WORKING)
    expect(bodies).toHaveLength(1)
  })

  it('uses a non-colour channel, which is what the exemption rests on', () => {
    const decls = declarations(ruleBodies(css, WORKING)[0])
    // The avatar's own signal is an animation whose only reduced-motion rule is
    // `animation: none !important`, so a working seat and an idle seat are
    // painted identically for a user who asked for reduced motion. Exempting
    // "busy" from the toggles is only honest if something else says it, and a
    // colour change would not say it to a user who cannot see the colour.
    //
    // #2110 replaced the `dashed` pattern with a solid hairline, because the
    // dashed ring measured 2.03:1 in dark and 2.71:1 in light — under the 3:1
    // floor a state indicator is held to, in BOTH schemes, which is a louder
    // way of saying nothing. The channel moved with it: the ring paints OUTSIDE
    // the badge's own 1px border, so a working badge carries two concentric
    // hairlines and an idle one carries a single hairline. That is an edge-count
    // difference, readable with no colour perception at all, and it is the same
    // KIND of channel the dash was.
    //
    // Asserted as a set of relationships rather than as the literal `1px solid`,
    // because every one of them can be broken without changing the string:
    // a wider ring, a smaller offset, or a dash pattern are each red.
    const parts = (decls.outline ?? '').split(/\s+/)
    expect(parts).toHaveLength(3)
    expect(parts[1], 'a dash pattern promises motion this rule never produces').toBe('solid')
    const ringWidth = /^([\d.]+)px$/.exec(parts[0])
    expect(ringWidth, `the ring's width must be a length, got ${parts[0]}`).not.toBeNull()
    // The badge declares `border` as a shorthand and `declarations()` does not
    // expand shorthands, so the width is read out of the shorthand rather than
    // from a `border-width` key this stylesheet never writes.
    const badgeBorder = declarations(ruleBodies(css, '.os-agent-pill')[0]).border ?? ''
    const badgeWidth = /^([\d.]+)px/.exec(badgeBorder)
    expect(badgeWidth, `the badge's own border width, got ${badgeBorder}`).not.toBeNull()
    expect(Number(ringWidth![1])).toBeLessThanOrEqual(Number(badgeWidth![1]))
    expect(decls['outline-offset'], 'a gap the two hairlines are separated by').toBe('1px')
  })

  it('paints outside the border box, so the badge does not change size when it works', () => {
    // `border-width` would grow the box on every busy turn and the `measure:ci`
    // badge gates measure that box. `outline` is not in layout at all, and a
    // positive offset puts the ring outside where #1879's unclipped layer can
    // keep it whole.
    const decls = declarations(ruleBodies(css, WORKING)[0])
    expect(decls['outline-offset']).toBe('1px')
    expect(decls.border, 'no border change').toBeUndefined()
    expect(decls['border-width'], 'no border change').toBeUndefined()
  })

  it('animates nothing, so it needs no reduced-motion guard to survive it', () => {
    // The claim is stronger than "there is a reduced-motion rule": the rule
    // cannot be turned off, because there is no motion in it. Asserted as the
    // ABSENCE of the animation properties, so adding one is red.
    const decls = declarations(ruleBodies(css, WORKING)[0])
    expect(decls.animation).toBeUndefined()
    expect(decls.transition).toBeUndefined()
    expect(decls['@keyframes']).toBeUndefined()
  })

  it('cannot create a stacking context or move the badge', () => {
    // #1719 and #1879 shipped the same defect twice: a stacking trigger on the
    // wrong element. `transform` and `z-index` are the sharpest two here, and
    // neither is accidental: the badge's OWN `transform` is the load-bearing
    // percentage anchor #2093 settled, so a later rule setting `transform` on the
    // same element OVERRIDES that anchor rather than composing with it — the
    // badge stops being centred by its own height. An animated one would be motion
    // the badge's reduced-motion guard does not cover, because that guard is on the
    // badge's `transition` and this rule declares none.
    const RING_BANNED = [
      'transform',
      'z-index',
      'filter',
      'backdrop-filter',
      'perspective',
      'mix-blend-mode',
      'isolation',
      'will-change',
      'contain',
      'mask',
      'clip-path',
    ]
    const decls = declarations(ruleBodies(css, WORKING)[0])
    expect(RING_BANNED.filter((prop) => decls[prop] !== undefined)).toEqual([])
    // The positive case, so the list above is not vacuously satisfied: the badge
    // really does declare a `transform` and a `z-index`, which is exactly why this
    // rule must not.
    const badge = declarations(ruleBodies(css, '.os-agent-pill')[0])
    expect(badge.transform).toMatch(/^translate\(/)
    expect(badge['z-index']).toBe('31')
  })

  it('takes its colour from a token this sheet already resolves in both schemes', () => {
    // A `var(--color-typo)` paints nothing and fails silently, so the token is
    // resolved against the sheet rather than trusted. `--color-primary` is a
    // daisyUI token declared in this sheet's two `@plugin "daisyui/theme"`
    // blocks — one per colour scheme — and what is checkable here is that BOTH
    // declare it, so the outline is the same kind of colour in each and is
    // never a name that resolves in one scheme only.
    const decls = declarations(ruleBodies(css, WORKING)[0])
    expect(decls.outline).toContain('var(--color-primary)')
    expect(decls.outline).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)

    const themes = atRuleBlocks(css, '@plugin').filter((b) => b.prelude.includes('daisyui/theme'))
    expect(themes.length, 'one daisyui theme block per colour scheme').toBe(2)
    for (const theme of themes) {
      const flat = theme.body.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ')
      const declared = new RegExp(`(?:^|[;{]\\s*)--color-primary\\s*:\\s*([^;}]+)`).exec(flat)?.[1]?.trim()
      expect(declared, `${theme.prelude} must declare --color-primary`).toBeTruthy()
      // Both schemes give a real colour, and the two differ: a single value
      // copied to both would be a token the light scheme cannot read.
      expect(declared).toMatch(/^#[0-9a-fA-F]{3,8}$/)
    }
    const values = themes.map(
      (theme) =>
        new RegExp(`(?:^|[;{]\\s*)--color-primary\\s*:\\s*([^;}]+)`)
          .exec(theme.body.replace(/\s+/g, ' '))?.[1]
          ?.trim(),
    )
    expect(values[0]).not.toBe(values[1])
  })
})

describe('#1901 the attribute name is one string, shared with the stamper', () => {
  it('is the same attribute the preferences module writes', () => {
    // The stylesheet and the module each name it. A rename in one place is a
    // settings pane that changes nothing, and the only way to catch it is for
    // one side's name to be asserted against the other's.
    expect(BADGE_HIDDEN_ATTRIBUTE).toBe('data-os-badge-hidden')
    expect(BADGE_HIDDEN_FIELDS_PREF_KEY).toBe('floating_badge_fields')
    for (const { field } of GATED) {
      expect(selectors(css).some((s) => s.includes(`${BADGE_HIDDEN_ATTRIBUTE}~='${field}'`)), field).toBe(true)
    }
  })
})
