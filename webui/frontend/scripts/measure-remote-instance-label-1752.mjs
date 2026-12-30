#!/usr/bin/env node
/**
 * #1752 — two remotes of one kind, and the operator's own name for each, in a
 * real engine against the BUILT stylesheet.
 *
 * What was already proven, and what was not
 * -----------------------------------------
 * `RemotesCatalogPane.instanceLabel1752.test.tsx` reads the configured rows out of
 * the DOM and compares them with the dropdown's own option text. That is the right
 * assertion for the defect that was fixed — the row asked `remoteKindLabel` and the
 * dropdown asked `remoteOptionLabel`, so two instances of one kind rendered as two
 * identical rows in the same pane — and it answers it completely. What it cannot
 * answer is anything about **paint**, and this issue is a claim about what an
 * operator *sees*:
 *
 *   - `textContent` is the same string whether the row is on screen, clipped to
 *     nothing, painted under another element, or scrolled out of the pane. The
 *     success criterion is "shows that suffix where the remote name is shown", and
 *     a suffix the engine ellipsises away or covers is not shown.
 *   - The name row sits in a flex row beside a Remove control, inside a
 *     `min-w-0` column, with a `truncate`d URL line under it. Whether the
 *     operator's own `(dev)` name survives that at 390px in dark mode at 1.5x text
 *     is a layout question, and at 1.0x on a desktop it would never be asked.
 *   - The criterion also asks for "a hero / dark-mode screenshot with both labels
 *     visible when dual remotes are configured". Nothing in the tree produces one:
 *     the component suite has no engine, and the PR that fixed the row recorded
 *     this half as unreachable because it wanted a dual-remote deployment. It is
 *     not. The same probe-page technique the other gates use reaches it, and this
 *     file both captures the images and asserts the pixels' source claims.
 *
 * The fixture's boundary, stated
 * ------------------------------
 * The FAKE part is the transport and nothing else. The probe imports the REAL
 * `RemotesCatalogPane` and the REAL `RemoteSelect`, mounts them under the product's
 * own settings host classes, and answers `window.fetch` with the payload shape
 * `RemoteSpec.public_dict()` emits. It writes those `label` values out literally
 * rather than generating them, so the assertion is about the spelling an operator
 * reads — and so this gate says nothing about how the server derives them. That
 * derivation is `remotes.py`'s `public_dict`, whose contract is a python test's
 * subject, not this one's.
 *
 * What must be true, measured
 * ---------------------------
 *  1. Under a DUAL-remote payload the pane paints exactly two rows, both inside
 *     the viewport, both hit-testable, and their names are **different**. Two
 *     identical names in one pane, in one response, is the issue's defect.
 *  2. The operator's `(dev)` name is not clipped by its own box, and its rendered
 *     text still contains the suffix — read through `innerText`, which omits
 *     anything not rendered, rather than `textContent`, which does not care.
 *  3. Under a SINGLE-remote payload the pane paints one row whose name carries no
 *     `(dev)` at all and is the kind's own label: this issue's "do not break
 *     single-remote installs" constraint, measured rather than assumed from a
 *     fallback expression.
 *  4. Both themes, both text scales, and two widths — 1280 is where the pane is
 *     roomy and the claim is easy, 390 is where a name is squeezed.
 *
 *   node scripts/measure-remote-instance-label-1752.mjs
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
const TMP = join(FRONTEND, '.remote-label-probe')
const OUT = join(TMP, 'build')
/**
 * The captures live OUTSIDE the probe scratch, and that is load-bearing: the probe
 * directory is removed on the way out, so images written inside it would be deleted
 * by the same run that asserted they existed — which is exactly the shape of a gate
 * that reports evidence it has already thrown away. This sibling directory is
 * gitignored alongside the probe, so a capture is evidence rather than product.
 */
const SHOTS = join(FRONTEND, '.remote-label-shots')

/**
 * The suffixes this issue is about. `(dev)` is the operator's own display name,
 * set in configuration and carried to every surface by `RemoteSpec.public_dict()`'s
 * `label`; the harness supplies it the way the server would and asserts that the
 * pane paints what it was given. It never invents the suffix.
 */
const DEV_SUFFIX = '(dev)'

/** The two payloads, in the shape `public_dict()` emits for a dual and a single install. */
const PAYLOADS = {
  dual: {
    names: ['Open WebUI', `Open WebUI ${DEV_SUFFIX}`],
    configured: [
      {
        id: 'openwebui',
        kind: 'openwebui',
        label: 'Open WebUI',
        base_url: 'http://ops.invalid',
        source: 'config',
      },
      {
        id: 'openwebui-dev',
        kind: 'openwebui',
        label: `Open WebUI ${DEV_SUFFIX}`,
        base_url: 'http://integration.invalid',
        source: 'config',
      },
    ],
  },
  single: {
    names: ['Open WebUI'],
    configured: [
      {
        id: 'openwebui',
        kind: 'openwebui',
        label: 'Open WebUI',
        base_url: 'http://ops.invalid',
        source: 'config',
      },
    ],
  },
}

/**
 * Two widths and both themes at both text scales. 1280 is where the name has room
 * and the claim is easy; 390 is the phone, where the name shares a flex row with a
 * Remove control above a `truncate`d URL and a suffix is what gets squeezed out
 * first. 1.5x is a 24px root, not a `font_scale` setting — that setting provably
 * does not reach web text, and a harness that swept 16px four times would report
 * PASS having measured nothing.
 */
const CASES = []
for (const [label, viewport] of [
  ['desktop', { width: 1280, height: 900 }],
  ['phone', { width: 390, height: 844 }],
]) {
  for (const theme of ['light', 'dark']) {
    for (const rootPx of [16, 24]) {
      for (const payload of ['dual', 'single']) {
        CASES.push({
          label: `${label} ${theme} ${rootPx === 16 ? '1.0x' : '1.5x'} ${payload}`,
          theme,
          rootPx,
          payload,
          viewport,
        })
      }
    }
  }
}

const PROBE_JS = `import { createRoot } from 'react-dom/client'
import { createElement as h } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../src/index.css'
import { RemotesCatalogPane } from '../src/components/settings/panes/RemotesCatalogPane'
import { ToastProvider } from '../src/components/DaisyUI'

const params = new URLSearchParams(window.location.search)
const payloadName = params.get('payload') === 'single' ? 'single' : 'dual'

/**
 * The payloads the server would emit. \`label\` is written out literally, exactly as
 * the component suite writes it, so the assertion is about the spelling an operator
 * reads and this harness makes no claim about how the server derives it.
 */
const PAYLOADS = ${JSON.stringify(PAYLOADS, null, 2)}

const KINDS = [
  { id: 'openwebui', label: 'Open WebUI' },
  { id: 'hermes', label: 'Hermes' },
  { id: 'omb', label: 'OpenMousBot' },
]

const configured = PAYLOADS[payloadName].configured
const catalog = { object: 'list', kinds: KINDS, configured, data: configured }

/**
 * The transport, and only the transport. Every catalog read is answered from the
 * payload above; the components, the query client, the label resolvers and the
 * rate-limit fields are the real modules.
 */
globalThis.fetch = async (input) => {
  const url = String(input && input.url ? input.url : input)
  const json = (body) => ({ ok: true, status: 200, json: async () => body })
  // Rate limits first, in the same order the component suite stubs them: a
  // provider-scoped rate-limit path is the one that must not be mistaken for a
  // catalog read.
  if (url.includes('/v1/rate-limits')) return json({ data: [] })
  if (url.includes('/v1/remotes/')) return json(catalog)
  if (url.includes('/v1/remotes')) return json(catalog)
  return json({ object: 'list', data: [] })
}

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

function App() {
  return h(
    // The product's own settings host classes, so the pane is laid out by the
    // shipped cascade rather than by a fixture div that happens to be convenient.
    'div',
    { className: 'os-app-viewport min-h-screen bg-base-100 p-6 text-base-content' },
    h(
      'section',
      { className: 'os-settings-sheet mx-auto w-full max-w-3xl' },
      h(QueryClientProvider, { client }, h(ToastProvider, null, h(RemotesCatalogPane))),
    ),
  )
}

createRoot(document.getElementById('root')).render(h(App))
`

const PROBE_HTML = `<!doctype html>
<html lang="en" data-theme="light">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>remote instance label probe</title>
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
 * Read the pane out of the live page. Runs INSIDE the page: only a real engine
 * resolves the cascade, lays the row out and answers what is painted at a point.
 */
const MEASURE = ({ devSuffix }) => {
  const rectOf = (el) => {
    const box = el.getBoundingClientRect()
    return {
      x: +box.x.toFixed(2),
      y: +box.y.toFixed(2),
      w: +box.width.toFixed(2),
      h: +box.height.toFixed(2),
    }
  }
  const list = document.querySelector('ul[aria-label="Configured remotes"]')
  const rows = list ? Array.from(list.querySelectorAll('li')) : []

  const names = rows.map((row) => {
    const el = row.querySelector('p.font-medium')
    if (!el) {
      return { missing: true }
    }
    const style = getComputedStyle(el)
    const box = rectOf(el)
    const cx = box.x + box.w / 2
    const cy = box.y + box.h / 2
    const hit = document.elementFromPoint(cx, cy)
    // Who owns the point, and WHY that node is on top. A later sibling cannot
    // overlap an earlier sibling's box in normal flow, so the ancestor chain is what
    // separates "a later element happens to sit here" from "a positioned overlay is
    // painted over the whole pane" — the difference between a cosmetic reading and a
    // control an operator cannot click.
    const chain = []
    for (let node = hit; node && chain.length < 8; node = node.parentElement) {
      const style = getComputedStyle(node)
      chain.push({
        tag: node.tagName.toLowerCase(),
        cls: (node.className || '').toString().slice(0, 60),
        position: style.position,
        zIndex: style.zIndex,
      })
    }
    return {
      // `innerText`, not `textContent`: it is the RENDERED text, so a row that is
      // display:none, visibility:hidden or clipped away does not answer with its
      // own string. That difference is the whole reason this harness exists.
      rendered: (el.innerText || '').replace(/\s+/g, ' ').trim(),
      textContent: (el.textContent || '').trim(),
      fontPx: Number.parseFloat(style.fontSize),
      color: style.color,
      visible: style.visibility !== 'hidden' && Number.parseFloat(style.opacity || '1') > 0.05,
      // A name squeezed by its own flex column to an ellipsis is a name the
      // operator cannot read the suffix off.
      clipped: el.scrollWidth > el.clientWidth + 1,
      textOverflow: style.textOverflow,
      whiteSpace: style.whiteSpace,
      box,
      inViewport:
        box.w > 0 &&
        box.h > 0 &&
        box.x >= -0.5 &&
        box.y >= -0.5 &&
        box.x + box.w <= window.innerWidth + 0.5 &&
        box.y + box.h <= window.innerHeight + 0.5,
      // Who owns the middle of the name. Anything outside the row means the row is
      // painted under something else and the name is not readable at that point.
      hitInsideRow: hit ? row.contains(hit) || hit.contains(row) : false,
      hitTag: hit ? `${hit.tagName.toLowerCase()}.${(hit.className || '').toString().split(' ')[0]}` : null,
      hitChain: chain,
    }
  })

  // The pane's own dropdown, from the same payload and the same page. This is a DOM
  // read and is labelled as one: a native <select>'s popup is painted by the OS, so
  // nothing here claims the closed dropdown's pixels.
  const options = Array.from(document.querySelectorAll('select option')).map((o) => ({
    text: (o.textContent || '').trim(),
    value: o.value,
  }))

  const devNames = names.filter((n) => typeof n.rendered === 'string' && n.rendered.includes(devSuffix))

  return {
    theme: document.documentElement.getAttribute('data-theme'),
    rootPx: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
    innerW: window.innerWidth,
    innerH: window.innerHeight,
    mounted: Boolean(list),
    rowCount: rows.length,
    names,
    options,
    devNameCount: devNames.length,
    // The document must not have become sideways-scrollable to show the names.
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
  const served = join(OUT, '.remote-label-probe')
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
      await page.goto(
        `http://127.0.0.1:${port}/.remote-label-probe/index.html?payload=${c.payload}`,
        { waitUntil: 'networkidle' },
      )
      try {
        await page.waitForSelector('ul[aria-label="Configured remotes"]', { timeout: 30000 })
      } catch (cause) {
        // A probe that mounts nothing measures nothing, and a harness that files
        // that as a layout failure is claiming a finding it has no evidence for.
        const dumped = await page.evaluate(() => document.body.innerHTML.slice(0, 1500))
        throw new Error(
          `the probe never rendered the configured list: ${cause.message}\n` +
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
      await page.waitForTimeout(250)
      const measured = await page.evaluate(MEASURE, { devSuffix: DEV_SUFFIX })
      results.push({ case: c.label, payload: c.payload, ...measured, pageErrors: errors })

      // The hero/dark-mode half of the criterion: a capture with BOTH labels in it.
      // It is an artifact of the same run that asserts the claims the pixels are
      // supposed to support, so the two cannot drift apart.
      if (c.payload === 'dual' && c.theme === 'dark' && c.rootPx === 16) {
        const list = page.locator('ul[aria-label="Configured remotes"]')
        const file = join(SHOTS, `${c.label.replace(/[^a-z0-9]+/gi, '-')}.png`)
        await list.screenshot({ path: file })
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
  console.log(JSON.stringify({ results, shots }, null, 2))

  for (const r of results) {
    if (r.pageErrors.length) fail(r.case, `page threw: ${r.pageErrors.join(' | ')}`)
    if (!r.mounted) {
      fail(r.case, 'the configured list did not mount — this case measured nothing')
      continue
    }
    // The text scale has to have been applied, or the 1.5x half measured 16px and
    // reported PASS.
    if (r.case.includes('1.5x') && r.rootPx !== 24) {
      fail(r.case, `the 1.5x case measured at a ${r.rootPx}px root — the text scale was not applied`)
    }
    const expected = PAYLOADS[r.payload].names
    if (r.rowCount !== expected.length) {
      fail(r.case, `expected ${expected.length} configured row(s), painted ${r.rowCount}`)
      continue
    }
    if (r.names.some((n) => n.missing)) {
      fail(r.case, 'a configured row painted no name element')
      continue
    }
    // 1. THE SPELLING an operator reads, read through the renderer.
    const rendered = r.names.map((n) => n.rendered)
    if (JSON.stringify(rendered) !== JSON.stringify(expected)) {
      fail(r.case, `painted names ${JSON.stringify(rendered)}, expected ${JSON.stringify(expected)}`)
    }
    // 2. THE POINT of the issue: two instances of one kind must be tellable apart in
    //    the same pane. A duplicate here is the defect, whatever the strings are.
    if (new Set(rendered).size !== rendered.length) {
      fail(r.case, `the pane painted two identical names ${JSON.stringify(rendered)}`)
    }
    // 3. PAINT, not presence. Each name visible, inside the viewport, unclipped by
    //    its own box, and reachable by the engine at its own centre.
    for (const [i, n] of r.names.entries()) {
      const which = `"${n.rendered}"`
      if (!n.visible) fail(r.case, `name ${which} is painted with visibility/opacity hiding it`)
      if (!n.inViewport) fail(r.case, `name ${which} is laid out outside the viewport: ${JSON.stringify(n.box)}`)
      if (n.clipped) {
        fail(r.case, `name ${which} is clipped by its own box (text-overflow: ${n.textOverflow})`)
      }
      if (!n.hitInsideRow) {
        fail(
          r.case,
          `name ${which} is painted under ${n.hitTag} at its own centre — cover chain ` +
            `${JSON.stringify(n.hitChain)}`,
        )
      }
      if (n.fontPx < 12) fail(r.case, `name ${which} renders at ${n.fontPx}px, below the 12px floor`)
      // The suffix, as rendered. `textContent` is reported beside it so a
      // divergence between the two is visible rather than inferred.
      if (r.payload === 'dual' && i === 1 && !n.rendered.includes(DEV_SUFFIX)) {
        fail(
          r.case,
          `the ${DEV_SUFFIX} row's rendered text is "${n.rendered}" — the suffix is not painted ` +
            `(textContent was "${n.textContent}")`,
        )
      }
    }
    // 4. THE SINGLE-INSTALL CONSTRAINT. No invented suffix, and the kind's own
    //    label, which is what a one-remote pane has always shown.
    if (r.payload === 'single') {
      if (rendered.some((name) => name.includes(DEV_SUFFIX))) {
        fail(r.case, `a single-remote pane painted a ${DEV_SUFFIX} suffix it was never given`)
      }
      if (rendered[0] !== 'Open WebUI') {
        fail(r.case, `a single-remote pane painted "${rendered[0]}", expected the kind's own label`)
      }
    }
    // 5. THE DROPDOWN IN THE SAME PANE. A DOM read, stated as one: the popup of a
    //    native <select> is painted by the OS and is not measured here.
    const dropdownNames = r.options.map((o) => o.text).filter((t) => t.startsWith('Open WebUI'))
    if (JSON.stringify(dropdownNames) !== JSON.stringify(expected)) {
      fail(r.case, `the dropdown options ${JSON.stringify(dropdownNames)} disagree with the rows`)
    }
  }

  // 6. THE CAPTURE. Criterion 4 asks for a dark-mode image with both labels in it;
  //    a run that reported PASS without producing one would have answered a
  //    different question.
  const darkShots = shots.filter((s) => s.case.includes('dark'))
  if (darkShots.length !== 2) {
    failures.push(
      `[capture] expected a dark-mode capture at both widths, wrote ${darkShots.length}: ` +
        `${JSON.stringify(shots.map((s) => s.case))}`,
    )
  }
  for (const shot of shots) {
    if (!shot.bytes || shot.bytes < 1000) {
      failures.push(`[capture] ${shot.file} is ${shot.bytes} bytes — an empty capture is not evidence`)
    }
  }
  console.log(JSON.stringify({ captures: shots }, null, 2))

  if (failures.length) {
    console.error('\nFAIL')
    for (const line of failures) console.error(`  - ${line}`)
    process.exitCode = 1
    return
  }
  console.log(
    `\nPASS: with two remotes of one kind configured, Settings → Remotes paints two distinct names — ` +
      `${JSON.stringify(PAYLOADS.dual.names)} — in both themes at 1.0x and 1.5x text, at 1280 and 390, each ` +
      `visible, inside the viewport, unclipped, hit-testable at its own centre and reading at or above the 12px ` +
      `floor; the ${DEV_SUFFIX} suffix survives in the RENDERED text and agrees with the dropdown's own option ` +
      `text; a single-remote pane paints exactly one name, the kind's label, with no ${DEV_SUFFIX} anywhere; and ` +
      `${shots.length} dark-mode capture(s) were written with both labels in them.`,
  )
}

try {
  await main()
} finally {
  rmSync(TMP, { recursive: true, force: true })
}