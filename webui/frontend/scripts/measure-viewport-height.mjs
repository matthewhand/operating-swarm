#!/usr/bin/env node
/**
 * #1948 — the app shell's height unit, measured against the COMPILED stylesheet.
 *
 * The bug, as measured on a real Android phone in real Chrome:
 *
 *   scrollHeight            593
 *   visualViewport.height   536.9
 *   #root > div             592.889px   <- it asked for `height: 100vh`
 *   scrollTo(0,400)         scrollY 56  <- 56px is Chrome's own toolbar
 *
 * `vh` is the LARGE viewport on mobile Chrome: it excludes neither the
 * collapsing toolbar nor the URL bar, so the shell came out ~56px TALLER than
 * the screen, the composer had 9px visible at first paint, and the DOCUMENT
 * scrolled instead of the transcript. `dvh` tracks the visual viewport instead.
 *
 * WHAT THIS HARNESS CAN AND CANNOT ANSWER
 * ---------------------------------------
 * It cannot reproduce the mobile half, and no headless harness can. `dvh`/`svh`
 * diverge from `vh` only while the browser's own UI overlays the page; a
 * headless Chromium has none, so all four units resolve to the same number
 * there by definition. **The mobile fix is therefore asserted on the
 * DECLARATION** — see `src/lib/__tests__/ViewportHeightUnit1948.test.ts` (read
 * off the parsed stylesheet) and `tests/unit/test_viewport_height_unit_1948.py`
 * (the same reads, because jsdom never applies `index.css` at all).
 *
 * What this harness owns is the half jsdom cannot see and a declaration cannot
 * prove: the COMPILED cascade, in a real engine, against a real viewport.
 *
 *   1. The shell's height equals a `height: 100vh` control at every desktop
 *      viewport size. That is the no-regression gate: where no viewport unit is
 *      dynamic, `vh`/`svh`/`lvh`/`dvh` are the same number (CSS Values 4
 *      §6.1.2), so equality here is the desktop half of the fix being free.
 *   2. The shell fills the viewport exactly (`height === innerHeight`), so the
 *      flex column below it sizes the real scroller and the document does not
 *      scroll. This held before the fix on desktop and must still hold.
 *   3. daisyUI's own `.modal-end .modal-box { height: 100vh }` is overridden —
 *      a docked settings sheet is the same large-viewport mistake, from a
 *      dependency we do not edit, so the override has to beat `@layer daisyui`.
 *      Cascade order is invisible to a source-level test; a computed style is
 *      not.
 *   4. The pinned Chromium understands `dvh`/`svh`, so the `@supports` branch of
 *      the token is the one that applies and the `svh` base is not silently the
 *      live value on every engine we ship to.
 *
 * The probe mounts the REAL `src/index.css` through the app's own
 * React + Tailwind + daisyUI pipeline, so this can never drift from the bytes
 * `npm run build` serves.
 *
 *   node scripts/measure-viewport-height.mjs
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
const TMP = join(FRONTEND, '.viewport-height-probe')
const OUT = join(TMP, 'build')

/**
 * Desktop sizes to sweep. Three because "desktop" is not one number: 1280x720 is
 * a laptop with room to spare, 1440x900 a desktop, and 1920x1080 the case where a
 * `vh`-sized shell and a `dvh`-sized shell would differ most visibly if they
 * ever could.
 */
const VIEWPORTS = [
  { label: 'laptop 1280x720', width: 1280, height: 720 },
  { label: 'desktop 1440x900', width: 1440, height: 900 },
  { label: 'wide 1920x1080', width: 1920, height: 1080 },
]

/**
 * The probe page. Plain markup — the subject is the stylesheet, and a React
 * tree would add a second thing that can be wrong. Each `.unit` box is a
 * control: the four viewport units resolved side by side, so the harness can
 * compare the shell against the `vh` it replaced without trusting a comment.
 */
const PROBE_JS = `
// The app's own stylesheet, imported exactly as \`src/main.tsx\` does, so the
// harness measures the compiled rules the browser actually serves.
import '../src/index.css'
`

const PROBE_HTML = `<!doctype html>
<html lang="en" data-theme="dark">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>viewport-height probe</title>
  </head>
  <body>
    <!-- The app root's shell, the exact class src/App.tsx mounts. -->
    <div id="shell" class="os-app-viewport flex min-h-0 flex-col">
      <div class="min-h-0 flex-1 overflow-hidden">transcript scroller</div>
      <div id="composer">composer</div>
    </div>
    <!-- Controls: one box per viewport unit, each an explicit declaration so
         the browser resolves them and we compare numbers. Taken out of flow
         (fixed, hidden) so the controls cannot themselves be what makes the
         document scroll — that invariant is under test. -->
    <div id="unit-vh" class="unit" style="position: fixed; top: 0; left: 0; visibility: hidden; height: 100vh"></div>
    <div id="unit-svh" class="unit" style="position: fixed; top: 0; left: 0; visibility: hidden; height: 100svh"></div>
    <div id="unit-dvh" class="unit" style="position: fixed; top: 0; left: 0; visibility: hidden; height: 100dvh"></div>
    <div id="unit-lvh" class="unit" style="position: fixed; top: 0; left: 0; visibility: hidden; height: 100lvh"></div>
    <!-- daisyUI's docked sheet, un-overridden: its own rule says height:100vh. -->
    <dialog id="sheet" class="modal modal-open modal-end">
      <div class="modal-box"><p>sheet</p></div>
    </dialog>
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
        return Promise.resolve()
      }
    }
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' })
    createReadStream(file).pipe(res)
  })
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server)))
}

/**
 * Read the layout / cascade facts out of the live page. Runs INSIDE the page —
 * only a real engine can resolve a viewport unit or run the cascade.
 */
const MEASURE = () => {
  const box = (id) => {
    const el = document.getElementById(id)
    if (!el) return null
    return +el.getBoundingClientRect().height.toFixed(3)
  }
  const shell = document.getElementById('shell')
  const sheet = document.querySelector('#sheet .modal-box')
  const rootStyle = getComputedStyle(document.documentElement)
  return {
    innerHeight: window.innerHeight,
    // The DOCUMENT-level scroll the ticket measured: the shell being taller than
    // the screen is what made this non-zero while nothing inside scrolled.
    docScrollHeight: document.documentElement.scrollHeight,
    docClientHeight: document.documentElement.clientHeight,
    // The bottom edge of the composer in document coordinates. Pre-fix on a
    // phone this sat below `scrollHeight` minus the toolbar; on desktop it must
    // land exactly at the viewport's bottom edge.
    composerBottom: +document.getElementById('composer').getBoundingClientRect().bottom.toFixed(3),
    shellHeight: box('shell'),
    unitVh: box('unit-vh'),
    unitSvh: box('unit-svh'),
    unitDvh: box('unit-dvh'),
    unitLvh: box('unit-lvh'),
    // The cascade read: does OUR unlayered rule beat daisyUI's @layer daisyui?
    sheetHeight: sheet ? +sheet.getBoundingClientRect().height.toFixed(3) : null,
    shellHeightDecl: getComputedStyle(shell).height,
    shellToken: rootStyle.getPropertyValue('--os-viewport-h').trim(),
    supportsDvh: CSS.supports('height', '100dvh'),
    supportsSvh: CSS.supports('height', '100svh'),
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
  const served = join(OUT, '.viewport-height-probe')
  if (!existsSync(join(served, 'index.html'))) {
    throw new Error(`probe build missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }

  const http = await serve(OUT)
  const port = http.address().port
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  const results = []
  try {
    for (const v of VIEWPORTS) {
      const page = await browser.newPage({ viewport: { width: v.width, height: v.height } })
      const errors = []
      page.on('pageerror', (e) => errors.push(String(e)))
      await page.goto(`http://127.0.0.1:${port}/.viewport-height-probe/index.html`, {
        waitUntil: 'networkidle',
      })
      await page.waitForTimeout(200)
      results.push({ case: v.label, width: v.width, ...(await page.evaluate(MEASURE)), pageErrors: errors })
      await page.close()
    }
  } finally {
    await browser.close()
    http.close()
  }

  const failures = []
  const fail = (caseLabel, msg) => failures.push(`[${caseLabel}] ${msg}`)
  console.log(JSON.stringify(results, null, 2))

  for (const r of results) {
    if (r.pageErrors.length) fail(r.case, `page threw: ${r.pageErrors.join(' | ')}`)

    // 4. The pinned engine must understand the unit the fix depends on,
    //    otherwise the `@supports` branch never applies and every engine we
    //    ship to is silently on the `svh` base.
    if (!r.supportsDvh) {
      fail(r.case, 'this Chromium does not understand `dvh` — the `@supports` branch cannot be exercised here')
    }
    if (!r.supportsSvh) {
      fail(r.case, 'this Chromium does not understand `svh` — the base fallback has no meaning here')
    }
    if (!r.shellToken) {
      // Not a desktop regression: the class simply is not in the compiled sheet,
      // so `.os-app-viewport` computes to `height: auto` and the shell is only
      // as tall as its content. Called out separately so the desktop checks
      // below are not misread as "the change altered desktop".
      fail(r.case, '`.os-app-viewport` is not in the compiled stylesheet — the shell has no viewport height at all')
    } else if (r.shellToken !== '100dvh') {
      fail(r.case, `--os-viewport-h resolved to ${JSON.stringify(r.shellToken)}, expected "100dvh"`)
    }

    // 1. THE DESKTOP GATE. The shell must be exactly as tall as a `height:100vh`
    //    box, at every size. Where no viewport unit is dynamic these are the
    //    same length by spec, so any difference means the change did alter
    //    desktop layout.
    if (r.shellHeight !== r.unitVh) {
      fail(r.case, `DESKTOP REGRESSION: the shell is ${r.shellHeight}px but a \`height:100vh\` box is ${r.unitVh}px`)
    }
    for (const [unit, value] of [
      ['svh', r.unitSvh],
      ['dvh', r.unitDvh],
      ['lvh', r.unitLvh],
    ]) {
      if (value !== r.unitVh) {
        fail(r.case, `${unit} resolves to ${value}px where vh is ${r.unitVh}px — expected to be identical without dynamic browser UI`)
      }
    }

    // 2. The shell is the screen, so the flex column below it sizes the real
    //    scroller. Pre-fix on a phone the document scrolled instead; that
    //    invariant is desktop-visible and must survive.
    if (r.shellHeight !== r.innerHeight) {
      fail(r.case, `the shell is ${r.shellHeight}px against a ${r.innerHeight}px viewport — it does not fill the screen`)
    }
    if (r.docScrollHeight > r.docClientHeight + 1) {
      fail(r.case, `the DOCUMENT scrolls (scrollHeight ${r.docScrollHeight} > clientHeight ${r.docClientHeight}) instead of the transcript`)
    }
    if (r.composerBottom !== r.innerHeight) {
      fail(r.case, `the composer's bottom sits at ${r.composerBottom}px, not at the viewport's ${r.innerHeight}px edge`)
    }

    // 3. The daisyUI override must win the cascade, or the docked settings
    //    sheet keeps the 100vh the fix is about.
    if (r.sheetHeight !== r.unitVh) {
      fail(r.case, `the \`modal-end\` sheet is ${r.sheetHeight}px where \`100vh\` is ${r.unitVh}px — daisyUI's own \`height:100vh\` was not overridden`)
    }
  }

  if (failures.length) {
    console.error('\nFAIL')
    for (const line of failures) console.error(`  - ${line}`)
    process.exitCode = 1
    return
  }
  console.log(
    '\nPASS: the shell is indistinguishable from `100vh` on desktop at every size, fills the viewport exactly, ' +
      'the document does not scroll, and the daisyUI sheet override wins the cascade.',
  )
}

try {
  await main()
} finally {
  rmSync(TMP, { recursive: true, force: true })
}