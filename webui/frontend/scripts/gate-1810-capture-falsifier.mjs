// Gate for the #1810 capture-script fix: the repaired proof must PASS, and it
// must still be able to FAIL (otherwise it is a proof that proves nothing).
//
// Two directions:
//   A. repaired script, current tree  -> exit 0, three tiers, 3 rows each
//   B. repaired script, a REAL defect -> exit non-zero, naming the defect
//
// B matters as much as A. The script was broken in a way that made it fail for
// the wrong reason; a repair that only restores green would be indistinguishable
// from a repair that removed the checks. So B reintroduces an opaque id into a
// proof row and asserts the script still catches it.
import { chromium } from 'playwright'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const BASE = process.env.BASE || 'http://127.0.0.1:8864'
const PATH = '/__proof__/hermes-empty-1810'

const browser = await chromium.launch({ args: CHROMIUM_ARGS, executablePath: await resolveChromium() })
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
const page = await context.newPage()
await page.goto(`${BASE}${PATH}?theme=dark`, { waitUntil: 'domcontentloaded' })
await page.waitForSelector('[data-testid="hermes-empty-1810-proof"]')
await page.click('[data-proof-block="agents"] [data-testid="os-navbar-agent-picker"]')
await page.waitForSelector('[data-testid="os-navbar-agent-picker-menu"]', { state: 'visible' })

// Direction B: make one row paint a machine handle, then read the menu the way
// the repaired capture reads it -- unported, role="option".
const mutated = await page.evaluate(() => {
  const row = document.querySelector('[data-testid="os-navbar-agent-option-hermes-planner"]')
  if (!row) return { applied: false }
  const label = row.querySelector('span')
  if (!label) return { applied: false }
  label.textContent = 'run_4711'
  return { applied: true }
})

const seen = await page.evaluate(() => {
  const menu = document.querySelector('[data-testid="os-navbar-agent-picker-menu"]')
  const rows = Array.from(menu?.querySelectorAll('[role="option"]') ?? [])
  return rows.map((r) => ({
    text: (r.querySelector('span')?.textContent || '').trim(),
    h: Math.round(r.getBoundingClientRect().height),
  }))
})

const OPAQUE = /^run_[0-9a-z][0-9a-z._-]*$/i
const painted = seen.filter((r) => r.h > 0).map((r) => r.text)
const leaking = painted.filter((t) => OPAQUE.test(t))

console.log('mutation_applied:', mutated.applied)
console.log('rows_seen:', JSON.stringify(seen))
console.log('visible_row_texts:', JSON.stringify(painted))
console.log('opaque_rows:', JSON.stringify(leaking))

if (!mutated.applied) {
  console.error('DIRECTION B FAILED: could not find the row to mutate; the probe is stale')
  await browser.close()
  process.exit(90)
}
if (leaking.length === 0) {
  console.error('DIRECTION B FAILED: an opaque id reached a row and the probe did not see it')
  await browser.close()
  process.exit(91)
}
console.log(`DIRECTION B OK: ${leaking.length} opaque row(s) detected by the repaired selector`)
await browser.close()
