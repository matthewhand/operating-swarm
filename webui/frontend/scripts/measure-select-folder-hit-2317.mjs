#!/usr/bin/env node
/**
 * #2317 — built-browser hit test for the navbar Select folder control.
 *
 * jsdom has no layout, so this drives Chromium against the served app
 * (BASE, default the vite preview of the built bundle).
 *
 *   npm run build && npm run serve -- --host 127.0.0.1 --port 4173
 *   BASE=http://127.0.0.1:4173 node scripts/measure-select-folder-hit-2317.mjs
 *
 * A forced pointer-events:none on the button must go red in the same run.
 */
import { chromium } from 'playwright'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const BASE = process.env.BASE || 'http://127.0.0.1:4173'
const PATHS = [
  { name: 'desktop-unset', vw: 1440, vh: 1000, path: '/__proof__/pill-chrome?seat=cli&folder=unset&theme=dark' },
  { name: 'desktop-bound', vw: 1440, vh: 1000, path: '/__proof__/pill-chrome?seat=cli&folder=bound&theme=dark' },
  { name: 'tablet-unset', vw: 768, vh: 1024, path: '/__proof__/pill-chrome?seat=cli&folder=unset&theme=light' },
  { name: 'phone-unset', vw: 390, vh: 844, path: '/__proof__/pill-chrome?seat=cli&folder=unset&theme=dark' },
  { name: 'desktop-left-dock', vw: 1440, vh: 1000, path: '/__proof__/pill-chrome?seat=cli&folder=unset&theme=dark', inset: { left: '280px' } },
  { name: 'desktop-right-dock', vw: 1440, vh: 1000, path: '/__proof__/pill-chrome?seat=cli&folder=unset&theme=dark', inset: { right: '280px' } },
]

const failures = []
const fail = (msg) => failures.push(msg)

function hitOwnedBy(button, hit) {
  if (!hit || !button) return false
  return hit === button || button.contains(hit)
}

async function readHit(page, selector) {
  return page.evaluate((sel) => {
    const button = document.querySelector(sel)
    if (!button) return { missing: true }
    const r = button.getBoundingClientRect()
    const cx = r.x + r.width / 2
    const cy = r.y + r.height / 2
    const hit = document.elementFromPoint(cx, cy)
    const style = getComputedStyle(button)
    const pill = button.closest('.os-agent-pill')
    const pillBox = pill ? pill.getBoundingClientRect() : null
    const describe = (el) => {
      if (!el) return null
      return {
        tag: el.tagName,
        testid: el.getAttribute('data-testid'),
        className: String(el.className || '').slice(0, 120),
      }
    }
    return {
      missing: false,
      x: r.x,
      y: r.y,
      w: r.width,
      h: r.height,
      cx,
      cy,
      opacity: style.opacity,
      pointerEvents: style.pointerEvents,
      pill: pillBox && {
        x: pillBox.x,
        y: pillBox.y,
        right: pillBox.right,
        bottom: pillBox.bottom,
      },
      centerInsidePill: pillBox
        ? cx >= pillBox.left && cx <= pillBox.right && cy >= pillBox.top && cy <= pillBox.bottom
        : false,
      hit: describe(hit),
      owned: Boolean(hit && (hit === button || button.contains(hit))),
    }
  }, selector)
}

async function main() {
  const browser = await chromium.launch({
    executablePath: resolveChromium(),
    args: CHROMIUM_ARGS,
    headless: true,
  })
  const page = await browser.newPage()
  const opened = []
  try {
    for (const spec of PATHS) {
      await page.setViewportSize({ width: spec.vw, height: spec.vh })
      await page.goto(BASE + spec.path, { waitUntil: 'networkidle' })
      if (spec.inset) {
        await page.evaluate((inset) => {
          const layer = document.querySelector('.os-chat-header__layer')
          if (inset.left) layer.style.marginLeft = inset.left
          if (inset.right) layer.style.marginRight = inset.right
        }, spec.inset)
      }
      const unset = spec.path.includes('folder=unset')
      const selector = unset
        ? '[data-testid="os-navbar-workspace-subtitle-unset"]'
        : '[data-testid="os-navbar-workspace-subtitle"]'
      await page.waitForSelector(selector, { timeout: 15000 })
      await page.mouse.move(1, 1)
      await page.waitForTimeout(300)
      const rest = await readHit(page, selector)
      const neighbors = await page.evaluate(() => {
        const header = document.querySelector('.os-chat-header')
        const band = header.getBoundingClientRect()
        const nodes = [...header.querySelectorAll('button, a')]
        return nodes.map((el) => {
          const r = el.getBoundingClientRect()
          const cx = r.x + r.width / 2
          const cy = r.y + r.height / 2
          if (r.width < 8 || r.height < 8) return null
          if (cx < band.left || cx > band.right || cy < band.top || cy > band.bottom) return null
          const hit = document.elementFromPoint(cx, cy)
          const owned = Boolean(hit && (hit === el || el.contains(hit) || hit.closest('button, a') === el))
          return {
            label: el.getAttribute('aria-label') || el.getAttribute('data-testid') || el.textContent.trim().slice(0, 40),
            owned,
            hit: hit && hit.tagName,
          }
        }).filter(Boolean)
      })
      await page.hover('[data-testid="selected-agent-header"]')
      await page.waitForTimeout(300)
      const hovered = await readHit(page, selector)
      const row = { name: spec.name, rest, hovered, neighbors }
      opened.push(row)
      console.log(JSON.stringify(row))
      if (rest.missing || hovered.missing) {
        fail(`${spec.name}: control missing`)
        continue
      }
      if (unset) {
        if (Number(rest.opacity) !== 0 || rest.pointerEvents !== 'none' || rest.owned) {
          fail(`${spec.name}: idle hidden folder incorrectly paints or intercepts a hit`)
        }
      } else {
        if (!rest.centerInsidePill || Number(rest.opacity) < .9 || !rest.owned) {
          fail(`${spec.name}: bound folder label is not visibly clickable`)
        }
      }
      if (!hovered.centerInsidePill || Number(hovered.opacity) < .9 || !hovered.owned) {
        fail(`${spec.name}: revealed folder is outside pill or not visibly clickable: ${JSON.stringify(hovered)}`)
      }
      if (hovered.w < 8 || hovered.h < 8) fail(`${spec.name}: revealed box ${hovered.w}x${hovered.h}`)
      for (const neighbor of neighbors) {
        if (!neighbor.owned) fail(`${spec.name}: neighbor ${neighbor.label} hit ${neighbor.hit}`)
      }
    }

    // Keyboard: focus the unset control and activate it. The proof's
    // openAgentEditor is a no-op; the click handler still runs if we stub it
    // by listening for the button's click.
    await page.setViewportSize({ width: 1440, height: 1000 })
    await page.goto(BASE + PATHS[0].path, { waitUntil: 'networkidle' })
    await page.waitForSelector('[data-testid="os-navbar-workspace-subtitle-unset"]')
    await page.evaluate(() => {
      const button = document.querySelector('[data-testid="os-navbar-workspace-subtitle-unset"]')
      let n = 0
      button.addEventListener('click', () => { n += 1 })
      window.__folderClicks = () => n
    })
    await page.hover('[data-testid="selected-agent-header"]')
    await page.waitForTimeout(300)
    const restPoint = await page.evaluate(() => {
      const r = document.querySelector('[data-testid="os-navbar-workspace-subtitle-unset"]').getBoundingClientRect()
      return [r.x + r.width / 2, r.y + r.height / 2]
    })
    await page.mouse.click(restPoint[0], restPoint[1])
    const afterMouse = await page.evaluate(() => window.__folderClicks())
    await page.locator('[data-testid="os-navbar-workspace-subtitle-unset"]').focus()
    const before = await page.evaluate(() => {
      const button = document.querySelector('[data-testid="os-navbar-workspace-subtitle-unset"]')
      return document.activeElement === button
    })
    await page.keyboard.press('Enter')
    const afterKey = await page.evaluate(() => window.__folderClicks())
    await page.keyboard.press('Escape')
    const focusAfterEscape = await page.evaluate(() => document.activeElement && document.activeElement.tagName)
    console.log(JSON.stringify({ afterMouse, keyboardFocused: before, afterKey, focusAfterEscape }))
    if (afterMouse < 1) fail(`pointer: center click did not click (${afterMouse})`)
    if (!before) fail('keyboard: button did not take focus')
    if (afterKey < 2) fail(`keyboard: Enter did not click (${afterKey})`)

    // Red control: force the broken gate and require the hit to leave the button.
    await page.addStyleTag({
      content: `[data-testid="os-navbar-workspace-subtitle-unset"]{pointer-events:none !important}`,
    })
    const broken = await readHit(page, '[data-testid="os-navbar-workspace-subtitle-unset"]')
    console.log(JSON.stringify({ falsifier: broken }))
    if (broken.owned) fail('falsifier stayed green: pointer-events none still hit the button')
  } finally {
    await browser.close()
  }
  if (failures.length) {
    console.error('SELECT-FOLDER HIT FAIL')
    for (const item of failures) console.error(' - ' + item)
    process.exit(1)
  }
  console.log('SELECT-FOLDER HIT PASS')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
