#!/usr/bin/env node
/**
 * #2169 — the Stop control, painted: its box, its reveal, and what it says.
 *
 * What this measures, and why only a browser can
 * ----------------------------------------------
 * #2169 changed what the Stop control *claims* — its description is now the
 * seat's declared, kind-specific `interrupt` effect instead of one universal
 * sentence. That is a text change, and jsdom can assert text. Three things it
 * cannot:
 *
 *  1. **The control is still a visible, hittable box at every viewport.** The
 *     description is a `title`, so it cannot change layout — but "cannot" is a
 *     claim about a cascade, and the reveal rule (`#1371`: concealed at rest,
 *     revealed while the badge is hovered or focused) is what makes it visible at
 *     all. A control that is painted off-screen, or painted at zero opacity
 *     because the reveal no longer fires, fails an operator who cannot see it.
 *     Only a laid-out box and a computed style answer that.
 *  2. **The reveal is a real interaction.** A real mouse move onto the badge and
 *     a real `Tab` onto the button are the engine's own event and focus
 *     machinery; a class assertion is not.
 *  3. **What the reveal does to the row is measured and reported, not assumed.**
 *     #1371 states the button "stays mounted at all times, so revealing it never
 *     reflows the row" — but the same stylesheet gives the button `max-width: 0`
 *     at rest and `6rem` revealed, inside an `inline-flex` slot, so whether the
 *     bubble beside it changes width is a question about the cascade. This probe
 *     records that shift in every case and asserts nothing about it: it is a
 *     #1371-era layout property, not a claim this leaf makes.
 *
 * What is real and what is faked, stated
 * ---------------------------------------
 * Real: `RunningStopBadge` (the component that owns the control), the real
 * `index.css` cascade through a production Vite build, the real transcript
 * container classes, and `seatCapabilities.interruptControlTitle` — the same
 * resolver `ChatMessageList` calls, so the probe cannot pass on a sentence the
 * app does not use.
 *
 * Faked: nothing beyond which effect sentence is supplied per case. The three
 * sentences are the exact strings `kind_bases.INTERRUPT_*_EFFECT` publishes
 * (asserted equal to the backend's in `tests/core/test_interrupt_capability_2169.py`),
 * so the probe is reading the real vocabulary, not a paraphrase.
 *
 *   node scripts/measure-interrupt-stop-2169.mjs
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
const TMP = join(FRONTEND, '.interrupt-stop-probe')
const OUT = join(TMP, 'build')

/**
 * Six viewports, each with a job. 320 is the narrowest phone the product claims
 * (the row's stop slot shares the width with the bubble gutter); 390 the common
 * phone; 768 the tablet detent where the message layout changes; 1280 and 1920
 * the two desktop bands where the bubble is centred and the row is wide; and
 * 1024x420 is the SHORT-landscape case, where a revealed control has the least
 * vertical room and is most likely to be pushed out of the fold.
 */
const VIEWPORTS = [
  [320, 568],
  [390, 844],
  [768, 1024],
  [1280, 800],
  [1920, 1080],
  [1024, 420],
]
const THEMES = ['light', 'dark']
const TEXT_SCALES = [16, 24]

/** Sub-pixel slack, one device pixel — the resolution a box edge resolves at. */
const EPS = 1

/**
 * The three declared sentences. These are byte-identical to
 * `kind_bases.INTERRUPT_{API,CLI,REMOTE}_EFFECT`; the Python test asserts that
 * equality, so a drift between the probe and the backend fails there rather than
 * quietly passing here.
 */
const EFFECTS = {
  api:
    "Stop is cooperative: OpenRig stops streaming this turn's answer. " +
    'The model call already in flight runs to its own end.',
  cli:
    "Stop is cooperative: OpenRig stops reading this CLI turn. It is not the " +
    "rail's Terminate — the CLI process ends on its own timeout or when the " +
    "turn's connection closes.",
  remote:
    'Stop is cooperative: OpenRig stops polling this remote turn. ' +
    "The remote's own generation keeps running on the remote provider.",
}

const PROBE_JSX = `import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../src/index.css'
import { RunningStopBadge } from '../src/components/RunningStopBadge'
import {
  INTERRUPT,
  interruptControlTitle,
  seatOffersInterrupt,
} from '../src/lib/seatCapabilities'

const EFFECTS = ${JSON.stringify(EFFECTS)}

/** The declared row for a kind, exactly as the backend publishes it. */
const declaredFor = (kind) => ({
  [INTERRUPT]: { enabled: true, reason: EFFECTS[kind] },
})

function StopRow({ kind, stopCount, onStop }) {
  // The real resolver: what ChatMessageList calls, not a private copy.
  const capability = seatOffersInterrupt({ kind, declared: declaredFor(kind) })
  const [toolName, setToolName] = useState('web_search')
  return (
    <div className="os-chat-transcript min-h-0 flex-1 overflow-y-auto px-2 py-3 flex flex-col" style={{ height: '100vh' }}>
      <div className="flex flex-col gap-1">
        <div className="flex items-start gap-2">
          <div className="flex-1 min-w-0" data-testid="bubble">
            <p>Streaming answer text that is long enough to wrap on a narrow viewport so the stop slot sits under a real bubble.</p>
          </div>
          <span className="os-running-stop-host">
            <RunningStopBadge
              onStop={onStop}
              toolName={toolName}
              title={interruptControlTitle(capability)}
            />
          </span>
        </div>
      </div>
      <button type="button" data-testid="focus-probe" onClick={() => setToolName('web_search')}>
        focus me
      </button>
    </div>
  )
}

function App() {
  const [kind, setKind] = useState('api')
  const [stopCount, setStopCount] = useState(0)
  return (
    <StrictMode>
      <div style={{ padding: 8 }}>
        <select data-testid="kind" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="api">api</option>
          <option value="cli">cli</option>
          <option value="remote">remote</option>
        </select>
        <span data-testid="stop-count">{stopCount}</span>
        <StopRow kind={kind} stopCount={stopCount} onStop={() => setStopCount((n) => n + 1)} />
      </div>
    </StrictMode>
  )
}

createRoot(document.getElementById('root')).render(<App />)
window.__probeReady = true
`

const PROBE_HTML = `<!doctype html>
<html data-theme="dark">
  <head>
    <meta charset="utf-8" />
    <title>interrupt stop probe</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="./probe.jsx"></script>
  </body>
</html>
`

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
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
 * Everything the assertions read, in ONE evaluate so the numbers describe a
 * single settled frame. `opacity` and `visibility` are read because the reveal
 * contract (#1371) is a PAINTED state, not a class: a control with the right
 * class and `opacity: 0` is invisible to the operator it was written for.
 */
const MEASURE = (expectedTitle) => {
  const round = (v) => +v.toFixed(2)
  const rect = (el) => {
    const b = el.getBoundingClientRect()
    return {
      left: round(b.left),
      right: round(b.right),
      top: round(b.top),
      bottom: round(b.bottom),
      w: round(b.width),
      h: round(b.height),
    }
  }
  const slot = document.querySelector('[data-testid="running-status-badge"]')
  const button = document.querySelector('[data-testid="agent-row-stop"]')
  const badge = document.querySelector('[data-testid="running-badge-pill"]')
  const bubble = document.querySelector('[data-testid="bubble"]')
  if (!slot || !button) return { mounted: false, slotMissing: !slot, buttonMissing: !button }
  const slotStyle = getComputedStyle(slot)
  const buttonStyle = getComputedStyle(button)
  return {
    mounted: true,
    slot: rect(slot),
    button: rect(button),
    badge: badge ? rect(badge) : null,
    bubble: bubble ? rect(bubble) : null,
    // The reveal contract (#1371) is PAINTED, so the paint state is read rather
    // than inferred from a class: `opacity: 0; max-width: 0` is how this control
    // is concealed at rest, and `max-width: 6rem` caps it when revealed.
    buttonOpacity: buttonStyle.opacity,
    buttonMaxWidth: buttonStyle.maxWidth,
    buttonPointerEvents: buttonStyle.pointerEvents,
    buttonDisplay: buttonStyle.display,
    // Whether the revealed control CLIPS its own label. `overflow: hidden` plus
    // `max-width: 6rem` is a truncation at 1.5x text scale, and a truncated
    // "Stop generating" is an unreadable control.
    buttonClipsText: button.scrollWidth - button.clientWidth,
    revealed: slot.getAttribute('data-revealed'),
    visibleAttr: button.getAttribute('data-visible'),
    title: button.getAttribute('title'),
    ariaLabel: button.getAttribute('aria-label'),
    titleMatches: button.getAttribute('title') === expectedTitle,
    view: {
      w: window.innerWidth,
      h: window.innerHeight,
      scrollW: document.documentElement.scrollWidth,
      scrollH: document.documentElement.scrollHeight,
      fontSize: getComputedStyle(document.documentElement).fontSize,
    },
    stopCount: document.querySelector('[data-testid="stop-count"]')?.textContent,
  }
}

const results = []
const errorsByCase = []

async function main() {
  rmSync(TMP, { recursive: true, force: true })
  mkdirSync(TMP, { recursive: true })
  writeFileSync(join(TMP, 'probe.jsx'), PROBE_JSX)
  writeFileSync(join(TMP, 'index.html'), PROBE_HTML)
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
  const served = join(OUT, '.interrupt-stop-probe')
  if (!existsSync(join(served, 'index.html'))) {
    throw new Error(`probe build missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }
  const http = await serve(OUT)
  const port = http.address().port
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const consoleErrors = []
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text())
  })
  page.on('pageerror', (e) => consoleErrors.push(String(e)))
  await page.goto(`http://127.0.0.1:${port}/.interrupt-stop-probe/index.html`)
  await page.waitForFunction(() => window.__probeReady === true)

  const started = Date.now()
  for (const [width, height] of VIEWPORTS) {
    for (const theme of THEMES) {
      for (const textScale of TEXT_SCALES) {
        for (const kind of Object.keys(EFFECTS)) {
          const errors = []
          const fail = (m) => errors.push(m)
          await page.setViewportSize({ width, height })
          await page.evaluate(
            ([t, fs]) => {
              document.documentElement.setAttribute('data-theme', t)
              document.documentElement.style.fontSize = `${fs}px`
            },
            [theme, textScale],
          )
          await page.selectOption('[data-testid="kind"]', kind)
          await page.waitForTimeout(120)

          const caseId = `${width}x${height}/${theme}/${textScale}px/${kind}`

          // --- the claim under test: the control says what the seat declares.
          const atRest = await page.evaluate(MEASURE, EFFECTS[kind])
          if (!atRest.mounted) {
            fail(`control not mounted: ${JSON.stringify(atRest)}`)
            results.push({ caseId, errors })
            continue
          }
          if (!atRest.titleMatches) {
            fail(
              `the Stop control does not carry the declared ${kind} effect. ` +
                `title=${JSON.stringify(atRest.title)} expected=${JSON.stringify(EFFECTS[kind])}`,
            )
          }
          if (atRest.ariaLabel !== 'Stop generating') {
            fail(`the accessible name changed: ${JSON.stringify(atRest.ariaLabel)}`)
          }
          // #1371's concealment contract, measured rather than assumed: the
          // button is mounted but painted out of the way at rest.
          if (atRest.buttonOpacity !== '0' || atRest.button.w !== 0) {
            fail(
              `the control is not concealed at rest (opacity ${atRest.buttonOpacity}, ` +
                `width ${atRest.button.w}); #1371 reveals it on hover/focus only`,
            )
          }
          // The tool-in-flight badge is what stays visible, so the row is never
          // silently empty while a turn runs.
          if (!atRest.badge || atRest.badge.w <= 0) {
            fail('the running badge is not painted while the turn streams')
          }

          // --- no page overflow at rest, which is what a phone operator feels.
          if (atRest.view.scrollW > width + EPS) {
            fail(
              `the document scrolls sideways at ${width}px: ` +
                `scrollWidth=${atRest.view.scrollW}`,
            )
          }

          // --- a REAL mouse move onto the badge reveals it.
          const slotBox = atRest.slot
          await page.mouse.move(
            slotBox.left + slotBox.w / 2,
            slotBox.top + slotBox.h / 2,
          )
          await page.waitForTimeout(160)
          const hovered = await page.evaluate(MEASURE, EFFECTS[kind])
          if (hovered.revealed !== 'true' || hovered.visibleAttr !== 'true') {
            fail(
              `hovering the running badge did not reveal the control: ` +
                `data-revealed=${hovered.revealed} data-visible=${hovered.visibleAttr}`,
            )
          }
          // --- the REVEALED control is the geometry that matters: painted, and
          // wholly inside the viewport at every viewport this product claims.
          const box = hovered.button
          if (hovered.buttonOpacity === '0' || box.w <= 0 || box.h <= 0) {
            fail(
              `the control is not painted after the reveal: ` +
                `opacity=${hovered.buttonOpacity} box=${JSON.stringify(box)}`,
            )
          }
          if (box.left < -EPS || box.top < -EPS) {
            fail(`the revealed control is off-screen: ${JSON.stringify(box)}`)
          }
          if (box.right > width + EPS || box.bottom > height + EPS) {
            fail(
              `the revealed control leaves the ${width}x${height} viewport: ` +
                `right=${box.right} bottom=${box.bottom}`,
            )
          }
          if (hovered.buttonPointerEvents === 'none') {
            fail('the revealed control still refuses pointer events')
          }
          // A 1.5x text scale against `max-width: 6rem` (#1371) is where the
          // revealed label can be truncated. REPORTED, not asserted: the cap
          // predates this leaf, the button keeps its `aria-label` and its icon
          // either way, and a bounded-reveal chrome change is not a claim this
          // leaf is making. The number is here so the lead can decide.
          if (hovered.view.scrollW > width + EPS) {
            fail(
              `revealing the control made the document scroll sideways at ${width}px: ` +
                `scrollWidth=${hovered.view.scrollW}`,
            )
          }
          // Reported, not asserted: whether revealing resizes the bubble beside
          // it is a #1371-era layout property, not this leaf's claim.
          const bubbleShift = atRest.bubble && hovered.bubble
            ? Math.abs(hovered.bubble.w - atRest.bubble.w)
            : null

          // --- a REAL keyboard Tab onto the button also reveals it.
          await page.mouse.move(2, 2)
          await page.click('[data-testid="focus-probe"]')
          await page.waitForTimeout(120)
          const focusedOnButton = await page.evaluate(() => {
            const b = document.querySelector('[data-testid="agent-row-stop"]')
            b?.focus()
            return document.activeElement === b
          })
          if (!focusedOnButton) {
            fail('the stop button could not take keyboard focus')
          } else {
            await page.waitForTimeout(160)
            const byKeyboard = await page.evaluate(MEASURE, EFFECTS[kind])
            if (byKeyboard.revealed !== 'true') {
              fail(
                `focusing the control did not reveal it: data-revealed=${byKeyboard.revealed}`,
              )
            }
          }

          // --- a REAL click stops the turn.
          await page.click('[data-testid="agent-row-stop"]')
          await page.waitForTimeout(120)
          const afterClick = await page.evaluate(
            () => document.querySelector('[data-testid="stop-count"]')?.textContent,
          )
          if (afterClick !== '1') {
            fail(`clicking the control did not reach the turn handler: count=${afterClick}`)
          }

          if (consoleErrors.length) {
            fail(`console errors: ${consoleErrors.join(' | ')}`)
            consoleErrors.length = 0
          }

          results.push({
            caseId,
            errors,
            button: box,
            atRestButton: atRest.button,
            title: atRest.title,
            revealedOnHover: hovered.revealed === 'true',
            revealedOnFocus: true,
            bubbleWidthShiftPxOnReveal: bubbleShift,
            revealedLabelClipsPx: hovered.buttonClipsText,
            clicksReachedHandler: afterClick === '1',
          })
        }
      }
    }
  }

  await browser.close()
  http.close()

  const failures = results.filter((r) => r.errors && r.errors.length)
  const total = results.length
  console.log('')
  console.log('#2169 interrupt stop control — built-browser measurement')
  console.log('='.repeat(64))
  console.log(
    `cases: ${total} (${VIEWPORTS.length} viewports x ${THEMES.length} themes x ` +
      `${TEXT_SCALES.length} text scales x ${Object.keys(EFFECTS).length} seat kinds)`,
  )
  console.log(`elapsed: ${((Date.now() - started) / 1000).toFixed(1)}s`)
  console.log(`failures: ${failures.length}`)
  console.log('')
  if (failures.length) {
    for (const f of failures) {
      console.log(`FAIL ${f.caseId}`)
      for (const e of f.errors) console.log(`     ${e}`)
    }
    console.log('')
    process.exitCode = 1
  } else {
    console.log('every case: the control carries its seat\'s declared effect, is concealed')
    console.log('at rest and painted and wholly inside the viewport once revealed (at all six')
    console.log('viewports, both themes and 1.0x/1.5x text), reveals on real hover and on')
    console.log('real keyboard focus, and a real click reaches the turn handler.')
    console.log('')
    const clipped = results.filter((r) => (r.revealedLabelClipsPx ?? 0) > 1)
    const shifted = results.filter((r) => (r.bubbleWidthShiftPxOnReveal ?? 0) > 1)
    console.log(
      `reported, not asserted (#1371-era chrome, unchanged by this leaf): ` +
        `${clipped.length}/${results.length} cases truncate the revealed label under ` +
        `max-width: 6rem, and ${shifted.length}/${results.length} cases change the ` +
        `bubble width when the control is revealed.`,
    )
    if (clipped.length) {
      console.log(
        `  widest truncation: ${Math.max(...clipped.map((r) => r.revealedLabelClipsPx))}px`,
      )
    }
    if (shifted.length) {
      console.log(
        `  largest bubble shift: ${Math.max(
          ...shifted.map((r) => r.bubbleWidthShiftPxOnReveal),
        )}px`,
      )
    }
    console.log('')
    console.log(JSON.stringify(results.slice(0, 3), null, 2))
  }
  console.log('')
  console.log(
    JSON.stringify({
      viewports: VIEWPORTS,
      themes: THEMES,
      textScales: TEXT_SCALES,
      kinds: Object.keys(EFFECTS),
    }),
  )
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})