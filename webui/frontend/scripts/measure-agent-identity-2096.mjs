#!/usr/bin/env node
/**
 * #2096 — the agent form's two hosts, measured in a real engine.
 *
 * The change this measures
 * ------------------------
 * The agent editor became `AgentIdentityForm`, and the add flow hosts the same
 * body in its popup. Three questions could only be settled by running a layout
 * engine, and this harness is the answer to all three rather than an assertion
 * about them:
 *
 *  1. **Is the add popup a modal, a centred overlay, or neither?** It is a
 *     native `<dialog>` opened with `showModal()`, which puts it in the TOP
 *     LAYER. That matters because of what sits above it in the DOM: the rail is
 *     `.os-agent-sidebar`, which carries `container-type: inline-size` — and
 *     `contain: layout`, which is implied by it, makes an element a containing
 *     block for `position: fixed` descendants. The navbar is `.os-chat-header`
 *     over a `backdrop-filter` with `z-index: 30`, which #2094 established is
 *     both a stacking context and a containing block. A fixed dialog that were
 *     NOT in the top layer would be laid out and painted inside the rail's
 *     260px column instead of the viewport. So the probe hosts each component
 *     under the product's own classes and reads the result:
 *
 *       - `dialog.matches(':modal')` — top-layer membership, asked of the DOM
 *         rather than inferred from which component was used;
 *       - the dialog's centre against the VIEWPORT's centre — if the rail were
 *         the containing block this would sit ~130px left of centre, which is
 *         the number that would prove a portal is required;
 *       - `elementFromPoint` at the dialog's centre — if the dialog were
 *         painted under existing chrome this would return a node outside it.
 *
 *     The answer is NO PORTAL NEEDED, and the harness proves it rather than
 *     asserting it: `showModal()` already escapes both traps, so adding
 *     `createPortal` would be a second mechanism answering a question that is
 *     already answered. `ModelSearchPalette` and `NavbarAgentPicker` portal
 *     because they render `div`s — a plain fixed `div` really is trapped, and
 *     #2094 measured that trap. A `<dialog>` in the top layer is a different
 *     case, and conflating them would put a portal in for no reason.
 *
 *  2. **Is the Advanced disclosure operable without a mouse?** A native
 *     `<details>` is, and the harness walks it: Tab until the summary holds
 *     focus, Enter to open, Space to close. If the body ever grows a
 *     click-handler disclosure instead, `document.activeElement` never reaches
 *     a summary and this goes red.
 *
 *  3. **Do both hosts present the same fields in the same order?** The field
 *     order encodes a user-first hierarchy and a second copy of the form would
 *     be a second place it could be wrong. The harness renders the REAL
 *     components and compares the `data-agent-field` sequence each one emitted,
 *     then checks the specialty's rendered box really is above the disclosure
 *     rather than merely earlier in the DOM.
 *
 * Everything else in the file is supporting evidence: legibility on both themes
 * at 1.0x and 1.5x text, containment in the viewport so no field is scrolled
 * out of reach, and `prefers-reduced-motion` reaching the disclosure the way
 * #1905 measured it for its own surfaces.
 *
 *   node scripts/measure-agent-identity-2096.mjs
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
const TMP = join(FRONTEND, '.agent-identity-probe')
const OUT = join(TMP, 'build')

/**
 * Both themes and both text scales, because a field that is legible at 1.0x in
 * light mode and clipped at 1.5x in dark mode is a field that exists for some
 * operators only.
 */
const CASES = [
  { label: 'light 1.0x', theme: 'light', rootPx: 16, viewport: { width: 1280, height: 800 } },
  { label: 'dark 1.0x', theme: 'dark', rootPx: 16, viewport: { width: 1280, height: 800 } },
  { label: 'light 1.5x', theme: 'light', rootPx: 24, viewport: { width: 1280, height: 800 } },
  { label: 'dark 1.5x', theme: 'dark', rootPx: 24, viewport: { width: 1280, height: 800 } },
  // Viewport height is the other axis, and it is the one a height chain fails
  // on: the popup is `85vh` of the window, so a short window makes the dialog
  // box shorter than its own header and tabs. 800px is tall enough that the
  // form happens to fit at 1.0x and nobody sees the difference between "fits"
  // and "scrolls"; 560px is a laptop with a browser chrome and another window
  // sharing the screen, and it is the case where the first field lands below
  // the fold. Width is narrowed too, because a 1024px window is also narrower.
  { label: 'light 1.0x short', theme: 'light', rootPx: 16, viewport: { width: 1280, height: 560 } },
  { label: 'dark 1.5x short', theme: 'dark', rootPx: 24, viewport: { width: 1024, height: 560 } },
]

/**
 * The two hosts, by the truth that distinguishes them: which product ancestor
 * they are mounted under. `RailOverlays` renders the wizard inside
 * `AgentSidebar`'s rail; `ChatHeader` renders the sidepane inside the navbar
 * band. Both classes are the product's own — imported from `index.css` by the
 * probe — so the containing-block behaviour under test is the shipped
 * behaviour, not a fixture invented to make the gate pass.
 */
const HOSTS = [
  { host: 'add', anchor: 'rail', railWidth: 260 },
  { host: 'edit', anchor: 'navbar', railWidth: 260 },
]

const PROBE_JS = `import { createRoot } from 'react-dom/client'
import { createElement as h } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../src/index.css'
import AddAgentWizard from '../src/components/AddAgentWizard'
import AgentConfigSidepane from '../src/components/AgentConfigSidepane'

const params = new URLSearchParams(window.location.search)
const host = params.get('host') === 'add' ? 'add' : 'edit'
const railWidth = Number(params.get('rail') || 260)

// No network in a probe. Every query the two hosts issue fails fast, and both
// still render their identity body — which is the thing under test, and which
// is independent of what the catalog endpoints would have said.
globalThis.fetch = () => Promise.reject(new Error('probe: no network'))

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

const effortOptions = ['low', 'medium', 'high']
const skillCatalog = [
  { name: 'alpha', description: '', assets: [] },
  { name: 'beta', description: '', assets: [] },
]

function Subject() {
  if (host === 'add') {
    return h(AddAgentWizard, { isOpen: true, onClose: () => {} })
  }
  return h(AgentConfigSidepane, {
    agentId: 'codey',
    agentName: 'Codey',
    agentKind: 'api',
    instructions: 'You are terse.',
    provider: 'configured',
    model: 'configured',
    workspaceEditable: true,
    effort: 'medium',
    effortOptions,
    onEffortChange: () => {},
    onClose: () => {},
  })
}

// ONE root, and the ancestry is literal rather than moved afterwards: the rail
// and the navbar are the product's own elements with the product's own classes,
// and the subject is a child of the one its host really hangs from.
const rail = h(
  'aside',
  { className: 'os-agent-sidebar flex-none', style: { width: railWidth + 'px' } },
  host === 'add' ? h(QueryClientProvider, { client }, h(Subject)) : null,
)

const navbar = h(
  'header',
  { className: 'os-chat-header flex items-center' },
  host === 'edit' ? h(QueryClientProvider, { client }, h(Subject)) : null,
)

createRoot(document.getElementById('root')).render(
  h('div', { className: 'os-app-viewport flex min-h-screen bg-base-100 text-base-content' }, [
    rail,
    h('main', { className: 'min-w-0 flex-1' }, [
      navbar,
      h('div', { className: 'p-6' }, h('p', null, 'transcript stands behind the chrome')),
    ]),
  ]),
)
`

const PROBE_HTML = `<!doctype html>
<html lang="en" data-theme="light">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>agent identity probe</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="./probe.js"></script>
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
 * CHROME, a second read of the same page and run AFTER `MEASURE`, because it
 * moves the scroll region and `MEASURE`'s hit tests read live geometry at the
 * moment it returns. Two things are settled here that cannot be settled in
 * `MEASURE`:
 *
 *  1. Whether the dialog's own chrome can still be REACHED once the form
 *     scrolls. "In view when the popup opens" and "in view afterwards" are
 *     different claims, and a region that scrolls can satisfy the first and
 *     fail the second: chrome that scrolled past the end and could not come
 *     back is chrome the operator lost. The claim measured is the honest one —
 *     at each end of the scroll range, is the header and the submit action
 *     inside the DIALOG BOX, which is the thing that clips them. The header
 *     qualifies at the top of the range and the submit action at the end; the
 *     verdict below asks for one or the other, never neither.
 *  2. The edit host's landmarks, as numbers. The sidepane shares this body and
 *     not this chrome, and it scrolls nothing, so the way to show it did not
 *     move is to read where its name field, its disclosure and its action row
 *     land and compare — not to argue that `flex-1` is inert where the parent
 *     is a block.
 */
const CHROME = () => {
  const rect = (el) => {
    const box = el.getBoundingClientRect()
    return { x: +box.x.toFixed(2), y: +box.y.toFixed(2), w: +box.width.toFixed(2), h: +box.height.toFixed(2) }
  }
  const within = (inner, outer) =>
    inner && outer
      ? inner.y >= outer.y - 0.5 &&
        inner.y + inner.h <= outer.y + outer.h + 0.5 &&
        inner.x >= outer.x - 0.5 &&
        inner.x + inner.w <= outer.x + outer.w + 0.5
      : null
  const dialog = document.querySelector('dialog.modal-open')
  const box = dialog ? dialog.querySelector('.modal-box') : null
  const identity = dialog ? dialog.querySelector('[data-testid="agent-identity-specialty"]') : null
  let region = identity ? identity.parentElement : null
  while (region) {
    const o = getComputedStyle(region).overflowY
    if (o === 'auto' || o === 'scroll') break
    region = region.parentElement
  }
  const byTestId = (id) => (dialog ? dialog.querySelector(`[data-testid="${id}"]`) : null)
  // The add host's header is the first thing inside its scroll region; the edit
  // host has no scrolling region at all, and its landmarks are the name field,
  // the disclosure summary and the action row.
  const summary = dialog ? dialog.querySelector('[data-agent-field="advanced"] > summary') : null
  const header = region ? region.firstElementChild : null
  const nodes = {}
  for (const id of ['submit-create-agent', 'agent-config-save', 'agent-config-cancel', 'agent-config-name-input']) {
    const el = byTestId(id)
    if (el) nodes[id] = el
  }
  if (summary) nodes.summary = summary
  if (header) nodes.header = header

  // Rect read AT the scroll position being asked about. Reading them once up
  // front and comparing against two views is the mistake this pass exists to
  // avoid: the rects move when the region scrolls, so a landmark measured at
  // one end would be compared against a view at the other.
  const probeAt = (top) => {
    // Measured whether or not there is a scroll region: the edit host has none,
    // and its landmarks are exactly the numbers a change to the shared chrome
    // is checked against, so returning nothing for it would make this pass
    // compare an empty object and call two different layouts identical.
    if (region) region.scrollTop = top
    // Against the DIALOG BOX, not the region's own rect. The region is not what
    // clips: when a box takes its height from its content, the region is taller
    // than the dialog around it and every landmark is "inside" it while the
    // dialog clips them all away. Comparing against the region would therefore
    // pass in exactly the case this gate exists for.
    const view = rect(box)
    const rects = {}
    const withinRegion = {}
    for (const key of Object.keys(nodes)) {
      rects[key] = rect(nodes[key])
      withinRegion[key] = within(rects[key], view)
    }
    return { rects, within: withinRegion, view }
  }

  const atTop = probeAt(0)
  const atEnd = probeAt(Number.MAX_SAFE_INTEGER)
  const landmarks = { ...atTop.rects, atEnd: atEnd.rects }
  return {
    box: box ? rect(box) : null,
    hasRegion: Boolean(region),
    maxScrollTop: region ? Math.max(0, region.scrollHeight - region.clientHeight) : null,
    regionView: atTop.view,
    landmarks,
    atTop: atTop.within,
    atEnd: atEnd.within,
  }
}

/** Read the geometry out of the live page. Runs INSIDE the page. */
const MEASURE = ({ railWidth }) => {
  // Declared in here, not in module scope: this function is serialised and run
  // by the page, so a helper from this file would be an undefined identifier at
  // the moment it is called. (It was, until this run.)
  const rect = (el) => {
    const box = el.getBoundingClientRect()
    return { x: +box.x.toFixed(2), y: +box.y.toFixed(2), w: +box.width.toFixed(2), h: +box.height.toFixed(2) }
  }
  const dialog = document.querySelector('dialog.modal-open')
  const body = dialog ? dialog.querySelector('[data-testid="agent-identity-form"], [data-testid="add-agent-identity"]') : null
  // Top-level fields only. The two inside the disclosure carry
  // `data-advanced-field`, so a flat query cannot mistake a nested control for
  // a top-level one and inflate the order the component emitted.
  const fields = body ? Array.from(body.querySelectorAll('[data-agent-field]')) : []
  const advancedFields = body
    ? Array.from(body.querySelectorAll('[data-advanced-field]')).map((node) =>
        node.getAttribute('data-advanced-field'),
      )
    : []
  const specialty = body ? body.querySelector('[data-agent-field="specialty"] input') : null
  const summary = body ? body.querySelector('[data-agent-field="advanced"] > summary') : null
  const advanced = body ? body.querySelector('[data-agent-field="advanced"]') : null
  const dialogBox = dialog ? rect(dialog) : null
  const centre = dialogBox ? { x: Math.round(dialogBox.x + dialogBox.w / 2), y: Math.round(dialogBox.y + dialogBox.h / 2) } : null
  const topAtCentre = centre ? document.elementFromPoint(centre.x, centre.y) : null
  const specialtyBox = specialty ? rect(specialty) : null
  // The scroll region, found by walking up to the nearest `overflow-y:
  // auto|scroll` ancestor — the same walk `specialtyScrollBox` below makes, so
  // the two cannot disagree about which box they are talking about.
  const scrollRegion = (() => {
    if (!specialty) return null
    let node = specialty.parentElement
    while (node) {
      const overflow = getComputedStyle(node).overflowY
      if (overflow === 'auto' || overflow === 'scroll') return node
      node = node.parentElement
    }
    return null
  })()
  // AT OPEN, before anything in this harness moves anything. `scrollTop` is the
  // measurement that matters: a wrapper whose height comes from its own content
  // reports `scrollHeight === clientHeight` and `scrollTop` pinned at 0 forever,
  // so the first field sits below the fold with no way to reach it — and the
  // class list that was supposed to help cannot tell the two apart, because it
  // is the same class list either way. `specialtyInViewAtOpen` is therefore a
  // comparison of two measured rectangles, not a check that a class is present.
  const scrollerAtOpen = scrollRegion
    ? {
        scrollTop: scrollRegion.scrollTop,
        scrollHeight: scrollRegion.scrollHeight,
        clientHeight: scrollRegion.clientHeight,
        scrolls: scrollRegion.scrollHeight > scrollRegion.clientHeight,
        height: Math.round(scrollRegion.getBoundingClientRect().height),
        box: rect(scrollRegion),
      }
    : null
  const specialtyInViewAtOpen = (() => {
    if (!specialtyBox || !scrollerAtOpen) return null
    const view = scrollerAtOpen.box
    return specialtyBox.y >= view.y - 0.5 && specialtyBox.y + specialtyBox.h <= view.y + view.h + 0.5
  })()
  // The dialog's own content region, for the host that does NOT scroll a child.
  // `display` is the property this gate pins for the edit host: the sidepane
  // declares `flex-1` on its own root, and if `.modal-content` were to become
  // a flex container that declaration would silently resolve against the
  // sidepane's box instead of doing nothing. Reporting it on every run is what
  // makes a change here measurable rather than arguable.
  const bodyRegion = (() => {
    const content = dialog ? dialog.querySelector('.modal-content') : null
    if (!content) return null
    const style = getComputedStyle(content)
    const box = content.getBoundingClientRect()
    return {
      display: style.display,
      flexBasis: style.flexBasis,
      minHeight: style.minHeight,
      height: Math.round(box.height),
      scrollHeight: content.scrollHeight,
      clientHeight: content.clientHeight,
      overflowY: style.overflowY,
      box: rect(content),
    }
  })()
  // REACHABILITY vs VISIBILITY, measured separately, and kept separate: the
  // scrollIntoView below is a harness instrument, so everything it could
  // influence has to be read above it.
  const specialtyBoxBeforeScroll = specialtyBox
  if (specialty) specialty.scrollIntoView({ block: 'center' })
  const specialtyBoxScrolled = specialty ? rect(specialty) : null
  // The hit test runs AFTER the scroll, so the centre comes from the scrolled
  // geometry.
  const hitBox = specialtyBoxScrolled || specialtyBox
  const specialtyCentre = hitBox
    ? { x: Math.round(hitBox.x + hitBox.w / 2), y: Math.round(hitBox.y + hitBox.h / 2) }
    : null
  const style = specialty ? getComputedStyle(specialty) : null

  // Channel resolution, not "the rule exists": an inline 900ms transition on the
  // guarded class resolves to 0s only if the `@media` block applied.
  const motionProbe = document.createElement('details')
  motionProbe.className = 'os-agent-identity-advanced'
  motionProbe.style.transition = 'grid-template-rows 900ms ease'
  document.body.appendChild(motionProbe)
  const motionMs = Number.parseFloat(getComputedStyle(motionProbe).transitionDuration) * 1000
  motionProbe.remove()

  return {
    mounted: Boolean(dialog && body),
    theme: document.documentElement.getAttribute('data-theme'),
    rootPx: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
    // 1. The top-layer question, asked of the element itself.
    isModal: dialog ? dialog.matches(':modal') : null,
    open: dialog ? dialog.open : null,
    dialogBox,
    viewport: { w: window.innerWidth, h: window.innerHeight },
    railWidth,
    centre,
    centreOffsetFromViewportCentre: centre ? Math.abs(centre.x - window.innerWidth / 2) : null,
    topAtCentreInsideDialog: topAtCentre ? Boolean(dialog && dialog.contains(topAtCentre)) : null,
    topAtCentreTag: topAtCentre ? topAtCentre.tagName.toLowerCase() : null,
    // 3. The order, read from what the component emitted.
    fieldOrder: fields.map((node) => node.getAttribute('data-agent-field')),
    advancedFieldOrder: advancedFields,
    specialtyFirst: fields.length > 0 && fields[0].getAttribute('data-agent-field') === 'specialty',
    specialtyFontPx: style ? Number.parseFloat(style.fontSize) : null,
    specialtyColor: style ? style.color : null,
    specialtyBackground: dialogBox ? getComputedStyle(dialog.querySelector('.modal-box')).backgroundColor : null,
    // Read the summary HERE, after the scroll: comparing a post-scroll field
    // box against a pre-scroll summary box measures the scroll, not the order.
    specialtyAboveSummary:
      hitBox && summary ? hitBox.y + hitBox.h <= rect(summary).y + 1 : null,
    specialtyTopmostAtItsOwnCentre:
      specialtyCentre && topAtCentre
        ? Boolean(
            document
              .elementFromPoint(specialtyCentre.x, specialtyCentre.y)
              ?.closest('[data-agent-field="specialty"]'),
          )
        : null,
    // WHAT covers it, so a failure names the element in the way rather than
    // only reporting that something is.
    specialtyCoveringTag: specialtyCentre
      ? (() => {
          const hit = document.elementFromPoint(specialtyCentre.x, specialtyCentre.y)
          return hit
            ? `${hit.tagName.toLowerCase()}.${hit.className || '(no class)'}`.slice(0, 90)
            : null
        })()
      : null,
    specialtyCoveringInsideDialog: specialtyCentre
      ? Boolean(
          dialog && dialog.contains(document.elementFromPoint(specialtyCentre.x, specialtyCentre.y)),
        )
      : null,
    // The nearest scrolling ancestor, because "covered by a button" and
    // "scrolled out of its own scroll box" are different defects with different
    // fixes, and the message has to be able to tell them apart.
    specialtyScrollBox: (() => {
      if (!specialty) return null
      let node = specialty.parentElement
      while (node) {
        const overflow = getComputedStyle(node).overflowY
        if (overflow === 'auto' || overflow === 'scroll') return rect(node)
        node = node.parentElement
      }
      return null
    })(),
    // Whether that wrapper ENGAGES. `overflow-y: auto` on a box whose height
    // comes from its own content can never scroll, which is a fact about the two
    // classes on it and not about the fields inside — so it is unaffected by
    // this change, and it is why the add popup clips rather than scrolls.
    specialtyScrollerEngages: (() => {
      if (!specialty) return null
      let node = specialty.parentElement
      while (node) {
        const overflow = getComputedStyle(node).overflowY
        if (overflow === 'auto' || overflow === 'scroll') {
          return {
            scrollHeight: node.scrollHeight,
            clientHeight: node.clientHeight,
            scrolls: node.scrollHeight > node.clientHeight,
            height: Math.round(node.getBoundingClientRect().height),
          }
        }
        node = node.parentElement
      }
      return null
    })(),
    specialtyCoveringName: specialtyCentre
      ? (() => {
          const hit = document.elementFromPoint(specialtyCentre.x, specialtyCentre.y)
          return (hit?.getAttribute('aria-label') || hit?.textContent || '').trim().slice(0, 40)
        })()
      : null,
    specialtyFieldBox: specialtyBox,
    specialtyFieldBoxBeforeScroll: specialtyBoxBeforeScroll,
    specialtyFieldBoxScrolled: specialtyBoxScrolled,
    scrollerAtOpen,
    specialtyInViewAtOpen,
    bodyRegion,
    advancedExists: Boolean(advanced),
    advancedOpenInitially: advanced ? advanced.open : null,
    summaryReachable: Boolean(summary),
    // Containment: a field scrolled out of its own host is a field nobody
    // reaches, and the host is a `position: fixed` box so this is the one place
    // it can happen.
    dialogInsideViewport:
      dialogBox && dialogBox.x >= -1 && dialogBox.y >= -1 && dialogBox.x + dialogBox.w <= window.innerWidth + 1,
    motionMs,
  }
}

/**
 * Take the step an operator takes to reach the add form: the wizard shows a
 * manage list first, and the affordance that reveals the create section is the
 * "Add … Agent" button — which also scrolls the form into view and puts the
 * caret in its first field. Measuring the form without taking that step would
 * measure a state nobody reaches, and at 1.5x text the specialty input really
 * does sit below the fold until it is.
 */
async function clickAddAffordance(page) {
  for (const id of ['empty-add-btn', 'add-new-agent-btn']) {
    const button = await page.$(`[data-testid="${id}"]`)
    if (button) {
      await button.click()
      return id
    }
  }
  throw new Error('the add host offers no affordance to reach its create section')
}

async function main() {
  rmSync(TMP, { recursive: true, force: true })
  mkdirSync(TMP, { recursive: true })
  writeFileSync(join(TMP, 'probe.js'), PROBE_JS)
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
  const served = join(OUT, '.agent-identity-probe')
  if (!existsSync(join(served, 'index.html'))) {
    throw new Error(`probe build missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }

  const http = await serve(OUT)
  const port = http.address().port
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  const results = []
  const keyboard = []
  let reducedMotion = null
  try {
    for (const c of CASES) {
      for (const { host, railWidth } of HOSTS) {
        const page = await browser.newPage({ viewport: c.viewport, reducedMotion: "no-preference" })
        const errors = []
        page.on('pageerror', (e) => errors.push(String(e)))
        await page.goto(`http://127.0.0.1:${port}/.agent-identity-probe/index.html?host=${host}&rail=${railWidth}`, {
          waitUntil: 'networkidle',
        })
        try {
          await page.waitForSelector(
            '[data-testid="agent-identity-form"], [data-testid="add-agent-identity"]',
            { timeout: 15000 },
          )
        } catch (e) {
          console.error(`[${c.label} ${host}] probe did not mount:`, errors, await page.content())
          throw e
        }
        // Theme and text scale go on BEFORE the operator step, not after it. In the
        // product both are already in effect when the dialog opens — the root
        // font size is the operator's browser/OS setting, so it cannot change
        // under a form that is already open. Applying them afterwards re-flows
        // everything below the focused field and leaves it below the fold again
        // without anything scrolling, which measures this harness's ordering
        // rather than the popup's behaviour.
        await page.evaluate(
          ([theme, rootPx]) => {
            document.documentElement.setAttribute('data-theme', theme)
            document.documentElement.style.fontSize = `${rootPx}px`
          },
          [c.theme, c.rootPx],
        )
        await page.waitForTimeout(120)
        // Same reason as the keyboard pass: measure the disclosure where it has
        // content, which is the API tab — and then take the step an operator
        // actually takes to get to the form, because "Add API Agent" is the
        // affordance that reveals the create section and puts the caret in the
        // first field. Measuring a form the operator has not navigated to would
        // be measuring a state nobody reaches.
        if (host === 'add') {
          await page.click('[data-testid="kind-option-api"]')
          await page.waitForTimeout(120)
          await clickAddAffordance(page)
          await page.waitForTimeout(150)
        }
        results.push({
          case: `${c.label} ${host}`,
          host,
          ...(await page.evaluate(MEASURE, { railWidth })),
          // After `MEASURE`, because `CHROME` moves the scroll region and
          // `MEASURE`'s hit tests read live geometry as it returns.
          chrome: await page.evaluate(CHROME),
          pageErrors: errors,
        })
        await page.close()
      }
    }

    // The keyboard half, once per host and outside the theme sweep: it is about
    // focus order, which no amount of colour checking would tell us anything
    // new about.
    for (const { host, railWidth } of HOSTS) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
      const errors = []
      page.on('pageerror', (e) => errors.push(String(e)))
      await page.goto(`http://127.0.0.1:${port}/.agent-identity-probe/index.html?host=${host}&rail=${railWidth}`, {
        waitUntil: 'networkidle',
      })
      await page.waitForSelector('[data-testid="agent-identity-specialty"]', { timeout: 15000 })

      // The wizard opens on its CLI tab, which has no system prompt and
      // therefore nothing for the disclosure to hold. Operability has to be
      // measured where the disclosure has content, so the tab is clicked here
      // rather than the wizard growing a prop for a probe's benefit.
      if (host === 'add') {
        await page.click('[data-testid="kind-option-api"]')
        await page.waitForSelector('[data-testid="agent-identity-advanced"]', { timeout: 15000 })
        await clickAddAffordance(page)
        await page.waitForTimeout(150)
      }
      // Start from the first field rather than from wherever `showModal()` left
      // the caret: the walk is about the ORDER after that point, and a UA that
      // happens to start on the close button would otherwise make the result
      // depend on the browser rather than on the form.
      await page.evaluate(() => {
        const input = document.querySelector('[data-testid="agent-identity-specialty"]')
        if (input) input.focus()
      })
      // Tab from the specialty field. The disclosure is the NEXT focusable
      // thing in the form, so a bounded walk that stops when the summary takes
      // focus is a claim about the tab order rather than a search.
      // Walk until a SUMMARY takes focus. The loop condition is about the
      // summary specifically: an earlier version guarded on "is anything
      // focused", which is true after the first Tab press and so walked exactly
      // one step and reported "never reached".
      const walk = []
      let summaryFocused = false
      for (let i = 0; i < 16 && !summaryFocused; i += 1) {
        await page.keyboard.press('Tab')
        const here = await page.evaluate(() => {
          const active = document.activeElement
          if (!active || active === document.body) return null
          return {
            tag: active.tagName.toLowerCase(),
            testId: active.getAttribute('data-testid'),
            label: (active.textContent || '').trim().slice(0, 28),
          }
        })
        if (!here) break
        walk.push(here.testId || `${here.tag}:${here.label}`)
        summaryFocused = here.tag === 'summary'
      }
      let openedByEnter = null
      let closedBySpace = null
      const reachedTestIds = []
      if (summaryFocused) {
        // Enter on the focused summary is what opens it.
        await page.keyboard.press('Enter')
        await page.waitForTimeout(80)
        openedByEnter = await page.evaluate(() => {
          const d = document.querySelector('[data-testid="agent-identity-advanced"]')
          return d ? d.open : null
        })
        // With it open, walk on and record what focus can actually reach. Every
        // field in Advanced has to be in here, or "nothing became harder to
        // reach" is not true.
        for (let i = 0; i < 14; i += 1) {
          await page.keyboard.press('Tab')
          const id = await page.evaluate(() => {
            const active = document.activeElement
            if (!active || active.tagName.toLowerCase() === 'body') return null
            return active.getAttribute('data-testid') || `${active.tagName.toLowerCase()}:${(active.textContent || '').trim().slice(0, 24)}`
          })
          if (id) reachedTestIds.push(id)
        }
        await page.evaluate(() => {
          const d = document.querySelector('[data-testid="agent-identity-advanced"]')
          if (d && d.open) d.querySelector('summary')?.focus()
        })
        await page.keyboard.press(' ')
        await page.waitForTimeout(80)
        closedBySpace = await page.evaluate(() => {
          const d = document.querySelector('[data-testid="agent-identity-advanced"]')
          return d ? d.open : null
        })
      }
      keyboard.push({ host, walk, summaryFocused, openedByEnter, closedBySpace, reachedTestIds, pageErrors: errors })
      await page.close()
    }

    // Reduced motion needs the media feature itself, so it is its own context.
    const reduced = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' })
    await reduced.goto(`http://127.0.0.1:${port}/.agent-identity-probe/index.html?host=edit&rail=260`, {
      waitUntil: 'networkidle',
    })
    await reduced.waitForSelector('[data-testid="agent-identity-form"]', { timeout: 15000 })
    reducedMotion = await reduced.evaluate(MEASURE, { railWidth: 260 })
    await reduced.close()
  } finally {
    await browser.close()
    http.close()
  }

  const failures = []
  const fail = (label, msg) => failures.push(`[${label}] ${msg}`)
  console.log(JSON.stringify({ results, keyboard, reducedMotion: { motionMs: reducedMotion?.motionMs ?? null } }, null, 2))

  // `row`, not `r`: the measure callback above is serialised into the page and
  // declares its own `r`, and shadowing here made every reference read as the
  // page-side one.
  for (const row of results) {
    const r = row
    if (r.pageErrors.length) fail(r.case, `page threw: ${r.pageErrors.join(' | ')}`)
    if (!r.mounted) {
      fail(r.case, 'the probe did not mount — it measured nothing')
      continue
    }
    if (r.advancedExists && r.advancedOpenInitially) {
      fail(r.case, 'the Advanced disclosure shipped open, so it is not collapsed by default')
    }
    if (r.host === 'add' && !r.advancedExists) {
      fail(r.case, 'the add host has no Advanced disclosure — the hosts are not the same body')
    }

    // 1. THE TOP-LAYER GATE. Each of these is a different way the popup could
    //    be trapped, and each is a measured number rather than an argument.
    if (r.isModal !== true) fail(r.case, 'the dialog is not in the top layer, so it can be painted under chrome')
    if (r.centreOffsetFromViewportCentre !== null && r.centreOffsetFromViewportCentre > 2) {
      fail(
        r.case,
        `the popup's centre is ${r.centreOffsetFromViewportCentre}px from the viewport's centre — ` +
          `it is laid out inside its ${r.railWidth}px host, which is the trap this gate exists to rule out`,
      )
    }
    if (r.topAtCentreInsideDialog === false) {
      fail(r.case, `something paints over the popup's centre (found <${r.topAtCentreTag}>)`)
    }

    // 3. THE ORDER GATE. The specialty is what routing reads, so it is first,
    //    and it is not inside the disclosure.
    if (!r.specialtyFirst) fail(r.case, `field order begins with ${JSON.stringify(r.fieldOrder)}`)
    // The disclosure has to be what HOLDS the plumbing, and never an empty box.
    if (r.advancedExists && r.advancedFieldOrder.length === 0) {
      fail(r.case, 'the disclosure rendered with nothing in it, so it advertises settings that do not exist')
    }
    if (!r.advancedExists && r.advancedFieldOrder.length) {
      fail(r.case, 'advanced fields rendered with no disclosure to hold them')
    }
    // "Provider / model before the system instruction" is only a question where
    // there is more than one thing in there. The add host has exactly one — its
    // namespace isolation keeps the inference picker out of the wizard, asserted
    // in ProviderNamespaceIsolation.test.tsx — so the ordering claim belongs to
    // the edit host and claiming it here would be claiming something the add
    // host cannot satisfy rather than something it should.
    if (r.advancedFieldOrder.length > 1 && r.advancedFieldOrder[0] !== 'inference') {
      fail(
        r.case,
        `the disclosure opens onto ${JSON.stringify(r.advancedFieldOrder)}, so the field an operator ` +
          'actually sets is not the first thing they see',
      )
    }
    if (r.specialtyAboveSummary === false) {
      fail(r.case, 'the specialty field renders BELOW the Advanced summary, contradicting the DOM order')
    }
    if (r.specialtyTopmostAtItsOwnCentre === false) {
      fail(
        r.case,
        'the first field an operator is asked to fill in is not reachable even scrolled into view: ' +
          `<${r.specialtyCoveringTag} "${r.specialtyCoveringName}"> covers it at ` +
          `${JSON.stringify(r.specialtyFieldBoxScrolled)} inside scroll box ${JSON.stringify(r.specialtyScrollBox)}`,
      )
    }
    // THE SCROLL GATE. The add popup pins its dialog box to a viewport height and
    // hides the overflow, so its form has to scroll inside the box. It did not:
    // the wrapper the wizard uses for exactly that took its height from its own
    // content, so `overflow-y-auto` on it was inert and the form was clipped
    // past the bottom of the dialog with no way to reach it. The height chain
    // that lost the definite size is `.modal-box` (`h-[85vh]`) → `.modal-content`
    // → the wrapper's `h-full`, and `h-full` resolved to `auto` because
    // `.modal-content` sized itself to its content instead of taking the
    // leftover. These are measured numbers, not class names: a class list cannot
    // distinguish a wrapper that scrolls from one that cannot.
    if (r.host === 'add') {
      if (!r.scrollerAtOpen) {
        fail(r.case, 'the add popup has no scroll region, so a long form can only ever be clipped')
      } else {
        if (!r.scrollerAtOpen.scrolls) {
          fail(
            r.case,
            `the add popup's form cannot scroll: scrollHeight ${r.scrollerAtOpen.scrollHeight} <= clientHeight ` +
              `${r.scrollerAtOpen.clientHeight} at scrollTop ${r.scrollerAtOpen.scrollTop}, so the region is as ` +
              'tall as its content and everything past the bottom of the dialog is unreachable',
          )
        }
        if (r.specialtyInViewAtOpen !== true) {
          fail(
            r.case,
            'the first field an operator is asked to fill in is not in view when the create section opens: ' +
              `${JSON.stringify(r.specialtyFieldBoxBeforeScroll)} against scroll box ` +
              `${JSON.stringify(r.scrollerAtOpen.box)} at scrollTop ${r.scrollerAtOpen.scrollTop}`,
          )
        }
      }
    } else {
      // The edit host scrolls nothing, and must keep scrolling nothing. It
      // supplies its own flex column to `className`, so if `.modal-content`
      // became a flex container the sidepane's `flex-1` root would start
      // resolving against that box — a silent layout change to a different
      // surface, from a change made for this one. `display` is the property that
      // decides it, and it is reported on every run either way.
      if (r.bodyRegion && r.bodyRegion.display !== 'block') {
        fail(
          r.case,
          `the sidepane's content region is \`display: ${r.bodyRegion.display}\`, so its own flex declarations ` +
            `now resolve against the dialog chrome (${JSON.stringify(r.bodyRegion)})`,
        )
      }
    }

    // CHROME REACHABILITY. "In view when the popup opens" and "in view
    // afterwards" are different claims, and a region that scrolls can satisfy
    // the first and fail the second: chrome that scrolled past the end of the
    // range and could not come back is chrome the operator lost. So each end of
    // the scroll range is asked, for the add host, whether the dialog's own
    // header and its submit action are fully inside the region there. The edit
    // host scrolls nothing, so its landmarks are read and reported rather than
    // demanded — they are the numbers a change to the shared chrome is checked
    // against.
    const ch = r.chrome
    if (r.host === 'add') {
      if (!ch || !ch.hasRegion) {
        fail(r.case, 'the add popup has no scroll region to keep its chrome inside')
      } else {
        // At ONE end or the other, never neither: that is what "reachable"
        // means for something inside a scrolling region. The header is at the
        // top of the range and the submit action at the bottom, so demanding
        // both at both ends would be demanding that nothing scrolls — which is
        // the defect this gate was written for, restated as a requirement.
        for (const key of Object.keys(ch.atTop)) {
          if (ch.atTop[key] !== true && ch.atEnd[key] !== true) {
            fail(
              r.case,
              `the popup's \`${key}\` is outside its scroll region at BOTH ends of the range ` +
                `(top: ${ch.atTop[key]}, end: ${ch.atEnd[key]}), so scrolling cannot bring it into view — ` +
                `${JSON.stringify(ch.landmarks[key])} in a region with max scrollTop ${ch.maxScrollTop}`,
            )
          }
        }
      }
    }

    // Legibility, both themes and both text scales.
    if (r.specialtyFontPx !== null && r.specialtyFontPx < 12) {
      fail(r.case, `the specialty field renders at ${r.specialtyFontPx}px, below 12px`)
    }
    if (r.dialogInsideViewport === false) {
      fail(r.case, `the dialog box escapes the viewport (${JSON.stringify(r.dialogBox)})`)
    }
  }

  for (const k of keyboard) {
    if (k.pageErrors.length) fail(`keyboard ${k.host}`, `page threw: ${k.pageErrors.join(' | ')}`)
    if (!k.summaryFocused) {
      fail(
        `keyboard ${k.host}`,
        `Tab from the first field never reached the Advanced summary (walked ${JSON.stringify(k.walk)}), ` +
          'so the disclosure is not keyboard-operable',
      )
    }
    if (k.openedByEnter === null || k.openedByEnter === false) {
      fail(`keyboard ${k.host}`, 'Enter on the focused summary did not open the disclosure')
    }
    const reachable = new Set(k.reachedTestIds)
    // Per host, because the add host DECLARES role / effort / workspace away:
    // each needs an agent id, an existing model family, or a seat that runs, and
    // none of those exists before the create call returns. Demanding them there
    // would assert the opposite of the design. The disclosure's own content is
    // demanded of both hosts, because both render it.
    const required =
      k.host === 'add'
        ? ['agent-identity-instructions']
        : [
            'agent-identity-instructions',
            'agent-identity-role',
            'agent-identity-effort',
            'agent-identity-workspace',
          ]
    for (const id of required) {
      if (!reachable.has(id)) {
        fail(`keyboard ${k.host}`, `Tab never reached ${id}, so a field became harder to reach than it was`)
      }
    }
    if (k.closedBySpace !== false) {
      fail(`keyboard ${k.host}`, 'Space on the focused summary did not close the disclosure')
    }
  }

  // THE ONE-COMPONENT CLAIM, measured. Each host renders the fields its seat
  // has, so the sets differ by construction; what must NOT differ is their
  // relative order. An add host that put its name above the specialty would
  // pass every per-host check above and fail this one.
  const byHost = new Map()
  for (const row of results) {
    if (!byHost.has(row.host)) byHost.set(row.host, row.fieldOrder)
  }
  const hosts = [...byHost.keys()]
  if (hosts.length > 1) {
    const referenceHost = hosts.includes('edit') ? 'edit' : hosts[0]
    const reference = byHost.get(referenceHost)
    for (const host of hosts.filter((name) => name !== referenceHost)) {
      const order = byHost.get(host)
      let cursor = 0
      for (const field of order) {
        const at = reference.indexOf(field, cursor)
        if (at === -1) {
          fail(
            `order ${host}`,
            `${JSON.stringify(order)} is not a subsequence of the ${referenceHost} host's ` +
              `${JSON.stringify(reference)} — the two bodies disagree about order, which is the one ` +
              'thing a shared component exists to prevent',
          )
          break
        }
        cursor = at + 1
      }
    }
  }

  if (reducedMotion === null) {
    failures.push('[prefers-reduced-motion: reduce] the reduced-motion context never reported a measurement')
  } else if (reducedMotion.motionMs > 0) {
    failures.push(
      `[prefers-reduced-motion: reduce] a 900ms transition on the disclosure still resolves to ${reducedMotion.motionMs}ms — the guard did not apply`,
    )
  }

  for (const row of results.filter((entry) => entry.case.includes('1.5x'))) {
    if (row.rootPx !== 24) fail(row.case, `the 1.5x case measured at a ${row.rootPx}px root — the text scale was not applied`)
  }

  if (failures.length) {
    console.error('\nFAIL')
    for (const line of failures) console.error(`  - ${line}`)
    process.exitCode = 1
    return
  }
  console.log(
    '\nPASS: both hosts render the same field order with the specialty first and Advanced collapsed; ' +
      'each popup is a top-layer dialog centred on the viewport and painting above the chrome under the ' +
      "product's own containment classes; and the disclosure opens on Enter, closes on Space, and keeps " +
      'every field on the Tab path with reduced motion applied.',
  )
}

try {
  await main()
} finally {
  rmSync(TMP, { recursive: true, force: true })
}