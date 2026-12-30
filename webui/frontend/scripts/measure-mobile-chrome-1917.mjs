/**
 * the mobile chrome batch (#1917), MEASURED.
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
 *          whether the visible label is actually gone at the mobile breakpoint.
 *          `getBoundingClientRect` is the only honest answer; a class name is a
 *          claim about intent.
 *   #1917  whether the gradient on the chevron and the badge beside it actually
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
 * #2053 — the long-break separator, and why its case is in this file
 * ---------------------------------------------------------------
 * The transcript separator used to render `{n} hours since last message` and now
 * renders a rule and nothing else. That is a visual change, and the two halves
 * of it live in halves no other gate can reach: the row is a BOX, so whether it
 * is a one-pixel rule or a line of text is a layout question, and jsdom has no
 * layout engine. The text scale is what makes it measurable rather than
 * asserted — a row holding text grows by half at 1.5x, a rule does not, so
 * sweeping both scales is what turns "the words are gone" into a measurement
 * instead of a DOM string. The narrow column is the case the old format's own
 * comment said it degraded in, and 320px is that column.
 *
 * It lives here rather than in a new harness because `scripts/measureGates.mjs`
 * is where a new gate is registered, and adding to a registered gate keeps the
 * gate count and its accounting honest: a harness nobody asked about is the
 * failure mode `tests/unit/test_measure_gate_registry.py` exists to prevent, and
 * a new file that had to be registered to be believed is a worse way to buy one
 * measurement than one more case in a gate that already runs.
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
import { contrastTextOnStack } from './measuredColour.mjs'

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
import { Folder, PanelLeft, Pencil, Server, Settings, SlidersHorizontal } from 'lucide-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../src/index.css'
import AgentAvatar from '../src/components/AgentAvatar'
import { AuxActivityIndicator } from '../src/components/AuxActivityIndicator'
import { ChatComposerDock } from '../src/components/ChatComposerDock'
import { ComputerControlStub } from '../src/components/ComputerControlStub'
import GroupAvatar from '../src/components/GroupAvatar'
import { OPEN_SETTINGS_EVENT } from '../src/components/settings/kernel'
import ThemeToggle from '../src/components/ThemeToggle'
import { ChatHeader } from '../src/features/chat/ChatHeader'
import { ChatMessageList } from '../src/features/chat/ChatMessageList'
import { roleCssClass } from '../src/lib/agentRoles'
import { agentIdFromBlueprint } from '../src/lib/agentChat'
import { getBubbleTheme } from '../src/lib/bubbleTheme'
import { buildDisplayItems, rawOffsetForMessage } from '../src/lib/chatCompact'
import { isStatusRole } from '../src/lib/chatStatus'
import { extractThinkingBlock } from '../src/lib/messageArtifacts'
import { resolveReplyQuote } from '../src/lib/bubbleSelection'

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

/**
 * #2053 — the real transcript, with real long-break separators in it.
 *
 * The separator ROW is neither hand-written here nor a copy of its markup: the
 * component under measurement is the same module ChatPage imports, the
 * derivation is the app's own, and the stylesheet is the app's own. What IS
 * stubbed is the message bubble, and it is stubbed with the app's real bubble
 * classes so the rule is measured between rows of realistic height — a rule
 * welded to nothing is not evidence.
 *
 * Two gaps of very different durations, which is the point: "30 hours" was the
 * string the narrow tier's own comment said it preferred over
 * "1 day 6 hours", and the whole reason the words could go is that nothing
 * renders them any more. A separator that is the rule reads identically at every
 * duration, and that is the claim being measured.
 */
const stub = (name) => function Stub() { return <div data-harness-stub={name} /> }
const noop = () => undefined

// The bubble receives FLAT props (text, role, ts), not a message object, and it
// is the same shape ChatPage passes. Getting that wrong throws inside render and
// takes the whole probe with it — which is why this is a comment and not a
// guess.
const bubbleRow = ({ text, role, ts }) => (
  <div className={'chat ' + (role === 'user' ? 'chat-start' : 'chat-end')} data-harness-row={ts}>
    <div className="chat-bubble">{text}</div>
  </div>
)

const SEPARATOR_MESSAGES = [
  { key: 'u1', role: 'user', ts: '2026-09-26T09:00:00Z', text: 'morning', streaming: false },
  { key: 'a1', role: 'assistant', ts: '2026-09-26T09:00:00Z', text: 'morning answer', streaming: false },
  { key: 'u2', role: 'user', ts: '2026-09-26T13:00:00Z', text: 'afternoon, four hours later', streaming: false },
  { key: 'a2', role: 'assistant', ts: '2026-09-26T13:00:03Z', text: 'afternoon answer', streaming: false },
  { key: 'u3', role: 'user', ts: '2026-09-27T19:00:00Z', text: 'next day, thirty hours later', streaming: false },
  { key: 'a3', role: 'assistant', ts: '2026-09-27T19:00:07Z', text: 'next day answer', streaming: false },
]

function listProps(overrides) {
  return Object.assign(
    {
      AgentAvatar: stub('avatar'),
      ChatMessageActions: stub('msg-actions'),
      ChatMessageBubble: bubbleRow,
      ChatNewRule: stub('new-rule'),
      CliSessionRecoveryBanner: stub('recovery'),
      DemoTourBanner: stub('tour'),
      IrcNoticeLine: stub('irc-notice'),
      MessageRowActions: stub('row-actions'),
      PrOpenedCard: stub('pr-card'),
      QuestionCard: stub('question'),
      RateLimitStatusLine: stub('rate-limit'),
      ReadAloudButton: stub('read-aloud'),
      SuggestionChips: stub('chips'),
      SummaryBlock: stub('summary-block'),
      SystemPreloadPill: stub('preload'),
      TeammateTaskCard: stub('teammate'),
      ToolCallPopup: stub('tool-popup'),
      SubagentFanOutBlock: stub('fanout'),
      CarriedSummaryBlock: stub('carried'),
      SHOW_MESSAGE_ACTIONS: false,
      START_CONTEXT_FROM_HERE_LABEL: 'Context from here',
      agentIdFromBlueprint,
      extractThinkingBlock,
      getBubbleTheme,
      isStatusRole,
      personaForAgentMessage: () => null,
      rawOffsetForMessage,
      themeUsesIrcGutter: () => false,
      editedAgentLabel: ({ name }) => name || '',
      formatGapLabel: (ms) => Math.round(ms / 1000) + 's',
      formatRateLimitNotice: () => 'rate limited',
      settingsTargetForProvider: () => ({ section: 'llm', providerId: '' }),
      resolveReplyQuote,
      parseCreatedAtMs: (ts) => (ts ? new Date(ts).getTime() : null),
      attachToolToThread: noop,
      cacheRowSelection: noop,
      chooseSuggestion: noop,
      clearCliSessionHistory: noop,
      handleBubbleContextMenu: noop,
      handleContextToHere: noop,
      handleSaveSummary: noop,
      handleToggleSummaryContext: noop,
      onResendSend: noop,
      jumpToPrOpener: noop,
      openSettingsSheet: noop,
      rememberAlwaysAllow: noop,
      retryCliSession: noop,
      saveEditedMessage: noop,
      sendQuestionAnswer: noop,
      sendText: noop,
      sendToolDecision: noop,
      setEditingKey: noop,
      setHiddenMessageKeys: noop,
      setHiddenSummaryIds: noop,
      setOpenSkillName: noop,
      setRawResponseModalText: noop,
      setReplyTarget: noop,
      setThreads: noop,
      startFreshCliSession: noop,
      toggleThinking: noop,
      interruptRunningTurn: noop,
      activeChatAgentId: 'codey',
      activeSelectionRef: { current: null },
      agentKind: 'api',
      awaitingAssistant: false,
      blueprints: [],
      bubbleTheme: 'simple',
      chipsDisabled: false,
      cliAgents: [],
      cliRecoveryConfigTarget: null,
      composerRef: { current: null },
      configuredRemotes: () => [],
      contextMeta: { start_offset: 0 },
      contextStrategy: 'all',
      conversationId: 'c1',
      demoMode: false,
      editingKey: null,
      expandedThinkingKeys: new Set(),
      hiddenSummaryIds: [],
      hiddenMessageKeys: [],
      hydrateError: null,
      isApiAgent: true,
      isHerdrSeat: false,
      lastUserTextRef: { current: '' },
      listEndRef: { current: null },
      messages: SEPARATOR_MESSAGES,
      messagesEditable: true,
      newBeforeKey: null,
      nowMs: Date.parse('2026-09-28T09:00:00Z'),
      remotesListQuery: { data: [] },
      restoreNotice: null,
      selectedAgent: null,
      selectedAgentName: 'Codey',
      selectedBlueprint: 'codey',
      selectedTeam: null,
      showCliSessionRecovery: false,
      showSupportJourneyChips: false,
      skillCatalog: [],
      streamingMessage: null,
      summaryMap: {},
      supportJourneyChips: [],
      teamFromUrl: null,
      threadKey: 'codey',
      threadReady: true,
      voiceBind: null,
      workingTip: null,
      displayItems: buildDisplayItems(SEPARATOR_MESSAGES, []),
    },
    overrides,
  )
}

function SeparatorTranscript() {
  return (
    <div className="os-chat flex min-h-0 w-full flex-col">
      <div
        className="os-chat-transcript min-h-0 flex-1 space-y-1 overflow-y-auto px-2 py-3 flex flex-col"
        aria-label="Conversation"
        data-testid="separator-transcript"
      >
        <ChatMessageList {...listProps({})} />
      </div>
    </div>
  )
}

// The measurement function reads the case off the body rather than re-parsing the
// query, so the page and the reader cannot disagree about which surface is on
// screen. Set before the first paint so the initial layout is the measured one.
document.body.dataset.case = which

function Probe() {
  if (which === 'dock') return shell(<JumpDock showNewPill={true} />)
  if (which === 'dock-bare') return shell(<JumpDockBare />)
  if (which === 'separator') return shell(<SeparatorTranscript />)
  return shell(<HeaderState hidden={hidden} />)
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <Probe />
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

/**
 * Read the layout / paint facts out of the live page. Runs INSIDE the page:
 * `getComputedStyle` and `getBoundingClientRect` are the only things that
 * resolve a cascade and a box.
 */
const MEASURE = `
(() => {
  const lumFn = ${LUMINANCE}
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
  // Return the actual computed paint stack. Perform alpha compositing in the
  // shared sRGB channel helper; interpolating relative luminances gives a
  // different, wrong answer for translucent dark text on light surfaces.
  const badgeBackgroundStack = []
  for (let el = badge; el; el = el.parentElement) {
    badgeBackgroundStack.push(getComputedStyle(el).backgroundColor)
  }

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
    badgeBackgroundStack,
    newPillBg: pillBg,
    pillSurfaceAlpha,
    hasBadge: Boolean(badge),
    badgeColour: badgeStyle ? badgeStyle.color : null,
    controlBackgroundGradient,
    pillJumpRect: rect(pillJump),
  }
})()
`

/**
 * #2053 — read the separator's own geometry out of the live page.
 *
 * Separate from `MEASURE` on purpose. That function is a shape the #1913/#1917
 * assertions index into by `case`, and every field it returns is about the
 * header or the jump control; folding a transcript's row into it would mean
 * either a second source of truth for shared facts (root size, the pane) or a
 * set of nulls every existing assertion would have to learn to ignore. A second
 * reader that only the separator case calls is the smaller change, and it is why
 * reverting this half of the harness cannot move the other half's verdict.
 *
 * WHY A BOX, AND WHY BOTH TEXT SCALES
 * -----------------------------------
 * "The transcript shows no `since last message` text" is answerable in jsdom by
 * reading `textContent`. It is a DOM string, and it is the claim this change
 * could most easily fake. What jsdom cannot answer is the half that decides
 * whether the change was worth making: a row that held a duration was a LINE of
 * chrome on every paused thread, and a line of chrome is a box roughly a text
 * line tall. A rule is a box one pixel tall. So the measurement is the row's
 * HEIGHT, and the text scale is what makes it falsifiable — at 1.5x a text row
 * grows by half again while a border does not, so the two scales together
 * distinguish "no text" from "text too small to notice" in a way one cannot.
 *
 * The ink is read as an ALPHA out of the resolved border colour, and a null
 * FAILS. The border is a `color-mix()` off `--color-base-content`, which
 * resolves to `color(srgb …)`, and a gate that cannot parse it must say so
 * rather than treat "unmeasured" as "fine" — the failure this harness already
 * documents for the badge beside it.
 */
const MEASURE_SEPARATOR = `
(() => {
  const lumFn = ${LUMINANCE}
  const round = (n) => (n === null || n === undefined ? null : +Number(n.toFixed(2)))
  const transcript = document.querySelector('[data-testid="separator-transcript"]')
  const rows = [...document.querySelectorAll('[data-testid="time-separator"]')]

  // The message rows either side of the FIRST separator, so the rule can be
  // measured in its actual neighbourhood rather than in isolation. A rule with
  // a 0px margin still "measures" 1px tall; what it fails is legibility.
  //
  // The row's WIDTH comes out of the same walk, and it is the reference for the
  // rule's own width. The transcript's own box is not: it carries horizontal
  // padding whose value is in rem, so comparing a content-box rule against a
  // border-box transcript reports a scale-dependent failure that is really a
  // padding measurement — which is exactly what it did before this comment.
  const neighboursOf = (el) => {
    const bubbleRows = [...document.querySelectorAll('[data-harness-row]')]
    const box = el.getBoundingClientRect()
    const above = bubbleRows.filter((n) => n.getBoundingClientRect().bottom <= box.top + 0.5).pop()
    const below = bubbleRows.find((n) => n.getBoundingClientRect().top >= box.bottom - 0.5)
    const rowWidth = above
      ? round(above.getBoundingClientRect().width)
      : below
        ? round(below.getBoundingClientRect().width)
        : null
    return {
      gapAbove: above ? round(box.top - above.getBoundingClientRect().bottom) : null,
      gapBelow: below ? round(below.getBoundingClientRect().top - box.bottom) : null,
      rowWidth,
    }
  }

  const read = (el) => {
    if (!el) return null
    const style = getComputedStyle(el)
    const r = el.getBoundingClientRect()
    const ink = lumFn(style.borderTopColor)
    return {
      h: round(r.height),
      w: round(r.width),
      // Every text node in the row, trimmed. Not textContent === '' as the only
      // check: a row whose only child is a wrapper still has an empty
      // textContent, and it is the wrapper that says the words are coming back.
      ownText: (el.textContent || '').trim(),
      elementChildren: [...el.children].map((c) => c.tagName.toLowerCase()),
      role: el.getAttribute('role'),
      ariaLabel: el.getAttribute('aria-label'),
      borderTopWidth: style.borderTopWidth,
      borderTopStyle: style.borderTopStyle,
      borderInkAlpha: ink ? ink.alpha : null,
      borderInkSyntax: ink ? ink.syntax : null,
      marginTop: style.marginTop,
      marginBottom: style.marginBottom,
      ...neighboursOf(el),
    }
  }

  // The boundaries that carry a silence WITHOUT drawing a rule of their own: a
  // day heading that a long break was folded onto. Measured here because the
  // separator assertions below can no longer see it — there is no second rule to
  // count — and a break that is nowhere would be a pause the operator is never
  // told about.
  const folded = [...document.querySelectorAll('[data-testid="timeline-marker"][data-pause-ms]')]

  return {
    separatorCount: rows.length,
    separators: rows.map(read),
    foldedPauseCount: folded.length,
    foldedPauses: folded.map((el) => ({
      markerKind: el.getAttribute('data-marker-kind'),
      pauseMs: el.getAttribute('data-pause-ms'),
      visibleText: ([...el.children]
        .filter((c) => !c.classList.contains('sr-only'))
        .map((c) => (c.textContent || '').trim())
        .join(' ')
        .trim()),
      spokenText: (el.textContent || '').trim(),
      // A folded boundary must not also draw a rule, or the fold is cosmetic.
      borderTopWidth: getComputedStyle(el).borderTopWidth,
      h: round(el.getBoundingClientRect().height),
    })),
    transcriptWidth: transcript ? round(transcript.getBoundingClientRect().width) : null,
    rootFontSize: getComputedStyle(document.documentElement).fontSize,
    theme: document.documentElement.getAttribute('data-theme'),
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
    // #2053 — the separator, at BOTH text scales and in BOTH themes. The theme
    // sweep is per-case: a geometry claim verified on one theme is a claim
    // about half the product, and the separator's ink is a
    // `color-mix()` that resolves differently in each.
    for (const scale of TEXT_SCALES) {
      for (const theme of ['dark', 'light']) {
        const page = await browser.newPage({ viewport: VIEWPORT })
        const errors = []
        page.on('pageerror', (e) => errors.push(String(e)))
        await page.goto(
          `http://127.0.0.1:${port}/.mobile-chrome-probe/index.html?case=separator`,
          { waitUntil: 'networkidle' },
        )
        await page.evaluate((t) => {
          document.documentElement.setAttribute('data-theme', t)
        }, theme)
        await page.waitForSelector('[data-testid="time-separator"]', { state: 'attached' })
        await applyTextScale(page, scale)
        results.push({
          case: `separator ${theme} @${scale}x`,
          textScale: scale,
          ...(await page.evaluate(MEASURE_SEPARATOR)),
          pageErrors: errors,
        })
        await page.close()
      }
    }
    for (const scale of TEXT_SCALES) {
      // The jump dock, same two scales, and BOTH of its controls: the counted
      // pill (where the badge legibility claim has something to be about) and
      // the bare chevron (which has to stand on its own as a gradient arrow).
      for (const theme of ['dark', 'light']) {
        for (const [dockCase, waitFor] of [['dock', '.os-new-pill'], ['dock-bare', '.os-jump-btn'], ]) {
          const page = await browser.newPage({ viewport: VIEWPORT })
          const errors = []
          page.on('pageerror', (e) => errors.push(String(e)))
          await page.goto(`http://127.0.0.1:${port}/.mobile-chrome-probe/index.html?case=${dockCase}`, {
            waitUntil: 'networkidle',
          })
          await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme)
          // `attached`, not `visible`: these controls carry no stylesheet of their
          // own in every state this harness has run, so Playwright's visibility
          // test (a non-empty box) would time out on exactly the subject of the
          // measurement. The geometry gates below are what decide whether they are
          // big enough.
          await page.waitForSelector(waitFor, { state: 'attached' })
          // A REAL Tab walk to the control, rather than a script-driven
          // `.focus()`. `:focus-visible` is a heuristic about how focus arrived,
          // and a programmatic focus after a synthetic keypress does not reliably
          // match it — the ring gate then reads `none` for a control that has a
          // perfectly good ring, which is a vacuous pass dressed as a failure. A
          // genuine Tab is the gesture the pseudo-class is about, so the measured
          // style is the one a keyboard operator actually gets.
          //
          // The target is the CONTROL, not the `waitFor` selector: for the pill
          // that selector is a wrapper `div`, which cannot take focus, and a Tab
          // walk aimed at it walks straight past onto something else.
          const focusTarget =
            waitFor === '.os-new-pill' ? '.os-new-pill__jump' : '.os-jump-btn'
          await page.evaluate((sel) => {
            const el = document.querySelector(sel)
            if (el) el.setAttribute('data-harness-focus-target', 'true')
          }, focusTarget)
          for (let i = 0; i < 24; i += 1) {
            await page.keyboard.press('Tab')
            const reached = await page.evaluate(
              () => document.activeElement?.getAttribute('data-harness-focus-target') === 'true',
            )
            if (reached) break
          }
          await applyTextScale(page, scale)
          const measured = await page.evaluate(MEASURE)
          const contrast = measured.hasBadge
            ? contrastTextOnStack(measured.badgeBackgroundStack, measured.badgeColour)
            : null
          results.push({
            case: `${dockCase === 'dock' ? 'jump pill' : 'jump chevron'} ${theme} @${scale}x`,
            textScale: scale,
            ...measured,
            badgeContrast: contrast === null ? null : +contrast.toFixed(2),
            pageErrors: errors,
          })
          await page.close()
        }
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

    if (r.case.startsWith('separator ')) {
      // FAIL CLOSED on an absent measurement. A probe that rendered no separator
      // has measured nothing, and "nothing to complain about" is not the same
      // answer as "the rule is where it should be".
      if (r.pageErrors.length) continue
      if (r.separatorCount < 1) {
        fail(r.case, `no separator rendered, so the row's geometry was never measured`)
        continue
      }
      // Two gaps of four hours and thirty hours, and they are no longer two
      // rules. The 30-hour gap opens a new calendar day, so it shares its anchor
      // with a day heading; a day boundary that shares its anchor with a long
      // break emits ONE row and carries the pause on it, because the operator
      // reported the stacked pair ("Today" immediately followed by a full-width
      // divider) as redundant chrome. Only the same-day four-hour break still
      // draws a rule of its own.
      //
      // The premise that changed is the COUNT, and it changed with the product.
      // The replacement is not a smaller claim: the thirty-hour pause is now
      // asserted below to be carried, spoken and rule-free, where before it was
      // only implied by a second rule existing. Unmeasured still fails — a probe
      // that rendered neither a rule nor a folded boundary has measured nothing.
      if (r.separatorCount !== 1) {
        fail(
          r.case,
          `${r.separatorCount} standalone separators rendered, expected exactly 1 — either the fold is gone (the 30-hour break drew a second rule again) or the same-day 4h break stopped drawing its own`,
        )
      }
      if (r.foldedPauseCount !== 1) {
        fail(
          r.case,
          `${r.foldedPauseCount} day boundaries carry a folded pause, expected exactly 1 — the 30-hour break is either missing its boundary or has become a second rule`,
        )
      }
      for (const f of r.foldedPauses) {
        if (f.markerKind !== 'day') {
          fail(r.case, `a folded pause sits on a ${f.markerKind} marker, expected a day boundary`)
        }
        // The thirty-hour gap, exactly as the fixture states it: 13:00:03 on the
        // first day to 19:00:00 on the next. Derived from SEPARATOR_MESSAGES rather
        // than typed as a literal, so a fixture edit cannot leave the expectation
        // describing a different conversation. (The label rounds down to whole
        // hours; `data-pause-ms` is the measured gap, which is why this is
        // 107997000 and not 10800000.)
        const expectedFoldedGapMs =
          Date.parse('2026-09-27T19:00:00Z') - Date.parse('2026-09-26T13:00:03Z')
        if (f.pauseMs !== String(expectedFoldedGapMs)) {
          fail(
            r.case,
            `a folded pause reports ${f.pauseMs}ms, expected the fixture's own 30h gap (${expectedFoldedGapMs}ms)`,
          )
        }
        // The day label is the visible thing; the pause is announced, not drawn.
        if (!/today|yesterday|sep/i.test(f.visibleText)) {
          fail(
            r.case,
            `a folded boundary shows ${JSON.stringify(f.visibleText)} — the day label is the only place the transcript says which day a row is on`,
          )
        }
        if (!f.spokenText) {
          fail(r.case, 'a folded boundary carries a pause but says nothing to a screen reader')
        }
        // The fold must actually remove the second rule, not hide one behind the
        // first. A boundary that paints a top border is two rows of chrome again.
        if (f.borderTopWidth !== '0px') {
          fail(
            r.case,
            `a folded boundary paints a ${f.borderTopWidth} top border, so the 30h break is a second rule after all`,
          )
        }
      }
      for (const s of r.separators) {
        // THE WORDS ARE GONE, as a box rather than as a string. A text line at
        // this font size is 13-20px and grows with the text scale; a rule is the
        // border and nothing else. The ceiling is 2px so a 1px rule passes and a
        // single line of text cannot, at either scale.
        if (s.h === null || s.h > 2) {
          fail(
            r.case,
            `a separator row measures ${s.h}px tall — that is a line of chrome, not a rule, so the duration text is still being rendered`,
          )
        }
        if (s.ownText !== '') {
          fail(r.case, `a separator row still renders text: ${JSON.stringify(s.ownText)}`)
        }
        // The instant and nothing else. A leftover wrapper is dead markup, and
        // dead markup is how the words come back.
        if (s.elementChildren.join(',') !== 'time') {
          fail(
            r.case,
            `a separator row contains [${s.elementChildren.join(', ')}], expected only the machine-readable instant`,
          )
        }
        // THE LINE IS PAINTED. Unmeasured fails: the border is a `color-mix()`
        // that resolves to `color(srgb …)`, and a parser that cannot read it must
        // say so rather than report a clean ink.
        if (s.borderInkAlpha === null) {
          fail(
            r.case,
            `a separator rule's ink could not be read (border-top colour syntax: ${s.borderInkSyntax ?? 'none'}) — its visibility is unmeasured, not passing`,
          )
        } else if (s.borderInkAlpha <= 0) {
          fail(r.case, `a separator rule is fully transparent (alpha ${s.borderInkAlpha})`)
        }
        if (s.borderTopWidth !== '1px' || s.borderTopStyle !== 'solid') {
          fail(
            r.case,
            `a separator rule's border is ${s.borderTopWidth} ${s.borderTopStyle}, expected 1px solid`,
          )
        }
        // A rule, not a pill: it spans the message rows it divides. The
        // reference is a bubble row's width, not the transcript's — the
        // transcript carries rem padding, so a content-box rule measured against
        // a border-box pane fails at 1.5x and not at 1x, which is a padding
        // measurement wearing a layout claim.
        if (s.rowWidth === null) {
          fail(r.case, 'a separator rule has no message row to measure itself against')
        } else if (s.w !== null && s.w < s.rowWidth * 0.95) {
          fail(
            r.case,
            `a separator rule is ${s.w}px wide beside ${s.rowWidth}px message rows — it does not read as a full-width pause`,
          )
        }
        // …and it is not welded onto the bubbles either side. The transcript is
        // `space-y-1`, so a zero margin is a hairline touching a message.
        if (s.gapAbove === null || s.gapAbove < 4) {
          fail(r.case, `a separator rule sits ${s.gapAbove}px under the message above it`)
        }
        if (s.gapBelow === null || s.gapBelow < 4) {
          fail(r.case, `a separator rule sits ${s.gapBelow}px over the message below it`)
        }
        // A PAUSE A SCREEN READER CAN BE TOLD ABOUT. The words left the pixels,
        // so this name is the only carrier of the fact left. A separator whose
        // duration is thirty hours has to say thirty hours — a rule that is
        // identical at four hours and at thirty is exactly why the name matters.
        if (!s.ariaLabel || !/(hours?|days?)/u.test(s.ariaLabel)) {
          fail(
            r.case,
            `a separator carries no accessible name naming the pause (aria-label: ${JSON.stringify(s.ariaLabel)})`,
          )
        }
        if (s.role !== 'separator') {
          fail(r.case, `a separator row's role is ${JSON.stringify(s.role)}, expected "separator"`)
        }
      }
    }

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


    // === #1917 ===============================================================
    if (r.case.startsWith('jump')) {
      const jump = r.jump
      if (!jump) {
        fail(r.case, 'the jump control did not render')
      } else {
        // The named prohibition, read off the engine's own cascade. A
        // `box-shadow` or a `filter` on the control is the spotlight the ticket
        // asks to drop, and a stylesheet assertion cannot see whether a LATER
        // rule re-introduced one.
        if (jump.noisyBehind.length) {
          fail(
            r.case,
            `#1917 the jump control paints ${jump.noisyBehind.join(', ')} behind the chevron — that is the noisy backdrop the ticket asks to drop`,
          )
        }
        // The target, at BOTH scales. 44px is the phone floor; a `rem` minimum
        // would read 66px at 1.5x and the control would be a different size at
        // each text scale, which is the trap this catches.
        if (r.textScale === 1 && (jump.w < ASKED_HIT_PX || jump.h < ASKED_HIT_PX)) {
          fail(
            r.case,
            `#1917 the jump control is ${jump.w}x${jump.h}px at 1.0x — under the ${ASKED_HIT_PX}px phone floor`,
          )
        }
        if (jump.w < MIN_HIT_PX || jump.h < MIN_HIT_PX) {
          fail(r.case, `#1917 the jump control is ${jump.w}x${jump.h}px — under the ${MIN_HIT_PX}px minimum at ${r.textScale}x`)
        }
        if (!jump.ariaLabel) {
          fail(r.case, '#1917 the jump control has no aria-label — a gradient arrow with no name is a shape')
        }
        if (!jump.focusVisibleMatched) {
          fail(
            r.case,
            '#1917 focusing the jump control did not match :focus-visible, so its ring could not be measured — the claim is unproven, not passing',
          )
        } else if (!jump.focusRing || jump.focusRing.style === 'none' || jump.focusRing.width === '0px') {
          fail(
            r.case,
            `#1917 the focused jump control has no visible ring (outline: ${JSON.stringify(jump.focusRing)})`,
          )
        }
        // The pill's surface: a badge over the transcript inherits whatever is
        // behind it, so the surface has to be opaque enough to be a ground. Read
        // as an ALPHA, not a colour string, because "is it transparent" is the
        // question. A null here FAILS rather than skipping: the previous version
        // of this gate compared `null < 0.9` and read a `color-mix` background —
        // which resolves to `color(srgb …)`, not `rgba()` — as no measurement at
        // all, so a badge on a 4%-transparent pill passed silently.
        if (r.pillSurfaceAlpha === null) {
          fail(
            r.case,
            `#1917 the pill's surface could not be read (background: ${r.newPillBg}) — the badge's legibility is unmeasured, not passing`,
          )
        } else if (r.pillSurfaceAlpha < 0.9) {
          fail(
            r.case,
            `#1917 the pill's surface is ${(r.pillSurfaceAlpha * 100).toFixed(0)}% opaque — the badge inherits the transcript behind it`,
          )
        }
      }
      // The gradient, measured: a mask or paint-server on the glyph, never on the
      // control's own background. The second half is the whole ticket — a
      // gradient behind the arrow is the cone, one layer down.
      if (!r.chevronPaint) {
        fail(r.case, '#1917 the chevron glyph did not render')
      } else {
        const glyph = r.chevronPaint
        const gradientOnGlyph =
          glyph.fillHasPaintServer ||
          glyph.strokeHasPaintServer ||
          /gradient/u.test(glyph.fill) ||
          /gradient/u.test(glyph.stroke) ||
          /gradient/u.test(glyph.maskImage ?? '')
        if (!gradientOnGlyph) {
          fail(
            r.case,
            `#1917 the chevron is painted flat (fill ${glyph.fill}, stroke ${glyph.stroke}, mask ${glyph.maskImage ?? 'none'}) — the ticket asks for a gradient on the arrow`,
          )
        }
        if (glyph.backgroundGradient) {
          fail(
            r.case,
            `#1917 the chevron carries a background gradient (${glyph.backgroundGradient}) — that paints the transcript behind it, which is the cone`,
          )
        }
        if (!glyph.w || glyph.w < 8) {
          fail(r.case, `#1917 the chevron glyph measures ${glyph.w}px wide — too small to read`)
        }
      }
      if (jump && r.controlBackgroundGradient) {
        fail(
          r.case,
          `#1917 the jump control's own background is a gradient (${r.controlBackgroundGradient}) — the cone, one layer down`,
        )
      }
      // …and the badge must survive beside it, not be collided by the glow. A
      // null contrast FAILS: "could not measure" and "measured fine" are not the
      // same answer, and only one of them is allowed to be a pass. The bare
      // chevron has no badge by construction, so the claim is scoped to the pill.
      if (r.chevronBadgeOverlapArea !== null && r.chevronBadgeOverlapArea > 0) {
        fail(
          r.case,
          `#1917 the chevron and the unread badge overlap by ${r.chevronBadgeOverlapArea}px² — the badge is not legible`,
        )
      }
      if (r.hasBadge) {
        if (r.badgeContrast === null) {
          fail(
            r.case,
            `#1917 the badge's contrast could not be measured (colour: ${r.badgeColour}, surface: ${r.newPillBg}) — unmeasured is not passing`,
          )
        } else if (r.badgeContrast < 4.5) {
          fail(
            r.case,
            `#1917 the unread badge's text contrast is ${r.badgeContrast}:1 against its own pill — under 4.5:1`,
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
    // The separator row reports its own numbers: a rule is a 1px box whatever
    // the text scale, and that invariance IS the measurement, so a summary line
    // that printed the jump control's fields for every case would hide it.
    if (r.case.startsWith('separator ')) {
      const rows = (r.separators ?? [])
        .map((s) => `${s.h}px/${s.w}px ink=${s.borderInkAlpha} gaps=${s.gapAbove}/${s.gapBelow}`)
        .join('  ')
      const folded = (r.foldedPauses ?? [])
        .map((f) => `${f.markerKind}+${Math.round(Number(f.pauseMs) / 3600000)}h border=${f.borderTopWidth}`)
        .join('  ')
      console.log(
        `  ${r.case.padEnd(22)} root=${String(r.rootFontSize).padStart(6)}  ` +
          `rules=${r.separatorCount}  ${rows}  folded=[${folded}]`,
      )
      continue
    }
    console.log(
      `  ${r.case.padEnd(22)} root=${String(r.rootFontSize).padStart(6)}  band=${String(r.revealBandPx).padStart(3)}px ` +
        `(${(r.revealBandPctOfPane ?? 0).toFixed(1)}% of pane)  minControl=${r.controlsMinW}x${r.controlsMinH}  ` +
        `chevron/badge=${r.chevronPaint ? `${r.chevronPaint.w}px/${r.badgeContrast}:1` : 'n/a'}`,
    )
  }
}

await main()
