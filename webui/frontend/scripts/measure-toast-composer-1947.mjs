/**
 * #1947 — the toast overlay vs. the composer's primary control, MEASURED.
 *
 * THIS HARNESS IS NOT RUNNABLE IN JSDOM, AND IS NOT PRETENDING TO BE
 * ===============================================================
 * jsdom has no layout engine and no compositor. `getBoundingClientRect()` returns
 * zeros, `getComputedStyle` applies neither `@media` blocks nor the Tailwind
 * layer, and `document.elementFromPoint` needs a compositor that does not exist.
 * So a vitest suite cannot see this class of defect at all, which is why it was
 * found by hand on a phone and not by CI. The layout-free half of the guarantee
 * lives in `src/components/DaisyUI/__tests__/ToastComposerOverlap1947.test.tsx`,
 * which resolves the same declarations statically and asserts the two structural
 * facts the overlap required. Neither half can prove the box is not painted on
 * the button. Only this file can, because only this file asks a real renderer.
 *
 * WHAT WAS MEASURED BEFORE THE FIX
 * ---------------------------------
 * On a real 320px viewport:
 *   toast     `.fixed.bottom-4.right-4.z-50`   occupied  0…304 x 391…521
 *   composer                                    occupied 16…260 x 472…520
 *   `document.elementFromPoint` across the mic/send band → the ALERT, not the button
 * and at 150% text the toast was 358px wide at x −62…296 — 62px off the LEFT edge
 * of a 320px viewport.
 *
 * The mobile tier was fixed for that. The DESKTOP tier was not, and it was not
 * merely unfixed — it was *reported and ignored*: this harness printed the
 * overlap under a `KNOWN / out of scope` heading and still exited 0. A measurement
 * a gate prints and discards is the same defect class as a class-name assertion
 * that passes on a div with no styles: green, and blind. So the desktop case is
 * gated here on the same terms as the phone.
 *
 * Measured at 1440x900 before it was gated:
 *   alert  y 774…884 (384x110, `bottom-4` from the viewport edge)
 *   dock   y 811…900
 *   → 28032px² of the dock covered, 1296px² of it the send button
 *   → 45 of 45 hit tests across the send button's band landed on the alert
 *   → `page.click` on send timed out; the sent counter went 0 → 0
 *
 * Worth being exact about what was unreachable, because "the toast covered the
 * button you dismiss it with" is the intuitive story and this harness does not
 * support it: `dismissError` is null in the failing run and the alert count goes
 * 2 → 1. The dismiss control is a DESCENDANT of the alert, so it wins its own hit
 * test against the very overlay that beat the send button. What died was the SEND
 * control, and this toast is `sticky` (`ttl: 0`), so it never expires on its own —
 * the operator has to know to dismiss it before they can type. That is a
 * two-step workaround, not a fix, and it is why the rule below is about primary
 * controls rather than about dismissability.
 *
 * The toast that triggers it reads "Chat websocket unreachable — ASGI is not
 * serving /ws/ or Origin…". So the chain was: backend hiccup → toast appears →
 * the operator cannot send anything. The warning that was meant to announce the
 * outage delivered its worst consequence. Hence the rule this gate enforces, at
 * every viewport and both text scales:
 *
 *     NO OVERLAY MAY COVER A PRIMARY CONTROL.
 *
 * WHAT IT DOES
 * ------------
 *   1. `vite build` compiles a probe page that mounts the LIVE `ToastProvider`
 *      and the LIVE `ToastItem` (the same module the app imports, not a copy of
 *      its markup) next to a bottom dock built from the app's own composer class
 *      names — `os-composer-wrap` / `os-composer-row` / `os-composer` /
 *      `os-composer__input` / `os-composer__icon`, the same stand-in
 *      `pages/ProviderChipProof1812.tsx` and `pages/AgentSelectorProof1697.tsx`
 *      already use. `ChatBottomDock` itself takes ~60 props and is not worth
 *      mounting for a geometry read; what matters is that the composer's real
 *      CSS gets to lay out a real bottom band. The probe publishes the dock's
 *      clearance through the SAME `publishDockClearance` the app calls, because
 *      a gate that stubbed the measurement would be measuring a different
 *      application than the one that ships.
 *   2. Chromium loads that build at each viewport and the harness reads layout
 *      boxes, computed styles, and — the decisive one — the browser's OWN hit
 *      test across the whole mic/send band.
 *   3. It CLICKS the send button with the alert on screen and asserts the
 *      message went out. "Not covered" is a rectangle fact; "still sendable" is
 *      the requirement, and only a real click proves it.
 *
 * Nothing here reads `src/index.css` as text: a CSS string cannot answer a
 * paint-order question. Exits non-zero when a claim regresses.
 *
 *   node scripts/measure-toast-composer-1947.mjs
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
const TMP = join(FRONTEND, '.toast-composer-probe')
const OUT = join(TMP, 'build')

/** The probe directory Vite emits into `OUT`, i.e. what the static server serves. */
const SERVED = '.toast-composer-probe'

/**
 * The measured defect was on a 320px phone, and 320px is where a 24rem ceiling
 * first stops being a ceiling. The two other common phone widths are here because
 * a fix tuned to one viewport is not a fix; the desktop widths are here because
 * desktop is where the OVERLAP survived the mobile fix, and a gate that only
 * re-measures the tier that already passes proves nothing.
 *
 * `rootFontPx` is the "150% text" case from the report. It is reproduced by
 * raising the ROOT FONT SIZE rather than by browser zoom, and that distinction is
 * the whole bug: a rem ceiling grows with the text while `100vw` does not. At
 * 24px root, `max-w-sm` is 576px on a 320px viewport — 256px of it off-screen.
 * Browser zoom would have scaled both sides together and hidden the defect.
 *
 * Desktop carries BOTH scales because the desktop fix is anchored to a measured
 * composer band, and a measurement that only survives at one text size is not a
 * measurement. At 24px root the composer's own text grows with everything else,
 * so a clearance expressed in rem would drift off the band; the published
 * clearance is in px precisely so it cannot.
 */
const CASES = [
  { label: '320px phone (the measured defect)', width: 320, height: 568, mobile: true },
  { label: '320px phone @150% text', width: 320, height: 568, mobile: true, rootFontPx: 24 },
  { label: '375px phone', width: 375, height: 667, mobile: true },
  { label: '390px phone', width: 390, height: 844, mobile: true },
  // THE TABLET BAND, 768..1024. Two reasons it is here rather than folded into
  // "desktop", and both are about which rule is in force:
  //
  //   * the desktop tier's bottom-anchor rule starts at `min-width: 768px`, so
  //     768 is where a bottom-docked toast first has to clear the dock by
  //     MEASUREMENT instead of by a constant — and that is the same transition
  //     that left the mobile column under-reserved below it;
  //   * the dock is wider and shorter at these widths, so a rule tuned at 1440
  //     or at 320 says nothing about it.
  //
  // Both text scales at both ends of the band, because the band is exactly where
  // a dock that changes height with the text scale is most likely to disagree
  // with a reserve that does not.
  { label: '768px tablet', width: 768, height: 1024, mobile: false },
  { label: '768px tablet @150% text', width: 768, height: 1024, mobile: false, rootFontPx: 24 },
  { label: '834px tablet', width: 834, height: 1112, mobile: false },
  { label: '1024px tablet', width: 1024, height: 768, mobile: false },
  { label: '1024px tablet @150% text', width: 1024, height: 768, mobile: false, rootFontPx: 24 },
  { label: '1440px desktop', width: 1440, height: 900, mobile: false },
  { label: '1440px desktop @150% text', width: 1440, height: 900, mobile: false, rootFontPx: 24 },
]

/** The probe page: the live toast components over a real composer band. */
const PROBE_TSX = `
import { StrictMode, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowUp, Mic } from 'lucide-react'
// The app's own stylesheet, imported exactly as \`src/main.tsx\` does, so the
// harness measures the compiled rules the browser actually serves.
import '../src/index.css'
import { publishDockClearance } from '../src/lib/composerInset'
import { ToastProvider, TOAST_KIND_WS_DISCONNECT, useToast } from '../src/components/DaisyUI/Toast'

function FireToasts({ onSend }: { onSend: () => void }) {
  const { addToast } = useToast()
  return (
    <div>
      <button
        type="button"
        data-testid="fire-unreachable"
        onClick={() =>
          addToast({
            kind: TOAST_KIND_WS_DISCONNECT,
            type: 'error',
            title: 'Chat websocket unreachable',
            message: (
              <span>
                ASGI is not serving /ws/ or Origin does not match ALLOWED_HOSTS.{' '}
                <button type="button" className="link" onClick={() => undefined}>Reconnect</button>
              </span>
            ),
            position: 'bottom-right',
            sticky: true,
          })
        }
      >
        fire
      </button>
      <button type="button" data-testid="fire-copy" onClick={() =>
        addToast({ type: 'info', title: 'Copied', message: 'Message copied.', position: 'top-right' })
      }>
        fire copy
      </button>
    </div>
  )
}

/**
 * The chat shell, built from the class names the app gives these regions. The
 * composer is a real form: a submit that increments \`sent\`, so the harness can
 * CLICK it and find out whether the message actually went out.
 */
function ChatShell({ dockRef }: { dockRef: RefObject<HTMLDivElement | null> }) {
  const [sent, setSent] = useState(0)
  return (
    <div className="os-chat flex h-screen min-h-0 w-full flex-col bg-base-100 text-base-content" data-theme="dark">
      <header className="os-chat-header bg-base-100">Chat</header>
      <div className="os-chat-transcript flex min-h-0 flex-1 flex-col justify-between overflow-y-auto px-2 py-3">
        {Array.from({ length: 10 }, (_, i) => (
          <div className="chat chat-start" key={i}><div className="chat-bubble">message {i}</div></div>
        ))}
      </div>
      {/* \`-mb-3\` is carried over from the app's real dock deliberately: it is what
          makes the dock's box end 12px above the viewport bottom, so a gate that
          omitted it would be measuring a band the app never draws. The shroud class
          is NOT carried over: its rules live in a stylesheet this probe does not
          import, so listing it here would imply styles that are absent. */}
      <div
        ref={dockRef}
        className="os-chat-bottom-dock -mb-3 border-t border-base-content/5 bg-base-100"
      >
        {/* THE CONNECTION-STATUS BANNER IS HERE BECAUSE THE FIXTURE WAS TOO SHORT,
            and that is the finding rather than a detail of the fixture. This probe
            previously carried only the composer form, which measures a ~5.6rem band
            — the figure the mobile tier's old \`9rem\` reserve was sized against. The
            shipped dock also carries this banner, and at 150% text it WRAPS: the
            real dock measures 9.56rem at 100% and 10.58rem at 150%, so it grows
            FASTER than the text scale. A gate whose dock is shorter than the dock
            it is gating cannot fail on a rule that is under-reserved for the real
            one, which is exactly what happened — the old reserve cleared this
            fixture at every viewport while painting 56px of a sticky alert into
            the real composer at 320x568. The banner is the region that closes that
            gap, so the fixture and the thing under test agree on the band's
            height, and the mobile assertion below is checked against a band that
            is the one the app draws. */}
        <div className="os-conn-status" data-testid="chat-conn-status" aria-live="polite">
          <span className="os-conn-status__dot" aria-hidden="true" />
          <span className="os-conn-status__label">
            Chat is offline — you can keep typing; sends will queue until it reconnects.
          </span>
        </div>
        <form className="os-composer-wrap" onSubmit={(e) => { e.preventDefault(); setSent((n) => n + 1) }}>
          <div className="os-composer-row">
            <div className="os-composer">
              <textarea
                className="os-composer__input"
                data-testid="composer-input"
                aria-label="Chat message"
                rows={1}
                defaultValue="hello"
              />
            </div>
            <button
              type="button"
              className="os-composer__icon os-composer__mic btn btn-ghost btn-sm btn-circle"
              data-testid="composer-mic"
              aria-label="Microphone"
            >
              <Mic className="h-4 w-4" aria-hidden="true" />
            </button>
            <button
              type="submit"
              className="os-composer__icon os-composer__send btn btn-primary btn-sm btn-circle"
              data-testid="composer-send"
              aria-label="Send"
            >
              <ArrowUp className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </form>
        <div data-testid="sent-count">{sent}</div>
      </div>
    </div>
  )
}

function Probe() {
  // The app publishes the dock's band from useTranscriptLayout via this same
  // function. The probe calls it directly rather than stubbing the number, so the
  // gate measures the application that ships. A stubbed clearance would let a
  // regression in the real measurement pass here.
  const dockRef = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => publishDockClearance(dockRef.current), [])
  return (
    <ToastProvider autoExpire={false}>
      <ChatShell dockRef={dockRef} />
      <FireToasts onSend={() => undefined} />
    </ToastProvider>
  )
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <Probe />
  </StrictMode>,
)
`

const PROBE_HTML = `<!doctype html>
<html data-theme="dark">
  <head>
    <meta charset="utf-8" />
    <title>toast vs composer probe</title>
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
 * Read the layout / paint facts out of the live page.
 *
 * Runs INSIDE the page: `document.elementFromPoint` is the browser's own hit
 * test, which is the only thing that can answer #1947.
 */
const MEASURE = () => {
  const box = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return {
      x: +r.x.toFixed(2),
      y: +r.y.toFixed(2),
      w: +r.width.toFixed(2),
      h: +r.height.toFixed(2),
      right: +r.right.toFixed(2),
      bottom: +r.bottom.toFixed(2),
    }
  }
  /** Overlap area of two boxes, 0 when they do not touch. */
  const overlap = (a, b) => {
    if (!a || !b) return 0
    const w = Math.min(a.right, b.right) - Math.max(a.x, b.x)
    const h = Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y)
    return w > 0 && h > 0 ? +(w * h).toFixed(2) : 0
  }
  /**
   * What is actually PAINTED of the alert.
   *
   * The region's `overflow-y: auto` clips and scrolls the column, and
   * `getBoundingClientRect()` on a clipped child still reports its whole box —
   * so measuring the raw rect would score an overlap the user cannot see and miss
   * a clipped tail they can. Intersect with the region's box when the region HAS
   * one; on desktop the region is `display: contents` and has no box at all, so
   * there is nothing to clip against and the raw rect is the painted one.
   */
  const visible = (a, clipper) => {
    if (!a || !clipper || clipper.w <= 0 || clipper.h <= 0) return a
    const x = Math.max(a.x, clipper.x)
    const y = Math.max(a.y, clipper.y)
    const right = Math.min(a.right, clipper.right)
    const bottom = Math.min(a.bottom, clipper.bottom)
    return { x, y, right, bottom, w: Math.max(0, right - x), h: Math.max(0, bottom - y) }
  }
  /** Which composer control, if any, the browser hands a click to at this point. */
  const controlAt = (x, y) => {
    const found = document.elementFromPoint(x, y)
    if (!found) return 'nothing'
    const testid = found.getAttribute('data-testid')
    if (testid) return testid
    const owner = found.closest('[data-testid]')
    return owner ? owner.getAttribute('data-testid') : found.tagName.toLowerCase()
  }
  /**
   * The browser's hit test sampled across the WHOLE vertical band the composer
   * controls live in, not at one lucky point. The defect covered the send button
   * at its own centre but the report was about the BAND, and a single sample
   * would have passed on a toast that clipped only one control.
   */
  const bandProbe = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    if (!r.width || !r.height) return null
    const hits = []
    for (let i = 1; i <= 9; i += 1) {
      const x = r.x + (r.width * i) / 10
      for (let j = 1; j <= 5; j += 1) {
        const y = r.y + (r.height * j) / 6
        hits.push({ x: +x.toFixed(1), y: +y.toFixed(1), owner: controlAt(x, y) })
      }
    }
    const counts = {}
    for (const hit of hits) counts[hit.owner] = (counts[hit.owner] ?? 0) + 1
    return { samples: hits.length, counts, worst: Object.entries(counts).sort((a, b) => b[1] - a[1])[0] }
  }

  const alerts = Array.from(document.querySelectorAll('[data-toast-kind], [role="status"]'))
  const alert =
    alerts.find(el => (el.getAttribute('data-toast-type') ?? '') === 'error') ?? alerts[0] ?? null
  const region = document.querySelector('[data-toast-region]')
  const dock = document.querySelector('.os-chat-bottom-dock')
  const header = document.querySelector('.os-chat-header')
  const send = document.querySelector('[data-testid="composer-send"]')
  const mic = document.querySelector('[data-testid="composer-mic"]')

  const alertBox = box(alert)
  const dockBox = box(dock)
  const regionBox = box(region)
  const painted = visible(alertBox, regionBox)
  const viewportWidth = window.innerWidth
  const viewportHeight = window.innerHeight

  return {
    viewportWidth,
    viewportHeight,
    rootFontPx: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
    /** A scrolled reading would measure the wrong geometry without failing. */
    scrollY: window.scrollY,
    regionBox,
    alert: alertBox,
    /** The alert as painted, i.e. clipped to the column. */
    painted,
    dock: dockBox,
    header: box(header),
    send: box(send),
    mic: box(mic),
    /** How much of the PAINTED alert lands on the composer's whole dock. */
    overlapDock: overlap(painted, dockBox),
    /** And on the send button itself, which is the primary control. */
    overlapSend: overlap(painted, box(send)),
    /** How far the PAINTED alert escapes the viewport horizontally. */
    offLeft: painted ? +Math.max(0, -painted.x).toFixed(2) : null,
    offRight: painted ? +Math.max(0, painted.right - viewportWidth).toFixed(2) : null,
    /** Clearance between the painted alert's bottom edge and the dock's top edge. */
    clearance: painted && dockBox ? +(dockBox.y - painted.bottom).toFixed(2) : null,
    /** The alert must clear the sticky top chrome, or it hides under the header. */
    clearsHeader: painted && header ? +(painted.y - box(header).bottom).toFixed(2) : null,
    hitSend: bandProbe(send),
    hitMic: bandProbe(mic),
    regionPointerEvents: region ? getComputedStyle(region).pointerEvents : 'no-region',
    stackPosition: (() => {
      const stack = alert?.parentElement
      return stack ? getComputedStyle(stack).position : 'no-stack'
    })(),
    /**
     * The dock's band as the app published it, read back off the root.
     *
     * Read from the element rather than trusted from the probe, so a regression
     * where the stylesheet stops consuming the variable — the toast silently
     * returning to a fixed gutter while the measurement is still correct — shows
     * up here as a gap between what was measured and where the alert actually
     * landed, instead of as a passing gate.
     */
    publishedClearance: getComputedStyle(document.documentElement)
      .getPropertyValue('--os-chat-dock-clearance')
      .trim(),
    /** The dock's top edge against the viewport bottom, independently computed. */
    measuredDockClearance: dockBox ? +(viewportHeight - dockBox.y).toFixed(2) : null,
    /**
     * Whether the stack is bounded AND actually pressing against that bound.
     *
     * `scrollHeight > clientHeight` on a one-child column is the signature of a
     * `max-height` that is too small for its content — which is a defect in its
     * own right: the alert gets a scrollbar and can be scrolled half out of view.
     * Asserted so the ceiling cannot be tightened into uselessness by someone
     * reading it as merely protective.
     */
    stackScrolls: (() => {
      const stack = alert?.parentElement
      return stack ? getComputedStyle(stack).overflowY !== 'visible' : false
    })(),
    stackScrolled: (() => {
      const stack = alert?.parentElement
      return stack ? stack.scrollHeight > stack.clientHeight + 1 : false
    })(),
    alertPointerEvents: alert ? getComputedStyle(alert).pointerEvents : null,
    alertRole: alert ? alert.getAttribute('role') : null,
    alertLive: alert ? alert.getAttribute('aria-live') : null,
    dismissButtons: document.querySelectorAll('[aria-label="Dismiss notification"]').length,
  }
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

  const served = join(OUT, SERVED)
  if (!existsSync(join(served, 'index.html'))) {
    throw new Error(`probe build missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }

  const http = await serve(OUT)
  const port = http.address().port
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })

  const results = []
  try {
    for (const c of CASES) {
      const page = await browser.newPage({ viewport: { width: c.width, height: c.height } })
      const errors = []
      page.on('pageerror', (e) => errors.push(String(e)))
      await page.goto(`http://127.0.0.1:${port}/${SERVED}/index.html`, { waitUntil: 'networkidle' })
      await page.waitForSelector('[data-testid="composer-send"]')
      // "150% text": raise the root font size, which grows every rem — including
      // a rem-based `max-width` — while the viewport's px width stays put.
      if (c.rootFontPx) {
        await page.evaluate((px) => {
          document.documentElement.style.fontSize = `${px}px`
          // The dock's text grows with the root, so its band is now TALLER — and
          // the published clearance is a measurement, so it has to be re-taken or
          // the gate would grade a stale number. In the app this is the dock's
          // ResizeObserver firing; here it is the `resize` listener
          // `publishDockClearance` also registers, dispatched for real.
          window.dispatchEvent(new Event('resize'))
        }, c.rootFontPx)
        // Let the observer-driven re-measure land before anything is read.
        await page.waitForTimeout(120)
      }
      // Fire through a real click, so the whole provider path runs.
      await page.click('[data-testid="fire-unreachable"]')
      await page.click('[data-testid="fire-copy"]')
      await page.waitForSelector('[role="status"]')
      await page.waitForTimeout(400)
      // Firing from buttons below the fold scrolls the document, which would move
      // the sticky header and every box this harness is about to measure. Reset
      // it, and let `scrollY` below fail loudly if it did not take.
      await page.evaluate(() => window.scrollTo(0, 0))
      await page.waitForTimeout(50)

      const before = await page.evaluate(MEASURE)

      // THE requirement, as a real click: with the alert on screen, can the
      // operator still send? A rectangle that misses the button proves nothing
      // about whether the button works.
      const sentBefore = Number(await page.textContent('[data-testid="sent-count"]'))
      let sendError = null
      try {
        await page.click('[data-testid="composer-send"]', { timeout: 3000 })
      } catch (e) {
        sendError = String(e)
      }
      const sentAfter = Number(await page.textContent('[data-testid="sent-count"]'))

      // And the alert must still be dismissable from its own control.
      const alertsBefore = await page.locator('[role="status"]').count()
      let dismissError = null
      try {
        await page.locator('[aria-label="Dismiss notification"]').first().click({ timeout: 3000 })
      } catch (e) {
        dismissError = String(e)
      }
      const alertsAfter = await page.locator('[role="status"]').count()

      results.push({
        case: c.label,
        width: c.width,
        height: c.height,
        mobile: c.mobile,
        ...before,
        sentBefore,
        sentAfter,
        sendError,
        dismissError,
        alertsBefore,
        alertsAfter,
        pageErrors: errors,
      })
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
    if (r.scrollY !== 0) {
      fail(r.case, `the page was scrolled by ${r.scrollY}px when measured — this reading is of the wrong geometry`)
    }
    if (!r.alert) {
      fail(r.case, 'no alert rendered at all — the harness is measuring nothing')
      continue
    }

    // #1947 — the width claim, at every viewport.
    if (r.offLeft > 0.5 || r.offRight > 0.5) {
      fail(
        r.case,
        `#1947 the toast escapes the viewport: ${r.offLeft}px off the left edge and ${r.offRight}px off the right of ${r.viewportWidth}px`,
      )
    }

    // #1947 — THE RULE, on EVERY tier. No overlay may cover a primary control.
    //
    // There is no `if (r.mobile)` around this any more, and the removal of that
    // guard is the point of the change. The mobile tier was gated and passed;
    // desktop overlapped by 28032px² and was routed to a `KNOWN` list that the
    // exit code ignored. A gate that reports a violation and then passes is worse
    // than no gate: it converts a known defect into a green run, and the green run
    // is what everyone downstream trusts.
    //
    // The desktop fix anchors the bottom-anchored stack above the dock's measured
    // band rather than at a guessed 16px gutter, and height-bounds the column so
    // that clearing the dock does not push it onto the header instead. Both terms
    // are asserted below, at both text scales, so the guarantee cannot be met by
    // a placement that trades one primary control for another.
    if (r.overlapDock > 0.5) {
      fail(
        r.case,
        `the toast still covers ${r.overlapDock}px² of the composer's dock (clearance ${r.clearance}px) — the error condition still disables the send control`,
      )
    }
    if (r.overlapSend > 0.5) {
      fail(r.case, `the toast still covers ${r.overlapSend}px² of the SEND BUTTON itself`)
    }
    if (r.hitSend?.worst && !/composer-send|nothing/.test(r.hitSend.worst[0])) {
      fail(
        r.case,
        `across the send button's band, ${r.hitSend.worst[1]}/${r.hitSend.samples} hit tests land on "${r.hitSend.worst[0]}" instead of the button`,
      )
    }
    if (r.hitMic?.worst && !/composer-mic|nothing/.test(r.hitMic.worst[0])) {
      fail(
        r.case,
        `across the mic's band, ${r.hitMic.worst[1]}/${r.hitMic.samples} hit tests land on "${r.hitMic.worst[0]}" instead of the button`,
      )
    }
    // MOBILE, and at BOTH text scales: the column's reserve must be the dock's
    // MEASURED band, so the gap it leaves is the one the dock was measured to
    // have rather than a constant that has to be re-guessed when the dock grows.
    //
    // The gap, not the overlap. `overlapDock` above already fails when the alert
    // paints on the dock, and on the reverted rule it stayed green at every
    // viewport — because the ONE short alert the probe fires does not reach the
    // column's ceiling. The ceiling is a MAX-height: it only bites once enough
    // content stacks up, which is a state this probe does not reach. So the
    // invariant is checked on the RESERVE itself — how far the column's ceiling
    // keeps clear of the dock's top edge — which is the quantity that was wrong,
    // and which is wrong at the moment it is written rather than only once a
    // queue of toasts happens to fill the column.
    //
    // Expressed as a promise rather than a threshold: the mobile rule reserves
    // the published clearance plus a 1rem gap, so the room left below the column
    // must be the dock's band plus that gap. A reserve below it fails here even
    // when no toast happens to be tall enough to show it yet.
    if (r.mobile && r.regionBox && r.dock) {
      const promisedGapPx = r.rootFontPx
      const dockBand = r.measuredDockClearance
      const reserve = r.regionBox.y + r.regionBox.h // the ceiling, in page coords
      const expectedReserve = dockBand + promisedGapPx
      // ONE-SIDED, and the direction is the whole point: a reserve LONGER than
      // promised is merely conservative — the column is shorter than it could be,
      // and the alert scrolls. A reserve SHORTER than promised is the defect: the
      // column's tail reaches the composer. An equality assertion would fail on
      // the safe side and train whoever reads the next failure to ignore it.
      if (reserve < expectedReserve - 1.5) {
        fail(
          r.case,
          `the mobile column's ceiling leaves ${reserve.toFixed(1)}px below it, but the dock measures ${dockBand}px and the rule promises a ${promisedGapPx}px gap — the reserve is ${(expectedReserve - reserve).toFixed(1)}px SHORT, so enough toasts reaching the ceiling will paint into the composer`,
        )
      }
    }
    // The mobile tier's own placement contract, unchanged by the desktop fix: the
    // column is IN the flow, so it cannot claim a viewport edge.
    if (r.mobile && r.stackPosition !== 'static') {
      fail(
        r.case,
        `the toast stack is \`position: ${r.stackPosition}\` on the mobile tier, so it can still claim a viewport edge`,
      )
    }
    // At EVERY tier: clearing the composer must not push the column onto the
    // sticky header, which is chrome with its own primary controls.
    if (r.clearsHeader !== null && r.clearsHeader < 0) {
      fail(
        r.case,
        `the toast column starts ${-r.clearsHeader}px ABOVE the sticky header's bottom edge, so it hides behind the chrome it was moved to clear`,
      )
    }
    // THE requirement, as a real click: with the alert on screen, can the operator
    // still send? Asserted everywhere, because a rectangle that misses the button
    // proves nothing about whether the button works.
    if (r.sendError) fail(r.case, `the send button could not be clicked: ${r.sendError}`)
    if (r.sentAfter <= r.sentBefore) {
      fail(r.case, 'clicking Send with the alert on screen did not send the message')
    }

    // Desktop: the clearance the stylesheet actually used must be the one the app
    // measured. If these two drift, the toast has stopped reading the dock and is
    // back on some constant that happens to clear it today.
    if (!r.mobile) {
      const published = Number.parseFloat(r.publishedClearance)
      if (!Number.isFinite(published)) {
        fail(
          r.case,
          `nothing published --os-chat-dock-clearance (got "${r.publishedClearance}"), so the desktop toast is positioned from a constant`,
        )
      } else if (Math.abs(published - r.measuredDockClearance) > 1.5) {
        fail(
          r.case,
          `--os-chat-dock-clearance is ${published}px but the dock's top edge measures ${r.measuredDockClearance}px above the viewport bottom — the toast is anchored to a stale band`,
        )
      }
    }

    // Still announced, still dismissable — at EVERY viewport, since re-placing a
    // toast must never cost it its dismiss button or its announcement.
    if (r.dismissError) fail(r.case, `the dismiss control could not be clicked: ${r.dismissError}`)
    if (r.alertsAfter >= r.alertsBefore) {
      fail(r.case, 'clicking Dismiss did not remove the alert')
    }
    if (r.alertRole !== 'status') fail(r.case, `the alert lost its role (got ${r.alertRole})`)
    if (r.alertLive !== 'assertive') fail(r.case, `the error alert is no longer announced assertively (got ${r.alertLive})`)
    // The asymmetry: the band around a toast takes no pointer, the toast does.
    if (r.alertPointerEvents !== 'auto') {
      fail(
        r.case,
        `the alert is \`pointer-events: ${r.alertPointerEvents}\`, which would silently break its own dismiss button`,
      )
    }

    // Desktop: `bottom-right` is STILL a bottom-right anchor. Moving the toast up
    // to clear the composer must not quietly relocate it to the top of the
    // screen or inboard of the right edge — that would trade the composer's send
    // button for whatever is under the new spot, and `rail-chrome` measures some
    // of it. The right-hand gutter is asserted exactly as before; the bottom is
    // now asserted against the MEASURED dock instead of a hardcoded 16px, which
    // is the whole change.
    if (!r.mobile) {
      if (r.stackPosition !== 'fixed') {
        fail(r.case, `the desktop stack is \`position: ${r.stackPosition}\`, it was \`fixed\``)
      }
      // `right-4` is `calc(var(--spacing) * 4)` and `--spacing` is 0.25rem, so the
      // gutter is 1rem — which is 16px at the default root and 24px at the 150%
      // root. Asserted against the case's OWN root size rather than a hardcoded
      // 16px, because a fixed pixel expectation would be a false failure at 150%
      // for a placement that never moved. The invariant is "still one rem in from
      // the edge", and that is what is checked.
      const expectedRight = r.rootFontPx
      const fromRight = +(r.viewportWidth - r.painted.right).toFixed(2)
      if (Math.abs(fromRight - expectedRight) > 1.5) {
        fail(
          r.case,
          `the desktop toast sits ${fromRight}px from the viewport right; \`right-4\` is 1rem, i.e. ${expectedRight}px at this root size`,
        )
      }
      // The bottom edge must clear the dock by the FULL promised gutter, not by a
      // hairline. The anchor is `clearance + 1rem`, so the gap between the alert's
      // bottom edge and the dock's top edge is 1rem exactly — which is `rootFontPx`
      // at this case's text scale. Asserting that rather than a rounded minimum
      // means the number cannot be tuned: shrinking `--os-toast-dock-gap` to 0
      // fails here instead of quietly reading as "clear".
      const promisedGapPx = r.rootFontPx
      if (r.clearance !== null && r.clearance < promisedGapPx - 1.5) {
        fail(
          r.case,
          `the desktop toast clears the dock by ${r.clearance}px, under the ${promisedGapPx}px it is anchored to promise`,
        )
      }
      // The column grows UPWARD from this `bottom`, so an unbounded stack walks
      // into the header. Assert the ceiling is real rather than decorative.
      if (r.stackScrolls && r.stackScrolled) {
        fail(
          r.case,
          'the desktop toast column is overflowing its own max-height and scrolling — the ceiling meant to stop it reaching the header is too small',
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
  console.log(
    '\nPASS: at every viewport and both text scales the toast stays inside the viewport, never covers the composer or either of its controls, does not reach the sticky header, and the operator can still send and still dismiss while it is up. The desktop bottom anchor sits above the dock\'s MEASURED band; the mobile column stays in the flow. Every tier still announces.',
  )
}

try {
  await main()
} finally {
  rmSync(TMP, { recursive: true, force: true })
}