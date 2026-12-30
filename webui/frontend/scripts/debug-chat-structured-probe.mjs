#!/usr/bin/env node
/**
 * Read-only triage for the #2174 probe. NOT a gate: it asserts nothing.
 *
 * `measure-chat-structured-bubbles-2174.mjs` throws when the probe never renders
 * its question card. That is the right behaviour for a gate — a harness that
 * measured nothing must not report PASS — and it hides the reason. This builds the
 * SAME probe, loads it once, and prints the decoded page errors, the component
 * stack, and what actually rendered.
 *
 * The probe comes from `emitChatStructuredProbe.mjs`, which slices the gate's own
 * template verbatim and evaluates it, so this cannot diagnose a page the gate never
 * builds. Three defects in this lane's own tooling were found this way rather than
 * behind the shared lock, which is the reason the tool exists.
 *
 *   node scripts/debug-chat-structured-probe.mjs
 */
import { mkdirSync, rmSync, existsSync, readdirSync, writeFileSync } from 'node:fs'
import { createReadStream, statSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { dirname, extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'url'
import { chromium } from 'playwright'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'
import { readProbe } from './emitChatStructuredProbe.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const FRONTEND = resolve(HERE, '..')
const TMP = join(FRONTEND, '.chat-structured-debug')
const OUT = join(TMP, 'build')

const { probeJs, probeHtml } = readProbe()
console.log(
  'PROBE_JS ' + probeJs.length + ' bytes, PROBE_HTML ' + probeHtml.length + ' bytes, no literal interpolations',
)

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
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

rmSync(TMP, { recursive: true, force: true })
mkdirSync(TMP, { recursive: true })
writeFileSync(join(TMP, 'probe.js'), probeJs)
writeFileSync(join(TMP, 'index.html'), probeHtml)
await build({
  root: FRONTEND,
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
const served = join(OUT, '.chat-structured-debug')
if (!existsSync(join(served, 'index.html'))) {
  console.error('probe build missing at ' + served + '; emitted: ' + readdirSync(OUT).join(', '))
  process.exit(2)
}
const http = await serve(OUT)
const port = http.address().port
const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
/* Which case to load, and whether to open a SECOND document over the first.
 *
 * This tool used to be pinned to `scenario=question`, and that is how a bisect
 * came to "the same bytes render in one harness and throw in the other": the two
 * were loading DIFFERENT scenarios. A triage tool that silently holds one case
 * fixed will point a diagnosis at the wrong case, so both are arguments now and
 * the URL it loaded is printed before anything is measured. */
const scenario = process.argv[2] || 'question'
const remount = process.argv[3] || '0'
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
let page = await context.newPage()
const errors = []
page.on('pageerror', (e) => errors.push(String(e.stack || e)))
page.on('console', (m) => {
  if (m.type() === 'error') errors.push('console: ' + m.text())
})
const base = `http://127.0.0.1:${port}/.chat-structured-debug/index.html`
console.log(`LOADING ${base}?scenario=${scenario}&remount=${remount}`)
await page.goto(`${base}?scenario=${scenario}&remount=0`, {
  waitUntil: 'networkidle',
})
await page.waitForTimeout(2500)
if (scenario === 'answered' || scenario === 'remount') {
  const answered = await page.evaluate(() => window.__ANSWER__())
  console.log('ANSWER ' + JSON.stringify(answered))
  await page.waitForTimeout(500)
}
if (remount === '1') {
  await page.close()
  page = await context.newPage()
  page.on('pageerror', (e) => errors.push(String(e.stack || e)))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('console: ' + m.text())
  })
  await page.goto(`${base}?scenario=${scenario}&remount=1`, {
    waitUntil: 'networkidle',
  })
  await page.waitForTimeout(2500)
}
console.log('\n=== PAGE ERRORS ===')
for (const e of errors) console.log(e.slice(0, 3000))
console.log('\n=== RENDERED BODY (first 2500 chars) ===')
console.log(await page.evaluate(() => document.body.innerHTML.slice(0, 2500)))
console.log('\n=== COUNTS ===')
console.log(
  JSON.stringify(
    await page.evaluate(() => ({
      scenario: new URLSearchParams(window.location.search).get('scenario'),
      remount: new URLSearchParams(window.location.search).get('remount'),
      rows: document.querySelectorAll('[data-message-key]').length,
      rowKeys: Array.from(document.querySelectorAll('[data-message-key]')).map((r) =>
        r.getAttribute('data-message-key'),
      ),
      cards: document.querySelectorAll('[data-testid="question-card"]').length,
      toolPopups: document.querySelectorAll('.os-tool-popup').length,
      working: document.querySelectorAll('[data-testid="composer-working-indicator"]').length,
      emptyLabels: Array.from(document.querySelectorAll('span')).filter(
        (el) => (el.textContent || '').trim() === '(empty response)',
      ).length,
      choices: document.querySelectorAll('[role="radio"]').length,
      persistedRows: (window.__PERSISTED__ || []).length,
      harnessPresent: Boolean(window.__HARNESS__),
      messageShapes: window.__HARNESS__
        ? window.__HARNESS__.messages.map((m) => ({
            key: m.key,
            role: m.role,
            text: m.text,
            streaming: m.streaming,
            tools: (m.tools || []).map((t) => `${t.name}:${t.status}`),
            hasQuestion: Boolean(m.question),
            questionId: m.question ? m.question.id : null,
            questionAnswered: m.questionAnswered === true,
            containerId: m.containerId === undefined ? null : m.containerId,
          }))
        : null,
    })),
    null,
    2,
  ),
)
await browser.close()
http.close()
rmSync(TMP, { recursive: true, force: true })
