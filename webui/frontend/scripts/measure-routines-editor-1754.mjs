#!/usr/bin/env node
/**
 * #1754 — the routine editor opened from the Routines overlay, measured in a
 * real engine.
 *
 * The defect this measures
 * ------------------------
 * `AgentCalendarView` mounted the shared `RoutineEditorDialog` as a SIBLING
 * *before* the overlay that owns it, and both render `fixed inset-0 z-50`. Two
 * fixed layers at the same `z-index` are separated by document order alone, so
 * the overlay — later in the DOM — painted over the whole editor and took every
 * pointer event. Measured on a deployed build at 1440x900: the editor's DOM rect
 * was the viewport, its three stages and every control were present, and **0 of
 * 25** `elementFromPoint` samples across its root, panel, three stages, Trigger
 * select, Test and Close reached it; the top interceptor at those points was the
 * calendar's own `calendar-grid`; a real (unforced) click on the Trigger select
 * and on the editor's Close timed out at 6 s; 24 `Tab` presses never put focus
 * in the dialog; and the full-viewport pixel diff between "overlay alone" and
 * "overlay + editor open" was 1.47 % — the editor's extra scrim and nothing
 * else. Hiding the overlay (`display:none`, page-local) took the same grid to
 * 25/25, which is what makes the overlay the cause rather than the dialog's own
 * geometry.
 *
 * What this harness asserts, and why each question needs an engine
 * -----------------------------------------------------------------
 *  1. **REACHABILITY.** For every control the operator has to use — the Name
 *     input, the Trigger select, the instruction textarea, Test, Save, Cancel,
 *     Close and each of the three stages — a 5x5 grid of `elementFromPoint`
 *     samples is taken across its own rect. The verdict is per-sample
 *     membership in the editor's subtree, so "something was hit" cannot pass as
 *     "the editor was hit". jsdom has no hit testing at all, and a class name
 *     cannot see paint order.
 *  2. **VISIBLE BOUNDS.** Each control's rect must be inside the viewport and
 *     inside the dialog's own panel, with a non-zero box. A control scrolled out
 *     of the panel, clipped by it, or laid out in the rail column is not
 *     operable however it is stacked.
 *  3. **CONTAINMENT.** The editor's own rect must cover the viewport. This is
 *     the check a `z-index` bump cannot satisfy on its own, and it is also what
 *     catches a fixed descendant resolving against a containing block it was
 *     never meant to have (`contain: layout`, `filter`, `backdrop-filter`):
 *     painted in the right order, but only over 260px of rail.
 *  4. **ORDER.** The editor must be a descendant of the overlay that opened it,
 *     and later than the overlay's panel. A dialog that is a sibling of its
 *     modal works only while no z-index happens to be large enough; a dialog
 *     that is the modal's own child cannot be painted under it at all.
 *  5. **POINTER.** Real, unforced clicks through the calendar's own "New
 *     routine" entry: type a name, pick a target seat, press Save, and require
 *     the request to reach the fixture with that seat on it. A click the engine
 *     reports as blocked is recorded as a failure rather than scored.
 *  6. **KEYBOARD.** Real `Tab` presses from inside the open editor, and the
 *     Escape order: the first Escape closes the editor and leaves the overlay
 *     up, the second closes the overlay. This is what a z-index change alone
 *     cannot deliver — with the editor outside the overlay's trap, Escape and
 *     Tab still belong to the calendar, so the editor is a dead control that
 *     merely paints on top.
 *  7. **DISMISSAL + REOPEN.** The editor's own backdrop, its Cancel, and the
 *     calendar's re-entry, each measured, because "it became visible" is not
 *     "it can be dismissed and opened again".
 *
 * Everything runs against the app's own Tailwind + daisyUI pipeline, and every
 * write goes to a disposable in-page fixture. No deployed instance is touched,
 * no routine is persisted anywhere, and nothing here runs a routine or calls a
 * model.
 *
 *   node scripts/measure-routines-editor-1754.mjs
 *
 * `OS_PROBE_EVIDENCE_DIR=<dir>` keeps the screenshots, the recording and the
 * JSON report instead of deleting them with the scratch build.
 */
import { chromium } from 'playwright'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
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

const HERE = dirname(fileURLToPath(import.meta.url))
const FRONTEND = resolve(HERE, '..')
/** Scratch directory. `dist/` is never written — another agent may own it. */
const TMP = join(FRONTEND, '.routines-editor-probe')
const OUT = join(TMP, 'build')
const EVIDENCE = process.env.OS_PROBE_EVIDENCE_DIR ? resolve(process.env.OS_PROBE_EVIDENCE_DIR) : null

/**
 * Both themes, both text scales, a phone and a desktop.
 *
 * The desktop cases carry the geometry the defect was reported at. The phone
 * case is not optional: the overlay's padding is `p-2 sm:p-4`, so a phone and a
 * desktop do not lay the editor out against the same box, and a containment
 * claim measured only at 1440x900 is a claim about half the product. 1.5x text
 * is a mainstream Android accessibility setting, and it is the case where a
 * dialog box with a max height starts clipping its own Save row.
 */
const CASES = [
  { label: 'desktop dark 1.0x', theme: 'dark', rootPx: 16, viewport: { width: 1440, height: 900 }, full: true },
  { label: 'desktop light 1.0x', theme: 'light', rootPx: 16, viewport: { width: 1440, height: 900 }, full: false },
  { label: 'desktop dark 1.5x', theme: 'dark', rootPx: 24, viewport: { width: 1440, height: 900 }, full: false },
  { label: 'phone dark 1.0x', theme: 'dark', rootPx: 16, viewport: { width: 390, height: 844 }, full: true },
]

/**
 * The ancestry, replicated rather than mounted.
 *
 * In the product `AgentSidebar` renders the calendar overlay AFTER its own
 * `<aside>`, from a fragment root, so the overlay is a child of
 * `div[data-testid="rail-dock-row"]` — the chain the deployed measurement
 * reported (`DIV[routine-editor-dialog] → DIV[rail-dock-row] → DIV → DIV →
 * BODY`). `.os-agent-sidebar` carries `container-type: inline-size` (implied
 * `contain: layout`), which makes it a containing block for fixed descendants;
 * reproducing it here is what makes a fixed editor that escaped sideways fail
 * here rather than on a reviewer's machine. Mounting the real `AgentSidebar`
 * would drag in every rail query and the rail's websocket, and then the thing
 * under test would be "did the rail mount".
 */
const PROBE_JS = `import { createRoot } from 'react-dom/client'
import { createElement as h, useEffect, useState } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../src/index.css'
import AgentCalendarView from '../src/components/AgentCalendarView'

/**
 * A disposable fixture API. It answers the two reads the overlay makes, records
 * every write, and refuses everything else. The created routine is assembled
 * here and nowhere else: this harness must not be able to persist anything, and
 * it must not be able to run a routine.
 */
const SEATS = [
  { id: 'codey', name: 'Codey', kind: 'api' },
  { id: 'reviewer', name: 'Reviewer', kind: 'cli' },
]
const FIXTURE_ROUTINE = {
  id: 'r-fixture',
  name: 'Nightly review',
  instruction: 'Review the day.',
  active: true,
  agent_id: 'codey',
  model: '',
  when_to_run: 'Cron 0 3 * * *',
  next_run: null,
  trigger: { kind: 'cron', expression: '0 3 * * *' },
  history: [{ id: 'h-1', ran_at: '2026-01-14T03:00:00', status: 'success', source: 'schedule' }],
}
const writes = []
globalThis.__fixtureWrites = writes
globalThis.fetch = async (input, init) => {
  const url = String(input)
  const method = (init && init.method) || 'GET'
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  if (method === 'GET' && url.startsWith('/v1/routines')) {
    return json({ object: 'routine_list', agent_id: '', routines: [FIXTURE_ROUTINE] })
  }
  if (method === 'POST' && url.includes('/routines/')) {
    const body = JSON.parse(String(init.body || '{}'))
    writes.push({ url, method, body })
    return json({ ...FIXTURE_ROUTINE, ...body, id: 'r-fixture-created' })
  }
  if (method === 'GET') return json({ object: 'list', profiles: [], tools: [], items: [] })
  return json({ error: 'fixture: ' + method + ' ' + url + ' is not served' }, 404)
}

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

function Rail() {
  return h(
    'aside',
    { className: 'os-agent-sidebar flex-none', style: { width: '260px' } },
    h('div', { className: 'p-3 text-sm' }, 'rail stands behind the overlay'),
  )
}

/**
 * The overlay is mounted and UNMOUNTED for real, the way AgentSidebar does it
 * (calendarOpen ? <AgentCalendarView/> : null). An onClose that did nothing would
 * leave the second Escape unmeasurable and quietly turn "Escape closes the
 * overlay" into an assertion about a prop.
 */
function Subject() {
  const [open, setOpen] = useState(true)
  useEffect(() => {
    globalThis.__overlayCloses = (globalThis.__overlayCloses || 0) + (open ? 0 : 1)
  }, [open])
  return open
    ? h(AgentCalendarView, {
        open: true,
        onClose: () => setOpen(false),
        agents: SEATS,
        now: new Date(2026, 0, 15),
      })
    : h('div', { className: 'p-6 text-sm' }, 'the overlay closed; the rail is back')
}

createRoot(document.getElementById('root')).render(
  h(
    MemoryRouter,
    { initialEntries: ['/chat?blueprint=codey'] },
    h(
      QueryClientProvider,
      { client },
      h('div', { className: 'os-app-viewport flex min-h-screen bg-base-100 text-base-content' }, [
        h('div', { className: 'flex min-h-0 flex-1', 'data-testid': 'rail-dock-row' }, [
          h(Rail),
          h(Subject),
        ]),
      ]),
    ),
  ),
)
`

const PROBE_HTML = `<!doctype html>
<html lang="en" data-theme="light">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>routines editor probe</title>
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
 * Geometry, stacking and hit tests, read INSIDE the page.
 *
 * Every number here is read from the engine: `getBoundingClientRect` for boxes,
 * `elementFromPoint` for what would actually receive the click, and
 * `getComputedStyle` for the two layer declarations. Targets are found by
 * testid/label/text, never by the class that declares the position — matching
 * that class is exactly what passed while the editor was unreachable.
 */
const MEASURE = () => {
  const rect = (el) => {
    if (!el) return null
    const box = el.getBoundingClientRect()
    return { x: +box.x.toFixed(2), y: +box.y.toFixed(2), w: +box.width.toFixed(2), h: +box.height.toFixed(2) }
  }
  const viewport = { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight }
  const editor = document.querySelector('[data-testid="routine-editor-dialog"]')
  const overlay = document.querySelector('[data-testid="agent-calendar-overlay"]')
  const panel = overlay ? overlay.querySelector('[data-testid="agent-calendar-view"]') : null
  const editorPanel = editor ? editor.querySelector(':scope > div') : null
  const byTestId = (id) => document.querySelector('[data-testid="' + id + '"]')
  const labelled = (tag, text) => {
    if (!editor) return null
    for (const label of editor.querySelectorAll('label')) {
      if ((label.textContent || '').trim() !== text) continue
      const found = label.htmlFor ? document.getElementById(label.htmlFor) : label.querySelector(tag)
      if (found) return found
    }
    return null
  }
  const byText = (text) => {
    if (!editor) return null
    for (const node of editor.querySelectorAll('button')) {
      if ((node.textContent || '').trim() === text) return node
    }
    return null
  }
  const targets = [
    { id: 'dialog-root', el: editor },
    { id: 'dialog-panel', el: editorPanel },
    { id: 'stage-trigger', el: byTestId('routine-stage-trigger') },
    { id: 'stage-action', el: byTestId('routine-stage-action') },
    { id: 'stage-agent', el: byTestId('routine-stage-agent') },
    { id: 'name-input', el: labelled('input', 'Name') },
    { id: 'trigger-select', el: labelled('select', 'Trigger') },
    { id: 'instruction-textarea', el: editor ? editor.querySelector('textarea') : null },
    { id: 'test-button', el: byTestId('routine-editor-test') },
    { id: 'save-button', el: byTestId('routine-editor-save') },
    { id: 'cancel-button', el: byText('Cancel') },
    { id: 'close-button', el: document.querySelector('[aria-label="Close routine editor"]') },
  ]

  /**
   * 5x5 samples across a control's own rect. The centre sample is included
   * because that is where a real click lands; the corners are included because a
   * control can be half covered and still pass its centre.
   *
   * A sample counts as REACHABLE only when the node the engine returns is the
   * control, a descendant of it, or an ancestor of it (a `<label>` wrapping its
   * input, a `<legend>` over its fieldset). It counts as FOREIGN when the node
   * is inside the overlay but outside the editor — the signature of the defect
   * this gate exists for.
   *
   * Points outside the viewport are not counted at all rather than counted as
   * unreachable: a control scrolled past the end of the dialog's own scroll
   * region has no point to hit yet, and that is a different claim from "the
   * overlay is on top of it". Both positions of the scroll range are probed, and
   * the verdict asks for reachability at one of them.
   */
  const grid = (el) => {
    const box = el.getBoundingClientRect()
    const out = { total: 0, reachable: 0, foreign: 0, foreignTags: [], rect: rect(el) }
    for (let row = 1; row <= 5; row += 1) {
      for (let col = 1; col <= 5; col += 1) {
        const x = box.x + (box.width * col) / 6
        const y = box.y + (box.height * row) / 6
        if (x < 0 || y < 0 || x >= viewport.w || y >= viewport.h) continue
        const hit = document.elementFromPoint(x, y)
        out.total += 1
        if (!hit) continue
        const insideEditor = hit === editor || editor.contains(hit) || el.contains(hit) || hit.contains(el)
        const insideOverlayOnly = overlay && !insideEditor && (hit === overlay || overlay.contains(hit))
        if (insideEditor) out.reachable += 1
        if (insideOverlayOnly) {
          out.foreign += 1
          const tag = hit.getAttribute('data-testid') || hit.tagName.toLowerCase()
          if (!out.foreignTags.includes(tag)) out.foreignTags.push(tag)
        }
      }
    }
    return out
  }

  /**
   * The dialog's own scroll region, if it has one. The panel is
   * `max-h-[85vh] overflow-y-auto`, so a long form scrolls INSIDE the dialog and
   * its action row can sit below the visible box. That is a layout property, not
   * the defect; it is measured across the scroll range rather than asserted
   * away, because "in view when it opens" and "reachable once scrolled" are
   * different claims and only the second is what an operator needs.
   *
   * FIVE positions, not the two ends. At 1.5x text the instruction fieldset is
   * taller than the gap between the extremes, so a two-point probe reports it
   * clipped at the top AND at the bottom and calls a control unreachable that a
   * scroll of 40% shows in full. The verdict asks whether a position exists.
   */
  let scrollRegion = editorPanel
  while (scrollRegion) {
    const overflow = getComputedStyle(scrollRegion).overflowY
    if (overflow === 'auto' || overflow === 'scroll') break
    scrollRegion = scrollRegion.parentElement
  }
  const SCROLL_STEPS = [0, 0.25, 0.5, 0.75, 1]
  const scrollProbe = (fn) => {
    if (!scrollRegion) return [fn()]
    const max = Math.max(0, scrollRegion.scrollHeight - scrollRegion.clientHeight)
    const out = SCROLL_STEPS.map((fraction) => {
      scrollRegion.scrollTop = Math.round(max * fraction)
      return fn()
    })
    scrollRegion.scrollTop = 0
    return out
  }

  const chain = (el) => {
    const out = []
    for (let node = el; node && node !== document.body; node = node.parentElement) {
      out.push(node.getAttribute('data-testid') || node.tagName.toLowerCase())
    }
    return out
  }
  const computed = (el) => {
    if (!el) return null
    const style = getComputedStyle(el)
    return { position: style.position, zIndex: style.zIndex, display: style.display }
  }
  const within = (inner, outer, pad) => {
    const slack = pad === undefined ? 0.5 : pad
    if (!inner || !outer) return null
    return (
      inner.x >= outer.x - slack &&
      inner.y >= outer.y - slack &&
      inner.x + inner.w <= outer.x + outer.w + slack &&
      inner.y + inner.h <= outer.y + outer.h + slack
    )
  }

  const editorRect = rect(editor)
  const panelRect = rect(editorPanel)
  const centre = editorRect ? { x: editorRect.x + editorRect.w / 2, y: editorRect.y + editorRect.h / 2 } : null
  const centreHit = centre ? document.elementFromPoint(centre.x, centre.y) : null

  return {
    mounted: Boolean(editor && overlay),
    viewport,
    theme: document.documentElement.getAttribute('data-theme'),
    rootPx: Math.round(parseFloat(getComputedStyle(document.documentElement).fontSize)),
    editorRect,
    panelRect,
    overlayRect: rect(overlay),
    editorStyle: computed(editor),
    overlayStyle: computed(overlay),
    panelStyle: computed(panel),
    /** Containment: the editor's own layer is viewport-sized. */
    editorCoversViewport:
      editorRect !== null && within(viewport, editorRect, 1) && editorRect.w >= viewport.w - 2 && editorRect.h >= viewport.h - 2,
    /** Order: the editor belongs to the overlay that opened it. */
    editorInsideOverlay: Boolean(editor && overlay && overlay.contains(editor)),
    editorAfterPanel: Boolean(panel && editor && !!(panel.compareDocumentPosition(editor) & Node.DOCUMENT_POSITION_FOLLOWING)),
    editorChain: editor ? chain(editor) : [],
    centreHitTestId: centreHit ? centreHit.getAttribute('data-testid') || centreHit.tagName.toLowerCase() : null,
    centreHitInsideEditor: Boolean(centreHit && editor && (centreHit === editor || editor.contains(centreHit))),
    scrollRegion: scrollRegion === editorPanel ? 'dialog-panel' : scrollRegion ? scrollRegion.tagName.toLowerCase() : null,
    maxScrollTop: scrollRegion ? Math.max(0, scrollRegion.scrollHeight - scrollRegion.clientHeight) : 0,
    grids: targets.map((t) => {
      if (!t.el) return { id: t.id, present: false, at: [] }
      return { id: t.id, present: true, at: scrollProbe(() => grid(t.el)) }
    }),
    /** Bounds: every control is inside the viewport and inside its own panel. */
    controls: targets
      .filter((t) => t.id !== 'dialog-root' && t.id !== 'dialog-panel')
      .map((t) => {
        const at = scrollProbe(() => {
          const box = rect(t.el)
          return {
            rect: box,
            nonZero: Boolean(box && box.w > 0 && box.h > 0),
            inViewport: within(box, viewport),
            inPanel: within(box, panelRect),
          }
        })
        return {
          id: t.id,
          present: Boolean(t.el),
          at,
          /** True when the control is fully visible without scrolling the dialog. */
          needsScroll: !(at[0].inViewport === true && at[0].inPanel === true),
          inViewportSomewhere: at.some((b) => b.inViewport === true),
          inPanelSomewhere: at.some((b) => b.inPanel === true),
        }
      }),
  }
}

/** What the fixture was asked to write, and what focus currently sits on. */
const STATE = () => {
  const editor = document.querySelector('[data-testid="routine-editor-dialog"]')
  const target = document.querySelector('[data-testid="routine-target-seat"]')
  const active = document.activeElement
  // The Name field BY ITS LABEL. `querySelector('input')` would find the armed
  // toggle's checkbox first and report a value that was never typed into.
  let nameValue = null
  if (editor) {
    for (const label of editor.querySelectorAll('label')) {
      if ((label.textContent || '').trim() !== 'Name') continue
      const input = label.htmlFor ? document.getElementById(label.htmlFor) : label.querySelector('input')
      if (input) nameValue = input.value
    }
  }
  return {
    writes: (globalThis.__fixtureWrites || []).map((w) => ({
      url: w.url,
      method: w.method,
      name: w.body ? w.body.name : null,
      instruction: w.body ? w.body.instruction : null,
    })),
    nameValue,
    seat: target ? (target.textContent || '').trim() : null,
    editorOpen: Boolean(editor),
    overlayOpen: Boolean(document.querySelector('[data-testid="agent-calendar-overlay"]')),
    overlayUnmounted: document.body.textContent.includes('the overlay closed'),
    active: !active || active === document.body ? null : active.getAttribute('data-testid') || active.getAttribute('aria-label') || active.tagName.toLowerCase(),
    activeInsideEditor: Boolean(editor && active && editor.contains(active)),
  }
}

async function openEditor(page) {
  await page.click('[data-testid="calendar-new-routine"]')
  await page.waitForSelector('[data-testid="routine-editor-dialog"]', { timeout: 15000 })
  await page.waitForTimeout(150)
}

async function runCase(browser, port, c, evidence) {
  const page = await browser.newPage({ viewport: c.viewport, reducedMotion: 'no-preference' })
  const errors = []
  const blocked = []
  page.on('pageerror', (e) => errors.push(String(e)))
  const slug = c.label.replace(/[^a-z0-9]+/gi, '-')
  await page.goto(`http://127.0.0.1:${port}/.routines-editor-probe/index.html`, { waitUntil: 'networkidle' })
  await page.waitForSelector('[data-testid="agent-calendar-overlay"]', { timeout: 20000 })
  // Theme and text scale go on BEFORE the operator step, for the reason
  // measure-agent-identity-2096.mjs sets out: in the product both are already in
  // effect when the overlay opens, and applying them afterwards re-flows the
  // dialog under a measure that has already been taken.
  await page.evaluate(
    ([theme, rootPx]) => {
      document.documentElement.setAttribute('data-theme', theme)
      document.documentElement.style.fontSize = `${rootPx}px`
    },
    [c.theme, c.rootPx],
  )
  await page.waitForTimeout(120)

  // The operator's own entry, clicked for real. `page.click` waits for
  // actionability and rejects a covered target, which is the honest version of
  // the deployed "blocked, 6002 ms timeout" measurement — except that it is
  // recorded as a named step failure instead of aborting the whole run, so the
  // geometry below it is still reported.
  const step = async (label, fn) => {
    try {
      return await fn()
    } catch (err) {
      blocked.push(`${label}: ${String(err).split('\n')[0]}`)
      return null
    }
  }
  const steps = { blocked }

  await step('open through the calendar entry', () => openEditor(page))
  const measured = await page.evaluate(MEASURE)
  if (c.theme === 'dark') {
    await page.screenshot({ path: join(evidence, `editor-${slug}.png`) }).catch(() => {})
  }

  if (c.full) {
    // 1. Type into the Name field: a real key event, so a field that cannot be
    //    focused shows up as an unchanged value rather than as a passing click.
    await step('focus the Name field', async () => {
      await page.getByLabel('Name', { exact: true }).click({ timeout: 6000 })
      // The field arrives holding the draft's default name, so the typed value is
      // selected first: "the request carried what was typed" is the claim, and
      // appending to a default would make the assertion read as a failure.
      await page.keyboard.press('ControlOrMeta+a')
      await page.keyboard.type('Probe routine')
      return page.evaluate(STATE)
    }).then((state) => {
      steps.afterTyping = state
      steps.typedName = state ? state.nameValue : null
    })

    // 2. Choose a different target seat, so the save below proves the request
    //    carries the seat the operator picked rather than the calendar default.
    await step('pick the reviewer seat', async () => {
      await page.click('[data-testid="routine-seat-picker-toggle"]', { timeout: 6000 })
      await page.waitForSelector('[data-testid="routine-seat-option-reviewer"]', { timeout: 6000 })
      await page.click('[data-testid="routine-seat-option-reviewer"]', { timeout: 6000 })
    })
    steps.seatAfterPick = await page.evaluate(STATE)

    // 3. Save, for real. The write lands on the disposable fixture.
    await step('press Save', async () => {
      await page.click('[data-testid="routine-editor-save"]', { timeout: 6000 })
      await page.waitForTimeout(300)
    })
    steps.afterSave = await page.evaluate(STATE)

    // 4. Reopen through the calendar entry: a dialog that cannot be opened twice
    //    is not a dialog.
    await step('reopen through the calendar entry', () => openEditor(page))
    steps.afterReopen = await page.evaluate(STATE)

    // 5. Cancel closes the editor and leaves the overlay up.
    await step('press Cancel', async () => {
      await page
        .locator('[data-testid="routine-editor-dialog"] button', { hasText: /^Cancel$/ })
        .click({ timeout: 6000 })
      await page.waitForTimeout(250)
    })
    steps.afterCancel = await page.evaluate(STATE)

    // 6. The editor's OWN backdrop, at a point inside its layer but outside its
    //    panel, and chosen from the measured geometry rather than a selector.
    await step('reopen for the backdrop click', () => openEditor(page))
    const backdrop = await page.evaluate(() => {
      const editor = document.querySelector('[data-testid="routine-editor-dialog"]')
      const panel = editor.querySelector(':scope > div')
      const e = editor.getBoundingClientRect()
      const p = panel.getBoundingClientRect()
      return { x: Math.round(e.x + 8), y: Math.round(e.y + 8), panelX: Math.round(p.x), panelY: Math.round(p.y) }
    })
    await step("click the editor's own backdrop", async () => {
      await page.mouse.click(backdrop.x, backdrop.y)
      await page.waitForTimeout(250)
    })
    steps.afterBackdrop = { ...(await page.evaluate(STATE)), point: backdrop }

    // 7. Keyboard: real Tab presses inside the open editor, then the Escape
    //    order. A z-index-only change leaves Tab and Escape owned by the
    //    calendar, and this is where that shows up.
    await step('reopen for the keyboard walk', () => openEditor(page))
    await step('focus the Name field for the walk', async () => {
      await page.getByLabel('Name', { exact: true }).click({ timeout: 6000 })
    })
    const walk = []
    for (let i = 0; i < 14; i += 1) {
      const pressed = await step(`Tab ${i + 1}`, async () => {
        await page.keyboard.press('Tab')
      })
      if (pressed === null) break
      walk.push(await page.evaluate(STATE))
    }
    steps.tabWalk = walk.map((s) => ({ active: s.active, insideEditor: s.activeInsideEditor }))
    await step('first Escape', async () => {
      await page.keyboard.press('Escape')
      await page.waitForTimeout(300)
    })
    steps.afterFirstEscape = await page.evaluate(STATE)
    await step('second Escape', async () => {
      await page.keyboard.press('Escape')
      await page.waitForTimeout(300)
    })
    steps.afterSecondEscape = await page.evaluate(STATE)
  }

  const finalState = await page.evaluate(STATE)
  await page.close()
  return { case: c.label, viewport: c.viewport, ...measured, steps, finalState, pageErrors: errors }
}

async function recordEntry(browser, port, evidence) {
  /**
   * A short recording of the entry path, for the evidence packet. Its own
   * context, because Playwright records video per context and the measurement
   * pages above are throwaway.
   */
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    recordVideo: { dir: join(evidence, 'video'), size: { width: 1440, height: 900 } },
  })
  const page = await context.newPage()
  await page.goto(`http://127.0.0.1:${port}/.routines-editor-probe/index.html`, { waitUntil: 'networkidle' })
  await page.waitForSelector('[data-testid="agent-calendar-overlay"]', { timeout: 20000 })
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
  await page.waitForTimeout(400)
  await page.click('[data-testid="calendar-new-routine"]')
  await page.waitForSelector('[data-testid="routine-editor-dialog"]', { timeout: 15000 })
  await page.waitForTimeout(500)
  await page.getByLabel('Name', { exact: true }).click()
  await page.keyboard.type('Probe routine')
  await page.waitForTimeout(400)
  const video = page.video()
  await context.close()
  if (!video) return null
  const dest = join(evidence, 'routines-editor-1754-dark.webm')
  copyFileSync(await video.path(), dest)
  return dest
}

/** First file under `dir` with `suffix`, breadth-first and deterministic. */
function findFile(dir, suffix) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      const nested = findFile(full, suffix)
      if (nested) return nested
    } else if (entry.name.endsWith(suffix)) {
      return full
    }
  }
  return null
}

async function main() {
  rmSync(TMP, { recursive: true, force: true })
  mkdirSync(TMP, { recursive: true })
  writeFileSync(join(TMP, 'probe.js'), PROBE_JS)
  writeFileSync(join(TMP, 'index.html'), PROBE_HTML)

  await build({
    root: FRONTEND,
    // The APP's config, so the harness can never drift from the app's own React
    // + Tailwind + daisyUI pipeline and the compiled cascade under test is the
    // one the product ships.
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
  const served = join(OUT, '.routines-editor-probe')
  if (!existsSync(join(served, 'index.html'))) {
    throw new Error(`probe build missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }
  // The stylesheet the browser is about to use, recorded so a report can name
  // the bytes it measured rather than the source it read. Vite may emit it at the
  // build root or under `assets/`, so the search is recursive rather than a
  // top-level `find`.
  const cssPath = findFile(OUT, '.css')
  const cssName = cssPath ? cssPath.slice(OUT.length + 1) : null

  const evidence = EVIDENCE || TMP
  mkdirSync(evidence, { recursive: true })

  const http = await serve(OUT)
  const port = http.address().port
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  const results = []
  let recording = null
  let recordingError = null
  try {
    for (const c of CASES) {
      results.push(await runCase(browser, port, c, evidence))
    }
    if (EVIDENCE) {
      // Best effort, and separately reported. On the unfixed mount this step is
      // itself blocked — the recording cannot type into a field the overlay
      // covers — so an exception here is evidence, not a reason to lose the
      // geometry every case already measured.
      try {
        recording = await recordEntry(browser, port, evidence)
      } catch (err) {
        recordingError = String(err).split('\n')[0]
      }
    }
  } finally {
    await browser.close()
    http.close()
  }

  const failures = []
  const fail = (label, msg) => failures.push(`[${label}] ${msg}`)
  const report = {
    harness: 'measure-routines-editor-1754',
    builtStylesheet: cssPath ? { name: cssName, sha256: createHash('sha256').update(readFileSync(cssPath)).digest('hex') } : null,
    cases: results,
    recording,
    recordingError,
  }
  const jsonPath = join(evidence, 'measure-routines-editor-1754.json')
  writeFileSync(jsonPath, JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report, null, 2))

  for (const r of results) {
    if (r.pageErrors.length) fail(r.case, `page threw: ${r.pageErrors.join(' | ')}`)
    if (!r.mounted) {
      fail(r.case, 'the probe never mounted the overlay with the editor open — it measured nothing')
      continue
    }
    if (r.theme !== (r.case.includes('dark') ? 'dark' : 'light')) {
      fail(r.case, `the case measured in theme ${r.theme}`)
    }
    // 1. REACHABILITY — at SOME position of the dialog's own scroll range, never
    //    at none. `foreign` is the defect's signature and is reported wherever it
    //    appears, because one foreign sample is one pixel an operator cannot
    //    click.
    for (const g of r.grids) {
      if (!g.present) {
        fail(r.case, `${g.id} is not in the DOM, so the editor cannot be fully operable`)
        continue
      }
      const foreign = g.at.reduce((n, e) => n + e.foreign, 0)
      if (foreign) {
        const tags = Array.from(new Set(g.at.flatMap((e) => e.foreignTags)))
        fail(
          r.case,
          `${g.id}: ${foreign} of ${g.at.reduce((n, e) => n + e.total, 0)} elementFromPoint samples land on the ` +
            `overlay instead of the editor (${tags.join(', ')}) — the editor is painted under the overlay that opened it`,
        )
        continue
      }
      if (!g.at.some((e) => e.total > 0 && e.reachable === e.total)) {
        const detail = g.at.map((e) => `${e.reachable}/${e.total}`).join(', ')
        fail(r.case, `${g.id} is never fully hittable inside the editor at any scroll position: ${detail}`)
      }
    }
    // 2. BOUNDS.
    for (const ctl of r.controls) {
      if (!ctl.present) {
        fail(r.case, `${ctl.id} is not in the DOM`)
        continue
      }
      if (!ctl.at.some((b) => b.nonZero)) {
        fail(r.case, `${ctl.id} has a zero-area box at every position of the dialog's scroll range`)
      }
      if (!ctl.inViewportSomewhere) {
        fail(
          r.case,
          `${ctl.id} is laid out outside the viewport at every position of the dialog's scroll range: ` +
            `${JSON.stringify(ctl.at[0].rect)} … ${JSON.stringify(ctl.at[ctl.at.length - 1].rect)}`,
        )
      }
      if (!ctl.inPanelSomewhere) {
        fail(
          r.case,
          `${ctl.id} is not inside the dialog's own panel at any position of its scroll range, so the panel clips ` +
            `it: ${JSON.stringify(ctl.at[0].rect)} … ${JSON.stringify(ctl.at[ctl.at.length - 1].rect)} against ` +
            `panel ${JSON.stringify(r.panelRect)}`,
        )
      }
    }
    // 3. CONTAINMENT — the half a z-index bump cannot deliver.
    if (!r.editorCoversViewport) {
      fail(
        r.case,
        `the editor's own layer is ${JSON.stringify(r.editorRect)} against a ${r.viewport.w}x${r.viewport.h} viewport, ` +
          'so it is laid out against a containing block it should not have, or covers less than the viewport',
      )
    }
    // 4. ORDER — the structural half.
    if (!r.editorInsideOverlay) {
      fail(
        r.case,
        `the editor is not inside the overlay that opened it (chain: ${r.editorChain.join(' → ')}), so its layer ` +
          'competes with the overlay as an unrelated sibling',
      )
    }
    if (!r.editorAfterPanel) fail(r.case, 'the editor renders BEFORE the overlay panel, so the panel paints over it')
    if (r.centreHitInsideEditor !== true) {
      fail(r.case, `something outside the editor paints over its centre (found ${r.centreHitTestId})`)
    }

    const steps = r.steps || {}
    for (const line of steps.blocked || []) fail(r.case, `an operator step was blocked — ${line}`)
    if (steps.typedName !== undefined && steps.typedName !== 'Probe routine') {
      fail(r.case, `typing into the Name field produced ${JSON.stringify(steps.typedName)} — the field cannot be focused`)
    }
    if (steps.seatAfterPick && !/reviewer/.test(steps.seatAfterPick.seat || '')) {
      fail(r.case, `picking a different seat left the target reading ${JSON.stringify(steps.seatAfterPick.seat)}`)
    }
    if (steps.afterSave) {
      const writes = steps.afterSave.writes || []
      if (writes.length === 0) {
        fail(r.case, 'a real click on Save produced no request: the control is painted but not operable')
      } else {
        const last = writes[writes.length - 1]
        if (last.name !== 'Probe routine') {
          fail(r.case, `the created routine is named ${JSON.stringify(last.name)} — the typed value never reached the request`)
        }
        if (!/\/v1\/agents\/reviewer\/routines\//.test(last.url)) {
          fail(
            r.case,
            `Save posted to ${last.url} rather than the seat the operator picked (reviewer): a target that is ` +
              'visible but not the one the write uses is the defect #513 was filed about',
          )
        }
      }
      if (steps.afterSave.editorOpen !== false) fail(r.case, 'Save did not close the editor')
      if (steps.afterSave.overlayOpen !== true) fail(r.case, 'Save closed the overlay as well as the editor')
    }
    if (steps.afterReopen && steps.afterReopen.editorOpen !== true) {
      fail(r.case, 'the editor could not be opened a second time through the calendar entry')
    }
    if (steps.afterCancel) {
      if (steps.afterCancel.editorOpen !== false) fail(r.case, 'Cancel did not close the editor')
      if (steps.afterCancel.overlayOpen !== true) fail(r.case, 'Cancel closed the overlay too')
    }
    if (steps.afterBackdrop) {
      if (steps.afterBackdrop.editorOpen !== false) {
        fail(r.case, `a click on the editor's own backdrop left the editor open (point ${JSON.stringify(steps.afterBackdrop.point)})`)
      }
      if (steps.afterBackdrop.overlayOpen !== true) fail(r.case, "the editor's backdrop click also closed the overlay")
    }
    if (steps.tabWalk) {
      const escaped = steps.tabWalk.filter((s) => s.active && !s.insideEditor)
      if (escaped.length) {
        fail(
          r.case,
          `focus left the open editor on ${escaped.length}/${steps.tabWalk.length} Tab presses (first: ` +
            `${JSON.stringify(escaped[0].active)}), so the calendar's trap still owns it`,
        )
      }
      if (steps.afterFirstEscape) {
        if (steps.afterFirstEscape.editorOpen !== false) fail(r.case, 'Escape did not close the editor')
        if (steps.afterFirstEscape.overlayOpen !== true) {
          fail(r.case, 'the first Escape closed the calendar overlay as well — the order is inverted')
        }
      }
      if (steps.afterSecondEscape && steps.afterSecondEscape.overlayOpen !== false) {
        fail(r.case, 'a second Escape did not close the calendar overlay')
      }
      if (steps.afterSecondEscape && steps.afterSecondEscape.overlayUnmounted !== true) {
        fail(r.case, 'the second Escape left the overlay mounted rather than unmounting it')
      }
    }
  }
  if (!results.length) failures.push('[harness] no case ran — nothing was measured')
  if (EVIDENCE && recordingError) {
    fail('recording', `the entry-path recording could not be captured — ${recordingError}`)
  }
  if (failures.length) {
    console.error('\nFAIL')
    for (const line of failures) console.error(`  - ${line}`)
    process.exitCode = 1
    return
  }
  console.log(
    '\nPASS: the editor opened from the Routines overlay is reachable by pointer at every control in every case ' +
      '(elementFromPoint over a 5x5 grid per control), laid out inside its own panel and the viewport, contained by ' +
      'the overlay that opened it rather than competing with it as a sibling, saveable against the seat the operator ' +
      'picked, dismissable by Cancel, by its own backdrop and by Escape — with the calendar overlay surviving the ' +
      'first Escape and closing on the second — and reopenable afterwards.',
  )
  console.log(`\nevidence: ${jsonPath}`)
}

try {
  await main()
} finally {
  rmSync(TMP, { recursive: true, force: true })
}
