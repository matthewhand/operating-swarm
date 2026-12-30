/**
 * The join between the rendered rail and the stylesheet, for "this seat is busy".
 *
 * Why this exists
 * ---------------
 * `os-agent-row--working-stack` / `os-fav-tile--working-stack` are applied by
 * `components/sidebar/rowsRender.tsx` and `components/sidebar/RailSections.tsx`
 * from the live working registry, and a rule that animates a descendant of that
 * class is the only thing that makes the seat *move*. The two were once checked
 * apart and did not meet: the rules named `.os-stacked-avatar--stacked`, which
 * only `AvatarStack` emits, while every seat that carries the busy class renders
 * `GroupAvatar` or a bare `AgentAvatar`. The class was applied, the CSS never
 * matched, and the row animated nothing — while two tests asserted
 * `classList.contains('…working-stack')` and passed.
 *
 * So a class-name assertion is not a weaker version of this check, it is a
 * different one that cannot fail. `expect(tile).toHaveClass('…working-stack')`
 * holds for a tile with no styles at all. What has to hold is "the sheet
 * animates an element that is actually inside this container", which needs both
 * halves: the parsed stylesheet and the rendered DOM.
 *
 * jsdom runs no keyframes and never loads `index.css`, so the assertable
 * contract is *which rule declares the animation*, parsed out of the real
 * stylesheet with PostCSS rather than grepped out of its source text.
 * `index.css` is ~7,100 lines and a literal needle there is the rotted
 * assertion this repo keeps replacing — it would also match a rule in a comment.
 * PostCSS ships with the Vite/Tailwind toolchain this project already uses, so
 * this adds no dependency.
 *
 * The reduced-motion guarantee is read the same way, and it is not
 * `animation: none` and nothing else: `prefers-reduced-motion` asks for no
 * motion, not for no state, and a working seat with no affordance at all reads
 * as broken rather than busy. Same decision as the avatar eye indicator in
 * `components/AgentAvatarEyes.tsx`, which keeps its dots and stops moving them.
 */

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import postcss, { type AtRule, type Declaration, type Rule } from 'postcss'

const HERE = dirname(fileURLToPath(import.meta.url))
const CSS_PATH = resolve(HERE, '../../index.css')

/**
 * The classes `rowsRender.tsx` / `RailSections.tsx` put on a seat whose
 * working registry has a live turn. Nothing else in the sheet may hang an
 * animation off these.
 */
export const BUSY_SEAT_CLASSES = [
  'os-agent-row--working-stack',
  'os-fav-tile--working-stack',
] as const

/**
 * The feature name alone also matches `no-preference`, which is ordinary
 * motion. A gated `animation: none` there is not the reduced-motion
 * cancellation, and collecting it lets that copy satisfy the lookup while the
 * `reduce` block has dropped the gate.
 */
const REDUCED_MOTION_REDUCE = /prefers-reduced-motion\s*:\s*reduce\b/i

/**
 * Leading override from `lib/motionPreference.ts`. Reduced-motion kills wear
 * it so an `always` preference (the unset default) keeps moving. The element
 * a rule paints is the selector with this prefix removed, which is how a
 * breath that is not itself gated still finds the cancellation that is.
 */
const AVATAR_MOTION_GATE = "html:not([data-avatar-motion='always']) "

function busyTarget(selector: string): string {
  const trimmed = selector.trim()
  return trimmed.startsWith(AVATAR_MOTION_GATE)
    ? trimmed.slice(AVATAR_MOTION_GATE.length).trim()
    : trimmed
}

export interface CssRule {
  selector: string
  decls: Record<string, string>
}

export interface SeatCss {
  /** Every rule whose selector mentions a busy-seat class. */
  busyRules: CssRule[]
  /** Those rules again, from inside a `prefers-reduced-motion: reduce` block. */
  reducedMotion: CssRule[]
  /** Per `@keyframes` name: the `transform` value of each stop, in order. */
  keyframeTransforms: Record<string, string[]>
}

function declRecord(container: Rule | AtRule): Record<string, string> {
  const out: Record<string, string> = {}
  container.each((child) => {
    if (child.type !== 'decl') return
    const decl = child as Declaration
    out[decl.prop.toLowerCase()] = decl.value.trim()
  })
  return out
}

function mentionsBusyClass(selector: string): boolean {
  return BUSY_SEAT_CLASSES.some((name) => selector.includes(`.${name}`))
}

/** Parse `index.css` once and pull out everything the busy-seat rules need. */
export function readSeatCss(path: string = CSS_PATH): SeatCss {
  const root = postcss.parse(readFileSync(path, 'utf8'), { from: path })
  const busyRules: CssRule[] = []
  const reducedMotion: CssRule[] = []
  const keyframeTransforms: Record<string, string[]> = {}

  root.walkRules((rule: Rule) => {
    for (const selector of rule.selectors.map((s) => s.trim())) {
      if (mentionsBusyClass(selector)) busyRules.push({ selector, decls: declRecord(rule) })
    }
  })
  root.walkAtRules('media', (at: AtRule) => {
    if (!REDUCED_MOTION_REDUCE.test(at.params || '')) return
    at.walkRules((rule: Rule) => {
      for (const selector of rule.selectors.map((s) => s.trim())) {
        if (mentionsBusyClass(selector)) {
          reducedMotion.push({ selector, decls: declRecord(rule) })
        }
      }
    })
  })
  root.walkAtRules(/^(-\w+-)?keyframes$/, (at: AtRule) => {
    const name = (at.params || '').trim()
    if (!name || keyframeTransforms[name]) return
    const transforms: string[] = []
    at.walkDecls('transform', (decl: Declaration) => {
      transforms.push(decl.value.trim())
    })
    keyframeTransforms[name] = transforms
  })

  return { busyRules, reducedMotion, keyframeTransforms }
}

/**
 * The `@keyframes` name a busy-seat rule asks for, when that name is actually
 * declared as a keyframes block in this sheet.
 *
 * `animation: none` answers `undefined`, which is what separates the live rule
 * from the reduced-motion one that cancels it. So does an `animation` naming a
 * keyframes block that does not exist: the browser would silently drop that
 * rule, so a rule left pointing at a deleted keyframes block is reported here as
 * no motion at all rather than as motion.
 */
export function motionNameFor(css: SeatCss, selector: string): string | undefined {
  for (const rule of css.busyRules) {
    if (rule.selector !== selector) continue
    const value = rule.decls.animation
    if (!value || value.trim() === 'none') continue
    const name = value.trim().split(/\s+/)[0]
    if (Object.prototype.hasOwnProperty.call(css.keyframeTransforms, name)) return name
  }
  return undefined
}

/**
 * Whether a keyframes block actually *moves* something: two or more distinct
 * `transform` values across its stops.
 *
 * Naming a keyframes block is not enough. A block with one `transform` value is
 * a still frame the browser animates forever while nothing changes on screen,
 * and the browser is the only thing that knows — which is why this asks the
 * sheet for the stops instead of trusting the name. This is the assertion that
 * goes red when the stops are flattened.
 */
export function keyframesMove(css: SeatCss, name: string): boolean {
  return new Set(css.keyframeTransforms[name] ?? []).size >= 2
}

/** Every selector in the sheet that animates something under a busy-seat class. */
export function animatedBusySelectors(css: SeatCss): string[] {
  const out = new Set<string>()
  for (const rule of css.busyRules) {
    const name = motionNameFor(css, rule.selector)
    if (name !== undefined && keyframesMove(css, name)) out.add(rule.selector)
  }
  return [...out]
}

/**
 * The class names a busy-seat rule needs *inside* the container: every class
 * after the first compound.
 *
 * The first compound is skipped deliberately. `.os-agent-row--working-stack`
 * sits on the container itself, so demanding that the container render its own
 * class would be vacuous, and the leading
 * `html:not([data-avatar-motion='always'])` is the motion gate rather than a
 * rendered element.
 */
export function requiredInnerClasses(selector: string): string[] {
  return selector
    .trim()
    .split(/\s+/)
    .slice(1)
    .flatMap((compound) => [...compound.matchAll(/\.([A-Za-z_][\w-]*)/g)].map((m) => m[1]))
}

function compoundsOf(selector: string): string[] {
  return selector.trim().split(/\s+/)
}

/** The busy-seat class a rendered element carries, or `undefined`. */
export function busySeatClassOf(element: Element): string | undefined {
  return BUSY_SEAT_CLASSES.find((name) => element.classList.contains(name))
}

/**
 * The keyframes name of the busy-seat motion this container *actually renders*.
 *
 * Three conditions, all of them necessary:
 *   1. the container carries a busy-seat class (so a tile that is not busy
 *      cannot pass),
 *   2. the sheet has a rule under that class animating some inner class, whose
 *      keyframes block moves, and
 *   3. the container contains an element with that class (so a rule naming a
 *      class no rendered component emits cannot pass).
 *
 * Returned `undefined` for every way of being dead, so a caller can assert on
 * the answer instead of on a substring not appearing.
 */
export function busySeatMotion(css: SeatCss, container: Element): string | undefined {
  const busy = busySeatClassOf(container)
  if (!busy) return undefined
  for (const rule of css.busyRules) {
    const compounds = compoundsOf(rule.selector)
    if (!compounds.some((compound) => compound === `.${busy}`)) continue
    const name = motionNameFor(css, rule.selector)
    if (name === undefined || !keyframesMove(css, name)) continue
    const targets = requiredInnerClasses(rule.selector).filter((cls) =>
      compounds.includes(`.${cls}`),
    )
    if (targets.some((cls) => container.querySelector(`.${cls}`))) return name
  }
  return undefined
}

/**
 * Busy-seat selectors that name a class none of `containers` renders.
 *
 * This is the "no rule in `index.css` targets a class no rendered component
 * emits" gate, answered against the DOM rather than against the source. It is
 * what catches the shape this bug took: the class was applied, the rule named a
 * class from a widget this row never renders, and nothing in the sheet or the
 * component could disagree.
 */
export function unrenderableBusySelectors(
  css: SeatCss,
  containers: readonly Element[],
): string[] {
  const rendered = new Set<string>()
  for (const container of containers) {
    for (const node of [container, ...Array.from(container.querySelectorAll('*'))]) {
      for (const cls of node.classList) rendered.add(cls)
    }
  }
  const out = new Set<string>()
  for (const rule of [...css.busyRules, ...css.reducedMotion]) {
    for (const cls of requiredInnerClasses(rule.selector)) {
      if (!rendered.has(cls)) out.add(`${rule.selector} -> .${cls}`)
    }
  }
  return [...out]
}

/**
 * The declarations the sheet keeps for a selector under reduced motion, or
 * `undefined` when the sheet has no such rule.
 */
export function reducedMotionDecls(
  css: SeatCss,
  selector: string,
): Record<string, string> | undefined {
  const target = busyTarget(selector)
  return css.reducedMotion.find((rule) => busyTarget(rule.selector) === target)?.decls
}

/**
 * Declarations that actually paint, so a geometry tweak cannot pass for one.
 *
 * `border-radius` is the trap: it is a *shape* declaration, it needs a border or
 * a background to be visible at all, and a prefix match on `border` would
 * accept it as the static busy mark. Hence an explicit list rather than a
 * prefix — every entry is a declaration that puts ink on its own.
 */
const PAINTING_DECLARATIONS = new Set([
  'box-shadow',
  'outline',
  'outline-color',
  'outline-style',
  'outline-width',
  'background',
  'background-color',
  'background-image',
  'border',
  'border-style',
  'border-width',
  'border-color',
])

/**
 * Whether reduced motion leaves a *static* busy affordance on this selector,
 * not merely a cancelled animation.
 *
 * A cancelled animation with nothing in its place is indistinguishable from an
 * idle seat, so this requires at least one declaration that still paints.
 */
export function reducedMotionStillMarksBusy(
  css: SeatCss,
  selector: string,
): boolean {
  const decls = reducedMotionDecls(css, selector)
  if (!decls) return false
  if (decls.animation?.trim() !== 'none') return false
  return Object.keys(decls).some((prop) => PAINTING_DECLARATIONS.has(prop))
}