#!/usr/bin/env node
/**
 * #2060 — the primary badge's gold star in a ring, measured in a real engine.
 *
 * The change this measures
 * ------------------------
 * Role badges wear an icon. The primary role's is a small yellow-gold star inside
 * a ring, and the ring is a COMPOSITION rather than one authored asset: at the
 * smallest badge the ring needs a thinner stroke than the rest of the set so it
 * does not close onto the star, and the star needs no stroke at all so it reads
 * as a shape rather than as one antialiased line. One weight cannot be both, and
 * the shape that loses is always the star — it is the smaller of the two.
 *
 * Why jsdom cannot answer any of this
 * ------------------------------------
 * jsdom applies no stylesheet, so `getComputedStyle` there is a function of the
 * inline style alone: no token resolution, no `72%` glyph box, no
 * `aspect-ratio`, and no SVG geometry at all. Every claim below is a number the
 * layout engine and the SVG geometry engine produce, and a DOM assertion would
 * have to take all of them on faith.
 *
 * The four claims
 * ---------------
 *  1. **The star is legible at the SMALLEST badge size.** The rail draws the
 *     badge at 12px, and the glyph box is 72% of that, so the star is 4.6px
 *     across. That is the whole justification for an icon replacing text: if the
 *     icon is not legible at the size the rail actually uses, nothing else about
 *     the change matters. Measured here as the star's own rendered box, which the
 *     engine derives from the path rather than from the declaration.
 *  2. **The ring does not swallow the star.** The gap between the ring's stroked
 *     INNER edge and the star's furthest tip, in real pixels. Below about half a
 *     pixel the two shapes merge into a blob under antialiasing and the star is
 *     no longer a star; the floor here is 0.75px, and the ring's own stroke at
 *     that size is the natural unit to compare against.
 *  3. **The gold reads in BOTH colour schemes, and it is not one colour.** The
 *     contrast is computed from the resolved cascade — the badge's computed
 *     `color` against its computed `background-color` — so it is the colour the
 *     browser paints, composited the way it composites. A token that exists in
 *     one scheme only, or at a value that fails the other, goes red here.
 *  4. **The gold reaches the badge and no ancestor of it** (`AGENTS.md` §3), and
 *     the gallery's selection survives `prefers-reduced-motion`.
 *
 * Why both text scales, when the badge is sized in px
 * ---------------------------------------------------
 * `--os-role-badge-size` is set inline in pixels by the rail, so the badge does
 * NOT grow with the root — which is a deliberate property of an icon, and the
 * reason the 1.5x half of this sweep is not the same measurement twice. The claim
 * that moves with the scale is the RATIO: a 12px badge beside a 16px root reads
 * as three-quarters of the text, and beside a 24px root as a half. An operator
 * with enlarged system text gets a badge that is half the root size rather than
 * three-quarters of it, and that is the floor asserted below. Without it the
 * 1.5x cases would measure 16px four times and report PASS, which is the
 * absence-is-green failure this file exists to prevent.
 *
 * The probe MOUNTS THE COMPONENT, not a hand-written replica
 * ----------------------------------------------------------
 * It imports `RoleBadgeIcon` and renders the real badge with the real role, so
 * the glyph under test is the one the resolver chose and the styles under it are
 * the compiled cascade. A replica would measure the harness author's belief about
 * the markup, and the belief is the thing under test.
 *
 *   node scripts/measure-role-badge-gold-2060.mjs
 */
import { chromium } from 'playwright'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { createReadStream, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { dirname, extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'url'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const FRONTEND = resolve(HERE, '..')
/** Scratch directory. `dist/` is never written — another agent may own it. */
const TMP = join(FRONTEND, '.role-badge-gold-probe')
const OUT = join(TMP, 'build')

/**
 * Four cases. Both themes, because every colour here is a token and a claim
 * verified on one theme is a claim about half the product; both scales, for the
 * ratio reason in the header.
 */
const CASES = [
  { label: 'light 1.0x', theme: 'light', rootPx: 16 },
  { label: 'dark 1.0x', theme: 'dark', rootPx: 16 },
  { label: 'light 1.5x', theme: 'light', rootPx: 24 },
  { label: 'dark 1.5x', theme: 'dark', rootPx: 24 },
]

/**
 * The badge sizes the product actually uses. `12` is the rail row and `14` is the
 * roles Settings pane; the sweep below runs the SMALLEST of them, because the
 * claim is about the size where an icon is hardest to read.
 */
const SMALLEST_BADGE_PX = 12

/** A clear gap below this merges into a blob under antialiasing. */
const MIN_GAP_PX = 0.75
/** A filled star narrower than this dissolves rather than reads as a star. */
const MIN_STAR_PX = 4
/** The house budget for a role badge's foreground, both schemes. */
const AA = 4.5
/**
 * The badge must not read smaller than this fraction of the surrounding text
 * root. At 12px that is 0.75 at a 16px root and 0.5 at a 24px one; the floor is
 * the 1.5x case, which is the one an enlarged-text operator actually gets.
 */
const MIN_BADGE_TO_ROOT = 0.5

const PROBE_JS = `import { createRoot } from 'react-dom/client'
import { createElement as h } from 'react'
import '../src/index.css'
import { RoleBadgeIcon } from '../src/components/RoleBadgeIcon'
import { RoleBadgeGallery } from '../src/components/RoleBadgeGallery'
import { ROLE_BADGE_GALLERY_IDS, ROLE_BADGE_ICON_LABELS } from '../src/lib/roleIcons'

const size = Number(new URLSearchParams(window.location.search).get('size') || '12')

function Badge({ role, label, icon }) {
  return h(RoleBadgeIcon, { role, label, icon, size })
}

// The primary badge inside the rail row's own classes, so the surface it is
// measured against is the surface it is drawn on in the product. The rest of the
// set is rendered beside it so the gold can be compared with the ink a role wears
// under any other glyph, rather than with an assumption about that ink.
createRoot(document.getElementById('root')).render(
  h('div', { className: 'p-4 flex flex-col gap-2' }, [
    h('div',
      {
        className: 'os-agent-row inline-flex items-center gap-2 p-1',
        'data-testid': 'row',
        // The rail's own surface token, so the contrast below is against the pane
        // the badge is actually drawn on rather than against the page behind the
        // probe. The two differ: the rail is a shade lighter in dark and darker
        // in light, and a contrast measured on the wrong one is a claim about a
        // surface nobody sees.
        style: { backgroundColor: 'var(--os-chrome-sidebar)' },
      },
      h('div', { className: 'os-agent-row__label-col' }, h(Badge, { role: 'primary', label: 'OS Bot' }))),
    h('div', { 'data-testid': 'star-only' }, h(Badge, { role: 'primary', label: 'OS Bot', icon: 'primary' })),
    h('div', { 'data-testid': 'other-glyph' }, h(Badge, { role: 'primary', label: 'OS Bot', icon: 'skeptic' })),
    ...ROLE_BADGE_GALLERY_IDS.map((id) =>
      h('div', { 'data-testid': 'badge-' + id },
        h(Badge, { role: 'archivist', label: ROLE_BADGE_ICON_LABELS[id] || id, icon: id }))),
    h('div', { 'data-testid': 'gallery' }, h(RoleBadgeGallery, { role: 'archivist' })),
  ]),
)
`

const PROBE_HTML = `<!doctype html>
<html lang="en" data-theme="light">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>role badge gold star probe</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="./probe.js"></script>
  </body>
</html>
`

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
}

/** A static server for the built probe, so the page loads over http. */
function serve(dir) {
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    let file = join(dir, normalize(decodeURIComponent(url.pathname)))
    if (!existsSync(file) || statSync(file).isDirectory()) {
      const asIndex = join(file, 'index.html')
      if (existsSync(asIndex)) file = asIndex
      else {
        res.writeHead(404).end('not found')
        return
      }
    }
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' })
    createReadStream(file).pipe(res)
  })
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server)))
}

/**
 * Read the geometry out of the live page. Runs INSIDE the page: only a real engine
 * resolves a cascade, lays out a box, and answers `getBBox` / `getPointAtLength`.
 */
const MEASURE = () => {
  const rect = (el) => {
    const box = el.getBoundingClientRect()
    return { w: +box.width.toFixed(3), h: +box.height.toFixed(3), x: +box.x.toFixed(3) }
  }
  const parseColor = (value) => {
    const nums = (value.match(/[-\d.]+/g) ?? []).map(Number)
    return { r: nums[0] ?? 0, g: nums[1] ?? 0, b: nums[2] ?? 0, a: nums.length > 3 ? nums[3] : 1 }
  }
  const luminance = ({ r, g, b }) => {
    const lin = (c) => {
      const x = c / 255
      return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
    }
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
  }
  /** `fg` over an OPAQUE `bg`; the badge's own surface is a translucent mix, so it
   *  is flattened against the page before anything is compared with it. */
  const over = (fg, bg) => ({
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a),
    a: 1,
  })
  const contrast = (fg, opaqueBg) => {
    const l1 = luminance(fg)
    const l2 = luminance(opaqueBg)
    return +(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05))).toFixed(2)
  }

  const row = document.querySelector('[data-testid="row"]')
  const rail = row ? getComputedStyle(row).backgroundColor : getComputedStyle(document.body).backgroundColor
  const railColor = parseColor(rail)
  const page = parseColor(getComputedStyle(document.body).backgroundColor)
  const badge = document.querySelector('[data-testid="star-only"] .os-agent-role-badge')
  const svg = badge ? badge.querySelector('svg') : null
  const parts = svg ? [...svg.querySelectorAll('path')] : []
  const ring = parts.find((p) => p.getAttribute('data-glyph-part') === 'ring')
  const star = parts.find((p) => p.getAttribute('data-glyph-part') === 'star')
  const badgeStyle = badge ? getComputedStyle(badge) : null

  // Every conversion below is derived from what the engine rendered, not from the
  // path's own numbers: the glyph box is whatever the cascade made it, and one
  // user unit is that box over the glyph's own viewBox.
  const svgBox = svg ? rect(svg) : null
  const view = svg ? svg.viewBox.baseVal : null
  const perUnit = svg && svgBox && view && view.width ? svgBox.w / view.width : 0
  const centre = view ? { x: view.x + view.width / 2, y: view.y + view.height / 2 } : null

  // The ring's radius from its RENDERED box, so a re-authored ring is measured
  // rather than read out of a comment.
  const ringBox = ring ? ring.getBBox() : null
  const ringRadiusUnits = ringBox ? Math.max(ringBox.width, ringBox.height) / 2 : 0
  const ringStrokeUnits = ring ? Number(ring.getAttribute('stroke-width')) || 0 : 0
  const ringInnerUnits = ringRadiusUnits - ringStrokeUnits / 2

  // The star's furthest point from the centre, sampled along the outline. A bbox
  // would understate it for any star that is not axis-aligned, and the claim here
  // is about the tip that comes CLOSEST to the ring.
  let starReachUnits = null
  if (star && centre) {
    const total = star.getTotalLength()
    const samples = 240
    starReachUnits = 0
    for (let i = 0; i <= samples; i += 1) {
      const p = star.getPointAtLength((total * i) / samples)
      starReachUnits = Math.max(starReachUnits, Math.hypot(p.x - centre.x, p.y - centre.y))
    }
    starReachUnits = +starReachUnits.toFixed(4)
  }
  const starBox = star ? star.getBBox() : null
  const gapUnits = starReachUnits === null ? null : ringInnerUnits - starReachUnits

  const ancestors = []
  let node = badge ? badge.parentElement : null
  while (node) {
    ancestors.push(getComputedStyle(node).color)
    node = node.parentElement
  }

  // The same ROLE under a different glyph: it must keep the role's own ink, or
  // the gold would be a palette that follows the shape rather than the role.
  const other = document.querySelector('[data-testid="other-glyph"] .os-agent-role-badge')
  const otherColor = other ? getComputedStyle(other).color : null

  return {
    mounted: Boolean(badge && svg && ring && star && gapUnits !== null),
    theme: document.documentElement.getAttribute('data-theme'),
    rootPx: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
    badgePx: badge ? rect(badge).w : null,
    svgBox,
    perUnit: +perUnit.toFixed(4),
    ringStrokePx: +(ringStrokeUnits * perUnit).toFixed(3),
    gapPx: gapUnits === null ? null : +(gapUnits * perUnit).toFixed(3),
    starBoxPx: starBox ? +(starBox.width * perUnit).toFixed(3) : null,
    starBoxH: starBox ? +(starBox.height * perUnit).toFixed(3) : null,
    starReachUnits,
    ringInnerUnits,
    badgeColor: badgeStyle ? badgeStyle.color : null,
    otherGlyphColor: otherColor,
    contrastVsRail: badgeStyle ? contrast(parseColor(badgeStyle.color), railColor) : null,
    contrastVsOwnSurface: badgeStyle
      ? contrast(parseColor(badgeStyle.color), over(parseColor(badgeStyle.backgroundColor), railColor))
      : null,
    railColor: rail,
    // Reported so a reader can see the page and the rail really are two surfaces,
    // which is why the rail is the one the gate uses.
    pageColor: getComputedStyle(document.body).backgroundColor,
    ancestorColors: ancestors,
    starFill: star ? star.getAttribute('fill') : null,
    starStroke: star ? star.getAttribute('stroke') : null,
    ringStrokeAttr: ring ? ring.getAttribute('stroke-width') : null,
    // The gallery's selection indicator, for the reduced-motion half: the
    // transition is the only thing that should go.
    checkedBorder: (() => {
      const on = document.querySelector('.os-role-gallery__tile[aria-checked="true"]')
      const off = document.querySelector('.os-role-gallery__tile[aria-checked="false"]')
      if (!on || !off) return null
      return {
        checked: getComputedStyle(on).borderTopColor,
        unchecked: getComputedStyle(off).borderTopColor,
      }
    })(),
    transitionMs: (() => {
      const tile = document.querySelector('.os-role-gallery__tile')
      return tile ? Number.parseFloat(getComputedStyle(tile).transitionDuration) * 1000 : null
    })(),
  }
}

async function main() {
  rmSync(TMP, { recursive: true, force: true })
  mkdirSync(TMP, { recursive: true })
  writeFileSync(join(TMP, 'probe.js'), PROBE_JS)
  writeFileSync(join(TMP, 'index.html'), PROBE_HTML)

  await build({
    root: FRONTEND,
    // The APP's config, so the harness can never drift from the app's own
    // React + Tailwind + daisyUI pipeline.
    configFile: resolve(FRONTEND, 'vite.config.ts'),
    base: './',
    logLevel: 'warn',
    plugins: [react(), tailwindcss()],
    build: {
      outDir: OUT,
      emptyOutDir: true,
      write: true,
      assetsInlineLimit: 0,
      cssCodeSplit: false,
      rollupOptions: { input: join(TMP, 'index.html') },
    },
  })
  const served = join(OUT, '.role-badge-gold-probe')
  if (!existsSync(join(served, 'index.html'))) {
    throw new Error(`probe build missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }

  const http = await serve(OUT)
  const port = http.address().port
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  const results = []
  let reducedMotion = null
  try {
    for (const c of CASES) {
      const page = await browser.newPage({ viewport: { width: 900, height: 700 }, reducedMotion: 'no-preference' })
      const errors = []
      page.on('pageerror', (e) => errors.push(String(e)))
      await page.goto(
        `http://127.0.0.1:${port}/.role-badge-gold-probe/index.html?size=${SMALLEST_BADGE_PX}`,
        { waitUntil: 'networkidle' },
      )
      await page.waitForSelector('[data-testid="star-only"] .os-agent-role-badge svg', { timeout: 15000 })
      // A 24px root is how the harness emulates enlarged system text: every `rem`
      // and `em` in the compiled cascade scales with it, which is what `font_scale`
      // provably fails to do to web text on device. Set after load rather than in
      // an init script, because `document` does not exist yet when one runs.
      await page.evaluate(
        ([theme, rootPx]) => {
          document.documentElement.setAttribute('data-theme', theme)
          document.documentElement.style.fontSize = `${rootPx}px`
        },
        [c.theme, c.rootPx],
      )
      await page.waitForTimeout(120)
      results.push({
        case: `${c.label}`,
        expectedTheme: c.theme,
        ...(await page.evaluate(MEASURE)),
        pageErrors: errors,
      })
      await page.close()
    }

    // The reduced-motion half needs the media feature itself, so it is a separate
    // browser context rather than a case in the sweep above.
    const reduced = await browser.newPage({ viewport: { width: 900, height: 700 }, reducedMotion: 'reduce' })
    await reduced.goto(`http://127.0.0.1:${port}/.role-badge-gold-probe/index.html?size=${SMALLEST_BADGE_PX}`, {
      waitUntil: 'networkidle',
    })
    await reduced.waitForSelector('[data-testid="star-only"] .os-agent-role-badge svg', { timeout: 15000 })
    await reduced.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'dark')
      document.documentElement.style.fontSize = '16px'
    })
    await reduced.waitForTimeout(120)
    reducedMotion = await reduced.evaluate(MEASURE)
    await reduced.close()
  } finally {
    await browser.close()
    http.close()
  }

  const failures = []
  const fail = (caseLabel, msg) => failures.push(`[${caseLabel}] ${msg}`)
  console.log(JSON.stringify({ cases: results, reducedMotion }, null, 2))

  const golds = new Map()
  for (const r of results) {
    if (r.pageErrors.length) fail(r.case, `page threw: ${r.pageErrors.join(' | ')}`)
    if (!r.mounted) {
      fail(r.case, 'the probe did not mount the composed glyph — it measured nothing')
      continue
    }
    if (r.theme !== r.expectedTheme) {
      fail(r.case, `the theme attribute resolved to ${r.theme}, expected ${r.expectedTheme}`)
    }

    // 1. THE LEGIBILITY GATE. The whole justification for an icon replacing text
    //    is that it is scannable at the size the rail actually uses, so this is
    //    measured at the smallest badge size the product renders.
    if (!(r.badgePx <= SMALLEST_BADGE_PX + 0.5)) {
      fail(r.case, `the badge measured ${r.badgePx}px; this gate is about the ${SMALLEST_BADGE_PX}px rail badge`)
    }
    if (!(r.starBoxPx >= MIN_STAR_PX)) {
      fail(r.case, `the star is ${r.starBoxPx}px wide at ${SMALLEST_BADGE_PX}px — below ${MIN_STAR_PX}px it dissolves`)
    }
    if (!(r.starBoxH >= MIN_STAR_PX)) {
      fail(r.case, `the star is ${r.starBoxH}px tall at ${SMALLEST_BADGE_PX}px — below ${MIN_STAR_PX}px it dissolves`)
    }

    // 2. THE COMPOSITION GATE. A ring that closes onto its star is one shape, and
    //    it is not the shape the operator asked for.
    if (!(r.gapPx >= MIN_GAP_PX)) {
      fail(r.case, `the ring's inner edge is ${r.gapPx}px from the star's nearest tip — under ${MIN_GAP_PX}px the two merge`)
    }
    // Scale-free restatement of the same claim: the gap has to be at least a line
    // width, or the ring is closer to the star than the ring is to its own centre.
    if (!(r.gapPx >= r.ringStrokePx)) {
      fail(r.case, `the gap ${r.gapPx}px is under the ring's own ${r.ringStrokePx}px stroke width`)
    }
    if (!(r.ringStrokePx > 0 && r.ringStrokePx < 1.6 * r.perUnit - 1e-9)) {
      fail(
        r.case,
        `the ring's stroke resolves to ${r.ringStrokePx}px; at the shared ${(1.6 * r.perUnit).toFixed(2)}px weight it would close onto the star`,
      )
    }
    // The star is solid. A stroked star at this size is an antialiased line.
    if (r.starFill !== 'currentColor' || (r.starStroke && r.starStroke !== 'none')) {
      fail(r.case, `the star is not solid: fill=${r.starFill} stroke=${r.starStroke}`)
    }

    // 3. THE COLOUR GATE. Computed from the resolved cascade, so it is the colour
    //    the browser paints and the surface it composites over.
    if (!(r.contrastVsRail >= AA)) {
      fail(r.case, `the gold is ${r.contrastVsRail}:1 on this scheme's rail surface ${r.railColor}, under ${AA}:1`)
    }
    if (!(r.contrastVsOwnSurface >= AA)) {
      fail(r.case, `the gold is ${r.contrastVsOwnSurface}:1 on its own badge surface, under ${AA}:1`)
    }
    // The gold follows the GLYPH, not the role: the same primary badge under any
    // other shape keeps the role's own ink. If it did not, the star would be a
    // palette travelling with the shape.
    if (r.otherGlyphColor === r.badgeColor) {
      fail(
        r.case,
        `a primary badge wearing a different glyph paints ${r.badgeColor} too — the gold is following the shape, not the role`,
      )
    }
    golds.set(r.theme, r.badgeColor)

    // 4. THE SCOPE GATE. Role colour reaches the badge and nothing above it.
    if (r.ancestorColors.some((c) => c === r.badgeColor)) {
      fail(r.case, `an ancestor of the badge paints the role colour ${r.badgeColor}`)
    }
  }

  // Both schemes, one gold each, and they must differ: one colour cannot serve
  // both, and the pair is the only place that shows it.
  if (golds.size === 2 && golds.get('light') === golds.get('dark')) {
    failures.push(
      `[schemes] the gold resolves to ${golds.get('light')} in both schemes; a colour that reads on one reads on neither of the other`,
    )
  }
  if (golds.size !== 2) {
    failures.push(`[schemes] only ${golds.size} scheme(s) produced a resolved gold — the sweep is incomplete`)
  }

  // The ratio that actually moves with the text scale. Without this the 1.5x cases
  // would measure the same 12px four times and report PASS.
  for (const r of results) {
    const ratio = r.rootPx > 0 ? r.badgePx / r.rootPx : 0
    if (!(ratio >= MIN_BADGE_TO_ROOT - 1e-9)) {
      fail(
        r.case,
        `the ${r.badgePx}px badge is ${ratio.toFixed(2)} of a ${r.rootPx}px root, under ${MIN_BADGE_TO_ROOT}`,
      )
    }
  }
  for (const r of results.filter((row) => row.case.includes('1.5x'))) {
    if (r.rootPx !== 24) fail(r.case, `the 1.5x case measured at a ${r.rootPx}px root — the text scale was not applied`)
  }

  // `prefers-reduced-motion` takes the gallery's transition, not its selection.
  if (reducedMotion === null) {
    failures.push('[prefers-reduced-motion: reduce] the reduced-motion context never reported a measurement')
  } else {
    if (!(reducedMotion.transitionMs === 0)) {
      failures.push(
        `[prefers-reduced-motion: reduce] the gallery tile still transitions for ${reducedMotion.transitionMs}ms`,
      )
    }
    if (!reducedMotion.checkedBorder) {
      failures.push('[prefers-reduced-motion: reduce] the gallery reported no checked tile')
    } else if (reducedMotion.checkedBorder.checked === reducedMotion.checkedBorder.unchecked) {
      failures.push(
        '[prefers-reduced-motion: reduce] the checked and unchecked tiles are the same colour, so the selection was taken away with the transition',
      )
    }
  }

  if (failures.length) {
    console.error('\nFAIL')
    for (const line of failures) console.error(`  - ${line}`)
    process.exitCode = 1
    return
  }
  console.log(
    `\nPASS: the primary badge's star-in-ring is ${MIN_STAR_PX}px+ across at the ${SMALLEST_BADGE_PX}px rail badge with a ` +
      `${MIN_GAP_PX}px+ clear gap to the ring, the gold clears ${AA}:1 in both colour schemes and resolves to a different ` +
      'value in each, role colour reaches the badge and no ancestor, and the gallery keeps its selection under reduced motion.',
  )
}

try {
  await main()
} finally {
  rmSync(TMP, { recursive: true, force: true })
}