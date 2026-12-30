#!/usr/bin/env node
/**
 * #1812 — dark-mode visual proof for the composer provider chip by breakpoint.
 *
 * The ticket is an AESTHETIC claim about what the operator SEES at each width,
 * and jsdom has no layout engine: every `getBoundingClientRect()` there is 0×0,
 * so a unit test can only pin which text nodes exist, never how the chip reads.
 * This script drives the built bundle in a real browser at the three #833
 * breakpoints and screenshots the live composer chrome:
 *
 *   390px  mobile  — the provider icon alone, in its circle
 *   820px  tablet  — the icon plus the bound agent / model, no provider label
 *   1440px desktop — the icon plus the full provider label and the agent/model
 *
 * It also captures the provider-only dialog open (desktop) so the second half
 * of the doctrine — opening selects a PROVIDER, never a session/agent/model —
 * is visible, and it MEASURES rather than eyeballs: for each row it asserts
 * the painted chip's own density attribute and that its visible text never
 * contains a raw `run_*` id. A regression fails the script.
 *
 *   npm run build && BASE=http://127.0.0.1:8001 node scripts/capture-provider-chip-1812.mjs
 *
 * Writes `docs/screenshots/1812-provider-chip/<tier>.png` (+ `open.png` and a
 * `.json` measurement dump) and exits non-zero on regression.
 */
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'url'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '../../..')
const OUT_DIR = process.env.CAPTURE_OUT || resolve(REPO, 'docs/screenshots/1812-provider-chip')
const BASE = process.env.BASE || 'http://127.0.0.1:8001'
const PATH = '/__proof__/provider-chip-1812'
const THEME = process.env.THEME || 'dark'

/** The #833 tiers this proof shoots, with the density each one must produce. */
const TIERS = [
  { name: 'mobile', width: 390, height: 900, density: 'icon' },
  { name: 'tablet', width: 820, height: 900, density: 'model' },
  { name: 'desktop', width: 1440, height: 900, density: 'label' },
]

/**
 * Per-row density the browser must paint, per tier — the whole doctrine in one
 * table. Every tier is the provider's brand ICON plus the bound agent (the
 * multi-agent rows) or the bound model; the provider's WORD is painted only
 * while nothing is bound beside it, which is the hermes row on every tier.
 *
 * Narrow tiers are NOT icon-only: the chip opens model selection, so the model
 * is the readable word there too, and the pill's own flex budget and ellipsis
 * are what keep it inside the viewport.
 */
const ROW_DENSITY = {
  mobile: { cli: 'model', remote: 'agent', team: 'agent', hermes: 'label' },
  tablet: { cli: 'model', remote: 'agent', team: 'agent', hermes: 'label' },
  desktop: { cli: 'model', remote: 'agent', team: 'agent', hermes: 'label' },
}

/** Row order the proof page renders, so a measurement maps back to a row id. */
const ROW_IDS = ['cli', 'remote', 'team', 'hermes']

const failures = []
const fail = (msg) => failures.push(msg)

async function shoot(browser, tier) {
  const context = await browser.newContext({
    viewport: { width: tier.width, height: tier.height },
    deviceScaleFactor: 2,
  })
  const page = await context.newPage()
  const url = `${BASE}${PATH}?theme=${THEME}`
  await page.goto(url, { waitUntil: 'networkidle' })
  await page.waitForSelector('[data-testid="provider-chip-1812-proof"]')
  await page.evaluate(() => document.fonts?.ready)

  // What the browser actually painted, per chip.
  const measured = await page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-routing-pill]')).map((pill) => {
      const r = pill.getBoundingClientRect()
      const secondary = pill.querySelector('.os-routing-pill__secondary')
      const provider = pill.querySelector('.os-routing-pill__label')
      const icon = pill.querySelector('.os-routing-pill__icon')
      return {
        density: pill.getAttribute('data-chip-density'),
        providerAttr: pill.getAttribute('data-chip-provider'),
        secondaryKind: pill.getAttribute('data-chip-secondary') || '',
        title: pill.getAttribute('title') || '',
        // Only PAINTED text counts: a label hidden by CSS is not shown text.
        providerText: provider && getComputedStyle(provider).display !== 'none' ? provider.textContent : '',
        secondaryText: secondary && getComputedStyle(secondary).display !== 'none' ? secondary.textContent : '',
        iconPainted: Boolean(icon && icon.getBoundingClientRect().width > 0),
        width: Math.round(r.width),
        height: Math.round(r.height),
      }
    }),
  )

  const png = resolve(OUT_DIR, `${tier.name}.png`)
  await page.screenshot({ path: png, fullPage: true })
  await context.close()
  return { url, measured, png }
}

async function shootOpen(browser) {
  const tier = TIERS[TIERS.length - 1]
  const context = await browser.newContext({
    viewport: { width: tier.width, height: tier.height },
    deviceScaleFactor: 2,
  })
  const page = await context.newPage()
  const url = `${BASE}${PATH}?theme=${THEME}&open=1`
  await page.goto(url, { waitUntil: 'networkidle' })
  await page.waitForSelector('[data-testid="composer-picker"]')
  const rows = await page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-testid="composer-picker-row"]')).map((row) => ({
      text: row.textContent || '',
      rowKind: row.getAttribute('data-row-kind') || '',
    })),
  )
  const disclosure = await page.evaluate(
    () => !document.querySelector('[data-testid="composer-picker-disclosure"]'),
  )
  const png = resolve(OUT_DIR, 'open.png')
  await page.screenshot({ path: png, fullPage: false })
  await context.close()
  return { url, rows, disclosureSuppressed: disclosure, png }
}

const browser = await chromium.launch({
  args: CHROMIUM_ARGS,
  executablePath: await resolveChromium(),
})

mkdirSync(OUT_DIR, { recursive: true })

const report = { theme: THEME, base: BASE, tiers: {}, open: null }

try {
  for (const tier of TIERS) {
    const shot = await shoot(browser, tier)
    report.tiers[tier.name] = shot
    const expected = ROW_DENSITY[tier.name]
    if (shot.measured.length !== ROW_IDS.length) {
      fail(`${tier.name}: expected ${ROW_IDS.length} chip rows, saw ${shot.measured.length}`)
    }
    shot.measured.forEach((chip, i) => {
      const rowId = ROW_IDS[i] ?? `row${i}`
      if (chip.density !== expected[rowId]) {
        fail(`${tier.name}/${rowId}: density is "${chip.density}", expected "${expected[rowId]}"`)
      }
      if (!chip.iconPainted) fail(`${tier.name}/${rowId}: the provider icon is not painted`)
      if (tier.name === 'mobile' && chip.width > 48) {
        fail(`${tier.name}/${rowId}: the icon-only chip is ${chip.width}px wide, not a circle`)
      }
      // Never a raw opaque id as chip text (run_*, sess_*, conv_*).
      for (const text of [chip.providerText, chip.secondaryText]) {
        if (/(^|\W)(run|session|sess|conv)[-_:][A-Za-z0-9]/.test(text)) {
          fail(`${tier.name}/${rowId}: chip text leaks an opaque id: "${text}"`)
        }
      }
      const namesProvider = chip.providerAttr === 'shown' && chip.providerText.length > 0
      if (tier.name === 'desktop' && !namesProvider) {
        fail(`${tier.name}/${rowId}: desktop must name the provider in full`)
      }
      if (tier.name !== 'desktop' && namesProvider) {
        fail(`${tier.name}/${rowId}: ${tier.name} must not name the provider in full`)
      }
    })
  }

  const open = await shootOpen(browser)
  report.open = open
  if (open.rows.length === 0) fail('open: the provider picker rendered no rows')
  for (const row of open.rows) {
    if (row.rowKind !== 'provider') {
      fail(`open: a "${row.rowKind}" row leaked into the composer picker: "${row.text}"`)
    }
  }
  if (!open.disclosureSuppressed) {
    fail('open: the "Show full list" disclosure survived in the provider-only composer')
  }
} finally {
  await browser.close()
}

writeFileSync(resolve(OUT_DIR, 'capture.json'), `${JSON.stringify(report, null, 2)}\n`)

if (failures.length) {
  console.error('#1812 provider chip proof FAILED:')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('#1812 provider chip proof PASS')
console.log(JSON.stringify(report, null, 2))
