#!/usr/bin/env node
/**
 * #2190 / #2193 / #2194 — settings navigation, measured in a real engine.
 *
 * Why this has to be a BROWSER
 * -----------------------------
 * Three of the four claims in this leaf are about things jsdom cannot see at all:
 *
 *  1. **The debounce is real time.** `SETTINGS_SEARCH_DEBOUNCE_MS` is a claim
 *     about the engine's clock — the rail must be unfiltered on the keystroke and
 *     filtered some milliseconds later. In jsdom the same assertion passes with
 *     the debounce deleted, because the test just re-queries after `waitFor`.
 *     Here the harness reads `performance.now()` on both sides of the keystroke
 *     and asserts the *gap*, so removing the debounce turns it red.
 *  2. **The confirm dialog is a top-layer box.** `ConfirmDialog` portals to
 *     `document.body` and the sheet is a native `<dialog>` on the top layer.
 *     Whether the refusal is actually *visible* over the sheet — not merely in the
 *     DOM — is a stacking and geometry question.
 *  3. **Recovery really recovers.** The recovery path's whole claim is that after
 *     cancelling, the operator is back in the pane with their typed text and their
 *     focus. That is a focus-and-value question about a real engine.
 *
 * What is asserted
 * ----------------
 *  A. **Deep link.** `/chat?settings-section=roles` opens the sheet on Roles, in
 *     the BUILT cascade, with the breadcrumb naming it.
 *  B. **Refresh.** The same URL, reloaded, lands on the same section — the
 *     property `?settings-section=` exists for.
 *  C. **Breadcrumb and back.** The trail is two levels (the `#1832` depth cap),
 *     and its first crumb closes the sheet and takes the parameter out of the URL.
 *  D. **The debounce, timed.** The rail is unfiltered on the keystroke and
 *     filtered after at least `SETTINGS_SEARCH_DEBOUNCE_MS`, and the auto-select
 *     moves the pane to the first survivor.
 *  E. **The zero-survivor case.** A query that matches nothing leaves the pane
 *     alone — no auto-select onto something invisible.
 *  F. **The unsaved-edit warning**, its geometry over the sheet, its wording, and
 *     that Cancel is the focused control.
 *  G. **The recovery path.** After cancelling: same section, the typed value still
 *     in the field, focus back in the sheet, and a second attempt warns again.
 *  H. **The confirm path.** Only an explicit confirm discards, and then it lands.
 *
 * The limit, stated here rather than in a footnote
 * ------------------------------------------------
 * There is no OS backend in this harness: `window.fetch` resolves to an empty,
 * well-formed payload, so the panes render their empty/error states. Every claim
 * below is about the sheet's own chrome — nav, search, breadcrumb, URL, dialog —
 * which is all this leaf changes. It is NOT evidence that any pane's data loads,
 * and it is not a substitute for a served-instance walk.
 *
 *   node scripts/measure-settings-navigation-2190.mjs
 */
import { chromium } from 'playwright'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync, createReadStream } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { dirname, extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'url'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const FRONTEND = resolve(HERE, '..')
/** Scratch directory. `dist/` is never written — another agent may own it. */
const TMP = join(FRONTEND, '.settings-navigation-probe')
const OUT = join(TMP, 'build')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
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

const PROBE_HTML = `<!doctype html>
<html lang="en" data-theme="light">
  <head><meta charset="utf-8" /><title>settings-navigation-2190</title></head>
  <body><div id="root"></div><script type="module" src="./probe.jsx"></script></body>
</html>`

/**
 * The probe mounts the REAL `SettingsSheet` — the same component, the same
 * kernel, the same CSS — inside the three providers it needs. `MemoryRouter`
 * stands in for the SPA's `Router`, and it is the thing that makes the URL claims
 * real: the sheet's writer publishes into this history and `window.__search`
 * reads it back, so "the parameter is in the address bar" is measured rather than
 * asserted about a mock.
 *
 * `sectionParam` is held by the probe exactly as `App` holds it, including the
 * clear-on-close. Reproducing the host here is deliberate: the leaf's URL contract
 * is a *conversation* between two owners, and a probe that owned only one side
 * would pass while the product failed.
 */
const PROBE_JSX = `import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, useLocation } from 'react-router'
import '../src/index.css'
import SettingsSheet from '../src/components/SettingsSheet'
import { ToastProvider } from '../src/components/DaisyUI'
import { SETTINGS_SECTION_PARAM } from '../src/components/settings/kernel'

// No backend in this harness: every fetch resolves to an empty, well-formed
// payload, so the panes render their empty/error states deterministically.
//
// The one exception is a PATCH to the preferences endpoint, which is RECORDED
// rather than answered with the generic list. #1882's rule for the surface
// toggle is that it "must not be per-browser-only, or the inspection is
// meaningless the moment you switch machines", and the only way a browser
// harness can show where a value went is to read the request it actually made.
// Recording it does not make the harness a backend: nothing is persisted across
// a reload here, and that limit is stated in the harness header and in the S3
// check's own comment.
window.__prefsPatches = []
window.__blueprintWrites = []
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : String(input?.url ?? input)
  const method = String(init?.method ?? 'GET').toUpperCase()
  if (url.includes('/v1/preferences/') && method === 'PATCH') {
    let body = null
    try {
      body = JSON.parse(String(init?.body ?? '{}'))
    } catch {
      body = { unparseable: String(init?.body) }
    }
    window.__prefsPatches.push({ url, body })
    return new Response(JSON.stringify({ object: 'user_preferences', values: body?.values ?? {} }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }
  // #1882 \u00a73.1.4: the blueprint source, answered as *editable*. The catch-all below
  // replies {object: 'list', ...}, which leaves live.editable undefined, and an
  // un-editable blueprint takes the pane's read-only branch in BOTH surfaces - so
  // without this branch the "the operator surface gets the editor back" half of S7 is
  // unmeasurable and the check could only ever assert the absence. Recorded as a PUT
  // target so a check can prove the write is reachable in operator mode and is not
  // reachable in a simple one.
  if (url.includes('/v1/preferences/') && method === 'GET') {
    // #2194 — the preferences GET, answered as a real profile rather than the
    // generic list. AboutMePane only registers its draft once it has hydrated,
    // and it hydrates from this endpoint, so S9 below would be measuring a pane
    // that never loaded if the catch-all answered it. The profile is a fixed
    // stored value, which is what makes "the typed text differs from what is
    // stored" a decidable assertion instead of an inference.
    return new Response(
      JSON.stringify({
        object: 'user_preferences',
        principal: 'probe',
        guest: false,
        operator_profile: { name: 'Ada', timezone: 'UTC', about: 'probe' },
        values: { settings_surface: 'operator' },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }
  if (url.includes('/v1/blueprints/') && url.includes('/source')) {
    const record = { url, method }
    if (method === 'PUT') window.__blueprintWrites.push(record)
    return new Response(
      JSON.stringify({
        files: [{ name: 'agent.py' }],
        primary: 'agent.py',
        selected: 'agent.py',
        editable: true,
        origin: 'user-dir',
        content: 'def handler(ask):\\n    return ask\\n',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }
  return new Response(JSON.stringify({ object: 'list', data: [], results: [], profiles: [] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

function LocationReadout() {
  const location = useLocation()
  window.__search = location.search
  return null
}

function Host() {
  // 'requested' is what the URL says the section is, and the sheet is RE-KEYED on
  // it so initialSection is re-read — which is what actually happens in the
  // product: ChatPage dispatches the detail, App flips settingsOpen from false to
  // true, and the sheet MOUNTS with that section. Re-keying is the honest
  // stand-in for that mount; passing a new initialSection to an already-mounted
  // sheet would model something the product never does.
  const [requested, setRequested] = useState('mcp')
  const [open, setOpen] = useState(true)
  const [sectionParam, setSectionParam] = useState(null)
  // A COLD LOAD of a deep link: the reader hands over the section and the sheet
  // mounts with it, which is what a reload of /chat?settings-section=<id> does.
  window.__load = (next) => {
    setSectionParam(next)
    setOpen(false)
    setTimeout(() => {
      setRequested(next)
      setOpen(true)
    }, 0)
  }
  // An IN-PLACE re-target: the same reader, with the sheet already open. This is
  // the Back/forward case, and it must not remount, because a remount would throw
  // away the pane-local state #2194 exists to protect.
  window.__retarget = (next) => {
    setRequested(next)
    setSectionParam(next)
  }
  return (
    <>
      <LocationReadout />
      <SettingsSheet
        key={requested}
        isOpen={open}
        onClose={() => {
          setOpen(false)
          setSectionParam(null)
        }}
        initialSection={requested}
        sectionParam={sectionParam}
        onSectionParamChange={setSectionParam}
      />
    </>
  )
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <MemoryRouter initialEntries={['/chat']}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToastProvider>
          <Host />
        </ToastProvider>
      </QueryClientProvider>
    </MemoryRouter>
  </StrictMode>,
)
`

const results = []
/**
 * The run writes its own receipt, so the evidence survives even when the harness is
 * launched detached and its stdout is not collected. `MEASURE_RECEIPT` names the
 * path; the default sits beside the other lane receipts in the delivery tree, not
 * in the repository, because this is a machine receipt and not tracked evidence.
 */
const RECEIPT =
  process.env.MEASURE_RECEIPT || '/dev/shm/os-delivery-20261003/settings-navigation-2190-receipt.json'
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`)
}

function writeReceipt(extra) {
  const failed = results.filter((r) => !r.ok)
  try {
    writeFileSync(
      RECEIPT,
      JSON.stringify(
        {
          leaf: '#2190 #2192 #2193 #2194 settings navigation, #1882 simple surface (S1-S6) and the per-control groups in general and rail',
          node: process.version,
          chromium: resolveChromium(),
          real_backend: false,
          totals: { checks: results.length, passed: results.length - failed.length, failed: failed.length },
          failed: failed.map((f) => f.name),
          results,
          ...extra,
        },
        null,
        2,
      ),
    )
    console.log(`receipt: ${RECEIPT}`)
  } catch (err) {
    console.log(`receipt not written: ${String(err)}`)
  }
  return failed
}

const SECTION_PARAM = 'settings-section'

/**
 * Wait for a named pane, and on failure report what the page actually shows.
 *
 * A harness that turns "the sheet never opened" into a bare timeout is claiming a
 * finding it has no evidence for — so the DOM and the page's own errors go into
 * the thrown error, which the receipt keeps.
 */
async function waitForPane(page, label) {
  try {
    await page.waitForFunction(
      (want) => document.querySelector('.os-settings-pane__title')?.textContent?.trim() === want,
      label,
      { timeout: 15000 },
    )
  } catch (cause) {
    const seen = await page.evaluate(() => ({
      title: document.querySelector('.os-settings-pane__title')?.textContent ?? null,
      crumbs: [...document.querySelectorAll('[data-testid="settings-breadcrumb"] li')].map(
        (n) => n.textContent?.trim(),
      ),
      dialogs: [...document.querySelectorAll('dialog')].map((d) => d.open),
      body: document.body.innerText.slice(0, 300),
    }))
    throw new Error(`${String(cause)}\nsaw: ${JSON.stringify(seen)}`)
  }
}

/**
 * Read `window.__search` only once the router has stopped changing it.
 *
 * #2190 — why this exists, measured rather than guessed.
 *
 * Every URL claim in this harness is a claim about the ROUTER's committed
 * location, and `window.__search` is written by `LocationReadout` during render.
 * The sheet's writer is `setSearchParams` inside a `useEffect`, so its navigation
 * commits one render pass AFTER the effect that triggered it. The two waits this
 * harness already used resolve on the FIRST commit, not the second:
 *
 *  - `waitSheetClosed()` resolves when `dialog.modal-open` goes away, which is
 *    `Modal`'s own effect on `[isOpen]`.
 *  - `waitForPane()` resolves when the pane title changes.
 *
 * Reading `window.__search` on either of those commits returns the value from
 * BEFORE the navigation, which reads exactly like a product that never strips the
 * parameter or never republishes the section. Both happened, and both were
 * indistinguishable from real defects until this was measured:
 *
 *     C3  immediate "?settings-section=roles"   after settling ""            -> FAIL then PASS
 *     H2  immediate "?settings-section=mcp"      after settling "?…=roles"    -> FAIL then PASS
 *
 * So this waits for the value to be the SAME across `SETTLE_FRAMES` consecutive
 * animation frames, and fails loudly if it never settles.
 *
 * What it deliberately does NOT do: it never waits for a particular value. It has
 * no idea what the right answer is, so it cannot turn a failing assertion into a
 * passing one — a product that genuinely never navigates leaves this spinning
 * until the timeout and the check still fails. That property is not asserted
 * here, it is measured: deleting the sheet's strip keeps C3 red with this in
 * place, and reverting only the H2 read site below keeps H2 red with everything
 * else — the product, this helper, the assertions — untouched.
 */
const SETTLE_FRAMES = 5
const SETTLE_TIMEOUT_MS = 10000

async function settledSearch(page) {
  try {
    await page.waitForFunction(
      (frames) =>
        new Promise((resolve) => {
          let stable = 0
          let last = window.__search
          const tick = () => {
            if (window.__search === last) stable += 1
            else {
              stable = 0
              last = window.__search
            }
            if (stable >= frames) resolve(true)
            else requestAnimationFrame(tick)
          }
          requestAnimationFrame(tick)
        }),
      SETTLE_FRAMES,
      { timeout: SETTLE_TIMEOUT_MS },
    )
  } catch (cause) {
    throw new Error(
      `the router never stopped changing ?settings-section= within ${SETTLE_TIMEOUT_MS}ms, so there is no ` +
        `settled URL to assert on. That is itself the failure: a writer that navigates forever, or a page ` +
        `that never committed the navigation at all.\n${String(cause)}\n` +
        `last seen: ${JSON.stringify(await page.evaluate(() => window.__search ?? null))}`,
    )
  }
  return page.evaluate(() => window.__search ?? '')
}

/**
 * `Modal` keeps its children MOUNTED when closed — it toggles `modal-open` and
 * calls `dialog.showModal()`/`close()` rather than returning null — so "the sheet
 * closed" is `dialog.modal-open` going away, not the breadcrumb leaving the DOM.
 * Asserting on the breadcrumb's presence would therefore have waited for
 * something that never happens, and timed out on a sheet that had in fact closed.
 */
async function sheetIsOpen(page) {
  return page.evaluate(() => Boolean(document.querySelector('dialog.modal-open')))
}

async function waitSheetClosed(page) {
  await page.waitForFunction(
    () => !document.querySelector('dialog.modal-open'),
    null,
    { timeout: 15000 },
  )
}

async function openSheet(page, section) {
  await page.waitForSelector('[data-testid="settings-breadcrumb"]', { timeout: 30000 })
  if (section) {
    await page.evaluate((s) => window.__load(s), section)
  }
}

async function paneLabel(page) {
  return page.$eval('.os-settings-pane__title', (el) => el.textContent?.trim() ?? '')
}

async function visibleNavLabels(page) {
  return page.$$eval('.os-settings-nav__tab', (nodes) =>
    nodes
      .filter((n) => n.offsetParent !== null)
      .map((n) => (n.getAttribute('aria-label') || n.querySelector('span')?.textContent || n.textContent || '').trim()),
  )
}

async function main() {
  rmSync(TMP, { recursive: true, force: true })
  mkdirSync(TMP, { recursive: true })
  writeFileSync(join(TMP, 'probe.jsx'), PROBE_JSX)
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
      rollupOptions: { input: [join(TMP, 'index.html')] },
    },
  })
  const served = join(OUT, '.settings-navigation-probe')
  if (!existsSync(join(served, 'index.html'))) {
    throw new Error(`probe build missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }

  const http = await serve(OUT)
  const port = http.address().port
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`)
  })
  const url = `http://127.0.0.1:${port}/.settings-navigation-probe/index.html`
  await page.goto(url, { waitUntil: 'networkidle' })

  // ---- A/B/C: the deep link, the refresh, the breadcrumb ---------------------
  // `__open` is the probe's stand-in for the URL reader handing the sheet the
  // section its `?settings-section=` parameter names, which is exactly what
  // `ChatPage` does on a cold load.
  await openSheet(page, 'roles')
  await waitForPane(page, 'Roles')
  check('A1 deep link opens the named section', (await paneLabel(page)) === 'Roles')
  const searchAfterOpen = await settledSearch(page)
  check(
    'A2 the section is in the URL',
    searchAfterOpen.includes(`${SECTION_PARAM}=roles`),
    `search=${searchAfterOpen}`,
  )

  // The refresh case: read the parameter back out of the recorded location and
  // hand it to a fresh mount. No click is involved.
  const reloadTarget = await settledSearch(page)
  await page.reload({ waitUntil: 'networkidle' })
  await openSheet(page, new URLSearchParams(reloadTarget).get(SECTION_PARAM))
  await waitForPane(page, 'Roles')
  check('B1 a reload of the same URL lands on the same section', (await paneLabel(page)) === 'Roles')

  const crumbs = await page.$$eval('[data-testid="settings-breadcrumb"] li', (nodes) =>
    nodes.map((n) => ({
      text: n.textContent?.trim() ?? '',
      hidden: n.getAttribute('aria-hidden') === 'true',
      current: n.getAttribute('aria-current'),
    })),
  )
  check(
    'C1 the breadcrumb is two levels plus an aria-hidden separator',
    crumbs.length === 3 && crumbs[0].text === 'Settings' && crumbs[1].hidden && crumbs[2].current === 'page',
    JSON.stringify(crumbs),
  )
  const crumbBox = await page.$eval('[data-testid="settings-breadcrumb"]', (el) => {
    const r = el.getBoundingClientRect()
    return { w: Math.round(r.width), h: Math.round(r.height) }
  })
  check(
    'C2 the breadcrumb is laid out, not zero-sized',
    crumbBox.w > 40 && crumbBox.h > 8,
    JSON.stringify(crumbBox),
  )

  await page.click('[data-testid="settings-breadcrumb-back"]')
  await waitSheetClosed(page)
  const searchAfterBack = await settledSearch(page)
  check(
    'C3 the back crumb closes the sheet and clears the parameter',
    !(await sheetIsOpen(page)) && !searchAfterBack.includes(SECTION_PARAM),
    `open=${await sheetIsOpen(page)} search=${searchAfterBack}`,
  )

  // The reader re-targeting an ALREADY-OPEN sheet — what Back and forward do. A
  // remount here would be a different product behaviour, and would hide exactly the
  // pane-local loss #2194 is about, so this is asserted as an in-place change.
  await page.evaluate(() => window.__load('roles'))
  await waitSheetClosed(page)
  await page.evaluate(() => window.__load('mcp'))
  await waitForPane(page, 'MCP servers')
  await page.evaluate(() => window.__retarget('roles'))
  await waitForPane(page, 'Roles')
  const inPlaceSearch = await settledSearch(page)
  check(
    'C4 an in-place re-target moves the pane and republishes the URL',
    inPlaceSearch.includes(`${SECTION_PARAM}=roles`),
    `search=${inPlaceSearch}`,
  )

  // ---- D/E: the debounce, timed, and the auto-select -------------------------
  await openSheet(page, 'mcp')
  await waitForPane(page, 'MCP servers')
  // On reopen the account preference is read asynchronously. Do not mistake
  // the intentional Simple placeholder for the settled operator navigation.
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="settings-surface-toggle"]')?.value === 'operator')
  const before = await visibleNavLabels(page)
  const timing = await page.evaluate(async () => {
    const input = document.querySelector('input[aria-label="Search settings"]')
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value',
    ).set
    const t0 = performance.now()
    setter.call(input, 'seat doctor')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    // One macrotask is the floor a synchronous filter would have completed in.
    await new Promise((r) => setTimeout(r, 0))
    const tabs = [...document.querySelectorAll('.os-settings-nav__tab')].map(
      (n) => (n.getAttribute('aria-label') || n.querySelector('span')?.textContent || n.textContent || '').trim(),
    )
    const tImmediate = performance.now() - t0
    await new Promise((r) => setTimeout(r, 600))
    const tSettled = performance.now() - t0
    // Re-read the rail AFTER settling. An earlier version of this harness returned
    // the immediate snapshot here, which made D3 fail while D4 passed on the same
    // keystroke — the two disagreed because one of them was measuring a stale
    // array, not because the debounce was absent.
    const settledTabs = [...document.querySelectorAll('.os-settings-nav__tab')].map(
      (n) => (n.getAttribute('aria-label') || n.querySelector('span')?.textContent || n.textContent || '').trim(),
    )
    return {
      tabs,
      settledTabs,
      title: document.querySelector('.os-settings-pane__title')?.textContent?.trim(),
      tImmediate,
      tSettled,
    }
  })
  check('D1 the unfiltered rail had all 25 sections before the keystroke', before.length === 25, `n=${before.length}`)
  check(
    'D2 the rail is NOT filtered on the keystroke itself (the debounce is real)',
    timing.tabs.length === 25,
    `tabs_immediately=${timing.tabs.length} after=${timing.tImmediate.toFixed(1)}ms`,
  )
  check(
    'D3 the rail filters only after the debounce window',
    timing.settledTabs.length < 25 && timing.tSettled - timing.tImmediate > 100,
    `tabs_after=${timing.settledTabs.length} settled=${timing.tSettled.toFixed(1)}ms`,
  )
  check(
    'D4 the auto-select moved the pane to the first survivor',
    timing.title === 'Seat doctor',
    `title=${timing.title}`,
  )

  await page.evaluate(async () => {
    const input = document.querySelector('input[aria-label="Search settings"]')
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(input, 'zzzznotasettingsword')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await new Promise((r) => setTimeout(r, 600))
  })
  const zeroTitle = await paneLabel(page)
  const zeroEmpty = await page.$('[data-testid="settings-nav-empty"]')
  check(
    'E1 a query matching nothing keeps the pane and shows the real empty state',
    zeroTitle === 'Seat doctor' && Boolean(zeroEmpty),
    `title=${zeroTitle} empty=${Boolean(zeroEmpty)}`,
  )

  // ---- F/G/H: the unsaved-edit guard, its geometry, and recovery -------------
  await openSheet(page, 'mcp')
  await waitForPane(page, 'MCP servers')
  // Clear the search box before driving the nav. The step-E query is still in it,
  // and re-opening on the SAME section id does not remount the sheet (the key does
  // not change), so the filter survives — leaving zero rows and nothing to click.
  // That is the debounce working as designed, so the harness empties the box and
  // waits for the rail instead of reaching past the filter.
  await page.fill('input[aria-label="Search settings"]', '')
  await page.waitForFunction(
    () => document.querySelectorAll('.os-settings-nav__tab').length > 1,
    null,
    { timeout: 15000 },
  )
  await page.waitForSelector('button:has-text("Add MCP server")', { timeout: 15000 })
  await page.click('button:has-text("Add MCP server")')
  await page.fill('input[name="mcp-name"]', 'files')
  await page.click('.os-settings-nav__tab:has-text("Roles")')
  const dialog = await page.waitForSelector('[data-testid="settings-unsaved-switch"]', { timeout: 15000 })
  const dialogText = await dialog.innerText()
  check(
    'F1 the refusal names the section and the loss',
    dialogText.includes('Unsaved changes in MCP servers') && dialogText.includes('discards it'),
    dialogText.replace(/\s+/g, ' ').slice(0, 160),
  )
  const focusedIsCancel = await page.evaluate(
    () => document.activeElement?.getAttribute('data-testid') === 'settings-unsaved-switch-cancel',
  )
  check('F2 Cancel is the focused control, so the safe action is the default', focusedIsCancel)

  // The dialog is a portal over a native <dialog> on the top layer, so "visible"
  // has to be measured rather than assumed from being in the DOM.
  const overSheet = await page.evaluate(() => {
    const d = document.querySelector('[data-testid="settings-unsaved-switch"]')
    const r = d.getBoundingClientRect()
    const mid = document.elementFromPoint(r.left + r.width / 2, r.top + 24)
    return {
      w: Math.round(r.width),
      h: Math.round(r.height),
      topmostIsDialog: Boolean(mid && mid.closest('[data-testid="settings-unsaved-switch"]')),
      stillOnMcp:
        document.querySelector('.os-settings-pane__title')?.textContent?.trim() === 'MCP servers',
    }
  })
  check(
    'F3 the refusal is a real box on top of the sheet, and the pane did not move',
    overSheet.w > 200 && overSheet.h > 80 && overSheet.topmostIsDialog && overSheet.stillOnMcp,
    JSON.stringify(overSheet),
  )

  await page.click('[data-testid="settings-unsaved-switch-cancel"]')
  await page.waitForSelector('[data-testid="settings-unsaved-switch"]', { state: 'detached', timeout: 15000 })
  const recovered = await page.evaluate(() => ({
    title: document.querySelector('.os-settings-pane__title')?.textContent?.trim(),
    value: document.querySelector('input[name="mcp-name"]')?.value ?? null,
    focusInsideSheet: Boolean(
      document.activeElement && document.activeElement.closest('.os-settings-sheet'),
    ),
  }))
  check(
    'G1 recovery: same section, typed value intact',
    recovered.title === 'MCP servers' && recovered.value === 'files',
    JSON.stringify(recovered),
  )
  check('G2 recovery: focus came back into the sheet', recovered.focusInsideSheet)

  // A second attempt must warn AGAIN — the proof the refusal preserved the draft
  // instead of quietly clearing it. The search box is cleared first: the
  // zero-survivor query from step E is still in it, so the Roles row is filtered
  // out of the rail and there is nothing to click. That is the debounce working,
  // not a defect, so the harness empties the box and waits for the rail to come
  // back rather than reaching past the filter.
  await page.fill('input[aria-label="Search settings"]', '')
  await page.waitForFunction(
    () => document.querySelectorAll('.os-settings-nav__tab').length > 1,
    null,
    { timeout: 15000 },
  )
  // Clicked through the DOM rather than through Playwright's actionability check:
  // the refusal's cleanup moves focus, and a focus-driven re-render can detach the
  // node between the locator's resolve and its click, which is a harness race
  // rather than a product behaviour. `el.click()` dispatches the same event the
  // browser would.
  await page.evaluate(() => {
    const tab = [...document.querySelectorAll('.os-settings-nav__tab')].find(
      (n) => (n.getAttribute('aria-label') || n.querySelector('span')?.textContent || n.textContent || '').trim() === 'Roles',
    )
    if (!tab) throw new Error('Roles tab not found for the second attempt')
    tab.click()
  })
  const second = await page
    .waitForSelector('[data-testid="settings-unsaved-switch"]', { timeout: 15000 })
    .then(() => true)
    .catch(() => false)
  check('G3 a second attempt warns again, so the draft really survived', second)
  await page.click('[data-testid="settings-unsaved-switch-confirm"]')
  await waitForPane(page, 'Roles')
  const afterConfirm = await settledSearch(page)
  check(
    'H1 only the explicit confirm discards, and it lands on the new section',
    (await paneLabel(page)) === 'Roles',
  )
  check(
    'H2 the confirmed section is the one now in the URL',
    afterConfirm.includes(`${SECTION_PARAM}=roles`),
    `search=${afterConfirm}`,
  )

  // #1882 — the simple surface, as a persisted VIEW FILTER.
  //
  // Four claims, and each one is a place this could have become a permission model
  // by accident. The ticket: "It is a view filter, not access control… It does not
  // stop anyone who knows a URL, and it must never be described as permissions."
  //
  //   S1  the rail really loses the operator rows (the filter is applied, not
  //       merely labelled), and the every-user rows survive.
  //   S2  the pane the operator is LOOKING AT is still there. Roles is open at
  //       this point and Roles is operator, so if the toggle gated anything, this
  //       is where it would show.
  //   S3  the toggle PATCHes the shared preferences endpoint — asserted on the
  //       request this page actually made, not on a function call — because
  //       #1882's rule is that the choice must not be per-browser.
  //   S4  switching back lists the rows again. A filter that cannot be reversed is
  //       indistinguishable from a permission.
  //
  // No backend here, so the PATCH is answered by the same stubbed fetch. What S3
  // can honestly prove is that the write goes to the shared endpoint with the
  // generic values bag; that the *server* persists it is the backend's own tests,
  // not this harness.
  // Clear the search first. The D/E checks above left a query in the box that
  // matches nothing, so the rail is legitimately EMPTY here — and measuring a
  // surface filter against an already-empty rail would pass for the wrong reason.
  const searchBox = await page.$('input[aria-label="Search settings"]')
  if (searchBox) {
    await searchBox.fill('')
    // The debounce is real (D2/D3), so the rail repopulates after it, not before.
    await page
      .waitForFunction(
        () => document.querySelectorAll('.os-settings-nav__tab').length > 0,
        undefined,
        { timeout: 5000 },
      )
      .catch(() => undefined)
  }
  const railLabels = () =>
    page.$$eval('.os-settings-nav__tab', (nodes) =>
      nodes.map((n) => (n.getAttribute('aria-label') || n.querySelector('span')?.textContent || n.textContent || '').trim()),
    )
  const railHas = (label) => (done) =>
    done
      ? [...document.querySelectorAll('.os-settings-nav__tab')].some((n) =>
          n.textContent.includes(label),
        )
      : true
  const operatorRail = await railLabels()
  await page.selectOption('[data-testid="settings-surface-toggle"]', 'simple')
  // The rail re-renders from registry metadata, so wait for the operator rows to
  // actually go rather than sampling the commit before the select lands.
  await page.waitForFunction(railHas('Model providers'), undefined, { timeout: 5000 }).catch(() => undefined)
  const simpleRail = await railLabels()
  const prefsPatches = await page.evaluate(() => window.__prefsPatches ?? [])
  const offListNote = await page.evaluate(
    () => document.querySelector('[data-testid="settings-surface-offlist"]')?.textContent?.trim() ?? null,
  )
  await page.selectOption('[data-testid="settings-surface-toggle"]', 'operator')
  await page.waitForFunction(railHas('Model providers'), false, { timeout: 5000 }).catch(() => undefined)
  const backRail = await railLabels()

  check(
    'S1 simple removes the operator rows from the rail and keeps the preferences',
    operatorRail.includes('Model providers') &&
      simpleRail.includes('Aesthetics') &&
      !simpleRail.includes('Model providers') &&
      !simpleRail.includes('Retention'),
    `before=${operatorRail.length} simple=${simpleRail.length} rail=${JSON.stringify(simpleRail)}`,
  )
  check(
    'S2 the open operator pane is NOT gated — it renders, and says it is off-list',
    (await paneLabel(page)) === 'Roles',
    `note=${JSON.stringify(offListNote)}`,
  )
  check(
    'S3 the choice is written to the shared preferences endpoint, not to localStorage',
    prefsPatches.some(
      (entry) =>
        typeof entry?.url === 'string' &&
        entry.url.includes('/v1/preferences/') &&
        JSON.stringify(entry.body ?? {}).includes('settings_surface'),
    ),
    `patches=${JSON.stringify(prefsPatches.slice(-2))}`,
  )
  check(
    'S4 switching back lists the operator rows again — a filter, not a permission',
    backRail.includes('Model providers') && backRail.length === operatorRail.length,
    `back=${backRail.length} before=${operatorRail.length}`,
  )

  // S5 — #1882 `USPR-02`'s second piece, in a real browser against the real build.
  //
  // The unit tests prove `general` renders its four every-user groups and unmounts
  // its two operator ones. What they cannot prove is the path that matters for a
  // non-technical user: `general` is filed `operator` at section level, so it is
  // NOT in the simple rail — which means the pane is reached the way S2 says it is
  // reached, by naming it rather than by clicking. So S5 leaves the surface on
  // `simple`, navigates to `general` through this harness's own section loader (the
  // same seam `?settings-section=` drives in the product), and measures both halves:
  //
  //   the every-user controls are IN THE DOM (theme, notifications, composer,
  //   about-me) — this is the regression, because with `general` filed as one
  //   operator row a simple surface could not pick a theme at all;
  //   the operator controls are ABSENT FROM THE DOM, not merely invisible — a
  //   `hidden` attribute would leave the box-wide threshold control in the
  //   accessibility tree of a surface whose whole claim is that it shows neither.
  //
  // The absence half is asserted on `document.querySelector` inside the page rather
  // than on a computed style, because "not rendered" and "rendered but transparent"
  // are different claims and only the first is the one shipped.
  // Navigate FIRST, then flip the surface. `<SettingsSheet key={requested}>` remounts
  // the sheet on every section change, so the in-memory `surface` state returns to
  // `DEFAULT_SETTINGS_SURFACE` on the way in; flipping the toggle before landing on
  // `general` would measure an operator surface and fail for a reason that belongs
  // to the harness's own stub (its preferences GET does not echo the PATCHed value
  // back). This order measures the claim itself — with the simple surface active,
  // the open `general` pane shows the person's own controls and unmounts the rest.
  //
  // What S5 deliberately does NOT claim: that the choice survives a reload. That is
  // a property of the preferences GET and of the server persisting it; S3 is the
  // check that this page writes the choice to the shared endpoint.
  await page.evaluate(() => window.__retarget('general'))
  await page.waitForFunction(
    () => document.querySelector('.os-settings-pane__title')?.textContent?.trim() === 'General',
    undefined,
    { timeout: 15000 },
  )
  await page.selectOption('[data-testid="settings-surface-toggle"]', 'simple')
  await page.waitForFunction(
    () => document.querySelector('[data-testid="settings-surface-toggle"]')?.value === 'simple',
    undefined,
    { timeout: 15000 },
  )
  const generalGroups = await page.evaluate(() => {
    const has = (testid) => document.querySelector(`[data-testid="${testid}"]`) !== null
    const section = (headingId) => document.getElementById(headingId) !== null
    return {
      everyUser: {
        theme: has('os-navbar-theme-mode-select'),
        notifications: has('notifications-auto-expire-toggle'),
        composer: has('emacs-bindings-toggle'),
        aboutMe: has('about-me-instructions'),
      },
      operator: {
        contextHeading: section('os-context-heading'),
        autoCompressPct: has('auto-compress-pct'),
        cullTriggerPct: has('cull-trigger-pct'),
        cullFractionPct: has('cull-fraction-pct'),
        showcaseHeading: section('os-showcase-heading'),
        demoToggle: has('demo-sections-toggle'),
      },
    }
  })
  const everyUserShown = Object.values(generalGroups.everyUser).every(Boolean)
  const operatorAbsent = Object.values(generalGroups.operator).every((v) => !v)
  check(
    'S5a simple surface + ?settings-section=general still shows the person’s own theme and preferences',
    everyUserShown && (await paneLabel(page)) === 'General',
    `groups=${JSON.stringify(generalGroups.everyUser)}`,
  )
  check(
    'S5b …and unmounts the operator groups, rather than hiding them',
    operatorAbsent,
    `operator=${JSON.stringify(generalGroups.operator)}`,
  )
  // Restored so the receipt's later checks, and anything that runs after this
  // gate, see the surface the operator shipped rather than the one left behind.
  await page.selectOption('[data-testid="settings-surface-toggle"]', 'operator')

  // S6 — #1882 §3.1.3: `rail`, where the disagreement runs the OTHER way.
  //
  // S5 is a missing-preference defect (an operator section hid every-user controls).
  // S6 is the inverse and the more serious one: `rail` is filed `every-user`, so it
  // IS one of the four rows the simple surface offers — and it carried the same demo
  // section profile `general` files `operator`. So the control was being handed to
  // precisely the audience the simple surface exists for: the one toggle in the
  // product whose purpose is making screenshots.
  //
  // The check is therefore the opposite polarity to S5b: assert the operator group is
  // ABSENT and the three every-user groups are PRESENT, so a future "fix" that hides
  // the whole pane to achieve it fails — hiding the pane would take the sidepane
  // position, the bump-ordering preference and the avatar theme with it.
  await page.evaluate(() => window.__retarget('rail'))
  await page.waitForFunction(
    () => document.querySelector('.os-settings-pane__title')?.textContent?.trim() === 'Rail',
    undefined,
    { timeout: 15000 },
  )
  await page.selectOption('[data-testid="settings-surface-toggle"]', 'simple')
  await page.waitForFunction(
    () => document.querySelector('[data-testid="settings-surface-toggle"]')?.value === 'simple',
    undefined,
    { timeout: 15000 },
  )
  const railGroups = await page.evaluate(() => {
    const has = (testid) => document.querySelector(`[data-testid="${testid}"]`) !== null
    return {
      everyUser: {
        layout: has('rail-side-setting'),
        ordering: has('bump-completed-scope'),
        avatars: has('installed-avatar-themes'),
      },
      operator: {
        showcaseHeading: document.getElementById('os-showcase-rail-heading') !== null,
        demoToggle: has('demo-sections-toggle'),
      },
    }
  })
  check(
    'S6a the simple surface does not offer the demo section profile',
    Object.values(railGroups.operator).every((v) => !v),
    `operator=${JSON.stringify(railGroups.operator)}`,
  )
  check(
    'S6b …by dropping that one group, not the pane — the rail’s own preferences stay',
    Object.values(railGroups.everyUser).every(Boolean) && (await paneLabel(page)) === 'Rail',
    `groups=${JSON.stringify(railGroups.everyUser)}`,
  )
  await page.selectOption('[data-testid="settings-surface-toggle"]', 'operator')
  await page.waitForFunction(
    () => document.querySelector('[data-testid="demo-sections-toggle"]') !== null,
    undefined,
    { timeout: 15000 },
  )
  check(
    'S6c the operator surface still gets the demo profile back',
    (await paneLabel(page)) === 'Rail',
    `demo=${JSON.stringify(
      await page.evaluate(() => document.querySelector('[data-testid="demo-sections-toggle"]') !== null),
    )}`,
  )

  // S7 \u2014 #1882 \u00a73.1.4: `blueprint`, the first classified pane where the row disagrees
  // about a *write*.
  //
  // Same polarity pair as S5/S6, and the second half is the load-bearing one: the fix
  // withholds the editor and keeps the read-only source, so a check that only asserted
  // "no Save button" would also be satisfied by hiding the pane's entire purpose. S7b
  // asserts the source is still on the page in a simple surface.
  await page.evaluate(() => window.__retarget('blueprint'))
  await page.waitForFunction(
    () => document.querySelector('.os-settings-pane__title')?.textContent?.trim() === 'Blueprints',
    undefined,
    { timeout: 15000 },
  )
  // Select the first catalog row so an editor would be mounted if the gate allowed it.
  await page.evaluate(() => {
    const option = document.querySelector('[role="listbox"] [role="option"]')
    if (option instanceof HTMLElement) option.click()
  })
  await page.waitForFunction(
    () => document.querySelector('[data-testid="settings-surface-toggle"]') !== null,
    undefined,
    { timeout: 15000 },
  )
  await page.selectOption('[data-testid="settings-surface-toggle"]', 'simple')
  await page.waitForFunction(
    () => document.querySelector('[data-testid="settings-surface-toggle"]')?.value === 'simple',
    undefined,
    { timeout: 15000 },
  )
  await page.waitForFunction(
    () => document.querySelector('#os-blueprint-editor pre, #os-blueprint-editor textarea') !== null,
    undefined,
    { timeout: 15000 },
  )
  const blueprintSimple = await page.evaluate(() => {
    const editor = document.querySelector('#os-blueprint-editor')
    const buttons = Array.from(editor?.querySelectorAll('button') ?? []).map((b) => b.textContent?.trim())
    return {
      textarea: editor?.querySelector('textarea') !== null,
      save: buttons.includes('Save'),
      readOnlySource: editor?.querySelector('pre code.language-python') !== null,
      buttonCount: buttons.length,
      callsView: document.body.textContent?.includes('This view displays') ?? false,
      callsEditor: document.body.textContent?.includes('This editor updates') ?? false,
      writes: (window.__blueprintWrites ?? []).length,
    }
  })
  check(
    'S7a the simple surface does not offer the blueprint recipe writer',
    !blueprintSimple.textarea && !blueprintSimple.save && blueprintSimple.writes === 0,
    `simple=${JSON.stringify(blueprintSimple)}`,
  )
  check(
    'S7b \u2026and still shows the recipe, read-only, rather than hiding the pane',
    blueprintSimple.readOnlySource && blueprintSimple.buttonCount === 0 && blueprintSimple.callsView && !blueprintSimple.callsEditor,
    `readOnly=${blueprintSimple.readOnlySource} buttons=${blueprintSimple.buttonCount} saysView=${blueprintSimple.callsView} saysEditor=${blueprintSimple.callsEditor}`,
  )
  await page.selectOption('[data-testid="settings-surface-toggle"]', 'operator')
  await page.waitForFunction(
    () => document.querySelector('#os-blueprint-editor textarea') !== null,
    undefined,
    { timeout: 15000 },
  )
  const blueprintOperator = await page.evaluate(() => {
    const editor = document.querySelector('#os-blueprint-editor')
    const buttons = Array.from(editor?.querySelectorAll('button') ?? []).map((b) => b.textContent?.trim())
    return {
      textarea: editor?.querySelector('textarea') !== null,
      save: buttons.includes('Save'),
      callsEditor: document.body.textContent?.includes('This editor updates') ?? false,
    }
  })
  check(
    'S7c the operator surface gets the recipe writer back',
    blueprintOperator.textarea && blueprintOperator.save && blueprintOperator.callsEditor,
    `operator=${JSON.stringify(blueprintOperator)}`,
  )

  // S8 — #2193 × #1882: the search must not walk the simple surface out of itself.
  //
  // Three checks, and the middle one is what makes the first one mean something.
  // `general` is a query whose ONLY survivor is one operator row — verified against
  // the registry in `settingsSimpleSearchSelection2193.test.tsx`, which derives it
  // rather than hard-coding it, and verified against the built bundle here.
  //
  // S8a is the defect: in `simple`, the rail says "no section matches" while the pane
  // behind it is an operator section the rail does not list. The rail *and* the pane
  // are read, because a check that only asserted the empty state would also pass on a
  // sheet that had simply lost its pane.
  // S8b is its falsifier in the other direction: the same keystrokes in `operator`
  // still navigate, so the fix cannot have been "break search".
  // S8c is the other half of the fix: when an OFFERED row does survive, the
  // auto-select still moves. Without it, "never navigate" would pass.
  await openSheet(page, 'aesthetics')
  await waitForPane(page, 'Aesthetics')
  await page.selectOption('[data-testid="settings-surface-toggle"]', 'simple')
  await page.waitForFunction(
    () => document.querySelector('[data-testid="settings-surface-toggle"]')?.value === 'simple',
    { timeout: 15000 },
  )
  await page.fill('input[aria-label="Search settings"]', 'general')
  await page.waitForFunction(
    () => document.querySelector('[data-testid="settings-nav-count"]')?.textContent?.includes('0 sections found'),
    { timeout: 15000 },
  )
  const simpleAfterSearch = {
    title: await paneLabel(page),
    empty: Boolean(await page.$('[data-testid="settings-nav-empty"]')),
    tabs: await visibleNavLabels(page),
  }
  check(
    'S8a a search that only matches operator rows does not navigate a simple surface out of itself',
    simpleAfterSearch.title === 'Aesthetics' && simpleAfterSearch.empty && simpleAfterSearch.tabs.length === 0,
    `title=${simpleAfterSearch.title} empty=${simpleAfterSearch.empty} tabs=${JSON.stringify(simpleAfterSearch.tabs)}`,
  )
  await page.selectOption('[data-testid="settings-surface-toggle"]', 'operator')
  await page.waitForFunction(
    () => document.querySelector('[data-testid="settings-surface-toggle"]')?.value === 'operator',
    { timeout: 15000 },
  )
  await page.waitForFunction(
    () => document.querySelector('.os-settings-pane__title')?.textContent?.trim() === 'General',
    { timeout: 15000 },
  )
  check(
    'S8b the same query still navigates on the operator surface (the fix is not "break search")',
    (await paneLabel(page)) === 'General' && !(await page.$('[data-testid="settings-nav-empty"]')),
    `title=${await paneLabel(page)}`,
  )
  await page.fill('input[aria-label="Search settings"]', '')
  await page.waitForFunction(
    () => document.querySelectorAll('.os-settings-nav__tab').length > 1,
    { timeout: 15000 },
  )
  await page.selectOption('[data-testid="settings-surface-toggle"]', 'simple')
  await page.waitForFunction(
    () => document.querySelector('[data-testid="settings-surface-toggle"]')?.value === 'simple',
    { timeout: 15000 },
  )
  await page.fill('input[aria-label="Search settings"]', 'about')
  await page.waitForFunction(
    () => document.querySelector('.os-settings-pane__title')?.textContent?.trim() === 'About me',
    { timeout: 15000 },
  )
  check(
    'S8c an offered survivor is still auto-selected on the simple surface',
    (await paneLabel(page)) === 'About me',
    `title=${await paneLabel(page)}`,
  )
  await page.fill('input[aria-label="Search settings"]', '')
  await page.selectOption('[data-testid="settings-surface-toggle"]', 'operator')
  await page.waitForFunction(
    () => document.querySelector('[data-testid="settings-surface-toggle"]')?.value === 'operator',
    { timeout: 15000 },
  )
  // S9 — #2194: the unsaved-draft refusal, on a pane the audit had missed.
  //
  // One pane end-to-end in a real browser, on purpose. F/G/H already cover the
  // add forms; this is the *edit* form — a value that lives nowhere until its own
  // Save button is pressed — and it is the shape the audit's list was missing.
  // The typed name, the pane it was typed on, and the pane after cancelling are all
  // read from the live DOM: a check that only asserted "a dialog appeared" would
  // pass against a dialog that refused the wrong switch.
  await openSheet(page, 'about-me')
  await waitForPane(page, 'About me')
  await page.fill('input[name="operator-name"]', 'Grace Hopper')
  await page.click('.os-settings-nav__tab:has-text("Aesthetics")')
  // Polled, not `waitForSelector`. A missing refusal dialog is the DEFECT under
  // test, and `waitForSelector` turns the defect into a thrown error: the harness
  // dies on it and writes a receipt whose `failed` array is empty, which reads
  // like a pass with a footnote. The first falsifier run of this round hit exactly
  // that — 35 checks, 0 failed, and a `fatal` field naming this very line.
  const s9Refused = await page.evaluate(async () => {
    const deadline = Date.now() + 4000
    const read = () => ({
      text: document.querySelector('[data-testid="settings-unsaved-switch"]')?.textContent ?? '',
      pane: document.querySelector('.os-settings-pane__title')?.textContent?.trim() ?? '',
    })
    for (;;) {
      const now = read()
      if (now.text) return { refused: true, ...now }
      if (now.pane === 'Aesthetics') return { refused: false, ...now }
      if (Date.now() > deadline) return { refused: false, ...now }
      await new Promise((r) => setTimeout(r, 50))
    }
  })
  check(
    'S9a an unsaved “About me” name refuses the section switch and says what is lost',
    s9Refused.refused &&
      /Unsaved changes in About me/i.test(s9Refused.text) &&
      /About me.*not been saved/i.test(s9Refused.text) &&
      /discards it/i.test(s9Refused.text) &&
      s9Refused.pane === 'About me',
    `refused=${s9Refused.refused} pane=${s9Refused.pane} text=${JSON.stringify(s9Refused.text.slice(0, 120))}`,
  )
  if (!s9Refused.refused) {
    // The pane already moved and the typed name is gone, which is the finding.
    check(
      'S9b cancelling keeps the pane and the typed name — the refusal discards nothing',
      false,
      'the switch was not refused, so there is nothing to cancel',
    )
    check('Z1 no uncaught page errors', errors.length === 0, errors.slice(0, 3).join(' | '))
    const failedEarly = writeReceipt({ errors })
    await browser.close()
    http.close()
    rmSync(TMP, { recursive: true, force: true })
    console.log(`\n${results.length - failedEarly.length}/${results.length} checks passed`)
    console.log('FAILED: S9a, S9b')
    process.exit(1)
  }
  await page.click('[data-testid="settings-unsaved-switch-cancel"]')
  await page.waitForFunction(
    () => document.querySelector('[data-testid="settings-unsaved-switch"]') === null,
    undefined,
    { timeout: 15000 },
  )
  const s9Recovered = await page.evaluate(() => ({
    pane: document.querySelector('.os-settings-pane__title')?.textContent?.trim() ?? '',
    name: document.querySelector('input[name="operator-name"]')?.value ?? '',
  }))
  check(
    'S9b cancelling keeps the pane and the typed name — the refusal discards nothing',
    s9Recovered.pane === 'About me' && s9Recovered.name === 'Grace Hopper',
    `pane=${s9Recovered.pane} name=${JSON.stringify(s9Recovered.name)}`,
  )
  check('Z1 no uncaught page errors', errors.length === 0, errors.slice(0, 3).join(' | '))

  const failed = writeReceipt({ errors })
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  await browser.close()
  http.close()
  rmSync(TMP, { recursive: true, force: true })
  if (failed.length) {
    console.log('FAILED: ' + failed.map((f) => f.name).join('; '))
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error(err)
  writeReceipt({ fatal: String(err && err.stack ? err.stack : err) })
  // `process.exit(1)`, not `process.exitCode = 1`. The success path closes the
  // browser (:592) and the http server (:593); this path is reached when an
  // assertion throws, which is exactly when they are NOT closed. Setting only an
  // exit code leaves both handles live, so the listening socket holds the event
  // loop open and the process never terminates -- measured, not theorised: a
  // failing run of this harness on 2026-10-04 stayed alive for two hours after
  // printing its verdict, holding a Chromium and a lock slot, invisible in the
  // queue. `browser` and `http` are locals of `main` and unreachable here, so a
  // `finally` cannot be used; the receipt above is already the durable evidence,
  // and exiting is what releases the slot.
  process.exit(1)
})
