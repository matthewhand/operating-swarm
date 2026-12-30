#!/usr/bin/env node
/**
 * #1752 — the `(dev)` suffix in the AGENTS RAIL, measured in a real engine.
 *
 * The two gates that already exist, and the one surface they skip
 * --------------------------------------------------------------
 * #1752's criterion 2 is "OpenRig UI / remote agent list / floating badge /
 * hero-shot roster shows that suffix where the remote name is shown". Three
 * surfaces paint a remote's name and they are three different expressions:
 *
 *   | surface | expression | measured by |
 *   | --- | --- | --- |
 *   | Settings → Remotes row | `RemotesCatalogPane` + `instanceLabel1752` | `measure-remote-instance-label-1752.mjs` |
 *   | the remote `<select>`'s options | `remoteOptionLabel` | `measure-remote-option-labels-1752.mjs` |
 *   | **the AGENTS rail row** | `seatDisplayName(remote.title, …)` | **this file** |
 *
 * The rail row is the one an operator actually looks at, and it is the only one
 * of the three that was asserted in jsdom alone. It is also the only one whose
 * name element is *designed to cut its own tail*: `index.css` declares
 * `.os-rail-row-name { white-space: nowrap; overflow: hidden;
 * text-overflow: ellipsis }` (#556/#1880), and `.os-rail-name-line` floors it at
 * `min-width: 2.5rem` (#1309) so a wide right-hand slot cannot squeeze it to
 * nothing. A suffix is exactly the tail an ellipsis eats, so "shows the suffix
 * where the remote name is shown" cannot be answered by `textContent` here — that
 * string is identical whether the row is on screen, clipped to nothing, or
 * scrolled away.
 *
 * WHAT IT MOUNTS
 * --------------
 * The app's own `AgentSidebar` — desktop (`open`, which is what `App.tsx` passes
 * at >= 1024px) and phone (`open narrow` with `data-viewport="mobile"`, which is
 * what it passes below 1024px) — inside the app's own `os-app-viewport` shell
 * with a chat header and composer beside it, through the app's own Vite +
 * Tailwind + daisyUI pipeline. Only `fetch` is stubbed, so the rail, its row
 * renderer, `parseRemote`, `remoteDisplayName`, `seatDisplayName` and the
 * compiled cascade are all the shipped ones.
 *
 * THE RAIL WIDTHS ARE A CASE DIMENSION, NOT AN ASSUMPTION
 * -------------------------------------------------------
 * The 112px and 256px desktop fixtures exercise name visibility and hit targets
 * at the same widths at both root text sizes. Desktop detents now follow the
 * pinned-grid geometry at enlarged text, so the probe fixes the measured box
 * width independently. The phone drawer keeps its usual fixed width.
 *
 * WHAT IT ASSERTS
 * ---------------
 * Per case, for each remote row the rail painted:
 *
 *   1. the row mounted (`data-kind="remote"`, `data-remote-id`), and the count
 *      matches the payload — a fixture that did not load must not pass as
 *      "two names were painted";
 *   2. the RENDERED name text is exactly the operator's own label, and under the
 *      dual payload the two rows are DISTINCT and the `(dev)` row's rendered text
 *      carries the suffix;
 *   3. the name is PAINTED: not `visibility: hidden`, not `opacity: 0`, laid out
 *      inside the viewport, and >= 12px;
 *   4. the ROW is hit-testable at its own centre, so the remote is openable by
 *      clicking the name the operator can read;
 *   5. the NAME's first pixel column is hit-testable, so the start of the name —
 *      the part the rail always has room for — is never painted over;
 *   6. `#1880`'s own contract still holds after all of that: the row's accessible
 *      name carries the FULL name including the suffix, so a cut is reachable
 *      rather than lost;
 *   7. under a SINGLE-remote payload exactly one row paints, the kind's own
 *      label, and `(dev)` appears nowhere — "do not break single-remote installs
 *      (no forced `(dev)` when only one)", measured rather than argued;
 *   8. the document never scrolls sideways to show a name.
 *
 * TWO LIMITS, MEASURED AND PRINTED RATHER THAN HIDDEN
 * --------------------------------------------------
 *   - The name is `text-overflow: ellipsis` by another issue's decision (#1880),
 *     and at 112px with a 1.5x root its box also runs past the rail's right edge
 *     (`min-width: 2.5rem` is rem-based, the detent is px-based). So this file
 *     does NOT assert "never clipped": a test that forbade it would be a test
 *     that breaks #1880's fix, and the width floor belongs to #1309/#1683/#2005.
 *     It records `clipped` and `nameBoxBeyondRailPx` per row and prints every
 *     instance, so the cut is a number in the log and not a silence.
 *   - It cannot see an operator's real name for their second instance: the
 *     suffix is theirs, set in their config, and nothing here invents it.
 *
 *   node scripts/measure-remote-rail-row-1752.mjs
 */
import { chromium } from 'playwright'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { dirname, extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'url'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const FRONTEND = resolve(HERE, '..')
/** Scratch directory. `dist/` is never written — another agent may own it. */
const TMP = join(FRONTEND, '.remote-rail-row-probe')
const OUT = join(TMP, 'build')
/**
 * Captures live OUTSIDE the probe scratch, which is removed on the way out — an
 * image written inside it would be deleted by the same run that asserted it
 * existed. `OS_PROBE_EVIDENCE_DIR` overrides the default sibling directory so a
 * reviewer who wants the bytes kept somewhere durable can say where.
 */
const SHOTS = process.env.OS_PROBE_EVIDENCE_DIR
  ? resolve(process.env.OS_PROBE_EVIDENCE_DIR)
  : join(FRONTEND, '.remote-rail-row-shots')

/** The exact string #1752 names. Not `(Dev)`, not `-dev`. */
const DEV_SUFFIX = '(dev)'

/**
 * The payload the server emits for a DUAL install, in `/v1/remotes/` shape.
 *
 * `title` is written out literally, exactly as `RemoteSpec.public_dict()` emits
 * it for two named instances of one kind (`remotes.py`: an instance's title is
 * the picker label, and `/v1/remotes/` carries `spec.title`). The harness
 * therefore makes no claim about how the server derives the label — only that
 * whatever the server DID give the operator is what the rail paints.
 *
 * The bare-kind id (`openwebui`) is what `remotes.py` calls the catalog kind
 * itself and its title is the kind label; the named instance (`openwebui-dev`)
 * carries the operator's own name. That is the two-instances-of-one-kind shape
 * #1752 is about.
 */
const PAYLOADS = {
  dual: {
    names: ['Open WebUI', `Open WebUI ${DEV_SUFFIX}`],
    data: [
      {
        id: 'openwebui',
        kind: 'openwebui',
        title: 'Open WebUI',
        base_url: 'http://ops.invalid',
        source: 'config',
        configured: true,
        usable: true,
        agents: [],
      },
      {
        id: 'openwebui-dev',
        kind: 'openwebui',
        title: `Open WebUI ${DEV_SUFFIX}`,
        base_url: 'http://integration.invalid',
        source: 'config',
        configured: true,
        usable: true,
        agents: [],
      },
    ],
  },
  single: {
    names: ['Open WebUI'],
    data: [
      {
        id: 'openwebui',
        kind: 'openwebui',
        title: 'Open WebUI',
        base_url: 'http://ops.invalid',
        source: 'config',
        configured: true,
        usable: true,
        agents: [],
      },
    ],
  },
}

/**
 * Keep the historical desktop widths as constrained layout fixtures at both
 * text sizes. The phone drawer follows the application layout.
 */
const RAILS = [
  { key: 'laptop', label: 'rail 112px', narrow: false, viewport: { width: 1280, height: 900 }, railWidthPx: 112 },
  { key: 'desktop', label: 'rail 256px', narrow: false, viewport: { width: 1280, height: 900 }, railWidthPx: 256 },
  { key: 'phone', label: 'phone drawer', narrow: true, viewport: { width: 390, height: 844 }, railWidthPx: null },
]

const CASES = []
for (const rail of RAILS) {
  for (const theme of ['light', 'dark']) {
    for (const rootPx of [16, 24]) {
      for (const payload of ['dual', 'single']) {
        CASES.push({
          label: `${rail.label} ${theme} ${rootPx === 16 ? '1.0x' : '1.5x'} ${payload}`,
          railKey: rail.key,
          theme,
          rootPx,
          payload,
          viewport: rail.viewport,
          narrow: rail.narrow,
          railWidthPx: rail.railWidthPx,
        })
      }
    }
  }
}

const PROBE_TSX = `
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../src/index.css'
import AgentSidebar from '../src/components/AgentSidebar'

const params = new URLSearchParams(window.location.search)
const payloadName = params.get('payload') === 'single' ? 'single' : 'dual'
const narrow = params.get('narrow') === '1'
const railWidth = params.get('railWidth')
const PAYLOADS = ${JSON.stringify(PAYLOADS, null, 2)}

const rows = PAYLOADS[payloadName].data
const remotes = { object: 'list', data: rows, configured: rows }

/**
 * The transport, and only the transport. The remotes list is the payload above;
 * every other feed the rail reads gets a well-formed empty list, in the order the
 * component suite stubs them. \`/remotes_catalog.json\` must 404 so the optional
 * fixture path (#581) falls through to the API exactly as it does in production
 * when the file is not deployed.
 */
function json(payload) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}
window.fetch = async (input) => {
  const url = String(input && input.url ? input.url : input)
  if (url.includes('/remotes_catalog.json')) return new Response('not found', { status: 404 })
  if (url.includes('/v1/remotes/')) return json(remotes)
  if (url.includes('/v1/rate-limits')) return json({ data: [] })
  if (url.includes('/v1/preferences')) {
    return json({
      object: 'user_preferences',
      principal: 'session:probe',
      guest: true,
      empty: true,
      favourites: [],
      hidden_agents: [],
    })
  }
  return json({ object: 'list', data: [] })
}

// The rail reads its width from storage in a useState INITIALIZER, so the width
// has to be there before the first render — exactly how a resized rail is
// remembered. Set for the resizable rail only; the phone drawer is fixed.
if (railWidth) localStorage.setItem('swarm_rail_width', railWidth)

if (narrow) document.documentElement.setAttribute('data-viewport', 'mobile')

const noop = () => undefined

/** The shell is App.tsx's own wrapper class; header and composer give the
 *  document real content so "the document did not scroll sideways" is a claim
 *  with something to be measured against. */
function Shell() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return (
    <QueryClientProvider client={client}>
      <div className="os-app-viewport flex min-h-0 flex-col bg-base-100 text-base-content">
        <div className="flex min-h-0 flex-1">
          <AgentSidebar open narrow={narrow} onClose={noop} onOpenSearch={noop} />
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="os-chat-header flex items-center gap-2 border-b border-base-300 px-3 py-2" data-testid="probe-header">
              <span className="text-sm">Header</span>
            </div>
            <main className="min-h-0 min-w-0 flex-1 overflow-hidden px-2 py-2" data-testid="probe-transcript">
              <p className="text-sm">transcript</p>
            </main>
            <div className="border-t border-base-300 p-3" data-testid="probe-composer">composer</div>
          </div>
        </div>
      </div>
    </QueryClientProvider>
  )
}

createRoot(document.getElementById('root')).render(
  <MemoryRouter initialEntries={['/chat']}>
    <StrictMode>
      <Shell />
    </StrictMode>
  </MemoryRouter>,
)
`

const PROBE_HTML = `<!doctype html>
<html lang="en" data-theme="light">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>remote rail row probe</title>
  </head>
  <body class="h-full">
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
 * Everything this gate asserts, read in ONE pass in the page.
 *
 * Two hit probes, and the reason they are different points:
 *
 *   - the ROW's centre, which answers "can an operator open this remote by
 *     clicking the name they can read?" — the row is the link, so the row's own
 *     centre is the click an operator makes;
 *   - the NAME's first pixel column, which answers "does the name itself own that
 *     point?" The name element is `flex: 1 1 0%` with a `min-width` floor, so at
 *     the narrowest rail width its box can run under the rail's resize strip
 *     (`#1147`'s deliberate 18px drag target at the rail's right edge). A name
 *     whose whole box sits under that strip would be unreadable; a name whose
 *     first column does not is not. Measuring the name's CENTRE instead would
 *     assert that a name is never *partly* under a resize handle, which is true
 *     of the layout and useless as a claim about the operator.
 *
 *     The two probes are deliberately NOT the same predicate, and that is the
 *     first version's correction rather than a refinement: the row probe accepts
 *     anything inside the row, because the row is the link and every part of it
 *     navigates. The name probe accepts only the name element or something inside
 *     it. An earlier draft used the row-level predicate for both, and the
 *     falsifier's `name_covered` arm came back GREEN against a stylesheet that
 *     laid an `::after` panel over the whole label column — the overlay's host
 *     element is inside the row, so "something inside the row owns this point"
 *     was true while the name was completely unreadable. The arm is in the
 *     falsifier for that reason and it is what made the predicate strict.
 */
const MEASURE = `(() => {
  const round = (n) => (n === null || n === undefined ? null : Math.round(n * 100) / 100)
  const box = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { top: round(r.top), bottom: round(r.bottom), left: round(r.left), right: round(r.right), w: round(r.width), h: round(r.height) }
  }
  const hitAt = (x, y) => {
    const hit = document.elementFromPoint(x, y)
    if (!hit) return null
    return (
      hit.tagName +
      (hit.className && typeof hit.className === 'string' ? '.' + hit.className.trim().split(/\\s+/).join('.') : '') +
      (hit.getAttribute('data-testid') ? '[' + hit.getAttribute('data-testid') + ']' : '')
    )
  }
  const inside = (a, b) => Boolean(hit && (hit === a || a.contains(hit) || b.contains(hit)))

  const rows = [...document.querySelectorAll('[data-kind="remote"]')]
  const rail = document.querySelector('[data-testid="os-agent-rail"]')
  // #1147's drag strip, measured so a failure can NAME what was painted over the
  // row instead of only reporting that something was.
  const resizer = document.querySelector('[data-testid="rail-resize-handle"]')
  const railBox = box(rail)

  const names = rows.map((row) => {
    const nameEl = row.querySelector('.os-rail-row-name')
    const style = nameEl ? getComputedStyle(nameEl) : null
    const nb = nameEl ? nameEl.getBoundingClientRect() : null
    const rb = row.getBoundingClientRect()
    let rowCentreHit = null
    let rowCentreHitTestable = false
    let nameStartHit = null
    let nameStartHitTestable = false
    if (nb && nb.width > 0 && nb.height > 0) {
      const cy = nb.top + nb.height / 2
      const rcx = rb.left + rb.width / 2
      const rcHit = document.elementFromPoint(rcx, cy)
      rowCentreHit = rcHit ? rcHit.tagName + (rcHit.getAttribute('data-testid') ? '[' + rcHit.getAttribute('data-testid') + ']' : '') : null
      rowCentreHitTestable = Boolean(rcHit && (rcHit === row || row.contains(rcHit)))
      const nsx = nb.left + 1
      nameStartHit = hitAt(nsx, cy)
      const nsHit = document.elementFromPoint(nsx, cy)
      // STRICT: the name itself must own the point. Accepting "anything inside the
      // row" here is what let the name_covered falsifier arm stay green against a
      // panel laid over the label column.
      nameStartHitTestable = Boolean(nsHit && (nsHit === nameEl || nameEl.contains(nsHit)))
    }
    return {
      remoteId: row.getAttribute('data-remote-id'),
      name: nameEl ? (nameEl.textContent || '') : null,
      // The row's OWN accessible name. #1880's contract: a cut name stays
      // reachable, because the row carries the full string here and in title.
      accessibleName: (row.getAttribute('aria-label') || '').trim(),
      title: (row.getAttribute('title') || '').trim(),
      visible: Boolean(
        nameEl &&
          style &&
          style.visibility !== 'hidden' &&
          style.visibility !== 'collapse' &&
          Number.parseFloat(style.opacity) > 0,
      ),
      inViewport: Boolean(nb && nb.width > 0 && nb.height > 0 && nb.top >= -1 && nb.left >= -1 && nb.bottom <= window.innerHeight + 1 && nb.right <= window.innerWidth + 1),
      box: box(nameEl),
      rowBox: box(row),
      // Clipped by its OWN box: .os-rail-row-name is nowrap/hidden/ellipsis, so
      // a cut tail shows up as scrollWidth past clientWidth.
      textOverflow: style ? style.textOverflow : null,
      clipped: Boolean(nameEl && nameEl.scrollWidth > nameEl.clientWidth + 1),
      scrollWidth: nameEl ? nameEl.scrollWidth : null,
      clientWidth: nameEl ? nameEl.clientWidth : null,
      // How far the name's box runs past the rail's own right edge. Reported, not
      // asserted: the floor is #1309's and the width is #1683's decision.
      nameBoxBeyondRailPx: nb && railBox ? round(Math.max(0, nb.right - railBox.right)) : null,
      fontPx: style ? Number.parseFloat(style.fontSize) : null,
      rowCentreHit,
      rowCentreHitTestable,
      nameStartHit,
      nameStartHitTestable,
    }
  })

  return {
    theme: document.documentElement.getAttribute('data-theme'),
    rootPx: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
    viewport: document.documentElement.getAttribute('data-viewport'),
    railPresent: Boolean(rail),
    railBox,
    railWidth: rail ? round(rail.getBoundingClientRect().width) : null,
    resizerBox: box(resizer),
    rowCount: rows.length,
    remoteIds: rows.map((r) => r.getAttribute('data-remote-id')),
    rendered: names.map((n) => n.name),
    distinctNames: new Set(names.map((n) => n.name)).size,
    devNameCount: names.filter((n) => (n.name || '').includes(${JSON.stringify(DEV_SUFFIX)})).length,
    names,
    documentScrollWidth: document.documentElement.scrollWidth,
    documentScrollHeight: document.documentElement.scrollHeight,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
  }
})()
`

const failures = []
function fail(caseName, line) {
  failures.push(`[${caseName}] ${line}`)
}

async function main() {
  rmSync(TMP, { recursive: true, force: true })
  mkdirSync(TMP, { recursive: true })
  mkdirSync(SHOTS, { recursive: true })
  writeFileSync(join(TMP, 'probe.tsx'), PROBE_TSX)
  writeFileSync(join(TMP, 'index.html'), PROBE_HTML)

  await build({
    root: FRONTEND,
    // The APP's config, so this harness can never drift from the app's own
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

  const served = join(OUT, '.remote-rail-row-probe')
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
      const page = await browser.newPage({ viewport: c.viewport })
      const errors = []
      page.on('pageerror', (e) => errors.push(String(e)))
      page.on('console', (m) => {
        if (m.type() === 'error') errors.push(`console: ${m.text()}`)
      })
      const qs = new URLSearchParams({
        payload: c.payload,
        narrow: c.narrow ? '1' : '0',
      })
      if (c.railWidthPx) qs.set('railWidth', String(c.railWidthPx))
      await page.goto(`http://127.0.0.1:${port}/.remote-rail-row-probe/index.html?${qs}`, {
        waitUntil: 'networkidle',
      })
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), c.theme)
      // The remote rows are the fixture; wait for the ids the payload declares,
      // so "two names were painted" cannot pass on one row and a spinner.
      const want = PAYLOADS[c.payload].data.map((r) => r.id)
      await page.waitForFunction(
        (ids) => ids.every((id) => document.querySelector('[data-remote-id="' + id + '"]')),
        want,
        { timeout: 15000 },
      )
      await page.evaluate((rootPx) => {
        document.documentElement.style.fontSize = `${rootPx}px`
      }, c.rootPx)
      if (c.railWidthPx) {
        await page.addStyleTag({
          content: `[data-testid="os-agent-rail"] { width: ${c.railWidthPx}px !important; }`,
        })
      }
      await page.waitForTimeout(200)

      const measured = await page.evaluate(MEASURE)

      // The dark hero capture #1752 asks for: BOTH labels in one image, taken in
      // the configuration an operator would screenshot — the normal text size,
      // once per rail configuration. Only ever the dual case.
      if (c.theme === 'dark' && c.payload === 'dual' && c.rootPx === 16) {
        const file = join(SHOTS, `remote-rail-row-1752-${c.railKey}.png`)
        await page.screenshot({ path: file })
        shots.push({ file, bytes: statSync(file).size, railKey: c.railKey })
      }

      results.push({
        case: c.label,
        railKey: c.railKey,
        theme: c.theme,
        wantRootPx: c.rootPx,
        wantNarrow: c.narrow,
        wantRailWidthPx: c.railWidthPx,
        payload: c.payload,
        ...measured,
        pageErrors: errors,
      })
      await page.close()
    }
  } finally {
    await browser.close()
    http.close()
  }

  const cut = []
  const beyondRail = []
  for (const r of results) {
    const expected = PAYLOADS[r.payload].names

    if (r.pageErrors.length) fail(r.case, `page errors: ${r.pageErrors.join(' | ')}`)
    if (!r.railPresent) {
      fail(r.case, 'the rail did not mount — this case measured nothing')
      continue
    }
    // A fixture that did not load is a harness that measured the wrong rail.
    if (r.rowCount !== expected.length) {
      fail(
        r.case,
        `expected ${expected.length} remote row(s) for the ${r.payload} payload, the rail painted ${r.rowCount} (${JSON.stringify(r.remoteIds)})`,
      )
      continue
    }
    // A harness that swept 16px four times would report PASS having measured
    // nothing, so the observed root is compared with the one this case asked for.
    if (Math.abs(r.rootPx - r.wantRootPx) > 0.5) {
      fail(
        r.case,
        `this case asked for a ${r.wantRootPx}px root and measured ${r.rootPx}px — the text scale was not applied`,
      )
    }
    if (r.viewport !== (r.wantNarrow ? 'mobile' : null)) {
      fail(
        r.case,
        `this case asked for ${r.wantNarrow ? 'data-viewport=mobile' : 'no mobile viewport attribute'} and the document says ${JSON.stringify(r.viewport)} — the rail was mounted in the wrong configuration`,
      )
    }
    if (r.wantRailWidthPx !== null && Math.abs(r.railWidth - r.wantRailWidthPx) > 1) {
      fail(
        r.case,
        `this case asked for a ${r.wantRailWidthPx}px rail and the rail measured ${r.railWidth}px — the width dimension was not applied`,
      )
    }
    if (r.rendered.join(' | ') !== expected.join(' | ')) {
      fail(
        r.case,
        `painted names ${JSON.stringify(r.rendered)}, expected ${JSON.stringify(expected)} — the rail is not showing what the operator named`,
      )
    }
    if (new Set(r.rendered).size !== r.rendered.length) {
      fail(
        r.case,
        `the ${r.payload} payload painted two IDENTICAL names ${JSON.stringify(r.rendered)} — two instances of one kind read as one row`,
      )
    }

    for (const n of r.names) {
      const which = JSON.stringify(n.name)
      if (!n.visible) fail(r.case, `name ${which} is painted with visibility/opacity hiding it`)
      if (!n.inViewport) fail(r.case, `name ${which} is laid out outside the viewport: ${JSON.stringify(n.box)}`)
      if (n.fontPx === null || n.fontPx < 12) {
        fail(r.case, `name ${which} renders at ${n.fontPx}px, below the 12px floor`)
      }
      if (!n.rowCentreHitTestable) {
        fail(
          r.case,
          `row ${n.remoteId} is not hit-testable at its own centre (elementFromPoint resolved to ${n.rowCentreHit}) — the remote cannot be opened by clicking the name the operator reads. ` +
            `row box ${JSON.stringify(n.rowBox)}, resizer ${JSON.stringify(r.resizerBox)}`,
        )
      }
      if (!n.nameStartHitTestable) {
        fail(
          r.case,
          `name ${which} has its first pixel column painted over (elementFromPoint resolved to ${n.nameStartHit}) — the start of the name is not readable or clickable. ` +
            `name box ${JSON.stringify(n.box)}, resizer ${JSON.stringify(r.resizerBox)}`,
        )
      }
      // #1880's contract, checked whether or not this row was cut: the FULL name
      // stays reachable through the row's own accessible name.
      if ((n.name || '').includes(DEV_SUFFIX)) {
        const full = (n.accessibleName || '').replace(/\s*\(remote\)\s*$/, '')
        if (!full.includes(DEV_SUFFIX)) {
          fail(
            r.case,
            `the ${DEV_SUFFIX} row's accessible name is ${JSON.stringify(n.accessibleName)} — the suffix is unreachable from the row itself`,
          )
        }
      }
      if (n.clipped) cut.push(`${r.case} ${which} (scrollWidth ${n.scrollWidth} > clientWidth ${n.clientWidth})`)
      if (n.nameBoxBeyondRailPx > 0) {
        beyondRail.push(
          `${r.case} ${which} (+${n.nameBoxBeyondRailPx}px past a ${r.railWidth}px rail)`,
        )
      }
    }

    // The single-remote constraint, measured rather than argued from a fallback.
    if (r.payload === 'single') {
      if (r.devNameCount !== 0) {
        fail(
          r.case,
          `a single-remote payload painted ${r.devNameCount} name(s) carrying "${DEV_SUFFIX}" — the suffix is forced, not the operator's`,
        )
      }
      if (r.rendered.length !== 1) {
        fail(r.case, `a single-remote payload painted ${r.rendered.length} rows`)
      }
    }
    if (r.payload === 'dual' && r.devNameCount !== 1) {
      fail(
        r.case,
        `expected exactly one row carrying "${DEV_SUFFIX}", found ${r.devNameCount} in ${JSON.stringify(r.rendered)}`,
      )
    }
    // A rail that made the document sideways-scrollable to show a name is a
    // layout failure, not a way of showing it.
    if (r.documentScrollWidth > r.innerWidth + 1) {
      fail(
        r.case,
        `the document scrolls sideways (${r.documentScrollWidth}px in a ${r.innerWidth}px viewport) — the names did not fit the rail`,
      )
    }
  }

  // The dark captures are the issue's criterion 4, so an empty file is not evidence.
  for (const s of shots) {
    if (s.bytes < 4096) fail('[capture]', `${s.file} is ${s.bytes} bytes — an empty capture is not evidence`)
  }
  if (shots.length !== RAILS.length) {
    fail('[capture]', `expected one dark-mode capture per rail configuration (${RAILS.length}), wrote ${shots.length}`)
  }

  if (failures.length) {
    console.error('\nFAIL')
    for (const line of failures) console.error(`  - ${line}`)
    process.exitCode = 1
    return
  }

  const note = (title, list) =>
    list.length
      ? `\n  ${title} (${list.length}): ${list.join('; ')}`
      : `\n  ${title}: none in any measured configuration.`
  console.log(
    `\nPASS: ${CASES.length} cases. With two remotes of one kind configured, the AGENTS rail paints two distinct ` +
      `names — ${JSON.stringify(PAYLOADS.dual.names)} — in both themes at 1.0x and 1.5x root, in a 112px rail, a ` +
      `256px rail and the phone drawer, each visible, inside the viewport, at or above the 12px floor, with the ` +
      `row hit-testable at its own centre and the first pixel column of the name hit-testable, and never making ` +
      `the document scroll sideways; the ${DEV_SUFFIX} suffix survives into the RENDERED text and stays reachable ` +
      `from the row's own accessible name; a single-remote payload paints exactly one row with no ${DEV_SUFFIX} ` +
      `anywhere; and ${shots.length} dark-mode capture(s) were written with both labels in them ` +
      `(${shots.map((s) => s.railKey).join(', ')}).` +
      note('Names ellipsised by their own box (#1880 declared cut; full name still in the row accessible name)', cut) +
      note('Name boxes running past the rail\'s right edge (#1309 rem floor vs the px detent; reported, not asserted)', beyondRail),
  )
}

try {
  await main()
} finally {
  rmSync(TMP, { recursive: true, force: true })
}