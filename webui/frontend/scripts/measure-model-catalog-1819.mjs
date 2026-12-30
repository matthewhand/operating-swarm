#!/usr/bin/env node
/**
 * #1819 — the agent-config model catalog, measured in a real engine.
 *
 * What this measures, and why a DOM test cannot
 * ---------------------------------------------
 * `AgentModelCatalog1819.test.tsx` asserts the catalog's structure: the rows, the
 * group headings, the four distinguishable empties, the keyboard. jsdom answers all
 * of that completely. What jsdom cannot answer is anything about **geometry or
 * paint**, and this surface is mostly geometry:
 *
 *   - every text element this change adds is declared in `rem`, and `rem` only
 *     becomes pixels in an engine. A count at `0.8125rem` is 13px at a 16px root and
 *     19.5px at a 24px one; nothing in a DOM assertion can see either number, and a
 *     hardcoded `12px` would pass every structural assertion and be wrong at 1.5x.
 *   - the inline palette is sized to its HOST rather than to the viewport. Whether
 *     it overflows that host is a layout question, and the whole reason
 *     `placement="inline"` exists is a stacking-context argument jsdom does not
 *     model — so this probe mounts the catalog inside a `z-index: 999` modal and
 *     checks it is visible *and* contained.
 *   - a count badge next to an ellipsised group name can be squeezed to an ellipsis.
 *     Whether it was is only knowable after layout.
 *   - legibility in both colour schemes is a contrast computation over the *compiled*
 *     cascade, which is why the probe imports `src/index.css` through the app's own
 *     Tailwind + daisyUI pipeline rather than linking the raw sheet.
 *
 * Why the probe MOUNTS THE COMPONENT
 * ----------------------------------
 * The first version of the grouping-relation harness wrote its markup by hand and
 * reported PASS while the function under test was mutated to return `true`
 * unconditionally — a gate green with the product broken. A hand-written replica
 * measures the harness author's belief about the markup, and the belief is the thing
 * under test. So this probe imports `AgentModelCatalog`, mounts it with the real
 * `VENDOR_CATALOG_FIXTURE`, opens it through its own trigger, and reads the DOM the
 * component produced — including the `data-placement` it chose for itself.
 *
 * The sweep is the point
 * ----------------------
 * Four cases: light and dark, at a 16px root and at a 24px one. 1.5x is emulated
 * with a 24px root, not with a `font_scale` setting — that setting provably does not
 * reach web text on device, and a 24px root scales every `rem` and `em` in the
 * cascade the way an enlarged system font does. The harness asserts the root
 * actually moved, because a probe that measured 16px four times and reported PASS
 * would be the absence-is-green failure this file exists to prevent. Both themes are
 * swept for the same reason: every colour here is a DaisyUI token, so a claim
 * verified on one theme is a claim about half the product.
 *
 *   node scripts/measure-model-catalog-1819.mjs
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
const TMP = join(FRONTEND, '.model-catalog-probe')
const OUT = join(TMP, 'build')

const CASES = [
  { label: 'light 1.0x', theme: 'light', rootPx: 16 },
  { label: 'dark 1.0x', theme: 'dark', rootPx: 16 },
  { label: 'light 1.5x', theme: 'light', rootPx: 24 },
  { label: 'dark 1.5x', theme: 'dark', rootPx: 24 },
]

/**
 * The floor, in the same place `measure-grouping-relation-1905.mjs` puts it: 12px.
 * Under it a label is not read, and this surface's whole design puts the vendor and
 * the count in words rather than in colour.
 */
const MIN_TEXT_PX = 12
/** WCAG 2.1 AA for body text. The count and the badges are body-sized text. */
const MIN_CONTRAST = 4.5
/** A preference control you have to aim at is a preference nobody sets. */
const MIN_TARGET_PX = 24

const PROBE_JS = `import { createRoot } from 'react-dom/client'
import { createElement as h } from 'react'
import '../src/index.css'
import AgentModelCatalog from '../src/components/AgentModelCatalog'
import { VENDOR_CATALOG_FIXTURE } from '../src/lib/__tests__/fixtures/vendorCatalog'

const CATALOG = VENDOR_CATALOG_FIXTURE

// The same rows the component suite uses: two vendors with declared traits, one
// vendor with none, and one unowned profile row. The undeclared one is the case the
// 12px floor and the "no badge" claim are really about.
const ROWS = [
  { id: 'gpt-4o', isConcreteModel: true, label: 'GPT-4o', provider: 'openai', traits: { contextLength: 128000, speed: 0.7 } },
  { id: 'gpt-4o-mini', label: 'GPT-4o mini', provider: 'openai' },
  { id: 'claude-sonnet-4-6', isConcreteModel: true, label: 'Claude Sonnet', provider: 'anthropic', traits: { intelligence: 0.9 } },
  { id: 'local-llama', label: 'Local Llama', provider: 'vllm' },
  { id: 'orchestration', label: 'Orchestration', description: 'User chat' },
]

function App() {
  return h(
    // A host with the stacking context the editor's own modal has. The inline
    // palette has to be visible and contained inside it; a portalled overlay at
    // z-index 100 would be painted underneath this and report a zero box.
    'div',
    {
      className: 'modal modal-open',
      style: { position: 'relative', zIndex: 999, width: '40rem', maxWidth: '100%' },
      'data-testid': 'host-modal',
    },
    h(
      'div',
      { className: 'modal-box', 'data-testid': 'host-box', style: { padding: '1rem' } },
      h('span', { className: 'label-text' }, 'Model'),
      h(AgentModelCatalog, {
        label: 'Model override',
        rows: ROWS,
        selectedId: 'gpt-4o',
        onChoose: () => {},
        vendorCatalog: CATALOG,
        favourites: { ids: ['gpt-4o'], onToggle: () => {} },
        showReportedRecents: true,
      }),
    ),
  )
}

createRoot(document.getElementById('root')).render(h(App))
`

const PROBE_HTML = `<!doctype html>
<html lang="en" data-theme="light">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>model catalog probe</title>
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
 * Read the catalog out of the live page. Runs INSIDE the page: only a real engine
 * resolves a cascade and lays out a row.
 *
 * The colour maths lives in here rather than beside this function because it needs
 * `getComputedStyle`, and a node-side pass would have to re-parse strings the browser
 * already resolved. `page.evaluate` serialises the function body, so the helpers
 * below ship with it.
 */
const MEASURE = () => {
  /* Parse a computed colour into [r, g, b, a] with 0..1 channels.
     Chromium answers `color-mix(...)` with `color(srgb r g b / a)` and a plain
     `rgb()` with `rgb(r, g, b)` / `rgba(r, g, b, a)`. Both appear here because this
     sheet mixes with `currentColor` and with `transparent`; a parser that knew only
     one form would read the other as "no colour", which is the absent-is-green
     failure one level down. */
  const parseColor = (value) => {
    if (!value) return null
    const text = String(value).trim().toLowerCase()
    if (text === 'transparent') return [0, 0, 0, 0]
    const srgb = /^color\(srgb\s+([^)]+)\)$/.exec(text)
    if (srgb) {
      const parts = srgb[1].split('/')
      const nums = parts[0].trim().split(/\s+/).map(Number)
      const alpha = parts[1] === undefined ? 1 : Number(parts[1].trim())
      if (nums.length < 3 || nums.some((n) => Number.isNaN(n))) return null
      return [nums[0], nums[1], nums[2], Number.isNaN(alpha) ? 1 : alpha]
    }
    const rgb = /^rgba?\(([^)]+)\)$/.exec(text)
    if (rgb) {
      const parts = rgb[1].split(/[,\s/]+/).filter(Boolean).map(Number)
      if (parts.length < 3) return null
      return [parts[0] / 255, parts[1] / 255, parts[2] / 255, parts.length > 3 ? parts[3] : 1]
    }
    return null
  }
  /* Composite fg over bg. */
  const over = (fg, bg) => {
    const a = fg[3] + bg[3] * (1 - fg[3])
    if (a === 0) return [0, 0, 0, 0]
    return [
      (fg[0] * fg[3] + bg[0] * bg[3] * (1 - fg[3])) / a,
      (fg[1] * fg[3] + bg[1] * bg[3] * (1 - fg[3])) / a,
      (fg[2] * fg[3] + bg[2] * bg[3] * (1 - fg[3])) / a,
      a,
    ]
  }
  /* The colour actually behind an element: walk up, compositing alpha. */
  const backdropOf = (el) => {
    let acc = [0, 0, 0, 0]
    let node = el
    while (node) {
      const parsed = parseColor(getComputedStyle(node).backgroundColor)
      if (parsed && parsed[3] > 0) acc = over(acc, parsed)
      if (acc[3] >= 0.999) break
      node = node.parentElement
    }
    return acc[3] >= 0.999 ? acc : over(acc, [1, 1, 1, 1])
  }
  const luminance = (rgb) => {
    const channel = (c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4))
    return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2])
  }
  const contrastOf = (el) => {
    const style = getComputedStyle(el)
    const fg = parseColor(style.color)
    if (!fg) return null
    const bg = backdropOf(el)
    const composited = fg[3] >= 0.999 ? fg : over(fg, bg)
    const a = luminance(composited)
    const b = luminance(bg)
    const hi = a > b ? a : b
    const lo = a > b ? b : a
    return {
      ratio: Number(((hi + 0.05) / (lo + 0.05)).toFixed(2)),
      color: style.color,
      ownBackground: style.backgroundColor,
      backdrop: bg.map((n) => Number(n.toFixed(3))),
    }
  }

  const rectOf = (el) => {
    const box = el.getBoundingClientRect()
    return { x: +box.x.toFixed(2), y: +box.y.toFixed(2), w: +box.width.toFixed(2), h: +box.height.toFixed(2) }
  }
  const host = document.querySelector('[data-testid="host-box"]')
  const palette = document.querySelector('[data-testid="os-model-search-palette"]')
  // Motion probe: the guarded class with a transition declared inline, so the only
  // thing that can zero it is the @media block this change added to the sheet.
  const motionProbe = document.createElement('button')
  motionProbe.className = 'os-model-catalog__trigger'
  motionProbe.style.transition = 'opacity 900ms ease'
  document.body.appendChild(motionProbe)
  const motionMs = Number.parseFloat(getComputedStyle(motionProbe).transitionDuration) * 1000
  motionProbe.remove()

  /** Font size, clipped-ness and contrast of every node a selector matches. */
  const textFor = (selector) =>
    Array.from(document.querySelectorAll(selector)).map((el) => {
      const style = getComputedStyle(el)
      return {
        text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40),
        fontPx: Number.parseFloat(style.fontSize),
        // A count the flex layout squeezed to an ellipsis is still "rendered".
        clipped: el.scrollWidth > el.clientWidth + 1,
        contrast: contrastOf(el),
      }
    })

  const rows = Array.from(document.querySelectorAll('[role="option"]'))
  const favourite = document.querySelector('.os-model-catalog__favourite-control')

  return {
    mounted: Boolean(host && palette),
    theme: document.documentElement.getAttribute('data-theme'),
    rootPx: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
    placement: palette ? palette.getAttribute('data-placement') : null,
    hostBox: host ? rectOf(host) : null,
    paletteBox: palette ? rectOf(palette) : null,
    // The composer's portalled overlay is NOT in this tree; if it were, the probe
    // would be measuring a different surface than the one it claims to.
    overlayCount: document.querySelectorAll('.os-search-overlay').length,
    rowCount: rows.length,
    headingCount: document.querySelectorAll('[data-model-count]').length,
    vendorMarkCount: document.querySelectorAll('[data-catalog-vendor-mark]').length,
    // The composer provider marker, which must be zero here: a catalog heading is
    // not a provider row, and #2082 pins that attribute to the composer.
    providerMarkCount: document.querySelectorAll('[data-provider-icon]').length,
    groupName: textFor('.os-model-catalog__group-name'),
    counts: textFor('.os-model-catalog__count'),
    traits: textFor('.os-model-catalog__trait'),
    recentChips: textFor('.os-model-catalog__recent-chip'),
    recentLabel: textFor('.os-model-catalog__recent-label'),
    current: textFor('.os-model-catalog__current'),
    // The undeclared-trait row must carry no badge at all — the "unknown stays
    // unknown" claim, measured rather than asserted on a testid.
    undeclaredRowBadges: (() => {
      const row = document.querySelector('[role="option"][data-model-id="gpt-4o-mini"]')
      return row ? row.querySelectorAll('.os-model-catalog__trait').length : -1
    })(),
    declaredRowBadges: (() => {
      const row = document.querySelector('[role="option"][data-model-id="gpt-4o"]')
      return row ? row.querySelectorAll('.os-model-catalog__trait').length : -1
    })(),
    favouriteBox: favourite ? rectOf(favourite) : null,
    // A palette wider than the host that contains it is the failure `--inline`
    // exists to prevent: the composer's viewport-based width cannot fit a 40rem
    // modal.
    paletteOverflowsHost: (() => {
      if (!host || !palette) return null
      const h = host.getBoundingClientRect()
      const p = palette.getBoundingClientRect()
      return p.width > h.width + 1
    })(),
    motionMs,
  }
}

async function installReportedModelFixture(page) {
  const models = ['gpt-4o', 'claude-sonnet-4-6']
  await page.route('**/v1/chat/backend-audit/', (route) =>
    route.fulfill({ json: {
      rows: models.map((model, index) => ({
        id: `receipt-${index}`,
        source: 'assistant_turn',
        seat: 'api_agent',
        at: '2026-01-01T00:00:00Z',
        status: 'completed',
        gateway: 'primary',
        actual_model: model,
      })),
    } }),
  )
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
  const served = join(OUT, '.model-catalog-probe')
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
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'no-preference' })
      await installReportedModelFixture(page)
      const errors = []
      page.on('pageerror', (e) => errors.push(String(e)))
      await page.goto(`http://127.0.0.1:${port}/.model-catalog-probe/index.html`, { waitUntil: 'networkidle' })
      await page.waitForSelector('[data-testid="agent-model-catalog-trigger"]', { timeout: 15000 })
      // The catalog starts closed; open it through its own trigger so the probe
      // reads the state a user reaches rather than one the harness fabricated.
      await page.click('[data-testid="agent-model-catalog-trigger"]')
      await page.waitForSelector('.os-model-catalog__recent-chip', { timeout: 15000 })
      await page.evaluate(
        ([theme, rootPx]) => {
          document.documentElement.setAttribute('data-theme', theme)
          document.documentElement.style.fontSize = `${rootPx}px`
        },
        [c.theme, c.rootPx],
      )
      await page.waitForTimeout(150)
      results.push({ case: `${c.label}`, ...(await page.evaluate(MEASURE)), pageErrors: errors })
      await page.close()
    }

    // The reduced-motion half needs the media feature itself, so it is a separate
    // browser context rather than another case in the sweep.
    const reduced = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' })
    await installReportedModelFixture(reduced)
    await reduced.goto(`http://127.0.0.1:${port}/.model-catalog-probe/index.html`, { waitUntil: 'networkidle' })
    await reduced.waitForSelector('[data-testid="agent-model-catalog-trigger"]', { timeout: 15000 })
    await reduced.click('[data-testid="agent-model-catalog-trigger"]')
    await reduced.waitForSelector('.os-model-catalog__recent-chip', { timeout: 15000 })
    await reduced.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'dark')
      document.documentElement.style.fontSize = '24px'
    })
    await reduced.waitForTimeout(150)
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
      fail(r.case, 'the catalog did not mount — it measured nothing')
      continue
    }
    // 1. THE MOUNT GATE. Every other assertion is conditional on the component
    //    having rendered the thing this harness is about.
    if (r.placement !== 'inline') fail(r.case, `placement is ${r.placement}, expected the inline box`)
    if (r.overlayCount !== 0) fail(r.case, 'a portalled composer overlay is present in this tree')
    if (r.rowCount !== 5) fail(r.case, `expected 5 model rows, measured ${r.rowCount}`)
    if (r.headingCount < 3) fail(r.case, `expected at least 3 vendor headings, measured ${r.headingCount}`)
    if (r.vendorMarkCount < 3) fail(r.case, `expected a vendor mark per heading, measured ${r.vendorMarkCount}`)
    if (r.providerMarkCount !== 0) {
      fail(
        r.case,
        `${r.providerMarkCount} composer provider marker(s) in a catalog — the two marks must stay distinct`,
      )
    }

    // 2. CONTAINMENT. The palette has to fit the modal that hosts it, and that
    //    modal is the `z-index: 999` box an overlay at `z-index: 100` would vanish
    //    under.
    if (!r.paletteBox || r.paletteBox.w <= 0) fail(r.case, 'the catalog has no width')
    if (r.paletteOverflowsHost) {
      fail(r.case, 'the catalog is wider than the host that contains it — viewport sizing leaked in')
    }
    if (!r.hostBox || r.hostBox.w <= 0) fail(r.case, 'the host modal has no width')

    // 3. LEGIBILITY. Every text this change adds, at both text scales, in both
    //    themes. A label under the floor is a label nobody reads.
    for (const [label, nodes] of [
      ['group name', r.groupName],
      ['group count', r.counts],
      ['trait badge', r.traits],
      ['recent label', r.recentLabel],
      ['recent chip', r.recentChips],
      ['current selection', r.current],
    ]) {
      if (!nodes.length) {
        fail(r.case, `no ${label} was rendered, so its legibility was not measured`)
        continue
      }
      for (const node of nodes) {
        if (node.fontPx < MIN_TEXT_PX) {
          fail(r.case, `${label} "${node.text}" renders at ${node.fontPx}px, below ${MIN_TEXT_PX}px`)
        }
        if (node.clipped) fail(r.case, `${label} "${node.text}" is clipped by its own box`)
        // 4. CONTRAST, computed over the compiled cascade in both themes.
        if (!node.contrast) {
          fail(r.case, `${label} "${node.text}" reported no resolvable colour`)
        } else if (node.contrast.ratio < MIN_CONTRAST) {
          fail(
            r.case,
            `${label} "${node.text}" contrast is ${node.contrast.ratio}:1, below ${MIN_CONTRAST}:1 ` +
              `(colour ${node.contrast.color} over ${JSON.stringify(node.contrast.backdrop)})`,
          )
        }
      }
    }

    // 5. THE TARGET. 24px, because a preference control you have to aim at is a
    //    preference nobody sets.
    if (!r.favouriteBox || r.favouriteBox.w < MIN_TARGET_PX || r.favouriteBox.h < MIN_TARGET_PX) {
      fail(
        r.case,
        `the favourite control measures ${
          r.favouriteBox ? `${r.favouriteBox.w}x${r.favouriteBox.h}` : 'nothing'
        }, below ${MIN_TARGET_PX}px`,
      )
    }

    // 6. UNKNOWN STAYS UNKNOWN, measured on the rows rather than on a testid.
    // Under #1833, a model with no declared capabilities renders 1 badge: "Capabilities unknown".
    if (r.undeclaredRowBadges !== 1) {
      fail(r.case, `the row that declares no traits rendered ${r.undeclaredRowBadges} badge(s), expected 1 ("Capabilities unknown")`)
    }
    if (r.declaredRowBadges < 1) fail(r.case, 'the row that declares traits rendered no badge at all')
  }

  // The font scale has to have been applied, or the 1.5x half measured 16px four
  // times and reported PASS.
  for (const r of results.filter((row) => row.case.includes('1.5x'))) {
    if (r.rootPx !== 24) fail(r.case, `the 1.5x case measured at a ${r.rootPx}px root — the text scale was not applied`)
  }

  // `prefers-reduced-motion: reduce` has to reach this surface.
  if (reducedMotion === null) {
    failures.push('[prefers-reduced-motion: reduce] the reduced-motion context never reported a measurement')
  } else if (reducedMotion.motionMs > 0) {
    failures.push(
      `[prefers-reduced-motion: reduce] a 900ms transition still resolves to ${reducedMotion.motionMs}ms — the guard did not apply`,
    )
  }

  if (failures.length) {
    console.error('\nFAIL')
    for (const line of failures) console.error(`  - ${line}`)
    process.exitCode = 1
    return
  }
  console.log(
    '\nPASS: the agent-config catalog mounts inline inside its modal, fits the host, and carries a legible ' +
      'count, vendor mark, trait badge, recent chip and group name in both themes at 1.0x and 1.5x text; it ' +
      'paints no composer provider marker, badges only what the server declared, gives the favourite a 24px ' +
      'target, and honours prefers-reduced-motion.',
  )
}

try {
  await main()
} finally {
  rmSync(TMP, { recursive: true, force: true })
}
