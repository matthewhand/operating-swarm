/** Measure Groups search against a configured, built application and its real catalog.
 * OS_UI_BASE_URL is required; OS_UI_PROOF_DIR optionally captures the phone view.
 * Never saves a roster or sends a model turn.
 */
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'
import { parseColour, luminance } from './measuredColour.mjs'

assert(process.env.OS_UI_BASE_URL, 'Set OS_UI_BASE_URL to the built application')
const base = new URL(process.env.OS_UI_BASE_URL)
const output = process.env.OS_UI_PROOF_DIR
if (output) await mkdir(output, { recursive: true })
const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS, headless: true })
let cases = 0
try {
  for (const width of [320, 390, 768, 1440]) {
    for (const theme of ['light', 'dark']) {
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' })
      page.setDefaultTimeout(10000)
      await page.goto(base.href)
      await page.getByRole('button', { name: 'Groups', exact: true }).click()
      await page.getByRole('heading', { name: 'Groups', exact: true }).waitFor()
      // Open through the real desktop entry, then resize the same mounted form.
      // This proves content geometry, not navigation through the phone drawer.
      await page.setViewportSize({ width, height: width < 640 ? 844 : 1000 })
      // Theme only changes this disposable browser page, not stored preferences.
      await page.evaluate(theme => {
        for (const node of document.querySelectorAll('[data-theme]')) node.setAttribute('data-theme', theme)
        document.documentElement.setAttribute('data-theme', theme)
        document.documentElement.style.colorScheme = theme
      }, theme)
      const search = page.getByRole('searchbox', { name: 'Search available agents', exact: true })
      await search.waitFor()
      const list = page.getByRole('list', { name: 'Available agents list', exact: true })
      await page.waitForFunction(
        () => document.querySelectorAll('[aria-label="Available agents list"] li .font-medium').length >= 2,
        undefined,
        { timeout: 30000 },
      )
      const initialNames = await list.locator('li .font-medium').allTextContents()
      assert(initialNames.length >= 2, 'Use a real catalog with at least two agents in its default kind')
      const selectedName = initialNames.at(-1).trim()
      await search.fill(selectedName.toUpperCase())
      await page.waitForFunction(() => {
        const value = document.querySelector('input[type="search"][placeholder="Name or ID"]')?.value.trim().toLowerCase()
        const names = [...document.querySelectorAll('[aria-label="Available agents list"] li .font-medium')]
        return names.length > 0 && names.every(el => el.textContent.toLowerCase().includes(value))
      })
      const names = await list.locator('li .font-medium').allTextContents()
      assert(names.some(name => name.trim() === selectedName))
      assert(names.every(name => name.toLowerCase().includes(selectedName.toLowerCase())))
      const fill = await search.evaluate(el => getComputedStyle(el.closest('.modal-box')).backgroundColor)
      const colour = parseColour(fill)
      assert(colour && colour.alpha > 0.99 && (theme === 'dark' ? luminance(colour.rgb) < 0.2 : luminance(colour.rgb) > 0.5), `Wrong rendered ${theme} scheme: ${fill}`)
      const input = await search.boundingBox()
      assert(input && input.x >= 0 && input.x + input.width <= width + 1, `Search outside ${width}px viewport`)
      await search.fill('a-search-that-matches-no-existing-seat')
      await list.getByText(/No .* agents match your search/).waitFor()
      assert.equal(await list.getByRole('button', { name: 'Add', exact: true }).count(), 0)
      await page.getByRole('button', { name: 'Clear agent search', exact: true }).click()
      assert.equal(await search.inputValue(), '')
      assert.equal(await search.evaluate(el => el === document.activeElement), true)
      assert.deepEqual(await list.locator('li .font-medium').allTextContents(), initialNames)
      assert.equal(await page.getByRole('combobox', { name: 'Select group', exact: true }).count(), 1)
      assert.equal(await page.getByRole('combobox', { name: 'Saved groups', exact: true }).count(), 0)
      const box = await page.getByTestId('team-composer-body').evaluate(el => {
        const modal = el.closest('.modal-box'), rect = modal.getBoundingClientRect()
        return { left: rect.left, right: rect.right, scrollWidth: el.scrollWidth, width: el.clientWidth }
      })
      assert(box.left >= -1 && box.right <= width + 1, JSON.stringify(box))
      assert(box.scrollWidth <= box.width + 1, JSON.stringify(box))
      if (output && width === 390) await page.screenshot({ path: join(output, `groups-${theme}.png`) })
      await page.keyboard.press('Escape')
      await page.getByRole('heading', { name: 'Groups', exact: true }).waitFor({ state: 'hidden' })
      cases++
      console.log(`${theme} ${width}: one chooser; real catalog name filtering, empty state, clear, viewport containment, Escape`)
      await page.close()
    }
  }
  console.log(`group-chooser-search-probe: PASS — ${cases} built-browser cases`)
} finally {
  await browser.close()
}
