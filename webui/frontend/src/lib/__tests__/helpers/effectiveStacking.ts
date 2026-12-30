/**
 * Effective stacking levels — the level a box actually competes at.
 *
 * WHY THIS EXISTS
 * ---------------
 * `z-index` does not compete globally. It competes inside the nearest ancestor
 * **stacking context**, so a descendant's number never reaches the root and
 * comparing two declared numbers that live in two different contexts proves
 * nothing.
 *
 * That is not a hypothetical trap. `ChatHeaderPillStacking1719.test.ts` asserted
 * the handle stays above the band as `30 < 50` and passed forever: the band lives
 * in the chat pane and the handle inside the rail, and the rail is a stacking
 * context, so the two numbers met in no comparison the browser ever makes. The
 * level that competes with the band is the RAIL's — 40 on mobile, 30 on desktop —
 * and on desktop that TIED the band's own 30. A tie goes to whichever box is later
 * in the layout row, so the band's background covered the 8px of handle that
 * deliberately overhangs the chat pane, for the band's full 3.5rem.
 *
 * So the comparison has to be derived from the ancestor chain, not read off two
 * declarations. This module is that derivation, and it follows the browser rather
 * than a rule of thumb:
 *
 *   1. `createsStackingContext(el)` — the triggers, in the list the browser uses.
 *      `container-type` is in it: `container-type: inline-size` applies
 *      `contain: layout`, and `contain: layout` establishes a stacking context.
 *      Omitting that property is most of why the rail read as transparent, because
 *      at the tablet pin its `position: static` leaves `z-index` inert to a
 *      reader who only knows the positioned-and-indexed rule.
 *   2. `resolveStacking(el)` — walk ancestors to the nearest stacking context. If
 *      there is one, the element is placed wherever THAT context is placed, so
 *      the level reaching the root is the context's, not the element's. If there is
 *      none, the element's own level reaches the root.
 *   3. `compareStacking(a, b)` — three outcomes, never two. TRAPPED, when one box's
 *      stacking context contains the other: the inner level is inert and the outer
 *      box wins outright. SAME CONTEXT, when both are members of one, so their own
 *      levels compete directly. NEITHER, when each sits in its own context and only
 *      the levels those contexts reach the root can compete. Equal levels in either
 *      comparable case are a TIE that document order breaks, so two matching
 *      numbers can never be read as "so it is fine".
 *
 * WHAT THIS IS NOT
 * ----------------
 * A static derivation from the RENDERED DOM and the PARSED stylesheet. It is not a
 * hit test and not a pixel measurement: jsdom has no layout engine and no
 * compositor, so nothing here observes a painted pixel. A green run means the
 * inputs the browser would use no longer permit the wrong paint order — read it as
 * that, never as a screenshot.
 *
 * The resolver's own limits, stated so a test can assert them rather than hope:
 *
 *   * Media queries resolve against a representative width per viewport
 *     (`VIEWPORT_PX`), and width features in `px` or `rem`. A `prefers-*`,
 *     `hover`/`pointer` or `orientation` feature is reported as UNDECIDABLE;
 *     `stackingDeclarationsHiddenAtRules` then names every stacking declaration
 *     the sheet hides behind one, so a `z-index` behind
 *     `@media (prefers-color-scheme: dark)` fails loudly instead of quietly
 *     resolving to nothing.
 *   * `@container` queries are NOT resolved — a container's inline size is a
 *     layout result jsdom does not compute. Same helper, same failure mode.
 *   * A rule is read for an element when the element's class list carries the
 *     selector's own compound with no descendant combinator after it.
 *     `descendantStackingDeclarations` names any stacking declaration a DESCENDANT
 *     rule makes for the same box, so omitting those loses nothing a test cares
 *     about: `.os-agent-sidebar--collapsed .os-rail-resizer` narrows the handle to
 *     10px, and reading it as the handle's own box would corrupt its geometry.
 *   * A box whose `z-index` cannot apply — `position: static` and not a flex or
 *     grid item — is scored at 0, which is what such a box paints as.
 *   * `z-index` applies to flex and grid items as well as to positioned boxes.
 *     That clause is not a nicety: the rail is a flex item in the row `App.tsx`
 *     renders, so its level stays live at the tablet pin, where `position: static`
 *     alone would make the same declaration inert.
 */
import { declarations } from './cssRules'

/* ------------------------------------------------------------------ *
 * Viewports
 * ------------------------------------------------------------------ */

export type Viewport = 'mobile' | 'tablet' | 'desktop'

/** A representative width per tier, so a media query can be resolved. */
export const VIEWPORT_PX: Record<Viewport, number> = { mobile: 390, tablet: 768, desktop: 1440 }

/** Tailwind's width breakpoints, which is how the component spells its own tiers. */
const TAILWIND_MIN_PX: Record<string, number> = {
  sm: 640,
  md: 768,
  lg: 1024,
  xl: 1280,
  '2xl': 1536,
}

/* ------------------------------------------------------------------ *
 * The stylesheet, read as rules with their at-rule ancestry
 * ------------------------------------------------------------------ */

export interface SheetRule {
  /** The prelude, comments stripped: a selector, or a comma-separated group. */
  selector: string
  body: string
  /** 0 for a rule declared at the top level, 1 inside an at-rule, and so on. */
  depth: number
  /** Enclosing at-rule preludes, outermost first, e.g. `@media (min-width: 1024px)`. */
  atRules: string[]
}

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, ' ')
}

function matchingBrace(css: string, openAt: number): number {
  let depth = 0
  for (let i = openAt; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1
    else if (css[i] === '}') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * Every rule in the sheet, in source order, tagged with the at-rules it sits in.
 *
 * Needed because a rule's own level is conditional far more often than it looks:
 * `index.css` gives the rail its desktop level inside `@media (min-width: 1024px)`,
 * and reading that declaration unconditionally would hand the desktop number to
 * the mobile and tablet tiers too.
 *
 * At-rules that are STATEMENTS (`@import`, `@plugin`, `@charset`) end at a `;` and
 * open no block, so they must not push onto the stack. Treating one as a block
 * swallows the at-rule that follows it and leaves every later rule looking nested,
 * which silently disables the whole sheet.
 */
export function sheetRules(css: string): SheetRule[] {
  const flat = stripComments(css)
  const out: SheetRule[] = []
  scan(flat, 0, flat.length, [], out)
  return out
}

/**
 * Scan one block, `[from, until)`, pushing the at-rule preludes it contains.
 *
 * `until` is what keeps the stack honest. A declaration block whose last
 * declaration carries no trailing `;` would otherwise let `indexOf('{')` reach
 * past the block's own `}` and swallow the next rule's prelude — and the stack
 * would then accumulate every at-rule in the sheet, marking top-level rules as
 * nested and silently disabling every one of them.
 */
function scan(flat: string, from: number, until: number, stack: string[], out: SheetRule[]): number {
  let i = from
  while (i < until) {
    while (i < until && (/\s/.test(flat[i]) || flat[i] === '}')) i += 1
    // Every exit below consumes the whole block. Returning `i` instead would hand
    // the caller a position still INSIDE this block, and the next prelude read
    // there would start with a stray `}`. Skipping the `}` above matters for the
    // same reason: a declaration block whose last declaration has no trailing `;`
    // leaves its own terminator sitting where a rule prelude would be read.
    if (i >= until) break
    const braceAt = flat.indexOf('{', i)
    const semiAt = flat.indexOf(';', i)
    if (semiAt !== -1 && (braceAt === -1 || semiAt < braceAt)) {
      i = semiAt + 1
      continue
    }
    if (braceAt === -1 || braceAt >= until) break
    const close = matchingBrace(flat, braceAt)
    if (close === -1 || close >= until) break
    const prelude = flat.slice(i, braceAt).trim()
    if (prelude.startsWith('@')) {
      i = scan(flat, braceAt + 1, close, [...stack, prelude], out)
    } else if (prelude) {
      out.push({
        selector: prelude,
        body: flat.slice(braceAt + 1, close),
        depth: stack.length,
        atRules: [...stack],
      })
      i = close + 1
    } else {
      i = braceAt + 1
    }
  }
  return until
}

/** Keyed by the sheet's own text, so a fixture that rewrites the CSS re-parses. */
const RULE_CACHE = new Map<string, SheetRule[]>()

function rulesOf(css: string): SheetRule[] {
  let cached = RULE_CACHE.get(css)
  if (!cached) {
    cached = sheetRules(css)
    RULE_CACHE.set(css, cached)
  }
  return cached
}

/* ------------------------------------------------------------------ *
 * At-rule applicability
 * ------------------------------------------------------------------ */

/**
 * `true` / `false` for a width-only at-rule, `null` when the feature needs a thing
 * this module cannot see.
 *
 * `null` is a third answer on purpose: `stackingDeclarationsHiddenAtRules` lets a
 * test assert that no box it is resolving takes a stacking declaration from one.
 */
export function atRuleApplies(prelude: string, viewport: Viewport): boolean | null {
  const params = prelude.replace(/^@[\w-]+\s*/, '')
  const conditions = params.match(/\(([^)]*)\)/g) ?? []
  if (conditions.length === 0) return true
  const width = VIEWPORT_PX[viewport]
  for (const raw of conditions) {
    const cond = raw.slice(1, -1).replace(/\s+/g, '')
    const bound = /^(min|max)-width:(\d+)(px|rem)$/.exec(cond)
    if (bound) {
      const px = Number(bound[2]) * (bound[3] === 'rem' ? 16 : 1)
      if (bound[1] === 'min' ? width < px : width > px) return false
      continue
    }
    return null
  }
  return true
}

/** Does this rule apply at `viewport`? An undecidable at-rule never applies. */
function ruleActive(rule: SheetRule, viewport: Viewport): boolean {
  return rule.atRules.every((prelude) => atRuleApplies(prelude, viewport) === true)
}

/**
 * At-rules whose block is a keyframe track, a font face or a custom-property
 * registration rather than a conditional block.
 *
 * A track's `opacity: 0.2` is a value the animation interpolates, not a stacking
 * context a rule establishes, so these must not be reported as places where a
 * stacking declaration is hiding.
 */
function isDeclarativeAtRule(prelude: string): boolean {
  return /^@(keyframes|-webkit-keyframes|font-face|property|page|counter-style|font-feature-values)\b/.test(
    prelude,
  )
}

/* ------------------------------------------------------------------ *
 * A box's own declarations
 * ------------------------------------------------------------------ */

/** The element's class list, whitespace-separated, in source order. */
export function classTokens(el: Element): string[] {
  return (el.getAttribute('class') ?? '').split(/\s+/).filter(Boolean)
}

function utilityActive(tokenName: string, viewport: Viewport): boolean {
  const colon = tokenName.indexOf(':')
  if (colon === -1) return true
  const from = TAILWIND_MIN_PX[tokenName.slice(0, colon)]
  if (from === undefined) return false
  return VIEWPORT_PX[viewport] >= from
}

const DISPLAY_UTILITIES: Record<string, string> = {
  flex: 'flex',
  'inline-flex': 'inline-flex',
  grid: 'grid',
  'inline-grid': 'inline-grid',
  block: 'block',
  hidden: 'none',
}

/** Split a selector on whitespace, ignoring whitespace inside `()`, `[]` and quotes. */
function splitCompounds(prelude: string): string[] {
  const out: string[] = []
  let depth = 0
  let quote = ''
  let current = ''
  for (const char of prelude) {
    if (quote) {
      current += char
      if (char === quote) quote = ''
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current += char
      continue
    }
    if (char === '(' || char === '[') depth += 1
    if (char === ')' || char === ']') depth -= 1
    if (/\s/.test(char) && depth === 0) {
      if (current) out.push(current)
      current = ''
      continue
    }
    current += char
  }
  if (current) out.push(current)
  return out
}

/**
 * Does `prelude` declare the box ITSELF — `selector` as its subject, with no
 * descendant combinator after it?
 *
 * `.os-fav-tile` is the subject of `.os-fav-tile:hover` and of `.os-fav-tile__badge`'s
 * `.os-fav-tile:hover .os-fav-tile__shortcut` ancestor, but a rule like
 * `.os-agent-sidebar--collapsed .os-rail-resizer` describes the handle only in the
 * COLLAPSED rail. Reading that one as the handle's own box would hand it the
 * collapsed pane's 10px width, so descendant rules are not read at all.
 * `descendantStackingDeclarations` below is how a test asserts none was missed.
 */
export function declaresOwnBox(prelude: string, selector: string): boolean {
  return prelude
    .split(',')
    .some((part) => {
      const compounds = splitCompounds(part.trim())
      return compounds.length === 1 && compounds[0] === selector
    })
}

/**
 * A box's own resolved declarations at `viewport`: Tailwind utilities from the
 * rendered class list first, then `index.css`.
 *
 * The sheet is `@import "tailwindcss"` at line 1, so every hand-written rule below
 * it is unlayered and outranks a utility — hence the order. Within `index.css`,
 * later rules outrank earlier ones, so the declaration the cascade picks is the one
 * that survives, and only rules that declare the box itself are read.
 */
/**
 * Tailwind v4's `max-w-*` container scale, in rem. Read from the utility's own
 * name rather than guessed, because a reader that cannot resolve a declared
 * width cannot tell a viewport-bound box from one that sized itself off the
 * left edge of a 320px phone — which is the defect this was added for.
 */
const MAX_W_CONTAINER_REM: Record<string, number> = {
  xs: 20,
  sm: 24,
  md: 28,
  lg: 32,
  xl: 36,
  '2xl': 42,
  '3xl': 48,
  '4xl': 56,
  '5xl': 64,
  '6xl': 72,
  '7xl': 80,
}
/**
 * Tailwind v4's spacing scale is `--spacing` (0.25rem) per step, so `top-4` is
 * `calc(var(--spacing) * 4)`. An edge offset is what decides WHICH band of the
 * viewport a fixed box claims, so a resolver that cannot read `top-4` cannot
 * tell a bottom-docked overlay from a top-docked one.
 */
/** The utility's own name, with any responsive/state variant prefix removed. */
function bareUtility(tokenName: string): string {
  const colon = tokenName.indexOf(':')
  return colon === -1 ? tokenName : tokenName.slice(colon + 1)
}
/** The four edges an `inset-*` utility writes, as `[property, value]` pairs. */
function edgeDeclarations(bare: string): Array<[string, string]> {
  const auto = /^(inset|top|right|bottom|left)-auto$/.exec(bare)
  if (auto) {
    const edges = auto[1] === 'inset' ? ['top', 'right', 'bottom', 'left'] : [auto[1]]
    return edges.map(edge => [edge, 'auto'] as [string, string])
  }
  const step = /^(inset|top|right|bottom|left)-(\d+)$/.exec(bare)
  if (!step) return []
  const rem = `${Number(step[2]) * 0.25}rem`
  const edges = step[1] === 'inset' ? ['top', 'right', 'bottom', 'left'] : [step[1]]
  return edges.map(edge => [edge, rem] as [string, string])
}
export function ownDeclarations(el: Element, viewport: Viewport, css: string): Record<string, string> {
  const out: Record<string, string> = {}
  const tokens = classTokens(el)

  // 1. Tailwind utilities.
  for (const token of tokens) {
    if (!utilityActive(token, viewport)) continue
    const bare = bareUtility(token)
    const z = /^(?:[a-z0-9]+:)?z-(-?\d+)$/.exec(token)
    if (z) out['z-index'] = z[1]
    const p = /^(?:[a-z0-9]+:)?(relative|absolute|fixed|sticky)$/.exec(token)
    if (p) out['position'] = p[1]
    const display = DISPLAY_UTILITIES[token]
    if (display !== undefined) out['display'] = display
    const container = /^max-w-([a-z0-9]+)$/.exec(bare)
    if (container && MAX_W_CONTAINER_REM[container[1]] !== undefined) {
      out['max-width'] = `${MAX_W_CONTAINER_REM[container[1]]}rem`
    }
    for (const [property, value] of edgeDeclarations(bare)) out[property] = value
  }

  // 2. index.css, in source order so the cascade's own last-wins rule holds.
  for (const token of tokens) {
    if (!token.startsWith('os-')) continue
    const selector = `.${token}`
    for (const rule of rulesOf(css)) {
      if (!ruleActive(rule, viewport)) continue
      if (!declaresOwnBox(rule.selector, selector)) continue
      Object.assign(out, declarations(rule.body))
    }
  }
  return out
}

/* ------------------------------------------------------------------ *
 * Stacking contexts
 * ------------------------------------------------------------------ */

/** `position` values that make a `z-index` meaningful on a box. */
const POSITIONED = new Set(['relative', 'absolute', 'fixed', 'sticky'])

/** A parent `display` that makes `z-index` meaningful on its items. */
const ITEM_PARENT_DISPLAY = /^(flex|inline-flex|grid|inline-grid)$/

/**
 * Properties that establish a stacking context on a box even with `z-index: auto`.
 *
 * `container-type` is the one that was missing, and its absence is most of why this
 * defect was invisible.
 */
export const STACKING_CONTEXT_TRIGGERS = [
  'backdrop-filter',
  'filter',
  'transform',
  'perspective',
  'mix-blend-mode',
  'isolation',
  'will-change',
  'contain',
  'mask',
  'mask-image',
  'clip-path',
  'container-type',
  'opacity',
] as const

const WILL_CHANGE_TRIGGERS = [
  'transform',
  'filter',
  'opacity',
  'perspective',
  'backdrop-filter',
  'mask',
  'clip-path',
  'contain',
  'isolation',
  'mix-blend-mode',
  'z-index',
]

const CONTAIN_TRIGGERS = ['layout', 'paint', 'strict', 'content']

/** Does this trigger property, at this value, establish a stacking context? */
export function triggerApplies(prop: string, value: string): boolean {
  const v = value.trim().toLowerCase()
  if (v === '' || v === 'none' || v === 'normal' || v === 'auto' || v === 'initial') return false
  if (prop === 'opacity') {
    const n = Number(v)
    return Number.isNaN(n) || n < 1
  }
  if (prop === 'isolation') return v === 'isolate'
  if (prop === 'contain') return CONTAIN_TRIGGERS.some((keyword) => v.includes(keyword))
  if (prop === 'will-change') return WILL_CHANGE_TRIGGERS.some((name) => v.includes(name))
  return true
}

/**
 * Does `z-index` apply to this box at all?
 *
 * It applies to positioned boxes, and to flex and grid items even when they are
 * `position: static`.
 */
export function zIndexApplies(el: Element, viewport: Viewport, css: string): boolean {
  const own = ownDeclarations(el, viewport, css)
  if (POSITIONED.has((own['position'] ?? '').trim())) return true
  const parent = el.parentElement
  if (!parent) return false
  const parentDisplay = (ownDeclarations(parent, viewport, css)['display'] ?? '').trim()
  return ITEM_PARENT_DISPLAY.test(parentDisplay)
}

/** Does this box establish a stacking context at `viewport`? */
export function createsStackingContext(el: Element, viewport: Viewport, css: string): boolean {
  const decls = ownDeclarations(el, viewport, css)
  for (const prop of STACKING_CONTEXT_TRIGGERS) {
    const value = decls[prop]
    if (value !== undefined && triggerApplies(prop, value)) return true
  }
  const z = decls['z-index']
  return z !== undefined && z !== 'auto' && zIndexApplies(el, viewport, css)
}

/**
 * The level this box occupies in the context it is a member of.
 *
 * `auto`, an absent declaration, and a declaration that cannot apply all score 0,
 * because that is what such a box paints as. The distinction that matters is not the
 * value but WHICH context the box belongs to, and that is `resolveStacking`.
 */
export function levelWithinContext(el: Element, viewport: Viewport, css: string): number {
  const z = ownDeclarations(el, viewport, css)['z-index']
  if (z === undefined || z === 'auto') return 0
  const n = Number(z)
  return Number.isFinite(n) ? n : 0
}

/* ------------------------------------------------------------------ *
 * Resolution through the ancestor chain
 * ------------------------------------------------------------------ */

export interface StackingResolution {
  /** Nearest ancestor stacking context, or `null` when the element is in the root. */
  context: Element | null
  /** `el`'s own level inside `context`. */
  level: number
  /** The level that reaches the ROOT stacking context — not `level` unless untrapped. */
  rootLevel: number
  /** The box whose own declaration produced `rootLevel`. */
  rootLevelOwner: Element
  /** Every ancestor stacking context, nearest first. */
  chain: Element[]
}

export function resolveStacking(el: Element, viewport: Viewport, css: string): StackingResolution {
  const chain: Element[] = []
  let ancestor = el.parentElement
  while (ancestor && !createsStackingContext(ancestor, viewport, css)) ancestor = ancestor.parentElement
  if (!ancestor) {
    const own = levelWithinContext(el, viewport, css)
    return { context: null, level: own, rootLevel: own, rootLevelOwner: el, chain }
  }
  const outer = resolveStacking(ancestor, viewport, css)
  chain.push(ancestor, ...outer.chain)
  return {
    context: ancestor,
    level: levelWithinContext(el, viewport, css),
    rootLevel: outer.rootLevel,
    rootLevelOwner: outer.rootLevelOwner,
    chain,
  }
}

/* ------------------------------------------------------------------ *
 * Comparing two boxes
 * ------------------------------------------------------------------ */

export interface StackingComparison {
  /**
   * The nearest stacking context that contains BOTH boxes, or `null` when they only
   * meet at the root context.
   *
   * This is the context their levels are compared IN, and it is why two declared
   * numbers are not enough:
   *
   *   * handle vs band — the rail and the band are sibling contexts, so `null`: they
   *     meet at the root, and what meets there is 40 against 30. The handle's 50 is
   *     not in this comparison at all.
   *   * search row vs handle — both are members of the rail, so the rail: 51 against
   *     50, their own declarations, a genuine comparison.
   *   * band vs pill — both are members of the band, so the band: 30 against 20.
   */
  sharedContext: Element | null
  /** `a`'s own declared level — what a raw read of the stylesheet reports. */
  aOwnLevel: number
  /** `b`'s own declared level. */
  bOwnLevel: number
  /**
   * The box whose own declaration places each box inside `sharedContext`.
   *
   * For the handle that is the rail, not the handle: a descendant's number never
   * reaches past its context. `aVia === a` is therefore the signal that nothing was
   * resolved and the comparison is the decorative one.
   */
  aVia: Element
  bVia: Element
  /** The level each box competes at inside `sharedContext`. */
  aLevel: number
  bLevel: number
  /**
   * `a` places ITSELF in `sharedContext` — nothing on its ancestor chain carries the
   * level instead.
   *
   * False for the handle, because the rail carries it, and for the pill, because the
   * band does. That is the structural form of "this number is inert out there", and
   * unlike a comparison it does not change when the number does.
   */
  aPlacesItself: boolean
  bPlacesItself: boolean
  /**
   * The effective levels are equal. Then the paint order is decided by DOCUMENT
   * ORDER, not by these numbers, so "they are equal so it is fine" is exactly the
   * wrong reading: swapping the two boxes swaps the winner.
   */
  tie: boolean
  /** Who paints over whom. `null` only when asked about a box against itself. */
  aOverB: boolean | null
  /** A sentence naming the levels, the contexts and the tie, for assertion messages. */
  reason: string
}

/** A stable, readable name for a box, so failures say which box they mean. */
export function labelOf(el: Element): string {
  const id = el.getAttribute('data-testid')
  const cls = classTokens(el).find((t) => t.startsWith('os-'))
  return `${el.tagName.toLowerCase()}${id ? `[${id}]` : cls ? `.${cls}` : ''}`
}

/** `a` comes after `b` in document order, which is what breaks a level tie. */
export function laterInDocumentOrder(a: Element, b: Element): boolean {
  return (b.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
}

/** `el` itself if it opens a stacking context, otherwise its nearest ancestor that does. */
function contextOrSelf(el: Element, viewport: Viewport, css: string): Element | null {
  if (createsStackingContext(el, viewport, css)) return el
  let ancestor = el.parentElement
  while (ancestor && !createsStackingContext(ancestor, viewport, css)) ancestor = ancestor.parentElement
  return ancestor
}

/**
 * The nearest stacking context containing BOTH boxes, or `null` for the root context.
 *
 * Only ancestor-or-self contexts count. Two boxes in unrelated sibling contexts share
 * none, and neither does a box and something deeper inside its own context's
 * subtree beyond that context itself.
 */
function nearestSharedContext(a: Element, b: Element, viewport: Viewport, css: string): Element | null {
  const contextsOf = (el: Element): Element[] => {
    const out: Element[] = []
    if (createsStackingContext(el, viewport, css)) out.push(el)
    let ancestor = el.parentElement
    while (ancestor && !createsStackingContext(ancestor, viewport, css)) ancestor = ancestor.parentElement
    for (let cur = ancestor; cur; cur = cur.parentElement) {
      if (createsStackingContext(cur, viewport, css)) out.push(cur)
    }
    return out
  }
  const inA = contextsOf(a)
  const inB = contextsOf(b)
  for (const candidate of inA) {
    if (inB.includes(candidate)) return candidate
  }
  return null
}

/**
 * Which box's own declaration places `el` inside `shared`, and at what level.
 *
 * Climbing, not guessing: start at `el`'s nearest context-or-self and walk outward
 * until the next context up is `shared`, or until there is none — the root. Each
 * step is one box that carries the level instead of `el`.
 */
function branchIn(
  el: Element,
  shared: Element | null,
  viewport: Viewport,
  css: string,
): { box: Element; level: number } {
  let box = contextOrSelf(el, viewport, css) ?? el
  for (;;) {
    // `box` IS `shared`, so `el` is a direct member and its own level competes.
    if (shared !== null && box === shared) {
      return { box: el, level: levelWithinContext(el, viewport, css) }
    }
    const parent = box.parentElement
    if (parent === null || !createsStackingContext(parent, viewport, css)) {
      return { box, level: levelWithinContext(box, viewport, css) }
    }
    if (shared !== null && parent === shared) {
      return { box, level: levelWithinContext(box, viewport, css) }
    }
    box = parent
  }
}

/**
 * Paint order between two boxes, the way the browser decides it.
 *
 * Paint order is decided in ONE place: the nearest stacking context that contains
 * both boxes. Inside it each box is placed by whichever of its own boxes reaches
 * that context, and the higher level wins. Two equal levels are a TIE that document
 * order breaks.
 *
 * Resolving is what separates a real comparison from a decorative one. The rail's
 * resize handle declares `z-index: 50` and the band declares 30; reading those two
 * numbers says the handle wins. They are members of DIFFERENT contexts — the
 * handle's nearest context is the rail — so what reaches the shared context is the
 * rail's level against the band's. The 50 orders the handle against its siblings
 * inside the rail and reaches nothing else. And had the rail been left at 30, the
 * resolved comparison would have been `30 > 30`, which fails, where `50 > 30` never
 * could.
 */
export function compareStacking(
  a: Element,
  b: Element,
  viewport: Viewport,
  css: string,
): StackingComparison {
  const shared = nearestSharedContext(a, b, viewport, css)
  const branchA = branchIn(a, shared, viewport, css)
  const branchB = branchIn(b, shared, viewport, css)
  const tie = a !== b && branchA.level === branchB.level
  const aOverB =
    a === b
      ? null
      : tie
        ? laterInDocumentOrder(branchA.box, branchB.box)
        : branchA.level > branchB.level
  const sharedName = shared === null ? 'the root stacking context' : labelOf(shared)
  const resolved = branchA.box === a && branchB.box === b ? '' : ' — not their own numbers'
  const reason =
    a === b
      ? `${labelOf(a)} cannot be compared with itself`
      : tie
        ? `${labelOf(branchA.box)} and ${labelOf(branchB.box)} both sit at ${branchA.level} in ${sharedName} — a TIE, so document order decides and ${
            aOverB ? labelOf(branchA.box) : labelOf(branchB.box)
          } paints over the other`
        : `${labelOf(branchA.box)} sits at ${branchA.level} and ${labelOf(branchB.box)} at ${branchB.level} in ${sharedName}${resolved}`

  return {
    sharedContext: shared,
    aOwnLevel: levelWithinContext(a, viewport, css),
    bOwnLevel: levelWithinContext(b, viewport, css),
    aVia: branchA.box,
    bVia: branchB.box,
    aLevel: branchA.level,
    bLevel: branchB.level,
    aPlacesItself: branchA.box === a,
    bPlacesItself: branchB.box === b,
    tie,
    aOverB,
    reason,
  }
}

/* ------------------------------------------------------------------ *
 * Coverage: what the resolver is not allowed to miss
 * ------------------------------------------------------------------ */

/** Declarations that can move a box between stacking contexts or change its level. */
const STACKING_DECLARATIONS = [
  'z-index',
  'position',
  'opacity',
  'transform',
  'perspective',
  'filter',
  'backdrop-filter',
  'mix-blend-mode',
  'isolation',
  'will-change',
  'contain',
  'mask',
  'mask-image',
  'clip-path',
  'container-type',
  'display',
]

/**
 * The subset that changes how THIS box paints: its level, and whether it opens a
 * stacking context at all.
 *
 * `display` is deliberately absent. It reaches the resolver only through a PARENT
 * (`z-index` applies to flex and grid items), and no rule of the form
 * `ancestor .box` can restyle that ancestor — so a `display` in a descendant rule
 * for this box cannot move it in the paint order.
 */
const BOX_STACKING_PROPERTIES = ['z-index', 'position', ...STACKING_CONTEXT_TRIGGERS]

/**
 * Stacking declarations the sheet hides behind at-rules this module cannot decide.
 *
 * `@container` queries are the important case: a container's inline size is a
 * layout result jsdom never computes, so a `z-index` behind
 * `@container (max-width: 160px)` would simply be dropped from the resolution.
 * Rather than pretend otherwise, this names it — and a test asserts the list is
 * empty for the selectors it actually resolves, so a future `@container` `z-index`
 * fails loudly instead of quietly changing nothing.
 *
 * `prefers-reduced-motion`, `hover`/`pointer` and `@supports` are likewise
 * undecidable, but only for the selectors named in the call.
 */
export function stackingDeclarationsHiddenAtRules(
  css: string,
  selectors: string[],
): { selector: string; atRule: string; declaration: string; value: string }[] {
  const hidden: { selector: string; atRule: string; declaration: string; value: string }[] = []
  for (const rule of rulesOf(css)) {
    const subject = selectors.find((selector) => declaresOwnBox(rule.selector, selector))
    if (subject === undefined) continue
    const blocked = rule.atRules.find(
      (prelude) => !isDeclarativeAtRule(prelude) && atRuleApplies(prelude, 'desktop') === null,
    )
    if (blocked === undefined) continue
    const decls = declarations(rule.body)
    for (const prop of STACKING_DECLARATIONS) {
      if (decls[prop] === undefined) continue
      hidden.push({ selector: subject, atRule: blocked, declaration: prop, value: decls[prop] })
    }
  }
  return hidden
}

/**
 * Every stacking declaration a DESCENDANT rule makes about `selectors`.
 *
 * The complement of `declaresOwnBox`: since descendant rules are not read, this is
 * how a test proves that omitting them loses nothing that could change a paint
 * order. A hit means a rule styles one of these boxes under an ancestor condition —
 * `.os-agent-sidebar--collapsed .os-rail-resizer` narrows the handle to 10px, for
 * instance — and the resolver would ignore it.
 *
 * A comma-part counts when its LAST compound is the box, or a modifier of it, so
 * `.os-agent-pill .os-navbar-edit-btn` is excluded: that rule styles the button,
 * not the pill.
 */
export function descendantStackingDeclarations(
  css: string,
  selectors: string[],
): { selector: string; rule: string; declaration: string; value: string }[] {
  const out: { selector: string; rule: string; declaration: string; value: string }[] = []
  const isBox = (compound: string, selector: string): boolean =>
    compound === selector ||
    compound.startsWith(`${selector}--`) ||
    compound.startsWith(`${selector}:`) ||
    compound.startsWith(`${selector}[`)
  for (const rule of rulesOf(css)) {
    for (const part of rule.selector.split(',')) {
      const compounds = splitCompounds(part.trim())
      if (compounds.length < 2) continue
      const selector = selectors.find((candidate) =>
        isBox(compounds[compounds.length - 1], candidate),
      )
      if (selector === undefined) continue
      const decls = declarations(rule.body)
      for (const prop of BOX_STACKING_PROPERTIES) {
        if (decls[prop] === undefined) continue
        out.push({ selector, rule: part.trim(), declaration: prop, value: decls[prop] })
      }
    }
  }
  return out
}
