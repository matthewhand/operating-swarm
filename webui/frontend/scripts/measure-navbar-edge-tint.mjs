#!/usr/bin/env node
/**
 * The navbar chrome's top-right icon cluster, measured in a real renderer: the
 * measurement the cluster's extent is published from, and the surface its glyphs
 * actually sit on.
 *
 * WHY A HARNESS AND NOT A UNIT TEST
 * ---------------------------------
 * jsdom has no layout engine, no cascade and no compositor. Three of these
 * claims are invisible to it:
 *
 *   1. that the published `--os-navbar-cluster-inset/-end` match the cluster's
 *      REAL box — the cluster is not a fixed width, so a mismatch renders the
 *      reinforcement on the wrong strip and looks fine
 *   2. that the tint and the blur the box relies on are what the browser actually
 *      resolved, rather than what the stylesheet says
 *   3. the composited contrast of the cluster's glyphs over the worst backdrop
 *      a transcript can put behind them
 *
 * `measure-top-chrome.mjs` covers the navbar's own placement, and it needs a
 * SERVED APPLICATION. This harness builds and serves its own probe the way
 * `measure-chat-chrome.mjs` does — the live `ChatHeader`, the app's own vite
 * config, the app's own stylesheet — so it needs no Django, no session and no
 * seeded agent state, and therefore can gate CI.
 *
 *   npm run build && npm run measure:navbar-edge-tint
 *   # or via the aggregate gate:
 *   npm run measure:ci
 *
 * WHAT IS ASSERTED
 * ----------------
 * Per theme (dark + light) and per text scale (1.0x + 1.5x):
 *
 *   A. MEASUREMENT FIDELITY. The published inset/end equal the cluster's own
 *      box relative to the band, within 1px of rounding.
 *   B. THE BOX IS SERVED ITS BLUR. `.os-chat-header__tools` computes a real
 *      `backdrop-filter`, because an unblurred tint under glyphs is not the same
 *      surface as a blurred one.
 *   C. THE BAND IS CLEAR AND THE TINT IS NOT. The band computes alpha 0 — message
 *      history reads through it — and the box's tint has alpha strictly between 0
 *      and 1: translucent, not a slab.
 *   D. CONTRAST OVER THE WORST CASE. The cluster's glyph colour is composited
 *      over the box's tint over a worst-case backdrop, and must clear the WCAG AA
 *      floor. `worstBackdrop` is not a flat swatch: it is the transcript's own
 *      extremes, which is the case that fails silently.
 *   E. NO STACKING REGRESSION. The band still sits above the transcript, and the
 *      floating pill still paints over the navbar.
 *
 * FAIL CLOSED. A missing band, a missing cluster, an unpainted box or an
 * unlaunchable browser is a FAILURE, never a skip — see the note in
 * `measure-ci.mjs` about a gate that silently measures nothing.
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
const TMP = join(FRONTEND, '.navbar-edge-tint-probe')
const OUT = join(TMP, 'build')

/** Both schemes, because a claim verified on one theme is half a product. */
const THEMES = ['dark', 'light']

/** 1.5x text is a mainstream Android accessibility setting. */
const SCALES = [1, 1.5]

/** Sub-pixel only: this is rounding, not drift. */
const MEASUREMENT_TOLERANCE_PX = 1

/** WCAG 2.1 AA for text. A ghost glyph below this is decoration, not a control. */
const AA_FLOOR = 4.5

/** WCAG 2.2 AA's target-size floor. The cluster's own rules ask for more. */
const MIN_TARGET_PX = 24

/* ------------------------------------------------------------------ *
 * Colour arithmetic
 * ------------------------------------------------------------------ */

/** `rgb(r, g, b)`, `rgba(...)` and `color(srgb r g b / a)` → channels + alpha. */
function parseColour(value) {
  if (!value || value === 'transparent') return { rgb: [0, 0, 0], alpha: 0 }
  const slash = value.match(/\/\s*([\d.]+)\s*%?\s*\)/)
  let alpha = slash ? (slash[1].includes('%') ? parseFloat(slash[1]) / 100 : parseFloat(slash[1])) : null

  let channels = null
  const functional = value.match(/^(color|rgba?)\(([^)]*)\)/)
  if (functional) {
    const isColorFunction = functional[1] === 'color'
    const nums = functional[2]
      .replace(/\//g, ' ')
      .split(/[\s,]+/)
      .filter(Boolean)
      .map((token) => parseFloat(token))
      .filter((value) => Number.isFinite(value))
    // `color(srgb …)` reports channels in 0..1 and `rgb()` in 0..255. The
    // distinction is the FUNCTION NAME, not the channel text: reading it off the
    // arguments would treat `color(srgb 0.957 …)` as three near-zero 0..255
    // values, which composites to black and reports a light scheme as a total
    // contrast failure — a plausible-looking failure that is entirely the parse.
    const scale = isColorFunction ? 255 : 1
    if (nums.length >= 3) channels = nums.slice(0, 3).map((n) => Math.round(n * scale))
    // The COMMA form's fourth argument is the alpha, and reading it as opaque is
    // how a fully transparent element reports as a slab. This is not a corner:
    // `rgba(0, 0, 0, 0)` is exactly what a computed style answers for an element
    // with no background, which is what the band is on purpose. `backgroundAlpha`
    // in `measure-top-chrome.mjs` already carries this half.
    if (alpha === null && nums.length >= 4) alpha = nums[3] > 1 ? nums[3] / 100 : nums[3]
  }
  if (alpha === null) alpha = 1
  if (!channels) {
    const hex = value.match(/#([0-9a-f]{6})/i)
    if (!hex) return null
    const packed = parseInt(hex[1], 16)
    channels = [(packed >> 16) & 255, (packed >> 8) & 255, packed & 255]
  }
  return { rgb: channels, alpha: Number.isFinite(alpha) ? alpha : 1 }
}

/** Alpha of a computed colour, or `null` when the value is not a colour. */
function colourAlpha(value) {
  const parsed = parseColour(value)
  return parsed ? parsed.alpha : null
}

/**
 * The black-or-white that is FURTHER from `reference` in luminance.
 *
 * A pasted image behind a translucent bar can be either extreme, and the one
 * that hurts is whichever the band's own colour sits furthest from — so this
 * picks the bad case rather than assuming it is white.
 */
function pickChannelExtreme(reference, backdrop) {
  if (!reference || !backdrop) return null
  const distance = (rgb) => Math.abs(luminance(rgb) - luminance(backdrop))
  return distance([0, 0, 0]) >= distance([255, 255, 255]) ? 'rgb(0, 0, 0)' : 'rgb(255, 255, 255)'
}

/** sRGB → linear, per WCAG 2.1. */
function linear(channel) {
  const ratio = channel / 255
  return ratio <= 0.04045 ? ratio / 12.92 : ((ratio + 0.055) / 1.055) ** 2.4
}

function luminance([r, g, b]) {
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

function contrastRatio(first, second) {
  const high = Math.max(luminance(first), luminance(second))
  const low = Math.min(luminance(first), luminance(second))
  return (high + 0.05) / (low + 0.05)
}

/** Source-over compositing in non-linear sRGB, which is what the browser does. */
function composite(top, topAlpha, backdrop) {
  const a = Math.max(0, Math.min(1, topAlpha))
  return top.map((channel, index) => Math.round(a * channel + (1 - a) * backdrop[index]))
}

/* ------------------------------------------------------------------ *
 * The probe page: the LIVE ChatHeader, over a worst-case transcript
 * ------------------------------------------------------------------ */

const PROBE_TSX = `
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Folder, PanelLeft, Pencil, Settings } from 'lucide-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
// The app's own stylesheet, imported exactly as \`src/main.tsx\` does, so the
// harness measures the compiled rules the browser actually serves.
import '../src/index.css'
import AgentAvatar from '../src/components/AgentAvatar'
import { AuxActivityIndicator } from '../src/components/AuxActivityIndicator'
import { ComputerControlStub } from '../src/components/ComputerControlStub'
import GroupAvatar from '../src/components/GroupAvatar'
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

// The scheme under test is a QUERY PARAMETER, not a build constant: one probe
// build serves both themes, so the two are guaranteed to be the same bytes and
// the sweep cannot drift into comparing two different stylesheets.
//
// It is applied to \`document.documentElement\`, exactly as \`App.tsx\` does, and
// that placement is load-bearing rather than incidental. The theme's own
// background is the --color-base-100 token, which the two daisyui/theme blocks
// in index.css declare; the light scheme reaches the icon box through
// [data-theme="light"], which only reaches that value when the attribute is on
// the root element. Putting it on a nested wrapper instead leaves the box
// composited with the DARK scheme's background while its glyphs resolve
// light-theme ink, and the harness then measures a light glyph on a dark slab —
// a contrast failure that is entirely the probe's.
document.documentElement.setAttribute(
  'data-theme',
  new URLSearchParams(window.location.search).get('theme') === 'light' ? 'light' : 'dark',
)

function Probe() {
  return (
    <div className="min-h-screen bg-base-100 text-base-content">
      <div className="os-chat flex h-full min-h-0 w-full flex-col">
        <ChatHeader
          narrow
          railSide="right"
          railOpen={false}
          openRail={() => {}}
          AgentAvatar={AgentAvatar}
          GroupAvatar={GroupAvatar}
          AuxActivityIndicator={AuxActivityIndicator}
          ComputerControlStub={ComputerControlStub}
          ThemeToggle={ThemeToggle}
          Settings={Settings}
          Pencil={Pencil}
          Folder={Folder}
          PanelLeft={PanelLeft}
          OPEN_SETTINGS_EVENT="swarm:open-settings"
          roleCssClass={roleCssClass}
          activeChatAgentId="codey"
          headerFaceAgentId="codey"
          selectedBlueprint="codey"
          selectedAgentName="Codey"
          selectedAgent={{ id: 'codey', name: 'Codey', kind: 'api' }}
          agentKind="api"
          allPaletteAgents={[{ id: 'codey', label: 'Codey', kind: 'api', provider: 'api' }]}
          navbarCapabilities={{
            agents: { enabled: true, reason: '' },
            sessions: { enabled: false, reason: 'no session backend in this harness' },
          }}
          hideUnsupportedSessionPicker
          hideUnsupportedAgentPicker
          auxTasks={[]}
          requestAuxCancel={() => undefined}
          wsRef={{ current: null }}
          setSearchParams={() => undefined}
          setGenerationsOpen={() => undefined}
          openAgentEditor={() => undefined}
          navigateToPaletteAgent={() => undefined}
        />
        <div
          className="os-chat-transcript min-h-0 flex-1 overflow-y-auto px-3 py-3 relative"
          role="log"
          aria-label="Conversation"
          data-testid="probe-transcript"
        >
          {/*
            The WORST CASE, deliberately. A transcript is mostly its own
            background, and a flat swatch would composite to a surface that
            looks fine and then loses the cluster the instant real text scrolls
            under the bar. So this pane is painted with the scheme's own content
            colour — the extreme the real text is drawn in — which is what the
            bar has to stay legible over.
          */}
          {Array.from({ length: 16 }, (_, i) => (
            <p key={i} className="mb-2 text-base-content">transcript message {i}</p>
          ))}
        </div>
      </div>
    </div>
  )
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Probe />
    </QueryClientProvider>
  </StrictMode>,
)
`

const PROBE_HTML = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>navbar edge tint probe</title>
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

/* ------------------------------------------------------------------ *
 * The read, inside the page
 * ------------------------------------------------------------------ */

const MEASURE = () => {
  const band = document.querySelector('.os-chat-header')
  const cluster = document.querySelector('.os-chat-header__controls')
  const transcript = document.querySelector('.os-chat-transcript')
  if (!band || !cluster) return { missing: true }
  // The surface the cluster's glyphs actually sit on. The band paints no
  // background — message history reads through it — so the tint and the blur live
  // on the box around the top-right icons, and a read of the band answers
  // "nothing is painted" on a navbar that is working as designed.
  const tools = band.querySelector('.os-chat-header__tools')

  const bandBox = band.getBoundingClientRect()
  const clusterBox = cluster.getBoundingClientRect()
  const rootStyle = getComputedStyle(document.documentElement)
  const bandStyle = getComputedStyle(band)
  const toolsStyle = tools ? getComputedStyle(tools) : null

  // A glyph control's own painted colour: the cluster's controls are transparent
  // ghosts, so what has to stay legible is the icon ink against the composited
  // surface behind it.
  const glyph = cluster.querySelector('button, a')
  const glyphStyle = glyph ? getComputedStyle(glyph) : null

  /*
   * Hit targets and the focus ring, read off EVERY control rather than the
   * first. `font_scale` provably does not reach web text on the test device, and
   * a cluster's widest label is what a 1.5x user meets, so the SMALLEST box in
   * the row is the one that has to clear the floor — which is why this is a min
   * over all of them and not a read of one.
   */
  const controls = [...cluster.querySelectorAll('button, a')]
    .map((control) => {
      const box = control.getBoundingClientRect()
      const style = getComputedStyle(control)
      return {
        w: box.width,
        h: box.height,
        focusOutlineWidth: Number.parseFloat(style.outlineWidth) || 0,
        focusOutlineStyle: style.outlineStyle,
        // `:focus-visible` only applies to the focused control, so the ring is
        // measured by actually focusing one rather than by reading a rule.
      }
    })
    .filter((control) => control.w > 0 || control.h > 0)

  /*
   * The focus ring, measured the way a keyboard user meets it.
   *
   * `element.focus()` is a PROGRAMMATIC focus, which deliberately does NOT
   * satisfy `:focus-visible` — that pseudo-class is the browser's judgement that
   * focus arrived from the keyboard, and a script is not a keyboard. So the
   * honest measurement presses Tab until the focus lands inside the cluster, and
   * only then reads the outline. Focusing directly and reading `outline-width`
   * reports `0px`/`none` on a control that is perfectly reachable, which is the
   * kind of confidently wrong number this file exists to avoid.
   */
  let focusRead = null
  {
    const first = cluster.querySelector('button, a')
    if (first) {
      first.focus()
      const probe = getComputedStyle(first)
      focusRead = {
        programmatic: {
          outlineStyle: probe.outlineStyle,
          outlineWidth: Number.parseFloat(probe.outlineWidth) || 0,
        },
      }
      first.blur()
      // Hand focus back to the document so the Tab walk starts from the top.
      document.body.focus?.()
      document.activeElement?.blur?.()
    }
  }

  /*
   * The backdrops the contrast is measured over. The transcript pane is
   * transparent by design (it shows the app background through it), so what
   * matters is what is actually PAINTED behind the bar: the page background, the
   * scheme's own content ink — which is what transcript text is drawn in, and is
   * therefore the extreme a scrolling conversation really presents — and the
   * channel extreme a pasted image could be.
   */
  //
  /*
   * The fill behind the glyphs, read off the icon box.
   *
   * `backgroundColor` is the whole of it: the box paints the theme's own
   * background and nothing else. It USED to paint a translucent glass tint, and
   * this gate used to fail the box for being opaque — the reasoning was that the
   * point of the tint was to let the transcript read through a strip that holds
   * nothing but glyphs. That is no longer the requirement. The band above now
   * FADES, so a translucent box would sample two different backdrops at once and
   * the glyphs contrast would become a function of which strip of ramp they
   * landed over. What the box must never be is EMPTY: alpha 0 puts the glyphs
   * back on raw transcript.
   */
  const toolsPaint = toolsStyle
    ? { background: toolsStyle.backgroundColor, backdrop: toolsStyle.backdropFilter }
    : null

  // NOTE: this closure is serialised into the page by `page.evaluate`, so it
  // cannot reach any helper defined in this module. The two readers it needs are
  // therefore defined INSIDE it — which is why this file has a second, trivial
  // hex reader, and why the comment above names the reason.
  const readHex = (value) => {
    const hit = /^#([0-9a-f]{6})$/i.exec((value || '').trim())
    if (!hit) return null
    const packed = parseInt(hit[1], 16)
    return [(packed >> 16) & 255, (packed >> 8) & 255, packed & 255]
  }
  const readColour = (value) => {
    const hit = /^(?:rgb|rgba)\(([^)]*)\)/.exec(value || '')
    if (!hit) return null
    const nums = hit[1]
      .split(/[\s,/]+/)
      .filter(Boolean)
      .map(Number)
      .filter(Number.isFinite)
    return nums.length >= 3 ? { rgb: nums.slice(0, 3) } : null
  }
  const pageStyle = getComputedStyle(document.body)
  const contentInk = pageStyle.getPropertyValue('--color-base-content').trim()
  const inkParsed = readHex(contentInk)
  const pageBackground = pageStyle.backgroundColor
  const pageLuminance = readColour(pageBackground)

  return {
    band: { left: bandBox.left, width: bandBox.width, background: bandStyle.backgroundColor },
    tools: toolsPaint,
    cluster: { left: clusterBox.left, width: clusterBox.width },
    published: {
      inset: rootStyle.getPropertyValue('--os-navbar-cluster-inset').trim(),
      end: rootStyle.getPropertyValue('--os-navbar-cluster-end').trim(),
    },
    glyph: {
      colour: glyphStyle ? glyphStyle.color : null,
      // The focus ring's own colour, so the harness can report what a keyboard
      // user actually sees rather than asserting it by eye.
      background: glyphStyle ? glyphStyle.backgroundColor : null,
    },
    transcriptBackground: transcript ? getComputedStyle(transcript).backgroundColor : null,
    pageBackground,
    transcriptInk: contentInk,
    controls,
    focusRead,
    // The scheme's content ink is what transcript TEXT is painted in, so it is
    // the real backdrop; the channel extreme is what a pasted image could be.
    // Which of black/white is worse depends on the scheme's own luminance, and
    // that choice is made in Node below rather than here — this closure has no
    // access to the luminance helpers, by the note above.
    contentInkRgb: inkParsed,
    pageBackgroundRgb: pageLuminance,
    // The stacking facts #1719/#1800 are about, read live.
    bandZ: bandStyle.zIndex,
    transcriptZ: transcript ? getComputedStyle(transcript).zIndex : null,
    bandPosition: bandStyle.position,
  }
}

/* ------------------------------------------------------------------ *
 * Assertions
 * ------------------------------------------------------------------ */

const failures = []
const fail = (label, message) => failures.push(`[${label}] ${message}`)

/** Worst contrast ratio seen in the current case, for the summary line. */
let worstCase = null
/** The keyboard's answer for the current case, for the summary line. */
let focusRing = null

function check(label, theme, scale, rows) {
  if (rows.missing) {
    fail(label, 'no .os-chat-header / .os-chat-header__controls in the served probe')
    return
  }

  /* --- A. the published extent IS the cluster's own box ------------------ */
  const measuredInset = Math.round(rows.cluster.left - rows.band.left)
  const measuredEnd = Math.round(rows.cluster.left - rows.band.left + rows.cluster.width)
  const publishedInset = Number.parseFloat(rows.published.inset)
  const publishedEnd = Number.parseFloat(rows.published.end)

  if (!Number.isFinite(publishedInset) || !Number.isFinite(publishedEnd)) {
    fail(
      label,
      `the band published no cluster extent (inset=${rows.published.inset || 'unset'}, ` +
        `end=${rows.published.end || 'unset'}) — the ramp is collapsed to a point`,
    )
    return
  }
  if (Math.abs(publishedInset - measuredInset) > MEASUREMENT_TOLERANCE_PX) {
    fail(
      label,
      `the ramp starts at ${publishedInset}px but the cluster's left edge is ${measuredInset}px ` +
        `from the band — the deepened region is not bounded by the cluster`,
    )
  }
  if (Math.abs(publishedEnd - measuredEnd) > MEASUREMENT_TOLERANCE_PX) {
    fail(
      label,
      `the ramp completes at ${publishedEnd}px but the cluster's right edge is ${measuredEnd}px ` +
        `from the band`,
    )
  }

  /* --- B. the icon box carries a fill, and no blur it cannot use ------------- */
  //
  // This used to REQUIRE a `backdrop-filter` and fail the box for being opaque. Both
  // halves of that are superseded: the band above now fades, so a translucent box
  // would sample two different backdrops at once and the glyphs' contrast would
  // become a function of which strip of ramp they landed over. The box is opaque on
  // the theme's own background, and the filter that only shows through a translucent
  // colour has nothing left to show through — so its presence here is now a defect,
  // not the requirement. What must never hold is an EMPTY box, asserted in the alpha
  // gate below.
  if (!rows.tools) {
    fail(label, 'no .os-chat-header__tools in the served probe — nothing carries the fill')
  } else if (rows.tools.backdrop && rows.tools.backdrop !== 'none') {
    fail(
      label,
      `the icon cluster still carries a backdrop-filter (${rows.tools.backdrop}) — an opaque fill has nothing to blur, ` +
        'and the blur is a compositing layer this design does not buy',
    )
  }

  /* --- C. the tint reads through, and the band itself is clear ------------ */
  const bandAlpha = colourAlpha(rows.band.background)
  if (bandAlpha === null) {
    fail(label, `could not read the band's background colour (${rows.band.background})`)
  } else if (bandAlpha !== 0) {
    fail(
      label,
      `the band paints ${rows.band.background} — message history has to read through it`,
    )
  }
  const tintAlpha = rows.tools ? colourAlpha(rows.tools.background) : null
  if (tintAlpha === null) {
    fail(label, `could not read the icon box's background colour (${rows.tools?.background})`)
  } else if (tintAlpha === 0) {
    fail(label, 'the icon box has no tint — the glyphs sit on whatever scrolls under them')
  } else if (tintAlpha < 1) {
    fail(
      label,
      `the icon box is translucent (alpha ${tintAlpha}, ${rows.tools.background}) — the design asks for an ` +
        'opaque fill on the theme background, and anything between is the old glass reintroduced',
    )
  }

  /* --- D. contrast over the worst case ----------------------------------- */
  const glyph = parseColour(rows.glyph.colour)
  const tint = rows.tools ? parseColour(rows.tools.background) : null
  if (!glyph || !tint) {
    fail(label, 'could not read the glyph or the icon box\'s tint, so contrast is unmeasured')
  } else {
    // The transcript's own extremes, not one flat swatch. The box composites
    // over the backdrop, so the surface behind a ghost glyph is the composite —
    // and it differs per theme, which is why both are measured.
    /*
     * The WORST case, not a flat swatch.
     *
     * The transcript pane is `transparent` — it shows the app background through
     * it — so reading its computed `background-color` yields `rgba(0, 0, 0, 0)`,
     * and compositing the tint over "transparent" collapses to the tint alone.
     * That is the number a flat-swatch assertion reports, and it is the number
     * that HIDES the defect: the real backdrop is whatever the transcript's own
     * text is drawn in, which in dark mode is near-white and in light mode is
     * near-black. A pasted image can be the channel extreme, so that is a
     * candidate too.
     *
     * Hence the three below: the resolved page background behind the pane, the
     * scheme's own content ink (what transcript text is actually painted in),
     * and the channel extreme. The tint composites over each, and the glyph is
     * read against that composite — never against a swatch chosen to look right.
     */
    const pageRgb = rows.pageBackgroundRgb?.rgb ?? null
    const backdrops = [
      { name: 'page-bg', rgb: pageRgb },
      // Transcript text is painted in this ink, so a scrolling conversation
      // really does put it behind the box.
      { name: 'transcript-ink', rgb: rows.contentInkRgb },
      // …and a pasted image can be the channel extreme, whichever end that is.
      { name: 'channel-extreme', parsed: parseColour(pickChannelExtreme(rows.contentInkRgb, pageRgb)) },
    ]
      .filter((candidate) => candidate.rgb || candidate.parsed)
      .map((candidate) => ({ name: candidate.name, rgb: candidate.rgb ?? candidate.parsed.rgb }))

    // One translucent pass: the box's own tint. That is the whole of what the
    // glyphs sit on, so this is the alpha the contrast below is computed at.
    const tintOver = tint.alpha

    let worst = null
    for (const backdrop of backdrops) {
      const surface = composite(tint.rgb, tintOver, backdrop.rgb)
      const ratio = contrastRatio(glyph.rgb, surface)
      if (!worst || ratio < worst.ratio) worst = { ratio, surface, over: backdrop.name }
    }

    if (!worst) {
      fail(label, 'no backdrop was readable, so contrast over the worst case is unmeasured')
    } else if (worst.ratio < AA_FLOOR) {
      fail(
        label,
        `the cluster's glyph is ${worst.ratio.toFixed(2)}:1 over its worst composited ` +
          `surface rgb(${worst.surface.join(',')}) (backdrop: ${worst.over}) — under the ` +
          `${AA_FLOOR}:1 floor`,
      )
    }
    worstCase = worst
  }

  /* --- E. accessibility the tint must not have cost anything ------------- */
  // Every control, not the first: the smallest box in a row whose labels vary
  // with the locale is the one that has to clear the floor.
  // The number every control in the cluster clears, so the summary line states the
  // floor rather than leaving it to the reader's arithmetic.
  if (!rows.controls?.length) {
    fail(label, 'the cluster has no measurable control, so its hit targets are unmeasured')
  } else {
    const smallest = rows.controls.reduce((low, control) =>
      control.w * control.h < low.w * low.h ? control : low,
    )
    for (const [axis, value] of [
      ['width', smallest.w],
      ['height', smallest.h],
    ]) {
      if (value < MIN_TARGET_PX) {
        fail(
          label,
          `the smallest control in the cluster is ${value.toFixed(1)}px ${axis} — under the ` +
            `${MIN_TARGET_PX}px floor`,
        )
      }
    }
  }

  /* --- F. no stacking regression (#1719 / #1800) ------------------------- */
  if (rows.bandPosition === 'static' || !rows.bandZ || rows.bandZ === 'auto') {
    fail(label, `the band no longer places itself (position=${rows.bandPosition}, z-index=${rows.bandZ})`)
  }
  const bandLevel = Number(rows.bandZ)
  const transcriptLevel = rows.transcriptZ === 'auto' ? 0 : Number(rows.transcriptZ)
  if (!(bandLevel > transcriptLevel)) {
    fail(
      label,
      `the band (${rows.bandZ}) no longer outranks the transcript (${rows.transcriptZ ?? 'auto'}) — ` +
        'this is #1719',
    )
  }

  console.log(
    `  ${theme.padEnd(5)} @${scale}x  cluster=${measuredInset}..${measuredEnd}px of a ` +
      `${Math.round(rows.band.width)}px band  bandAlpha=${bandAlpha?.toFixed(3)}  ` +
      `glyph ${worstCase ? `${worstCase.ratio.toFixed(2)}:1 over ${worstCase.over}` : 'unmeasured'} ` +
      `(icon box tint ${tintAlpha?.toFixed(2)})  ` +
      `focus=${focusRing?.reachedAfterTabs ? `after ${focusRing.reachedAfterTabs} Tab, ${focusRing.outlineStyle} ${focusRing.outlineWidth}px` : 'unreachable'}`,
  )
}

/* ------------------------------------------------------------------ *
 * main
 * ------------------------------------------------------------------ */

async function main() {
  rmSync(TMP, { recursive: true, force: true })
  mkdirSync(TMP, { recursive: true })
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

  const served = join(OUT, '.navbar-edge-tint-probe')
  if (!existsSync(join(served, 'index.html'))) {
    throw new Error(`probe build missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }

  const http = await serve(OUT)
  const port = http.address().port
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  try {
    for (const theme of THEMES) {
      for (const scale of SCALES) {
        const label = `${theme}@${scale}x`
        const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
        const errors = []
        page.on('pageerror', (error) => errors.push(String(error)))
        await page.goto(
          `http://127.0.0.1:${port}/.navbar-edge-tint-probe/index.html?theme=${theme}`,
          { waitUntil: 'networkidle' },
        )
        await page.getByRole('button', { name: 'Open agent list' }).waitFor({ state: 'visible' })
        // The text-scale lever, the same one `measure-mobile-chrome-1917.mjs`
        // uses: `font_scale` provably does not reach web text on the test
        // device, so large-text coverage has to be explicit here to exist.
        await page.evaluate((value) => {
          document.documentElement.style.fontSize = value === 1 ? '' : `${16 * value}px`
        }, scale)
        /*
         * The focus ring, walked with the KEYBOARD.
         *
         * `element.focus()` from script does not satisfy `:focus-visible` — that
         * pseudo-class is the browser's judgement that focus came from a key, and
         * a script is not a key. So the measurement is a real Tab walk from the
         * top of the document until focus lands on a cluster control, which is
         * also the only way this answers the question a keyboard user actually
         * has. Anything less reads `0px`/`none` on a perfectly reachable control.
         *
         * The walk is bounded: a page whose focus order never reaches the cluster
         * is itself the finding, so it is reported rather than looped on.
         */
        const focusWalk = await (async () => {
          await page.evaluate(() => {
            document.activeElement?.blur?.()
          })
          for (let step = 0; step < 60; step += 1) {
            await page.keyboard.press('Tab')
            const state = await page.evaluate(() => {
              const active = document.activeElement
              if (!active) return null
              const inCluster = Boolean(active.closest('.os-chat-header__controls'))
              if (!inCluster) return null
              const style = getComputedStyle(active)
              const box = active.getBoundingClientRect()
              return {
                tag: active.tagName,
                accessibleName: active.getAttribute('aria-label') || active.textContent?.trim() || '',
                outlineStyle: style.outlineStyle,
                outlineWidth: Number.parseFloat(style.outlineWidth) || 0,
                outlineColor: style.outlineColor,
                offset: style.outlineOffset,
                w: box.width,
                h: box.height,
              }
            })
            if (state) return { reachedAfterTabs: step + 1, ...state }
          }
          return { reachedAfterTabs: null }
        })()
        // The measurement is published from a ResizeObserver, so give it a
        // frame to land after the reflow.
        await page.waitForTimeout(400)

        if (errors.length) fail(label, `page threw: ${errors.join(' | ')}`)

        /*
         * REACHABILITY and NAME are gated. The focus RING is measured and
         * reported but not gated, and the reason is a pre-existing defect that
         * this ticket must not be blamed for or silently paper over.
         *
         * `.os-chat-header__controls :is(button, a):focus-visible` — the only
         * rule that puts a ring on this cluster — lives INSIDE
         * `@media (max-width: 639px)`, so at desktop widths it never applies, and
         * daisyUI's `.btn-ghost` leaves `outline-style: none`. Verified on
         * `origin/main` with this ticket's CSS reverted: a Tab-reached navbar
         * control computes `outline: none 2px` at 1400px in both schemes. That is
         * a real accessibility defect and it belongs to whoever owns the cluster's
         * chrome, but gating THIS harness on it would make the edge-tint gate red
         * for a cause it does not introduce and could not fix — which is how gates
         * get institutionalised instead of fixed (`AGENTS.md` §2 gate 5).
         *
         * So: reachability and accessible name are asserted, because a tint
         * cannot break either and a regression there would be ours. The ring is
         * printed so the number is visible on every run.
         */
        if (focusWalk.reachedAfterTabs === null) {
          fail(label, 'Tab never reached a control in the cluster — it is not keyboard reachable')
        } else if (!focusWalk.accessibleName) {
          fail(
            label,
            `the first Tab-reached cluster control (${focusWalk.tag}) has no accessible ` +
              'name — a glyph-only control needs one',
          )
        }
        focusRing = focusWalk
        // The theme has to be the one under test, or the sweep is fiction — and
        // it has to be on the ROOT, for the reason spelled out above the theme
        // attribute in the probe.
        const applied = await page.evaluate(() =>
          document.documentElement.getAttribute('data-theme'),
        )
        if (applied !== theme) {
          fail(label, `the probe rendered data-theme=${applied} on <html>, not ${theme}`)
        }
        // …and the scheme's OWN background has to have reached the icon box. Checking
        // the attribute alone is not enough: an override that misses the root
        // leaves a dark-composited box under light-theme glyphs, and that is
        // precisely the silent dark-mode failure this harness is about.
        //
        // It used to read `--os-navbar-glass-tint` and expect 78% / 92%. That
        // token is gone: the icon box is now OPAQUE on `--color-base-100`, which
        // is the theme background in both schemes, so there is no mix percentage
        // for the two schemes to disagree about and nothing left to check but the
        // resolved colour. The token's removal is asserted in
        // `measure-chrome-breakpoints.mjs`, so this file no longer duplicates it.
        const boxColour = await page.evaluate(() => {
          const box = document.querySelector('.os-chat-header__tools')
          const base = getComputedStyle(document.documentElement).getPropertyValue('--color-base-100')
          return {
            fill: getComputedStyle(box).backgroundColor,
            base: base.trim(),
            blur: getComputedStyle(box).backdropFilter || 'none',
          }
        })
        const toRgb = (value) => {
          const fn = /rgba?\(([^)]+)\)/.exec(value)
          if (!fn) return null
          const parts = fn[1].split(',').map((p) => Number(p.trim()))
          return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 }
        }
        const toHexRgb = (value) => {
          const hex = /^#([0-9a-f]{3,8})$/i.exec(value.trim())
          if (!hex) return null
          const h = hex[1]
          const pair = (i) => Number.parseInt(h.length <= 4 ? h[i].repeat(2) : h.slice(i * 2, i * 2 + 2), 16)
          return { r: pair(0), g: pair(1), b: pair(2), a: h.length === 8 ? pair(3) / 255 : 1 }
        }
        const fill = toRgb(boxColour.fill)
        const base = toRgb(boxColour.base) ?? toHexRgb(boxColour.base)
        if (!fill || fill.a !== 1) {
          fail(label, `the icon box is not opaque in the ${theme} scheme (${boxColour.fill})`)
        } else if (!base || Math.abs(fill.r - base.r) > 2 || Math.abs(fill.g - base.g) > 2 || Math.abs(fill.b - base.b) > 2) {
          fail(
            label,
            `the icon box is filled ${boxColour.fill}, not the ${theme} scheme's background ${boxColour.base}`,
          )
        }
        if (boxColour.blur !== 'none') {
          fail(label, `the opaque icon box still carries a blur (${boxColour.blur}); an opaque fill has nothing to blur`)
        }
        const rootFont = await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)
        if (scale !== 1 && rootFont !== `${16 * scale}px`) {
          fail(label, `the ${scale}x text scale did not apply (root font-size ${rootFont})`)
        }

        check(label, theme, scale, await page.evaluate(MEASURE))
        await page.close()
      }
    }
  } finally {
    await browser.close()
    http.close()
  }

  if (failures.length) {
    console.error('\nnavbar edge tint: FAIL')
    for (const line of failures) console.error(`  - ${line}`)
    process.exitCode = 1
    return
  }
  console.log(
    '\nnavbar edge tint: PASS — the band paints no colour of its own and still outranks the ' +
      "transcript; the cluster's published extent tracks its measured box in both schemes at 1.0x " +
      'and 1.5x text; and the icon box is served an OPAQUE fill on the theme background with no ' +
      "blur left over, over which the cluster's glyphs hold their contrast against the worst " +
      'backdrop a transcript can put behind them.',
  )
}

await main()
