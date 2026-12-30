#!/usr/bin/env node
/**
 * #2092 — the three centred pickers, measured in a real engine against the
 * BUILT stylesheet, through the components that actually own them.
 *
 * What was unproven, and why only a browser can prove it
 * ------------------------------------------------------
 * All three pickers — `NavbarAgentPicker` (agents), `SessionPicker` (OS
 * conversations, through `ApiSessionSwitcher`), `CliSessionPicker` (harness-native
 * sessions, through `CliSessionSwitcher`) — were green in jsdom and had never
 * been rendered by a layout engine. The DOM half can only say what the TREE
 * looks like; `SessionPicker.overlaySemantics.test.tsx` says so in its own text
 * ("jsdom has no layout engine, so painted geometry cannot be asserted here… a
 * browser re-measure is still owed") and asserts the two necessary conditions —
 * the overlay is a child of `document.body` rather than of the band, and the
 * frame's CSS contract. Neither is the claim the ticket makes.
 *
 * The claims, and why each one needs the engine
 * ---------------------------------------------
 *  1. **The WHOLE pane is inside the VIEWPORT, and centred in it.** Not "the pane
 *     has a centring class". `.os-search-overlay` is `fixed; inset: 0; display:
 *     flex; align-items: center` and `.os-search-palette` is
 *     `width: min(48rem, calc(100vw - 2rem)); height: min(38rem, calc(var(--os-viewport-h) - 4rem))`.
 *     Whether the frame therefore fits at 320px, and whether it is centred
 *     VERTICALLY as well as horizontally, is a consequence of the cascade and of
 *     the `--os-viewport-h` token — the very token #1948 introduced because a cap
 *     measured against the large viewport is a cap the operator cannot see past.
 *     Only a laid-out box answers it.
 *  2. **The list scrolls INSIDE the pane.** `.os-search-palette__list` is the one
 *     scroll region (`flex: 1 1 auto; min-height: 0; overflow-y: auto`). A long
 *     session list either scrolls there or grows the document; both were
 *     possible from the source alone.
 *  3. **No page overflow.** `documentElement.scrollWidth/scrollHeight` against the
 *     viewport, which is what a phone operator actually experiences as the page
 *     being sideways-scrollable.
 *  4. **The real results are clickable.** A real unforced click on the LAST row,
 *     through the engine's actionability checks, and the probe's own selection
 *     callback is what proves the row is reachable — not `getByTestId` finding it.
 *  5. **Focus is on the filter input on open**, and real `Tab` presses stay inside
 *     the overlay. Sequential focus navigation is the engine's focus machinery;
 *     no class assertion and no `aria-*` string can stand in for it.
 *  6. **Escape closes it and focus RETURNS to the opener** — the other half of the
 *     same walk, and the part a keyboard user is actually left with.
 *  7. **A list that lands after unmount changes nothing.** The request is held and
 *     resolved after the host is torn down; the page must have no errors, no late
 *     rows and no state update. This is the cancellation path the pickers' owners
 *     implement with a generation counter, and it is the one no happy-path
 *     measurement reaches.
 *  8. **The panes survive an ancestor that can contain or clip them.** A
 *     `position: fixed` overlay is laid out against its nearest ancestor with a
 *     transform, filter, backdrop-filter, perspective or `contain`, and painted
 *     inside any ancestor that clips. Both session panes and the remote pane are
 *     mounted through the REAL header inside such an ancestor, and the readings
 *     are the engine's: the overlay's own box against `innerWidth/innerHeight`,
 *     and a hit test down the pane's centre column, because a clipped box
 *     reports a perfect rect.
 *
 * The fixture's boundary, stated
 * -----------------------------
 * The FAKE part is the transport and nothing else: `window.fetch` answers with a
 * deterministic, generously long session list so the list has something to scroll.
 * The dialogs, the focus trap, the list-state resolver and the query hooks are the
 * real modules — the probe imports the same `ChatHeader` the app renders and the
 * same `ApiSessionSwitcher` / `CliSessionSwitcher` it passes. Stubbing a picker's
 * props would have proven the same component twice.
 *
 *   node scripts/measure-picker-geometry-2092.mjs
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
const TMP = join(FRONTEND, '.picker-geometry-probe')
const OUT = join(TMP, 'build')

/**
 * Six viewports, and each one earns its place.
 *
 * 320 is the narrowest phone the product claims, 390 the common one, 768 the
 * tablet detent where `.os-action-label` comes back, 1280 and 1920 the two bands
 * where the pane's `min(48rem, …)` stops being the constraint, and 1024x420 is
 * the case the ticket names and no other gate covers: a SHORT viewport, where
 * `height: min(38rem, calc(var(--os-viewport-h) - 4rem))` is the binding term and
 * the pane has to fit in 420px with its footer and filter row inside.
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

/**
 * The containing-block / clipping pass — the one acceptance line of #2092 that
 * no DOM assertion can reach, because both mechanisms are properties of the
 * LAYOUT, not of the tree:
 *
 *   "API, CLI and remote session panes stay in bounds when mounted through the
 *    real header, including a transformed/overflow-constrained ancestor."
 *
 * A portal is the fix; a portal is also invisible to `getByTestId`. So each case
 * here answers a different question from the main loop, and each answer is the
 * engine's:
 *
 *  - Is the overlay's containing block the VIEWPORT? `position: fixed; inset: 0`
 *    laid out against a transformed ancestor resolves its inset against THAT box,
 *    so the overlay's own rect is the whole claim — compared here against
 *    `innerWidth/innerHeight`, not against a class or a comment.
 *  - Is the pane actually PAINTED, or merely positioned? `getBoundingClientRect`
 *    reports a clipped box exactly as happily as an unclipped one, so the
 *    decisive reading is a hit test: five points down the pane's centre column,
 *    asking the engine what is on top there.
 *  - Did the ancestor under test really create the constraint? Read back from
 *    `getComputedStyle` on the wrapper, and FAIL when it did not — a case whose
 *    ancestor is not transformed/clipping proves nothing and would pass a
 *    broken overlay for the wrong reason.
 *
 * Bounded on purpose: three viewports (phone, desktop, and the short landscape
 * where the pane is height-capped), one theme, one text scale, both session
 * panes plus the remote one. The claim is about the containing block and paint
 * clipping, neither of which varies with colour scheme or text scale, and the
 * main loop already covers those across six viewports and both scales.
 */
const ANCESTOR_MODES = [
  {
    key: 'transform',
    // transform + paint containment: containing block AND stacking context AND clip.
    expectContainingBlock: true,
  },
  {
    key: 'clip',
    // overflow: hidden only: clipping without moving the fixed box.
    expectContainingBlock: false,
  },
]
const ANCESTOR_VIEWPORTS = [
  [390, 844],
  [1280, 800],
  [1024, 420],
]
const ANCESTOR_PICKERS = [
  { key: 'os-sessions', seat: 'api', opener: '[data-testid="os-api-session-switcher"]', overlay: 'os-session-picker' },
  { key: 'cli-sessions', seat: 'cli', opener: '[data-testid="os-cli-session-switcher"]', overlay: 'os-cli-session-picker' },
  { key: 'remote-sessions', seat: 'remote', opener: '[data-testid="os-remote-session-switcher"]', overlay: 'os-session-picker' },
]
/** Points sampled down the pane's centre column, as the paint/hit test. */
const HIT_SAMPLES = 5

/** Sub-pixel slack, one device pixel — the resolution a box edge resolves at. */
const EPS = 1
/**
 * How centred "centred" has to be. A pane centred in a 320px viewport with a 16px
 * frame has 16px of slack to be off by, and the claim being made is about the
 * frame's placement rather than its sub-pixel origin — so the bound is expressed
 * as a share of the slack the frame itself leaves, not as a fixed px figure that
 * would be meaningless at 1920. It is deliberately tighter than the 24px WCAG
 * target floor: this is not an accessibility allowance, it is float error.
 */
const CENTRE_SHARE = 0.02
/** The footer/filter rows must be inside the frame, not clipped by it. */
const MIN_PANE_H = 200

/**
 * The deterministic fake backend. `window.fetch` is the ONLY thing replaced: the
 * query hooks, the list-state resolvers and the pickers all run for real against
 * these payloads.
 *
 * `LONG_LIST` is long on purpose — 60 rows at a phone viewport is what makes the
 * list the scroll region instead of the whole pane fitting. The ids are stable so
 * a click can be attributed to a specific row rather than to "a row".
 */
const SESSIONS = Array.from({ length: 60 }, (_, i) => ({
  id: `cli-session-${String(i).padStart(3, '0')}`,
  title: `Session ${String(i).padStart(3, '0')} — a long enough title to be measured`,
  snippet: `provider snippet ${i}`,
  updated_at: new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + i * 3600_000).toISOString(),
  source: 'provider',
}))
const OS_SESSIONS = Array.from({ length: 60 }, (_, i) => ({
  id: `os-session-${String(i).padStart(3, '0')}`,
  title: `Conversation ${String(i).padStart(3, '0')} — a long enough title to be measured`,
  snippet: `last message ${i}`,
  updated_at: Date.UTC(2026, 0, 1, 0, 0, 0) + i * 3600_000,
  status: i % 5 === 0 ? 'running' : 'finished',
}))
const AGENTS = Array.from({ length: 60 }, (_, i) => ({
  id: `agent-${String(i).padStart(2, '0')}`,
  label: `Seat ${String(i).padStart(2, '0')} with a label long enough to measure`,
  kind: 'api',
  provider: 'api',
}))

const PROBE_JSX = `import { StrictMode, useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, useLocation, useSearchParams } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../src/index.css'
import AgentAvatar from '../src/components/AgentAvatar'
import { AuxActivityIndicator } from '../src/components/AuxActivityIndicator'
import { ComputerControlStub } from '../src/components/ComputerControlStub'
import GroupAvatar from '../src/components/GroupAvatar'
import { OPEN_SETTINGS_EVENT } from '../src/components/settings/kernel'
import { ToastProvider } from '../src/components/DaisyUI'
import ThemeToggle from '../src/components/ThemeToggle'
import { ChatHeader } from '../src/features/chat/ChatHeader'
import { roleCssClass } from '../src/lib/agentRoles'
import { viewportTierFromWidth } from '../src/lib/responsivePrefs'
import ApiSessionSwitcher from '../src/components/ApiSessionSwitcher'
import CliSessionSwitcher from '../src/components/CliSessionSwitcher'
import RemoteSessionSwitcher from '../src/components/RemoteSessionSwitcher'
import { cliRemoteSessionChoices, isRemoteCapableCli } from '../src/lib/cliRemote'

const SESSIONS = ${JSON.stringify(SESSIONS)}
const OS_SESSIONS = ${JSON.stringify(OS_SESSIONS)}
const AGENTS = ${JSON.stringify(AGENTS)}

window.__tierFromWidth = viewportTierFromWidth

/** What each picker did, so the harness can assert on the ACTION and not the DOM. */
const events = []
window.__events = events
window.__resetEvents = () => { events.length = 0 }
window.__heldSessionRequestCount = () => held.length
window.__holdSessionRequests = false
window.__releaseSessionRequests = () => {
  for (const r of held.splice(0)) r()
}

const held = []

/**
 * The transport, and the only stubbed thing here. A held request is the
 * cancellation case: the harness flips \`__holdSessionRequests\` before the
 * click, tears the header down, then releases the response and reads the page.
 */
window.fetch = async (input, init = {}) => {
  const url = String(typeof input === 'string' ? input : input.url)
  const json = (body) =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  // The real CLI owner selects through POST before navigating. This must
  // precede its list prefix, or the fixture returns a list as a select receipt.
  if (url.includes('/v1/cli-sessions/select/') && String(init.method || 'GET').toUpperCase() === 'POST') {
    const request = JSON.parse(String(init.body || '{}'))
    events.push({ kind: 'cli-session', id: request.session_id })
    return json({
      conversation_id: 'swarm-' + request.session_id,
      cli_session_id: request.session_id,
      agent_id: request.agent,
      cli: request.cli,
      status: 'ok',
      messages: [],
    })
  }
  if (url.includes('/v1/cli-sessions') && String(init.method || 'GET').toUpperCase() === 'GET') {
    if (window.__holdSessionRequests) {
      await new Promise((ok) => held.push(ok))
    }
    return json({ object: 'list', data: SESSIONS, sessions: SESSIONS, recent: [] })
  }
  /* The OS conversation collection is read as \`data.sessions\` by
     \`fetchAgentSessions\`, and it swallows a failed request into an empty list —
     so a wrong envelope here would read as "this seat has no conversations" and
     the gate would measure an empty picker and call it centred. The envelope is
     the one the module destructures, read from its own source. */
  if (url.includes('/sessions')) return json({ object: 'list', sessions: OS_SESSIONS })
  if (url.includes('/v1/agents')) return json({ object: 'list', data: AGENTS, results: AGENTS })
  /* The REMOTE pane reads \`operateRemote('list')\` and maps the envelope with
     \`sessionsFromOperateResult\`, which looks for \`data.sessions[]\` first. The
     shape below is the one that module destructures, read from its own source: a
     wrong envelope would read as "this remote has no chats" and the gate would
     measure an empty pane and call it centred. */
  if (url.includes('/operate/')) {
    return json({ data: { sessions: OS_SESSIONS.map((row, i) => ({
      id: 'remote-' + String(i).padStart(3, '0'),
      title: row.title,
      snippet: row.snippet,
      updated_at: new Date(row.updated_at).toISOString(),
    })) } })
  }
  return json({ object: 'list', data: [], results: [], profiles: [] })
}

function Settings() { return null }
function Pencil() { return null }
function Folder() { return null }
function PanelLeft() { return null }

const capability = () => ({
  agents: { enabled: true, reason: '' },
  sessions: { enabled: true, reason: '' },
})

/** A CLI seat, so \`CliSessionSwitcher\` is the real owner of the CLI picker. */
function Header({ seat }) {
  const [searchParams, setSearchParams] = useSearchParams()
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
      showRemotesControl={seat === 'remote'}
      remoteFromUrl={seat === 'native-bots' ? 'fixture-rakazo' : seat === 'remote' ? 'remote-1' : undefined}
      activeRemoteId={seat === 'native-bots' ? 'fixture-rakazo' : seat === 'remote' ? 'remote-1' : undefined}
      nativeBotCatalogue={seat === 'native-bots' ? {
        remoteId: 'fixture-rakazo', mode: 'target', state: 'ready',
        options: AGENTS.map(({ id, label }) => ({ id, label })),
      } : undefined}
      selectedRemote={{ id: 'remote-1', kind: 'open-webui', title: 'Remote One', capabilities: { agents: true, sessions: true } }}
      configuredRemoteRows={[{ id: 'remote-1', kind: 'open-webui', title: 'Remote One', capabilities: { agents: true, sessions: true } }]}
      activeChatAgentId="seat-1"
      headerFaceAgentId="seat-1"
      selectedBlueprint="seat-1"
      selectedAgentName="Seat One"
      selectedAgent={{ id: 'seat-1', name: 'Seat One', kind: seat }}
      agentKind={seat}
      allPaletteAgents={AGENTS}
      isApiAgent={seat === 'api'}
      /* The two session switchers are children of the header's session-picker
         SHELL, and the shell renders the CLI one only for a CLI seat that names
         its CLI, and the API one only for an API seat. Both are declared seats,
         not flags this harness invents, so the probe sets the same three the app
         does rather than forcing the switchers into existence. */
      isCliAgent={seat === 'cli'}
      currentCli={seat === 'cli' ? 'grok' : undefined}
      /* The CLI seat's remote box reads the header's own cliQuery result and two
         helpers the page INJECTS, so a CLI probe has to hand it all three. The
         helpers are the app's own, called with nothing to offer: a probe that
         passed its own predicate would be asserting the fixture rather than the
         header. Omitting any of the three throws inside the header instead of
         failing a measurement, which is the worst way for a fixture to be
         wrong. */
      cliQuery={{ data: undefined }}
      isRemoteCapableCli={isRemoteCapableCli}
      cliRemoteSession={cliRemoteSessionChoices(undefined, [])}
      showHeaderRole={false}
      headerRole=""
      headerRoleLabel=""
      workspaceSubtitle="a working folder"
      navbarCapabilities={capability()}
      searchParams={searchParams}
      auxTasks={[]}
      requestAuxCancel={() => undefined}
      wsRef={{ current: null }}
      setSearchParams={setSearchParams}
      setGenerationsOpen={() => undefined}
      openAgentEditor={() => undefined}
      openSettingsSheet={() => undefined}
      isWorking={false}
    />
  )
}

let setSeat = () => undefined
window.__setSeat = (next) => setSeat(next)
let setAncestor = () => undefined
let ancestorModeNow = 'none'
window.__setAncestor = (next) => {
  ancestorModeNow = next
  setAncestor(next)
}
window.__ancestorMode = () => ancestorModeNow

/**
 * The two ancestors #2092 asks about, expressed as the two mechanisms a
 * \`position: fixed\` overlay can actually lose to. Both wrap the REAL
 * \`ChatHeader\` — they are not applied to the picker, and they cannot be, since
 * the pickers portal out of them.
 *
 *  - \`transform\`: \`transform\` + \`contain: paint\` on the wrapper. Any ancestor
 *    with a transform, filter, backdrop-filter, perspective or \`contain\` becomes
 *    the CONTAINING BLOCK for a fixed descendant and opens a STACKING CONTEXT;
 *    paint containment additionally clips. Rendered in place, the overlay's
 *    \`inset: 0\` would resolve against this wrapper instead of the viewport.
 *  - \`clip\`: \`overflow: hidden\` with the wrapper's height set to the header's own
 *    height. \`overflow\` does NOT move a fixed box, so this case isolates
 *    CLIPPING from containing-block geometry — and the control under test stays
 *    fully visible inside the clip, which is what makes the case a real
 *    constraint on the pane rather than an accident of an unrendered control.
 */
const ANCESTOR_STYLE = {
  none: {},
  transform: { transform: 'translateZ(0)', contain: 'paint' },
  clip: { overflow: 'hidden' },
}

function AncestorFrame({ mode, seat, children }) {
  const wrap = useRef(null)
  const inner = useRef(null)
  useLayoutEffect(() => {
    const node = wrap.current
    const target = inner.current
    if (!node || !target) return
    // Only the clip case constrains the box, and only to the header's own height,
    // so the control under test is never the thing that got clipped.
    node.style.maxHeight = mode === 'clip' ? \`\${target.offsetHeight}px\` : ''
  }, [mode, seat])
  return (
    <div
      ref={wrap}
      data-testid="ancestor-frame"
      data-ancestor-mode={mode}
      style={ANCESTOR_STYLE[mode]}
      className="w-full"
    >
      <div ref={inner} className="w-full">{children}</div>
    </div>
  )
}

function RouteObserver() {
  const location = useLocation()
  useLayoutEffect(() => {
    window.__routerLocation = { pathname: location.pathname, search: location.search }
  }, [location])
  return null
}

function Probe() {
  const [seat, setSeatValue] = useState('cli')
  const [ancestorMode, setAncestorValue] = useState('none')
  const [, selectRoute] = useSearchParams()
  setSeat = (next) => {
    setSeatValue(next)
    if (next === 'native-bots') selectRoute({ remote: 'fixture-rakazo' })
  }
  setAncestor = setAncestorValue
  return (
    <div className="flex min-h-screen w-full flex-col bg-base-100 text-base-content" data-testid={'seat-' + seat}>
      <AncestorFrame mode={ancestorMode} seat={seat}>
        {seat === 'none' ? null : <Header seat={seat} />}
      </AncestorFrame>
      <div className="os-chat flex min-h-0 w-full flex-1 flex-col">
        <div className="os-chat-transcript min-h-0 flex-1 overflow-y-auto px-3 py-3">
          <div className="chat chat-start">
            <div className="chat-bubble">the transcript the pane must not push</div>
          </div>
        </div>
      </div>
    </div>
  )
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <MemoryRouter>
      <ToastProvider>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <RouteObserver />
          <Probe />
        </QueryClientProvider>
      </ToastProvider>
    </MemoryRouter>
  </StrictMode>,
)
`

const PROBE_HTML = `<!doctype html>
<html data-theme="dark">
  <head>
    <meta charset="utf-8" />
    <title>picker geometry probe</title>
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
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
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
 * The containing-block / clipping reader, for the ancestor pass.
 *
 * Three things only the engine can answer, and one guard that stops the whole
 * case from being vacuous:
 *
 *  - \`overlay\`'s own rect. \`.os-search-overlay\` is \`position: fixed; inset: 0\`,
 *    so against the viewport it IS the viewport. Laid out against a transformed
 *    ancestor it is that ancestor's box instead — which is the defect #2092 names,
 *    expressed as one number.
 *  - the hit column. \`getBoundingClientRect\` is blind to clipping and to stacking,
 *    so "the pane is inside the viewport" can be true of a pane that is entirely
 *    painted over. \`elementFromPoint\` down the pane's centre column is what the
 *    operator would actually hit.
 *  - the ancestor's own computed style, so a case whose wrapper failed to become
 *    transformed or clipping FAILS instead of passing a broken overlay.
 */
const MEASURE_ANCESTOR = ([testId, hitSamples]) => {
  const round2 = (n) => Math.round(n * 100) / 100
  const rect = (el) => {
    const r = el.getBoundingClientRect()
    return {
      left: round2(r.left),
      top: round2(r.top),
      right: round2(r.right),
      bottom: round2(r.bottom),
      w: round2(r.width),
      h: round2(r.height),
    }
  }
  const overlay = document.querySelector(`[data-testid="${testId}"]`)
  const wrap = document.querySelector('[data-testid="ancestor-frame"]')
  if (!overlay || !wrap) {
    return { mounted: false, hasOverlay: Boolean(overlay), hasAncestor: Boolean(wrap) }
  }
  const pane = overlay.querySelector('.os-search-palette')
  const wrapStyle = getComputedStyle(wrap)
  const paneBox = pane ? rect(pane) : null
  const hitColumn = paneBox
    ? Array.from({ length: hitSamples }, (_, i) => {
        const y = paneBox.top + (paneBox.h * (i + 1)) / (hitSamples + 1)
        const el = document.elementFromPoint(paneBox.left + paneBox.w / 2, y)
        const inside = Boolean(el && el.closest('.os-search-palette'))
        return {
          y: round2(y),
          inside,
          hit: el
            ? el.getAttribute('data-testid') ||
              el.className?.toString?.().split(/\s+/).slice(0, 2).join('.') ||
              el.tagName.toLowerCase()
            : 'none',
        }
      })
    : []
  return {
    mounted: Boolean(pane),
    overlay: rect(overlay),
    pane: paneBox,
    // The overlay's parent, read rather than assumed: a portal is the mechanism
    // under test, so where the node actually sits is evidence, not trivia.
    overlayParent: overlay.parentElement ? overlay.parentElement.tagName.toLowerCase() : null,
    view: {
      w: window.innerWidth,
      h: window.innerHeight,
      scrollW: document.documentElement.scrollWidth,
      scrollH: document.documentElement.scrollHeight,
    },
    ancestor: {
      mode: wrap.getAttribute('data-ancestor-mode'),
      transform: wrapStyle.transform,
      contain: wrapStyle.contain,
      overflow: wrapStyle.overflow,
      filter: wrapStyle.filter,
      perspective: wrapStyle.perspective,
      rect: rect(wrap),
      createsContainingBlock:
        wrapStyle.transform !== 'none' ||
        (wrapStyle.contain && wrapStyle.contain !== 'none') ||
        wrapStyle.filter !== 'none' ||
        wrapStyle.perspective !== 'none',
    },
    hitColumn,
    hits: hitColumn.filter((c) => c.inside).length,
  }
}

/**
 * Everything the assertions read, taken in ONE evaluate so the measurements
 * describe a single settled frame. The picker is identified by its own test id
 * rather than by "the first `.os-search-palette` on the page", so a harness bug
 * cannot silently measure the wrong dialog.
 */
const MEASURE = (testId) => {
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
  const overlay = document.querySelector(`[data-testid="${testId}"]`)
  if (!overlay) return { mounted: false }
  const pane = overlay.querySelector('.os-search-palette')
  /**
   * The scroll region, found by its ROLE rather than by a class. All three
   * pickers mark their results `role="option"` inside a `role="listbox"` — that
   * is the contract a screen reader reads — but only two of them scroll in
   * `.os-search-palette__list`: `NavbarAgentPicker` scrolls its own
   * \`max-h-[60vh]\` list, because it predates the shared frame. Matching the
   * class would have measured the agent picker's list as missing, which is
   * exactly the kind of harness bug that reports a passing gate for the wrong
   * reason. The class it actually uses is reported alongside, not asserted on.
   */
  const list = overlay.querySelector('[role="listbox"]')
  const field = overlay.querySelector('[role="combobox"]')
  if (!pane || !list || !field) return { mounted: false, paneMissing: true }
  const rows = [...list.querySelectorAll('[role="option"]')]
  const paneBox = rect(pane)
  const listStyle = getComputedStyle(list)
  const overlayBox = rect(overlay)
  const view = {
    w: window.innerWidth,
    h: window.innerHeight,
    scrollW: document.documentElement.scrollWidth,
    scrollH: document.documentElement.scrollHeight,
    viewportH: getComputedStyle(document.documentElement).getPropertyValue('--os-viewport-h').trim(),
  }
  // Scrolled to the end, in the engine, and read back: "the list scrolls" is a
  // statement about where the LAST row can get to, not about a class name.
  list.scrollTop = list.scrollHeight
  const atEnd = {
    scrollTop: round(list.scrollTop),
    maxScrollTop: round(list.scrollHeight - list.clientHeight),
    lastRow: rows.length ? rect(rows[rows.length - 1]) : null,
    paneBox,
  }
  list.scrollTop = 0
  return {
    mounted: true,
    overlay: overlayBox,
    pane: paneBox,
    list: rect(list),
    listScroll: {
      clientHeight: round(list.clientHeight),
      scrollHeight: round(list.scrollHeight),
      scrollable: list.scrollHeight - list.clientHeight,
      overflowY: listStyle.overflowY,
      className: list.className,
    },
    atEnd,
    rowCount: rows.length,
    firstRow: rows.length ? rect(rows[0]) : null,
    // What the ENGINE says is at the centre of the pane and at the centre of the
    // last row, which is the hit test for "the real results are clickable".
    hitAtPaneCentre: (() => {
      const hit = document.elementFromPoint(paneBox.left + paneBox.w / 2, paneBox.top + paneBox.h / 2)
      return hit ? Boolean(hit.closest('.os-search-palette')) : false
    })(),
    focused: (() => {
      const el = document.activeElement
      if (!el) return 'none'
      return (
        el.getAttribute('data-testid') ||
        el.getAttribute('aria-label') ||
        el.className?.toString?.().split(/\s+/).slice(0, 2).join('.') ||
        el.tagName.toLowerCase()
      )
    })(),
    focusInsideOverlay: Boolean(document.activeElement && overlay.contains(document.activeElement)),
    view,
  }
}

/** Follow the real phone entry path after Escape collapses the tool panel. */
async function revealNavbarTools(page) {
  const toggle = page.locator('[data-testid="os-navbar-tools-toggle"]')
  if (!await toggle.count()) return { present: false, clicked: false }
  const clicked = await toggle.getAttribute('aria-expanded') === 'false'
  if (clicked) await toggle.click({ timeout: 8000 })
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="os-navbar-tools-toggle"]')?.getAttribute('aria-expanded') === 'true',
  )
  await page.locator('[data-testid="os-navbar-tools-panel"]').waitFor({ state: 'visible', timeout: 8000 })
  // Let the header's ResizeObserver publish the newly expanded cluster before
  // sampling its hit area. This is a fixed settled-frame read, not a retry of
  // a failing geometry assertion or a forced click through an obstruction.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  return { present: true, clicked }
}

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
  const served = join(OUT, '.picker-geometry-probe')
  if (!existsSync(join(served, 'index.html'))) {
    throw new Error(`probe build missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }
  const http = await serve(OUT)
  const port = http.address().port
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })

  /**
   * The three surfaces, each named by the control that opens it and the test id
   * of the overlay it must produce. `open` is a REAL click on the REAL control, so
   * the entry path under test is the operator's, not a prop.
   */
  const PICKERS = [
    {
      key: 'agents',
      seat: 'native-bots',
      opener: '[data-testid="os-navbar-agent-picker"]',
      overlay: 'os-navbar-agent-picker-overlay',
    },
    {
      key: 'cli-sessions',
      seat: 'cli',
      opener: '[data-testid="os-cli-session-switcher"]',
      overlay: 'os-cli-session-picker',
    },
    {
      key: 'os-sessions',
      seat: 'api',
      opener: '[data-testid="os-api-session-switcher"]',
      overlay: 'os-session-picker',
    },
  ]

  const results = []
  const errorsByCase = []
  const ancestorResults = []
  try {
    for (const [width, height] of VIEWPORTS) {
      for (const theme of THEMES) {
        for (const rootPx of TEXT_SCALES) {
          const context = await browser.newContext({ viewport: { width, height } })
          const page = await context.newPage()
          const errors = []
          page.on('pageerror', (e) => errors.push(String(e)))
          page.on('console', (m) => {
            if (m.type() === 'error') errors.push(`console: ${m.text()}`)
          })
          await page.goto(`http://127.0.0.1:${port}/.picker-geometry-probe/index.html`, {
            waitUntil: 'networkidle',
          })
          try {
            await page.waitForSelector('header.os-chat-header .os-chat-header__controls', {
              timeout: 30000,
            })
          } catch (cause) {
            // A probe that mounts nothing measures nothing, and a harness that
            // reports that as a layout failure is claiming a finding it has no
            // evidence for. The page's own errors are the evidence instead.
            const dumped = await page.evaluate(() => document.body.innerHTML.slice(0, 1500))
            throw new Error(
              `the probe never mounted a header: ${cause.message}\npage errors: ${
                errors.join(' | ') || '(none reported)'
              }\nbody: ${dumped}`,
            )
          }
          const tier = await page.evaluate(
            ([t, px]) => {
              document.documentElement.setAttribute('data-theme', t)
              document.documentElement.style.fontSize = `${px}px`
              const tierName = window.__tierFromWidth(window.innerWidth)
              document.documentElement.setAttribute('data-viewport', tierName)
              return tierName
            },
            [theme, rootPx],
          )
          await page.waitForTimeout(350)

          /**
           * The page's overflow BEFORE any picker is open.
           *
           * The claim under test is "opening this picker does not make the page
           * overflow". A pre-existing overflow in the chrome around it is a
           * different finding, and folding the two together would either fail a
           * picker for someone else's defect or — worse — let a picker hide
           * behind one. So the baseline is read here, reported, and the assertion
           * is made against the DELTA.
           */
          for (const picker of PICKERS) {
            await page.evaluate((seat) => window.__setSeat(seat), picker.seat)
            await page.waitForTimeout(200)
            await page.evaluate(() => window.__resetEvents())
            // Escape first, so one picker's leftovers cannot be measured as the
            // next one's.
            await page.keyboard.press('Escape')
            await page.waitForTimeout(120)
            const navbarEntry = await revealNavbarTools(page)
            // Expanding tools is the entry path, not picker overflow. Read the
            // comparison baseline after that real action, with the pane closed.
            const baseline = await page.evaluate(() => ({
              scrollW: document.documentElement.scrollWidth,
              scrollH: document.documentElement.scrollHeight,
              innerW: window.innerWidth,
              innerH: window.innerHeight,
            }))
            const opener = await page.$(picker.opener)
            if (!opener) {
              // A probe that mounts nothing measures nothing, and reporting that
              // as a layout failure would be claiming a finding it has no
              // evidence for. The page's own errors and the band's markup are the
              // evidence instead.
              const dump = await page.evaluate(() => ({
                body: document.body.innerHTML.slice(0, 1200),
                testids: [...document.querySelectorAll('[data-testid]')].map(
                  (el) => el.getAttribute('data-testid'),
                ),
              }))
              results.push({
                case: `${theme} ${rootPx / 16}x @${width}x${height}`,
                picker: picker.key,
                tier,
                missingOpener: true,
                testids: dump.testids,
                pageErrors: errors.slice(),
                body: dump.body,
              })
              continue
            }
            const openerBoxBefore = await opener.boundingBox()
            // The opener's own identity, read from the DOM. `returnFocusOnDeactivate`
            // promises focus goes back HERE, so the assertion has to compare
            // against this element and not against a name this file happens to
            // know — otherwise renaming the control would break a correct
            // implementation, or worse, quietly satisfy a wrong one.
            const openerTestId = await opener.getAttribute('data-testid')
            /**
             * WHO OWNS THE OPENER'S OWN CENTRE, read from the engine before the
             * click. Playwright refuses a click that another element intercepts
             * and then throws — which is correct behaviour and useless as a gate:
             * the run died on the first unclickable control and reported nothing
             * about the other 71 measurements. `elementFromPoint` at the centre is
             * the same question asked without the throw, and it names the
             * interceptor, so the finding is a statement about the chrome rather
             * than about a timeout. A control an operator cannot press is a real
             * acceptance failure (the pane's keyboard, focus and click claims all
             * start here), so it is asserted below rather than tolerated.
             */
            const openerHit = await page.evaluate((testId) => {
              const el = document.querySelector(`[data-testid="${testId}"]`)
              if (!el) return { at: false }
              const r = el.getBoundingClientRect()
              const x = r.left + r.width / 2
              const y = r.top + r.height / 2
              const hit = document.elementFromPoint(x, y)
              return {
                at: true,
                point: [Math.round(x), Math.round(y)],
                rect: { w: Math.round(r.width), h: Math.round(r.height) },
                insideOpener: Boolean(hit && el.contains(hit)),
                owner: hit
                  ? hit.getAttribute('data-testid') ||
                    hit.getAttribute('aria-label') ||
                    hit.className?.toString?.().split(/\s+/).slice(0, 3).join('.') ||
                    hit.tagName.toLowerCase()
                  : 'none',
                ownerIsOpenerDescendant: Boolean(hit && el.contains(hit)),
              }
            }, openerTestId)
            /**
             * The band's floating identity badge, measured only when it is the
             * thing sitting on the control. It is `position: absolute; left: 50%`
             * with a `max-width` the #2118 rule bounds to the free middle of the
             * band, so a `max-width` that clamps the BOX does not stop the
             * CONTENT from painting outside it — and a painted, opaque badge over
             * a control is a control that cannot be pressed. The two CSS custom
             * properties are the measured extents the rule reads, so a failing
             * case says which of the two numbers was missing.
             */
            const identityBadge =
              openerHit && openerHit.at && !openerHit.insideOpener
                ? await page.evaluate(() => {
                    const pill = document.querySelector('.os-agent-pill')
                    const layer = document.querySelector('.os-chat-header__layer')
                    const band = document.querySelector('.os-chat-header')
                    const cluster = document.querySelector('.os-chat-header__controls')
                    const cs = layer ? getComputedStyle(layer) : null
                    const p = pill ? pill.getBoundingClientRect() : null
                    const box = (el) => {
                      if (!el) return null
                      const r = el.getBoundingClientRect()
                      return {
                        left: +r.left.toFixed(2),
                        right: +r.right.toFixed(2),
                        width: +r.width.toFixed(2),
                      }
                    }
                    // WHICH child escapes, if any. The claim under test is that the
                    // badge's PAINTED extent is its box, so the evidence has to
                    // name the child that leaves it — the box alone cannot say
                    // whether the avatar's own floor or the label is the culprit,
                    // and the two need different fixes.
                    const children = pill
                      ? [...pill.children].map((child) => ({
                          cls: (child.className || child.tagName).toString().slice(0, 60),
                          ...box(child),
                          clientWidth: child.clientWidth,
                          scrollWidth: child.scrollWidth,
                        }))
                      : []
                    return {
                      present: Boolean(pill),
                      rect: p
                        ? { left: p.left, right: p.right, width: p.width, height: p.height }
                        : null,
                      clientWidth: pill ? pill.clientWidth : null,
                      scrollWidth: pill ? pill.scrollWidth : null,
                      maxWidth: pill ? getComputedStyle(pill).maxWidth : null,
                      overflow: pill ? getComputedStyle(pill).overflow : null,
                      clusterInset: cs ? cs.getPropertyValue('--os-navbar-cluster-inset').trim() : null,
                      bandLeftEnd: cs ? cs.getPropertyValue('--os-navbar-band-left-end').trim() : null,
                      viewportTier: document.documentElement.getAttribute('data-viewport'),
                      band: box(band),
                      cluster: box(cluster),
                      children,
                    }
                  })
                : null
            let openerClick = { ok: false, error: null }
            try {
              await opener.click({ timeout: 8000 })
              openerClick.ok = true
            } catch (error) {
              openerClick.error = String(error).split('\n')[0]
            }
            // The session lists are behind a real request; the agent list is not.
            // Waiting for the pane rather than for a timer is what makes the
            // measurement a settled frame.
            await page
              .waitForSelector(`[data-testid="${picker.overlay}"] .os-search-palette`, {
                timeout: 15000,
              })
              .catch(() => undefined)
            await page.waitForTimeout(400)
            const measured = await page.evaluate(MEASURE, picker.overlay)

            // REAL Tab presses, read from the engine's own focus machinery. The walk is
            // sized from the pane's own focusable count plus a wrap margin, because
            // a fixed 24 presses would "never escape" a 60-row list for the
            // uninteresting reason that it never reached the end of it.
            const focusableCount = await page.evaluate(
              (testId) => {
                const overlay = document.querySelector(`[data-testid="${testId}"]`)
                if (!overlay) return 0
                return overlay.querySelectorAll(
                  'a[href], button:not([disabled]), input:not([type="hidden"]), select, textarea, [tabindex]:not([tabindex="-1"])',
                ).length
              },
              picker.overlay,
            )
            const tabBudget = Math.max(6, focusableCount + 3)
            const tabWalk = { steps: 0, escaped: [], focusableCount, budget: tabBudget }
            for (let step = 0; step < tabBudget; step += 1) {
              await page.keyboard.press('Tab')
              const inside = await page.evaluate(
                (testId) => {
                  const overlay = document.querySelector(`[data-testid="${testId}"]`)
                  return Boolean(overlay && document.activeElement && overlay.contains(document.activeElement))
                },
                picker.overlay,
              )
              tabWalk.steps += 1
              if (!inside) {
                tabWalk.escaped.push(step)
                break
              }
            }

            // A real, unforced click on the LAST result, through the engine's
            // actionability checks.
            let click = { attempted: false, ok: false, error: null }
            if (measured.mounted) {
              // `[role="option"]` is the contract all three declare, so one
              // selector covers them and cannot accidentally pick a wrapper.
              const rowsLoc = page.locator(
                `[data-testid="${picker.overlay}"] [role="option"]`,
              )
              const count = await rowsLoc.count()
              if (count) {
                click.attempted = true
                click.rowCount = count
                try {
                  const last = rowsLoc.nth(count - 1)
                  click.expectedId = await last.getAttribute(picker.key === 'agents' ? 'data-agent-id' : 'data-session-id')
                  await last.click({ timeout: 4000 })
                  click.ok = true
                  const id = picker.key === 'cli-sessions' ? 'swarm-' + click.expectedId : click.expectedId
                  const isNativeBot = picker.key === 'agents'
                  await page.waitForFunction(({ id, isNativeBot }) => {
                    const route = window.__routerLocation
                    const params = new URLSearchParams(route?.search || '')
                    if (params.get('session') !== id) return false
                    return isNativeBot
                      ? params.get('remote') === 'fixture-rakazo' && !params.has('blueprint')
                      : route?.pathname === '/chat' && params.get('blueprint') === 'seat-1'
                  }, { id, isNativeBot }, { timeout: 4000 }).catch(error => { click.selectionError = String(error).split('\n')[0] })
                } catch (error) {
                  click.error = String(error).split('\n')[0]
                }
              }
            }
            const afterClick = await page.evaluate(() => ({
              overlayGone: !document.querySelector('.os-search-overlay'),
              events: window.__events.map((e) => ({ ...e })),
              route: window.__routerLocation,
              focus: (() => {
                const el = document.activeElement
                if (!el) return 'none'
                return (
                  el.getAttribute('data-testid') ||
                  el.getAttribute('aria-label') ||
                  el.tagName.toLowerCase()
                )
              })(),
            }))

            // Escape and the focus RETURN, measured by reopening: if the pane is
            // open again the Escape did not close it, and the recorded focus is
            // where a keyboard user was put back to.
            let reopened = false
            let reopenedForEscape = false
            if (measured.mounted && click.ok) {
              await revealNavbarTools(page)
              await page.locator(picker.opener).click({ timeout: 8000 })
              await page.locator(`[data-testid="${picker.overlay}"] .os-search-palette`).waitFor({ state: 'visible', timeout: 15000 })
              reopenedForEscape = true
            }
            await page.keyboard.press('Escape')
            await page.waitForTimeout(200)
            reopened = await page.evaluate(
              (testId) => Boolean(document.querySelector(`[data-testid="${testId}"]`)),
              picker.overlay,
            )
            const focusAfterEscape = await page.evaluate(() => {
              const el = document.activeElement
              if (!el) return 'none'
              return (
                el.getAttribute('data-testid') ||
                el.getAttribute('aria-label') ||
                el.tagName.toLowerCase()
              )
            })

            results.push({
              case: `${theme} ${rootPx / 16}x @${width}x${height}`,
              picker: picker.key,
              tier,
              measured,
              tabWalk,
              click,
              afterClick,
              reopened,
              reopenedForEscape,
              navbarEntry,
              focusAfterEscape,
              openerBoxBefore,
              openerTestId,
              openerHit,
              openerClick,
              identityBadge,
              baseline,
            })
          }

          // The cancellation case, once per viewport: a session list that lands
          // after its host is gone must change nothing.
          await page.evaluate((seat) => window.__setSeat(seat), 'cli')
          await page.waitForTimeout(150)
          await page.evaluate(() => window.__holdSessionRequests = true)
          errors.length = 0
          await revealNavbarTools(page)
          const cancelOpener = await page.$(PICKERS[1].opener)
          let cancel = { attempted: false }
          if (cancelOpener) {
            await cancelOpener.click({ timeout: 8000 })
            await page.waitForFunction(() => window.__heldSessionRequestCount() > 0)
            await page.locator('[data-testid="os-cli-session-picker"] .os-search-palette').waitFor({ state: 'visible', timeout: 15000 })
            cancel.heldRequestsBeforeUnmount = await page.evaluate(() => window.__heldSessionRequestCount())
            cancel.attempted = true
            cancel.paneOpenBeforeUnmount = await page.evaluate(() =>
              Boolean(document.querySelector('[data-testid="os-cli-session-picker"]')),
            )
            // Tear the header down with the request still in flight.
            await page.evaluate(() => window.__setSeat('none'))
            await page.waitForFunction(() => !document.querySelector('header.os-chat-header'))
            cancel.hostUnmountedBeforeRelease = true
            await page.evaluate(() => window.__releaseSessionRequests())
            await page.waitForTimeout(400)
            cancel.rowsAfterRelease = await page.evaluate(
              () => document.querySelectorAll('[data-session-id]').length,
            )
            cancel.overlaysAfterRelease = await page.evaluate(
              () => document.querySelectorAll('.os-search-overlay').length,
            )
            cancel.errorsAfterRelease = errors.slice()
            await page.evaluate(() => window.__holdSessionRequests = false)
          }
          errorsByCase.push({
            case: `${theme} ${rootPx / 16}x @${width}x${height}`,
            tier,
            cancel,
            errors: errors.slice(),
          })
          await context.close()
        }
      }
    }

    /**
     * The containing-block / clipping pass. Separate contexts, separate theme and
     * text scale, and the wrapper's mode is applied to the header the app really
     * renders — the pickers are not touched, because the whole point is that a
     * picker portalled to `<body>` is not in the ancestor's subtree at all.
     */
    for (const [width, height] of ANCESTOR_VIEWPORTS) {
      const context = await browser.newContext({ viewport: { width, height } })
      const page = await context.newPage()
      const errors = []
      page.on('pageerror', (e) => errors.push(String(e)))
      page.on('console', (m) => {
        if (m.type() === 'error') errors.push(`console: ${m.text()}`)
      })
      await page.goto(`http://127.0.0.1:${port}/.picker-geometry-probe/index.html`, {
        waitUntil: 'networkidle',
      })
      await page.waitForSelector('header.os-chat-header .os-chat-header__controls', {
        timeout: 30000,
      })
      await page.evaluate(
        ([t, px]) => {
          document.documentElement.setAttribute('data-theme', t)
          document.documentElement.style.fontSize = `${px}px`
          const tierName = window.__tierFromWidth(window.innerWidth)
          document.documentElement.setAttribute('data-viewport', tierName)
        },
        ['dark', 16],
      )
      for (const mode of ANCESTOR_MODES) {
        await page.evaluate((m) => window.__setAncestor(m), mode.key)
        await page.waitForTimeout(250)
        for (const picker of ANCESTOR_PICKERS) {
          await page.evaluate((seat) => window.__setSeat(seat), picker.seat)
          await page.waitForTimeout(200)
          // Escape first, so one pane cannot be measured as the next one's.
          await page.keyboard.press('Escape')
          await page.waitForTimeout(120)
          const navbarEntry = await revealNavbarTools(page)
          const opener = await page.$(picker.opener)
          if (!opener) {
            ancestorResults.push({
              mode: mode.key,
              picker: picker.key,
              width,
              height,
              missingOpener: true,
              testids: await page.evaluate(() =>
                [...document.querySelectorAll('[data-testid]')].map((el) =>
                  el.getAttribute('data-testid'),
                ),
              ),
              pageErrors: errors.slice(),
            })
            continue
          }
          // The page's overflow BEFORE this pane opens, for the same delta the
          // main loop asserts on: an `overflow: hidden` wrapper is a page-level
          // no-op, and a pre-existing overflow is a different finding.
          const baseline = await page.evaluate(() => ({
            scrollW: document.documentElement.scrollWidth,
            scrollH: document.documentElement.scrollHeight,
          }))
          const openerHit = await page.evaluate((sel) => {
            const el = document.querySelector(sel)
            if (!el) return { at: false }
            const r = el.getBoundingClientRect()
            const x = r.left + r.width / 2
            const y = r.top + r.height / 2
            const hit = document.elementFromPoint(x, y)
            return {
              at: true,
              point: [Math.round(x), Math.round(y)],
              insideOpener: Boolean(hit && el.contains(hit)),
              owner: hit
                ? hit.getAttribute('data-testid') ||
                  hit.getAttribute('aria-label') ||
                  hit.className?.toString?.().split(/\s+/).slice(0, 3).join('.') ||
                  hit.tagName.toLowerCase()
                : 'none',
            }
          }, picker.opener)
          let openerClick = { ok: false, error: null }
          try {
            await opener.click({ timeout: 8000 })
            openerClick.ok = true
          } catch (error) {
            openerClick.error = String(error).split('\n')[0]
          }
          await page
            .waitForSelector(`[data-testid="${picker.overlay}"] .os-search-palette`, {
              timeout: 15000,
            })
            .catch(() => undefined)
          await page.waitForTimeout(400)
          const measured = await page.evaluate(MEASURE_ANCESTOR, [picker.overlay, HIT_SAMPLES])
          // Whether the control under test was fully inside the ancestor's own
          // box. In the clip case that box is exactly the header's height, so
          // this is what separates "the pane was clipped" from "the control was
          // never visible".
          const openerInsideAncestor = await page.evaluate((sel) => {
            const openerEl = document.querySelector(sel)
            const wrap = document.querySelector('[data-testid="ancestor-frame"]')
            if (!openerEl || !wrap) return null
            const a = openerEl.getBoundingClientRect()
            const b = wrap.getBoundingClientRect()
            return a.left >= b.left - 1 && a.right <= b.right + 1 && a.top >= b.top - 1 && a.bottom <= b.bottom + 1
          }, picker.opener)
          await page.keyboard.press('Escape')
          await page.waitForTimeout(150)
          ancestorResults.push({
            mode: mode.key,
            picker: picker.key,
            width,
            height,
            measured,
            openerInsideAncestor,
            navbarEntry,
            openerHit,
            openerClick,
            baseline,
            stillOpenAfterEscape: await page.evaluate(
              (testId) => Boolean(document.querySelector(`[data-testid="${testId}"]`)),
              picker.overlay,
            ),
            pageErrors: errors.slice(),
          })
        }
      }
      await context.close()
    }
  } finally {
    await browser.close()
    http.close()
  }

  const failures = []
  const fail = (where, msg) => failures.push(`[${where}] ${msg}`)

  console.log(
    `  columns: pane rect vs viewport | centre slack | list scrollable | last row reachable | page overflow |` +
      `\n  focus on open | Tab escapes | real click on last row | Escape return`,
  )
  for (const r of results) {
    if (r.missingOpener) {
      fail(
        r.case,
        `${r.picker}: the control that opens this picker did not render (page errors: ${
          (r.pageErrors || []).join(' | ') || 'none reported'
        }; testids on the page: ${(r.testids || []).join(', ') || 'none'})`,
      )
      continue
    }
    const m = r.measured
    const where = `${r.case}/${r.picker}`
    if (!m.mounted) {
      fail(where, 'the picker did not mount, or mounted without a frame, a list and a filter')
      continue
    }
    // 0. THE OPENER IS THE OPERATOR'S WAY IN, and it has to be pressable. A
    //    control another element paints over is a control that silently does
    //    nothing: the click lands on the neighbour, no pane opens, and every
    //    claim below it (focus on open, Tab containment, a real click on a row)
    //    becomes untestable rather than false. The evidence is the engine's —
    //    who owns the centre of the control's own box — not a click timeout.
    if (r.openerHit && r.openerHit.at && r.openerHit.insideOpener === false) {
      const badge = r.identityBadge
      fail(
        where,
        `the control that opens this pane cannot be pressed: at (${r.openerHit.point.join(', ')}) the point belongs to "${r.openerHit.owner}", not to the control (${(r.openerBoxBefore && r.openerBoxBefore.width) || '?'}x${(r.openerBoxBefore && r.openerBoxBefore.height) || '?'})` +
          (badge && badge.present
            ? `; the band\'s identity badge is ${badge.rect.width.toFixed(2)}px wide (client ${badge.clientWidth}, content ${badge.scrollWidth}, max-width ${badge.maxWidth}, overflow ${badge.overflow}) with tier=${badge.viewportTier} cluster-inset=${badge.clusterInset} band-left-end=${badge.bandLeftEnd}` +
              `; band ${badge.band ? `${badge.band.left}..${badge.band.right}` : '?'} cluster ${badge.cluster ? `${badge.cluster.left}..${badge.cluster.right}` : '?'}` +
              `; children ${(badge.children || [])
                .map((c) => `${c.cls}[${c.left}..${c.right} client=${c.clientWidth} content=${c.scrollWidth}]`)
                .join(' ')}`
            : '; the interceptor is not the identity badge'),
      )
    }
    if (r.openerClick && r.openerClick.ok === false && r.openerHit && r.openerHit.insideOpener) {
      fail(where, `a real click on the control that opens this pane did not land: ${r.openerClick.error}`)
    }
    const { w: vw, h: vh } = m.view
    const slackX = (vw - m.pane.w) / 2
    const slackY = (vh - m.pane.h) / 2
    const offX = Math.abs(m.pane.left - slackX)
    const offY = Math.abs(m.pane.top - slackY)
    console.log(
      `  ${where.padEnd(38)} pane ${String(m.pane.left).padStart(8)}..${String(m.pane.right).padEnd(8)}` +
        ` ${String(m.pane.top).padStart(7)}..${String(m.pane.bottom).padEnd(7)}` +
        ` centre ${offX.toFixed(2)}/${offY.toFixed(2)} of ${slackX.toFixed(0)}/${slackY.toFixed(0)}`.padEnd(34) +
        ` list +${m.listScroll.scrollable}px`.padEnd(14) +
        ` rows ${m.rowCount}`.padEnd(10) +
        ` ovf +${m.view.scrollW - r.baseline.scrollW}/+${m.view.scrollH - r.baseline.scrollH}`.padEnd(18) +
        ` focus ${m.focused}`.padEnd(30) +
        ` tab ${r.tabWalk.escaped.length ? `escaped@${r.tabWalk.escaped[0]}` : `${r.tabWalk.steps} inside`}`.padEnd(20) +
        ` click ${r.click.ok ? 'ok' : r.click.error ? 'BLOCKED' : 'none'}`.padEnd(12) +
        ` esc ${r.reopened ? 'STILL OPEN' : r.focusAfterEscape}`,
    )

    // 1. THE WHOLE PANE IS IN THE VIEWPORT. A pane whose top or bottom is past the
    //    fold is the failure mode #1948 was written about, and it is invisible in
    //    jsdom because nothing has a height there.
    if (m.pane.left < -EPS || m.pane.top < -EPS) {
      fail(
        where,
        `the pane starts outside the viewport (${m.pane.left}, ${m.pane.top}) in a ${vw}x${vh} viewport`,
      )
    }
    if (m.pane.right > vw + EPS || m.pane.bottom > vh + EPS) {
      fail(
        where,
        `the pane runs past the viewport (right ${m.pane.right} vs ${vw}, bottom ${m.pane.bottom} vs ${vh})`,
      )
    }
    if (!(m.pane.h >= MIN_PANE_H)) {
      fail(where, `the pane is ${m.pane.h}px tall; below ${MIN_PANE_H}px it cannot hold its own filter row and footer`)
    }
    // 1b. CENTRED, as a relation against the slack the frame itself leaves, so the
    //     bound means the same thing at 320px and at 1920px.
    if (offX > Math.max(EPS, slackX * CENTRE_SHARE)) {
      fail(where, `the pane is ${offX.toFixed(2)}px off centre horizontally (slack ${slackX.toFixed(2)}px)`)
    }
    if (offY > Math.max(EPS, slackY * CENTRE_SHARE)) {
      fail(where, `the pane is ${offY.toFixed(2)}px off centre vertically (slack ${slackY.toFixed(2)}px)`)
    }

    // 2. THE LIST SCROLLS INSIDE THE PANE. With 60 rows at every viewport the
    //    list must overflow, so a non-scrollable list here is a real defect and not
    //    an artefact of a short fixture.
    if (!(m.listScroll.scrollable > 0)) {
      fail(where, `the list does not overflow (${m.listScroll.scrollHeight}px of content in ${m.listScroll.clientHeight}px) with ${m.rowCount} rows`)
    }
    if (m.atEnd.maxScrollTop > 0 && m.atEnd.scrollTop < m.atEnd.maxScrollTop - EPS) {
      fail(
        where,
        `driving the list to its end stopped at ${m.atEnd.scrollTop}px of ${m.atEnd.maxScrollTop}px`,
      )
    }
    if (m.atEnd.lastRow && m.atEnd.lastRow.bottom > m.pane.bottom + EPS) {
      fail(
        where,
        `the last row lands at ${m.atEnd.lastRow.bottom}px, below the pane's own bottom edge ${m.pane.bottom}px — it is inside the document, not inside the list`,
      )
    }

    // 3. NO PAGE OVERFLOW, as a DELTA from the page before the picker opened. This is
    //    what a phone operator feels as a sideways-scrollable page, and it is the
    //    property no existing gate could see. Asserted as a delta because a
    //    pre-existing overflow in the surrounding chrome is a different finding,
    //    and a picker gate that cannot tell the two apart is worse than none.
    const grewX = m.view.scrollW - r.baseline.scrollW
    const grewY = m.view.scrollH - r.baseline.scrollH
    if (grewX > EPS) {
      fail(where, `opening the pane widened the document by ${grewX}px (${r.baseline.scrollW} → ${m.view.scrollW} in a ${vw}px viewport)`)
    }
    if (grewY > EPS) {
      fail(where, `opening the pane made the document ${grewY}px taller (${r.baseline.scrollH} → ${m.view.scrollH} in a ${vh}px viewport)`)
    }

    // 4. THE REAL RESULTS ARE CLICKABLE, and the click carried the real row.
    if (!r.click.attempted) {
      fail(where, 'the picker rendered no result row to click')
    } else if (!r.click.ok) {
      fail(where, `a real click on the last row did not land: ${r.click.error}`)
    }
    if (r.click.ok && r.afterClick.overlayGone !== true) {
      fail(where, 'the pane stayed open after its row was chosen')
    }
    if (r.click.ok) {
      if (!r.click.expectedId) fail(where, 'the clicked row carried no real identity')
      if (r.picker === 'agents') {
        const params = new URLSearchParams(r.afterClick.route?.search || '')
        if (params.get('remote') !== 'fixture-rakazo' || params.get('session') !== r.click.expectedId ||
            params.has('blueprint') || r.afterClick.events.length || r.click.selectionError) {
          fail(where, 'bot selection must bind the clicked native identity on the same instance without a dispatch')
        }
      } else {
        const params = new URLSearchParams(r.afterClick.route?.search || '')
        const conversationId = r.picker === 'cli-sessions' ? 'swarm-' + r.click.expectedId : r.click.expectedId
        if (r.afterClick.route?.pathname !== '/chat' || params.get('blueprint') !== 'seat-1' || params.get('session') !== conversationId || r.click.selectionError) {
          fail(where, 'session selection did not navigate to the exact clicked row')
        }
        if (r.picker === 'cli-sessions' && !r.afterClick.events.some(event => event.kind === 'cli-session' && event.id === r.click.expectedId)) {
          fail(where, 'the CLI select request did not carry the clicked session id')
        }
      }
    }
    // 5. FOCUS IS ON THE FILTER ON OPEN.
    if (!m.focusInsideOverlay) {
      fail(where, `focus was on "${m.focused}" when the pane opened, not inside it`)
    }
    // 6. REAL TAB CONTAINMENT. A focus TRAP is supposed to keep focus inside for
    // ever — `tabindex="-1"` on the container makes the engine's sequential
    // navigation wrap within it — so "never escaped" is the correct answer, and
    // the question is whether the walk was long enough to have found a leak. The
    // budget is the pane's own focusable count plus three presses, so a full
    // cycle and then some has to have happened before this can pass.
    if (r.tabWalk.escaped.length) {
      fail(
        where,
        `focus left the pane on Tab press ${r.tabWalk.escaped[0] + 1} of ${r.tabWalk.budget} — the trap does not contain the cycle`,
      )
    }
    if (r.tabWalk.steps < r.tabWalk.budget) {
      fail(
        where,
        `the Tab walk stopped after ${r.tabWalk.steps} presses with a budget of ${r.tabWalk.budget} for ${r.tabWalk.focusableCount} focusable nodes, so containment is untested`,
      )
    }
    if (r.tabWalk.focusableCount < 2) {
      fail(where, `the pane holds ${r.tabWalk.focusableCount} focusable node(s); nothing to contain`)
    }
    // 7. ESCAPE CLOSES, AND FOCUS RETURNS TO THE OPENER — measured against the
    //    opener's OWN identity, read from the DOM rather than from this file, so
    //    a renamed control cannot make the assertion pass by accident.
    if (!r.reopenedForEscape) {
      fail(where, 'the Escape case never reopened the real pane')
    }
    if (r.reopened) {
      fail(where, 'Escape left the pane open')
    }
    if (r.focusAfterEscape !== r.openerTestId) {
      fail(
        where,
        `focus after Escape is "${r.focusAfterEscape}"; the control that opened the pane is "${r.openerTestId}"`,
      )
    }
  }

  for (const c of errorsByCase) {
    if (c.errors.length) fail(c.case, `page threw while mounted: ${c.errors.join(' | ')}`)
    if (!c.cancel.attempted) {
      fail(c.case, 'the cancellation case never started: the CLI session control was not there')
      continue
    }
    if (!(c.cancel.heldRequestsBeforeUnmount > 0)) {
      fail(c.case, 'no actual session request was held at unmount')
    }
    if (!c.cancel.hostUnmountedBeforeRelease) {
      fail(c.case, 'the header was still mounted when the held request was released')
    }
    if (!c.cancel.paneOpenBeforeUnmount) {
      fail(c.case, 'the held request never produced a pane, so nothing was cancelled')
    }
    if (c.cancel.rowsAfterRelease !== 0) {
      fail(
        c.case,
        `${c.cancel.rowsAfterRelease} row(s) appeared after the host was unmounted and the request released — a late response updated a dead component`,
      )
    }
    if (c.cancel.overlaysAfterRelease !== 0) {
      fail(c.case, `${c.cancel.overlaysAfterRelease} overlay(s) survived the unmount`)
    }
    if (c.cancel.errorsAfterRelease && c.cancel.errorsAfterRelease.length) {
      fail(
        c.case,
        `releasing the request after unmount threw: ${c.cancel.errorsAfterRelease.join(' | ')}`,
      )
    }
  }

  /**
   * The containing-block / clipping assertions. Each names the mechanism it is
   * about, because "the pane is in bounds" is satisfiable by a box that is
   * positioned correctly and painted nowhere.
   */
  console.log('')
  console.log(
    `  containing block / clipping, through the real header and its real owners:` +
      `\n  ancestor | pane rect vs viewport | centre | overlay = viewport | hit column | page overflow`,
  )
  for (const a of ancestorResults) {
    const where = `ancestor[${a.mode}]/${a.picker} @${a.width}x${a.height}`
    if (a.missingOpener) {
      fail(
        where,
        `the control that opens this pane did not render (testids: ${(a.testids || []).join(', ') || 'none'}; page errors: ${
          (a.pageErrors || []).join(' | ') || 'none reported'
        })`,
      )
      continue
    }
    const m = a.measured
    if (!m.mounted) {
      fail(
        where,
        `the pane did not mount behind the ancestor (overlay present: ${m.hasOverlay}, ancestor present: ${m.hasAncestor}${
          a.openerHit && a.openerHit.at
            ? `; the control's own centre belongs to "${a.openerHit.owner}", so nothing could open`
            : ''
        })`,
      )
      continue
    }
    const { w: vw, h: vh } = m.view
    const slackX = (vw - m.pane.w) / 2
    const slackY = (vh - m.pane.h) / 2
    const offX = Math.abs(m.pane.left - slackX)
    const offY = Math.abs(m.pane.top - slackY)
    console.log(
      `  ${where.padEnd(38)} pane ${String(m.pane.left).padStart(8)}..${String(m.pane.right).padEnd(8)}` +
        ` ${String(m.pane.top).padStart(7)}..${String(m.pane.bottom).padEnd(7)}` +
        ` centre ${offX.toFixed(2)}/${offY.toFixed(2)} of ${slackX.toFixed(0)}/${slackY.toFixed(0)}`.padEnd(34) +
        ` overlay ${m.overlay.w}x${m.overlay.h} in <${m.overlayParent}>`.padEnd(26) +
        ` hit ${m.hits}/${HIT_SAMPLES}`.padEnd(10) +
        ` ovf +${m.view.scrollW - a.baseline.scrollW}/+${m.view.scrollH - a.baseline.scrollH}`,
    )
    // 0. THE CASE IS NOT VACUOUS. A wrapper that failed to become a containing
    //    block, or a clip case that also moved the fixed box, would let a
    //    broken overlay pass — and would report a pass for the wrong reason.
    if (a.mode === 'transform' && !m.ancestor.createsContainingBlock) {
      fail(
        where,
        `the ancestor under test creates no containing block (transform: ${m.ancestor.transform}; contain: ${m.ancestor.contain}; filter: ${m.ancestor.filter}) — this case would pass an overlay broken in place`,
      )
    }
    if (a.mode === 'clip' && m.ancestor.createsContainingBlock) {
      fail(
        where,
        `the clip case also created a containing block (transform: ${m.ancestor.transform}; contain: ${m.ancestor.contain}) — it is no longer isolating clipping from containing-block geometry`,
      )
    }
    if (a.mode === 'clip' && m.ancestor.overflow !== 'hidden') {
      fail(where, `the clip case did not clip: overflow is "${m.ancestor.overflow}"`)
    }
    if (a.openerInsideAncestor !== true) {
      fail(
        where,
        'the control under test is not fully inside the ancestor, so this case says nothing about the pane',
      )
    }
    // 1. THE OVERLAY'S OWN CONTAINING BLOCK IS THE VIEWPORT. This is the defect
    //    #2092 names: `inset: 0` resolved against a transformed ancestor makes
    //    the overlay that ancestor's box, so the pane is centred inside a
    //    60px-tall header instead of the screen.
    if (
      m.overlay.left < -EPS ||
      m.overlay.top < -EPS ||
      m.overlay.right < vw - EPS ||
      m.overlay.bottom < vh - EPS
    ) {
      fail(
        where,
        `the overlay covers ${m.overlay.w}x${m.overlay.h} at (${m.overlay.left}, ${m.overlay.top}) inside a ${vw}x${vh} viewport` +
          ` — its containing block is the ancestor (transform: ${m.ancestor.transform}; contain: ${m.ancestor.contain}), not the viewport`,
      )
    }
    // 2. THE PANE IS IN THE VIEWPORT AND CENTRED, as in the main loop, so the
    //    ancestor does not buy a pass by moving the frame.
    if (m.pane.left < -EPS || m.pane.top < -EPS || m.pane.right > vw + EPS || m.pane.bottom > vh + EPS) {
      fail(
        where,
        `the pane runs outside the viewport (${m.pane.left}..${m.pane.right}, ${m.pane.top}..${m.pane.bottom} in ${vw}x${vh})`,
      )
    }
    if (offX > Math.max(EPS, slackX * CENTRE_SHARE)) {
      fail(where, `the pane is ${offX.toFixed(2)}px off centre horizontally behind this ancestor`)
    }
    if (offY > Math.max(EPS, slackY * CENTRE_SHARE)) {
      fail(where, `the pane is ${offY.toFixed(2)}px off centre vertically behind this ancestor`)
    }
    // 3. THE PANE IS PAINTED, not merely positioned. This is the reading that
    //    `getBoundingClientRect` cannot make: a clipped or under-painted pane
    //    reports a perfect rect and hits nothing.
    if (m.hits < HIT_SAMPLES) {
      const missed = m.hitColumn.filter((c) => !c.inside)
      fail(
        where,
        `${m.hits}/${HIT_SAMPLES} points down the pane's centre column hit the pane; the rest hit ${[
          ...new Set(missed.map((c) => c.hit)),
        ].join(', ') || 'nothing'} — the pane is clipped by or painted under its ancestor`,
      )
    }
    // 4. NO PAGE OVERFLOW, still a delta from before this pane opened.
    const grewX = m.view.scrollW - a.baseline.scrollW
    const grewY = m.view.scrollH - a.baseline.scrollH
    if (grewX > EPS || grewY > EPS) {
      fail(where, `opening the pane behind this ancestor changed the document by +${grewX}/+${grewY}px`)
    }
    if (a.stillOpenAfterEscape) {
      fail(where, 'Escape left the pane open behind this ancestor')
    }
    if (a.pageErrors && a.pageErrors.length) {
      fail(where, `page threw while mounted: ${a.pageErrors.join(' | ')}`)
    }
  }

  console.log('')
  console.log(JSON.stringify({ results, errorsByCase, ancestorResults }, null, 2))
  if (failures.length) {
    console.error('\nFAIL')
    for (const line of failures) console.error(`  - ${line}`)
    process.exitCode = 1
    return
  }
  console.log(
    `\nPASS: all three centred pickers, mounted through the real header and their real owners against` +
      `\nthe BUILT stylesheet, keep the whole pane inside the viewport and centred in it at` +
      `\n${VIEWPORTS.map(([w, h]) => `${w}x${h}`).join(', ')} in both schemes and at both text scales;` +
      `\nscroll their own list rather than the document, paint no pixel of page overflow, put focus on the` +
      `\nfilter on open, keep ${'real'} Tab presses inside, take a real click on the last row, and return focus` +
      `\nto the opener on Escape. A session list released after its host was unmounted changes nothing.`,
  )
  console.log(
    `PASS: the API, CLI and REMOTE session panes, opened from the real header and their real owners,` +
      `\nkeep the viewport as their containing block and every sampled point of the frame hit-testable when` +
      `\nthe header sits inside a transformed/paint-contained ancestor (${ANCESTOR_VIEWPORTS.map(([w, h]) => `${w}x${h}`).join(', ')})` +
      `\nand inside an overflow-clipped one — the overlay covers the whole viewport, the pane stays centred,` +
      `\nand nothing of the pane is clipped away or painted under.`,
  )
}

try {
  if (process.argv.includes('--print-fixtures')) {
    console.log(JSON.stringify({ viewports: VIEWPORTS, themes: THEMES, textScales: TEXT_SCALES }))
  } else {
    await main()
  }
} finally {
  rmSync(TMP, { recursive: true, force: true })
}