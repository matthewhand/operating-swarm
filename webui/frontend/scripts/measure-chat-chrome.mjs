/**
 * #1719 / #1724 — the floating agent pill vs. the chat transcript, measured.
 *
 * jsdom has no layout engine and no compositor, so it cannot answer "what
 * paints on top" or "what receives the pointer at these coordinates" — which
 * is the entire subject of #1719. This harness answers both against a REAL
 * build:
 *
 *   1. `vite build` compiles a probe page that mounts the LIVE `ChatHeader`
 *      (the same module ChatPage imports, not a copy of its markup) plus the
 *      transcript sibling ChatPage renders under it. The app's own
 *      `vite.config.ts` supplies the React + Tailwind + daisyUI pipeline, so
 *      the stylesheet is the same bytes `npm run build` serves.
 *   2. Chromium loads that build and the harness reads layout boxes, computed
 *      styles and — the decisive one — `document.elementFromPoint`.
 *
 * Every case is read TWICE: once at rest, and once with the pointer on the
 * pill. The two are not the same page. `index.css` collapses the pill's action
 * cluster to `max-width: 0` on a pointer-capable device and restores it on
 * `:hover` / `:focus-within`, so "is the folder the trailing control" is a
 * question about the revealed state and "does a hidden control intercept the
 * pointer" is a question about the resting one. Reading one state and asserting
 * the other's invariant is what made this gate red on a correct layout; see the
 * note at the read.
 *
 * Nothing here reads `src/index.css` as text: a CSS string cannot answer a
 * paint-order question. Exits non-zero when a claim regresses.
 *
 *   node scripts/measure-chat-chrome.mjs
 */
import { chromium } from 'playwright'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { createHash } from 'node:crypto'
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { dirname, extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'url'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'
import { iconBoxSelfSufficiency } from './chatChromeIconBox.mjs'
import { CASES, KNOWN_SURFACES } from './chatChromeCases.mjs'
import { compositeOverStack, contrastRatio, parseColour } from './measuredColour.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const FRONTEND = resolve(HERE, '..')
/** Scratch directory. `dist/` is never written — another agent may own it. */
const TMP = join(FRONTEND, '.chat-chrome-probe')
const OUT = join(TMP, 'build')

/** The probe page. Real ChatHeader, real transcript sibling, real stylesheet. */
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
import { OPEN_SETTINGS_EVENT } from '../src/components/settings/kernel'
import ThemeToggle from '../src/components/ThemeToggle'
import { ChatMessageBubble } from '../src/components/ChatMessageBubble'
import { ChatHeader } from '../src/features/chat/ChatHeader'
import { roleCssClass } from '../src/lib/agentRoles'

// No backend in this harness: every fetch the header makes resolves to an
// empty, well-formed payload, so the mount is deterministic.
window.fetch = async () =>
  new Response(JSON.stringify({ object: 'list', data: [], results: [], profiles: [] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })

const params = new URLSearchParams(window.location.search)
const role = params.get('role') !== 'none'
// #2221's fill is \`var(--color-base-100)\`, which is a PER-SCHEME token. A gate
// that only ever measured one scheme would report a contrast ratio for a colour
// nobody sees, so the scheme is a case dimension rather than a fixed attribute.
const theme = params.get('theme') === 'light' ? 'light' : 'dark'
// Both the root element and the subtree wrapper, because the compiled
// stylesheet's scheme tokens resolve from whichever of them daisyUI reads.
document.documentElement.setAttribute('data-theme', theme)

// The fenced code block, built without a single backtick character in this file:
// the probe page lives inside a template literal, so a literal markdown fence
// would terminate it. \`String.fromCharCode(96)\` is the same character the
// renderer will later have to produce.
const TICK = String.fromCharCode(96)
const FENCE = TICK.repeat(3)
const CODE_SOURCE = [
  'export function classify(row: Row): Hop | Direct {',
  '  if (row.turns.length > row.turnLimit) return { kind: "direct" }',
  '  const carried = row.contextTokens + row.summaryTokens',
  '  if (carried > row.budget) return { kind: "direct", reason: "over budget" }',
  '  if (row.turns.some((t) => t.toolCalls.length > 0)) {',
  '    return { kind: "direct", reason: "tool call in flight" }',
  '  }',
  '  return { kind: "hop", turns: row.turns.length }',
  '}',
  '',
  '// Twelve lines of source on purpose: \`CODE_LINE_THRESHOLD\` is 10, so this',
  '// block is COLLAPSED on arrival and the Expand button exists at all.',
].join(String.fromCharCode(10))
const CODE_MARKDOWN = [FENCE, 'ts', CODE_SOURCE, FENCE].join(String.fromCharCode(10))

function Probe() {
  return (
    <div className="min-h-screen bg-base-100 text-base-content" data-theme={theme}>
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
        showHeaderRole={role}
        headerRole={role ? 'engineer' : ''}
        headerRoleLabel={role ? 'Engineer' : ''}
        workspaceSubtitle={params.get('folder') === 'bound' ? 'project' : ''}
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
      />
      <div className="os-chat flex h-full min-h-0 w-full flex-col">
        <div
          className="os-chat-transcript min-h-0 flex-1 space-y-1 overflow-y-auto px-2 py-3 sm:px-3 select-none outline-none focus:outline-none flex flex-col justify-between relative"
          role="log"
          aria-label="Conversation"
          data-testid="probe-transcript"
        >
          {/* The REAL renderer, for #2221's copy/expand pair: \`ChatMessageBubble\`
              is the component ChatPage mounts per message, and it is the only
              caller of \`setupCodeFenceControls\` — so this is the surface that
              creates \`.os-code-actions\`, not a hand-written stand-in for it. */}
          <div className="chat chat-start" data-testid="probe-code-message">
            <ChatMessageBubble
              role="assistant"
              agentName="Codey"
              text={CODE_MARKDOWN}
              streaming={false}
              editing={false}
              onCancelEdit={() => undefined}
              onSaveEdit={() => undefined}
            />
          </div>
          {Array.from({ length: 13 }, (_, i) => (
            <div className="chat chat-start" key={i}>
              <div className="chat-bubble">transcript message {i}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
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
<html data-theme="dark">
  <head>
    <meta charset="utf-8" />
    <title>chat chrome probe</title>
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
 * Runs INSIDE the page: `document.elementFromPoint` is the browser's own
 * hit-test, which is the only thing that can answer #1719.
 */
const MEASURE = () => {
  const pill = document.querySelector('[data-testid="selected-agent-header"]')
  const header = document.querySelector('.os-chat-header')
  const transcript = document.querySelector('[data-testid="probe-transcript"]')
  const folder = document.querySelector('[data-testid="os-navbar-workspace-subtitle-unset"]')
  // `pill` is optional now that a case can measure the fenced code block's
  // actions instead of the badge. It is not dropped: every assertion below reads
  // a real number, so a missing element has to read as `null` and be reported by
  // the gate, not as `undefined` quietly compared against a threshold.
  const pencil = pill?.querySelector('[aria-label="Edit agent"]')
  const cluster = pill?.querySelector('.os-agent-pill__actions')
  const label = pill?.querySelector('.os-navbar-identity-label')
  const column = pill?.querySelector('.os-navbar-identity-text')
  const pillStyle = pill ? getComputedStyle(pill) : null
  const pillBox = pill ? pill.getBoundingClientRect() : null
  // The FIRST transcript row. This harness measured the pill's internals and its
  // hit-testing, but never its vertical clearance against the top of the
  // conversation -- so "the badge overlaps the first message" was invisible here
  // while being obvious on screen. `justify-between` in the probe puts row 0 at
  // the top, which is the case an operator sees when a chat is freshly opened.
  const firstRow = transcript?.firstElementChild ?? null
  const firstRowBox = firstRow ? firstRow.getBoundingClientRect() : null
  const rect = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return {
      x: +r.x.toFixed(2),
      y: +r.y.toFixed(2),
      w: +r.width.toFixed(2),
      h: +r.height.toFixed(2),
      right: +r.right.toFixed(2),
    }
  }
  // The icon cluster's own fill, as the engine resolved it: the computed colour
  // string, handed back UNPARSED.
  //
  // It is deliberately not parsed here. This function is serialised into the
  // page by `page.evaluate`, so it closes over nothing — its first draft called
  // the shared `parseColour` and every case died on `ReferenceError`. Parsing
  // belongs on this side of the wire anyway, where `parseColour`
  // (scripts/measuredColour.mjs) is a module import rather than a re-plumbed
  // string, and where a parser guessing between `rgb()`, `rgba()` and
  // `color(srgb …)` would be one place to be wrong about the number the
  // assertion turns on instead of two.
  //
  // Typed OM was also tried first, on the theory that the engine's own
  // `computedStyleMap()` would answer the question with no parsing at all. It
  // does not: this build returns an UNPARSED `CSSStyleValue` for
  // `background-color`, whose prototype carries only `toString` and
  // `constructor` — no `.alpha`. Reading `.alpha` there yields `undefined`,
  // which the fail-closed branch below would have reported as "could not read",
  // so the guard is what caught it instead of a green gate shipping on it.
  const fill = (el) => ({ background: getComputedStyle(el).backgroundColor })
  const owner = (el) => {
    if (!el) return null
    if (transcript.contains(el)) return 'TRANSCRIPT'
    if (pill?.contains(el)) return 'PILL'
    if (header?.contains(el)) return 'HEADER'
    if (pre?.contains(el)) return 'CODE'
    return 'other'
  }
  /** The browser's own hit test at an element's centre. */
  const hit = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    if (!r.width || !r.height) return null
    const found = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
    return { tag: found?.tagName ?? null, owner: owner(found), testid: found?.getAttribute('data-testid') ?? null }
  }
  const contentTop = pillBox.top + parseFloat(pillStyle.paddingTop)
  const contentH = pillBox.height - parseFloat(pillStyle.paddingTop) - parseFloat(pillStyle.paddingBottom)
  const labelBox = label?.getBoundingClientRect()
  const hitAvatarEl = pill?.querySelector('.os-chat-header__avatar-btn')
  // The pill's CONTENT right edge. A control is "right-aligned" when its
  // trailing edge sits here, not on the border box: `.os-agent-pill` pads its
  // row by 0.75rem, so a correctly trailing control measures 13px from the
  // border box. Measuring against the border box would call a correctly
  // trailing control 13px misaligned. `null` when there is no pill to align in,
  // which the gate below turns into a reported gap rather than a `NaN` compare.
  const contentRight = pillBox
    ? pillBox.right -
      parseFloat(pillStyle.paddingRight) -
      parseFloat(pillStyle.borderRightWidth || '0')
    : null
  // #2221's surface. Selected by class, because `setupCodeFenceControls` is what
  // puts `os-code` on a `pre` and the buttons inside it are its only children —
  // and a harness that reached for its own hand-built markup would be measuring
  // something the product does not ship.
  const pre = document.querySelector('pre.os-code')
  const actionsBox = pre?.querySelector('.os-code-actions')
  const copyBtn = pre?.querySelector('[data-testid="code-copy"]')
  const expandBtn = pre?.querySelector(
    '[data-testid="code-expand"], [data-testid="code-collapse"]',
  )
  // --- #2221: the fenced code block's copy/expand pair -------------------
  // Same rule as the chat header's cluster, a different element: the glyphs sit
  // on top of scrolling source text, so what keeps them legible is the fill on
  // the buttons themselves (`.os-code-copy` / `.os-code-expand` each carry their
  // own background; `.os-code-actions` is only the absolutely-positioned pair).
  //
  // Two things are read rather than asserted from the stylesheet:
  //  - the PAINT STACK, nearest first, as unparsed computed colour strings. The
  //    composite has to be computed, and arithmetic needs numbers, but parsing
  //    belongs on this side of the wire (see the note at `fill`), so the page
  //    hands back the stack and `parseColour` turns it into a number here. A
  //    `color-mix()` fill is only visible as a LOW ALPHA once the stack behind
  //    it is folded in, which is the whole reason the stack exists.
  //  - the FOCUS RING, read after a real Tab walk reaches the button, not after a
  //    synthetic `.focus()`: `:focus-visible` is the state a keyboard operator
  //    gets and a programmatic focus does not reliably reproduce it.
  const paintStack = (el) => {
    const out = []
    for (let node = el; node && out.length < 12; node = node.parentElement) {
      const bg = getComputedStyle(node).backgroundColor
      if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') out.push(bg)
    }
    return out
  }
  const focusRead = (el) => {
    if (!el) return null
    const cs = getComputedStyle(el)
    const r = el.getBoundingClientRect()
    const width = parseFloat(cs.outlineWidth) || 0
    const style = cs.outlineStyle
    const ring = {
      matchesFocusVisible: el.matches(':focus-visible'),
      isActive: document.activeElement === el,
      outlineStyle: style,
      outlineWidth: +width.toFixed(2),
      outlineColor: cs.outlineColor,
      outlineOffset: +(parseFloat(cs.outlineOffset) || 0).toFixed(2),
    }
    // `outline-offset` is the GAP between the border edge and the ring's INNER
    // edge, and the ring grows OUTWARD from there by `outline-width`. So the
    // ring's outer edge is the border edge spread by `offset + width`: 0 for the
    // usual `outline-offset: -2px; outline-width: 2px` pair (a ring drawn exactly
    // inside the control) and `+4px` for the positive offset this app ships.
    //
    // The first draft read it the other way (`left + offset - width`), which
    // computed a ring that NEVER leaves the control: it under-reported the
    // spread by `2 * width` and would have called a ring that overflows the
    // collapsed window a ring that fits. That is the green-when-it-should-be-red
    // direction, and the clip box below is the only reason the number is read.
    ring.spread = +(ring.outlineOffset + width).toFixed(2)
    ring.outer = {
      left: +(r.left - ring.spread).toFixed(2),
      top: +(r.top - ring.spread).toFixed(2),
      right: +(r.right + ring.spread).toFixed(2),
      bottom: +(r.bottom + ring.spread).toFixed(2),
    }
    return ring
  }
  const buttonRead = (el) =>
    el
      ? {
          testid: el.dataset.testid ?? null,
          label: el.getAttribute('aria-label'),
          background: getComputedStyle(el).backgroundColor,
          backdropFilter: getComputedStyle(el).backdropFilter,
          color: getComputedStyle(el).color,
          minHeight: getComputedStyle(el).minHeight,
          height: getComputedStyle(el).height,
          opacity: getComputedStyle(el).opacity,
          pointerEvents: getComputedStyle(el).pointerEvents,
          rect: rect(el),
          hit: hit(el),
          hitIsSelf:
            hit(el) === null
              ? null
              : hit(el).testid === el.dataset.testid,
          paintStack: paintStack(el),
          focus: focusRead(el),
        }
      : null
  const codeActions = pre
    ? {
        preClasses: pre.className,
        collapsed: pre.classList.contains('os-code--collapsed'),
        collapsible: pre.classList.contains('os-code--collapsible'),
        // The collapsed WINDOW: `max-height: 12rem; overflow: hidden !important`.
        // Read from the engine, because the claim is that the window does not
        // grow with the source, which is a layout fact and not a CSS string.
        overflow: getComputedStyle(pre).overflow,
        maxHeight: getComputedStyle(pre).maxHeight,
        preRect: rect(pre),
        // The clip box `overflow: hidden` actually crops to: the padding box.
        clip: (() => {
          const b = pre.getBoundingClientRect()
          const cs = getComputedStyle(pre)
          return {
            left: +(b.left + parseFloat(cs.borderLeftWidth || '0')).toFixed(2),
            top: +(b.top + parseFloat(cs.borderTopWidth || '0')).toFixed(2),
            right: +(b.right - parseFloat(cs.borderRightWidth || '0')).toFixed(2),
            bottom: +(b.bottom - parseFloat(cs.borderBottomWidth || '0')).toFixed(2),
          }
        })(),
        sourceHeight: +(pre.scrollHeight || 0).toFixed(2),
        actions: rect(actionsBox),
        copy: buttonRead(copyBtn),
        expand: buttonRead(expandBtn),
        // Which colour token the label actually reads against, for the receipt.
        base100: getComputedStyle(document.documentElement).getPropertyValue('--color-base-100'),
        baseContent: getComputedStyle(document.documentElement).getPropertyValue('--color-base-content'),
      }
    : null
  return {
    // The band's own compositing, and the icon cluster's. The band paints no
    // background — message history reads through it — so whatever keeps the
    // top-right glyphs legible belongs to the box around them, and reading the
    // band's `backdrop-filter` would answer "none" on a navbar that is working
    // exactly as designed. #2201 made that box OPAQUE on the theme background
    // and took the blur off it, so the fill is what the glyphs now read against
    // and a harness that could only see a filter would not see it at all.
    headerBackdrop: header ? getComputedStyle(header).backdropFilter : null,
    toolsFill: header ? fill(header.querySelector('.os-chat-header__tools') ?? header) : null,
    toolsBackdrop: header
      ? getComputedStyle(header.querySelector('.os-chat-header__tools') ?? header)
          .backdropFilter
      : null,
    headerZ: header ? getComputedStyle(header).zIndex : null,
    pillZ: pillStyle ? pillStyle.zIndex : null,
    pillParent: pill?.parentElement?.className ?? null,
    pill: rect(pill),
    // #1719 — the decisive reads.
    hitPillCentre: hit(pill),
    hitLabel: hit(label),
    hitAvatar: hit(hitAvatarEl),
    folder: folder
      ? {
          rect: rect(folder),
          opacity: getComputedStyle(folder).opacity,
          pointerEvents: getComputedStyle(folder).pointerEvents,
          shellPointerEvents: getComputedStyle(folder.parentElement).pointerEvents,
          hit: hit(folder),
          // SVG children own real pointer hits; comparing their absent test id
          // with the button's id incorrectly reports every such hit as a miss.
          hitIsTheControl: (() => {
            const box = folder.getBoundingClientRect()
            return folder.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
          })(),
          // #1724 §3 — distance from the folder's trailing edge to the pill's
          // CONTENT right edge. 0 == the folder IS the trailing control.
          trailingGap:
            contentRight === null
              ? null
              : +(contentRight - folder.getBoundingClientRect().right).toFixed(2),
        }
      : null,
    pencil: pencil
      ? {
          opacity: getComputedStyle(pencil).opacity,
          pointerEvents: getComputedStyle(pencil).pointerEvents,
          shellPointerEvents: getComputedStyle(pencil.parentElement).pointerEvents,
          display: getComputedStyle(pencil.parentElement).display,
        }
      : null,
    pencilTrailingGap: pencil && getComputedStyle(pencil.parentElement).display !== 'none'
      ? +(contentRight - pencil.getBoundingClientRect().right).toFixed(2)
      : null,
    clusterTrailingGap: cluster ? +(contentRight - cluster.getBoundingClientRect().right).toFixed(2) : null,
    // #1715 — the pill's first label line against the pill's content box centre.
    firstLabelCentreOffset: labelBox
      ? +((labelBox.top + labelBox.height / 2) - (contentTop + contentH / 2)).toFixed(2)
      : null,
    columnChildren: column ? column.children.length : 0,
    columnHeight: column ? +column.getBoundingClientRect().height.toFixed(2) : null,
    pillHeight: pillBox ? +pillBox.height.toFixed(2) : null,
    // Vertical clearance between the badge's LOWER edge and the top of the first
    // transcript row. Positive == clear. Negative == the badge is painted over
    // the opening message, which is the reported defect.
    pillBottom: pillBox ? +pillBox.bottom.toFixed(2) : null,
    firstRowTop: firstRowBox ? +firstRowBox.top.toFixed(2) : null,
    firstRowClearance:
      firstRowBox && pillBox ? +(firstRowBox.top - pillBox.bottom).toFixed(2) : null,
    // #2221 — the fenced code block's action pair, same read for both states.
    codeActions,
  }
}

/**
 * Tab forward until `selector` holds focus, and say what it found.
 *
 * The point is `:focus-visible`. Chromium grants it on keyboard interaction, and
 * a programmatic `element.focus()` inherits it only incidentally — so a harness
 * that measured the ring after `.focus()` would be measuring a state a keyboard
 * operator may never reach. Real key presses are the only way to get the real
 * one. Bounded at 60 stops (the probe page is short), and the return value is
 * part of the receipt, so a ring read with `reached: false` is visibly not a
 * ring at all.
 */
async function tabTo(page, selector) {
  // Reset before each walk, because `:focus-visible` only holds on the focused
  // element and one read per control is the minimum that can see both rings.
  //
  // What `blur()` actually resets to is worth recording rather than assuming:
  // Chromium keeps the sequential-focus-navigation starting point where the last
  // focus was, so a walk that begins after another control reports a different
  // stop count (measured: 8 from the document start, 1 after Expand). That is
  // why `tabStops` is informational and `reached`/`activeElement` are what the
  // gate reads — the walk has to LAND on the named control, and nothing else
  // about it is a claim.
  await page.evaluate(() => {
    const active = document.activeElement
    if (active && typeof active.blur === 'function') active.blur()
  })
  for (let i = 0; i < 60; i++) {
    const here = await page.evaluate((sel) => {
      const el = document.querySelector(sel)
      return el ? document.activeElement === el : false
    }, selector)
    if (here) {
      return {
        reached: true,
        tabStops: i,
        activeElement: await page.evaluate(() => document.activeElement?.dataset?.testid ?? null),
      }
    }
    await page.keyboard.press('Tab')
  }
  return {
    reached: false,
    tabStops: 60,
    activeElement: await page.evaluate(() => document.activeElement?.dataset?.testid ?? null),
  }
}

/**
 * #2221 — the fenced code block's copy/expand pair, measured.
 *
 * Returns its own failure lines rather than pushing them, because this has to run
 * BEFORE the receipt is printed: the failure text quotes the measured ratio, and
 * a receipt that reports a failure without the number it failed on is the shape
 * of evidence this harness exists to remove.
 *
 * It also ATTACHES what it measured (`measuredContrast`, `fillAlpha`,
 * `selfSufficiency`) to the read it came from, so the JSON carries the numbers
 * whether the run passed or failed.
 *
 * The accepted design this protects: SOLID PROTECTION BEHIND THE RIGHT ICONS,
 * FADE ELSEWHERE. #2221 gave each control an opaque fill on the theme background
 * and REMOVED the blur rather than stacking opacity on top of it. Its own "Not
 * claimed" section said this was a declaration-level gate only, so every check
 * here is a number read out of a built asset by a real engine, in both schemes.
 */
function codeActionFindings(r) {
  const lines = []
  const fail = (msg) => lines.push(msg)
  // Scoped to the cases that ASK for this surface. The probe page mounts a code
  // block in every case, so without this the pill cases would be judged against
  // an element they never selected — and a case list that cannot say which
  // element it owns is a case list whose gates drift onto whatever happens to be
  // mounted.
  if (!(r.surfaces ?? []).includes('code-actions')) return lines
  const win = r.rest.codeActions
  const shown = r.revealed.codeActions

  if (!win || !shown) {
    return [`[${r.case}] #2221 no fenced code block with an action pair was in frame — the gate measured nothing`]
  }

  for (const which of ['copy', 'expand']) {
    const control = win[which]
    const shownControl = shown[which]
    if (!control || !shownControl) {
      fail(`#2221 the ${which} control is not in frame — the gate has nothing to measure`)
      continue
    }

    // 1. SELF-SUFFICIENCY, through the SAME reader module #2221 wrote. One rule,
    //    one owner: this harness importing the module rather than restating the
    //    judgement is what stops two harnesses holding opposite opinions about
    //    one element, which is how `chat-chrome` and `navbar-edge-tint` came to
    //    disagree about the chat header's cluster.
    const box = iconBoxSelfSufficiency({ background: control.background }, control.backdropFilter)
    control.selfSufficiency = box
    if (!box.ok) {
      fail(
        `#2221 the ${which} control's box is not self-sufficient (${box.detail}) — the label reads on ` +
          'scrolling source text with nothing opaque to hide it',
      )
    }

    // 2. FULLY OPAQUE, not merely above the module's epsilon. The blur is GONE,
    //    so there is no second mechanism left to fall back on: any shortfall
    //    shows through, and a floor here would be an allowance for a mechanism
    //    this design removed on purpose.
    const fill = parseColour(control.background)
    control.fillAlpha = fill ? fill.alpha : null
    if (!fill) {
      fail(
        `#2221 the ${which} control's fill could not be parsed (background=${control.background}) — refusing ` +
          'rather than assuming it hides what is behind it',
      )
    } else if (Math.abs(fill.alpha - 1) > 1e-9) {
      fail(`#2221 the ${which} control's fill is alpha ${fill.alpha} (${control.background}), not fully opaque`)
    }

    // 3. THE BLUR STAYS REMOVED. "Opaque instead of blurred" is the claim; a
    //    filter re-added on top of it is a compositing layer bought for nothing,
    //    and `measure-navbar-edge-tint.mjs` already treats a filter on one of
    //    these boxes as a defect for the same reason. This asserts it only for
    //    the element this case owns, so it is not a second gate on that harness's
    //    element.
    if (control.backdropFilter && control.backdropFilter !== 'none') {
      fail(
        `#2221 the ${which} control still composites (backdrop-filter: ${control.backdropFilter}) — the blur ` +
          'was removed, not moved under the opacity',
      )
    }

    // 4. CONTRAST of the label against what the fill actually composites to. The
    //    number a declaration cannot produce: a `color-mix(... transparent)` fill
    //    reads as its own token in a source string and as a low alpha in a
    //    browser, and only the composite over the layers behind it is what an
    //    operator's eye actually gets.
    const stack = [control.background, ...control.paintStack]
    const composited = compositeOverStack(stack)
    const label = parseColour(control.color)
    control.compositedFill = composited ? composited.map((n) => Math.round(n)) : null
    if (!composited || !label) {
      fail(
        `#2221 could not measure the ${which} label's contrast (fill stack ${JSON.stringify(stack)}, colour ${control.color})`,
      )
    } else {
      const ratio = contrastRatio(label.rgb, composited)
      control.measuredContrast = +ratio.toFixed(2)
      // WCAG 2.1 AA for normal text, and 0.75rem is normal text on any reading.
      if (ratio < 4.5) {
        fail(
          `#2221 the ${which} label measures ${ratio.toFixed(2)}:1 against its composited fill ` +
            `rgb(${composited.map((n) => Math.round(n)).join(' ')}) from ${JSON.stringify(stack)} — needs 4.5:1`,
        )
      }
    }

    // 5. HIT TARGETS. WCAG 2.2 AA 2.5.8 puts the floor at 24x24 CSS px, and
    //    `min-height: 1.5rem` meets it by exactly one rem, so it is measured.
    const box2 = shownControl.rect
    if (!box2) {
      fail(`#2221 the ${which} control has no measurable box in the revealed state`)
    } else if (box2.h < 23.5 || box2.w < 23.5) {
      fail(
        `#2221 the ${which} control's hit area is ${box2.w}x${box2.h}px — below the 24x24 WCAG 2.2 AA target size`,
      )
    }
    control.minHeightPx = parseFloat(control.minHeight)

    // 6. POINTER-EVENTS AND THE BROWSER'S OWN HIT TEST, in the revealed state —
    //    the only state in which the control is visible at all.
    if (shownControl.pointerEvents === 'none') {
      fail(`#2221 the ${which} control takes no clicks once revealed (pointer-events: ${shownControl.pointerEvents})`)
    }
    if (shownControl.hit === null) {
      fail(`#2221 the ${which} control was not hit-testable in the revealed state`)
    } else if (shownControl.hitIsSelf === false) {
      fail(
        `#2221 the ${which} control does not win its own hit test — its centre resolves to ` +
          `${shownControl.hit.tag}/${shownControl.hit.owner}`,
      )
    }

    // 7. FOCUS. The ring has to EXIST on keyboard focus and has to be INSIDE the
    //    collapsed window's clip box, because that window is `overflow: hidden`.
    //    A ring drawn outside it is a ring nobody can see, and the difference is
    //    `outline-offset` plus `outline-width` — measured, it clears the clip by
    //    1.6px, so this is not a formality.
    const walk = r.focusWalks?.[which]
    const read = r.focusReads?.[which]?.measure?.codeActions
    const focus = read?.[which]?.focus
    read?.[which] && (read[which].focusMeasured = focus)
    if (!walk?.reached) {
      fail(
        `#2221 no keyboard walk reached the ${which} control in ${walk?.tabStops ?? 'n/a'} Tab stops — ` +
          'the focus ring was never measured',
      )
    } else if (!focus?.isActive || !focus?.matchesFocusVisible) {
      fail(
        `#2221 the ${which} control has no :focus-visible ring after ${walk.tabStops} Tab stops ` +
          `(active=${focus?.isActive ?? false}, focusVisible=${focus?.matchesFocusVisible ?? false})`,
      )
    } else if (!focus.outlineStyle || focus.outlineStyle === 'none' || focus.outlineWidth <= 0) {
      fail(
        `#2221 the ${which} control's focus ring is not drawn (outline: ${focus.outlineStyle} ${focus.outlineWidth}px)`,
      )
    } else {
      const clip = read?.clip
      if (!clip) {
        fail(`#2221 the ${which} control's focus ring has no clip box to be measured against`)
      } else {
        const outside = []
        if (focus.outer.left < clip.left - 0.5) outside.push(`left by ${(clip.left - focus.outer.left).toFixed(2)}px`)
        if (focus.outer.top < clip.top - 0.5) outside.push(`top by ${(clip.top - focus.outer.top).toFixed(2)}px`)
        if (focus.outer.right > clip.right + 0.5) outside.push(`right by ${(focus.outer.right - clip.right).toFixed(2)}px`)
        if (focus.outer.bottom > clip.bottom + 0.5) outside.push(`bottom by ${(focus.outer.bottom - clip.bottom).toFixed(2)}px`)
        control.focusRingClearance = {
          left: +(focus.outer.left - clip.left).toFixed(2),
          top: +(focus.outer.top - clip.top).toFixed(2),
          right: +(clip.right - focus.outer.right).toFixed(2),
          bottom: +(clip.bottom - focus.outer.bottom).toFixed(2),
        }
        if (outside.length) {
          fail(
            `#2221 the ${which} control's focus ring is clipped by the code block's overflow: hidden — it ` +
              `leaves the visible window on its ${outside.join(', ')}`,
          )
        }
      }
    }
  }

  // 8. THE COLLAPSED WINDOW ITSELF. The probe's block is twelve lines against
  //    `CODE_LINE_THRESHOLD` = 10, so it is collapsed on arrival and the Expand
  //    control exists at all. "Collapsed" is a claim about height, so it is
  //    measured against the source rather than read off a class name.
  if (!win.collapsible) {
    fail('#2221 the probe code block is not collapsible, so the Expand control under test does not exist')
  }
  if (!win.collapsed) {
    fail('#2221 the probe code block arrived expanded, so the collapsed window was never measured')
  }
  if (win.overflow !== 'hidden') {
    fail(
      `#2221 the collapsed window's overflow is ${win.overflow}, not hidden — a long block pushes the rest ` +
        'of the answer down the transcript',
    )
  }
  if (win.preRect && win.sourceHeight <= win.preRect.h + 1) {
    fail(
      `#2221 the collapsed window is ${win.preRect.h}px tall for ${win.sourceHeight}px of source — nothing was collapsed`,
    )
  }
  if (win.actions && win.clip) {
    if (win.actions.x < win.clip.left || win.actions.right > win.clip.right) {
      fail(
        `#2221 the action pair sits outside the code block's visible window (${win.actions.x}..${win.actions.right} ` +
          `vs ${win.clip.left}..${win.clip.right})`,
      )
    }
  }
  // Reveal-on-hover: hidden until the block is hovered or focused within, which
  // is why the ring check above has to be able to pass while opacity is 0.
  if (Number(win.copy?.opacity) >= 1) {
    fail(
      `#2221 the copy control is already fully opaque at rest (opacity ${win.copy.opacity}) — it is not the ` +
        'reveal-on-hover control this measures',
    )
  }

  return lines
}

async function main() {
  const reuse = process.env.CHAT_CHROME_PROBE_REUSE === '1'
  const keep = process.env.CHAT_CHROME_PROBE_KEEP === '1'
  if (!reuse) {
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
  }

  const served = join(OUT, '.chat-chrome-probe')
  if (!existsSync(join(served, 'index.html'))) {
    throw new Error(`probe build missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }

  // --- PIN THE ASSETS -------------------------------------------------------
  // "The CSS says opaque" is a claim about a file. This is a claim about BYTES:
  // which stylesheet and which bundle Chromium was handed, and what they hashed
  // to, so a receipt can be checked against the artifact rather than against the
  // diff that is supposed to have produced it. A reused build says so in the
  // receipt too, because a run that measured somebody else's bytes must never be
  // readable as a run that built them.
  const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
  const walk = (dir, out = []) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      if (statSync(full).isDirectory()) walk(full, out)
      else out.push(full)
    }
    return out
  }
  const assets = {
    builtBy: reuse ? 'reused from disk (CHAT_CHROME_PROBE_REUSE=1)' : 'this run',
    sourceRevision: process.env.CHAT_CHROME_SOURCE_REV ?? null,
    builtStylesheet: null,
    bundles: [],
  }
  // Hashed asset filenames live in `build/assets/`, a SIBLING of the probe's own
  // output directory rather than inside it, so the pin walks the served root
  // (`OUT`) and records paths relative to it — which is also the path the static
  // server answers them on.
  for (const file of walk(OUT).sort()) {
    const rel = file.slice(OUT.length + 1)
    if (rel.startsWith('.chat-chrome-probe/')) continue
    const entry = { path: `/${rel}`, sha256: sha256(file) }
    if (file.endsWith('.css') && !assets.builtStylesheet) assets.builtStylesheet = entry
    if (file.endsWith('.js')) assets.bundles.push(entry)
  }
  if (!assets.builtStylesheet) {
    throw new Error(`no stylesheet emitted into ${OUT}; cannot pin the measured bytes`)
  }

  const http = await serve(OUT)
  const port = http.address().port
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })

  const results = []
  try {
    for (const c of CASES) {
      const page = await browser.newPage({ viewport: { width: c.width, height: 900 } })
      const errors = []
      page.on('pageerror', (e) => errors.push(String(e)))
      const wantsPill = c.surfaces.includes('pill')
      const wantsCode = c.surfaces.includes('code-actions')
      const params = new URLSearchParams(c.query)
      if (c.theme) params.set('theme', c.theme)
      await page.goto(`http://127.0.0.1:${port}/.chat-chrome-probe/index.html?${params.toString()}`, {
        waitUntil: 'networkidle',
      })
      if (wantsPill) await page.waitForSelector('[data-testid="selected-agent-header"]')
      if (wantsCode) await page.waitForSelector('pre.os-code [data-testid="code-copy"]')
      await page.waitForTimeout(300)
      // TWO READS, because the pill has two states and they answer different
      // questions.
      //
      // The unset folder is an action at rest. With a bound folder, the edit
      // cluster still collapses until hover/focus. Measure both states and both
      // configurations so restoring the unusable hidden folder is a regression.
      //
      // #1724 §3 asks whether the FOLDER is the trailing control. That question
      // is only well posed when the cluster is a box: at rest the folder sits
      // 66px past the pill's content edge because the thing it lives in has no
      // width, which is not the same statement as "it is in the wrong place".
      // Sampling one state and asserting the other state's invariant is how this
      // gate went red on a layout that is correct — measured, the trailing gap is
      // 0px revealed and -66px idle at every one of the three cases.
      //
      // The code block has the same two states for the same reason: both of its
      // controls sit at `opacity: 0` until the block is hovered or focused
      // within, and `opacity` does not change geometry — so a hit area measured
      // at rest is a hit area measured on an invisible control, and the reveal
      // is what has to be asserted.
      const rest = await page.evaluate(MEASURE)
      // The cluster's own width, read BEFORE the pointer arrives. It is the
      // one number MEASURE does not carry, and it is the collapse itself.
      const cluster = wantsPill
        ? await page.evaluate(() => {
            const el = document.querySelector('.os-agent-pill__actions')
            const box = el.getBoundingClientRect()
            return { width: +box.width.toFixed(2), maxWidth: getComputedStyle(el).maxWidth }
          })
        : { width: 0, maxWidth: null }
      // The FOCUS RING, reached the way a keyboard operator reaches it. A
      // programmatic `.focus()` is not equivalent: `:focus-visible` is the state
      // under test and Chromium only grants it on a keyboard interaction the
      // page did not script, so the ring is measured after real Tab presses
      // have landed on the button. Bounded, and it gives up loudly rather than
      // reporting a ring it never reached.
      await page.hover(wantsPill ? '[data-testid="selected-agent-header"]' : 'pre.os-code')
      await page.waitForTimeout(300)
      const revealed = await page.evaluate(MEASURE)
      // One read per control, after a real keyboard walk to THAT control. Both
      // are read against a hovered block, which is the state an operator sees,
      // and each read is a separate MEASURE because `:focus-visible` exists on
      // one element at a time.
      const focusReads = {}
      if (wantsCode) {
        for (const [which, sel] of [
          ['expand', 'pre.os-code [data-testid="code-expand"]'],
          ['copy', 'pre.os-code [data-testid="code-copy"]'],
        ]) {
          const walk = await tabTo(page, sel)
          await page.waitForTimeout(150)
          focusReads[which] = { selector: sel, ...walk, measure: await page.evaluate(MEASURE) }
        }
      }
      results.push({
        case: c.label,
        width: c.width,
        theme: c.theme ?? 'dark',
        surfaces: c.surfaces,
        focusWalks: Object.fromEntries(
          Object.entries(focusReads).map(([k, v]) => [k, { selector: v.selector, reached: v.reached, tabStops: v.tabStops, activeElement: v.activeElement }]),
        ),
        rest: { ...rest, clusterWidthIdle: cluster.width },
        revealed,
        focusReads,
        pageErrors: errors,
      })
      await page.close()
    }
  } finally {
    await browser.close()
    http.close()
  }

  // --- the gates -------------------------------------------------------------
  const failures = []
  const fail = (caseLabel, msg) => failures.push(`[${caseLabel}] ${msg}`)

  // Derived BEFORE the receipt is printed, so every measured number the failure
  // text quotes is in the JSON as well as on stderr.
  for (const r of results) r.derivedFailures = codeActionFindings(r)

  console.log(JSON.stringify({ assets, cases: results }, null, 2))

  // Surfaces are named per case so one harness can measure two elements without
  // either set of assertions quietly going unread. A typo in a surface name
  // would otherwise skip every assertion for that case and report PASS, which is
  // the exact shape of a green gate that checked nothing.
  const knownSurfaces = new Set(KNOWN_SURFACES)

  for (const r of results) {
    if (r.pageErrors.length) fail(r.case, `page threw: ${r.pageErrors.join(' | ')}`)
    for (const line of r.derivedFailures ?? []) fail(r.case, line)
    const unknown = (r.surfaces ?? []).filter((name) => !knownSurfaces.has(name))
    if (unknown.length) {
      fail(r.case, `case names no such surface: ${unknown.join(', ')} — its assertions would be skipped silently`)
    }
    const wantsPill = (r.surfaces ?? []).includes('pill')
    const wantsCode = (r.surfaces ?? []).includes('code-actions')

    // Two reads, two states. `idle` is the resting pill an operator meets; the
    // trailing-order invariant is only well posed in `shown`, the revealed one.
    // See the note at the read for why they are not interchangeable.
    const idle = r.rest
    const shown = r.revealed

    if (!wantsPill) continue


    // #1719 - the pill must receive the pointer, not the transcript. Read at
    // REST: nothing is revealed and the pointer is elsewhere, so that is the
    // state where "what paints on top" is a real question.
    for (const [what, h] of [
      ['pill centre', idle.hitPillCentre],
      ['pill name label', idle.hitLabel],
      ['pill avatar button', idle.hitAvatar],
    ]) {
      if (!h) fail(r.case, `${what} was not hit-testable`)
      else if (h.owner === 'TRANSCRIPT')
        fail(r.case, `#1719 the ${what} hit-tests into the TRANSCRIPT (${h.tag}) — the pill paints behind it`)
    }
    if (idle.headerBackdrop && idle.headerBackdrop !== 'none') {
      fail(
        r.case,
        `the band composites (${idle.headerBackdrop}) although it paints no background — ` +
          'a blur with nothing behind it is a compositing layer bought for nothing',
      )
    }
    const box = iconBoxSelfSufficiency(idle.toolsFill, idle.toolsBackdrop)
    if (!box.ok) {
      fail(
        r.case,
        `the top-right icon cluster is not self-sufficient (${box.detail}) — the glyphs sit on ` +
          'whatever the transcript scrolls under them, with nothing opaque to hide it and ' +
          'nothing to blur it',
      )
    }
    if (idle.pillZ === 'auto' || Number(idle.pillZ) <= 0) {
      fail(r.case, `the pill carries no stacking order (z-index: ${idle.pillZ})`)
    }

    // Regression: an unset-folder pill used to make its neighbouring pencil
    // permanently visible through a broad :has() override. Measure the real
    // built stylesheet with the pointer outside vs. inside the floating pill;
    // mobile hides the pencil structurally and is covered by separate cases.
    if (r.width >= 640 && idle.pencil?.display !== 'none') {
      // The button and its tooltip shell are separate hit targets. Opacity 0
      // on the button alone still leaves the shell able to take the pointer.
      const hidden =
        Number(idle.pencil?.opacity) === 0 &&
        idle.pencil?.pointerEvents === 'none' &&
        idle.pencil?.shellPointerEvents === 'none'
      if (!hidden) {
        fail(
          r.case,
          `pencil visible/clickable with pointer outside the pill ` +
            `(opacity ${idle.pencil?.opacity}, pointer-events ${idle.pencil?.pointerEvents}, ` +
            `shell ${idle.pencil?.shellPointerEvents})`,
        )
      }
      const revealed =
        Number(shown.pencil?.opacity) === 1 &&
        shown.pencil?.pointerEvents === 'auto' &&
        shown.pencil?.shellPointerEvents === 'auto'
      if (!revealed) {
        fail(
          r.case,
          `pencil failed to reveal when the actual pill was hovered ` +
            `(opacity ${shown.pencil?.opacity}, pointer-events ${shown.pencil?.pointerEvents}, ` +
            `shell ${shown.pencil?.shellPointerEvents})`,
        )
      }
    }

    // --- AT REST: what the collapse must cost, and must not intercept -------
    //
    // `max-width: 0` on the action cluster is precisely why the trailing gap
    // cannot be read at rest, so it is the thing a gate has to be able to see.
    // It is asserted rather than assumed because BOTH halves regress silently.
    // Drop `min-width: 0` and the cluster is a flex item again, so its automatic
    // minimum restores the min-content width that always beat the maximum. Drop
    // the negative `margin-inline-start` and the row's `gap` is charged for a
    // slot that paints nothing. Neither shows up as an overlap; both are an
    // idle pill ~8px wider than the chrome it is not showing, in every pill in
    // the app, and neither is visible in a screenshot of one.
    if (!idle.folder && idle.clusterWidthIdle > 0.5) {
      fail(
        r.case,
        `an idle pill's action cluster reserves ${idle.clusterWidthIdle}px — a collapsed reveal must cost the pill nothing`,
      )
    }

    // --- VERTICAL CLEARANCE: the badge must not paint over the opening message.
    //
    // The verdict line below has always claimed "the pill is above the
    // transcript" and NO assertion here measured it. That is the whole defect:
    // a claim in a summary string is not a gate, and the badge sat 12.59px over
    // the first transcript row while this harness reported PASS on every run.
    //
    // Positive clearance == clear. The floor is 2px rather than 0 so a change
    // that eats the gap reports as a regression instead of hovering on the
    // boundary where sub-pixel rounding decides the verdict.
    for (const [state, read] of [
      ['at rest', idle],
      ['revealed', shown],
    ]) {
      if (read.firstRowClearance === null) {
        fail(r.case, `${state}: no first transcript row to measure clearance against`)
        continue
      }
      if (read.firstRowClearance < 2) {
        fail(
          r.case,
          `${state}: the badge's lower edge is ${Math.abs(read.firstRowClearance).toFixed(2)}px ${read.firstRowClearance < 0 ? 'OVER' : 'into'} the first transcript message (needs >=2px clearance)`,
        )
      }
    }

    // An unset folder must be visible, contained and hit-testable at rest.
    // Bound-folder cases above preserve the zero-width edit-cluster contract.
    if (idle.folder) {
      if (idle.clusterWidthIdle < idle.folder.rect.w) {
        fail(r.case, `the unset folder has no reserved action-cluster width`)
      }
      if (Number(idle.folder.opacity) < 1 || idle.folder.pointerEvents === 'none' || idle.folder.shellPointerEvents === 'none') {
        fail(r.case, `the unset folder is hidden or declines pointer events at rest`)
      }
      if (!idle.folder.hitIsTheControl) {
        fail(r.case, `the unset folder centre does not hit the control or its child`)
      }
      if (idle.folder.rect.x < idle.pill.x || idle.folder.rect.right > idle.pill.right) {
        fail(r.case, `the unset folder leaves the pill's visible box`)
      }
    }

    // --- REVEALED: #1724 §3 - the folder is the trailing control, every width
    //
    // This is the invariant the gate was written for, read in the one state in
    // which it means something: with the pointer on the pill the cluster is a
    // box again, so "the folder's trailing edge is the pill's content edge" is a
    // statement about DOM order rather than about a zero-width overflow.
    if (shown.folder) {
      if (shown.folder.pointerEvents === 'none') {
        fail(
          r.case,
          `#1724 the folder icon takes no clicks on the revealed pill (pointer-events: ${shown.folder.pointerEvents}) — the reveal is unreachable`,
        )
      }
      if (Math.abs(shown.folder.trailingGap) > 1) {
        fail(
          r.case,
          `#1724 the folder icon sits ${shown.folder.trailingGap}px off the pill's trailing content edge once revealed — it is not right-aligned`,
        )
      }
      // #1715 — a lone label is centred in the pill; with a second row it is not.
      if (shown.columnChildren === 1 && Math.abs(shown.firstLabelCentreOffset) > 1) {
        fail(r.case, `#1715 the single label sits ${shown.firstLabelCentreOffset}px off the pill's vertical centre`)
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
    '\nPASS: the badge clears the first transcript message in both states; the unset folder is visible, contained and hit-testable at rest, while a bound-folder edit cluster reserves no idle width. The revealed folder is trailing and lone labels are centred. ' +
      "And #2221's fenced code block copy/expand pair is opaque on the theme background with no blur in either scheme, its labels clear 4.5:1 against the composited fill, both hit areas are 24px and win their own hit test, the focus ring is drawn and inside the collapsed window's clip box.",
  )
}

try {
  await main()
} finally {
  // `CHAT_CHROME_PROBE_KEEP=1` leaves the built probe on disk. It exists for two
  // reasons and both are about evidence rather than speed: the receipt's sha256s
  // are then checkable against the artifact, and the #2221 red arm has to be able
  // to mutate the BYTES Chromium served instead of rebuilding them from source.
  if (process.env.CHAT_CHROME_PROBE_KEEP !== '1') rmSync(TMP, { recursive: true, force: true })
  else console.log(`\nprobe build left at ${TMP} (CHAT_CHROME_PROBE_KEEP=1)`)
}
