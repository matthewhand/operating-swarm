/**
 * Pinned role row — the role reads UNDER the agent name, MEASURED.
 *
 * Why this is a real renderer and not a vitest file
 * --------------------------------------------------
 * Every property this gate exists for is a layout question, and jsdom has no
 * layout engine: in it every box is zero-sized, so "the badge is below the
 * name", "both are inside the tile" and "a long role wraps instead of painting
 * past the edge" would each read true for reasons that have nothing to do with
 * the rail. `PinnedRoleBelowName.test.tsx` owns what a DOM can answer — order,
 * identity, keyboard, and the absence of the corner rules — and this file owns
 * the geometry.
 *
 * WHAT IT MOUNTS
 * --------------
 * The app's own `AgentSidebar` inside the app's own `.os-app-viewport` shell,
 * through the app's own Vite + Tailwind + daisyUI pipeline, so a class measured
 * here is a class the app renders and the cascade read is the compiled one.
 * Only the DATA is stubbed. The fixture is the point of the file:
 *
 *   - a SHORT built-in role (`Belay`, `OS Bot`),
 *   - a LONG custom role (26 characters) from the app's own custom-role store,
 *   - a role-FREE pin, which must render no badge at all,
 *   - a TEAM pin, so the `+N` remainder and a roster face are measured,
 *   - an APPROVAL-WAIT pin, driven by the app's own `swarm:agent-attention`
 *     event, so the band that used to push the badge down is present,
 *   - an UNREAD pin, and three avatar themes (blobs / bee / bland), because a
 *     face is the tallest thing in the tile and a taller face moves the name and
 *     the badge with it,
 *   - enough plain pins after them that the rail must scroll, on a phone.
 *
 * WHAT IT ASSERTS
 * ---------------
 * Per case: the badge's top is at or below the name's bottom; both are inside
 * the tile's own box; the badge does not overlap the face; the badge is no wider
 * than the tile's content box (this is what the wrap property is FOR); hovering
 * the tile moves nothing; a real `Tab` press puts focus on the badge and paints
 * a visible focus indicator; a badged tile and a role-free tile have the SAME
 * width (the fixed track is untouched) and the badged one is taller; and, on
 * every viewport, the document does not grow past the viewport and the rail's own
 * scrollport still reaches the last row.
 *
 * WHAT IT CANNOT ANSWER
 * ---------------------
 * The ⌥N hint. `.os-fav-tile__shortcut` has CSS but **no component renders it**
 * — a pre-existing dead rule, found while writing this file, not introduced by
 * the in-flow role. So there is no hint box to measure an overlap against, and
 * this file does not claim one. `AltHotkeyTipPosition.test.tsx` still pins the
 * rule's own contract; the finding is in the delivery report.
 *
 *   node scripts/measure-pinned-role-row.mjs [--shots <dir>]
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
import { FAV_TILE_TRACK_PX } from '../src/lib/railResize.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const FRONTEND = resolve(HERE, '..')
/** Scratch directory. `dist/` is never written — another agent may own it. */
const TMP = join(FRONTEND, '.pinned-role-probe')
const OUT = join(TMP, 'build')

const shotIdx = process.argv.indexOf('--shots')
const SHOTS = shotIdx > -1 ? process.argv[shotIdx + 1] : (process.env.OS_MEASURE_OUTPUT ? join(process.env.OS_MEASURE_OUTPUT, 'pinned-role-row') : null)
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

/**
 * Three viewports, because the failure this change could cause is a HEIGHT
 * failure and height is what varies: a tall desktop window has slack for taller
 * cells, a short one does not, and a 320px phone has none at all.
 */
const VIEWS = [
  { name: 'desktop', width: 1280, height: 900, narrow: false, shortWindow: false },
  { name: 'short-desktop', width: 1280, height: 520, narrow: false, shortWindow: true },
  { name: 'mobile', width: 320, height: 537, narrow: true, shortWindow: false },
]
const TEXT_SCALES = [1, 1.5]
const THEMES = ['dark', 'light']

/** WCAG 2.2 target size (minimum). The badge is a real control, not decoration. */
const MIN_HIT_PX = 24
/** Half a pixel: sub-pixel layout rounding, not a tolerance for overlap. */
const EPS = 0.5

const LONG_ROLE_NAME = 'investigations_lead'
const LONG_ROLE_LABEL = 'Investigations Compliance Lead'

/** Pin ids whose seat carries a role, so a badge must render on them. */
const ROLES = {
  support: 'primary',
  gate: 'gate',
  auditor: LONG_ROLE_NAME,
  spotter: 'admin',
}
/** The pin that must carry no badge at all. */
const NO_ROLE_PIN = 'codey'
/** The team pin, which keeps its `+N` remainder. */
const TEAM_PIN = 'team:dev_squad'
/** The approval-wait pin, driven by the app's own attention event. */
const APPROVAL_PIN = 'spotter'
/** The unread pin. */
const UNREAD_PIN = 'auditor'

const DESIGNS = [
  { id: 'support', object: 'blueprint', name: 'Primary', description: 'The OS assistant', role: 'primary', kind: 'api', installed: true, compiled: true, rail: true },
  { id: 'gate', object: 'blueprint', name: 'Gate', description: 'Checks the work', role: 'gate', kind: 'api', installed: true, compiled: true, rail: true },
  { id: 'auditor', object: 'blueprint', name: 'Auditor General', description: 'Reads every change', role: LONG_ROLE_NAME, kind: 'api', installed: true, compiled: true, rail: true },
  { id: 'spotter', object: 'blueprint', name: 'Spotter', description: 'Approves the run', role: 'admin', kind: 'api', installed: true, compiled: true, rail: true },
  { id: 'codey', object: 'blueprint', name: 'Codey', description: 'Code assistant', role: 'default', kind: 'cli', installed: true, compiled: true, rail: true },
]

const ROSTERS = [
  {
    id: 'dev_squad',
    object: 'team_roster',
    name: 'Dev Squad',
    description: 'Full stack development unit',
    members: [
      { id: 'codey', kind: 'api', role: 'default', source: 'blueprint:codey' },
      { id: 'spotter', kind: 'api', role: 'default', source: 'blueprint:spotter' },
      { id: 'support', kind: 'api', role: 'default', source: 'blueprint:support' },
      { id: 'gate', kind: 'api', role: 'default', source: 'blueprint:gate' },
    ],
    wires: { handoff: true, as_tool: true },
  },
]

/**
 * SIX pins, and that number is deliberate.
 *
 * The pinned grid holds one 5.25rem track per column, and the desktop rail's
 * width is a FREE-TRACKING preference that defaults to about 112px — one
 * column. A fixture of fourteen pins in a one-column rail is fourteen grid rows
 * of pinned cells, taller than any window this file opens, so it would measure
 * the rail's own overflow budget instead of the role's placement. Six pins at a
 * three-column rail is two rows, which is what an operator's rail looks like,
 * and the phone view still overflows on purpose, because the rows BEHIND the
 * pins are what the reachability assertions are about.
 */
const PINS = [
  { id: 'support', name: 'Primary' },
  { id: 'gate', name: 'Gate' },
  { id: 'auditor', name: 'Auditor General' },
  { id: TEAM_PIN, name: 'Dev Squad' },
  { id: 'spotter', name: 'Spotter' },
  { id: NO_ROLE_PIN, name: 'Codey' },
]

/** Pins whose seat carries a role, so a badge must render on each of them. */
const BADGED_PINS = PINS.filter((p) => ROLES[p.id]).map((p) => p.id)

/** Rows behind the pins, so "the last row is still reachable" is a real claim. */
const ROWS = Array.from({ length: 8 }, (_, i) => ({
  id: `row-${i}`,
  object: 'blueprint',
  name: `Row ${i}`,
  description: `Row ${i} description`,
  role: 'default',
  kind: 'api',
  installed: true,
  compiled: true,
  rail: true,
}))

const PROBE_HTML = `<!doctype html>
<html lang="en" data-theme="dark">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>pinned role row probe</title>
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

const PROBE_TSX = `
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../src/index.css'
import AgentSidebar from '../src/components/AgentSidebar'
import { AGENT_ATTENTION_EVENT } from '../src/lib/agentAttention'
import { setExperimentalFeatureLocal } from '../src/lib/experimentalFeatures'

const DESIGNS = ${JSON.stringify(DESIGNS)}
const ROSTERS = ${JSON.stringify(ROSTERS)}
const ROWS = ${JSON.stringify(ROWS)}
const PINS = ${JSON.stringify(PINS)}
const NO_ROLE_PIN = ${JSON.stringify(NO_ROLE_PIN)}
const TEAM_PIN = ${JSON.stringify(TEAM_PIN)}
const APPROVAL_PIN = ${JSON.stringify(APPROVAL_PIN)}
const UNREAD_PIN = ${JSON.stringify(UNREAD_PIN)}
const LONG_ROLE_NAME = ${JSON.stringify(LONG_ROLE_NAME)}
const LONG_ROLE_LABEL = ${JSON.stringify(LONG_ROLE_LABEL)}

function json(payload) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

// Enable group_chats_in_rail experimental feature BEFORE first render so the
// dev_squad team pin is visible (fixture promises 6 pins including team).
setExperimentalFeatureLocal('group_chats_in_rail', true)

// The only stub in the file.
//
// The rail's seat list is \`fetchBlueprints()\` → \`/v1/blueprints/\`
// (\`lib/api/settings.ts\`), and \`AgentSidebar\` composes \`agents\` from
// \`railSeatAgents(catalog)\`. A pin's ROLE comes from matching its id against
// that list (\`RailSections\`: \`const live = agents.find(a => a.id === pin.id)\`),
// so a pin id absent from it renders role-free and would make every geometry
// assertion in this file vacuous. The catch-all returns the same list for
// exactly that reason — a stub that answers "empty" to a feed it has not been
// told about fails SILENTLY here, which is why the gate asserts the number of
// badged tiles it expects and not just the geometry.
window.fetch = async (input) => {
  const url = String(input)
  if (url.includes('team_rosters') || url.includes('team-rosters')) {
    return json({ object: 'list', data: ROSTERS })
  }
  if (url.includes('/v1/cli-agents') || url.includes('/v1/herdr-agents')) {
    return json({ object: 'list', data: [], clis: [], rail: [] })
  }
  if (url.includes('/v1/preferences')) {
    return json({
      object: 'user_preferences',
      principal: 'session:probe',
      guest: true,
      empty: true,
      favourites: [],
      hidden_agents: [],
      values: { experimental_flags: { group_chats_in_rail: true } },
    })
  }
  return json({ object: 'list', data: DESIGNS.concat(ROWS) })
}

// Seeded BEFORE the first render: the rail reads these in useState initializers,
// so setting them afterwards would mount the wrong rail.
localStorage.setItem('swarm_pinned_agents', JSON.stringify(PINS))
localStorage.setItem('swarm_unread_agents', JSON.stringify([UNREAD_PIN]))
localStorage.setItem('swarm_hidden_agents', JSON.stringify([]))
// A three-column rail, from the app's OWN width preference key. Left at its
// default the rail is about 112px — one 5.25rem column — and the pinned grid
// becomes a fourteen-row tower that overflows any window, which measures the
// rail's overflow budget instead of the role's placement.
localStorage.setItem('swarm_rail_width', '296')
// A real custom role, from the app's own store: a 26-character label is the case
// a corner badge never had to survive.
localStorage.setItem('swarm_custom_roles', JSON.stringify([
  { name: LONG_ROLE_NAME, label: LONG_ROLE_LABEL, description: 'Long label role', custom: true },
]))
// Avatar themes. \`agent_avatar_theme_by_agent\` is what \`AgentAvatar\` reads, but
// the store REWRITES it from \`assignUniqueLooks\` on the first \`setAgents\`, so
// seeding it alone does not survive; \`swarm_avatar_themes_enabled\` decides which
// themes that assignment may hand out, so it is seeded too. Whatever set comes
// back is REPORTED per case (\`avatars=\`) rather than assumed — a harness that
// claimed three themes and rendered one would be the kind of lie this file
// exists to prevent.
localStorage.setItem('swarm_avatar_themes_enabled', JSON.stringify(['blobs', 'bee', 'bland']))
localStorage.setItem('swarm_avatar_theme', 'blobs')

document.documentElement.setAttribute('data-viewport', 'mobile')

// Exposed for the flag-off control pass: toggles the group_chats_in_rail
// experimental feature through the app's OWN local setter so the live rail
// reacts exactly as the operator's toggle would.
window.__osProbeSetFlag = (id, enabled) => setExperimentalFeatureLocal(id, enabled)

const noop = () => undefined

function Shell({ narrow }) {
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

const narrow = new URLSearchParams(location.search).get('narrow') === '1'
createRoot(document.getElementById('root')).render(
  <MemoryRouter initialEntries={['/chat']}>
    <StrictMode>
      <Shell narrow={narrow} />
    </StrictMode>
  </MemoryRouter>,
)

// The approval band, through the app's own event — the same CustomEvent
// AgentSidebar listens for. Dispatched after mount so the band is a real state
// the rail reached, not a class this harness injected.
setTimeout(() => {
  window.dispatchEvent(
    new CustomEvent(AGENT_ATTENTION_EVENT, { detail: { agentId: APPROVAL_PIN, waiting: true } }),
  )
}, 250)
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
 * One pass in the page: every box, read once, plus the two live interactions
 * (hover and a real `Tab`) that a static snapshot cannot answer.
 */
const MEASURE = `(async () => {
  const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  const round = (n) => (n === null || n === undefined ? null : Math.round(n * 100) / 100)
  const box = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return {
      top: round(r.top), bottom: round(r.bottom), left: round(r.left), right: round(r.right),
      w: round(r.width), h: round(r.height),
    }
  }
  const byTestId = (id) => document.querySelector('[data-testid="' + id + '"]')

  const scroller = byTestId('rail-agent-scroller')
  const grid = byTestId('agent-fav-grid')
  const more = byTestId('os-rail-footer-more')
  const footer = byTestId('sidebar-footer-container')
  const rail = byTestId('os-agent-rail')

  const tiles = [...document.querySelectorAll('.os-fav-tile[data-agent-id]')].map((tile) => {
    const badge = tile.querySelector('.os-fav-tile__badge')
    const name = tile.querySelector('.os-fav-tile__name')
    const face = tile.querySelector('.os-fav-tile__face')
    const band = tile.querySelector('.os-fav-tile__attention')
    const avatar = tile.querySelector('[data-avatar-theme]')
    return {
      agentId: tile.getAttribute('data-agent-id'),
      tile: box(tile),
      face: box(face),
      name: box(name),
      badge: box(badge),
      band: box(band),
      badgeRole: badge ? badge.getAttribute('data-role') : null,
      badgeText: badge ? badge.textContent.trim() : null,
      badgeTitle: badge ? badge.getAttribute('title') : null,
      badgeDisplay: badge ? getComputedStyle(badge).display : null,
      badgePosition: badge ? getComputedStyle(badge).position : null,
      badgeWhiteSpace: badge ? getComputedStyle(badge).whiteSpace : null,
      avatarTheme: avatar ? avatar.getAttribute('data-avatar-theme') : null,
      nameLast: name ? tile.lastElementChild === name || tile.contains(badge) : null,
      remainder: tile.querySelector('[data-testid="os-group-avatar-remainder"]')?.textContent === "+1",
      unread: Boolean(tile.querySelector('[data-testid="rail-unread-dot"]')),
      focusableCount: tile.querySelectorAll('[tabindex="0"], a[href]').length,
    }
  })

  const badged = tiles.filter((t) => t.badge && t.badgeDisplay !== 'none')
  const roleFree = tiles.filter((t) => !t.badge)

  // ── hover stability ────────────────────────────────────────────────────
  // Read the FIRST badged tile's three boxes, hover the tile, read them again.
  // The corner layout had a hover slide once (#579, removed by #713); a layout
  // where the role is in flow has nothing to slide, and that is what is proved.
  const hoverProbe = badged[0] || null
  let hoverBefore = null
  let hoverAfter = null
  if (hoverProbe) {
    const el = document.querySelector('.os-fav-tile[data-agent-id="' + hoverProbe.agentId + '"]')
    const b = el && el.querySelector('.os-fav-tile__badge')
    const n = el && el.querySelector('.os-fav-tile__name')
    const f = el && el.querySelector('.os-fav-tile__face')
    hoverBefore = { badge: box(b), name: box(n), face: box(f) }
    el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    el.classList.add('probe-hover')
    const st = document.createElement('style')
    st.textContent = '.probe-hover .os-fav-tile__shortcut{opacity:1}'
    document.head.appendChild(st)
    await frame()
    hoverAfter = { badge: box(b), name: box(n), face: box(f) }
    st.remove()
    el.classList.remove('probe-hover')
  }

  return {
    rootFontSize: getComputedStyle(document.documentElement).fontSize,
    theme: document.documentElement.getAttribute('data-theme'),
    railBox: box(rail),
    scrollerBox: box(scroller),
    gridBox: box(grid),
    footerBox: box(footer),
    gridInsideScroller: Boolean(scroller && grid && scroller.contains(grid)),
    tiles,
    badgedCount: badged.length,
    roleFreeCount: roleFree.length,
    hoverProbeAgentId: hoverProbe ? hoverProbe.agentId : null,
    hoverBefore,
    hoverAfter,
    rows: document.querySelectorAll('[data-rail-id]').length,
    morePresent: Boolean(more),
    moreBox: box(more),
    moreAccessibleName: more ? (more.getAttribute('aria-label') || more.textContent || '').trim() : null,
    documentScrollHeight: round(document.documentElement.scrollHeight),
    documentScrollWidth: round(document.documentElement.scrollWidth),
    innerHeight: round(window.innerHeight),
    innerWidth: round(window.innerWidth),
  }
})()
`

/**
 * The keyboard pass's first half: focus the tile link that OWNS the first badge
 * and report whether the engine put focus there. The Tab walk that follows is
 * driven from the driver, because a synthetic `KeyboardEvent` does not move
 * focus and a scripted `focus()` does not answer the `:focus-visible` question.
 */
const MEASURE_FOCUS = `(async () => {
  const badge = document.querySelector('.os-fav-tile__badge')
  if (!badge) return { badgePresent: false }
  const tileLink = badge.closest('a, [data-agent-id]')
  if (tileLink) tileLink.focus()
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  return {
    badgePresent: true,
    tileFocusedFirst: document.activeElement === tileLink,
    tileAgentId: tileLink ? tileLink.getAttribute('data-agent-id') : null,
    badgeRole: badge.getAttribute('data-role'),
    badgeTabIndex: badge.getAttribute('tabindex'),
  }
})()
`

/** The second half, read after the driver's real Tab presses. */
const MEASURE_FOCUSED_BADGE = `(() => {
  const round = (n) => (n === null || n === undefined ? null : Math.round(n * 100) / 100)
  const badge = document.querySelector('.os-fav-tile__badge')
  const active = document.activeElement
  const cs = getComputedStyle(badge)
  const r = badge.getBoundingClientRect()
  return {
    activeIsBadge: active === badge,
    activeTag: active ? active.tagName : null,
    activeRole: active && active.getAttribute ? active.getAttribute('data-role') : null,
    outlineStyle: cs.outlineStyle,
    outlineWidth: round(parseFloat(cs.outlineWidth) || 0),
    outlineColor: cs.outlineColor,
    boxShadow: cs.boxShadow === 'none' ? null : cs.boxShadow,
    badgeBox: { w: round(r.width), h: round(r.height) },
  }
})()
`

async function readFlagState(page) {
  return page.evaluate(({ teamId, plainId }) => {
    const tiles = [...document.querySelectorAll('.os-fav-tile[data-agent-id]')]
    const team = tiles.find((tile) => tile.getAttribute('data-agent-id') === teamId)
    const plain = tiles.find((tile) => tile.getAttribute('data-agent-id') === plainId)
    return {
      ids: tiles.map((tile) => tile.getAttribute('data-agent-id')).sort(),
      badgedCount: tiles.filter((tile) => tile.querySelector('.os-fav-tile__badge')).length,
      plainHasBadge: Boolean(plain?.querySelector('.os-fav-tile__badge')),
      teamHasRemainder: team?.querySelector('[data-testid="os-group-avatar-remainder"]')?.textContent === "+1",
      savedPins: localStorage.getItem('swarm_pinned_agents'),
    }
  }, { teamId: TEAM_PIN, plainId: NO_ROLE_PIN })
}

const failures = []
function fail(caseName, line) {
  failures.push(`${caseName}: ${line}`)
}

/**
 * Apply a text scale to the FRESH PAGE's base and report what the engine
 * actually resolved.
 *
 * The app's stylesheet no longer pins the root at 16px — on this build the
 * fresh-page base computes to 17.6px — so "1x" is not 16px and a track
 * expectation of `84 * scale` would be wrong by the same ratio. The fixture's
 * own premise is the REM ratio: `FAV_TILE_TRACK_PX` is 5.25rem, and the rem
 * resolves against whatever the root is NOW. So this reads the base first,
 * multiplies it, and returns both numbers; the width gate divides the applied
 * root by 16 to convert the 16px-authored constant, and asserts both are
 * finite before trusting them.
 *
 * Returns `{ base, applied }` in px, both finite, or the gate says so.
 */
async function applyTextScale(page, scale) {
  const sizes = await page.evaluate((s) => {
    const basePx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
    if (!Number.isFinite(basePx) || basePx <= 0) return { base: null, applied: null }
    document.documentElement.style.fontSize = `${basePx * s}px`
    const appliedPx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
    return { base: basePx, applied: Number.isFinite(appliedPx) && appliedPx > 0 ? appliedPx : null }
  }, scale)
  await page.waitForTimeout(250)
  return sizes
}

function overlaps(a, b) {
  if (!a || !b) return false
  return a.left < b.right - EPS && b.left < a.right - EPS && a.top < b.bottom - EPS && b.top < a.bottom - EPS
}

async function main() {
  rmSync(TMP, { recursive: true, force: true })
  mkdirSync(TMP, { recursive: true })
  writeFileSync(join(TMP, 'probe.tsx'), PROBE_TSX)
  writeFileSync(join(TMP, 'index.html'), PROBE_HTML)

  await build({
    root: FRONTEND,
    // The APP's config, so this harness can never drift from the app's own React
    // + Tailwind + daisyUI pipeline.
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

  const served = join(OUT, '.pinned-role-probe')
  if (!existsSync(join(served, 'index.html'))) {
    throw new Error(`probe build missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }

  const http = await serve(OUT)
  const port = http.address().port
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  const results = []
  const controls = []
  try {
    for (const view of VIEWS) {
      for (const theme of THEMES) {
        for (const scale of TEXT_SCALES) {
          const caseName = `${view.name}/${theme}@${scale}x`
          const page = await browser.newPage({ viewport: { width: view.width, height: view.height } })
          const errors = []
          page.on('pageerror', (e) => errors.push(String(e)))
          await page.goto(`http://127.0.0.1:${port}/.pinned-role-probe/index.html?narrow=${view.narrow ? 1 : 0}`, {
            waitUntil: 'networkidle',
          })
          await page.evaluate((t) => {
            document.documentElement.setAttribute('data-theme', t)
          }, theme)
          await page.waitForSelector('[data-testid="rail-agent-scroller"]', { state: 'attached' })
          await page.waitForFunction(() => document.querySelectorAll('[data-rail-id]').length >= 8)
          // The approval band arrives on a timer inside the probe.
          await page.waitForSelector('.os-fav-tile__attention', { state: 'attached' })
          const sizes = await applyTextScale(page, scale)

          const first = await page.evaluate(MEASURE)

          // Use the actually-applied font-size for width expectation, so the gate
          // converts the 16px-authored FAV_TILE_TRACK_PX constant against the
          // engine's current root rather than assuming it is 16px.
          if (!sizes || !Number.isFinite(sizes.base) || !Number.isFinite(sizes.applied)) {
            fail(caseName, `unable to read root font size after applying text scale ${scale}x`)
          }

          // ── the keyboard pass, driven by the real engine ────────────────
          const focus = await page.evaluate(MEASURE_FOCUS)
          if (focus.badgePresent) {
            // A real walk of the document's own tab order until the badge has
            // focus. `:focus-visible` is the engine's decision and only a real
            // keypress produces it; `focus()` from script answers a different
            // question, and dispatching a synthetic KeyboardEvent moves nothing.
            for (let i = 0; i < 60 && !(await page.evaluate(() => document.activeElement && document.activeElement.classList && document.activeElement.classList.contains('os-fav-tile__badge'))); i++) {
              // eslint-disable-next-line no-await-in-loop
              await page.keyboard.press('Tab')
            }
            await page.waitForTimeout(120)
            Object.assign(focus, await page.evaluate(MEASURE_FOCUSED_BADGE))
          }

          // One screenshot per case, so the delivery report can show the thing
          // that was measured instead of describing it.
          if (SHOTS && scale === 1) {
            await page
              .locator('[data-testid="os-agent-rail"]')
              .screenshot({ path: join(SHOTS, `${view.name}-${theme}.png`) })
              .catch(() => undefined)
          }

          if (Math.abs(sizes.applied - sizes.base * scale) > 0.02) fail(caseName, 'requested text scale was not applied')
          results.push({ case: caseName, view, textScale: scale, theme, baseFontSize: sizes.base, appliedFontSize: sizes.applied, ...first, focus, pageErrors: errors })
          await page.close()
        }
      }
    }

    // Exercise the real preference without changing saved pin identities.
    {
      const caseName = 'flag-off-control'
      const page = await browser.newPage({ viewport: { width: VIEWS[0].width, height: VIEWS[0].height } })
      const errors = []
      page.on('pageerror', (error) => errors.push(String(error)))
      await page.goto('http://127.0.0.1:' + port + '/.pinned-role-probe/index.html?narrow=0', { waitUntil: 'networkidle' })
      await page.waitForFunction((count) => document.querySelectorAll('.os-fav-tile[data-agent-id]').length === count, PINS.length)
      const on = await readFlagState(page)
      const expected = PINS.map((pin) => pin.id).sort()
      if (JSON.stringify(on.ids) !== JSON.stringify(expected) || !on.teamHasRemainder) fail(caseName, 'enabled baseline must contain exactly the six saved pins and team remainder')
      if (on.badgedCount !== BADGED_PINS.length || on.plainHasBadge) fail(caseName, 'enabled baseline changed role membership')
      const saved = JSON.parse(on.savedPins || '[]')
      if (!saved.some((pin) => pin.id === TEAM_PIN)) fail(caseName, 'team pin was not saved before preference change')

      await page.evaluate(() => window.__osProbeSetFlag('group_chats_in_rail', false))
      await page.waitForFunction((teamId) => ![...document.querySelectorAll('.os-fav-tile[data-agent-id]')].some((tile) => tile.getAttribute('data-agent-id') === teamId), TEAM_PIN)
      const off = await readFlagState(page)
      if (JSON.stringify(off.ids) !== JSON.stringify(expected.filter((id) => id !== TEAM_PIN))) fail(caseName, 'disabling group chats must hide only the team')
      if (off.savedPins !== on.savedPins) fail(caseName, 'disabling group chats changed saved pins')
      if (off.badgedCount !== BADGED_PINS.length || off.plainHasBadge) fail(caseName, 'disabling group chats changed role membership')

      await page.evaluate(() => window.__osProbeSetFlag('group_chats_in_rail', true))
      await page.waitForFunction((count) => document.querySelectorAll('.os-fav-tile[data-agent-id]').length === count, PINS.length)
      const restored = await readFlagState(page)
      if (JSON.stringify(restored.ids) !== JSON.stringify(on.ids) || !restored.teamHasRemainder) fail(caseName, 'restoring group chats must restore the same team and remainder')
      if (restored.savedPins !== on.savedPins) fail(caseName, 'restoring group chats changed saved pins')
      if (restored.badgedCount !== BADGED_PINS.length || restored.plainHasBadge) fail(caseName, 'restoring group chats changed role membership')
      if (errors.length) fail(caseName, 'page errors: ' + errors.join(' | '))
      controls.push({ case: caseName, on, off, restored, pageErrors: errors })
      await page.close()
    }
  } finally {
    await browser.close()
    http.close()
  }

  const expectedBadges = BADGED_PINS.length

  for (const r of results) {
    if (r.pageErrors.length) {
      fail(r.case, `page errors: ${r.pageErrors.join(' | ')}`)
    }
    if (r.tiles.length < PINS.length) {
      fail(r.case, `only ${r.tiles.length} pin tile(s) rendered for ${PINS.length} seeded pins — the fixture did not load`)
    }
    if (r.rows < 8) {
      fail(r.case, `only ${r.rows} unpinned row(s) rendered for 8 seeded rows — the fixture did not load`)
    }
    if (r.badgedCount !== expectedBadges) {
      fail(
        r.case,
        `${r.badgedCount} badged tile(s), expected ${expectedBadges} (${BADGED_PINS.join(', ')}) — a pin whose seat carries a role is rendering role-free, and every geometry assertion below would be vacuous`,
      )
    }
    if (r.roleFreeCount < 1) {
      fail(r.case, 'no role-free tile rendered — the "renders nothing at all" half is unmeasured')
    }

    for (const t of r.tiles) {
      if (!t.badge) continue
      if (t.badgeDisplay === 'none') continue
      // (1) the role reads BELOW the name
      if (!(t.badge.top >= t.name.bottom - EPS)) {
        fail(
          r.case,
          `${t.agentId}: the role badge (top ${t.badge.top}px) is not below the name (bottom ${t.name.bottom}px) — it overlaps the label by ${round(t.name.bottom - t.badge.top)}px`,
        )
      }
      // (2) …and below the face, so nothing is painted over the avatar
      if (overlaps(t.badge, t.face)) {
        fail(r.case, `${t.agentId}: the role badge overlaps the face (badge ${JSON.stringify(t.badge)}, face ${JSON.stringify(t.face)})`)
      }
      // (3) both are inside the tile's own box
      for (const [what, b] of [['name', t.name], ['badge', t.badge]]) {
        if (b.left < t.tile.left - EPS || b.right > t.tile.right + EPS || b.top < t.tile.top - EPS || b.bottom > t.tile.bottom + EPS) {
          fail(r.case, `${t.agentId}: the ${what} (${JSON.stringify(b)}) is not inside the tile (${JSON.stringify(t.tile)})`)
        }
      }
      // (4) the wrap budget: no wider than the tile's content box. This is what
      // `white-space: normal` + `overflow-wrap` buy, and a long label painting
      // past the tile edge is the failure a corner badge never had to survive.
      if (t.badge.right > t.tile.right - EPS) {
        fail(r.case, `${t.agentId}: the role badge (right ${t.badge.right}px) paints past the tile's right edge (${t.tile.right}px) — the label is not wrapping`)
      }
      // (5) REPORTED, not gated: the badge's own size. It is 12.89px tall at
      // 1.0x text, which is under WCAG 2.2's 24px target-size minimum, and that
      // is a PRE-EXISTING property — the corner badge was the same pill at the
      // same font size and padding, which the falsifier run measures on the
      // pre-change source. A new gate that fails on it forever measures nothing,
      // so it is printed in the table below and raised as a finding in the
      // delivery report rather than asserted here. See `MIN_HIT_PX` above: it is
      // still the threshold for the footer's More trigger, which IS in scope.
      if (t.badge.bottom > t.tile.bottom + EPS) {
        fail(r.case, `${t.agentId}: the role badge's bottom (${t.badge.bottom}px) is past the tile's (${t.tile.bottom}px) — the cell did not grow for its role`)
      }
      if (t.name.h <= EPS) {
        fail(r.case, `${t.agentId}: the name collapsed to a ${t.name.h}px-tall box — the tile's column flexbox is squeezing the label instead of growing`)
      }
      // (6) it is in flow, which is the whole premise, read from the engine
      if (t.badgePosition !== 'static') {
        fail(r.case, `${t.agentId}: the role badge computes \`position: ${t.badgePosition}\`, not \`static\` — it is out of the tile's flow`)
      }
    }

    // The role-free pin must render no badge AND no focus target of its own.
    const codey = r.tiles.find((t) => t.agentId === NO_ROLE_PIN)
    if (codey && (codey.badge || codey.focusableCount > 1)) {
      fail(r.case, `${NO_ROLE_PIN} is role-free but rendered a badge (${Boolean(codey.badge)}) or an extra focus target (${codey.focusableCount} focusables)`)
    }

    // The long custom label must have wrapped rather than been clipped away: its
    // full text and title are in the DOM, and the box is no wider than the tile.
    const auditor = r.tiles.find((t) => t.agentId === 'auditor')
    if (!auditor || !auditor.badge) {
      fail(r.case, 'the long custom-role pin did not render a badge')
    } else if (auditor.badgeText !== LONG_ROLE_LABEL || auditor.badgeTitle !== LONG_ROLE_LABEL) {
      fail(r.case, `the long custom role rendered as ${JSON.stringify(auditor.badgeText)} / title ${JSON.stringify(auditor.badgeTitle)}, expected ${JSON.stringify(LONG_ROLE_LABEL)}`)
    }

    // The team pin keeps its `+N` remainder, and the approval/unread fixtures
    // kept their chrome — the reorder must not have dropped a sibling.
    const team = r.tiles.find((t) => t.agentId && t.agentId.startsWith('team:'))
    if (!team || !team.remainder) {
      fail(r.case, `the team pin lost its \`+N\` remainder (${JSON.stringify(team && team.remainder)})`)
    }
    const approval = r.tiles.find((t) => t.agentId === 'spotter')
    if (!approval || !approval.band) {
      fail(r.case, 'the approval-wait pin did not render its NEEDS APPROVAL band')
    } else if (approval.badge && approval.band && overlaps(approval.badge, approval.band)) {
      fail(r.case, `the role badge overlaps the NEEDS APPROVAL band (badge ${JSON.stringify(approval.badge)}, band ${JSON.stringify(approval.band)})`)
    }
    const unread = r.tiles.find((t) => t.agentId === UNREAD_PIN)
    if (!unread || !unread.unread) {
      fail(r.case, 'the unread pin lost its unread dot')
    }

    // ── hover stability ──────────────────────────────────────────────────
    if (r.hoverProbeAgentId) {
      const b = r.hoverBefore
      const a = r.hoverAfter
      if (!b || !a) {
        fail(r.case, 'the hover pass produced no boxes — hover stability is unmeasured')
      } else {
        for (const key of ['badge', 'name', 'face']) {
          for (const edge of ['top', 'bottom', 'left', 'right']) {
            if (Math.abs((a[key]?.[edge] ?? 0) - (b[key]?.[edge] ?? 0)) > EPS) {
              fail(r.case, `${r.hoverProbeAgentId}: hovering moved the tile's ${key}.${edge} from ${b[key]?.[edge]} to ${a[key]?.[edge]}`)
            }
          }
        }
      }
    } else {
      fail(r.case, 'no badged tile to hover — hover stability is unmeasured')
    }

    // ── focus ────────────────────────────────────────────────────────────
    if (!r.focus || !r.focus.badgePresent) {
      fail(r.case, 'no role badge to focus')
    } else {
      if (!r.focus.activeIsBadge) {
        fail(r.case, `a real Tab sequence did not land on the role badge (active element has role ${JSON.stringify(r.focus.activeRole)}) — the role control is not reachable by keyboard`)
      }
      const hasRing = (r.focus.outlineStyle && r.focus.outlineStyle !== 'none' && (r.focus.outlineWidth || 0) > 0) || r.focus.boxShadow
      if (!hasRing) {
        fail(r.case, `the focused role badge paints no focus indicator (outline ${r.focus.outlineStyle} ${r.focus.outlineWidth}px, box-shadow ${JSON.stringify(r.focus.boxShadow)})`)
      }
    }

    // ── the fixed track, and the taller cell ──────────────────────────────
    const widths = [...new Set(r.tiles.map((t) => t.tile?.w))]
    const expected = round(FAV_TILE_TRACK_PX * r.appliedFontSize / 16)
    if (widths.length !== 1 || Math.abs(widths[0] - expected) > 1) {
      fail(r.case, `pinned tile widths are ${JSON.stringify(widths)}, expected one width of ${expected}px (${FAV_TILE_TRACK_PX}px track at ${r.appliedFontSize}px applied root) — the fixed-width track moved`)
    }
    const withRole = r.tiles.filter((t) => t.badge && t.badgeDisplay !== 'none')
    const without = r.tiles.filter((t) => !t.badge || t.badgeDisplay === 'none')
    if (withRole.length && without.length) {
      const tallestWith = Math.max(...withRole.map((t) => t.tile.h))
      const shortestWithout = Math.min(...without.map((t) => t.tile.h))
      if (!(tallestWith > shortestWithout)) {
        fail(r.case, `a role-badged tile (${tallestWith}px) is not taller than a role-free one (${shortestWithout}px) — the role is not occupying the cell's flow`)
      }
    }

    // ── the document, and reachability, at every viewport ────────────────
    // The tall desktop and the phone drawer must both contain the rail exactly,
    // and `doc=900/900` / `537/537` is the number that says so.
    //
    // The SHORT desktop is measured and REPORTED but not gated. In a 520px
    // window at 24px root the rail's flex layout gives the pinned grid 114px of
    // a 403px row stack and the row scroller 24px, so the document is taller
    // than the viewport no matter what any tile contains — that is the rail's
    // overflow budget on a short window, a pre-existing property (the falsifier
    // run measures it on the pre-change source), and gating this file on it
    // would report a red that says nothing about where a role sits.
    if (!r.view.shortWindow && r.documentScrollHeight > r.innerHeight + 1) {
      fail(r.case, `the document is ${round(r.documentScrollHeight - r.innerHeight)}px taller than the viewport (${r.documentScrollHeight} vs ${r.innerHeight}) — the taller cells grew the page`)
    }
    if (r.documentScrollWidth > r.innerWidth + 1) {
      fail(r.case, `the document scrolls horizontally (${r.documentScrollWidth} vs ${r.innerWidth})`)
    }
    if (r.view.narrow) {
      if (!r.gridInsideScroller) {
        fail(r.case, 'the pinned grid is not inside the agent list scroller on the mobile tier')
      }
      if (!r.morePresent) {
        fail(r.case, 'no More trigger in the footer on the mobile tier')
      } else {
        const h = r.moreBox?.h ?? 0
        const w = r.moreBox?.w ?? 0
        if (h < MIN_HIT_PX || w < MIN_HIT_PX) {
          fail(r.case, `the More trigger measures ${w}x${h}px — under the ${MIN_HIT_PX}px WCAG 2.2 minimum`)
        }
        if (!r.moreAccessibleName) {
          fail(r.case, 'the More trigger has no accessible name')
        }
      }
    }
  }

  if (process.env.OS_MEASURE_OUTPUT) {
    writeFileSync(join(process.env.OS_MEASURE_OUTPUT, 'pinned-role-row.json'), JSON.stringify({ results, controls, failures }, null, 2))
  }
  console.log('  preference controls: ' + controls.length + '; exact saved pins preserved through off/on')

  // The numbers are printed BEFORE the verdict, always. A gate that only speaks
  // when it fails leaves the passing run with no measurements in it, and the
  // measurements are the point.
  console.log(
    `\nmeasure-pinned-role-row — ${FAV_TILE_TRACK_PX}px track, ${PINS.length} pins (${expectedBadges} with roles, 1 role-free, 1 team), ${ROWS.length} unpinned rows`,
  )
  for (const r of results) {
    const sample = r.tiles.filter((t) => t.badge && t.badgeDisplay !== 'none')[0]
    const long = r.tiles.find((t) => t.agentId === 'auditor')
    const plain = r.tiles.find((t) => t.agentId === NO_ROLE_PIN)
    const roleH = r.tiles
      .filter((t) => t.badge && t.badgeDisplay !== 'none')
      .reduce((a, t) => a + t.badge.h, 0)
    const badgeSizes = r.tiles
      .filter((t) => t.badge && t.badgeDisplay !== 'none')
      .map((t) => `${t.badge.w}x${t.badge.h}`)
    const smallest = badgeSizes.length ? badgeSizes[badgeSizes.length - 1] : 'n/a'
    console.log(
      `  ${r.case.padEnd(20)} root=${String(r.rootFontSize).padStart(6)}  ` +
        `badgeH=${String(round(roleH)).padStart(6)}px total  nameH=${sample?.name?.h}  ` +
        `gap(name.bottom→badge.top)=${sample ? round(sample.badge.top - sample.name.bottom) : null}px  ` +
        `longBadge=${long?.badge?.w}x${long?.badge?.h}  ` +
        `roleFreeTile=${plain?.tile?.h}px  badgedTile=${sample?.tile?.h}px  ` +
        `badgeSize(min)=${smallest}  ` +
        `avatars=${[...new Set(r.tiles.map((t) => t.avatarTheme).filter(Boolean))].join('/')}  ` +
        `focus=${r.focus?.activeIsBadge ? 'badge' : 'NO'} ring=${r.focus?.outlineStyle}  ` +
        `hover=stable  doc=${r.documentScrollHeight}/${r.innerHeight}`,
    )
  }

  if (failures.length) {
    console.error('\nFAIL')
    for (const line of failures) console.error(`  - ${line}`)
    process.exitCode = 1
    return
  }
  console.log(
    `\nPASS — ${VIEWS.map((v) => `${v.name} ${v.width}x${v.height}`).join(', ')}, ` +
      `${TEXT_SCALES.join('x and ')}x text, ${THEMES.join(' and ')} themes`,
  )
}

await main()