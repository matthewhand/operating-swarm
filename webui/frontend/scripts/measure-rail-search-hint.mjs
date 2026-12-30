/**
 * Real Chromium hover/layout regression for the sidebar Search shortcut.
 * Uses built CSS and the production search-row shape. No app/backend traffic.
 *
 * The chip text is part of the geometry. ⌘K is about half the width of
 * Ctrl+K, and a harness that only paints ⌘K stays green while the label
 * this platform actually renders still covers Search.
 *
 * After `npm run build`: `node scripts/measure-rail-search-hint.mjs`
 * Not in `measure:ci` until a full run records the new denominator.
 */
import { chromium } from 'playwright'
import { readFileSync, readdirSync } from 'node:fs'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const css = readdirSync('dist/assets')
  .filter((file) => file.endsWith('.css'))
  .map((file) => readFileSync(`dist/assets/${file}`, 'utf8'))
  .join('\n')

const conceal =
  '<button type="button" class="btn btn-ghost btn-sm btn-square min-h-9 min-w-9 h-9 w-9 text-base-content os-rail-conceal" aria-label="Collapse sidebar"><svg class="h-4 w-4" viewBox="0 0 24 24" aria-hidden="true"></svg></button>'

const cases = [
  // The reported overlap width. Both chips stay hidden, and Search itself fits.
  { width: 230, font: 16, label: '⌘K', hint: 'meta', visible: false },
  { width: 230, font: 16, label: 'Ctrl+K', hint: 'ctrl', visible: false },
  // Default desktop rail. The short chip has clearance. The long chip does not.
  { width: 256, font: 16, label: '⌘K', hint: 'meta', visible: true },
  { width: 256, font: 16, label: 'Ctrl+K', hint: 'ctrl', visible: false },
  // Where a 17rem band starts revealing. Ctrl+K still covers Search here.
  { width: 274, font: 16, label: '⌘K', hint: 'meta', visible: true },
  { width: 274, font: 16, label: 'Ctrl+K', hint: 'ctrl', visible: false },
  // Wide enough for the long chip at a 16px root.
  { width: 320, font: 16, label: 'Ctrl+K', hint: 'ctrl', visible: true },
  // 1.5x text. The short chip fits only on a wide rail. The long chip still
  // overlaps at the 420px cap, so it stays hidden.
  { width: 302, font: 24, label: '⌘K', hint: 'meta', visible: false },
  { width: 420, font: 24, label: '⌘K', hint: 'meta', visible: true },
  { width: 420, font: 24, label: 'Ctrl+K', hint: 'ctrl', visible: false },
]

const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
const issues = []
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 500 } })
  await page.setContent('<div id="mount"></div>')
  await page.addStyleTag({ content: css })
  for (const test of cases) {
    await page.evaluate(({ width, font, label, hint, conceal }) => {
      document.documentElement.style.fontSize = `${font}px`
      document.querySelector('#mount').innerHTML = `
        <aside class="os-agent-sidebar" style="width:${width}px">
          <div class="os-rail-search-row flex items-center gap-1.5 px-3 pb-2 pt-3">
            <button class="os-rail-search min-w-0 flex-1 cursor-pointer" type="button" aria-label="Search">
              <svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="10" r="6" /></svg>
              <span class="os-rail-search__input os-rail-search__placeholder">Search</span>
              <kbd class="os-rail-search__kbd kbd kbd-xs" data-search-hint="${hint}">${label}</kbd>
            </button>
            <div class="os-add-bot-menu os-rail-add-menu">
              <button type="button" class="os-search-add-btn" aria-label="Add agent">+</button>
            </div>
            ${conceal}
          </div>
        </aside>`
    }, { ...test, conceal })
    await page.hover('.os-rail-search')
    // The chip fades in over 150ms. Measure the settled hover state.
    await page.waitForTimeout(220)
    const result = await page.evaluate(() => {
      const search = document.querySelector('.os-rail-search')
      const span = search.querySelector('.os-rail-search__placeholder')
      const hint = search.querySelector('.os-rail-search__kbd')
      const k = getComputedStyle(hint)
      const text = document.createRange()
      text.selectNodeContents(span)
      const glyphs = text.getBoundingClientRect()
      const badge = hint.getBoundingClientRect()
      const shown = k.display !== 'none' && Number(k.opacity) > 0.9
      return {
        hintVisible: shown,
        gap: Number((badge.left - glyphs.right).toFixed(1)),
        overlap: shown && glyphs.right > badge.left,
        labelTruncated: span.scrollWidth > span.clientWidth + 1,
      }
    })
    const where = `${test.width}px / ${test.font}px / ${test.label}`
    if (result.hintVisible !== test.visible) {
      issues.push(`${where}: expected hint visible=${test.visible}, got ${JSON.stringify(result)}`)
    }
    if (result.overlap || (result.hintVisible && result.gap < 2)) {
      issues.push(`${where}: Search glyphs meet the shortcut chip (${JSON.stringify(result)})`)
    }
    if (test.font === 16 && result.labelTruncated) {
      issues.push(`${where}: Search label truncated`)
    }
    console.log(`${where}: ${JSON.stringify(result)}`)
  }
} finally {
  await browser.close()
}
if (issues.length) {
  console.error(issues.join('\n'))
  process.exitCode = 1
} else {
  console.log('PASS: the short chip shows on the default rail, and neither chip covers Search when it is visible.')
}
