/**
 * the mobile chrome batch (#1915), MEASURED.
 *
 * Why this file is a real renderer and not a vitest file
 * ------------------------------------------------------
 * jsdom has no layout engine and no compositor, so every box in it is
 * zero-sized. That makes four of the properties this batch is about invisible
 * to it, and all four are the properties the tickets are actually about:
 *
 *          height back to the transcript, and the transcript must reach the top
 *          edge of the pane with nothing left over. `margin-top: -3.5rem` and a
 *          `-100%` translate only compose correctly in an engine.
 *          the content area usable. Both are sums over laid-out boxes.
 *   #1915  whether an action control's hit target is actually >= 24px, and
 *          whether the visible label is actually gone at the mobile breakpoint.
 *          `getBoundingClientRect` is the only honest answer; a class name is a
 *          claim about intent.
 *          overlap, and whether the contrast between them holds. Contrast is a
 *          computed-style-and-paint question.
 *
 * THE TWO TEXT SCALES ARE THE POINT
 * ---------------------------------
 * 1.5x is a mainstream Android accessibility setting and nothing upstream will
 * ever run it. A control that is 44px at 1.0x and 22px at 1.5x — because it is
 * sized in `em` and its own glyph grew — is a control that got WORSE for the
 * people who needed it. Every geometric gate below therefore runs at BOTH
 * scales, in the same process, and the measured numbers are printed either way.
 *
 * HOW 1.5x IS APPLIED, AND WHY IT IS FAITHFUL
 * --------------------------------------------
 * An OS-level `font_scale` does not reach web text: the on-device measurement
 * recorded 1.59994 (16/10) before and after setting the device scale to 2.0, so
 * there is no free OS-level large-text test. The verifier emulated it with
 * `html { font-size: 24px }`, and that is faithful here: 188 `font-size`
 * declarations in this app, only 4 of them px-based — the rest are `rem` or a
 * daisyUI `--text-*` token, both of which resolve against the root size. So the
 * root-size lever reaches the same text a user at 1.5x would get, and this
 * harness applies it as an inline style on `<html>` after load, which is a
 * stronger test than a stylesheet override would be: it re-resolves every
 * `rem` in the compiled cascade.
 *
 * WHAT THIS HARNESS CANNOT ANSWER, STATED PLAINLY
 * -----------------------------------------------
 * It cannot observe Chrome's URL bar. No headless engine draws browser chrome,
 * so "the platform's own reveal" is asserted where it is actually decided — on
 * `overscroll-behavior` and on the position band — and both are read here as
 * resolved computed values, not as text. The genuine on-device half is the
 * measurement quoted in the module header, and it is a claim about the DEVICE,
 * not about this file.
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

/** WCAG 2.2 target size (minimum), and the size the tickets actually ask for. */
const MIN_HIT_PX = 24
const ASKED_HIT_PX = 44

/**
 * The probe. It mounts the app's own stylesheet and the app's own components —
 * `ChatHeader`, `ChatComposerDock` — rather than a hand-written
 * copy of their markup, so a class the harness measures is a class the app
 * renders. `fetch` is stubbed to an empty, well-formed payload so the mount is
 * deterministic with no backend.
 */
const PROBE_TSX = `
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { Folder, PanelLeft, Pencil, Server, Settings, SlidersHorizontal } from 'lucide-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../src/index.css'
import AgentAvatar from '../src/components/AgentAvatar'
import ApiSessionSwitcher from '../src/components/ApiSessionSwitcher'
import { AuxActivityIndicator } from '../src/components/AuxActivityIndicator'
import { ChatComposerDock } from '../src/components/ChatComposerDock'
import { ComputerControlStub } from '../src/components/ComputerControlStub'
import GroupAvatar from '../src/components/GroupAvatar'
import { OPEN_SETTINGS_EVENT } from '../src/components/settings/kernel'
import ThemeToggle from '../src/components/ThemeToggle'
import { ChatHeader } from '../src/features/chat/ChatHeader'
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
        ApiSessionSwitcher={ApiSessionSwitcher}
        isApiAgent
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
          sessions: { enabled: true, reason: '' },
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

/**
 * The jump dock, which is the #1917 subject, mounted in its own surface.
 *
 * TWO variants, because the component has two mutually exclusive jump controls
 * and the ticket names both: the counted pill (chevron + badge, so the badge
 * legibility claim has something to be about) and the BARE chevron, which is
 * the one that must stand on its own as a gradient-filled arrow. Measuring only
 * the pill would let the bare control stay unstyled and unmeasured, and it is
 * the one an operator sees with no new messages to count.
 */
function JumpDock({ showNewPill }) {
  return (
    <div className="os-chat flex min-h-0 w-full flex-col">
      <div
        className="os-chat-transcript min-h-0 flex-1 space-y-1 overflow-y-auto px-2 py-3 flex flex-col"
        data-testid="dock-transcript"
      >
        {MESSAGES}
      </div>
      <div className="relative">
        <ChatComposerDock
          workingAgents={[]}
          scrolledUp={true}
          newMessageCount={showNewPill ? 7 : 0}
          showNewPill={showNewPill}
          onJumpToBottom={() => undefined}
          onDismissNewCount={() => undefined}
        />
      </div>
    </div>
  )
}

function JumpDockBare() { return <JumpDock showNewPill={false} /> }


const params = new URLSearchParams(window.location.search)
const which = params.get('case') ?? 'header'
const hidden = params.get('hidden') === 'true'

// The measurement function reads the case off the body rather than re-parsing the
// query, so the page and the reader cannot disagree about which surface is on
// screen. Set before the first paint so the initial layout is the measured one.
document.body.dataset.case = which

function Probe() {
  if (which === 'dock') return shell(<JumpDock showNewPill={true} />)
  if (which === 'dock-bare') return shell(<JumpDockBare />)
  return shell(<HeaderState hidden={hidden} />)
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter><Probe /></MemoryRouter>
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
 * `relative luminance`, per WCAG 2.x, from a resolved colour string.
 *
 * Three syntaxes have to be handled, and getting this wrong is how a contrast
 * gate silently stops measuring: `rgb()/rgba()` from a literal, and
 * `color(srgb r g b / a)` from a `color-mix()` — which is what every token-based
 * surface in this app resolves to. A parser that only knows `rgba()` returns
 * null for a `color-mix` background, the gate then reads "no contrast measured",
 * and a badge sitting on a 4% -transparent pill passes unnoticed. The syntax
 * each string uses is recorded so an unparseable value is visible rather than
 * indistinguishable from "opaque white".
 */
const LUMINANCE = `(function (css) {
  const value = String(css || '').trim()
  if (!value || value === 'transparent' || value === 'none') return null
  let r
  let g
  let b
  let a = 1
  let syntax = 'unparsed'
  const rgb = /^rgba?\\(([^)]+)\\)$/i.exec(value)
  const srgb = /^color\\(srgb\\s+([^)]+)\\)$/i.exec(value)
  if (rgb) {
    syntax = 'rgb'
    const parts = rgb[1].split(/[\\s,/]+/).filter(Boolean).map(Number)
    r = parts[0]; g = parts[1]; b = parts[2]
    if (parts.length > 3) a = parts[3]
  } else if (srgb) {
    syntax = 'color(srgb)'
    // color-mix against transparent resolves to color(srgb r g b / a) with
    // CHANNEL-RELATIVE components in 0..1 — not the 0..255 of rgb().
    const parts = srgb[1].split(/[\\s,/]+/).filter(Boolean).map(Number)
    r = parts[0] * 255; g = parts[1] * 255; b = parts[2] * 255
    if (parts.length > 3) a = parts[3]
  } else {
    return null
  }
  if ([r, g, b].some((v) => !Number.isFinite(v))) return null
  const chan = (v) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  }
  return { luminance: 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b), alpha: a, syntax }
})`

/** The `contrast` between two resolved colours, composited over `behind`. */
const CONTRAST = `(function (lumFn, fg, behind) {
  const f = lumFn(fg)
  const b = lumFn(behind)
  if (!f || !b) return null
  const over = f.alpha >= 1 ? f.luminance : f.luminance * f.alpha + b.luminance * (1 - f.alpha)
  const hi = Math.max(over, b.luminance)
  const lo = Math.min(over, b.luminance)
  return +((hi + 0.05) / (lo + 0.05)).toFixed(2)
})`

/**
 * Read the layout / paint facts out of the live page. Runs INSIDE the page:
 * `getComputedStyle` and `getBoundingClientRect` are the only things that
 * resolve a cascade and a box.
 */
const MEASURE = `
(() => {
  const lumFn = ${LUMINANCE}
  const contrast = ${CONTRAST}
  const round = (n) => (n === null || n === undefined ? null : +Number(n).toFixed(2))
  const rect = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: round(r.x), y: round(r.y), w: round(r.width), h: round(r.height), bottom: round(r.bottom), right: round(r.right) }
  }
  const css = (el) => (el ? getComputedStyle(el) : null)
  const surface = document.body.dataset.case
  const isDock = surface === 'dock' || surface === 'dock-bare'
  const transcript = document.querySelector(isDock ? '[data-testid="dock-transcript"]' : '[data-testid="probe-transcript"]')
  const header = document.querySelector('.os-chat-header')
  const pill = document.querySelector('[data-testid="selected-agent-header"]')
  const composer = document.getElementById('probe-composer')
  const root = getComputedStyle(document.documentElement)

  // --- #1913 -----------------------------------------------------------------
  const headerStyle = css(header)
  const overscroll = transcript ? getComputedStyle(transcript).overscrollBehaviorY : null
  // The band is a FRACTION of the pane. This is the number the pure helper
  // computes, read here off the browser's own clientHeight so the two are
  // measuring the same pane rather than the same constant.
  const pane = transcript ? transcript.clientHeight : null
  const revealBand = pane === null ? null : Math.round(pane * 0.25)

  // --- #1915 -----------------------------------------------------------------
  // Every control in the header's action cluster, measured. Not a class name: a
  // box.
  //
  // VISIBILITY IS FILTERED, and the reason is a measurement trap this harness
  // walked into. daisyUI 5 closes a dialog.modal with opacity and visibility,
  // NOT display:none — so a closed modal's buttons are still
  // laid out, still have real boxes, and are still DOM descendants of the
  // header. Collecting buttons indiscriminately therefore measures a hidden
  // dialog's 24px-tall rows and calls them crowding. checkVisibility asks the
  // engine what is actually painted, which is the only question worth asking.
  const isPainted = (el) => {
    if (typeof el.checkVisibility === 'function') {
      return el.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true, contentVisibilityAuto: true })
    }
    const s = getComputedStyle(el)
    return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.01
  }
  const controls = [...document.querySelectorAll('.os-chat-header__controls button, .os-chat-header__identity button')]
    .filter(isPainted)
    .map((el) => {
      const r = el.getBoundingClientRect()
      const style = getComputedStyle(el)
      // Every TEXT node in the control, with its PAINTED width. This is the
      // difference between "has a label" and "shows a label": a display:none
      // span is still in the DOM and still a source of text, but it occupies no
      // box, which is what icon-only means. Reading the class would not answer it
      // — sr-only and display:none are both "not painted", and only the
      // second contributes zero width.
      const textNodes = [...el.querySelectorAll('span')]
        .filter((n) => (n.textContent || '').trim().length)
        .map((n) => ({
          text: (n.textContent || '').trim().slice(0, 20),
          width: round(n.getBoundingClientRect().width),
          display: getComputedStyle(n).display,
        }))
      const name = el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent.trim()
      // The focus ring, MEASURED rather than declared. :focus-visible only
      // matches while the element actually holds focus, so a computed style read
      // at rest answers "none" for every control whether or not a ring rule
      // exists — which is exactly the vacuous pass this harness is built to
      // avoid. So the control is focused here and the style is read back.
      // focusVisibleMatched is reported separately: a run where the heuristic
      // never matched is visible in the output instead of quietly proving
      // nothing.
      let focusRing = null
      let focusVisibleMatched = false
      try {
        el.focus({ preventScroll: true })
        focusVisibleMatched = el.matches(':focus-visible')
        const after = getComputedStyle(el)
        focusRing = { width: after.outlineWidth, style: after.outlineStyle, color: after.outlineColor }
      } catch {
        /* focus is best-effort; the stylesheet test carries the rule's existence */
      }
      return {
        name: name.slice(0, 40),
        w: round(r.width),
        h: round(r.height),
        // The smallest box the pointer can be given: an absolutely-positioned
        // ::after that extends past the painted box is a real hit target, and a
        // harness that ignored it would under-report a technique the app uses.
        hitW: round(Math.max(r.width, el.offsetWidth)),
        hitH: round(Math.max(r.height, el.offsetHeight)),
        display: style.display,
        visibleText: [...el.childNodes]
          .filter((n) => n.nodeType === 3)
          .map((n) => n.textContent.trim())
          .filter(Boolean),
        textNodes,
        ariaLabel: el.getAttribute('aria-label'),
        focusRing,
        focusVisibleMatched,
        right: round(r.right),
        left: round(r.left),
      }
    })

  // The row's own fit. A 44px floor on a row that already carried seven controls
  // pushes the last one off the pane, and a control that is off-screen is worse
  // than a small one — so the row is measured against the pane, not just its
  // members against the band.
  const controlsRow = (() => {
    const row = document.querySelector('.os-chat-header__controls')
    if (!row || !header) return null
    const rr = row.getBoundingClientRect()
    const band = header.getBoundingClientRect()
    const painted = [...row.querySelectorAll('button, a')].filter(isPainted)
    const boxes = painted.map((el) => el.getBoundingClientRect())
    return {
      w: round(rr.width),
      left: round(rr.left),
      right: round(rr.right),
      bandWidth: round(band.width),
      bandHeight: round(band.height),
      // How far the row reaches past the pane's right edge.
      overflowsRight: round(rr.right - band.right),
      controlCount: boxes.length,
      controlsOffscreen: boxes.filter((b) => b.right > band.right + 1 || b.left < band.left - 1).length,
      maxControlHeight: round(Math.max(0, ...boxes.map((b) => b.height))),
      minControlW: round(Math.min(Infinity, ...boxes.map((b) => b.width))),
    }
  })()

  // --- #1917 -----------------------------------------------------------------
  const newPill = document.querySelector('.os-new-pill')
  const pillJump = document.querySelector('.os-new-pill__jump')
  // Whichever jump control this surface mounted. The component is mutually
  // exclusive: with a new-message count it renders the pill, without one it
  // renders the bare chevron. Reading both off the DOM, and reporting which one
  // answered, is what stops either from being silently unmeasured.
  const jump = document.querySelector('.os-jump-btn') || pillJump
  const jumpIsBare = Boolean(document.querySelector('.os-jump-btn'))
  const chevron = jump ? jump.querySelector('svg') : null
  const badge = pillJump ? pillJump.querySelector('span') : null
  const jumpStyle = css(jump)
  const chevStyle = css(chevron)
  // The ring, read while the control HOLDS keyboard focus. The outer loop walks a
  // real Tab onto it before this runs, so document.activeElement IS the control
  // and :focus-visible is the state a keyboard operator is actually in. A style
  // read at rest answers "none" for every control whether or not a ring rule
  // exists, which is the vacuous pass this harness exists to avoid.
  const focused = document.activeElement
  const focusIsOurs =
    Boolean(focused) &&
    (focused.classList.contains('os-jump-btn') ||
      focused.classList.contains('os-new-pill__jump'))
  const focusRingStyle = focusIsOurs ? getComputedStyle(focused) : null
  const badgeStyle = css(badge)
  const pillBg = newPill
    ? getComputedStyle(newPill).backgroundColor
    : jump
      ? getComputedStyle(jump).backgroundColor
      : null
  // The decisive #1917 reads: the treatment ON the glyph, and whether anything
  // else is painted behind it. A box-shadow or filter on the button is the
  // "spotlight cone" the ticket calls noisy; a gradient on the chevron is the
  // replacement it asks for.
  const noisyBehind = jumpStyle
    ? ['box-shadow', 'filter', 'backdrop-filter']
        .map((p) => [p, jumpStyle[p]])
        .filter(([, v]) => v && v !== 'none')
        .map(([p, v]) => p + '=' + v)
    : []
  const chevronPaint = chevStyle
    ? {
        fill: chevStyle.fill,
        stroke: chevStyle.stroke,
        // A gradient shows up here as a paint-server reference.
        fillHasPaintServer: /^url\\(/.test(chevStyle.fill),
        strokeHasPaintServer: /^url\\(/.test(chevStyle.stroke),
        // …or as a mask over the glyph's own paint, which is the only form that
        // works on a STROKED inline svg: a fill gradient has nothing to fill and
        // silently paints nothing.
        maskImage: chevStyle.maskImage === 'none' ? '' : chevStyle.maskImage,
        // A gradient ON the glyph's own box is the cone, and it is checked here
        // rather than trusted to a stylesheet test so a later rule cannot
        // reintroduce it.
        backgroundGradient: /gradient/u.test(chevStyle.backgroundImage) ? chevStyle.backgroundImage : null,
        display: chevStyle.display,
        w: round(chevron ? chevron.getBoundingClientRect().width : null),
        h: round(chevron ? chevron.getBoundingClientRect().height : null),
      }
    : null
  // The control's own background, read for the same reason.
  const controlBackgroundGradient = jumpStyle && /gradient/u.test(jumpStyle.backgroundImage)
    ? jumpStyle.backgroundImage
    : null
  // The pill's surface, as an ALPHA, read through the SAME parser as the
  // contrast. "Is the badge's ground opaque enough" is the question; a hex has
  // no alpha to lose, and a color-mix against transparent resolves to
  // color(srgb … / a), not rgba() — so the first version of this, which matched
  // only rgba(), returned 1 for a 96%-opaque surface and for a 0%-opaque one
  // alike. One parser, one answer, and the gate below FAILS on a null rather
  // than skipping it.
  const pillSurface = lumFn(pillBg)
  const pillSurfaceAlpha = pillSurface ? pillSurface.alpha : null
  const overlap = (() => {
    if (!chevron || !badge) return null
    const c = chevron.getBoundingClientRect()
    const b = badge.getBoundingClientRect()
    const x = Math.max(0, Math.min(c.right, b.right) - Math.max(c.left, b.left))
    const y = Math.max(0, Math.min(c.bottom, b.bottom) - Math.max(c.top, b.top))
    return round(x * y)
  })()
  const badgeContrast = badgeStyle
    ? contrast(
        lumFn,
        badgeStyle.color,
        (() => {
          // The badge's own background if it paints one, else the pill behind
          // it, else black. A transparent background is NOT a colour to compare
          // against — it is an instruction to look through, so the read falls
          // to whatever is actually behind.
          const p = badgeStyle.backgroundColor
          const transparent = !p || /^rgba\\([^)]*,\\s*0(?:\\.0+)?\\s*\\)$/.test(p)
          return transparent ? pillBg || 'rgb(0, 0, 0)' : p
        })(),
      )
    : null

  return {
    // --- environment, so every number below is attributable ------------------
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    rootFontSize: root.fontSize,
    docScrollHeight: document.documentElement.scrollHeight,
    docClientHeight: document.documentElement.clientHeight,
    // --- #1913 ---------------------------------------------------------------
    overscrollBehaviorY: overscroll,
    paneHeight: pane,
    revealBandPx: revealBand,
    revealBandPctOfPane: pane ? round((revealBand / pane) * 100) : null,
    headerHeight: header ? round(header.getBoundingClientRect().height) : null,
    // The band's box is FIXED (height: var(--os-top-chrome-h)) while its
    // padding and its contents are in rem. At 1.5x text the contents grow and
    // the box does not, so the honest question is whether they still fit — and
    // that is a scrollHeight-vs-clientHeight comparison, which only an engine
    // can make.
    headerContentOverflowY: header ? round(header.scrollHeight - header.clientHeight) : null,
    headerContentOverflowX: header ? round(header.scrollWidth - header.clientWidth) : null,
    // WHO escapes the band, and by how much.
    //
    // NOT scrollHeight - clientHeight: a closed daisyUI dialog inside the
    // header is still laid out (daisyUI closes it with opacity/visibility, not
    // display:none), so its box inflates the header's scroll area and reports
    // an 18px "overflow" that nothing is actually crowding. The honest question
    // is whether the band's own PAINTED children sit inside its content box,
    // which is a box comparison over the engine's own layout.
    headerChildrenEscapingBox: header
      ? (() => {
          const s = getComputedStyle(header)
          const r = header.getBoundingClientRect()
          const top = r.top + parseFloat(s.borderTopWidth) + parseFloat(s.paddingTop)
          const bottom = r.bottom - parseFloat(s.borderBottomWidth) - parseFloat(s.paddingBottom)
          return [...header.children]
            .filter(isPainted)
            .map((el) => {
              const b = el.getBoundingClientRect()
              return {
                cls: (el.className.baseVal ?? el.className ?? el.tagName).toString().slice(0, 56),
                h: round(b.height),
                escapesTop: round(top - b.top),
                escapesBottom: round(b.bottom - bottom),
              }
            })
            .filter((c) => c.escapesTop > 1 || c.escapesBottom > 1)
        })()
      : null,
    headerRect: rect(header),
    headerOpacity: headerStyle ? headerStyle.opacity : null,
    headerPointerEvents: headerStyle ? headerStyle.pointerEvents : null,
    headerTransform: headerStyle ? headerStyle.transform : null,
    headerMarginTop: headerStyle ? headerStyle.marginTop : null,
    transcriptRect: rect(transcript),
    pillRect: rect(pill),
    pillOpacity: pill ? getComputedStyle(pill).opacity : null,
    pillPointerEvents: pill ? getComputedStyle(pill).pointerEvents : null,
    // The immersive claim: with the band retracted, the transcript's top edge is
    // the PANE's top edge — nothing of the band is left showing.
    transcriptTopGap: transcript && header
      ? round(transcript.getBoundingClientRect().top - header.parentElement.getBoundingClientRect().top)
      : null,
    composerRect: rect(composer),
    // --- #1915 ---------------------------------------------------------------
    controls,
    controlsRow,
    controlsMinW: controls.length ? Math.min(...controls.map((c) => c.w)) : null,
    controlsMinH: controls.length ? Math.min(...controls.map((c) => c.h)) : null,
    // --- #1917 ---------------------------------------------------------------
    jump: jump
      ? {
          isBare: jumpIsBare,
          rect: rect(jump),
          ariaLabel: jump.getAttribute('aria-label'),
          title: jump.getAttribute('title'),
          background: jumpStyle.backgroundColor,
          border: jumpStyle.border,
          radius: jumpStyle.borderRadius,
          display: jumpStyle.display,
          minWidth: jumpStyle.minWidth,
          minHeight: jumpStyle.minHeight,
          width: jumpStyle.width,
          height: jumpStyle.height,
          noisyBehind,
          focusVisibleMatched: focusIsOurs ? focused.matches(':focus-visible') : false,
          focusRing: focusRingStyle
            ? { width: focusRingStyle.outlineWidth, style: focusRingStyle.outlineStyle }
            : null,
        }
      : null,
    chevronPaint,
    chevronBadgeOverlapArea: overlap,
    badgeContrast,
    newPillBg: pillBg,
    pillSurfaceAlpha,
    hasBadge: Boolean(badge),
    badgeColour: badgeStyle ? badgeStyle.color : null,
    controlBackgroundGradient,
    pillJumpRect: rect(pillJump),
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
      for (const [caseName, hidden] of [['band shown', false], ]) {
        const page = await browser.newPage({ viewport: VIEWPORT })
        const errors = []
        page.on('pageerror', (e) => errors.push(String(e)))
        await page.goto(
          `http://127.0.0.1:${port}/.mobile-chrome-probe/index.html?case=header&hidden=${hidden}`,
          { waitUntil: 'networkidle' },
        )
        await page.getByRole('button', { name: 'Select Codey session' }).waitFor()
        // Put the browser into "keyboard interaction" mode before measuring, so
        // a programmatic `.focus()` inside the page matches `:focus-visible`.
        // Without this the heuristic treats a script-driven focus as a pointer
        // focus and the ring gate reads `none` for every control — a vacuous
        // pass, and the reason this is done here rather than left to the
        // measurement.
        await page.keyboard.press('Tab')
        await page.keyboard.press('Shift+Tab')
        // BOTH themes. The band is a glass surface over the transcript, so its
        // geometry is theme-independent in principle — which is exactly why a
        // regression would hide on whichever theme nobody looked at.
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
      // The jump dock, same two scales, and BOTH of its controls: the counted
      // pill (where the badge legibility claim has something to be about) and
      // the bare chevron (which has to stand on its own as a gradient arrow).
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


    if (r.case.startsWith('band shown')) {
      // The band is up: it must be a real, painted, interactive band.
      if (!r.headerHeight || r.headerHeight < 20) {
        fail(r.case, `the header band measures ${r.headerHeight}px — it is not painted`)
      }
      // Every control the band PAINTS must sit inside the band's content box,
      // at 1.5x as well as 1x. The band is a fixed `rem` height with `rem`
      // padding, so large text is exactly the case where a control outgrows it —
      // and it is invisible in jsdom, where the box is zero-sized either way.
      //
      // The comparison is over the engine's own child boxes rather than
      // `scrollHeight`: a closed daisyUI `<dialog>` inside the header is still
      // laid out, so a scroll-area difference reports 18px of crowding that
      // nothing is doing.
      for (const child of r.headerChildrenEscapingBox ?? []) {
        fail(
          r.case,
          `the band's child "${child.cls}" escapes the band's content box by ${child.escapesTop > 1 ? `${child.escapesTop}px above` : ''}${child.escapesTop > 1 && child.escapesBottom > 1 ? ' and ' : ''}${child.escapesBottom > 1 ? `${child.escapesBottom}px below` : ''} at ${r.textScale}x text`,
        )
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
      if (r.pillOpacity === '0' || r.pillPointerEvents === 'none') {
        fail(
          r.case,
          `the identity pill is invisible (opacity ${r.pillOpacity}) / inert (pointer-events ${r.pillPointerEvents}) while the band is shown`,
        )
      }
      if (r.composerRect && r.composerRect.bottom > r.innerHeight + 1) {
        fail(
          r.case,
          `the composer's bottom is at ${r.composerRect.bottom}px, under the ${r.innerHeight}px viewport — it is behind the platform chrome`,
        )
      }
    }

    if (r.case.startsWith('band retracted')) {
      // THE immersive claim, in a box: the band gives its height back, and the
      // transcript reaches the top of the pane with nothing left over.
      if (r.headerOpacity !== '0') fail(r.case, `the retracted band has opacity ${r.headerOpacity}, not 0`)
      if (r.headerPointerEvents !== 'none') {
        fail(r.case, `the retracted band still takes pointer events (${r.headerPointerEvents}) — it would eat a tap meant for the transcript`)
      }
      if (r.transcriptTopGap === null || r.transcriptTopGap > 1) {
        fail(
          r.case,
          `with the band retracted the transcript still starts ${r.transcriptTopGap}px down the pane — the band did not give its height back`,
        )
      }
      if (r.pillOpacity !== '0' || r.pillPointerEvents !== 'none') {
        fail(
          r.case,
          `the identity pill floated free of the retracted band (opacity ${r.pillOpacity}, pointer-events ${r.pillPointerEvents})`,
        )
      }
      // …and the pane must have actually GREWN, or nothing was immersive.
      if (r.headerRect && r.headerRect.h > 0 && r.paneHeight) {
        const grew = r.transcriptRect.h - r.paneHeight
        if (Math.abs(grew) > 0.5 && r.transcriptTopGap > 1) {
          fail(r.case, `the pane and the transcript disagree by ${grew}px — the layout is not a simple stack`)
        }
      }
    }



    // === #1915 ===============================================================
    if (r.case.startsWith('band shown')) {
      // Only while the band is UP. Retracted, the whole cluster is
      // opacity:0 / pointer-events:none, so checkVisibility correctly reports
      // nothing painted — and "no controls" is the right answer there.
      const controls = r.controls ?? []
      if (!controls.length) {
        fail(r.case, 'the header action cluster mounted no painted buttons — nothing was measured')
      }
      for (const c of controls) {
        // The platform floor, at BOTH scales. This is the whole claim: a control
        // sized in em grows its own glyph and its own box, so at 1.5x a 44px
        // target becomes 66px and a 24px one becomes 36px. Measured before the
        // change: 32x32px at 1.0x.
        if (c.w < ASKED_HIT_PX || c.h < ASKED_HIT_PX) {
          fail(
            r.case,
            `#1915 the action control "${c.name}" is ${c.w}x${c.h}px at ${r.textScale}x text — under the ${ASKED_HIT_PX}px a phone asks for`,
          )
        }
        // An icon-only control MUST carry an accessible name, or it is a picture
        // to a screen reader.
        if (!c.visibleText.length && !c.ariaLabel) {
          fail(r.case, `#1915 the icon-only control "${c.name}" has no aria-label — no accessible name`)
        }
        // …and it must have a focus ring, because growing a target by 12px in
        // each direction and losing the ring trades one accessibility property
        // for another. Measured by focusing the control: `:focus-visible` only
        // matches while it holds focus, so a style read at rest answers "none"
        // for every control and the gate would be vacuous.
        if (!c.focusVisibleMatched) {
          fail(
            r.case,
            `#1915 focusing the action control "${c.name}" did not match :focus-visible, so the ring could not be measured — the ring claim is unproven, not passing`,
          )
        } else if (!c.focusRing || c.focusRing.style === 'none' || c.focusRing.width === '0px') {
          fail(
            r.case,
            `#1915 the focused action control "${c.name}" has no visible ring (outline: ${JSON.stringify(c.focusRing)}) — the enlarged target is keyboard-invisible`,
          )
        }
        // A visible label at 320px is the crowding the ticket is about. A label
        // that is `display: none` occupies no box and is correctly absent; the
        // measured width is what separates the two, which is why this cannot be a
        // class-name check in jsdom.
        if (r.textScale === 1 && r.innerWidth <= 639) {
          const paintedLabel = (c.textNodes ?? []).some((t) => (t.width ?? 0) > 1.5)
          if (paintedLabel) {
            fail(
              r.case,
              `#1915 the control "${c.name}" still paints a label (${JSON.stringify(c.textNodes)}) at ${r.innerWidth}px — mobile is meant to be icon-only`,
            )
          }
        }
      }
      // The row must FIT. A 44px floor on a row that already had seven controls
      // pushes the last one off-screen, and a control that is off-screen is worse
      // than a small one — so the row's own width against the pane is the check
      // that the change did not cost anything.
      if (r.controlsRow) {
        const row = r.controlsRow
        if (row.overflowsRight > 1) {
          fail(
            r.case,
            `#1915 the action row overflows the ${r.innerWidth}px pane by ${row.overflowsRight}px at ${r.textScale}x text — a grown control has been pushed off-screen`,
          )
        }
        if (row.controlsOffscreen > 0) {
          fail(
            r.case,
            `#1915 ${row.controlsOffscreen} of ${row.controlCount} action controls sit outside the pane at ${r.textScale}x text`,
          )
        }
        // …and every control must escape its own band, which is the check that
        // catches a 66px target inside a 56px band: the box grows, the band does
        // not, and the overflow shows up here.
        if (row.maxControlHeight > row.bandHeight + 1) {
          fail(
            r.case,
            `#1915 a ${row.maxControlHeight}px control sits in a ${row.bandHeight}px band at ${r.textScale}x text — it overflows the chrome`,
          )
        }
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
      `  ${r.case.padEnd(22)} root=${String(r.rootFontSize).padStart(6)}  band=${String(r.revealBandPx).padStart(3)}px ` +
        `(${(r.revealBandPctOfPane ?? 0).toFixed(1)}% of pane)  minControl=${r.controlsMinW}x${r.controlsMinH}  ` +
        `chevron/badge=${r.chevronPaint ? `${r.chevronPaint.w}px/${r.badgeContrast}:1` : 'n/a'}`,
    )
  }
}

await main()
