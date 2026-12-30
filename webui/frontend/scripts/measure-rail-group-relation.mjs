#!/usr/bin/env node
/**
 * The group-relation caption on a rail row, measured in a real engine.
 *
 * The change this measures
 * ------------------------
 * A group row in the rail said how MANY members it stood for — `os-group-avatar`,
 * a `+N`, `data-member-count` — and said nothing about how a send reaches them,
 * so a fan-out and a relay were the same picture. The row now carries the
 * relation in words, on the row's second line, and the relation is derived from
 * the stored `sequential` flag through `relationForRoster`.
 *
 * Why this file is a gate and not a vitest file
 * --------------------------------------------
 * jsdom has no layout engine, so nothing in the React half could see whether the
 * caption truncates rather than overflowing, whether it steals width from the
 * row's name, or whether it is legible against the row's own background. Those
 * are the three ways this affordance could ship broken, and all three are
 * invisible from the DOM.
 *
 * WHAT IS REAL HERE, AND WHAT IS A FIXTURE
 * ----------------------------------------
 * Real: `RailRowSlot` — the component that owns a row's name-line slot; the real
 * `../src/index.css` cascade, including the `@container (max-width: 128px)` yield
 * that hides a badge in favour of the timestamp and `container-type: inline-size`
 * on the sidebar, which is what makes that a function of the rail's width;
 * `relationForRoster` and `RELATION_DISPLAY` — so the harness never decides the
 * relation itself.
 *
 * Fixture: the rail row's own markup. `renderTeamRow` is a closure over roughly
 * fifty injected dependencies, one of which is a WebGL avatar, so mounting the
 * real row renderer in a browser probe is not practical — and a hand-built replica
 * of the thing under test is the trap `#1905`'s harness documents: its first
 * version wrote its subject's markup by hand and reported PASS with the product
 * mutated. So the skeleton here carries exactly the class names and nesting the
 * rail gives a group row, and it is labelled as a fixture in the DOM it emits.
 * Every claim below is about the caption and the cascade, and both are real.
 *
 * The six claims
 * --------------
 *
 *  1. **The caption is the derivation's own output.** The probe stores a raw
 *     `sequential` value; the row's `data-relation` and the caption's text both
 *     come from `relationForRoster` / `RELATION_DISPLAY`. Sweeping the stored
 *     value through `'false'` is the case that matters: JavaScript truthiness
 *     says a relay there, `normalizeSequential` (the mirror of
 *     `normalize_sequential`) says a fan-out, and `execute_roster` fans it out.
 *  2. **The row's NAME is untouched.** The same skeleton without the caption is
 *     rendered beside it and the two names must measure the same width at every
 *     tier. This is the claim the placement was chosen for: the caption was
 *     measured on the name line first and collapsed the name to 45px at the 204px
 *     tier, because that slot is `shrink-0` and the name is `flex: 1 1 0%`.
 *  3. **The caption never overlaps the name**, at any reachable tier.
 *  4. **It cannot take a second line box, and it cannot overflow its own box.**
 *     Its height must be no more than one line of its own computed `line-height`,
 *     and `scrollWidth` must not exceed `clientWidth` — a caption that pushes
 *     past its own edge is a caption that pushed the row's preview off the end.
 *  5. **It is legible**: at least 10px at 1.0x text, and 4.5:1 against the
 *     background it actually paints on, in both themes and at both text scales.
 *     A colour the harness cannot parse is reported as unparseable rather than
 *     scored against a default — the first version of this file substituted
 *     black and reported a 1.11:1 failure against a legible caption.
 *  6. **The answer is present at every labelled tier.** Not `display: none` at
 *     any width where the label column exists, `data-relation` and the caption's
 *     text both readable — and at the narrowest labelled tier the caption is
 *     *truncated*, which is asserted rather than assumed, so "gone" and "short"
 *     cannot both pass.
 *
 * Font scale is emulated with a 24px root, not with `font_scale`: that setting
 * provably does not reach web text on device. The harness asserts the scale
 * applied, because a probe that measured 16px four times and reported PASS is
 * the absence-is-green failure this file exists to prevent.
 *
 *   node scripts/measure-rail-group-relation.mjs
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

import { RAIL_SNAP_POINTS, isAvatarOnlyWidth } from '../src/lib/railResize.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const FRONTEND = resolve(HERE, '..')
/** Scratch directory. `dist/` is never written — another agent may own it. */
const TMP = join(FRONTEND, '.rail-group-relation-probe')
const OUT = join(TMP, 'build')

/**
 * Four cases, and the sweep is the point: 1.0x and 1.5x text on both themes,
 * because a caption that is legible at 1.0x in light mode and clipped at 1.5x in
 * dark mode is a caption that exists for some operators only. Every colour here
 * is a DaisyUI token, so a claim verified on one theme is a claim about half the
 * product.
 */
const CASES = [
  { label: 'light 1.0x', theme: 'light', rootPx: 16 },
  { label: 'dark 1.0x', theme: 'dark', rootPx: 16 },
  { label: 'light 1.5x', theme: 'light', rootPx: 24 },
  { label: 'dark 1.5x', theme: 'dark', rootPx: 24 },
]

/**
 * The stored value, per URL. `'false'` is the load-bearing one: it is the only
 * input on which `normalizeSequential` and JavaScript truthiness disagree, so a
 * harness that swept only the booleans would measure the easy half.
 */
const STORED = [
  { query: 'seq=true', label: 'stored true', expected: 'sequential' },
  { query: 'seq=false-string', label: 'stored "false"', expected: 'concurrent' },
  { query: 'seq=absent', label: 'stored absent', expected: 'concurrent' },
]

const ROW_NAME = 'Operating Swarm (release)'

/**
 * One probe module. For every rail tier it renders the row skeleton twice — with
 * and without the caption — so the one measurement that matters most is a
 * comparison rather than a threshold.
 */
const PROBE_JS = `import { createRoot } from 'react-dom/client'
import { createElement as h } from 'react'
import '../src/index.css'
import RailRowSlot from '../src/components/RailRowSlot'
import { RELATION_DISPLAY, relationForRoster } from '../src/lib/groupingTaxonomy'
import { RAIL_SNAP_POINTS, isAvatarOnlyWidth } from '../src/lib/railResize.ts'

const params = new URLSearchParams(window.location.search)
const stored =
  params.get('seq') === 'true' ? true
  : params.get('seq') === 'false-string' ? 'false'
  : undefined

// The stored flag, verbatim. Nothing here decides the relation by hand, and the
// string case is carried through the same coercion the executor applies.
const relation = relationForRoster({ sequential: stored })
const relationName = RELATION_DISPLAY[relation].name
const ROW_NAME = ${JSON.stringify(ROW_NAME)}

/** The caption the rail renders, built from the same declaration it reads. */
function RelationCaption() {
  return h('span', { className: 'os-rail-relation', 'data-testid': 'rail-group-relation', 'data-relation': relation },
    h('span', { className: 'os-rail-relation__name' }, relationName))
}

/**
 * FIXTURE: the rail row's own markup, carrying the class names and nesting the
 * rail gives it. \`renderTeamRow\` needs ~50 injected deps (including a WebGL
 * avatar) and cannot be mounted here. See the header note on what is real.
 *
 * \`withCaption\` is the whole experiment: the seat row is the same skeleton
 * without the caption, so "the caption did not cost the name its width" is a
 * difference of two real measurements rather than a number written here.
 */
function Row({ withCaption }) {
  return h('span', {
    className: 'os-agent-row group/row' + (withCaption ? ' os-agent-row--team' : ''),
    'data-probe': withCaption ? 'group-row' : 'seat-row',
    'data-kind': withCaption ? 'team' : undefined,
    'data-relation': withCaption ? relation : undefined,
  }, [
    h('span', { className: 'os-agent-row__avatar-slot relative inline-flex shrink-0 items-center justify-center' }),
    h('span', { className: 'os-agent-row__label-col min-w-0 flex-1' }, [
      h('span', { className: 'flex min-w-0 flex-col gap-0.5' }, [
        h('span', { className: 'os-rail-name-line text-sm font-semibold leading-5' }, [
          h('span', { className: 'os-rail-row-name', 'data-probe': 'name' }, ROW_NAME),
          h(RailRowSlot, { timestampLabel: '14:02' }),
        ]),
      ]),
      h('span', { className: 'mt-0.5 flex min-w-0 items-center justify-between gap-1.5 text-xs text-base-content/45' }, [
        withCaption ? h(RelationCaption) : null,
        h('span', { className: 'block truncate min-w-0 flex-1', 'data-probe': 'preview' }, 'the last thing this group said'),
      ]),
    ]),
  ])
}

/** One rail per tier, holding the captioned row and the bare row side by side. */
function Rail({ width }) {
  return h('aside', {
    className: 'os-agent-sidebar ' + (isAvatarOnlyWidth(width) ? 'os-agent-sidebar--avatar-only' : ''),
    'data-probe': 'sidebar',
    'data-width': String(width),
    style: { width: width + 'px' },
  }, [
    h('nav', { className: 'os-rail-scroller' }, [
      h('div', { className: 'os-agent-list' }, [
        h('span', { className: 'block' }, [h(Row, { withCaption: true }), h(Row, { withCaption: false })]),
      ]),
    ]),
  ])
}

createRoot(document.getElementById('root')).render(
  h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'flex-start' } },
    RAIL_SNAP_POINTS.filter((w) => w > 0).map((w) => h(Rail, { width: w, key: w }))),
)
`

const PROBE_HTML = `<!doctype html>
<html lang="en" data-theme="light">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>rail group relation probe</title>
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
 * WCAG relative luminance / contrast, from resolved colour strings.
 *
 * TWO serialisations have to be handled. `getComputedStyle` serialises a
 * `color-mix()` over an `oklch()` token as `color(srgb r g b / a)` in dark and as
 * `rgba(...)` in light, so a parser that only knew `rgb()` silently substituted
 * black — and then reported 1.11:1, i.e. black on a dark ground, against a
 * caption whose real colour was a legible 60%-alpha near-white. A gate that
 * invents its own defect is the absence-is-green failure in a third costume, so
 * both forms are parsed and an unparseable colour is reported as unparseable.
 */
const CONTRAST_HELPERS = `
function parseColor(value) {
  const text = String(value || '')
  const rgb = text.match(/rgba?\\(([^)]+)\\)/)
  if (rgb) {
    const parts = rgb[1].split(/[\\s,/]+/).filter(Boolean).map(Number)
    if (parts.length >= 3 && parts.slice(0, 3).every((n) => !Number.isNaN(n))) {
      return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 }
    }
    return null
  }
  const srgb = text.match(/color\\(\\s*srgb\\s+([^)]+)\\)/)
  if (srgb) {
    const [channels, alphaText] = srgb[1].split('/')
    const parts = channels.trim().split(/[\\s,]+/).map(Number)
    const alpha = alphaText === undefined ? 1 : Number(String(alphaText).trim())
    if (parts.length >= 3 && parts.slice(0, 3).every((n) => !Number.isNaN(n))) {
      return {
        r: parts[0] * 255,
        g: parts[1] * 255,
        b: parts[2] * 255,
        a: Number.isNaN(alpha) ? 1 : alpha,
      }
    }
  }
  return null
}
function effectiveBackground(el) {
  let node = el
  while (node && node !== document.documentElement) {
    const c = parseColor(getComputedStyle(node).backgroundColor)
    if (c && c.a > 0) return c
    node = node.parentElement
  }
  return { r: 255, g: 255, b: 255, a: 1 }
}
function luminance(c) {
  const channel = (v) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b)
}
function contrast(a, b) {
  const la = luminance(a)
  const lb = luminance(b)
  const hi = Math.max(la, lb)
  const lo = Math.min(la, lb)
  return (hi + 0.05) / (lo + 0.05)
}
`

/** Runs INSIDE the page: only a real engine resolves a cascade and lays out a row. */
const MEASURE = () => {
  const rectOf = (el) => {
    const b = el.getBoundingClientRect()
    return { x: +b.x.toFixed(2), y: +b.y.toFixed(2), w: +b.width.toFixed(2), h: +b.height.toFixed(2) }
  }
  const visible = (el) => {
    if (!el) return false
    const r = el.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return false
    const s = getComputedStyle(el)
    return s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) > 0
  }
  const rows = []
  for (const sidebar of document.querySelectorAll('[data-probe="sidebar"]')) {
    const pick = (probe) => sidebar.querySelector('[data-probe="' + probe + '"]')
    const group = pick('group-row')
    const seat = pick('seat-row')
    const caption = group ? group.querySelector('[data-testid="rail-group-relation"]') : null
    const captionName = caption ? caption.querySelector('.os-rail-relation__name') : null
    const nameEl = group ? group.querySelector('[data-probe="name"]') : null
    const seatName = seat ? seat.querySelector('[data-probe="name"]') : null
    const preview = group ? group.querySelector('[data-probe="preview"]') : null
    const labelCol = group ? group.querySelector('.os-agent-row__label-col') : null
    const capStyle = captionName ? getComputedStyle(captionName) : null
    rows.push({
      width: Number(sidebar.getAttribute('data-width')),
      // The component's own verdict, read off the DOM it produced.
      relation: group ? group.getAttribute('data-relation') : null,
      seatHasRelation: seat ? seat.hasAttribute('data-relation') : null,
      seatCaption: seat ? seat.querySelectorAll('[data-testid="rail-group-relation"]').length : null,
      captionText: caption ? caption.textContent.replace(/\s+/g, ' ').trim() : null,
      captionPresent: Boolean(caption),
      captionShown: visible(caption),
      captionBox: visible(caption) ? rectOf(caption) : null,
      groupNameBox: visible(nameEl) ? rectOf(nameEl) : null,
      seatNameBox: visible(seatName) ? rectOf(seatName) : null,
      groupH: rectOf(group).h,
      seatH: rectOf(seat).h,
      // One line box of the caption's own font: the height it may never exceed.
      lineBoxPx: capStyle ? Number.parseFloat(capStyle.lineHeight) : null,
      fontPx: capStyle ? Number.parseFloat(capStyle.fontSize) : null,
      fontWeight: capStyle ? capStyle.fontWeight : null,
      whiteSpace: capStyle ? capStyle.whiteSpace : null,
      textOverflow: capStyle ? capStyle.textOverflow : null,
      // Two different overflows, on two different nodes. The NAME span is where
      // the truncation happens — that is where `overflow: hidden` lives — and the
      // wrapper is what would show it if the caption had instead pushed itself
      // past its own edge, which is the #1309 shape of the same mistake.
      captionNameClipped: captionName ? captionName.scrollWidth > captionName.clientWidth + 1 : null,
      captionWrapperClipped: caption ? caption.scrollWidth > caption.clientWidth + 1 : null,
      previewBox: preview ? rectOf(preview) : null,
      labelBox: visible(labelCol) ? rectOf(labelCol) : null,
      contrast: caption && capStyle ? (() => {
        const fg = parseColor(capStyle.color)
        return fg ? +contrast(fg, effectiveBackground(group)).toFixed(2) : null
      })() : null,
      contrastUnparsed: caption && capStyle ? !parseColor(capStyle.color) : false,
    })
  }
  return {
    theme: document.documentElement.getAttribute('data-theme'),
    rootPx: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
    rowCount: rows.length,
    rows,
  }
}

function overlaps(a, b) {
  return a.x < b.x + b.w - 0.5 && b.x < a.x + a.w - 0.5 && a.y < b.y + b.h - 0.5 && b.y < a.y + a.h - 0.5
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
  const served = join(OUT, '.rail-group-relation-probe')
  if (!existsSync(join(served, 'index.html'))) {
    throw new Error(`probe build missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }

  const http = await serve(OUT)
  const port = http.address().port
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  const results = []
  try {
    for (const c of CASES) {
      for (const stored of STORED) {
        const page = await browser.newPage({ viewport: { width: 2400, height: 1600 }, reducedMotion: 'no-preference' })
        const errors = []
        page.on('pageerror', (e) => errors.push(String(e)))
        await page.goto(`http://127.0.0.1:${port}/.rail-group-relation-probe/index.html?${stored.query}`, {
          waitUntil: 'networkidle',
        })
        await page.waitForSelector('[data-probe="group-row"]', { timeout: 20000 })
        await page.addScriptTag({ content: CONTRAST_HELPERS })
        // A 24px root is how the harness emulates enlarged system text: every
        // `rem` and `em` in the compiled cascade scales with it, which is what
        // `font_scale` provably fails to do to web text on device. Set after load
        // rather than in an init script, because `document` does not exist yet
        // when one runs.
        await page.evaluate(
          ([theme, rootPx]) => {
            document.documentElement.setAttribute('data-theme', theme)
            document.documentElement.style.fontSize = `${rootPx}px`
          },
          [c.theme, c.rootPx],
        )
        await page.waitForTimeout(120)
        results.push({
          case: `${c.label} / ${stored.label}`,
          expectedRelation: stored.expected,
          ...(await page.evaluate(MEASURE)),
          pageErrors: errors,
        })
        await page.close()
      }
    }
  } finally {
    await browser.close()
    http.close()
  }

  const failures = []
  const fail = (caseLabel, msg) => failures.push(`[${caseLabel}] ${msg}`)
  console.log(JSON.stringify(results, null, 2))

  let labelledWidest = 0
  let sawTruncation = false
  const displaced = []
  for (const r of results) {
    if (r.pageErrors.length) fail(r.case, `page threw: ${r.pageErrors.join(' | ')}`)
    if (!r.rowCount) {
      fail(r.case, 'the probe rendered no rail rows — it measured nothing')
      continue
    }
    // The text scale has to have been applied, or the 1.5x half of this gate
    // measured 16px four times and reported PASS.
    if (r.case.includes('1.5x') && r.rootPx !== 24) {
      fail(r.case, `the 1.5x case measured at a ${r.rootPx}px root — the text scale was not applied`)
    }
    for (const row of r.rows) {
      const where = `${r.case} @${row.width}px`
      // 1. THE DERIVATION GATE, read off the row the derivation stamped.
      if (row.relation !== r.expectedRelation) {
        fail(where, `the row reported relation ${JSON.stringify(row.relation)}, expected ${row.expectedRelation ?? r.expectedRelation}`)
      }
      if (row.seatHasRelation) fail(where, 'a non-group row carries data-relation')
      if (row.seatCaption) fail(where, `a non-group row rendered ${row.seatCaption} relation caption(s)`)
      if (!row.captionPresent) fail(where, 'the group row rendered no relation caption element at all')

      // Below the avatar-only floor the label column is gone, so there is nothing
      // to measure and nothing to claim.
      if (isAvatarOnlyWidth(row.width)) continue

      if (r.case.startsWith('light 1.0x')) labelledWidest = Math.max(labelledWidest, row.width)
      // 6. THE ANSWER IS ALWAYS THERE. Not hidden at a width where the label
      //    column exists, and the relation is still readable as text.
      if (!row.captionShown) {
        fail(where, 'the caption is not rendered at a width where the rail label column exists')
      }
      if (row.captionShown && !row.captionText) {
        fail(where, 'the caption is rendered but names no relation')
      }
      // 2. THE NAME GATE. The whole reason the caption is on this line and not
      //    the name's: it must cost the row's primary label nothing.
      if (row.groupNameBox && row.seatNameBox) {
        const delta = Math.abs(row.groupNameBox.w - row.seatNameBox.w)
        if (delta > 1) {
          fail(where, `the caption cost the row name ${delta.toFixed(2)}px (${row.seatNameBox.w} -> ${row.groupNameBox.w})`)
        }
      } else {
        fail(where, 'the row name measured on only one of the two rows, so the comparison is missing')
      }
      if (row.groupH > row.seatH + 1) {
        fail(where, `the group row is ${row.groupH}px tall against the seat row's ${row.seatH}px — the caption took a line`)
      }
      if (!row.captionShown) continue
      // 3. NEVER OVERLAPS THE NAME.
      if (row.captionBox && row.groupNameBox && overlaps(row.captionBox, row.groupNameBox)) {
        fail(where, `the caption overlaps the row name (${JSON.stringify(row.captionBox)} vs ${JSON.stringify(row.groupNameBox)})`)
      }
      // 4. ONE LINE BOX, AND INSIDE ITS OWN BOX.
      if (row.lineBoxPx && row.captionBox && row.captionBox.h > row.lineBoxPx + 1) {
        fail(where, `the caption occupies ${row.captionBox.h}px, more than one ${row.lineBoxPx}px line box`)
      }
      if (row.whiteSpace !== 'nowrap') {
        fail(where, `the caption computes white-space: ${row.whiteSpace}, so it can wrap`)
      }
      if (row.captionNameClipped) sawTruncation = true
      if (row.captionWrapperClipped) {
        fail(where, 'the caption extends past its own box instead of truncating inside it')
      }
      // The caption displaces the last-message preview, so the preview has to
      // stay inside the row's own label column. A caption that pushed it out
      // would render the row's most recent words off the end of the row.
      if (!row.previewBox || !row.labelBox) {
        fail(where, 'the row preview or its label column measured nothing, so the displacement claim is missing')
      } else {
        const right = row.previewBox.x + row.previewBox.w
        const limit = row.labelBox.x + row.labelBox.w
        if (right > limit + 1) {
          fail(where, `the row preview reaches ${right.toFixed(2)}px, past its label column's ${limit.toFixed(2)}px`)
        }
        // Also report the tier rather than only policing it: the caption is
        // allowed to leave the preview nothing (it is a preview, and the
        // relation is the thing this row is for), but the number belongs in
        // the log so the trade is visible rather than assumed.
        if (row.previewBox.w <= 1) {
          displaced.push(`${r.case} @${row.width}px`)
        }
      }
      // 5. LEGIBILITY. The relation is a word because a hue is not allowed to
      //    carry it, so the word has to be readable — both themes, both scales.
      const floor = r.case.includes('1.5x') ? 15 : 10
      if (row.fontPx !== null && row.fontPx < floor) {
        fail(where, `the caption renders at ${row.fontPx}px, below the ${floor}px floor for this case`)
      }
      if (row.contrastUnparsed) {
        fail(where, 'the caption computed to a colour this harness cannot parse — the contrast claim measured nothing')
      } else if (row.contrast !== null && row.contrast < 4.5) {
        fail(where, `the caption's contrast against the row is ${row.contrast}:1, below 4.5:1`)
      }
    }
  }

  // The narrowest labelled tier is the one place truncation is the right answer,
  // so it is asserted rather than assumed: a design where the caption silently
  // vanished would otherwise pass every check above by rendering nothing.
  const narrowest = results
    .find((r) => r.case.startsWith('light 1.0x'))
    ?.rows.filter((row) => !isAvatarOnlyWidth(row.width))
    .sort((a, b) => a.width - b.width)[0]
  if (narrowest && !sawTruncation) {
    failures.push(
      `[disclosure] the caption measured whole at every labelled tier (narrowest ${narrowest.width}px) — ` +
        'the truncation path was never exercised, so "short" and "gone" are indistinguishable here',
    )
  }

  if (displaced.length) {
    console.log(
      `\nnote: the caption left the last-message preview no width at ` +
        `${displaced.length} tier(s) — ${displaced.join(', ')}. The preview is the content ` +
        'that yields; the row name never does, and the claim above is what holds that.',
    )
  }

  if (failures.length) {
    console.error('\nFAIL')
    for (const line of failures) console.error(`  - ${line}`)
    process.exitCode = 1
    return
  }
  console.log(
    `\nPASS: the caption is the stored relation read through the real coercion at every rail tier up to ` +
      `${labelledWidest}px, it costs the row name nothing, it never overlaps the name or takes a second line ` +
      'box, it truncates rather than overflowing at the narrowest tier, and it is legible on both themes at ' +
      '1.0x and 1.5x text with data-relation present at every width.',
  )
}

try {
  await main()
} finally {
  rmSync(TMP, { recursive: true, force: true })
}