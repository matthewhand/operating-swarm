#!/usr/bin/env node
/** Offline acceptance of the real built Speech pane. Run npm run build first. */
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { preview } from 'vite'
import { chromium } from 'playwright'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const frontend = join(dirname(fileURLToPath(import.meta.url)), '..')
const empty = { object: 'list', data: [], results: [], profiles: [], warnings: [] }
const endpoint = { source: 'system', configured: false, base_url: '', model: '', api_key_env: '', status: 'system', detail: 'Using the browser/OS implementation.' }
const cases = [
  { width: 320, height: 568, theme: 'light', state: 'off', label: 'Not configured', scale: 1 },
  { width: 320, height: 568, theme: 'dark', state: 'invalid', label: 'Invalid configuration', scale: 1.5 },
  { width: 1440, height: 900, theme: 'light', state: 'unknown', label: 'Configured, not checked', scale: 1 },
  { width: 1440, height: 900, theme: 'dark', state: undefined, label: 'Service inventory unavailable', scale: 1.5 },
]
let server, browser
try {
  server = await preview({ configFile: false, root: frontend, preview: { host: '127.0.0.1', port: 0, strictPort: true, proxy: {} } })
  const origin = server.resolvedUrls.local[0].replace(/\/$/, '')
  browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  for (const test of cases) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: test.theme, reducedMotion: 'reduce', serviceWorkers: 'block' })
    const page = await context.newPage()
    page.setDefaultTimeout(15000)
    page.on('pageerror', (error) => console.error(`Browser error: ${error.message}`))
    let saves = 0
    let speech = { object: 'speech', stt: { ...endpoint }, tts: { ...endpoint }, ...(test.state ? { services: { realtime: { provider: 'pipecat', configured: test.state !== 'off', status: test.state } } } : {}) }
    await context.routeWebSocket('**/*', (socket) => socket.close())
    await context.route('**/*', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.origin !== origin) return route.abort()
      if (/^\/(v1|api|chat\/thread|health|team_rosters)/.test(url.pathname)) {
        let data = empty
        if (url.pathname.includes('/speech/')) {
          assert.equal(url.pathname, '/v1/speech/', 'must not invoke a speech or realtime session endpoint')
          if (request.method() === 'PATCH') {
            const patch = request.postDataJSON()
            assert.deepEqual(Object.keys(patch).sort(), ['stt', 'tts'])
            speech = { ...speech, ...patch }
            saves++
          }
          data = speech
        } else if (/user-prefs|preferences/.test(url.pathname)) data = { object: 'user_preferences', principal: 'session:probe', values: { settings_surface: 'operator' } }
        else if (url.pathname.includes('remotes')) data = { ...empty, configured: [], kinds: [] }
        else if (url.pathname.includes('thread')) data = { messages: [], summaries: [], conversation_id: 'speech-measurement' }
        else if (url.pathname.includes('config')) data = { ...empty, config: {}, sections: {}, provenance: {} }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) })
      }
      return route.continue()
    })
    // Let the initial preferences and identity requests settle before navigation.
    await page.goto(`${origin}/chat?blueprint=support`)
    await page.waitForLoadState('networkidle')
    await page.getByRole('button', { name: 'Open settings', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
    try {
      await dialog.waitFor({ state: 'visible' })
    } catch (error) {
      console.error(`Settings did not open: ${(await page.locator('body').innerText()).slice(0, 1500)}`)
      throw error
    }
    await page.waitForLoadState('networkidle')
    await dialog.getByRole('button', { name: 'Speech', exact: true }).click()
    await page.getByTestId('speech-realtime-status').waitFor()
    await page.setViewportSize({ width: test.width, height: test.height })
    await page.evaluate(({ theme, scale }) => { document.documentElement.dataset.theme = theme; document.documentElement.style.fontSize = `${16 * scale}px` }, test)
    assert.match(await page.getByTestId('speech-realtime-status').textContent(), new RegExp(test.label))
    const usableHeight = await page.evaluate(() => {
      const shell = document.querySelector('.os-settings-shell').getBoundingClientRect()
      const pane = document.querySelector('.os-settings-pane').getBoundingClientRect()
      return { shell: shell.height, pane: pane.height }
    })
    assert(usableHeight.pane >= usableHeight.shell * 0.45, `navigation consumes the form area: ${JSON.stringify(usableHeight)}`)
    for (const name of ['Speech-to-text', 'Read-aloud', 'Realtime conversation (Pipecat)']) {
      const region = page.getByRole('region', { name, exact: true })
      await region.scrollIntoViewIfNeeded()
      assert(await region.isVisible(), `${name} must be visible`)
      const geometry = await region.evaluate((node) => {
        const box = node.getBoundingClientRect()
        const dialog = node.closest('[role="dialog"]')?.getBoundingClientRect()
        return { overflow: node.scrollWidth - node.clientWidth, width: box.width, left: box.left, right: box.right, viewport: innerWidth, dialogLeft: dialog?.left ?? 0, dialogRight: dialog?.right ?? innerWidth }
      })
      assert(geometry.left >= Math.max(0, geometry.dialogLeft) - 1 && geometry.right <= Math.min(geometry.viewport, geometry.dialogRight) + 1, `${name} is horizontally clipped: ${JSON.stringify(geometry)}`)
      assert(geometry.width > 0 && geometry.overflow <= 1, `${name} overflows at ${JSON.stringify(test)}: ${JSON.stringify(geometry)}`)
    }
    await page.getByLabel('STT source', { exact: true }).selectOption('custom')
    await page.getByLabel('STT base URL', { exact: true }).fill('https://example.invalid')
    assert.equal(await page.getByLabel('TTS source', { exact: true }).inputValue(), 'system')
    const overflow = await page.evaluate(() => [document.documentElement, document.querySelector('.os-settings-sheet'), document.querySelector('.os-settings-pane'), document.querySelector('[data-testid="settings-speech-pane"]')].map((node) => node ? node.scrollWidth - node.clientWidth : Infinity))
    assert(overflow.every((width) => width <= 1), `custom fields cause horizontal overflow: ${JSON.stringify(overflow)}`)
    const save = page.getByRole('button', { name: 'Save speech', exact: true })
    // The sheet has nested scrollers and sticky navigation. Center through every
    // scrollable ancestor, as the shared settings geometry harness does.
    await save.evaluate((element) => {
      const ancestors = []
      for (let node = element.parentElement; node && node !== document.body; node = node.parentElement) {
        if (/(auto|scroll|overlay)/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight) ancestors.push(node)
      }
      for (const node of ancestors.reverse()) {
        const previous = node.style.scrollBehavior
        node.style.scrollBehavior = 'auto'
        node.scrollTop += element.getBoundingClientRect().top - node.getBoundingClientRect().top - node.clientHeight / 2 + element.getBoundingClientRect().height / 2
        node.style.scrollBehavior = previous
      }
    })
    await save.click()
    await page.getByText('Speech saved', { exact: true }).waitFor()
    assert.equal(saves, 1)
    assert.equal(speech.stt.source, 'custom')
    assert.equal(speech.tts.source, 'system')
    if (process.env.SPEECH_PROOF_DIR) {
      await page.getByRole('region', { name: 'Realtime conversation (Pipecat)', exact: true }).screenshot({ path: join(process.env.SPEECH_PROOF_DIR, `speech-${test.width}-${test.theme}.png`) })
    }
    const chooser = dialog.getByRole('button', { name: 'Choose settings section', exact: true })
    if (await chooser.isVisible()) {
      await chooser.click()
      assert.equal(await chooser.getAttribute('aria-expanded'), 'true')
      assert.equal(await page.getByTestId('speech-realtime-status').isVisible(), false)
      const surface = page.getByTestId('settings-surface-toggle')
      await surface.focus()
      const reachable = await surface.evaluate((element) => {
        const box = element.getBoundingClientRect()
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
        return hit === element || element.contains(hit)
      })
      assert(reachable, 'expanded chooser surface filter must remain reachable')
      await page.keyboard.press('Escape')
      assert.equal(await chooser.getAttribute('aria-expanded'), 'false')
      await page.getByTestId('speech-realtime-status').waitFor()
    }
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    assert(!new URL(page.url()).searchParams.has('settings-section'))
    console.log(`PASS ${test.width}x${test.height} ${test.theme} text=${test.scale} ${test.label}; STT/TTS-only save; close removes settings route`)
    await context.close()
  }
  console.log(`measure-speech-services: PASS (${cases.length} offline built-browser cases)`)
} finally {
  if (browser) await browser.close()
  if (server) await new Promise((resolve) => server.httpServer.close(resolve))
}
