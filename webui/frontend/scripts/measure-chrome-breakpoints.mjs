/**
 * Operator chrome: the navbar fade, the settings breakpoint, and the rail footer's
 * collapsed popout — MEASURED in Chromium against the app's own built stylesheet.
 *
 * Why a real renderer, and what each surface is measured for
 * ---------------------------------------------------------
 * jsdom has no layout engine and no cascade, so every property this file exists for
 * is invisible to vitest: a gradient's resolved colour, a band's height, a curve's
 * radius, a 32px row versus a 48px one. It also cannot answer the question that
 * matters most for the navbar — whether message text scrolling out of the window
 * actually FADES into the background or is cut off by a hard edge — because that
 * question is about rendered pixels. So this drives Chromium against the sheet the
 * app itself compiles, mounts the app's own components, and reads the engine.
 *
 * WHAT IS MOUNTED
 * ---------------
 *   - the live `ChatHeader`, over a real transcript, for the band and the icon box;
 *   - the live `SettingsSheet` inside its real providers, for the breakpoint;
 *   - the live `AgentSidebar` in the drawer configuration a phone gets, for the
 *     footer popout and the ultra-compact section dividers.
 *
 * Only DATA is stubbed: every `fetch` answers a well-formed empty payload. A class
 * the harness measures is a class the app renders, and the cascade it reads is the
 * compiled one rather than the source text.
 *
 * THE PIXEL PASS
 * --------------
 * The navbar's claim is visual — the fade is what makes a scrolling message
 * dissolve rather than clip — so one measurement reads actual pixels. The browser
 * is its own image decoder: this screenshots a clip, feeds the PNG back into the
 * page as an `Image`, draws it to an offscreen canvas and reads `getImageData`. So
 * the numbers below are the rendered rows, not a re-reading of the stylesheet.
 *
 * THE SETTINGS BREAKPOINT IS A MEASURED CHANGE
 * --------------------------------------------
 * The same mounted sheet is measured at 639px and at 640px — one pixel apart, with
 * nothing else changed — and the two layouts must DIFFER. That is the whole claim
 * about a single breakpoint scheme: the boundary where the settings chrome changes
 * shape must be the same boundary the shell's tier changes at, so
 * `data-viewport` and this pane cannot disagree. 767px is measured too, because
 * that was the old boundary and the 640–767 window is exactly where the two used
 * to disagree.
 *
 * WHAT IT CANNOT ANSWER
 * ---------------------
 * No browser chrome and no on-screen keyboard, so "does this fit on a phone" stays
 * a claim about the DEVICE. What is measured here is that the document does not
 * paint a hard edge where the fade should be, that the boundary is where it is
 * claimed to be, and that the popout's controls are large enough to hit.
 *
 *   node scripts/measure-chrome-breakpoints.mjs
 */
import { chromium } from 'playwright'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { dirname, extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'url'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const FRONTEND = resolve(HERE, '..')
/** Scratch directory. `dist/` is never written — a live review front serves it. */
const TMP = join(FRONTEND, '.chrome-breakpoint-probe')
const OUT = join(TMP, 'build')

const THEMES = ['dark', 'light']
const TEXT_SCALES = [1, 1.5]

/** WCAG 2.2 target size (minimum), and the size a thumb actually wants. */
const MIN_HIT_PX = 24
const ASKED_HIT_PX = 44

/** The tier boundary the whole app reads, from the module that owns it. */
const MOBILE_MAX_PX = readTierConstant()

function readTierConstant() {
  const source = readFileSync(join(FRONTEND, 'src/lib/responsivePrefs.ts'), 'utf8')
  const match = /^export const MOBILE_MAX_PX = (\d+)$/m.exec(source)
  if (!match) throw new Error('could not read MOBILE_MAX_PX from responsivePrefs.ts')
  return Number(match[1])
}

/** Where the settings sheet used to switch shape. Kept so the regression is measurable. */
const OLD_SETTINGS_BAND_PX = 767

const PINS = Array.from({ length: 6 }, (_, i) => ({ id: `pinned-${i}`, name: `Pinned ${i}` }))
/**
 * The seat fixture.
 *
 * Mixed on purpose. `partitionRowsBySection` files a row by its seat kind —
 * `api` → API, `cli` → CLI, `remote` → Remote — so a fixture of ten `api` rows
 * renders ONE section, and the divider case would then have no middle section to
 * assert about. Four sections is the smallest fixture where "a section that sits
 * between two others" is a fact rather than a hope.
 */
const ROW_KINDS = ['api', 'cli', 'remote', 'api', 'cli', 'remote', 'api', 'cli', 'remote', 'api']
const ROWS = ROW_KINDS.map((kind, i) => ({
  agent_id: `row-${i}`,
  name: `Row ${i}`,
  kind,
  description: `Row ${i} description`,
}))

/** Several sections, so the middle one is a real middle one. */
/**
 * Three custom rail sections with the seats distributed across them.
 *
 * Seeded through the rail's OWN store (`swarm_rail_sections`, read in a state
 * initializer) rather than by guessing a seat-kind shape. Two reasons, and the
 * first is the one that matters:
 *
 *  - the divider case needs at least three populated sections so that a MIDDLE
 *    one is a fact and not a hope — "each section owns a line above and a line
 *    below" says nothing about the only section in a list;
 *  - `partitionRowsBySection` files a seat by `membership` first and by
 *    `autoSectionOfRow` second, so a fixture that only varies `kind` depends on
 *    which kinds the rail's own mapper happens to recognise. Membership is the
 *    store's primary key and needs no such guess.
 */
const SECTIONS = {
  sections: [
    { id: 'sec-a', name: 'Alpha' },
    { id: 'sec-b', name: 'Bravo' },
    { id: 'sec-c', name: 'Charlie' },
  ],
  membership: ROWS.reduce((acc, row, i) => {
    acc[row.agent_id] = ['sec-a', 'sec-b', 'sec-c'][i % 3]
    return acc
  }, {}),
  unassignedCollapsed: false,
}

const TRANSCRIPT_LINES = Array.from(
  { length: 24 },
  (_, i) => `transcript line ${i + 1} — this text scrolls under the navbar`,
)

const PROBE_HTML = `<!doctype html>
<html lang="en" data-theme="dark">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>chrome breakpoint probe</title>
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
 * The probe. `fetch` is the ONLY thing stubbed.
 *
 * The rail width is seeded BEFORE the first render because `useRailResize` reads it
 * in an initializer, and `ULTRACOMPACT_RAIL_WIDTH` is what makes the rail
 * avatar-only — the tier whose section dividers and whose popout this file measures.
 * A probe that mounted the expanded rail would measure a different component.
 */
const PROBE_TSX = `
import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Folder, PanelLeft, Pencil, Settings } from 'lucide-react'
import '../src/index.css'
import AgentAvatar from '../src/components/AgentAvatar'
import AgentSidebar from '../src/components/AgentSidebar'
import SettingsSheet from '../src/components/SettingsSheet'
import { AuxActivityIndicator } from '../src/components/AuxActivityIndicator'
import { ComputerControlStub } from '../src/components/ComputerControlStub'
import GroupAvatar from '../src/components/GroupAvatar'
import ThemeToggle from '../src/components/ThemeToggle'
import { ChatHeader } from '../src/features/chat/ChatHeader'
import { ToastProvider } from '../src/components/DaisyUI'
import { roleCssClass } from '../src/lib/agentRoles'

const params = new URLSearchParams(window.location.search)
const PINS = ${JSON.stringify(PINS)}
const ROWS = ${JSON.stringify(ROWS)}
const LINES = ${JSON.stringify(TRANSCRIPT_LINES)}

// One probe build serves every case, so the two schemes are guaranteed to be the
// same bytes and the sweep cannot drift into comparing two different stylesheets.
document.documentElement.setAttribute(
  'data-theme',
  params.get('theme') === 'light' ? 'light' : 'dark',
)

// The rail reads its width in a state initializer, so this has to be in place
// before the first render. ULTRACOMPACT_RAIL_WIDTH is what makes the rail
// avatar-only — the tier whose section dividers this harness measures.
localStorage.setItem('swarm_rail_width', params.get('shape') === 'desktop' ? '256' : '70')
localStorage.setItem('swarm_pinned_agents', JSON.stringify(PINS))
localStorage.setItem('swarm_rail_sections', JSON.stringify(${JSON.stringify(SECTIONS)}))
// \`os.railFooterModes\` chooses which footer presentation this case measures.
if (params.get('footerMode')) {
  localStorage.setItem('os.railFooterModes', JSON.stringify(params.get('footerMode') === 'popout'
    ? { mobile: 'popout', tablet: 'popout', desktop: 'popout' }
    : { mobile: 'rail', tablet: 'rail', desktop: 'rail' }))
}

const noop = () => undefined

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
      empty: false,
      values: { settings_surface: 'operator' },
      favourites: [],
      hidden_agents: [],
    })
  }
  return json({ object: 'list', data: [], results: [], profiles: [], warnings: [] })
}
function json(payload) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

function Chat() {
  return (
    <div className="os-chat flex h-full min-h-0 w-full flex-col">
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
        OPEN_SETTINGS_EVENT="swarm:open-settings"
        roleCssClass={roleCssClass}
        activeChatAgentId="codey"
        headerFaceAgentId="codey"
        selectedAgentName="Codey"
        selectedAgent={{ id: 'codey', name: 'Codey', kind: 'api' }}
        agentKind="api"
        auxTasks={[]}
        requestAuxCancel={noop}
        wsRef={{ current: null }}
        showEmptyRemoteChrome={true}
        showRemotesControl={false}
        activeRemoteId={null}
        configuredRemoteRows={[]}
        selectedRemote={null}
        setSearchParams={noop}
        setGenerationsOpen={noop}
        openAgentEditor={noop}
        openSettingsSheet={noop}
        hideUnsupportedAgentPicker={true}
        hideUnsupportedSessionPicker={true}
      />
      <div
        className="os-chat-transcript min-h-0 flex-1 space-y-1 overflow-y-auto px-2 py-3 flex flex-col"
        data-testid="probe-transcript"
      >
        {LINES.map((line) => (
          <p key={line} className="text-sm text-base-content" data-probe-line="true">{line}</p>
        ))}
      </div>
    </div>
  )
}

function Rail({ open, narrow }) {
  return (
    <div className="os-app-viewport flex min-h-0 h-full">
      <AgentSidebar open={open} narrow={narrow} onClose={noop} onOpenSearch={noop} />
    </div>
  )
}

function Probe() {
  const [settingsOpen, setSettingsOpen] = useState(true)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const which = params.get('surface') || 'chat'
  return (
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={['/chat']}>
          <div className="flex h-full min-h-0 w-full flex-col bg-base-100 text-base-content">
            {which === 'chat' ? <Chat /> : null}
            {which === 'rail' && params.get('shape') === 'ultracompact'
              ? <Rail open={false} narrow={false} />
              : null}
            {which === 'rail' && params.get('shape') !== 'ultracompact'
              ? <Rail open={true} narrow={params.get('shape') !== 'desktop'} />
              : null}
            {which === 'settings' ? <SettingsSheet isOpen={settingsOpen} onClose={() => setSettingsOpen(false)} initialSurface="operator" /> : null}
          </div>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>
  )
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <Probe />
  </StrictMode>,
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
 * Read a colour out of a computed style and reduce it to numbers this file can
 * compare, all in 0–255 with an alpha in 0–1.
 *
 * Chromium serialises computed colours in THREE shapes, and this harness meets all
 * of them, which is why it is a parser and not a regex:
 *
 *   - `rgb(r, g, b)` / `rgba(r, g, b, a)` — the usual computed value;
 *   - `color(srgb r g b / a)` — what a `color-mix()` computes to. The channels are
 *     0–1 here, so reading them as 0–255 would compare a 0.086 "red" against a 22
 *     "red" and call a correct sheet wrong;
 *   - `#161616` — a raw custom property, which `getPropertyValue` hands back
 *     verbatim because custom properties are not computed colours.
 */
function asRgba(value) {
  const raw = String(value ?? '').trim()
  const functional = /rgba?\(([^)]+)\)/.exec(raw)
  if (functional) {
    const parts = functional[1].split(/[,\s/]+/).filter(Boolean).map(Number)
    return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 }
  }
  const srgb = /^color\(\s*srgb\s+([^)]+)\)$/.exec(raw)
  if (srgb) {
    const [channel, alpha] = srgb[1].split('/').map((p) => p.trim())
    const parts = channel.split(/[\s,]+/).filter(Boolean).map(Number)
    return {
      r: Math.round(parts[0] * 255),
      g: Math.round(parts[1] * 255),
      b: Math.round(parts[2] * 255),
      a: alpha === undefined ? 1 : Number(alpha),
    }
  }
  const hex = /^#([0-9a-f]{3,8})$/i.exec(raw)
  if (hex) {
    const h = hex[1]
    const pair = (i) => Number.parseInt(h.length <= 4 ? h[i].repeat(2) : h.slice(i * 2, i * 2 + 2), 16)
    return { r: pair(0), g: pair(1), b: pair(2), a: h.length === 8 ? pair(3) / 255 : 1 }
  }
  return null
}

/**
 * The colour stops of a computed `background-image` ramp, in order.
 *
 * Chromium omits the direction when it is the CSS default, so `linear-gradient(a, b)`
 * with no keyword IS `to bottom`. Asserting the keyword would therefore fail on a
 * correct sheet, and asserting the order of the STOPS is the behavioural claim:
 * the opaque theme background first, alpha zero last.
 */
function gradientStops(image) {
  const inner = /^linear-gradient\((.*)\)$/.exec(String(image ?? '').trim())
  if (!inner) return null
  // Split on top-level commas only; `rgba()` carries its own.
  const parts = []
  let depth = 0
  let current = ''
  for (const ch of inner[1]) {
    if (ch === '(') depth += 1
    if (ch === ')') depth -= 1
    if (ch === ',' && depth === 0) {
      parts.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim()) parts.push(current.trim())
  return parts
    .map((part) => {
      const stop = /^(\S+(?:\([^)]*\))?)\s+(\d+(?:\.\d+)?)%/.exec(part)
      if (!stop) return null
      return { colour: stop[1], at: Number(stop[2]), rgba: asRgba(stop[1]) }
    })
    .filter(Boolean)
}

const MEASURE_NAVBAR = `(async () => {
  const round = (n) => (n === null || n === undefined ? null : Math.round(n * 100) / 100)
  const band = document.querySelector('.os-chat-header')
  const tools = document.querySelector('.os-chat-header__tools')
  const controls = document.querySelector('.os-chat-header__controls')
  if (!band || !tools || !controls) return { mounted: false }
  const bandStyle = getComputedStyle(band)
  const toolsStyle = getComputedStyle(tools)
  const controlsStyle = getComputedStyle(controls)
  const transcript = document.querySelector('.os-chat-transcript')
  const bandBox = band.getBoundingClientRect()
  const toolsBox = tools.getBoundingClientRect()
  return {
    mounted: true,
    theme: document.documentElement.getAttribute('data-theme'),
    bandBox: { top: round(bandBox.top), height: round(bandBox.height), width: round(bandBox.width) },
    insetLeft: round(parseFloat(bandStyle.paddingLeft)),
    insetRight: round(bandBox.right - controls.getBoundingClientRect().right),
    bandBackgroundImage: bandStyle.backgroundImage,
    bandBackgroundColor: bandStyle.backgroundColor,
    bandBackdropFilter: bandStyle.backdropFilter || bandStyle.webkitBackdropFilter || 'none',
    themeBase100: getComputedStyle(document.documentElement).getPropertyValue('--color-base-100').trim(),
    transcriptTop: transcript ? round(transcript.getBoundingClientRect().top) : null,
    toolsBackgroundColor: toolsStyle.backgroundColor,
    toolsBorderRadius: toolsStyle.borderTopLeftRadius,
    toolsBackdropFilter: toolsStyle.backdropFilter || toolsStyle.webkitBackdropFilter || 'none',
    toolsBox: { top: round(toolsBox.top), height: round(toolsBox.height), width: round(toolsBox.width) },
    controlsBackgroundColor: controlsStyle.backgroundColor,
    controlsBorderRadius: controlsStyle.borderTopLeftRadius,
    lineCount: document.querySelectorAll('[data-probe-line]').length,
  }
})()
`

const MEASURE_SETTINGS = `(async () => {
  const round = (n) => (n === null || n === undefined ? null : Math.round(n * 100) / 100)
  const sheet = document.querySelector('.os-settings-shell') || document.querySelector('.os-settings-sheet')
  if (!sheet) return { mounted: false }
  const nav = document.querySelector('.os-settings-nav')
  const shell = document.querySelector('.os-settings-shell')
  const picker = document.querySelector('.os-settings-nav__picker')
  const scroll = document.querySelector('.os-settings-nav__scroll')
  const active = document.querySelector('.os-settings-nav__tab[aria-current="page"]')
  const activeLabel = (active?.getAttribute('aria-label') || active?.querySelector(':scope > span')?.textContent || '').trim()
  const pane = document.querySelector('.os-settings-pane')
  const paneTitle = document.querySelector('.os-settings-pane__title')
  const search = document.querySelector('.os-settings-nav__search')
  const searchInput = search ? search.querySelector('input') : null
  const pickerStrong = picker ? picker.querySelector('strong') : null
  const pickerSmall = picker ? picker.querySelector('small') : null
  const navStyle = nav ? getComputedStyle(nav) : null
  const shellStyle = shell ? getComputedStyle(shell) : null
  const navBox = nav ? nav.getBoundingClientRect() : null
  const pickerBox = picker ? picker.getBoundingClientRect() : null
  return {
    mounted: true,
    viewportWidth: window.innerWidth,
    // The shell's OWN tier, read from the attribute the app stamps. If this and
    // \`navFlexDirection\` disagree at some width, the pane is on a second scheme.
    stampedTier: document.documentElement.getAttribute('data-viewport'),
    navFlexDirection: navStyle ? navStyle.flexDirection : null,
    navBorderBottom: navStyle ? navStyle.borderBottomWidth : null,
    shellFlexDirection: shellStyle ? shellStyle.flexDirection : null,
    pickerDisplay: picker ? getComputedStyle(picker).display : null,
    pickerVisible: pickerBox ? pickerBox.width > 0 && pickerBox.height > 0 : false,
    pickerText: picker ? (picker.textContent || '').trim() : null,
    pickerCategory: pickerSmall ? (pickerSmall.textContent || '').trim() : null,
    pickerCurrentSection: pickerStrong ? (pickerStrong.textContent || '').trim() : null,
    // True only when the chooser names exactly the section the rail marks current,
    // so the mobile tier and the desktop rail cannot drift into naming two
    // different sections on one device.
    pickerNamesCurrent: Boolean(activeLabel && pickerStrong && (pickerStrong.textContent || '').trim() === activeLabel),
    navigationOpen: shell?.getAttribute('data-navigation-open') === 'true',
    settingsLayout: shell?.getAttribute('data-settings-layout'),
    activeTabLabel: activeLabel,
    activeCaption: (active?.querySelector('small')?.textContent || '').trim(),
    activeDescriptionId: active?.getAttribute('aria-describedby'),
    paneVisible: Boolean(pane && pane.getBoundingClientRect().width > 0 && pane.getBoundingClientRect().height > 0),
    paneTitleFocused: document.activeElement === paneTitle,
    pickerFocused: document.activeElement === picker,
    scrollDisplay: scroll ? getComputedStyle(scroll).display : null,
    activeTabPresent: Boolean(active),
    activeTabText: active ? (active.textContent || '').trim() : null,
    // null, not false, while the desktop rail is not rendered at all. A hidden
    // element has no width, and reporting that as "not visible" would put a red
    // number in the log for the tier where this element is SUPPOSED to be absent;
    // the mobile tier's own answer is the chooser, asserted separately.
    activeTabVisible: active && scroll && getComputedStyle(scroll).display !== 'none'
      ? active.getBoundingClientRect().width > 0
      : null,
    searchPresent: Boolean(search),
    searchVisible: searchInput ? searchInput.getBoundingClientRect().width > 0 : false,
    navBox: navBox ? { w: round(navBox.width), h: round(navBox.height) } : null,
    pickerBox: pickerBox ? { w: round(pickerBox.width), h: round(pickerBox.height) } : null,
    tabs: document.querySelectorAll('.os-settings-nav__tab').length,
  }
})()
`

const FOOTER_DESTINATIONS = ['os-rail-feedback-button', 'os-rail-fleet-link', 'rail-server-icon'].sort()
const PRIMARY_ACTIONS = ['os-instance-picker']
const MENU_ACTIONS = ['os-rail-stats', 'os-plugins-button', 'os-calendar-button', 'os-teams-button']
const MEASURE_RAIL = `(() => {
  const round = (n) => (n === null || n === undefined ? null : Math.round(n * 100) / 100)
  const box = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { top: round(r.top), left: round(r.left), w: round(r.width), h: round(r.height) }
  }
  const byTestId = (id) => document.querySelector('[data-testid="' + id + '"]')
  const footer = byTestId('sidebar-footer-container')
  const rail = byTestId('os-agent-rail')
  if (!footer) return { mounted: false }

  const sections = [...document.querySelectorAll('[data-testid="rail-section"]')]
  const grouped = sections.filter((s) => s.classList.contains('os-rail-section--grouped'))
  const dividers = grouped.slice(0, 4).map((s) => {
    const style = getComputedStyle(s)
    return {
      sectionId: s.getAttribute('data-section-id'),
      borderTopWidth: style.borderTopWidth,
      borderBottomWidth: style.borderBottomWidth,
      borderTopColor: style.borderTopColor,
      borderBottomColor: style.borderBottomColor,
      borderTopStyle: style.borderTopStyle,
      borderBottomStyle: style.borderBottomStyle,
      box: box(s),
    }
  })
  // The doubled line between two ADJACENT sections: each owns an edge, so the gap
  // between them must be positive rather than the pair collapsing into one line.
  let adjacentGap = null
  if (grouped.length >= 2) {
    adjacentGap = round(grouped[1].getBoundingClientRect().top - grouped[0].getBoundingClientRect().bottom)
  }

  // Measured in BOTH presentations, so "the popout makes the icons LARGE" is a
  // comparison against this rail's own ordinary size rather than against a number
  // somebody remembered.
  //
  // Permanent controls are measured before, during and after disclosure.
  // Feedback, Fleet and Remote sessions participate in popout size comparisons.
  const readRows = (ids = ${JSON.stringify(FOOTER_DESTINATIONS)}) => ids.map((id) => {
    const el = byTestId(id)
    if (!el) return { id, present: false }
    const glyph = el.querySelector('svg')
    const glyphBox = glyph ? glyph.getBoundingClientRect() : null
    return {
      id,
      present: true,
      box: box(el),
      minHeight: getComputedStyle(el).minHeight,
      insidePopout: Boolean(el.closest('.os-rail-footer-popout')),
      insideCluster: Boolean(el.closest('.os-rail-footer-popout, .os-rail-footer-cluster')),
      visible: el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0,
      centerHit: (() => {
        const r = el.getBoundingClientRect()
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
        return r.width > 0 && r.height > 0 && Boolean(hit && (hit === el || el.contains(hit)))
      })(),
      glyph: glyphBox ? { w: round(glyphBox.width), h: round(glyphBox.height) } : null,
    }
  })

  const more = byTestId('os-rail-footer-more')
  const out = {
    mounted: true,
    avatarOnly: rail ? rail.getAttribute('data-avatar-only') : null,
    railBox: box(rail),
    railWidth: rail ? round(rail.getBoundingClientRect().width) : null,
    footerMode: footer.getAttribute('data-rail-footer-mode'),
    footerCompact: footer.getAttribute('data-footer-compact'),
    sectionCount: sections.length,
    groupedCount: grouped.length,
    dividers,
    adjacentGap,
    morePresent: Boolean(more),
    moreBox: box(more),
    moreExpanded: more ? more.getAttribute('aria-expanded') : null,
    primary: readRows(${JSON.stringify(PRIMARY_ACTIONS)}),
    rowsBeforeOpen: readRows(),
  }

  const settings = byTestId('os-rail-settings-button')
  const popout = document.querySelector('.os-rail-footer-popout')
  const cluster = footer.querySelector('.os-rail-footer-cluster')
  const visibleDestinations = (container) => [...(container?.querySelectorAll('button, a[href]') ?? [])]
    .filter((el) => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0)
    .map((el) => el.getAttribute('data-testid') || el.getAttribute('aria-label') || el.tagName)
    .sort()
  out.clusterDestinationIds = visibleDestinations(cluster)
  out.menuDestinationIds = visibleDestinations(popout)
  out.menuRows = readRows(${JSON.stringify(MENU_ACTIONS)})
  const settingsBox = box(settings)
  const settingsHit = settingsBox && settingsBox.w > 0 && settingsBox.h > 0
    ? document.elementFromPoint(settingsBox.left + settingsBox.w / 2, settingsBox.top + settingsBox.h / 2) : null
  out.settings = {
    present: Boolean(settings),
    box: settingsBox,
    visible: Boolean(settingsBox && settingsBox.w > 0 && settingsBox.h > 0),
    outsideCluster: Boolean(settings && !cluster?.contains(settings) && settings.parentElement === footer),
    insideFooter: Boolean(settings && footer.contains(settings)),
    centerHit: Boolean(settings && settingsHit && (settings === settingsHit || settings.contains(settingsHit))),
  }
  const triggerGlyph = more?.querySelector('svg')
  const tgb = triggerGlyph?.getBoundingClientRect()
  out.moreGlyph = tgb ? { w: round(tgb.width), h: round(tgb.height) } : null
  out.expandedAfterClick = more?.getAttribute('aria-expanded') ?? null
  out.popoutPresent = Boolean(popout)
  out.popoutBorderRadius = popout ? getComputedStyle(popout).borderTopLeftRadius : null
  out.popoutBackground = popout ? getComputedStyle(popout).backgroundColor : null
  out.popoutBox = box(popout)
  out.revealedRows = readRows()
  return out
})()
`

/**
 * The rendered rows of a screenshot, read by the browser.
 *
 * `page.screenshot` gives bytes this file cannot decode without an image library;
 * handing the PNG back to the same Chromium as an `Image` and reading
 * `getImageData` gives the actual painted pixels with nothing added. For each of
 * three horizontal bands it reports the mean luminance and the standard deviation,
 * which is what separates "a flat fill" from "text showing through".
 *
 * A real FUNCTION, not a source string: `page.evaluate` only forwards its second
 * argument when the first is a function, and a string is evaluated as an
 * expression with nothing bound to the parameter — which decodes nothing and
 * fails as an opaque `EncodingError`.
 */
async function sampleRows(arg) {
  const { dataUrl, bandHeight, topHeight } = arg
  const img = new Image()
  img.src = dataUrl
  await img.decode()
  const canvas = document.createElement('canvas')
  canvas.width = img.naturalWidth
  canvas.height = img.naturalHeight
  const ctx = canvas.getContext('2d')
  ctx.drawImage(img, 0, 0)
  const band = (y0, y1) => {
    const slice = ctx.getImageData(0, y0, canvas.width, Math.max(1, y1 - y0)).data
    let sum = 0
    let sumSq = 0
    let n = 0
    for (let i = 0; i < slice.length; i += 4) {
      const lum = 0.2126 * slice[i] + 0.7152 * slice[i + 1] + 0.0722 * slice[i + 2]
      sum += lum
      sumSq += lum * lum
      n += 1
    }
    const mean = sum / n
    const sd = Math.sqrt(Math.max(0, sumSq / n - mean * mean))
    return { mean: Math.round(mean * 100) / 100, sd: Math.round(sd * 100) / 100 }
  }
  const h = canvas.height
  const top = band(0, Math.min(topHeight, h))
  // Inside the band but below the opaque head: this is where the transcript is
  // coming THROUGH, so it is already varied even though the band still paints.
  const within = band(Math.max(0, bandHeight - 8), Math.min(bandHeight, h))
  // Entirely below the band, where nothing is painted over the transcript at all.
  const below = band(Math.min(bandHeight + 2, h), h)
  return {
    width: canvas.width,
    height: h,
    topHeight,
    top,
    withinBandTail: within,
    below,
  }
}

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

async function applyTheme(page, theme) {
  await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme)
  await page.waitForTimeout(150)
}

/** `rgb(r, g, b)` / `rgba(r, g, b, a)` → the nearest opaque colour. */
function near(a, b, tolerance) {
  if (!a || !b) return false
  return Math.abs(a.r - b.r) <= tolerance && Math.abs(a.g - b.g) <= tolerance && Math.abs(a.b - b.b) <= tolerance
}

function main_gate_navbar(label, nav) {
  if (!nav.mounted) {
    fail(label, 'the navbar did not mount: the ChatHeader owns no .os-chat-header')
    return
  }
  if (Math.abs(nav.insetRight - nav.insetLeft) > 1) {
    fail(label, 'Header controls must end at the same inset as the leading edge: ' + nav.insetLeft + ' / ' + nav.insetRight)
  }
  const stops = gradientStops(nav.bandBackgroundImage)
  if (!stops || stops.length < 2) {
    fail(
      label,
      `the band's own background-image is "${nav.bandBackgroundImage}", not a two-or-more-stop ramp — message text would be cut by a hard edge`,
    )
  } else {
    const themeBase = asRgba(nav.themeBase100)
    const first = stops[0]
    const last = stops[stops.length - 1]
    if (!first.rgba || first.rgba.a !== 1 || !near(first.rgba, themeBase, 2)) {
      fail(
        label,
        `the ramp's FIRST stop is ${first.colour} at ${first.at}%, not the opaque theme background ${nav.themeBase100} — ` +
          'the fade has to be complete at the TOP edge, which is where the transcript leaves the window',
      )
    }
    if (!last.rgba || last.rgba.a !== 0) {
      fail(
        label,
        `the ramp's LAST stop is ${last.colour}, which is not fully transparent — the band would end in a visible edge at its bottom`,
      )
    }
    if (!(first.at < last.at)) {
      fail(label, `the ramp runs from ${first.at}% to ${last.at}%; the opaque end has to come first`)
    }
  }
  const bandColour = asRgba(nav.bandBackgroundColor)
  if (bandColour && bandColour.a !== 0) {
    fail(
      label,
      `the band paints an opaque colour (${nav.bandBackgroundColor}); the fade is a background-image over a TRANSPARENT band`,
    )
  }
  if (nav.bandBackdropFilter !== 'none') {
    fail(label, `the band carries a blur (${nav.bandBackdropFilter}); a ramp does not need a compositing layer`)
  }

  // The icon box: opaque, on the theme background, curved.
  const boxFill = asRgba(nav.toolsBackgroundColor)
  const themeBase = asRgba(nav.themeBase100)
  if (!boxFill || boxFill.a !== 1) {
    fail(label, `the icon box is not opaque: background-color ${nav.toolsBackgroundColor}`)
  } else if (!near(boxFill, themeBase, 2)) {
    fail(
      label,
      `the icon box is filled ${nav.toolsBackgroundColor}, not the theme background ${nav.themeBase100} — in one of the two schemes that is the wrong colour`,
    )
  }
  const radius = Number.parseFloat(nav.toolsBorderRadius)
  if (!Number.isFinite(radius) || radius <= 0) {
    fail(label, `the icon box has no curve: border-radius ${nav.toolsBorderRadius}`)
  }
  // The controls WRAPPER holds the seat pickers too, so a fill there would put a
  // slab back over the transcript one element to the left of where it belongs.
  const controlsFill = asRgba(nav.controlsBackgroundColor)
  if (controlsFill && controlsFill.a !== 0) {
    fail(
      label,
      `the seat controls are filled (${nav.controlsBackgroundColor}); only the icon box may carry the solid fill`,
    )
  }
}

/**
 * The rendered-pixel half of the navbar claim.
 *
 * `top` is a thin slice at the very top of the band, where the ramp is fully
 * opaque, and `below` is a slice of the same width immediately UNDER the band,
 * where nothing is painted over the transcript. So: `top` must be flat (it is the
 * theme background) and `below` must not be (the transcript's own text is). A
 * hard-edged band gives two flat bands; a band painting nothing at all gives two
 * varied ones. Only a fade gives one of each.
 */
function main_gate_pixels(label, rows) {
  if (!rows) {
    fail(label, 'no pixel rows were sampled from the rendered navbar')
    return
  }
  if (rows.top.sd > 2) {
    fail(
      label,
      `the top ${rows.topHeight}px of the band is not a flat fill (sd ${rows.top.sd}); the fade does not reach the theme background at the top edge`,
    )
  }
  if (!(rows.below.sd > rows.top.sd + 2)) {
    fail(
      label,
      `the transcript below the band (sd ${rows.below.sd}) is no more varied than the band's own top edge (sd ${rows.top.sd}) — ` +
        'nothing is painting over the band, so a message scrolling out is not faded into the background',
    )
  }
}

function main_gate_settings(caseName, s) {
  if (!s.mounted) {
    fail(caseName, 'the settings sheet did not mount: no .os-settings-shell in the page')
    return
  }
}

async function main() {
  rmSync(TMP, { recursive: true, force: true })
  mkdirSync(TMP, { recursive: true })
  writeFileSync(join(TMP, 'probe.tsx'), PROBE_TSX)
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

  const served = join(OUT, '.chrome-breakpoint-probe')
  if (!existsSync(join(served, 'index.html'))) {
    throw new Error(`probe build missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }

  // The BUILT sheet, read from disk. A declaration that never survives the
  // Tailwind + daisyUI + lightningcss pipeline is a declaration that does not
  // exist, and this says so before any geometry is believed.
  const cssDir = join(OUT, 'assets')
  const cssFiles = existsSync(cssDir) ? readdirSync(cssDir).filter((f) => f.endsWith('.css')) : []
  if (cssFiles.length === 0) throw new Error('the probe build emitted no stylesheet')
  const builtCss = cssFiles.map((f) => readFileSync(join(cssDir, f), 'utf8')).join('\n')
  const BUILT_MUST_CONTAIN = [
    ['.os-chat-header', 'linear-gradient'],
    ['.os-chat-header__tools', 'var(--color-base-100)'],
    ['.os-settings-nav__picker', 'display:flex'],
    ['[data-rail-footer-mode=popout]', '--os-rail-popout-target'],
    ['.os-rail-footer-popout', 'border-radius'],
  ]
  for (const [selector, needle] of BUILT_MUST_CONTAIN) {
    if (!builtCss.includes(selector)) {
      fail('built stylesheet', `the compiled sheet has no rule for ${selector} — it did not survive the build`)
    } else if (!builtCss.includes(needle)) {
      fail('built stylesheet', `the compiled rule for ${selector} carries no ${needle}`)
    }
  }
  if (/os-navbar-glass-/.test(builtCss)) {
    fail(
      'built stylesheet',
      'the compiled sheet still carries an --os-navbar-glass-* token; nothing reads those any more',
    )
  }

  const http = await serve(OUT)
  const port = http.address().port
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  const report = { viewport: null, navbar: [], settings: [], rail: [], sections: [], largeComparison: [] }

  const url = (query) => `http://127.0.0.1:${port}/.chrome-breakpoint-probe/index.html${query}`

  try {
    /* ── 1. the navbar: fade + solid icon box, both schemes, both text scales ── */
    for (const theme of THEMES) {
      for (const scale of TEXT_SCALES) {
        const label = `navbar fade ${theme} @${scale}x`
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
        const errors = []
        page.on('pageerror', (e) => errors.push(String(e)))
        await page.goto(url('?surface=chat'), { waitUntil: 'networkidle' })
        await page.waitForSelector('.os-chat-header', { state: 'attached' })
        await page.waitForFunction(() => document.querySelectorAll('[data-probe-line]').length >= 20)
        await applyTheme(page, theme)
        await applyTextScale(page, scale)

        const nav = await page.evaluate(MEASURE_NAVBAR)
        main_gate_navbar(label, nav)

        // The rendered pixels. Two deliberate choices about the clip:
        //
        //  - it is the LEFT 320px, not the full width. The floating agent pill is
        //    a SIBLING that paints over the middle of the navbar at a higher
        //    stacking level, so a full-width clip measures the badge rather than
        //    the band's fade. The transcript's text is left-aligned, so the region
        //    that survives is the one with both the band and the text under it.
        //  - it starts at the band's top edge and runs about two band heights, so
        //    the sample contains a flat head, the band's fading tail, and the
        //    transcript's own variation below the band.
        const clip = {
          x: 0,
          y: Math.max(0, nav.bandBox.top),
          width: Math.min(320, Math.round(nav.bandBox.width)),
          height: Math.round(nav.bandBox.height * 2.2),
        }
        const shot = await page.screenshot({ clip })
        const rows = await page.evaluate(sampleRows, {
          dataUrl: `data:image/png;base64,${shot.toString('base64')}`,
          bandHeight: Math.round(nav.bandBox.height),
          topHeight: 6,
        })
        main_gate_pixels(label, rows)

        if (errors.length) fail(label, `page errors: ${errors.join(' | ')}`)
        report.viewport = { width: 1440, height: 900, textScale: scale }
        report.navbar.push({ case: label, theme, textScale: scale, ...nav, pixels: rows })
        await page.close()
      }
    }

    /* ── 2. the settings breakpoint: a MEASURED change across the boundary ───── */
    // Same mounted sheet, same build, same browser. Only the width moves, and it
    // moves by one pixel either side of the app's own tier boundary.
    const SETTINGS_WIDTHS = [
      { width: 320, expect: 'mobile' },
      { width: MOBILE_MAX_PX, expect: 'mobile' },
      { width: MOBILE_MAX_PX + 1, expect: 'desktop-shape' },
      { width: OLD_SETTINGS_BAND_PX, expect: 'desktop-shape' },
      { width: 1440, expect: 'desktop-shape' },
    ]
    for (const widthCase of SETTINGS_WIDTHS) {
      const label = `settings band ${widthCase.width}px`
      const page = await browser.newPage({ viewport: { width: widthCase.width, height: 900 } })
      const errors = []
      page.on('pageerror', (e) => errors.push(String(e)))
      await page.goto(url('?surface=settings'), { waitUntil: 'networkidle' })
      await page.waitForSelector('.os-settings-nav', { state: 'attached' })
      await page.waitForTimeout(300)
      // The shell stamps its tier from the SAME module the stylesheet band claims
      // to follow. Stamping it here is what makes the comparison meaningful: if the
      // pane's own layout shape disagreed with it at some width, the app would be
      // reporting two different tiers for one device.
      await page.evaluate((tier) => {
        document.documentElement.setAttribute('data-viewport', tier)
      }, widthCase.expect === 'mobile' ? 'mobile' : 'tablet')
      await page.waitForTimeout(200)

      const initial = await page.evaluate(MEASURE_SETTINGS)
      const transitions = { initial }
      let s = initial
      main_gate_settings(label, initial)
      if (initial.settingsLayout === 'grid' && (!initial.activeCaption || !initial.activeDescriptionId)) fail(label, 'current grid destination lost its described caption')
      if ((s.shellFlexDirection === 'column') !== (widthCase.expect === 'mobile')) fail(label, 'settings tier disagrees with shell')
      if (!s.navigationOpen || !s.searchVisible || !s.activeTabVisible || s.paneVisible) fail(label, 'index must open alone with current card and search')
      const card = page.locator('.os-settings-nav__tab[aria-current="page"]')
      const heading = await card.getAttribute('aria-label')
      await card.click()
      await page.waitForFunction(() => document.activeElement === document.querySelector('.os-settings-pane__title'))
      s = await page.evaluate(MEASURE_SETTINGS)
      transitions.selected = s
      const back = page.getByTestId('settings-breadcrumb-back')
      if (s.navigationOpen || s.searchVisible || !s.paneVisible || !s.paneTitleFocused || !await back.isVisible()) fail(label, 'detail must replace index and own focus')
      if ((await page.locator('.os-settings-pane__title').textContent()).trim() !== heading ||
          !(await page.locator('.os-settings-pane__category').innerText()).trim()) fail(label, 'detail must name selected destination and category')
      await back.click()
      await page.waitForFunction(() => document.activeElement === document.querySelector('.os-settings-nav__tab[aria-current="page"]'))
      const reopened = await page.evaluate(MEASURE_SETTINGS)
      transitions.reopened = reopened
      if (!reopened.navigationOpen || !reopened.activeTabVisible || reopened.paneVisible || await card.getAttribute('aria-label') !== heading) fail(label, 'All settings must restore the original card')
      await page.keyboard.press('Escape')
      await page.waitForFunction(() => !document.querySelector('dialog[open]'))
      if (errors.length) fail(label, 'page errors: ' + errors.join(' | '))
      report.settings.push({ case: label, expect: widthCase.expect, ...s, transitions })
      await page.close()
    }

    /* ── 3. the rail footer popout, and the override that drives it ─────────── */
    // TWO rail configurations, and they are not interchangeable. The phone drawer
    // is `narrow`, and `useRailResize` derives `isAvatarOnly` from
    // `!narrow && isAvatarOnlyWidth(railWidth)` — so a phone is NEVER the
    // avatar-only tier, and the ultra-compact rail is only reachable on an in-flow
    // rail at a wide viewport. The popout is the phone's presentation; the section
    // dividers are the ultra-compact rail's. Mounting both in one configuration
    // would measure neither.
    const railRowHeight = (rail) => {
      const mounted = rail.filter((r) => r.present && r.box && r.box.h > 0)
      if (mounted.length === 0) return null
      return Math.max(...mounted.map((r) => r.box.h))
    }
    // At 150% text the popout's rem-based touch targets can outgrow a
    // fixed-width compact rail, even when all glyph centres are clickable.
    for (const [width, shape, scale] of [
      [320, 'drawer', 1], [1440, 'desktop', 1],
      [1440, 'ultracompact', 1], [1440, 'ultracompact', 1.5],
    ]) {
      for (const mode of ['popout', 'rail']) {
        const label = `rail footer ${mode} @${width}px` + (shape === 'ultracompact' ? ' compact' : '') +
          (scale === 1 ? '' : ' @' + scale + 'x')
        const page = await browser.newPage({ viewport: { width, height: 800 } })
        const errors = []
        page.on('pageerror', (e) => errors.push(String(e)))
        await page.goto(url(`?surface=rail&footerMode=${mode}&shape=${shape}`), { waitUntil: 'networkidle' })
        await page.waitForSelector('[data-testid="sidebar-footer-container"]', { state: 'attached' })
        await page.waitForFunction(() => document.querySelectorAll('[data-rail-id]').length >= 10)
        await applyTextScale(page, scale)
        const before = await page.evaluate(MEASURE_RAIL)
        if ((before.avatarOnly === 'true') !== (shape === 'ultracompact')) fail(label, 'wrong rail tier')
        const checkSettings = (state, phase) => {
          const settings = state.settings
          for (const row of state.primary) {
            if (!row.visible || !row.centerHit || row.insideCluster) {
              fail(label, 'always-visible control missing or covered: ' + row.id + ' (' + phase + ')')
              continue
            }
            if (row.box.w < MIN_HIT_PX || row.box.h < MIN_HIT_PX) {
              fail(label, 'primary control too small: ' + row.id + ' (' + phase + ')')
            }
            if (state.avatarOnly !== 'true' && settings?.box &&
                Math.abs(row.box.top + row.box.h / 2 - settings.box.top - settings.box.h / 2) > 2) {
              fail(label, 'primary action does not align with Settings: ' + row.id + ' (' + phase + ')')
            }
          }
          if (!settings?.visible || !settings.outsideCluster || !settings.insideFooter || !settings.centerHit) {
            fail(label, 'reserved Settings must remain visible and reachable outside the cluster (' + phase + ')')
          }
        }
        const checkDestinations = (state, phase, open) => {
          const compact = state.footerCompact === 'true'
          const inline = compact ? [] : FOOTER_DESTINATIONS
          const menu = open ? [...MENU_ACTIONS, ...(compact ? FOOTER_DESTINATIONS : [])].sort() : []
          if (JSON.stringify(state.clusterDestinationIds) !== JSON.stringify(inline) ||
              JSON.stringify(state.menuDestinationIds) !== JSON.stringify(menu)) {
            fail(label, 'inline and menu must expose exactly their destinations (' + phase + ')')
          }
          const rows = [...(compact && !open ? [] : state.revealedRows), ...(open ? state.menuRows : [])]
          for (const row of rows) {
            if (!row.present || !row.visible || !row.insideCluster || !row.centerHit) fail(label, 'cluster destination is missing or unreachable: ' + row.id + ' (' + phase + ')')
            if ((row.box?.w ?? 0) < MIN_HIT_PX || (row.box?.h ?? 0) < MIN_HIT_PX) fail(label, 'destination ' + row.id + ' is below the ' + MIN_HIT_PX + 'px minimum hit size (' + phase + ')')
          }
        }
        checkSettings(before, 'before opening')
        checkDestinations(before, 'before opening', false)
        let rail = before
        if (before.morePresent) {
          if (before.moreExpanded !== 'false' || before.popoutPresent) fail(label, 'menu must begin closed')
          await page.getByTestId('os-rail-footer-more').click()
          await page.waitForFunction(() => document.querySelector('[data-testid="os-rail-footer-more"]')?.getAttribute('aria-expanded') === 'true')
          rail = { ...await page.evaluate(MEASURE_RAIL), rowsBeforeOpen: before.rowsBeforeOpen }
          checkSettings(rail, 'opened')
          checkDestinations(rail, 'opened', true)
          await page.getByTestId('os-rail-footer-more').click()
          await page.waitForFunction(() => document.querySelector('[data-testid="os-rail-footer-more"]')?.getAttribute('aria-expanded') === 'false')
          const closed = await page.evaluate(MEASURE_RAIL)
          checkSettings(closed, 'closed again')
          checkDestinations(closed, 'closed again', false)
          if (closed.popoutPresent) fail(label, 'closing More left its menu mounted')
          await page.getByTestId('os-rail-footer-more').click()
          await page.waitForFunction(() => document.querySelector('[data-testid="os-rail-footer-more"]')?.getAttribute('aria-expanded') === 'true')
          const reopened = await page.evaluate(MEASURE_RAIL)
          checkSettings(reopened, 'reopened')
          checkDestinations(reopened, 'reopened', true)
          rail.transitions = { before, closed, reopened }
        }
        if (errors.length) fail(label, `page errors: ${errors.join(' | ')}`)
        if (!rail.mounted) fail(label, 'the rail did not mount')

        if (rail.footerMode !== mode) {
          fail(
            label,
            `the resolved footer mode is "${rail.footerMode}", not the "${mode}" this case stored — the presentation is not following the preference`,
          )
        }

        {
          if (!rail.morePresent) {
            fail(label, 'no trigger was rendered in the popout presentation')
          } else {
            const h = rail.moreBox?.h ?? 0
            if (h < ASKED_HIT_PX || (rail.moreBox?.w ?? 0) < ASKED_HIT_PX) {
              fail(
                label,
                `the single button is ${rail.moreBox?.w}×${h}px; a phone needs ${ASKED_HIT_PX}px, and ${MIN_HIT_PX}px is the floor`,
              )
            }
            if (rail.expandedAfterClick !== 'true') {
              fail(label, `tapping the trigger did not open the popout (aria-expanded ${rail.expandedAfterClick})`)
            }
            if (!rail.popoutPresent) {
              fail(label, 'the trigger opened nothing: no curved popout surface')
            } else {
              const r = Number.parseFloat(rail.popoutBorderRadius)
              if (!Number.isFinite(r) || r <= 0) {
                fail(label, `the popout is not curved: border-radius ${rail.popoutBorderRadius}`)
              }
              const popoutFill = asRgba(rail.popoutBackground)
              if (!popoutFill || popoutFill.a !== 1) {
                fail(label, `the popout surface is not opaque: ${rail.popoutBackground}`)
              }
              const mounted = [...rail.revealedRows, ...rail.menuRows].filter((row) => row.insidePopout)
              for (const row of mounted) {
                const p = rail.popoutBox
                const b = row.box
                const contained = p && b && b.left >= p.left - 0.5 && b.top >= p.top - 0.5 &&
                  b.left + b.w <= p.left + p.w + 0.5 && b.top + b.h <= p.top + p.h + 0.5
                if (!row.visible || !row.insidePopout || !row.centerHit || !contained) {
                  fail(label, 'revealed ' + row.id + ' is not contained and reachable in the popout: ' + JSON.stringify({ button: b, popout: p }))
                }
                if ((row.box?.h ?? 0) < ASKED_HIT_PX || (row.box?.w ?? 0) < ASKED_HIT_PX) {
                  fail(label, `the revealed ${row.id} is ${row.box?.h}px tall; the popout is supposed to make the icons LARGE`)
                }
              }
            }
          }
        }

        // The "large icon" baseline is the SAME rail in the ordinary presentation,
        // which is a different case below: while the popout is closed its rows are
        // unmounted, so the ordinary heights cannot be read from this case.
        report.rail.push({ case: label, ...rail })
        await page.close()
      }
    }
    // …and here is that comparison, across the sibling cases rather than inside one.
    for (const width of [320, 1440]) {
      const popout = report.rail.find((r) => r.case === `rail footer popout @${width}px`)
      const ordinary = report.rail.find((r) => r.case === `rail footer rail @${width}px`)
      const label = `rail footer size @${width}px`
      const popoutRow = railRowHeight(popout?.revealedRows ?? [])
      const ordinaryRow = railRowHeight(ordinary?.revealedRows ?? [])
      report.largeComparison.push({ case: label, popoutRow, ordinaryRow })
      if (popoutRow === null || ordinaryRow === null) {
        fail(label, `could not measure both presentations (popout ${popoutRow}px, ordinary ${ordinaryRow}px)`)
      } else if (popoutRow <= ordinaryRow) {
        fail(
          label,
          `a revealed row is ${popoutRow}px against ${ordinaryRow}px for the same rail's ordinary row — the popout did not make anything large`,
        )
      }
    }

    /* ── 4. the ultra-compact rail's section dividers ────────────────────────── */
    for (const theme of THEMES) {
      const label = `rail sections ${theme}`
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
      const errors = []
      page.on('pageerror', (e) => errors.push(String(e)))
      await page.goto(url('?surface=rail&shape=ultracompact'), { waitUntil: 'networkidle' })
      await page.waitForSelector('[data-testid="sidebar-footer-container"]', { state: 'attached' })
      // The rail sections arrive with the seat feed, so wait for them — but a
      // timeout here is REPORTED with what did render rather than thrown, because a
      // harness that throws cannot say whether the fixture was too small or the
      // rail never mounted.
      const sectionCount = await page
        .waitForFunction(
          () => document.querySelectorAll('[data-testid="rail-section"]').length >= 3,
          { timeout: 8000 },
        )
        .then(() => true)
        .catch(async () => {
          const counts = await page.evaluate(() => ({
            sections: document.querySelectorAll('[data-testid="rail-section"]').length,
            rows: document.querySelectorAll('[data-rail-id]').length,
            avatarOnly: document.querySelector('[data-testid="os-agent-rail"]')?.getAttribute('data-avatar-only') ?? null,
            railWidth: Math.round(
              document.querySelector('[data-testid="os-agent-rail"]')?.getBoundingClientRect().width ?? -1,
            ),
          }))
          fail(label, `fewer than three sections ever rendered: ${JSON.stringify(counts)}`)
          return false
        })
      void sectionCount
      await applyTheme(page, theme)
      await page.waitForTimeout(250)
      const rail = await page.evaluate(MEASURE_RAIL)
      if (errors.length) fail(label, `page errors: ${errors.join(' | ')}`)
      if (!rail.mounted) fail(label, 'the rail did not mount')

      if (rail.avatarOnly !== 'true') {
        fail(
          label,
          `the rail is not ultra-compact (data-avatar-only=${rail.avatarOnly}); the section dividers are that tier's`,
        )
      }
      if (rail.groupedCount < 3) {
        fail(
          label,
          `only ${rail.groupedCount} grouped section(s) rendered; the divider case needs at least three so a MIDDLE one is a real middle one`,
        )
      }
      for (const d of rail.dividers) {
        if (Number.parseFloat(d.borderTopWidth) < 1 || d.borderTopStyle === 'none') {
          fail(label, `section ${d.sectionId} has no top divider (${d.borderTopStyle} ${d.borderTopWidth})`)
        }
        if (Number.parseFloat(d.borderBottomWidth) < 1 || d.borderBottomStyle === 'none') {
          fail(label, `section ${d.sectionId} has no bottom divider (${d.borderBottomStyle} ${d.borderBottomWidth})`)
        }
        const top = asRgba(d.borderTopColor)
        const bottom = asRgba(d.borderBottomColor)
        if (!top || top.a === 0 || !bottom || bottom.a === 0) {
          fail(
            label,
            `section ${d.sectionId}'s dividers are invisible (${d.borderTopColor} / ${d.borderBottomColor}); a divider that vanishes against the rail is not a divider`,
          )
        }
      }
      if (rail.adjacentGap !== null && rail.adjacentGap <= 0) {
        fail(
          label,
          `two adjacent sections are ${rail.adjacentGap}px apart; the DOUBLED line between them is intended, so the gap must stay positive`,
        )
      }
      report.sections.push({ case: label, theme, ...rail })
      await page.close()
    }
  } finally {
    await browser.close()
    http.close()
  }

  const outFile = join(TMP, 'report.json')
  writeFileSync(outFile, JSON.stringify(report, null, 2))

  console.log(
    `chrome-breakpoints: wrote ${report.navbar.length} navbar, ${report.settings.length} settings, ` +
      `${report.rail.length} rail and ${report.sections.length} section cases to ${outFile}`,
  )
  for (const n of report.navbar) {
    console.log(
      `  navbar ${n.case}: band=${n.bandBox.height}px image=${n.bandBackgroundImage.slice(0, 58)} ` +
        `iconbox=${n.toolsBackgroundColor} radius=${n.toolsBorderRadius} ` +
        `pixels top(sd ${n.pixels.top.sd}) tail(sd ${n.pixels.withinBandTail.sd}) below(sd ${n.pixels.below.sd})`,
    )
  }
  for (const s of report.settings) {
    console.log(
      `  settings ${s.case}: tier=${s.stampedTier} shell=${s.shellFlexDirection} ` +
        `picker=${s.pickerDisplay}/${s.pickerVisible} namesCurrent=${s.pickerNamesCurrent} ` +
        `scroll=${s.scrollDisplay} activeTab=${s.activeTabVisible} search=${s.searchVisible}`,
    )
  }
  for (const r of report.rail) {
    const heights = r.revealedRows.filter((x) => x.present).map((x) => (x.box ? x.box.h : null))
    console.log(
      `  rail ${r.case}: mode=${r.footerMode} ` +
        `trigger=${r.moreBox ? r.moreBox.w + 'x' + r.moreBox.h : 'none'} ` +
        `glyph=${r.moreGlyph ? r.moreGlyph.h : 'none'}px ` +
        `popout=${r.popoutPresent ? r.popoutBox.w + 'x' + r.popoutBox.h + ' r=' + r.popoutBorderRadius : 'none'} ` +
        `rowHeights=${heights.join('/')}`,
    )
  }
  for (const s of report.sections) {
    console.log(
      `  sections ${s.case}: rail=${s.railWidth}px avatarOnly=${s.avatarOnly} ` +
        `sections=${s.sectionCount} grouped=${s.groupedCount} adjacentGap=${s.adjacentGap}px ` +
        `dividers=${s.dividers.map((d) => d.borderTopWidth + '/' + d.borderBottomWidth).join(' ')}`,
    )
  }
  for (const c of report.largeComparison) {
    console.log(`  large: ${c.case} popoutRow=${c.popoutRow}px ordinaryRow=${c.ordinaryRow}px`)
  }

  if (failures.length) {
    console.error(`\nchrome-breakpoints: FAIL — ${failures.length} finding(s)`)
    for (const f of failures) console.error(`  - ${f}`)
    process.exit(1)
  }
  console.log('\nchrome-breakpoints: PASS')
}

await main()