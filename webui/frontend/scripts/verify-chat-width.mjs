/** Measure the built application with fake transport, real chat and settings. */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { resolve, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const frontend = resolve(fileURLToPath(new URL('..', import.meta.url)))
const dist = resolve(process.env.OS_CHAT_WIDTH_DIST || resolve(frontend, 'dist'))
assert(existsSync(resolve(dist, 'index.html')), 'build the application before measuring it')
const evidence = process.env.OS_CHAT_WIDTH_EVIDENCE
if (evidence) mkdirSync(evidence, { recursive: true })
const server = createServer((request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname
  const publicFile = resolve(dist, `.${path}`)
  const target = path !== '/' && existsSync(publicFile) ? publicFile : resolve(dist, 'index.html')
  if (!target.startsWith(`${dist}/`) || !existsSync(target)) { response.writeHead(404); response.end(); return }
  const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' }
  response.setHeader('Content-Type', mime[extname(target)] || 'application/octet-stream')
  response.end(readFileSync(target))
})
await new Promise(resolveReady => server.listen({ host: '127.0.0.1', port: 0 }, resolveReady))
const origin = `http://127.0.0.1:${server.address().port}`
const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
const rows = []
let falsifiers = 0
let extended = 0

async function boxes(page) {
  return page.evaluate(() => {
    const transcript = document.querySelector('.os-chat-transcript')
    const messages = transcript.querySelector('.os-chat-messages')
    const dock = transcript.querySelector('.os-chat-bottom-dock')
    const composer = transcript.querySelector('.os-composer-row')
    const rect = element => {
      const r = element.getBoundingClientRect()
      return { left: r.left, right: r.right, width: r.width }
    }
    const style = getComputedStyle(transcript)
    return {
      pane: rect(transcript), messages: rect(messages), dock: rect(dock), composer: rect(composer),
      padding: [parseFloat(style.paddingLeft), parseFloat(style.paddingRight)],
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    }
  })
}

function check(value, { width, rootPx, uncapped, percent }) {
  const gutter = 0.75 * rootPx
  const expected = Math.min(value.pane.width - 2 * gutter,
    Math.max(24 * rootPx, value.pane.width * percent / 100),
    uncapped ? value.pane.width : 56 * rootPx)
  assert(Math.abs(value.messages.width - expected) < 2,
    `column ${value.messages.width} must match ${expected} at viewport ${width}`)
  assert(Math.abs(value.messages.width - value.composer.width) < 1, `composer and messages share one column: ${JSON.stringify(value)}`)
  assert(value.dock.left <= value.messages.left && value.dock.right >= value.messages.right, 'opaque shroud covers the message column')
  assert(Math.abs(value.padding[0] - value.padding[1]) < 1, 'gutters are symmetric')
  assert(value.messages.left >= value.pane.left && value.messages.right <= value.pane.right + 1, 'column is inside chat pane')
  assert(!value.overflow, 'chat must not grow the document horizontally')
}

async function openSettings(page) {
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('swarm:open-settings', { detail: { section: 'aesthetics' } })))
  await page.getByRole('checkbox', { name: 'Remove reading-width cap' }).waitFor()
}
async function closeSettings(page) {
  await page.keyboard.press('Escape')
  await page.getByRole('checkbox', { name: 'Remove reading-width cap' }).waitFor({ state: 'hidden' })
}

try {
  for (const theme of ['light', 'dark']) for (const rootPx of [16, 24]) for (const width of [320, 390, 768, 1280, 1920]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' })
    let prefs = { object: 'user_preferences', principal: 'fixture:review', guest: true, empty: false, theme,
      favourites: [{ id: 'support', name: 'OS Bot' }], hidden_agents: [],
      values: { chat_width: { uncapped: false, percent: 100 } } }
    await context.addInitScript(theme => {
      document.cookie = 'csrftoken=fixture'
      class Socket {
        static OPEN = 1; static CONNECTING = 0; readyState = 0
        constructor() { setTimeout(() => { this.readyState = 1; this.onopen?.(new Event('open')) }, 50) }
        send() {}
        close() { this.readyState = 3 }
        addEventListener() {}
        removeEventListener() {}
      }
      window.WebSocket = Socket
      localStorage.setItem('swarm_rail_width', '220')
      localStorage.setItem('swarm_theme', theme)
    }, theme)
    await context.route('**/*', async route => {
      const request = route.request()
      if (!['fetch', 'xhr'].includes(request.resourceType())) { await route.continue(); return }
      const path = new URL(request.url()).pathname
      let body = { object: 'list', data: [], results: [], profiles: [], available: [], remotes: [] }
      if (path.includes('/preferences')) {
        if (request.method() === 'PATCH') {
          const patch = request.postDataJSON()
          prefs = { ...prefs, ...patch, values: { ...prefs.values, ...patch.values } }
        }
        body = prefs
      } else if (path.includes('/chat/thread')) {
        body = { agent_id: 'support', conversation_id: 'width-fixture', kind: 'api', editable: true, summaries: [],
          messages: Array.from({ length: 30 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user',
            content: `Width review message ${index + 1}. ${'A conversation column grows with its available pane. '.repeat(5)}` })) }
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    })
    const page = await context.newPage()
    await page.goto(`${origin}/chat?blueprint=support`)
    await page.locator('.os-chat-messages').waitFor()
    await page.getByRole('textbox', { name: 'Chat message' }).fill('Keep this draft and selection')
    await page.evaluate(({ theme, rootPx }) => {
      document.documentElement.setAttribute('data-theme', theme)
      document.documentElement.style.fontSize = `${rootPx}px`
      const input = document.querySelector('textarea[aria-label="Chat message"]')
      input.setSelectionRange(5, 9)
      window.widthProofInput = input
      window.widthProofTranscript = document.querySelector('.os-chat-transcript')
      window.widthProofTranscript.scrollTop = 200
    }, { theme, rootPx })
    await page.waitForTimeout(100)
    check(await boxes(page), { width, rootPx, uncapped: false, percent: 100 })
    await openSettings(page)
    await page.getByRole('checkbox', { name: 'Remove reading-width cap' }).check()
    await page.getByText('Saved', { exact: true }).waitFor()
    if (evidence && width === 1280 && rootPx === 16 && theme === 'dark') {
      await page.screenshot({ path: resolve(evidence, 'chat-width-settings.png') })
    }
    await closeSettings(page)
    const full = await boxes(page)
    check(full, { width, rootPx, uncapped: true, percent: 100 })
    await openSettings(page)
    const percentage = page.getByRole('spinbutton', { name: 'Chat pane width percentage' })
    await percentage.fill('70')
    await percentage.press('Enter')
    await page.getByText('Saved', { exact: true }).waitFor()
    await closeSettings(page)
    const adjusted = await boxes(page)
    check(adjusted, { width, rootPx, uncapped: true, percent: 70 })
    assert.deepEqual(prefs.values.chat_width, { uncapped: true, percent: 70 }, 'settings writes the shared API record')
    await page.evaluate(() => {
      const input = document.querySelector('textarea[aria-label="Chat message"]')
      if (input !== window.widthProofInput || document.querySelector('.os-chat-transcript') !== window.widthProofTranscript)
        throw new Error('width changes remounted the live conversation')
      if (input.value !== 'Keep this draft and selection' || input.selectionStart !== 5 || input.selectionEnd !== 9)
        throw new Error('width change lost the draft or selection')
    })
    rows.push({ theme, rootPx, width, full: full.messages.width, adjusted: adjusted.messages.width, pane: full.pane.width })
    if (width === 1920 && rootPx === 16) {
      const resize = page.getByRole('separator', { name: 'Resize agent sidebar' })
      await resize.focus()
      await resize.press('End')
      await page.waitForTimeout(100)
      const resized = await boxes(page)
      check(resized, { width, rootPx, uncapped: true, percent: 70 })
      assert(resized.pane.width < adjusted.pane.width - 100, 'real rail resize changes available pane')
      await openSettings(page)
      await page.getByRole('combobox', { name: 'Bubble theme', exact: true }).selectOption('simple')
      await closeSettings(page)
      await page.locator('.os-chat-transcript[data-bubble-theme="simple"]').waitFor()
      const simpleWidth = await page.locator('.chat-bubble').first().evaluate(el => el.getBoundingClientRect().width)
      assert(simpleWidth > 36 * rootPx, 'simple bubbles can grow past their former fixed cap')
      await openSettings(page)
      await page.getByRole('combobox', { name: 'Bubble theme', exact: true }).selectOption('irc')
      await closeSettings(page)
      await page.locator('.os-chat-transcript[data-bubble-theme="irc"]').waitFor()
      check(await boxes(page), { width, rootPx, uncapped: true, percent: 70 })
      const gutter = await page.locator('.os-irc-gutter-rail').evaluate(el => {
        const transcript = el.closest('.os-chat-transcript')
        return { actual: el.getBoundingClientRect().left,
          expected: transcript.querySelector('.os-chat-messages').getBoundingClientRect().left
            + parseFloat(getComputedStyle(transcript).getPropertyValue('--irc-gutter-px')) }
      })
      assert(Math.abs(gutter.actual - gutter.expected) < 1, 'IRC divider tracks the reading column')
      const otherClient = await context.newPage()
      await otherClient.goto(`${origin}/chat?blueprint=support`)
      await otherClient.locator('.os-chat-messages').waitFor()
      await otherClient.waitForFunction(() => document.documentElement.style.getPropertyValue('--os-chat-width-percent') === '70%')
      check(await boxes(otherClient), { width, rootPx, uncapped: true, percent: 70 })
      await otherClient.close()
      await openSettings(page)
      await page.getByRole('button', { name: 'Reset chat width' }).click()
      await page.getByText('Saved', { exact: true }).waitFor()
      await closeSettings(page)
      check(await boxes(page), { width, rootPx, uncapped: false, percent: 100 })
      assert.deepEqual(prefs.values.chat_width, { uncapped: false, percent: 100 })
      await openSettings(page)
      await page.getByRole('checkbox', { name: 'Remove reading-width cap' }).check()
      const number = page.getByRole('spinbutton', { name: 'Chat pane width percentage' })
      await number.fill('70')
      await number.press('Enter')
      await page.getByText('Saved', { exact: true }).waitFor()
      await closeSettings(page)
      extended += 5
      // Break each property in the rendered application, without changing source.
      await page.evaluate(() => document.documentElement.style.setProperty('--os-chat-width-percent', '100%'))
      const ignoredPercentage = await boxes(page)
      assert.throws(() => check(ignoredPercentage, { width, rootPx, uncapped: true, percent: 70 }))
      check(ignoredPercentage, { width, rootPx, uncapped: true, percent: 100 })
      assert.throws(() => check(full, { width, rootPx, uncapped: false, percent: 100 }))
      await page.evaluate(() => document.documentElement.style.setProperty('--os-chat-reading-cap', '56rem'))
      const capped = await boxes(page)
      assert.throws(() => check(capped, { width, rootPx, uncapped: true, percent: 100 }))
      falsifiers += 2
    }
    await context.close()
  }
  console.log(`chat-width: PASS ${rows.length} viewport/theme/text cases; ${extended} rail/theme/reload/reset checks; ${falsifiers} cap/percentage falsifiers rejected`)
  console.log(JSON.stringify(rows))
  if (evidence) writeFileSync(resolve(evidence, 'geometry.json'), JSON.stringify(rows, null, 2))
} finally {
  await browser.close()
  await new Promise(resolveClosed => server.close(resolveClosed))
}
