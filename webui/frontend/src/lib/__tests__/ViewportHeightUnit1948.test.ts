/**
 * #1948 — the app shell must size against the VISIBLE viewport, not `100vh`.
 *
 * The bug, measured in real Chrome on a real Android phone:
 *
 *   scrollHeight            593
 *   visualViewport.height   536.9
 *   #root > div             592.889px   <- it asked for `height: 100vh`
 *   scrollTo(0, 400)        scrollY 56  <- 56px is Chrome's own toolbar
 *
 * The composer (document y 528..576) had 9px visible at first paint, and the
 * DOCUMENT scrolled rather than the transcript scroller: `vh` is the LARGE
 * viewport on mobile Chrome, so the shell came out ~56px taller than the
 * screen. `dvh` tracks the visual viewport as browser chrome comes and goes.
 *
 * WHY THIS IS A DECLARATION TEST AND NOT A COMPUTED-STYLE TEST
 * -----------------------------------------------------------
 * jsdom stubs `100vh`, and it stubs it to something convenient. A computed-style
 * assertion here would read `height: 100vh` and PASS — that is the bug, not the
 * fix. So nothing below looks at a computed style. Every assertion reads the
 * DECLARATION, off the parsed stylesheet (`helpers/cssRules`), and the wiring is
 * read off the TSX that mounts it.
 *
 * `index.css` is ~7,400 lines and declares `height` in dozens of rules, so no
 * assertion here is a substring needle looking for a value it hopes to find.
 * Where the sheet is searched at all it is for the ABSENCE of a unit — a
 * forbidden needle, which is the one direction in which a substring match cannot
 * be satisfied by an unrelated rule.
 *
 * The desktop half of the claim (that `dvh` resolves to the same number as `vh`
 * where no viewport unit is dynamic) is a browser fact and lives in
 * `scripts/measure-viewport-height.mjs`. The pytest half — jsdom never applies
 * `index.css` at all, so none of the below can catch a stylesheet edit on its
 * own — is `tests/unit/test_viewport_height_unit_1948.py`.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { declaration, declarationIn, declarations, readCssSource, ruleBodies, selectors } from './helpers/cssRules'
import { jsxElements } from './helpers/tsSource'

const SRC = join(__dirname, '..', '..')
/** The feature query that gates the dynamic unit. */
const SUPPORTS_DVH = '@supports (height: 100dvh)'
/**
 * Comments are stripped before every read that walks the sheet: this file names
 * the bug in prose, and `selectors()` would otherwise report a comment as the
 * prelude of the rule that follows it.
 */
const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ')
const CSS = readCssSource()
const CLEAN = stripComments(CSS)

/**
 * A Tailwind utility that makes an element THE WHOLE SCREEN.
 *
 * `h-screen`/`min-h-screen` compile to `height: 100vh`/`min-height: 100vh` —
 * verified against the real build, and not overridable, because Tailwind v4.1
 * emits no `--height-screen` token to re-point. `min-h-screen` is the same
 * defect, not a softer one: a floor at the large viewport still leaves the
 * document taller than the screen.
 */
const FULL_HEIGHT_CLASS = /(?<![\w-])(?:min-h-screen|h-screen|(?:min-)?h-\[[^\]"']*100vh[^\]"']*\])(?![\w-])/

/** Every non-test source file under `src/`, as paths relative to `src/`. */
function sourceFiles(): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const path = join(dir, entry)
      if (statSync(path).isDirectory()) {
        // Test files legitimately quote the utilities under discussion.
        if (entry !== '__tests__') walk(path)
        continue
      }
      if (!/\.tsx?$/.test(path) || /\.(test|spec)\.tsx?$/.test(path)) continue
      out.push(relative(SRC, path))
    }
  }
  walk(SRC)
  return out
}

describe('#1948 the viewport-height unit', () => {
  it('is declared twice and only twice: the small-viewport base, then the dynamic upgrade', () => {
    // Source order is cascade order, so the pair reads as the fallback ladder.
    // A third declaration would be a third rung nobody reasoned about.
    const declared = ruleBodies(CLEAN, ':root')
      .map((body) => declarations(body)['--os-viewport-h'])
      .filter((value) => value !== undefined)
    expect(declared).toEqual(['100svh', '100dvh'])
  })

  it('falls back to the SMALL viewport, never to `vh`', () => {
    // The fallback is the whole point of the exercise, and `100vh` is the trap:
    // a `vh` fallback hands the bug straight back to precisely the engines that
    // need the fix. `lvh` is `vh` renamed — the large viewport, chrome collapsed.
    // `svh` is the only unit that fails safe: a shell a little SHORTER than the
    // screen leaves slack at the bottom and keeps the composer reachable, where
    // `vh`/`lvh` push it off the bottom edge and put the document in charge.
    expect(declarationIn(CLEAN, ':root', '--os-viewport-h', SUPPORTS_DVH)).toBe('100dvh')
    const base = ruleBodies(CLEAN, ':root')
      .map((body) => declarations(body)['--os-viewport-h'])
      .filter((value) => value !== undefined)[0]
    expect(base).toBe('100svh')
  })

  it('is gated by a capability query, not by a second bare declaration', () => {
    // A bare `height: 100svh; height: 100dvh;` pair works, because an engine
    // that cannot parse `100dvh` drops that whole declaration and keeps the
    // first. It does NOT work through a custom property: an unknown unit inside
    // `var()` is not dropped, it invalidates the consuming declaration at
    // computed-value time, which computes to `unset` and collapses the shell to
    // `height: auto`. So the token needs the feature query, and the query has to
    // test the UNIT — `(height: 100dvh)`, not a viewport width.
    expect(SUPPORTS_DVH).toBe('@supports (height: 100dvh)')
    expect(selectors(CLEAN)).toContain(SUPPORTS_DVH)
  })

  it('is consumed by the app root, which resolves through the token', () => {
    expect(declaration(CLEAN, '.os-app-viewport', 'height')).toBe('var(--os-viewport-h)')
    expect(declaration(CLEAN, '.os-app-viewport-min', 'min-height')).toBe('var(--os-viewport-h)')
    // html used to be `min-height: 100%` of the initial containing block (the
    // large viewport on a phone). That is one pixel / a toolbar taller than
    // the token and grew a page scrollbar. The document itself is the token.
    expect(declaration(CLEAN, 'html', 'height')).toBe('var(--os-viewport-h)')
  })

  it('no full-height viewport unit survives as a stylesheet declaration value', () => {
    // The class, not the line. The sheet used to carry three `calc(100vh - …)`
    // caps for overlays, each a bottom edge measured against the large viewport
    // and so, on a phone, out of reach.
    //
    // Scanned over the comment-stripped sheet, so this is a real read of the
    // declarations: `100vh` in this file's prose about the bug does not count,
    // and `100dvh`/`100svh` cannot match a bare `vh` run. A denominator BELOW 100
    // is a cap — `max-height: min(36rem, 70vh)` sizes a surface to less than the
    // screen, which is a size choice rather than a layout that claims to be the
    // screen. Those are tracked, not failed.
    const fullHeight = [...CLEAN.matchAll(/(^|[^a-z0-9-])(\d+(?:\.\d+)?)vh\b/g)]
      .map((match) => match[2])
      .filter((value) => Number(value) >= 100)
    expect(fullHeight).toEqual([])
  })

  it('is consumed by every overlay cap and by daisyUI’s own sheets', () => {
    // daisyUI measures its sheets off `100vh`: `.modal-end`/`.modal-start` are
    // `height: 100vh` outright — a docked settings sheet taller than the phone —
    // and `.modal-box` caps at `max-height: 100vh`, so its footer lands under the
    // browser chrome. Same large-viewport mistake, from a dependency we do not
    // edit, so the override has to live here.
    for (const [selector, prop] of [
      ['.os-app-viewport', 'height'],
      ['.os-app-viewport-min', 'min-height'],
      ['.modal-box', 'max-height'],
      ['.modal-start .modal-box', 'height'],
      ['.modal-end .modal-box', 'height'],
    ] as const) {
      expect(declaration(CLEAN, selector, prop), `${selector} declares no ${prop}`).toBe('var(--os-viewport-h)')
    }
    // These keep a `rem` term, so the value is a `min()`/`calc()` AROUND the
    // token rather than the token itself — assert the term, not the whole value.
    for (const [selector, prop] of [
      ['.os-search-palette', 'height'],
      ['.os-search-palette--workspace', 'height'],
      ['.os-templates-gallery', 'max-height'],
    ] as const) {
      const value = declaration(CLEAN, selector, prop)
      expect(value, `${selector} declares no ${prop}`).toBeTruthy()
      expect(value, `${selector} is not sized off the dynamic viewport`).toContain('var(--os-viewport-h)')
      expect(value, `${selector} still mixes in a bare viewport unit`).not.toMatch(/(^|[^a-z0-9-])\d+vh\b/)
    }
  })

  it('is never scoped to a width — that would be the desktop regression', () => {
    // Desktop must be untouched by construction. On a browser with no dynamic
    // viewport UI, `vh`, `svh`, `lvh` and `dvh` are the SAME length (CSS Values
    // 4 §6.1.2), so an unconditional rule is identical in effect to the `100vh`
    // it replaced there. The one way to break that is to hide the token behind a
    // `@media`, so this walks every rule and every at-rule in the sheet rather
    // than searching for `@media` near the top of the file.
    // Set, not list: the sheet has three `:root` rules and `ruleBodies` returns
    // every body for a selector, so what matters is WHICH selector owns the
    // token, not how many times it is written.
    const owners = new Set(
      selectors(CLEAN).filter(
        (prelude) => !prelude.startsWith('@') && ruleBodies(CLEAN, prelude).some((body) => declarations(body)['--os-viewport-h'] !== undefined),
      ),
    )
    expect([...owners]).toEqual([':root'])
    for (const atRule of selectors(CLEAN).filter((prelude) => prelude.startsWith('@'))) {
      if (atRule === SUPPORTS_DVH) continue
      // Every other at-rule in a 7,400-line sheet is legitimately a width query;
      // what must not happen is the token being gated behind one.
      expect(declarationIn(CLEAN, ':root', '--os-viewport-h', atRule), `--os-viewport-h is gated behind ${atRule}`).toBeUndefined()
    }
  })
})

describe('#1948 the TSX wiring', () => {
  it('the app shell mounts `.os-app-viewport` and not a full-height utility', () => {
    // Parsed, not grepped. This used to be
    //   app.match(/<div\s[^>]*data-narrow-viewport[^>]*>/)?.[0]
    //   expect(shell).toContain('os-app-viewport')
    // which reads a COPY of the tag rather than the tag: `[^>]*` stops at the
    // first `>`, so an attribute expression carrying a comparison truncated the
    // match, and `toContain` would have been satisfied by the class name
    // appearing in a comment or in an unrelated attribute's value. Asking the
    // parsed element for its CLASS LIST cannot do either — `os-app-viewport-min`
    // is a different class, and prose is not an attribute.
    //
    // `data-narrow-viewport` is what identifies the app root: it is the one
    // attribute the shell sets from the measured viewport, so it is a name to
    // look up rather than a phrase to find.
    const shells = jsxElements(join(SRC, 'App.tsx')).filter(
      (element) => element.attribute('data-narrow-viewport') !== undefined,
    )
    expect(shells, 'the app root div was not found in App.tsx').toHaveLength(1)
    expect(shells[0].classes).toContain('os-app-viewport')
    expect(
      shells[0].classes.join(' '),
      'the app root still asks for a full-height viewport utility',
    ).not.toMatch(FULL_HEIGHT_CLASS)
  })

  it('no shipped source file claims a full-screen viewport height', () => {
    // The class guard, not the line. A new `h-screen` in a component is a
    // reintroduction of the bug on whatever surface it lands, and the original
    // blast radius was every page at once. Scanned over `src/` WHOLE, proof
    // pages included: `App.tsx` mounts those by pathname in `ProofOrShell`, so
    // they are reachable rather than dead code.
    //
    // Two spellings count. `h-screen`/`min-h-screen` compile to
    // `height: 100vh`/`min-height: 100vh` — verified against the real build,
    // and not overridable, because Tailwind v4.1 emits no `--height-screen`
    // token to re-point. `min-h-screen` is the same defect, not a softer one: a
    // floor at the large viewport still leaves the document taller than the
    // screen. And an arbitrary value at or above 100 is the same defect written
    // out. Below 100 it is a cap — `h-[90vh]` sizes a modal to less than the
    // screen, which is a per-surface size choice rather than a layout that
    // claims to BE the screen, and two of those live in files other lanes own.
    // `TeamComposer.tsx` and `overlays/TeamsSheet.tsx` are in the scan on
    // purpose: they are off-limits to edit here, not off-limits to audit.
    const offenders: string[] = []
    for (const file of sourceFiles()) {
      const source = stripComments(readFileSync(join(SRC, file), 'utf8'))
      if (FULL_HEIGHT_CLASS.test(source)) offenders.push(`${file}: h-screen/min-h-screen`)
      for (const match of source.matchAll(/(?:min-)?(?:max-)?h-\[(\d+(?:\.\d+)?)vh\]/g)) {
        if (Number(match[1]) >= 100) offenders.push(`${file}: h-[${match[1]}vh]`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('the two TSX overlay caps read the token too', () => {
    // `100vh` in a Tailwind arbitrary value is the same mistake as `100vh` in
    // the stylesheet; it is just written in a TSX file, where a stylesheet read
    // will never see it. Both are ceilings on a scroll region, so a `vh` ceiling
    // means the region extends past the bottom of a phone.
    for (const file of ['components/RailContextMenu.tsx', 'components/TeamEditor.tsx']) {
      const source = stripComments(readFileSync(join(SRC, file), 'utf8'))
      expect([...source.matchAll(/max-h-\[calc\(var\(--os-viewport-h\)-[0-9a-z]+\)\]/g)].length, `${file} declares no max-h-[calc(var(--os-viewport-h)-…)] cap`).toBeGreaterThan(0)
      expect(source, `${file} still contains a 100vh ceiling`).not.toContain('100vh')
    }
  })
})