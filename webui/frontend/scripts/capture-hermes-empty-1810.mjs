#!/usr/bin/env node
/**
 * #1810 — dark-mode visual proof for the Hermes remote UX.
 *
 * The ticket makes four claims about what the operator SEES on a Hermes seat,
 * and jsdom cannot check any of them: it has no layout engine, no tooltips, and
 * no way to tell a control that is genuinely disabled from one that merely looks
 * it. So this script drives the built bundle in a real browser and MEASURES
 * rather than eyeballs — one assertion per Success criterion:
 *
 *   1. Zero agents → the selector is disabled, its reason names the provider
 *      AND an action, and a real (enabled) remedy button sits beside it. This
 *      is the criterion that failed as "a silent blank that looks broken".
 *   2. With agents → the opened menu lists exactly those agents, and no row
 *      paints a machine handle — including the row whose gateway mirrored its
 *      run id into `name`.
 *   3. The closed composer chip on that same Hermes binding paints no `run_*`,
 *      at each #833 tier. The routing path keeps the id in `title`/`data-value`
 *      (the resume href keys on it), so that is asserted too — the guard is
 *      paint-only and must not have become a rewrite.
 *   4. The session control declares the provider scope it is scoped to.
 *
 *   npm run build && BASE=http://127.0.0.1:8001 node scripts/capture-hermes-empty-1810.mjs
 *
 * Writes `docs/screenshots/1810-hermes-empty/<tier>.png` (+ `open.png` and a
 * `.json` measurement dump) and exits non-zero on regression.
 */
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'url'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '../../..')
const OUT_DIR = process.env.CAPTURE_OUT || resolve(REPO, 'docs/screenshots/1810-hermes-empty')
const BASE = process.env.BASE || 'http://127.0.0.1:8001'
const PATH = '/__proof__/hermes-empty-1810'
const THEME = process.env.THEME || 'dark'

/** The #833 tiers this proof shoots. The chip face is tiered, so all three. */
const TIERS = [
  { name: 'mobile', width: 390, height: 900 },
  { name: 'tablet', width: 820, height: 900 },
  { name: 'desktop', width: 1440, height: 900 },
]

/** A raw transport handle: `run_*`, plus the `sess`/`conv` spellings. */
const OPAQUE = /(^|\W)(run|session|sess|conv)[-_:][A-Za-z0-9]/
/** A ULID, which TrueForge keys agents by. */
const ULID = /^[0-7][0-9ABCDEFGHJKMNPQRSTVWXYZ]{25}$/i

const failures = []
const fail = (msg) => failures.push(msg)

const isOpaque = (text) => OPAQUE.test(text) || ULID.test((text || '').trim())

/** Text the browser actually PAINTED — a node hidden by CSS is not shown text. */
function paintedText(el) {
  if (!el) return ''
  const hidden = ['none', 'contents'].includes(getComputedStyle(el).display)
  if (hidden) return ''
  return (el.textContent || '').trim()
}

async function open(page, url, waitFor) {
  // `networkidle` never settles against a dev server (the HMR socket stays
  // open), and the canonical `npm run build && vite preview` path is what the
  // header documents. Try the strict wait and fall back, so the capture runs
  // against either without the caller having to know which is up.
  try {
    await page.goto(url, { waitUntil: 'networkidle', timeout: 15000 })
  } catch {
    await page.goto(url, { waitUntil: 'domcontentloaded' })
  }
  await page.waitForSelector(waitFor)
  await page.evaluate(() => document.fonts?.ready)
}

/**
 * Open the populated agent menu the way an operator does — a real pointer
 * click, not `element.click()`.
 *
 * A synthetic `element.click()` toggles React state without moving focus, so a
 * focus-gated surface mounts and stays invisible; a real click focuses the
 * trigger and the list paints. Which is why the capture clicks here rather than
 * having the proof page open its own menu.
 *
 * The gating is `:focus-within` on a daisyUI `.dropdown`, and that is still true
 * — the palette's own frame is portalled to `<body>` and paints above the
 * navbar band, but the trigger remains inside the dropdown. See
 * NavbarAgentPicker.tsx:420-436 for why the overlay is portalled.
 */
async function openAgentMenu(page) {
  await page.click('[data-proof-block="agents"] [data-testid="os-navbar-agent-picker"]')
  await page.waitForSelector('[data-testid="os-navbar-agent-picker-menu"]', { state: 'visible' })
}

async function shoot(browser, tier) {
  const context = await browser.newContext({
    viewport: { width: tier.width, height: tier.height },
    deviceScaleFactor: 2,
  })
  const page = await context.newPage()
  const url = `${BASE}${PATH}?theme=${THEME}`
  await open(page, url, '[data-testid="hermes-empty-1810-proof"]')
  await openAgentMenu(page)

  const measured = await page.evaluate(() => {
    const txt = (el) => (el ? (el.textContent || '').trim() : '')
    const block = (name) => document.querySelector(`[data-proof-block="${name}"]`)
    const control = (name) =>
      block(name)?.querySelector('[data-testid="os-navbar-agent-picker"]')

    // -- 1. the empty state -------------------------------------------------
    const emptyControl = control('empty')
    const remedy = block('empty')?.querySelector(
      '[data-testid="os-navbar-agent-picker-remedy"]',
    )
    const empty = {
      present: Boolean(emptyControl),
      disabled: Boolean(emptyControl?.disabled),
      ariaDisabled: emptyControl?.getAttribute('aria-disabled') ?? '',
      reason: emptyControl?.getAttribute('aria-label') ?? '',
      tip: emptyControl?.getAttribute('data-tip') ?? '',
      remedyPresent: Boolean(remedy),
      remedyDisabled: Boolean(remedy?.disabled),
      remedyLabel: remedy?.getAttribute('aria-label') ?? '',
    }

    // -- 2. the populated menu ---------------------------------------------
    // NOT scoped to `[data-proof-block="agents"]`. The picker is portalled to
    // `<body>` (NavbarAgentPicker.tsx:420-436, for the stacking-context reason
    // in that comment), so a block-scoped query finds nothing even while the
    // menu is open and fully painted. Scoping it made every tier report "0 rows"
    // for a menu with three, and the close crop could never resolve.
    const menu = document.querySelector('[data-testid="os-navbar-agent-picker-menu"]')
    // `role="option"`, not `role="menuitem"`. NavbarAgentPicker moved from a
    // daisyUI dropdown-menu to a centred search palette: a LISTBOX with OPTION
    // rows, portalled to <body>. Its own comment records the move --
    //   "It said role="menu" while handling no menu keyboard at all ... The rows
    //    are role="option" to match. Renaming the roles alone would have changed
    //    the announcement and nothing else"
    // This script was never updated, so it asked for `menuitem` and found 0
    // rows in a menu that has 3: the capture reported a regression that was
    // never one, at all three tiers, on every run since. A proof that can only
    // ever fail is a proof nobody can read.
    const rows = Array.from(menu?.querySelectorAll('[role="option"]') ?? []).map((row) => ({
      text: txt(row.querySelector('span')),
      visible: row.getBoundingClientRect().height > 0,
    }))

    // -- 3. the closed chip -------------------------------------------------
    const pill = document.querySelector('[data-routing-pill]')
    const providerNode = pill?.querySelector('.os-routing-pill__label')
    const secondaryNode = pill?.querySelector('.os-routing-pill__secondary')
    const shown = (el) =>
      el && getComputedStyle(el).display !== 'none' ? (el.textContent || '').trim() : ''
    const chip = {
      density: pill?.getAttribute('data-chip-density') ?? '',
      providerText: shown(providerNode),
      secondaryText: shown(secondaryNode),
      ariaLabel: pill?.getAttribute('aria-label') ?? '',
      // Paint-only guard: the routing path still carries the raw id.
      title: pill?.getAttribute('title') ?? '',
      dataValue: pill?.getAttribute('data-value') ?? '',
      width: Math.round(pill?.getBoundingClientRect().width ?? 0),
    }

    // -- 4. the session scope ----------------------------------------------
    const scope = document.querySelector('[data-testid="os-navbar-session-scope"]')

    return {
      empty,
      rows,
      chip,
      sessionScope: scope?.getAttribute('data-provider') ?? '',
    }
  })

  const png = resolve(OUT_DIR, `${tier.name}.png`)
  // Viewport-sized, NOT fullPage: a full-page capture resizes the viewport,
  // which drops focus from the agent trigger and takes daisyUI's
  // `:focus-within` dropdown-content back out of flow — the menu the whole
  // proof is about silently disappears from the image. The proof page fits the
  // viewport, so nothing is cropped.
  await page.screenshot({ path: png })
  await context.close()
  return { url, measured, png }
}

/**
 * Criterion 1, legibly: the greyed control with its tooltip showing, so the
 * reason that names the provider AND the action is readable rather than
 * asserted. Viewport-sized, because the tooltip is positioned against the
 * control and a crop of the control alone would cut it in half.
 */
async function shootTooltip(browser) {
  const tier = TIERS[TIERS.length - 1]
  const context = await browser.newContext({
    viewport: { width: tier.width, height: tier.height },
    deviceScaleFactor: 2,
  })
  const page = await context.newPage()
  const url = `${BASE}${PATH}?theme=${THEME}`
  await open(page, url, '[data-testid="os-navbar-agent-picker"]')
  // Hover the tooltip WRAPPER around the greyed control, not the button inside
  // it — the wrapper carries `data-tip` and is what a pointer is over. The
  // empty block has TWO tooltips (the control's and the remedy's, which repeats
  // the same reason); the first is the control. The reason is only ever painted
  // on hover, which is the whole point of the remedy beside it.
  await page.locator('[data-proof-block="empty"] .tooltip').first().hover()
  // Crop to the empty row plus the band below it, where the tooltip paints.
  // At full width the tooltip's dark-on-dark daisyUI styling is legible in the
  // file but not in a reviewer's diff view.
  const box = await page.locator('[data-proof-block="empty"]').boundingBox()
  const clip = box
    ? {
        x: Math.max(0, box.x - 24),
        y: Math.max(0, box.y - 16),
        width: Math.min(box.width + 520, tier.width - Math.max(0, box.x - 24)),
        // +16 above and +96 below: the tooltip renders under the control.
        height: box.height + 112,
      }
    : undefined
  const png = resolve(OUT_DIR, 'tooltip.png')
  await page.screenshot({ path: png, ...(clip ? { clip } : {}) })
  await context.close()
  return { url, png, clip }
}

/** Criterion 2, close up: just the open agent panel, so the row text is legible. */
async function shootMenu(browser) {
  const tier = TIERS[TIERS.length - 1]
  const context = await browser.newContext({
    viewport: { width: tier.width, height: tier.height },
    deviceScaleFactor: 2,
  })
  const page = await context.newPage()
  const url = `${BASE}${PATH}?theme=${THEME}`
  await open(page, url, '[data-testid="os-navbar-agent-picker"]')
  await openAgentMenu(page)
  const png = resolve(OUT_DIR, 'menu.png')
  // `.os-search-palette`, not `.dropdown-content`. The palette is portalled to
  // `<body>`, so a `[data-proof-block="agents"] …` scoped locator could never
  // reach it even while the dropdown frame existed -- and the frame is gone now
  // that the picker is a centred overlay rather than an anchored dropdown.
  await page
    .locator('.os-search-palette')
    .screenshot({ path: png })
  await context.close()
  return { url, png }
}

const browser = await chromium.launch({
  args: CHROMIUM_ARGS,
  executablePath: await resolveChromium(),
})

mkdirSync(OUT_DIR, { recursive: true })

const report = { theme: THEME, base: BASE, tiers: {} }

try {
  for (const tier of TIERS) {
    const shot = await shoot(browser, tier)
    report.tiers[tier.name] = shot
    const where = `${tier.name}`
    const { empty, rows, chip, sessionScope } = shot.measured

    // 1 — the empty state explains itself and offers the fix.
    if (!empty.present) fail(`${where}: the empty-state selector did not mount`)
    if (!empty.disabled) fail(`${where}: zero agents still renders an ENABLED selector`)
    if (!/hermes/i.test(empty.reason)) {
      fail(`${where}: the empty-state reason does not name the provider: "${empty.reason}"`)
    }
    if (!/add|configure|sync/i.test(empty.reason)) {
      fail(`${where}: the empty-state reason names no action: "${empty.reason}"`)
    }
    if (empty.tip !== empty.reason) {
      fail(`${where}: the tooltip and the accessible name disagree`)
    }
    if (!empty.remedyPresent) {
      fail(`${where}: the empty state offers no remedy — it reads as broken chrome`)
    } else if (empty.remedyDisabled) {
      fail(`${where}: the remedy button is disabled, so it can do nothing`)
    }
    if (!/hermes/i.test(empty.remedyLabel)) {
      fail(`${where}: the remedy names no provider: "${empty.remedyLabel}"`)
    }

    // 2 — with agents, only those agents, and none of them a machine handle.
    const expected = ['Hermes Planner', 'Agent 4711', 'Agent 4712']
    const painted = rows.filter((row) => row.visible).map((row) => row.text)
    if (painted.length !== expected.length) {
      fail(`${where}: the agent menu lists ${painted.length} rows, expected ${expected.length}`)
    }
    if (painted.join(' | ') !== expected.join(' | ')) {
      fail(`${where}: the agent menu lists "${painted.join(' | ')}", expected "${expected.join(' | ')}"`)
    }
    for (const row of painted) {
      if (isOpaque(row)) fail(`${where}: an agent row paints a machine handle: "${row}"`)
    }

    // 3 — the chip spells the binding out, at every tier, without rewriting it.
    for (const [seg, text] of [
      ['provider', chip.providerText],
      ['secondary', chip.secondaryText],
    ]) {
      if (isOpaque(text)) fail(`${where}: the chip's ${seg} segment leaks an id: "${text}"`)
    }
    if (isOpaque(chip.ariaLabel)) {
      fail(`${where}: the chip's accessible name leaks an id: "${chip.ariaLabel}"`)
    }
    if (!OPAQUE.test(chip.title) && !OPAQUE.test(chip.dataValue)) {
      fail(`${where}: the chip dropped the raw id from its routing path — the guard became a rewrite`)
    }

    // 4 — the session control is scoped to this remote.
    if (sessionScope !== 'remote:hermes') {
      fail(`${where}: the session control is scoped to "${sessionScope}", expected "remote:hermes"`)
    }

    // Paint-only is also a layout contract: the mobile face is a circle.
    if (tier.name === 'mobile' && chip.width > 48) {
      fail(`${where}: the icon-only chip is ${chip.width}px wide, not a circle`)
    }
  }

  // The extra close crops are a nicety; a failure here must not swallow the
  // measured verdict, so it is reported rather than thrown.
  for (const [name, shoot] of [
    ['tooltip', shootTooltip],
    ['menu', shootMenu],
  ]) {
    try {
      report[name] = await shoot(browser)
    } catch (err) {
      report[name] = { error: String(err && err.message ? err.message : err) }
      fail(`${name}: the close crop failed — ${report[name].error}`)
    }
  }
} finally {
  await browser.close()
}

writeFileSync(resolve(OUT_DIR, 'capture.json'), `${JSON.stringify(report, null, 2)}\n`)

if (failures.length) {
  console.error('#1810 Hermes UX proof FAILED:')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('#1810 Hermes UX proof PASS')
console.log(JSON.stringify(report, null, 2))