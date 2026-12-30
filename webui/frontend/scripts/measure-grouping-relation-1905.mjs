#!/usr/bin/env node
/**
 * #1905 — the grouping-relation surfaces, measured in a real engine.
 *
 * The change this measures
 * ------------------------
 * The roster editor is the one surface that both lists and configures every
 * stored grouping, and it is where an operator sees two of them side by side. It
 * now names the relation in three places, and the topology diagram draws the
 * shape the relation actually has: a chain with arrows when `sequential` is set,
 * and **no arrows at all** when it is not, because `execute_roster` gathers one
 * task per member and contains no occurrence of `handoff`, `as_tool` or `tools` —
 * an arrow drawn there asserts a relay that never happens.
 *
 * Why the probe MOUNTS THE COMPONENT
 * ----------------------------------
 * The first version of this harness wrote the diagram's markup by hand into the
 * probe page and it reported PASS while `relationHasEdges` was mutated to return
 * `true` unconditionally — a gate green with the product broken, which is worse
 * than no gate. A hand-written replica measures the harness author's belief
 * about the markup, and the belief is the thing under test.
 *
 * So the probe imports `RigTopologyView` and `buildRigTopology` and renders the
 * real thing with the real stored flag. Every claim below reads the DOM that
 * `RigTopologyView` produced, including the `data-relation` the component chose
 * for itself. The composer's relation line is a static fixture, and is labelled
 * as one: it is a box of styles with no branching in it, and its *content* is
 * covered by `TeamComposerRelation1905.test.tsx`.
 *
 * The four claims
 * ---------------
 *
 *  1. **The concurrent drawing has no direction in it.** No arrow element, no
 *     arrowhead marker, every member on one rank, and no member carrying a run
 *     step. `relation_has_edges` in `src/swarm/core/grouping.py` is `True` for
 *     `sequential` and only for `sequential`, so this is the rule, measured.
 *  2. **The sequential drawing does have direction, and its order is the run
 *     order.** Members are laid out along the same axis as the order the
 *     component reports, so the numbering cannot be a decoration over an
 *     unrelated layout.
 *  3. **The relation caption is legible, in both themes, at 1.0x and 1.5x text.**
 *     A caption that wraps out of view, or renders below 12px, is a caption
 *     nobody reads — and the whole design puts the relation in words because
 *     colour is not allowed to carry it.
 *  4. **`prefers-reduced-motion` reaches the surfaces this change added.** The
 *     probe declares a 900ms transition on a guarded class; if the `@media`
 *     block applies, it computes to 0s.
 *
 * Font scale is emulated with a 24px root, not with `font_scale`: that setting
 * provably does not reach web text on device, and a 24px root scales every `rem`
 * and `em` in the cascade the way an enlarged system font does. The harness also
 * asserts it applied, because a probe that measured 16px four times and reported
 * PASS would be the absence-is-green failure this file exists to prevent.
 *
 *   node scripts/measure-grouping-relation-1905.mjs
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
const TMP = join(FRONTEND, '.grouping-relation-probe')
const OUT = join(TMP, 'build')

/**
 * Four cases, and the sweep is the point: 1.0x and 1.5x text are both checked on
 * both themes, because a relation caption that is legible at 1.0x in light mode
 * and clipped at 1.5x in dark mode is a caption that exists for some operators
 * only. The two themes matter for the same reason — every colour here is a
 * DaisyUI token, so a claim verified on one theme is a claim about half the
 * product.
 */
const CASES = [
  { label: 'light 1.0x', theme: 'light', rootPx: 16 },
  { label: 'dark 1.0x', theme: 'dark', rootPx: 16 },
  { label: 'light 1.5x', theme: 'light', rootPx: 24 },
  { label: 'dark 1.5x', theme: 'dark', rootPx: 24 },
]

/**
 * One probe module, mounted twice with a different stored `sequential` flag. The
 * flag is the only thing that differs between the two — exactly as it is the only
 * thing that differs between a fan-out and a relay in the store.
 *
 * The roster is all `blueprint:` API seats and declares one `handoff` slot, so
 * the sequential case has a real arrow to draw and the concurrent case has a real
 * wire that must NOT become one.
 */
const PROBE_JS = `import { createRoot } from 'react-dom/client'
import { createElement as h } from 'react'
import '../src/index.css'
import RigTopologyView from '../src/components/RigTopologyView'
import { buildRigTopology } from '../src/lib/rigTopology'

const sequential = new URLSearchParams(window.location.search).has('sequential')

// The stored flag, verbatim — the same coercion the composer's save path and
// \`execute_roster\` apply. Nothing here decides the relation by hand.
const topology = buildRigTopology({
  id: 'probe',
  name: 'Probe roster',
  chief_of_staff_id: 'lead',
  members: [
    { id: 'lead', name: 'Lead', kind: 'api', role: 'default' },
    { id: 'impl', name: 'Implementer', kind: 'api', role: 'engineer' },
    { id: 'qa', name: 'QA', kind: 'api', role: 'gate' },
  ],
  tools: [{ type: 'handoff', from: 'lead', to: 'impl' }],
  wires: { handoff: true, as_tool: false },
  sequential,
})

function ComposerRelationFixture() {
  // A static fixture, not the composer. The composer is a modal behind four
  // queries; what this harness needs from it is a box with four styles on it, and
  // the composer's own DOM is covered by TeamComposerRelation1905.test.tsx.
  // Labelled as a fixture so nobody later reads a claim here as a claim about it.
  return h('div', { className: 'os-composer-relation', 'data-testid': 'composer-relation-fixture' },
    h('span', { className: 'os-composer-relation__name' }, sequential ? 'Sequential group' : 'Concurrent group'),
    h('span', { className: 'os-composer-relation__short' }, sequential ? 'Direction and order' : 'Simultaneity'),
    h('span', { className: 'os-composer-relation__summary' },
      'Every member answers at once and all of it lands in one transcript.'),
    h('span', { className: 'os-composer-relation__note' },
      'This roster has a member that is not an openai-agents seat, so it fans out.'))
}

createRoot(document.getElementById('root')).render(
  h('div', { className: 'p-4' }, [
    h(RigTopologyView, { topology }),
    h(ComposerRelationFixture, null),
  ]),
)
`

const PROBE_HTML = `<!doctype html>
<html lang="en" data-theme="light">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>grouping relation probe</title>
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
 * Read the geometry out of the live page. Runs INSIDE the page: only a real
 * engine resolves a cascade and lays out a row.
 */
const MEASURE = () => {
  const rectOf = (el) => {
    const box = el.getBoundingClientRect()
    return { x: +box.x.toFixed(2), y: +box.y.toFixed(2), w: +box.width.toFixed(2), h: +box.height.toFixed(2) }
  }
  const topology = document.querySelector('[data-testid="rig-topology"]')
  const svg = document.querySelector('[data-testid="rig-topology-svg"]')
  const caption = document.querySelector('[data-testid="rig-relation"]')
  const captionName = document.querySelector('.os-rig-relation__name')
  const fixture = document.querySelector('[data-testid="composer-relation-fixture"]')
  const captionStyle = captionName ? getComputedStyle(captionName) : null
  // Channel resolution is the honest half of the reduced-motion claim: a rule
  // inside `@media (prefers-reduced-motion: reduce)` the engine did not apply
  // computes to the same value as the unconditional rule. The probe takes one of
  // the guarded class names and declares a transition inline, so the only thing
  // that can zero it is the `@media` block in the sheet this change added.
  const motionProbe = document.createElement('p')
  motionProbe.className = 'os-rig-relation'
  motionProbe.style.transition = 'opacity 900ms ease'
  document.body.appendChild(motionProbe)
  const motionMs = Number.parseFloat(getComputedStyle(motionProbe).transitionDuration) * 1000
  motionProbe.remove()
  return {
    mounted: Boolean(topology && svg),
    // Read from the component's own output, not from what the harness expected.
    relation: topology ? topology.getAttribute('data-relation') : null,
    theme: document.documentElement.getAttribute('data-theme'),
    rootPx: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
    nodes: Array.from(document.querySelectorAll('[data-testid="rig-node"]')).map((node) => ({
      id: node.getAttribute('data-node-id'),
      runStep: node.getAttribute('data-run-step'),
      box: rectOf(node.querySelector('rect')),
    })),
    svgWidth: svg ? +svg.getBoundingClientRect().width.toFixed(2) : null,
    // A `<marker>` is the arrowhead; a `rig-edge` path is the arrow. Either
    // present means the drawing asserted a direction.
    markerCount: document.querySelectorAll('marker').length,
    arrowCount: document.querySelectorAll('[data-testid="rig-edge"]').length,
    grantCount: document.querySelectorAll('[data-testid="rig-grant"]').length,
    captionText: caption ? caption.textContent.replace(/\s+/g, ' ').trim() : null,
    captionBox: caption ? rectOf(caption) : null,
    captionFontPx: captionStyle ? Number.parseFloat(captionStyle.fontSize) : null,
    captionColor: captionStyle ? captionStyle.color : null,
    fixtureBox: fixture ? rectOf(fixture) : null,
    // A caption scrolled out of its own box is a caption nobody reads.
    captionOverflows: caption ? caption.scrollWidth > caption.clientWidth + 1 : null,
    motionMs,
  }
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
  const served = join(OUT, '.grouping-relation-probe')
  if (!existsSync(join(served, 'index.html'))) {
    throw new Error(`probe build missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }

  const http = await serve(OUT)
  const port = http.address().port
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  const results = []
  let reducedMotion = null
  try {
    for (const c of CASES) {
      for (const relation of ['concurrent', 'sequential']) {
        const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, reducedMotion: 'no-preference' })
        const errors = []
        page.on('pageerror', (e) => errors.push(String(e)))
        const query = relation === 'sequential' ? '?sequential' : ''
        await page.goto(`http://127.0.0.1:${port}/.grouping-relation-probe/index.html${query}`, {
          waitUntil: 'networkidle',
        })
        await page.waitForSelector('[data-testid="rig-topology-svg"]', { timeout: 15000 })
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
          case: `${c.label} ${relation}`,
          expectedRelation: relation,
          ...(await page.evaluate(MEASURE)),
          pageErrors: errors,
        })
        await page.close()
      }
    }

    // The reduced-motion half needs the media feature itself, so it is a
    // separate browser context rather than a case in the sweep above.
    const reduced = await browser.newPage({ viewport: { width: 1280, height: 720 }, reducedMotion: 'reduce' })
    await reduced.goto(`http://127.0.0.1:${port}/.grouping-relation-probe/index.html`, {
      waitUntil: 'networkidle',
    })
    await reduced.waitForSelector('[data-testid="rig-topology-svg"]', { timeout: 15000 })
    await reduced.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'dark')
      document.documentElement.style.fontSize = '24px'
    })
    await reduced.waitForTimeout(120)
    reducedMotion = await reduced.evaluate(MEASURE)
    await reduced.close()
  } finally {
    await browser.close()
    http.close()
  }

  const failures = []
  const fail = (caseLabel, msg) => failures.push(`[${caseLabel}] ${msg}`)
  console.log(JSON.stringify(results, null, 2))

  for (const r of results) {
    if (r.pageErrors.length) fail(r.case, `page threw: ${r.pageErrors.join(' | ')}`)
    if (!r.mounted) {
      fail(r.case, 'the probe did not mount — it measured nothing')
      continue
    }
    // The component's own verdict, not the harness's. If `relationHasEdges` is
    // mutated, this is the line that goes red.
    if (r.relation !== r.expectedRelation) {
      fail(r.case, `the component reported relation ${JSON.stringify(r.relation)}, expected ${r.expectedRelation}`)
    }
    if (r.nodes.length !== 3) fail(r.case, `expected 3 member nodes, measured ${r.nodes.length}`)
    if (r.captionOverflows) fail(r.case, 'the relation caption is clipped by its own box')

    // 1. THE RELATION GATE. A concurrent drawing with an arrow in it asserts a
    //    relay the executor never performs.
    if (r.expectedRelation === 'concurrent') {
      if (r.arrowCount !== 0) fail(r.case, `concurrent drawing contains ${r.arrowCount} arrow(s)`)
      if (r.markerCount !== 0) fail(r.case, `concurrent drawing contains ${r.markerCount} arrowhead marker(s)`)
      const ranks = new Set(r.nodes.map((n) => n.box.y))
      if (ranks.size !== 1) {
        fail(
          r.case,
          `members sit on ${ranks.size} different ranks (${[...ranks].join(', ')}) — that offset is read as "after"`,
        )
      }
      // The wire must survive as a grant rather than being deleted with the arrow.
      if (r.grantCount !== 1) {
        fail(r.case, `the declared wire was not reported as a grant (${r.grantCount} grant(s))`)
      }
      const numbered = r.nodes.filter((n) => n.runStep)
      if (numbered.length) {
        fail(r.case, `${numbered.length} concurrent member(s) carry a run step`)
      }
      const tallest = Math.max(...r.nodes.map((n) => n.box.h))
      const band = Math.max(...r.nodes.map((n) => n.box.y + n.box.h)) - Math.min(...r.nodes.map((n) => n.box.y))
      if (band > tallest + 1) {
        fail(r.case, `concurrent members occupy a ${band}px band, taller than one ${tallest}px row`)
      }
      // Uniform size is the cheap proxy for "nothing is laid out as a step": a
      // queue would have to be taller than a row.
      const lefts = r.nodes.map((n) => n.box.x)
      if (lefts[0] >= lefts[1]) fail(r.case, 'the lead is drawn to the right of a member')
    }

    // 2. THE SEQUENTIAL GATE. Order has to be visible as a position, or the
    //    numbering is a decoration over an unrelated layout.
    if (r.expectedRelation === 'sequential') {
      if (r.arrowCount < 1) fail(r.case, 'a sequential drawing has no arrow, so its direction is not drawn')
      if (r.markerCount < 1) fail(r.case, 'a sequential drawing has no arrowhead marker')
      if (r.grantCount !== 0) {
        fail(r.case, `a sequential roster reported ${r.grantCount} grant(s); on a relay the wire IS the direction`)
      }
      const steps = r.nodes.map((n) => Number(n.runStep))
      if (steps.join(',') !== '1,2,3') {
        fail(r.case, `run steps read ${steps.join(',')} in declaration order, expected 1,2,3`)
      }
      const lead = r.nodes[0]
      const rest = r.nodes.slice(1)
      if (!rest.every((n) => n.box.x > lead.box.x)) {
        fail(r.case, 'a member sits to the LEFT of the lead, so nothing reads as downstream')
      }
      if (!rest.every((n) => n.box.x === rest[0].box.x)) {
        fail(r.case, 'the downstream members are not stacked, so the chain has no rank')
      }
      if (!(rest[0].box.y < rest[1].box.y)) {
        fail(r.case, 'step 2 is not above step 3, so the drawn order contradicts the reported order')
      }
    }

    // 3. THE CAPTION GATE. The design puts the relation in words because colour
    //    is not allowed to carry it, so the words have to be readable — both
    //    themes, both text scales.
    if (!r.captionText) fail(r.case, 'the relation caption is missing')
    if (r.captionFontPx !== null && r.captionFontPx < 12) {
      fail(r.case, `the relation name renders at ${r.captionFontPx}px, below 12px`)
    }
    if (!r.captionBox || r.captionBox.w <= 0) fail(r.case, 'the relation caption has no width')
    if (!r.fixtureBox || r.fixtureBox.w <= 0) fail(r.case, 'the composer relation fixture has no width')
  }

  // 4. `prefers-reduced-motion: reduce` has to reach the surfaces this change
  //    added. The probe declares a 900ms transition on a guarded class; if the
  //    guard applied, it computes to 0s in this context.
  if (reducedMotion === null) {
    failures.push('[prefers-reduced-motion: reduce] the reduced-motion context never reported a measurement')
  } else if (reducedMotion.motionMs > 0) {
    failures.push(
      `[prefers-reduced-motion: reduce] a 900ms transition still resolves to ${reducedMotion.motionMs}ms — the guard did not apply`,
    )
  }

  // The font scale has to have been applied, or the 1.5x half of this gate
  // measured 16px four times and reported PASS.
  for (const r of results.filter((row) => row.case.includes('1.5x'))) {
    if (r.rootPx !== 24) {
      fail(r.case, `the 1.5x case measured at a ${r.rootPx}px root — the text scale was not applied`)
    }
  }

  if (failures.length) {
    console.error('\nFAIL')
    for (const line of failures) console.error(`  - ${line}`)
    process.exitCode = 1
    return
  }
  console.log(
    '\nPASS: the concurrent drawing carries no arrow and no run step, the sequential drawing does and its ' +
      'ranks agree with its reported order, and the relation caption is legible on both themes at 1.0x and ' +
      '1.5x text with reduced motion applied.',
  )
}

try {
  await main()
} finally {
  rmSync(TMP, { recursive: true, force: true })
}