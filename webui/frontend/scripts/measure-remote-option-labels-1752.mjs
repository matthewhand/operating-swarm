/**
 * #1752 — the second instance's display name, measured in a real engine.
 *
 * What PR #2175 already owns, and what this adds
 * ----------------------------------------------
 * `scripts/measure-remote-instance-label-1752.mjs` on that branch mounts
 * `RemotesCatalogPane` in a probe page, sweeps desktop/phone x light/dark x
 * 1.0/1.5, and captures a dark dual-remote image of the Settings list. That file is
 * NOT in this tree and is deliberately not duplicated here: it is another lane's
 * open candidate, and copying it would create two owners of one gate.
 *
 * This measures the other half of criterion 2 — the resolver every name-bearing
 * surface reads, `RemoteSelect` — plus the issue's two constraints that can only be
 * settled by a layout engine:
 *
 *   1. Under a DUAL-remote payload the control offers TWO DIFFERENT names, one
 *      carrying the operator's own `(dev)` suffix. Two identical options for two
 *      instances of one kind is #1752's defect.
 *   2. Under a SINGLE-remote payload it offers ONE name carrying NO `(dev)` at all.
 *      That is the "do not break single-remote installs" constraint, measured rather
 *      than argued from a fallback expression.
 *   3. At 1280 and 390, in both themes, at 16px and 24px roots: the page does not
 *      become sideways-scrollable to show the names, and the 1.5x case really
 *      measured a 24px root rather than reporting PASS having measured 16px twice.
 *
 * The fixture's boundary, stated: the transport is faked, nothing else. The
 * component, the label resolver and the tailwind cascade are real modules, and the
 * label values are written out literally exactly as the server emits them, so this
 * says nothing about how `remotes.py` derives `label`. A native `<select>`'s popup
 * is painted by the OS, so the option reads below are labelled a DOM read: they
 * assert the strings the engine lays out for the control to offer, never that a
 * closed control paints them.
 *
 * Run: node scripts/measure-remote-option-labels-1752.mjs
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
/** Scratch directory. `dist/` is never written — another lane may own it. */
const TMP = join(FRONTEND, '.remote-option-probe')
const OUT = join(TMP, 'build')
/**
 * Captures live OUTSIDE the probe scratch, which is removed on the way out -- an
 * image written inside it would be deleted by the same run that asserted it
 * existed. `OS_PROBE_EVIDENCE_DIR` overrides the default sibling directory so a
 * reviewer who wants the bytes kept somewhere durable can say where.
 */
const SHOTS = process.env.OS_PROBE_EVIDENCE_DIR
  ? resolve(process.env.OS_PROBE_EVIDENCE_DIR)
  : join(FRONTEND, '.remote-option-shots')

const DEV_SUFFIX = '(dev)'

const PAYLOADS = {
  dual: {
    names: ['Open WebUI', `Open WebUI ${DEV_SUFFIX}`],
    configured: [
      { id: 'openwebui', kind: 'openwebui', label: 'Open WebUI', base_url: 'http://ops.invalid', source: 'config' },
      { id: 'openwebui-dev', kind: 'openwebui', label: `Open WebUI ${DEV_SUFFIX}`, base_url: 'http://integration.invalid', source: 'config' },
    ],
  },
  single: {
    names: ['Open WebUI'],
    configured: [
      { id: 'openwebui', kind: 'openwebui', label: 'Open WebUI', base_url: 'http://ops.invalid', source: 'config' },
    ],
  },
}

const KINDS = [
  { id: 'openwebui', label: 'Open WebUI' },
  { id: 'hermes', label: 'Hermes' },
  { id: 'trueforge', label: 'TrueForge' },
]

const CASES = []
for (const [label, viewport] of [
  ['desktop', { width: 1280, height: 900 }],
  ['phone', { width: 390, height: 844 }],
]) {
  for (const theme of ['light', 'dark']) {
    for (const rootPx of [16, 24]) {
      for (const payload of ['dual', 'single']) {
        CASES.push({ label: `${label} ${theme} ${rootPx === 16 ? '1.0x' : '1.5x'} ${payload}`, theme, rootPx, payload, viewport })
      }
    }
  }
}

/**
 * No provider is mounted, and none is needed: `RemoteSelect` takes the catalog as a
 * prop and `DaisyUI/Select` imports nothing but React. An earlier draft wrapped the
 * mount in QueryClientProvider + ToastProvider and rendered nothing at all — React
 * error #130, because its outermost `h()` passed a plain options object where an
 * element type belongs. The harness reported that as "the probe never rendered",
 * which is the correct thing to report and not a layout result.
 */
const PROBE_JS = `import { createRoot } from 'react-dom/client'
import { createElement as h } from 'react'
import '../src/index.css'
import { RemoteSelect } from '../src/components/RemoteSelect'

const params = new URLSearchParams(window.location.search)
const payloadName = params.get('payload') === 'single' ? 'single' : 'dual'
const PAYLOADS = ${JSON.stringify(PAYLOADS, null, 2)}
const KINDS = ${JSON.stringify(KINDS, null, 2)}
const configured = PAYLOADS[payloadName].configured
const catalog = { object: 'list', kinds: KINDS, configured, data: configured }

createRoot(document.getElementById('root')).render(
  h(
    'div',
    { className: 'os-app-viewport min-h-screen bg-base-100 p-6 text-base-content' },
    h(
      'section',
      { className: 'os-settings-sheet mx-auto w-full max-w-3xl' },
      h(RemoteSelect, {
        remotes: catalog,
        value: configured[0].id,
        onChange: () => {},
        label: 'Remote',
      }),
    ),
  ),
)
`

const PROBE_HTML = `<!doctype html>
<html lang="en" data-theme="light">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>remote option label probe</title>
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
 * Runs INSIDE the page. `remoteIds` is the configured set from the payload, so a
 * non-remote option (the disabled placeholder, the Add-remote affordance) is
 * counted separately rather than mistaken for a second instance.
 */
const MEASURE = ({ devSuffix, remoteIds }) => {
  const select = document.querySelector('select')
  if (!select) return { mounted: false }
  const box = select.getBoundingClientRect()
  const style = getComputedStyle(select)
  const all = Array.from(select.options).map((o) => ({
    text: (o.textContent || '').trim(),
    value: o.value,
  }))
  const options = all.filter((o) => remoteIds.includes(o.value))
  const nonRemote = all.filter((o) => !remoteIds.includes(o.value)).map((o) => o.value)
  const texts = options.map((o) => o.text)
  return {
    theme: document.documentElement.getAttribute('data-theme'),
    rootPx: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
    innerW: window.innerWidth,
    mounted: true,
    optionCount: options.length,
    allOptionCount: all.length,
    nonRemoteOptionValues: nonRemote,
    options,
    distinctNames: new Set(texts).size,
    devNameCount: texts.filter((t) => t.includes(devSuffix)).length,
    fontPx: Number.parseFloat(style.fontSize),
    selectW: +box.width.toFixed(2),
    clipped: select.scrollWidth > select.clientWidth + 1,
    scrollW: document.documentElement.scrollWidth,
    scrollH: document.documentElement.scrollHeight,
  }
}

async function main() {
  rmSync(TMP, { recursive: true, force: true })
  mkdirSync(TMP, { recursive: true })
  mkdirSync(SHOTS, { recursive: true })
  writeFileSync(join(TMP, 'probe.js'), PROBE_JS)
  writeFileSync(join(TMP, 'index.html'), PROBE_HTML)

  await build({
    root: FRONTEND,
    // The APP's config, so the harness can never drift from the app's own pipeline.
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

  const served = join(OUT, '.remote-option-probe')
  if (!existsSync(join(served, 'index.html'))) {
    throw new Error(`probe build missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }

  const http = await serve(OUT)
  const port = http.address().port
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  const results = []
  const shots = []

  try {
    for (const c of CASES) {
      const context = await browser.newContext({ viewport: c.viewport })
      const page = await context.newPage()
      const errors = []
      page.on('pageerror', (e) => errors.push(String(e)))
      page.on('console', (m) => {
        if (m.type() === 'error') errors.push(`console: ${m.text()}`)
      })

      try {
        await page.goto(`http://127.0.0.1:${port}/.remote-option-probe/index.html?payload=${c.payload}`, { waitUntil: 'networkidle' })
        await page.waitForSelector('select', { timeout: 30000 })
      } catch (cause) {
        const dumped = await page.evaluate(() => document.body.innerHTML.slice(0, 1200))
        throw new Error(
          `the probe never rendered the select: ${cause.message}\n` +
            `page errors: ${errors.join(' | ') || '(none reported)'}\nbody: ${dumped}`,
        )
      }

      await page.evaluate(
        ([theme, rootPx]) => {
          document.documentElement.setAttribute('data-theme', theme)
          document.documentElement.style.fontSize = `${rootPx}px`
        },
        [c.theme, c.rootPx],
      )
      await page.waitForTimeout(200)

      const measured = await page.evaluate(MEASURE, {
        devSuffix: DEV_SUFFIX,
        remoteIds: PAYLOADS[c.payload].configured.map((r) => r.id),
      })
      results.push({ case: c.label, payload: c.payload, ...measured, pageErrors: errors })

      // criterion 4's artifact: both names in one capture, from the same run that
      // asserts the claims the pixels are supposed to support.
      if (c.payload === 'dual' && c.theme === 'dark' && c.rootPx === 16) {
        const file = join(SHOTS, `${c.label.replace(/[^a-z0-9]+/gi, '-')}.png`)
        await page.screenshot({ path: file, fullPage: false })
        shots.push({ case: c.label, file, bytes: statSync(file).size })
      }
      await context.close()
    }
  } finally {
    await browser.close()
    http.close()
  }

  const failures = []
  const fail = (caseLabel, msg) => failures.push(`[${caseLabel}] ${msg}`)

  for (const r of results) {
    if (r.pageErrors.length) fail(r.case, `page threw: ${r.pageErrors.join(' | ')}`)
    if (!r.mounted) {
      fail(r.case, 'the select did not mount — this case measured nothing')
      continue
    }
    if (r.case.includes('1.5x') && r.rootPx !== 24) {
      fail(r.case, `the 1.5x case measured at a ${r.rootPx}px root — the text scale was not applied`)
    }
    const expected = PAYLOADS[r.payload].names
    if (r.optionCount !== expected.length) {
      fail(r.case, `expected ${expected.length} configured option(s), the control offers ${r.optionCount}`)
      continue
    }
    // The placeholder and the Add-remote affordance are not remotes; losing either
    // is a real regression, so they are asserted rather than filtered away.
    if (r.nonRemoteOptionValues.length !== 2) {
      fail(r.case, `expected the placeholder and Add-remote options alongside the remotes, saw ${JSON.stringify(r.nonRemoteOptionValues)}`)
    }
    if (r.distinctNames !== expected.length) {
      fail(r.case, `two instances rendered as identical options: ${JSON.stringify(r.options.map((o) => o.text))}`)
    }
    const wanted = r.payload === 'dual' ? 1 : 0
    if (r.devNameCount !== wanted) {
      fail(r.case, `expected ${wanted} option(s) carrying '${DEV_SUFFIX}', found ${r.devNameCount}`)
    }
    if (r.scrollW > r.innerW + 1) {
      fail(r.case, `the page became sideways-scrollable to show the names (${r.scrollW} > ${r.innerW})`)
    }
  }

  console.log(JSON.stringify({ results, shots }, null, 2))
  if (failures.length) {
    console.error(`\nFAIL (${failures.length}):`)
    for (const f of failures) console.error(`  ${f}`)
    process.exitCode = 1
    return
  }
  console.log(`\nPASS: ${results.length} cases, ${shots.length} capture(s) in ${SHOTS}`)
}

await main()