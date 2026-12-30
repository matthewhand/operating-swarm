/**
 * The ONE colour parser for the measured-layout harnesses.
 *
 * Why it is its own module
 * -----------------------
 * Two harnesses in `GATES` needed to turn a computed colour into a number, and
 * the second one grew its own copy. Then #2201 changed the top-right icon box
 * from translucent-plus-blurred to opaque, `measure-navbar-edge-tint.mjs` was
 * migrated to match, and `measure-chat-chrome.mjs` was left asserting the old
 * mechanism — so `measure:ci` went 28/29 with one harness holding an opinion
 * another one had already overturned. A duplicated parser is not the cause of
 * that, but it is the same shape: two owners of one fact, drifting.
 *
 * So the parser that was already here is now named here, and both callers import
 * it. Nothing about its behaviour changes — this is a move, not a rewrite, and
 * `measure-navbar-edge-tint.mjs` keeps every line it had.
 *
 * What it has to survive
 * ----------------------
 * Chromium does not report one shape. Depending on which cascade produced the
 * value you get `rgb(r, g, b)`, the comma or space form `rgba(r, g, b, a)`,
 * `color(srgb r g b / a)`, a percentage alpha, `#rrggbb`, or the bare
 * `transparent`. A parser that guessed between them would be a second place to
 * be wrong about the one number an assertion turns on, and the failure mode is
 * nasty: read `color(srgb 0.957 …)` as three 0..255 channels and a light scheme
 * composites to black and reports as a total contrast failure — a
 * plausible-looking failure that is entirely the parse.
 */

/**
 * `rgb()`, `rgba()`, `color(srgb …)`, `#rrggbb` and `transparent` →
 * `{ rgb: [r, g, b], alpha }`.
 *
 * `alpha` is in 0..1. Returns `null` when the value is not a colour at all, so
 * a caller can fail CLOSED rather than reading an unrecognised string as opaque.
 */
export function parseColour(value) {
  if (!value || value === 'transparent') return { rgb: [0, 0, 0], alpha: 0 }
  if (/^\s*(color-mix|lab|lch|oklab|oklch|hwb|device-cmyk|a98-rgb|prophoto-rgb|rec2020)\s*\(/i.test(String(value))) {
    return null
  }
  // An UNRESOLVED colour function is not a colour this function can judge, so it
  // returns null like any other unrecognised string rather than falling through.
  // Measured, and it is the dangerous direction: `color-mix(in srgb, #161616 80%,
  // transparent)` is a box 20% see-through, and the `#rrggbb` branch below matched
  // its first token and reported `alpha: 1` — a 20%-translucent fill read as
  // hiding everything behind it. Against `OPAQUE_EPSILON` that is a protection
  // gate reporting PASS on the exact regression it exists to catch, which is why
  // the same reasoning that put the `%` inside the capture above applies here:
  // the failure has to be a refusal, never a default.
  //
  // A *computed* value never reaches this as a literal `color-mix()` — Chromium
  // resolves a `color-mix()` against transparent to `color(srgb r g b / a)`,
  // which the branches below handle (see `measure-mobile-chrome-1915.mjs`, which
  // relies on exactly that). What does reach it is an author-level declaration
  // read out of a stylesheet, which is a legitimate thing to gate and must not be
  // silently rounded up to opaque.
  // The `%` has to be INSIDE the capture. With it outside, `slash[1]` is always
  // bare digits, `slash[1].includes('%')` is always false, and `rgb(0 0 0 / 78%)`
  // parses as alpha 78 — which any `>= 0.95` threshold then reads as fully
  // opaque, i.e. a 78%-transparent box reported as hiding everything behind it.
  // The assertion this parser feeds is exactly the kind that would have shipped
  // that silently. Measured: `colourAlpha('rgb(0 0 0 / 78%)')` returned `78`
  // before this line and `0.78` after.
  const slash = value.match(/\/\s*([\d.]+\s*%?)\s*\)/)
  let alpha = slash
    ? (slash[1].includes('%') ? parseFloat(slash[1]) / 100 : parseFloat(slash[1]))
    : null

  let channels = null
  const functional = value.match(/^(color|rgba?)\(([^)]*)\)/)
  if (functional) {
    const isColorFunction = functional[1] === 'color'
    const nums = functional[2]
      .replace(/\//g, ' ')
      .split(/[\s,]+/)
      .filter(Boolean)
      .map((token) => parseFloat(token))
      .filter((token) => Number.isFinite(token))
    // `color(srgb …)` reports channels in 0..1 and `rgb()` in 0..255. The
    // distinction is the FUNCTION NAME, not the channel text: reading it off the
    // arguments would treat `color(srgb 0.957 …)` as three near-zero 0..255
    // values, which composites to black and reports a light scheme as a total
    // contrast failure — a plausible-looking failure that is entirely the parse.
    const scale = isColorFunction ? 255 : 1
    if (nums.length >= 3) channels = nums.slice(0, 3).map((n) => Math.round(n * scale))
    // The COMMA form's fourth argument is the alpha, and reading it as opaque is
    // how a fully transparent element reports as a slab. This is not a corner:
    // `rgba(0, 0, 0, 0)` is exactly what a computed style answers for an element
    // with no background, which is what the chat header band is on purpose.
    if (alpha === null && nums.length >= 4) alpha = nums[3] > 1 ? nums[3] / 100 : nums[3]
  }
  if (alpha === null) alpha = 1
  if (!channels) {
    const hex = value.match(/#([0-9a-f]{6})/i)
    if (!hex) return null
    const packed = parseInt(hex[1], 16)
    channels = [(packed >> 16) & 255, (packed >> 8) & 255, packed & 255]
  }
  return { rgb: channels, alpha: Number.isFinite(alpha) ? alpha : 1 }
}

/** Alpha of a computed colour, or `null` when the value is not a colour. */
export function colourAlpha(value) {
  const parsed = parseColour(value)
  return parsed ? parsed.alpha : null
}

/** sRGB → linear, per WCAG 2.1. */
export function linear(channel) {
  const ratio = channel / 255
  return ratio <= 0.04045 ? ratio / 12.92 : ((ratio + 0.055) / 1.055) ** 2.4
}

/** Relative luminance of an `[r, g, b]` triple. */
export function luminance(rgb) {
  return 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2])
}

/** WCAG 2.1 contrast ratio between two `[r, g, b]` triples, 1..21. */
export function contrastRatio(a, b) {
  const la = luminance(a)
  const lb = luminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

/**
 * `over`-composite a NEAREST-FIRST paint stack into one `[r, g, b]`.
 *
 * Why this lives here and not in the harness
 * ------------------------------------------
 * The measured contrast of a translucent box is not a property of the box. It is
 * the box's fill composited over everything painted behind it, and a caller that
 * reads `backgroundColor` alone gets a number for a colour no operator ever saw.
 * `#2221`'s pair is opaque today, so the stack collapses on the first layer — but
 * the falsifier that restores `color-mix(... 80%, transparent)` is exactly the case
 * that needs it, and that is the case a gate exists to be right about.
 *
 * This is arithmetic on `parseColour`'s output, so it sits beside the parser
 * rather than in whichever harness happened to need it first: two copies of a
 * compositor is the same drift the module itself was extracted to stop. The page
 * hands the stack back UNPARSED (a serialised `page.evaluate` closes over
 * nothing, and a second parser there would be a second place to be wrong about
 * the number the assertion turns on), and this is the only place it is read.
 *
 * Fails closed: a layer the parser does not recognise yields `null` rather than a
 * plausible wrong colour. A gate that reports PASS because it could not measure is
 * the exact failure mode this tree's measured-layout doctrine eliminates. The
 * refusal is scoped to layers that can still REACH the label — the walk stops
 * reading at the nearest opaque one, so an unreadable layer behind it cannot veto
 * a composite that is already settled.
 *
 * The direction
 * -------------
 * Premultiplied source-over, folded BACK TO FRONT. The stack is nearest-first —
 * the button's own fill, then its ancestors — and in CSS an element's background
 * paints on top of its ancestors', so the LAST entry is the bottom-most layer and
 * the first is the one an operator sees. Folding front to back was the first
 * draft's error: it treated what it had already accumulated as the DESTINATION of
 * the next `source-over`, which is backwards, and `rgb(0 0 0 / 0.8)` over
 * `rgb(38, 38, 38)` came out `rgb(38, 38, 38)` — the backdrop, unchanged, which is
 * the one answer a translucent box can never have. Back to front it is 7.6.
 *
 * The canvas
 * ----------
 * A stack that never reaches alpha 1 has no colour of its own, and the thing
 * behind it is the browser's canvas, which is white. That is a platform fact
 * rather than a guess, and finishing the walk over it is what makes the return
 * value a colour a contrast ratio can be taken between. In practice the walk ends
 * on an opaque root element: measured on the shipped probe page, the last three
 * layers are ``rgb(12, 12, 12)`` in the dark scheme and ``rgb(244, 244, 245)`` in
 * the light one.
 *
 * @param {string[]} stack computed `background-color` strings, nearest first
 * @returns {[number, number, number] | null} channels rounded to 0..255, or `null`
 */
export function compositeOverStack(stack) {
  if (!Array.isArray(stack) || stack.length === 0) return null

  // How far down does the walk have to read? Nothing behind the NEAREST opaque
  // layer can reach the label, so an unreadable layer down there is irrelevant
  // rather than fatal. That is what the first pass is for: it refuses an
  // unreadable layer only while something above it could still let it through,
  // and it records how far the second pass has to look.
  let cut = stack.length
  for (let i = 0; i < stack.length; i++) {
    const c = parseColour(stack[i])
    if (!c) return null
    if (c.alpha >= 1) {
      cut = i
      break
    }
  }

  let rgb = [0, 0, 0]
  let alpha = 0
  for (let i = cut; i >= 0; i--) {
    // Guaranteed parsed: the pass above already refused every reachable layer.
    const c = parseColour(stack[i])
    const a = Math.min(1, Math.max(0, c.alpha))
    const next = a + alpha * (1 - a)
    rgb =
      next === 0 ? [0, 0, 0] : [0, 1, 2].map((k) => (c.rgb[k] * a + rgb[k] * alpha * (1 - a)) / next)
    alpha = next
  }
  if (alpha < 1) {
    // What is behind everything is the canvas, and the canvas is white.
    rgb = rgb.map((n) => n * alpha + 255 * (1 - alpha))
  }
  return rgb.map((n) => Math.round(n))
}

/** WCAG contrast for translucent text over the actual nearest-first paint stack. */
export function contrastTextOnStack(stack, foreground) {
  if (typeof foreground !== 'string' || !foreground.trim() || !parseColour(foreground)) return null
  const background = compositeOverStack(stack)
  if (!background) return null
  const text = compositeOverStack([foreground, ...stack])
  return text ? contrastRatio(text, background) : null
}
