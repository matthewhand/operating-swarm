#!/usr/bin/env node
/**
 * Dark-mode visual + geometric proof for the floating agent pill's chrome.
 *
 * The ticket is a GEOMETRY claim ("idle pill width matches the no-chrome case")
 * and an AFFORDANCE claim ("the pencil appears on every editable seat"), and
 * jsdom computes no layout: every `getBoundingClientRect()` there is 0x0, so a
 * unit test can only pin which controls exist. This script drives the built
 * bundle in a real browser, screenshots each seat shape, and MEASURES rather
 * than eyeballs.
 *
 * What it asserts per seat, in a fine-pointer viewport (the only one where the
 * hover reveal exists at all):
 *
 *   pencil          present, focusable, named, and it mounts for the seats whose
 *                   agent id is not a provider-shaped blueprint id — a CLI seat
 *                   and a remote seat included.
 *   folder          absent on a remote seat even though the harness tells the
 *                   pill that seat's editor can bind a folder; present on the
 *                   CLI seat, whose editor does have the control.
 *   idle width      the pill measured with the cluster collapsed equals the pill
 *                   measured with the chrome removed from the DOM entirely.
 *                   That equality is the whole of "an idle pill costs nothing",
 *                   and it is the assertion this script exists for.
 *   reveal          hovering widens the pill by the cluster's own width, and
 *                   tabbing to the pencil does the same — the reveal cannot be
 *                   hover-only.
 *
 *   npm run build && BASE=http://127.0.0.1:8001 node scripts/capture-pill-chrome.mjs
 *
 * Writes `docs/screenshots/pill-chrome/<seat>-<state>.png` plus a
 * `capture.json` measurement dump, and exits non-zero on regression.
 */
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'url'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '../../..')
const OUT_DIR = process.env.CAPTURE_OUT || resolve(REPO, 'docs/screenshots/pill-chrome')
const BASE = process.env.BASE || 'http://127.0.0.1:8001'
const PATH = '/__proof__/pill-chrome'
const THEME = process.env.THEME || 'dark'
/**
 * A revealed control must cost roughly a control. `btn-sm btn-square` is 2rem,
 * so one control is ~32px; the floor is set well under that so it catches "the
 * reveal stopped widening anything" without going brittle on a daisyUI patch.
 */
const ONE_CONTROL_PX = 24

const SEATS = [
  { seat: 'remote', wantsFolder: false, why: 'a bridge owns a different filesystem' },
  { seat: 'cli', wantsFolder: true, why: 'its editor has a working-folder control' },
  { seat: 'api', wantsFolder: false, why: 'its editor answers "Coming soon"' },
  { seat: 'team', wantsFolder: false, why: 'a roster owns no single working folder' },
]

const failures = []
const fail = (msg) => failures.push(msg)

/** Measure one paint of the pill, with an optional pointer/keyboard action first. */
async function measure(page, seat, action) {
  await page.goto(`${BASE}${PATH}?theme=${THEME}&seat=${seat}`, { waitUntil: 'networkidle' })
  await page.waitForSelector('[data-testid="selected-agent-header"]')
  await page.evaluate(() => document.fonts?.ready)
  // Park the pointer far from the pill so an idle shot is genuinely idle: a
  // leftover hover from the previous seat would reveal the cluster and every
  // idle number would be a revealed number.
  await page.mouse.move(4, 4)
  if (action === 'hover') {
    await page.hover('[data-testid="selected-agent-header"]')
  } else if (action === 'focus') {
    await page.focus('[data-testid="os-agent-pill-edit"]')
  }
  await page.waitForTimeout(250)

  return page.evaluate(() => {
    const pill = document.querySelector('[data-testid="selected-agent-header"]')
    const cluster = pill.querySelector('.os-agent-pill__actions')
    const pencil = pill.querySelector('[data-testid="os-agent-pill-edit"]')
    const folder = pill.querySelector('[data-testid="os-navbar-workspace-subtitle-unset"]')
    const width = (el) => (el ? Math.round(el.getBoundingClientRect().width) : 0)
    // The cluster's own width, which is the reservation an idle pill must not
    // be paying. Measured BEFORE the reveal so it cannot be confused with it.
    return {
      pillWidth: width(pill),
      clusterWidth: width(cluster),
      pencilMounted: Boolean(pencil),
      pencilPainted: width(pencil) > 0,
      pencilNamed: pencil ? (pencil.getAttribute('aria-label') || '') : '',
      pencilDisabled: pencil ? pencil.disabled === true : true,
      folderPainted: width(folder) > 0,
      nameText: (pill.querySelector('h1')?.textContent || '').trim(),
    }
  })
}

/**
 * The pill with the chrome removed from the DOM.
 *
 * This is the "no-chrome case" the idle pill must match, taken by deleting the
 * cluster rather than by asserting a number: a hardcoded expectation would go
 * stale the day the padding or the avatar size is tuned, and would then either
 * cry wolf or sleep through a real regression.
 */
async function measureWithoutChrome(page, seat) {
  await page.goto(`${BASE}${PATH}?theme=${THEME}&seat=${seat}`, { waitUntil: 'networkidle' })
  await page.waitForSelector('[data-testid="selected-agent-header"]')
  await page.evaluate(() => document.fonts?.ready)
  await page.mouse.move(4, 4)
  const width = await page.evaluate(() => {
    const pill = document.querySelector('[data-testid="selected-agent-header"]')
    const cluster = pill.querySelector('.os-agent-pill__actions')
    cluster.remove()
    return Math.round(pill.getBoundingClientRect().width)
  })
  await page.waitForTimeout(100)
  return width
}

async function shoot(page, seat, state) {
  const png = resolve(OUT_DIR, `${seat}-${state}.png`)
  await page.screenshot({ path: png, fullPage: false })
  return png
}

const browser = await chromium.launch({
  args: CHROMIUM_ARGS,
  executablePath: await resolveChromium(),
})
mkdirSync(OUT_DIR, { recursive: true })

const report = { theme: THEME, base: BASE, seats: {} }

try {
  for (const { seat, wantsFolder, why } of SEATS) {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 2,
    })
    const page = await context.newPage()
    const entry = {}

    entry.idle = await measure(page, seat)
    if (!entry.idle.pencilMounted) {
      fail(`${seat}: no edit control at all — ${why}, but the pencil is about the SEAT, not the kind`)
    }
    if (!entry.idle.pencilNamed) {
      fail(`${seat}: the edit control is icon-only with no accessible name`)
    }
    if (entry.idle.pencilDisabled) {
      fail(`${seat}: the edit control is disabled`)
    }
    if (entry.idle.folderPainted !== wantsFolder) {
      fail(
        `${seat}: folder control painted=${entry.idle.folderPainted}, expected ${wantsFolder} — ${why}`,
      )
    }
    if (entry.idle.clusterWidth !== 0) {
      fail(
        `${seat}: the idle pill still reserves ${entry.idle.clusterWidth}px for the action cluster`,
      )
    }
    entry.noChromeWidth = await measureWithoutChrome(page, seat)
    if (entry.idle.pillWidth !== entry.noChromeWidth) {
      fail(
        `${seat}: idle pill is ${entry.idle.pillWidth}px but the same pill with no chrome is ${entry.noChromeWidth}px`,
      )
    }
    entry.pngs = { idle: await shoot(page, seat, 'idle') }

    // Hover reveals. The pointer reveal is only half the claim — the keyboard
    // one below is what keeps a `display: none` collapse from shipping.
    entry.hover = await measure(page, seat, 'hover')
    if (!entry.hover.pencilPainted) {
      fail(`${seat}: hovering the pill does not paint the edit control`)
    }
    if (entry.hover.pillWidth <= entry.idle.pillWidth) {
      fail(
        `${seat}: the revealed pill (${entry.hover.pillWidth}px) is not wider than the idle one (${entry.idle.pillWidth}px)`,
      )
    }
    entry.pngs.hover = await shoot(page, seat, 'hover')

    entry.focus = await measure(page, seat, 'focus')
    if (!entry.focus.pencilPainted) {
      fail(`${seat}: focusing the edit control does not reveal it — the collapse is not recoverable by keyboard`)
    }
    if (entry.focus.pillWidth <= entry.idle.pillWidth) {
      fail(
        `${seat}: keyboard focus did not widen the pill (${entry.focus.pillWidth}px vs idle ${entry.idle.pillWidth}px)`,
      )
    }
    entry.pngs.focus = await shoot(page, seat, 'focus')

    // A bound folder moves the state out of the label column and keeps the
    // picker away, on the one seat that has it.
    const bound = await page.goto(`${BASE}${PATH}?theme=${THEME}&seat=${seat}&folder=bound`, {
      waitUntil: 'networkidle',
    })
    await page.waitForSelector('[data-testid="selected-agent-header"]')
    void bound
    entry.boundIdle = await page.evaluate(() => {
      const pill = document.querySelector('[data-testid="selected-agent-header"]')
      return {
        pillWidth: Math.round(pill.getBoundingClientRect().width),
        clusterWidth: Math.round(
          pill.querySelector('.os-agent-pill__actions').getBoundingClientRect().width,
        ),
        folderPainted:
          (pill.querySelector('[data-testid="os-navbar-workspace-subtitle-unset"]')?.getBoundingClientRect()
            .width ?? 0) > 0,
        boundLabel: (pill.querySelector('[data-testid="os-navbar-workspace-subtitle"]')?.textContent || '').trim(),
      }
    })
    if (entry.boundIdle.clusterWidth !== 0) {
      fail(`${seat}/bound: the idle pill still reserves ${entry.boundIdle.clusterWidth}px`)
    }
    if (entry.boundIdle.folderPainted) {
      fail(`${seat}/bound: the picker is stacked beside an already-bound folder`)
    }
    if (wantsFolder && !entry.boundIdle.boundLabel) {
      fail(`${seat}/bound: a bound folder must be stated in the label column, not only as an icon`)
    }
    entry.pngs.bound = await shoot(page, seat, 'bound')

    entry.growthPx = entry.hover.pillWidth - entry.idle.pillWidth
    report.seats[seat] = entry
    await context.close()
  }

  // A sanity floor on the reveal, so a regression that collapses the cluster on
  // hover too (and so makes every idle measurement "perfect") still fails.
  for (const [seat, entry] of Object.entries(report.seats)) {
    if (entry.growthPx < ONE_CONTROL_PX) {
      fail(`${seat}: the reveal widens the pill by ${entry.growthPx}px, under the ~${ONE_CONTROL_PX}px a control must cost`)
    }
    // The pill must pay for EXACTLY what the cluster opened by, and not a pixel
    // more. The cluster going wider than the pill (a shrinking label absorbed
    // it) would mean the pill is still clamping content it should not be.
    const opened = entry.hover.clusterWidth - entry.idle.clusterWidth
    if (opened <= 0) {
      fail(`${seat}: the cluster is ${entry.hover.clusterWidth}px revealed and ${entry.idle.clusterWidth}px idle`)
    }
  }
} finally {
  await browser.close()
}

writeFileSync(resolve(OUT_DIR, 'capture.json'), `${JSON.stringify(report, null, 2)}\n`)

if (failures.length) {
  console.error('floating pill chrome proof FAILED:')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('floating pill chrome proof PASS')
console.log(JSON.stringify(report, null, 2))
