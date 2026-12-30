/**
 * #1835 — the composer's closed chip, measured in a REAL renderer at every tier.
 *
 * What is missing without this file
 * ---------------------------------
 * The chip's painted face is currently asserted in jsdom, and jsdom has no
 * layout engine: it can read `data-chip-density` and stop. Every property this
 * ticket's doctrine depends on is a PAINTING property —
 *
 *   - that the provider's word is painted on the desktop unbound face and NOT
 *     painted beside a bound model, at every tier;
 *   - that the brand glyph is painted at every tier, because a control that
 *     loses its only word must not lose its only recognisable mark;
 *   - that the adjunct (agent, else model) is painted and that a long model name
 *     is truncated INSIDE the chip rather than clipped by it — #1835 asks for
 *     this by name, and it is invisible to jsdom, which reports
 *     `scrollWidth === clientWidth` for everything;
 *   - and the responsive rule that no provider CONTROL is removed at a
 *     breakpoint. `display: none` lives in the compiled stylesheet, so no
 *     assertion about a class can answer it.
 *
 * So this harness builds a probe page through the app's OWN Vite/Tailwind
 * pipeline — the same bytes `npm run build` produces — mounts the REAL
 * `NavbarRoutingPicker` inside the REAL composer chrome (`.os-composer-row` →
 * `.os-composer`), and reads layout boxes and computed styles out of Chromium.
 * Nothing here reads `src/index.css` as text.
 *
 * The face is not re-derived here
 * -------------------------------
 * `lib/providerChipFace.ts` computes the face from the `responsivePrefs.ts` tier
 * system and stamps it on the chip as `data-chip-density`. This harness reads
 * what the component stamped and then checks that what PAINTS agrees with it.
 * A second opinion about which tier a width is would be exactly the drift the
 * doctrine exists to remove — the retired `40rem` query, quoted in that rule.
 * The one thing re-derived on purpose is the TIER the shell would stamp, read
 * from the same `viewportTierFromWidth` the component reads, so a case declared
 * at the wrong tier fails instead of quietly testing nothing.
 *
 * 1.5x text is included at every tier because every `rem` in the compiled
 * cascade scales with the root font size, and a chip whose floor is in `rem`
 * with a glyph inside it is precisely what gets worse there. Both schemes are
 * swept for the same reason the responsive rule is a rule and not a habit.
 *
 *   node scripts/measure-composer-chip-face-1835.mjs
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
const TMP = join(FRONTEND, '.composer-chip-probe')
const OUT = join(TMP, 'build')

/**
 * The seat shapes the doctrine names, and the fact each one turns on.
 *
 * `bound` is what the face turns on: a bound model or agent beside the icon is
 * what suppresses the provider's word. The unbound row is the only case where
 * the desktop tier is allowed to paint it. The CLI row's model name is 42
 * characters, past `truncatePillLabel`'s 32-character cap, because a name that
 * fits on a desktop row is not evidence that it fits a phone.
 */
const SEATS = [
  { id: 'cli-model', bound: 'model', why: 'CLI seat, bound model (the #1231 truncation case)' },
  { id: 'remote-multiagent', bound: 'agent', why: 'multi-agent remote, bound nested agent' },
  { id: 'team-member', bound: 'agent', why: 'team roster, bound member' },
  { id: 'unbound', bound: null, why: 'unbound seat — the only face that may paint the provider word' },
]

/** The three tiers, the width that produces each, and 320px as the narrow edge. */
const WIDTHS = [
  { width: 320, tier: 'mobile' },
  { width: 390, tier: 'mobile' },
  { width: 820, tier: 'tablet' },
  { width: 1440, tier: 'desktop' },
]

const THEMES = ['light', 'dark']
/** Root font sizes: 16px == 100% text, 24px == 150% text. */
const ROOT_PX = [16, 24]

/** The probe page: the real control inside the real composer chrome. */
const PROBE_TSX = `
import { StrictMode, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
// The app's own stylesheet, imported exactly as \`src/main.tsx\` does.
import '../src/index.css'
import NavbarRoutingPicker from '../src/components/NavbarRoutingPicker'
import { viewportTierFromWidth } from '../src/lib/responsivePrefs'
import type { ComposerProviderOption } from '../src/lib/composerPicker'

const PROVIDERS: ComposerProviderOption[] = [
  { id: 'api', label: 'API gateway', kind: 'api', defaultOptionId: 'profile-one' },
  { id: 'cli:opencode', label: 'opencode', kind: 'cli', defaultOptionId: 'opencode' },
]

// No backend in this harness: every fetch resolves to an empty, well-formed
// payload, so the mount is deterministic.
window.fetch = async () =>
  new Response(JSON.stringify({ object: 'list', data: [], results: [], profiles: [] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })

const CLI_MODEL = 'a-very-long-model-identifier-0123456789'

function seatFor(id: string) {
  if (id === 'remote-multiagent') {
    return {
      seatKind: 'remote' as const,
      agents: [{ id: 'omb', label: 'OpenMousBot', kind: 'remote' as const }],
      selectedAgent: 'omb',
      models: ['desk-1'],
      modelOptions: [
        { id: 'desk-1', label: 'Desk' },
        { id: 'specialist-1', label: 'Specialist' },
      ],
      selectedModel: 'desk-1',
      providerLabel: 'OpenMousBot',
      twoStage: { providers: PROVIDERS, getProviderOptions: () => [] },
    }
  }
  if (id === 'team-member') {
    return {
      seatKind: 'team' as const,
      agents: [
        { id: 'all', label: 'All members', kind: 'team' as const },
        { id: 'codey', label: 'Codey', kind: 'team' as const },
      ],
      selectedAgent: 'codey',
      models: [],
      selectedModel: '',
      providerLabel: 'Review crew',
      placeholder: 'Team',
    }
  }
  if (id === 'unbound') {
    // A genuinely unbound face. An API seat cannot supply one: on an API seat
    // the binding IS the LLM profile, so NavbarRoutingPicker paints the agent
    // label as the model and the chip is correctly bound. This is a configured
    // remote whose nested agent list has not resolved — the real state the
    // icon/label face exists for.
    return {
      seatKind: 'remote' as const,
      agents: [{ id: 'omb', label: '', kind: 'remote' as const }],
      selectedAgent: 'omb',
      models: [],
      modelOptions: [],
      selectedModel: '',
      providerLabel: 'OpenMousBot',
      placeholder: 'Remote',
      twoStage: { providers: PROVIDERS, getProviderOptions: () => [] },
    }
  }
  return {
    seatKind: 'cli' as const,
    agents: [{ id: 'opencode', label: 'opencode', kind: 'cli' as const }],
    selectedAgent: 'opencode',
    models: [CLI_MODEL, 'short-model'],
    selectedModel: CLI_MODEL,
    providerLabel: 'opencode',
    twoStage: { providers: PROVIDERS, getProviderOptions: () => [] },
  }
}

/** The live composer chrome: row → .os-composer → the routing control. */
function ComposerRow({ children }: { children: React.ReactNode }) {
  return (
    <div className="os-chat-bottom-dock border-t border-base-content/5 bg-base-100">
      <form className="os-composer-wrap" onSubmit={(e) => e.preventDefault()}>
        <div className="os-composer-row">
          <div className="os-composer">
            <input type="text" className="os-composer__input" aria-label="Chat message" readOnly />
            {children}
          </div>
          <button
            type="button"
            className="os-composer__icon btn btn-ghost btn-sm btn-circle"
            aria-label="Send"
          >
            ↑
          </button>
        </div>
      </form>
    </div>
  )
}

function Probe() {
  const params = new URLSearchParams(window.location.search)
  const theme = params.get('theme') === 'light' ? 'light' : 'dark'
  // The tier the SHELL would stamp, from the same owner the component reads.
  const tier = viewportTierFromWidth(window.innerWidth)
  // The scheme belongs on the ROOT element, which is where index.css keys
  // both schemes; stamping it only on the subtree would leave the whole cascade
  // on the other one and make "both schemes" an untested claim.
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    document.documentElement.style.colorScheme = theme
  }, [theme])
  return (
    <div
      className="os-app-viewport flex min-h-screen flex-col bg-base-100 text-base-content"
      data-theme={theme}
      data-probe-tier={tier}
    >
      <main id="os-main" className="flex min-h-0 flex-1 flex-col" />
      <ComposerRow>
        <NavbarRoutingPicker
          aria-label="Seat"
          onChange={() => undefined}
          {...seatFor(params.get('seat') ?? 'cli-model')}
        />
      </ComposerRow>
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
    <title>composer chip face probe</title>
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
 * Read the painted face out of the live page. Runs INSIDE the page.
 *
 * "Painted" is a box, not a class: an element counts as painted when its computed
 * `display` is not `none`, its visibility is not hidden, and it has a non-zero
 * client rect. That definition is what jsdom cannot supply and the reason this
 * harness exists.
 */
const MEASURE = () => {
  const picker = document.querySelector('[data-testid="navbar-routing-picker"]')
  const pill = document.querySelector('[data-routing-pill]')
  const row = document.querySelector('.os-composer-row')
  const icon = document.querySelector('.os-routing-pill__icon')
  const label = document.querySelector('.os-routing-pill__label')
  const secondary = document.querySelector('.os-routing-pill__secondary')
  const chevron = document.querySelector('.os-routing-pill__chevron')

  const painted = (el) => {
    if (!el) return false
    const style = getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden') return false
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  }
  const box = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return {
      x: +r.x.toFixed(2),
      w: +r.width.toFixed(2),
      h: +r.height.toFixed(2),
      right: +r.right.toFixed(2),
    }
  }
  const text = (el) => (el ? (el.textContent ?? '').trim() : '')

  // The brand glyph is an <svg>/<img> INSIDE the icon slot; the slot can have a
  // box while carrying nothing, which would read as "the icon painted" falsely.
  const glyph = icon?.querySelector('svg, img') ?? null

  return {
    probeTier: document.querySelector('[data-probe-tier]')?.getAttribute('data-probe-tier') ?? null,
    theme: document.documentElement.getAttribute('data-theme'),
    rootPx: getComputedStyle(document.documentElement).fontSize,
    pickerPresent: Boolean(picker),
    pickerDisplay: picker ? getComputedStyle(picker).display : null,
    pillPresent: Boolean(pill),
    pillDisplay: pill ? getComputedStyle(pill).display : null,
    density: pill?.getAttribute('data-chip-density') ?? null,
    chipProvider: pill?.getAttribute('data-chip-provider') ?? null,
    chipSecondary: pill?.getAttribute('data-chip-secondary') ?? null,
    accessibleName: pill?.getAttribute('aria-label') ?? null,
    pillBox: box(pill),
    // The truncation budget, measured. \`truncatePillLabel\` caps the TEXT; this
    // caps the BOX. A positive number means the chip is painting more text than
    // it can show without shrinking or clipping — the failure #1835 names for a
    // 320px composer row.
    pillOverflow: pill ? pill.scrollWidth - pill.clientWidth : null,
    rowRight: box(row)?.right ?? null,
    composerRight: box(row ? row.querySelector('.os-composer') : null)?.right ?? null,
    iconPainted: painted(icon),
    glyphPainted: painted(glyph),
    providerTextPainted: painted(label),
    providerText: text(label),
    secondaryPainted: painted(secondary),
    secondaryText: text(secondary),
    secondaryOverflow: secondary ? secondary.scrollWidth - secondary.clientWidth : null,
    chevronPainted: painted(chevron),
    chevronOpacity: chevron ? getComputedStyle(chevron).opacity : null,
  }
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

  const served = join(OUT, '.composer-chip-probe')
  if (!existsSync(join(served, 'index.html'))) {
    throw new Error(`probe build missing at ${served}; emitted: ${readdirSync(OUT).join(', ')}`)
  }

  const http = await serve(OUT)
  const port = http.address().port
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  const results = []
  const failures = []
  const fail = (label, why) => failures.push(`${label}: ${why}`)

  try {
    for (const seat of SEATS) {
      for (const { width, tier } of WIDTHS) {
        for (const theme of THEMES) {
          for (const rootPx of ROOT_PX) {
            const page = await browser.newPage({ viewport: { width, height: 900 } })
            const errors = []
            page.on('pageerror', (e) => errors.push(String(e)))
            await page.goto(
              `http://127.0.0.1:${port}/.composer-chip-probe/index.html?seat=${seat.id}&theme=${theme}`,
              { waitUntil: 'networkidle' },
            )
            // `attached`, NOT `visible`: the responsive rule under test is precisely that a
            // control can be display:none at a width, and a visibility wait would
            // time out on the very regression this gate exists to report — turning
            // a measured FAIL into a thrown TimeoutError, which the runner reads
            // as "measured nothing" rather than "measured and wrong".
            await page.waitForSelector('[data-routing-pill]', { state: 'attached' })
            // Text scale goes on the ROOT element, which is what makes every
            // \`rem\` in the compiled cascade scale with it. It is set after the
            // mount rather than through \`addInitScript\`, because that runs before
            // \`documentElement\` exists and throws on a null root. Read only once
            // the layout has re-resolved at this root size.
            await page.evaluate((px) => {
              document.documentElement.style.fontSize = `${px}px`
            }, rootPx)
            await page.waitForTimeout(300)
            const read = await page.evaluate(MEASURE)
            await page.close()
            const label = `${seat.id} @${String(width).padStart(4)}px ${theme} ${rootPx / 16}x`
            if (errors.length) {
              fail(label, `page errors: ${errors.join(' | ')}`)
            }
            results.push({ label, tier, seat: seat.id, bound: seat.bound, width, rootPx, theme, ...read })

            // --- the shell and the case agree on the tier --------------------
            if (read.probeTier !== tier) {
              fail(label, `the shell read tier "${read.probeTier}" and the case declares "${tier}"`)
            }
            if (read.theme !== theme) {
              fail(label, `the page reports scheme "${read.theme}" and the case declares "${theme}"`)
            }

            // --- RESPONSIVE RULE: the CONTROL is never removed ----------------
            //
            // The internal label/secondary slots DO take \`display: none\` on the
            // unbound icon face — that is the geometry change the doctrine asks
            // for, and it is why this is an assertion about the control's own box
            // rather than about every descendant.
            if (!read.pickerPresent || read.pickerDisplay === 'none') {
              fail(label, `the routing control is absent or display:none (${read.pickerDisplay})`)
            }
            if (!read.pillPresent || read.pillDisplay === 'none') {
              fail(label, `the chip is absent or display:none (${read.pillDisplay})`)
            }
            if (!read.pillBox || read.pillBox.w <= 0 || read.pillBox.h <= 0) {
              fail(label, `the chip has no box (${JSON.stringify(read.pillBox)})`)
            }

            // --- THE FACE: painted geometry agrees with the stamped density ----
            const expectedDensity =
              seat.bound === null ? (tier === 'desktop' ? 'label' : 'icon') : seat.bound
            if (read.density !== expectedDensity) {
              fail(
                label,
                `density is "${read.density}"; the face for ${seat.bound ?? 'unbound'}/${tier} is "${expectedDensity}"`,
              )
            }

            // The provider's WORD: painted only on the unbound desktop face.
            const wordExpected = seat.bound === null && tier === 'desktop'
            if (read.providerTextPainted !== wordExpected) {
              fail(
                label,
                `the provider word is ${read.providerTextPainted ? 'painted' : 'not painted'} ("${read.providerText}"); this face expects ${wordExpected ? 'painted' : 'not painted'}`,
              )
            }
            if (wordExpected && !read.providerText) {
              fail(label, 'the provider word is painted but empty')
            }

            // The brand GLYPH is painted at every tier, whatever the word does.
            if (!read.iconPainted || !read.glyphPainted) {
              fail(
                label,
                `the brand glyph is not painted (slot ${read.iconPainted}, glyph ${read.glyphPainted}) — an unpainted word leaves the chip with no mark`,
              )
            }

            // The ADJUNCT rides beside the icon whenever something is bound.
            if (seat.bound !== null) {
              if (!read.secondaryPainted) {
                fail(label, `the ${seat.bound} adjunct is not painted`)
              }
              if (read.chipSecondary !== seat.bound) {
                fail(label, `data-chip-secondary is "${read.chipSecondary}", expected "${seat.bound}"`)
              }
            } else if (read.secondaryPainted) {
              fail(label, `an unbound seat painted a secondary ("${read.secondaryText}")`)
            }

            // The accessible name is what keeps an unpainted word a presentation
            // choice rather than a loss of the brand, so it must exist at every
            // tier and must not be the chip's own punctuation.
            if (!read.accessibleName || read.accessibleName.length < 3) {
              fail(label, `the chip's accessible name is "${read.accessibleName}"`)
            }

            // --- #1835: the truncated label FITS the composer row --------------
            //
            // The text cap is \`truncatePillLabel\`'s; this is the box cap. A
            // positive overflow means the chip is painting more text than it can
            // show, which in a real engine shows as a clipped or overlapping
            // label — the specific thing the ticket asks to be measured at 320px.
            if (read.pillOverflow !== null && read.pillOverflow > 1) {
              fail(label, `the chip overflows its own box by ${read.pillOverflow}px`)
            }
            if (read.rowRight !== null && read.pillBox && read.pillBox.right > read.rowRight + 1) {
              fail(
                label,
                `the chip's right edge (${read.pillBox.right}) sits past the composer row's (${read.rowRight}) — it is clipped or overlapping`,
              )
            }
          }
        }
      }
    }
  } finally {
    await browser.close()
    http.close()
  }

  console.log(`measure-composer-chip-face-1835: ${results.length} painted cases`)
  for (const r of results) {
    console.log(
      `  ${r.label.padEnd(40)} tier=${String(r.probeTier).padEnd(7)} density=${String(r.density).padEnd(6)} ` +
        `word=${r.providerTextPainted ? 'yes' : 'no '} glyph=${r.glyphPainted ? 'yes' : 'no '} ` +
        `adjunct=${r.secondaryPainted ? 'yes' : 'no '} chip=${r.pillBox ? `${r.pillBox.w}x${r.pillBox.h}` : 'none'} ` +
        `chipOverflow=${r.pillOverflow}`,
    )
  }

  if (failures.length) {
    console.error(`\nFAIL (${failures.length}):`)
    for (const line of failures) console.error(`  - ${line}`)
    process.exitCode = 1
    return
  }
  console.log(
    `\nPASS: the chip's painted face matches its computed density at all three tiers, both schemes ` +
      `and both text scales, across four seat shapes including a 42-character model name at 320px; ` +
      `the provider word is painted only on the unbound desktop face, the brand glyph is painted ` +
      `at every tier, and the chip never overflows its own box or the composer row.`,
  )
}

try {
  await main()
} finally {
  rmSync(TMP, { recursive: true, force: true })
}
