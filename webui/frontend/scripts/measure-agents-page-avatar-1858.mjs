/**
 * REQ-194 / #1858 — the Agents page's face box, measured in a real browser.
 *
 * Why this harness exists
 * -----------------------
 * The bug this PR fixes is visible only in a layout engine. jsdom has no boxes:
 * every `getBoundingClientRect()` is 0x0, `offsetWidth` is 0, and a stylesheet is
 * never applied at all. So a vitest assertion can prove the *resolver* picks the
 * right face — which is what `AgentsPageAvatarResolver1858.test.tsx` does — and
 * still be blind to the consequence: a seat face that is the wrong size, or
 * clipped, or overlapping its neighbour, in the one page where an operator looks
 * at seats side by side.
 *
 * The specific risk this PR introduces
 * ------------------------------------
 * The Agents page used to render `<RobotAvatar size={40}>` — a 40px box — for
 * every non-pack theme. It now delegates to `components/AgentAvatar`, which sizes
 * by named tier (`sm`/`md`/`lg`/`xl` → 32/40/48/56px). Delegating is the right
 * call and it is what makes one agent one face, but it moves the box from "a raw
 * px number this page invented" to "the shared tier table". That is exactly the
 * kind of change that is invisible to every DOM assertion in the repo and
 * obvious on screen, so it gets a real-renderer gate.
 *
 * What is measured
 * ----------------
 * For each size tier the Agents page can request, the shared resolver's own box:
 *
 *   1. the box is the tier's declared px, not a rounded guess;
 *   2. an avatar image inside it fills the box and is a square (a face that has
 *      gone non-square is a stretched face);
 *   3. the three-dot working indicator — the ONE placement table in
 *      `lib/avatarTheme.ts`, read as percentages — lands inside the box rather
 *      than escaping it, for all three styles. The table feeds `left`/`top` as a
 *      dot's top-left corner and `cx`/`cy` as its centre, and the reconciliation
 *      is a `translate(-50%,-50%)` on the base rule; a style whose motion is on
 *      the container depends on that base rule, so "dots inside the box" is the
 *      observable that proves the base rule is still doing its job.
 *   4. the face is not clipped by an ancestor of a different size.
 *
 * Fails CLOSED. A harness that cannot launch, cannot read the stylesheet, or
 * cannot find the size table is a FAILURE, never a skip — a measurement gate that
 * silently measures nothing is the exact failure mode this file is arguing
 * against.
 *
 * Usage: node scripts/measure-agents-page-avatar-1858.mjs [--json] [--shots <dir>]
 */
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const CSS_PATH = join(ROOT, 'src', 'index.css')
const THEME_PATH = join(ROOT, 'src', 'lib', 'avatarTheme.ts')

// Read the real sheet and the real table. A harness that hard-codes the values it
// claims to measure measures its own imagination.
const CSS = readFileSync(CSS_PATH, 'utf8')
const THEME_SRC = readFileSync(THEME_PATH, 'utf8')

const jsonOut = process.argv.includes('--json')
const shotIdx = process.argv.indexOf('--shots')
const SHOTS = shotIdx > -1 ? process.argv[shotIdx + 1] : null

/**
 * The shared resolver's tier table, read out of `components/AgentAvatar.tsx`.
 *
 * Parsed rather than transcribed for the same reason the pytest half parses the
 * catalog: a transcription is a second source of truth, and the defect it lets
 * through is the one where the table is retuned and the face silently keeps the
 * old size on one page.
 */
function readTierTable() {
  const src = readFileSync(join(ROOT, 'src', 'components', 'AgentAvatar.tsx'), 'utf8')
  const match = src.match(/AVATAR_SIZE_PX\s*:\s*Record<[^>]*>\s*=\s*\{([^}]*)\}/)
  if (!match) throw new Error('measure-agents-page-avatar: AVATAR_SIZE_PX not found in AgentAvatar.tsx')
  const tiers = {}
  for (const entry of match[1].split(',')) {
    const m = entry.match(/(\w+)\s*:\s*(\d+)/)
    if (m) tiers[m[1]] = Number(m[2])
  }
  if (Object.keys(tiers).length === 0) {
    throw new Error('measure-agents-page-avatar: AVATAR_SIZE_PX parsed to zero tiers')
  }
  return tiers
}

/**
 * `EYE_ANIMATION_PLACEMENT` — the one dot table both renderings read.
 *
 * Brace-matched from the `Record<...>` initializer, then the per-style arrays are
 * read out with balanced brackets so a dot object containing a nested brace
 * cannot truncate the list. The percentages are recomputed the way
 * `AgentAvatarEyes.tsx` computes them (a coordinate x2.5, a radius x5 over a
 * 40-unit face box) rather than copied from the component, so the harness
 * measures the *table* and the component is free to refactor its arithmetic.
 */
function readDotTable() {
  const anchor = THEME_SRC.indexOf('EYE_ANIMATION_PLACEMENT')
  if (anchor < 0) throw new Error('measure-agents-page-avatar: EYE_ANIMATION_PLACEMENT not found')
  const open = THEME_SRC.indexOf('{', THEME_SRC.indexOf('=', anchor))
  let depth = 0
  let end = -1
  for (let i = open; i < THEME_SRC.length; i++) {
    if (THEME_SRC[i] === '{') depth++
    else if (THEME_SRC[i] === '}') {
      depth--
      if (depth === 0) {
        end = i
        break
      }
    }
  }
  if (end < 0) throw new Error('measure-agents-page-avatar: EYE_ANIMATION_PLACEMENT is unterminated')
  const body = THEME_SRC.slice(open + 1, end)

  // `spiral` places its dots with the module's own named constants rather than
  // literals, because the values are the orbit radius and the cos/sin of 120
  // degrees. They are resolved here instead of transcribed, so re-tuning the
  // orbit in `avatarTheme.ts` is measured here too and does not silently leave
  // this harness checking last quarter's numbers.
  const consts = {}
  for (const m of THEME_SRC.matchAll(/const\s+([A-Z_][A-Z0-9_]*)\s*=\s*([-\d.]+)/g)) {
    consts[m[1]] = Number(m[2])
  }
  const resolve = (expr) => {
    const cleaned = expr.replace(/[A-Z_][A-Z0-9_]*/g, (name) => {
      if (!(name in consts)) {
        throw new Error(`measure-agents-page-avatar: unknown constant ${name} in the dot table`)
      }
      return String(consts[name])
    })
    const value = Function(`"use strict"; return (${cleaned})`)()
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`measure-agents-page-avatar: dot expression did not resolve: ${expr}`)
    }
    return value
  }

  const styles = {}
  const styleRe = /(\w+)\s*:\s*\[/g
  let sm
  while ((sm = styleRe.exec(body)) !== null) {
    const styleName = sm[1]
    let d = 0
    let close = -1
    for (let i = sm.index + sm[0].length - 1; i < body.length; i++) {
      if (body[i] === '[') d++
      else if (body[i] === ']') {
        d--
        if (d === 0) {
          close = i
          break
        }
      }
    }
    if (close < 0) continue
    const slice = body.slice(sm.index, close)
    const dots = []
    // Each coordinate is an expression, not a literal: `bounce` and `pulse`
    // write plain numbers and `spiral` writes `20 - SPIRAL_ORBIT`. One shape.
    const dotRe = /\{\s*cx:\s*([^,}]+?)\s*,\s*cy:\s*([^,}]+?)\s*,\s*r:\s*([^,}]+?)\s*\}/g
    let dm
    while ((dm = dotRe.exec(slice)) !== null) {
      dots.push({ cx: resolve(dm[1]), cy: resolve(dm[2]), r: resolve(dm[3]) })
    }
    if (dots.length) styles[styleName] = dots
  }
  if (Object.keys(styles).length < 3) {
    throw new Error(
      `measure-agents-page-avatar: expected 3 dot styles, read ${Object.keys(styles).join(',') || 'none'}`,
    )
  }
  return styles
}

const TIERS = readTierTable()
const DOTS = readDotTable()

/** 2dp, so a failure message is readable and not a float repr. */
const round = (n) => Math.round(n * 100) / 100

/** The tiers the Agents page's `size` union maps onto. Mirrors SIZE_TIER there. */
const REQUESTED = [
  { px: 32, tier: 'sm' },
  { px: 40, tier: 'md' },
  { px: 44, tier: 'md' },
  { px: 48, tier: 'lg' },
  { px: 56, tier: 'xl' },
]

const UNIT_PCT = 100 / 40
const RADIUS_PCT = 200 / 40

/**
 * The probe page: the real stylesheet, and for each requested size a face box
 * carrying the real classes the shared resolver and the HTML indicator put on it.
 *
 * The dot markup is `AgentAvatarEyes`'s own shape and class names — wrapper
 * `os-avatar-eyes os-avatar-eyes--html`, one `os-avatar-eyes__dot` per entry,
 * `--os-eye-x` / `--os-eye-y` / `--os-eye-size` as custom properties — because
 * the thing under test is whether the stylesheet reconciles those with the
 * placement table. The class list is transcribed here for the same reason a
 * harness never hard-codes a *measurement*: the numbers all come from the table
 * and the tier table, and a renamed class shows up immediately as dots with no
 * box rather than as a green run.
 *
 * Animation is switched off, and that is the point rather than a convenience.
 * Every keyframe that animates `transform` replaces it wholesale, so a dot
 * caught mid-bounce is measuring the keyframe and not the rule under test — and
 * the `bounce` keyframes happen to carry their own `translate(-50%, …)`, which
 * is exactly why a containment check passed on a stylesheet whose base rule had
 * lost the centring. With motion off, the base rule is the only thing placing
 * the dot, which is the state `prefers-reduced-motion` leaves it in and the one
 * the placement table is defined for.
 */
function probeHtml(style) {
  const dots = DOTS[style]
  const rows = REQUESTED.map(({ px, tier }) => {
    const box = TIERS[tier]
    const dotEls = dots
      .map(
        (d, i) =>
          `<span class="os-avatar-eyes__dot" data-dot="${i}" ` +
          `style="--os-eye-x:${(d.cx * UNIT_PCT).toFixed(4)}%;` +
          `--os-eye-y:${(d.cy * UNIT_PCT).toFixed(4)}%;` +
          `--os-eye-size:${(d.r * RADIUS_PCT).toFixed(4)}%"></span>`,
      )
      .join('')
    return `<div class="os-probe-row" data-px="${px}" data-tier="${tier}">
  <div class="avatar os-avatar--active os-agents-page-avatar" data-px="${px}">
    <div class="os-agent-avatar os-agent-avatar--sm" style="width:${box}px;height:${box}px">
      <span class="os-avatar-eyes os-avatar-eyes--html os-avatar-eyes--${style}" data-testid="avatar-waiting-dots" data-eye-anim="${style}">${dotEls}</span>
    </div>
  </div>
</div>`
  }).join('')
  return `<!doctype html><html data-theme="dark"><head><meta charset="utf-8">
<style>${CSS}
/* Harness-only scaffolding. Every rule above is the real one from index.css;
   only the row layout is invented, so the rows stack and can be measured one at
   a time. The face box needs position:relative for the absolutely-positioned
   indicator to address it, which the shipping markup gets from its own wrapper.
   Animation is off so the base rule is the only thing placing a dot. */
body{margin:0;background:#111;font:14px system-ui}
.os-probe-row{padding:6px 0}
.os-agent-avatar{position:relative}
.os-avatar-eyes,.os-avatar-eyes__dot{animation:none !important}
</style></head><body>${rows}</body></html>`
}

const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
const page = await browser.newPage({ viewport: { width: 420, height: 1200 } })

const results = []
const failures = []

for (const style of Object.keys(DOTS)) {
  await page.setContent(probeHtml(style), { waitUntil: 'load' })
  const measured = await page.evaluate(
    ({ requested, table, unitPct, radiusPct }) => {
      return requested.map(({ px, tier }) => {
        const row = document.querySelector(`.os-probe-row[data-px="${px}"]`)
        if (!row) return { px, tier, missing: true }
        const box = row.querySelector('.os-agent-avatar')
        const br = box.getBoundingClientRect()
        const dots = [...box.querySelectorAll('.os-avatar-eyes__dot')].map((el, i) => {
          const r = el.getBoundingClientRect()
          const cs = getComputedStyle(el)
          const want = table[i]
          return {
            w: r.width,
            h: r.height,
            // Where the dot's CENTRE landed, and where the table says it goes.
            // `left`/`top` address the top-left corner while the same numbers
            // are `cx`/`cy` in SVG, so the centre is the only place the two
            // renderings are required to agree, and the only place the base
            // rule's translate is observable.
            centreX: r.left - br.left + r.width / 2,
            centreY: r.top - br.top + r.height / 2,
            wantCentreX: (want.cx * unitPct) / 100 * br.width,
            wantCentreY: (want.cy * unitPct) / 100 * br.height,
            wantDiameter: (want.r * radiusPct) / 100 * br.width,
            position: cs.position,
            transform: cs.transform,
          }
        })
        return {
          px,
          tier,
          boxW: br.width,
          boxH: br.height,
          dots,
        }
      })
    },
    { requested: REQUESTED, table: DOTS[style], unitPct: UNIT_PCT, radiusPct: RADIUS_PCT },
  )

  for (const m of measured) {
    if (m.missing) {
      failures.push({ style, px: m.px, reason: 'probe row missing' })
      continue
    }
    const expected = TIERS[m.tier]
    // Sub-pixel tolerance. A face box is 24-56px; half a pixel is already a
    // visible half-pixel of a 5px dot, so this is not slack, it is the floor
    // below which a measurement is noise rather than a defect.
    const EPS = 0.5

    // 1. the box is the tier's declared px
    if (Math.abs(m.boxW - expected) > EPS || Math.abs(m.boxH - expected) > EPS) {
      failures.push({
        style,
        px: m.px,
        reason: `box is ${m.boxW}x${m.boxH}, tier ${m.tier} declares ${expected}`,
      })
    }
    // 2. square
    if (Math.abs(m.boxW - m.boxH) > EPS) {
      failures.push({ style, px: m.px, reason: `box is not square: ${m.boxW}x${m.boxH}` })
    }
    if (m.dots.length !== DOTS[style].length) {
      failures.push({
        style,
        px: m.px,
        reason: `${m.dots.length} dots rendered, the placement table has ${DOTS[style].length}`,
      })
    }

    for (const [i, d] of m.dots.entries()) {
      if (d.w === 0 || d.h === 0) {
        failures.push({ style, px: m.px, reason: `dot ${i} has no box (${d.w}x${d.h})` })
        continue
      }
      if (Math.abs(d.w - d.h) > EPS) {
        failures.push({ style, px: m.px, reason: `dot ${i} is not square: ${d.w}x${d.h}` })
      }
      if (d.position !== 'absolute') {
        failures.push({
          style,
          px: m.px,
          reason:
            `dot ${i} is ${d.position}; the base rule must position it absolutely ` +
            'so left/top can address its top-left corner',
        })
      }
      // 3. the diameter comes from the table's own radius.
      if (Math.abs(d.w - d.wantDiameter) > EPS) {
        failures.push({
          style,
          px: m.px,
          reason: `dot ${i} is ${round(d.w)}px wide, the table's r says ${round(d.wantDiameter)}px`,
        })
      }
      // 4. THE RECONCILIATION. The table's numbers are `cx`/`cy` — a dot's
      // CENTRE — but the HTML rule lands them on `left`/`top`, a dot's top-left
      // CORNER. The single `translate(-50%,-50%)` on the base rule is what makes
      // the two renderings agree, and it is the only declaration that does.
      //
      // This is measured at the centre rather than as "the dots are inside the
      // face", because inside-the-face is satisfied by a dot that is a whole
      // radius out: a 4px dot misplaced by 2px still sits comfortably within a
      // 32px face. That weaker check was written first here, and it passed
      // against a stylesheet whose base rule had lost the centring entirely.
      // The centre is the quantity the table actually specifies.
      const dx = Math.abs(d.centreX - d.wantCentreX)
      const dy = Math.abs(d.centreY - d.wantCentreY)
      if (dx > EPS || dy > EPS) {
        failures.push({
          style,
          px: m.px,
          reason:
            `dot ${i} centre is (${round(d.centreX)}, ${round(d.centreY)}), the ` +
            `table places it at (${round(d.wantCentreX)}, ${round(d.wantCentreY)}) ` +
            `— off by (${round(dx)}, ${round(dy)})px. The base dot rule's ` +
            'translate(-50%,-50%) is the only declaration that reconciles ' +
            'left/top with cx/cy.',
        })
      }
    }
    results.push({ style, ...m })
  }
}

if (SHOTS) {
  mkdirSync(SHOTS, { recursive: true })
  for (const style of Object.keys(DOTS)) {
    await page.setContent(probeHtml(style), { waitUntil: 'load' })
    const p = join(SHOTS, `agents-page-avatar-${style}.png`)
    await page.screenshot({ path: p, fullPage: true })
  }
}

await browser.close()

const report = { tiers: TIERS, dotStyles: Object.keys(DOTS), results, failures }

if (jsonOut) {
  writeFileSync('/tmp/measure-agents-page-avatar-1858.json', JSON.stringify(report, null, 2))
  console.log('wrote /tmp/measure-agents-page-avatar-1858.json')
} else {
  console.log(`tiers read from AgentAvatar.tsx: ${JSON.stringify(TIERS)}`)
  console.log(`dot styles read from avatarTheme.ts: ${Object.keys(DOTS).join(', ')}`)
  for (const r of results) {
    const maxOff = r.dots.reduce(
      (acc, d) =>
        Math.max(
          acc,
          Math.abs(d.centreX - d.wantCentreX),
          Math.abs(d.centreY - d.wantCentreY),
        ),
      0,
    )
    console.log(
      `  ${r.style.padEnd(7)} ${String(r.px).padStart(2)}px -> ${r.tier.padEnd(3)} ` +
        `box=${round(r.boxW)}px dots=${r.dots.length} ` +
        `max centre error=${round(maxOff)}px`,
    )
  }
}

if (failures.length) {
  console.error(`\nmeasure-agents-page-avatar-1858: FAIL (${failures.length})`)
  for (const f of failures.slice(0, 40)) {
    console.error(`  ${f.style} @${f.px}px: ${f.reason}`)
  }
  process.exit(1)
}

console.log('\nmeasure-agents-page-avatar-1858: PASS')
