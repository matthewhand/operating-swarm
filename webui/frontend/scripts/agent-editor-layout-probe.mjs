/** Check the real agent editor against the deployed built stylesheet.
 * Requires OS_UI_BASE_URL and OS_UI_AGENT_ID for an existing seat.
 * Uses read-only navigation and an unsaved avatar prompt; sends no model turn.
 */
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

assert(process.env.OS_UI_BASE_URL, 'Set OS_UI_BASE_URL to the built application')
assert(process.env.OS_UI_AGENT_ID, 'Set OS_UI_AGENT_ID to an existing seat')
const url = new URL(process.env.OS_UI_BASE_URL)
url.searchParams.set('blueprint', process.env.OS_UI_AGENT_ID)
const artifactDir = process.env.OS_UI_PROOF_DIR
if (artifactDir) await mkdir(artifactDir, { recursive: true })
const browser = await chromium.launch({ headless: true, executablePath: resolveChromium(), args: CHROMIUM_ARGS })
const sizes = [
  { width: 320, height: 740 }, { width: 390, height: 844 },
  { width: 768, height: 1024 }, { width: 1440, height: 1000 },
]
let cases = 0
try {
  for (const side of ['left', 'right']) {
    for (const viewport of sizes) {
      const page = await browser.newPage({ viewport, reducedMotion: 'reduce' })
      page.setDefaultTimeout(10000)
      await page.addInitScript(side => localStorage.setItem('swarm_rail_side', side), side)
      await page.goto(url.href)
      await page.getByTestId('os-navbar-edit-seat-btn').click()
      const choose = async (section) => {
        await page.waitForFunction(() =>
          (document.documentElement.dataset.viewport === 'mobile') ===
          !!document.querySelector('select[aria-controls^="agent-editor-panel-"]'))
        const chooser = page.getByRole('combobox', { name: 'Agent settings section', exact: true })
        if (await chooser.count()) await chooser.selectOption(section)
        else await page.locator(`#agent-editor-tab-${section}`).click()
      }
      // On tablet and desktop the shell has already stamped data-viewport and
      // the phone select is absent, so the equality above is true before Edit
      // Agent mounts. Counting tabs in that window misses Subagents.
      await page.locator('#os-agent-editor').waitFor({ state: 'visible' })
      await page.waitForFunction(() =>
        (document.documentElement.dataset.viewport === 'mobile') ===
        !!document.querySelector('select[aria-controls^="agent-editor-panel-"]'))
      const sections = ['basics', 'routines', 'connectors', 'model', 'role', 'media', 'memory', 'advanced']
      const subagentsTab = page.locator('#agent-editor-tab-subagents')
      const subagentsOption = page.getByRole('combobox', { name: 'Agent settings section', exact: true }).locator('option[value="subagents"]')
      if (await subagentsTab.count() || await subagentsOption.count()) {
        sections.splice(1, 0, 'subagents')
      }
      let width
      for (const section of sections) {
        await choose(section)
        const measured = await page.locator('.os-agent-editor-modal').evaluate(box => {
          const rect = box.getBoundingClientRect()
          const panels = box.querySelector('.os-agent-editor-panels')
          const close = box.querySelector('button')
          const cr = close.getBoundingClientRect()
          const controls = [...box.querySelectorAll('input, select, textarea, button')].filter(el =>
            el.getClientRects().length && !el.closest('dialog:not([open])'))
          return {
            left: rect.left, right: rect.right, width: rect.width,
            contentWidth: panels.clientWidth, contentScrollWidth: panels.scrollWidth,
            closeHit: close.contains(document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2)),
            outsideControls: controls.filter(el => {
              const r = el.getBoundingClientRect()
              return r.left < rect.left - 1 || r.right > rect.right + 1
            }).map(el => el.getAttribute('aria-label') || el.name || el.textContent?.slice(0, 60)),
          }
        })
        const context = `${side} ${viewport.width} ${section}: ${JSON.stringify(measured)}`
        assert(measured.left >= -1 && measured.right <= viewport.width + 1, context)
        assert(measured.closeHit, context)
        assert(measured.contentScrollWidth <= measured.contentWidth + 1, context)
        assert.deepEqual(measured.outsideControls, [], context)
        width = measured.width
        if (artifactDir && viewport.width === 390 && side === 'left') {
          await page.locator('.os-agent-editor-modal').screenshot({ path: join(artifactDir, `editor-${section}.png`) })
        }
      }
      await choose('media')
      await page.getByLabel('Avatar prompt', { exact: true }).fill('An unfinished idea preserved across resizing')
      await choose('role')
      await page.setViewportSize({ width: viewport.width < 640 ? 1440 : 390, height: 844 })
      await choose('media')
      assert.equal(await page.getByLabel('Avatar prompt', { exact: true }).inputValue(), 'An unfinished idea preserved across resizing')
      await page.setViewportSize(viewport)
      await choose('basics')
      if (viewport.width >= 640) {
        const tabs = page.locator('[data-testid="agent-editor-tabs"] [role="tab"]')
        await page.getByRole('tab', { name: 'Basics', exact: true }).focus()
        await page.keyboard.press('ArrowDown')
        const secondTab = tabs.nth(1)
        assert.equal(await secondTab.getAttribute('aria-selected'), 'true')
        assert.equal(await secondTab.evaluate(el => el === document.activeElement), true)
        await page.keyboard.press('End')
        assert.equal(await page.getByRole('tab', { name: 'Advanced', exact: true }).getAttribute('aria-selected'), 'true')
      }
      await page.keyboard.press('Escape')
      await page.locator('#os-agent-editor').waitFor({ state: 'hidden' })
      await page.getByTestId('os-navbar-edit-seat-btn').click()
      cases += 1
      console.log(`${side} ${viewport.width}: ${sections.length} panels contained, close reachable, draft retained, Escape/reopen; editor=${width}px`)
      await page.close()
    }
  }
  console.log(`agent-editor-layout-probe: PASS — ${cases} built-browser cases`)
} finally {
  await browser.close()
}
