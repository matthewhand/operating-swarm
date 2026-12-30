#!/usr/bin/env node
/**
 * Chat message bubble widths, measured in a real engine.
 *
 * The change this measures
 * ------------------------
 * The chat message bubble declared its width as four Tailwind arbitrary values
 * in `AgentMessageBubble.tsx` — two at `80%` and two at `85%` — which is one
 * fact written in four hand-editable places. They are now two tokens,
 * `--os-bubble-max` for the message wrapper and `--os-bubble-max-notice` for the
 * banner rows, and the message measure widened from 80% to 92% so a long message
 * reads as a paragraph rather than a column. The notice rows stay narrower on
 * purpose: a full-width warning widened to the conversation measure stops
 * reading as an interruption.
 *
 * Why jsdom cannot answer any of this
 * ------------------------------------
 * jsdom applies no stylesheet and has no layout engine, so `getComputedStyle`
 * there is a function of the inline style alone: no custom-property resolution,
 * no cascade, and no box. Every number below is produced by resolving
 * `--os-bubble-max` through the compiled cascade and laying the box out, which is
 * exactly the step a DOM assertion has to take on faith.
 *
 * Why nothing here asserts on a class name
 * -----------------------------------------
 * `max-w-[80%]` in a class attribute is a STRING. A test that greps for it passes
 * on a class that is never applied, on a component that stopped rendering, and
 * on a comment quoting the old value. So the width-bearing element is found by
 * asking the engine which descendants actually carry a non-`none` computed
 * `max-width`, and the number asserted is the one the engine resolved. Reverting
 * the JSX to the old literal does not make this file's assertions quieter — it
 * makes them report 0.80 and fail, which is the red-before proof.
 *
 * Why the probe mounts the component
 * ----------------------------------
 * It imports `AgentMessageBubble` and renders the real rows, so the box under
 * test is the one the product draws. The container it sits in is a copy of the
 * one `AgentRouterPage` renders around that transcript — a flex column with the
 * page's own `px-4 py-6 md:px-8 space-y-4` — because the bubble's percentage
 * resolves against that container's content box. Nothing else about the
 * surrounding chrome is copied, and no assertion depends on it: every claim is
 * a RATIO of the bubble to its container, so the container's own padding cancels.
 *
 * Why a floor and not the exact number
 * ------------------------------------
 * The token exists so a future lane can tune this again. If the gate pinned
 * `0.92` exactly, tuning would mean editing the gate as well as the token, and
 * the second edit is the one nobody makes. So the gate asserts the PROPERTY —
 * a message row is generous and still anchored, and a notice is narrower than
 * the conversation — while the token holds the number. That is also what makes
 * the notice assertion worth having: it is the relationship between the two
 * tokens, and it survives both of them being retuned.
 *
 * Why both text scales
 * --------------------
 * A 24px root is how this harness emulates enlarged system text: every `rem` and
 * `em` in the compiled cascade scales with it, which is what `font_scale`
 * provably fails to do to web text on device. The width token is a PERCENTAGE, so
 * the interesting property at 1.5x is that the ratio does not move — a token
 * rewritten in `rem` would grow the bubble relative to its container at exactly
 * this scale, and the scale-invariance assertion below is what catches it.
 * Without that, the 1.5x cases would measure the same box twice and report PASS.
 *
 *   node scripts/measure-bubble-width.mjs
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
const TMP = join(FRONTEND, '.bubble-width-probe')
const OUT = join(TMP, 'build')

/**
 * Four cases. Both schemes, because a geometry claim verified on one theme is a
 * claim about half the product; both scales, for the ratio reason in the header.
 */
const CASES = [
  { label: 'light 1.0x', theme: 'light', rootPx: 16 },
  { label: 'dark 1.0x', theme: 'dark', rootPx: 16 },
  { label: 'light 1.5x', theme: 'light', rootPx: 24 },
  { label: 'dark 1.5x', theme: 'dark', rootPx: 24 },
]

/**
 * The floor on the message row, as a fraction of its container. Below this the
 * bubble is the column the change was made to stop being: the old 80% literal
 * measures 0.80 here and fails, which is the red-before proof for the whole file.
 */
const MIN_MESSAGE_RATIO = 0.9
/**
 * The ceiling on the message row. A bubble that fills its container has lost the
 * gap that anchors it to its own side, and `justify-start` / `justify-end` stop
 * being visible on a long message — the conversation reads as a document.
 */
const MAX_MESSAGE_RATIO = 0.995
/**
 * How much narrower a notice has to be than the conversation around it. A banner
 * that reaches the message measure stops reading as an interruption.
 */
const MIN_NOTICE_NARROWNESS = 0.02
/**
 * How far the ratio may drift between a 16px and a 24px root. A width in `rem`
 * instead of a percentage would drift by roughly half its own size here.
 */
const MAX_SCALE_DRIFT = 0.005

/**
 * The probe renders every row shape `AgentMessageBubble` has a width on, each
 * wrapped in its own `[data-probe]` so the measurement can find them without
 * matching a class. The text is long on purpose: `max-width` does not bite on a
 * short message, and a gate that measured short messages would measure nothing.
 */
const PROBE_JS = `import { createRoot } from 'react-dom/client'
import { createElement as h } from 'react'
import '../src/index.css'
import { AgentMessageBubble } from '../src/components/AgentChat/AgentMessageBubble'
import { ToastProvider } from '../src/components/DaisyUI'

/** Long enough that every row below sits against its cap rather than its content. */
const LONG = 'The migration ran for eleven hours and finished with two hundred and six rows still pending, so the next step is to decide which of them are worth carrying forward and which are the same measurement taken twice under a different name. '.repeat(3)

const stamp = new Date(0)

const rows = [
  ['assistant', { message: { key: 'a1', role: 'assistant', agent: 'Ada', text: LONG, timestamp: stamp } }],
  ['user', { message: { key: 'u1', role: 'user', text: LONG, timestamp: stamp } }],
  ['review', { message: { key: 'r1', role: 'assistant', agent: 'Ada', text: LONG, kind: 'review', oversightRole: 'socratic_skeptic', timestamp: stamp } }],
  ['approval', { message: { key: 'p1', role: 'assistant', agent: 'Ada', text: LONG, kind: 'approval', approval: { status: 'pending', reason: 'needs a look' }, timestamp: stamp } }],
  ['summary', { message: { key: 's1', role: 'assistant', agent: 'Ada', text: LONG, kind: 'summary', compacted: [{ role: 'user', text: LONG }], timestamp: stamp } }],
]

createRoot(document.getElementById('root')).render(
  h(ToastProvider, null,
    // The container AgentRouterPage draws the bubble transcript inside. Copied
    // because the bubble's percentage resolves against its content box; every
    // assertion below is a ratio to that box, so the padding itself cancels.
    h('div', { className: 'flex-1 min-h-0 overflow-y-auto px-4 py-6 md:px-8 space-y-4' },
      rows.map(([id, props]) => h('div', { 'data-probe': id, key: id }, h(AgentMessageBubble, props))))),
)
`

const PROBE_HTML = `<!doctype html>
<html lang="en" data-theme="light">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>bubble width probe</title>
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
 * resolves a custom property through the cascade and lays out a box against it.
 *
 * The width-bearing element is found by asking the ENGINE which descendants carry
 * a non-`none` computed `max-width`, never by matching the class that declares
 * it. A row whose width declaration was deleted measures as no candidates at
 * all, which this reports as a failure rather than as a zero.
 */
const MEASURE = () => {
  const px = (el) => el.getBoundingClientRect().width
  const rows = {}
  for (const host of document.querySelectorAll('[data-probe]')) {
    const carriers = Array.from(host.querySelectorAll('*')).filter(
      (el) => getComputedStyle(el).maxWidth !== 'none',
    )
    const hostWidth = px(host)
    rows[host.getAttribute('data-probe')] = {
      candidates: carriers.length,
      ratio: hostWidth > 0 && carriers.length === 1 ? px(carriers[0]) / hostWidth : null,
      resolvedMaxWidth: carriers.length === 1 ? getComputedStyle(carriers[0]).maxWidth : null,
      // The overflow claim: a bubble wider than its own row is a horizontal
      // scrollbar the operator did not ask for.
      overflows: carriers.length === 1 ? px(carriers[0]) > hostWidth + 0.5 : null,
      transitionProperty: carriers.length === 1 ? getComputedStyle(carriers[0]).transitionProperty : null,
      transitionMs: carriers.length === 1
        ? getComputedStyle(carriers[0]).transitionDuration.split(',').map((d) => Number.parseFloat(d) * 1000)
        : null,
    }
  }
  const rootStyle = getComputedStyle(document.documentElement)
  return {
    theme: document.documentElement.getAttribute('data-theme'),
    rootPx: Number.parseFloat(rootStyle.fontSize),
    tokens: {
      max: rootStyle.getPropertyValue('--os-bubble-max').trim(),
      notice: rootStyle.getPropertyValue('--os-bubble-max-notice').trim(),
    },
    rows,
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
  const served = join(OUT, '.bubble-width-probe')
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
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'no-preference' })
      const errors = []
      page.on('pageerror', (e) => errors.push(String(e)))
      await page.goto(`http://127.0.0.1:${port}/.bubble-width-probe/index.html`, { waitUntil: 'networkidle' })
      await page.waitForSelector('[data-probe="assistant"]', { timeout: 15000 })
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
    const reduced = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' })
    await reduced.goto(`http://127.0.0.1:${port}/.bubble-width-probe/index.html`, { waitUntil: 'networkidle' })
    await reduced.waitForSelector('[data-probe="assistant"]', { timeout: 15000 })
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

  for (const r of results) {
    if (r.pageErrors.length) fail(r.case, `page threw: ${r.pageErrors.join(' | ')}`)
    if (r.theme !== r.expectedTheme) {
      fail(r.case, `the theme attribute resolved to ${r.theme}, expected ${r.expectedTheme}`)
    }
    // The tokens have to RESOLVE, and they have to be the percentages the JSX
    // consumed. An empty value here means the bubble is sizing itself some other
    // way — which is the old literal, and which the ratio assertions below catch,
    // but a named cause reads better than a ratio failure with no explanation.
    for (const [name, value] of Object.entries(r.tokens)) {
      if (!value) fail(r.case, `--os-bubble-${name === 'max' ? 'max' : 'max-notice'} resolved to nothing`)
    }
    if (r.tokens.max && !r.tokens.max.endsWith('%')) {
      fail(r.case, `--os-bubble-max is ${r.tokens.max}, not a percentage of its container`)
    }

    const rows = Object.entries(r.rows)
    if (!rows.length) {
      fail(r.case, 'the probe mounted no measurable row — it measured nothing')
      continue
    }
    for (const [id, row] of rows) {
      if (row.candidates !== 1) {
        fail(r.case, `the ${id} row has ${row.candidates} width-carrying descendants, expected exactly 1`)
        continue
      }
      if (row.ratio === null) {
        fail(r.case, `the ${id} row has no width to measure`)
        continue
      }
      if (row.overflows) fail(r.case, `the ${id} row is wider than its container`)
    }

    const assistant = r.rows.assistant
    const user = r.rows.user
    const review = r.rows.review
    if (!assistant || !user || !review) {
      fail(r.case, 'the probe did not render the three message rows this gate measures')
      continue
    }

    // THE FLOOR. This is the property the change was made to establish, and it
    // is a floor rather than an exact number so the token stays tunable: the old
    // 80% literal measures 0.80 and fails here.
    for (const [id, row] of [['assistant', assistant], ['user', user], ['review', review]]) {
      if (!(row.ratio >= MIN_MESSAGE_RATIO)) {
        fail(
          r.case,
          `the ${id} message row is ${(row.ratio * 100).toFixed(1)}% of its container, under the ${(MIN_MESSAGE_RATIO * 100).toFixed(0)}% the change was made to reach`,
        )
      }
      if (!(row.ratio <= MAX_MESSAGE_RATIO)) {
        fail(
          r.case,
          `the ${id} message row is ${(row.ratio * 100).toFixed(1)}% of its container — at the ceiling it has lost the gap that anchors it to its own side`,
        )
      }
      // The width must come from the token, not from a literal in the JSX. The
      // resolved `max-width` and the token are the same percentage string, so a
      // re-inlined literal resolves to a number the token does not hold.
      if (r.tokens.max && row.resolvedMaxWidth !== r.tokens.max) {
        fail(
          r.case,
          `the ${id} message row resolves max-width ${row.resolvedMaxWidth}, which is not the token's ${r.tokens.max} — the width is being set somewhere other than the token`,
        )
      }
      // Nothing about this change is animated: the geometry must not arrive by
      // a transition, or a widened bubble would reflow the transcript as it grew.
      // The property list is inherited (`all`, from daisyUI's own base), so the
      // load-bearing number is the DURATION — `all` over 0s moves nothing, and
      // `all` over 200ms would animate the width with everything else.
      if (!row.transitionMs || row.transitionMs.some((ms) => ms > 0.5)) {
        fail(
          r.case,
          `the ${id} message row transitions over ${JSON.stringify(row.transitionMs)}ms — a bubble whose width animates reflows the transcript as it grows`,
        )
      }
    }

    // THE RELATIONSHIP. A notice is an interruption, and it stays narrower than
    // the conversation it interrupts. This is the assertion that survives both
    // tokens being retuned, which is why it is here and not a second literal.
    for (const [id, notice] of [['approval', r.rows.approval], ['summary', r.rows.summary]]) {
      if (!notice || notice.ratio === null) {
        fail(r.case, `the ${id} notice row produced no width to measure`)
        continue
      }
      if (!(notice.ratio <= assistant.ratio - MIN_NOTICE_NARROWNESS)) {
        fail(
          r.case,
          `the ${id} notice row is ${(notice.ratio * 100).toFixed(1)}% against a ${(assistant.ratio * 100).toFixed(1)}% message — an error banner that reaches the message measure stops reading as an interruption`,
        )
      }
      if (r.tokens.notice && notice.resolvedMaxWidth !== r.tokens.notice) {
        fail(
          r.case,
          `the ${id} notice row resolves max-width ${notice.resolvedMaxWidth}, which is not the token's ${r.tokens.notice}`,
        )
      }
    }
  }

  // The two text scales are not the same measurement twice. The width token is a
  // percentage of the container, so the ratio must not move with the root; a
  // token rewritten in `rem` would drift by roughly half its own size at 1.5x,
  // and this is what catches that.
  for (const theme of ['light', 'dark']) {
    const at1x = results.find((r) => r.case === `${theme} 1.0x`)
    const at15x = results.find((r) => r.case === `${theme} 1.5x`)
    if (!at1x || !at15x) continue
    if (at15x.rootPx !== 24) fail(at15x.case, `the 1.5x case measured at a ${at15x.rootPx}px root — the text scale was not applied`)
    if (!at1x.rows.assistant || !at15x.rows.assistant) continue
    const drift = at15x.rows.assistant.ratio - at1x.rows.assistant.ratio
    if (Math.abs(drift) > MAX_SCALE_DRIFT) {
      fail(
        at15x.case,
        `the assistant row's share of its container moves ${drift.toFixed(4)} between a 16px and a 24px root — the width is sized in text units, not as a share of the row`,
      )
    }
  }

  // Both schemes resolve a geometry, and it is the same geometry in both: a width
  // is not a colour, so a token that resolved differently per scheme would be a
  // second thing to keep in step.
  const light = results.find((r) => r.case === 'light 1.0x')
  const dark = results.find((r) => r.case === 'dark 1.0x')
  if (light && dark && light.tokens.max !== dark.tokens.max) {
    failures.push(`[schemes] --os-bubble-max is ${light.tokens.max} in light and ${dark.tokens.max} in dark`)
  }
  for (const r of results) {
    if (!r.tokens.max || !r.tokens.notice) {
      failures.push('[schemes] not every case resolved both width tokens — the sweep is incomplete')
      break
    }
  }

  // `prefers-reduced-motion` takes nothing away here, and the assertion is that
  // the width is the width: the geometry must not depend on the media feature,
  // because a bubble that sized itself differently under reduce would be a
  // different layout for the same transcript.
  if (reducedMotion === null) {
    failures.push('[prefers-reduced-motion: reduce] the reduced-motion context never reported a measurement')
  } else {
    for (const id of ['assistant', 'user', 'review']) {
      const row = reducedMotion.rows[id]
      if (!row || row.ratio === null) {
        failures.push(`[prefers-reduced-motion: reduce] the ${id} row produced no width to measure`)
        continue
      }
      if (!(row.ratio >= MIN_MESSAGE_RATIO && row.ratio <= MAX_MESSAGE_RATIO)) {
        failures.push(
          `[prefers-reduced-motion: reduce] the ${id} row is ${(row.ratio * 100).toFixed(1)}% of its container, outside the band the other cases measured`,
        )
      }
      if (!row.transitionMs || row.transitionMs.some((ms) => ms > 0.5)) {
        failures.push(
          `[prefers-reduced-motion: reduce] the ${id} row transitions over ${JSON.stringify(row.transitionMs)}ms`,
        )
      }
    }
  }

  if (failures.length) {
    console.error('\nFAIL')
    for (const line of failures) console.error(`  - ${line}`)
    process.exitCode = 1
    return
  }
  console.log(
    `\nPASS: every message row measures between ${(MIN_MESSAGE_RATIO * 100).toFixed(0)}% and ` +
      `${(MAX_MESSAGE_RATIO * 100).toFixed(1)}% of its container and resolves that width from --os-bubble-max, ` +
      `every notice row is at least ${(MIN_NOTICE_NARROWNESS * 100).toFixed(0)} points narrower than the conversation, ` +
      'the share does not move between a 16px and a 24px root or between the two colour schemes, and no width is animated.',
  )
}

try {
  await main()
} finally {
  rmSync(TMP, { recursive: true, force: true })
}