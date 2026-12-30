/**
 * Parsed CSS rule reads for the properties that really do live in a stylesheet.
 *
 * A TS port of `tests/helpers/css_rules.py`, so the frontend suite gets the same
 * guarantee the python suite already relies on.
 *
 * Why this exists
 * ---------------
 * `expect(css).toContain('opacity: 0;')` over a 6,400-line `index.css` is the
 * canonical rotted assertion in this repo. It breaks when the rule is re-tuned
 * (formatting, spacing, a different container) even though the behaviour is
 * intact, and it passes when the same declaration appears under some unrelated
 * selector — `index.css` declares `opacity: 1` in several rules, so a bare
 * needle cannot tell the navbar pencil's from any other.
 *
 * `ruleBodies` brace-matches each rule body, so nested `@media` / `@container`
 * / `@keyframes` blocks are read whole rather than truncated at the first `}`.
 * `declarations` normalises whitespace, so a reformat is not a failure while a
 * different *value* still is.
 *
 * The selector must be a whole compound in the prelude: only whitespace then
 * `{` (or `,` for a grouped selector) may follow. That is what rejects
 * `.os-fav-tile` matching inside `.os-fav-tile .os-stacked-avatars`,
 * `.os-fav-tile:hover` and `.os-fav-grid--active` — three different rules that
 * a substring would all satisfy.
 */

const AT_RULE = /@[\w-]+/

/**
 * A brace-matched CSS block, with the source offsets that let a test ask *where*
 * it lives rather than only *what* it says.
 *
 * `start`/`end` are what make band queries answerable: `innermostBlock` takes a
 * rule's `start` and returns the at-rule that encloses it, so "is this rule
 * inside the 1-col band?" is a containment question over parsed structure
 * instead of a guess about how far into the file the band text sits.
 */
export interface CssBlock {
  /** The selector, or the at-rule's full prelude including its `@name`. */
  prelude: string
  /** The brace-matched body, nested rules and all. */
  body: string
  /** Offset of the prelude's first character in the source. */
  start: number
  /** Offset one past the block's closing `}`. */
  end: number
}

/** Source ranges covered by comments, so a scan can skip them. */
function commentRanges(css: string): Array<[number, number]> {
  // One-entry memo: the sheet is ~100KB and several tests call `ruleBodies`
  // inside a loop over selectors, and the answer only depends on the string.
  if (memoCss === css) return memoRanges
  const out: Array<[number, number]> = []
  const re = /\/\*[\s\S]*?\*\//g
  let m: RegExpExecArray | null
  while ((m = re.exec(css)) !== null) out.push([m.index, m.index + m[0].length])
  memoCss = css
  memoRanges = out
  return out
}

let memoCss: string | null = null
let memoRanges: Array<[number, number]> = []

function inComment(ranges: Array<[number, number]>, offset: number): boolean {
  return ranges.some(([from, to]) => offset >= from && offset < to)
}

/**
 * Offset of the first character of the selector `at` sits inside.
 *
 * A match is usually the LAST compound of a longer selector — looking up
 * `.os-rail-conceal` should report the whole
 * `.os-agent-sidebar .os-rail-search-row:has(> :nth-child(3)) > .os-rail-conceal`,
 * because a test asking "which selector is this?" needs the full thing. The
 * prelude starts after the previous statement's `}`, `{` or `;`, and for a
 * grouped selector `a, b` the same walk covers both parts, so both report the
 * one body they share.
 */
function preludeStart(css: string, at: number): number {
  for (let i = at - 1; i >= 0; i -= 1) {
    const char = css[i]
    if (char === '}' || char === '{' || char === ';') return i + 1
  }
  return 0
}

/** Every brace-matched block whose prelude ends with `selector`, in source order. */
function balancedBlocks(css: string, selector: string): CssBlock[] {
  const comments = commentRanges(css)
  const out: CssBlock[] = []
  let from = 0
  for (;;) {
    const at = css.indexOf(selector, from)
    if (at === -1) break
    from = at + selector.length
    if (inComment(comments, at)) continue
    const open = css.indexOf('{', at)
    if (open === -1) break
    // the selector must be a whole compound in its prelude
    let tail = from
    while (tail < css.length && (css[tail] === ' ' || css[tail] === '\t' || css[tail] === '\r' || css[tail] === '\n')) {
      tail += 1
    }
    if (tail >= css.length || (css[tail] !== '{' && css[tail] !== ',')) continue
    const close = matchingBrace(css, open)
    if (close === -1) continue
    out.push({
      prelude: css.slice(preludeStart(css, at), tail).trim(),
      body: css.slice(open + 1, close),
      start: at,
      end: close + 1,
    })
  }
  return out
}

/** Every brace-matched body whose prelude ends with `selector`, in source order. */
function balancedBodies(css: string, selector: string): string[] {
  return balancedBlocks(css, selector).map((block) => block.body)
}

function matchingBrace(css: string, openAt: number): number {
  let depth = 0
  for (let i = openAt; i < css.length; i += 1) {
    const char = css[i]
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

/** All bodies for `selector`, in source order (a repeated selector gives many). */
export function ruleBodies(css: string, selector: string): string[] {
  return balancedBodies(css, selector)
}

/** The first body for `selector`, or `''`. */
export function rule(css: string, selector: string): string {
  return balancedBodies(css, selector)[0] ?? ''
}

/**
 * The body of the UNCONDITIONAL rule for `selector` — the one no at-rule
 * encloses — or `''`.
 *
 * `rule()` answers with the FIRST rule, which is the wrong one as soon as a
 * selector is also declared inside a `@media` or an `@supports` block, and the
 * two ways of working around that are both worse:
 *
 *   - reading the first finds the reduced-motion rule that only cancels a
 *     transition, so "this element has no background" becomes indistinguishable
 *     from "this element has none";
 *   - merging every body in source order lets a `@supports not` FALLBACK
 *     overwrite the very declaration it is a fallback for.
 *
 * Containment is the honest question, and it is answerable: `atRuleBlocks` plus
 * `innermostBlock` say which at-rule, if any, encloses each rule's source offset.
 * A `@supports` fallback is then read where it belongs, with `declarationIn`.
 */
export function unconditionalRule(css: string, selector: string): string {
  const guards = atRuleBlocks(css)
  const block = ruleBlocks(css, selector).find(
    (candidate) => innermostBlock(guards, candidate.start) === undefined,
  )
  return block?.body ?? ''
}

/**
 * `{'white-space': 'pre-wrap'}` for a rule body, comments stripped.
 *
 * Chunks containing a brace are skipped: a body taken from an at-rule still
 * holds the nested rule's selector text, and a pseudo-class in that selector
 * would otherwise parse as a declaration whose property is `html`.
 *
 * Custom properties (`--os-viewport-h: 100dvh`) come back like any other
 * property. They used to be dropped by the property pattern below, which made
 * `declaration(css, ':root', '--os-anything')` answer `undefined` —
 * indistinguishable from "this rule does not set it", and the wrong answer for
 * a stylesheet whose design-token vocabulary is entirely custom properties.
 * Strictly additive: no key that used to be returned changes.
 */
export function declarations(body: string): Record<string, string> {
  const flat = body.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ')
  const out: Record<string, string> = {}
  for (const decl of flat.split(';')) {
    if (!decl.includes(':') || decl.includes('{')) continue
    const idx = decl.indexOf(':')
    const prop = decl.slice(0, idx).trim().toLowerCase()
    if (!/^(-{2}[a-z0-9-]+|-?[a-z][a-z0-9-]*)$/.test(prop)) continue
    out[prop] = decl.slice(idx + 1).trim()
  }
  return out
}

/**
 * The value `prop` takes in the *first* body for `selector`.
 *
 * `undefined` when the rule or the declaration is absent, so callers can assert
 * on the absence explicitly rather than on a substring not appearing.
 */
export function declaration(css: string, selector: string, prop: string): string | undefined {
  const body = rule(css, selector)
  if (!body) return undefined
  return declarations(body)[prop.toLowerCase()]
}

/**
 * `prop` on the rule for `selector` inside the body of `within`.
 *
 * For nested rules — a `prefers-reduced-motion` block that carries a media
 * guard on every one of its selectors.
 */
export function declarationIn(
  css: string,
  selector: string,
  prop: string,
  within: string,
): string | undefined {
  for (const body of balancedBodies(css, within)) {
    for (const inner of balancedBodies(body, selector)) {
      const value = declarations(inner)[prop.toLowerCase()]
      if (value !== undefined) return value
    }
  }
  return undefined
}

/** Every selector/at-rule prelude in the sheet, in source order. */
export function selectors(css: string): string[] {
  const out: string[] = []
  const re = /([^{}]+)\{/g
  let m: RegExpExecArray | null
  while ((m = re.exec(css)) !== null) {
    const prelude = m[1].trim()
    if (prelude) out.push(prelude)
  }
  return out
}

export { AT_RULE }

/**
 * Every brace-matched block whose prelude ends with `selector`, with offsets.
 *
 * The offset-carrying twin of `ruleBodies`; feed `block.start` to
 * `innermostBlock` to learn which at-rule the rule sits in.
 */
export function ruleBlocks(css: string, selector: string): CssBlock[] {
  return balancedBlocks(css, selector)
}

/**
 * Every at-rule block in the sheet — `@container`, `@media`, `@supports` — as
 * `prelude + brace-matched body`.
 *
 * This is the ONE way to find a responsive band. A test that wants "the rules
 * at the one-column detent" used to `indexOf('@container (max-width: 118px)')`
 * and slice to the brace, which fails in two separate ways: the band stops
 * existing when someone re-tunes its bounds (`indexOf` returns -1 and
 * `slice(-1, …)` yields a one-character "band"), and worse, when a *neighbouring*
 * band still carries the old condition text the locator silently resolves to the
 * WRONG block and the test asserts against a neighbour's declarations. Both
 * happened to `RailOneColCollapseInline1711` when the band was narrowed from a
 * ceiling to a range.
 *
 * `name` defaults to every at-rule; pass `'@container'` to restrict.
 */
export function atRuleBlocks(css: string, name = ''): CssBlock[] {
  const comments = commentRanges(css)
  const pattern = name
    ? new RegExp(`${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^\\{]*)\\{`, 'g')
    : /@[\w-]+([^\{]*)\{/g
  const out: CssBlock[] = []
  let m: RegExpExecArray | null
  while ((m = pattern.exec(css)) !== null) {
    if (inComment(comments, m.index)) continue
    const open = m.index + m[0].length - 1
    const close = matchingBrace(css, open)
    if (close === -1) continue
    out.push({
      prelude: css.slice(m.index, open).trim(),
      body: css.slice(open + 1, close),
      start: m.index,
      end: close + 1,
    })
  }
  return out
}

/**
 * The block in `blocks` that most tightly encloses `offset`, or `undefined`.
 *
 * "Most tightly" is the largest `start` whose range still contains the offset,
 * which is the innermost block when the ranges are properly nested.
 */
export function innermostBlock(blocks: CssBlock[], offset: number): CssBlock | undefined {
  let best: CssBlock | undefined
  for (const block of blocks) {
    if (offset < block.start || offset > block.end) continue
    if (!best || block.start > best.start) best = block
  }
  return best
}

/**
 * The px bounds a width condition declares, `{}` when it declares none.
 *
 * `'(max-width: 118px)'` → `{max: 118}`; `'(min-width: 89px) and (max-width:
 * 117px)'` → `{min: 89, max: 117}`. `rem` resolves against the 16px root the
 * app already assumes, so `(max-width: 9rem)` reads as 144.
 *
 * This is what lets a test state what a band must MEAN — "its ceiling is the
 * 1-col detent's content box" — instead of restating its text. A band re-tuned
 * to a different range then fails the assertion with a number to look at, rather
 * than passing against a copy of the old bounds that nothing keeps in sync.
 */
export function widthRange(prelude: string): { min?: number; max?: number } {
  const read = (feature: string): number | undefined => {
    const hit = new RegExp(`\\(\\s*${feature}\\s*:\\s*([\\d.]+)\\s*(px|rem)\\s*\\)`).exec(prelude)
    if (!hit) return undefined
    return Number(hit[1]) * (hit[2] === 'rem' ? 16 : 1)
  }
  const min = read('min-width')
  const max = read('max-width')
  return { ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) }
}

/**
 * Read the app stylesheet.
 *
 * `src/lib/__tests__/helpers/` is three levels below `src/`, so the sheet is
 * `../../../index.css` from here. Exported as a function rather than a
 * module-level constant so a test can re-read after a fixture rewrites it.
 */
export function readCssSource(): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require('fs') as typeof import('fs')
  const path = require('path') as typeof import('path')
  return fs.readFileSync(path.resolve(__dirname, '../../../index.css'), 'utf8')
}

/**
 * The declared value of a CSS custom property, e.g. `--os-top-chrome-h`.
 *
 * `declarations()` deliberately skips them — its property pattern accepts
 * `prop` and `-vendor-prop` but not `--custom-prop`, because a custom property
 * is not a declaration the cascade resolves against anything. Yet a rule that
 * positions a box in terms of `var(--os-top-chrome-h)` cannot be checked without
 * knowing the token's value, and a test that guesses it is testing its own
 * guess.
 *
 * Scoped to one selector, and read out of a brace-matched body, so the value
 * comes from the rule that declares it rather than from a needle that would also
 * match a comment or a `--name` in an unrelated block.
 */
export function customProperty(css: string, name: string, selector = ':root'): string | undefined {
  const escaped = name.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, (char) => `\\${char}`)
  const pattern = new RegExp(`(?:^|[;{\\s])${escaped}\\s*:\\s*([^;}]+)`)
  for (const body of ruleBodies(css, selector)) {
    const flat = body.replace(/\/\*[\s\S]*?\*\//g, ' ')
    const hit = pattern.exec(flat)
    if (hit) return hit[1].trim()
  }
  return undefined
}

