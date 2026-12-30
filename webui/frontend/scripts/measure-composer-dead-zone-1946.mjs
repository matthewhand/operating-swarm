/**
 * #1946 — the composer dead zone on a phone viewport, measured.
 *
 * jsdom has no layout engine: every box in it is zero-sized, so it cannot see
 * that the composer's inner flex row paints its children 89px past the
 * composer's own edge on a 320px viewport, that the mic then leaves the
 * viewport entirely, and that the control painted over the send button is the
 * one a tap actually reaches. Every message sent from a phone was swallowed.
 *
 * So this harness answers it against a REAL browser instead:
 *
 *   1. `vite build` compiles a probe page that mounts the LIVE `ChatBottomDock`
 *      (the same module ChatPage imports, not a copy of its markup) with the
 *      LIVE routing picker factory and the live enhanced input, through the
 *      app's own vite config — so the stylesheet is the same bytes
 *      `npm run build` serves.
 *   2. Chromium loads that build and the harness reads layout boxes, computed
 *      styles and — the decisive one — `document.elementFromPoint`.
 *
 * The jsdom-checkable half of this regression (the flex row's computed
 * `min-width`) lives in `src/features/chat/__tests__/composerDeadZone1946.test.tsx`.
 * This file owns what jsdom cannot: geometry, paint bounds, and hit testing.
 *
 * It also gates the temptation to "harden" the composer with `overflow`
 * containment: the `+` menu and the provider popup escape the composer upward,
 * and this harness measures whether a candidate clip truncates either of them.
 * `OS_PROBE_EXTRA_CSS` injects a candidate declaration into the page so that
 * question can be answered without editing source.
 *
 *   node scripts/measure-composer-dead-zone-1946.mjs     (or: npm run measure:composer-dead-zone)
 *
 * Exits non-zero when a claim regresses.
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
const TMP = join(FRONTEND, '.composer-dead-zone-probe')
const OUT = join(TMP, 'build')

/**
 * The viewport/text cases, each one a claim this bug makes.
 *
 * `rootFontPx` is how a 150% text-size preference is reproduced: the whole
 * composer is rem-based (188 `font-size` declarations, 4 of them px), so
 * scaling the root font size is exactly what a browser's larger default font
 * does to these boxes. It is NOT a device-pixel-ratio change.
 *
 * `draft: false` is the state an operator is in before typing anything: the
 * send button is mounted but disabled (and takes no pointer events). It is the
 * state where the mic's spill has nothing to compete with.
 */
const CASES = [
  { label: 'desktop 1440px · multiline draft · api seat', width: 1440, height: 900, rootFontPx: 16, seat: 'api', openPlus: false, openPicker: false, draft: true, multiline: true },
  { label: 'phone 320px · multiline draft · api seat', width: 320, height: 720, rootFontPx: 16, seat: 'api', openPlus: false, openPicker: false, draft: true, multiline: true },
  { label: 'desktop 1440px · attachment padding · api seat', width: 1440, height: 900, rootFontPx: 16, seat: 'api', openPlus: false, openPicker: false, draft: true, attachment: true },
  { label: 'desktop narrow pane 600px · api seat', width: 1440, height: 900, containerWidth: 600, rootFontPx: 16, seat: 'api', openPlus: false, openPicker: false, draft: true },
  { label: 'desktop narrow pane 420px · api seat', width: 1440, height: 900, containerWidth: 420, rootFontPx: 16, seat: 'api', openPlus: false, openPicker: false, draft: true },
  { label: 'desktop narrow pane 420px · native model selection', width: 1440, height: 900, containerWidth: 420, rootFontPx: 16, seat: 'api', openPlus: false, openPicker: true, draft: true },
  { label: 'desktop narrow pane 420px · Add file chooser', width: 1440, height: 900, containerWidth: 420, rootFontPx: 16, seat: 'api', openPlus: true, openPicker: false, draft: true },
  { label: 'phone 320px · draft · api seat', width: 320, height: 720, rootFontPx: 16, seat: 'api', openPlus: false, openPicker: false, draft: true },
  { label: 'phone 320px · empty · api seat', width: 320, height: 720, rootFontPx: 16, seat: 'api', openPlus: false, openPicker: false, draft: false },
  { label: 'phone 320px · draft · 150% text · api seat', width: 320, height: 720, rootFontPx: 24, seat: 'api', openPlus: false, openPicker: false, draft: true },
  { label: 'phone 320px · draft · cli seat', width: 320, height: 720, rootFontPx: 16, seat: 'cli', openPlus: false, openPicker: false, draft: true },
  { label: 'phone 320px · draft · Add file chooser', width: 320, height: 720, rootFontPx: 16, seat: 'api', openPlus: true, openPicker: false, draft: true },
  // Large text is where a `+` menu stops fitting inside the composer, so this
  // is the case that decides whether horizontal containment may be added to
  // the composer at all.
  { label: 'phone 320px · draft · 150% text · Add file chooser', width: 320, height: 720, rootFontPx: 24, seat: 'api', openPlus: true, openPicker: false, draft: true },
  { label: 'phone 360px · draft · Add file chooser', width: 360, height: 760, rootFontPx: 16, seat: 'api', openPlus: true, openPicker: false, draft: true },
  // The provider popup is the widest thing that escapes the composer upward, so
  // it decides whether horizontal containment can be added to the row at all.
  { label: 'phone 320px · draft · native model selection', width: 320, height: 720, rootFontPx: 16, seat: 'api', openPlus: false, openPicker: true, draft: true },
  { label: 'phone 320px · draft · 150% text · native model selection', width: 320, height: 720, rootFontPx: 24, seat: 'api', openPlus: false, openPicker: true, draft: true },
  // Short phones leave less room ABOVE the composer. Horizontal-only checks
  // miss a back button entirely above y=0 at enlarged text.
  { label: 'short phone 320px · draft · 150% text · native model selection', width: 320, height: 568, rootFontPx: 24, seat: 'api', openPlus: false, openPicker: true, draft: true },
  { label: 'short phone 320px · draft · standard text · native model selection', width: 320, height: 568, rootFontPx: 16, seat: 'api', openPlus: false, openPicker: true, draft: true },
  { label: 'phone 360px · draft · native model selection', width: 360, height: 760, rootFontPx: 16, seat: 'api', openPlus: false, openPicker: true, draft: true },
  { label: 'desktop 1440px · draft · native model selection', width: 1440, height: 900, rootFontPx: 16, seat: 'api', openPlus: false, openPicker: true, draft: true },
  { label: 'laptop 900px · draft · api seat', width: 900, height: 800, rootFontPx: 16, seat: 'api', openPlus: false, openPicker: false, draft: true },
  { label: 'desktop 1440px · draft · api seat', width: 1440, height: 900, rootFontPx: 16, seat: 'api', openPlus: false, openPicker: false, draft: true },
]

/**
 * The probe page. Real `ChatBottomDock`, real `renderRoutingPickerImpl`, real
 * `ChatMessageInput`, real stylesheet. Only the leaves that need a backend
 * (autocomplete fetch, chat socket) are stubbed, and every stub is inert.
 */
const PROBE_TSX = `
import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ArrowUp, Layers, Mic, Paperclip, Plug, Plus, Reply } from 'lucide-react'
// The app's own stylesheet, imported exactly as \`src/main.tsx\` does, so the
// harness measures the compiled rules the browser actually serves.
import '../src/index.css'
import ChatMessageInput from '../src/components/ChatMessageInput'
import ComposerPluginsBadge from '../src/components/ComposerPluginsBadge'
import { ContextUsageBadge } from '../src/components/ContextUsageBadge'
import NavbarRoutingPicker from '../src/components/NavbarRoutingPicker'
import { ChatBottomDock } from '../src/features/chat/ChatBottomDock'
import { renderRoutingPickerImpl } from '../src/features/chat/renderRoutingPicker'
import { composerOptionsForProvider } from '../src/lib/composerSources'
import { apiModelOptionsFromProfiles } from '../src/lib/cliAgentContext'

// No backend in this harness: every fetch resolves to an empty, well-formed
// payload, so the mount is deterministic and no request ever leaves the page.
window.fetch = async (input) => {
  const url = String(input instanceof Request ? input.url : input)
  const body = url.includes('/v1/chat/jobs/')
    ? { jobs: [] }
    : { object: 'list', data: [], results: [], profiles: [] }
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

const params = new URLSearchParams(window.location.search)
const SEAT = params.get('seat') === 'cli' ? 'cli' : 'api'

const PROVIDERS = [
  { id: 'api', label: 'API gateway', kind: 'api', defaultOptionId: 'orchestration' },
  { id: 'cli:grok', label: 'grok', kind: 'cli', defaultOptionId: 'grok-4.6' },
]

const noop = () => undefined

function routingPicker() {
  return renderRoutingPickerImpl({
    NavbarRoutingPicker,
    composerShowProvider: true,
    composerProviders: PROVIDERS,
    composerOptionsForProvider,
    composerSources: {
      api: {
        defaultProfileId: 'orchestration',
        profiles: [
          { id: 'orchestration', label: 'Orchestration' },
          ...Array.from({ length: 12 }, (_, i) => ({ id: 'model-' + i, label: 'Model ' + i })),
        ],
      },
    },
    companyRouteSource: '',
    allPaletteAgents: [{ id: 'codey', label: 'Codey', kind: 'api' }],
    apiModelOptionsFromProfiles,
    capabilityCatalog: {},
    persistAgentDropdownChoice: noop,
    setComposerSessionsOpen: noop,
    openSettingsSheet: noop,
    onNavigateAgent: noop,
    onProviderReconfigure: noop,
    warnBeforeEngineSwitch: noop,
    persistedDropdown: {},
    foreignModelIds: [],
    isApiAgent: SEAT === 'api',
    isCliAgent: SEAT === 'cli',
    llmProfilesQuery: {
      data: { profiles: [], default_llm_profile: 'orchestration' },
      isFetching: false,
      isPending: false,
    },
    selectedModelId: 'orchestration',
    apiChoices: [
      { id: 'orchestration', label: 'Orchestration' },
      { id: 'model-1', label: 'Model 1' },
    ],
    discoveredClis: ['codex'],
    availableCliModels: ['grok-4.6', 'grok-4.5'],
    currentCli: 'codex',
    currentCliModel: 'grok-4.6',
    cliModelsQuery: { isFetching: false, isPending: false },
    applyApiRoutingChange: (...args) => { window.probeRoutingChoice = JSON.stringify(args) },
    applyCliRoutingChange: noop,
  })
}

function Probe() {
  const [plusOpen, setPlusOpen] = useState(params.get('plus') === '1')
  return (
    <div className="os-chat flex h-screen min-h-0 w-full flex-col bg-base-100 text-base-content" data-theme="dark">
      {/* A full-height transcript, so the dock is where it is in the app: at
          the bottom of the viewport. The native model selections UPWARD out of the
          composer, so a probe that parked the composer at the top of the page
          would measure an off-screen popup that no operator ever sees. */}
      <div className="os-chat-transcript flex-1 overflow-y-auto px-2 py-3">
        {Array.from({ length: 12 }, (_, i) => (
          <p key={i} className="py-1">transcript message {i}</p>
        ))}
      </div>
      <ChatBottomDock
        ArrowUp={ArrowUp}
        Layers={Layers}
        Mic={Mic}
        Paperclip={Paperclip}
        Plug={Plug}
        Plus={Plus}
        Reply={Reply}
        ChatMessageInput={ChatMessageInput}
        ComposerAttachChips={() => null}
        ComposerPluginsBadge={ComposerPluginsBadge}
        ComposerSlashPopup={() => null}
        ContextUsageBadge={ContextUsageBadge}
        QueuedSendPane={() => null}
        SuggestionChips={() => null}
        addToast={noop}
        authRejected={false}
        status="open"
        chipsDisabled={false}
        chooseSuggestion={noop}
        composerDragOver={false}
        composerMenu={{ addFiles: { enabled: true, reason: '' }, compact: { enabled: false, reason: '' }, plugins: { enabled: SEAT === 'api', reason: '' } }}
        composerPlaceholder="Message"
        composerRef={{ current: null }}
        composerWrapRef={{ current: null }}
        contextUsage={SEAT === 'api' ? {
          type: 'context_usage',
          conversation_id: 'probe',
          agent_id: 'codey',
          tokens: 16500,
          window: 128000,
          pct: 13,
          estimate: true,
          last_output: 1800,
          breakdown: { messages: 1, summaries: 0, system: 0, tools: 0 },
        } : null}
        backgroundJobProps={{
          conversationId: 'probe',
          enabled: true,
          reason: '',
          draft: '',
          blocked: false,
          prepare: () => null,
          onAccepted: noop,
          onTerminal: noop,
        }}
        conversationId="probe"
        demoChips={[]}
        describeSpeechPath={() => 'stt'}
        enqueueComposerFiles={noop}
        fileInputRef={{ current: null }}
        filesFromList={() => []}
        filteredSlashItems={[]}
        generationIsInFlight={() => false}
        handleCompact={noop}
        handleComposerDragEnter={noop}
        handleComposerDragLeave={noop}
        handleComposerDragOver={noop}
        handleComposerDrop={noop}
        handleComposerCompositionStart={noop}
        handleComposerCompositionEnd={noop}
        handleComposerKeyDown={noop}
        handleComposerPaste={noop}
        handleInputChange={noop}
        handleMic={noop}
        handleMicPointerDown={noop}
        handleMicPointerUp={noop}
        handleMicPointerCancel={noop}
        voiceNoteRecording={false}
        voiceNoteOffer={null}
        sendVoiceNote={noop}
        cancelVoiceNote={noop}
        chooseVoiceNoteTranscription={noop}
        handleSelectSlashItem={noop}
        handleSend={noop}
        hasSendableDraft={params.get('draft') !== '0'}
        input={params.get('draft') === '0' ? '' : params.has('multiline') ? ['First line', 'Second line', 'Third line'].join(String.fromCharCode(10)) : 'hello'}
        isApiAgent={SEAT === 'api'}
        isSlashOpen={false}
        messages={[]}
        onSendNow={noop}
        onSendQueuedImmediately={noop}
        pendingAttachments={params.has('attachment') ? [{ id: 'fixture', name: 'Example.txt' }] : []}
        pluginsPanelOpen={false}
        plusOpen={plusOpen}
        plusRef={{ current: null }}
        queued={{ rows: [] }}
        queuedPaneMaxHeightPx={() => 320}
        recentSlashIds={[]}
        removeAttachment={noop}
        renderRoutingPicker={routingPicker}
        replyTarget={null}
        selectedBlueprint="codey"
        sendNowHint={false}
        setInput={noop}
        setPluginsPanelOpen={noop}
        setPlusOpen={setPlusOpen}
        setQueuedHoldIds={noop}
        setReplyTarget={noop}
        setSlashSelectedIndex={noop}
        setTokenDiagOpen={noop}
        showContextUsage={SEAT === 'api'}
        showDemoChips={false}
        showSuggestionChips={false}
        slashQuery=""
        slashSelectedIndex={0}
        sttListening={false}
        sttPathUsed={null}
        suggestionChips={[]}
        transcriptHeightPx={600}
        activeChatAgentId="codey"
        bottomDockRef={{ current: null }}
      />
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
<html data-theme="dark">
  <head>
    <meta charset="utf-8" />
    <title>composer dead zone probe</title>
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
 * Read the layout / paint facts out of the live page. Runs INSIDE the page:
 * `document.elementFromPoint` is the browser's own hit test, which is the
 * only thing that can answer "who receives the tap".
 */
const MEASURE = () => {
  const composer = document.querySelector('.os-composer')
  const row = document.querySelector('[data-testid="composer-input-row"]')
  const plus = document.querySelector('[data-testid="composer-plus-button"]')
  const mic = document.querySelector('[data-testid="composer-mic"]')
  const send = document.querySelector('.os-composer__send')
  const textarea = document.querySelector('textarea.os-composer__input')
  const menu = document.querySelector('.os-plus-menu')
  const pickerPopup = document.querySelector('[data-testid="composer-picker"]')
  const firstModel = pickerPopup?.querySelector('[data-row-kind="option"]')
  const pickerBack = pickerPopup?.querySelector('[data-testid="composer-picker-breadcrumb-back"]')
  const pickerInput = pickerPopup?.querySelector('[data-testid="composer-picker-input"]')
  const pickerList = pickerPopup?.querySelector('[data-testid="composer-picker-list"]')
  const memoryControl = document.querySelector('[data-testid="composer-memory-btn"]')
  const draft = document.querySelector('.os-composer__draft')
  const composerRow = document.querySelector('.os-composer-row')
  const pluginControl = document.querySelector('[data-testid="composer-plugins-badge"]')
  const tokenControl = document.querySelector('[data-testid="context-usage-badge"]')
  const jobsControl = document.querySelector('[data-testid="background-work-toggle"]')
  const pickPill = document.querySelector('.os-composer select[aria-label="Model"]')

  const rect = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return {
      x: +r.x.toFixed(2),
      y: +r.y.toFixed(2),
      right: +r.right.toFixed(2),
      bottom: +r.bottom.toFixed(2),
      w: +r.width.toFixed(2),
      h: +r.height.toFixed(2),
    }
  }

  /**
   * Name the CONTROL that received the tap: climb to the nearest ancestor that
   * carries a test id or an accessible name. An `<svg>`/`<path>` inside a button
   * is not a different target — the click still belongs to the button, and a
   * harness that calls it a different target reports a bug that is not there.
   */
  const describe = (el) => {
    if (!el) return null
    for (let node = el; node && node !== document.body; node = node.parentElement) {
      const testid = node.getAttribute && node.getAttribute('data-testid')
      if (testid) return 'testid:' + testid
      const label = node.getAttribute && node.getAttribute('aria-label')
      if (label) return 'aria-label:' + label
      const tag = node.tagName.toLowerCase()
      if (tag === 'textarea') return 'textarea'
      if (tag === 'input') return 'input:' + (node.getAttribute('type') || 'text')
    }
    return el.tagName ? el.tagName.toLowerCase() : null
  }

  /* ── Ownership, which is the claim; naming, which is only the diagnosis ──
     `describe` above answers "WHICH control" by climbing to the first
     `data-testid` and then the first `aria-label`. That is a NAME, and a name is
     a proxy: the send button carries BOTH (`data-testid="composer-send"` and
     `aria-label="Send"`), so `describe` names it `testid:composer-send` and a
     gate comparing that against the literal `'aria-label:Send'` reports a
     perfectly working send button as swallowed on every single case. Which
     identifier happens to come first in that helper is not a property of the
     layout, and pinning it is how a gate ends up asserting a string.

     So the claims below are decided by IDENTITY -- is the element the browser
     hands this point the control, or inside it -- and the names ride along only
     so a failure says which control it actually reached. Adding, renaming or
     reordering an identifier then cannot turn a green case red. */
  const ownsAt = (control, x, y) => {
    if (!control) return false
    const found = document.elementFromPoint(x, y)
    return Boolean(found && (found === control || control.contains(found)))
  }
  /** Does a control win its OWN centre? */
  const ownsCentre = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    if (!r.width || !r.height) return null
    return ownsAt(el, r.x + r.width / 2, r.y + r.height / 2)
  }
  /** Every sample across a control's own width, 1px inset, as ownership. */
  const ownsAcross = (el, steps = 7) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    if (r.width < 2) return null
    const out = []
    for (let i = 0; i < steps; i += 1) {
      const x = r.x + 1 + ((r.width - 2) * i) / (steps - 1)
      out.push(ownsAt(el, x, r.y + r.height / 2))
    }
    return out
  }

  /** The browser's own hit test at an absolute point. */
  const hitAt = (x, y) => {
    const found = document.elementFromPoint(x, y)
    return found ? describe(found) : null
  }

  /** The browser's own hit test at an element's centre. */
  const hitCentre = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    if (!r.width || !r.height) return null
    return hitAt(r.x + r.width / 2, r.y + r.height / 2)
  }

  /** Samples across a horizontal band, at an element's vertical centre. */
  const hitBand = (el, fromX, toX, steps = 9) => {
    if (!el) return []
    const r = el.getBoundingClientRect()
    const y = r.y + r.height / 2
    const out = []
    for (let i = 0; i < steps; i += 1) {
      const x = fromX + ((toX - fromX) * i) / (steps - 1)
      out.push({ x: +x.toFixed(2), hit: hitAt(x, y) })
    }
    return out
  }

  /**
   * Samples across an element's own width, INSET by 1px at each end.
   *
   * A sample taken exactly on a box edge belongs to the neighbour, not the box:
   * `elementFromPoint` at `rect.right` reports whatever is next door, which
   * would report a phantom overlap at every boundary.
   */
  const hitAcross = (el, steps = 7) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    if (r.width < 2) return null
    const out = []
    for (let i = 0; i < steps; i += 1) {
      const x = r.x + 1 + ((r.width - 2) * i) / (steps - 1)
      out.push(hitAt(x, r.y + r.height / 2))
    }
    return out
  }

  const composerBox = composer?.getBoundingClientRect() ?? null
  const composerStyle = composer ? getComputedStyle(composer) : null
  // The composer's CONTENT right edge: a control may sit flush against the
  // padding, but nothing may paint past it.
  const contentRight = composerBox
    ? composerBox.right -
      parseFloat(composerStyle.paddingRight) -
      parseFloat(composerStyle.borderRightWidth || '0')
    : 0

  const past = (el) => {
    if (!el || !composerBox) return null
    const r = el.getBoundingClientRect()
    return +(r.right - contentRight).toFixed(2)
  }

  /**
   * Is an absolutely-positioned overlay fully visible, or clipped away?
   *
   * Clipping by an ancestor removes the clipped subtree from hit testing
   * entirely, so the browser's own hit test is the detector. Samples that land
   * OUTSIDE the viewport are skipped and counted separately: a popup anchored
   * past the viewport edge is a positioning question, not containment, and
   * `elementFromPoint` answers `null` there whether or not anything clips it.
   */
  const overlayClip = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    if (!r.width || !r.height) return null
    const samples = []
    let allInside = true
    for (let i = 0; i < 7; i += 1) {
      const x = r.x + 1 + ((r.width - 2) * i) / 6
      const y = r.y + r.height / 2
      const inViewport = x >= 0 && x <= window.innerWidth && y >= 0 && y <= window.innerHeight
      const found = inViewport ? document.elementFromPoint(x, y) : null
      if (!inViewport) {
        samples.push({ hit: 'outside the viewport', insideOverlay: null })
        continue
      }
      const inside = Boolean(found && el.contains(found))
      if (!inside) allInside = false
      samples.push({ hit: describe(found), insideOverlay: inside })
    }
    const inViewportSamples = samples.filter((s) => s.insideOverlay !== null)
    return {
      rect: rect(el),
      samples,
      offViewport: inViewportSamples.length !== samples.length,
      allHitsOverlay: inViewportSamples.every((s) => s.insideOverlay),
    }
  }

  return {
    viewport: { w: window.innerWidth, h: window.innerHeight, rootFontPx: parseFloat(getComputedStyle(document.documentElement).fontSize) },
    composerRow: rect(composerRow),
    draft: rect(draft),
    pageScrollWidth: document.documentElement.scrollWidth,
    composer: composerBox
      ? { rect: rect(composer), clientWidth: composer.clientWidth, scrollWidth: composer.scrollWidth }
      : null,
    row: row
      ? {
          rect: rect(row),
          computedMinWidth: getComputedStyle(row).minWidth,
          computedFlex: getComputedStyle(row).flex,
          pastContentEdge: past(row),
        }
      : null,
    apiTools: {
      expanded: composer?.classList.contains('os-composer--api') ?? false,
      memory: memoryControl ? { rect: rect(memoryControl), inComposer: composer?.contains(memoryControl), hit: ownsCentre(memoryControl) } : null,
      plugin: pluginControl ? { rect: rect(pluginControl), inComposer: composer?.contains(pluginControl), hit: ownsCentre(pluginControl) } : null,
      token: tokenControl ? { rect: rect(tokenControl), inComposer: composer?.contains(tokenControl), hit: ownsCentre(tokenControl) } : null,
      jobs: jobsControl ? { rect: rect(jobsControl), inComposer: composer?.contains(jobsControl), hit: ownsCentre(jobsControl) } : null,
    },
    children: {
      plus: plus ? { rect: rect(plus), pastContentEdge: past(plus) } : null,
      textarea: textarea ? { rect: rect(textarea), pastContentEdge: past(textarea) } : null,
      picker: pickPill ? { rect: rect(pickPill), pastContentEdge: past(pickPill) } : null,
      mic: mic ? { rect: rect(mic), pastContentEdge: past(mic) } : null,
      jobs: jobsControl ? { rect: rect(jobsControl), pastContentEdge: past(jobsControl) } : null,
    },
    send: send
      ? {
          rect: rect(send),
          pastContentEdge: past(send),
          // The idle send is `disabled` and `pointer-events: none` by design
          // (#1070), so it wins no hit test while idle. That is the affordance
          // working, not a dead zone.
          hitsSelf: getComputedStyle(send).pointerEvents !== 'none' && !send.disabled,
        }
      : null,
    // The claims: does this control win its own centre? Naming follows for the
    // diagnosis only.
    sendOwnsCentre: ownsCentre(send),
    micOwnsCentre: ownsCentre(mic),
    plusOwnsCentre: ownsCentre(plus),
    textareaOwnsCentre: ownsCentre(textarea),
    sendOwnsBox: ownsAcross(send),
    hitSendCentre: hitCentre(send),
    hitMicCentre: hitCentre(mic),
    hitPlusCentre: hitCentre(plus),
    hitTextareaCentre: hitCentre(textarea),
    hitPickerCentre: hitCentre(pickPill),
    // The whole band from the composer's content edge to the send button's
    // right edge — the strip where a dead zone hides.
    hitBand: hitBand(send, composerBox ? contentRight : 0, send ? send.getBoundingClientRect().right : 0),
    // Every sample across the send button's OWN box. Anything other than the
    // send control here is a control painted over it: a tap aimed at send
    // goes somewhere else.
    sendBoxHits: hitAcross(send),
    overlays: {
      plusMenu: overlayClip(menu),
      providerPopup: overlayClip(pickerPopup),
    },
    providerControls: {
      model: firstModel ? { rect: rect(firstModel), ownsCentre: ownsCentre(firstModel) } : null,
      back: pickerBack ? { rect: rect(pickerBack), ownsCentre: ownsCentre(pickerBack) } : null,
      input: pickerInput ? { rect: rect(pickerInput), ownsCentre: ownsCentre(pickerInput) } : null,
      list: pickerList ? {
        rect: rect(pickerList),
        scrollHeight: pickerList.scrollHeight,
        clientHeight: pickerList.clientHeight,
      } : null,
    },
  }
}

async function main() {
  rmSync(TMP, { recursive: true, force: true })
  mkdirSync(TMP, { recursive: true })
  writeFileSync(join(TMP, 'probe.tsx'), PROBE_TSX)
  writeFileSync(join(TMP, 'index.html'), PROBE_HTML)
  // Iteration aid: `OS_PROBE_SKIP_BUILD=1` reuses an existing probe build
  // instead of paying the ~2min compile on every run. Never set it for a gate
  // run — a stale build would measure stale source.
  if (process.env.OS_PROBE_SKIP_BUILD === '1' && existsSync(join(OUT, '.composer-dead-zone-probe', 'index.html'))) {
    console.error('reusing the existing probe build (OS_PROBE_SKIP_BUILD=1)')
  } else {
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
        // Unminified on purpose: a harness failure must print a readable stack,
        // not `c is not a function at index-abc123.js:2:63135`.
        minify: false,
        rollupOptions: { input: join(TMP, 'index.html') },
      },
    })
  }
  const served = join(OUT, '.composer-dead-zone-probe')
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
      // #1806 made the send affordance a per-tier preference
      // (`DEFAULT_SEND_BUTTON_TIERS`: touch tiers visible, desktop hidden
      // because Enter sends there), so whether the painted `.os-composer__send`
      // exists at all now depends on the viewport WIDTH this harness sweeps. At
      // the desktop tier it is off, and `ChatBottomDock` then mounts an `sr-only`
      // submit in its place -- so the element this harness has always blocked on
      // does not exist in the document at all, and `waitForSelector` stood in a
      // 30s timeout for a result it could never produce.
      //
      // The pref is therefore PINNED here rather than inherited, and that is the
      // second of two reasons. The first is that the painted send button is the
      // configuration under test: it is the one that puts a control in the row,
      // on the widest row, on the tier where the row is widest. The second is
      // that a gate must not depend on a default it does not name -- inheriting
      // is exactly how this harness went red on the day it landed, one commit
      // after the tier axis landed under it.
      //
      // This runs as an INIT script, so the value is in place before any app
      // module reads it: `ChatBottomDock` resolves the pref in a `useState`
      // initialiser on first render, so setting it after mount is too late.
      await page.addInitScript(
        (pref) => window.localStorage.setItem('os.composerSendButtonTiers', pref),
        JSON.stringify({ mobile: true, tablet: true, desktop: true }),
      )
      const errors = []
      page.on('pageerror', (e) => errors.push(String(e)))
      page.on('console', (msg) => {
        if (msg.type() === 'error') errors.push(`console: ${msg.text()}`)
      })
      await page.goto(
        `http://127.0.0.1:${port}/.composer-dead-zone-probe/index.html?seat=${c.seat}${c.draft ? '' : '&draft=0'}${c.openPlus ? '&plus=1' : ''}${c.multiline ? '&multiline=1' : ''}${c.attachment ? '&attachment=1' : ''}`,
        { waitUntil: 'networkidle' },
      )
      try {
        await page.waitForSelector('[data-testid="composer-input-row"]')
      } catch {
        errors.push(`composer never mounted; body: ${(await page.content()).slice(0, 800)}`)
        results.push({ case: c.label, mountFailed: true, pageErrors: errors })
        await page.close()
        continue
      }
      // Fail CLOSED if the pinned pref did not produce a painted control. A
      // measurement gate that measures nothing is the failure mode this file
      // exists to prevent, so "the subject is missing" is a failure with the
      // reason attached -- never a skip, and never a 30s timeout standing in
      // for an answer.
      try {
        await page.waitForSelector('.os-composer__send')
      } catch {
        errors.push(
          `the pinned per-tier send pref did not paint a send control at ${c.width}px: ` +
            (await page.evaluate(() =>
              JSON.stringify({
                tierPref: window.localStorage.getItem('os.composerSendButtonTiers'),
                painted: !!document.querySelector('.os-composer__send'),
                clippedSubmit: !!document.querySelector('[data-testid="composer-send-sr-only"]'),
                sendNow: !!document.querySelector('[data-testid="composer-send-now"]'),
              }),
            )),
        )
        results.push({ case: c.label, mountFailed: true, pageErrors: errors })
        await page.close()
        continue
      }
      // A 150% text preference is a root font-size change in a rem layout.
      if (c.rootFontPx !== 16) {
        await page.addStyleTag({ content: `html { font-size: ${c.rootFontPx}px !important; }` })
      }
      // Experiment hook: inject a candidate declaration without editing source,
      // so a containment STRATEGY can be chosen from measurements rather than
      // from a guess about what `overflow` does to an upward-escaping menu.
      if (process.env.OS_PROBE_EXTRA_CSS) {
        await page.addStyleTag({ content: process.env.OS_PROBE_EXTRA_CSS })
      }
      if (c.containerWidth) {
        await page.addStyleTag({ content: `.os-chat-bottom-dock { width: ${c.containerWidth}px; max-width: 100%; }` })
      }
      if (c.openPlus) {
        try {
          await Promise.all([
            page.waitForEvent('filechooser', { timeout: 3000 }),
            page.getByTestId('composer-plus-button').click({ timeout: 3000 }),
          ])
        } catch (error) {
          errors.push('Add did not open the native file picker: ' + String(error).split('\n')[0])
        }
      }
      if (c.openPicker) {
        try {
          await page.getByRole('combobox', { name: 'Model' }).selectOption('model-1', { timeout: 3000 })
          if (!await page.evaluate(() => JSON.parse(window.probeRoutingChoice || '[{}]')[0].profileId === 'model-1')) {
            errors.push('model activation did not reach the selected route')
          }
        } catch (error) {
          errors.push('native model choice inaccessible: ' + String(error).split('\n')[0])
        }
      }
      await page.waitForTimeout(250)
      const measurement = await page.evaluate(MEASURE)
      if (process.env.OS_COMPOSER_SCREENSHOT_DIR) {
        mkdirSync(process.env.OS_COMPOSER_SCREENSHOT_DIR, { recursive: true })
        const path = join(process.env.OS_COMPOSER_SCREENSHOT_DIR, c.label.replace(/[^a-z0-9]+/gi, '-').toLowerCase() + '.png')
        if (c.openPlus || c.openPicker) await page.screenshot({ path })
        else await page.locator('.os-composer-row').screenshot({ path })
      }
      results.push({ case: c.label, seat: c.seat, ...measurement, pageErrors: errors })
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
    if (r.mountFailed) continue
    if (!r.composer || !r.row || !r.send) {
      fail(r.case, 'the composer did not mount (composer/row/send missing)')
      continue
    }
    // The API composer has a persistent plugin control and a context meter
    // inside its expanded pill. CLI seats keep their compact single row.
    if (r.seat === 'api') {
      if (!r.apiTools?.expanded || !r.apiTools.plugin?.inComposer || !r.apiTools.token?.inComposer) {
        fail(r.case, 'API composer missing integrated plugin and token controls')
      }
      for (const [name, control] of Object.entries({ plugin: r.apiTools.plugin, memory: r.apiTools.memory, token: r.apiTools.token })) {
        if (!control || !control.hit || control.rect.x < -0.5 || control.rect.right > r.viewport.w + 0.5) {
          fail(r.case, `API ${name} control is obscured or outside the viewport`)
        }
      }
    } else if (r.apiTools?.expanded || r.apiTools?.plugin || r.apiTools?.token) {
      fail(r.case, 'CLI seat unexpectedly received the expanded API toolbar')
    }
    if (r.seat === 'api') {
      const mid = (box) => box.y + box.h / 2
      const plus = r.children.plus?.rect
      const plugin = r.apiTools.plugin?.rect
      const memory = r.apiTools.memory?.rect
      if (!plus || !plugin || !memory) {
        fail(r.case, 'API capability toolbar is missing Add, Plugins or Memories')
      } else {
        if (Math.abs(mid(plus) - mid(plugin)) > 1 || Math.abs(mid(plus) - mid(memory)) > 1) {
          fail(r.case, 'plus, Plugins and Memories do not share one toolbar baseline')
        }
        const jobs = r.apiTools.jobs?.rect
        if (plus.right > plugin.x + 1 || plugin.right > memory.x + 1 || (jobs && memory.right > jobs.x + 1)) {
          fail(r.case, 'adjacent capability controls overlap')
        }
        if (plugin.x - plus.right > r.viewport.rootFontPx * 0.45 + 1 || memory.x - plugin.right > r.viewport.rootFontPx * 0.45 + 1) {
          fail(r.case, 'capability toolbar has an unexplained horizontal gap')
        }
      }
      const mic = r.children.mic?.rect
      if (!r.draft || !mic || Math.abs(r.draft.x - r.row.rect.x) > 1 ||
          r.draft.right > mic.x + 1 || Math.abs(r.send.rect.right - r.row.rect.right) > 1) {
        fail(r.case, 'draft and controls do not fill the input line')
      }
      if (mic && Math.abs(mid(r.send.rect) - mid(mic)) > 1) {
        fail(r.case, 'Send and the microphone do not share the input baseline')
      }
      if (!r.apiTools.jobs?.inComposer || !r.apiTools.jobs.hit ||
          (plus && Math.abs(mid(plus) - mid(r.apiTools.jobs.rect)) > 1)) {
        fail(r.case, 'Background Work is not reachable on the capability toolbar')
      }
    } else if (r.apiTools?.jobs) {
      fail(r.case, 'CLI seat unexpectedly includes Background Work')
    }
    if (r.apiTools?.expanded && r.hitPickerCentre && /background-work|composer-plugins-badge/.test(String(r.hitPickerCentre))) {
      fail(r.case, `the routing chip's centre hit-tests to ${r.hitPickerCentre}`)
    }
    if (r.apiTools?.token && r.composer?.rect) {
      const tokenBox = r.apiTools.token.rect
      const box = r.composer.rect
      if (tokenBox.x < box.x - 0.5 || tokenBox.right > box.right + 0.5) {
        fail(
          r.case,
          `token meter paints outside the composer (${tokenBox.x}…${tokenBox.right} vs composer ${box.x}…${box.right})`,
        )
      }
    }
    const popup = r.overlays?.providerPopup
    if (popup?.rect && r.composer?.rect && popup.rect.bottom > r.composer.rect.y + 1) {
      fail(
        r.case,
        `provider popup covers the composer (popup bottom ${popup.rect.bottom}, composer top ${r.composer.rect.y})`,
      )
    }
    if (popup?.rect && (popup.rect.y < -0.5 || popup.rect.bottom > r.viewport.h + 0.5)) {
      fail(r.case, `provider popup leaves vertical viewport (${popup.rect.y}…${popup.rect.bottom} vs ${r.viewport.h}px)`)
    }
    // A popup is not accessible merely because its horizontal midline still
    // hit-tests. Ensure a model row and search are fully on-screen and
    // win their own centres (not covered by the transcript or another control).
    if (popup?.rect) {
      for (const [name, control] of Object.entries({
        'model-choice': r.providerControls?.model,
        'provider-search': r.providerControls?.input,
      })) {
        if (!control || !control.rect) {
          fail(r.case, `open provider popup is missing its ${name} control`)
          continue
        }
        const b = control.rect
        if (b.x < -0.5 || b.right > r.viewport.w + 0.5 ||
            b.y < -0.5 || b.bottom > r.viewport.h + 0.5 || !control.ownsCentre) {
          fail(r.case, `${name} is offscreen or cannot receive taps (rect ${JSON.stringify(b)}, ownsCentre=${control.ownsCentre})`)
        }
      }
    }
    if (popup?.rect && r.viewport.h <= 600 && r.viewport.rootFontPx >= 24) {
      const list = r.providerControls?.list
      if (!list || list.clientHeight < 1 || list.scrollHeight <= list.clientHeight) {
        fail(r.case, 'short-screen enlarged-text provider list did not get a scrollable area')
      }
    }
    if (popup?.rect && (popup.rect.x < -0.5 || popup.rect.right > r.viewport.w + 0.5)) {
      fail(
        r.case,
        `provider popup leaves the viewport (${popup.rect.x}…${popup.rect.right} vs ${r.viewport.w}px)`,
      )
    }
    // 1. THE BUG. An ENABLED send button's own centre must reach the send
    //    button. A hit anywhere else means another control swallows the tap.
    //    The idle send is `disabled` and `pointer-events: none` by design
    //    (#1070), so it takes no hit at all while idle — that is the
    //    affordance working, not a dead zone, and it is asserted the other way
    //    round below.
    const sendEnabled = r.send.hitsSelf !== false
    if (sendEnabled && r.sendOwnsCentre === false) {
      fail(
        r.case,
        `the send button's centre hit-tests to ${r.hitSendCentre} — the send never fires on a tap there`,
      )
    }
    if (!sendEnabled) {
      // While idle the send must be inert AND still on screen: a control that
      // takes pointer events while disabled would be a new dead zone, and one
      // pushed off the viewport would be unreachable by keyboard.
      if (r.sendOwnsBox?.some(Boolean)) {
        fail(
          r.case,
          `the idle send takes pointer events (hits: ${r.sendBoxHits.join(' | ')}) — it must be inert until there is a draft`,
        )
      }
      if (r.send.rect.x < 0 || r.send.rect.right > r.viewport.w + 0.5) {
        fail(r.case, `the idle send spans ${r.send.rect.x}…${r.send.rect.right} outside the ${r.viewport.w}px viewport`)
      }
    }
    // 2. The inner row must be a shrinkable bound: its used width may not
    //    exceed the composer's content box.
    if (r.row.pastContentEdge > 0.5) {
      fail(
        r.case,
        `the input row paints ${r.row.pastContentEdge}px past the composer's content edge (computed min-width: ${r.row.computedMinWidth})`,
      )
    }
    // 3. Nothing else may paint past the composer's edge either.
    for (const [what, child] of Object.entries(r.children)) {
      if (child && child.pastContentEdge > 0.5) {
        fail(r.case, `the ${what} paints ${child.pastContentEdge}px past the composer's content edge`)
      }
    }
    // 4. Nothing may become unreachable: every composer control sits inside
    //    the viewport, so it is tappable and focusable.
    for (const [what, child] of Object.entries(r.children)) {
      if (!child) continue
      if (child.rect.x < -0.5 || child.rect.right > r.viewport.w + 0.5) {
        fail(
          r.case,
          `the ${what} spans ${child.rect.x}…${child.rect.right} outside the ${r.viewport.w}px viewport — untappable`,
        )
      }
    }
    // Icon buttons are 2.25rem. A flex item whose only content is the glyph
    // shrinks to that glyph when a neighbouring wrapper will not, and the
    // microphone becomes a 16px sliver on the compact CLI row.
    const iconFloor = r.viewport.rootFontPx * 2.25 - 1
    for (const what of ['plus', 'mic', 'jobs']) {
      const child = r.children[what]
      if (!child) continue
      if (child.rect.w + 0.5 < iconFloor) {
        fail(
          r.case,
          `the ${what} is ${child.rect.w}px wide, under the 2.25rem icon floor (${iconFloor.toFixed(1)}px)`,
        )
      }
    }
    // 5. The page itself must not scroll horizontally.
    if (r.pageScrollWidth > r.viewport.w + 1) {
      fail(r.case, `the document scrolls horizontally (scrollWidth ${r.pageScrollWidth} > ${r.viewport.w})`)
    }
    // 6. Each control must win its own centre, so no sibling covers another.
    for (const [what, owns, hit] of [
      ['mic', r.micOwnsCentre, r.hitMicCentre],
      ['plus', r.plusOwnsCentre, r.hitPlusCentre],
      ['textarea', r.textareaOwnsCentre, r.hitTextareaCentre],
    ]) {
      if (owns === null) continue
      if (!owns) fail(r.case, `the ${what}'s centre hit-tests to ${hit}, not itself`)
    }
    // 6b. No control may be painted over the send button's own box, and the
    //     send button must own its centre. A strip where another control wins
    //     is the dead zone: the tap never reaches the send.
    //
    //     The idle send is `disabled` and takes no pointer events by design
    //     (#1070), so it cannot win a hit test at all — that is the affordance
    //     working, not a dead zone. Its box must still be on screen and inside
    //     the composer row; what it must never do is cover another control.
    const sendDisabled = !sendEnabled
    if (r.sendOwnsBox && !sendDisabled) {
      if (!r.sendOwnsBox[Math.floor(r.sendOwnsBox.length / 2)]) {
        const centreHit = r.sendBoxHits[Math.floor(r.sendBoxHits.length / 2)]
        fail(r.case, `the send button's centre hit-tests to ${centreHit} — a tap aimed at send goes elsewhere`)
      }
      const stolen = r.sendBoxHits.filter((_, i) => r.sendOwnsBox[i] === false)
      if (stolen.length) {
        fail(
          r.case,
          `another control is painted over the send button's box (${stolen.join(' | ')}) — a tap aimed at send goes elsewhere`,
        )
      }
    }
    // 7. An open `+` menu or provider popup must not be clipped by any
    //    containment added to the composer. Clipping removes it from hit
    //    testing, which makes every item inside it unreachable.
    for (const [what, overlay] of Object.entries(r.overlays)) {
      if (overlay && !overlay.allHitsOverlay) {
        fail(
          r.case,
          `the open ${what} is clipped (hits across its box: ${overlay.samples
            .map((s) => `${s.hit}:${s.insideOverlay}`)
            .join(' | ')})`,
        )
      }
    }
  }

  if (failures.length) {
    console.error('\nFAIL')
    for (const line of failures) console.error(`  - ${line}`)
    process.exitCode = 1
  } else {
    console.log(
      `\nPASS: ${results.length} composer cases; full-width drafts, aligned capability and Send controls, contained hit areas, and unclipped menus.`,
    )
  }
}

try {
  await main()
} finally {
  // Never leave a probe build behind for another agent to trip over — unless
  // this run was told to reuse one, in which case the build IS the cache.
  if (process.env.OS_PROBE_SKIP_BUILD !== '1') rmSync(TMP, { recursive: true, force: true })
}
