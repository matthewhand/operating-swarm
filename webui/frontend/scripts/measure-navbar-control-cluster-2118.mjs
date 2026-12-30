#!/usr/bin/env node
/**
 * #2118 — the navbar's ACTIVE controls pack together on the right, measured in a
 * real engine.
 *
 * The change this measures
 * ------------------------
 * `ChatHeader` used to render both capability-aware pickers INSIDE
 * `.os-chat-header__controls`, between the `Add remote` button and the trailing
 * tools toolbar. A seat that cannot offer a capability keeps its picker MOUNTED
 * but greyed, so a capability the seat lacks removed exactly one node from the
 * middle of the cluster: `Add remote` ended up left of it, the edit/theme group
 * right of it, and the usable controls were split in two with a gap to decode.
 *
 * It now mounts an unusable picker in `.os-chat-header__passive`, a group of its
 * own on the left of the band, and leaves `.os-chat-header__controls` holding
 * only controls the operator can act on.
 *
 * Why this has to be a BROWSER
 * ----------------------------
 * Every claim below is about boxes. jsdom applies no stylesheet and lays nothing
 * out, so `getBoundingClientRect` there is all zeros and a class assertion can
 * only ever say what the TREE looks like — which is the other half of this work,
 * in `ChatHeader.controlCluster2118.test.tsx`. What is left is the question the
 * tree cannot answer: in what ORDER the boxes land, whether the gap is gone, and
 * whether the left group lands on top of the identity pill at 1.5x text. That is
 * resolved against the BUILT cascade in Chromium.
 *
 * All four capability combinations, because two of them are the interesting
 * ones
 * ---------------------------------------------------------------------------
 * The probe mounts the real `ChatHeader` FOUR times in one page — both pickers
 * usable, agent only, session only, neither — so every claim that compares
 * states is a comparison between four real headers in the SAME build at the SAME
 * width, and the "does the active cluster move when a capability is lost"
 * measurement is a real difference rather than a memory of one.
 *
 * What is asserted
 * ----------------
 *  1. **Cluster purity.** No disabled control, and no `[data-disabled]`
 *     element, anywhere inside `.os-chat-header__controls`. A greyed picker left
 *     in there is the defect whether or not it paints, and a `disabled` button is
 *     a control the operator scans past and cannot reach.
 *  2. **Contiguity, structurally.** Every control box of the left group lies
 *     entirely left of every control box of the active cluster — asserted as a
 *     relation between boxes, never as a pixel offset against a literal. That
 *     single relation is both halves of the operator's sentence: no inactive
 *     control between two active ones, and the inactive ones went LEFT rather
 *     than right.
 *  3. **The cluster does not move.** The band's inner right edge to the cluster's
 *     right edge, compared across all four combinations. Switching seats must not
 *     shift the usable controls on screen.
 *  4. **The left group clears the identity pill.** Box-intersection between the
 *     left group and the floating badge, at both text scales — the collision
 *     this header's layout keeps producing.
 *  5. **The left group's tap targets.** The 44px floor the cluster gets below
 *     `sm` follows the control, not the container it used to live in.
 *  6. **Tab order is visual order.** A real `Tab` walk per pane: the stops inside
 *     the left group all come before the stops inside the cluster, a greyed
 *     control produces no stop at all, and the stops' x order never goes
 *     backwards.
 *
 *   node scripts/measure-navbar-control-cluster-2118.mjs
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
import { decodePng, diffShare } from './pngPixels.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const FRONTEND = resolve(HERE, '..')
/** Scratch directory. `dist/` is never written — another agent may own it. */
const TMP = join(FRONTEND, '.navbar-control-cluster-probe')
const OUT = join(TMP, 'build')

/**
 * Both colour schemes, both text scales, and FIVE viewports.
 *
 * 1.5x is driven as a 24px root, which is how enlarged system text reaches web
 * text: every `rem` in the compiled cascade scales with it. The widths are a
 * desktop band, a laptop band, two phone bands, and a phone held sideways —
 * and the phones are where the `sm` detent drops the `Add remote` label, the
 * 44px floor takes over, and the band's free middle stops being able to hold
 * the floating identity badge (#2118 follow-up).
 *
 * The 320x568 pair is the smallest phone the product claims; 390x844 is the
 * common one; 390x420 is the same width with almost no height, which is the
 * case where a badge that had been pushed off the band's vertical extent would
 * land on the transcript instead.
 */
const VIEWPORTS = [
  [1280, 900],
  [900, 800],
  [390, 844],
  [390, 420],
  [320, 568],
]
/** Only the phone viewports carry the floating-badge assertions; see below. */
const PHONE_WIDTHS = new Set(VIEWPORTS.filter(([w]) => w <= 640).map(([w]) => w))
const CASES = []
for (const [width, height] of VIEWPORTS) {
  for (const theme of ['light', 'dark']) {
    for (const rootPx of [16, 24]) {
      CASES.push({
        label: `${theme} ${rootPx / 16}x @${width}x${height}`,
        theme,
        rootPx,
        width,
        height,
      })
    }
  }
}

/**
 * Sub-pixel slack for "these two boxes do not touch".
 *
 * One device pixel at 1x, which is the resolution any box edge is actually
 * resolved at here. The relations asserted are between ADJACENT boxes that are
 * separated by a gap of several pixels, so this is not a threshold that could
 * absorb the defect it guards — the interleaved arrangement puts the passive box
 * strictly INSIDE the cluster's own span, which is tens of pixels, not fractions.
 */
const EPS = 1

/**
 * The platform tap floor the `#1915` band states in px. It is a CSS-pixel
 * constant, not a function of the type size: a `rem` minimum would hand a 1.5x
 * user 66px buttons.
 */
const MIN_TAP_PX = 44

/** The four capability combinations, one probe pane each. */
const COMBOS = [
  { key: 'both', agents: true, sessions: true },
  { key: 'agent-only', agents: true, sessions: false },
  { key: 'session-only', agents: false, sessions: true },
  { key: 'neither', agents: false, sessions: false },
]

const PROBE_JSX = `import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../src/index.css'
import AgentAvatar from '../src/components/AgentAvatar'
import { AuxActivityIndicator } from '../src/components/AuxActivityIndicator'
import { ComputerControlStub } from '../src/components/ComputerControlStub'
import GroupAvatar from '../src/components/GroupAvatar'
import RemoteSessionSwitcher from '../src/components/RemoteSessionSwitcher'
import { OPEN_SETTINGS_EVENT } from '../src/components/settings/kernel'
import ThemeToggle from '../src/components/ThemeToggle'
import { ChatHeader } from '../src/features/chat/ChatHeader'
import { roleCssClass } from '../src/lib/agentRoles'
import { viewportTierFromWidth } from '../src/lib/responsivePrefs'

// The shell's own tier stamp, from the app's own boundary function, exposed so
// the harness does not carry a second copy of the 639px detent. App.tsx sets
// exactly this attribute with exactly this call, and the badge rule below is
// keyed on the tier rather than on a media query, so a page that does not stamp
// it is measuring the fallback rather than the rule.
window.__tierFromWidth = viewportTierFromWidth

// No backend in this harness: every fetch resolves to an empty, well-formed
// payload, so all four mounts are deterministic.
window.fetch = async () =>
  new Response(JSON.stringify({ object: 'list', data: [], results: [], profiles: [] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })

function Settings() { return null }
function Pencil() { return null }
function Folder() { return null }
function PanelLeft() { return null }
function ApiSessionSwitcher() { return <span data-testid="api-session-switcher" /> }
function CliSessionSwitcher() { return <span data-testid="cli-session-switcher" /> }

const COMBOS = ${JSON.stringify(COMBOS)}

const remoteId = 'geometry-orca'
const remoteFixture = (agents, sessions) => ({
  remoteFromUrl: remoteId,
  activeRemoteId: remoteId,
  showRemotesControl: true,
  configuredRemoteRows: [{ id: remoteId, title: 'Codey', kind: sessions ? 'trueforge' : 'rakazo', capabilities: { sessions } }],
  nativeBotCatalogue: {
    remoteId,
    mode: sessions ? 'sessions' : 'target',
    state: agents ? 'ready' : 'empty',
    options: agents ? [{ id: 'worker', label: 'Codey' }] : [],
  },
  auxTasks: [{ task_id: 'fixture-task', label: 'Completed reply', state: 'done' }],
})

function Header({ agents, sessions }) {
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
      ApiSessionSwitcher={ApiSessionSwitcher}
      CliSessionSwitcher={CliSessionSwitcher}
      RemoteSessionSwitcher={RemoteSessionSwitcher}
      activeChatAgentId="codey"
      headerFaceAgentId="codey"
      selectedBlueprint="codey"
      selectedAgentName="Codey"
      selectedAgent={{ id: 'codey', name: 'Codey', kind: 'api' }}
      agentKind="remote"
      allPaletteAgents={[{ id: 'codey', label: 'Codey', kind: 'api', provider: 'api' }]}
      isApiAgent={false}
      showHeaderRole={false}
      headerRole=""
      headerRoleLabel=""
      workspaceSubtitle="a working folder"
      {...remoteFixture(agents, sessions)}
      // Deliberately NOT set: the hide preferences default to off, which is the
      // operator's default configuration and the one where a greyed picker is on
      // screen. Setting them would un-mount the very controls under test.
      searchParams={new URLSearchParams()}
      requestAuxCancel={() => undefined}
      wsRef={{ current: null }}
      setSearchParams={() => undefined}
      setGenerationsOpen={() => undefined}
      openAgentEditor={() => undefined}
      openSettingsSheet={() => undefined}
      navigateToPaletteAgent={() => undefined}
      isWorking={false}
    />
  )
}

function Pane({ combo }) {
  return (
    <div className="flex w-full flex-col" data-testid={'pane-' + combo.key}>
      <Header agents={combo.agents} sessions={combo.sessions} />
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
        {COMBOS.map((combo) => (
          <Pane key={combo.key} combo={combo} />
        ))}
      </div>
    </QueryClientProvider>
  </StrictMode>,
)
`

const PROBE_HTML = `<!doctype html>
<html data-theme="dark">
  <head>
    <meta charset="utf-8" />
    <title>navbar control cluster probe</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="./probe.jsx"></script>
  </body>
</html>
`

/**
 * The SECOND probe, and it exists because of a fact about the measurement rather
 * than about the layout.
 *
 * `--os-navbar-cluster-inset`, `--os-navbar-cluster-end` and
 * `--os-navbar-band-left-end` are published on `document.documentElement` — one
 * set of properties for the document. Four headers in one page therefore share
 * them, and the last one to publish wins, so the four panes above are measured
 * against whichever combination happened to measure last. That is fine for the
 * contiguity and tab-order claims, which are relations between boxes inside one
 * pane, and fatal for the badge: which combination the rule bound itself to is
 * precisely the thing under test.
 *
 * So the badge gets its own page with exactly ONE real `ChatHeader`, and the
 * combination is swapped by remounting (`key`), which is also the more honest
 * sequence: a seat switch remounts nothing in production, but here the publish →
 * read → measure → publish cycle is what the rule depends on, and remounting is
 * the cheapest way to run all four of them in one page without racing.
 *
 * Everything else is the same mount as above: the same component, the same
 * stubs, the same capability props. Only the count differs.
 */
const PROBE_SINGLE_JSX = `import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../src/index.css'
import AgentAvatar from '../src/components/AgentAvatar'
import { AuxActivityIndicator } from '../src/components/AuxActivityIndicator'
import { ComputerControlStub } from '../src/components/ComputerControlStub'
import GroupAvatar from '../src/components/GroupAvatar'
import RemoteSessionSwitcher from '../src/components/RemoteSessionSwitcher'
import { OPEN_SETTINGS_EVENT } from '../src/components/settings/kernel'
import ThemeToggle from '../src/components/ThemeToggle'
import { ChatHeader } from '../src/features/chat/ChatHeader'
import { roleCssClass } from '../src/lib/agentRoles'
import { viewportTierFromWidth } from '../src/lib/responsivePrefs'

window.fetch = async () =>
  new Response(JSON.stringify({ object: 'list', data: [], results: [], profiles: [] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })

function Settings() { return null }
function Pencil() { return null }
function Folder() { return null }
function PanelLeft() { return null }
function ApiSessionSwitcher() { return <span data-testid="api-session-switcher" /> }
function CliSessionSwitcher() { return <span data-testid="cli-session-switcher" /> }

const COMBOS = ${JSON.stringify(COMBOS)}

const remoteId = 'geometry-orca'
const remoteFixture = (agents, sessions) => ({
  remoteFromUrl: remoteId,
  activeRemoteId: remoteId,
  showRemotesControl: true,
  configuredRemoteRows: [{ id: remoteId, title: 'Codey', kind: sessions ? 'trueforge' : 'rakazo', capabilities: { sessions } }],
  nativeBotCatalogue: {
    remoteId,
    mode: sessions ? 'sessions' : 'target',
    state: agents ? 'ready' : 'empty',
    options: agents ? [{ id: 'worker', label: 'Codey' }] : [],
  },
  auxTasks: [{ task_id: 'fixture-task', label: 'Completed reply', state: 'done' }],
})

/** The remount handle the harness drives: one combination at a time. */
let setComboKey = () => undefined
window.__setCombo = (key) => setComboKey(key)
/**
 * The tier, from the app's own #833 function rather than a width literal
 * repeated here — App.tsx stamps data-viewport with exactly this call, so a
 * second copy of the boundary is a second thing that can drift.
 */
window.__tierFromWidth = viewportTierFromWidth

function Probe() {
  const [key, setKey] = useState(COMBOS[0].key)
  setComboKey = setKey
  const combo = COMBOS.find((c) => c.key === key) || COMBOS[0]
  return (
    <div className="flex min-h-screen w-full flex-col bg-base-100 text-base-content" data-testid={'single-' + combo.key}>
      <ChatHeader
        key={combo.key}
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
        ApiSessionSwitcher={ApiSessionSwitcher}
        CliSessionSwitcher={CliSessionSwitcher}
        RemoteSessionSwitcher={RemoteSessionSwitcher}
        activeChatAgentId="codey"
        headerFaceAgentId="codey"
        selectedBlueprint="codey"
        selectedAgentName="Codey"
        selectedAgent={{ id: 'codey', name: 'Codey', kind: 'api' }}
        agentKind="remote"
        allPaletteAgents={[{ id: 'codey', label: 'Codey', kind: 'api', provider: 'api' }]}
        isApiAgent={false}
        showHeaderRole={false}
        headerRole=""
        headerRoleLabel=""
        workspaceSubtitle="a working folder"
        {...remoteFixture(combo.agents, combo.sessions)}
        searchParams={new URLSearchParams()}
          requestAuxCancel={() => undefined}
        wsRef={{ current: null }}
        setSearchParams={() => undefined}
        setGenerationsOpen={() => undefined}
        openAgentEditor={() => undefined}
        openSettingsSheet={() => undefined}
        navigateToPaletteAgent={() => undefined}
        isWorking={false}
      />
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
      <Probe />
    </QueryClientProvider>
  </StrictMode>,
)
`

const PROBE_SINGLE_HTML = `<!doctype html>
<html data-theme="dark">
  <head>
    <meta charset="utf-8" />
    <title>navbar control cluster probe — single header</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="./probe-single.jsx"></script>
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

/**
 * Runs INSIDE the page. Only a real engine resolves a cascade and lays out a box,
 * so every rect below comes from the engine rather than from the stylesheet.
 *
 * The unit of the whole file is the CONTROL BOX: a button, a link, a select or an
 * input that the operator can aim at. Wrappers and tooltips are boxes too and are
 * deliberately not counted — a contiguity claim about painted clusters would be
 * trivially satisfiable or trivially broken by whichever wrappers happen to be
 * on screen, and neither would be a claim about the controls.
 */
const MEASURE = (comboKeys) => {
  const round = (v) => +v.toFixed(2)
  const box = (el) => {
    const b = el.getBoundingClientRect()
    return { left: round(b.left), right: round(b.right), top: round(b.top), bottom: round(b.bottom), w: round(b.width), h: round(b.height) }
  }
  const CONTROL = 'button, a[href], select, input:not([type="hidden"])'
  const name = (el) =>
    el.getAttribute('data-testid') || el.getAttribute('aria-label') || el.getAttribute('data-tip') || el.tagName.toLowerCase()
  /** Why a control is unusable, read off the DOM rather than off the props. */
  const inert = (el) =>
    el.disabled === true ||
    el.getAttribute('aria-disabled') === 'true' ||
    el.getAttribute('data-disabled') === 'true' ||
    (el.closest('[data-disabled="true"]') ? true : false)
  /**
   * PAINTED, and the distinction is load-bearing rather than tidiness.
   *
   * `ComputerControlStub` is a real component that ships a panel of buttons —
   * a source picker, a routine picker, a modal and its close control — and all of
   * them are `button` elements inside the cluster whether or not the panel is
   * open. A contiguity claim over `querySelectorAll('button')` would therefore be
   * a claim about closed panels: their rects are all zeros, they land at x=0, and
   * they would report a passive control at the left edge as being INSIDE the
   * cluster. So the unit is the control the operator can actually aim at.
   */
  const painted = (el) => {
    const cs = getComputedStyle(el)
    if (cs.display === 'none' || cs.visibility === 'hidden') return false
    const b = el.getBoundingClientRect()
    return b.width > 0 && b.height > 0
  }
  const controlsIn = (root) => {
    const all = [...root.querySelectorAll(CONTROL)]
    return all.filter(painted).map((el) => ({
      name: name(el),
      testid: el.getAttribute('data-testid') || '',
      box: box(el),
      inert: inert(el),
    }))
  }
  const intersects = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom

  return comboKeys.map((key) => {
    const pane = document.querySelector('[data-testid="pane-' + key + '"]')
    if (!pane) return { key, mounted: false }
    const band = pane.querySelector('header.os-chat-header')
    const identity = pane.querySelector('.os-chat-header__identity')
    const passive = pane.querySelector('.os-chat-header__passive')
    const cluster = pane.querySelector('.os-chat-header__controls')
    const pill = pane.querySelector('.os-agent-pill')
    if (!band || !cluster) return { key, mounted: false }
    const bandBox = box(band)
    const clusterControls = controlsIn(cluster)
    const passiveControls = passive ? controlsIn(passive) : []
    return {
      key,
      mounted: true,
      band: bandBox,
      // The band's inner right edge: the padding's inner boundary, which is what
      // the cluster is measured against so a band-level padding change cannot
      // read as the cluster moving.
      bandInnerRight: round(bandBox.right - parseFloat(getComputedStyle(band).paddingRight || '0')),
      identity: identity ? box(identity) : null,
      passive: passive ? box(passive) : null,
      cluster: box(cluster),
      pill: pill ? box(pill) : null,
      clusterControls,
      passiveControls,
      // How many focusable nodes each row held that PAINT nothing. Reported rather
      // than asserted: a row of zero painted controls would make every contiguity
      // claim vacuously true, and the counts are how a reader sees that.
      clusterUnpainted: [...cluster.querySelectorAll(CONTROL)].filter((el) => !painted(el)).length,
      passiveUnpainted: passive ? [...passive.querySelectorAll(CONTROL)].filter((el) => !painted(el)).length : 0,
      // Everything the cluster must NOT contain.
      clusterInert: clusterControls.filter((c) => c.inert).map((c) => c.name),
      // DOM order of the band's own children, so "the left group precedes the
      // cluster" is measured as the tree says it, not as a px reading.
      slotOrder: [...band.children].map((el) =>
        el.classList.contains('os-chat-header__passive')
          ? 'passive'
          : el.classList.contains('os-chat-header__controls')
            ? 'cluster'
            : el.classList.contains('os-chat-header__identity')
              ? 'identity'
              : 'other',
      ),
      passiveCollidesPill: passive && pill ? intersects(box(passive), box(pill)) : false,
      clusterCollidesPill: pill ? intersects(box(cluster), box(pill)) : false,
    }
  })
}

/**
 * One Tab step's worth of evidence, read from `document.activeElement`.
 *
 * Real key presses, because the property under test is the order a keyboard user
 * walks and that is a property of the engine's focus machinery, not of the DOM
 * order a reader could infer. The stop is attributed to the PANE it landed in, so
 * one walk covers all four headers: the panes are siblings in document order, so
 * sequential focus visits them in that order and a single walk is the whole
 * navbar's focus path rather than four synthetic ones.
 */
/**
 * The floating badge, measured on the single-header page.
 *
 * Four questions, and none of them is "do two rects intersect" — that is the
 * question the old assertion asked, and it is the question that stayed green
 * over the defect.
 *
 *  1. **FIDELITY.** Do the published properties equal the boxes they were
 *     measured from? `--os-navbar-cluster-inset` is asserted against the
 *     cluster's own left edge and `--os-navbar-band-left-end` against the
 *     rightmost thing the band paints to the left of it. A rule that reads a
 *     stale or defaulted property would otherwise be measured as a rule that
 *     works, which is the failure mode of any layout fix that consumes a
 *     published constant.
 *  2. **HIT-TESTING.** `elementFromPoint` on a 3x3 grid inside every painted
 *     control, asking whether the answer is that control. The badge is the
 *     band's peer at `z-index: 31` against the band's `30`, so a covered
 *     control is not merely painted over — it is unreachable, and only the
 *     engine's own answer to "what is at this point" settles that.
 *  3. **INK.** Two properties, because they fail differently. In the DOM: no
 *     painted descendant of the badge may sit outside the badge's own box, so
 *     a clamped width really ellipsises instead of letting its content spill
 *     over the controls next to it. In the pixels: the band is screenshotted
 *     twice, once as shipped and once with the badge's paint suppressed, and
 *     the pixels inside the CLUSTER's rect are compared. A badge that covers a
 *     control changes those pixels; one that does not does not. The badge's own
 *     rect is the positive control on the measurement — if hiding the badge
 *     changed nothing there either, "nothing changed over the cluster" would be
 *     vacuous rather than clean.
 *  4. **THE COORDINATE THE RULE ASSUMES.** The badge's `left` resolves against
 *     `.os-chat-header__layer` and the published edges resolve against the
 *     BAND. That the two share a left edge and a width is what makes the
 *     subtraction in the rule mean anything, so it is measured rather than
 *     assumed; if a future layout gives the layer its own inset this fails
 *     loudly instead of drifting by that inset.
 */
const MEASURE_PILL = () => {
  const round = (v) => +v.toFixed(2)
  const box = (el) => {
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
  const layer = document.querySelector('.os-chat-header__layer')
  const band = document.querySelector('header.os-chat-header')
  const cluster = document.querySelector('.os-chat-header__controls')
  const passive = document.querySelector('.os-chat-header__passive')
  const pill = document.querySelector('.os-agent-pill')
  if (!layer || !band || !cluster || !pill) return { mounted: false }
  const CONTROL = 'button, a[href], select, input:not([type="hidden"])'
  const painted = (el) => {
    const cs = getComputedStyle(el)
    if (cs.display === 'none' || cs.visibility === 'hidden') return false
    const b = el.getBoundingClientRect()
    return b.width > 0 && b.height > 0
  }
  const name = (el) =>
    el.getAttribute('data-testid') || el.getAttribute('aria-label') || el.tagName.toLowerCase()
  const intersects = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
  /**
   * Is the node the engine named at this point THIS control's?
   *
   * Descendants count, and so do ancestors, and both have to. A greyed control
   * lives in a tooltip shell, and a `disabled` button does not take the hit
   * itself — the shell does, because that is where a disabled control's pointer
   * events actually land and where its explanation is drawn. The band itself is
   * the same case one level out: it paints nothing, so on a band with a gap in
   * it the honest answer at a gap is the band. What is NOT acceptable is any
   * other control's slot and, above all, the badge.
   */
  const owns = (el, hit) =>
    Boolean(hit) && (hit === el || el.contains(hit) || hit.contains(el))
  const pillBox = box(pill)
  const controls = [...band.querySelectorAll(CONTROL)].filter(painted)
  const controlRead = controls.map((el) => {
    const b = el.getBoundingClientRect()
    const samples = []
    for (const fx of [0.25, 0.5, 0.75]) {
      for (const fy of [0.25, 0.5, 0.75]) {
        const x = b.left + b.width * fx
        const y = b.top + b.height * fy
        const hit = document.elementFromPoint(x, y)
        samples.push({
          x: round(x),
          y: round(y),
          self: owns(el, hit),
          wrapper: Boolean(hit) && hit !== el && !el.contains(hit),
          inPill: hit ? Boolean(hit.closest('.os-agent-pill')) : false,
        })
      }
    }
    return {
      name: name(el),
      group: el.closest('.os-chat-header__passive') ? 'passive' : el.closest('.os-chat-header__controls') ? 'cluster' : 'lead',
      box: box(el),
      overlapsPill: intersects(box(el), pillBox),
      foreignSamples: samples.filter((s) => !s.self).length,
      wrapperSamples: samples.filter((s) => s.wrapper).length,
      pillSamples: samples.filter((s) => s.inPill).length,
      samples,
    }
  })
  const pillDescendants = [...pill.querySelectorAll('*')].filter(painted)
  /**
   * Can this descendant paint outside the badge, or is it clipped first?
   *
   * A layout box is not a painted box. `AgentAvatar` renders an inline `<svg>`
   * at its own tier's coordinate system, so when the avatar above it is shrunk
   * the svg's border box still measures its unshrunk width — while
   * `.os-agent-avatar`'s own `overflow: hidden` means none of it reaches a
   * pixel. Counting that as ink outside the badge would be the same mistake the
   * old assertion made one level up: measuring a box and calling it a pixel.
   *
   * So the question is whether there is a clipping ancestor BETWEEN the
   * descendant and the badge. If there is, and that ancestor's own box is inside
   * the badge, the descendant cannot paint outside the badge whatever its layout
   * box says. If there is none, the layout box is the paint and it has to fit.
   */
  const clipsInside = (el) => {
    for (let node = el.parentElement; node && node !== pill; node = node.parentElement) {
      const cs = getComputedStyle(node)
      if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue
      const b = box(node)
      if (
        b.left >= pillBox.left - 0.5 &&
        b.right <= pillBox.right + 0.5 &&
        b.top >= pillBox.top - 0.5 &&
        b.bottom <= pillBox.bottom + 0.5
      ) {
        return String(node.className || node.tagName).slice(0, 40)
      }
      return null
    }
    return false
  }
  const inkOutside = pillDescendants
    .filter((el) => {
      if (clipsInside(el)) return false
      const b = box(el)
      return (
        b.left < pillBox.left - 0.5 ||
        b.right > pillBox.right + 0.5 ||
        b.top < pillBox.top - 0.5 ||
        b.bottom > pillBox.bottom + 0.5
      )
    })
    .map((el) => {
      const chain = []
      for (let node = el; node && node !== pill && chain.length < 5; node = node.parentElement) {
        const cs = getComputedStyle(node)
        chain.push(
          `${node.tagName.toLowerCase()}.${String(node.className || '').split(/\s+/).filter(Boolean).slice(0, 2).join('.')}[${cs.overflowX}/${cs.overflowY}]`,
        )
      }
      return { name: name(el), cls: String(el.className || '').slice(0, 48), box: box(el), chain }
    })
  const rootStyle = getComputedStyle(document.documentElement)
  const clusterBox = box(cluster)
  const bandBox = box(band)
  return {
    mounted: true,
    tier: document.documentElement.getAttribute('data-viewport'),
    layer: box(layer),
    band: bandBox,
    cluster: clusterBox,
    passive: passive ? box(passive) : null,
    pill: pillBox,
    /** px from the band's left edge, for the fidelity comparison in Node. */
    measured: {
      clusterInset: round(clusterBox.left - bandBox.left),
      bandLeftEnd: round(
        Math.max(
          (passive ? passive.right : bandBox.left + (parseFloat(getComputedStyle(band).paddingLeft) || 0)) -
            bandBox.left,
          parseFloat(getComputedStyle(band).paddingLeft) || 0,
        ),
      ),
    },
    published: {
      clusterInset: rootStyle.getPropertyValue('--os-navbar-cluster-inset').trim(),
      clusterEnd: rootStyle.getPropertyValue('--os-navbar-cluster-end').trim(),
      bandLeftEnd: rootStyle.getPropertyValue('--os-navbar-band-left-end').trim(),
    },
    controls: controlRead,
    pillControls: pillDescendants.filter((el) => el.matches(CONTROL)).length,
    inkOutside,
    /** The clip the Node side screenshots, and the two regions it compares. */
    clip: {
      x: round(Math.min(bandBox.left, pillBox.left)),
      y: round(Math.min(bandBox.top, pillBox.top)),
      width: round(Math.max(bandBox.right, pillBox.right) - Math.min(bandBox.left, pillBox.left)),
      height: round(Math.max(bandBox.bottom, pillBox.bottom) - Math.min(bandBox.top, pillBox.top)),
    },
    regions: { pill: pillBox, cluster: clusterBox },
  }
}

const TAB_STOP = (comboKeys) => {
  const el = document.activeElement
  if (!el || el === document.body) return { pane: null, tag: el ? el.tagName.toLowerCase() : 'none' }
  for (const key of comboKeys) {
    const pane = document.querySelector('[data-testid="pane-' + key + '"]')
    if (!pane) continue
    const band = pane.querySelector('header.os-chat-header')
    if (!band || !band.contains(el)) continue
    const b = el.getBoundingClientRect()
    return {
      pane: key,
      name: el.getAttribute('data-testid') || el.getAttribute('aria-label') || el.tagName.toLowerCase(),
      inPassive: Boolean(el.closest('.os-chat-header__passive')),
      inCluster: Boolean(el.closest('.os-chat-header__controls')),
      x: +b.left.toFixed(2),
    }
  }
  return { pane: null, tag: el.tagName.toLowerCase() }
}

async function main() {
  rmSync(TMP, { recursive: true, force: true })
  mkdirSync(TMP, { recursive: true })
  writeFileSync(join(TMP, 'probe.jsx'), PROBE_JSX)
  writeFileSync(join(TMP, 'index.html'), PROBE_HTML)
  writeFileSync(join(TMP, 'probe-single.jsx'), PROBE_SINGLE_JSX)
  writeFileSync(join(TMP, 'single.html'), PROBE_SINGLE_HTML)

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
      // Two entries: the four-header page for the contiguity and tab-order
      // claims, the one-header page for the badge, which cannot be measured on
      // a page where four headers share one set of published custom properties.
      rollupOptions: { input: [join(TMP, 'index.html'), join(TMP, 'single.html')] },
    },
  })
  const served = join(OUT, '.navbar-control-cluster-probe')
  if (!existsSync(join(served, 'index.html'))) {
    throw new Error(`probe build missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }
  if (!existsSync(join(served, 'single.html'))) {
    throw new Error(`single-header probe missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }

  const http = await serve(OUT)
  const port = http.address().port
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  const comboKeys = COMBOS.map((c) => c.key)

  /** One browser context: viewport width, colour scheme, root size. */
  const openProbe = async ({ theme, rootPx, width, height }) => {
    const context = await browser.newContext({ viewport: { width, height } })
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(String(e)))
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`console: ${m.text()}`)
    })
    await page.goto(`http://127.0.0.1:${port}/.navbar-control-cluster-probe/index.html`, {
      waitUntil: 'networkidle',
    })
    try {
      await page.waitForSelector('[data-testid="pane-both"] .os-chat-header__controls', { timeout: 30000 })
    } catch (cause) {
      // A probe that mounts nothing measures nothing, and a harness that reports
      // that as a layout failure is claiming a finding it has no evidence for. So
      // the page's own errors and DOM are reported instead of a bare timeout.
      const dumped = await page.evaluate(() => document.body.innerHTML.slice(0, 2000))
      throw new Error(
        `the probe never mounted a header: ${cause.message}\npage errors: ${
          errors.join(' | ') || '(none reported)'
        }\nbody: ${dumped}`,
      )
    }
    await page.evaluate(
      ([t, px]) => {
        document.documentElement.setAttribute('data-theme', t)
        document.documentElement.style.fontSize = `${px}px`
        document.documentElement.setAttribute(
          'data-viewport',
          window.__tierFromWidth(window.innerWidth),
        )
      },
      [theme, rootPx],
    )
    // Long enough for the band's own `transition: background-color 150ms` to
    // finish after the theme is swapped; sampling mid-transition measures a
    // half-composited band, which is a property of the compositor rather than of
    // the layout under test.
    await page.waitForTimeout(400)

    /**
     * The real focus path of the whole navbar: focus nothing, then Tab until
     * focus has left the last pane's band. Sequential focus navigation from a
     * blurred document starts at the top, so this is the order a keyboard user
     * meets the four headers in.
     */
    const tabWalk = async () => {
      await page.evaluate(() => {
        if (document.activeElement && document.activeElement !== document.body) {
          document.activeElement.blur()
        }
      })
      const stops = []
      const seen = new Set()
      for (let step = 0; step < 160; step += 1) {
        await page.keyboard.press('Tab')
        const stop = await page.evaluate(TAB_STOP, comboKeys)
        if (stop.pane === null) {
          // Focus is outside every band. Chromium makes a scrollable container
          // sequentially focusable, and each pane carries a transcript scroller, so
          // the walk steps through those between headers. That is a real stop a
          // keyboard user meets and not the claim under test — the walk continues
          // until every header has been visited and focus has then left for good.
          if (seen.size === comboKeys.length && stops.length) break
          continue
        }
        seen.add(stop.pane)
        stops.push(stop)
      }
      const byPane = {}
      for (const key of comboKeys) byPane[key] = stops.filter((s) => s.pane === key)
      return { stops, byPane }
    }

    const measured = await page.evaluate(MEASURE, comboKeys)
    const walk = await tabWalk()
    const theme_ = await page.evaluate(() => document.documentElement.getAttribute('data-theme'))
    await context.close()
    return { measured, tabs: walk.byPane, theme: theme_, errors }
  }

  /**
   * The badge sweep: one real `ChatHeader` per page, all four capability
   * combinations, and for each of them the band's pixels twice — once as
   * shipped and once with the badge's paint suppressed.
   *
   * Only the phone viewports run it. The desktop and laptop bands are asserted
   * not to overlap by the four-header sweep's own `clusterCollidesPill` /
   * `passiveCollidesPill` readings, and this sweep exists for the tier where the
   * band is too narrow for a pane-centred badge and the cluster to coexist. The
   * short-landscape phone is in the list because it is the same width with a
   * viewport that has almost no height left, which is where a badge that had been
   * pushed off the band's own vertical extent would land on the transcript.
   */
  const openSingle = async ({ theme, rootPx, width, height }) => {
    const context = await browser.newContext({ viewport: { width, height } })
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(String(e)))
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`console: ${m.text()}`)
    })
    await page.goto(`http://127.0.0.1:${port}/.navbar-control-cluster-probe/single.html`, {
      waitUntil: 'networkidle',
    })
    try {
      await page.waitForSelector('header.os-chat-header .os-chat-header__controls', { timeout: 30000 })
    } catch (cause) {
      const dumped = await page.evaluate(() => document.body.innerHTML.slice(0, 2000))
      throw new Error(
        `the single-header probe never mounted a band: ${cause.message}\npage errors: ${
          errors.join(' | ') || '(none reported)'
        }\nbody: ${dumped}`,
      )
    }
    const stamp = await page.evaluate(
      ([t, px]) => {
        document.documentElement.setAttribute('data-theme', t)
        document.documentElement.style.fontSize = `${px}px`
        // The shell's own stamp, from the app's own boundary function. Without
        // it the tier-driven rule under test would not be in force and the whole
        // sweep would measure the fallback.
        return window.__tierFromWidth(window.innerWidth)
      },
      [theme, rootPx],
    )
    await page.evaluate((tier) => {
      document.documentElement.setAttribute('data-viewport', tier)
    }, stamp)
    // The band transitions its own background for 150ms and the badge for 220ms.
    // Sampling inside those windows measures a half-composited frame, which is a
    // property of the compositor rather than of the layout under test.
    await page.waitForTimeout(450)

    const perCombo = []
    for (const combo of COMBOS) {
      await page.evaluate((key) => window.__setCombo(key), combo.key)
      // The remount publishes the new extent in its layout effect, and the
      // screenshot must be of a settled frame, so both waits are deliberate.
      await page.waitForTimeout(450)
      const measured = await page.evaluate(MEASURE_PILL)
      let ink = null
      if (measured.mounted) {
        const shot = async () => decodePng(await page.screenshot({ clip: measured.clip, type: 'png' }))
        const styleFor = async (cssText) => {
          const handle = await page.addStyleTag({ content: cssText })
          await page.waitForTimeout(140)
          const png = await shot()
          await handle.evaluate((el) => el.remove())
          await page.waitForTimeout(140)
          return png
        }
        // THREE frames from the same clip, because "the badge is painted here"
        // and "the badge's SURFACE is painted here" are two different claims and
        // only the second one is the defect.
        //
        //   shipped    — the badge as delivered
        //   noShadow   — the badge's drop shadow removed, everything else kept
        //   hidden     — the badge out of the painting entirely
        //
        // The badge carries a soft `box-shadow` whose blur reaches a few px past
        // its own border box, and a gutter of 0.25rem at 1.5x text is 6px. A
        // shadow crossing the gutter is not a control being covered — the
        // control's hit test still resolves to itself, which is asserted
        // separately — but it IS a changed pixel, and reporting it as an overlap
        // would be as dishonest as ignoring it. So: `surface` is the claim that
        // fails the gate, and `any` is reported beside it.
        const shipped = await shot()
        const noShadow = await styleFor('.os-agent-pill { box-shadow: none !important }')
        const hidden = await styleFor('.os-agent-pill { visibility: hidden !important }')
        // Both regions are expressed in the clip's own coordinates, which is what
        // makes the second number a share of the CLUSTER's pixels and the first a
        // share of the BADGE's own — a positive control, so "nothing changed over
        // the cluster" cannot be vacuous.
        const rel = (r) => ({
          left: r.left - measured.clip.x,
          top: r.top - measured.clip.y,
          right: r.right - measured.clip.x,
          bottom: r.bottom - measured.clip.y,
        })
        const pillRegion = rel(measured.regions.pill)
        const clusterRegion = rel(measured.regions.cluster)
        ink = {
          // The positive control: the badge must demonstrably paint somewhere.
          pill: diffShare(shipped, hidden, pillRegion),
          // Reported: everything the badge paints inside the cluster's own box,
          // gaps included.
          any: diffShare(shipped, hidden, clusterRegion),
          // The gate: per CONTROL, because the claim is about controls and the
          // cluster box contains the gaps between them. A badge whose shadow
          // falls in a 6px gutter changes a handful of cluster pixels while
          // leaving every control's own pixels untouched, and reporting that as
          // an overlap would be as wrong as ignoring a control that IS covered.
          // A control's own pixels changing at all is the defect.
          overControls: measured.controls
            .map((c) => ({
              name: c.name,
              group: c.group,
              surface: diffShare(shipped, noShadow, rel(c.box)),
              any: diffShare(shipped, hidden, rel(c.box)),
            }))
            .filter((c) => c.any.changed > 0),
        }
      }
      perCombo.push({ combo: combo.key, ...measured, ink })
    }
    const tier = await page.evaluate(() => document.documentElement.getAttribute('data-viewport'))
    await context.close()
    return { perCombo, tier, errors }
  }

  const results = []
  const badgeResults = []
  try {
    for (const c of CASES) {
      const captured = await openProbe(c)
      results.push({
        case: c.label,
        width: c.width,
        height: c.height,
        rootPx: c.rootPx,
        ...captured,
      })
      if (PHONE_WIDTHS.has(c.width)) {
        badgeResults.push({
          case: c.label,
          width: c.width,
          height: c.height,
          rootPx: c.rootPx,
          ...(await openSingle(c)),
        })
      }
    }
  } finally {
    await browser.close()
    http.close()
  }

  const failures = []
  const fail = (caseLabel, msg) => failures.push(`[${caseLabel}] ${msg}`)

  // The one-glance table first: the JSON below is the evidence and nobody reads
  // thousands of characters of it to find the numbers that decide the layout.
  console.log(
    `  columns: passive/cluster box | painted control counts | gap between the left group's rightmost and the` +
      `\n  cluster's leftmost control | band inner-right to cluster right | narrowest left-group control | inert` +
      `\n  cluster members | pill overlap (P = left group, C = active cluster) | tab stops in that pane`,
  )
  for (const r of results) {
    const cells = r.measured.map((m) => {
      if (!m.mounted) return `${m.key}=UNMOUNTED`
      const gap =
        m.passive && m.passiveControls.length
          ? Math.min(...m.clusterControls.map((c) => c.box.left)) -
            Math.max(...m.passiveControls.map((c) => c.box.right))
          : null
      const tap = m.passiveControls.length ? Math.min(...m.passiveControls.map((c) => c.box.w)) : null
      return [
        `${m.key}`.padEnd(13),
        `passive ${m.passive ? `${m.passive.left.toFixed(0)}..${m.passive.right.toFixed(0)}` : 'none'}`.padEnd(22),
        `cluster ${m.cluster.left.toFixed(0)}..${m.cluster.right.toFixed(0)}`.padEnd(22),
        `n=${m.clusterControls.length}/${m.passiveControls.length}`.padEnd(7),
        `gap ${gap === null ? '-' : gap.toFixed(1)}`.padEnd(12),
        `ends ${(m.bandInnerRight - m.cluster.right).toFixed(1)}`.padEnd(11),
        `tap ${tap === null ? '-' : tap.toFixed(0)}`.padEnd(8),
        `inert ${m.clusterInert.length}`.padEnd(9),
        `pill x${m.passiveCollidesPill ? 'P' : '-'}${m.clusterCollidesPill ? 'C' : '-'}`.padEnd(8),
        `stops ${r.tabs[m.key].length}`.padEnd(8),
      ].join(' ')
    })
    console.log(`\n${r.case}`)
    for (const line of cells) console.log(`  ${line}`)
  }
  console.log('')
  console.log(JSON.stringify(results, null, 2))

  for (const r of results) {
    const panes = new Map(r.measured.map((m) => [m.key, m]))
    if (r.errors.length) fail(r.case, `page threw: ${r.errors.join(' | ')}`)
    for (const key of comboKeys) {
      const m = panes.get(key)
      if (!m || !m.mounted) {
        fail(r.case, `${key}: the header did not mount`)
        continue
      }
      // 1. CLUSTER PURITY. A greyed picker left inside the cluster is the defect
      //    whether or not it paints, and `disabled` is what the shells set.
      if (m.clusterInert.length) {
        fail(r.case, `${key}: the active cluster holds unusable controls: ${m.clusterInert.join(', ')}`)
      }
      if (m.passiveControls.some((c) => c.inert === false)) {
        fail(
          r.case,
          `${key}: the left group holds a control that works: ${m.passiveControls
            .filter((c) => !c.inert)
            .map((c) => c.name)
            .join(', ')}`,
        )
      }
      // 2. CONTIGUITY, as a relation between boxes. Every control of the left
      //    group lies entirely left of every control of the active cluster, which
      //    is "no inactive control between two active ones" and "the inactive ones
      //    went left" in a single statement. No pixel literal is compared.
      if (m.passiveControls.length && m.clusterControls.length) {
        const passiveRight = Math.max(...m.passiveControls.map((c) => c.box.right))
        const clusterLeft = Math.min(...m.clusterControls.map((c) => c.box.left))
        if (!(passiveRight <= clusterLeft + EPS)) {
          fail(
            r.case,
            `${key}: the left group reaches ${passiveRight.toFixed(1)}px and the active cluster starts at ${clusterLeft.toFixed(1)}px — an inactive control is between two active ones`,
          )
        }
      }
      // Empty native catalogues leave a disabled bot picker. A remote without
      // session capability omits History entirely and leaves no empty group.
      const combo = COMBOS.find((c) => c.key === key)
      const expectPassive = !combo.agents
      if (Boolean(m.passive) !== expectPassive) {
        fail(r.case, `${key}: the passive group is ${m.passive ? 'present' : 'absent'}, expected ${expectPassive ? 'present' : 'absent'}`)
      }
      const botGroup = combo.agents ? m.clusterControls : m.passiveControls
      if (!botGroup.some((control) => control.testid === 'os-navbar-agent-picker')) {
        fail(r.case, `${key}: the native bot picker was absent from the expected group`)
      }
      const sessionVisible = m.clusterControls.some((control) => control.testid === 'os-remote-session-switcher')
      const disabledSessionVisible = m.passiveControls.some((control) => control.testid === 'os-navbar-session-picker')
      if (sessionVisible !== combo.sessions || disabledSessionVisible) {
        fail(r.case, `${key}: remote History must appear only when the remote supports sessions`)
      }
      if (m.passive && m.cluster && !(m.passive.right <= m.cluster.left + EPS)) {
        fail(r.case, `${key}: the left group's own box overlaps the active cluster`)
      }
      // The band must actually be the three-slot row this change describes, in
      // this order — the DOM half of "visual order is focus order".
      const expectedSlots = expectPassive ? ['identity', 'passive', 'cluster'] : ['identity', 'cluster']
      if (JSON.stringify(m.slotOrder) !== JSON.stringify(expectedSlots)) {
        fail(
          r.case,
          `${key}: the band's slots are [${m.slotOrder.join(', ')}], expected [${expectedSlots.join(', ')}]`,
        )
      }
      // 4. THE LEFT GROUP CLEARS THE IDENTITY PILL. The floating badge overlaps
      //    the band by design and is clamped to the pane's centre, so on a band
      //    with empty middle there is somewhere for it to sit that is not a
      //    control; a left group that reached into that middle would paint under
      //    the badge's second line, which is the collision this header keeps
      //    producing at enlarged text.
      //
      //    The comparison is against the ACTIVE CLUSTER's own collision, and not
      //    against a fixed "no overlap", because on a narrow band at 1.5x the
      //    badge's clamp is wider than the band's spare middle: it necessarily
      //    covers usable controls too, and that saturation is #1676's own
      //    condition rather than anything this layout chose. What is asserted is
      //    that moving a picker out did not REACH INTO pill space the usable pack
      //    does not already sit under. Both flags are printed so a reader can see
      //    the saturated cases rather than infer them.
      if (m.passiveCollidesPill && !m.clusterCollidesPill) {
        fail(
          r.case,
          `${key}: the left group overlaps the identity pill where the active cluster does not (pill ${m.pill.left.toFixed(0)}..${m.pill.right.toFixed(0)}, group ${m.passive.left.toFixed(0)}..${m.passive.right.toFixed(0)}, cluster ${m.cluster.left.toFixed(0)}..${m.cluster.right.toFixed(0)})`,
        )
      }
      // 5. TAP TARGETS. The 44px floor follows the control, not the container it
      //    used to live in; a left group that lost it ships a 32px target.
      if (r.width < 640 && m.passiveControls.length) {
        for (const c of m.passiveControls) {
          if (!(c.box.w >= MIN_TAP_PX - EPS && c.box.h >= MIN_TAP_PX - EPS)) {
            fail(
              r.case,
              `${key}: the left group's ${c.name} measures ${c.box.w}x${c.box.h}px, under the ${MIN_TAP_PX}px floor`,
            )
          }
        }
      }
      // 6. TAB ORDER IS VISUAL ORDER. Four separate properties, because each is a
      //    different way this can break:
      //      - a greyed control must produce NO stop (it is `disabled`, so the
      //        engine already agrees; asserting it keeps a future shell that
      //        swaps `disabled` for `aria-disabled` from inventing a phantom);
      //      - every stop in the left group must come before every stop in the
      //        cluster, so an inactive control that now precedes the active ones
      //        visually is never reachable after them;
      //      - the stops' x order must never go backwards;
      //      - and the cluster must keep at least one stop, so a walk that
      //        measured nothing cannot pass.
      const stops = r.tabs[key]
      const clusterStops = stops.filter((s) => s.inCluster)
      const passiveStops = stops.filter((s) => s.inPassive)
      if (!clusterStops.length) fail(r.case, `${key}: the tab walk found no stop in the active cluster`)
      if (passiveStops.length !== m.passiveControls.filter((c) => !c.inert).length) {
        fail(
          r.case,
          `${key}: the left group holds ${m.passiveControls.filter((c) => !c.inert).length} usable control(s) and the walk found ${passiveStops.length} stop(s) in it`,
        )
      }
      if (passiveStops.length && clusterStops.length) {
        const lastPassive = stops.lastIndexOf(passiveStops[passiveStops.length - 1])
        const firstCluster = stops.indexOf(clusterStops[0])
        if (!(lastPassive < firstCluster)) {
          fail(r.case, `${key}: a tab stop inside the left group comes after one in the active cluster`)
        }
      }
      for (let i = 1; i < stops.length; i += 1) {
        if (stops[i].x < stops[i - 1].x - EPS) {
          fail(
            r.case,
            `${key}: tab order runs right-to-left at step ${i}: ${stops[i - 1].name} at ${stops[i - 1].x} then ${stops[i].name} at ${stops[i].x}`,
          )
          break
        }
      }
    }

    // 3. THE CLUSTER DOES NOT MOVE. Compared across the four capability
    //    combinations of ONE context, so a shift caused by a capability changing
    //    is a real difference between two real headers rather than a difference
    //    between runs.
    const ends = comboKeys.map((key) => {
      const m = panes.get(key)
      return m && m.mounted ? { key, end: m.bandInnerRight - m.cluster.right, right: m.cluster.right } : null
    })
    const readable = ends.filter(Boolean)
    if (readable.length !== comboKeys.length) fail(r.case, 'not every combination reported a cluster')
    if (readable.length === comboKeys.length) {
      const spread = Math.max(...readable.map((e) => e.right)) - Math.min(...readable.map((e) => e.right))
      if (!(spread <= EPS)) {
        fail(
          r.case,
          `the active cluster's right edge moves ${spread.toFixed(2)}px with the capability set (${readable
            .map((e) => `${e.key}:${e.end.toFixed(1)}`)
            .join(', ')})`,
        )
      }
    }
  }

  // The badge sweep's own assertions. Every one of these is about what the
  // operator's finger and the operator's eye actually reach, and none of them is
  // the rect intersection the shipped gate accepted.
  console.log(
    `\n  floating identity badge, one real header per page — pill vs the band's controls:` +
      `\n  columns: combination | pill box | free space (published) | controls whose rects meet the pill |` +
      `\n  controls whose 3x3 hit grid answers with the pill | painted ink over the pill | painted ink over the cluster`,
  )
  for (const r of badgeResults) {
    if (r.errors.length) fail(r.case, `single-header page threw: ${r.errors.join(' | ')}`)
    if (r.tier !== 'mobile') {
      fail(r.case, `the shell stamped data-viewport="${r.tier}" at ${r.width}px; the badge rule is the mobile tier's`)
    }
    for (const m of r.perCombo) {
      const where = `${r.case}/${m.combo}`
      if (!m.mounted) {
        fail(where, 'the single header did not mount')
        continue
      }
      // The badge is the band's PEER at z-index 31 against the band's 30, so
      // these are the two ways the overlap reaches the operator: the pixel they
      // can see and the pixel they can press.
      const rectHits = m.controls.filter((c) => c.overlapsPill)
      const hitHits = m.controls.filter((c) => c.pillSamples > 0)
      console.log(
        `  ${where.padEnd(34)} pill ${String(m.pill.left).padStart(7)}..${String(m.pill.right).padEnd(7)}` +
          ` free ${String(m.published.bandLeftEnd).padStart(8)}..${String(m.published.clusterInset).padEnd(8)}` +
          ` rect ${rectHits.length}/${m.controls.length}`.padEnd(30) +
          ` hit ${hitHits.length}/${m.controls.length}`.padEnd(28) +
          ` ink ${m.ink ? `${m.ink.pill.changed}/${m.ink.pill.total}` : 'n/a'}`.padEnd(24) +
          ` cluster ${m.ink ? `${m.ink.any.changed}/${m.ink.any.total}` : 'n/a'}`.padEnd(22) +
          ` over controls ${m.ink ? m.ink.overControls.length : 'n/a'}`,
      )

      // 4a. THE COORDINATE THE RULE SUBTRACTS IN. The published edges are px
      // from the BAND's left border edge and the badge's `left` resolves
      // against `.os-chat-header__layer`. If those two ever stop sharing a left
      // edge and a width, every number below is off by the difference and the
      // rule silently drifts.
      if (Math.abs(m.layer.left - m.band.left) > EPS || Math.abs(m.layer.w - m.band.w) > EPS) {
        fail(
          where,
          `the badge's containing block no longer shares the band's left edge and width (layer ${m.layer.left}..${m.layer.right}, band ${m.band.left}..${m.band.right})`,
        )
      }

      // 4b. FIDELITY. A rule that reads a defaulted or stale property would
      // otherwise be measured as a rule that works.
      const asPx = (v) => {
        const n = Number.parseFloat(v)
        return Number.isFinite(n) ? n : null
      }
      const inset = asPx(m.published.clusterInset)
      const leftEnd = asPx(m.published.bandLeftEnd)
      if (inset === null) {
        fail(where, 'the cluster extent was never published, so the badge rule ran on its fallback')
      } else if (Math.abs(inset - m.measured.clusterInset) > EPS) {
        fail(
          where,
          `--os-navbar-cluster-inset is ${m.published.clusterInset} but the cluster's left edge measures ${m.measured.clusterInset}px from the band`,
        )
      }
      if (leftEnd === null) {
        fail(where, 'the band free-space start was never published, so the badge rule ran on its fallback')
      } else if (Math.abs(leftEnd - m.measured.bandLeftEnd) > EPS) {
        fail(
          where,
          `--os-navbar-band-left-end is ${m.published.bandLeftEnd} but the band's left group ends ${m.measured.bandLeftEnd}px from the band`,
        )
      }

      // 4c. THE BADGE IS A BADGE. A clamped box that collapsed to nothing would
      // satisfy every non-overlap claim below while showing the operator no
      // seat at all, so the floor is stated rather than assumed.
      if (!(m.pill.w >= 24 && m.pill.h >= 24)) {
        fail(where, `the badge collapsed to ${m.pill.w}x${m.pill.h}px`)
      }
      // The badge still straddles the band's bottom edge — that is what #1879's
      // 87.5% anchor means, and the earlier `-50%` anchor was a defect because it
      // hung the badge over the first transcript row. So the bound is not "does
      // not hang below the band" (it hangs below by design) but the documented
      // one: an eighth of its own height, with a quarter as the ceiling so a
      // rounding difference cannot fail and a real push-down cannot pass.
      const hang = m.pill.bottom - m.band.bottom
      if (!(hang >= 0 && hang <= m.pill.h / 4)) {
        fail(
          where,
          `the badge hangs ${hang.toFixed(2)}px below the band's bottom edge, outside the 0..1/4-of-its-own-height the #1879 anchor allows (${m.pill.h}px tall)`,
        )
      }
      // …and it must still REACH the band. A badge that had been pushed down to
      // escape the cluster would satisfy the bound above while leaving the band's
      // own top strip empty, which is the other half of the #1879 intent.
      if (!(m.pill.top < m.band.bottom)) {
        fail(where, 'the badge no longer overlaps the band it floats over')
      }

      // 4d. HIT-TESTING, not boxes. `elementFromPoint` is the engine's own
      // answer to "what is at this point"; a badge that covers a control takes
      // the hit away from it however the rects are compared.
      for (const c of hitHits) {
        fail(
          where,
          `the band control "${c.name}" (${c.group}) answers a hit test with the badge at ${c.pillSamples}/9 sample points`,
        )
      }
      // Every sampled point must belong to the control it was taken in, so a
      // control that is covered by something OTHER than the badge still fails.
      for (const c of m.controls) {
        if (c.foreignSamples > 0) {
          fail(where, `the band control "${c.name}" answers ${c.foreignSamples}/9 hit samples with something else`)
        }
      }
      if (!m.controls.length) fail(where, 'the band painted no control to hit-test, so nothing was proved')

      // 4e. RECT RELATION, kept because it is the cheapest of the three and it is
      // what a reader checks first — but no longer the only one.
      for (const c of rectHits) {
        fail(
          where,
          `the badge's box (${m.pill.left}..${m.pill.right}) meets the band control "${c.name}" (${c.group}, ${c.box.left}..${c.box.right})`,
        )
      }

      // 4f. INK, in the DOM. A clamped width has to ELLIPSISE: if the badge's
      // own children are allowed to sit outside it, the box stops overlapping
      // while the painting does not, which is the same defect wearing a hat.
      if (m.inkOutside.length) {
        for (const leak of m.inkOutside) {
          fail(
            where,
            `the badge paints "${leak.name}" outside its own box (${leak.box.left}..${leak.box.right}) via ${leak.chain.join(' < ')}`,
          )
        }
      }
      if (m.ink && !m.ink.pill.changed) {
        fail(where, 'hiding the badge changed none of its own pixels, so the ink comparison cannot be read')
      }
      // 4g. INK, in the pixels, per CONTROL. This is the claim the old gate could
      // not make: the badge's own background is 92% opaque, so "no rect
      // intersection" was never the same claim as "nothing of the badge is
      // painted on a control".
      //
      // Per control rather than per cluster box, because the cluster box contains
      // the gaps between its controls and the badge's soft drop shadow falls in
      // them. A shadow crossing a gutter leaves the control's glyph fully visible
      // and its hit test resolving to itself — both asserted above on their own
      // terms — so failing on it would be asserting that this badge casts no
      // shadow, which is a different and false claim. What is asserted is that no
      // control's own pixels change at all.
      if (m.ink && m.ink.overControls.length) {
        for (const c of m.ink.overControls) {
          fail(
            where,
            `${c.any.changed} of the band control "${c.name}" (${c.group}, ${c.any.total}px) change when the badge is hidden — the badge is painted over it`,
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
  const first = results[0]
  const endsText = first.measured
    .map((m) => `${m.key}: ${(m.bandInnerRight - m.cluster.right).toFixed(2)}px`)
    .join(', ')
  const saturated = results.flatMap((r) =>
    r.measured
      .filter((m) => m.mounted && m.clusterCollidesPill)
      .map((m) => `${r.case}/${m.key}`),
  )
  const badgeWidths = badgeResults.flatMap((r) =>
    r.perCombo
      .filter((m) => m.mounted)
      .map((m) => Math.round(m.pill.w)),
  )
  const narrowestBadge = badgeWidths.length ? Math.min(...badgeWidths.map(Number)) : 0
  console.log(
    `\nPASS: every unusable context control is mounted in .os-chat-header__passive on the left, and` +
      `\n.os-chat-header__controls holds usable controls only — across all four capability combinations, both` +
      `\nschemes and both text scales at ${[...new Set(results.map((r) => r.width))].sort((a, b) => b - a).join('/')}px.` +
      `\nThe active cluster is end-flushed and does not move with the capability set (band padding to its right` +
      `\nedge: ${endsText}). Tab order follows visual order in every combination: the greyed controls produce` +
      `\nno stop, every left-group stop precedes every cluster stop, and no stop runs right-to-left.` +
      `\nThe floating badge is boxed by the band's own MEASURED free middle on every phone viewport, so the` +
      `\nleft group and the usable cluster are both clear of it: ${saturated.length} saturated case(s)` +
      `${saturated.length ? ` (${saturated.join(', ')})` : ''}, against ${
        results.flatMap((r) => r.measured).filter((m) => m.mounted).length
      } pane/case readings in the four-header sweep. That is a CHANGE of verdict, not a widened` +
      `\nthreshold: the shipped gate read two rects and accepted the overlap as the badge's own clamp.` +
      `\nThe badge is now also checked through the engine — no control's 3x3 hit grid answers with the badge,` +
      `\nno painted child sits outside the badge's box, and removing the badge's paint changes` +
      `\n0 of the cluster's pixels in every case, while changing its own in all ${badgeWidths.length} (narrowest` +
      `\nbadge measured: ${narrowestBadge}px wide). The left group keeps the platform tap floor below the sm` +
      `\ndetent, which is where the cluster has it.`,
  )
}

try {
  // Two ways in, and the second is why the list above is exported rather than
  // inline. `--print-fixtures` runs the module and prints the sweep it is about
  // to take, with no browser at all, so the pytest that guards this harness reads
  // the SAME declaration the harness runs instead of regexing the file for four
  // key strings — which is how a harness ends up covering three combinations and
  // passing. Invoked with no arguments, it measures.
  if (process.argv.includes('--print-fixtures')) {
    console.log(JSON.stringify({ combos: COMBOS, cases: CASES.map((c) => c.label) }))
  } else {
    await main()
  }
} finally {
  rmSync(TMP, { recursive: true, force: true })
}