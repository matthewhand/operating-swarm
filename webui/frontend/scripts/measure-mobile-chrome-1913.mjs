/**
 * The delayed chrome reveal, MEASURED.
 *
 * Why this file is a real renderer and not a vitest file
 * ------------------------------------------------------
 * jsdom has no layout engine and no compositor, so every box in it is
 * zero-sized. That makes the two properties the delayed reveal turns on
 * invisible to jsdom, and they are the two it exists to decide:
 *
 *   - whether the reveal band is a real share of the reading SURFACE. The band
 *     is a fraction of the transcript's own `clientHeight`, so the only honest
 *     reading of it is against the height a renderer actually gave the pane —
 *     not a constant the source happens to multiply by.
 *   - whether `overscroll-behavior: contain` survives into the COMPUTED value.
 *     Reading it from the file proves the declaration was typed; reading it from
 *     the engine proves a later rule did not undo it in a cascade, which is the
 *     failure a file read cannot see.
 *
 * THE TWO TEXT SCALES ARE THE POINT
 * ---------------------------------
 * 1.5x is a mainstream Android accessibility setting and nothing upstream will
 * ever run it. A band tuned against a pane measured at 1.0x may be a different
 * share of the surface at 1.5x, because the pane IS the denominator and it
 * shrinks as the root size grows — measured, 432px of pane at 1.0x and 380px at
 * 1.5x on the same viewport. Every geometric gate below therefore runs at BOTH
 * scales, in the same process, and the band is printed either way so the numbers
 * are attributable.
 *
 * HOW 1.5x IS APPLIED, AND WHY IT IS FAITHFUL
 * --------------------------------------------
 * An OS-level `font_scale` does not reach web text: the on-device measurement
 * recorded 1.59994 (16/10) before and after setting the device scale to 2.0, so
 * there is no free OS-level large-text test, so the setting is emulated with
 * `html { font-size: 24px }`, and that is faithful here: no `font-size`
 * declaration in the app's own stylesheets is an absolute pixel size. They are
 * `rem`, a daisyUI `--text-*` token, `em` on top of one of those, or `0` on an
 * `sr-only` label — every one of which resolves against the root size, directly
 * or through a parent that does. So the root-size lever reaches the same text a
 * user at 1.5x would get, and this harness applies it as an inline style on
 * `<html>` after load, which is a stronger test than a stylesheet override would
 * be: it re-resolves every `rem` in the compiled cascade.
 *
 * WHAT THIS HARNESS CANNOT ANSWER, STATED PLAINLY
 * -----------------------------------------------
 * It cannot observe Chrome's URL bar. No headless engine draws browser chrome,
 * so "the platform's own reveal" is asserted where it is actually decided — on
 * the computed `overscroll-behavior` and on the position band — and both are read
 * here as RESOLVED values. The genuine on-device half is the measurement quoted
 * in the module header, and it is a claim about the DEVICE, not about this file.
 *
 *   node scripts/measure-mobile-chrome-1913.mjs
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
const TMP = join(FRONTEND, '.mobile-chrome-probe')
const OUT = join(TMP, 'build')

/**
 * The viewport the phone verifier measured on, and the two text scales.
 *
 * 320x537 is not a round number on purpose: 536.9 was the measured
 * `visualViewport.height` on the device, and the 0.1 rounds away. 639 is the
 * mobile breakpoint's ceiling, so this sits inside it rather than on it.
 */
const VIEWPORT = { width: 320, height: 537 }
const TEXT_SCALES = [1, 1.5]
const THEMES = ['dark', 'light']

/** Share of the pane the band must be a real fraction of. 24px was 4.5%. */
const MIN_BAND_SHARE = 0.15

/**
 * The probe. It mounts the app's own stylesheet and the app's own components —
 * `ChatHeader` — rather than a hand-written copy of their markup, so a class the
 * harness measures is a class the app renders. `fetch` is stubbed to an empty,
 * well-formed payload so the mount is deterministic with no backend.
 */
const PROBE_TSX = `
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Folder, PanelLeft, Pencil, Server, Settings, SlidersHorizontal } from 'lucide-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../src/index.css'
import AgentAvatar from '../src/components/AgentAvatar'
import { AuxActivityIndicator } from '../src/components/AuxActivityIndicator'
import { ComputerControlStub } from '../src/components/ComputerControlStub'
import GroupAvatar from '../src/components/GroupAvatar'
import { OPEN_SETTINGS_EVENT } from '../src/components/settings/kernel'
import ThemeToggle from '../src/components/ThemeToggle'
import { ChatHeader } from '../src/features/chat/ChatHeader'
import { chromeRevealBandPx } from '../src/features/chat/mobileChromeReveal'
import { roleCssClass } from '../src/lib/agentRoles'

window.fetch = async () =>
  new Response(JSON.stringify({ object: 'list', data: [], results: [], profiles: [] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })

/** The class the app root mounts (src/App.tsx). */
const shell = (children) => (
  <div className="os-app-viewport flex min-h-0 flex-col bg-base-100 text-base-content">
    {children}
  </div>
)

const MESSAGES = Array.from({ length: 40 }, (_, i) => (
  <div className="chat chat-start" key={i}>
    <div className="chat-bubble">transcript message {i}</div>
  </div>
))

function HeaderState({ hidden }) {
  return (
    <div className="os-chat flex min-h-0 w-full flex-col">
      <ChatHeader
        AgentAvatar={AgentAvatar}
        GroupAvatar={GroupAvatar}
        AuxActivityIndicator={AuxActivityIndicator}
        ComputerControlStub={ComputerControlStub}
        ThemeToggle={ThemeToggle}
        Settings={Settings}
        Pencil={Pencil}
        Folder={Folder}
        SlidersHorizontal={SlidersHorizontal}
        Server={Server}
        PanelLeft={PanelLeft}
        OPEN_SETTINGS_EVENT={OPEN_SETTINGS_EVENT}
        roleCssClass={roleCssClass}
        activeChatAgentId="codey"
        headerFaceAgentId="codey"
        selectedBlueprint="codey"
        selectedAgentName="Codey"
        selectedAgent={{ id: 'codey', name: 'Codey', kind: 'api' }}
        agentKind="api"
        showHeaderRole={false}
        headerRole=""
        headerRoleLabel=""
        workspaceSubtitle=""
        workspaceFolderEditable
        allPaletteAgents={[{ id: 'codey', label: 'Codey', kind: 'api', provider: 'api' }]}
        navbarCapabilities={{
          agents: { enabled: true, reason: '' },
          sessions: { enabled: false, reason: 'no session backend in this harness' },
        }}
        hideUnsupportedSessionPicker
        showEmptyRemoteChrome={false}
        auxTasks={[]}
        requestAuxCancel={() => undefined}
        wsRef={{ current: null }}
        setSearchParams={() => undefined}
        setGenerationsOpen={() => undefined}
        openAgentEditor={() => undefined}
        openRail={() => undefined}
        openSettingsSheet={() => undefined}
        navigateToPaletteAgent={() => undefined}
        railOpen={false}
        railSide="left"
        narrow={true}
        isWorking={false}
        mobileHeaderHidden={hidden}
      />
      <div
        className="os-chat-transcript min-h-0 flex-1 space-y-1 overflow-y-auto px-2 py-3 flex flex-col"
        data-testid="probe-transcript"
      >
        {MESSAGES}
      </div>
      <div id="probe-composer" className="border-t border-base-300 p-3">composer</div>
    </div>
  )
}

const params = new URLSearchParams(window.location.search)
const hidden = params.get('hidden') === 'true'

// The measurement function reads the band state off the body rather than
// re-parsing the query, so the page and the reader cannot disagree about which
// state is on screen. Set before the first paint, so the initial layout is the
// measured one.
document.body.dataset.band = hidden ? 'retracted' : 'shown'

// The reveal band, as the APP computes it. The measurement below reads the pane's
// real clientHeight and hands it to the app's own band function, rather than
// multiplying a copy of the fraction here: a harness asserting its own constant
// against its own constant cannot go red, and a re-tune of the real fraction
// would leave it green.
window.__probeBand = (clientHeight) => chromeRevealBandPx(clientHeight)

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {shell(<HeaderState hidden={hidden} />)}
    </QueryClientProvider>
  </StrictMode>,
)
`

const PROBE_HTML = `<!doctype html>
<html lang="en" data-theme="dark">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>mobile chrome probe</title>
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
 * Read the layout facts out of the live page. Runs INSIDE the page:
 * `getComputedStyle` and `getBoundingClientRect` are the only things that
 * resolve a cascade and a box.
 */
const MEASURE = `
(() => {
  const round = (n) => (n === null || n === undefined ? null : +Number(n).toFixed(2))
  const rect = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: round(r.x), y: round(r.y), w: round(r.width), h: round(r.height), bottom: round(r.bottom), right: round(r.right) }
  }
  const band = document.body.dataset.band
  const transcript = document.querySelector('[data-testid="probe-transcript"]')
  const header = document.querySelector('.os-chat-header')
  const composer = document.getElementById('probe-composer')
  const root = getComputedStyle(document.documentElement)
  const headerStyle = header ? getComputedStyle(header) : null
  const transcriptStyle = transcript ? getComputedStyle(transcript) : null

  // The reveal band is a FRACTION of the pane, and the fraction belongs to the
  // APP. So the number below is the app's own band function handed the browser's
  // own clientHeight — the two halves of the claim, neither of which the harness
  // gets to choose.
  const pane = transcript ? transcript.clientHeight : null
  const revealBand = pane === null || !window.__probeBand ? null : window.__probeBand(pane)

  return {
    // --- environment, so every number below is attributable ------------------
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    rootFontSize: root.fontSize,
    docScrollHeight: document.documentElement.scrollHeight,
    docClientHeight: document.documentElement.clientHeight,
    // --- the band ------------------------------------------------------------
    band,
    overscrollBehaviorY: transcriptStyle ? transcriptStyle.overscrollBehaviorY : null,
    overscrollBehaviorX: transcriptStyle ? transcriptStyle.overscrollBehaviorX : null,
    overflowY: transcriptStyle ? transcriptStyle.overflowY : null,
    paneHeight: pane,
    transcriptScrollHeight: transcript ? transcript.scrollHeight : null,
    revealBandPx: revealBand,
    revealBandShareOfPane: pane ? round(revealBand / pane) : null,
    // --- the chrome band -----------------------------------------------------
    headerHeight: header ? round(header.getBoundingClientRect().height) : null,
    headerRect: rect(header),
    headerOpacity: headerStyle ? headerStyle.opacity : null,
    headerPointerEvents: headerStyle ? headerStyle.pointerEvents : null,
    transcriptRect: rect(transcript),
    // The immersive claim: with the band retracted, the transcript's top edge is
    // the PANE's top edge — nothing of the band is left showing.
    transcriptTopGap: transcript && header
      ? round(transcript.getBoundingClientRect().top - header.parentElement.getBoundingClientRect().top)
      : null,
    composerRect: rect(composer),
  }
})()
`

/** Apply the root-size lever for a text scale, and wait for the reflow. */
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

  const served = join(OUT, '.mobile-chrome-probe')
  if (!existsSync(join(served, 'index.html'))) {
    throw new Error(`probe build missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }

  const http = await serve(OUT)
  const port = http.address().port
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  const results = []
  try {
    for (const scale of TEXT_SCALES) {
      for (const [caseName, hidden] of [['band shown', false], ['band retracted', true]]) {
        const page = await browser.newPage({ viewport: VIEWPORT })
        const errors = []
        page.on('pageerror', (e) => errors.push(String(e)))
        await page.goto(
          `http://127.0.0.1:${port}/.mobile-chrome-probe/index.html?hidden=${hidden}`,
          { waitUntil: 'networkidle' },
        )
        await page.waitForSelector('.os-chat-header')
        // BOTH themes. A geometry claim verified on one theme is a claim about
        // half the product, and the band is a glass surface over the transcript.
        for (const theme of THEMES) {
          await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme)
          await page.waitForTimeout(120)
          await applyTextScale(page, scale)
          results.push({
            case: `${caseName} @${scale}x ${theme}`,
            textScale: scale,
            theme,
            ...(await page.evaluate(MEASURE)),
            pageErrors: errors,
          })
        }
        await page.close()
      }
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

    // The band must be a real share of the pane, at BOTH text scales. This reads
    // the APP's band function against the pane the renderer actually produced, so
    // it is a cross-check between two halves neither of which this file owns. A
    // fixed 24px on this pane is 4.5% — the number the change is about.
    if (r.revealBandPx === null) {
      fail(r.case, 'the app band function was not reachable from the probe, so the band was never measured')
    } else if (r.revealBandShareOfPane !== null && r.revealBandShareOfPane < MIN_BAND_SHARE) {
      fail(
        r.case,
        `the app's reveal band is ${(r.revealBandShareOfPane * 100).toFixed(1)}% of the ${r.paneHeight}px pane (${r.revealBandPx}px) — too small to be a delay`,
      )
    }

    // The transcript must not hand its overscroll to the document. This is the one
    // declaration that stops Chrome's own URL bar from being summoned, and it is
    // asserted on the COMPUTED value so a later rule cannot undo it silently.
    if (r.overscrollBehaviorY !== 'contain') {
      fail(
        r.case,
        `the transcript's block-axis overscroll is ${JSON.stringify(r.overscrollBehaviorY)}, not "contain" — a pull past its top chains to the document and Chrome re-expands its chrome`,
      )
    }
    // The pane has to be an actual scroller for `contain` to mean anything: the
    // chain is a property of the scroller that is at its edge.
    if (r.overflowY !== 'auto' && r.overflowY !== 'scroll') {
      fail(
        r.case,
        `the transcript's overflow-y is ${JSON.stringify(r.overflowY)}, so it is not the scroller and containing its overscroll asserts nothing`,
      )
    }
    if (!r.transcriptScrollHeight || !r.paneHeight || r.transcriptScrollHeight <= r.paneHeight) {
      fail(
        r.case,
        `the transcript does not overflow its pane (scrollHeight ${r.transcriptScrollHeight} vs pane ${r.paneHeight}), so there is no scroll edge to contain`,
      )
    }
    // The shell is the screen, so the document never scrolls and the platform
    // reveal has nothing to track. This was the root cause before #1957.
    if (r.docScrollHeight > r.docClientHeight + 1) {
      fail(
        r.case,
        `the DOCUMENT scrolls (${r.docScrollHeight} > ${r.docClientHeight}) — the shell is not the visual viewport`,
      )
    }

    if (r.band === 'shown') {
      // The band is up: it must be a real, painted, interactive band.
      if (!r.headerHeight || r.headerHeight < 20) {
        fail(r.case, `the header band measures ${r.headerHeight}px — it is not painted`)
      }
      if (r.headerOpacity !== '1') fail(r.case, `the shown band has opacity ${r.headerOpacity}`)
      if (r.headerPointerEvents === 'none') fail(r.case, 'the shown band takes no pointer events')
      // …and it must not have left a hole: the transcript starts where the
      // band's parent starts, with the band above it.
      if (r.transcriptTopGap === null || r.transcriptTopGap < r.headerHeight - 1) {
        fail(
          r.case,
          `with the band shown the transcript starts ${r.transcriptTopGap}px down the pane, under a ${r.headerHeight}px band — the two overlap`,
        )
      }
      if (r.composerRect && r.composerRect.bottom > r.innerHeight + 1) {
        fail(
          r.case,
          `the composer's bottom is at ${r.composerRect.bottom}px, under the ${r.innerHeight}px viewport — it is behind the platform chrome`,
        )
      }
    }

    if (r.band === 'retracted') {
      // THE immersive claim, in a box: the band gives its height back, and the
      // transcript reaches the top of the pane with nothing left over.
      if (r.headerOpacity !== '0') fail(r.case, `the retracted band has opacity ${r.headerOpacity}, not 0`)
      if (r.headerPointerEvents !== 'none') {
        fail(
          r.case,
          `the retracted band still takes pointer events (${r.headerPointerEvents}) — it would eat a tap meant for the transcript`,
        )
      }
      if (r.transcriptTopGap === null || r.transcriptTopGap > 1) {
        fail(
          r.case,
          `with the band retracted the transcript still starts ${r.transcriptTopGap}px down the pane — the band did not give its height back`,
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

  console.log(`\nPASS — ${TEXT_SCALES.join('x and ')}x text, ${VIEWPORT.width}x${VIEWPORT.height} viewport`)
  for (const r of results) {
    console.log(
      `  ${r.case.padEnd(22)} root=${String(r.rootFontSize).padStart(6)}  pane=${String(r.paneHeight).padStart(4)}px  ` +
        `band=${String(r.revealBandPx).padStart(3)}px (${((r.revealBandShareOfPane ?? 0) * 100).toFixed(1)}% of pane)  ` +
        `overscroll-y=${r.overscrollBehaviorY}  header=${r.headerHeight}px`,
    )
  }
}

await main()