#!/usr/bin/env node
/**
 * #1772 — one real leg of the BA -> Engineer -> Skeptic pass, driven through the
 * real rendered WebUI against the isolated loopback backend.
 *
 * The seat is addressed the way the WebUI addresses a seat (`/chat?blueprint=<seat>`),
 * the free provider is confirmed on the seat's own routing pill
 * (`opencode · opencode/space-bunny-free - CLI`) and pinned through the UI's model
 * picker when it is not already current, the seat's real prompt is typed into the
 * composer, and the page is screenshotted before and after the turn.
 *
 * Usage: node dogfood-1772-ui-leg.mjs <ba|eng|skeptic>
 */
import { chromium } from 'playwright'
import { resolveChromium, CHROMIUM_ARGS } from './chromiumBinary.mjs'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'

const BASE = process.env.DOGFOOD_BASE || 'http://127.0.0.1:8033'
const RUN = process.env.SWARM_RUN_DIR
const OUT = RUN + '/ui'
const SCRATCH = RUN + '/artifacts'
const FREE_MODEL = 'opencode/space-bunny-free'
const LEG = process.argv[2]
const BUDGET_MS = Number(process.env.DOGFOOD_BUDGET_MS || 420000)
mkdirSync(OUT, { recursive: true })

const SEATS = {
  ba: { id: 'dogfood-ba', task: RUN + '/tasks/ba.md' },
  eng: { id: 'dogfood-eng', task: RUN + '/tasks/eng.md' },
  skeptic: { id: 'dogfood-skeptic', task: RUN + '/tasks/skeptic.md' },
}
const seat = SEATS[LEG]
if (!seat) throw new Error('leg must be ba | eng | skeptic')
const prompt = readFileSync(seat.task, 'utf8')

const log = []
const note = (m) => { console.log(m); log.push(m) }

const browser = await chromium.launch({ executablePath: resolveChromium(), args: [...CHROMIUM_ARGS, '--no-proxy-server'], headless: true })
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage()
page.setDefaultTimeout(90000)
page.setDefaultNavigationTimeout(90000)
const pageErrors = []
page.on('pageerror', (e) => pageErrors.push(String(e)))

await page.goto(BASE + '/login/', { waitUntil: 'domcontentloaded' })
await page.fill('input[name="username"]', 'dogfood-reviewer')
await page.fill('input[name="password"]', process.env.DOGFOOD_PASSWORD)
await page.click('button[type="submit"]')
await page.waitForURL((u) => !/\/login/.test(u.toString()), { timeout: 60000 })

await page.goto(`${BASE}/chat?blueprint=${seat.id}`, { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(5000)

const pill = page.locator('[data-testid="routing-pill-agent"]').first()
await pill.waitFor({ state: 'visible', timeout: 30000 })
const pillState = async () => {
  const p = page.locator('[data-testid="routing-pill-agent"]').first()
  return { aria: await p.getAttribute('aria'), text: (await p.innerText().catch(() => '')).trim() }
}
const showsFree = (s) => ((s.aria || '') + ' ' + (s.text || '')).includes(FREE_MODEL)
const before = await pillState()
note(`pill before: ${JSON.stringify(before)}`)

if (!showsFree(before)) {
  await page.locator('[data-testid="routing-pill-agent"]').first().click()
  await page.waitForTimeout(1800)
  const row = page.locator('[data-testid="composer-picker-row"]', { hasText: FREE_MODEL }).first()
  if (await row.count()) {
    await row.click()
    note('pinned ' + FREE_MODEL + ' through the model picker')
    await page.waitForTimeout(1500)
  } else {
    throw new Error('routing pill is not the free model and the picker has no row for it: ' + JSON.stringify(before))
  }
} else {
  note('free model already current on this seat: ' + JSON.stringify(before))
}
const after = await pillState()
note('pill after: ' + JSON.stringify(after))
if (!showsFree(after)) throw new Error('free model not current after pin: ' + JSON.stringify(after))

const composer = page.locator('textarea[aria-label="Chat message"]')
await composer.click()
await composer.fill(prompt)
note(`prompt typed: ${prompt.length} chars`)
await page.screenshot({ path: `${OUT}/${LEG}-1-composed.png` })

const started = Date.now()
await composer.press('Enter')
note('Enter sent; waiting for the turn to settle')

let lastLen = -1
let stableSince = Date.now()
let sawStreaming = false
while (Date.now() - started < BUDGET_MS) {
  await page.waitForTimeout(4000)
  const state = await page.evaluate(() => {
    const body = document.body.innerText
    const busy = !!document.querySelector('[aria-busy="true"], [data-testid*="streaming"], [data-testid*="stop-turn"]')
    return { len: body.length, busy }
  })
  if (state.busy) sawStreaming = true
  if (state.len !== lastLen) { lastLen = state.len; stableSince = Date.now() }
  if (!state.busy && sawStreaming && Date.now() - stableSince > 20000) { note('turn settled'); break }
  if (!state.busy && !sawStreaming && Date.now() - started > 90000) { note('no streaming indicator seen; settling on quiet page'); break }
}
const elapsed = Math.round((Date.now() - started) / 1000)
await page.screenshot({ path: `${OUT}/${LEG}-2-reply.png`, fullPage: false })
const transcript = await page.evaluate(() => document.body.innerText)
writeFileSync(`${OUT}/${LEG}-transcript.txt`, transcript)

const out = {
  leg: LEG,
  seat: seat.id,
  base: BASE,
  free_model: FREE_MODEL,
  pill_aria_before: before.aria,
  pill_text_before: before.text,
  pill_after: after,
  elapsed_s: elapsed,
  saw_streaming: sawStreaming,
  transcript_chars: transcript.length,
  screenshots: [`ui/${LEG}-1-composed.png`, `ui/${LEG}-2-reply.png`],
  page_errors: pageErrors.slice(0, 10),
  log,
}
writeFileSync(`${OUT}/${LEG}-result.json`, JSON.stringify(out, null, 2))
console.log('RESULT ' + JSON.stringify({ leg: LEG, seat: seat.id, elapsed_s: elapsed, saw_streaming: sawStreaming, chars: transcript.length, errors: out.page_errors.length }))
await browser.close()