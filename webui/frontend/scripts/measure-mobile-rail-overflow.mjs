/**
 * Mobile rail overflow — the mobile rail's overflow, MEASURED.
 *
 * Why this is a real renderer and not a vitest file
 * --------------------------------------------------
 * Every property this gate exists for is a layout question, and jsdom has no
 * layout engine, so in it every box is zero-sized and every one of these reads
 * true or false for reasons that have nothing to do with the rail:
 *
 *   - whether the LAST unpinned row is reachable. That is `scrollTop` reaching
 *     its maximum and the row's rect landing inside the scrollport — two sums
 *     over laid-out boxes, and the scroller's `scrollHeight` is a number only a
 *     real engine produces.
 *   - whether the rail enlarged the page. `documentElement.scrollHeight` versus
 *     `innerHeight` is a document-level measurement, and the app sizes its shell
 *     from `--os-viewport-h` precisely because `h-screen` gets this wrong.
 *   - whether the More trigger is big enough to hit. 24px is WCAG 2.2's
 *     minimum; `getBoundingClientRect` is the only honest answer, and a class
 *     name is a claim about intent.
 *
 * WHAT IT MOUNTS
 * --------------
 * The app's own `AgentSidebar`, in the configuration a phone actually gets
 * (`open` + `narrow`, which is what `App.tsx` passes below 1024px), inside the
 * app's own `.os-app-viewport` shell with a header and a composer beside it, and
 * the app's own stylesheet through the app's own Vite + Tailwind + daisyUI
 * pipeline. So a class the harness measures is a class the app renders, and the
 * cascade it reads is the compiled one rather than the source text.
 *
 * Only the DATA is stubbed: twelve pins and eight unpinned rows, served by a
 * `fetch` that answers the rail's own feeds. That is the fixture the defect
 * needs — the bug is arithmetic (a pinned grid in flow, taller than the drawer)
 * and it needs a rail full enough for the arithmetic to bite.
 *
 * THE TWO TEXT SCALES
 * -------------------
 * 1.5x is a mainstream Android accessibility setting. A row sized in `rem` grows
 * by half there, and a pinned grid that overflows the drawer at 1.0x overflows it
 * far worse at 1.5x — so "reachable at one size" is not the claim; reachable at
 * both, in both themes, is. The root-size lever is faithful here because the
 * sheet resolves text through `rem` and daisyUI's `--text-*` tokens, both of
 * which read the root.
 *
 * WHAT IT CANNOT ANSWER
 * ---------------------
 * It cannot observe Chrome's URL bar or an OS keyboard. No headless engine
 * draws browser chrome, so the platform half of "does this fit on a phone" is
 * out of reach here and stays a claim about the DEVICE, not about this file.
 * The half it does measure — that the document does not grow past the viewport
 * and the rail's own scrollport is the thing that scrolls — is the half that
 * broke.
 *
 *   node scripts/measure-mobile-rail-overflow.mjs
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
const TMP = join(FRONTEND, '.mobile-rail-probe')
const OUT = join(TMP, 'build')

/**
 * 320x537 is not a round number on purpose: 536.9 was the `visualViewport.height`
 * a phone verifier measured, and the 0.1 rounds away. 320 is the narrowest
 * column the mobile band (`MOBILE_MAX_PX` = 639) has to survive, and 537px of
 * height is what a pinned grid plus a footer has to fit inside. Both are the
 * same numbers `measure-mobile-chrome-1917.mjs` sweeps, so a number in a report
 * means the same thing in both harnesses.
 */
const VIEWPORT = { width: 320, height: 537 }
const TEXT_SCALES = [1, 1.5]
const THEMES = ['dark', 'light']

/** WCAG 2.2 target size (minimum), and the size this change asks for. */
const MIN_HIT_PX = 24
const ASKED_HIT_PX = 44

/** The fixture. Twelve pins is six grid rows at two columns in a 16rem drawer. */
const PINS = Array.from({ length: 12 }, (_, i) => ({ id: `pinned-${i}`, name: `Pinned ${i}` }))
const ROWS = Array.from({ length: 8 }, (_, i) => ({
  agent_id: `row-${i}`,
  name: `Row ${i}`,
  kind: 'api',
  description: `Row ${i} description`,
}))

/** The rows the mobile More disclosure stands in for, by their real testids.
 *  Settings stays mounted outside the group, so it is not in this list. */
const CLUSTER_ROWS = [
  'os-rail-feedback-button',
  'os-rail-fleet-link',
  'rail-server-icon',
]

const PROBE_HTML = `<!doctype html>
<html lang="en" data-theme="dark">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>mobile rail overflow probe</title>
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

/**
 * The probe. `fetch` is the ONLY thing stubbed: the rail, its rows, its pinned
 * grid, its footer and the shell around it are the modules `App.tsx` imports.
 *
 * The two attributes the shell normally stamps are stamped here for the same
 * reason `App.tsx` stamps them — the rail's drawer classes and the footer's
 * mobile band key off them, and a probe that omitted them would be measuring a
 * configuration the app never produces.
 */
const PROBE_TSX = `
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../src/index.css'
import AgentSidebar from '../src/components/AgentSidebar'

const PINS = ${JSON.stringify(PINS)}
const ROWS = ${JSON.stringify(ROWS)}

// A well-formed empty payload for every feed the rail does not care about. The
// designs feed is the one that matters: it is the rail's fast seat list.
window.fetch = async (input) => {
  const url = String(input)
  if (url.includes('/v1/agents/designs')) {
    return json({ object: 'list', data: ROWS })
  }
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
function json(payload) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

// Seeded BEFORE the first render, because the rail reads the pinned store in a
// useState initializer. Setting it afterwards would mount an empty grid and the
// measurement would be of the wrong rail.
localStorage.setItem('swarm_pinned_agents', JSON.stringify(PINS))

document.documentElement.setAttribute('data-viewport', 'mobile')

const noop = () => undefined

/**
 * The shell is \`App.tsx\`'s own wrapper class, and the chat column beside the
 * drawer carries a header and a composer so "the rail did not enlarge the page"
 * has a real header and a real composer to be measured against — a claim about a
 * document with nothing in it would pass for the wrong reason.
 */
function Shell() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return (
    <QueryClientProvider client={client}>
      <div className="os-app-viewport flex min-h-0 flex-col bg-base-100 text-base-content">
        <div className="flex min-h-0 flex-1">
          <AgentSidebar open narrow onClose={noop} onOpenSearch={noop} />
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

const round = (n) => (n === null || n === undefined ? null : Math.round(n * 100) / 100)

/**
 * Everything this gate asserts, read in ONE pass in the page.
 *
 * The reachability question is asked by SENDING THE SCROLLPORT TO ITS END and
 * asking where the last row landed — not by comparing `scrollHeight` to
 * `clientHeight`, which would pass on a container whose content is clipped
 * rather than scrolled and says nothing about where the last row is.
 */
const MEASURE = `(async () => {
  const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  const box = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { top: round(r.top), bottom: round(r.bottom), left: round(r.left), right: round(r.right), w: round(r.width), h: round(r.height) }
  }
  const round = (n) => (n === null || n === undefined ? null : Math.round(n * 100) / 100)
  const byTestId = (id) => document.querySelector('[data-testid="' + id + '"]')

  const rail = byTestId('os-agent-rail')
  const scroller = byTestId('rail-agent-scroller')
  const grid = byTestId('agent-fav-grid')
  const more = byTestId('os-rail-footer-more')
  const footer = byTestId('sidebar-footer-container')
  const header = byTestId('probe-header')
  const composer = byTestId('probe-composer')

  const rows = [...document.querySelectorAll('[data-rail-id]')]
  const lastRow = rows[rows.length - 1] || null

  const scrollerBox = box(scroller)
  const overflowPx = scroller ? round(scroller.scrollHeight - scroller.clientHeight) : null
  const gridInsideScroller = Boolean(scroller && grid && scroller.contains(grid))

  // Send the scrollport to its end, the way an operator's thumb would, then ask
  // where the last row ended up.
  if (scroller) scroller.scrollTop = scroller.scrollHeight
  await frame()
  const scrollTop = scroller ? round(scroller.scrollTop) : null
  const scrollMax = scroller ? round(scroller.scrollHeight - scroller.clientHeight) : null
  const lastRowBox = box(lastRow)
  const lastRowInsideScroller =
    Boolean(lastRowBox && scrollerBox) &&
    lastRowBox.bottom <= scrollerBox.bottom + 1 &&
    lastRowBox.top >= scrollerBox.top - 1

  // And back to the top, so the disclosure's own measurements are not taken from
  // a scrolled scrollport.
  if (scroller) scroller.scrollTop = 0
  await frame()

  const clusterMounted = ${JSON.stringify(CLUSTER_ROWS)}.filter((id) => Boolean(byTestId(id)))

  return {
    rootFontSize: getComputedStyle(document.documentElement).fontSize,
    theme: document.documentElement.getAttribute('data-theme'),
    railWidth: rail ? round(rail.getBoundingClientRect().width) : null,
    railBox: box(rail),
    scrollerBox,
    footerBox: box(footer),
    headerBox: box(header),
    composerBox: box(composer),
    gridBox: box(grid),
    pinCount: document.querySelectorAll('[data-agent-id]').length,
    rowCount: rows.length,
    gridInsideScroller,
    overflowPx,
    scrollTop,
    scrollMax,
    lastRowBox,
    lastRowInsideScroller,
    morePresent: Boolean(more),
    moreExpanded: more ? more.getAttribute('aria-expanded') : null,
    moreAccessibleName: more ? (more.getAttribute('aria-label') || more.textContent || '').trim() : null,
    moreBox: box(more),
    moreMinHeight: more ? getComputedStyle(more).minHeight : null,
    clusterMounted,
    documentScrollHeight: round(document.documentElement.scrollHeight),
    bodyScrollHeight: round(document.body.scrollHeight),
    documentScrollWidth: round(document.documentElement.scrollWidth),
    innerHeight: round(window.innerHeight),
    innerWidth: round(window.innerWidth),
    bodyOverflowY: getComputedStyle(document.body).overflowY,
    scrollableElement: document.scrollingElement === document.documentElement ? 'documentElement' : 'other',
  }
})()
`

/** One measurement of the disclosure's own behaviour, after the first pass. */
const MEASURE_DISCLOSURE = `(async () => {
  const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  const round = (n) => (n === null || n === undefined ? null : Math.round(n * 100) / 100)
  const byTestId = (id) => document.querySelector('[data-testid="' + id + '"]')
  const box = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { top: round(r.top), bottom: round(r.bottom), w: round(r.width), h: round(r.height) }
  }
  const more = byTestId('os-rail-footer-more')
  const footer = byTestId('sidebar-footer-container')
  const out = {}

  // A rail with no trigger is a MEASURED failure, not a crash. Throwing here
  // would exit non-zero identically to a violated assertion, and
  // measureGateOutcome.mjs cannot tell those two apart: it would file the run
  // as NO MEASUREMENT, which claims even less about the rail than the evidence
  // in hand. So the absent control is reported, and the verdict below turns it
  // into a FAIL with the surrounding geometry attached.
  if (!more) {
    return {
      triggerAbsent: true,
      expandedAfterClick: null,
      settingsPresent: false,
      settingsBox: null,
      settingsInsideViewport: false,
      serverInsideViewport: false,
      footerBottomBeyondViewport: null,
      focusReturnedToTrigger: false,
      expandedAfterEscape: null,
      clusterMounted: ${JSON.stringify(CLUSTER_ROWS)}.filter((id) => Boolean(byTestId(id))),
      clusterMountedAfterEscape: [],
      footerBox: box(footer),
      footerScrollableBy: 0,
      footerScrollTop: 0,
      footerMaxScroll: 0,
      serverBox: box(byTestId('rail-server-icon')),
    }
  }
  out.triggerAbsent = false

  more.click()
  await frame()
  const settings = byTestId('os-rail-settings-button')
  out.expandedAfterClick = more ? more.getAttribute('aria-expanded') : null
  out.settingsPresent = Boolean(settings)
  out.clusterMounted = ${JSON.stringify(CLUSTER_ROWS)}.filter((id) => Boolean(byTestId(id)))

  // Settings is a reserved sibling below the popout. The cog must be fully
  // inside the viewport without scrolling. The cluster may scroll so the
  // hostname row stays reachable.
  const popout = document.querySelector('.os-rail-footer-popout')
  out.settingsBox = box(settings)
  out.settingsInsideViewport =
    Boolean(settings) &&
    settings.getBoundingClientRect().top >= -1 &&
    settings.getBoundingClientRect().bottom <= window.innerHeight + 1
  out.footerScrollableBy = round(popout ? popout.scrollHeight - popout.clientHeight : 0)
  if (popout) popout.scrollTop = popout.scrollHeight
  await frame()
  out.footerScrollTop = round(popout ? popout.scrollTop : 0)
  out.footerMaxScroll = out.footerScrollableBy
  out.footerBox = box(footer)
  out.footerBottomBeyondViewport = out.footerBox ? out.footerBox.bottom > window.innerHeight + 1 : null

  const server = byTestId('rail-server-icon')
  out.serverBox = box(server)
  const popoutBox = box(popout)
  const popoutBottom = popoutBox ? popoutBox.bottom : out.footerBox ? out.footerBox.bottom : 0
  out.serverInsideViewport =
    Boolean(server) &&
    server.getBoundingClientRect().bottom <= window.innerHeight + 1 &&
    server.getBoundingClientRect().bottom <= popoutBottom + 1

  // Escape, from the trigger itself — the gesture a keyboard user makes.
  if (footer) footer.scrollTop = 0
  more.focus()
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await frame()
  out.expandedAfterEscape = more ? more.getAttribute('aria-expanded') : null
  out.focusReturnedToTrigger = document.activeElement === more
  out.clusterMountedAfterEscape = ${JSON.stringify(CLUSTER_ROWS)}.filter((id) => Boolean(byTestId(id)))

  return out
})()
`

const failures = []
function fail(caseName, line) {
  failures.push(`${caseName}: ${line}`)
}

async function applyTextScale(page, scale) {
  await page.evaluate((s) => {
    document.documentElement.style.fontSize = s === 1 ? '' : `${16 * s}px`
  }, scale)
  await page.waitForTimeout(250)
}

async function main() {
  rmSync(TMP, { recursive: true, force: true })
  mkdirSync(TMP, { recursive: true })
  writeFileSync(join(TMP, 'probe.tsx'), PROBE_TSX)
  writeFileSync(join(TMP, 'index.html'), PROBE_HTML)

  await build({
    root: FRONTEND,
    // The APP's config, so this harness can never drift from the app's own React +
    // Tailwind + daisyUI pipeline.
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

  const served = join(OUT, '.mobile-rail-probe')
  if (!existsSync(join(served, 'index.html'))) {
    throw new Error(`probe build missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }

  const http = await serve(OUT)
  const port = http.address().port
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  const results = []
  try {
    for (const theme of THEMES) {
      for (const scale of TEXT_SCALES) {
        const caseName = `rail overflow ${theme} @${scale}x`
        const page = await browser.newPage({ viewport: VIEWPORT })
        const errors = []
        page.on('pageerror', (e) => errors.push(String(e)))
        await page.goto(`http://127.0.0.1:${port}/.mobile-rail-probe/index.html`, {
          waitUntil: 'networkidle',
        })
        await page.evaluate((t) => {
          document.documentElement.setAttribute('data-theme', t)
        }, theme)
        // The rail is present before it has seats; the rows are the fixture.
        await page.waitForSelector('[data-testid="rail-agent-scroller"]', { state: 'attached' })
        await page.waitForFunction(() => document.querySelectorAll('[data-rail-id]').length >= 8)
        await applyTextScale(page, scale)

        const first = await page.evaluate(MEASURE)
        const second = await page.evaluate(MEASURE_DISCLOSURE)
        results.push({ case: caseName, textScale: scale, ...first, disclosure: second, pageErrors: errors })
        await page.close()
      }
    }
  } finally {
    await browser.close()
    http.close()
  }

  for (const r of results) {
    // A fixture that did not load is a harness that measured the wrong rail.
    if (r.pinCount < PINS.length) {
      fail(r.case, `only ${r.pinCount} pin tile(s) rendered for ${PINS.length} seeded pins — the fixture did not load`)
    }
    if (r.rowCount < 8) {
      fail(r.case, `only ${r.rowCount} unpinned row(s) rendered for 8 seeded rows — the fixture did not load`)
    }
    if (r.pageErrors.length) {
      fail(r.case, `page errors: ${r.pageErrors.join(' | ')}`)
    }

    // ── the defect itself ────────────────────────────────────────────────
    if (!r.gridInsideScroller) {
      fail(
        r.case,
        'the pinned grid is NOT inside the agent list scroller: it is in flow beside it, so a pin grid taller than the drawer starves the scroller to zero height and the unpinned rows become unreachable',
      )
    }
    if (!(r.overflowPx > 0)) {
      fail(
        r.case,
        `the scroller does not overflow (scrollHeight - clientHeight = ${r.overflowPx}px) with ${r.pinCount} pins and ${r.rowCount} rows — either the fixture is too small or the content is being clipped instead of scrolled`,
      )
    }
    if (r.scrollTop === null || (r.scrollMax > 0 && r.scrollTop < r.scrollMax - 1)) {
      fail(r.case, `the scroller would not travel to its end (scrollTop=${r.scrollTop}, max=${r.scrollMax}) — the list is not scrollable`)
    }
    if (!r.lastRowInsideScroller) {
      fail(
        r.case,
        `the last unpinned row is not inside the scrollport after scrolling to the end (row ${JSON.stringify(r.lastRowBox)}, scroller ${JSON.stringify(r.scrollerBox)})`,
      )
    }

    // ── the disclosure ───────────────────────────────────────────────────
    if (!r.morePresent) {
      fail(r.case, 'no More trigger in the footer on the mobile tier — the icons are not behind a disclosure')
    } else {
      if (r.clusterMounted.length) {
        fail(
          r.case,
          `${r.clusterMounted.length} collapsed row(s) are still in the DOM while More is closed (${r.clusterMounted.join(', ')}) — a hidden control is still a tab stop`,
        )
      }
      const h = r.moreBox?.h ?? 0
      const w = r.moreBox?.w ?? 0
      if (h < MIN_HIT_PX || w < MIN_HIT_PX) {
        fail(r.case, `the More trigger measures ${w}x${h}px — under the ${MIN_HIT_PX}px WCAG 2.2 minimum`)
      }
      if (!r.moreAccessibleName) {
        fail(r.case, 'the More trigger has no accessible name')
      }
    }

    const d = r.disclosure
    if (d.triggerAbsent) {
      // Already recorded once, with the placement reasoning; the rest of the
      // disclosure contract cannot be exercised without a trigger and saying so
      // five more times would bury the one fact that matters.
      continue
    }
    if (d.expandedAfterClick !== 'true') {
      fail(r.case, `pressing More did not set aria-expanded=true (got ${d.expandedAfterClick})`)
    }
    if (!d.settingsPresent) {
      fail(r.case, 'Settings did not come back when More was pressed — the disclosure is not reversible')
    }
    if (d.clusterMounted.length < CLUSTER_ROWS.length) {
      fail(
        r.case,
        `only ${d.clusterMounted.length}/${CLUSTER_ROWS.length} footer rows came back (${d.clusterMounted.join(', ')})`,
      )
    }
    if (d.settingsBox && d.settingsBox.h < MIN_HIT_PX) {
      fail(r.case, `the revealed Settings control measures ${d.settingsBox.w}x${d.settingsBox.h}px`)
    }
    // A menu taller than the space it was given is allowed to scroll — what is
    // NOT allowed is a menu that cannot be taken there, which is how the last
    // action ends up outside the drawer with nothing to reach it.
    if ((d.footerScrollableBy ?? 0) > 0 && (d.footerScrollTop ?? 0) < (d.footerMaxScroll ?? 0) - 1) {
      fail(
        r.case,
        `the open footer overflows by ${d.footerScrollableBy}px and will not travel to its end (scrollTop=${d.footerScrollTop}, max=${d.footerMaxScroll})`,
      )
    }
    if (!d.settingsInsideViewport) {
      fail(
        r.case,
        `Settings is not fully inside the viewport ${JSON.stringify(d.settingsBox)} vs height ${r.innerHeight} — the cog must stay painted with safe-area padding`,
      )
    }
    if (!d.serverInsideViewport) {
      fail(
        r.case,
        `the hostname row's bottom (${d.serverBox?.bottom}px) is past the footer's own bottom (${d.footerBox?.bottom}px) once the menu is open and scrolled to its end`,
      )
    }
    if (d.footerBottomBeyondViewport) {
      fail(
        r.case,
        `the footer's bottom (${d.footerBox?.bottom}px) is past the viewport (${r.innerHeight}px) with the menu open — the rail's chrome overflows the drawer`,
      )
    }
    if (d.expandedAfterEscape !== 'false') {
      fail(r.case, `Escape did not close the disclosure (aria-expanded=${d.expandedAfterEscape})`)
    }
    if (!d.focusReturnedToTrigger) {
      fail(r.case, 'Escape closed the disclosure without returning focus to the trigger')
    }
    if (d.clusterMountedAfterEscape.length) {
      fail(
        r.case,
        `${d.clusterMountedAfterEscape.length} row(s) stayed mounted after Escape closed the menu`,
      )
    }

    // ── the document ─────────────────────────────────────────────────────
    if (r.documentScrollHeight > r.innerHeight + 1) {
      fail(
        r.case,
        `the document is ${r.documentScrollHeight - r.innerHeight}px taller than the viewport (${r.documentScrollHeight} vs ${r.innerHeight}) — the rail grew the page`,
      )
    }
    if (r.documentScrollWidth > r.innerWidth + 1) {
      fail(r.case, `the document scrolls horizontally (${r.documentScrollWidth} vs ${r.innerWidth})`)
    }
    if (r.composerBox && r.composerBox.bottom > r.innerHeight + 1) {
      fail(
        r.case,
        `the composer's bottom (${r.composerBox.bottom}px) is past the viewport (${r.innerHeight}px) — the rail pushed the composer off-screen`,
      )
    }
    if (r.headerBox && r.headerBox.bottom > r.innerHeight + 1) {
      fail(r.case, `the header's bottom (${r.headerBox.bottom}px) is past the viewport`)
    }
  }

  // The measurements are printed BEFORE the verdict, always. A gate that only
  // speaks when it fails leaves the passing run with no numbers in it, and the
  // numbers are the point: "the last row was reachable with 372px of scroll" and
  // "with 1px of scroll" are both PASS and mean completely different amounts of
  // headroom on a phone.
  console.log(
    `\nmeasure-mobile-rail-overflow — ${VIEWPORT.width}x${VIEWPORT.height} viewport, ` +
      `${PINS.length} pins, ${ROWS.length} unpinned rows`,
  )
  for (const r of results) {
    const d = r.disclosure
    console.log(
      `  ${r.case.padEnd(24)} root=${String(r.rootFontSize).padStart(6)}  rail=${r.railWidth}px  ` +
        `railBox=${r.railBox?.h}px  scroller=${r.scrollerBox?.h}px (+${r.overflowPx}px)  ` +
        `footer=${r.footerBox?.h}px@${r.footerBox?.top}  hidden=${r.clusterMounted.length}  ` +
        `more=${r.moreBox?.w}x${r.moreBox?.h}px min:${r.moreMinHeight}  ` +
        `settings=${d.settingsBox?.w}x${d.settingsBox?.h}px@${d.settingsBox?.top}  ` +
        `server@${d.serverBox?.top}  footerScroll=+${d.footerScrollableBy}→${d.footerScrollTop}  doc=${r.documentScrollHeight}/${r.innerHeight}  ` +
        `esc=${d.expandedAfterEscape} focusBack=${d.focusReturnedToTrigger}`,
    )
  }

  if (failures.length) {
    console.error('\nFAIL')
    for (const line of failures) console.error(`  - ${line}`)
    process.exitCode = 1
    return
  }

  console.log(`\nPASS — ${VIEWPORT.width}x${VIEWPORT.height} viewport, ${TEXT_SCALES.join('x and ')}x text, ${THEMES.join(' and ')} themes, ${PINS.length} pins and ${ROWS.length} unpinned rows`)
}

await main()