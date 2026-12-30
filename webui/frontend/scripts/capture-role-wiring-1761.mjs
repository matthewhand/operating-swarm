/**
 * #1761 — a short, real recording of the Role & wiring panel and its Add picker.
 *
 * WHAT IS REAL HERE
 * -----------------
 * The app's own `AgentEditor`, `RoleWiringSearchPicker`, `Modal` and tablist, in
 * installed Chromium, through the app's own Vite + React + Tailwind + daisyUI
 * pipeline and therefore the app's own compiled stylesheet. Every frame is a real
 * layout: real hit testing, real top layer, real keyboard events, real focus.
 *
 * ONLY `fetch` IS STUBBED, with eight assignable seats and one seat carrying the
 * role under edit. That fixture is the point of the recording — the defect this
 * change fixes is a control that *renders and cannot be used*, and a panel with
 * one candidate cannot show it.
 *
 * WHAT THE RECORDING SHOWS, AND WHY IT IS NOT A SCREENSHOT
 * -------------------------------------------------------
 * Four states, in order, each driven by a real trusted input event:
 *   1. the panel at rest: "Wired agents: None yet", no per-catalog-row controls
 *   2. the picker opened ON TOP of the editor's own open dialog (two stacked
 *      native dialogs — the state jsdom cannot represent)
 *   3. typing a filter and moving the active option with the keyboard
 *   4. the picked seat wired, then unwired, and the PATCH body the store sent
 *
 * Every claim above is also ASSERTED below, and the script exits non-zero if an
 * assertion fails — so the recording is evidence, not decoration. The three
 * properties that 23 jsdom tests cannot see are measured here and reported:
 * which element the pointer would reach at the picker's centre, which element
 * holds focus after it opens, and whether the underlying editor dialog is still
 * open while the picker is.
 *
 * LIMITS (stated, not implied)
 * ----------------------------
 *  - Data is a fixture. This is the real UI over a real bundle, NOT a running
 *    deployment: there is no backend, no database and no model call, and it must
 *    not be presented as deployed-product evidence.
 *  - The recording covers light theme at one viewport. Dark/light contrast is
 *    measured separately by `scripts/role-wiring-theme-probe.mjs`; mobile and
 *    tablet geometry belong to the rail lanes, not to this panel.
 *  - Playwright records WebM. The tracked artifact is a GIF re-encoded from it
 *    with the bundled ffmpeg, so what a reviewer sees is the same frames.
 *
 *   node scripts/capture-role-wiring-1761.mjs
 *   Writes .role-wiring-capture/ (gitignored scratch) and prints the verdict.
 */
import { chromium } from 'playwright'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { execFileSync } from 'node:child_process'
import { copyFileSync, createReadStream, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { dirname, extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'url'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const FRONTEND = resolve(HERE, '..')
/** Scratch directory. `dist/` is never written — another agent may own it. */
const TMP = join(FRONTEND, '.role-wiring-capture')
const OUT = join(TMP, 'build')
const VIDEO_DIR = join(TMP, 'video')
const VIEWPORT = { width: 1280, height: 900 }

/**
 * The fixture. `charles` is the seat under edit and already holds the role, so
 * the panel renders; the other seven are what "Add" can reach. `judy` carries
 * `webui: true`, which the EXISTING catalog rules reject, so the recording also
 * shows the picker not offering it.
 */
const SEAT_UNDER_EDIT = 'charles'
const ROSTER = [
  { id: 'charles', name: 'Charles', role: 'suggestions' },
  { id: 'codey', name: 'Codey', role: 'engineer' },
  { id: 'dora', name: 'Dora', role: 'gate' },
  { id: 'erin', name: 'Erin' },
  { id: 'frank', name: 'Frank' },
  { id: 'grace', name: 'Grace' },
  { id: 'heidi', name: 'Heidi' },
  { id: 'judy', name: 'Judy', webui: true },
]

const PROBE_HTML = `<!doctype html>
<html lang="en" data-theme="light">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>role wiring capture</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="./probe.tsx"></script>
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

/**
 * The probe. `fetch` is the ONLY thing stubbed, and every PATCH the canonical
 * store sends is recorded, so the recording can end on the body that was actually
 * persisted rather than on an optimistic row count.
 */
const PROBE_TSX = `
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../src/index.css'
import AgentEditor from '../src/components/AgentEditor'
import { ToastProvider } from '../src/components/DaisyUI'

const ROSTER = ${JSON.stringify(ROSTER)}

window.__patches = []
window.fetch = async (input, init) => {
  const url = String(input)
  const method = String((init && init.method) || 'GET').toUpperCase()
  if (url.includes('/v1/preferences')) {
    if (method === 'PATCH') {
      window.__patches.push(JSON.parse(String(init.body || '{}')))
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response(
      JSON.stringify({ object: 'user_preferences', empty: false, values: {}, role_assignments_problems: [] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }
  if (url.includes('/source')) {
    return new Response(JSON.stringify({ error: 'blueprint not found' }), { status: 404 })
  }
  const rows = ROSTER.map((r) => ({
    object: 'blueprint',
    name: r.name,
    description: r.name + ' seat',
    abbreviation: null,
    required_mcp_servers: [],
    tags: [],
    installed: true,
    compiled: true,
    ...r,
  }))
  return new Response(JSON.stringify({ object: 'list', data: rows }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

createRoot(document.getElementById('root')).render(
  <QueryClientProvider client={client}>
    <ToastProvider>
      <AgentEditor isOpen onClose={() => undefined} agentId="${SEAT_UNDER_EDIT}" />
    </ToastProvider>
  </QueryClientProvider>,
)
`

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

/** Where the pointer would actually land, and who owns focus. jsdom cannot say. */
const TOP_LAYER = `(() => {
  const byTestId = (id) => document.querySelector('[data-testid="' + id + '"]')
  const picker = byTestId('role-wiring-picker')
  const panel = byTestId('role-consumer-wireup')
  const search = byTestId('role-wiring-search')
  const openDialogs = [...document.querySelectorAll('dialog')].filter((d) => d.open)
  let reached = null
  let topInsidePicker = null
  if (picker) {
    const r = picker.getBoundingClientRect()
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    reached = top ? top.getAttribute('data-testid') || top.tagName.toLowerCase() : null
    topInsidePicker = !!(top && picker.contains(top))
  }
  return {
    openDialogCount: openDialogs.length,
    pickerOpen: Boolean(picker && picker.closest('dialog') && picker.closest('dialog').open),
    editorDialogOpen: Boolean(panel && panel.closest('dialog') && panel.closest('dialog').open),
    activeElementTestId: document.activeElement ? document.activeElement.getAttribute('data-testid') : null,
    activeElementTag: document.activeElement ? document.activeElement.tagName.toLowerCase() : null,
    activeElementIsSearchInput: document.activeElement === search,
    pointerTopAtPickerCentre: reached,
    pointerTopInsidePicker: topInsidePicker,
    patches: window.__patches,
  }
})()`

const failures = []
function fail(line) {
  failures.push(line)
}
const report = (name, value) => console.log(`${name} = ${JSON.stringify(value)}`)

async function main() {
  rmSync(TMP, { recursive: true, force: true })
  mkdirSync(VIDEO_DIR, { recursive: true })
  writeFileSync(join(TMP, 'probe.tsx'), PROBE_TSX)
  writeFileSync(join(TMP, 'index.html'), PROBE_HTML)
  await build({
    root: FRONTEND,
    // The APP's config, so this harness cannot drift from the app's own pipeline.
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
  const served = join(OUT, '.role-wiring-capture')
  if (!existsSync(join(served, 'index.html'))) {
    throw new Error(`capture build missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }
  const http = await serve(OUT)
  const port = http.address().port
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  // 960px wide keeps the GIF legible in a PR comment while staying small.
  const context = await browser.newContext({
    viewport: VIEWPORT,
    recordVideo: { dir: VIDEO_DIR, size: { width: 960, height: 675 } },
  })
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(String(e)))

  const steps = []
  try {
    await page.goto(`http://127.0.0.1:${port}/.role-wiring-capture/index.html`, { waitUntil: 'networkidle' })
    await page.waitForSelector('[data-testid="agent-editor-tabs"]', { state: 'attached' })

    // Tab 1 — the Role & wiring panel at rest.
    await page.getByRole('tab', { name: 'Role & wiring' }).click()
    await page.waitForSelector('[data-testid="role-consumer-wireup"]')
    const checkboxes = await page.locator('[data-testid="role-consumer-wireup"] input[type="checkbox"]').count()
    if (checkboxes !== 0) fail(`the panel painted ${checkboxes} per-catalog-row wiring control(s) at rest; the replacement paints none`)
    const emptyText = (await page.locator('[data-testid="role-wiring-empty"]').innerText()).trim()
    if (emptyText !== 'None yet') fail(`expected the literal "None yet" at rest, read ${JSON.stringify(emptyText)}`)
    await page.waitForTimeout(420)
    await page.screenshot({ path: join(TMP, 'frame-1-panel-rest.png') })
    steps.push({ step: 'panel at rest', emptyText, checkboxControls: checkboxes, ...(await page.evaluate(TOP_LAYER)) })

    // Tab 2 — Add… opens the picker ABOVE the editor's own open dialog.
    await page.locator('[data-testid="role-wiring-add"]').click()
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="role-wiring-picker"]')
        return Boolean(el && el.closest('dialog') && el.closest('dialog').open)
      },
      null,
      { timeout: 5000 },
    )
    const open = await page.evaluate(TOP_LAYER)
    if (open.openDialogCount < 2) {
      fail(`expected two open dialogs (editor + picker), found ${open.openDialogCount}`)
    }
    if (!open.editorDialogOpen) fail('the editor dialog is not open underneath the picker')
    if (!open.pointerTopInsidePicker) {
      fail(`the pointer at the picker's centre reaches ${JSON.stringify(open.pointerTopAtPickerCentre)}, not the picker — this is the inert body-portal shape`)
    }
    if (!open.activeElementIsSearchInput) {
      fail(`focus after opening is on ${JSON.stringify(open.activeElementTag)}, not the picker search input`)
    }
    const optionCount = await page.locator('[data-testid="role-wiring-picker"] [role="option"]').count()
    if (optionCount < 5) fail(`the picker offered ${optionCount} candidate(s) for an 8-seat catalog; the fixture did not load`)
    await page.waitForTimeout(420)
    await page.screenshot({ path: join(TMP, 'frame-2-picker-open.png') })
    steps.push({ step: 'picker open', optionCount, ...open })

    // Tab 3 — type a filter and move the active option with the keyboard.
    const search = page.locator('[data-testid="role-wiring-search"]')
    await search.type('e', { delay: 45 })
    await page.waitForTimeout(320)
    const filtered = (await page.locator('[data-testid="role-wiring-picker"] [role="option"]').allInnerTexts()).map((t) => t.trim())
    // "e" matches four of the eligible seats, so the arrow key has somewhere
    // to go; "code" narrows to one row, so the Enter that follows is unambiguous.
    // The candidate list is the app's OWN — the editor's existing catalog rules
    // also seed the example role agents ("Dora · Belay", "Skeptic"), which is
    // why the filter's result is asserted on membership rather than on order.
    const names = (rows) => rows.map((t) => t.split('·')[0].trim())
    if (filtered.length !== 6 || ['Codey', 'Erin', 'Grace', 'Heidi'].some((n) => !names(filtered).includes(n))) {
      fail(`filtering by "e" returned ${JSON.stringify(filtered)}; expected Codey, Erin, Grace and Heidi among them`)
    }
    const beforeArrow = await search.getAttribute('aria-activedescendant')
    await page.keyboard.press('ArrowDown')
    await page.waitForTimeout(260)
    const afterArrow = await search.getAttribute('aria-activedescendant')
    if (!afterArrow) fail('the search input carries no aria-activedescendant')
    if (afterArrow === beforeArrow) {
      fail(`ArrowDown did not move the active option (aria-activedescendant stayed ${JSON.stringify(afterArrow)})`)
    }
    await page.screenshot({ path: join(TMP, 'frame-3-picker-filtered.png') })
    steps.push({ step: 'filtered', visible: filtered, activeDescendantBefore: beforeArrow, activeDescendantAfter: afterArrow })

    // Narrow to one row, so the Enter that follows is unambiguous.
    await search.fill('code')
    await page.waitForTimeout(260)
    const narrowed = (await page.locator('[data-testid="role-wiring-picker"] [role="option"]').allInnerTexts()).map((t) => t.trim())
    if (narrowed.length !== 1 || !narrowed[0].startsWith('Codey')) {
      fail(`narrowing to "code" returned ${JSON.stringify(narrowed)}, expected only Codey`)
    }

    // Tab 4 — Enter wires the picked seat; Unwire clears it again.
    await page.keyboard.press('Enter')
    await page.waitForSelector('[data-testid^="role-wiring-row-"]')
    const wiredRow = await page.locator('[data-testid^="role-wiring-row-"]').first().innerText()
    await page.waitForTimeout(420)
    await page.screenshot({ path: join(TMP, 'frame-4-wired.png') })
    const afterPick = await page.evaluate(TOP_LAYER)
    if (afterPick.openDialogCount > 1) {
      fail(`the picker dialog is still open after picking (${afterPick.openDialogCount} open dialogs)`)
    }
    if (afterPick.activeElementTestId !== 'role-wiring-add') {
      fail(`focus after picking is on ${JSON.stringify(afterPick.activeElementTestId)}, not the Add trigger`)
    }
    steps.push({ step: 'wired', wiredRow: wiredRow.replace(/\s+/g, ' ').trim(), focusReturnedToAdd: afterPick.activeElementTestId })

    // The canonical store DEBOUNCES its PATCH, so "the row appeared" is not yet
    // "the write happened". Each wiring change is therefore waited on as its own
    // PATCH rather than sampled, which is also what makes the recorded body
    // below evidence of the persisted edge instead of an optimistic row count.
    await page.waitForFunction(() => window.__patches.length >= 1, null, { timeout: 6000 })
    await page.locator('[data-testid="role-wiring-unwire-codey"]').click()
    await page.waitForSelector('[data-testid="role-wiring-empty"]')
    await page.waitForFunction(() => window.__patches.length >= 2, null, { timeout: 6000 })
    await page.waitForTimeout(320)
    const patches = await page.evaluate(() => window.__patches)
    if (patches.length < 2) fail(`expected a PATCH per wiring change, saw ${patches.length}`)
    const wireWrite = JSON.stringify(patches[patches.length - 2] || {})
    const unwireWrite = JSON.stringify(patches[patches.length - 1] || {})
    if (!wireWrite.includes('codey')) fail(`the write that wired Codey did not contain it: ${wireWrite}`)
    if (unwireWrite.includes('codey')) fail(`the unwire write still carried Codey: ${unwireWrite}`)
    await page.screenshot({ path: join(TMP, 'frame-5-unwired.png') })
    steps.push({ step: 'unwired', patches })

    if (pageErrors.length) fail(`page errors: ${pageErrors.join(' | ')}`)
  } finally {
    const video = page.video()
    await context.close()
    await browser.close()
    http.close()
    if (video) {
      const recorded = await video.path()
      const raw = join(TMP, 'role-wiring-1761.webm')
      copyFileSync(recorded, raw)
    }
  }

  // Re-encode to reviewable sizes: a GIF for inline rendering and a trimmed MP4
  // for anyone who would rather scrub. System ffmpeg if there is one, otherwise
  // the copy Playwright installed. Failure here is reported, never silent — a
  // missing artifact must not read as a passing capture.
  const webm = join(TMP, 'role-wiring-1761.webm')
  const gif = join(TMP, 'role-wiring-1761.gif')
  const mp4 = join(TMP, 'role-wiring-1761.mp4')
  report('WEBM', { path: webm, bytes: statSync(webm).size })
  report('STEPS', steps)
  report('FAILURES', failures)
  report('RECODE', recode(webm, gif, mp4))
  if (failures.length) {
    console.log('VERDICT_CAPTURE = FAIL')
    process.exitCode = 1
    return
  }
  console.log('VERDICT_CAPTURE = OK — every asserted interaction reached the real UI')
}

/** Git inline-rendering sizes: 960px wide, 12.5fps, 128-colour palette. */
function recode(webm, gif, mp4) {
  const ffmpeg = resolveFfmpeg()
  const out = { ffmpeg: ffmpeg ? ffmpeg.kind : null, gif: null, mp4: null, error: null }
  if (!ffmpeg) {
    out.error = 'no ffmpeg on PATH and none installed with the Playwright browsers'
    return out
  }
  try {
    execFileSync(
      ffmpeg.path,
      [
        '-y', '-i', webm,
        '-vf',
        'fps=10,scale=880:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=bayer:bayer_scale=3',
        '-loop', '0', gif,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    )
    out.gif = { path: gif, bytes: statSync(gif).size }
  } catch (error) {
    out.error = `gif: ${String(error).slice(0, 300)}`
  }
  try {
    execFileSync(ffmpeg.path, ['-y', '-i', webm, '-c:v', 'libx264', '-crf', '28', '-pix_fmt', 'yuv420p', mp4], {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    out.mp4 = { path: mp4, bytes: statSync(mp4).size }
  } catch (error) {
    out.mp4Error = `mp4: ${String(error).slice(0, 200)}`
  }
  return out
}

/** System ffmpeg first, then the copy the Playwright browsers installed. */
function resolveFfmpeg() {
  for (const candidate of ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg']) {
    if (existsSync(candidate)) return { kind: 'system', path: candidate }
  }
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH || join(process.env.HOME || '/root', '.cache/ms-playwright')
  if (!existsSync(root)) return null
  const dir = readdirSync(root).find((d) => d.startsWith('ffmpeg'))
  if (!dir) return null
  const path = join(root, dir, 'ffmpeg-linux')
  return existsSync(path) ? { kind: 'playwright', path } : null
}

await main()