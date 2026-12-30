#!/usr/bin/env node
/**
 * #2110 — the floating badge's working ring, measured in a real engine.
 *
 * The change this measures
 * ------------------------
 * The badge's only "this seat is working" signal is a ring painted off the
 * avatar's own `data-avatar-active` attribute. It shipped as a `2px dashed`
 * outline at 60% `--color-primary` and was reported as reading wrong. It is
 * now a `1px solid` hairline at full `--color-primary`.
 *
 * Why "measure it in a browser" and not "assert the declaration"
 * -------------------------------------------------------------
 * Every claim below is a claim about PIXELS or about GEOMETRY, and both halves
 * of this repository's CSS test story are blind to them:
 *
 *   - jsdom applies no stylesheet, so `getComputedStyle` there is a function of
 *     the inline style alone. It cannot resolve `var(--color-primary)`, cannot
 *     composite a translucent ring over a translucent glass band, and cannot
 *     say what came out.
 *   - A parsed-rule assertion (`helpers/cssRules` and the pytest half) can prove
 *     the sheet SAYS `1px solid var(--color-primary)`. It cannot prove the ring
 *     is visible, cannot prove it is not swallowed by a clipping ancestor, and
 *     cannot prove it is not swallowed by contrast.
 *
 * "Cannot prove it is visible" is the whole risk on this change. A quieter ring
 * that fails contrast in one scheme is worse than the dashed one it replaced, and
 * the way that mistake ships is by looking correct in the declaration. So the
 * contrast here is computed from PIXELS THE BROWSER PAINTED — sampled out of a
 * real screenshot of the real build, over the real glass band and the real
 * transcript — and not from a resolved colour value.
 *
 * Why the comparison is between two BADGES, not between a pixel and a guess
 * ----------------------------------------------------------------------
 * The badge carries a `box-shadow`, so "the surface behind the ring" is not a
 * constant: a soft halo reaches several pixels outside the border box, and the
 * navbar band under it is translucent glass with a gradient over a transcript.
 * Sampling one background colour and calling every difference "painted ink"
 * would count the halo, and would count a gradient as ink.
 *
 * So every pixel claim here is a DIFFERENCE between two screenshots of two real
 * badges in the same build and the same page: the working seat and the idle seat.
 * They are the same component with the same props, so their geometry is
 * identical — asserted, not assumed — and everything the badge paints on its own
 * (border, shadow, glass, gradient, the label) cancels. What is left is the ring
 * and nothing else. That also makes three of the claims fall out of one
 * measurement: the ring paints when the seat works; it paints nothing when the
 * seat is idle, because the idle badge is pixel-identical to the working one
 * everywhere except the ring's own band; and the ring reached no layout, because
 * a layout change would have shown up as differences inside the border box.
 *
 * What is measured
 * ----------------
 *  1. **Presence, both states.** The ring's band, painted or not, with the
 *     avatar-driven attribute read back off the DOM rather than assumed from the
 *     prop. Both schemes, both text scales.
 *  2. **The ring does not touch the badge's own 1px border.** Sampled along a
 *     horizontal scanline through the badge's left cap: the width of the painted
 *     run and the bare surface between it and the border box. Overlap is not a
 *     cosmetic defect here — the ring's whole non-colour channel is "a second
 *     hairline", and a ring welded to the border is one hairline twice.
 *  3. **Contrast, from painted pixels, at every surface the ring crosses.** The
 *     ring is an `outline` on a badge that overlaps the navbar's bottom edge, so
 *     parts of it composite over the translucent glass band and parts over the
 *     opaque transcript. Both are sampled and the WORSE of them is the number
 *     that has to clear the floor: a ring that reads on one surface and vanishes
 *     on the other is not an indicator.
 *  4. **Loudness, as a measured shape property rather than an opinion.** Off one
 *     scanline across the badge's flat top edge: how much of the edge is painted
 *     (`coverage`) and how many SEPARATE painted runs it is broken into. A dashed
 *     outline is many short segments and a solid hairline is one; that is the
 *     difference the operator saw, and it is countable. The previous treatment is
 *     rendered in the same page as a third badge and measured the same way, so
 *     "quieter" is a comparison and not an assertion.
 *  5. **Nothing to switch off.** Under `prefers-reduced-motion: reduce` the
 *     avatar's own pulse is `animation: none !important`, so this ring is the
 *     ONLY thing saying the seat is working. The same measurements are taken with
 *     the media feature on and the ring has to be there, the same width, the same
 *     contrast, and painted rather than merely declared.
 *
 * The probe mounts the REAL `ChatHeader`
 * --------------------------------------
 * The badge is rendered by `ChatHeader`, the attribute is stamped by
 * `AgentAvatar`, and `isWorking` is what connects the two. A hand-written badge
 * would measure the harness author's belief about all three. So the probe mounts
 * the real header three times — working, idle, and a third carrying the PREVIOUS
 * treatment under a probe-only rule for the A/B.
 *
 * A PNG reader, from `node:zlib` and nothing else
 * ------------------------------------------------
 * Reading painted pixels needs a decoded image and this repository has no image
 * decoder dependency. Adding one to read a few numbers would be the wrong trade,
 * so the reading lives in `scripts/pngPixels.mjs` — Chromium writes 8-bit
 * non-interlaced RGB(A), which is four chunk reads and five scanline filters
 * over `inflateSync`. It is shared with the #2118 badge/cluster gate, which needs
 * the same pixels for the opposite reason: there the shipped assertion read two
 * rects, and the fix has to be shown with the pixels it actually changes.
 * Every claim below is downstream from that reader being correct, so it is
 * checked against its own output — it must read back a colour the browser is
 * known to have painted, or the gate refuses to report.
 *
 *   node scripts/measure-badge-working-ring-2110.mjs
 */
import { chromium } from 'playwright'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { createReadStream, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { decodePng, pixelAt } from './pngPixels.mjs'
import { dirname, extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'url'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const FRONTEND = resolve(HERE, '..')
/** Scratch directory. `dist/` is never written — another agent may own it. */
const TMP = join(FRONTEND, '.badge-working-ring-probe')
const OUT = join(TMP, 'build')

/** Image pixels per CSS pixel. 2 is what the context below is created with. */
const DPR = 2

/**
 * Both themes and both text scales, because every colour here is a token and a
 * claim verified on one scheme is a claim about half the product. 1.5x is driven
 * as a 24px root, which is how enlarged system text reaches web text: every
 * `rem` in the compiled cascade scales with it.
 */
const CASES = [
  { label: 'light 1.0x', theme: 'light', rootPx: 16 },
  { label: 'dark 1.0x', theme: 'dark', rootPx: 16 },
  { label: 'light 1.5x', theme: 'light', rootPx: 24 },
  { label: 'dark 1.5x', theme: 'dark', rootPx: 24 },
]

/**
 * The floor the ring has to clear against every surface it crosses.
 *
 * WCAG 1.4.11 puts 3:1 on "visual information required to identify… states", and
 * this ring exists for exactly one reason: to identify a state. It is a border,
 * not text, so 4.5:1 does not apply — but 3:1 does, and the treatment it
 * replaced measured 2.05:1 in dark and 2.70:1 in light, so this is a floor the
 * change had to be measured against rather than one it could assume.
 */
const MIN_CONTRAST = 3

/**
 * The margin the ring has to clear OVER THE BADGE'S OWN DROP SHADOW, where 3:1 is
 * arithmetically unreachable.
 *
 * The badge's lower edge hangs past the navbar's bottom edge (the #2093 anchor puts
 * the badge at 87.5% of its own height), so the ring's bottom arc composites over
 * the backdrop of the badge's own `box-shadow`, which in the dark scheme the badge
 * itself has lifted to about #2d2d2d. Dark `--color-primary` has relative luminance
 * 0.155 and that surface 0.026, so about 2.7:1 is the ceiling for ANY ring painted in
 * that token at that spot. The ring's colour is pinned to `--color-primary` by
 * `tests/unit/test_badge_field_css_1901.py`, and lightening the badge's shadow is a
 * change to the badge's whole look, not to this indicator.
 *
 * So the bar there is not a lower number, it is a different property: measured
 * against the treatment it replaced on those same pixels (1.90:1 in dark, 2.49:1 in
 * light), the ring must be decisively better and must not regress. 0.5 is half a
 * step on a scale where the whole usable range at that spot is under one unit, and
 * the measured margin is 0.9.
 */
const MIN_SHADOWED_MARGIN = 0.5

/**
 * The bare surface between the ring and the badge's own border box, in CSS px.
 * The ring's non-colour channel is that it is a SECOND hairline rather than a
 * thicker one, so a gap under about half a pixel stops being two hairlines and
 * starts being a blur. 0.75px is the floor the primary badge's gold ring uses,
 * and for the same reason: under it, two shapes merge under antialiasing.
 */
const MIN_GAP_PX = 0.75

/**
 * The ring must not be wider than the hairline it is imitating, and not so thin
 * that the 1px it is drawn at dissolves at one device pixel per CSS pixel.
 */
const MAX_RING_PX = 1.5
const MIN_RING_PX = 0.5

/**
 * The probe-only baseline: the treatment #2110 replaced, rendered as a third
 * badge so the loudness comparison is between two MEASURED rings in one build
 * rather than between a measurement and a memory.
 *
 * Specificity: two classes plus the badge's `:has()` and its attribute, so it
 * outranks the shipped rule's one class and does not depend on source order.
 */
const BASELINE_CSS = `
.os-baseline-ring .os-agent-pill:has([data-avatar-active='true']) {
  outline: 2px dashed color-mix(in srgb, var(--color-primary) 60%, transparent);
  outline-offset: 1px;
}
`

const PROBE_JSX = `import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../src/index.css'
import AgentAvatar from '../src/components/AgentAvatar'
import { AuxActivityIndicator } from '../src/components/AuxActivityIndicator'
import { ComputerControlStub } from '../src/components/ComputerControlStub'
import GroupAvatar from '../src/components/GroupAvatar'
import { OPEN_SETTINGS_EVENT } from '../src/components/settings/kernel'
import ThemeToggle from '../src/components/ThemeToggle'
import { ChatHeader } from '../src/features/chat/ChatHeader'
import { roleCssClass } from '../src/lib/agentRoles'

// No backend in this harness: every fetch the header makes resolves to an
// empty, well-formed payload, so the mount is deterministic.
window.fetch = async () =>
  new Response(JSON.stringify({ object: 'list', data: [], results: [], profiles: [] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })

function Settings() { return null }
function Pencil() { return null }
function Folder() { return null }
function PanelLeft() { return null }

function Header({ working }) {
  return (
    <ChatHeader
      AgentAvatar={AgentAvatar}
      GroupAvatar={GroupAvatar}
      AuxActivityIndicator={AuxActivityIndicator}
      ComputerControlStub={ComputerControlStub}
      ThemeToggle={ThemeToggle}
      Settings={Settings}
      Pencil={Pencil}
      Folder={Folder}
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
      auxTasks={[]}
      requestAuxCancel={() => undefined}
      wsRef={{ current: null }}
      setSearchParams={() => undefined}
      setGenerationsOpen={() => undefined}
      openAgentEditor={() => undefined}
      navigateToPaletteAgent={() => undefined}
      isWorking={working}
    />
  )
}

function Pane({ testid, working, baseline }) {
  return (
    <div
      className={'flex w-full flex-col ' + (baseline ? 'os-baseline-ring' : '')}
      data-testid={testid}
      style={{ height: '13rem' }}
    >
      {/* The decoder's own ground truth. A colour only the PROBE knows, painted
          by the browser and read back out of the screenshot, is what makes
          "these pixels are the browser's pixels" a checkable claim rather than an
          assumption — every contrast number in this file is downstream of it. In
          flow, not absolutely positioned: a flex item at the pane's own origin is
          the one position this file can rely on without depending on what the
          navbar's stacking context does with a positioned sibling. */}
      <div
        data-testid="probe-swatch"
        style={{ width: 48, height: 48, flex: 'none', backgroundColor: 'rgb(51, 102, 153)' }}
      />
      <Header working={working} />
      <div className="os-chat flex min-h-0 w-full flex-1 flex-col">
        <div className="os-chat-transcript min-h-0 flex-1 overflow-y-auto px-3 py-3">
          <div className="chat chat-start">
            <div className="chat-bubble">the transcript the badge overlaps</div>
          </div>
        </div>
      </div>
    </div>
  )
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <div className="min-h-screen w-full bg-base-100 text-base-content">
        <Pane testid="pane-working" working />
        <Pane testid="pane-idle" working={false} />
        <Pane testid="pane-baseline" working baseline />
      </div>
    </QueryClientProvider>
  </StrictMode>,
)
`

const PROBE_HTML = `<!doctype html>
<html data-theme="dark">
  <head>
    <meta charset="utf-8" />
    <title>badge working ring probe</title>
  </head>
  <body>
    <div id="root"></div>
    <style>${BASELINE_CSS}</style>
    <script type="module" src="./probe.jsx"></script>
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
  '.json': 'application/json; charset=utf-8',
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

// ------------------------------------------------------------------- the PNG

const srgbLuminance = ({ r, g, b }) => {
  const lin = (c) => {
    const x = c / 255
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

const contrastRatio = (fg, bg) => {
  const a = srgbLuminance(fg)
  const b = srgbLuminance(bg)
  return +(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05))).toFixed(2)
}

/**
 * A pixel counts as INK when the two screenshots disagree by more than this on any
 * channel. Two values are needed because the ring is painted at a sub-pixel
 * position: the row straddling its edge is a blend of ink and surface, and a
 * zero tolerance would read that blend as a third colour. The tolerance is 6/255,
 * far under the difference between the two treatments this file compares.
 */
const INK_TOLERANCE = 6

// ------------------------------------------------------------- in-page geometry

/**
 * Runs INSIDE the page. Only a real engine resolves a cascade and lays out a box,
 * so the rects, the used outline and the ring's offset all come from here rather
 * than from the stylesheet.
 */
const MEASURE = () => {
  const px = (v) => Number.parseFloat(v)
  const rect = (el) => {
    const b = el.getBoundingClientRect()
    return { x: +b.x.toFixed(2), y: +b.y.toFixed(2), w: +b.width.toFixed(2), h: +b.height.toFixed(2) }
  }
  const read = (testid) => {
    const pane = document.querySelector(`[data-testid="${testid}"]`)
    const pill = pane ? pane.querySelector('.os-agent-pill') : null
    if (!pane || !pill) return { mounted: false }
    const style = getComputedStyle(pill)
    const avatar = pill.querySelector('[data-avatar-active]')
    return {
      mounted: true,
      pane: rect(pane),
      pill: rect(pill),
      // The avatar's OWN attribute, read back off the DOM rather than assumed
      // from the prop: the ring is driven off this, so the harness has to know
      // the two states really did differ.
      avatarActive: avatar ? avatar.getAttribute('data-avatar-active') : null,
      outlineStyle: style.outlineStyle,
      outlineWidth: px(style.outlineWidth),
      outlineColor: style.outlineColor,
      outlineOffset: style.outlineOffset === 'auto' ? null : px(style.outlineOffset),
      borderWidth: px(style.borderLeftWidth),
      // A stacking trigger or a clip on the badge or anything above it can take
      // the ring away without changing a single declaration, so the resolved
      // values are reported rather than trusted.
      clipChain: (() => {
        const out = []
        let node = pill
        while (node && node !== document.body) {
          const s = getComputedStyle(node)
          out.push({
            el:
              typeof node.className === 'string' && node.className
                ? node.className.split(/\s+/).filter(Boolean)[0]
                : node.tagName.toLowerCase(),
            overflow: s.overflow,
            clipPath: s.clipPath,
          })
          node = node.parentElement
        }
        return out
      })(),
    }
  }
  return {
    theme: document.documentElement.getAttribute('data-theme'),
    rootPx: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
    working: read('pane-working'),
    idle: read('pane-idle'),
    baseline: read('pane-baseline'),
  }
}

// -------------------------------------------------------------- out-of-page pixels

/**
 * Every window this file samples, in IMAGE pixels, derived from the badge's own
 * box. Image pixels, not CSS ones, on purpose: everything the ring's edges are
 * measured between is an integer pixel boundary, and the badge sits at a
 * fractional position, so CSS-pixel geometry here would turn every claim into a
 * rounding argument.
 *
 * The windows are RECTANGLES, not single pixels, and they are deliberately kept
 * inside the ring's band. A 1px ring on a fractional offset straddles two device
 * rows, so a single sampled row is usually a blend of ink and surface and its
 * "contrast" is an antialiasing artifact rather than the ring's colour. The
 * measurement instead takes the most-opaque pixel in the window — the ring's own
 * colour, which is what the declaration claims — and says so.
 */
function windows(pill, pane) {
  const ix = (pageX) => (pageX - pane.x) * DPR
  const iy = (pageY) => (pageY - pane.y) * DPR
  // Past both round caps the outline is a straight line, so the windows below sit
  // where no curve's antialiasing is in the way.
  const capX = pill.x + pill.h / 2
  const rightCapX = pill.x + pill.w - pill.h / 2
  return {
    // The ring's band, `outline-offset` + `outline-width` outside the border box.
    top: { x0: Math.round(ix(capX)) + 1, x1: Math.round(ix(rightCapX)) - 1, y: Math.round(iy(pill.y - 1.5)) },
    // The ring wrapping the left and right caps, plus the bare surface between it
    // and the badge's own border: the columns from 4 CSS px outside the border box
    // up to the box itself.
    left: {
      x0: Math.round(ix(pill.x - 4)),
      x1: Math.round(ix(pill.x)),
      y: Math.round(iy(pill.y + pill.h / 2)),
    },
    right: {
      x0: Math.round(ix(pill.x + pill.w - 1)),
      x1: Math.round(ix(pill.x + pill.w + 4)),
      y: Math.round(iy(pill.y + pill.h / 2)),
    },
    // Under the badge's lower edge, which with the #2093 anchor hangs clear of the
    // navbar band and composites over the transcript instead of the glass.
    bottom: {
      x0: Math.round(ix((capX + rightCapX) / 2)) - 2,
      x1: Math.round(ix((capX + rightCapX) / 2)) + 2,
      y0: Math.round(iy(pill.y + pill.h + 0.5)),
      y1: Math.round(iy(pill.y + pill.h + 2.5)),
    },
    // The badge's own border box, in image pixels. The gap between the ring and
    // the border is measured against `left.x1`, which IS the border's outer edge.
    borderX: Math.round(ix(pill.x)),
    pillBox: { x0: Math.round(ix(pill.x)), x1: Math.round(ix(pill.x + pill.w)), y0: Math.round(iy(pill.y)), y1: Math.round(iy(pill.y + pill.h)) },
    // 4 CSS px of slack: the ring is at most 2 CSS px out and the badge's own
    // box-shadow reaches a few px further, and both cancel between the two panes.
    slack: { x0: Math.round(ix(pill.x - 4)), x1: Math.round(ix(pill.x + pill.w + 4)), y0: Math.round(iy(pill.y - 4)), y1: Math.round(iy(pill.y + pill.h + 4)) },
  }
}

const maxChannelDelta = (a, b) => Math.max(Math.abs(a.r - b.r), Math.abs(a.g - b.g), Math.abs(a.b - b.b))

/**
 * The most-opaque ink pixel in a window, and the contrast it makes against the
 * surface the IDLE pane painted at the same coordinate.
 *
 * Comparing against the idle pane rather than against a sampled background colour
 * is what makes the number trustworthy: the badge's own `box-shadow` reaches
 * several pixels outside its border box and the navbar under it is translucent
 * glass with a gradient over a transcript, so any single "background" reference
 * would be measuring the halo or the gradient and calling it ink. Every pixel the
 * badge paints on its own is identical in both panes and cancels.
 */
function inkContrast(working, idle, box) {
  const x0 = Math.round(box.x0)
  const x1 = Math.round(box.x1)
  const y0 = Math.round(box.y0)
  const y1 = Math.round(box.y1)
  let best = null
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const ink = pixelAt(working, x, y)
      const surface = pixelAt(idle, x, y)
      if (!ink || !surface) continue
      const delta = maxChannelDelta(ink, surface)
      if (!best || delta > best.delta) best = { ink, surface, delta, x, y }
    }
  }
  if (!best || best.delta === 0) return null
  return { ink: best.ink, surface: best.surface, ratio: contrastRatio(best.ink, best.surface), at: { x: best.x, y: best.y } }
}

/**
 * Contiguous runs of disagreement along one row, and how much of the row they
 * cover. `runs` is the loudness number: a solid hairline is 1, and a dash pattern
 * is as many as the engine's dash period allows — Chromium's dash period is not
 * specified anywhere, so this file never predicts it, it counts what came out.
 */
function rowInk(a, b, band) {
  const runs = []
  let open = null
  let differing = 0
  for (let x = band.x0; x <= band.x1; x += 1) {
    const ink = maxChannelDelta(pixelAt(a, x, band.y) ?? { r: 0, g: 0, b: 0 }, pixelAt(b, x, band.y) ?? { r: 0, g: 0, b: 0 }) > INK_TOLERANCE
    if (ink) {
      differing += 1
      if (!open) open = { from: x, to: x }
      else open.to = x
    } else if (open) {
      runs.push(open)
      open = null
    }
  }
  if (open) runs.push(open)
  const span = band.x1 - band.x0 + 1
  return { runs: runs.length, differing, span, coverage: +(differing / span).toFixed(3), detail: runs }
}

/**
 * How much ink each treatment lays down on the same edge, in the same units:
 * `coverage` of the edge, times the ring's measured thickness.
 */
const inkArea = (ring) => +(ring.coverage * ring.thicknessPx).toFixed(3)

/**
 * A column scan PERPENDICULAR to the ring, which is where its thickness and its
 * distance from the badge's border are both readable.
 *
 * A horizontal scanline across the badge's left cap — the obvious place to look —
 * is TANGENT to the ring there, at the cap's extreme, so both columns adjacent to
 * the ring's edge get partial coverage and the ring reads a pixel wider than it
 * is. Measured that way, a 1px ring came out at 1.5px at a 24px root.
 *
 * "Core" rows are the ones painted at least half as strongly as the strongest row
 * in the window, so a 1px ring straddling two device rows counts as two rows and a
 * 1px ring sitting cleanly on a boundary counts as two as well, while the faint
 * antialiased shoulder beside it is excluded.
 */
function columnInk(working, idle, box, xs) {
  const perColumn = xs.map((x) => {
    const rows = []
    for (let y = Math.round(box.y0); y <= Math.round(box.y1); y += 1) {
      const ink = pixelAt(working, x, y)
      const surface = pixelAt(idle, x, y)
      rows.push({ y, delta: ink && surface ? maxChannelDelta(ink, surface) : 0 })
    }
    const strongest = rows.reduce((m, r) => Math.max(m, r.delta), 0)
    const core = rows.filter((r) => r.delta >= strongest / 2 && r.delta > INK_TOLERANCE)
    const contiguous = core.length ? core[core.length - 1].y - core[0].y + 1 : 0
    // The bare surface between the ring's inner edge and the badge's own border
    // box, counted as the rows between the two that carry no ink.
    const innerEdge = core.length ? core[core.length - 1].y : Math.round(box.y1)
    return {
      x,
      thicknessPx: +(contiguous / DPR).toFixed(2),
      gapPx: +(Math.max(0, Math.round(box.y1) - innerEdge) / DPR).toFixed(2),
      strongest,
    }
  })
  // The MAXIMUM across columns, because a dash pattern's thickness depends on
  // where the column lands: a column in a dash reads its full width and a column
  // in a gap reads nothing at all, so the median of a 50%-duty pattern is a coin
  // flip. The thickest column is the pattern's own width, and for a solid ring
  // every column agrees, which is what makes one statistic right for both.
  const thickest = perColumn.reduce((a, b) => (b.thicknessPx > a.thicknessPx ? b : a))
  return {
    thicknessPx: thickest.thicknessPx,
    gapPx: thickest.gapPx,
    columns: perColumn.length,
    thicknessSpread: {
      min: Math.min(...perColumn.map((c) => c.thicknessPx)),
      max: Math.max(...perColumn.map((c) => c.thicknessPx)),
    },
  }
}

/**
 * The decoder's own check. A colour only the probe paints is read back out of the
 * screenshot and compared against what the browser was told to paint, so "these
 * are the browser's pixels" is verified before any of them is believed. It runs
 * on all three panes, because a decoder that decoded one of them correctly and
 * another wrongly is exactly the failure every number below would inherit.
 */
function assertDecoderIsHonest(png) {
  if (png.width < 48 || png.height < 48) throw new Error('decoded PNG is smaller than the probe swatch')
  // An inset, so a screenshot taken at a fractional device position cannot put an
  // antialiased edge where the swatch's own colour is being checked.
  for (const [x, y] of [[8, 8], [24, 24], [40, 40]]) {
    const here = pixelAt(png, x, y)
    for (const [channel, want] of [['r', 51], ['g', 102], ['b', 153]]) {
      if (here[channel] !== want) {
        throw new Error(
          `the PNG decoder disagrees with the browser: read ${here[channel]} where ${want} was painted at (${x}, ${y})`,
        )
      }
    }
  }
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
      rollupOptions: { input: join(TMP, 'index.html') },
    },
  })
  const served = join(OUT, '.badge-working-ring-probe')
  if (!existsSync(join(served, 'index.html'))) {
    throw new Error(`probe build missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }

  const http = await serve(OUT)
  const port = http.address().port
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })

  /** One browser context: theme, root size, motion preference. */
  const openProbe = async ({ theme, rootPx, reducedMotion }) => {
    const context = await browser.newContext({
      viewport: { width: 1000, height: 900 },
      // Two image pixels per CSS pixel, so a 1px ring occupies two rows and the
      // scanlines can sample its interior rather than either antialiased edge.
      deviceScaleFactor: DPR,
      reducedMotion,
    })
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(String(e)))
    await page.goto(`http://127.0.0.1:${port}/.badge-working-ring-probe/index.html`, { waitUntil: 'networkidle' })
    await page.waitForSelector('[data-testid="pane-working"] .os-agent-pill', { timeout: 20000 })
    await page.evaluate(
      ([t, px]) => {
        document.documentElement.setAttribute('data-theme', t)
        document.documentElement.style.fontSize = `${px}px`
      },
      [theme, rootPx],
    )
    // Long enough for the navbar band's own `transition: background-color 150ms` to
    // finish after the theme is swapped. Sampling mid-transition measured a
    // half-blended glass surface, which moved the contrast sample by ~1% between
    // two otherwise identical runs — which is a property of the compositor, not
    // of the ring, and would make every number here a coin flip.
    await page.waitForTimeout(500)
    const geometry = await page.evaluate(MEASURE)
    const shots = {}
    for (const key of ['pane-working', 'pane-idle', 'pane-baseline']) {
      // Compare the ring on stable paint: the avatar's animated shadow changes
      // the surface below it, even though the ring itself never animates.
      shots[key] = decodePng(await (await page.$(`[data-testid="${key}"]`)).screenshot({ type: 'png', animations: 'disabled' }))
    }
    // The decoder is checked against the browser's own paint before any of its
    // output is believed, on every pane whose pixels this file will compare.
    for (const key of ['pane-working', 'pane-idle', 'pane-baseline']) assertDecoderIsHonest(shots[key])
    await context.close()
    return { geometry, shots, errors }
  }

  /** Everything this file claims, derived from one context's three screenshots. */
  const analyse = ({ geometry, shots, errors }) => {
    const w = geometry.working
    const i = geometry.idle
    const b = geometry.baseline
    const win = windows(w.pill, w.pane)
    const idle = shots['pane-idle']

    // The top edge, measured on the row the ring actually painted. The band is two
    // device rows deep for a 1px ring on a fractional offset, so the row with the
    // most ink is the ring's own and the other is its antialiased shoulder.
    const topRow = (() => {
      const candidates = [win.top.y, win.top.y + 1]
      let best = candidates[0]
      let bestDelta = -1
      for (const y of candidates) {
        const row = rowInk(shots['pane-working'], idle, { ...win.top, y })
        if (row.differing > bestDelta) {
          bestDelta = row.differing
          best = y
        }
      }
      return best
    })()
    const topRing = rowInk(shots['pane-working'], idle, { ...win.top, y: topRow })
    const topBase = rowInk(shots['pane-baseline'], idle, { ...win.top, y: topRow })

    // Thickness and gap, measured on a column PERPENDICULAR to the ring's top
    // edge, and for both treatments the same way. The bare surface between the
    // ring's inner edge and the badge's own border box is the gap the non-colour
    // channel rests on, and the row scan cannot read it: at the left cap the ring
    // is tangent to the scanline and measures a pixel wider than it is.
    const columnX = Math.round((win.top.x0 + win.top.x1) / 2)
    const column = {
      x: columnX,
      y0: win.pillBox.y0 - 6,
      // One device row short of the border box, so the last row in the window is
      // bare surface rather than the badge's own border hairline.
      y1: win.pillBox.y0 - 1,
    }
    // One column per CSS pixel across the flat top, so a dash pattern is sampled
    // at more than one phase.
    const columnXs = []
    for (let x = win.top.x0 + 2; x <= win.top.x1 - 2 && columnXs.length < 96; x += 2) columnXs.push(x)
    const capOf = (png) => columnInk(png, idle, column, columnXs)

    // Nothing outside the badge, plus four CSS pixels of slack, may differ. The
    // badge's box-shadow reaches further than that and cancels; anything that
    // lands out here is the ring spilling, or something else moving.
    const outsideDiffering = countDifferingOutside(shots['pane-working'], idle, win.slack)

    // Each treatment gets its contrast window from its OWN resolved outline, because
    // the two bands are at different rows: the shipped hairline's band sits 1.5 CSS
    // px outside the border box and the dashed baseline's sits 2px. A window shared
    // between them reads the dashed ring's bare gap and reports no ink at all.
    //
    // The sample is the most-opaque pixel over the WHOLE flat top rather than at
    // one x, for the same reason a single x is wrong for the thickness scan: a
    // dash pattern has gaps, and a window that lands in one measures nothing at
    // all. Which is also why a null here is a failure and not a skip — a
    // comparison that quietly did not happen looks exactly like one that passed.
    const flatXs = []
    for (let x = win.top.x0 + 2; x <= win.top.x1 - 2 && flatXs.length < 64; x += 4) flatXs.push(x)
    /** The most-opaque ink pixel along one flat edge, at that treatment's own band. */
    const edgeContrastFor = (target, png, edge) => {
      const out = target.outlineOffset ?? 0
      const thick = (target.outlineWidth ?? 0) / 2
      // `top` sits `offset + width/2` ABOVE the border box and `bottom` the same
      // distance below its LOWER edge, so the bottom's row is the top's plus the
      // badge's own height. Reading one as the other samples the gap beside the
      // ring and reports nothing at all.
      const row = Math.round(
        (target.pill.y +
          (edge === 'bottom' ? target.pill.h : 0) +
          (edge === 'bottom' ? 1 : -1) * (out + thick) -
          target.pane.y) *
          DPR,
      )
      let best = null
      for (const x of flatXs) {
        const sample = inkContrast(png, idle, { x0: x - 1, x1: x + 1, y0: row - 1, y1: row + 2 })
        if (sample && (!best || maxChannelDelta(sample.ink, sample.surface) > best.delta)) {
          best = { ...sample, delta: maxChannelDelta(sample.ink, sample.surface) }
        }
      }
      return best
    }

    return {
      errors,
      geometry,
      theme: geometry.theme,
      rootPx: geometry.rootPx,
      // Ring present, and how it is shaped. Both numbers come off one row.
      topRuns: topRing.runs,
      coverage: topRing.coverage,
      baselineTopRuns: topBase.runs,
      baselineCoverage: topBase.coverage,
      // Thickness and gap, measured perpendicular to the ring for BOTH treatments,
      // so the "quieter" claim is a comparison between two measured rings in one
      // build rather than between a measurement and a comment.
      cap: capOf(shots['pane-working']),
      baselineCap: capOf(shots['pane-baseline']),
      // Contrast, from painted pixels, at every surface the ring crosses: the flat
      // top and both caps sit over the navbar's glass, the lower edge hangs over
      // the transcript. Each window is a few device pixels so the most-opaque pixel
      // in it is the ring's own colour rather than a blend with the surface.
      contrast: {
        top: edgeContrastFor(w, shots['pane-working'], 'top'),
        leftCap: inkContrast(shots['pane-working'], idle, {
          x0: win.left.x0 + 2,
          x1: win.left.x1 - 1,
          y0: win.left.y - 2,
          y1: win.left.y + 2,
        }),
        rightCap: inkContrast(shots['pane-working'], idle, {
          x0: win.right.x0 + 1,
          x1: win.right.x1 - 2,
          y0: win.right.y - 2,
          y1: win.right.y + 2,
        }),
        bottom: edgeContrastFor(w, shots['pane-working'], 'bottom'),
      },
      // The baseline's contrast on ITS OWN band, on both flat edges, so "more
      // legible" is measured and not argued.
      baselineContrast: {
        top: edgeContrastFor(b, shots['pane-baseline'], 'top'),
        bottom: edgeContrastFor(b, shots['pane-baseline'], 'bottom'),
      },
      outsideDiffering,
      boxesAgree:
        Math.abs(w.pill.w - i.pill.w) < 0.01 &&
        Math.abs(w.pill.h - i.pill.h) < 0.01 &&
        Math.abs(w.pill.w - b.pill.w) < 0.01 &&
        Math.abs(w.pill.h - b.pill.h) < 0.01,
      sameSize:
        shots['pane-working'].width === shots['pane-idle'].width &&
        shots['pane-working'].width === shots['pane-baseline'].width,
    }
  }

  const results = []
  let reducedMotion = null
  try {
    for (const c of CASES) {
      const captured = await openProbe({ theme: c.theme, rootPx: c.rootPx, reducedMotion: 'no-preference' })
      results.push({ case: c.label, expectedTheme: c.theme, ...analyse(captured) })
    }
    // The reduced-motion half needs the media feature itself, so it is a separate
    // context rather than another case in the sweep. It is the case the ring
    // EXISTS for: the avatar's own pulse is `animation: none !important` here, so
    // the ring is the entire "this seat is working" signal.
    reducedMotion = {
      ...analyse(
        await openProbe({ theme: 'dark', rootPx: 16, reducedMotion: 'reduce' }),
      ),
      case: 'prefers-reduced-motion: reduce',
    }
  } finally {
    await browser.close()
    http.close()
  }

  const failures = []
  const fail = (caseLabel, msg) => failures.push(`[${caseLabel}] ${msg}`)
  // The one-glance table, first, because the JSON below is the evidence and
  // nobody reads 20,000 characters of it to find the four numbers that decide
  // whether the ring is any good.
  const cells = (r) => {
    const g = r.geometry.working
    const c = r.contrast
    const at = (v) => (v ? v.ratio : 'none')
    return [
      r.case.padEnd(31),
      `pill ${String(g.pill.w).padStart(6)}x${String(g.pill.h).padStart(3)}`,
      `runs ${String(r.topRuns).padStart(2)} vs base ${String(r.baselineTopRuns).padStart(2)}`,
      `thick ${r.cap.thicknessPx}px gap ${r.cap.gapPx}px (base ${r.baselineCap.thicknessPx}px)`,
      `cover ${r.coverage} vs base ${r.baselineCoverage}`,
      `contrast top ${at(c.top)} L ${at(c.leftCap)} R ${at(c.rightCap)} bottom ${at(c.bottom)}`,
      `base top ${at(r.baselineContrast.top)} base bottom ${at(r.baselineContrast.bottom)}`,
    ].join(' | ')
  }
  for (const r of [...results, reducedMotion]) console.log(cells(r))
  console.log('')
  console.log(JSON.stringify({ cases: results, reducedMotion }, null, 2))

  for (const r of [...results, reducedMotion]) {
    const w = r.geometry.working
    const i = r.geometry.idle
    const b = r.geometry.baseline

    if (r.errors.length) fail(r.case, `page threw: ${r.errors.join(' | ')}`)
    if (r.theme !== r.expectedTheme && r.case !== 'prefers-reduced-motion: reduce') {
      fail(r.case, `the theme attribute resolved to ${r.theme}`)
    }
    if (!r.sameSize) fail(r.case, 'the three panes did not screenshot at one size, so their pixels cannot be compared')
    if (!r.boxesAgree) {
      fail(r.case, 'the three badges are not the same size, so the comparison measured a layout change')
    }

    // 1. PRESENCE, BOTH STATES, read off the attribute that drives the rule.
    if (w.avatarActive !== 'true') {
      fail(r.case, `the working badge's avatar stamped data-avatar-active="${w.avatarActive}"`)
    }
    if (i.avatarActive === 'true') fail(r.case, 'the idle badge stamped data-avatar-active="true"')
    if (b.avatarActive !== 'true') fail(r.case, 'the baseline badge did not mount active')
    if (!(r.topRuns > 0 && r.coverage > 0.5)) {
      fail(r.case, `no ring painted: ${r.topRuns} run(s), coverage ${r.coverage}`)
    }
    // "Absent when idle" is not a separate measurement: the idle badge IS the
    // reference the ring is subtracted from, so a ring that painted on it would
    // cancel out and leave nothing to find here.
    if (w.outlineStyle !== 'solid') fail(r.case, `the ring resolves to outline-style:${w.outlineStyle}, not solid`)
    if (i.outlineStyle !== 'none') {
      fail(r.case, `the idle badge resolves outline-style:${i.outlineStyle}; the ring is not gated on the avatar`)
    }

    // 2. GEOMETRY. The ring is a SECOND hairline, so it has to be a hairline's
    //    width and it has to stand clear of the badge's own border.
    if (!(w.outlineWidth >= MIN_RING_PX && w.outlineWidth <= MAX_RING_PX)) {
      fail(r.case, `the ring resolves to ${w.outlineWidth}px; expected ${MIN_RING_PX}-${MAX_RING_PX}px`)
    }
    if (!(r.cap.thicknessPx >= MIN_RING_PX && r.cap.thicknessPx <= MAX_RING_PX)) {
      fail(r.case, `the ring measures ${r.cap.thicknessPx}px on a column perpendicular to its top edge, outside ${MIN_RING_PX}-${MAX_RING_PX}px`)
    }
    if (!(r.cap.gapPx >= MIN_GAP_PX)) {
      fail(
        r.case,
        `${r.cap.gapPx}px of bare surface between the ring and the badge's border, under ${MIN_GAP_PX}px; a ring welded to the border is one hairline twice`,
      )
    }
    if (!(w.outlineOffset >= 1)) {
      fail(r.case, `the ring's outline-offset is ${w.outlineOffset}; it must paint outside the border box`)
    }

    // 3. CONTRAST, FROM PAINTED PIXELS, ON EVERY SURFACE THE RING CROSSES.
    //
    //    TWO TIERS, and the reason is arithmetic rather than convenience.
    //
    //    The top and the two caps are read against surfaces the badge does not
    //    paint under itself — the navbar's translucent glass and the pane behind
    //    it — so those hold the full WCAG 1.4.11 non-text floor of 3:1, and the
    //    worst of them decides it.
    //
    //    The badge's LOWER edge hangs past the navbar's bottom edge and lands on the
    //    backdrop of the badge's own drop shadow, which the badge itself has lifted
    //    to about #2d2d2d in the dark scheme. Dark `--color-primary` has relative
    //    luminance 0.155 against that surface's 0.026, so 2.70:1 is the CEILING for
    //    ANY ring painted in that token at that spot — 3:1 there is arithmetically
    //    out of reach without either a different colour or a lighter badge shadow,
    //    and the ring's colour is pinned to `--color-primary` by
    //    `tests/unit/test_badge_field_css_1901.py`. So the bar at that one spot is
    //    not a smaller number; it is a different property: the ring must be
    //    decisively better than the treatment it replaced, on those same pixels,
    //    and it must not regress.
    const openSamples = Object.entries(r.contrast)
      .filter(([where, v]) => where !== 'bottom' && v && typeof v.ratio === 'number')
      .map(([where, v]) => [where, v])
    if (openSamples.length < 3) {
      fail(
        r.case,
        `only ${openSamples.length} of the 3 open-surface contrast samples were readable; the surfaces under the ring were not all covered`,
      )
    }
    const worstOpen = openSamples.reduce((a, c) => (c[1].ratio < a[1].ratio ? c : a))
    if (!(worstOpen[1].ratio >= MIN_CONTRAST)) {
      fail(r.case, `the ring measures ${worstOpen[1].ratio}:1 at the ${worstOpen[0]} sample, under ${MIN_CONTRAST}:1`)
    }
    const shadowed = r.contrast.bottom
    if (!shadowed) {
      fail(r.case, 'the lower edge painted no readable ink; the ring is not drawn all the way round')
    } else if (!r.baselineContrast.bottom) {
      fail(r.case, 'the dashed baseline painted no readable ink on the lower edge; the comparison measured nothing')
    } else if (!(shadowed.ratio - r.baselineContrast.bottom.ratio >= MIN_SHADOWED_MARGIN)) {
      fail(
        r.case,
        `over the badge's own drop shadow the ring measures ${shadowed.ratio}:1 against the dashed baseline's ${r.baselineContrast.bottom.ratio}:1, a margin of ${+(shadowed.ratio - r.baselineContrast.bottom.ratio).toFixed(2)} under ${MIN_SHADOWED_MARGIN}`,
      )
    }

    // 4. LOUDNESS, MEASURED. A hairline is one run; the dash pattern it replaced is
    //    many. The A/B is between two rings painted by the same build.
    if (!(r.topRuns === 1)) {
      fail(r.case, `the ring is ${r.topRuns} separate painted runs along its top edge; it must be one hairline`)
    }
    if (!(r.baselineTopRuns > r.topRuns)) {
      fail(
        r.case,
        `the dashed baseline resolved to ${r.baselineTopRuns} runs against the shipped ring's ${r.topRuns}; the A/B measured nothing`,
      )
    }
    // The loudness comparison, as a quantity: how much ink each treatment lays on
    // the same edge, `coverage × width`. The two move in OPPOSITE directions — the
    // hairline covers MORE of the edge and is half as wide — so neither number
    // alone says "quieter" and only their product does. It is also why this could
    // not have been done by dimming the old ring: dimming trades the old ring's
    // coverage for contrast, and contrast is the axis that was already failing.
    const shippedInk = inkArea({ coverage: r.coverage, thicknessPx: r.cap.thicknessPx })
    const baselineInk = inkArea({ coverage: r.baselineCoverage, thicknessPx: r.baselineCap.thicknessPx })
    if (!(shippedInk < baselineInk)) {
      fail(
        r.case,
        `the shipped ring lays ${shippedInk} of ink on the edge against the dashed baseline's ${baselineInk}`,
      )
    }
    if (!(r.cap.thicknessPx < r.baselineCap.thicknessPx)) {
      fail(
        r.case,
        `the ring measures ${r.cap.thicknessPx}px thick against the dashed baseline's ${r.baselineCap.thicknessPx}px; it must be the lighter of the two`,
      )
    }
    // …and it has to be MORE legible while being quieter, or the quietness was
    // bought with visibility. The dashed treatment measured 2.05:1 in dark and
    // 2.70:1 in light — under the floor this gate holds — so this is the half of
    // #2110 the operator's complaint was really about.
    if (!r.baselineContrast.top) {
      fail(r.case, 'the dashed baseline painted no readable ink on the flat top edge; the A/B measured nothing')
    } else if (!(r.contrast.top.ratio > r.baselineContrast.top.ratio)) {
      fail(
        r.case,
        `the shipped ring measures ${r.contrast.top.ratio}:1 against the dashed baseline's ${r.baselineContrast.top.ratio}:1 on the same surface`,
      )
    }

    // The ring must reach no layout and must not spill: nothing outside the badge
    // plus four CSS pixels of slack may differ between a working and an idle seat.
    // The badge's own box-shadow reaches further than that and cancels between the
    // two panes, so anything counted out here is the ring or something else moving.
    if (r.outsideDiffering !== 0) {
      fail(
        r.case,
        `${r.outsideDiffering} pixels differ outside the badge and 4px of slack; the ring spilled or something else moved`,
      )
    }

    for (const chain of w.clipChain) {
      if (chain.overflow !== 'visible' || (chain.clipPath && chain.clipPath !== 'none')) {
        fail(r.case, `${chain.el} clips the badge's ring (overflow:${chain.overflow}, clip-path:${chain.clipPath})`)
      }
    }
  }

  // 5. REDUCED MOTION: the ring has to be the whole signal there, unchanged.
  const base = results.find((r) => r.case === 'dark 1.0x')
  if (!reducedMotion) {
    failures.push('[prefers-reduced-motion: reduce] the context never reported a measurement')
  } else if (base) {
    const rm = reducedMotion
    if (!(rm.geometry.working.avatarActive === 'true')) {
      failures.push('[prefers-reduced-motion: reduce] the badge did not mount active')
    }
    if (!(rm.topRuns === 1 && rm.coverage > 0.5)) {
      failures.push(
        `[prefers-reduced-motion: reduce] the ring is ${rm.topRuns} run(s) at coverage ${rm.coverage}; it is the only signal left`,
      )
    }
    for (const [prop, floor, ceiling] of [
      ['outlineWidth', MIN_RING_PX, MAX_RING_PX],
      ['outlineStyle', 'solid', 'solid'],
    ]) {
      const rmValue = rm.geometry.working[prop]
      if (rmValue !== base.geometry.working[prop]) {
        failures.push(
          `[prefers-reduced-motion: reduce] the ring's ${prop} is ${rmValue} against ${base.geometry.working[prop]} without the media feature`,
        )
      }
      if (prop === 'outlineWidth' && !(rmValue >= floor && rmValue <= ceiling)) {
        failures.push(`[prefers-reduced-motion: reduce] the ring is ${rmValue}px, outside ${floor}-${ceiling}px`)
      }
    }
    for (const where of Object.keys(rm.contrast)) {
      const a = rm.contrast[where]
      const c = base.contrast[where]
      if (a && c && a.ratio !== c.ratio) {
        failures.push(
          `[prefers-reduced-motion: reduce] the ring's measured contrast at the ${where} sample changed: ${a.ratio} against ${c.ratio}`,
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
  const worstOpen = results
    .flatMap((r) =>
      Object.entries(r.contrast)
        .filter(([where]) => where !== 'bottom')
        .map(([, v]) => v && v.ratio),
    )
    .filter((v) => typeof v === 'number')
    .reduce((a, b) => Math.min(a, b))
  const worstShadowed = results
    .flatMap((r) => Object.entries(r.contrast).filter(([where]) => where === 'bottom').map(([, v]) => v && v.ratio))
    .filter((v) => typeof v === 'number')
    .reduce((a, b) => Math.min(a, b))
  const first = results[0]
  console.log(
    `\nPASS: the ring paints only when the avatar is active — one ${first.geometry.working.outlineWidth}px ` +
      `hairline, ${first.cap.thicknessPx}px measured perpendicular to its top edge with ${first.cap.gapPx}px of bare surface ` +
      `between it and the badge's border — in both schemes at 1.0x and 1.5x. It clears ${MIN_CONTRAST}:1 against every ` +
      `open surface it crosses (worst measured ${worstOpen}:1) and reaches ${worstShadowed}:1 over the badge's own drop ` +
      `shadow, where that token's ceiling is about 2.7:1 and the dashed ring it replaced managed ` +
      `${first.baselineContrast.bottom.ratio}:1. It reaches no layout, spills nothing, and is unchanged under ` +
      `prefers-reduced-motion — against the ${first.baselineTopRuns}-run ${first.baselineCap.thicknessPx}px dashed ring it ` +
      `replaced in the same build, which measured ${first.baselineContrast.top.ratio}:1 at the same spot.`,
  )
}

/** Pixels that differ OUTSIDE the given box, in image pixels. */
function countDifferingOutside(a, b, box) {
  if (a.width !== b.width || a.height !== b.height) return -1
  let n = 0
  for (let y = 0; y < a.height; y += 1) {
    for (let x = 0; x < a.width; x += 1) {
      if (x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1) continue
      if (maxChannelDelta(pixelAt(a, x, y), pixelAt(b, x, y)) > INK_TOLERANCE) n += 1
    }
  }
  return n
}

try {
  await main()
} finally {
  rmSync(TMP, { recursive: true, force: true })
}
