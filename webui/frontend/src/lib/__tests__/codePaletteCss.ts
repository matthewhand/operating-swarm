/**
 * The code palette's contract, read out of the stylesheet.
 *
 * Why this exists instead of `expect(css).toContain(...)`
 * -----------------------------------------------------
 * A substring assertion over a stylesheet passes on a comment, so it cannot
 * tell a declaration from the prose describing it — and the prose here is
 * exactly where the interesting claims live. This module reads *declarations*:
 * it splits the source into rules, keeps each declaration with the selector
 * that declares it, substitutes `var()` against the declarations that are in
 * scope for a given element, resolves `color-mix()` as sRGB arithmetic, and
 * hands back numbers. A claim about a colour is then a claim about a colour.
 *
 * What it models, and the trap it exists to catch
 * ------------------------------------------------
 * A `var()` inside a custom property is substituted when the property's
 * COMPUTED value is computed — that is, on the element that DECLARES it. So a
 * token declared only in `:root` is resolved against `:root`'s own theme and
 * then inherited as a finished value. The app shell mounts a nested
 * `data-theme` (`App.tsx`), and the proof routes mount their own, so a nested
 * light subtree under a dark root is a shape this codebase actually produces.
 * `resolveCodePalette(source, { rootScheme, nestedScheme })` walks that chain
 * the way the engine does, which is why it can tell a scope-complete palette
 * from one that only happens to be right at the root.
 *
 * What it is NOT
 * --------------
 * This is arithmetic over parsed declarations. It is not a layout engine, not a
 * cascade over real DOM, and not a substitute for `npm run measure:ci` or for a
 * browser reading `getComputedStyle` off the BUILT stylesheet. It cannot see a
 * rule it was not told about, so `codePaletteScopes` reports every selector
 * that declares a palette token and the tests assert on that set — a new scope
 * is a failing test, not a silently ignored one.
 */

export type Scheme = 'light' | 'dark'

export interface CssRule {
  /** The selector list, split on commas and whitespace-normalised. */
  selectors: string[]
  /** Declarations in this block, last one winning for a repeated property. */
  decls: Record<string, string>
  /** Enclosing at-rule preludes, outermost first (`@media …`). */
  context: string[]
}

/** Remove comments, so a `/* … *\/` cannot be read as a declaration. */
export function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ')
}

function splitDeclarations(body: string): Record<string, string> {
  const decls: Record<string, string> = {}
  let depth = 0
  let start = 0
  const parts: string[] = []
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    else if (ch === ';' && depth === 0) {
      parts.push(body.slice(start, i))
      start = i + 1
    }
  }
  parts.push(body.slice(start))
  for (const part of parts) {
    const at = part.indexOf(':')
    if (at === -1) continue
    const property = part.slice(0, at).trim()
    const value = part.slice(at + 1).trim()
    if (!property || !value) continue
    decls[property] = value
  }
  return decls
}

function normaliseSelector(selector: string): string {
  return selector.replace(/\s+/g, ' ').trim()
}

/**
 * Every rule in the source, with the enclosing at-rule chain recorded.
 *
 * `@plugin "daisyui/theme" { name: "dark"; … }` is not a selector rule, so it
 * is reported under the synthetic selector `daisyui-theme:dark` — the theme's
 * base colours have no selector in the file, and inventing one here is how the
 * test can still talk about them.
 */
export function parseCssRules(source: string): CssRule[] {
  const text = stripCssComments(source)
  const rules: CssRule[] = []
  const stack: { prelude: string; bodyStart: number; context: string[] }[] = []
  let preludeStart = 0

  const collect = (selector: string, body: string, context: string[]) => {
    const decls = splitDeclarations(body)
    const selectors = selector
      .split(',')
      .map(normaliseSelector)
      .filter(Boolean)
    if (selectors.length) rules.push({ selectors, decls, context })
  }

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '{') {
      const prelude = normaliseSelector(text.slice(preludeStart, i))
      stack.push({ prelude, bodyStart: i + 1, context: stack.map((f) => f.prelude) })
      preludeStart = i + 1
    } else if (ch === '}' && stack.length) {
      const frame = stack.pop() as { prelude: string; bodyStart: number; context: string[] }
      const body = text.slice(frame.bodyStart, i)
      preludeStart = i + 1
      if (frame.prelude.startsWith('@plugin "daisyui/theme"')) {
        const name = /name:\s*"([^"]+)"/.exec(body)?.[1]
        const decls = splitDeclarations(body.slice(body.indexOf(';') + 1))
        rules.push({
          selectors: [`daisyui-theme:${name ?? 'unknown'}`],
          decls,
          context: frame.context,
        })
      } else if (frame.prelude.startsWith('@')) {
        continue
      } else {
        collect(frame.prelude, body, frame.context)
      }
    }
  }
  return rules
}

/** The declarations `selector` sets, later rules winning, or null if absent. */
export function declarationsFor(
  rules: CssRule[],
  selector: string,
  property?: string,
): Record<string, string> | null {
  let found: Record<string, string> | null = null
  for (const rule of rules) {
    if (!rule.selectors.includes(selector)) continue
    found = { ...(found ?? {}), ...rule.decls }
  }
  if (!found) return null
  if (property === undefined) return found
  return property in found ? found : null
}

/** Substitute every `var()` in `value`, delegating the lookup to `replace`. */
function substituteWith(
  value: string,
  replace: (match: string, name: string, fallback?: string) => string,
): string {
  return value.replace(
    /var\(\s*(--[a-zA-Z0-9-]+)\s*(?:,([^()]*(?:\([^()]*\)[^()]*)*))?\)/g,
    (match, name, fallback) => replace(match, name, fallback),
  )
}

function substitute(value: string, vars: Record<string, string>, seen: Set<string>): string {
  return substituteWith(value, (_match, name, fallback) => {
    if (seen.has(name)) throw new Error(`cyclic custom property ${name} in ${value}`)
    if (name in vars) {
      const next = new Set(seen)
      next.add(name)
      return substitute(vars[name], vars, next)
    }
    if (fallback === undefined) throw new Error(`undeclared custom property ${name} in ${value}`)
    return fallback.trim()
  })
}

export type Rgb = [number, number, number]

function parseRgbLiteral(literal: string): Rgb {
  const hex = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(literal)
  if (hex) {
    const digits = hex[1]
    const full =
      digits.length === 3
        ? digits
            .split('')
            .map((d) => d + d)
            .join('')
        : digits
    return [
      parseInt(full.slice(0, 2), 16),
      parseInt(full.slice(2, 4), 16),
      parseInt(full.slice(4, 6), 16),
    ]
  }
  const fn = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i.exec(literal)
  if (fn) return [Number(fn[1]), Number(fn[2]), Number(fn[3])]
  throw new Error(`not an opaque sRGB literal: ${literal}`)
}

/**
 * Resolve a declaration value to sRGB, substituting `var()` and evaluating
 * `color-mix(in srgb, …)`. Anything else throws rather than guessing: a silent
 * fallback would let a palette value this module does not understand read as a
 * palette value it does.
 */
export function resolveRgb(value: string, vars: Record<string, string>): Rgb {
  const resolved = substitute(value.trim(), vars, new Set())
  const mix = /^color-mix\(\s*in srgb\s*,([\s\S]*)\)$/i.exec(resolved)
  if (mix) {
    const parts: string[] = []
    let depth = 0
    let start = 0
    for (let i = 0; i < mix[1].length; i += 1) {
      const ch = mix[1][i]
      if (ch === '(') depth += 1
      else if (ch === ')') depth -= 1
      else if (ch === ',' && depth === 0) {
        parts.push(mix[1].slice(start, i))
        start = i + 1
      }
    }
    parts.push(mix[1].slice(start))
    const [aRaw, bRaw] = parts
    const read = (part: string): { rgb: Rgb; weight: number | null } => {
      const trimmed = part.trim()
      const pct = /^(.*?)\s+([\d.]+)%$/.exec(trimmed)
      if (pct) {
        return { rgb: resolveRgb(pct[1], vars), weight: Number(pct[2]) / 100 }
      }
      return { rgb: resolveRgb(trimmed, vars), weight: null }
    }
    const a = read(aRaw)
    const b = read(bRaw)
    const wa = a.weight ?? 1 - (b.weight ?? 0)
    const wb = b.weight ?? 1 - wa
    const sum = wa + wb
    return [
      (a.rgb[0] * wa + b.rgb[0] * wb) / sum,
      (a.rgb[1] * wa + b.rgb[1] * wb) / sum,
      (a.rgb[2] * wa + b.rgb[2] * wb) / sum,
    ]
  }
  return parseRgbLiteral(resolved)
}

export function relativeLuminance(rgb: Rgb): number {
  const channel = (value: number) => {
    const c = value / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  const [r, g, b] = rgb.map(channel) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const [light, dark] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x)
  return (light + 0.05) / (dark + 0.05)
}

/**
 * True when the channels agree closely enough to read as one grey.
 *
 * Not "exactly equal", because the theme's own light neutrals are not exactly
 * equal: `--color-base-300` is `#d4d4d8` and `--color-base-200` is `#e8e8ea` —
 * four units of cool cast each — and the surface is a mix of them. The budget is
 * therefore the theme's own spread, which a colour with a real hue in it (the
 * bright red this replaced spread 169 channels) misses by a wide margin.
 */
export function isNeutralGrey(rgb: Rgb): boolean {
  return Math.round((Math.max(...rgb) - Math.min(...rgb)) * 100) / 100 <= 4
}

const SCHEME_SELECTORS: Record<Scheme, string[]> = {
  // What an element that itself carries `data-theme="dark"` (or no attribute,
  // which this stylesheet's default theme treats as dark) matches.
  dark: [':root', 'html', '[data-theme]', '[data-theme="dark"]'],
  light: [':root', 'html', '[data-theme]', '[data-theme="light"]'],
}

/**
 * One element's custom properties: cascade first, then resolve them together.
 *
 * All declarations that match the element are collected before any of them is
 * substituted, because a custom property on an element can reference a sibling
 * custom property on the SAME element and declaration order within the block is
 * irrelevant to that. Resolving them one at a time in source order invents an
 * "undeclared property" failure out of nothing.
 */
function applyMatching(
  rules: CssRule[],
  selectors: string[],
  inherited: Record<string, string>,
): Record<string, string> {
  const own: Record<string, string> = {}
  for (const rule of rules) {
    if (!rule.selectors.some((selector) => selectors.includes(selector))) continue
    Object.assign(own, rule.decls)
  }
  const resolved: Record<string, string> = {}

  const resolveOne = (prop: string, seen: Set<string>): string => {
    if (prop in resolved) return resolved[prop]
    if (seen.has(prop)) throw new Error(`cyclic custom property ${prop}`)
    const raw = prop in own ? own[prop] : inherited[prop]
    if (raw === undefined) throw new Error(`undeclared custom property ${prop}`)
    const replace = (_match: string, name: string, fallback?: string): string => {
      if (name in own) return resolveOne(name, new Set([...seen, prop]))
      if (name in inherited) return inherited[name]
      if (fallback === undefined) throw new Error(`undeclared custom property ${name} in ${raw}`)
      return substitute(fallback.trim(), inherited, seen)
    }
    resolved[prop] = substituteWith(raw.trim(), replace)
    return resolved[prop]
  }

  for (const prop of Object.keys(own)) resolveOne(prop, new Set())
  return { ...inherited, ...resolved }
}

function themeBlock(rules: CssRule[], scheme: Scheme): Record<string, string> {
  const rule = rules.find((entry) => entry.selectors[0] === `daisyui-theme:${scheme}`)
  if (!rule) throw new Error(`no daisyui theme block named ${scheme}`)
  return { ...rule.decls }
}

/**
 * The custom properties in scope for an element, resolved the way the engine
 * resolves them: substitutions happen on the element that declares them.
 *
 * With `nestedScheme` set, the element is a DESCENDANT that carries its own
 * `data-theme` while its root keeps `rootScheme` — the app shell's own shape.
 * Two things happen there and both matter: the element receives the nested
 * scheme's own base colours, exactly as the theme plugin emits them, and it
 * inherits the parent's already-substituted custom properties. The second is
 * what a palette declared only in `:root` gets wrong, and it is why this
 * signature exists.
 */
export function resolveScope(
  rules: CssRule[],
  rootScheme: Scheme,
  nestedScheme?: Scheme,
): Record<string, string> {
  const root = applyMatching(rules, SCHEME_SELECTORS[rootScheme], themeBlock(rules, rootScheme))
  if (!nestedScheme) return root
  return applyMatching(rules, SCHEME_SELECTORS[nestedScheme], {
    ...root,
    ...themeBlock(rules, nestedScheme),
  })
}

/**
 * Every selector in the stylesheet that declares a code-palette token or a
 * theme base colour, with the at-rule context it sits in. Tests assert on this
 * so a palette that grew a fourth scope, or moved inside a media query, is a
 * failing expectation rather than a colour nobody checked.
 */
export function codePaletteScopes(source: string): {
  selector: string
  properties: string[]
  context: string[]
}[] {
  const wanted = /^--(color-|os-code-|os-grok-code-inline)/
  const seen = new Map<string, { properties: Set<string>; context: string[] }>()
  for (const rule of parseCssRules(source)) {
    const properties = Object.keys(rule.decls).filter((p) => wanted.test(p))
    if (!properties.length) continue
    for (const selector of rule.selectors) {
      const entry = seen.get(selector) ?? { properties: new Set<string>(), context: rule.context }
      properties.forEach((p) => entry.properties.add(p))
      seen.set(selector, entry)
    }
  }
  return [...seen.entries()].map(([selector, entry]) => ({
    selector,
    properties: [...entry.properties].sort(),
    context: entry.context,
  }))
}
