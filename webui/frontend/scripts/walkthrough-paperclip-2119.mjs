#!/usr/bin/env node
/**
 * #2119 — the Paperclip walk-through in a REAL browser, against a REAL instance.
 *
 *   BASE=http://127.0.0.1:$PORT OS_API_TOKEN=$TOKEN \
 *   CHAT_PATH=/?conversation=$ID SHOTS=/tmp/shots \
 *   node scripts/walkthrough-paperclip-2119.mjs
 *
 * jsdom and a help screen prove nothing about an operator's steps, and #2119's
 * acceptance asks for a *recorded browser interaction* against a live seat. This
 * drives the built SPA in Chromium against a running OS instance whose Paperclip
 * remote points at a live, authenticated Paperclip board, and records a
 * screenshot plus the extracted text at each step.
 *
 * What it asserts, and why each is the property that matters:
 *   1. **configure** — the operator can *see* the configured remote in Settings,
 *      and its credential posture is stated in words rather than implied. A
 *      wide-open harness and a correctly locked-down one must not look identical
 *      in Settings (#1673);
 *   2. **review** — the receipt a real delegation produced renders on the real
 *      chat surface, with the upstream reference actually painted and no reply
 *      invented beside it (a receipt is not an answer, #2165);
 *   3. **geometry** — at phone width the document never scrolls sideways and the
 *      card never exceeds the viewport, because a card whose whole job is showing
 *      opaque upstream identifiers is exactly what pushes 375px wide.
 *
 * Two viewports on purpose: Settings' pane list is a desktop affordance (at phone
 * width the same tab is present but hidden behind the collapsed nav), and the
 * geometry claim only means something at phone width.
 *
 * It asserts nothing about execution. Whether the task ran is upstream's business
 * and is read through `--op task`, not through a picture.
 *
 * No token, host, port, company id, worker id or conversation id is baked in:
 * everything comes from the environment, so this file is safe to track.
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'

const BASE = process.env.BASE || 'http://127.0.0.1:8817'
const TOKEN = process.env.OS_API_TOKEN || ''
const SHOTS = process.env.SHOTS || '/tmp/paperclip-walkthrough-2119'
const CHAT = process.env.CHAT_PATH || ''
const DESKTOP = { width: 1280, height: 900 }
const PHONE = { width: 375, height: 720 }

if (!TOKEN) {
  console.error('OS_API_TOKEN is required: the SPA sends it as a bearer from localStorage')
  process.exit(2)
}
mkdirSync(SHOTS, { recursive: true })

const findings = []
const record = (step, ok, detail) => {
  findings.push({ step, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${step}: ${detail}`)
}

const browser = await chromium.launch()
const withToken = async (viewport) => {
  const context = await browser.newContext({ viewport })
  // The SPA reads its bearer from localStorage (lib/api/client.ts). Set it before
  // the app boots so not one request is made unauthenticated.
  await context.addInitScript((value) => {
    window.localStorage.setItem('swarm_api_token', value)
  }, TOKEN)
  return context
}

try {
  // ---- step 1: configure — the remote is visible, and its posture is stated ----
  const desk = await withToken(DESKTOP)
  const page = await desk.newPage()
  await page.goto(BASE, { waitUntil: 'domcontentloaded' })
  const openSettings = page.locator('[data-testid="os-rail-settings-button"]')
  await openSettings.waitFor({ state: 'visible', timeout: 30000 })
  await openSettings.click()
  const remotesTab = page.locator('.os-settings-nav__tab', { hasText: 'Remote agents' })
  await remotesTab.waitFor({ state: 'visible', timeout: 20000 })
  await remotesTab.click()
  await page
    .locator('[data-testid="remotes-loading"]')
    .waitFor({ state: 'detached', timeout: 30000 })
    .catch(() => {})
  await page.waitForTimeout(2000)
  const paneText = await page.evaluate(
    () => (document.querySelector('[class*=settings-pane]') || document.body).innerText,
  )
  const seesRemote = /paperclip/i.test(paneText)
  record(
    'configure/remote-visible',
    seesRemote,
    seesRemote
      ? 'Settings ▸ Remote agents names the configured Paperclip remote'
      : 'Paperclip is absent from the Remote agents pane',
  )
  const postureLine = (paneText.match(/.*(credential|api[_ -]?key|anonymous).*/i) || [null])[0]
  record(
    'configure/posture-stated',
    Boolean(postureLine),
    postureLine ? `pane states a credential posture: "${postureLine.trim().slice(0, 110)}"` : 'no credential posture is painted in the pane',
  )
  await page.screenshot({ path: `${SHOTS}/01-configure-remote-agents.png` })
  await desk.close()

  // ---- step 2: review — the receipt renders on the real chat surface -----------
  // Opt-in, because it needs a conversation that actually holds a receipt. Skipped
  // is not passed: the run says "skipped" and exits 0 for the steps it did run,
  // with the count printed, so a reader can never mistake an absent conversation
  // for a rendered card.
  if (!CHAT) {
    record('review/card-rendered', 'skipped', 'no CHAT_PATH given: no conversation holding a receipt was supplied')
  } else {
    const phone = await withToken(PHONE)
    const chat = await phone.newPage()
    await chat.goto(`${BASE}${CHAT}`, { waitUntil: 'domcontentloaded' })
    await chat.waitForTimeout(4000)
    const card = chat.locator('[data-testid="external-task-receipt-card"]')
    const cardCount = await card.count()
    record('review/card-rendered', cardCount > 0, `${cardCount} receipt card(s) painted on the chat surface`)
    if (cardCount > 0) {
      const cardText = await card.first().innerText()
      const ref = cardText.match(/paperclip:issue:[A-Za-z0-9-]+/)
      record(
        'review/reference-painted',
        Boolean(ref),
        ref ? `upstream reference painted: ${ref[0].slice(0, 28)}…` : 'no paperclip:issue: reference in the card text',
      )
      const readsLikeAnAnswer = /\b(answer|reply|assistant)\b/i.test(cardText) && !/not an answer|acceptance receipt|receipt only/i.test(cardText)
      record(
        'review/receipt-is-not-an-answer',
        !readsLikeAnAnswer,
        readsLikeAnAnswer ? 'the card reads like a reply' : 'the card presents a receipt, not a reply',
      )
      const geo = await card.first().evaluate((el) => {
        const box = el.getBoundingClientRect()
        return {
          right: Math.round(box.right),
          viewport: window.innerWidth,
          docScrollWidth: document.documentElement.scrollWidth,
          docClientWidth: document.documentElement.clientWidth,
        }
      })
      record(
        'layout/card-within-viewport',
        geo.right <= geo.viewport + 1,
        `card right edge ${geo.right} vs viewport ${geo.viewport}`,
      )
      record(
        'layout/no-horizontal-scroll',
        geo.docScrollWidth <= geo.docClientWidth + 1,
        `document scrollWidth ${geo.docScrollWidth} vs clientWidth ${geo.docClientWidth}`,
      )
      await card.first().scrollIntoViewIfNeeded()
      await chat.screenshot({ path: `${SHOTS}/02-review-receipt.png` })
    }
    await chat.screenshot({ path: `${SHOTS}/03-phone-375.png`, fullPage: true })
    await phone.close()
  }
} finally {
  await browser.close()
}

console.log(`OS_2119_WALKTHROUGH_JSON=${JSON.stringify(findings)}`)
const failed = findings.filter((f) => f.ok === false)
const ran = findings.filter((f) => f.ok !== 'skipped')
console.error(`steps run ${ran.length}, passed ${ran.filter((f) => f.ok).length}, skipped ${findings.length - ran.length}, failed ${failed.length}`)
process.exit(failed.length === 0 ? 0 : 1)