/** Measure the compact control on a configured, built application. No job submits or cancels. */
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'
import { parseColour, luminance } from './measuredColour.mjs'

assert(process.env.OS_UI_BASE_URL, 'Set OS_UI_BASE_URL to the built application')
assert(process.env.OS_UI_AGENT_ID, 'Set OS_UI_AGENT_ID to an existing review agent')
const base = new URL(process.env.OS_UI_BASE_URL)
base.pathname = '/'
base.searchParams.set('blueprint', process.env.OS_UI_AGENT_ID)
const output = process.env.OS_UI_PROOF_DIR
if (output) await mkdir(output, { recursive: true })
const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS, headless: true })
const rows = []
try {
  for (const width of [320, 390, 768, 1440]) {
    for (const theme of ['light', 'dark']) {
      const context = await browser.newContext({
        viewport: { width, height: width < 640 ? 844 : 1000 },
        reducedMotion: 'reduce',
        recordVideo: output && width === 390 && theme === 'dark' ? { dir: output, size: { width, height: 844 } } : undefined,
      })
      const page = await context.newPage()
      page.setDefaultTimeout(15000)
      const writes = []
      await page.route('**/v1/chat/jobs/**', async route => {
        if (route.request().method() !== 'GET') {
          writes.push(route.request().method())
          await route.abort()
          return
        }
        await route.continue()
      })
      await page.goto(base.href)
      const trigger = page.getByTestId('background-work-toggle')
      await trigger.waitFor({ state: 'visible' })
      // Only this disposable page changes scheme; check actual paint below.
      await page.evaluate(theme => {
        for (const node of document.querySelectorAll('[data-theme]')) node.setAttribute('data-theme', theme)
        document.documentElement.setAttribute('data-theme', theme)
        document.documentElement.style.colorScheme = theme
      }, theme)
      const box = await trigger.boundingBox()
      assert(box && box.width >= 24 && box.width <= 40 && box.x >= 0 && box.x + box.width <= width + 1, `Invalid compact control box: ${JSON.stringify(box)}`)
      assert.equal(await trigger.textContent(), '')
      assert.equal(await trigger.evaluate(el => Boolean(el.closest('form.os-composer-wrap'))), true)
      assert.equal(await page.getByText('Run this message in the background', { exact: true }).count(), 0)
      assert.equal(await page.getByRole('dialog', { name: 'Background work', exact: true }).count(), 0)
      assert.equal(await trigger.evaluate(el => {
        const rect = el.getBoundingClientRect()
        return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
      }), true)
      await trigger.focus()
      await page.keyboard.press('Enter')
      const dialog = page.getByRole('dialog', { name: 'Background work', exact: true })
      await dialog.waitFor({ state: 'visible' })
      const panel = dialog.locator('.modal-box')
      const panelBox = await panel.boundingBox()
      assert(panelBox && panelBox.x >= -1 && panelBox.x + panelBox.width <= width + 1, JSON.stringify(panelBox))
      assert(Math.abs(panelBox.x + panelBox.width / 2 - width / 2) <= 2, 'Panel is not centred')
      const fill = await panel.evaluate(el => getComputedStyle(el).backgroundColor)
      const colour = parseColour(fill)
      assert(colour && colour.alpha > 0.99 && (theme === 'dark' ? luminance(colour.rgb) < 0.2 : luminance(colour.rgb) > 0.5), `Wrong rendered scheme ${theme}: ${fill}`)
      await dialog.getByRole('button', { name: 'Run in background', exact: true }).waitFor({ state: 'visible' })
      await dialog.getByRole('button', { name: 'Check status now', exact: true }).click()
      if (output && [390, 1440].includes(width)) await page.screenshot({ path: join(output, `background-panel-${theme}-${width}.png`) })
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      assert.equal(await trigger.evaluate(el => el === document.activeElement), true)
      if (output && [390, 1440].includes(width)) await page.screenshot({ path: join(output, `background-icon-${theme}-${width}.png`) })
      assert.deepEqual(writes, [], 'Proof must not submit or cancel model work')
      const row = { width, theme, icon: box, panel: panelBox, fill, keyboardOpen: true, escapeFocusReturn: true, jobWrites: writes.length }
      rows.push(row)
      console.log(JSON.stringify(row))
      await context.close()
    }
  }
  if (output) await writeFile(join(output, 'receipt.json'), JSON.stringify({ result: 'PASS', scope: 'Built application with disposable scheme overrides; no model job submitted or cancelled', cases: rows }, null, 2))
  console.log(`background-control-browser: PASS — ${rows.length} built-browser cases`)
} finally {
  await browser.close()
}
